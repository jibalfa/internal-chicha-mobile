import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session || session.role !== "OWNER") {
    return NextResponse.json({ error: "Akses ditolak. Khusus Owner." }, { status: 403 });
  }

  try {
    const technician = await (prisma as any).technician.findUnique({
      where: { id: params.id },
      include: {
        serviceTypes: {
          where: { isActive: true },
          orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        },
        services: {
          orderBy: { createdAt: "desc" },
          include: {
            cashier: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (!technician) {
      return NextResponse.json(
        { error: "Teknisi tidak ditemukan" },
        { status: 404 }
      );
    }

    return NextResponse.json(technician);
  } catch (error: any) {
    console.error("GET Technician Detail Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memuat detail teknisi" },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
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
      isActive,
      hasServiceTypes,
      sheetColumnLabel,
      serviceTypes,
    } = body;

    const existing = await (prisma as any).technician.findUnique({
      where: { id: params.id },
      include: {
        serviceTypes: {
          include: {
            _count: { select: { services: true } },
          },
        },
      },
    });

    if (!existing) {
      return NextResponse.json({ error: "Teknisi tidak ditemukan" }, { status: 404 });
    }

    const nextHasServiceTypes =
      hasServiceTypes !== undefined ? Boolean(hasServiceTypes) : Boolean(existing.hasServiceTypes);

    let cleanTypes: Array<{
      id?: string;
      name: string;
      percentage: number;
      sheetColumnLabel: string | null;
      sortOrder: number;
      isDefault: boolean;
    }> | null = null;

    if (nextHasServiceTypes && serviceTypes !== undefined) {
      if (!Array.isArray(serviceTypes) || serviceTypes.length === 0) {
        return NextResponse.json(
          { error: "Minimal harus ada 1 jenis servis saat mode multi-tarif aktif." },
          { status: 400 }
        );
      }
      cleanTypes = [];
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
          id: raw?.id ? String(raw.id) : undefined,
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

    const updateData: any = {};
    if (name !== undefined) updateData.name = name.trim();
    if (phone !== undefined) updateData.phone = phone ? phone.trim() : null;
    if (address !== undefined) updateData.address = address ? address.trim() : null;
    if (defaultPercentage !== undefined) {
      const pct = parseFloat(defaultPercentage);
      updateData.defaultPercentage = isNaN(pct) ? 50 : Math.min(100, Math.max(0, pct));
    }
    if (nextHasServiceTypes && cleanTypes && cleanTypes.length > 0) {
      const def = cleanTypes.find((t) => t.isDefault) || cleanTypes[0];
      updateData.defaultPercentage = def.percentage;
    }
    if (hasServiceTypes !== undefined) {
      updateData.hasServiceTypes = nextHasServiceTypes;
    }
    if (sheetColumnLabel !== undefined) {
      updateData.sheetColumnLabel = nextHasServiceTypes
        ? null
        : sheetColumnLabel
        ? String(sheetColumnLabel).trim() || null
        : null;
    } else if (nextHasServiceTypes && existing.sheetColumnLabel) {
      updateData.sheetColumnLabel = null;
    }
    if (isActive !== undefined) updateData.isActive = Boolean(isActive);

    const updated = await prisma.$transaction(async (tx) => {
      if (cleanTypes !== null) {
        const existingTypes: any[] = existing.serviceTypes || [];
        const matchedExistingIds = new Set<string>();

        for (const incoming of cleanTypes) {
          let target = incoming.id
            ? existingTypes.find((e) => e.id === incoming.id)
            : undefined;
          if (!target) {
            target = existingTypes.find(
              (e) => !matchedExistingIds.has(e.id) && e.name.trim().toLowerCase() === incoming.name.toLowerCase()
            );
          }

          if (target) {
            matchedExistingIds.add(target.id);
            await (tx as any).technicianServiceType.update({
              where: { id: target.id },
              data: {
                name: incoming.name,
                percentage: incoming.percentage,
                sheetColumnLabel: incoming.sheetColumnLabel,
                sortOrder: incoming.sortOrder,
                isDefault: incoming.isDefault,
                isActive: true,
              },
            });
          } else {
            await (tx as any).technicianServiceType.create({
              data: {
                technicianId: params.id,
                name: incoming.name,
                percentage: incoming.percentage,
                sheetColumnLabel: incoming.sheetColumnLabel,
                sortOrder: incoming.sortOrder,
                isDefault: incoming.isDefault,
                isActive: true,
              },
            });
          }
        }

        for (const oldRow of existingTypes) {
          if (!matchedExistingIds.has(oldRow.id)) {
            if ((oldRow._count?.services || 0) > 0) {
              await (tx as any).technicianServiceType.update({
                where: { id: oldRow.id },
                data: { isActive: false, isDefault: false },
              });
            } else {
              await (tx as any).technicianServiceType.delete({
                where: { id: oldRow.id },
              });
            }
          }
        }
      }

      return await (tx as any).technician.update({
        where: { id: params.id },
        data: updateData,
        include: {
          serviceTypes: {
            where: { isActive: true },
            orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
          },
        },
      });
    });

    return NextResponse.json(updated);
  } catch (error: any) {
    console.error("PUT Technician Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memperbarui data teknisi" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session || session.role !== "OWNER") {
    return NextResponse.json({ error: "Akses ditolak. Khusus Owner." }, { status: 403 });
  }

  try {
    const serviceCount = await (prisma as any).serviceRecord.count({
      where: { technicianId: params.id },
    });

    if (serviceCount > 0) {
      // If has history, soft delete / toggle inactive instead of hard delete
      await (prisma as any).technician.update({
        where: { id: params.id },
        data: { isActive: false },
      });
      return NextResponse.json({
        message: "Teknisi dinonaktifkan karena memiliki riwayat servis terkait",
      });
    }

    await (prisma as any).technician.delete({
      where: { id: params.id },
    });

    return NextResponse.json({ message: "Teknisi berhasil dihapus" });
  } catch (error: any) {
    console.error("DELETE Technician Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal menghapus data teknisi" },
      { status: 500 }
    );
  }
}
