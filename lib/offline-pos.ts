import type { PosCatalogItem } from "@/lib/pos-catalog";

const DB_NAME = "fluffy-pos-offline";
const DB_VERSION = 1;
const CATALOG_KEY = "current";

export type OfflineSaleBody = {
  items: Array<{ productId: string; variantId?: string; qty: number; expectedUnitPrice: number }>;
  customerName: string;
  customerPhone: string;
  paymentReference: string;
  paymentMethod: "bank" | "cash";
  confirmedReceived: true;
};

export type OfflineSale = {
  key: string;
  body: OfflineSaleBody;
  summary: {
    items: Array<{ name: string; qty: number; unitPrice: number }>;
    customerName: string;
    customerPhone: string;
    total: number;
  };
  status: "pending" | "needs_review";
  createdAt: string;
  lastError?: string;
  attempts: number;
};

type CatalogSnapshot = {
  id: string;
  items: PosCatalogItem[];
  syncedAt: string;
};

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("Offline storage is unavailable in this browser."));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("catalog")) db.createObjectStore("catalog", { keyPath: "id" });
      if (!db.objectStoreNames.contains("pending-sales")) {
        const store = db.createObjectStore("pending-sales", { keyPath: "key" });
        store.createIndex("createdAt", "createdAt");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Could not open offline storage."));
  });
}

export async function cachePosCatalog(items: PosCatalogItem[]): Promise<string> {
  if (!items.every((item) => Number.isSafeInteger(item.stock) && item.stock >= 0 && Number.isFinite(item.price) && item.price >= 0)) {
    throw new Error("The product list has an invalid price or stock quantity and was not saved for offline sales.");
  }
  const db = await openDb();
  const syncedAt = new Date().toISOString();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["catalog", "pending-sales"], "readwrite");
    const pendingRequest = tx.objectStore("pending-sales").getAll();
    pendingRequest.onsuccess = () => {
      const available = items.map((item) => ({ ...item }));
      for (const sale of pendingRequest.result as OfflineSale[]) {
        for (const line of sale.body.items) {
          const item = available.find((entry) => entry.productId === line.productId && (entry.variantId || "") === (line.variantId || ""));
          if (item) item.stock = Math.max(0, item.stock - line.qty);
        }
      }
      tx.objectStore("catalog").put({ id: CATALOG_KEY, items: available, syncedAt } satisfies CatalogSnapshot);
    };
    pendingRequest.onerror = () => tx.abort();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not save the product list offline."));
    tx.onabort = () => reject(tx.error || new Error("Saving the product list was interrupted."));
  });
  db.close();
  return syncedAt;
}

export async function readPosCatalog(): Promise<CatalogSnapshot | null> {
  const db = await openDb();
  const value = await new Promise<CatalogSnapshot | null>((resolve, reject) => {
    const request = db.transaction("catalog", "readonly").objectStore("catalog").get(CATALOG_KEY);
    request.onsuccess = () => resolve((request.result as CatalogSnapshot | undefined) || null);
    request.onerror = () => reject(request.error || new Error("Could not read the saved product list."));
  });
  db.close();
  return value;
}

export async function readPendingSales(): Promise<OfflineSale[]> {
  const db = await openDb();
  const sales = await new Promise<OfflineSale[]>((resolve, reject) => {
    const request = db.transaction("pending-sales", "readonly").objectStore("pending-sales").getAll();
    request.onsuccess = () => resolve((request.result as OfflineSale[]).sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    request.onerror = () => reject(request.error || new Error("Could not read offline sales."));
  });
  db.close();
  return sales;
}

/** Atomically reserve from this device's cached quantities and queue the sale. */
export async function queueOfflineSale(sale: OfflineSale): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["catalog", "pending-sales"], "readwrite");
    const catalog = tx.objectStore("catalog");
    const request = catalog.get(CATALOG_KEY);
    let refusal = "";
    request.onsuccess = () => {
      const snapshot = request.result as CatalogSnapshot | undefined;
      if (!snapshot) {
        refusal = "This desktop has no saved product list. Connect to the internet before making an offline sale.";
        tx.abort();
        return;
      }
      const updated = snapshot.items.map((item) => ({ ...item }));
      for (const line of sale.body.items) {
        const item = updated.find((entry) => entry.productId === line.productId && (entry.variantId || "") === (line.variantId || ""));
        if (!item || !Number.isSafeInteger(line.qty) || line.qty <= 0 || !Number.isSafeInteger(item.stock) || item.stock < 0 || item.stock < line.qty) {
          refusal = item
            ? `Only ${item.stock} ${item.name}${item.variantName ? ` (${item.variantName})` : ""} were in the last saved stock list.`
            : "A product in this sale is missing from the saved product list.";
          tx.abort();
          return;
        }
        item.stock -= line.qty;
      }
      catalog.put({ ...snapshot, items: updated });
      tx.objectStore("pending-sales").add(sale);
    };
    request.onerror = () => {
      refusal = "Could not check the saved stock list.";
      tx.abort();
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => {
      db.close();
      reject(new Error(refusal || "The offline sale could not be saved."));
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error(refusal || "The offline sale could not be saved."));
    };
  });
  db.close();
}

export async function updateOfflineSale(sale: OfflineSale): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("pending-sales", "readwrite");
    tx.objectStore("pending-sales").put(sale);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not update the pending sale."));
  });
  db.close();
}

export async function removeOfflineSale(key: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("pending-sales", "readwrite");
    tx.objectStore("pending-sales").delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not remove the synced sale."));
  });
  db.close();
}

export async function clearOfflinePosData(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error || new Error("Could not clear offline POS data."));
    request.onblocked = () => reject(new Error("Close other POS tabs before clearing offline data."));
  });
}

/** Clear only the cached catalogue on logout; preserve unsynced sales. */
export async function clearCachedPosCatalog(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("catalog", "readwrite");
    tx.objectStore("catalog").clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not clear saved product data."));
  });
  db.close();
}

/** Remove the cached protected screen and catalogue after a real logout. */
export async function clearPosPrivateCache(): Promise<void> {
  await clearCachedPosCatalog().catch(() => undefined);
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
  const worker = navigator.serviceWorker.controller || registration?.active;
  if (!worker) return;
  try {
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      const timeout = window.setTimeout(resolve, 700);
      channel.port1.onmessage = () => { window.clearTimeout(timeout); resolve(); };
      worker.postMessage({ type: "CLEAR_POS_SHELL" }, [channel.port2]);
    });
  } catch { /* Logout should still complete if the browser cannot message its worker. */ }
}
