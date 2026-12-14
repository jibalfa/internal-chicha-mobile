import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  createWIBDateTime,
  getWIBDayRange,
  getWIBDateString,
  getWIBTimeString,
  getWIBMonthStartDateString,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import { classifySaleItem } from "@/lib/itemClassification";
import {
  getSaleEffectiveSheetDate,
  scheduleGoogleSheetsAutoSync,
} from "@/lib/googleSheetsSync";
import { z } from "zod";

export const dynamic = "force-dynamic";

const batchSalesSchema = z.object({
  items: z.array(
    z.object({
      voucherId: z.string(),
      remainingStock: z.number().int().min(0),
    })
  ),
  notes: z.string().optional(),
  date: z.string().optional(), // YYYY-MM-DD
});

const correctionSchema = z.object({
  saleItemId: z.string(),
  newQuantity: z.number().int().min(0),
  newUnitPrice: z.number().min(0).optional(),
  date: z.string().optional(), // YYYY-MM-DD (opsional jika ingin mengubah tanggal transaksi)
});

// GET recorded voucher sales for a specific date (defaults to today)
export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const dateParam = searchParams.get("date");

    const { startOfDay, endOfDay } = dateParam
      ? getWIBDayRange(dateParam)
      : getWIBDayRange(getWIBDateString());

    // Fetch sale items kelompok Voucher (termasuk Voucher Fisik & Aqua/Tisu dari POS), abaikan yang dibatalkan
    const rawSaleItems = await prisma.saleItem.findMany({
      where: {
        sale: {
          paymentStatus: { not: "CANCELLED" },
          createdAt: {
            gte: startOfDay,
            lte: endOfDay,
          },
        },
      },
      include: {
        sale: {
          select: {
            id: true,
            invoiceNumber: true,
            createdAt: true,
            paymentMethod: true,
            paymentStatus: true,
            notes: true,
            cashier: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        voucher: true,
        product: {
          include: {
            category: true,
          },
        },
      },
      orderBy: { id: "desc" },
    });

    const saleItems = rawSaleItems.filter(
      (it: any) =>
        classifySaleItem({
          itemType: it.itemType,
          itemName: it.itemName,
          productType: it.product?.type,
          categoryName: it.product?.category?.name,
        }) === "VOUCHER_AQUA_TISU"
    );

    const isOwner = session.role === "OWNER";
    const sanitizedItems = isOwner
      ? saleItems
      : saleItems.map((it) => ({
          ...it,
          costPrice: 0,
          profit: 0,
          voucher: it.voucher ? { ...it.voucher, costPrice: 0 } : null,
          product: it.product ? { ...it.product, costPrice: 0 } : null,
        }));

    return NextResponse.json({ saleItems: sanitizedItems });
  } catch (error) {
    console.error("GET Daily Voucher Sales Error:", error);
    return NextResponse.json(
      { error: "Gagal mengambil rekap penjualan voucher" },
      { status: 500 }
    );
  }
}

