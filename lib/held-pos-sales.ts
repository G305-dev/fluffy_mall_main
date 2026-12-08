import type { PosCatalogItem } from "./pos-catalog";

export const MAX_HELD = 3;
export type Basket = {
  lines: Array<{ item: PosCatalogItem; qty: number }>;
  name: string;
  phone: string;
  method: "bank" | "card";
  reference: string;
  amount: string;
};
export type HeldSale = { id: string; owner: string; at: number; basket: Basket };
type Command =
  | { action: "list" }
  | { action: "hold"; basket: Basket }
  | { action: "resume"; id: string; swap?: Basket }
  | { action: "discard"; id: string };
type Result = { sales: HeldSale[]; count: number; resumed?: Basket };

function openHolds(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("fluffy-pos-held-carts", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("carts", { keyPath: "id" });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

/** Count and edit in one transaction so two tabs cannot hold a fourth customer
 * or resume the same cart. Return customer details only for this cashier. */
export async function heldCarts(owner: string, command: Command): Promise<Result> {
  if (!owner) throw new Error("Sign in as a cashier to use held sales.");
  const db = await openHolds();
  try {
    return await new Promise<Result>((resolve, reject) => {
      const tx = db.transaction("carts", command.action === "list" ? "readonly" : "readwrite");
      const store = tx.objectStore("carts");
      const read = store.getAll();
      let failure: unknown;
      let result: Result;
      tx.onabort = () => reject(failure || tx.error || new Error("Could not save the cart change."));
      tx.oncomplete = () => resolve(result);
      read.onsuccess = () => {
        let rows = read.result as HeldSale[];
        let resumed: Basket | undefined;
        try {
          if (command.action === "resume" || command.action === "discard") {
            const selected = rows.find(row => row.id === command.id && row.owner === owner);
            if (!selected) throw new Error("That sale is no longer held by this cashier.");
            if (command.action === "resume") resumed = selected.basket;
            store.delete(selected.id);
            rows = rows.filter(row => row.id !== selected.id);
          }
          const basket = command.action === "hold" ? command.basket :
            command.action === "resume" ? command.swap : undefined;
          if (basket) {
            if (!basket.lines.length) throw new Error("Add a product before holding a sale.");
            if (rows.length >= MAX_HELD) throw new Error("Three sales are already held on this till.");
            const row = { id: crypto.randomUUID(), owner, at: Date.now(), basket };
            store.add(row);
            rows.push(row);
          }
          result = { count: rows.length, sales: rows.filter(row => row.owner === owner).sort((a, b) => a.at - b.at), resumed };
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
  } finally {
    db.close();
  }
}

/** Refresh the basket against the latest catalogue available on this till.
 * Preserve the requested quantity so a shortage is visible to the cashier. */
export function restoreLines(basket: Basket, catalogue: PosCatalogItem[]) {
  const byKey = new Map(catalogue.map(item => [item.key, item]));
  const lines = basket.lines.map(({ item, qty }) => ({
    item: byKey.get(item.key) || { ...item, stock: 0 }, qty,
  }));
  const priceChanged = lines.some(({ item }, i) => item.price !== basket.lines[i].item.price);
  return { lines, priceChanged };
}
