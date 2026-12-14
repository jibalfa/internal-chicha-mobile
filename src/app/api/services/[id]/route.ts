import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  getWIBDateString,
  getWIBTimeString,
  getWIBMonthStartDateString,
  createWIBDateTime,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import {
  getServiceEffectiveSheetDate,
  scheduleGoogleSheetsAutoSync,
} from "@/lib/googleSheetsSync";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const service = await (prisma as any).serviceRecord.findUnique({
      where: { id: params.id },
      include: {
        technician: true,
        cashier: { select: { id: true, name: true, username: true } },
      },
    });

    if (!service) {
      return NextResponse.json(
        { error: "Data servis tidak ditemukan" },
        { status: 404 }
      );
    }

    const isOwner = session.role === "OWNER";
    const responseData = isOwner
      ? service
      : {
          ...service,
          technicianPercentage: 0,
          technicianFee: 0,
          storeProfit: 0,
          technician: service.technician
            ? { id: service.technician.id, name: service.technician.name }
            : null,
        };

    return NextResponse.json(responseData);
  } catch (error: any) {
    console.error("GET Service Detail Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memuat detail servis" },
      { status: 500 }
    );
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const existing = await (prisma as any).serviceRecord.findUnique({
      where: { id: params.id },
    });

    if (!existing) {
      return NextResponse.json(
        { error: "Data servis tidak ditemukan" },
        { status: 404 }
      );
    }

    if (
      session.role !== "OWNER" &&
      getWIBDateString(existing.createdAt) < getWIBMonthStartDateString()
    ) {
      return NextResponse.json(
        { error: "Kasir hanya dapat mengedit servis pada bulan berjalan (mulai tanggal 01)." },
        { status: 403 }
      );
    }

    const {
      deviceType,
      issue,
      serviceFee,
      sparepartCost,
      technicianId,
      serviceTypeId,
      technicianPercentage,
      customerName,
      customerPhone,
      status,
      paymentStatus,
      paymentMethod,
      notes,
      serviceDate,
      completedDate,
    } = body;

    const isOwner = session.role === "OWNER";
    const fee =
      serviceFee !== undefined ? parseFloat(serviceFee) : existing.serviceFee;
    if (isNaN(fee) || fee <= 0) {
      return NextResponse.json(
        { error: "Biaya jasa servis harus berupa angka positif" },
        { status: 400 }
      );
    }
    const partCost =
      sparepartCost !== undefined
        ? Math.max(0, parseFloat(sparepartCost) || 0)
        : existing.sparepartCost;

    const targetTechnicianId = technicianId || existing.technicianId;
    const targetTechnician = await (prisma as any).technician.findUnique({
      where: { id: targetTechnicianId },
      include: {
        serviceTypes: {
          where: { isActive: true },
          orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        },
      },
    });

    let resolvedServiceTypeId: string | null = existing.serviceTypeId || null;
    let resolvedServiceTypeName: string | null = existing.serviceTypeName || null;
    let matchedServiceTypePct: number | null = null;

    if (targetTechnician?.hasServiceTypes) {
      const activeTypes: any[] = targetTechnician.serviceTypes || [];
      if (activeTypes.length > 0) {
        const candidateTypeId =
          serviceTypeId !== undefined
            ? serviceTypeId
            : targetTechnicianId === existing.technicianId
            ? existing.serviceTypeId
            : null;
        if (candidateTypeId) {
          const matchedType = activeTypes.find((st) => st.id === candidateTypeId);
          if (!matchedType) {
            return NextResponse.json(
              { error: `Jenis servis tidak valid untuk teknisi ${targetTechnician.name}.` },
              { status: 400 }
            );
          }
          resolvedServiceTypeId = matchedType.id;
          resolvedServiceTypeName = matchedType.name;
          matchedServiceTypePct = matchedType.percentage;
        } else if (technicianId && technicianId !== existing.technicianId) {
          return NextResponse.json(
            { error: `Pilih jenis servis untuk teknisi ${targetTechnician.name}.` },
            { status: 400 }
          );
        }
      }
    } else if (technicianId || serviceTypeId !== undefined) {
      resolvedServiceTypeId = null;
      resolvedServiceTypeName = null;
    }

    let pct = existing.technicianPercentage;
    if (isOwner && technicianPercentage !== undefined && technicianPercentage !== null) {
      const parsedPct = parseFloat(technicianPercentage);
      if (!isNaN(parsedPct)) {
        pct = Math.min(100, Math.max(0, parsedPct));
      }
    } else if (matchedServiceTypePct !== null && (serviceTypeId !== undefined || (technicianId && technicianId !== existing.technicianId))) {
      pct = matchedServiceTypePct;
    } else if (technicianId && technicianId !== existing.technicianId && targetTechnician) {
      pct = targetTechnician.defaultPercentage ?? 50;
    }

    const netPool = Math.max(0, fee - partCost);
    const techFee = Math.round(netPool * (pct / 100));
    const storeProfit = fee - partCost - techFee;

    const nextStatus = status || existing.status;
    const nextPaymentStatus = paymentStatus || existing.paymentStatus;

    let validatedServiceDateStr: string | null = null;
    if (serviceDate !== undefined && serviceDate !== null && String(serviceDate).trim() !== "") {
      const check = validateTransactionDateWIB(String(serviceDate), session.role, "Tanggal servis masuk");
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: check.status });
      }
      validatedServiceDateStr = check.dateStr;
    }

    let validatedCompletedDateStr: string | null = null;
    if (completedDate !== undefined && completedDate !== null && String(completedDate).trim() !== "") {
      const check = validateTransactionDateWIB(String(completedDate), session.role, "Tanggal servis selesai");
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: check.status });
      }
      validatedCompletedDateStr = check.dateStr;
    }

    const originalCreatedDateStr = getWIBDateString(existing.createdAt);
    const resolvedCreatedDateStr = validatedServiceDateStr || originalCreatedDateStr;
    if (nextStatus === "COMPLETED" && validatedCompletedDateStr && validatedCompletedDateStr < resolvedCreatedDateStr) {
      return NextResponse.json(
        { error: `Tanggal selesai/bayar (${validatedCompletedDateStr}) tidak boleh lebih awal dari tanggal masuk servis (${resolvedCreatedDateStr}).` },
        { status: 400 }
      );
    }

    const updateData: any = {
      deviceType: deviceType !== undefined ? deviceType.trim() : existing.deviceType,
      issue: issue !== undefined ? issue.trim() : existing.issue,
      serviceFee: fee,
      sparepartCost: partCost,
      technicianPercentage: pct,
      technicianFee: techFee,
      storeProfit,
      technicianId: targetTechnicianId,
      serviceTypeId: resolvedServiceTypeId,
      serviceTypeName: resolvedServiceTypeName,
      customerName: customerName !== undefined ? (customerName ? customerName.trim() : null) : existing.customerName,
      customerPhone: customerPhone !== undefined ? (customerPhone ? customerPhone.trim() : null) : existing.customerPhone,
      status: nextStatus,
      paymentStatus: nextPaymentStatus,
      paymentMethod: paymentMethod || existing.paymentMethod,
      notes: notes !== undefined ? (notes ? notes.trim() : null) : existing.notes,
    };

    if (validatedServiceDateStr && validatedServiceDateStr !== originalCreatedDateStr) {
      updateData.createdAt = createWIBDateTime(validatedServiceDateStr, getWIBTimeString(existing.createdAt));
    }

    if (nextStatus !== "COMPLETED") {
      updateData.completedAt = null;
    } else if (validatedCompletedDateStr) {
      const timeStr = existing.completedAt ? getWIBTimeString(existing.completedAt) : getWIBTimeString();
      updateData.completedAt = createWIBDateTime(validatedCompletedDateStr, timeStr);
    } else if (
      existing.status !== "COMPLETED" ||
      (existing.paymentStatus !== "PAID" && nextPaymentStatus === "PAID") ||
      !existing.completedAt
    ) {
      updateData.completedAt = new Date();
    }

    const todayWIB = getWIBDateString();
    const targetBackdateStamp =
      (validatedCompletedDateStr && validatedCompletedDateStr < todayWIB && (!existing.completedAt || validatedCompletedDateStr !== getWIBDateString(existing.completedAt)))
        ? validatedCompletedDateStr
        : validatedServiceDateStr && validatedServiceDateStr < todayWIB && validatedServiceDateStr !== originalCreatedDateStr
        ? validatedServiceDateStr
        : null;

    if (targetBackdateStamp) {
      updateData.notes = appendBackdateNote(
        updateData.notes,
        targetBackdateStamp,
        session.name || session.username || "Kasir",
        "Edit Tanggal"
      );
    }

    const beforeSheetDate = getServiceEffectiveSheetDate(existing);

    const updated = await (prisma as any).serviceRecord.update({
      where: { id: params.id },
      data: updateData,
      include: {
        technician: true,
        serviceType: { select: { id: true, name: true, sheetColumnLabel: true } },
        cashier: { select: { id: true, name: true } },
      },
    });

    const responseData = isOwner
      ? updated
      : {
          ...updated,
          technicianPercentage: 0,
          technicianFee: 0,
          storeProfit: 0,
          technician: updated.technician
            ? { id: updated.technician.id, name: updated.technician.name }
            : null,
        };

    scheduleGoogleSheetsAutoSync(
      [beforeSheetDate, getServiceEffectiveSheetDate(updated)],
      "Edit Servis HP"
    );

    return NextResponse.json(responseData);
  } catch (error: any) {
    console.error("PUT Service Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memperbarui data servis" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: { id: string } }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (session.role !== "OWNER") {
    return NextResponse.json(
      { error: "Akses ditolak. Khusus Owner." },
      { status: 403 }
    );
  }

  try {
    const deleted = await (prisma as any).serviceRecord.delete({
      where: { id: params.id },
    });

    scheduleGoogleSheetsAutoSync(
      [getServiceEffectiveSheetDate(deleted)],
      "Hapus Servis HP"
    );

    return NextResponse.json({ message: "Data servis berhasil dihapus" });
  } catch (error: any) {
    console.error("DELETE Service Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal menghapus data servis" },
      { status: 500 }
    );
  }
}
