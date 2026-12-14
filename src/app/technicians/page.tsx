import React from "react";
import { getSession } from "@/lib/auth";
import { redirect } from "next/navigation";
import AppShell from "@/components/layout/AppShell";
import TechniciansClient from "@/app/technicians/TechniciansClient";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export default async function TechniciansPage() {
  const session = await getSession();

  if (!session) {
    redirect("/login");
  }

  if (session.role !== "OWNER") {
    redirect("/services");
  }

  const technicians = await (prisma as any).technician.findMany({
    orderBy: { name: "asc" },
    include: {
      serviceTypes: {
        where: { isActive: true },
        orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      },
      services: {
        select: {
          id: true,
          serviceFee: true,
          sparepartCost: true,
          technicianFee: true,
          storeProfit: true,
          status: true,
          paymentStatus: true,
          createdAt: true,
        },
      },
    },
  });

  const serializedTechs = technicians.map((tech: any) => {
    const activeServices = tech.services.filter(
      (s: any) => s.status !== "CANCELLED"
    );
    const paidServices = tech.services.filter(
      (s: any) => s.status === "COMPLETED" && s.paymentStatus === "PAID"
    );

    const totalRevenue = paidServices.reduce(
      (sum: number, s: any) => sum + (s.serviceFee || 0),
      0
    );
    const totalCommission = paidServices.reduce(
      (sum: number, s: any) => sum + (s.technicianFee || 0),
      0
    );
    const totalStoreProfit = paidServices.reduce(
      (sum: number, s: any) => sum + (s.storeProfit || 0),
      0
    );

    return {
      id: tech.id,
      name: tech.name,
      phone: tech.phone || "",
      address: tech.address || "",
      defaultPercentage: tech.defaultPercentage,
      hasServiceTypes: Boolean(tech.hasServiceTypes),
      sheetColumnLabel: tech.sheetColumnLabel || null,
      serviceTypes: (tech.serviceTypes || []).map((st: any) => ({
        id: st.id,
        name: st.name,
        percentage: st.percentage,
        sheetColumnLabel: st.sheetColumnLabel || null,
        sortOrder: st.sortOrder,
        isDefault: Boolean(st.isDefault),
      })),
      isActive: tech.isActive,
      createdAt: tech.createdAt.toISOString(),
      totalServicesCount: activeServices.length,
      completedCount: activeServices.filter((s: any) => s.status === "COMPLETED").length,
      pendingCount: activeServices.filter((s: any) => s.status !== "COMPLETED").length,
      totalRevenue,
      totalCommission,
      totalStoreProfit,
    };
  });

  return (
    <AppShell user={session}>
      <TechniciansClient
        initialTechnicians={serializedTechs}
        userRole={session.role}
        userName={session.name}
      />
    </AppShell>
  );
}
