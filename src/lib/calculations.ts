/**
 * Calculates profit for physical product sales
 */
export function calculateProductProfit(
  sellingPrice: number,
  costPrice: number,
  quantity: number
): number {
  return (sellingPrice - costPrice) * quantity;
}

/**
 * Calculates profit for digital transactions
 * Realized only when status is SUCCESS
 */
export function calculateDigitalProfit(
  sellingPrice: number,
  costPrice: number,
  status: string
): number {
  if (status === "SUCCESS") {
    return sellingPrice - costPrice;
  }
  return 0;
}

/**
 * Format currency to IDR Rupiah
 */
export function formatRupiah(amount: number): string {
  return new Intl.NumberFormat("id-ID", {
    style: "currency",
    currency: "IDR",
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(amount);
}

export interface SaleItemForAllocation {
  subtotal: number;
  costPrice: number;
  quantity: number;
  profit?: number;
}

/**
 * Mengalokasikan diskon tingkat transaksi (sale.discount) secara proporsional
 * ke setiap SaleItem sehingga total netSubtotal === sale.finalAmount secara presisi
 * (hingga satuan Rupiah tanpa selisih pembulatan).
 */
export function allocateSaleItemsNetRevenue<T extends SaleItemForAllocation>(sale: {
  totalAmount: number;
  discount?: number | null;
  finalAmount: number;
  items: T[];
}): Array<T & { netSubtotal: number; netProfit: number }> {
  const items = sale.items || [];
  if (items.length === 0) return [];

  const grossTotal =
    sale.totalAmount > 0
      ? sale.totalAmount
      : items.reduce((sum, it) => sum + (it.subtotal || 0), 0);
  const discount = Math.max(0, sale.discount || 0);
  const targetFinal =
    sale.finalAmount !== undefined && sale.finalAmount !== null
      ? Math.max(0, sale.finalAmount)
      : Math.max(0, grossTotal - discount);

  // Jika tidak ada diskon atau grossTotal === targetFinal, langsung pakai nilai asli
  if (discount === 0 || grossTotal <= 0 || Math.abs(grossTotal - targetFinal) < 0.01) {
    return items.map((it) => {
      const sub = it.subtotal || 0;
      const cogs = (it.costPrice || 0) * (it.quantity || 1);
      return {
        ...it,
        netSubtotal: sub,
        netProfit: sub - cogs,
      };
    });
  }

  const ratio = targetFinal / grossTotal;
  const allocated = items.map((it) => {
    const netSub = Math.round((it.subtotal || 0) * ratio);
    return { item: it, netSubtotal: netSub };
  });

  // Koreksi selisih pembulatan Rupiah ke item dengan subtotal terbesar agar pas ke targetFinal
  const allocatedSum = allocated.reduce((sum, a) => sum + a.netSubtotal, 0);
  const remainder = Math.round(targetFinal - allocatedSum);
  if (remainder !== 0 && allocated.length > 0) {
    let largestIdx = 0;
    for (let i = 1; i < allocated.length; i++) {
      if ((allocated[i].item.subtotal || 0) > (allocated[largestIdx].item.subtotal || 0)) {
        largestIdx = i;
      }
    }
    allocated[largestIdx].netSubtotal = Math.max(0, allocated[largestIdx].netSubtotal + remainder);
  }

  return allocated.map(({ item, netSubtotal }) => {
    const cogs = (item.costPrice || 0) * (item.quantity || 1);
    return {
      ...item,
      netSubtotal,
      netProfit: netSubtotal - cogs,
    };
  });
}
