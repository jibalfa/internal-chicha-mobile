import React from "react";
import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import AppShell from "@/components/layout/AppShell";
import ExpensesClient from "./ExpensesClient";
import { prisma } from "@/lib/prisma";
import { getWIBPeriodRange } from "@/lib/wibTime";

export const dynamic = "force-dynamic";

export default async function ExpensesPage() {
  const session = await getSession();

  if (!session) {
    redirect("/login");
  }

  if (session.role !== "OWNER" && session.role !== "CASHIER") {
    redirect("/dashboard");
  }

  const todayRange = getWIBPeriodRange("TODAY");
  const monthRange = getWIBPeriodRange("THIS_MONTH");

  const [expenses, totalCount, todayAgg, monthGroup] = await Promise.all([
    prisma.expense.findMany({
      include: {
        createdBy: {
          select: { id: true, name: true, role: true },
        },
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

  const monthTotal = monthGroup.reduce((sum, g) => sum + (g._sum.amount || 0), 0);
  const monthCount = monthGroup.reduce((sum, g) => sum + g._count.id, 0);
  const topGroup = [...monthGroup].sort(
    (a, b) => (b._sum.amount || 0) - (a._sum.amount || 0)
  )[0];

  const initialSummary = {
    totalCount,
    todayTotal: todayAgg._sum.amount || 0,
    todayCount: todayAgg._count.id || 0,
    monthTotal,
    monthCount,
    topCategory: topGroup?.category || null,
    topCategoryAmount: topGroup?._sum.amount || 0,
  };

  return (
    <AppShell user={session}>
      <ExpensesClient
        initialExpenses={JSON.parse(JSON.stringify(expenses))}
        initialSummary={initialSummary}
        userRole={session.role}
        currentUserId={session.userId}
      />
    </AppShell>
  );
}
