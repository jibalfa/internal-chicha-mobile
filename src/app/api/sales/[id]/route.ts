import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withDbRetry } from "@/lib/dbRetry";
import {
  getWIBDateString,
  getWIBTimeString,
  getWIBMonthStartDateString,
  createWIBDateTime,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import {
  getSaleEffectiveSheetDate,
  scheduleGoogleSheetsAutoSync,
} from "@/lib/googleSheetsSync";
import { z } from "zod";

const editSaleItemSchema = z.object({
  id: z.string().optional(),
  itemType: z.enum(["PRODUCT", "VOUCHER"]),
  productId: z.string().optional().nullable(),
  voucherId: z.string().optional().nullable(),
  itemName: z.string().min(1, "Nama item tidak boleh kosong"),
  quantity: z.number().int().min(1, "Kuantitas minimal 1"),
  unitPrice: z.number().min(0, "Harga satuan tidak boleh negatif"),
});

const editSaleSchema = z.object({
  items: z.array(editSaleItemSchema).min(1, "Minimal harus ada 1 item transaksi"),
  discount: z.number().min(0).default(0),
  paymentMethod: z.enum(["CASH", "TRANSFER", "QRIS", "CREDIT"]),
  cashGiven: z.number().min(0).optional(),
  notes: z.string().optional().nullable(),
  customerName: z.string().optional().nullable(),
  customerPhone: z.string().optional().nullable(),
  transactionDate: z.string().optional().nullable(),
  transactionTime: z.string().optional().nullable(),
  paidDate: z.string().optional().nullable(),
});

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const isOwner = session.role === "OWNER";

  try {
    const sale = await prisma.sale.findUnique({
      where: { id: params.id },
      include: {
        cashier: { select: { id: true, name: true } },
        customer: true,
        items: {
          include: {
            product: true,
            voucher: true,
          },
        },
      },
    });

    if (!sale) {
      return NextResponse.json({ error: "Transaksi tidak ditemukan" }, { status: 404 });
    }

    const sanitizedSale = isOwner
      ? sale
      : {
          ...sale,
          items: sale.items.map((it) => ({
            ...it,
            costPrice: 0,
            profit: 0,
            product: it.product ? { ...it.product, costPrice: 0 } : null,
            voucher: it.voucher ? { ...it.voucher, costPrice: 0 } : null,
          })),
        };

    return NextResponse.json({ sale: sanitizedSale });
  } catch (error) {
    return NextResponse.json({ error: "Gagal mengambil data transaksi" }, { status: 500 });
  }
}

