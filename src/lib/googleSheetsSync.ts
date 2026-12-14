import { prisma } from "@/lib/prisma";
import { withDbRetry } from "@/lib/dbRetry";
import { allocateSaleItemsNetRevenue } from "@/lib/calculations";
import { classifySaleItem } from "@/lib/itemClassification";
import { getWIBDateString, getWIBDayRange, shiftWIBDateString } from "@/lib/wibTime";

export const DEFAULT_AUTO_SYNC_START_DATE = "2026-12-14";

export function getGoogleSheetsAutoSyncStartDate(): string {
  const raw = process.env.GOOGLE_SHEETS_AUTO_SYNC_START_DATE?.trim();
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return raw;
  }
  return DEFAULT_AUTO_SYNC_START_DATE;
}

export function isGoogleSheetsAutoSyncEnabled(): boolean {
  const webhookUrl = process.env.GOOGLE_SHEETS_WEBHOOK_URL?.trim();
  const syncSecret = process.env.GOOGLE_SHEETS_SYNC_SECRET?.trim();
  if (!webhookUrl || !syncSecret) return false;
  return process.env.GOOGLE_SHEETS_AUTO_SYNC_ENABLED?.trim().toLowerCase() !== "false";
}

export function getAutoSyncDebounceMs(): number {
  const parsed = parseInt(process.env.GOOGLE_SHEETS_AUTO_SYNC_DEBOUNCE_MS || "", 10);
  if (isNaN(parsed)) return 3500;
  return Math.min(30000, Math.max(100, parsed));
}

export function getAutoSyncRetryDelayMs(): number {
  const parsed = parseInt(process.env.GOOGLE_SHEETS_AUTO_SYNC_RETRY_MS || "", 10);
  if (isNaN(parsed)) return 15000;
  return Math.min(60000, Math.max(200, parsed));
}

export function getSaleEffectiveSheetDate(
  sale:
    | {
        paymentStatus?: string | null;
        paymentMethod?: string | null;
        paidAt?: Date | string | null;
        createdAt?: Date | string | null;
      }
    | null
    | undefined
): string | null {
  if (!sale || sale.paymentStatus !== "PAID") return null;
  if (sale.paymentMethod === "CREDIT") {
    const target = sale.paidAt || sale.createdAt;
    return target ? getWIBDateString(target) : null;
  }
  return sale.createdAt ? getWIBDateString(sale.createdAt) : null;
}

export function getServiceEffectiveSheetDate(
  svc:
    | {
        status?: string | null;
        paymentStatus?: string | null;
        completedAt?: Date | string | null;
        createdAt?: Date | string | null;
      }
    | null
    | undefined
): string | null {
  if (!svc || svc.status !== "COMPLETED" || svc.paymentStatus !== "PAID") return null;
  const target = svc.completedAt || svc.createdAt;
  return target ? getWIBDateString(target) : null;
}

export function getDigitalEffectiveSheetDate(
  trx:
    | {
        status?: string | null;
        createdAt?: Date | string | null;
      }
    | null
    | undefined
): string | null {
  if (!trx || trx.status !== "SUCCESS" || !trx.createdAt) return null;
  return getWIBDateString(trx.createdAt);
}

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
    triggerSource: "AUTO_CRON" | "MANUAL" | "AUTO_MUTATION";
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

interface AutoSyncQueueState {
  pendingDates: Set<string>;
  pendingReasons: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  retryAttempt: number;
  lastQueuedAt: number | null;
}

const globalForAutoSync = globalThis as unknown as {
  __chichaSheetAutoSyncQueue?: AutoSyncQueueState;
};

function getAutoSyncQueue(): AutoSyncQueueState {
  if (!globalForAutoSync.__chichaSheetAutoSyncQueue) {
    globalForAutoSync.__chichaSheetAutoSyncQueue = {
      pendingDates: new Set<string>(),
      pendingReasons: new Set<string>(),
      timer: null,
      inFlight: false,
      retryAttempt: 0,
      lastQueuedAt: null,
    };
  }
  return globalForAutoSync.__chichaSheetAutoSyncQueue;
}

function armAutoSyncTimer(delayMs: number) {
  const q = getAutoSyncQueue();
  if (q.timer) {
    clearTimeout(q.timer);
    q.timer = null;
  }
  q.timer = setTimeout(() => {
    q.timer = null;
    void flushAutoSyncQueue();
  }, delayMs);
  if (typeof (q.timer as any)?.unref === "function") {
    (q.timer as any).unref();
  }
}

