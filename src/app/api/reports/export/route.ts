import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import ExcelJS from "exceljs";
import { sortVouchers } from "@/lib/voucher-sort";
import { getWIBPeriodRange } from "@/lib/wibTime";
import { allocateSaleItemsNetRevenue } from "@/lib/calculations";
import { classifySaleItem } from "@/lib/itemClassification";

export const dynamic = "force-dynamic";

// Professional Palette for Corporate / Executive Excel Reports
const C = {
  navy: "FF1E3A8A",
  royalBlue: "FF1D4ED8",
  softBlue: "FFDBEAFE",
  lightBlue: "FFEFF6FF",
  darkSlate: "FF0F172A",
  slateHeader: "FF334155",
  slateText: "FF475569",
  slateMuted: "FF64748B",
  borderLight: "FFE2E8F0",
  borderHeader: "FF94A3B8",
  borderDark: "FF1E293B",
  zebraBg: "FFF8FAFC",
  white: "FFFFFFFF",

  // Sheet Theme Headers
  retailPrimary: "FF1E40AF",
  retailHeader: "FF1E3A8A",
  retailLight: "FFDBEAFE",

  voucherPrimary: "FF5B21B6",
  voucherHeader: "FF4C1D95",
  voucherLight: "FFEDE9FE",

  digitalPrimary: "FF065F46",
  digitalHeader: "FF047857",
  digitalLight: "FFD1FAE5",

  expensePrimary: "FF78350F",
  expenseHeader: "FFB45309",
  expenseLight: "FFFEF3C7",

  receivablePrimary: "FF9F1239",
  receivableHeader: "FFBE123C",
  receivableLight: "FFFFE4E6",

  stockPrimary: "FF075985",
  stockHeader: "FF0284C7",
  stockLight: "FFE0F2FE",

  servicePrimary: "FF0F766E",
  serviceHeader: "FF0D9488",
  serviceLight: "FFCCFBF1",

  // Sheet Theme Headers for Technicians
  technicianPrimary: "FFB45309",
  technicianHeader: "FF78350F",
  technicianLight: "FFFEF3C7",

  // Status Badges
  greenBg: "FFDCFCE7",
  greenText: "FF166534",
  greenBorder: "FF16A34A",

  amberBg: "FFFEF3C7",
  amberText: "FF92400E",
  amberBorder: "FFD97706",

  redBg: "FFFEE2E2",
  redText: "FF991B1B",
  redBorder: "FFDC2626",
};

const NUM_FMT_RP = '"Rp "#,##0;[Red]-"Rp "#,##0;"Rp "0';
const NUM_FMT_QTY = '#,##0';
const NUM_FMT_PCT = '0.0%';

type ColFormat = "rp" | "qty" | "pct" | "center" | "left" | "status";

function applyStatusStyle(cell: ExcelJS.Cell, statusText: string) {
  const s = String(statusText).toUpperCase().trim();
  if (
    [
      "LUNAS",
      "BERHASIL",
      "AMAN",
      "AKTIF",
      "SELESAI",
      "SURPLUS / PROFIT BERSIH",
      "SURPLUS / PROFIT BERSIH USAHA",
    ].includes(s)
  ) {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.greenBg } };
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.greenText } };
  } else if (
    ["BELUM LUNAS", "PENDING", "MENUNGGU", "MENIPIS", "KREDIT"].includes(s)
  ) {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.amberBg } };
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.amberText } };
  } else if (
    ["GAGAL", "HABIS", "NONAKTIF", "DEFISIT / RUGI", "DEFISIT / KERUGIAN USAHA"].includes(s)
  ) {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.redBg } };
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.redText } };
  }
}

function addSheetHeader(
  ws: ExcelJS.Worksheet,
  title: string,
  subtitle: string,
  totalCols: number,
  primaryColor: string = C.navy
) {
  // Title row
  ws.mergeCells(1, 1, 1, totalCols);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { name: "Calibri", size: 13, bold: true, color: { argb: C.white } };
  titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: primaryColor } };
  titleCell.alignment = { horizontal: "center", vertical: "middle" };
  ws.getRow(1).height = 32;

  // Subtitle row
  ws.mergeCells(2, 1, 2, totalCols);
  const subCell = ws.getCell(2, 1);
  subCell.value = subtitle;
  subCell.font = { name: "Calibri", size: 10, italic: true, color: { argb: C.slateText } };
  subCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
  subCell.alignment = { horizontal: "center", vertical: "middle" };
  ws.getRow(2).height = 20;

  // Spacer
  ws.getRow(3).height = 10;
}

function addTableHeader(
  ws: ExcelJS.Worksheet,
  rowNum: number,
  headers: string[],
  bgColor: string = C.slateHeader
) {
  const row = ws.getRow(rowNum);
  row.height = 26;
  headers.forEach((h, idx) => {
    const cell = row.getCell(idx + 1);
    cell.value = h;
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.white } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bgColor } };
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    cell.border = {
      top: { style: "thin", color: { argb: C.borderHeader } },
      bottom: { style: "thin", color: { argb: C.borderHeader } },
      left: { style: "thin", color: { argb: C.borderHeader } },
      right: { style: "thin", color: { argb: C.borderHeader } },
    };
  });
}

function renderDataRow(
  row: ExcelJS.Row,
  values: any[],
  colFormats: ColFormat[],
  isEven: boolean
) {
  row.height = 22;
  const bg = isEven ? C.zebraBg : C.white;

  values.forEach((val, idx) => {
    const cell = row.getCell(idx + 1);
    cell.value = val;
    cell.font = { name: "Calibri", size: 10, color: { argb: C.darkSlate } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bg } };
    cell.border = {
      top: { style: "thin", color: { argb: C.borderLight } },
      bottom: { style: "thin", color: { argb: C.borderLight } },
      left: { style: "thin", color: { argb: C.borderLight } },
      right: { style: "thin", color: { argb: C.borderLight } },
    };

    const fmt = colFormats[idx] || "left";
    switch (fmt) {
      case "rp":
        cell.alignment = { horizontal: "right", vertical: "middle" };
        if (typeof val === "number") cell.numFmt = NUM_FMT_RP;
        break;
      case "qty":
        cell.alignment = { horizontal: "center", vertical: "middle" };
        if (typeof val === "number") cell.numFmt = NUM_FMT_QTY;
        break;
      case "pct":
        cell.alignment = { horizontal: "center", vertical: "middle" };
        if (typeof val === "number") cell.numFmt = NUM_FMT_PCT;
        break;
      case "center":
        cell.alignment = { horizontal: "center", vertical: "middle" };
        break;
      case "status":
        cell.alignment = { horizontal: "center", vertical: "middle" };
        if (typeof val === "string") {
          applyStatusStyle(cell, val);
        }
        break;
      default:
        cell.alignment = { horizontal: "left", vertical: "middle" };
        break;
    }
  });
}

