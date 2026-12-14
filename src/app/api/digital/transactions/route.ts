import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { calculateDigitalProfit } from "@/lib/calculations";
import {
  createWIBDateTime,
  getWIBDayRange,
  getWIBDateString,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import {
  getDigitalEffectiveSheetDate,
  scheduleGoogleSheetsAutoSync,
} from "@/lib/googleSheetsSync";
import { z } from "zod";

export const dynamic = "force-dynamic";

// Helper to generate transaction number: DGT-YYYYMMDD-XXXX (WIB)
async function generateDigitalTrxNumber(tx: any, targetDate: Date = new Date(), offset = 0): Promise<string> {
  const dateStr = getWIBDateString(targetDate).replace(/-/g, "");
  const prefix = `DGT-${dateStr}`;

  const lastTrx = await tx.digitalTransaction.findFirst({
    where: { trxNumber: { startsWith: prefix } },
    orderBy: { trxNumber: "desc" },
  });

  let counter = 1;
  if (lastTrx && lastTrx.trxNumber) {
    const parts = lastTrx.trxNumber.split("-");
    const lastCounter = parseInt(parts[2] || "0", 10);
    if (!isNaN(lastCounter)) {
      counter = lastCounter + 1;
    }
  }

  return `${prefix}-${String(counter + offset).padStart(4, "0")}`;
}

const createDigitalTransactionSchema = z.object({
  digitalProductId: z.string().optional(),
  category: z.string().optional(),
  nominal: z.number().min(0).optional(),
  adminFee: z.number().min(0).optional().default(2000),
  paymentMethod: z.enum(["CASH", "QRIS"]).default("CASH"),
  destinationNumber: z.string().optional(),
  status: z.enum(["PENDING", "SUCCESS", "FAILED", "REFUNDED"]).default("SUCCESS"),
  notes: z.string().optional(),
  date: z.string().optional(), // YYYY-MM-DD
  time: z.string().optional(), // HH:mm
});

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status");
    const category = searchParams.get("category");
    const paymentMethod = searchParams.get("paymentMethod");
    const search = searchParams.get("search")?.trim() || "";
    const dateParam = searchParams.get("date");
    const limit = Math.min(500, Math.max(1, parseInt(searchParams.get("limit") || "100", 10) || 100));

    const where: any = {};
    if (status && status !== "ALL") where.status = status;
    if (category && category !== "ALL") {
      where.digitalProduct = { category };
    }
    if (paymentMethod && paymentMethod !== "ALL") {
      where.paymentMethod = paymentMethod;
    }
    if (search) {
      where.OR = [
        { trxNumber: { contains: search, mode: "insensitive" } },
        { destinationNumber: { contains: search, mode: "insensitive" } },
        { notes: { contains: search, mode: "insensitive" } },
        { digitalProduct: { category: { contains: search, mode: "insensitive" } } },
        { digitalProduct: { name: { contains: search, mode: "insensitive" } } },
      ];
    }

    if (dateParam && dateParam !== "ALL") {
      const { startOfDay, endOfDay } = getWIBDayRange(dateParam);
      where.createdAt = {
        gte: startOfDay,
        lte: endOfDay,
      };
    }

    const transactions = await prisma.digitalTransaction.findMany({
      where,
      include: {
        digitalProduct: true,
        cashier: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      take: dateParam && dateParam !== "ALL" ? 500 : limit,
    });

    return NextResponse.json({ transactions });
  } catch (error) {
    console.error("GET Digital Transactions Error:", error);
    return NextResponse.json(
      { error: "Gagal mengambil data transaksi digital" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = createDigitalTransactionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const {
      digitalProductId,
      category,
      nominal,
      adminFee,
      paymentMethod,
      destinationNumber,
      status,
      notes,
      date,
      time,
    } = parsed.data;

    // Determine target record date (supports past dates presisi WIB with calendar-month RBAC)
    const dateCheck = validateTransactionDateWIB(date, session.role, "Tanggal transaksi digital");
    if (!dateCheck.ok) {
      return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
    }
    const recordDate = dateCheck.isBackdated || time ? createWIBDateTime(dateCheck.dateStr, time) : new Date();
    const finalNotes = dateCheck.isBackdated
      ? appendBackdateNote(notes?.trim() || null, dateCheck.dateStr, session.name || session.username || "Kasir")
      : notes?.trim() || null;

    let targetProductId = digitalProductId;
    let costPrice = 0;
    let sellingPrice = 0;
    let profit = 0;

    // Handle Custom / Ad-hoc Digital Transaction Type
    if (category && (nominal !== undefined || adminFee !== undefined)) {
      const cleanNominal = Number(nominal || 0);
      const cleanAdminFee = Number(adminFee || 0);
      const cleanCat = category.trim().toUpperCase();

      let genericProduct = await prisma.digitalProduct.findFirst({
        where: {
          category: cleanCat,
        },
        orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
      });

      if (!genericProduct) {
        genericProduct = await prisma.digitalProduct.create({
          data: {
            category: cleanCat,
            provider: cleanCat,
            name: `Transaksi ${cleanCat}`,
            nominal: 0,
            costPrice: 0,
            sellingPrice: 0,
            isActive: true,
          },
        });
      } else if (!genericProduct.isActive) {
        genericProduct = await prisma.digitalProduct.update({
          where: { id: genericProduct.id },
          data: { isActive: true },
        });
      }

      targetProductId = genericProduct.id;
      costPrice = cleanNominal;
      sellingPrice = cleanNominal + cleanAdminFee;
      profit = calculateDigitalProfit(sellingPrice, costPrice, status);
    } else if (digitalProductId) {
      const product = await prisma.digitalProduct.findUnique({
        where: { id: digitalProductId },
      });

      if (!product) {
        return NextResponse.json({ error: "Produk digital tidak ditemukan" }, { status: 404 });
      }

      costPrice = product.costPrice;
      sellingPrice = product.sellingPrice;
      profit = calculateDigitalProfit(sellingPrice, costPrice, status);
    } else {
      return NextResponse.json({ error: "Kategori atau produk digital wajib ditentukan" }, { status: 400 });
    }

    let transaction: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        transaction = await prisma.$transaction(async (tx) => {
          const trxNumber = await generateDigitalTrxNumber(tx, recordDate, attempt);
          return await tx.digitalTransaction.create({
            data: {
              trxNumber,
              digitalProductId: targetProductId!,
              destinationNumber: destinationNumber?.trim() || notes?.trim() || "-",
              costPrice,
              sellingPrice,
              profit,
              paymentMethod: paymentMethod || "CASH",
              status,
              notes: finalNotes,
              cashierId: session.userId,
              createdAt: recordDate,
            } as any,
            include: {
              digitalProduct: true,
              cashier: { select: { id: true, name: true } },
            },
          });
        });
        break;
      } catch (err: any) {
        if (err?.code === "P2002" && attempt < 4) {
          continue;
        }
        throw err;
      }
    }

    scheduleGoogleSheetsAutoSync(
      [getDigitalEffectiveSheetDate(transaction)],
      dateCheck.isBackdated ? "Pulsa/Digital Masa Lampau" : "Pulsa/Digital Baru"
    );

    return NextResponse.json({ success: true, transaction }, { status: 201 });
  } catch (error) {
    console.error("POST Digital Transaction Error:", error);
    return NextResponse.json(
      { error: "Gagal memproses transaksi digital" },
      { status: 500 }
    );
  }
}
