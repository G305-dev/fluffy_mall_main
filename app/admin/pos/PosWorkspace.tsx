"use client";

import Image from "next/image";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Minus, Package, Plus, ScanBarcode, Search, ShoppingCart, Trash2, X } from "lucide-react";
import { naira } from "@/lib/format";
import { sumLinesMinor, minorToNaira, minorToDecimal, nairaToMinor, compareManualPaymentMinor, validatePaymentReference, isInstorePaymentMethod, paymentMethodLabel, formatLinePrice } from "@/lib/payment-methods";
import { validateCustomerPhone } from "@/lib/customer-phone";
import { categoryName } from "@/lib/categories";
import { heldCarts, restoreLines, MAX_HELD, type Basket, type HeldSale } from "@/lib/held-pos-sales";
import type { PosCatalogItem } from "@/lib/pos-catalog";
import {
  cachePosCatalog,
  queueOfflineSale,
  readPendingSales,
  readPosCatalog,
  removeOfflineSale,
  updateOfflineSale,
  type OfflineSale,
  type OfflineSaleBody,
} from "@/lib/offline-pos";

const PENDING_SALE_KEY = "fluffy_pos_pending_sale_v1";
type OnlinePendingSale = { key: string; body: string };
type HoldAction = { action: "hold" } | { action: "resume" | "discard"; id: string };
type CartLine = { item: PosCatalogItem; qty: number };
type InstallPrompt = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };

