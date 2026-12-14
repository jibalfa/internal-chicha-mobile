import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { z } from "zod";
import {
  createWIBDateTime,
  getWIBPeriodRange,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import { scheduleGoogleSheetsAutoSync } from "@/lib/googleSheetsSync";

export const dynamic = "force-dynamic";

const createExpenseSchema = z.object({
  date: z.string().optional(),
  category: z.enum([
    "ELECTRICITY",
    "INTERNET",
    "RENT",
    "OPERATIONAL",
    "TRANSPORT",
    "SALARY",
    "OTHER",
  ]).default("OPERATIONAL"),
  description: z.string().min(2, "Deskripsi pengeluaran minimal 2 karakter"),
  amount: z.number().min(1, "Nominal pengeluaran minimal Rp 1"),
  notes: z.string().optional().nullable(),
});

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const category = searchParams.get("category");
    const startDate = searchParams.get("startDate");
    const endDate = searchParams.get("endDate");

    const where: any = {};
    if (category && category !== "ALL") where.category = category;
    if (startDate && endDate) {
      const range = getWIBPeriodRange("CUSTOM", startDate, endDate);
      where.date = {
        gte: range.startDate,
        lte: range.endDate,
      };
    }

    const todayRange = getWIBPeriodRange("TODAY");
    const monthRange = getWIBPeriodRange("THIS_MONTH");

    const [expenses, totalCount, todayAgg, monthGroup] = await Promise.all([
      prisma.expense.findMany({
        where,
        include: {
          createdBy: { select: { id: true, name: true, role: true } },
        },
        orderBy: { date: "desc" },
        take: 300,
      }),
      prisma.expense.count(),
      prisma.expense.aggregate({
        where: { date: { gte: todayRange.startDate, lte: todayRange.endDate } },
        _sum: { amount: true },
        _count: { id: true },
      }),
      prisma.expense.groupBy({
        by: ["category"],
        where: { date: { gte: monthRange.startDate, lte: monthRange.endDate } },
        _sum: { amount: true },
        _count: { id: true },
      }),
    ]);

    const totalAmount = expenses.reduce((sum, e) => sum + e.amount, 0);
    const monthTotal = monthGroup.reduce((sum, g) => sum + (g._sum.amount || 0), 0);
    const monthCount = monthGroup.reduce((sum, g) => sum + g._count.id, 0);
    const topGroup = [...monthGroup].sort(
      (a, b) => (b._sum.amount || 0) - (a._sum.amount || 0)
    )[0];

    return NextResponse.json({
      expenses,
      totalAmount,
      summary: {
        totalCount,
        todayTotal: todayAgg._sum.amount || 0,
        todayCount: todayAgg._count.id || 0,
        monthTotal,
        monthCount,
        topCategory: topGroup?.category || null,
        topCategoryAmount: topGroup?._sum.amount || 0,
      },
    });
  } catch (error) {
    console.error("GET Expenses Error:", error);
    return NextResponse.json({ error: "Gagal mengambil data pengeluaran" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || (session.role !== "OWNER" && session.role !== "CASHIER")) {
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = createExpenseSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message }, { status: 400 });
    }

    const { date, category, description, amount, notes } = parsed.data;

    const dateCheck = validateTransactionDateWIB(date, session.role, "Tanggal pengeluaran");
    if (!dateCheck.ok) {
      return NextResponse.json({ error: dateCheck.error }, { status: dateCheck.status });
    }

    const resolvedDate = dateCheck.isBackdated ? createWIBDateTime(dateCheck.dateStr) : new Date();
    const finalNotes = dateCheck.isBackdated
      ? appendBackdateNote(notes?.trim() || null, dateCheck.dateStr, session.name || session.username || "Kasir")
      : notes?.trim() || null;

    const expense = await prisma.expense.create({
      data: {
        date: resolvedDate,
        category,
        description: description.trim(),
        amount,
        notes: finalNotes,
        createdById: session.userId,
      },
      include: {
        createdBy: { select: { id: true, name: true, role: true } },
      },
    });

    scheduleGoogleSheetsAutoSync(
      [expense.date],
      dateCheck.isBackdated ? "Pengeluaran Masa Lampau" : "Pengeluaran Baru"
    );

    return NextResponse.json({ success: true, expense }, { status: 201 });
  } catch (error) {
    console.error("POST Expense Error:", error);
    return NextResponse.json({ error: "Gagal mencatat pengeluaran" }, { status: 500 });
  }
}
