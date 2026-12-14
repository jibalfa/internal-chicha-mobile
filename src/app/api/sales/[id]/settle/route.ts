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

const settleSchema = z.object({
  paidMethod: z.enum(["CASH", "TRANSFER", "QRIS"]).default("CASH"),
  amount: z.number().min(0).optional(),
  notes: z.string().optional().nullable(),
  paidDate: z.string().optional().nullable(),
});

export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = settleSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const { paidMethod, amount, notes, paidDate } = parsed.data;

    const dateCheck = validateTransactionDateWIB(paidDate, session.role, "Tanggal pelunasan");
    if (!dateCheck.ok) {
      return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
    }

    const updatedSale = await withDbRetry(async () => {
      return await prisma.$transaction(async (tx) => {
        const sale = await tx.sale.findUnique({
          where: { id: params.id },
        });

        if (!sale) {
          throw new Error("Data transaksi nota/penjualan tidak ditemukan");
        }

        const currentSale = sale as any;
        if (currentSale.paymentStatus === "CANCELLED") {
          throw new Error("Transaksi yang sudah dibatalkan tidak dapat dilunasi");
        }
        if (currentSale.paymentStatus === "PAID") {
          throw new Error("Transaksi nota ini sudah lunas sebelumnya");
        }

        const createdDateStr = getWIBDateString(currentSale.createdAt);
        if (dateCheck.dateStr < createdDateStr) {
          throw new Error(
            `Tanggal pelunasan (${dateCheck.dateStr}) tidak boleh lebih awal dari tanggal transaksi nota (${createdDateStr}).`
          );
        }

        const resolvedPaidAt = dateCheck.isBackdated
          ? createWIBDateTime(dateCheck.dateStr, getWIBTimeString())
          : new Date();

        const remainingBalance = Math.max(0, currentSale.finalAmount - (currentSale.cashGiven || 0));
        const paymentAmount = amount !== undefined ? amount : remainingBalance;

        if (paymentAmount <= 0) {
          throw new Error("Nominal pelunasan harus lebih dari Rp 0");
        }

        const newCashGiven = Math.min(
          currentSale.finalAmount,
          (currentSale.cashGiven || 0) + paymentAmount
        );
        const isFullyPaid = newCashGiven >= currentSale.finalAmount;

        const baseNotes = notes?.trim()
          ? currentSale.notes
            ? `${currentSale.notes} | Pelunasan: ${notes.trim()}`
            : `Pelunasan: ${notes.trim()}`
          : currentSale.notes;
        const finalNotes = dateCheck.isBackdated
          ? appendBackdateNote(
              baseNotes,
              dateCheck.dateStr,
              session.name || session.username || "Kasir",
              "Pelunasan Mundur"
            )
          : baseNotes;

        return await (tx.sale.update as any)({
          where: { id: params.id },
          data: {
            cashGiven: newCashGiven,
            paymentStatus: isFullyPaid ? "PAID" : "PARTIAL",
            paidAt: resolvedPaidAt,
            paidMethod: paidMethod,
            notes: finalNotes,
          },
          include: {
            customer: true,
            cashier: { select: { id: true, name: true } },
            items: true,
          },
        });
      });
    }, { operationName: "Settle Credit Sale" });

    scheduleGoogleSheetsAutoSync(
      [getSaleEffectiveSheetDate(updatedSale)],
      "Pelunasan Piutang POS"
    );

    return NextResponse.json({
      success: true,
      message: "Pembayaran piutang berhasil dicatat",
      sale: updatedSale,
    });
  } catch (error: any) {
    console.error("Settle Credit Sale Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal mencatat pelunasan piutang" },
      { status: 400 }
    );
  }
}
