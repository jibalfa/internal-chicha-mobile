import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { z } from "zod";
import {
  createWIBDateTime,
  getWIBDateString,
  getWIBMonthStartDateString,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import { scheduleGoogleSheetsAutoSync } from "@/lib/googleSheetsSync";

export const dynamic = "force-dynamic";

const updateExpenseSchema = z.object({
  date: z.string().optional(),
  category: z.enum([
    "ELECTRICITY",
    "INTERNET",
    "RENT",
    "OPERATIONAL",
    "TRANSPORT",
    "SALARY",
    "OTHER",
  ]).optional(),
  description: z.string().min(2, "Deskripsi pengeluaran minimal 2 karakter").optional(),
  amount: z.number().min(1, "Nominal pengeluaran minimal Rp 1").optional(),
  notes: z.string().optional().nullable(),
});

function canModifyExpense(
  session: { userId: string; role: string },
  expense: { createdById: string | null; date: Date }
) {
  if (session.role === "OWNER") return true;
  if (session.role !== "CASHIER") return false;
  const isOwnerRecord = expense.createdById === session.userId;
  const isCurrentMonthWIB = getWIBDateString(expense.date) >= getWIBMonthStartDateString();
  return isOwnerRecord && isCurrentMonthWIB;
}

export async function PUT(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const existing = await prisma.expense.findUnique({ where: { id: params.id } });
    if (!existing) {
      return NextResponse.json({ error: "Pengeluaran tidak ditemukan" }, { status: 404 });
    }

    if (!canModifyExpense(session, existing)) {
      return NextResponse.json(
        { error: "Kasir hanya dapat mengubah pengeluaran yang dicatat sendiri pada bulan berjalan (mulai tanggal 01). Hubungi Owner untuk perubahan bulan sebelumnya." },
        { status: 403 }
      );
    }

    const body = await request.json();
    const parsed = updateExpenseSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const updateData: any = { ...parsed.data };
    if (parsed.data.date && parsed.data.date.trim()) {
      const dateCheck = validateTransactionDateWIB(parsed.data.date, session.role, "Tanggal pengeluaran");
      if (!dateCheck.ok) {
        return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
      }
      updateData.date = createWIBDateTime(dateCheck.dateStr);
      if (dateCheck.isBackdated && dateCheck.dateStr !== getWIBDateString(existing.date)) {
        const baseNotes =
          typeof updateData.notes === "string" ? updateData.notes.trim() || null : existing.notes;
        updateData.notes = appendBackdateNote(
          baseNotes,
          dateCheck.dateStr,
          session.name || session.username || "Kasir",
          "Edit Tanggal"
        );
      }
    }
    if (typeof updateData.description === "string") {
      updateData.description = updateData.description.trim();
    }
    if (typeof updateData.notes === "string") {
      updateData.notes = updateData.notes.trim() || null;
    }

    const updated = await prisma.expense.update({
      where: { id: params.id },
      data: updateData,
      include: {
        createdBy: { select: { id: true, name: true, role: true } },
      },
    });

    scheduleGoogleSheetsAutoSync([existing.date, updated.date], "Edit Pengeluaran");

    return NextResponse.json({ success: true, expense: updated });
  } catch (error) {
    console.error("PUT Expense Error:", error);
    return NextResponse.json({ error: "Gagal memperbarui pengeluaran" }, { status: 500 });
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
    const existing = await prisma.expense.findUnique({ where: { id: params.id } });
    if (!existing) {
      return NextResponse.json({ error: "Pengeluaran tidak ditemukan" }, { status: 404 });
    }

    if (!canModifyExpense(session, existing)) {
      return NextResponse.json(
        { error: "Kasir hanya dapat menghapus pengeluaran yang dicatat sendiri pada bulan berjalan (mulai tanggal 01). Hubungi Owner untuk menghapus riwayat bulan sebelumnya." },
        { status: 403 }
      );
    }

    await prisma.expense.delete({ where: { id: params.id } });
    scheduleGoogleSheetsAutoSync([existing.date], "Hapus Pengeluaran");
    return NextResponse.json({ success: true, message: "Pengeluaran berhasil dihapus" });
  } catch (error) {
    return NextResponse.json({ error: "Gagal menghapus pengeluaran" }, { status: 500 });
  }
}
