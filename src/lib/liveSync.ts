"use client";

import { useEffect, useRef } from "react";

const CHANNEL_NAME = "chicha-mobile-live-sync";
const STORAGE_KEY = "chicha_live_sync_ping";
const WINDOW_EVENT = "chicha:data-changed";

export interface SyncMessage {
  scope: string;
  ts: number;
}

/**
 * Memicu sinkronisasi otomatis ke seluruh komponen aktif & tab browser lain
 * setelah terjadi perubahan data (input, edit, hapus, pelunasan, pembatalan).
 */
export function notifyDataChanged(scope: string = "all"): void {
  if (typeof window === "undefined") return;

  const payload: SyncMessage = { scope, ts: Date.now() };

  // 1. Notifikasi dalam tab yang sama
  try {
    window.dispatchEvent(new CustomEvent<SyncMessage>(WINDOW_EVENT, { detail: payload }));
  } catch {
    // Ignore
  }

  // 2. Notifikasi lintas tab (BroadcastChannel)
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const bc = new BroadcastChannel(CHANNEL_NAME);
      bc.postMessage(payload);
      bc.close();
    }
  } catch {
    // Ignore
  }

  // 3. Fallback lintas tab via localStorage event
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore
  }
}

export interface UseLiveSyncOptions {
  /** Interval polling otomatis (ms) saat tab aktif. Default 20000ms (20 detik). Set 0 untuk mematikan polling. */
  intervalMs?: number;
  /** Nonaktifkan sementara (misal saat modal sedang dibuka/edit). */
  paused?: boolean;
  /** Filter scope tertentu (opsional). Jika kosong, semua event akan memicu refresh. */
  scopes?: string[];
}

/**
 * Hook sinkronisasi otomatis (auto-sync & live refresh):
 * - Refresh langsung saat ada mutasi di komponen/tab lain (BroadcastChannel / CustomEvent / storage)
 * - Refresh saat user kembali ke tab atau memfokuskan window browser
 * - Refresh berkala ringan saat tab terlihat agar data antar perangkat (kasir & owner) selalu sinkron
 */
export function useLiveSync(onRefresh: () => void, options: UseLiveSyncOptions = {}): void {
  const { intervalMs = 20000, paused = false, scopes } = options;
  const callbackRef = useRef(onRefresh);
  const lastRunRef = useRef<number>(0);

  useEffect(() => {
    callbackRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    if (typeof window === "undefined" || paused) return;

    const shouldHandleScope = (scope?: string) => {
      if (!scopes || scopes.length === 0 || !scope || scope === "all") return true;
      return scopes.includes(scope);
    };

    const triggerRefresh = (force = false) => {
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      // Throttle 800ms agar tidak memicu double-fetch bersamaan dari beberapa event
      if (!force && now - lastRunRef.current < 800) return;
      lastRunRef.current = now;
      callbackRef.current();
    };

    // 1. Same-tab event
    const handleWindowEvent = (e: Event) => {
      const detail = (e as CustomEvent<SyncMessage>).detail;
      if (shouldHandleScope(detail?.scope)) {
        triggerRefresh(true);
      }
    };
    window.addEventListener(WINDOW_EVENT, handleWindowEvent);

    // 2. Cross-tab BroadcastChannel
    let bc: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        bc = new BroadcastChannel(CHANNEL_NAME);
        bc.onmessage = (ev: MessageEvent<SyncMessage>) => {
          if (shouldHandleScope(ev.data?.scope)) {
            triggerRefresh(false);
          }
        };
      }
    } catch {
      bc = null;
    }

    // 3. Cross-tab localStorage fallback
    const handleStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue) as SyncMessage;
        if (shouldHandleScope(parsed?.scope)) {
          triggerRefresh(false);
        }
      } catch {
        triggerRefresh(false);
      }
    };
    window.addEventListener("storage", handleStorage);

    // 4. Focus & Visibility change (ketika kasir/owner pindah tab atau buka kembali browser)
    const handleFocus = () => triggerRefresh(false);
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        triggerRefresh(false);
      }
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);

    // 5. Periodic background auto-sync untuk sinkronisasi antar perangkat
    let intervalId: ReturnType<typeof setInterval> | null = null;
    if (intervalMs > 0) {
      intervalId = setInterval(() => {
        if (document.visibilityState === "visible") {
          triggerRefresh(false);
        }
      }, intervalMs);
    }

    return () => {
      window.removeEventListener(WINDOW_EVENT, handleWindowEvent);
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
      if (bc) bc.close();
      if (intervalId) clearInterval(intervalId);
    };
  }, [intervalMs, paused, scopes]);
}
