import { prisma } from "@/lib/prisma";
import { withDbRetry } from "@/lib/dbRetry";
import { allocateSaleItemsNetRevenue } from "@/lib/calculations";
import { classifySaleItem } from "@/lib/itemClassification";
import { getWIBDateString, getWIBDayRange } from "@/lib/wibTime";

const INDONESIAN_MONTHS_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

export function getChichaSheetNameForDate(dateStr: string): string {
  const [yStr, mStr] = dateStr.split("-");
  const monthIdx = Math.max(0, Math.min(11, parseInt(mStr || "1", 10) - 1));
  const yearNum = parseInt(yStr || "2026", 10);
  return `Chicha Mobile (${INDONESIAN_MONTHS_SHORT[monthIdx]} ${yearNum})`;
}

export interface DailySheetRowPayload {
  date: string; // YYYY-MM-DD
  day: number; // 1..31
  sheetName: string;
  pulsa: number; // Col C
  voucherAqua: number; // Col D
  aksesoris: number; // Col E
  modalAksesoris: number; // Col F
  uangKeluar: number; // Col M
  pulsaTrxCount: number; // Col O
  serviceCount: number; // Col Q
  excludedServiceCount: number; // Teknisi yg tidak disync (mis. DA AN)
  technicianServices: Record<string, number>; // Map header row 43 -> total serviceFee
  unmappedTechnicians: string[];
}

