import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getWIBDateString, shiftWIBDateString } from "@/lib/wibTime";
import {
  getGoogleSheetsAutoSyncStartDate,
  getMonthDatesUpToTodayWIB,
  getPendingAutoSyncDates,
  getUnrecoveredFailedSyncDates,
  isGoogleSheetsAutoSyncEnabled,
  syncDatesToGoogleSheets,
} from "@/lib/googleSheetsSync";

export const dynamic = "force-dynamic";

function isValidSyncSecretHeader(provided: string | null): boolean {
  const expected = process.env.GOOGLE_SHEETS_SYNC_SECRET?.trim();
  if (!expected || !provided) return false;
  const a = Buffer.from(provided.trim(), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function GET() {
  const session = await getSession();
  if (!session || session.role !== "OWNER") {
    return NextResponse.json({ error: "Akses ditolak. Khusus Owner." }, { status: 403 });
  }

  try {
    const webhookUrl = process.env.GOOGLE_SHEETS_WEBHOOK_URL?.trim() || "";
    const syncSecret = process.env.GOOGLE_SHEETS_SYNC_SECRET?.trim() || "";
    let webhookHost: string | null = null;
    if (webhookUrl) {
      try {
        webhookHost = new URL(webhookUrl).hostname;
      } catch {
        webhookHost = "invalid-url";
      }
    }

    const [recentLogs, technicians] = await Promise.all([
      (prisma as any).sheetSyncLog.findMany({
        orderBy: { createdAt: "desc" },
        take: 15,
      }),
      (prisma as any).technician.findMany({
        where: { isActive: true },
        orderBy: { name: "asc" },
        include: {
          serviceTypes: {
            where: { isActive: true },
            orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
          },
        },
      }),
    ]);

    const mappedColumns: Array<{ label: string; technicianName: string }> = [];
    const excludedTechnicians: string[] = [];

    for (const t of technicians) {
      if (t.hasServiceTypes && t.serviceTypes?.length > 0) {
        for (const st of t.serviceTypes) {
          if (st.sheetColumnLabel?.trim()) {
            mappedColumns.push({
              label: st.sheetColumnLabel.trim(),
              technicianName: `${t.name} (${st.name} ${st.percentage}%)`,
            });
          } else {
            excludedTechnicians.push(`${t.name} (${st.name})`);
          }
        }
      } else if (t.sheetColumnLabel?.trim()) {
        mappedColumns.push({
          label: t.sheetColumnLabel.trim(),
          technicianName: `${t.name} (${t.defaultPercentage}%)`,
        });
      } else {
        excludedTechnicians.push(t.name);
      }
    }

    return NextResponse.json({
      configured: Boolean(webhookUrl && syncSecret),
      hasWebhookUrl: Boolean(webhookUrl),
      hasSyncSecret: Boolean(syncSecret),
      autoSyncEnabled: isGoogleSheetsAutoSyncEnabled(),
      autoSyncStartDate: getGoogleSheetsAutoSyncStartDate(),
      pendingAutoSyncDates: getPendingAutoSyncDates(),
      webhookHost,
      mappedColumns,
      excludedTechnicians,
      recentLogs,
    });
  } catch (error: any) {
    console.error("GET Google Sheets Sync Status Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal memuat status sinkronisasi Google Sheet" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  const headerSecret = request.headers.get("x-sync-secret");
  const isCronAuthorized = isValidSyncSecretHeader(headerSecret);

  const session = isCronAuthorized ? null : await getSession();
  const isOwnerAuthorized = Boolean(session && session.role === "OWNER");

  if (!isCronAuthorized && !isOwnerAuthorized) {
    return NextResponse.json(
      { error: "Unauthorized. Diperlukan sesi Owner atau x-sync-secret yang valid." },
      { status: 401 }
    );
  }

  try {
    let body: any = {};
    try {
      body = await request.json();
    } catch {
      body = {};
    }

    const mode = String(body?.mode || "YESTERDAY").toUpperCase();
    const dryRun = Boolean(body?.dryRun);
    const todayWIB = getWIBDateString();
    let targetDates: string[] = [];

    if (mode === "YESTERDAY") {
      const yesterdayWIB = shiftWIBDateString(todayWIB, -1);
      let recoveryDates: string[] = [];
      try {
        recoveryDates = await getUnrecoveredFailedSyncDates();
      } catch (recoveryErr) {
        console.error("getUnrecoveredFailedSyncDates fallback:", recoveryErr);
        recoveryDates = [];
      }
      targetDates = Array.from(new Set([yesterdayWIB, ...recoveryDates])).sort();
    } else if (mode === "DATE") {
      const d = String(body?.date || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        return NextResponse.json({ error: "Parameter date harus format YYYY-MM-DD." }, { status: 400 });
      }
      if (d > todayWIB) {
        return NextResponse.json(
          { error: `Tanggal ${d} melebihi hari ini (${todayWIB} WIB).` },
          { status: 400 }
        );
      }
      targetDates = [d];
    } else if (mode === "MONTH") {
      const m = String(body?.month || todayWIB.slice(0, 7)).trim();
      if (!/^\d{4}-\d{2}$/.test(m)) {
        return NextResponse.json({ error: "Parameter month harus format YYYY-MM." }, { status: 400 });
      }
      targetDates = getMonthDatesUpToTodayWIB(m);
      if (targetDates.length === 0) {
        return NextResponse.json(
          { error: `Bulan ${m} belum memiliki tanggal aktif hingga hari ini (${todayWIB}).` },
          { status: 400 }
        );
      }
    } else {
      return NextResponse.json({ error: `Mode sync "${mode}" tidak dikenal.` }, { status: 400 });
    }

    const syncResult = await syncDatesToGoogleSheets(targetDates, {
      triggerSource: isCronAuthorized ? "AUTO_CRON" : "MANUAL",
      triggeredBy: isCronAuthorized ? "Sumopod Cron" : session?.name || session?.username || "Owner",
      dryRun,
    });

    if (!syncResult.ok) {
      const firstErr = syncResult.results.find((r) => r.status === "FAILED")?.errorMessage;
      return NextResponse.json(
        {
          success: false,
          error: firstErr || "Sebagian atau seluruh sync Google Sheet gagal.",
          ...syncResult,
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      ...syncResult,
    });
  } catch (error: any) {
    console.error("POST Google Sheets Sync Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal menyinkronkan laporan ke Google Sheet" },
      { status: 500 }
    );
  }
}
