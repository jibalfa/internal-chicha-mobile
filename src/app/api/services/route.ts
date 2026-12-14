import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  getWIBDateString,
  getWIBTimeString,
  createWIBDateTime,
  validateTransactionDateWIB,
  appendBackdateNote,
} from "@/lib/wibTime";
import {
  getServiceEffectiveSheetDate,
  scheduleGoogleSheetsAutoSync,
} from "@/lib/googleSheetsSync";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const search = searchParams.get("search") || "";
    const technicianId = searchParams.get("technicianId") || "";
    const status = searchParams.get("status") || "";
    const paymentStatus = searchParams.get("paymentStatus") || "";
    const startDateParam = searchParams.get("startDate");
    const endDateParam = searchParams.get("endDate");

    const where: any = {};

    if (search.trim()) {
      where.OR = [
        { serviceNumber: { contains: search.trim(), mode: "insensitive" } },
        { deviceType: { contains: search.trim(), mode: "insensitive" } },
        { issue: { contains: search.trim(), mode: "insensitive" } },
        { customerName: { contains: search.trim(), mode: "insensitive" } },
        { customerPhone: { contains: search.trim(), mode: "insensitive" } },
      ];
    }

    if (technicianId) {
      where.technicianId = technicianId;
    }

    if (status && status !== "ALL") {
      where.status = status;
    }

    if (paymentStatus && paymentStatus !== "ALL") {
      where.paymentStatus = paymentStatus;
    }

    if (startDateParam || endDateParam) {
      where.createdAt = {};
      if (startDateParam) {
        const sStr = startDateParam.includes("T") ? startDateParam.split("T")[0] : startDateParam;
        where.createdAt.gte = new Date(`${sStr}T00:00:00.000+07:00`);
      }
      if (endDateParam) {
        const eStr = endDateParam.includes("T") ? endDateParam.split("T")[0] : endDateParam;
        where.createdAt.lte = new Date(`${eStr}T23:59:59.999+07:00`);
      }
    }

    const services = await (prisma as any).serviceRecord.findMany({
      where,
      include: {
        technician: {
          select: { id: true, name: true, phone: true, defaultPercentage: true, hasServiceTypes: true },
        },
        serviceType: {
          select: { id: true, name: true, sheetColumnLabel: true },
        },
        cashier: {
          select: { id: true, name: true, username: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    const isOwner = session.role === "OWNER";
    const sanitizedServices = isOwner
      ? services
      : services.map((s: any) => ({
          ...s,
          technicianPercentage: 0,
          technicianFee: 0,
          storeProfit: 0,
          technician: s.technician
            ? { id: s.technician.id, name: s.technician.name }
            : null,
        }));

    return NextResponse.json(sanitizedServices);
  } catch (error: any) {
    console.error("GET Services Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memuat data servis" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const body = await request.json();
    const {
      deviceType,
      issue,
      serviceFee,
      sparepartCost = 0,
      technicianId,
      serviceTypeId,
      technicianPercentage,
      customerName,
      customerPhone,
      status = "COMPLETED",
      paymentStatus = "PAID",
      paymentMethod = "CASH",
      notes,
      serviceDate,
      completedDate,
    } = body;

    if (!deviceType || !deviceType.trim()) {
      return NextResponse.json(
        { error: "Tipe HP wajib diisi" },
        { status: 400 }
      );
    }

    if (!issue || !issue.trim()) {
      return NextResponse.json(
        { error: "Kendala / Kerusakan wajib diisi" },
        { status: 400 }
      );
    }

    if (!technicianId) {
      return NextResponse.json(
        { error: "Pemilihan Teknisi wajib dipilih" },
        { status: 400 }
      );
    }

    const fee = parseFloat(serviceFee);
    if (isNaN(fee) || fee <= 0) {
      return NextResponse.json(
        { error: "Biaya jasa servis harus berupa angka positif" },
        { status: 400 }
      );
    }

    const svcDateCheck = validateTransactionDateWIB(serviceDate, session.role, "Tanggal servis masuk");
    if (!svcDateCheck.ok) {
      return NextResponse.json({ error: svcDateCheck.error }, { status: svcDateCheck.status });
    }

    const finalStatus = status || "COMPLETED";
    let completedCheck: { ok: true; dateStr: string; isBackdated: boolean } | null = null;
    if (finalStatus === "COMPLETED") {
      const targetCompletedRaw = completedDate && String(completedDate).trim() ? completedDate : svcDateCheck.dateStr;
      const check = validateTransactionDateWIB(targetCompletedRaw, session.role, "Tanggal servis selesai");
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: check.status });
      }
      if (check.dateStr < svcDateCheck.dateStr) {
        return NextResponse.json(
          { error: `Tanggal selesai/bayar (${check.dateStr}) tidak boleh lebih awal dari tanggal masuk servis (${svcDateCheck.dateStr}).` },
          { status: 400 }
        );
      }
      completedCheck = check;
    }

    const timeNowWIB = getWIBTimeString();
    const resolvedCreatedAt = svcDateCheck.isBackdated
      ? createWIBDateTime(svcDateCheck.dateStr, timeNowWIB)
      : new Date();
    const resolvedCompletedAt =
      finalStatus === "COMPLETED" && completedCheck
        ? completedCheck.isBackdated
          ? createWIBDateTime(completedCheck.dateStr, timeNowWIB)
          : new Date()
        : null;

    const actorName = session.name || session.username || "Kasir";
    let finalNotes: string | null = notes ? notes.trim() : null;
    if (completedCheck?.isBackdated || svcDateCheck.isBackdated) {
      const stampDate = completedCheck?.isBackdated ? completedCheck.dateStr : svcDateCheck.dateStr;
      finalNotes = appendBackdateNote(finalNotes, stampDate, actorName);
    }

    const partCost = Math.max(0, parseFloat(sparepartCost) || 0);

    // Get technician + active serviceTypes
    const technician = await (prisma as any).technician.findUnique({
      where: { id: technicianId },
      include: {
        serviceTypes: {
          where: { isActive: true },
          orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
        },
      },
    });

    if (!technician) {
      return NextResponse.json(
        { error: "Teknisi yang dipilih tidak ditemukan" },
        { status: 404 }
      );
    }

    let resolvedServiceTypeId: string | null = null;
    let resolvedServiceTypeName: string | null = null;
    let effectiveDefaultPct = technician.defaultPercentage ?? 50;

    if (technician.hasServiceTypes) {
      const activeTypes: any[] = technician.serviceTypes || [];
      if (activeTypes.length > 0) {
        if (!serviceTypeId || !String(serviceTypeId).trim()) {
          return NextResponse.json(
            { error: `Pilih jenis servis untuk teknisi ${technician.name} terlebih dahulu.` },
            { status: 400 }
          );
        }
        const matchedType = activeTypes.find((st) => st.id === serviceTypeId);
        if (!matchedType) {
          return NextResponse.json(
            { error: `Jenis servis yang dipilih tidak valid untuk teknisi ${technician.name}.` },
            { status: 400 }
          );
        }
        resolvedServiceTypeId = matchedType.id;
        resolvedServiceTypeName = matchedType.name;
        effectiveDefaultPct = matchedType.percentage;
      }
    }

    const isOwner = session.role === "OWNER";
    const pct =
      isOwner && technicianPercentage !== undefined && technicianPercentage !== null
        ? Math.min(100, Math.max(0, parseFloat(technicianPercentage)))
        : effectiveDefaultPct;

    // Calculation:
    // netServicePool = serviceFee - sparepartCost
    // technicianFee = netServicePool * (technicianPercentage / 100)
    // storeProfit = serviceFee - sparepartCost - technicianFee
    const netPool = Math.max(0, fee - partCost);
    const techFee = Math.round(netPool * (pct / 100));
    const storeProfit = fee - partCost - techFee;

    // Generate unique service number in WIB: SRV-YYYYMMDD-XXXX (collision-safe after deletes & concurrent writes)
    const datePrefix = `SRV-${svcDateCheck.dateStr.replace(/-/g, "")}`;

    let newService: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const latestToday = await (prisma as any).serviceRecord.findFirst({
        where: {
          serviceNumber: { startsWith: `${datePrefix}-` },
        },
        orderBy: { serviceNumber: "desc" },
        select: { serviceNumber: true },
      });

      const lastSeq = latestToday?.serviceNumber
        ? parseInt(latestToday.serviceNumber.split("-").pop() || "0", 10) || 0
        : 0;
      const serviceNumber = `${datePrefix}-${String(lastSeq + 1 + attempt).padStart(4, "0")}`;

      try {
        newService = await (prisma as any).serviceRecord.create({
          data: {
            serviceNumber,
            deviceType: deviceType.trim(),
            issue: issue.trim(),
            serviceFee: fee,
            sparepartCost: partCost,
            technicianPercentage: pct,
            technicianFee: techFee,
            storeProfit,
            technicianId,
            serviceTypeId: resolvedServiceTypeId,
            serviceTypeName: resolvedServiceTypeName,
            customerName: customerName ? customerName.trim() : null,
            customerPhone: customerPhone ? customerPhone.trim() : null,
            status: finalStatus,
            paymentStatus: paymentStatus || "PAID",
            paymentMethod: paymentMethod || "CASH",
            notes: finalNotes,
            cashierId: session.userId,
            createdAt: resolvedCreatedAt,
            completedAt: resolvedCompletedAt,
          },
          include: {
            technician: {
              select: { id: true, name: true, phone: true, defaultPercentage: true },
            },
            serviceType: {
              select: { id: true, name: true, sheetColumnLabel: true },
            },
            cashier: { select: { id: true, name: true, username: true } },
          },
        });
        break;
      } catch (err: any) {
        if (err?.code === "P2002" && attempt < 4) {
          continue;
        }
        throw err;
      }
    }

    const responseData = isOwner
      ? newService
      : {
          ...newService,
          technicianPercentage: 0,
          technicianFee: 0,
          storeProfit: 0,
          technician: newService.technician
            ? { id: newService.technician.id, name: newService.technician.name }
            : null,
        };

    scheduleGoogleSheetsAutoSync(
      [getServiceEffectiveSheetDate(newService)],
      completedCheck?.isBackdated || svcDateCheck.isBackdated ? "Servis Masa Lampau" : "Servis HP Baru"
    );

    return NextResponse.json(responseData, { status: 201 });
  } catch (error: any) {
    console.error("POST Service Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal mencatat servis HP" },
      { status: 500 }
    );
  }
}
