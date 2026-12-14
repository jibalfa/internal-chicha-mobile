import React from "react";
import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import AppShell from "@/components/layout/AppShell";
import VoucherClient from "./VoucherClient";
import { prisma } from "@/lib/prisma";
import { sortVouchers } from "@/lib/voucher-sort";
import { getWIBTodayRange } from "@/lib/wibTime";
import { classifySaleItem } from "@/lib/itemClassification";

export const dynamic = "force-dynamic";

export default async function VouchersPage() {
  const session = await getSession();

  if (!session) {
    redirect("/login");
  }

  const { startDate: startOfDay, endDate: endOfDay } = getWIBTodayRange();

  const [vouchers, movements, todaySales] = await Promise.all([
    prisma.voucher.findMany({
      where: { isActive: true },
      orderBy: [{ operator: "asc" }, { costPrice: "asc" }],
    }),
    prisma.voucherMovement.findMany({
      include: {
        voucher: {
          select: {
            id: true,
            operator: true,
            nominal: true,
            costPrice: true,
            sellingPrice: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 60,
    }),
    prisma.saleItem.findMany({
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
        voucher: true,
        product: {
          include: {
            category: true,
          },
        },
        sale: {
          select: {
            id: true,
            invoiceNumber: true,
            createdAt: true,
            paymentMethod: true,
            paymentStatus: true,
            notes: true,
            cashier: {
              select: { id: true, name: true },
            },
          },
        },
      },
      orderBy: { id: "desc" },
    }),
  ]);

  const isOwner = session.role === "OWNER";
  const sanitizedVouchers = isOwner
    ? vouchers
    : vouchers.map((v) => ({ ...v, costPrice: 0 }));

  const sortedVouchers = sortVouchers(sanitizedVouchers);

  const sanitizedMovements = isOwner
    ? movements
    : movements.map((m) => ({
        ...m,
        voucher: m.voucher ? { ...m.voucher, costPrice: 0 } : m.voucher,
      }));

  const voucherGroupTodaySales = todaySales.filter(
    (s: any) =>
      classifySaleItem({
        itemType: s.itemType,
        itemName: s.itemName,
        productType: s.product?.type,
        categoryName: s.product?.category?.name,
      }) === "VOUCHER_AQUA_TISU"
  );

  const sanitizedTodaySales = isOwner
    ? voucherGroupTodaySales
    : voucherGroupTodaySales.map((s: any) => ({
        ...s,
        costPrice: 0,
        profit: 0,
        voucher: s.voucher ? { ...s.voucher, costPrice: 0 } : s.voucher,
        product: s.product ? { ...s.product, costPrice: 0 } : s.product,
      }));

  return (
    <AppShell user={session}>
      <VoucherClient
        initialVouchers={JSON.parse(JSON.stringify(sortedVouchers))}
        initialMovements={JSON.parse(JSON.stringify(sanitizedMovements))}
        initialTodaySales={JSON.parse(JSON.stringify(sanitizedTodaySales))}
        userRole={session.role}
      />
    </AppShell>
  );
}
