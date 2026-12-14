import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getWIBTodayRange, getWIBDayRange, getWIBDateString, shiftWIBDateString } from "@/lib/wibTime";
import { allocateSaleItemsNetRevenue } from "@/lib/calculations";
import { classifySaleItem } from "@/lib/itemClassification";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session || session.role !== "OWNER") {
    return NextResponse.json({ error: "Akses ditolak. Khusus Owner." }, { status: 403 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const rangeDays = Math.min(365, Math.max(1, parseInt(searchParams.get("days") || "30", 10) || 30));

    const { dateStr: todayWibStr, endDate: endOfToday } = getWIBTodayRange();
    const startDateStr = shiftWIBDateString(todayWibStr, -(rangeDays - 1));
    const { startOfDay: startDate } = getWIBDayRange(startDateStr);

    const dateFilter = {
      gte: startDate,
      lte: endOfToday,
    };

    // 1. Fetch Active Sales in Date Range (abaikan CANCELLED)
    const sales = await prisma.sale.findMany({
      where: {
        createdAt: dateFilter,
        paymentStatus: { not: "CANCELLED" },
      },
      include: {
        items: {
          include: {
            product: { include: { category: true } },
            voucher: true,
          },
        },
      },
    });

    let posRevenue = 0;
    let posCost = 0;
    let posProfit = 0;
    let posQty = 0;

    let voucherRevenue = 0;
    let voucherCost = 0;
    let voucherProfit = 0;
    let voucherQty = 0;

    const topProductMap: Record<string, { id: string; name: string; qty: number; revenue: number; profit: number }> = {};
    const topVoucherMap: Record<string, { id: string; name: string; operator: string; qty: number; revenue: number; profit: number }> = {};
    const operatorShareMap: Record<string, { operator: string; qty: number; revenue: number; profit: number }> = {};

    for (const s of sales) {
      const allocatedItems = allocateSaleItemsNetRevenue(s);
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
          voucherQty += item.quantity;

          const op = item.voucher?.operator || "Aqua / Tisu";
          if (!operatorShareMap[op]) {
            operatorShareMap[op] = { operator: op, qty: 0, revenue: 0, profit: 0 };
          }
          operatorShareMap[op].qty += item.quantity;
          operatorShareMap[op].revenue += item.netSubtotal;
          operatorShareMap[op].profit += item.netProfit;

          const vKey = item.voucherId || item.productId || item.itemName;
          if (!topVoucherMap[vKey]) {
            topVoucherMap[vKey] = {
              id: vKey,
              name: item.itemName,
              operator: op,
              qty: 0,
              revenue: 0,
              profit: 0,
            };
          }
          topVoucherMap[vKey].qty += item.quantity;
          topVoucherMap[vKey].revenue += item.netSubtotal;
          topVoucherMap[vKey].profit += item.netProfit;
        } else {
          posRevenue += item.netSubtotal;
          posCost += item.costPrice * item.quantity;
          posProfit += item.netProfit;
          posQty += item.quantity;

          const pKey = item.productId || item.itemName;
          if (!topProductMap[pKey]) {
            topProductMap[pKey] = {
              id: pKey,
              name: item.itemName,
              qty: 0,
              revenue: 0,
              profit: 0,
            };
          }
          topProductMap[pKey].qty += item.quantity;
          topProductMap[pKey].revenue += item.netSubtotal;
          topProductMap[pKey].profit += item.netProfit;
        }
      }
    }

    // 2. Fetch Digital Transactions in Date Range
    const digitalTrx = await prisma.digitalTransaction.findMany({
      where: { createdAt: dateFilter, status: "SUCCESS" },
      include: { digitalProduct: true },
    });

    const digitalRevenue = digitalTrx.reduce((sum, d) => sum + d.sellingPrice, 0);
    const digitalCost = digitalTrx.reduce((sum, d) => sum + d.costPrice, 0);
    const digitalProfit = digitalTrx.reduce((sum, d) => sum + d.profit, 0);

    const digitalCategoryShare: Record<string, { category: string; count: number; revenue: number; profit: number }> = {};
    for (const trx of digitalTrx) {
      const cat = trx.digitalProduct?.category || "PULSA";
      if (!digitalCategoryShare[cat]) {
        digitalCategoryShare[cat] = { category: cat, count: 0, revenue: 0, profit: 0 };
      }
      digitalCategoryShare[cat].count += 1;
      digitalCategoryShare[cat].revenue += trx.sellingPrice;
      digitalCategoryShare[cat].profit += trx.profit;
    }

    // 2b. Fetch Completed & Paid Service Records (Jasa Servis HP)
    const services = await (prisma as any).serviceRecord.findMany({
      where: {
        status: "COMPLETED",
        paymentStatus: "PAID",
        OR: [
          { completedAt: dateFilter },
          { completedAt: null, createdAt: dateFilter },
        ],
      },
    });

    const serviceRevenue = services.reduce((sum: number, s: any) => sum + (s.serviceFee || 0), 0);
    const serviceCost = services.reduce(
      (sum: number, s: any) => sum + (s.sparepartCost || 0) + (s.technicianFee || 0),
      0
    );
    const serviceProfit = services.reduce((sum: number, s: any) => sum + (s.storeProfit || 0), 0);
    const serviceCount = services.length;

    // 3. Fetch Expenses
    const expenses = await prisma.expense.findMany({
      where: { date: dateFilter },
    });
    const totalExpenses = expenses.reduce((sum, e) => sum + e.amount, 0);

    // 4. Combined Metrics (Inclusive of Service HP)
    const totalGrossRevenue = posRevenue + voucherRevenue + digitalRevenue + serviceRevenue;
    const totalGrossProfit = posProfit + voucherProfit + digitalProfit + serviceProfit;
    const netProfit = totalGrossProfit - totalExpenses;

    const posMargin = posRevenue > 0 ? (posProfit / posRevenue) * 100 : 0;
    const voucherMargin = voucherRevenue > 0 ? (voucherProfit / voucherRevenue) * 100 : 0;
    const digitalMargin = digitalRevenue > 0 ? (digitalProfit / digitalRevenue) * 100 : 0;
    const serviceMargin = serviceRevenue > 0 ? (serviceProfit / serviceRevenue) * 100 : 0;
    const overallGrossMargin = totalGrossRevenue > 0 ? (totalGrossProfit / totalGrossRevenue) * 100 : 0;
    const netMargin = totalGrossRevenue > 0 ? (netProfit / totalGrossRevenue) * 100 : 0;

    // Profit share breakdown
    const posProfitShare = totalGrossProfit > 0 ? (posProfit / totalGrossProfit) * 100 : 0;
    const voucherProfitShare = totalGrossProfit > 0 ? (voucherProfit / totalGrossProfit) * 100 : 0;
    const digitalProfitShare = totalGrossProfit > 0 ? (digitalProfit / totalGrossProfit) * 100 : 0;
    const serviceProfitShare = totalGrossProfit > 0 ? (serviceProfit / totalGrossProfit) * 100 : 0;

    // Average Order Value (AOV)
    const totalTrxCount = sales.length + digitalTrx.length + serviceCount;
    const averageOrderValue = totalTrxCount > 0 ? Math.round(totalGrossRevenue / totalTrxCount) : 0;
    const averageProfitPerTrx = totalTrxCount > 0 ? Math.round(totalGrossProfit / totalTrxCount) : 0;

    // Opex to Revenue & Gross Profit
    const expenseToRevenueRatio = totalGrossRevenue > 0 ? (totalExpenses / totalGrossRevenue) * 100 : 0;
    const expenseToProfitRatio =
      totalGrossProfit > 0
        ? (totalExpenses / totalGrossProfit) * 100
        : totalExpenses > 0
        ? 100
        : 0;

    // Daily Trend for charts (Last up to 14 days, presisi WIB)
    const trendDaysCount = Math.min(rangeDays, 14);
    const trendData: { date: string; revenue: number; profit: number; expenses: number }[] = [];

    for (let i = trendDaysCount - 1; i >= 0; i--) {
      const targetDateStr = shiftWIBDateString(todayWibStr, -i);
      const { startOfDay: dStart, endOfDay: dEnd } = getWIBDayRange(targetDateStr);
      const label = dStart.toLocaleDateString("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "numeric",
        month: "short",
      });

      const [dSales, dDig, dSrv, dExp] = await Promise.all([
        prisma.sale.findMany({
          where: {
            createdAt: { gte: dStart, lte: dEnd },
            paymentStatus: { not: "CANCELLED" },
          },
          include: { items: true },
        }),
        prisma.digitalTransaction.findMany({
          where: { createdAt: { gte: dStart, lte: dEnd }, status: "SUCCESS" },
        }),
        (prisma as any).serviceRecord.findMany({
          where: {
            status: "COMPLETED",
            paymentStatus: "PAID",
            OR: [
              { completedAt: { gte: dStart, lte: dEnd } },
              { completedAt: null, createdAt: { gte: dStart, lte: dEnd } },
            ],
          },
        }),
        prisma.expense.findMany({
          where: { date: { gte: dStart, lte: dEnd } },
        }),
      ]);

      const rev =
        dSales.reduce((sum, s) => sum + s.finalAmount, 0) +
        dDig.reduce((sum, d) => sum + d.sellingPrice, 0) +
        dSrv.reduce((sum: number, sr: any) => sum + (sr.serviceFee || 0), 0);

      const prof =
        dSales.reduce(
          (sum, s) =>
            sum + allocateSaleItemsNetRevenue(s).reduce((acc, it) => acc + it.netProfit, 0),
          0
        ) +
        dDig.reduce((sum, d) => sum + d.profit, 0) +
        dSrv.reduce((sum: number, sr: any) => sum + (sr.storeProfit || 0), 0);

      const exp = dExp.reduce((sum, e) => sum + e.amount, 0);

      trendData.push({ date: label, revenue: rev, profit: prof, expenses: exp });
    }

    // Smart Generated Insights based on real calculations
    const insights: { type: "SUCCESS" | "WARNING" | "INFO"; title: string; desc: string }[] = [];

    // Insight 1: Most profitable channel
    const channels = [
      { name: "Aksesoris & Produk POS", margin: posMargin, profit: posProfit, share: posProfitShare },
      { name: "Voucher Fisik", margin: voucherMargin, profit: voucherProfit, share: voucherProfitShare },
      { name: "Produk Digital (PPOB)", margin: digitalMargin, profit: digitalProfit, share: digitalProfitShare },
      { name: "Jasa Servis HP", margin: serviceMargin, profit: serviceProfit, share: serviceProfitShare },
    ].sort((a, b) => b.margin - a.margin);

    insights.push({
      type: "SUCCESS",
      title: `Channel Margin Tertinggi: ${channels[0].name}`,
      desc: `${channels[0].name} menghasilkan margin keuntungan tertinggi (${channels[0].margin.toFixed(
        1
      )}%) dan menyumbang ${channels[0].share.toFixed(1)}% dari total laba kotor toko.`,
    });

    // Insight 2: Operational Expense Efficiency
    if (totalGrossProfit <= 0 && totalExpenses > 0) {
      insights.push({
        type: "WARNING",
        title: "Peringatan: Pengeluaran Tanpa Laba Kotor",
        desc: `Tercatat beban operasional sebesar Rp ${totalExpenses.toLocaleString(
          "id-ID"
        )} sementara laba kotor periode ini masih Rp 0. Pantau arus kas operasional toko.`,
      });
    } else if (expenseToProfitRatio <= 25) {
      insights.push({
        type: "SUCCESS",
        title: "Beban Operasional Sangat Sehat",
        desc: `Beban operasional hanya menghabiskan ${expenseToProfitRatio.toFixed(
          1
        )}% dari laba kotor (di bawah batas ideal 30%). Efisiensi pengeluaran toko sangat prima.`,
      });
    } else if (expenseToProfitRatio <= 45) {
      insights.push({
        type: "INFO",
        title: "Beban Operasional Dalam Batas Wajar",
        desc: `Beban operasional menyerap ${expenseToProfitRatio.toFixed(
          1
        )}% dari laba kotor. Terus jaga pengeluaran rutin seperti utilitas dan konsumsi operasional.`,
      });
    } else {
      insights.push({
        type: "WARNING",
        title: "Peringatan: Beban Operasional Cukup Tinggi",
        desc: `Beban operasional telah menyerap ${expenseToProfitRatio.toFixed(
          1
        )}% dari laba kotor toko. Disarankan mengevaluasi pos-pos pengeluaran terbesar.`,
      });
    }

    // Insight 3: Top Operator in Physical Vouchers
    const sortedOperators = Object.values(operatorShareMap).sort((a, b) => b.qty - a.qty);
    if (sortedOperators.length > 0) {
      const topOp = sortedOperators[0];
      const opPct = voucherQty > 0 ? ((topOp.qty / voucherQty) * 100).toFixed(1) : "0";
      insights.push({
        type: "INFO",
        title: `Operator Terlaris: ${topOp.operator}`,
        desc: `Voucher fisik ${topOp.operator} mendominasi ${opPct}% (${topOp.qty} pcs) dari seluruh penjualan voucher fisik periode ini. Pastikan ketersediaan stok fisik ${topOp.operator} selalu terjaga.`,
      });
    }

    // Insight 4: Average Order Value
    insights.push({
      type: "INFO",
      title: "Rata-rata Nilai Transaksi (AOV)",
      desc: `Setiap transaksi pelanggan rata-rata bernilai Rp ${averageOrderValue.toLocaleString(
        "id-ID"
      )} dengan kontribusi keuntungan rata-rata Rp ${averageProfitPerTrx.toLocaleString(
        "id-ID"
      )} per transaksi.`,
    });

    return NextResponse.json({
      periodDays: rangeDays,
      summary: {
        totalGrossRevenue,
        totalGrossProfit,
        totalExpenses,
        netProfit,
        overallGrossMargin: Number(overallGrossMargin.toFixed(1)),
        netMargin: Number(netMargin.toFixed(1)),
        averageOrderValue,
        averageProfitPerTrx,
        totalTrxCount,
        expenseToRevenueRatio: Number(expenseToRevenueRatio.toFixed(1)),
        expenseToProfitRatio: Number(expenseToProfitRatio.toFixed(1)),
      },
      channelComparison: [
        {
          channel: "POS Aksesoris",
          revenue: posRevenue,
          cost: posCost,
          profit: posProfit,
          margin: Number(posMargin.toFixed(1)),
          profitShare: Number(posProfitShare.toFixed(1)),
          volume: posQty,
          unit: "unit",
        },
        {
          channel: "Voucher Fisik",
          revenue: voucherRevenue,
          cost: voucherCost,
          profit: voucherProfit,
          margin: Number(voucherMargin.toFixed(1)),
          profitShare: Number(voucherProfitShare.toFixed(1)),
          volume: voucherQty,
          unit: "pcs",
        },
        {
          channel: "Produk Digital",
          revenue: digitalRevenue,
          cost: digitalCost,
          profit: digitalProfit,
          margin: Number(digitalMargin.toFixed(1)),
          profitShare: Number(digitalProfitShare.toFixed(1)),
          volume: digitalTrx.length,
          unit: "trx",
        },
        {
          channel: "Jasa Servis HP",
          revenue: serviceRevenue,
          cost: serviceCost,
          profit: serviceProfit,
          margin: Number(serviceMargin.toFixed(1)),
          profitShare: Number(serviceProfitShare.toFixed(1)),
          volume: serviceCount,
          unit: "unit",
        },
      ],
      topProducts: Object.values(topProductMap).sort((a, b) => b.profit - a.profit).slice(0, 5),
      topVouchers: Object.values(topVoucherMap).sort((a, b) => b.profit - a.profit).slice(0, 5),
      operatorShares: sortedOperators,
      digitalShares: Object.values(digitalCategoryShare).sort((a, b) => b.revenue - a.revenue),
      trendData,
      insights,
    });
  } catch (error) {
    console.error("GET Business Analytics Error:", error);
    return NextResponse.json({ error: "Gagal mengambil data analisis bisnis" }, { status: 500 });
  }
}
