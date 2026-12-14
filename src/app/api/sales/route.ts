import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withDbRetry } from "@/lib/dbRetry";
import {
  getWIBDateString,
  getWIBTimeString,
  createWIBDateTime,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import {
  getSaleEffectiveSheetDate,
  scheduleGoogleSheetsAutoSync,
} from "@/lib/googleSheetsSync";
import { z } from "zod";

export const dynamic = "force-dynamic";

const saleItemSchema = z.object({
  itemType: z.enum(["PRODUCT", "VOUCHER"]),
  productId: z.string().optional().nullable(),
  voucherId: z.string().optional().nullable(),
  itemName: z.string().min(1),
  quantity: z.number().int().min(1),
  costPrice: z.number().min(0).optional().default(0),
  unitPrice: z.number().min(0, "Harga jual minimal Rp 0"),
});

const createSaleSchema = z.object({
  items: z.array(saleItemSchema).min(1, "Minimal harus ada 1 item transaksi"),
  discount: z.number().min(0).optional().default(0),
  paymentMethod: z.enum(["CASH", "TRANSFER", "QRIS", "CREDIT", "KREDIT", "NOTA"]).default("CASH"),
  cashGiven: z.number().min(0).default(0),
  notes: z.string().optional().nullable(),
  customerId: z.string().optional().nullable(),
  customerName: z.string().optional().nullable(),
  customerPhone: z.string().optional().nullable(),
  dueDate: z.string().optional().nullable(),
  transactionDate: z.string().optional().nullable(),
});

// Helper to generate Invoice Number: INV-YYYYMMDD-XXXX (WIB)
async function generateInvoiceNumber(tx: any, targetDateStr?: string, attemptOffset = 0): Promise<string> {
  const dateStr = (targetDateStr || getWIBDateString()).replace(/-/g, "");
  const prefix = `INV-${dateStr}`;

  const lastSale = await tx.sale.findFirst({
    where: { invoiceNumber: { startsWith: prefix } },
    orderBy: { invoiceNumber: "desc" },
  });

  let counter = 1;
  if (lastSale && lastSale.invoiceNumber) {
    const parts = lastSale.invoiceNumber.split("-");
    const lastCounter = parseInt(parts[2] || "0", 10);
    if (!isNaN(lastCounter)) {
      counter = lastCounter + 1;
    }
  }

  return `${prefix}-${String(counter + attemptOffset).padStart(4, "0")}`;
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    const isOwner = session?.role === "OWNER";

    const { searchParams } = new URL(request.url);
    const limit = Math.min(500, Math.max(1, parseInt(searchParams.get("limit") || "50", 10) || 50));
    const search = searchParams.get("search")?.trim() || "";
    const paymentStatus = searchParams.get("paymentStatus")?.toUpperCase() || "";

    const sales = await withDbRetry(async () => {
      const where: any = {};
      if (search) {
        where.OR = [
          { invoiceNumber: { contains: search, mode: "insensitive" } },
          { customerName: { contains: search, mode: "insensitive" } },
          { notes: { contains: search, mode: "insensitive" } },
        ];
      }
      if (paymentStatus && paymentStatus !== "ALL") {
        where.paymentStatus = paymentStatus;
      }

      return await (prisma.sale.findMany as any)({
        where,
        include: {
          cashier: { select: { id: true, name: true } },
          customer: true,
          items: true,
        },
        orderBy: { createdAt: "desc" },
        take: limit,
      });
    }, { operationName: "GET Sales" });

    const sanitizedSales = isOwner
      ? sales
      : (sales as any[]).map((s: any) => ({
          ...s,
          items: (s.items || []).map((item: any) => ({
            ...item,
            costPrice: 0,
            profit: 0,
          })),
        }));

    return NextResponse.json({ sales: sanitizedSales });
  } catch (error: any) {
    console.error("GET Sales Error:", error);
    return NextResponse.json({ error: "Gagal mengambil data penjualan" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = createSaleSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const {
      items,
      discount = 0,
      paymentMethod: rawMethod,
      cashGiven,
      notes,
      customerId,
      customerName,
      customerPhone,
      dueDate,
      transactionDate,
    } = parsed.data;

    const dateCheck = validateTransactionDateWIB(transactionDate, session.role, "Tanggal transaksi POS");
    if (!dateCheck.ok) {
      return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
    }

    const recordDate = dateCheck.isBackdated
      ? createWIBDateTime(dateCheck.dateStr, getWIBTimeString())
      : new Date();
    const finalNotes = dateCheck.isBackdated
      ? appendBackdateNote(notes?.trim() || null, dateCheck.dateStr, session.name || session.username || "Kasir")
      : notes?.trim() || null;

    // Normalize payment method (KREDIT and NOTA map to CREDIT)
    const isCredit = rawMethod === "CREDIT" || rawMethod === "KREDIT" || rawMethod === "NOTA";
    const paymentMethod = isCredit ? "CREDIT" : (rawMethod as "CASH" | "TRANSFER" | "QRIS");

    // For CREDIT/NOTA, customer name is strictly required
    if (isCredit && !customerName?.trim()) {
      return NextResponse.json(
        { error: "Nama pelanggan wajib diisi untuk transaksi Kredit / Nota" },
        { status: 400 }
      );
    }

    // Execute atomic transaction for sale and stock deductions with automatic DB retry
    const result = await withDbRetry(async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          return await prisma.$transaction(async (tx) => {
        // 1. Aggregate quantities per productId/voucherId agar duplikat baris tidak lolos cek stok
        const totalProductQty = new Map<string, number>();
        const totalVoucherQty = new Map<string, number>();
        for (const item of items) {
          if (item.itemType === "PRODUCT" && item.productId) {
            totalProductQty.set(item.productId, (totalProductQty.get(item.productId) || 0) + item.quantity);
          } else if (item.itemType === "VOUCHER" && item.voucherId) {
            totalVoucherQty.set(item.voucherId, (totalVoucherQty.get(item.voucherId) || 0) + item.quantity);
          }
        }

        // Cache stok berjalan per item agar beberapa baris dengan ID sama terpotong akurat berurutan
        const productStockMap = new Map<string, { record: any; remainingStock: number }>();
        const voucherStockMap = new Map<string, { record: any; remainingStock: number }>();

        // Calculate totals and check stocks
        let subtotalTotal = 0;
        const verifiedItems: any[] = [];

        for (const item of items) {
          const itemSubtotal = item.unitPrice * item.quantity;
          subtotalTotal += itemSubtotal;

          if (item.itemType === "PRODUCT") {
            if (!item.productId) throw new Error("Product ID wajib diisi untuk item fisik");
            let entry = productStockMap.get(item.productId);
            if (!entry) {
              const product = await tx.product.findUnique({ where: { id: item.productId } });
              if (!product) throw new Error(`Produk "${item.itemName}" tidak ditemukan`);
              const reqTotal = totalProductQty.get(item.productId) || item.quantity;
              if (product.stock < reqTotal) {
                throw new Error(
                  `Stok produk "${product.name}" tidak mencukupi! Tersedia: ${product.stock}, diminta: ${reqTotal}`
                );
              }
              entry = { record: product, remainingStock: product.stock };
              productStockMap.set(item.productId, entry);
            }

            const actualCost = entry.record.costPrice;
            const itemProfit = (item.unitPrice - actualCost) * item.quantity;

            verifiedItems.push({
              ...item,
              costPrice: actualCost,
              subtotal: itemSubtotal,
              profit: itemProfit,
            });
          } else if (item.itemType === "VOUCHER") {
            if (!item.voucherId) throw new Error("Voucher ID wajib diisi");
            let entry = voucherStockMap.get(item.voucherId);
            if (!entry) {
              const voucher = await tx.voucher.findUnique({ where: { id: item.voucherId } });
              if (!voucher) throw new Error(`Voucher "${item.itemName}" tidak ditemukan`);
              const reqTotal = totalVoucherQty.get(item.voucherId) || item.quantity;
              if (voucher.stock < reqTotal) {
                throw new Error(
                  `Stok voucher "${voucher.operator} ${voucher.nominal}" tidak mencukupi! Tersedia: ${voucher.stock}, diminta: ${reqTotal}`
                );
              }
              entry = { record: voucher, remainingStock: voucher.stock };
              voucherStockMap.set(item.voucherId, entry);
            }

            const actualCost = entry.record.costPrice;
            const itemProfit = (item.unitPrice - actualCost) * item.quantity;

            verifiedItems.push({
              ...item,
              costPrice: actualCost,
              subtotal: itemSubtotal,
              profit: itemProfit,
            });
          }
        }

        const finalAmount = Math.max(0, subtotalTotal - (discount || 0));
        let changeGiven = 0;
        let paymentStatus = "PAID";
        let actualCashGiven = cashGiven;

        if (paymentMethod === "CASH") {
          if (cashGiven < finalAmount) {
            throw new Error(
              `Uang tunai pembayaran (Rp ${cashGiven.toLocaleString()}) kurang dari total tagihan (Rp ${finalAmount.toLocaleString()})`
            );
          }
          changeGiven = cashGiven - finalAmount;
          paymentStatus = "PAID";
        } else if (paymentMethod === "CREDIT") {
          // Down payment / Uang Muka (DP)
          actualCashGiven = Math.min(cashGiven || 0, finalAmount);
          changeGiven = 0;
          paymentStatus = actualCashGiven >= finalAmount ? "PAID" : actualCashGiven > 0 ? "PARTIAL" : "UNPAID";
        } else {
          // Transfer/QRIS payment matches exactly finalAmount
          actualCashGiven = finalAmount;
          changeGiven = 0;
          paymentStatus = "PAID";
        }

        // Handle Customer Record association
        let resolvedCustomerId: string | null = customerId || null;
        if (customerName?.trim()) {
          if (!resolvedCustomerId) {
            // Find or create customer
            if (customerPhone?.trim()) {
              const existingCust = await (tx as any).customer.findFirst({
                where: { phone: customerPhone.trim() },
              });
              if (existingCust) {
                resolvedCustomerId = existingCust.id;
              }
            }

            if (!resolvedCustomerId) {
              const newCust = await (tx as any).customer.create({
                data: {
                  name: customerName.trim(),
                  phone: customerPhone?.trim() || null,
                },
              });
              resolvedCustomerId = newCust.id;
            }
          }
        }

        const invoiceNumber = await generateInvoiceNumber(tx, dateCheck.dateStr, attempt);

        // 2. Create Sale Record
        const sale = await (tx as any).sale.create({
          data: {
            invoiceNumber,
            totalAmount: subtotalTotal,
            discount: discount || 0,
            finalAmount,
            paymentMethod,
            cashGiven: actualCashGiven,
            changeGiven,
            paymentStatus,
            dueDate: dueDate ? createWIBDateTime(dueDate, "23:59:59") : null,
            paidAt: paymentStatus === "PAID" ? recordDate : null,
            paidMethod:
              paymentStatus === "PAID"
                ? isCredit
                  ? "CASH"
                  : paymentMethod
                : paymentStatus === "PARTIAL" && actualCashGiven > 0
                ? "CASH"
                : null,
            notes: finalNotes,
            createdAt: recordDate,
            cashierId: session.userId,
            customerId: resolvedCustomerId,
            customerName: customerName?.trim() || null,
            customerPhone: customerPhone?.trim() || null,
          },
        });

        // 3. Create Sale Items and deduct stock with movements
        for (const item of verifiedItems) {
          await tx.saleItem.create({
            data: {
              saleId: sale.id,
              itemType: item.itemType,
              productId: item.productId || null,
              voucherId: item.voucherId || null,
              itemName: item.itemName,
              quantity: item.quantity,
              costPrice: item.costPrice,
              unitPrice: item.unitPrice,
              subtotal: item.subtotal,
              profit: item.profit,
            },
          });

          if (item.itemType === "PRODUCT") {
            const entry = productStockMap.get(item.productId)!;
            const prev = entry.remainingStock;
            const next = prev - item.quantity;
            entry.remainingStock = next;

            await tx.product.update({
              where: { id: item.productId },
              data: { stock: next },
            });

            await tx.inventoryMovement.create({
              data: {
                productId: item.productId,
                type: "SALE",
                quantity: -item.quantity,
                previousStock: prev,
                newStock: next,
                referenceId: invoiceNumber,
                notes: `Penjualan Kasir POS: Faktur #${invoiceNumber}`,
                createdById: session.userId,
                createdAt: recordDate,
              },
            });
          } else if (item.itemType === "VOUCHER") {
            const entry = voucherStockMap.get(item.voucherId)!;
            const prev = entry.remainingStock;
            const next = prev - item.quantity;
            entry.remainingStock = next;

            await tx.voucher.update({
              where: { id: item.voucherId },
              data: { stock: next },
            });

            await tx.voucherMovement.create({
              data: {
                voucherId: item.voucherId,
                type: "SOLD",
                quantity: -item.quantity,
                previousStock: prev,
                newStock: next,
                referenceId: invoiceNumber,
                notes: `Penjualan Voucher Kasir: Faktur #${invoiceNumber}`,
                createdAt: recordDate,
              },
            });
          }
        }

        return await (tx as any).sale.findUnique({
          where: { id: sale.id },
          include: {
            items: true,
            customer: true,
            cashier: { select: { id: true, name: true } },
          },
        });
          });
        } catch (err: any) {
          if (err?.code === "P2002" && attempt < 4) {
            continue;
          }
          throw err;
        }
      }
      throw new Error("Gagal membuat nomor faktur unik setelah 5 percobaan");
    }, { operationName: "Create Sale Transaction" });

    const isOwner = session.role === "OWNER";
    const sanitizedSale =
      isOwner || !result
        ? result
        : {
            ...result,
            items: (result.items || []).map((it: any) => ({
              ...it,
              costPrice: 0,
              profit: 0,
            })),
          };

    scheduleGoogleSheetsAutoSync(
      [getSaleEffectiveSheetDate(result)],
      dateCheck.isBackdated ? "POS Masa Lampau" : "Transaksi POS"
    );

    return NextResponse.json({ success: true, sale: sanitizedSale }, { status: 201 });
  } catch (error: any) {
    console.error("Sale Transaction Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memproses transaksi penjualan" },
      { status: 400 }
    );
  }
}