// POST batch daily sales recording (Sisa Stok based, supports specific date)
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = batchSalesSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const { items, notes, date: dateParam } = parsed.data;

    const dateCheck = validateTransactionDateWIB(dateParam, session.role, "Tanggal penjualan voucher");
    if (!dateCheck.ok) {
      return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
    }

    // Determine target record date (supports past dates presisi WIB)
    const recordDate = dateCheck.isBackdated ? createWIBDateTime(dateCheck.dateStr) : new Date();
    const saleNotes = dateCheck.isBackdated
      ? appendBackdateNote(
          notes || "Pencatatan Rekap Penjualan Voucher",
          dateCheck.dateStr,
          session.name || session.username || "Kasir"
        )
      : notes || "Pencatatan Rekap Penjualan Voucher";

    const result = await prisma.$transaction(async (tx) => {
      let totalAmount = 0;

      // 1. Fetch current active vouchers
      const voucherIds = items.map((i) => i.voucherId);
      const vouchers = await tx.voucher.findMany({
        where: { id: { in: voucherIds } },
      });

      const voucherMap = new Map(vouchers.map((v) => [v.id, v]));

      const saleItemsToCreate: any[] = [];
      const updatedVouchers: any[] = [];
      const movementsToCreate: any[] = [];

      for (const item of items) {
        const voucher = voucherMap.get(item.voucherId);
        if (!voucher) continue;

        const previousStock = voucher.stock;
        const remainingStock = item.remainingStock;

        // Validation: remaining stock cannot exceed initial stock
        if (remainingStock > previousStock) {
          throw new Error(
            `Sisa stok untuk ${voucher.operator} ${voucher.nominal} (${remainingStock}) tidak boleh lebih besar dari stok awal (${previousStock}).`
          );
        }

        const soldQty = previousStock - remainingStock;
        if (soldQty <= 0) continue; // No sales for this voucher

        const itemSubtotal = soldQty * voucher.sellingPrice;
        const itemProfit = soldQty * (voucher.sellingPrice - voucher.costPrice);
        totalAmount += itemSubtotal;

        // Prepare update voucher stock
        updatedVouchers.push({
          id: voucher.id,
          newStock: remainingStock,
        });

        // Prepare movement log (gunakan signed delta negatif karena stok berkurang)
        const dateLabelStr = dateParam || getWIBDateString(recordDate);
        movementsToCreate.push({
          voucherId: voucher.id,
          type: "SOLD",
          quantity: -soldQty,
          previousStock,
          newStock: remainingStock,
          notes: notes?.trim() || `Pencatatan penjualan voucher harian (${dateLabelStr})`,
          createdAt: recordDate,
        });

        // Prepare SaleItem
        saleItemsToCreate.push({
          itemType: "VOUCHER",
          voucherId: voucher.id,
          itemName: `Voucher Fisik ${voucher.operator} ${voucher.nominal}`,
          quantity: soldQty,
          costPrice: voucher.costPrice,
          unitPrice: voucher.sellingPrice,
          subtotal: itemSubtotal,
          profit: itemProfit,
        });
      }

      if (saleItemsToCreate.length === 0) {
        throw new Error("Tidak ada kuantitas terjual yang dicatat.");
      }

      // Generate Invoice Number dengan prefix WIB yang aman dari kolisi setelah penghapusan
      const dateStr = getWIBDateString(recordDate).replace(/-/g, "");
      const prefix = `VCH-${dateStr}-`;
      const lastVoucherSale = await tx.sale.findFirst({
        where: { invoiceNumber: { startsWith: prefix } },
        orderBy: { invoiceNumber: "desc" },
        select: { invoiceNumber: true },
      });
      const lastSeq = lastVoucherSale?.invoiceNumber
        ? parseInt(lastVoucherSale.invoiceNumber.split("-").pop() || "0", 10) || 0
        : 0;
      const invoiceNumber = `${prefix}${String(lastSeq + 1).padStart(4, "0")}`;

      // Create Sale Record with specified createdAt
      const sale = await tx.sale.create({
        data: {
          invoiceNumber,
          totalAmount,
          discount: 0,
          finalAmount: totalAmount,
          paymentMethod: "CASH",
          cashGiven: totalAmount,
          changeGiven: 0,
          paymentStatus: "PAID",
          paidMethod: "CASH",
          paidAt: recordDate,
          cashierId: session.userId,
          notes: saleNotes,
          createdAt: recordDate,
          items: {
            create: saleItemsToCreate,
          },
        },
        include: {
          items: {
            include: { voucher: true },
          },
        },
      });

      // Execute Voucher Stock Updates & Movement entries
      for (const u of updatedVouchers) {
        await tx.voucher.update({
          where: { id: u.id },
          data: { stock: u.newStock },
        });
      }

      for (const m of movementsToCreate) {
        await tx.voucherMovement.create({
          data: m,
        });
      }

      return sale;
    });

    const isOwner = session.role === "OWNER";
    const sanitizedSale = isOwner
      ? result
      : {
          ...result,
          items: result.items.map((it: any) => ({
            ...it,
            costPrice: 0,
            profit: 0,
            voucher: it.voucher ? { ...it.voucher, costPrice: 0 } : null,
          })),
        };

    scheduleGoogleSheetsAutoSync(
      [getSaleEffectiveSheetDate(result)],
      dateCheck.isBackdated ? "Voucher Masa Lampau" : "Penjualan Voucher"
    );

    return NextResponse.json({ success: true, sale: sanitizedSale }, { status: 201 });
  } catch (error: any) {
    console.error("Batch Voucher Sales Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal menyimpan laporan penjualan voucher" },
      { status: 400 }
    );
  }
}

