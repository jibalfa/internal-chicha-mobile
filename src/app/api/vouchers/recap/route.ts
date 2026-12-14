import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withDbRetry } from "@/lib/dbRetry";
import { getWIBPeriodRange, getWIBTodayRange, getWIBDayRange, getWIBDateString } from "@/lib/wibTime";
import { classifySaleItem } from "@/lib/itemClassification";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const isOwner = session.role === "OWNER";

  try {
    const { searchParams } = new URL(request.url);
    const range = (searchParams.get("range") || "DAILY").toUpperCase();
    const dateParam = searchParams.get("date");
    const monthParam = searchParams.get("month"); // e.g. "2026-10"

    let startDate: Date;
    let endDate: Date;

    if (range === "DAILY") {
      const targetDate = dateParam || getWIBDateString();
      const dayRange = getWIBDayRange(targetDate);
      startDate = dayRange.startOfDay;
      endDate = dayRange.endOfDay;
    } else if (range === "WEEKLY") {
      const p = getWIBPeriodRange("7DAYS");
      startDate = p.startDate;
      endDate = p.endDate;
    } else if (range === "MONTHLY") {
      if (monthParam) {
        const parts = monthParam.split("-");
        if (parts.length === 2) {
          const y = parseInt(parts[0], 10);
          const m = parseInt(parts[1], 10);
          const lastDay = new Date(y, m, 0).getDate();
          const pad = (n: number) => String(n).padStart(2, "0");
          const p = getWIBPeriodRange("CUSTOM", `${y}-${pad(m)}-01`, `${y}-${pad(m)}-${pad(lastDay)}`);
          startDate = p.startDate;
          endDate = p.endDate;
        } else {
          const p = getWIBPeriodRange("THIS_MONTH");
          startDate = p.startDate;
          endDate = p.endDate;
        }
      } else {
        const p = getWIBPeriodRange("THIS_MONTH");
        startDate = p.startDate;
        endDate = p.endDate;
      }
    } else {
      const today = getWIBTodayRange();
      startDate = today.startDate;
      endDate = today.endDate;
    }

    const recapData = await withDbRetry(async () => {
      const rawSaleItems = await prisma.saleItem.findMany({
        where: {
          quantity: { gt: 0 }, // Hanya ambil kuantitas yang benar-benar terjual > 0
          sale: {
            paymentStatus: { not: "CANCELLED" },
            OR: [
              // 1. Transaksi dibuat di rentang tanggal ini (baik Tunai, QRIS, Transfer, maupun Kredit)
              {
                createdAt: {
                  gte: startDate,
                  lte: endDate,
                },
              },
              // 2. Transaksi Kredit masa lalu yang dilunasi di rentang tanggal ini
              {
                paymentMethod: "CREDIT",
                paymentStatus: "PAID",
                paidAt: {
                  gte: startDate,
                  lte: endDate,
                },
              },
            ],
          },
        },
        include: {
          sale: {
            select: {
              id: true,
              invoiceNumber: true,
              totalAmount: true,
              discount: true,
              finalAmount: true,
              createdAt: true,
              paymentMethod: true,
              paymentStatus: true,
              paidAt: true,
              customerName: true,
              notes: true,
              cashier: { select: { id: true, name: true } },
            },
          },
          voucher: {
            select: {
              id: true,
              operator: true,
              nominal: true,
            },
          },
          product: {
            select: {
              id: true,
              name: true,
              brand: true,
              type: true,
              category: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: {
          sale: { createdAt: "desc" },
        },
      });

      // Sertakan Voucher Fisik + Produk POS bertipe Aqua / Tisu / Air Mineral
      const saleItems = rawSaleItems.filter(
        (it: any) =>
          classifySaleItem({
            itemType: it.itemType,
            itemName: it.itemName,
            productType: it.product?.type,
            categoryName: it.product?.category?.name,
          }) === "VOUCHER_AQUA_TISU"
      );

      // Aggregate totals
      let totalSold = 0;
      let totalRevenue = 0;
      let totalProfit = 0;
      let totalCost = 0;
      let unpaidRevenue = 0;

      // Grouping breakdown by date (YYYY-MM-DD)
      const dayMap = new Map<
        string,
        {
          dateStr: string;
          label: string;
          soldCount: number;
          revenue: number;
          profit: number;
          cost: number;
          operators: Record<string, number>;
        }
      >();

      // Also grouping by operator
      const operatorMap = new Map<
        string,
        {
          operator: string;
          soldCount: number;
          revenue: number;
          profit: number;
        }
      >();

      // Detailed sales list
      const salesList: any[] = [];

      for (const item of saleItems) {
        const qty = item.quantity;
        if (qty <= 0) continue; // Jangan proses item 0 pcs

        const saleRec = item.sale as any;
        const discountRatio =
          saleRec && saleRec.totalAmount > 0 && saleRec.discount > 0
            ? Math.max(0, saleRec.finalAmount) / saleRec.totalAmount
            : 1;
        const rev = Math.round(item.subtotal * discountRatio);
        const cost = item.costPrice * qty;
        const prof = rev - cost;

        const isCredit = saleRec?.paymentMethod === "CREDIT";
        const isPaid = saleRec?.paymentStatus === "PAID";
        const isPaidInPeriod =
          isCredit &&
          isPaid &&
          ((saleRec?.paidAt &&
            new Date(saleRec.paidAt) >= startDate &&
            new Date(saleRec.paidAt) <= endDate) ||
            (!saleRec?.paidAt &&
              new Date(saleRec.createdAt) >= startDate &&
              new Date(saleRec.createdAt) <= endDate));
        const isCreatedInPeriod =
          new Date(saleRec.createdAt) >= startDate &&
          new Date(saleRec.createdAt) <= endDate;

        // Cash-basis recognition:
        // - Non-credit: Realized if created in period
        // - Credit: Realized if paid in period
        const isRealized = !isCredit ? isCreatedInPeriod : isPaidInPeriod;

        if (isRealized) {
          totalRevenue += rev;
          totalProfit += prof;
          totalCost += cost;
        } else if (isCredit && !isPaid) {
          unpaidRevenue += rev;
        }

        if (isCreatedInPeriod) {
          totalSold += qty;
        }

        const effectiveDate =
          isCredit && saleRec?.paidAt ? new Date(saleRec.paidAt) : new Date(saleRec.createdAt);
        const dateKey = getWIBDateString(effectiveDate);

        if (!dayMap.has(dateKey)) {
          const dateLabel = effectiveDate.toLocaleDateString("id-ID", {
            timeZone: "Asia/Jakarta",
            weekday: "short",
            day: "numeric",
            month: "short",
            year: "numeric",
          });
          dayMap.set(dateKey, {
            dateStr: dateKey,
            label: dateLabel,
            soldCount: 0,
            revenue: 0,
            profit: 0,
            cost: 0,
            operators: {},
          });
        }

        const dayEntry = dayMap.get(dateKey)!;
        const opName = item.voucher?.operator || "Aqua / Tisu";
        if (isCreatedInPeriod) {
          dayEntry.soldCount += qty;
          dayEntry.operators[opName] = (dayEntry.operators[opName] || 0) + qty;
        }
        if (isRealized) {
          dayEntry.revenue += rev;
          dayEntry.profit += prof;
          dayEntry.cost += cost;
        }

        // Group by operator
        if (!operatorMap.has(opName)) {
          operatorMap.set(opName, {
            operator: opName,
            soldCount: 0,
            revenue: 0,
            profit: 0,
          });
        }
        const opEntry = operatorMap.get(opName)!;
        if (isCreatedInPeriod) {
          opEntry.soldCount += qty;
        }
        if (isRealized) {
          opEntry.revenue += rev;
          opEntry.profit += prof;
        }

        // Add to detailed sales list
        const isPOS = !saleRec?.invoiceNumber?.startsWith("VCH-");
        salesList.push({
          id: item.id,
          saleId: saleRec?.id,
          itemType: item.itemType,
          invoiceNumber: saleRec?.invoiceNumber || "-",
          source: isPOS ? "POS" : "DAILY_RECORD",
          sourceLabel: isPOS ? "Kasir POS" : "Pencatatan Sisa Stok",
          createdAt: saleRec?.createdAt,
          paidAt: saleRec?.paidAt,
          effectiveDate: effectiveDate.toISOString(),
          itemName: item.itemName,
          operator: item.voucher?.operator || "Aqua / Tisu",
          nominal: item.voucher?.nominal || (item as any).product?.brand || (item as any).product?.category?.name || "",
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          subtotal: rev,
          profit: isOwner ? (isRealized ? prof : 0) : 0,
          costPrice: isOwner ? item.costPrice : 0,
          voucherId: item.voucherId,
          productId: item.productId,
          paymentMethod: saleRec?.paymentMethod || "CASH",
          paymentStatus: saleRec?.paymentStatus || "PAID",
          customerName: saleRec?.customerName || null,
          cashierName: saleRec?.cashier?.name || "Kasir",
          notes: saleRec?.notes || null,
          isRealized,
        });
      }

      // Sort daily breakdown descending by date
      const dailyBreakdown = Array.from(dayMap.values())
        .filter((row) => row.soldCount > 0 || row.revenue > 0)
        .sort((a, b) => b.dateStr.localeCompare(a.dateStr))
        .map((row) => ({
          ...row,
          profit: isOwner ? row.profit : 0,
          cost: isOwner ? row.cost : 0,
        }));

      // Sort operator breakdown descending by quantity sold
      const operatorBreakdown = Array.from(operatorMap.values())
        .filter((row) => row.soldCount > 0 || row.revenue > 0)
        .sort((a, b) => b.soldCount - a.soldCount)
        .map((row) => ({
          ...row,
          profit: isOwner ? row.profit : 0,
        }));

      // Sort salesList descending by createdAt
      salesList.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );

      return {
        period: {
          range,
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString(),
        },
        summary: {
          totalSold,
          totalRevenue,
          totalProfit: isOwner ? totalProfit : 0,
          totalCost: isOwner ? totalCost : 0,
          unpaidRevenue,
          profitMarginPct:
            isOwner && totalRevenue > 0
              ? Math.round((totalProfit / totalRevenue) * 1000) / 10
              : 0,
          totalTransactions: salesList.length,
          posCount: salesList.filter((s) => s.source === "POS").length,
          posSold: salesList
            .filter((s) => s.source === "POS")
            .reduce((sum, s) => sum + s.quantity, 0),
          dailyRecordCount: salesList.filter((s) => s.source === "DAILY_RECORD").length,
          dailyRecordSold: salesList
            .filter((s) => s.source === "DAILY_RECORD")
            .reduce((sum, s) => sum + s.quantity, 0),
        },
        dailyBreakdown,
        operatorBreakdown,
        salesList,
        isOwner,
      };
    }, { operationName: "GET Voucher Recap" });

    return NextResponse.json(recapData);
  } catch (error: any) {
    console.error("GET Voucher Recap Error:", error);
    return NextResponse.json(
      { error: error.message || "Gagal mengambil rekapan voucher" },
      { status: 500 }
    );
  }
}