export async function buildDailySheetPayload(dateStr: string): Promise<DailySheetRowPayload> {
  const { startOfDay, endOfDay } = getWIBDayRange(dateStr);
  const dayNum = parseInt(dateStr.split("-")[2] || "1", 10);
  const sheetName = getChichaSheetNameForDate(dateStr);

  return await withDbRetry(async () => {
    const [allTechs, sales, digitalTransactions, services, expenses] = await Promise.all([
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
      prisma.sale.findMany({
        where: {
          paymentStatus: "PAID",
          OR: [
            {
              paymentMethod: { not: "CREDIT" },
              createdAt: { gte: startOfDay, lte: endOfDay },
            },
            {
              paymentMethod: "CREDIT",
              paidAt: { gte: startOfDay, lte: endOfDay },
            },
            {
              paymentMethod: "CREDIT",
              paidAt: null,
              createdAt: { gte: startOfDay, lte: endOfDay },
            },
          ],
        },
        include: {
          items: {
            include: {
              product: { include: { category: true } },
              voucher: true,
            },
          },
        },
      }),
      prisma.digitalTransaction.findMany({
        where: {
          status: "SUCCESS",
          createdAt: { gte: startOfDay, lte: endOfDay },
        },
        select: { id: true, sellingPrice: true },
      }),
      (prisma as any).serviceRecord.findMany({
        where: {
          status: "COMPLETED",
          paymentStatus: "PAID",
          OR: [
            { completedAt: { gte: startOfDay, lte: endOfDay } },
            { completedAt: null, createdAt: { gte: startOfDay, lte: endOfDay } },
          ],
        },
        include: {
          technician: {
            include: {
              serviceTypes: { where: { isActive: true } },
            },
          },
          serviceType: true,
        },
      }),
      prisma.expense.findMany({
        where: { date: { gte: startOfDay, lte: endOfDay } },
        select: { amount: true },
      }),
    ]);

    // 1. Inisialisasi seluruh kolom teknisi terpetakan ke 0 agar revisi/pembatalan menghapus angka lama di sheet
    const technicianServices: Record<string, number> = {};
    for (const tech of allTechs) {
      if (tech.hasServiceTypes && tech.serviceTypes && tech.serviceTypes.length > 0) {
        for (const st of tech.serviceTypes) {
          if (st.sheetColumnLabel && st.sheetColumnLabel.trim()) {
            technicianServices[st.sheetColumnLabel.trim()] = 0;
          }
        }
      } else if (tech.sheetColumnLabel && tech.sheetColumnLabel.trim()) {
        technicianServices[tech.sheetColumnLabel.trim()] = 0;
      }
    }

    // 2. Penjualan POS & Voucher/Aqua (HANYA PAID)
    let voucherAqua = 0;
    let aksesoris = 0;
    let modalAksesoris = 0;

    for (const sale of sales) {
      const allocatedItems = allocateSaleItemsNetRevenue(sale);
      for (const item of allocatedItems) {
        const group = classifySaleItem({
          itemType: item.itemType,
          itemName: item.itemName,
          productType: item.product?.type,
          categoryName: item.product?.category?.name,
        });

        if (group === "VOUCHER_AQUA_TISU") {
          voucherAqua += item.netSubtotal;
        } else {
          aksesoris += item.netSubtotal;
          modalAksesoris += (item.costPrice || 0) * (item.quantity || 1);
        }
      }
    }

    // 3. Pulsa / Transaksi Digital (SUCCESS)
    const pulsa = digitalTransactions.reduce((sum, d) => sum + (d.sellingPrice || 0), 0);
    const pulsaTrxCount = digitalTransactions.length;

    // 4. Servis HP (COMPLETED & PAID, murni serviceFee sesuai konfirmasi user)
    let serviceCount = 0;
    let excludedServiceCount = 0;
    const unmappedSet = new Set<string>();

    for (const s of services) {
      let colLabel: string | null = null;

      if (s.serviceType?.sheetColumnLabel) {
        colLabel = s.serviceType.sheetColumnLabel.trim();
      } else if (s.technician?.hasServiceTypes && s.technician?.serviceTypes?.length > 0) {
        const matched =
          s.technician.serviceTypes.find(
            (st: any) => s.serviceTypeName && st.name.toLowerCase() === s.serviceTypeName.toLowerCase()
          ) ||
          s.technician.serviceTypes.find(
            (st: any) => Math.abs((st.percentage ?? -1) - (s.technicianPercentage ?? -2)) < 0.01
          );
        if (matched?.sheetColumnLabel) {
          colLabel = matched.sheetColumnLabel.trim();
        }
      } else if (s.technician?.sheetColumnLabel) {
        colLabel = s.technician.sheetColumnLabel.trim();
      }

      if (!colLabel) {
        excludedServiceCount += 1;
        if (s.technician?.name) {
          unmappedSet.add(s.technician.name);
        }
        continue;
      }

      technicianServices[colLabel] = (technicianServices[colLabel] || 0) + (s.serviceFee || 0);
      serviceCount += 1;
    }

    // 5. Pengeluaran / Uang Keluar
    const uangKeluar = expenses.reduce((sum, e) => sum + (e.amount || 0), 0);

    return {
      date: dateStr,
      day: dayNum,
      sheetName,
      pulsa: Math.round(pulsa),
      voucherAqua: Math.round(voucherAqua),
      aksesoris: Math.round(aksesoris),
      modalAksesoris: Math.round(modalAksesoris),
      uangKeluar: Math.round(uangKeluar),
      pulsaTrxCount,
      serviceCount,
      excludedServiceCount,
      technicianServices,
      unmappedTechnicians: Array.from(unmappedSet),
    };
  }, { operationName: `Build Google Sheet payload ${dateStr}` });
}

export interface SyncBatchResult {
  sheetName: string;
  dates: string[];
  status: "SUCCESS" | "FAILED" | "DRY_RUN";
  updatedDays?: number[];
  sheetCreated?: boolean;
  matchedColumns?: string[];
  missingHeaders?: string[];
  errorMessage?: string;
}