async function flushAutoSyncQueue(): Promise<void> {
  const q = getAutoSyncQueue();
  if (q.inFlight || q.pendingDates.size === 0) return;

  q.inFlight = true;
  const batchDates = Array.from(q.pendingDates).sort();
  const reasonLabel = Array.from(q.pendingReasons).join(", ") || "Auto Mutasi";
  q.pendingDates.clear();
  q.pendingReasons.clear();

  let scheduledRetry = false;
  try {
    const res = await syncDatesToGoogleSheets(batchDates, {
      triggerSource: "AUTO_MUTATION",
      triggeredBy: reasonLabel,
    });
    if (res.ok) {
      q.retryAttempt = 0;
    } else {
      const failedDates = res.results
        .filter((r) => r.status === "FAILED")
        .flatMap((r) => r.dates);
      if (q.retryAttempt < 2 && failedDates.length > 0) {
        q.retryAttempt += 1;
        for (const d of failedDates) q.pendingDates.add(d);
        q.pendingReasons.add(`Retry #${q.retryAttempt} (${reasonLabel})`.slice(0, 80));
        scheduledRetry = true;
      } else {
        q.retryAttempt = 0;
      }
    }
  } catch (err) {
    console.error("Google Sheets Auto-Sync Queue Error:", err);
    if (q.retryAttempt < 2) {
      q.retryAttempt += 1;
      for (const d of batchDates) q.pendingDates.add(d);
      q.pendingReasons.add(`Retry #${q.retryAttempt} (${reasonLabel})`.slice(0, 80));
      scheduledRetry = true;
    } else {
      q.retryAttempt = 0;
    }
  } finally {
    q.inFlight = false;
    if (q.pendingDates.size > 0) {
      armAutoSyncTimer(scheduledRetry ? getAutoSyncRetryDelayMs() : getAutoSyncDebounceMs());
    }
  }
}

export function getPendingAutoSyncDates(): string[] {
  return Array.from(getAutoSyncQueue().pendingDates).sort();
}

export function scheduleGoogleSheetsAutoSync(
  rawDates: Array<Date | string | null | undefined>,
  reason?: string
): string[] {
  try {
    if (!isGoogleSheetsAutoSyncEnabled()) return [];

    const startDate = getGoogleSheetsAutoSyncStartDate();
    const todayWIB = getWIBDateString();
    const accepted: string[] = [];

    for (const item of rawDates) {
      if (!item) continue;
      let dateStr: string | null = null;
      if (item instanceof Date) {
        if (!isNaN(item.getTime())) {
          dateStr = getWIBDateString(item);
        }
      } else if (typeof item === "string") {
        const trimmed = item.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
          dateStr = trimmed;
        } else if (trimmed) {
          const parsed = new Date(trimmed);
          if (!isNaN(parsed.getTime())) {
            dateStr = getWIBDateString(parsed);
          }
        }
      }

      if (dateStr && dateStr >= startDate && dateStr <= todayWIB) {
        accepted.push(dateStr);
      }
    }

    const uniqueAccepted = Array.from(new Set(accepted));
    if (uniqueAccepted.length === 0) return [];

    const q = getAutoSyncQueue();
    for (const d of uniqueAccepted) {
      q.pendingDates.add(d);
    }
    if (reason && reason.trim() && q.pendingReasons.size < 5) {
      q.pendingReasons.add(reason.trim());
    }
    q.retryAttempt = 0;
    q.lastQueuedAt = Date.now();

    if (!q.inFlight) {
      armAutoSyncTimer(getAutoSyncDebounceMs());
    }

    return uniqueAccepted;
  } catch (err) {
    console.error("scheduleGoogleSheetsAutoSync Error:", err);
    return [];
  }
}

export async function getUnrecoveredFailedSyncDates(daysBack = 7): Promise<string[]> {
  const cutoffMs = Date.now() - daysBack * 24 * 60 * 60 * 1000;
  const recentLogs = await (prisma as any).sheetSyncLog.findMany({
    where: { createdAt: { gte: new Date(cutoffMs) } },
    orderBy: { createdAt: "desc" },
    take: 150,
  });

  const latestStatusByDate = new Map<string, string>();
  const startDate = getGoogleSheetsAutoSyncStartDate();
  const todayWIB = getWIBDateString();

  for (const log of recentLogs) {
    const status = String(log.status || "").toUpperCase();
    if (!status || status === "DRY_RUN") continue;
    const rawTarget = String(log.targetDate || "").trim();
    const coveredDates: string[] = [];

    if (/^\d{4}-\d{2}-\d{2}$/.test(rawTarget)) {
      coveredDates.push(rawTarget);
    } else {
      const rangeMatch = rawTarget.match(/^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
      if (rangeMatch) {
        const rangeStart = rangeMatch[1];
        const rangeEnd = rangeMatch[2];
        const ym = rangeStart.slice(0, 7);
        let parsedDays: number[] = [];

        if (log.summaryJson) {
          try {
            const parsedSummary = JSON.parse(log.summaryJson);
            if (Array.isArray(parsedSummary?.updatedDays)) {
              parsedDays = parsedSummary.updatedDays
                .map((d: any) => parseInt(String(d), 10))
                .filter((d: number) => !isNaN(d) && d >= 1 && d <= 31);
            }
          } catch {
            // Fallback to date range expansion below
          }
        }

        if (parsedDays.length > 0 && rangeStart.slice(0, 7) === rangeEnd.slice(0, 7)) {
          for (const d of parsedDays) {
            const dStr = `${ym}-${String(d).padStart(2, "0")}`;
            if (dStr >= rangeStart && dStr <= rangeEnd) {
              coveredDates.push(dStr);
            }
          }
        } else {
          let cursor = rangeStart;
          for (let guard = 0; guard < 35 && cursor <= rangeEnd; guard++) {
            coveredDates.push(cursor);
            cursor = shiftWIBDateString(cursor, 1);
          }
        }
      }
    }

    for (const d of coveredDates) {
      if (!latestStatusByDate.has(d)) {
        latestStatusByDate.set(d, status);
      }
    }
  }

  const failedDates: string[] = [];
  latestStatusByDate.forEach((status, d) => {
    if (status === "FAILED" && d >= startDate && d <= todayWIB) {
      failedDates.push(d);
    }
  });

  return failedDates.sort().slice(0, 10);
}
