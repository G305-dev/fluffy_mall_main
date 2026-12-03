"use client";

import { useEffect } from "react";
import { clearPosPrivateCache, readPendingSales } from "@/lib/offline-pos";

export default function PwaSetup() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let active = true;

    if (process.env.NODE_ENV === "production" && window.location.pathname === "/admin/pos") {
      void navigator.serviceWorker.register("/service-worker.js", { scope: "/" }).catch(() => undefined);
    }

    const beforeInstall = (event: Event) => {
      event.preventDefault();
      window.dispatchEvent(new CustomEvent("fluffy:pwa-install", { detail: event }));
    };
    const onLogout = (event: SubmitEvent) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement) || !form.action.includes("/api/admin/logout")) return;
      event.preventDefault();
      if (!navigator.onLine) {
        window.alert("Logout needs an internet connection. Your offline sales are still saved on this desktop. Reconnect, sync them, then log out.");
        return;
      }
      void (async () => {
        const pending = await readPendingSales().catch(() => []);
        if (pending.length && !window.confirm(`${pending.length} offline sale${pending.length === 1 ? " is" : "s are"} waiting to sync. They will remain on this desktop, but you must sign in again online to sync them. Log out anyway?`)) return;
        await clearPosPrivateCache();
        if (active) form.submit();
      })();
    };

    window.addEventListener("beforeinstallprompt", beforeInstall);
    document.addEventListener("submit", onLogout, true);
    return () => {
      active = false;
      window.removeEventListener("beforeinstallprompt", beforeInstall);
      document.removeEventListener("submit", onLogout, true);
    };
  }, []);

  return null;
}