/**
 * PUT: Edit Transaksi (Produk, Harga, Kuantitas, Diskon, Metode Pembayaran, Pelanggan, Catatan)
 * Otomatis menyinkronkan stok inventaris & voucher, mutasi kas, serta laporan/dashboard.
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = editSaleSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const {
      items,
      discount = 0,
      paymentMethod,
      cashGiven,
      notes,
      customerName,
      customerPhone,
      transactionDate,
      transactionTime,
      paidDate,
    } = parsed.data;

    let validatedTrxDate: string | null = null;
    if (transactionDate && transactionDate.trim()) {
      const check = validateTransactionDateWIB(transactionDate, session.role, "Tanggal transaksi");
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: check.status });
      }
      validatedTrxDate = check.dateStr;
    }

    let validatedPaidDate: string | null = null;
    if (paidDate && paidDate.trim()) {
      const check = validateTransactionDateWIB(paidDate, session.role, "Tanggal lunas");
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: check.status });
      }
      validatedPaidDate = check.dateStr;
    }

    let beforeSheetDate: string | null = null;

    const result = await withDbRetry(async () => {
      return await prisma.$transaction(async (tx) => {
        // 1. Ambil transaksi lama beserta item-itemnya
        const currentSale = await tx.sale.findUnique({
          where: { id: params.id },
          include: { items: true },
        });

        if (!currentSale) {
          throw new Error("Data transaksi tidak ditemukan");
        }
        beforeSheetDate = getSaleEffectiveSheetDate(currentSale);

        if (
          session.role !== "OWNER" &&
          getWIBDateString(currentSale.createdAt) < getWIBMonthStartDateString()
        ) {
          throw Object.assign(
            new Error("Kasir hanya dapat mengedit transaksi pada bulan berjalan (mulai tanggal 01)."),
            { statusCode: 403 }
          );
        }

        if (currentSale.paymentStatus === "CANCELLED") {
          throw new Error("Transaksi yang sudah dibatalkan tidak dapat diedit");
        }

        const resolvedCustomerName =
          customerName !== undefined ? customerName?.trim() || null : currentSale.customerName;

        if (paymentMethod === "CREDIT" && !resolvedCustomerName) {
          throw new Error("Nama pelanggan wajib diisi untuk metode Kredit / Nota");
        }

        // Catat stok awal sebelum edit & simpan HPP historis per produk/voucher agar margin lama tidak berubah
        const beforeProductStock = new Map<string, number>();
        const beforeVoucherStock = new Map<string, number>();
        const oldProductCost = new Map<string, number>();
        const oldVoucherCost = new Map<string, number>();

        for (const oldItem of currentSale.items) {
          if (oldItem.itemType === "PRODUCT" && oldItem.productId) {
            if (!oldProductCost.has(oldItem.productId)) {
              oldProductCost.set(oldItem.productId, oldItem.costPrice);
            }
            if (!beforeProductStock.has(oldItem.productId)) {
              const p = await tx.product.findUnique({ where: { id: oldItem.productId } });
              if (p) beforeProductStock.set(oldItem.productId, p.stock);
            }
          } else if (oldItem.itemType === "VOUCHER" && oldItem.voucherId) {
            if (!oldVoucherCost.has(oldItem.voucherId)) {
              oldVoucherCost.set(oldItem.voucherId, oldItem.costPrice);
            }
            if (!beforeVoucherStock.has(oldItem.voucherId)) {
              const v = await tx.voucher.findUnique({ where: { id: oldItem.voucherId } });
              if (v) beforeVoucherStock.set(oldItem.voucherId, v.stock);
            }
          }
        }

        // 2. Rollback stok lama (kembalikan kuantitas item lama ke inventaris)
        for (const oldItem of currentSale.items) {
          if (oldItem.itemType === "PRODUCT" && oldItem.productId) {
            await tx.product.update({
              where: { id: oldItem.productId },
              data: { stock: { increment: oldItem.quantity } },
            });
          } else if (oldItem.itemType === "VOUCHER" && oldItem.voucherId) {
            await tx.voucher.update({
              where: { id: oldItem.voucherId },
              data: { stock: { increment: oldItem.quantity } },
            });
          }
        }

        // 3. Verifikasi item baru & potong stok baru (aman terhadap duplikat ID baris)
        let subtotalTotal = 0;
        const verifiedItems: any[] = [];
        const touchedProductIds = new Set<string>(Array.from(beforeProductStock.keys()));
        const touchedVoucherIds = new Set<string>(Array.from(beforeVoucherStock.keys()));

        for (const newItem of items) {
          const itemSubtotal = newItem.unitPrice * newItem.quantity;
          subtotalTotal += itemSubtotal;

          if (newItem.itemType === "PRODUCT") {
            if (!newItem.productId) {
              throw new Error(`Product ID wajib diisi untuk "${newItem.itemName}"`);
            }
            const product = await tx.product.findUnique({ where: { id: newItem.productId } });
            if (!product) {
              throw new Error(`Produk "${newItem.itemName}" tidak ditemukan`);
            }
            if (!beforeProductStock.has(newItem.productId)) {
              beforeProductStock.set(newItem.productId, product.stock);
            }
            touchedProductIds.add(newItem.productId);

            if (product.stock < newItem.quantity) {
              throw new Error(
                `Stok produk "${product.name}" tidak mencukupi! Tersedia: ${product.stock}, diminta: ${newItem.quantity}`
              );
            }

            // Kurangi stok produk baru
            await tx.product.update({
              where: { id: newItem.productId },
              data: { stock: { decrement: newItem.quantity } },
            });

            const costPrice = oldProductCost.has(newItem.productId)
              ? oldProductCost.get(newItem.productId)!
              : product.costPrice;
            const profit = (newItem.unitPrice - costPrice) * newItem.quantity;

            verifiedItems.push({
              itemType: "PRODUCT",
              productId: newItem.productId,
              voucherId: null,
              itemName: newItem.itemName,
              quantity: newItem.quantity,
              costPrice,
              unitPrice: newItem.unitPrice,
              subtotal: itemSubtotal,
              profit,
            });
          } else if (newItem.itemType === "VOUCHER") {
            if (!newItem.voucherId) {
              throw new Error(`Voucher ID wajib diisi untuk "${newItem.itemName}"`);
            }
            const voucher = await tx.voucher.findUnique({ where: { id: newItem.voucherId } });
            if (!voucher) {
              throw new Error(`Voucher "${newItem.itemName}" tidak ditemukan`);
            }
            if (!beforeVoucherStock.has(newItem.voucherId)) {
              beforeVoucherStock.set(newItem.voucherId, voucher.stock);
            }
            touchedVoucherIds.add(newItem.voucherId);

            if (voucher.stock < newItem.quantity) {
              throw new Error(
                `Stok voucher "${voucher.operator} ${voucher.nominal}" tidak mencukupi! Tersedia: ${voucher.stock}, diminta: ${newItem.quantity}`
              );
            }

            // Kurangi stok voucher baru
            await tx.voucher.update({
              where: { id: newItem.voucherId },
              data: { stock: { decrement: newItem.quantity } },
            });

            const costPrice = oldVoucherCost.has(newItem.voucherId)
              ? oldVoucherCost.get(newItem.voucherId)!
              : voucher.costPrice;
            const profit = (newItem.unitPrice - costPrice) * newItem.quantity;

            verifiedItems.push({
              itemType: "VOUCHER",
              productId: null,
              voucherId: newItem.voucherId,
              itemName: newItem.itemName,
              quantity: newItem.quantity,
              costPrice,
              unitPrice: newItem.unitPrice,
              subtotal: itemSubtotal,
              profit,
            });
          }
        }

        // 3b. Catat audit trail mutasi inventaris & voucher untuk setiap selisih stok bersih
        for (const prodId of Array.from(touchedProductIds)) {
          const prevStock = beforeProductStock.get(prodId);
          const afterProd = await tx.product.findUnique({ where: { id: prodId } });
          if (prevStock !== undefined && afterProd && afterProd.stock !== prevStock) {
            await tx.inventoryMovement.create({
              data: {
                productId: prodId,
                type: "ADJUSTMENT",
                quantity: afterProd.stock - prevStock,
                previousStock: prevStock,
                newStock: afterProd.stock,
                referenceId: currentSale.invoiceNumber,
                notes: `Revisi Edit Nota #${currentSale.invoiceNumber}`,
                createdById: session.userId,
              },
            });
          }
        }

        for (const vcId of Array.from(touchedVoucherIds)) {
          const prevStock = beforeVoucherStock.get(vcId);
          const afterVc = await tx.voucher.findUnique({ where: { id: vcId } });
          if (prevStock !== undefined && afterVc && afterVc.stock !== prevStock) {
            await tx.voucherMovement.create({
              data: {
                voucherId: vcId,
                type: "ADJUSTMENT",
                quantity: afterVc.stock - prevStock,
                previousStock: prevStock,
                newStock: afterVc.stock,
                referenceId: currentSale.invoiceNumber,
                notes: `Revisi Edit Nota #${currentSale.invoiceNumber}`,
              },
            });
          }
        }

        // 4. Hapus item lama dan buat item baru
        await tx.saleItem.deleteMany({
          where: { saleId: params.id },
        });

        await tx.saleItem.createMany({
          data: verifiedItems.map((item) => ({
            ...item,
            saleId: params.id,
          })),
        });

        // 5. Hitung ulang total pembayaran, status, paidAt & paidMethod secara konsisten
        const finalAmount = Math.max(0, subtotalTotal - (discount || 0));
        let changeGiven = 0;
        let actualCashGiven = cashGiven !== undefined ? cashGiven : currentSale.cashGiven || finalAmount;
        let paymentStatus = "PAID";
        let resolvedPaidMethod: string | null = null;
        let resolvedPaidAt: Date | null = currentSale.paidAt;

        if (paymentMethod === "CASH") {
          actualCashGiven = cashGiven !== undefined ? cashGiven : Math.max(finalAmount, currentSale.cashGiven || 0);
          if (actualCashGiven < finalAmount) {
            throw new Error(
              `Uang tunai diterima (Rp ${actualCashGiven.toLocaleString("id-ID")}) kurang dari total tagihan (Rp ${finalAmount.toLocaleString("id-ID")})`
            );
          }
          changeGiven = actualCashGiven - finalAmount;
          paymentStatus = "PAID";
          resolvedPaidMethod = "CASH";
          resolvedPaidAt = currentSale.paidAt || new Date();
        } else if (paymentMethod === "CREDIT") {
          actualCashGiven = Math.min(Math.max(0, cashGiven !== undefined ? cashGiven : currentSale.cashGiven || 0), finalAmount);
          changeGiven = 0;
          paymentStatus = actualCashGiven >= finalAmount ? "PAID" : actualCashGiven > 0 ? "PARTIAL" : "UNPAID";
          const existingSettledMethod =
            currentSale.paidMethod && ["CASH", "TRANSFER", "QRIS"].includes(currentSale.paidMethod.toUpperCase())
              ? currentSale.paidMethod.toUpperCase()
              : "CASH";
          if (paymentStatus === "PAID") {
            resolvedPaidMethod = existingSettledMethod;
            resolvedPaidAt = currentSale.paidAt || new Date();
          } else if (paymentStatus === "PARTIAL") {
            resolvedPaidMethod = existingSettledMethod;
            resolvedPaidAt = currentSale.paidAt || null;
          } else {
            resolvedPaidMethod = null;
            resolvedPaidAt = null;
          }
        } else {
          // TRANSFER / QRIS
          actualCashGiven = finalAmount;
          changeGiven = 0;
          paymentStatus = "PAID";
          resolvedPaidMethod = paymentMethod;
          resolvedPaidAt = currentSale.paidAt || new Date();
        }

        // 6. Resolusi tanggal transaksi & pelunasan (masa lampau)
        const originalDateStr = getWIBDateString(currentSale.createdAt);
        const originalTimeStr = getWIBTimeString(currentSale.createdAt);
        const nextDateStr = validatedTrxDate || originalDateStr;
        const nextTimeStr =
          transactionTime && /^\d{2}:\d{2}(:\d{2})?$/.test(transactionTime.trim())
            ? transactionTime.trim().length === 5
              ? `${transactionTime.trim()}:00`
              : transactionTime.trim()
            : originalTimeStr;

        const hasDateOrTimeOverride = Boolean(validatedTrxDate || transactionTime?.trim());
        const resolvedCreatedAt = hasDateOrTimeOverride
          ? createWIBDateTime(nextDateStr, nextTimeStr)
          : currentSale.createdAt;

        if (paymentStatus === "PAID" || paymentStatus === "PARTIAL") {
          if (validatedPaidDate) {
            if (validatedPaidDate < nextDateStr) {
              throw new Error(
                `Tanggal pelunasan (${validatedPaidDate}) tidak boleh lebih awal dari tanggal transaksi (${nextDateStr}).`
              );
            }
            const paidTimeStr = currentSale.paidAt
              ? getWIBTimeString(currentSale.paidAt)
              : getWIBTimeString();
            resolvedPaidAt = createWIBDateTime(validatedPaidDate, paidTimeStr);
          } else if (hasDateOrTimeOverride && paymentMethod !== "CREDIT") {
            resolvedPaidAt = resolvedCreatedAt;
          } else if (hasDateOrTimeOverride && paymentStatus === "PAID" && !currentSale.paidAt) {
            resolvedPaidAt = resolvedCreatedAt;
          }
        }

        const baseNotes = notes !== undefined ? notes?.trim() || null : currentSale.notes;
        const isDateBackdated =
          nextDateStr !== originalDateStr && nextDateStr < getWIBDateString();
        const finalNotes = isDateBackdated
          ? appendBackdateNote(
              baseNotes,
              nextDateStr,
              session.name || session.username || "Kasir",
              "Edit Tanggal"
            )
          : baseNotes;

        // 7. Update data transaksi
        const updatedSale = await tx.sale.update({
          where: { id: params.id },
          data: {
            totalAmount: subtotalTotal,
            discount: discount || 0,
            finalAmount,
            paymentMethod,
            cashGiven: actualCashGiven,
            changeGiven,
            paymentStatus,
            paidMethod: resolvedPaidMethod,
            paidAt: resolvedPaidAt,
            createdAt: resolvedCreatedAt,
            notes: finalNotes,
            customerName: resolvedCustomerName,
            customerPhone: customerPhone !== undefined ? customerPhone?.trim() || null : currentSale.customerPhone,
          },
          include: {
            cashier: { select: { id: true, name: true } },
            customer: true,
            items: true,
          },
        });

        return updatedSale;
      });
    }, { operationName: "Edit Sale Transaction" });

    const isOwner = session.role === "OWNER";
    const sanitizedResult = isOwner
      ? result
      : {
          ...result,
          items: result.items.map((it: any) => ({ ...it, costPrice: 0, profit: 0 })),
        };

    scheduleGoogleSheetsAutoSync(
      [beforeSheetDate, getSaleEffectiveSheetDate(result)],
      "Edit Transaksi POS"
    );

    return NextResponse.json({
      success: true,
      message: "Transaksi berhasil diperbarui",
      sale: sanitizedResult,
    });
  } catch (error: any) {
    console.error("PUT Sale Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memperbarui transaksi" },
      { status: error.statusCode || 400 }
    );
  }
}

/**
 * DELETE: Pembatalan Transaksi (Void Sale)
 * Mengembalikan stok produk & voucher ke inventaris toko dan menandai status CANCELLED.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const reason = searchParams.get("reason")?.trim() || "Dibatalkan oleh kasir/owner";

    let beforeSheetDate: string | null = null;

    const result = await withDbRetry(async () => {
      return await prisma.$transaction(async (tx) => {
        const sale = await tx.sale.findUnique({
          where: { id: params.id },
          include: { items: true },
        });

        if (!sale) {
          throw new Error("Data transaksi tidak ditemukan");
        }
        beforeSheetDate = getSaleEffectiveSheetDate(sale);

        if (
          session.role !== "OWNER" &&
          getWIBDateString(sale.createdAt) < getWIBMonthStartDateString()
        ) {
          throw Object.assign(
            new Error("Kasir hanya dapat membatalkan transaksi pada bulan berjalan (mulai tanggal 01)."),
            { statusCode: 403 }
          );
        }

        if (sale.paymentStatus === "CANCELLED") {
          throw new Error("Transaksi ini sudah berstatus DIBATALKAN sebelumnya");
        }

        // 1. Kembalikan stok produk & catat mutasi RETURN
        for (const item of sale.items) {
          if (item.itemType === "PRODUCT" && item.productId) {
            const p = await tx.product.findUnique({ where: { id: item.productId } });
            if (p) {
              const prev = p.stock;
              const next = prev + item.quantity;
              await tx.product.update({
                where: { id: item.productId },
                data: { stock: next },
              });
              await tx.inventoryMovement.create({
                data: {
                  productId: item.productId,
                  type: "RETURN",
                  quantity: item.quantity,
                  previousStock: prev,
                  newStock: next,
                  referenceId: sale.invoiceNumber,
                  notes: `Batal Nota #${sale.invoiceNumber}: ${reason}`,
                  createdById: session.userId,
                },
              });
            }
          } else if (item.itemType === "VOUCHER" && item.voucherId) {
            const v = await tx.voucher.findUnique({ where: { id: item.voucherId } });
            if (v) {
              const prev = v.stock;
              const next = prev + item.quantity;
              await tx.voucher.update({
                where: { id: item.voucherId },
                data: { stock: next },
              });
              await tx.voucherMovement.create({
                data: {
                  voucherId: item.voucherId,
                  type: "ADJUSTMENT",
                  quantity: item.quantity,
                  previousStock: prev,
                  newStock: next,
                  referenceId: sale.invoiceNumber,
                  notes: `Batal Nota #${sale.invoiceNumber}: ${reason}`,
                },
              });
            }
          }
        }

        // 2. Tandai status CANCELLED
        const cancelledNotes = sale.notes
          ? `[DIBATALKAN: ${reason}] | ${sale.notes}`
          : `[DIBATALKAN: ${reason}]`;

        const updatedSale = await tx.sale.update({
          where: { id: params.id },
          data: {
            paymentStatus: "CANCELLED",
            notes: cancelledNotes,
          },
          include: {
            cashier: { select: { id: true, name: true } },
            items: true,
          },
        });

        return updatedSale;
      });
    }, { operationName: "Cancel Sale Transaction" });

    scheduleGoogleSheetsAutoSync([beforeSheetDate], "Batal Transaksi POS");

    return NextResponse.json({
      success: true,
      message: `Transaksi #${result.invoiceNumber} berhasil dibatalkan dan stok telah dikembalikan ke inventaris`,
      sale: result,
    });
  } catch (error: any) {
    console.error("DELETE / Cancel Sale Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal membatalkan transaksi" },
      { status: error.statusCode || 400 }
    );
  }
}
