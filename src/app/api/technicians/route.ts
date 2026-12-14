import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Non-owner (Cashier) only receives active technician id, name & non-sensitive serviceType dropdown options
  if (session.role !== "OWNER") {
    try {
      const activeTechs = await (prisma as any).technician.findMany({
        where: { isActive: true },
        orderBy: { name: "asc" },
        select: {
          id: true,
          name: true,
          hasServiceTypes: true,
          serviceTypes: {
            where: { isActive: true },
            orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
            select: {
              id: true,
              name: true,
              isDefault: true,
              sortOrder: true,
            },
          },
        },
      });
      return NextResponse.json(activeTechs);
    } catch (error: any) {
      return NextResponse.json(
        { error: error.message || "Gagal memuat teknisi" },
        { status: 500 }
      );
    }
  }

  try {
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

    const data = technicians.map((tech: any) => {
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
        createdAt: tech.createdAt,
        totalServicesCount: activeServices.length,
        completedCount: activeServices.filter((s: any) => s.status === "COMPLETED").length,
        pendingCount: activeServices.filter((s: any) => s.status !== "COMPLETED").length,
        totalRevenue,
        totalCommission,
        totalStoreProfit,
      };
    });

    return NextResponse.json(data);
  } catch (error: any) {
    console.error("GET Technicians Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memuat data teknisi" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session || session.role !== "OWNER") {
    return NextResponse.json({ error: "Akses ditolak. Khusus Owner." }, { status: 403 });
  }

  try {
    const body = await request.json();
    const {
      name,
      phone,
      address,
      defaultPercentage,
      hasServiceTypes = false,
      sheetColumnLabel,
      serviceTypes = [],
    } = body;

    if (!name || !name.trim()) {
      return NextResponse.json(
        { error: "Nama teknisi wajib diisi" },
        { status: 400 }
      );
    }

    const enableMulti = Boolean(hasServiceTypes);
    let cleanTypes: Array<{
      name: string;
      percentage: number;
      sheetColumnLabel: string | null;
      sortOrder: number;
      isDefault: boolean;
    }> = [];

    if (enableMulti) {
      if (!Array.isArray(serviceTypes) || serviceTypes.length === 0) {
        return NextResponse.json(
          { error: "Minimal harus ada 1 jenis servis jika mode multi-tarif diaktifkan." },
          { status: 400 }
        );
      }
      const seenNames = new Set<string>();
      for (let idx = 0; idx < serviceTypes.length; idx++) {
        const raw = serviceTypes[idx];
        const stName = String(raw?.name || "").trim();
        if (!stName) {
          return NextResponse.json(
            { error: `Nama jenis servis baris #${idx + 1} wajib diisi.` },
            { status: 400 }
          );
        }
        const key = stName.toLowerCase();
        if (seenNames.has(key)) {
          return NextResponse.json(
            { error: `Nama jenis servis "${stName}" tidak boleh duplikat.` },
            { status: 400 }
          );
        }
        seenNames.add(key);
        const stPct = parseFloat(raw?.percentage);
        if (isNaN(stPct) || stPct < 0 || stPct > 100) {
          return NextResponse.json(
            { error: `Persentase jenis servis "${stName}" harus 0% - 100%.` },
            { status: 400 }
          );
        }
        cleanTypes.push({
          name: stName,
          percentage: stPct,
          sheetColumnLabel: raw?.sheetColumnLabel ? String(raw.sheetColumnLabel).trim() || null : null,
          sortOrder: idx + 1,
          isDefault: Boolean(raw?.isDefault),
        });
      }
      if (!cleanTypes.some((t) => t.isDefault)) {
        cleanTypes[0].isDefault = true;
      }
    }

    const pct = parseFloat(defaultPercentage);
    const defaultTypePct = cleanTypes.find((t) => t.isDefault)?.percentage ?? cleanTypes[0]?.percentage;
    const validPct = enableMulti && defaultTypePct !== undefined
      ? defaultTypePct
      : isNaN(pct)
      ? 50
      : Math.min(100, Math.max(0, pct));

    const newTechnician = await prisma.$transaction(async (tx) => {
      return await (tx as any).technician.create({
        data: {
          name: name.trim(),
          phone: phone ? phone.trim() : null,
          address: address ? address.trim() : null,
          defaultPercentage: validPct,
          hasServiceTypes: enableMulti,
          sheetColumnLabel: enableMulti
            ? null
            : sheetColumnLabel
            ? String(sheetColumnLabel).trim() || null
            : null,
          isActive: true,
          ...(enableMulti
            ? {
                serviceTypes: {
                  create: cleanTypes.map((st) => ({
                    name: st.name,
                    percentage: st.percentage,
                    sheetColumnLabel: st.sheetColumnLabel,
                    sortOrder: st.sortOrder,
                    isDefault: st.isDefault,
                    isActive: true,
                  })),
                },
              }
            : {}),
        },
        include: {
          serviceTypes: {
            where: { isActive: true },
            orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
          },
        },
      });
    });

    return NextResponse.json(newTechnician, { status: 201 });
  } catch (error: any) {
    console.error("POST Technician Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal menambahkan data teknisi" },
      { status: 500 }
    );
  }
}
