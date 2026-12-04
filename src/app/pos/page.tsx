import React from "react";
import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import AppShell from "@/components/layout/AppShell";
import PosClient from "./PosClient";
import { prisma } from "@/lib/prisma";
import { getStoreSettings } from "@/lib/storeSettings";
import { sortVouchers } from "@/lib/voucher-sort";

export const dynamic = "force-dynamic";

export default async function PosPage() {
  const session = await getSession();

  if (!session) {
    redirect("/login");
  }

  const [products, vouchers, storeSetting, customers] = await Promise.all([
    prisma.product.findMany({
      where: { isActive: true },
      include: { category: true },
      orderBy: { name: "asc" },
    }),
    prisma.voucher.findMany({
      where: { isActive: true },
      orderBy: [{ operator: "asc" }, { costPrice: "asc" }],
    }),
    getStoreSettings().catch(() => null),
    (prisma as any).customer.findMany({
      orderBy: { name: "asc" },
      take: 100,
    }),
  ]);

  const isOwner = session.role === "OWNER";
  const sanitizedProducts = isOwner
    ? products
    : products.map((p) => ({ ...p, costPrice: 0 }));
  const sanitizedVouchers = isOwner
    ? vouchers
    : vouchers.map((v) => ({ ...v, costPrice: 0 }));

  return (
    <AppShell user={session}>
      <PosClient
        initialProducts={JSON.parse(JSON.stringify(sanitizedProducts))}
        initialVouchers={JSON.parse(JSON.stringify(sortVouchers(sanitizedVouchers)))}
        initialCustomers={JSON.parse(JSON.stringify(customers))}
        cashierName={session.name}
        userRole={session.role}
        initialStoreSetting={storeSetting ? JSON.parse(JSON.stringify(storeSetting)) : null}
      />
    </AppShell>
  );
}