function renderTotalRow(
  row: ExcelJS.Row,
  values: any[],
  colFormats: ColFormat[],
  bgColor: string = C.softBlue
) {
  row.height = 25;
  values.forEach((val, idx) => {
    const cell = row.getCell(idx + 1);
    cell.value = val === "" || val === undefined ? null : val;
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.darkSlate } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bgColor } };
    cell.border = {
      top: { style: "thin", color: { argb: C.borderHeader } },
      bottom: { style: "double", color: { argb: C.borderDark } },
      left: { style: "thin", color: { argb: C.borderHeader } },
      right: { style: "thin", color: { argb: C.borderHeader } },
    };

    const fmt = colFormats[idx] || "left";
    switch (fmt) {
      case "rp":
        cell.alignment = { horizontal: "right", vertical: "middle" };
        if (typeof val === "number") cell.numFmt = NUM_FMT_RP;
        break;
      case "qty":
        cell.alignment = { horizontal: "center", vertical: "middle" };
        if (typeof val === "number") cell.numFmt = NUM_FMT_QTY;
        break;
      case "pct":
        cell.alignment = { horizontal: "center", vertical: "middle" };
        if (typeof val === "number") cell.numFmt = NUM_FMT_PCT;
        break;
      case "center":
        cell.alignment = { horizontal: "center", vertical: "middle" };
        break;
      default:
        cell.alignment = { horizontal: "left", vertical: "middle" };
        break;
    }
  });
}

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session || session.role !== "OWNER") {
    return NextResponse.json({ error: "Akses ditolak. Khusus Owner." }, { status: 403 });
  }

  const isOwner = true;

  try {
    const now = new Date();
    const { searchParams } = new URL(request.url);
    const presetParam = searchParams.get("preset") as any;
    const startDateParam = searchParams.get("startDate");
    const endDateParam = searchParams.get("endDate");

    let range;
    if (presetParam && ["TODAY", "7DAYS", "THIS_MONTH", "LAST_MONTH"].includes(presetParam)) {
      range = getWIBPeriodRange(presetParam);
    } else if (startDateParam && endDateParam) {
      range = getWIBPeriodRange("CUSTOM", startDateParam, endDateParam);
    } else {
      range = getWIBPeriodRange("THIS_MONTH");
    }

    const { startDate, endDate, periodLabel } = range;
    const dateFilter = {
      gte: startDate,
      lte: endDate,
    };

    const periodStr = periodLabel;
    const printTimeStr =
      new Intl.DateTimeFormat("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "numeric",
        month: "long",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date()) + " WIB";

    // 1. Fetch Sales (POS Retail & Vouchers)
    const sales = await prisma.sale.findMany({
      where: {
        paymentStatus: { not: "CANCELLED" },
        OR: [
          { createdAt: dateFilter },
          {
            paymentMethod: "CREDIT",
            paymentStatus: "PAID",
            paidAt: dateFilter,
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
        cashier: { select: { id: true, name: true, username: true } },
        customer: { select: { id: true, name: true, phone: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // 2. Fetch Digital Transactions (PPOB)
    const digitalTrx = await prisma.digitalTransaction.findMany({
      where: { createdAt: dateFilter },
      include: {
        digitalProduct: true,
        cashier: { select: { id: true, name: true, username: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    // 3. Fetch Expenses
    const expenses = await prisma.expense.findMany({
      where: { date: dateFilter },
      include: {
        createdBy: { select: { id: true, name: true, username: true } },
      },
      orderBy: { date: "desc" },
    });

    // 4. Fetch Receivables (Credit sales, excluding cancelled)
    const receivables = await prisma.sale.findMany({
      where: {
        paymentMethod: "CREDIT",
        paymentStatus: { not: "CANCELLED" },
      },
      include: {
        cashier: { select: { id: true, name: true } },
        customer: { select: { id: true, name: true, phone: true } },
        items: true,
      },
      orderBy: { createdAt: "desc" },
    });

    // 5. Fetch Vouchers Catalog (with standard sequence)
    const rawVouchers = await prisma.voucher.findMany({
      where: { isActive: true },
    });
    const vouchers = sortVouchers(rawVouchers);

    // ==========================================
    // AGGREGATION CALCULATIONS FOR P&L
    // ==========================================
    let posRevenue = 0;
    let posCost = 0;
    let posProfit = 0;
    let posProductItemsCount = 0;

    let voucherRevenue = 0;
    let voucherCost = 0;
    let voucherProfit = 0;
    let voucherSoldPcs = 0;

    // Metrik Kas Fisik di Laci Periode Ini (WIB)
    let cashPos = 0;
    let cashVoucher = 0;
    let cashSettledDebt = 0;
    let nonCashPos = 0;
    let nonCashVoucher = 0;
    let nonCashSettledDebt = 0;

    const retailItemsRows: any[] = [];
    const voucherItemsRows: any[] = [];

    let retailIdx = 1;
    let voucherIdx = 1;

    for (const sale of sales) {
      const isCreatedInPeriod = sale.createdAt >= startDate && sale.createdAt <= endDate;
      const isSettledInPeriod = sale.paidAt && sale.paidAt >= startDate && sale.paidAt <= endDate;

      const saleDateStr =
        new Intl.DateTimeFormat("id-ID", {
          timeZone: "Asia/Jakarta",
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(sale.createdAt)) + " WIB";

      const cashierName = sale.cashier?.name || "Kasir";
      const customerName = sale.customerName || sale.customer?.name || "-";
      const isPOS = !sale.invoiceNumber.startsWith("VCH-");

      const allocatedItems = allocateSaleItemsNetRevenue(sale);

      if (isCreatedInPeriod) {
        for (const item of allocatedItems) {
          const group = classifySaleItem({
            itemType: item.itemType,
            itemName: item.itemName,
            productType: item.product?.type,
            categoryName: item.product?.category?.name,
          });
          if (group === "VOUCHER_AQUA_TISU") {
            voucherRevenue += item.netSubtotal;
            voucherCost += item.costPrice * item.quantity;
            voucherProfit += item.netProfit;
            voucherSoldPcs += item.quantity;

            voucherItemsRows.push([
              voucherIdx++,
              saleDateStr,
              sale.invoiceNumber,
              isPOS ? "Kasir POS" : "Pencatatan Sisa Stok",
              cashierName,
              item.voucher?.operator || "Aqua / Tisu",
              item.voucher?.nominal || item.product?.brand || "-",
              item.itemName,
              item.quantity,
              isOwner ? item.costPrice : 0,
              item.unitPrice,
              item.netSubtotal,
              isOwner ? item.netProfit : 0,
              sale.paymentMethod === "CREDIT" ? "KREDIT" : sale.paymentMethod,
              sale.paymentStatus === "PAID" ? "Lunas" : "Belum Lunas",
            ]);
          } else {
            posRevenue += item.netSubtotal;
            posCost += item.costPrice * item.quantity;
            posProfit += item.netProfit;
            posProductItemsCount += item.quantity;

            retailItemsRows.push([
              retailIdx++,
              saleDateStr,
              sale.invoiceNumber,
              cashierName,
              customerName,
              item.itemName,
              item.product?.category?.name || "Aksesoris",
              item.quantity,
              isOwner ? item.costPrice : 0,
              item.unitPrice,
              item.netSubtotal,
              isOwner ? item.netProfit : 0,
              sale.paymentMethod === "CREDIT" ? "KREDIT" : sale.paymentMethod,
              sale.paymentStatus === "PAID" ? "Lunas" : "Belum Lunas",
              sale.notes || "-",
            ]);
          }
        }
      }

      // Hitung Arus Kas Fisik & Non-Tunai
      if (sale.paymentMethod === "CASH" && isCreatedInPeriod) {
        for (const item of allocatedItems) {
          const group = classifySaleItem({
            itemType: item.itemType,
            itemName: item.itemName,
            productType: item.product?.type,
            categoryName: item.product?.category?.name,
          });
          if (group === "VOUCHER_AQUA_TISU") cashVoucher += item.netSubtotal;
          else cashPos += item.netSubtotal;
        }
      } else if (sale.paymentMethod === "CREDIT") {
        if (sale.paymentStatus === "PAID" && isSettledInPeriod) {
          const method = (sale.paidMethod || "CASH").toUpperCase();
          if (method === "CASH") {
            cashSettledDebt += sale.finalAmount;
          } else {
            nonCashSettledDebt += sale.finalAmount;
          }
        } else if (
          sale.paymentStatus === "PARTIAL" &&
          isCreatedInPeriod &&
          (sale.cashGiven || 0) > 0
        ) {
          const dpAmount = Math.min(sale.cashGiven || 0, sale.finalAmount);
          const method = (sale.paidMethod || "CASH").toUpperCase();
          if (method === "CASH") {
            cashSettledDebt += dpAmount;
          } else {
            nonCashSettledDebt += dpAmount;
          }
        }
      } else if (isCreatedInPeriod && (sale.paymentMethod === "QRIS" || sale.paymentMethod === "TRANSFER")) {
        for (const item of allocatedItems) {
          const group = classifySaleItem({
            itemType: item.itemType,
            itemName: item.itemName,
            productType: item.product?.type,
            categoryName: item.product?.category?.name,
          });
          if (group === "VOUCHER_AQUA_TISU") nonCashVoucher += item.netSubtotal;
          else nonCashPos += item.netSubtotal;
        }
      }
    }

    const digitalSuccess = digitalTrx.filter((t) => t.status === "SUCCESS");
    const digitalRevenue = digitalSuccess.reduce((sum, t) => sum + t.sellingPrice, 0);
    const digitalCost = digitalSuccess.reduce((sum, t) => sum + t.costPrice, 0);
    const digitalProfit = digitalSuccess.reduce((sum, t) => sum + t.profit, 0);
    const cashDigital = digitalSuccess
      .filter((t: any) => {
        const m = String(t.paymentMethod || "CASH").toUpperCase();
        return m !== "QRIS" && m !== "TRANSFER";
      })
      .reduce((sum, t) => sum + t.sellingPrice, 0);
    const nonCashDigital = digitalSuccess
      .filter((t: any) => {
        const m = String(t.paymentMethod || "CASH").toUpperCase();
        return m === "QRIS" || m === "TRANSFER";
      })
      .reduce((sum, t) => sum + t.sellingPrice, 0);

    // 6. Fetch Service Records (Jasa Servis & Teknisi HP)
    // Hanya servis yang SUDAH SELESAI / DIAMBIL (status: COMPLETED) dan LUNAS (paymentStatus: PAID)
    // Servis yang belum diambil (PENDING / IN_PROGRESS / UNPAID) belum masuk ke buku servis.
    const services = await (prisma as any).serviceRecord.findMany({
      where: {
        status: "COMPLETED",
        paymentStatus: "PAID",
        OR: [
          { completedAt: dateFilter },
          { completedAt: null, createdAt: dateFilter },
        ],
      },
      include: {
        technician: true,
        cashier: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    const allTechnicians = await (prisma as any).technician.findMany({
      orderBy: { name: "asc" },
    });

    let serviceRevenue = 0;
    let serviceSparepartCost = 0;
    let serviceTechnicianFee = 0;
    let serviceStoreProfit = 0;
    let cashService = 0;
    let nonCashService = 0;

    const serviceItemsRows: any[] = [];
    let serviceIdx = 1;

    for (const s of services) {
      serviceRevenue += s.serviceFee || 0;
      serviceSparepartCost += s.sparepartCost || 0;
      serviceTechnicianFee += s.technicianFee || 0;
      serviceStoreProfit += s.storeProfit || 0;

      if (s.paymentMethod === "CASH") {
        cashService += s.serviceFee || 0;
      } else {
        nonCashService += s.serviceFee || 0;
      }

      const sDateStr =
        new Intl.DateTimeFormat("id-ID", {
          timeZone: "Asia/Jakarta",
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(s.completedAt || s.createdAt)) + " WIB";

      serviceItemsRows.push([
        serviceIdx++,
        sDateStr,
        s.serviceNumber,
        s.deviceType,
        s.issue,
        s.technician?.name || "Teknisi",
        s.serviceFee,
        isOwner ? s.sparepartCost : 0,
        (s.technicianPercentage ?? 50) / 100,
        isOwner ? s.technicianFee : 0,
        isOwner ? s.storeProfit : 0,
        s.paymentMethod,
        s.status === "COMPLETED" ? "SELESAI" : s.status,
        s.cashier?.name || "Kasir",
      ]);
    }

    const serviceCost = serviceSparepartCost + serviceTechnicianFee;

    // 7. Hitung Rekapitulasi Total Komisi per Teknisi pada periode pilihan
    const techBreakdownMap: Record<
      string,
      {
        id: string;
        name: string;
        phone: string;
        isActive: boolean;
        defaultPercentage: number;
        completedCount: number;
        grossRevenue: number;
        sparepartCost: number;
        commission: number;
        storeProfit: number;
      }
    > = {};

    for (const t of allTechnicians) {
      techBreakdownMap[t.id] = {
        id: t.id,
        name: t.name,
        phone: t.phone || "-",
        isActive: t.isActive,
        defaultPercentage: t.defaultPercentage ?? 50,
        completedCount: 0,
        grossRevenue: 0,
        sparepartCost: 0,
        commission: 0,
        storeProfit: 0,
      };
    }

    for (const s of services) {
      const techId = s.technician?.id || s.technicianId || "unknown";
      if (!techBreakdownMap[techId]) {
        techBreakdownMap[techId] = {
          id: techId,
          name: s.technician?.name || "Teknisi",
          phone: s.technician?.phone || "-",
          isActive: true,
          defaultPercentage: s.technicianPercentage ?? 50,
          completedCount: 0,
          grossRevenue: 0,
          sparepartCost: 0,
          commission: 0,
          storeProfit: 0,
        };
      }
      techBreakdownMap[techId].completedCount += 1;
      techBreakdownMap[techId].grossRevenue += s.serviceFee || 0;
      techBreakdownMap[techId].sparepartCost += s.sparepartCost || 0;
      techBreakdownMap[techId].commission += s.technicianFee || 0;
      techBreakdownMap[techId].storeProfit += s.storeProfit || 0;
    }

    const techList = Object.values(techBreakdownMap).sort((a, b) => {
      if (b.commission !== a.commission) return b.commission - a.commission;
      if (b.completedCount !== a.completedCount) return b.completedCount - a.completedCount;
      return a.name.localeCompare(b.name);
    });

    const totalTechUnits = techList.reduce((sum, t) => sum + t.completedCount, 0);
    const totalTechGrossRevenue = techList.reduce((sum, t) => sum + t.grossRevenue, 0);
    const totalTechSparepart = techList.reduce((sum, t) => sum + t.sparepartCost, 0);
    const totalTechCommission = techList.reduce((sum, t) => sum + t.commission, 0);
    const totalTechStoreProfit = techList.reduce((sum, t) => sum + t.storeProfit, 0);

    const totalExpenses = expenses.reduce((sum, e) => sum + e.amount, 0);

    const totalGrossRevenue = posRevenue + voucherRevenue + digitalRevenue + serviceRevenue;
    const totalCOGS = posCost + voucherCost + digitalCost + serviceCost;
    const totalGrossProfit = posProfit + voucherProfit + digitalProfit + serviceStoreProfit;
    const netProfit = totalGrossProfit - totalExpenses;

    // Expense category breakdown
    const expenseCategoryMap: Record<string, number> = {
      ELECTRICITY: 0,
      INTERNET: 0,
      RENT: 0,
      OPERATIONAL: 0,
      TRANSPORT: 0,
      SALARY: 0,
      OTHER: 0,
    };
    for (const e of expenses) {
      expenseCategoryMap[e.category] = (expenseCategoryMap[e.category] || 0) + e.amount;
    }

    // Initialize Excel Workbook
    const wb = new ExcelJS.Workbook();
    wb.creator = "ChiCha Mobile Internal System";
    wb.lastModifiedBy = session.name || "Owner";
    wb.created = now;
    wb.modified = now;

    // ==========================================
    // SHEET 1: RINGKASAN LABA RUGI
    // ==========================================
    const wsPnl = wb.addWorksheet("Ringkasan Laba Rugi", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsPnl,
      "CHICHA MOBILE - LAPORAN EKSEKUTIF LABA RUGI & KEUANGAN",
      `Periode: ${periodStr} | Dicetak Pada: ${printTimeStr} | Oleh: ${session.name || "Kasir"} (${session.role})`,
      7,
      C.navy
    );

    // Section 1 Header
    wsPnl.mergeCells(4, 1, 4, 7);
    const s1 = wsPnl.getCell(4, 1);
    s1.value = "1. RINGKASAN PENDAPATAN & LABA KOTOR PER DIVISI USAHA";
    s1.font = { name: "Calibri", size: 11, bold: true, color: { argb: C.white } };
    s1.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.royalBlue } };
    s1.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    wsPnl.getRow(4).height = 24;

    addTableHeader(
      wsPnl,
      5,
      [
        "No",
        "Divisi Usaha",
        "Jumlah Volume",
        "Total Omset (Rp)",
        "Harga Pokok / Modal (Rp)",
        "Laba Kotor (Rp)",
        "Margin Kotor (%)",
      ],
      C.slateHeader
    );

    const s1Rows = [
      [
        1,
        "Penjualan Retail & Aksesoris",
        `${posProductItemsCount} pcs`,
        posRevenue,
        isOwner ? posCost : 0,
        isOwner ? posProfit : 0,
        posRevenue > 0 ? posProfit / posRevenue : 0,
      ],
      [
        2,
        "Penjualan Voucher Fisik HP",
        `${voucherSoldPcs} pcs`,
        voucherRevenue,
        isOwner ? voucherCost : 0,
        isOwner ? voucherProfit : 0,
        voucherRevenue > 0 ? voucherProfit / voucherRevenue : 0,
      ],
      [
        3,
        "Transaksi Digital & PPOB (Pulsa, PLN, dll)",
        `${digitalSuccess.length} trx`,
        digitalRevenue,
        isOwner ? digitalCost : 0,
        isOwner ? digitalProfit : 0,
        digitalRevenue > 0 ? digitalProfit / digitalRevenue : 0,
      ],
      [
        4,
        "Jasa Servis & Perbaikan HP",
        `${services.length} unit`,
        serviceRevenue,
        isOwner ? serviceCost : 0,
        isOwner ? serviceStoreProfit : 0,
        serviceRevenue > 0 ? serviceStoreProfit / serviceRevenue : 0,
      ],
    ];

    s1Rows.forEach((rData, idx) => {
      renderDataRow(
        wsPnl.getRow(6 + idx),
        rData,
        ["center", "left", "center", "rp", "rp", "rp", "pct"],
        idx % 2 === 1
      );
    });

    renderTotalRow(
      wsPnl.getRow(10),
      [
        "",
        "TOTAL PENDAPATAN & LABA KOTOR",
        `${posProductItemsCount + voucherSoldPcs} pcs / ${digitalSuccess.length} trx / ${services.length} unit`,
        totalGrossRevenue,
        isOwner ? totalCOGS : 0,
        isOwner ? totalGrossProfit : 0,
        totalGrossRevenue > 0 ? totalGrossProfit / totalGrossRevenue : 0,
      ],
      ["center", "left", "center", "rp", "rp", "rp", "pct"],
      C.softBlue
    );

    wsPnl.getRow(11).height = 12;

    // Section 2: Beban Operasional
    wsPnl.mergeCells(12, 1, 12, 7);
    const s2 = wsPnl.getCell(12, 1);
    s2.value = "2. RINCIAN BEBAN & BIAYA OPERASIONAL (OPEX)";
    s2.font = { name: "Calibri", size: 11, bold: true, color: { argb: C.white } };
    s2.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.expenseHeader } };
    s2.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    wsPnl.getRow(12).height = 24;

    const row13 = wsPnl.getRow(13);
    row13.height = 26;
    wsPnl.getCell(13, 1).value = "No";
    wsPnl.getCell(13, 2).value = "Kategori Beban";
    wsPnl.mergeCells(13, 3, 13, 5);
    wsPnl.getCell(13, 3).value = "Keterangan / Rincian Operasional";
    wsPnl.mergeCells(13, 6, 13, 7);
    wsPnl.getCell(13, 6).value = "Total Pengeluaran (Rp)";

    for (let c = 1; c <= 7; c++) {
      const cell = wsPnl.getCell(13, c);
      cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.white } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.slateHeader } };
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      cell.border = {
        top: { style: "thin", color: { argb: C.borderHeader } },
        bottom: { style: "thin", color: { argb: C.borderHeader } },
        left: { style: "thin", color: { argb: C.borderHeader } },
        right: { style: "thin", color: { argb: C.borderHeader } },
      };
    }

    const expenseItems = [
      { no: 1, cat: "Listrik & Utilitas", desc: "Tagihan listrik PLN, token, air toko", val: expenseCategoryMap.ELECTRICITY || 0 },
      { no: 2, cat: "Internet & Komunikasi", desc: "Tagihan internet wifi toko & pulsa operasional", val: expenseCategoryMap.INTERNET || 0 },
      { no: 3, cat: "Sewa Tempat / Ruko", desc: "Biaya sewa toko / kios counter", val: expenseCategoryMap.RENT || 0 },
      { no: 4, cat: "Operasional Harian", desc: "ATK, plastik kresek, nota, konsumsi, maintenance", val: expenseCategoryMap.OPERATIONAL || 0 },
      { no: 5, cat: "Transportasi & Logistik", desc: "Bensin, ongkos kirim pasokan / distributor", val: expenseCategoryMap.TRANSPORT || 0 },
      { no: 6, cat: "Gaji & Upah Karyawan", desc: "Gaji kasir, bonus pencapaian karyawan", val: expenseCategoryMap.SALARY || 0 },
      { no: 7, cat: "Beban Lain-lain", desc: "Pengeluaran tidak terduga lainnya", val: expenseCategoryMap.OTHER || 0 },
    ];

    expenseItems.forEach((item, idx) => {
      const r = 14 + idx;
      const row = wsPnl.getRow(r);
      row.height = 22;
      const bg = idx % 2 === 1 ? C.zebraBg : C.white;

      wsPnl.mergeCells(r, 3, r, 5);
      wsPnl.mergeCells(r, 6, r, 7);

      wsPnl.getCell(r, 1).value = item.no;
      wsPnl.getCell(r, 1).alignment = { horizontal: "center", vertical: "middle" };

      wsPnl.getCell(r, 2).value = item.cat;
      wsPnl.getCell(r, 2).alignment = { horizontal: "left", vertical: "middle" };

      wsPnl.getCell(r, 3).value = item.desc;
      wsPnl.getCell(r, 3).alignment = { horizontal: "left", vertical: "middle" };

      wsPnl.getCell(r, 6).value = item.val;
      wsPnl.getCell(r, 6).alignment = { horizontal: "right", vertical: "middle" };
      wsPnl.getCell(r, 6).numFmt = NUM_FMT_RP;

      for (let c = 1; c <= 7; c++) {
        const cell = wsPnl.getCell(r, c);
        cell.font = { name: "Calibri", size: 10, color: { argb: C.darkSlate } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bg } };
        cell.border = {
          top: { style: "thin", color: { argb: C.borderLight } },
          bottom: { style: "thin", color: { argb: C.borderLight } },
          left: { style: "thin", color: { argb: C.borderLight } },
          right: { style: "thin", color: { argb: C.borderLight } },
        };
      }
    });

    const r21 = 21;
    const row21 = wsPnl.getRow(r21);
    row21.height = 25;
    wsPnl.mergeCells(r21, 3, r21, 5);
    wsPnl.mergeCells(r21, 6, r21, 7);

    wsPnl.getCell(r21, 1).value = null;
    wsPnl.getCell(r21, 2).value = "TOTAL BEBAN OPERASIONAL";
    wsPnl.getCell(r21, 2).alignment = { horizontal: "left", vertical: "middle" };
    wsPnl.getCell(r21, 3).value = null;
    wsPnl.getCell(r21, 6).value = totalExpenses;
    wsPnl.getCell(r21, 6).alignment = { horizontal: "right", vertical: "middle" };
    wsPnl.getCell(r21, 6).numFmt = NUM_FMT_RP;

    for (let c = 1; c <= 7; c++) {
      const cell = wsPnl.getCell(r21, c);
      cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.darkSlate } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.expenseLight } };
      cell.border = {
        top: { style: "thin", color: { argb: C.borderHeader } },
        bottom: { style: "double", color: { argb: C.borderDark } },
        left: { style: "thin", color: { argb: C.borderHeader } },
        right: { style: "thin", color: { argb: C.borderHeader } },
      };
    }

    wsPnl.getRow(22).height = 12;

    // Section 3: Hasil Akhir Keuangan Bersih (Net Income)
    wsPnl.mergeCells(23, 1, 23, 7);
    const s3 = wsPnl.getCell(23, 1);
    s3.value = "3. HASIL AKHIR KEUANGAN BERSIH (NET INCOME)";
    s3.font = { name: "Calibri", size: 11, bold: true, color: { argb: C.white } };
    s3.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.digitalHeader } };
    s3.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    wsPnl.getRow(23).height = 24;

    const row24 = wsPnl.getRow(24);
    row24.height = 26;
    wsPnl.getCell(24, 1).value = "No";
    wsPnl.getCell(24, 2).value = "Indikator Keuangan";
    wsPnl.mergeCells(24, 3, 24, 4);
    wsPnl.getCell(24, 3).value = "Nilai (Rp / %)";
    wsPnl.mergeCells(24, 5, 24, 7);
    wsPnl.getCell(24, 5).value = "Keterangan & Analisis";

    for (let c = 1; c <= 7; c++) {
      const cell = wsPnl.getCell(24, c);
      cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.white } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.slateHeader } };
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      cell.border = {
        top: { style: "thin", color: { argb: C.borderHeader } },
        bottom: { style: "thin", color: { argb: C.borderHeader } },
        left: { style: "thin", color: { argb: C.borderHeader } },
        right: { style: "thin", color: { argb: C.borderHeader } },
      };
    }

    const pnlSummaryItems = [
      {
        no: 1,
        label: "Total Omset Penjualan Kotor",
        val: totalGrossRevenue,
        desc: "Total uang masuk dari seluruh lini usaha (Retail, Voucher, PPOB, Servis HP)",
        type: "rp",
        highlight: "softGreen",
      },
      {
        no: 2,
        label: "Total Harga Pokok Penjualan (HPP)",
        val: isOwner ? totalCOGS : "Terkunci (RBAC)",
        desc: "Biaya modal barang, voucher fisik, & jasa/komisi servis",
        type: isOwner ? "rp" : "locked",
        highlight: "neutral",
      },
      {
        no: 3,
        label: "Total Laba Kotor Usaha",
        val: isOwner ? totalGrossProfit : "Terkunci (RBAC)",
        desc: "Laba kotor sebelum dikurangi beban operasional",
        type: isOwner ? "rp" : "locked",
        highlight: "softBlue",
      },
      {
        no: 4,
        label: "Total Pengeluaran Operasional",
        val: totalExpenses,
        desc: "Biaya operasional toko selama periode yang dipilih",
        type: "rp",
        highlight: "softAmber",
      },
      {
        no: 5,
        label: "LABA BERSIH USAHA (NET PROFIT)",
        val: isOwner ? netProfit : "Terkunci (RBAC)",
        desc: isOwner
          ? netProfit >= 0
            ? "Surplus / Profit Bersih Usaha (Surplus Keuangan)"
            : "Defisit / Kerugian Usaha (Defisit Keuangan)"
          : "Terkunci",
        type: isOwner ? "rp" : "locked",
        highlight: "netProfit",
      },
      {
        no: 6,
        label: "Persentase Margin Bersih (Net Margin)",
        val: isOwner ? (totalGrossRevenue > 0 ? netProfit / totalGrossRevenue : 0) : "Terkunci",
        desc: "Persentase perbandingan laba bersih terhadap total omset",
        type: isOwner ? "pct" : "locked",
        highlight: "neutral",
      },
      {
        no: 7,
        label: "Rasio Efisiensi Beban (Opex Ratio)",
        val: isOwner ? (totalGrossProfit > 0 ? totalExpenses / totalGrossProfit : 0) : "Terkunci",
        desc: "Persentase beban operasional terhadap perolehan laba kotor",
        type: isOwner ? "pct" : "locked",
        highlight: "neutral",
      },
    ];

    pnlSummaryItems.forEach((item, idx) => {
      const r = 25 + idx;
      const row = wsPnl.getRow(r);
      const isNetProfitRow = item.highlight === "netProfit";
      row.height = isNetProfitRow ? 28 : 22;

      wsPnl.mergeCells(r, 3, r, 4);
      wsPnl.mergeCells(r, 5, r, 7);

      wsPnl.getCell(r, 1).value = item.no;
      wsPnl.getCell(r, 1).alignment = { horizontal: "center", vertical: "middle" };

      wsPnl.getCell(r, 2).value = item.label;
      wsPnl.getCell(r, 2).alignment = { horizontal: "left", vertical: "middle" };

      wsPnl.getCell(r, 3).value = item.val;
      wsPnl.getCell(r, 3).alignment = {
        horizontal: item.type === "rp" ? "right" : "center",
        vertical: "middle",
      };
      if (item.type === "rp" && typeof item.val === "number") {
        wsPnl.getCell(r, 3).numFmt = NUM_FMT_RP;
      } else if (item.type === "pct" && typeof item.val === "number") {
        wsPnl.getCell(r, 3).numFmt = NUM_FMT_PCT;
      }

      wsPnl.getCell(r, 5).value = item.desc;
      wsPnl.getCell(r, 5).alignment = { horizontal: "left", vertical: "middle" };

      let rowBg = idx % 2 === 1 ? C.zebraBg : C.white;
      let fontColor = C.darkSlate;
      let isBold = false;
      let borderColor = C.borderLight;
      let bottomBorderStyle: ExcelJS.BorderStyle = "thin";

      if (item.highlight === "softGreen") {
        rowBg = "FFF0FDF4";
        isBold = true;
      } else if (item.highlight === "softBlue") {
        rowBg = "FFEFF6FF";
        isBold = true;
      } else if (item.highlight === "softAmber") {
        rowBg = "FFFFFBEB";
        isBold = true;
      } else if (isNetProfitRow) {
        isBold = true;
        if (typeof netProfit === "number" && netProfit < 0) {
          rowBg = C.redBg;
          fontColor = C.redText;
          borderColor = C.redBorder;
          bottomBorderStyle = "double";
        } else {
          rowBg = C.greenBg;
          fontColor = C.greenText;
          borderColor = C.greenBorder;
          bottomBorderStyle = "double";
        }
      }

      for (let c = 1; c <= 7; c++) {
        const cell = wsPnl.getCell(r, c);
        cell.font = {
          name: "Calibri",
          size: isNetProfitRow ? 11 : 10,
          bold: isBold,
          color: { argb: fontColor },
        };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: rowBg } };
        cell.border = {
          top: { style: "thin", color: { argb: borderColor } },
          bottom: { style: bottomBorderStyle, color: { argb: borderColor } },
          left: { style: "thin", color: { argb: borderColor } },
          right: { style: "thin", color: { argb: borderColor } },
        };
      }

      if (isNetProfitRow) {
        wsPnl.getCell(r, 3).font = {
          name: "Calibri",
          size: 12,
          bold: true,
          color: { argb: fontColor },
        };
      }
    });

    // Section 4: Rekonsiliasi Uang Kas Fisik di Laci Kasir (WIB)
    const cashExpense = totalExpenses;
    const totalCashIn = cashPos + cashVoucher + cashService + cashDigital + cashSettledDebt;
    const netDrawerCash = Math.max(0, totalCashIn - cashExpense);
    const nonCashTotal = nonCashPos + nonCashVoucher + nonCashDigital + nonCashService + nonCashSettledDebt;

    wsPnl.getRow(32).height = 14;

    const r33 = 33;
    wsPnl.mergeCells(r33, 1, r33, 7);
    const s4 = wsPnl.getCell(r33, 1);
    s4.value = "4. REKONSILIASI UANG KAS FISIK DI LACI KASIR (CASH IN DRAWER - WIB)";
    s4.font = { name: "Calibri", size: 11, bold: true, color: { argb: C.white } };
    s4.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F766E" } };
    s4.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    wsPnl.getRow(r33).height = 24;

    const row34 = wsPnl.getRow(34);
    row34.height = 26;
    wsPnl.getCell(34, 1).value = "No";
    wsPnl.getCell(34, 2).value = "Komponen Arus Kas Fisik & Non-Tunai";
    wsPnl.mergeCells(34, 3, 34, 4);
    wsPnl.getCell(34, 3).value = "Nominal (Rp)";
    wsPnl.mergeCells(34, 5, 34, 7);
    wsPnl.getCell(34, 5).value = "Rincian & Keterangan (Zona Waktu WIB)";

    for (let c = 1; c <= 7; c++) {
      const cell = wsPnl.getCell(34, c);
      cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.white } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.slateHeader } };
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      cell.border = {
        top: { style: "thin", color: { argb: C.borderHeader } },
        bottom: { style: "thin", color: { argb: C.borderHeader } },
        left: { style: "thin", color: { argb: C.borderHeader } },
        right: { style: "thin", color: { argb: C.borderHeader } },
      };
    }

    const cashReconItems = [
      { no: 1, label: "Kas Masuk POS Aksesoris (Tunai / Cash)", val: cashPos, desc: "Penjualan retail dibayar tunai langsung di kasir", highlight: "neutral" },
      { no: 2, label: "Kas Masuk Voucher Fisik (Tunai / Cash)", val: cashVoucher, desc: "Penjualan voucher fisik dibayar tunai langsung di kasir", highlight: "neutral" },
      { no: 3, label: "Kas Masuk Jasa Servis HP (Tunai / Cash)", val: cashService, desc: "Jasa perbaikan handphone yang dibayar tunai oleh pelanggan", highlight: "neutral" },
      { no: 4, label: "Kas Masuk Digital PPOB (Tunai / Cash)", val: cashDigital, desc: "Penerimaan tunai transaksi digital (top-up, pulsa, tagihan) di laci", highlight: "neutral" },
      { no: 5, label: "Kas Masuk Pelunasan Bon Piutang (Tunai / Cash)", val: cashSettledDebt, desc: "Pelunasan nota bon piutang tunai pada periode ini (sesuai tanggal pelunasan)", highlight: "softAmber" },
      { no: 6, label: "TOTAL ARUS KAS FISIK MASUK (CASH IN)", val: totalCashIn, desc: "Total penerimaan uang tunai fisik ke laci kasir", highlight: "softGreen" },
      { no: 7, label: "Pengeluaran Beban Operasional Kas (CASH OUT)", val: cashExpense, desc: "Biaya operasional toko yang dibayar menggunakan uang kas", highlight: "softAmber" },
      { no: 8, label: "SISA UANG KAS FISIK DI LACI KASIR (NET DRAWER CASH)", val: netDrawerCash, desc: "Uang tunai fisik aktual yang WAJIB ada di laci saat closing kasir", highlight: "netDrawer" },
      { no: 9, label: "TOTAL UANG NON-TUNAI MASUK REKENING BANK / QRIS", val: nonCashTotal, desc: "Tercatat di mutasi bank/e-wallet (POS + Voucher + Servis + Digital QRIS), BUKAN uang fisik di laci", highlight: "softBlue" },
    ];

    cashReconItems.forEach((item, idx) => {
      const r = 35 + idx;
      const row = wsPnl.getRow(r);
      const isDrawerRow = item.highlight === "netDrawer";
      row.height = isDrawerRow ? 28 : 22;

      wsPnl.mergeCells(r, 3, r, 4);
      wsPnl.mergeCells(r, 5, r, 7);

      wsPnl.getCell(r, 1).value = item.no;
      wsPnl.getCell(r, 1).alignment = { horizontal: "center", vertical: "middle" };

      wsPnl.getCell(r, 2).value = item.label;
      wsPnl.getCell(r, 2).alignment = { horizontal: "left", vertical: "middle" };

      wsPnl.getCell(r, 3).value = item.val;
      wsPnl.getCell(r, 3).alignment = { horizontal: "right", vertical: "middle" };
      wsPnl.getCell(r, 3).numFmt = NUM_FMT_RP;

      wsPnl.getCell(r, 5).value = item.desc;
      wsPnl.getCell(r, 5).alignment = { horizontal: "left", vertical: "middle" };

      let rowBg = idx % 2 === 1 ? C.zebraBg : C.white;
      let fontColor = C.darkSlate;
      let isBold = false;
      let borderColor = C.borderLight;
      let bottomBorderStyle: ExcelJS.BorderStyle = "thin";

      if (item.highlight === "softGreen") {
        rowBg = "FFF0FDF4";
        isBold = true;
      } else if (item.highlight === "softBlue") {
        rowBg = "FFEFF6FF";
        isBold = true;
      } else if (item.highlight === "softAmber") {
        rowBg = "FFFFFBEB";
        isBold = true;
      } else if (isDrawerRow) {
        rowBg = "FFCCFBF1";
        fontColor = "FF0F766E";
        isBold = true;
        borderColor = "FF0D9488";
        bottomBorderStyle = "double";
      }

      for (let c = 1; c <= 7; c++) {
        const cell = wsPnl.getCell(r, c);
        cell.font = { name: "Calibri", size: isDrawerRow ? 11 : 10, bold: isBold, color: { argb: fontColor } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: rowBg } };
        cell.border = {
          top: { style: "thin", color: { argb: borderColor } },
          bottom: { style: bottomBorderStyle, color: { argb: borderColor } },
          left: { style: "thin", color: { argb: borderColor } },
          right: { style: "thin", color: { argb: borderColor } },
        };
      }

      if (isDrawerRow) {
        wsPnl.getCell(r, 3).font = { name: "Calibri", size: 12, bold: true, color: { argb: fontColor } };
      }
    });

    wsPnl.columns = [
      { width: 6 },
      { width: 44 },
      { width: 20 },
      { width: 22 },
      { width: 24 },
      { width: 22 },
      { width: 18 },
    ];

    // ==========================================
    // SHEET 2: RETAIL & AKSESORIS
    // ==========================================
    const wsRetail = wb.addWorksheet("Retail & Aksesoris", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsRetail,
      "CHICHA MOBILE - DETAIL TRANSAKSI PENJUALAN RETAIL & AKSESORIS",
      `Periode: ${periodStr} | Total Item Terjual: ${posProductItemsCount} pcs`,
      15,
      C.retailPrimary
    );

    const retailHeaders = [
      "No",
      "Waktu Transaksi",
      "No. Faktur",
      "Kasir",
      "Pelanggan",
      "Nama Produk / Aksesoris",
      "Kategori",
      "Qty (Pcs)",
      "Harga Modal (Rp)",
      "Harga Jual (Rp)",
      "Total Omset (Rp)",
      "Laba Kotor (Rp)",
      "Metode Bayar",
      "Status Lunas",
      "Catatan",
    ];
    addTableHeader(wsRetail, 4, retailHeaders, C.retailHeader);

    const retailColFormats: ColFormat[] = [
      "center",
      "center",
      "center",
      "left",
      "left",
      "left",
      "left",
      "qty",
      "rp",
      "rp",
      "rp",
      "rp",
      "center",
      "status",
      "left",
    ];

    retailItemsRows.forEach((rowVals, idx) => {
      renderDataRow(wsRetail.getRow(5 + idx), rowVals, retailColFormats, idx % 2 === 1);
    });

    const retailTotalRowNum = 5 + retailItemsRows.length;
    renderTotalRow(
      wsRetail.getRow(retailTotalRowNum),
      [
        "",
        "TOTAL PENJUALAN RETAIL",
        "",
        "",
        "",
        "",
        "",
        posProductItemsCount,
        "",
        "",
        posRevenue,
        isOwner ? posProfit : 0,
        "",
        "",
        "",
      ],
      retailColFormats,
      C.retailLight
    );

    wsRetail.columns = [
      { width: 6 },
      { width: 20 },
      { width: 20 },
      { width: 16 },
      { width: 20 },
      { width: 34 },
      { width: 18 },
      { width: 12 },
      { width: 18 },
      { width: 18 },
      { width: 20 },
      { width: 18 },
      { width: 15 },
      { width: 15 },
      { width: 25 },
    ];

    // ==========================================
    // SHEET 3: VOUCHER FISIK
    // ==========================================
    const wsVoucher = wb.addWorksheet("Voucher Fisik", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsVoucher,
      "CHICHA MOBILE - DETAIL TRANSAKSI PENJUALAN VOUCHER FISIK",
      `Periode: ${periodStr} | Total Voucher Terjual: ${voucherSoldPcs} pcs`,
      15,
      C.voucherPrimary
    );

    const voucherHeaders = [
      "No",
      "Waktu Transaksi",
      "No. Faktur",
      "Sumber Transaksi",
      "Kasir",
      "Operator",
      "Nominal",
      "Nama Voucher",
      "Qty (Pcs)",
      "Harga Modal (Rp)",
      "Harga Jual (Rp)",
      "Total Omset (Rp)",
      "Laba Kotor (Rp)",
      "Metode Bayar",
      "Status Lunas",
    ];
    addTableHeader(wsVoucher, 4, voucherHeaders, C.voucherHeader);

    const voucherColFormats: ColFormat[] = [
      "center",
      "center",
      "center",
      "center",
      "left",
      "center",
      "center",
      "left",
      "qty",
      "rp",
      "rp",
      "rp",
      "rp",
      "center",
      "status",
    ];

    voucherItemsRows.forEach((rowVals, idx) => {
      renderDataRow(wsVoucher.getRow(5 + idx), rowVals, voucherColFormats, idx % 2 === 1);
    });

    const voucherTotalRowNum = 5 + voucherItemsRows.length;
    renderTotalRow(
      wsVoucher.getRow(voucherTotalRowNum),
      [
        "",
        "TOTAL PENJUALAN VOUCHER",
        "",
        "",
        "",
        "",
        "",
        "",
        voucherSoldPcs,
        "",
        "",
        voucherRevenue,
        isOwner ? voucherProfit : 0,
        "",
        "",
      ],
      voucherColFormats,
      C.voucherLight
    );

    wsVoucher.columns = [
      { width: 6 },
      { width: 20 },
      { width: 20 },
      { width: 22 },
      { width: 16 },
      { width: 16 },
      { width: 14 },
      { width: 32 },
      { width: 12 },
      { width: 18 },
      { width: 18 },
      { width: 20 },
      { width: 18 },
      { width: 15 },
      { width: 15 },
    ];

    // ==========================================
    // SHEET 4: PRODUK DIGITAL PPOB
    // ==========================================
    const wsDigital = wb.addWorksheet("Produk Digital PPOB", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsDigital,
      "CHICHA MOBILE - DETAIL TRANSAKSI PRODUK DIGITAL & PPOB",
      `Periode: ${periodStr} | Total Transaksi Sukses: ${digitalSuccess.length} trx`,
      14,
      C.digitalPrimary
    );

    const digitalHeaders = [
      "No",
      "Waktu Transaksi",
      "No. Transaksi (ID)",
      "Kasir",
      "Kategori",
      "Provider",
      "Nama Produk Digital",
      "Nomor Tujuan / Meter",
      "Metode Bayar",
      "Harga Modal (Rp)",
      "Harga Jual (Rp)",
      "Laba Bersih (Rp)",
      "Status Transaksi",
      "Catatan",
    ];
    addTableHeader(wsDigital, 4, digitalHeaders, C.digitalHeader);

    const digitalColFormats: ColFormat[] = [
      "center",
      "center",
      "center",
      "left",
      "center",
      "center",
      "left",
      "center",
      "center",
      "rp",
      "rp",
      "rp",
      "status",
      "left",
    ];

    const digitalRows = digitalTrx.map((t, i) => {
      const dateStr =
        new Intl.DateTimeFormat("id-ID", {
          timeZone: "Asia/Jakarta",
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(t.createdAt)) + " WIB";

      const pm = String((t as any).paymentMethod || "CASH").toUpperCase();
      return [
        i + 1,
        dateStr,
        t.trxNumber,
        t.cashier?.name || "Kasir",
        t.digitalProduct?.category || "PULSA",
        t.digitalProduct?.provider || "-",
        t.digitalProduct?.name || "-",
        t.destinationNumber,
        pm === "QRIS" ? "QRIS" : pm === "TRANSFER" ? "TRANSFER" : "TUNAI",
        isOwner ? t.costPrice : 0,
        t.sellingPrice,
        isOwner && t.status === "SUCCESS" ? t.profit : 0,
        t.status === "SUCCESS" ? "BERHASIL" : t.status === "PENDING" ? "MENUNGGU" : "GAGAL",
        t.notes || "-",
      ];
    });

    digitalRows.forEach((rowVals, idx) => {
      renderDataRow(wsDigital.getRow(5 + idx), rowVals, digitalColFormats, idx % 2 === 1);
    });

    const digitalTotalRowNum = 5 + digitalRows.length;
    renderTotalRow(
      wsDigital.getRow(digitalTotalRowNum),
      [
        "",
        "TOTAL TRANSAKSI DIGITAL BERHASIL",
        "",
        "",
        "",
        "",
        "",
        "",
        `${digitalSuccess.length} transaksi`,
        isOwner ? digitalCost : 0,
        digitalRevenue,
        isOwner ? digitalProfit : 0,
        "",
        "",
      ],
      digitalColFormats,
      C.digitalLight
    );

    wsDigital.columns = [
      { width: 6 },
      { width: 20 },
      { width: 24 },
      { width: 16 },
      { width: 15 },
      { width: 16 },
      { width: 30 },
      { width: 22 },
      { width: 15 },
      { width: 18 },
      { width: 18 },
      { width: 18 },
      { width: 16 },
      { width: 22 },
    ];

    // ==========================================
    // SHEET 5: BEBAN OPERASIONAL
    // ==========================================
    const wsExpense = wb.addWorksheet("Beban Operasional", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsExpense,
      "CHICHA MOBILE - DAFTAR PENGELUARAN & BEBAN OPERASIONAL",
      `Periode: ${periodStr} | Total Pengeluaran: Rp ${totalExpenses.toLocaleString("id-ID")} | Dicetak: ${printTimeStr}`,
      7,
      C.expensePrimary
    );

    const expenseHeaders = [
      "No",
      "Tanggal Pengeluaran",
      "Kategori Beban",
      "Keterangan / Deskripsi",
      "Jumlah Biaya (Rp)",
      "Dicatat Oleh",
      "Catatan Tambahan",
    ];
    addTableHeader(wsExpense, 4, expenseHeaders, C.expenseHeader);

    const expenseColFormats: ColFormat[] = [
      "center",
      "center",
      "left",
      "left",
      "rp",
      "left",
      "left",
    ];

    const categoryLabels: Record<string, string> = {
      ELECTRICITY: "Listrik & PLN",
      INTERNET: "Internet & Wifi",
      RENT: "Sewa Tempat / Ruko",
      OPERATIONAL: "Operasional Toko",
      TRANSPORT: "Transportasi & Kurir",
      SALARY: "Gaji & Upah",
      OTHER: "Lain-lain",
    };

    const expenseRows = expenses.map((e, i) => {
      const dateStr = new Date(e.date).toLocaleDateString("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      });

      return [
        i + 1,
        dateStr,
        categoryLabels[e.category] || e.category,
        e.description,
        e.amount,
        e.createdBy?.name || "Admin",
        e.notes || "-",
      ];
    });

    expenseRows.forEach((rowVals, idx) => {
      renderDataRow(wsExpense.getRow(5 + idx), rowVals, expenseColFormats, idx % 2 === 1);
    });

    const expenseTotalRowNum = 5 + expenseRows.length;
    renderTotalRow(
      wsExpense.getRow(expenseTotalRowNum),
      ["", "TOTAL PENGELUARAN OPERASIONAL", "", "", totalExpenses, "", ""],
      expenseColFormats,
      C.expenseLight
    );

    wsExpense.columns = [
      { width: 6 },
      { width: 18 },
      { width: 24 },
      { width: 38 },
      { width: 22 },
      { width: 18 },
      { width: 28 },
    ];

    // ==========================================
    // SHEET 6: PIUTANG & NOTA
    // ==========================================
    const wsReceivables = wb.addWorksheet("Piutang & Nota", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsReceivables,
      "CHICHA MOBILE - DAFTAR PIUTANG & NOTA PELANGGAN",
      `Waktu Penarikan Data: ${printTimeStr}`,
      12,
      C.receivablePrimary
    );

    const receivableHeaders = [
      "No",
      "Tanggal Transaksi",
      "No. Faktur",
      "Nama Pelanggan",
      "No. Telepon",
      "Kasir",
      "Jatuh Tempo",
      "Nilai Tagihan (Rp)",
      "Status Pelunasan",
      "Tanggal Lunas",
      "Metode Pelunasan",
      "Catatan",
    ];
    addTableHeader(wsReceivables, 4, receivableHeaders, C.receivableHeader);

    const receivableColFormats: ColFormat[] = [
      "center",
      "center",
      "center",
      "left",
      "center",
      "left",
      "center",
      "rp",
      "status",
      "center",
      "center",
      "left",
    ];

    const receivableRows = receivables.map((r, i) => {
      const dateStr = new Date(r.createdAt).toLocaleDateString("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
      });
      const dueDateStr = r.dueDate
        ? new Date(r.dueDate).toLocaleDateString("id-ID", {
            timeZone: "Asia/Jakarta",
            day: "2-digit",
            month: "2-digit",
            year: "numeric",
          })
        : "-";
      const paidAtStr = r.paidAt
        ? new Date(r.paidAt).toLocaleDateString("id-ID", {
            timeZone: "Asia/Jakarta",
            day: "2-digit",
            month: "2-digit",
            year: "numeric",
          })
        : "-";

      const remaining =
        r.paymentStatus === "PAID"
          ? 0
          : Math.max(0, r.finalAmount - (r.cashGiven || 0));

      return [
        i + 1,
        dateStr,
        r.invoiceNumber,
        r.customerName || r.customer?.name || "Umum",
        r.customerPhone || r.customer?.phone || "-",
        r.cashier?.name || "Kasir",
        dueDateStr,
        r.paymentStatus === "PAID" ? r.finalAmount : remaining,
        r.paymentStatus === "PAID" ? "LUNAS" : "BELUM LUNAS",
        paidAtStr,
        r.paidMethod || "-",
        r.notes || "-",
      ];
    });

    receivableRows.forEach((rowVals, idx) => {
      renderDataRow(wsReceivables.getRow(5 + idx), rowVals, receivableColFormats, idx % 2 === 1);
    });

    const unpaidTotal = receivables
      .filter((r) => r.paymentStatus !== "PAID")
      .reduce((sum, r) => sum + Math.max(0, r.finalAmount - (r.cashGiven || 0)), 0);

    const receivableTotalRowNum = 5 + receivableRows.length;
    renderTotalRow(
      wsReceivables.getRow(receivableTotalRowNum),
      ["", "TOTAL PIUTANG BELUM LUNAS", "", "", "", "", "", unpaidTotal, "", "", "", ""],
      receivableColFormats,
      C.receivableLight
    );

    wsReceivables.columns = [
      { width: 6 },
      { width: 18 },
      { width: 20 },
      { width: 24 },
      { width: 18 },
      { width: 16 },
      { width: 16 },
      { width: 22 },
      { width: 16 },
      { width: 16 },
      { width: 18 },
      { width: 25 },
    ];

    // ==========================================
    // SHEET 7: STOK VOUCHER FISIK
    // ==========================================
    const wsCatalog = wb.addWorksheet("Stok Voucher Fisik", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsCatalog,
      "CHICHA MOBILE - KATALOG & INVENTARIS STOK VOUCHER FISIK",
      `Posisi Stok Per: ${printTimeStr} | Total Varian: ${vouchers.length} item`,
      10,
      C.stockPrimary
    );

    const catalogHeaders = [
      "No",
      "Operator Provider",
      "Nominal",
      "Nama Lengkap Voucher",
      "Stok Fisik (Pcs)",
      "Batas Min. Stok",
      "Status Persediaan",
      "Harga Modal (Rp)",
      "Harga Jual (Rp)",
      "Total Nilai Aset Stok (Rp)",
    ];
    addTableHeader(wsCatalog, 4, catalogHeaders, C.stockHeader);

    const catalogColFormats: ColFormat[] = [
      "center",
      "center",
      "center",
      "left",
      "qty",
      "qty",
      "status",
      "rp",
      "rp",
      "rp",
    ];

    let totalStockPcs = 0;
    let totalAssetValue = 0;

    const voucherCatalogRows = vouchers.map((v, i) => {
      totalStockPcs += v.stock;
      const asset = v.stock * v.costPrice;
      totalAssetValue += asset;

      let status = "Aman";
      if (v.stock === 0) status = "Habis";
      else if (v.stock <= v.minStock) status = "Menipis";

      return [
        i + 1,
        v.operator,
        v.nominal,
        `Voucher Fisik ${v.operator} ${v.nominal}`,
        v.stock,
        v.minStock,
        status,
        isOwner ? v.costPrice : 0,
        v.sellingPrice,
        isOwner ? asset : 0,
      ];
    });

    voucherCatalogRows.forEach((rowVals, idx) => {
      renderDataRow(wsCatalog.getRow(5 + idx), rowVals, catalogColFormats, idx % 2 === 1);
    });

    const catalogTotalRowNum = 5 + voucherCatalogRows.length;
    renderTotalRow(
      wsCatalog.getRow(catalogTotalRowNum),
      [
        "",
        "TOTAL PERSEDIAAN VOUCHER FISIK",
        "",
        "",
        totalStockPcs,
        "",
        "",
        "",
        "",
        isOwner ? totalAssetValue : 0,
      ],
      catalogColFormats,
      C.stockLight
    );

    wsCatalog.columns = [
      { width: 6 },
      { width: 18 },
      { width: 14 },
      { width: 34 },
      { width: 16 },
      { width: 16 },
      { width: 18 },
      { width: 18 },
      { width: 18 },
      { width: 24 },
    ];

    // ==========================================
    // SHEET 8: REKAPITULASI TOTAL KOMISI TEKNISI
    // ==========================================
    const wsTech = wb.addWorksheet("Rekap Komisi Teknisi", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsTech,
      "CHICHA MOBILE - REKAPITULASI TOTAL KOMISI TEKNISI",
      `Periode: ${periodStr} | Total Komisi Hak Teknisi: Rp ${(isOwner ? totalTechCommission : 0).toLocaleString("id-ID")} | Total Servis: ${totalTechUnits} unit`,
      11,
      C.technicianHeader
    );

    // Section 1 Header
    wsTech.mergeCells(4, 1, 4, 11);
    const sTech = wsTech.getCell(4, 1);
    sTech.value = "1. TABEL RINCIAN HAK PEMBAGIAN KOMISI TEKNISI (PERIODE: " + periodStr.toUpperCase() + ")";
    sTech.font = { name: "Calibri", size: 11, bold: true, color: { argb: C.white } };
    sTech.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.technicianPrimary } };
    sTech.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    wsTech.getRow(4).height = 25;

    const techHeaders = [
      "No",
      "Nama Teknisi",
      "No. Telepon / WhatsApp",
      "Status Teknisi",
      "Unit Selesai",
      "Total Omset Jasa Bruto (Rp)",
      "Total Modal Sparepart (Rp)",
      "Rata-rata Komisi (%)",
      "TOTAL HAK KOMISI TEKNISI (Rp)",
      "Laba Bersih Toko (Rp)",
      "Porsi Kontribusi Omzet (%)",
    ];
    addTableHeader(wsTech, 5, techHeaders, C.slateHeader);

    // Give the Commission Header a distinctive Amber/Gold accent in header
    const commHeadCell = wsTech.getRow(5).getCell(9);
    commHeadCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFB45309" } };
    commHeadCell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.white } };

    const techColFormats: ColFormat[] = [
      "center",
      "left",
      "center",
      "status",
      "qty",
      "rp",
      "rp",
      "pct",
      "rp",
      "rp",
      "pct",
    ];

    if (techList.length === 0) {
      wsTech.mergeCells(6, 1, 6, 11);
      const emptyCell = wsTech.getCell(6, 1);
      emptyCell.value = "Belum ada riwayat servis selesai atau data teknisi pada periode waktu ini.";
      emptyCell.alignment = { horizontal: "center", vertical: "middle" };
      emptyCell.font = { name: "Calibri", size: 10, italic: true, color: { argb: C.slateMuted } };
      wsTech.getRow(6).height = 24;
    } else {
      techList.forEach((t, idx) => {
        const rowNum = 6 + idx;
        const row = wsTech.getRow(rowNum);
        const netLabor = t.grossRevenue - t.sparepartCost;
        const avgPct = netLabor > 0 ? t.commission / netLabor : (t.defaultPercentage ?? 50) / 100;
        const porsi = totalTechGrossRevenue > 0 ? t.grossRevenue / totalTechGrossRevenue : 0;

        const rowVals = [
          idx + 1,
          t.name,
          t.phone,
          t.isActive ? "AKTIF" : "NONAKTIF",
          t.completedCount,
          isOwner ? t.grossRevenue : 0,
          isOwner ? t.sparepartCost : 0,
          avgPct,
          isOwner ? t.commission : 0,
          isOwner ? t.storeProfit : 0,
          porsi,
        ];

        renderDataRow(row, rowVals, techColFormats, idx % 2 === 1);

        // Highlight Hak Komisi Teknisi cell (Col 9)
        if (isOwner) {
          const commCell = row.getCell(9);
          commCell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF92400E" } };
          commCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEF3C7" } };
        }
      });
    }

    const techTotalRowNum = 6 + Math.max(1, techList.length);
    renderTotalRow(
      wsTech.getRow(techTotalRowNum),
      [
        "",
        "TOTAL KESELURUHAN KOMISI TEKNISI",
        "",
        "",
        totalTechUnits,
        isOwner ? totalTechGrossRevenue : 0,
        isOwner ? totalTechSparepart : 0,
        "",
        isOwner ? totalTechCommission : 0,
        isOwner ? totalTechStoreProfit : 0,
        totalTechGrossRevenue > 0 ? 1 : 0,
      ],
      techColFormats,
      C.technicianLight
    );

    // Style the Total Commission cell with extra prominence
    const grandCommCell = wsTech.getRow(techTotalRowNum).getCell(9);
    grandCommCell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FF78350F" } };
    grandCommCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE68A" } };

    // Notes
    const noteStartRow = techTotalRowNum + 2;
    wsTech.mergeCells(noteStartRow, 1, noteStartRow, 11);
    const noteTitle = wsTech.getCell(noteStartRow, 1);
    noteTitle.value = "CATATAN & ATURAN PERHITUNGAN KOMISI TEKNISI:";
    noteTitle.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.slateText } };

    const notesList = [
      `1. Rentang Waktu: Data komisi di atas dihitung khusus dari transaksi servis pada periode "${periodStr}" (Zona Waktu: WIB / UTC+7).`,
      "2. Kriteria Servis: Hanya memperhitungkan servis yang berstatus SELESAI (COMPLETED) dan berstatus pembayaran LUNAS (PAID). Servis yang masih menunggu/belum lunas tidak diperhitungkan.",
      "3. Formula Komisi: Hak Teknisi = (Biaya Jasa - Modal Sparepart) × Persentase Hak Teknisi (%).",
      "4. Laba Bersih Toko = Biaya Jasa - Modal Sparepart - Komisi Teknisi.",
      `5. Waktu Penarikan Data: Laporan ini diekspor pada ${printTimeStr} oleh ${session.name || "Owner"} (${session.role}).`,
    ];

    notesList.forEach((nt, nIdx) => {
      const r = noteStartRow + 1 + nIdx;
      wsTech.mergeCells(r, 1, r, 11);
      const cell = wsTech.getCell(r, 1);
      cell.value = nt;
      cell.font = { name: "Calibri", size: 9, italic: true, color: { argb: C.slateMuted } };
      cell.alignment = { horizontal: "left", vertical: "middle" };
      wsTech.getRow(r).height = 18;
    });

    wsTech.columns = [
      { width: 6 },
      { width: 26 },
      { width: 20 },
      { width: 14 },
      { width: 15 },
      { width: 24 },
      { width: 22 },
      { width: 18 },
      { width: 26 },
      { width: 24 },
      { width: 22 },
    ];

    // ==========================================
    // SHEET 9: DETAIL TRANSAKSI SERVIS & TEKNISI HP
    // ==========================================
    const wsService = wb.addWorksheet("Detail Servis HP", {
      views: [{ showGridLines: true }],
    });

    addSheetHeader(
      wsService,
      "CHICHA MOBILE - DETAIL TRANSAKSI SERVIS & TEKNISI HP",
      `Periode: ${periodStr} | Total Servis: ${services.length} unit | Total Komisi: Rp ${(isOwner ? totalTechCommission : 0).toLocaleString("id-ID")}`,
      14,
      C.servicePrimary
    );

    // Section 1 Header in Detail Sheet: Ringkasan Total Komisi per Teknisi
    wsService.mergeCells(4, 1, 4, 14);
    const sSec1 = wsService.getCell(4, 1);
    sSec1.value = "1. REKAPITULASI TOTAL KOMISI PER TEKNISI (RINGKASAN PERIODE INI)";
    sSec1.font = { name: "Calibri", size: 11, bold: true, color: { argb: C.white } };
    sSec1.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.technicianPrimary } };
    sSec1.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    wsService.getRow(4).height = 24;

    const sec1Row5 = wsService.getRow(5);
    sec1Row5.height = 25;
    wsService.getCell(5, 1).value = "No";
    wsService.mergeCells(5, 2, 5, 5);
    wsService.getCell(5, 2).value = "Nama Teknisi & Kontak";
    wsService.getCell(5, 6).value = "Unit Selesai";
    wsService.getCell(5, 7).value = "Total Jasa Bruto (Rp)";
    wsService.getCell(5, 8).value = "Modal Sparepart (Rp)";
    wsService.getCell(5, 9).value = "Rata-rata %";
    wsService.getCell(5, 10).value = "TOTAL KOMISI TEKNISI (Rp)";
    wsService.getCell(5, 11).value = "Laba Masuk Toko (Rp)";
    wsService.mergeCells(5, 12, 5, 14);
    wsService.getCell(5, 12).value = "Porsi Kontribusi Omzet";

    for (let c = 1; c <= 14; c++) {
      const cell = wsService.getCell(5, c);
      cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.white } };
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: c === 10 ? "FFB45309" : C.slateHeader },
      };
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      cell.border = {
        top: { style: "thin", color: { argb: C.borderHeader } },
        bottom: { style: "thin", color: { argb: C.borderHeader } },
        left: { style: "thin", color: { argb: C.borderHeader } },
        right: { style: "thin", color: { argb: C.borderHeader } },
      };
    }

    let sec1CurrentRow = 6;
    if (techList.length === 0) {
      wsService.mergeCells(sec1CurrentRow, 1, sec1CurrentRow, 14);
      const emptyCell = wsService.getCell(sec1CurrentRow, 1);
      emptyCell.value = "Belum ada transaksi servis selesai pada periode ini.";
      emptyCell.alignment = { horizontal: "center", vertical: "middle" };
      emptyCell.font = { name: "Calibri", size: 10, italic: true, color: { argb: C.slateMuted } };
      wsService.getRow(sec1CurrentRow).height = 22;
      sec1CurrentRow++;
    } else {
      techList.forEach((t, idx) => {
        const r = sec1CurrentRow;
        const row = wsService.getRow(r);
        row.height = 22;
        const bg = idx % 2 === 1 ? C.zebraBg : C.white;

        wsService.mergeCells(r, 2, r, 5);
        wsService.mergeCells(r, 12, r, 14);

        const netLabor = t.grossRevenue - t.sparepartCost;
        const avgPct = netLabor > 0 ? t.commission / netLabor : (t.defaultPercentage ?? 50) / 100;
        const porsi = totalTechGrossRevenue > 0 ? t.grossRevenue / totalTechGrossRevenue : 0;

        wsService.getCell(r, 1).value = idx + 1;
        wsService.getCell(r, 1).alignment = { horizontal: "center", vertical: "middle" };

        wsService.getCell(r, 2).value = `${t.name} (${t.phone || "-"}) [${t.isActive ? "AKTIF" : "NONAKTIF"}]`;
        wsService.getCell(r, 2).alignment = { horizontal: "left", vertical: "middle" };

        wsService.getCell(r, 6).value = t.completedCount;
        wsService.getCell(r, 6).alignment = { horizontal: "center", vertical: "middle" };
        wsService.getCell(r, 6).numFmt = NUM_FMT_QTY;

        wsService.getCell(r, 7).value = isOwner ? t.grossRevenue : 0;
        wsService.getCell(r, 7).alignment = { horizontal: "right", vertical: "middle" };
        wsService.getCell(r, 7).numFmt = NUM_FMT_RP;

        wsService.getCell(r, 8).value = isOwner ? t.sparepartCost : 0;
        wsService.getCell(r, 8).alignment = { horizontal: "right", vertical: "middle" };
        wsService.getCell(r, 8).numFmt = NUM_FMT_RP;

        wsService.getCell(r, 9).value = avgPct;
        wsService.getCell(r, 9).alignment = { horizontal: "center", vertical: "middle" };
        wsService.getCell(r, 9).numFmt = NUM_FMT_PCT;

        wsService.getCell(r, 10).value = isOwner ? t.commission : 0;
        wsService.getCell(r, 10).alignment = { horizontal: "right", vertical: "middle" };
        wsService.getCell(r, 10).numFmt = NUM_FMT_RP;

        wsService.getCell(r, 11).value = isOwner ? t.storeProfit : 0;
        wsService.getCell(r, 11).alignment = { horizontal: "right", vertical: "middle" };
        wsService.getCell(r, 11).numFmt = NUM_FMT_RP;

        wsService.getCell(r, 12).value = porsi;
        wsService.getCell(r, 12).alignment = { horizontal: "center", vertical: "middle" };
        wsService.getCell(r, 12).numFmt = NUM_FMT_PCT;

        for (let c = 1; c <= 14; c++) {
          const cell = wsService.getCell(r, c);
          cell.font = { name: "Calibri", size: 10, color: { argb: C.darkSlate } };
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c === 10 ? "FFFEF3C7" : bg } };
          if (c === 10 && isOwner) {
            cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF92400E" } };
          }
          cell.border = {
            top: { style: "thin", color: { argb: C.borderLight } },
            bottom: { style: "thin", color: { argb: C.borderLight } },
            left: { style: "thin", color: { argb: C.borderLight } },
            right: { style: "thin", color: { argb: C.borderLight } },
          };
        }

        sec1CurrentRow++;
      });
    }

    // Total Row for Section 1
    const sec1TotalRow = sec1CurrentRow;
    const rTot1 = wsService.getRow(sec1TotalRow);
    rTot1.height = 25;
    wsService.mergeCells(sec1TotalRow, 2, sec1TotalRow, 5);
    wsService.mergeCells(sec1TotalRow, 12, sec1TotalRow, 14);

    wsService.getCell(sec1TotalRow, 1).value = null;
    wsService.getCell(sec1TotalRow, 2).value = "TOTAL KESELURUHAN KOMISI TEKNISI";
    wsService.getCell(sec1TotalRow, 2).alignment = { horizontal: "left", vertical: "middle" };
    wsService.getCell(sec1TotalRow, 6).value = totalTechUnits;
    wsService.getCell(sec1TotalRow, 6).alignment = { horizontal: "center", vertical: "middle" };
    wsService.getCell(sec1TotalRow, 6).numFmt = NUM_FMT_QTY;
    wsService.getCell(sec1TotalRow, 7).value = isOwner ? totalTechGrossRevenue : 0;
    wsService.getCell(sec1TotalRow, 7).alignment = { horizontal: "right", vertical: "middle" };
    wsService.getCell(sec1TotalRow, 7).numFmt = NUM_FMT_RP;
    wsService.getCell(sec1TotalRow, 8).value = isOwner ? totalTechSparepart : 0;
    wsService.getCell(sec1TotalRow, 8).alignment = { horizontal: "right", vertical: "middle" };
    wsService.getCell(sec1TotalRow, 8).numFmt = NUM_FMT_RP;
    wsService.getCell(sec1TotalRow, 9).value = null;
    wsService.getCell(sec1TotalRow, 10).value = isOwner ? totalTechCommission : 0;
    wsService.getCell(sec1TotalRow, 10).alignment = { horizontal: "right", vertical: "middle" };
    wsService.getCell(sec1TotalRow, 10).numFmt = NUM_FMT_RP;
    wsService.getCell(sec1TotalRow, 11).value = isOwner ? totalTechStoreProfit : 0;
    wsService.getCell(sec1TotalRow, 11).alignment = { horizontal: "right", vertical: "middle" };
    wsService.getCell(sec1TotalRow, 11).numFmt = NUM_FMT_RP;
    wsService.getCell(sec1TotalRow, 12).value = totalTechGrossRevenue > 0 ? 1 : 0;
    wsService.getCell(sec1TotalRow, 12).alignment = { horizontal: "center", vertical: "middle" };
    wsService.getCell(sec1TotalRow, 12).numFmt = NUM_FMT_PCT;

    for (let c = 1; c <= 14; c++) {
      const cell = wsService.getCell(sec1TotalRow, c);
      cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: C.darkSlate } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: c === 10 ? "FFFDE68A" : C.technicianLight } };
      if (c === 10) {
        cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FF78350F" } };
      }
      cell.border = {
        top: { style: "thin", color: { argb: C.borderHeader } },
        bottom: { style: "double", color: { argb: C.borderDark } },
        left: { style: "thin", color: { argb: C.borderHeader } },
        right: { style: "thin", color: { argb: C.borderHeader } },
      };
    }

    // Spacer between sections
    const secSpacerRow = sec1TotalRow + 1;
    wsService.getRow(secSpacerRow).height = 16;

    // Section 2: Rincian Riwayat Servis HP
    const sec2HeaderRow = secSpacerRow + 1;
    wsService.mergeCells(sec2HeaderRow, 1, sec2HeaderRow, 14);
    const sSec2 = wsService.getCell(sec2HeaderRow, 1);
    sSec2.value = `2. RINCIAN DATA TRANSAKSI SERVIS & TEKNISI HP (${services.length} UNIT)`;
    sSec2.font = { name: "Calibri", size: 11, bold: true, color: { argb: C.white } };
    sSec2.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.servicePrimary } };
    sSec2.alignment = { horizontal: "left", vertical: "middle", indent: 1 };
    wsService.getRow(sec2HeaderRow).height = 24;

    const serviceHeaders = [
      "No",
      "Waktu Servis",
      "No. Servis",
      "Tipe HP / Model",
      "Kendala / Kerusakan",
      "Teknisi",
      "Biaya Jasa (Rp)",
      "Modal Sparepart (Rp)",
      "Persenan Teknisi (%)",
      "Hak Teknisi (Rp)",
      "Laba Bersih Toko (Rp)",
      "Metode Bayar",
      "Status Servis",
      "Kasir",
    ];
    const sec2TableHeaderRow = sec2HeaderRow + 1;
    addTableHeader(wsService, sec2TableHeaderRow, serviceHeaders, C.serviceHeader);

    const serviceColFormats: ColFormat[] = [
      "center",
      "center",
      "center",
      "left",
      "left",
      "left",
      "rp",
      "rp",
      "pct",
      "rp",
      "rp",
      "center",
      "status",
      "left",
    ];

    const sec2DataStartRow = sec2TableHeaderRow + 1;
    serviceItemsRows.forEach((rowVals, idx) => {
      renderDataRow(wsService.getRow(sec2DataStartRow + idx), rowVals, serviceColFormats, idx % 2 === 1);
    });

    const serviceTotalRowNum = sec2DataStartRow + serviceItemsRows.length;
    renderTotalRow(
      wsService.getRow(serviceTotalRowNum),
      [
        "",
        "TOTAL JASA SERVIS HP",
        "",
        "",
        "",
        `${services.length} unit`,
        serviceRevenue,
        isOwner ? serviceSparepartCost : 0,
        "",
        isOwner ? serviceTechnicianFee : 0,
        isOwner ? serviceStoreProfit : 0,
        "",
        "",
        "",
      ],
      serviceColFormats,
      C.serviceLight
    );

    wsService.columns = [
      { width: 6 },
      { width: 20 },
      { width: 22 },
      { width: 22 },
      { width: 32 },
      { width: 20 },
      { width: 22 },
      { width: 20 },
      { width: 18 },
      { width: 22 },
      { width: 22 },
      { width: 15 },
      { width: 16 },
      { width: 16 },
    ];

    // Generate binary buffer
    const excelBuffer = await wb.xlsx.writeBuffer();

    const periodFileSlug = (
      presetParam ||
      (startDateParam && endDateParam ? `${startDateParam}_sd_${endDateParam}` : "Bulan_Ini")
    ).replace(/[^a-zA-Z0-9_-]/g, "_");
    const filename = `Laporan_ChiCha_Mobile_${periodFileSlug}.xlsx`;

    return new NextResponse(excelBuffer, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": excelBuffer.byteLength.toString(),
      },
    });
  } catch (error: any) {
    console.error("Export Excel Reports Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal menyusun file Excel laporan" },
      { status: 500 }
    );
  }
}