export async function syncDatesToGoogleSheets(
  dates: string[],
  opts: {
    triggerSource: "AUTO_CRON" | "MANUAL";
    triggeredBy: string;
    dryRun?: boolean;
  }
): Promise<{
  ok: boolean;
  dryRun: boolean;
  results: SyncBatchResult[];
  payloads: DailySheetRowPayload[];
}> {
  const uniqueDates = Array.from(new Set(dates)).sort();
  const payloads = await Promise.all(uniqueDates.map((d) => buildDailySheetPayload(d)));

  const grouped = new Map<string, DailySheetRowPayload[]>();
  for (const p of payloads) {
    if (!grouped.has(p.sheetName)) grouped.set(p.sheetName, []);
    grouped.get(p.sheetName)!.push(p);
  }

  const webhookUrl = process.env.GOOGLE_SHEETS_WEBHOOK_URL?.trim();
  const syncSecret = process.env.GOOGLE_SHEETS_SYNC_SECRET?.trim();

  if (!opts.dryRun && (!webhookUrl || !syncSecret)) {
    throw new Error(
      "GOOGLE_SHEETS_WEBHOOK_URL atau GOOGLE_SHEETS_SYNC_SECRET belum diisi di file .env server."
    );
  }

  const results: SyncBatchResult[] = [];
  let overallOk = true;

  for (const [sheetName, rows] of Array.from(grouped.entries())) {
    const targetDateLabel =
      rows.length === 1 ? rows[0].date : `${rows[0].date}..${rows[rows.length - 1].date}`;

    if (opts.dryRun) {
      await (prisma as any).sheetSyncLog.create({
        data: {
          targetDate: targetDateLabel,
          sheetName,
          triggerSource: opts.triggerSource,
          status: "DRY_RUN",
          summaryJson: JSON.stringify({ days: rows.map((r) => r.day), rowsCount: rows.length }),
          triggeredBy: opts.triggeredBy,
        },
      });
      results.push({
        sheetName,
        dates: rows.map((r) => r.date),
        status: "DRY_RUN",
        updatedDays: rows.map((r) => r.day),
      });
      continue;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);

    try {
      const res = await fetch(webhookUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: syncSecret,
          sheetName,
          autoCreateFromPrevious: true,
          rows,
        }),
        redirect: "follow",
        signal: controller.signal,
      });

      const rawText = await res.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        const preview = rawText.replace(/\s+/g, " ").slice(0, 140);
        throw new Error(
          `Webhook Apps Script mengembalikan non-JSON (HTTP ${res.status}). Pastikan Web App di-deploy dengan akses "Anyone" (Siapa saja). Preview: ${preview}`
        );
      }

      if (!res.ok || !parsed?.ok) {
        throw new Error(parsed?.error || `Apps Script gagal merespons (HTTP ${res.status})`);
      }

      await (prisma as any).sheetSyncLog.create({
        data: {
          targetDate: targetDateLabel,
          sheetName,
          triggerSource: opts.triggerSource,
          status: "SUCCESS",
          summaryJson: JSON.stringify({
            updatedDays: parsed.updatedDays || rows.map((r) => r.day),
            sheetCreated: Boolean(parsed.sheetCreated),
            matchedColumns: parsed.matchedColumns || [],
            missingHeaders: parsed.missingHeaders || [],
          }),
          triggeredBy: opts.triggeredBy,
        },
      });

      results.push({
        sheetName,
        dates: rows.map((r) => r.date),
        status: "SUCCESS",
        updatedDays: parsed.updatedDays || rows.map((r) => r.day),
        sheetCreated: Boolean(parsed.sheetCreated),
        matchedColumns: parsed.matchedColumns || [],
        missingHeaders: parsed.missingHeaders || [],
      });
    } catch (err: any) {
      overallOk = false;
      const errMsg = err?.name === "AbortError"
        ? "Timeout 25 detik menghubungi webhook Google Apps Script."
        : err?.message || "Gagal sinkronisasi ke Google Sheet";

      await (prisma as any).sheetSyncLog.create({
        data: {
          targetDate: targetDateLabel,
          sheetName,
          triggerSource: opts.triggerSource,
          status: "FAILED",
          errorMessage: errMsg,
          triggeredBy: opts.triggeredBy,
        },
      });

      results.push({
        sheetName,
        dates: rows.map((r) => r.date),
        status: "FAILED",
        errorMessage: errMsg,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: overallOk, dryRun: Boolean(opts.dryRun), results, payloads };
}

export function getMonthDatesUpToTodayWIB(monthStr: string): string[] {
  const [yStr, mStr] = monthStr.split("-");
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  if (isNaN(year) || isNaN(month) || month < 1 || month > 12) return [];

  const todayWIB = getWIBDateString();
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const result: string[] = [];

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (dateStr > todayWIB) break;
    result.push(dateStr);
  }
  return result;
}
