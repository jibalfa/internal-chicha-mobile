import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { calculateDigitalProfit } from "@/lib/calculations";
import {
  createWIBDateTime,
  getWIBDateString,
  getWIBMonthStartDateString,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import {
  getDigitalEffectiveSheetDate,
  scheduleGoogleSheetsAutoSync,
} from "@/lib/googleSheetsSync";
import { z } from "zod";

const updateDigitalTransactionSchema = z.object({
  status: z.enum(["PENDING", "SUCCESS", "FAILED", "REFUNDED"]).optional(),
  category: z.string().optional(),
  nominal: z.number().min(0).optional(),
  adminFee: z.number().min(0).optional(),
  paymentMethod: z.enum(["CASH", "QRIS"]).optional(),
  destinationNumber: z.string().optional(),
  notes: z.string().optional(),
  date: z.string().optional(), // YYYY-MM-DD
  time: z.string().optional(), // HH:mm
});

export const dynamic = "force-dynamic";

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
    const parsed = updateDigitalTransactionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const {
      status,
      category,
      nominal,
      adminFee,
      paymentMethod,
      destinationNumber,
      notes,
      date,
      time,
    } = parsed.data;

    const existing = await prisma.digitalTransaction.findUnique({
      where: { id: params.id },
      include: { digitalProduct: true },
    });

    if (!existing) {
      return NextResponse.json({ error: "Transaksi tidak ditemukan" }, { status: 404 });
    }

    if (
      session.role !== "OWNER" &&
      getWIBDateString(existing.createdAt) < getWIBMonthStartDateString()
    ) {
      return NextResponse.json(
        { error: "Kasir hanya dapat mengoreksi transaksi digital pada bulan berjalan (mulai tanggal 01)." },
        { status: 403 }
      );
    }

    let validatedDateStr: string | null = null;
    if (date && date.trim()) {
      const dateCheck = validateTransactionDateWIB(date, session.role, "Tanggal transaksi digital");
      if (!dateCheck.ok) {
        return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
      }
      validatedDateStr = dateCheck.dateStr;
    }

    let targetProductId = existing.digitalProductId;
    if (category) {
      const cleanCat = category.trim().toUpperCase();
      let genericProduct = await prisma.digitalProduct.findFirst({
        where: { category: cleanCat },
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
      }
      targetProductId = genericProduct.id;
    }

    // Determine updated financial values (derive fallback adminFee dari sellingPrice - costPrice jika profit sebelumnya 0 karena FAILED)
    const newStatus = status || existing.status;
    const cleanNominal = nominal !== undefined ? Number(nominal) : existing.costPrice;
    const existingAdminFee =
      existing.profit > 0
        ? existing.profit
        : Math.max(0, existing.sellingPrice - existing.costPrice);
    const cleanAdminFee = adminFee !== undefined ? Number(adminFee) : existingAdminFee;

    const costPrice = cleanNominal;
    const sellingPrice = cleanNominal + cleanAdminFee;
    const profit = calculateDigitalProfit(sellingPrice, costPrice, newStatus);

    // Determine updated date / createdAt
    // Transaksi yang dikoreksi WAJIB tetap berada pada tanggal transaksi tersebut, bukan tanggal saat melakukan koreksi.
    let newCreatedAt = existing.createdAt;
    if (validatedDateStr) {
      newCreatedAt = createWIBDateTime(validatedDateStr, time);
    }

    const baseNotes = notes !== undefined ? notes.trim() || null : existing.notes;
    const isBackdatedChange =
      validatedDateStr &&
      validatedDateStr !== getWIBDateString(existing.createdAt) &&
      validatedDateStr < getWIBDateString();
    const finalNotes = isBackdatedChange
      ? appendBackdateNote(
          baseNotes,
          validatedDateStr!,
          session.name || session.username || "Kasir",
          "Edit Tanggal"
        )
      : baseNotes;

    const beforeSheetDate = getDigitalEffectiveSheetDate(existing);

    const updated = await prisma.digitalTransaction.update({
      where: { id: params.id },
      data: {
        digitalProductId: targetProductId,
        costPrice,
        sellingPrice,
        profit,
        paymentMethod: paymentMethod !== undefined ? paymentMethod : (existing as any).paymentMethod,
        status: newStatus,
        destinationNumber: destinationNumber !== undefined ? (destinationNumber.trim() || "-") : existing.destinationNumber,
        notes: finalNotes,
        createdAt: newCreatedAt,
      } as any,
      include: {
        digitalProduct: true,
        cashier: { select: { id: true, name: true } },
      },
    });

    scheduleGoogleSheetsAutoSync(
      [beforeSheetDate, getDigitalEffectiveSheetDate(updated)],
      "Edit Pulsa/Digital"
    );

    return NextResponse.json({ success: true, transaction: updated });
  } catch (error: any) {
    console.error("Update Digital Transaction Error:", error);
    return NextResponse.json(
      { error: error?.message || "Gagal memperbarui transaksi digital" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const existing = await prisma.digitalTransaction.findUnique({
      where: { id: params.id },
    });

    if (!existing) {
      return NextResponse.json({ error: "Transaksi tidak ditemukan" }, { status: 404 });
    }

    if (
      session.role !== "OWNER" &&
      getWIBDateString(existing.createdAt) < getWIBMonthStartDateString()
    ) {
      return NextResponse.json(
        { error: "Kasir hanya dapat membatalkan transaksi digital pada bulan berjalan (mulai tanggal 01)." },
        { status: 403 }
      );
    }

    await prisma.digitalTransaction.delete({
      where: { id: params.id },
    });

    scheduleGoogleSheetsAutoSync(
      [getDigitalEffectiveSheetDate(existing)],
      "Hapus Pulsa/Digital"
    );

    return NextResponse.json({ success: true, message: "Transaksi digital berhasil dibatalkan / dihapus" });
  } catch (error) {
    console.error("DELETE Digital Transaction Error:", error);
    return NextResponse.json(
      { error: "Gagal menghapus transaksi digital" },
      { status: 500 }
    );
  }
}