export default function PosWorkspace({
  items: initialItems,
  staffName,
  cashierId,
  greeting,
}: {
  items: PosCatalogItem[];
  staffName: string;
  cashierId: string;
  greeting: string;
}) {
  const router = useRouter();
  const searchRef = useRef<HTMLInputElement>(null);
  const syncLock = useRef(false);
  const queueCountRef = useRef(0);
  const [items, setItems] = useState(initialItems);
  const [isOnline, setIsOnline] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [lastCatalogSync, setLastCatalogSync] = useState("");
  const [queuedSales, setQueuedSales] = useState<OfflineSale[]>([]);
  const [installPrompt, setInstallPrompt] = useState<InstallPrompt | null>(null);
  const [storagePersistent, setStoragePersistent] = useState<boolean | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<"bank" | "card">("bank");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [phoneError, setPhoneError] = useState("");
  const [paymentReference, setPaymentReference] = useState("");
  const [amountReceived, setAmountReceived] = useState("");
  const [confirmedReceived, setConfirmedReceived] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [pendingSale, setPendingSale] = useState<OnlinePendingSale | null>(null);
  const [receipt, setReceipt] = useState<{ id: string; total: number } | null>(null);

  const [holds, setHolds] = useState<HeldSale[]>([]);
  const [holdCount, setHoldCount] = useState(0);
  const [holdBusy, setHoldBusy] = useState(false);
  const [holdNotice, setHoldNotice] = useState("");
  const holdLock = useRef(false);
  const holdBroadcast = useRef<BroadcastChannel | null>(null);

  useEffect(() => {
    let live = true;
    async function reload() {
      try {
        const saved = await heldCarts(cashierId, { action: "list" });
        if (live) { setHolds(saved.sales); setHoldCount(saved.count); }
      } catch {
        if (live) setHoldNotice("Held sales could not be loaded on this till.");
      }
    }
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("fluffy-pos-holds");
    holdBroadcast.current = channel;
    if (channel) channel.onmessage = reload;
    window.addEventListener("focus", reload);
    void reload();
    return () => {
      live = false;
      window.removeEventListener("focus", reload);
      holdBroadcast.current = null;
      channel?.close();
    };
  }, [cashierId]);

  const holdBlocked = holdBusy || submitting || !!pendingSale || !cashierId;
  const shortLine = cart.find(line => line.qty > line.item.stock);
  async function changeHold(command: HoldAction) {
    const { action } = command;
    if (holdLock.current || holdBlocked) return;
    if (action === "discard" && !window.confirm("Discard this held sale?")) return;
    if (action === "resume" && !cart.length && (customerName || customerPhone || amountReceived || paymentReference)
        && !window.confirm("Replace the details on this empty checkout with the held customer's details?")) return;
    holdLock.current = true;
    setHoldBusy(true);
    const basket: Basket = {
      lines: cart, name: customerName, phone: customerPhone, method: paymentMethod,
      reference: paymentReference, amount: amountReceived,
    };
    try {
      const saved = await heldCarts(cashierId, action === "hold" ? { action, basket } :
        action === "resume" ? { action, id: command.id, swap: cart.length ? basket : undefined } : { action, id: command.id });
      setHolds(saved.sales);
      setHoldCount(saved.count);
      if (action !== "discard") {
        resetSaleForm();
        setReceipt(null);
        setError("");
      }
      if (saved.resumed) {
        const draft = saved.resumed;
        const restored = restoreLines(draft, items);
        setCart(restored.lines);
        setCustomerName(draft.name);
        setCustomerPhone(draft.phone);
        setPaymentMethod(draft.method);
        setPaymentReference(draft.reference);
        setAmountReceived(draft.amount);
        setHoldNotice(restored.priceChanged ? "Sale resumed. A price changed; check the total before confirming payment." : "Sale resumed. Confirm payment when ready.");
      } else {
        setHoldNotice(action === "hold" ? "Sale held. Checkout is ready for the next customer." : "Held sale discarded.");
      }
      holdBroadcast.current?.postMessage("changed");
    } catch (error) {
      setHoldNotice(error instanceof Error ? error.message : "Could not update held sales.");
    } finally {
      holdLock.current = false;
      setHoldBusy(false);
    }
  }

  useEffect(() => { queueCountRef.current = queuedSales.length; }, [queuedSales.length]);

  const loadQueue = useCallback(async () => {
    const saved = await readPendingSales();
    setQueuedSales(saved);
    return saved;
  }, []);

  const refreshCatalog = useCallback(async () => {
    if (!navigator.onLine) return false;
    const response = await fetch("/api/admin/pos/catalog", { credentials: "include", cache: "no-store" });
    if (response.status === 401) throw new Error("Your cashier session expired. Sign in when online to sync saved sales.");
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || !data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items)) {
      throw new Error(data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : "Could not refresh the product list.");
    }
    const syncedAt = await cachePosCatalog(data.items as PosCatalogItem[]);
    const snapshot = await readPosCatalog();
    if (snapshot) setItems(snapshot.items);
    setLastCatalogSync(syncedAt);
    return true;
  }, []);

  const syncOfflineQueue = useCallback(async () => {
    if (!navigator.onLine || syncLock.current) return;
    syncLock.current = true;
    setIsSyncing(true);
    try {
      const sales = await readPendingSales();
      for (const sale of sales) {
        if (sale.status === "needs_review") continue;
        if (!isInstorePaymentMethod(sale.body.paymentMethod) || sale.body.amountReceived === undefined) {
          await updateOfflineSale({ ...sale, status: "needs_review", lastError: "Legacy sale: check Orders and reconcile manually. No payment method was changed." });
          continue;
        }
        try {
          const response = await fetch("/api/admin/pos", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json", "Idempotency-Key": sale.key },
            body: JSON.stringify(sale.body),
          });
          const data: unknown = await response.json().catch(() => null);
          if (response.ok && data && typeof data === "object" && "order" in data) {
            await removeOfflineSale(sale.key);
            continue;
          }
          const message = data && typeof data === "object" && "error" in data && typeof data.error === "string"
            ? data.error : "The server could not confirm this offline sale.";
          if (response.status === 409 || response.status === 400) {
            await updateOfflineSale({ ...sale, status: "needs_review", attempts: sale.attempts + 1, lastError: message });
            continue;
          }
          await updateOfflineSale({ ...sale, attempts: sale.attempts + 1, lastError: message });
          break;
        } catch (syncError) {
          await updateOfflineSale({
            ...sale,
            attempts: sale.attempts + 1,
            lastError: syncError instanceof Error ? syncError.message : "The sync attempt failed.",
          });
          break;
        }
      }
      await loadQueue();
      await refreshCatalog();
    } catch (syncError) {
      setError(syncError instanceof Error ? syncError.message : "Offline sales could not be synced.");
      await loadQueue().catch(() => undefined);
    } finally {
      syncLock.current = false;
      setIsSyncing(false);
    }
  }, [loadQueue, refreshCatalog]);

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(PENDING_SALE_KEY);
      if (raw) {
        const pending = JSON.parse(raw) as OnlinePendingSale;
        if (typeof pending.key === "string" && typeof pending.body === "string") setPendingSale(pending);
      }
    } catch { setError("Could not read a pending sale. Check Orders before starting another sale."); }
  }, []);

  useEffect(() => {
    let alive = true;
    setIsOnline(navigator.onLine);
    const readLocalState = async () => {
      try {
        const [snapshot] = await Promise.all([readPosCatalog(), loadQueue()]);
        if (!alive) return;
        if (snapshot) {
          setLastCatalogSync(snapshot.syncedAt);
          setItems(snapshot.items);
        }
        if (navigator.storage?.persist) {
          const granted = await navigator.storage.persist().catch(() => false);
          if (alive) setStoragePersistent(granted);
        }
        if (navigator.onLine) {
          await refreshCatalog().catch((refreshError) => {
            if (alive) setError(refreshError instanceof Error ? refreshError.message : "Could not refresh products.");
          });
          await syncOfflineQueue();
        }
      } catch (readError) {
        if (alive) setError(readError instanceof Error ? readError.message : "Offline storage could not be opened.");
      }
    };
    const online = () => {
      setIsOnline(true);
      void refreshCatalog().catch((refreshError) => {
        setError(refreshError instanceof Error ? refreshError.message : "Could not refresh products.");
      }).finally(() => void syncOfflineQueue());
    };
    const offline = async () => {
      setIsOnline(false);
      try {
        const snapshot = await readPosCatalog();
        if (snapshot && alive) { setItems(snapshot.items); setLastCatalogSync(snapshot.syncedAt); }
      } catch { /* The offline banner explains if no catalogue was saved. */ }
    };
    const visibility = () => {
      if (document.visibilityState === "visible" && navigator.onLine) void syncOfflineQueue();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (queueCountRef.current > 0) { event.preventDefault(); event.returnValue = ""; }
    };
    const install = (event: Event) => {
      const prompt = (event as CustomEvent<InstallPrompt>).detail;
      if (prompt && typeof prompt.prompt === "function") setInstallPrompt(prompt);
    };
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("fluffy:pwa-install", install);
    document.addEventListener("visibilitychange", visibility);
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible" && navigator.onLine) void syncOfflineQueue();
    }, 30000);
    void readLocalState();
    return () => {
      alive = false;
      window.clearInterval(poll);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("fluffy:pwa-install", install);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [loadQueue, refreshCatalog, syncOfflineQueue]);

  const term = query.trim().toLocaleLowerCase();
  const categories = useMemo(() => {
    const used = new Set(items.filter((item) => Number.isSafeInteger(item.stock) && item.stock > 0).map((item) => item.category));
    return Array.from(used).map((slug) => ({ slug, name: categoryName(slug) })).sort((a, b) => a.name.localeCompare(b.name));
  }, [items]);
  const results = useMemo(() => items.filter((item) =>
    Number.isSafeInteger(item.stock) && item.stock > 0 &&
    (category === "all" || item.category === category) &&
    (!term || [item.name, item.variantName, item.barcode].some((value) => value?.toLocaleLowerCase().includes(term)))
  ).slice(0, 24), [items, term, category]);
  const priced = sumLinesMinor(cart.map(({ item, qty }) => ({ unitPrice: item.price, qty })));
  const subtotal = priced.ok ? minorToNaira(priced.subtotalMinor) : 0;
  const amountCheck = compareManualPaymentMinor(nairaToMinor(amountReceived), priced.ok ? priced.subtotalMinor : null);
  const referenceCheck = validatePaymentReference(paymentReference);
  const availableCount = items.filter((item) => Number.isSafeInteger(item.stock) && item.stock > 0).length;
  const hasNeedsReview = queuedSales.some((sale) => sale.status === "needs_review");

  function addToCart(item: PosCatalogItem) {
    setConfirmedReceived(false);
    setError("");
    setReceipt(null);
    setCart((current) => {
      const existing = current.find((line) => line.item.key === item.key);
      if (!existing) return [...current, { item, qty: 1 }];
      if (existing.qty >= item.stock) return current;
      return current.map((line) => line.item.key === item.key ? { ...line, item, qty: line.qty + 1 } : line);
    });
  }

  function searchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!term) return;
    const exactBarcode = items.filter((item) => Number.isSafeInteger(item.stock) && item.stock > 0 && item.barcode?.trim().toLocaleLowerCase() === term);
    const matches = exactBarcode.length ? exactBarcode : results.filter((item) =>
      [item.name, item.variantName].some((value) => value?.trim().toLocaleLowerCase() === term)
    );
    if (matches.length === 1) { addToCart(matches[0]); setQuery(""); }
    else if (matches.length > 1) setError("More than one product matches. Choose the correct item from the results.");
  }

  function changeQuantity(key: string, amount: number) {
    setConfirmedReceived(false);
    setCart((current) => current.flatMap((line) => {
      if (line.item.key !== key) return [line];
      const qty = Math.min(line.qty + amount, line.item.stock);
      return qty <= 0 ? [] : [{ ...line, qty }];
    }));
  }

  function resetSaleForm() {
    setCart([]); setCustomerName(""); setCustomerPhone(""); setPhoneError(""); setPaymentReference("");
    setAmountReceived(""); setConfirmedReceived(false); setQuery(""); setCategory("all"); setPaymentMethod("bank");
  }

  async function submitPending(pending: OnlinePendingSale) {
    setSubmitting(true);
    setError("");
    try {
      const response = await fetch("/api/admin/pos", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": pending.key },
        body: pending.body,
      });
      const data: unknown = await response.json();
      if (!response.ok || !data || typeof data !== "object" || !("order" in data)) {
        const message = data && typeof data === "object" && "error" in data && typeof data.error === "string" ? data.error : "The sale could not be confirmed.";
        throw new Error(message);
      }
      const order = data.order;
      if (!order || typeof order !== "object" || !("id" in order) || !("total" in order)) throw new Error("The server returned an invalid sale confirmation.");
      sessionStorage.removeItem(PENDING_SALE_KEY);
      setPendingSale(null);
      setReceipt({ id: String(order.id), total: Number(order.total) });
      resetSaleForm();
      router.refresh();
      void refreshCatalog();
    } catch (submitError) {
      setError((submitError instanceof Error ? submitError.message : "The sale could not be confirmed.") + " Check Orders or retry the pending sale before starting another.");
    } finally { setSubmitting(false); }
  }

  async function completeSale() {
    if (pendingSale || submitting || holdLock.current || shortLine || !cart.length) return;
    const phone = validateCustomerPhone(customerPhone);
    if (!phone.ok) { setPhoneError(phone.error); setError(""); return; }
    setPhoneError("");
    if (!confirmedReceived) {
      setError(paymentMethod === "card" ? "Confirm that the terminal approved the full payment." : "Confirm that the transfer has arrived in the business account.");
      return;
    }
    if (!priced.ok) { setError(priced.error); return; }
    if (!amountCheck.ok) { setError(amountCheck.error); return; }
    if (!referenceCheck.ok) { setError(referenceCheck.error); return; }
    const body: OfflineSaleBody = {
      items: cart.map(({ item, qty }) => ({ productId: item.productId, variantId: item.variantId, qty, expectedUnitPrice: item.price })),
      customerName, customerPhone: phone.phone, paymentReference: referenceCheck.reference,
      amountReceived: minorToDecimal(amountCheck.paidMinor),
      paymentMethod, confirmedReceived: true,
    };
    if (!navigator.onLine) {
      setSubmitting(true);
      const key = crypto.randomUUID();
      try {
        await queueOfflineSale({
          key,
          body,
          summary: {
            items: cart.map(({ item, qty }) => ({ name: item.variantName ? `${item.name} — ${item.variantName}` : item.name, qty, unitPrice: item.price })),
            customerName: customerName || "Walk-in customer",
            customerPhone: phone.phone,
            total: subtotal,
          },
          status: "pending",
          createdAt: new Date().toISOString(),
          attempts: 0,
        });
        setReceipt({ id: `OFFLINE-${key.slice(0, 8)}`, total: subtotal });
        setError("");
        resetSaleForm();
        try {
          const [snapshot] = await Promise.all([readPosCatalog(), loadQueue()]);
          if (snapshot) { setItems(snapshot.items); setLastCatalogSync(snapshot.syncedAt); }
        } catch {
          setError("Sale saved. Could not refresh the local list; reload POS before another sale.");
        }
        return;
      } catch (queueError) {
        setError(queueError instanceof Error ? queueError.message : "Could not safely save this offline sale. No sale was recorded.");
        return;
      } finally { setSubmitting(false); }
    }
    try {
      const saved = sessionStorage.getItem(PENDING_SALE_KEY);
      if (saved) {
        const pending = JSON.parse(saved) as OnlinePendingSale;
        setPendingSale(pending);
        setError("A previous sale is awaiting confirmation. Retry it or check Orders first.");
        return;
      }
    } catch { setError("Could not check pending sales in this browser. Sale was not sent."); return; }
    const pending: OnlinePendingSale = { key: crypto.randomUUID(), body: JSON.stringify(body) };
    try {
      sessionStorage.setItem(PENDING_SALE_KEY, JSON.stringify(pending));
      setPendingSale(pending);
      void submitPending(pending);
    } catch { setError("Could not save the pending sale in this browser. Sale was not sent."); }
  }

  async function installPwa() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-cocoa-800">{greeting}, {staffName}</p>
          <h1 className="mt-1 font-display text-2xl text-cocoa-800 sm:text-3xl">Point of sale</h1>
          <p className="mt-1 text-sm text-stone-500">Scan a barcode or search the saved catalogue by product name.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`rounded-full px-3 py-1.5 text-xs font-semibold ${isOnline ? "bg-emerald-50 text-emerald-700" : "bg-orange-100 text-orange-800"}`}>
            {isSyncing ? "Syncing saved sales…" : isOnline ? "Online" : "Offline"}
          </span>
          {installPrompt && <button type="button" onClick={() => void installPwa()} className="rounded-lg bg-[#ff8200] px-3 py-2 text-xs font-semibold text-white">Install POS</button>}
          <span className="rounded-full bg-white px-3 py-1.5 text-xs font-medium text-stone-600">{availableCount.toLocaleString("en-NG")} sellable items</span>
        </div>
      </header>

      <section aria-live="polite" className={`rounded-xl border p-3 text-xs ${isOnline ? "border-stone-200 bg-white text-stone-600" : "border-orange-300 bg-orange-50 text-orange-900"}`}>
        <p className="font-semibold">{isOnline ? "Product list and sales sync" : "Offline sales are saved on this cashier desktop"}</p>
        <p className="mt-1">{lastCatalogSync ? `Product list last refreshed ${new Date(lastCatalogSync).toLocaleString("en-NG")}.` : "No saved product list yet. Open POS online before using it offline."} {storagePersistent === false ? "The browser may clear local data; reconnect and sync before closing the browser." : ""}</p>
        {!isOnline && <p className="mt-1">Record bank transfers or approved card payments only after checking the actual payment independently. Saved sales remain pending sync until this desktop reconnects; server stock and prices are checked then.</p>}
        {isOnline && queuedSales.length > 0 && <button type="button" onClick={() => void syncOfflineQueue()} disabled={isSyncing} className="mt-2 rounded-lg border border-stone-300 px-3 py-1.5 font-semibold disabled:opacity-50">Sync {queuedSales.length} saved {queuedSales.length === 1 ? "sale" : "sales"}</button>}
      </section>

      {queuedSales.length > 0 && (
        <section className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
          <p className="font-semibold">{queuedSales.length} offline {queuedSales.length === 1 ? "sale is" : "sales are"} still saved on this desktop.</p>
          {hasNeedsReview && <p>A sale conflicts with current server stock or price. It has been kept for Admin review; reconcile the stock, price, and order before retrying. It will not be discarded automatically or repriced automatically.</p>}
          {queuedSales.map((sale) => (
            <div key={sale.key} className="rounded-lg border border-amber-200 bg-white/70 p-3 text-xs">
              <p className="font-semibold">{new Date(sale.createdAt).toLocaleString("en-NG")} · {sale.status === "needs_review" ? "Needs Admin review" : "Waiting to sync"}</p>
              <p className="mt-1">{sale.summary.customerName} · {sale.summary.customerPhone} · {paymentMethodLabel(sale.body.paymentMethod)} · {naira(sale.summary.total)}</p>
              <ul className="mt-1 list-inside list-disc">{sale.summary.items.map((item, index) => <li key={`${sale.key}-${index}`}>{item.name} × {item.qty} at {naira(item.unitPrice)}</li>)}</ul>
              {sale.lastError && <p className="mt-1">{sale.lastError}</p>}
              {sale.status === "needs_review" && isOnline && <button type="button" onClick={async () => { await updateOfflineSale({ ...sale, status: "pending", lastError: undefined }); await loadQueue(); void syncOfflineQueue(); }} className="mt-2 rounded-md border border-amber-400 px-2 py-1 font-semibold">Retry after stock review</button>}
            </div>
          ))}
        </section>
      )}

      {pendingSale && <div role="status" className="rounded-xl border border-orange-300 bg-orange-50 p-4 text-sm text-cocoa-800">
        <p>A sale is awaiting confirmation. Retry the same request, or check Orders before clearing it. Do not start another sale until you know the outcome.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" disabled={submitting} onClick={() => void submitPending(pendingSale)} className="rounded-lg bg-orange-600 px-3 py-2 text-white disabled:opacity-50">Retry pending sale</button>
          <button type="button" disabled={submitting} onClick={() => { if (window.confirm("Have you checked Orders and confirmed the outcome? Clearing this request can allow a duplicate sale if it already completed.")) { sessionStorage.removeItem(PENDING_SALE_KEY); setPendingSale(null); setError(""); } }} className="rounded-lg border border-orange-300 px-3 py-2 disabled:opacity-50">Clear pending sale</button>
        </div>
      </div>}

      {receipt && <section role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
        <div><p className="font-semibold text-emerald-900">{receipt.id.startsWith("OFFLINE-") ? "Offline sale saved — awaiting sync" : "Sale completed"}</p><p className="mt-1 text-sm text-emerald-800">{receipt.id} · {naira(receipt.total)}</p></div>
        {!receipt.id.startsWith("OFFLINE-") && <a href={`/admin/orders/${encodeURIComponent(receipt.id)}`} className="rounded-lg border border-emerald-300 px-3 py-2 text-sm font-semibold text-emerald-900 hover:bg-white">View order</a>}
      </section>}

      <fieldset disabled={holdBusy} className="grid min-w-0 items-start gap-4 2xl:grid-cols-[minmax(0,1.65fr)_minmax(21rem,0.85fr)]">
        <section className="min-w-0 overflow-hidden rounded-xl border border-stone-200 bg-white">
          <div className="grid min-h-[26rem] lg:grid-cols-[minmax(10rem,0.7fr)_minmax(0,2fr)]">
            <nav aria-label="Product categories" className="border-b border-stone-100 p-2 lg:border-b-0 lg:border-r">
              <button type="button" onClick={() => setCategory("all")} className={`mb-1 flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-xs font-semibold ${category === "all" ? "bg-blue-600 text-white" : "text-stone-600 hover:bg-stone-50"}`}><Package size={16} aria-hidden="true" /> All products</button>
              <div className="flex gap-1 overflow-x-auto lg:block lg:space-y-1 lg:overflow-visible">{categories.map((item) => <button key={item.slug} type="button" onClick={() => setCategory(item.slug)} className={`flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-xs lg:w-full ${category === item.slug ? "bg-blue-50 font-semibold text-blue-700" : "text-stone-600 hover:bg-stone-50"}`}><span aria-hidden="true">{item.name.slice(0, 1)}</span><span className="max-w-40 truncate">{item.name}</span></button>)}</div>
            </nav>
            <div className="min-w-0 p-3 sm:p-4">
              <div className="flex flex-wrap gap-2">
                <form onSubmit={searchSubmit} role="search" className="flex min-w-[12rem] flex-1 gap-2">
                  <label className="relative min-w-0 flex-1"><span className="sr-only">Search product name or scan barcode</span><Search aria-hidden="true" size={17} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" /><input ref={searchRef} autoFocus type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Product name or barcode" className="w-full rounded-lg border border-stone-200 py-2.5 pl-9 pr-3 text-xs outline-none focus:border-blue-400 focus:ring-2 focus:ring-blue-100" /></label>
                  {query && <button type="button" onClick={() => setQuery("")} aria-label="Clear search" className="rounded-lg border border-stone-200 px-2 text-stone-500"><X size={16} /></button>}
                </form>
                <button type="button" onClick={() => searchRef.current?.focus()} className="inline-flex items-center gap-2 rounded-lg border border-stone-200 px-3 py-2 text-xs font-medium text-stone-600 hover:bg-stone-50"><ScanBarcode size={16} aria-hidden="true" /> Scan / enter code</button>
              </div>
              <p className="mt-1 text-[10px] text-stone-400">A barcode scanner types into this field; press Enter to add an exact match. You can also search names.</p>
              <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
                {results.map((item) => {
                  const inCart = cart.find((line) => line.item.key === item.key)?.qty || 0;
                  return <button key={item.key} type="button" onClick={() => addToCart(item)} disabled={inCart >= item.stock} className="min-w-0 rounded-lg border border-stone-200 p-2 text-left transition-colors hover:border-blue-400 hover:bg-blue-50/40 disabled:opacity-50">
                    <Image src={item.image} alt="" width={120} height={100} className="h-24 w-full rounded-md bg-stone-100 object-contain" />
                    <span className="mt-2 block truncate text-[11px] font-medium text-cocoa-800">{item.name}</span>
                    {item.variantName && <span className="block truncate text-[10px] text-stone-500">{item.variantName}</span>}
                    <span className="mt-1 block text-xs font-semibold text-cocoa-800">{formatLinePrice(item.price)}</span>
                    <span className={`mt-1 inline-flex rounded-full px-2 py-0.5 text-[9px] font-semibold ${item.stock <= 3 ? "bg-orange-50 text-orange-700" : "bg-emerald-50 text-emerald-700"}`}>{item.stock <= 3 ? `Low stock · ${item.stock}` : `In stock · ${item.stock}`}</span>
                  </button>;
                })}
                {results.length === 0 && <p className="col-span-full rounded-lg bg-stone-50 p-6 text-center text-sm text-stone-500">{term ? `No in-stock products match “${query}”.` : lastCatalogSync ? "No in-stock products in this category." : "Connect online once to save the product list for offline use."}</p>}
              </div>
            </div>
          </div>
        </section>

        <section className="min-w-0 rounded-xl border border-stone-200 bg-white p-4 sm:p-5">
          <div className="flex items-center gap-2"><ShoppingCart size={18} className="text-orange-600" aria-hidden="true" /><h2 className="font-display text-lg text-cocoa-800">Current sale</h2><span className="ml-auto rounded-full bg-stone-100 px-2.5 py-1 text-xs text-stone-600">{cart.reduce((sum, line) => sum + line.qty, 0)} units</span></div>
          <div className="mt-3 space-y-2 rounded-lg border border-stone-200 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Held sales ({holdCount}/{MAX_HELD})</h3>
              <button type="button" disabled={holdBlocked || !cart.length || holdCount >= MAX_HELD}
                onClick={() => void changeHold({ action: "hold" })}
                className="rounded-lg border px-3 py-1.5 text-sm font-semibold disabled:opacity-40">Hold sale</button>
            </div>
            {holdCount === MAX_HELD && <p className="text-xs">All three places are in use.</p>}
            {holds.map(({ id, at, basket }) => (
              <div key={id} className="flex flex-wrap items-center gap-2 border-t pt-2 text-sm">
                <div className="min-w-0 flex-1">
                  <strong>{basket.name || "Walk-in customer"}</strong>
                  <p className="text-xs text-stone-600">{new Date(at).toLocaleTimeString([], {hour:"2-digit", minute:"2-digit"})} · {basket.lines.map(({item, qty}) => `${qty} × ${item.name}${item.variantName ? " (" + item.variantName + ")" : ""}`).join(", ")}</p>
                </div>
                <button type="button" disabled={holdBlocked} onClick={() => void changeHold({ action: "resume", id })}
                  className="rounded-lg border px-2 py-1 font-semibold disabled:opacity-40">{cart.length ? "Swap with current sale" : "Resume sale"}</button>
                <button type="button" disabled={holdBlocked} onClick={() => void changeHold({ action: "discard", id })}
                  className="px-2 py-1 text-stone-600">Discard</button>
              </div>
            ))}
            {holdNotice && <p role="status" className="text-xs">{holdNotice}</p>}
          </div>
          {shortLine && <p role="alert" className="mt-2 text-sm text-red-700">{shortLine.item.name}: {shortLine.item.stock} available. Reduce the quantity or remove the item.</p>}
          {cart.length === 0 ? <p className="mt-4 rounded-xl bg-stone-50 p-4 text-sm text-stone-500">Add products to begin a sale.</p> : <div className="mt-3 divide-y divide-stone-100">{cart.map(({ item, qty }) => <div key={item.key} className="flex items-center gap-2 py-3"><div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold text-cocoa-800">{item.name}</p>{item.variantName && <p className="truncate text-xs text-stone-500">{item.variantName}</p>}<p className="mt-1 text-xs text-stone-500">{formatLinePrice(item.price)} each</p></div><div className="flex items-center gap-1"><button type="button" onClick={() => changeQuantity(item.key, -1)} aria-label={`Decrease ${item.name} quantity`} className="rounded-lg border border-stone-200 p-1.5 text-stone-600 hover:bg-stone-50"><Minus size={14} aria-hidden="true" /></button><span className="w-7 text-center text-sm font-semibold">{qty}</span><button type="button" onClick={() => changeQuantity(item.key, 1)} disabled={qty >= item.stock} aria-label={`Increase ${item.name} quantity`} className="rounded-lg border border-stone-200 p-1.5 text-stone-600 hover:bg-stone-50 disabled:opacity-40"><Plus size={14} aria-hidden="true" /></button><button type="button" onClick={() => changeQuantity(item.key, -qty)} aria-label={`Remove ${item.name}`} className="ml-1 rounded-lg p-1.5 text-stone-400 hover:bg-red-50 hover:text-red-700"><Trash2 size={15} aria-hidden="true" /></button></div><p className="w-20 text-right text-sm font-semibold text-cocoa-800">{formatLinePrice(item.price, qty)}</p></div>)}</div>}
          <div className="mt-3 space-y-3 border-t border-stone-200 pt-4">
            <label className="block text-xs font-medium text-stone-600">Customer name <span className="font-normal text-stone-400">(optional)</span><input value={customerName} onChange={(event) => setCustomerName(event.target.value)} maxLength={100} className="mt-1.5 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400" placeholder="Walk-in customer" /></label>
            <label className="block text-xs font-medium text-stone-600">Customer phone <span className="text-red-600">*</span><input type="tel" value={customerPhone} onChange={(event) => { setCustomerPhone(event.target.value); if (phoneError) setPhoneError(""); }} maxLength={40} required aria-required="true" aria-invalid={phoneError ? true : undefined} aria-describedby={phoneError ? "pos-phone-error" : undefined} className={`mt-1.5 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-orange-400 ${phoneError ? "border-red-300" : "border-stone-200"}`} placeholder="08012345678" />{phoneError && <span id="pos-phone-error" role="alert" className="mt-1 block text-[11px] font-normal text-red-700">{phoneError}</span>}</label>
            <fieldset><legend className="text-xs font-medium text-stone-600">Payment method</legend><div className="mt-1.5 grid grid-cols-2 gap-2">{(["bank", "card"] as const).map(method => <button key={method} type="button" onClick={() => { setPaymentMethod(method); setConfirmedReceived(false); setPaymentReference(""); setAmountReceived(""); }} className={`rounded-lg border px-3 py-2 text-sm font-semibold ${paymentMethod === method ? "border-orange-500 bg-orange-50 text-orange-800" : "border-stone-200 text-stone-600"}`}>{paymentMethodLabel(method)}</button>)}</div></fieldset>
            <label className="block text-xs font-medium text-stone-600">{paymentMethod === "bank" ? "Bank transfer reference" : "Card terminal transaction reference"}<input value={paymentReference} onChange={(event) => { setPaymentReference(event.target.value); setConfirmedReceived(false); }} maxLength={120} required className="mt-1.5 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm" /></label>
            <label className="block text-xs font-medium text-stone-600">Amount received (₦)<input value={amountReceived} onChange={(event) => { setAmountReceived(event.target.value); setConfirmedReceived(false); }} inputMode="decimal" required className="mt-1.5 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm" placeholder="0.00" /></label>
            {amountReceived && !amountCheck.ok && <p className="text-xs text-red-700">{amountCheck.error}</p>}
            <p className="text-xs text-stone-500">Manual confirmation only. This inventory does not verify payments with a bank or terminal.</p>
            <div className="flex items-center justify-between border-t border-stone-100 pt-3"><span className="font-semibold text-cocoa-800">Total</span><span className="text-xl font-bold text-cocoa-800">{priced.ok ? naira(subtotal) : "Invalid price"}</span></div>
            <label className="flex items-start gap-2 text-xs leading-relaxed text-stone-600"><input type="checkbox" checked={confirmedReceived} onChange={(event) => setConfirmedReceived(event.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 accent-orange-600" /><span>{paymentMethod === "card" ? "I checked the terminal and confirm the exact amount was approved." : "I checked the business bank account and confirm the exact amount arrived."}</span></label>
            {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
            <button type="button" onClick={() => void completeSale()} disabled={!priced.ok || !!shortLine || holdBusy || !cart.length || !confirmedReceived || !amountCheck.ok || !referenceCheck.ok || !customerPhone.trim() || submitting || !!pendingSale} className="w-full rounded-xl bg-[#ff8200] px-4 py-3 text-sm font-bold text-white hover:bg-[#e87700] disabled:cursor-not-allowed disabled:opacity-40">{submitting ? "Completing sale…" : !isOnline ? "Save offline sale" : "Confirm payment & complete sale"}</button>
            <p className="text-center text-[11px] leading-relaxed text-stone-400">{isOnline ? "Stock is updated by the server when the sale completes." : "This desktop saves the sale locally. Server stock changes after the sale syncs online."}</p>
          </div>
        </section>
      </fieldset>
    </div>
  );
}
