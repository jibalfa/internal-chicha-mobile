import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  getWIBDateString,
  getWIBTimeString,
  getWIBTodayRange,
  createWIBDateTime,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import { z } from "zod";

export const dynamic = "force-dynamic";

const createDebtSchema = z.object({
  customerName: z.string().min(1, "Nama pelanggan wajib diisi"),
  customerPhone: z.string().optional().nullable(),
  dueDate: z.string().optional().nullable(),
  debtDate: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  items: z
    .array(
      z.object({
        voucherId: z.string().min(1, "Voucher ID wajib diisi"),
        quantity: z.number().int().min(1, "Jumlah minimal 1 pcs"),
      })
    )
    .min(1, "Minimal pilih 1 jenis voucher"),
});

// Helper to generate Debt Number: BON-YYYYMMDD-XXXX (WIB)
async function generateDebtNumber(tx: any, targetDateStr?: string, attemptOffset = 0): Promise<string> {
  const dateStr = (targetDateStr || getWIBDateString()).replace(/-/g, "");
  const prefix = `BON-${dateStr}`;

  const lastDebt = await tx.voucherDebt.findFirst({
    where: { debtNumber: { startsWith: prefix } },
    orderBy: { debtNumber: "desc" },
  });

  let counter = 1;
  if (lastDebt && lastDebt.debtNumber) {
    const parts = lastDebt.debtNumber.split("-");
    const lastCounter = parseInt(parts[2] || "0", 10);
    if (!isNaN(lastCounter)) {
      counter = lastCounter + 1;
    }
  }

  return `${prefix}-${String(counter + attemptOffset).padStart(4, "0")}`;
}

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const statusParam = searchParams.get("status")?.toUpperCase() || "ALL";
    const search = searchParams.get("search")?.trim() || "";

    const where: any = {};

    if (statusParam && statusParam !== "ALL") {
      where.status = statusParam;
    }

    if (search) {
      where.OR = [
        { customerName: { contains: search, mode: "insensitive" } },
        { customerPhone: { contains: search, mode: "insensitive" } },
        { debtNumber: { contains: search, mode: "insensitive" } },
        { notes: { contains: search, mode: "insensitive" } },
      ];
    }

    const debts = await prisma.voucherDebt.findMany({
      where,
      include: {
        cashier: { select: { id: true, name: true, username: true } },
        items: {
          include: {
            voucher: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Summary calculations
    const allDebts = await prisma.voucherDebt.findMany({
      select: {
        id: true,
        status: true,
        totalAmount: true,
        paidAt: true,
      },
    });

    const unpaidDebts = allDebts.filter((d) => d.status === "UNPAID");
    const unpaidCount = unpaidDebts.length;
    const unpaidTotal = unpaidDebts.reduce((sum, d) => sum + d.totalAmount, 0);

    const { startDate: todayStart, endDate: todayEnd } = getWIBTodayRange();

    const paidToday = allDebts.filter(
      (d) => d.status === "PAID" && d.paidAt && new Date(d.paidAt) >= todayStart && new Date(d.paidAt) <= todayEnd
    );
    const paidTodayCount = paidToday.length;
    const paidTodayTotal = paidToday.reduce((sum, d) => sum + d.totalAmount, 0);

    const isOwner = session.role === "OWNER";
    const sanitizedDebts = isOwner
      ? debts
      : debts.map((d) => ({
          ...d,
          items: d.items.map((it) => ({
            ...it,
            costPrice: 0,
            profit: 0,
            voucher: it.voucher ? { ...it.voucher, costPrice: 0 } : it.voucher,
          })),
        }));

    return NextResponse.json({
      debts: sanitizedDebts,
      summary: {
        unpaidCount,
        unpaidTotal,
        paidTodayCount,
        paidTodayTotal,
      },
    });
  } catch (error) {
    console.error("GET Voucher Debts Error:", error);
    return NextResponse.json({ error: "Gagal mengambil data piutang voucher" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = createDebtSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const { customerName, customerPhone, dueDate, debtDate, notes, items } = parsed.data;

    const dateCheck = validateTransactionDateWIB(debtDate, session.role, "Tanggal bon voucher");
    if (!dateCheck.ok) {
      return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
    }

    const recordDate = dateCheck.isBackdated
      ? createWIBDateTime(dateCheck.dateStr, getWIBTimeString())
      : new Date();
    const finalNotes = dateCheck.isBackdated
      ? appendBackdateNote(notes?.trim() || null, dateCheck.dateStr, session.name || session.username || "Kasir")
      : notes?.trim() || null;

    let result: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        result = await prisma.$transaction(async (tx) => {
      // 1. Fetch and validate voucher stock (agregasi jika voucherId muncul >1 kali)
      const totalVoucherQty = new Map<string, number>();
      for (const item of items) {
        totalVoucherQty.set(item.voucherId, (totalVoucherQty.get(item.voucherId) || 0) + item.quantity);
      }

      const voucherIds = Array.from(totalVoucherQty.keys());
      const vouchers = await tx.voucher.findMany({
        where: { id: { in: voucherIds } },
      });

      const voucherStockMap = new Map(vouchers.map((v) => [v.id, { voucher: v, remainingStock: v.stock }]));

      for (const [vId, reqQty] of Array.from(totalVoucherQty.entries())) {
        const entry = voucherStockMap.get(vId);
        if (!entry) {
          throw new Error("Voucher tidak ditemukan dalam database.");
        }
        if (entry.remainingStock < reqQty) {
          throw new Error(
            `Stok voucher ${entry.voucher.operator} ${entry.voucher.nominal} tidak mencukupi! Tersedia: ${entry.remainingStock} pcs, diminta: ${reqQty} pcs.`
          );
        }
      }

      let totalAmount = 0;
      const debtItemsData: any[] = [];
      const movementsData: any[] = [];

      for (const item of items) {
        const entry = voucherStockMap.get(item.voucherId)!;
        const voucher = entry.voucher;

        const subtotal = item.quantity * voucher.sellingPrice;
        const profit = item.quantity * (voucher.sellingPrice - voucher.costPrice);
        totalAmount += subtotal;

        debtItemsData.push({
          voucherId: voucher.id,
          quantity: item.quantity,
          costPrice: voucher.costPrice,
          unitPrice: voucher.sellingPrice,
          subtotal,
          profit,
        });

        const prevStock = entry.remainingStock;
        const newStock = prevStock - item.quantity;
        entry.remainingStock = newStock;

        movementsData.push({
          voucherId: voucher.id,
          type: "SOLD",
          quantity: -item.quantity,
          previousStock: prevStock,
          newStock,
          notes: `Bon Pelanggan: ${customerName}`,
        });
      }

      const debtNumber = await generateDebtNumber(tx, dateCheck.dateStr, attempt);

      // 2. Create VoucherDebt
      const debt = await tx.voucherDebt.create({
        data: {
          debtNumber,
          customerName: customerName.trim(),
          customerPhone: customerPhone?.trim() || null,
          dueDate: dueDate ? new Date(`${dueDate.split("T")[0]}T23:59:59.999+07:00`) : null,
          notes: finalNotes,
          totalAmount,
          status: "UNPAID",
          createdAt: recordDate,
          cashierId: session.userId,
          items: {
            create: debtItemsData,
          },
        },
        include: {
          items: { include: { voucher: true } },
          cashier: { select: { id: true, name: true } },
        },
      });

      // 3. Deduct Voucher stock and record movements
      for (const [vId, entry] of Array.from(voucherStockMap.entries())) {
        await tx.voucher.update({
          where: { id: vId },
          data: { stock: entry.remainingStock },
        });
      }

      for (const m of movementsData) {
        await tx.voucherMovement.create({
          data: {
            ...m,
            referenceId: debtNumber,
            createdAt: recordDate,
          },
        });
      }

      return debt;
        });
        break;
      } catch (err: any) {
        if (err?.code === "P2002" && attempt < 4) {
          continue;
        }
        throw err;
      }
    }

    const isOwner = session.role === "OWNER";
    const sanitizedDebt = isOwner
      ? result
      : {
          ...result,
          items: result.items.map((it: any) => ({
            ...it,
            costPrice: 0,
            profit: 0,
            voucher: it.voucher ? { ...it.voucher, costPrice: 0 } : it.voucher,
          })),
        };

    return NextResponse.json({ success: true, debt: sanitizedDebt }, { status: 201 });
  } catch (error: any) {
    console.error("Create Voucher Debt Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal mencatat bon voucher pelanggan" },
      { status: 400 }
    );
  }
}