// PUT / PATCH - Correct recorded sale quantity for a voucher
export async function PUT(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = correctionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const { saleItemId, newQuantity, newUnitPrice, date } = parsed.data;

    let validatedDateStr: string | null = null;
    if (date && date.trim()) {
      const dateCheck = validateTransactionDateWIB(date, session.role, "Tanggal koreksi voucher");
      if (!dateCheck.ok) {
        return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
      }
      validatedDateStr = dateCheck.dateStr;
    }

    let mutated = false;
    let beforeSheetDate: string | null = null;
    let afterSheetDate: string | null = null;

    const updatedSaleItem = await prisma.$transaction(async (tx) => {
      const existingItem = await tx.saleItem.findUnique({
        where: { id: saleItemId },
        include: { sale: true, voucher: true },
      });

      if (!existingItem) {
        throw new Error("Pencatatan penjualan tidak ditemukan.");
      }

      if (
        session.role !== "OWNER" &&
        existingItem.sale?.createdAt &&
        getWIBDateString(existingItem.sale.createdAt) < getWIBMonthStartDateString()
      ) {
        throw Object.assign(
          new Error("Kasir hanya dapat mengoreksi penjualan voucher pada bulan berjalan (mulai tanggal 01)."),
          { statusCode: 403 }
        );
      }

      if (existingItem.itemType === "PRODUCT" && !existingItem.voucherId) {
        throw new Error(
          "Penjualan Aqua/Tisu dari Kasir POS harap dikoreksi atau dibatalkan melalui menu Riwayat Transaksi."
        );
      }

      if (existingItem.sale?.paymentStatus === "CANCELLED") {
        throw new Error("Transaksi yang sudah dibatalkan tidak dapat dikoreksi.");
      }

      const unitPriceToUse =
        newUnitPrice !== undefined && newUnitPrice !== null && !isNaN(newUnitPrice)
          ? newUnitPrice
          : existingItem.unitPrice;

      const diff = newQuantity - existingItem.quantity;
      const priceDiff = unitPriceToUse !== existingItem.unitPrice;
      const originalDateWib = existingItem.sale?.createdAt
        ? getWIBDateString(existingItem.sale.createdAt)
        : null;
      const dateActuallyChanged = Boolean(validatedDateStr && originalDateWib && validatedDateStr !== originalDateWib);
      const originalTimeWib = existingItem.sale?.createdAt
        ? getWIBTimeString(existingItem.sale.createdAt)
        : undefined;
      const targetDate = dateActuallyChanged && validatedDateStr
        ? createWIBDateTime(validatedDateStr, originalTimeWib)
        : existingItem.sale?.createdAt;
      const dateDiff = dateActuallyChanged;

      if (diff === 0 && !priceDiff && !dateDiff) return existingItem; // No change

      mutated = true;
      beforeSheetDate = getSaleEffectiveSheetDate(existingItem.sale);
      afterSheetDate = getSaleEffectiveSheetDate({
        ...existingItem.sale,
        createdAt: targetDate || existingItem.sale?.createdAt,
        paidAt:
          dateActuallyChanged && existingItem.sale?.paymentStatus === "PAID" && targetDate
            ? targetDate
            : existingItem.sale?.paidAt,
      });

      const voucher = existingItem.voucher;

      if (diff !== 0) {
        if (!voucher) {
          throw new Error("Data voucher tidak ditemukan untuk penyesuaian stok.");
        }

        // Check stock availability if increasing sold quantity
        if (diff > 0 && voucher.stock < diff) {
          throw new Error(
            `Stok voucher ${voucher.operator} ${voucher.nominal} tidak mencukupi (sisa persediaan fisik: ${voucher.stock} pcs)`
          );
        }

        const previousStock = voucher.stock;
        const newStock = previousStock - diff;

        // Update voucher stock
        await tx.voucher.update({
          where: { id: voucher.id },
          data: { stock: newStock },
        });

        const changeNotes = [
          `kuantitas ${existingItem.quantity} -> ${newQuantity} pcs`,
          ...(priceDiff
            ? [
                `harga Rp ${existingItem.unitPrice.toLocaleString("id-ID")} -> Rp ${unitPriceToUse.toLocaleString("id-ID")}`,
              ]
            : []),
        ].join(", ");

        // Record movement adjustment: gunakan signed delta (newStock - previousStock) agar indikator + / - akurat
        await tx.voucherMovement.create({
          data: {
            voucherId: voucher.id,
            type: "ADJUSTMENT",
            quantity: newStock - previousStock,
            previousStock,
            newStock,
            notes: `Koreksi rekap penjualan: ${changeNotes} (Faktur: #${existingItem.sale?.invoiceNumber || ""})`,
            createdAt: targetDate || existingItem.sale?.createdAt || new Date(),
          },
        });
      } else if (priceDiff && voucher) {
        // Record movement adjustment note for price change even if quantity unchanged
        await tx.voucherMovement.create({
          data: {
            voucherId: voucher.id,
            type: "ADJUSTMENT",
            quantity: 0,
            previousStock: voucher.stock,
            newStock: voucher.stock,
            notes: `Koreksi harga penjualan voucher: Rp ${existingItem.unitPrice.toLocaleString("id-ID")} -> Rp ${unitPriceToUse.toLocaleString("id-ID")} (${newQuantity} pcs) (Faktur: #${existingItem.sale?.invoiceNumber || ""})`,
            createdAt: targetDate || existingItem.sale?.createdAt || new Date(),
          },
        });
      }

      // Update sale item unitPrice, subtotal & profit
      const newSubtotal = newQuantity * unitPriceToUse;
      const newProfit = newQuantity * (unitPriceToUse - existingItem.costPrice);

      const item = await tx.saleItem.update({
        where: { id: saleItemId },
        data: {
          unitPrice: unitPriceToUse,
          quantity: newQuantity,
          subtotal: newSubtotal,
          profit: newProfit,
        },
      });

      // Recalculate parent Sale totalAmount & finalAmount (pertahankan diskon & perbarui kembalian/status)
      const allItems = await tx.saleItem.findMany({
        where: { saleId: existingItem.saleId },
      });
      const newTotalAmount = allItems.reduce(
        (sum, i) => sum + (i.id === item.id ? newSubtotal : i.subtotal),
        0
      );
      const existingDiscount = existingItem.sale?.discount || 0;
      const newFinalAmount = Math.max(0, newTotalAmount - existingDiscount);

      const saleUpdateData: any = {
        totalAmount: newTotalAmount,
        finalAmount: newFinalAmount,
      };
      if (existingItem.sale?.paymentMethod === "CASH") {
        saleUpdateData.cashGiven = Math.max(newFinalAmount, existingItem.sale.cashGiven || newFinalAmount);
        saleUpdateData.changeGiven = Math.max(0, saleUpdateData.cashGiven - newFinalAmount);
      } else if (existingItem.sale?.paymentMethod === "QRIS" || existingItem.sale?.paymentMethod === "TRANSFER") {
        saleUpdateData.cashGiven = newFinalAmount;
        saleUpdateData.changeGiven = 0;
      }
      if (dateActuallyChanged && targetDate) {
        saleUpdateData.createdAt = targetDate;
        if (existingItem.sale?.paymentStatus === "PAID") {
          saleUpdateData.paidAt = targetDate;
        }
        if (validatedDateStr && validatedDateStr < getWIBDateString()) {
          saleUpdateData.notes = appendBackdateNote(
            existingItem.sale?.notes,
            validatedDateStr,
            session.name || session.username || "Kasir",
            "Edit Tanggal"
          );
        }
      }

      await tx.sale.update({
        where: { id: existingItem.saleId },
        data: saleUpdateData,
      });

      return item;
    });

    if (mutated) {
      scheduleGoogleSheetsAutoSync([beforeSheetDate, afterSheetDate], "Koreksi Voucher");
    }

    return NextResponse.json({ success: true, item: updatedSaleItem });
  } catch (error: any) {
    console.error("Voucher Correction Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal mengoreksi penjualan voucher" },
      { status: error.statusCode || 400 }
    );
  }
}

