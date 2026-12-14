/**
 * Utilitas Klasifikasi Produk & Transaksi ChiCha Mobile
 * Sesuai Standar Laporan Harian & Setoran Kas Toko:
 * 1. Penjualan Pulsa: Transaksi Digital (PPOB / Pulsa)
 * 2. Penjualan Voucher / Aqua / Tisu: Voucher Fisik + Air Mineral (Aqua, Aquaviva) + Tisu
 * 3. Penjualan Aksesoris (Acc): Aksesoris umum + Temp (Tempered Glass) + HP (Unit) + Batt (Baterai)
 * 4. Service HP: Jasa servis handphone
 */

export type ChiChaCategoryGroup = "PULSA" | "VOUCHER_AQUA_TISU" | "AKSESORIS" | "SERVICE";

export interface ItemClassificationInput {
  itemType?: string | null; // "PRODUCT" | "VOUCHER"
  itemName?: string | null;
  productType?: string | null; // "ACCESSORY" | "GENERAL" | "VOUCHER_ITEM"
  categoryName?: string | null;
}

/**
 * Mengklasifikasikan item penjualan apakah masuk ke Voucher/Aqua/Tisu atau Aksesoris (termasuk Temp, HP, Batt)
 */
export function classifySaleItem(input: ItemClassificationInput): "VOUCHER_AQUA_TISU" | "AKSESORIS" {
  // 1. Voucher Fisik atau Produk yang ditandai eksplisit sebagai kelompok Voucher (VOUCHER_ITEM)
  if (
    input.itemType === "VOUCHER" ||
    (input.productType || "").toUpperCase() === "VOUCHER_ITEM"
  ) {
    return "VOUCHER_AQUA_TISU";
  }

  const name = (input.itemName || "").toLowerCase();
  const cat = (input.categoryName || "").toLowerCase();

  // Pastikan produk aksesoris yang kebetulan mengandung warna "aqua" (mis. "Case Aqua Blue") tetap masuk AKSESORIS.
  // Jangan memblokir berdasarkan kategori generik "Aksesoris" karena Aqua/Tisu di toko sering masih memakai kategori default tersebut.
  const isExplicitAccessory =
    /(?<![a-z])(case|casing|silikon|softcase|hardcase|charger|kabel|cable|temp|tempered|anti\s*gores|batt|baterai|battery|headset|earphone|earbuds|tws|adaptor|adapter|holder|powerbank|lcd|sparepart|hp|handphone)(?![a-z])/.test(
      name
    ) ||
    /(?<![a-z])(tempered|baterai|charger|kabel|case|handphone|sparepart)(?![a-z])/.test(cat);

  // 2. Air Mineral (Aqua / Aquviva / Le Minerale / Mineral) dan Tisu (Tissue / Paseo / Nice / dll.)
  const isAquaOrTisu =
    !isExplicitAccessory &&
    (name.includes("aquviva") ||
      name.includes("aquaviva") ||
      /(?<![a-z])aqua(?![a-z])/.test(name) ||
      name.includes("mineral") ||
      /le\s*minerale/.test(name) ||
      /(?<![a-z])vit(?![a-z])/.test(name) ||
      /(?<![a-z])cleo(?![a-z])/.test(name) ||
      /(?<![a-z])club(?![a-z])/.test(name) ||
      /(?<![a-z])ades(?![a-z])/.test(name) ||
      name.includes("pristine") ||
      name.includes("amidis") ||
      name.includes("air minum") ||
      name.includes("tisu") ||
      name.includes("tissue") ||
      name.includes("paseo") ||
      /(?<![a-z])nice(?![a-z])/.test(name) ||
      name.includes("tessa") ||
      name.includes("jolly") ||
      name.includes("montiss") ||
      name.includes("livi") ||
      cat.includes("minuman") ||
      cat.includes("tisu") ||
      cat.includes("tissue") ||
      cat.includes("konsumsi") ||
      cat.includes("air mineral") ||
      cat.includes("voucher"));

  if (isAquaOrTisu) {
    return "VOUCHER_AQUA_TISU";
  }

  // 3. Aksesoris (Acc): Termasuk Temp (Tempered Glass), HP (Unit Handphone), Batt (Baterai), Charger, Case, dll.
  return "AKSESORIS";
}

export function isVoucherGroupProduct(p: {
  name?: string | null;
  type?: string | null;
  category?: { name?: string | null } | null;
}): boolean {
  return (
    classifySaleItem({
      itemType: "PRODUCT",
      itemName: p.name,
      productType: p.type,
      categoryName: p.category?.name,
    }) === "VOUCHER_AQUA_TISU"
  );
}

