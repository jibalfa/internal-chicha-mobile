"use client";

import React, { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { notifyDataChanged, useLiveSync } from "@/lib/liveSync";
import {
  Package,
  Plus,
  Search,
  Filter,
  AlertTriangle,
  FolderPlus,
  Truck,
  Edit2,
  Trash2,
  CheckCircle2,
  TrendingUp,
  ScanBarcode,
  Camera,
  Sparkles,
} from "lucide-react";
import { formatRupiah } from "@/lib/calculations";
import { isVoucherGroupProduct } from "@/lib/itemClassification";
import BarcodeScannerModal from "@/components/BarcodeScannerModal";

interface Category {
  id: string;
  name: string;
  description: string | null;
}

interface Supplier {
  id: string;
  name: string;
  phone: string | null;
  contactPerson: string | null;
}

interface Product {
  id: string;
  sku: string;
  barcode?: string | null;
  name: string;
  categoryId: string;
  brand: string | null;
  costPrice: number;
  sellingPrice: number;
  stock: number;
  minStock: number;
  supplierId: string | null;
  type: "ACCESSORY" | "GENERAL" | "VOUCHER_ITEM";
  isActive: boolean;
  category: Category;
  supplier: Supplier | null;
}

interface ProductListClientProps {
  initialProducts: Product[];
  categories: Category[];
  suppliers: Supplier[];
  userRole: string;
}

export default function ProductListClient({
  initialProducts,
  categories: initialCategories,
  suppliers: initialSuppliers,
  userRole,
}: ProductListClientProps) {
  const router = useRouter();
  const isOwner = userRole === "OWNER";
  const [products, setProducts] = useState<Product[]>(initialProducts);
  const [categories, setCategories] = useState<Category[]>(initialCategories);
  const [suppliers, setSuppliers] = useState<Supplier[]>(initialSuppliers);

  useEffect(() => {
    setProducts(initialProducts);
  }, [initialProducts]);

  useEffect(() => {
    setCategories(initialCategories);
  }, [initialCategories]);

  useEffect(() => {
    setSuppliers(initialSuppliers);
  }, [initialSuppliers]);

  const refreshProducts = useCallback(async () => {
    try {
      const [pRes, cRes, sRes] = await Promise.all([
        fetch(`/api/products?_t=${Date.now()}`, { cache: "no-store" }),
        fetch(`/api/categories?_t=${Date.now()}`, { cache: "no-store" }),
        fetch(`/api/suppliers?_t=${Date.now()}`, { cache: "no-store" }),
      ]);
      if (pRes.ok) {
        const pData = await pRes.json();
        if (Array.isArray(pData.products)) setProducts(pData.products);
      }
      if (cRes.ok) {
        const cData = await cRes.json();
        if (Array.isArray(cData.categories)) setCategories(cData.categories);
      }
      if (sRes.ok) {
        const sData = await sRes.json();
        if (Array.isArray(sData.suppliers)) setSuppliers(sData.suppliers);
      }
    } catch (err) {
      console.error("Gagal menyegarkan katalog produk:", err);
    }
  }, []);

  const [search, setSearch] = useState("");
  const [selectedType, setSelectedType] = useState<string>("ALL");
  const [selectedCategory, setSelectedCategory] = useState<string>("ALL");
  const [onlyLowStock, setOnlyLowStock] = useState(false);

  // Modals
  const [isAddProductOpen, setIsAddProductOpen] = useState(false);
  const [isCategoryModalOpen, setIsCategoryModalOpen] = useState(false);
  const [isSupplierModalOpen, setIsSupplierModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [productToDelete, setProductToDelete] = useState<Product | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [successToast, setSuccessToast] = useState<string | null>(null);

  // Form states
  const [formData, setFormData] = useState({
    sku: "",
    barcode: "",
    name: "",
    categoryId: categories[0]?.id || "",
    brand: "",
    costPrice: 0,
    sellingPrice: 0,
    stock: 0,
    minStock: 5,
    supplierId: suppliers[0]?.id || "",
    type: "ACCESSORY" as "ACCESSORY" | "GENERAL" | "VOUCHER_ITEM",
  });

  const [scannerTarget, setScannerTarget] = useState<"ADD_FORM" | "EDIT_FORM" | null>(null);

  const [categoryForm, setCategoryForm] = useState({ name: "", description: "" });
  const [supplierForm, setSupplierForm] = useState({ name: "", phone: "", contactPerson: "", address: "" });
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useLiveSync(refreshProducts, {
    intervalMs: 20000,
    paused: isAddProductOpen || Boolean(editingProduct) || isCategoryModalOpen || isSupplierModalOpen || Boolean(productToDelete),
    scopes: ["products", "inventory", "sales", "all"],
  });

  // Metrics
  const totalProducts = products.length;
  const accessoryStock = products
    .filter((p) => p.type === "ACCESSORY")
    .reduce((sum, p) => sum + p.stock, 0);
  const totalStock = products.reduce((sum, p) => sum + p.stock, 0);
  const lowStockCount = products.filter((p) => p.stock <= p.minStock).length;

  // Filtered Products
  const filteredProducts = products.filter((p) => {
    const matchesSearch =
      p.name.toLowerCase().includes(search.toLowerCase()) ||
      p.sku.toLowerCase().includes(search.toLowerCase()) ||
      (p.barcode && p.barcode.toLowerCase().includes(search.toLowerCase())) ||
      (p.brand && p.brand.toLowerCase().includes(search.toLowerCase()));

    const matchesType = selectedType === "ALL" || p.type === selectedType;
    const matchesCategory = selectedCategory === "ALL" || p.categoryId === selectedCategory;
    const matchesLowStock = !onlyLowStock || p.stock <= p.minStock;

    return matchesSearch && matchesType && matchesCategory && matchesLowStock;
  });

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErrorMessage(null);

    try {
      const res = await fetch("/api/products", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...formData,
          barcode: formData.barcode?.trim() || null,
          costPrice: Number(formData.costPrice),
          sellingPrice: Number(formData.sellingPrice),
          stock: Number(formData.stock),
          minStock: Number(formData.minStock),
          supplierId: formData.supplierId || null,
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Gagal menyimpan produk");

      setProducts((prev) => [data.product, ...prev]);
      setIsAddProductOpen(false);
      setFormData({
        sku: "",
        barcode: "",
        name: "",
        categoryId: categories[0]?.id || "",
        brand: "",
        costPrice: 0,
        sellingPrice: 0,
        stock: 0,
        minStock: 5,
        supplierId: suppliers[0]?.id || "",
        type: "ACCESSORY",
      });
      setSuccessToast(`Produk "${data.product.name}" berhasil ditambahkan!`);
      setTimeout(() => setSuccessToast(null), 4000);
      router.refresh();
      notifyDataChanged("products");
    } catch (err: any) {
      setErrorMessage(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProduct) return;
    setLoading(true);
    setErrorMessage(null);

    try {
      const res = await fetch(`/api/products/${editingProduct.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sku: editingProduct.sku,
          barcode: editingProduct.barcode?.trim() || null,
          name: editingProduct.name,
          categoryId: editingProduct.categoryId,
          brand: editingProduct.brand,
          ...(isOwner ? { costPrice: Number(editingProduct.costPrice) } : {}),
          sellingPrice: Number(editingProduct.sellingPrice),
          minStock: Number(editingProduct.minStock),
          supplierId: editingProduct.supplierId || null,
          type: editingProduct.type,
        }),
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Gagal memperbarui produk");

      setProducts((prev) => prev.map((p) => (p.id === editingProduct.id ? data.product : p)));
      setEditingProduct(null);
      setSuccessToast(`Produk "${data.product.name}" berhasil diperbarui!`);
      setTimeout(() => setSuccessToast(null), 4000);
      router.refresh();
      notifyDataChanged("products");
    } catch (err: any) {
      setErrorMessage(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleCreateCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await fetch("/api/categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(categoryForm),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setCategories((prev) => [...prev, data.category]);
      setFormData((prev) => ({
        ...prev,
        categoryId: prev.categoryId || data.category.id,
      }));
      setCategoryForm({ name: "", description: "" });
      setIsCategoryModalOpen(false);
      router.refresh();
      notifyDataChanged("products");
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleCreateSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await fetch("/api/suppliers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(supplierForm),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      setSuppliers((prev) => [...prev, data.supplier]);
      setFormData((prev) => ({
        ...prev,
        supplierId: prev.supplierId || data.supplier.id,
      }));
      setSupplierForm({ name: "", phone: "", contactPerson: "", address: "" });
      setIsSupplierModalOpen(false);
      router.refresh();
      notifyDataChanged("products");
    } catch (err: any) {
      alert(err.message);
    }
  };

  const handleDeleteProduct = async () => {
    if (!productToDelete) return;
    setDeleteLoading(true);
    try {
      const res = await fetch(`/api/products/${productToDelete.id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Gagal menghapus produk");

      setProducts((prev) => prev.filter((p) => p.id !== productToDelete.id));
      setProductToDelete(null);
      if (editingProduct?.id === productToDelete.id) {
        setEditingProduct(null);
      }
      setSuccessToast(data.message || "Produk berhasil dihapus");
      setTimeout(() => setSuccessToast(null), 4000);
      router.refresh();
      notifyDataChanged("products");
    } catch (err: any) {
      alert(err.message);
    } finally {
      setDeleteLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      {successToast && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold rounded-2xl flex items-center justify-between shadow-sm animate-in fade-in">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{successToast}</span>
          </div>
          <button onClick={() => setSuccessToast(null)} className="text-emerald-500 hover:text-emerald-700">✕</button>
        </div>
      )}
      {/* Top Header & Action Buttons */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight flex items-center gap-2.5">
            <Package className="w-6 h-6 text-indigo-600" />
            <span>Katalog Produk & Inventaris</span>
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Pengelolaan stok fisik aksesoris dan sparepart dengan Barcode/QR Code dan pelacakan mutasi
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => setIsCategoryModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-xl text-xs font-semibold shadow-sm transition-all"
          >
            <FolderPlus className="w-4 h-4 text-slate-500" />
            <span>+ Kategori</span>
          </button>
          <button
            onClick={() => setIsSupplierModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-xl text-xs font-semibold shadow-sm transition-all"
          >
            <Truck className="w-4 h-4 text-slate-500" />
            <span>+ Supplier</span>
          </button>
          <button
            onClick={() => {
              setErrorMessage(null);
              setFormData((prev) => ({
                ...prev,
                categoryId: prev.categoryId || categories[0]?.id || "",
              }));
              setIsAddProductOpen(true);
            }}
            className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold shadow-md shadow-indigo-600/20 transition-all active:scale-[0.98]"
          >
            <Plus className="w-4 h-4" />
            <span>Tambah Produk</span>
          </button>
        </div>
      </div>

      {/* Metric Summary Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
            <Package className="w-5 h-5" />
          </div>
          <div>
            <p className="text-xs text-slate-500 font-medium">Total Produk</p>
            <p className="text-xl font-bold text-slate-900">{totalProducts}</p>
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center font-bold">
            <Package className="w-5 h-5" />
          </div>
          <div>
            <p className="text-xs text-slate-500 font-medium">Stok Aksesoris</p>
            <p className="text-xl font-bold text-indigo-600">{accessoryStock} unit</p>
          </div>
        </div>

        <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center font-bold">
            <Package className="w-5 h-5" />
          </div>
          <div>
            <p className="text-xs text-slate-500 font-medium">Total Unit Stok</p>
            <p className="text-xl font-bold text-purple-600">{totalStock} unit</p>
          </div>
        </div>

        <div
          onClick={() => setOnlyLowStock(!onlyLowStock)}
          className={`p-4 rounded-2xl border shadow-sm flex items-center gap-3 cursor-pointer transition-all ${
            onlyLowStock
              ? "bg-amber-50 border-amber-300 ring-2 ring-amber-400/30"
              : "bg-white border-slate-200/80 hover:border-amber-200"
          }`}
        >
          <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-600 flex items-center justify-center font-bold">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div>
            <p className="text-xs text-amber-700 font-medium">Stok Menipis</p>
            <p className="text-xl font-bold text-amber-800">{lowStockCount} item</p>
          </div>
        </div>
      </div>

      {/* Filter Tabs & Search Bar */}
      <div className="bg-white p-4 rounded-2xl border border-slate-200/80 shadow-sm space-y-3">
        <div className="flex flex-col md:flex-row gap-3 items-center justify-between">
          {/* Type Tabs */}
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl w-full md:w-auto">
            <button
              onClick={() => setSelectedType("ALL")}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                selectedType === "ALL"
                  ? "bg-white text-slate-900 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Semua ({products.length})
            </button>
            <button
              onClick={() => setSelectedType("ACCESSORY")}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                selectedType === "ACCESSORY"
                  ? "bg-white text-indigo-600 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Aksesoris ({products.filter((p) => p.type === "ACCESSORY").length})
            </button>
            <button
              onClick={() => setSelectedType("GENERAL")}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                selectedType === "GENERAL"
                  ? "bg-white text-indigo-600 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              Umum ({products.filter((p) => p.type === "GENERAL").length})
            </button>
          </div>

          {/* Search Input */}
          <div className="relative w-full md:w-80">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari Barcode, Nama, Brand..."
              className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-4 py-2 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
        </div>

        {/* Secondary filters: Category selector */}
        <div className="flex items-center gap-2 pt-2 border-t border-slate-100 flex-wrap">
          <span className="text-xs text-slate-400 font-medium">Kategori:</span>
          <button
            onClick={() => setSelectedCategory("ALL")}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
              selectedCategory === "ALL"
                ? "bg-indigo-50 border-indigo-200 text-indigo-600 font-semibold"
                : "border-slate-200 text-slate-600 hover:bg-slate-50"
            }`}
          >
            Semua
          </button>
          {categories.map((c) => (
            <button
              key={c.id}
              onClick={() => setSelectedCategory(c.id)}
              className={`px-2.5 py-1 rounded-lg text-xs font-medium border ${
                selectedCategory === c.id
                  ? "bg-indigo-50 border-indigo-200 text-indigo-600 font-semibold"
                  : "border-slate-200 text-slate-600 hover:bg-slate-50"
              }`}
            >
              {c.name}
            </button>
          ))}
        </div>
      </div>

      {/* Products Table */}
      <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-slate-600">
            <thead className="bg-slate-50 text-[11px] uppercase font-semibold text-slate-500 border-b border-slate-200/80">
              <tr>
                <th className="px-5 py-3.5">Kode Barcode & Produk</th>
                <th className="px-5 py-3.5">Tipe & Kategori</th>
                {userRole === "OWNER" && <th className="px-5 py-3.5">Harga Modal</th>}
                <th className="px-5 py-3.5">Harga Jual</th>
                {userRole === "OWNER" && <th className="px-5 py-3.5">Margin / Untung</th>}
                <th className="px-5 py-3.5">Stok Saat Ini</th>
                <th className="px-5 py-3.5 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {filteredProducts.length === 0 ? (
                <tr>
                  <td colSpan={userRole === "OWNER" ? 7 : 5} className="px-6 py-10 text-center text-slate-400">
                    Tidak ada produk yang sesuai kriteria pencarian.
                  </td>
                </tr>
              ) : (
                filteredProducts.map((p) => {
                  const profit = p.sellingPrice - p.costPrice;
                  const isLow = p.stock <= p.minStock;

                  return (
                    <tr key={p.id} className="hover:bg-slate-50/70 transition-colors">
                      <td className="px-5 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1 font-mono text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200/80 px-2 py-0.5 rounded" title="Kode Barcode / QR">
                            <ScanBarcode className="w-3 h-3 text-emerald-600" />
                            {p.barcode || p.sku}
                          </span>
                        </div>
                        <p className="font-semibold text-slate-900 mt-1">{p.name}</p>
                        {p.brand && <p className="text-[11px] text-slate-400">{p.brand}</p>}
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider ${
                              p.type === "ACCESSORY"
                                ? "bg-blue-100 text-blue-700"
                                : p.type === "VOUCHER_ITEM"
                                ? "bg-sky-100 text-sky-700"
                                : "bg-slate-100 text-slate-700"
                            }`}
                          >
                            {p.type === "ACCESSORY"
                              ? "Aksesoris"
                              : p.type === "VOUCHER_ITEM"
                              ? "Voucher/Minuman"
                              : "Umum"}
                          </span>
                          {isVoucherGroupProduct(p) && (
                            <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-cyan-50 text-cyan-700 border border-cyan-200">
                              Masuk Penjualan Voucher
                            </span>
                          )}
                        </div>
                        <p className="text-slate-500 mt-1 font-medium">{p.category?.name}</p>
                      </td>
                      {userRole === "OWNER" && (
                        <td className="px-5 py-3.5 text-slate-600 font-medium">
                          {formatRupiah(p.costPrice)}
                        </td>
                      )}
                      <td className="px-5 py-3.5 text-slate-900 font-bold">
                        {formatRupiah(p.sellingPrice)}
                      </td>
                      {userRole === "OWNER" && (
                        <td className="px-5 py-3.5 text-emerald-600 font-bold">
                          +{formatRupiah(profit)}
                        </td>
                      )}
                      <td className="px-5 py-3.5">
                        <div className="flex items-center gap-2">
                          <span
                            className={`font-extrabold text-sm ${
                              isLow ? "text-amber-600" : "text-slate-800"
                            }`}
                          >
                            {p.stock}
                          </span>
                          {isLow && (
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded text-[10px] font-semibold">
                              <AlertTriangle className="w-3 h-3" />
                              Min {p.minStock}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            onClick={() => {
                              setErrorMessage(null);
                              setEditingProduct(p);
                            }}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 transition-colors"
                            title="Edit Produk"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => setProductToDelete(p)}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors"
                            title="Hapus Produk"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal Add Product */}
      {isAddProductOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-slate-200 p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="font-bold text-slate-900 text-base">Tambah Produk Baru</h3>
              <button
                onClick={() => setIsAddProductOpen(false)}
                className="text-slate-400 hover:text-slate-600"
              >
                ✕
              </button>
            </div>

            {errorMessage && (
              <div className="p-3 bg-rose-50 border border-rose-200 text-rose-600 text-xs rounded-xl">
                {errorMessage}
              </div>
            )}

            <form onSubmit={handleCreateProduct} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Tipe Produk
                  </label>
                  <select
                    value={formData.type}
                    onChange={(e: any) => setFormData({ ...formData, type: e.target.value })}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500 font-medium"
                  >
                    <option value="ACCESSORY">Aksesoris Fisik</option>
                    <option value="VOUCHER_ITEM">Kelompok Voucher (Aqua / Tisu / Air Mineral)</option>
                    <option value="GENERAL">Umum / Lainnya</option>
                  </select>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-semibold text-slate-700">
                      Kode Barcode / QR (Kunci)
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        const randomEan = "899" + Math.floor(100000000 + Math.random() * 900000000);
                        setFormData({ ...formData, barcode: randomEan, sku: randomEan });
                      }}
                      className="text-[11px] text-indigo-600 hover:text-indigo-700 font-semibold flex items-center gap-1 transition"
                    >
                      <Sparkles className="w-3 h-3" /> Auto Barcode
                    </button>
                  </div>
                  <div className="relative flex items-center">
                    <input
                      type="text"
                      required
                      value={formData.barcode}
                      onChange={(e) => {
                        const val = e.target.value;
                        setFormData({ ...formData, barcode: val, sku: val });
                      }}
                      placeholder="Scan atau klik Auto Barcode..."
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-3 pr-20 py-2 text-xs text-slate-800 font-mono focus:ring-2 focus:ring-indigo-500 font-bold"
                    />
                    <div className="absolute right-1.5 flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setScannerTarget("ADD_FORM")}
                        className="px-2 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200/80 rounded-lg text-[10px] font-semibold flex items-center gap-1 transition"
                        title="Scan kemasan lewat kamera HP / Laptop"
                      >
                        <Camera className="w-3 h-3" /> Scan
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Tipe / Kelompok Laporan Produk
                </label>
                <select
                  value={formData.type || "ACCESSORY"}
                  onChange={(e: any) => setFormData({ ...formData, type: e.target.value })}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500 font-medium"
                >
                  <option value="ACCESSORY">Aksesoris Fisik (Masuk Laporan Aksesoris)</option>
                  <option value="VOUCHER_ITEM">Kelompok Voucher (Aqua / Tisu / Air Mineral)</option>
                  <option value="GENERAL">Umum / Lainnya</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Produk
                </label>
                <input
                  type="text"
                  required
                  value={formData.name}
                  onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                  placeholder="Contoh: Charger Xiaomi 65W GaN"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Kategori
                  </label>
                  <select
                    value={formData.categoryId}
                    onChange={(e) => setFormData({ ...formData, categoryId: e.target.value })}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Brand / Merk
                  </label>
                  <input
                    type="text"
                    value={formData.brand}
                    onChange={(e) => setFormData({ ...formData, brand: e.target.value })}
                    placeholder="Contoh: Xiaomi / Samsung"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>

              <div className={`grid ${isOwner ? "grid-cols-2" : "grid-cols-1"} gap-3`}>
                {isOwner && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Harga Modal (Rp)
                    </label>
                    <input
                      type="number"
                      required
                      min={0}
                      value={formData.costPrice || ""}
                      onChange={(e) => setFormData({ ...formData, costPrice: Number(e.target.value) })}
                      placeholder="0"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Harga Jual (Rp)
                  </label>
                  <input
                    type="number"
                    required
                    min={0}
                    value={formData.sellingPrice || ""}
                    onChange={(e) => setFormData({ ...formData, sellingPrice: Number(e.target.value) })}
                    placeholder="0"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>

              {/* Profit Indicator (Owner Only) */}
              {isOwner && (
                <div className="p-2.5 bg-indigo-50 rounded-xl border border-indigo-100 flex items-center justify-between text-xs">
                  <span className="text-indigo-700 font-medium">Estimasi Margin Laba:</span>
                  <span className="font-bold text-indigo-900">
                    {formatRupiah(Math.max(0, formData.sellingPrice - formData.costPrice))}
                  </span>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Stok Awal
                  </label>
                  <input
                    type="number"
                    required
                    min={0}
                    value={formData.stock || ""}
                    onChange={(e) => setFormData({ ...formData, stock: Number(e.target.value) })}
                    placeholder="0"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Peringatan Minimum Stok
                  </label>
                  <input
                    type="number"
                    required
                    min={0}
                    value={formData.minStock}
                    onChange={(e) => setFormData({ ...formData, minStock: Number(e.target.value) })}
                    placeholder="5"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Supplier (Opsional)
                </label>
                <select
                  value={formData.supplierId}
                  onChange={(e) => setFormData({ ...formData, supplierId: e.target.value })}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">-- Tanpa Supplier --</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setIsAddProductOpen(false)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="px-4 py-2 text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl shadow disabled:opacity-50"
                >
                  {loading ? "Menyimpan..." : "Simpan Produk"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Edit Product */}
      {editingProduct && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-slate-200 p-6 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="font-bold text-slate-900 text-base">Edit Data Produk</h3>
              <button
                onClick={() => {
                  setErrorMessage(null);
                  setEditingProduct(null);
                }}
                className="text-slate-400 hover:text-slate-600"
              >
                ✕
              </button>
            </div>

            {errorMessage && (
              <div className="p-3 bg-rose-50 border border-rose-200 text-rose-600 text-xs rounded-xl">
                {errorMessage}
              </div>
            )}

            <form onSubmit={handleUpdateProduct} className="space-y-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-semibold text-slate-700">
                    Kode Barcode / QR (Kunci Produk)
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const randomEan = "899" + Math.floor(100000000 + Math.random() * 900000000);
                      setEditingProduct({ ...editingProduct, barcode: randomEan, sku: randomEan });
                    }}
                    className="text-[10px] text-indigo-600 hover:text-indigo-700 font-semibold flex items-center gap-0.5"
                  >
                    <Sparkles className="w-3 h-3" /> Auto Barcode
                  </button>
                </div>
                <div className="relative flex items-center">
                  <input
                    type="text"
                    required
                    value={editingProduct.barcode || editingProduct.sku || ""}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEditingProduct({ ...editingProduct, barcode: val, sku: val });
                    }}
                    placeholder="Scan / ketik barcode produk..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-3 pr-16 py-2 text-xs text-slate-800 font-mono font-bold"
                  />
                  <button
                    type="button"
                    onClick={() => setScannerTarget("EDIT_FORM")}
                    className="absolute right-1 px-2 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200/80 rounded-lg text-[10px] font-semibold flex items-center gap-1 transition"
                    title="Scan Barcode Kemasan"
                  >
                    <Camera className="w-3 h-3" /> Scan
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Tipe / Kelompok Laporan Produk
                </label>
                <select
                  value={editingProduct.type || "ACCESSORY"}
                  onChange={(e: any) => setEditingProduct({ ...editingProduct, type: e.target.value })}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:ring-2 focus:ring-indigo-500 font-medium"
                >
                  <option value="ACCESSORY">Aksesoris Fisik (Masuk Laporan Aksesoris)</option>
                  <option value="VOUCHER_ITEM">Kelompok Voucher (Aqua / Tisu / Air Mineral)</option>
                  <option value="GENERAL">Umum / Lainnya</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Produk
                </label>
                <input
                  type="text"
                  required
                  value={editingProduct.name}
                  onChange={(e) => setEditingProduct({ ...editingProduct, name: e.target.value })}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800"
                />
              </div>

              <div className={`grid ${isOwner ? "grid-cols-2" : "grid-cols-1"} gap-3`}>
                {isOwner && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Harga Modal (Rp)
                    </label>
                    <input
                      type="number"
                      required
                      min={0}
                      value={editingProduct.costPrice}
                      onChange={(e) =>
                        setEditingProduct({ ...editingProduct, costPrice: Number(e.target.value) })
                      }
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Harga Jual (Rp)
                  </label>
                  <input
                    type="number"
                    required
                    min={0}
                    value={editingProduct.sellingPrice}
                    onChange={(e) =>
                      setEditingProduct({ ...editingProduct, sellingPrice: Number(e.target.value) })
                    }
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Kategori
                  </label>
                  <select
                    value={editingProduct.categoryId}
                    onChange={(e) => setEditingProduct({ ...editingProduct, categoryId: e.target.value })}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800"
                  >
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Minimum Stok
                  </label>
                  <input
                    type="number"
                    required
                    min={0}
                    value={editingProduct.minStock}
                    onChange={(e) =>
                      setEditingProduct({ ...editingProduct, minStock: Number(e.target.value) })
                    }
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800"
                  />
                </div>
              </div>

              <div className="flex items-center justify-between pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => {
                    const target = editingProduct;
                    setEditingProduct(null);
                    setProductToDelete(target);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-rose-600 hover:bg-rose-50 rounded-xl transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Hapus Produk</span>
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingProduct(null)}
                    className="px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl"
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    disabled={loading}
                    className="px-4 py-2 text-xs font-semibold bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl shadow disabled:opacity-50"
                  >
                    {loading ? "Menyimpan..." : "Perbarui"}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Add Category */}
      {isCategoryModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full shadow-2xl border border-slate-200 p-5 space-y-3">
            <h3 className="font-bold text-slate-900 text-sm">Tambah Kategori Produk</h3>
            <form onSubmit={handleCreateCategory} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Kategori
                </label>
                <input
                  type="text"
                  required
                  value={categoryForm.name}
                  onChange={(e) => setCategoryForm({ ...categoryForm, name: e.target.value })}
                  placeholder="Contoh: Audio & Speaker"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Deskripsi</label>
                <input
                  type="text"
                  value={categoryForm.description}
                  onChange={(e) => setCategoryForm({ ...categoryForm, description: e.target.value })}
                  placeholder="Deskripsi singkat"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsCategoryModalOpen(false)}
                  className="px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-lg"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs bg-indigo-600 text-white rounded-lg font-semibold"
                >
                  Simpan Kategori
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Add Supplier */}
      {isSupplierModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full shadow-2xl border border-slate-200 p-5 space-y-3">
            <h3 className="font-bold text-slate-900 text-sm">Tambah Supplier Baru</h3>
            <form onSubmit={handleCreateSupplier} className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Supplier
                </label>
                <input
                  type="text"
                  required
                  value={supplierForm.name}
                  onChange={(e) => setSupplierForm({ ...supplierForm, name: e.target.value })}
                  placeholder="Contoh: CV Sumber Rezeki"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Nomor Kontak</label>
                <input
                  type="text"
                  value={supplierForm.phone}
                  onChange={(e) => setSupplierForm({ ...supplierForm, phone: e.target.value })}
                  placeholder="0812xxxx"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Kontak Person</label>
                <input
                  type="text"
                  value={supplierForm.contactPerson}
                  onChange={(e) => setSupplierForm({ ...supplierForm, contactPerson: e.target.value })}
                  placeholder="Nama PIC"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsSupplierModalOpen(false)}
                  className="px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-lg"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="px-3 py-1.5 text-xs bg-indigo-600 text-white rounded-lg font-semibold"
                >
                  Simpan Supplier
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Konfirmasi Hapus Produk */}
      {productToDelete && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 p-6 space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h3 className="font-bold text-slate-900 text-base">Konfirmasi Hapus Produk</h3>
                <p className="text-xs text-slate-500">Tindakan penghapusan produk dari sistem</p>
              </div>
            </div>

            <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200/80 space-y-1.5 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Nama Produk:</span>
                <span className="font-bold text-slate-900">{productToDelete.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Kode Barcode:</span>
                <span className="font-mono font-semibold text-slate-700">{productToDelete.barcode || productToDelete.sku}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-500 font-medium">Stok Saat Ini:</span>
                <span className="font-semibold text-slate-800">{productToDelete.stock} pcs</span>
              </div>
            </div>

            <p className="text-xs text-slate-500 leading-relaxed">
              Apakah Anda yakin ingin menghapus produk ini? Jika produk pernah terjual, produk akan otomatis dinonaktifkan (diarsipkan) dari katalog & kasir POS agar laporan keuangan masa lalu tetap valid.
            </p>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={deleteLoading}
                onClick={() => setProductToDelete(null)}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl transition-colors"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={deleteLoading}
                onClick={handleDeleteProduct}
                className="px-4 py-2 text-xs font-bold bg-rose-600 hover:bg-rose-700 active:scale-95 text-white rounded-xl shadow-md shadow-rose-600/20 transition-all disabled:opacity-50"
              >
                {deleteLoading ? "Menghapus..." : "Ya, Hapus Produk"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Barcode & QR Scanner Modal */}
      <BarcodeScannerModal
        isOpen={scannerTarget !== null}
        onClose={() => setScannerTarget(null)}
        title="Scan Barcode / QR Produk"
        subtitle="Arahkan kamera ke barcode kemasan untuk input otomatis"
        continuous={false}
        onScan={(code) => {
          if (scannerTarget === "ADD_FORM") {
            setFormData((prev) => ({
              ...prev,
              barcode: code,
              sku: code,
            }));
          } else if (scannerTarget === "EDIT_FORM" && editingProduct) {
            setEditingProduct((prev) => (prev ? { ...prev, barcode: code, sku: code } : null));
          }
        }}
      />
    </div>
  );
}