// DELETE - Cancel/Delete recorded voucher sale item and return stock
export async function DELETE(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const saleItemId = searchParams.get("saleItemId");

    if (!saleItemId) {
      return NextResponse.json({ error: "saleItemId wajib disertakan" }, { status: 400 });
    }

    let beforeSheetDate: string | null = null;

    await prisma.$transaction(async (tx) => {
      const existingItem = await tx.saleItem.findUnique({
        where: { id: saleItemId },
        include: { sale: true, voucher: true },
      });

      if (!existingItem) {
        throw new Error("Pencatatan penjualan voucher tidak ditemukan.");
      }

      if (
        session.role !== "OWNER" &&
        existingItem.sale?.createdAt &&
        getWIBDateString(existingItem.sale.createdAt) < getWIBMonthStartDateString()
      ) {
        throw Object.assign(
          new Error("Kasir hanya dapat membatalkan penjualan voucher pada bulan berjalan (mulai tanggal 01)."),
          { statusCode: 403 }
        );
      }

      if (existingItem.itemType === "PRODUCT" && !existingItem.voucherId) {
        throw new Error(
          "Penjualan Aqua/Tisu dari Kasir POS harap dikoreksi atau dibatalkan melalui menu Riwayat Transaksi."
        );
      }

      if (existingItem.sale?.paymentStatus === "CANCELLED") {
        throw new Error("Transaksi ini sudah berstatus dibatalkan dan stoknya sudah dikembalikan.");
      }

      beforeSheetDate = getSaleEffectiveSheetDate(existingItem.sale);

      // Return stock back to voucher
      if (existingItem.voucherId && existingItem.quantity > 0) {
        const voucher = await tx.voucher.findUnique({
          where: { id: existingItem.voucherId },
        });

        if (voucher) {
          const previousStock = voucher.stock;
          const newStock = previousStock + existingItem.quantity;

          await tx.voucher.update({
            where: { id: voucher.id },
            data: { stock: newStock },
          });

          await tx.voucherMovement.create({
            data: {
              voucherId: voucher.id,
              type: "ADJUSTMENT",
              quantity: existingItem.quantity,
              previousStock,
              newStock,
              notes: `Pembatalan rekapan penjualan voucher #${existingItem.sale?.invoiceNumber || ""} (${existingItem.quantity} pcs dikembalikan ke stok)`,
              createdAt: existingItem.sale?.createdAt || new Date(),
            },
          });
        }
      }

      const saleId = existingItem.saleId;

      // Delete the sale item
      await tx.saleItem.delete({
        where: { id: saleItemId },
      });

      // Check remaining items in the parent sale
      const remainingItems = await tx.saleItem.findMany({
        where: { saleId },
      });

      if (remainingItems.length === 0) {
        // If sale has no more items, delete parent sale
        await tx.sale.delete({
          where: { id: saleId },
        });
      } else {
        // Recalculate parent sale totals (pertahankan diskon transaksi)
        const newTotal = remainingItems.reduce((sum, item) => sum + item.subtotal, 0);
        const existingDiscount = existingItem.sale?.discount || 0;
        const newFinal = Math.max(0, newTotal - existingDiscount);
        const updatePayload: any = {
          totalAmount: newTotal,
          finalAmount: newFinal,
        };
        if (existingItem.sale?.paymentMethod === "CASH") {
          updatePayload.cashGiven = Math.max(newFinal, existingItem.sale.cashGiven || newFinal);
          updatePayload.changeGiven = Math.max(0, updatePayload.cashGiven - newFinal);
        } else if (existingItem.sale?.paymentMethod === "QRIS" || existingItem.sale?.paymentMethod === "TRANSFER") {
          updatePayload.cashGiven = newFinal;
          updatePayload.changeGiven = 0;
        }
        await tx.sale.update({
          where: { id: saleId },
          data: updatePayload,
        });
      }
    });

    scheduleGoogleSheetsAutoSync([beforeSheetDate], "Hapus Penjualan Voucher");

    return NextResponse.json({
      success: true,
      message: "Pencatatan penjualan voucher berhasil dibatalkan dan stok telah dikembalikan ke katalog.",
    });
  } catch (error: any) {
    console.error("Delete Voucher Sale Item Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal membatalkan pencatatan penjualan voucher" },
      { status: error.statusCode || 400 }
    );
  }
}

