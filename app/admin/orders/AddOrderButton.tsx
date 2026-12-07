"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Plus, X } from "lucide-react";
import { naira } from "@/lib/format";
import { validateCustomerPhone } from "@/lib/customer-phone";
import { formatLinePrice, formatMinor, sumLinesMinor } from "@/lib/payment-methods";

/*
 * Add New Order — Admin only.
 *
 * The server refuses anyone who is not an Admin, so hiding this button is a
 * convenience, not the protection. The form posts to /api/admin/orders/create,
 * which prices from the catalogue and takes stock through the same hold the
 * website checkout uses.
 */

type Item = {
  key: string;
  productId: string;
  variantId: string;
  label: string;
  price: number;
  stock: number;
};

type Props = {
  items: Item[];
  /**
   * Passed from the page so the button can be hidden for other staff. The API
   * checks the role again; this value is only presentation.
   */
  canCreate: boolean;
};

type Line = { key: string; qty: string };

export default function AddOrderButton({ items, canCreate }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [createdId, setCreatedId] = useState("");

  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [fulfilment, setFulfilment] = useState<"pickup" | "delivery">("pickup");
  const [paymentMethod, setPaymentMethod] = useState<"bank" | "card" | "paystack">("bank");
  const [state, setState] = useState<"Lagos" | "Outside Lagos">("Lagos");
  const [city, setCity] = useState("");
  const [address, setAddress] = useState("");
  const [notes, setNotes] = useState("");

  const [picker, setPicker] = useState("");
  const [lines, setLines] = useState<Line[]>([]);

  /*
   * One key per opened form. Every submit reuses it, so a double click or a
   * retry after a timeout resolves to the same order rather than creating two.
   * The key is replaced only after a successful save or an explicit reset.
   */
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());

  const byKey = useMemo(() => new Map(items.map((item) => [item.key, item])), [items]);
  const matches = useMemo(() => {
    const query = picker.trim().toLocaleLowerCase();
    if (!query) return [];
    return items.filter((item) => item.label.toLocaleLowerCase().includes(query)).slice(0, 8);
  }, [picker, items]);

  const priced = sumLinesMinor(lines.map((line) => ({
    unitPrice: byKey.get(line.key)?.price,
    qty: line.qty,
  })));

  function reset() {
    setOpen(false);
    setError("");
    setSuccess("");
    setName(""); setPhone(""); setEmail("");
    setFulfilment("pickup"); setPaymentMethod("bank");
    setState("Lagos"); setCity(""); setAddress(""); setNotes("");
    setPicker(""); setLines([]);
    setRequestKey(crypto.randomUUID());
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setSuccess("");

    const phoneCheck = validateCustomerPhone(phone);
    if (!phoneCheck.ok) {
      setError(phoneCheck.error);
      return;
    }
    if (!lines.length) {
      setError("Add at least one product.");
      return;
    }

    if (!priced.ok) {
      setError(priced.error);
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/admin/orders/create", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": requestKey,
        },
        body: JSON.stringify({
          customer: {
            name,
            phone: phoneCheck.phone,
            email,
            state,
            city,
            address,
            notes,
          },
          fulfilment,
          paymentMethod,
          items: lines.map((line) => {
            const item = byKey.get(line.key)!;
            return { productId: item.productId, variantId: item.variantId || undefined, qty: Number(line.qty) };
          }),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "The order could not be created.");
        return;
      }
      const id = data?.order?.id;
      const total = data?.order?.total;
      setSuccess(
        id
          ? `Order ${id} created${typeof total === "number" ? ` for ${naira(total)}` : ""}. ` +
            "It is unpaid until you confirm the money on the order page — the stock hold expires in 30 minutes."
          : "Order created."
      );
      /*
       * A fresh key for the next order, but keep the panel open so the id can
       * be read and copied.
       */
      setCreatedId(id || "");
      setRequestKey(crypto.randomUUID());
      setLines([]);
      router.refresh();
    } catch {
      setError("Could not reach the server. The order was not created — try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!canCreate) return null;

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => { setOpen(true); setSuccess(""); }}
        className="inline-flex items-center gap-2 rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700]"
      >
        <Plus className="h-4 w-4" />
        Add New Order
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 sm:p-6">
      <form
        onSubmit={submit}
        className="w-full max-w-3xl rounded-2xl bg-white shadow-xl"
        aria-labelledby="new-order-title"
      >
        <div className="flex items-start justify-between gap-3 border-b border-stone-100 px-5 py-4">
          <div>
            <h2 id="new-order-title" className="font-display text-lg text-cocoa-800">Add New Order</h2>
            <p className="mt-0.5 text-xs text-stone-500">
              Entered by an Admin. The order is recorded as an <strong>admin entry</strong>, not a
              POS sale, and stock is held for 30 minutes like a website order.
            </p>
          </div>
          <button type="button" onClick={reset} className="rounded-lg p-1 text-stone-400 hover:bg-stone-100" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[70vh] space-y-4 overflow-y-auto px-5 py-4">
          {error && (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>
          )}
          {success && (
            <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
              <p>{success}</p>
              {createdId && (
                <Link
                  href={`/admin/orders/${encodeURIComponent(createdId)}`}
                  className="mt-1 inline-block font-semibold text-emerald-900 underline"
                >
                  Open the order to confirm payment
                </Link>
              )}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs font-medium text-stone-600">
              Customer name <span className="text-red-600">*</span>
              <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
            </label>
            <label className="block text-xs font-medium text-stone-600">
              Phone <span className="text-red-600">*</span>
              <input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} required maxLength={40}
                placeholder="08012345678"
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
            </label>
            <label className="block text-xs font-medium text-stone-600">
              Email <span className="font-normal text-stone-400">(optional)</span>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={160}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
            </label>
            <label className="block text-xs font-medium text-stone-600">
              Payment method <span className="text-red-600">*</span>
              <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as "bank" | "card" | "paystack")}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500">
                <option value="bank">Bank transfer</option>
                <option value="card">Card / POS</option>
                <option value="paystack">Paystack</option>
              </select>
            </label>
            <label className="block text-xs font-medium text-stone-600">
              Fulfilment <span className="text-red-600">*</span>
              <select value={fulfilment} onChange={(e) => setFulfilment(e.target.value as "pickup" | "delivery")}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500">
                <option value="pickup">Pickup</option>
                <option value="delivery">Delivery</option>
              </select>
            </label>
            {fulfilment === "delivery" && (
              <label className="block text-xs font-medium text-stone-600">
                Delivery state <span className="text-red-600">*</span>
                <select value={state} onChange={(e) => setState(e.target.value as "Lagos" | "Outside Lagos")}
                  className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500">
                  <option value="Lagos">Lagos</option>
                  <option value="Outside Lagos">Outside Lagos</option>
                </select>
              </label>
            )}
            {fulfilment === "delivery" && state === "Lagos" && (
              <label className="block text-xs font-medium text-stone-600">
                City <span className="text-red-600">*</span>
                <input value={city} onChange={(e) => setCity(e.target.value)} maxLength={80}
                  className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
              </label>
            )}
            {fulfilment === "delivery" && (
              <label className="block text-xs font-medium text-stone-600 sm:col-span-2">
                Delivery address <span className="text-red-600">*</span>
                <input value={address} onChange={(e) => setAddress(e.target.value)} maxLength={300}
                  className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
              </label>
            )}
            <label className="block text-xs font-medium text-stone-600 sm:col-span-2">
              Order notes <span className="font-normal text-stone-400">(optional)</span>
              <input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
            </label>
          </div>

          <div className="border-t border-stone-100 pt-4">
            <h3 className="text-sm font-semibold text-cocoa-800">Products</h3>
            <div className="relative mt-2">
              <label className="sr-only" htmlFor="new-order-product">Search products</label>
              <input
                id="new-order-product"
                value={picker}
                onChange={(e) => setPicker(e.target.value)}
                placeholder="Search a product or option to add"
                className="block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500"
              />
              {matches.length > 0 && (
                <ul className="absolute z-10 mt-1 max-h-56 w-full overflow-auto rounded-xl border border-stone-200 bg-white py-1 shadow-lg">
                  {matches.map((item) => (
                    <li key={item.key}>
                      <button
                        type="button"
                        onClick={() => {
                          setLines((current) =>
                            current.some((line) => line.key === item.key)
                              ? current
                              : [...current, { key: item.key, qty: "1" }]
                          );
                          setPicker("");
                        }}
                        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-orange-50"
                      >
                        <span className="truncate text-cocoa-800">{item.label}</span>
                        <span className="shrink-0 text-xs text-stone-500">{formatLinePrice(item.price)} · {item.stock} left</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {lines.length > 0 && (
              <table className="mt-3 w-full text-left text-sm">
                <thead className="text-xs text-stone-500">
                  <tr>
                    <th className="py-1 font-medium">Product</th>
                    <th className="py-1 text-right font-medium">Qty</th>
                    <th className="py-1 text-right font-medium">Line</th>
                    <th className="py-1" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {lines.map((line) => {
                    const item = byKey.get(line.key);
                    if (!item) return null;
                    return (
                      <tr key={line.key}>
                        <td className="py-2 pr-2 text-cocoa-800">
                          <span className="block truncate">{item.label}</span>
                          <span className="text-xs text-stone-500">{item.stock} available</span>
                        </td>
                        <td className="py-2 text-right">
                          <input
                            type="number" inputMode="numeric" min={1} step={1}
                            value={line.qty}
                            onChange={(e) => setLines((current) =>
                              current.map((entry) => entry.key === line.key ? { ...entry, qty: e.target.value } : entry)
                            )}
                            className="w-20 rounded-lg border border-stone-200 px-2 py-1.5 text-right text-sm outline-none focus:border-orange-500"
                          />
                        </td>
                        <td className="py-2 text-right tabular-nums text-stone-600">
                          {formatLinePrice(item.price, line.qty)}
                        </td>
                        <td className="py-2 text-right">
                          <button type="button" onClick={() => setLines((current) => current.filter((entry) => entry.key !== line.key))}
                            className="rounded-lg p-1 text-stone-400 hover:bg-stone-100" aria-label={`Remove ${item.label}`}>
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}

            <p className="mt-2 text-right text-sm text-stone-600">
              Goods subtotal <strong className="text-cocoa-800">{priced.ok ? formatMinor(priced.subtotalMinor) : "—"}</strong>
              <span className="ml-1 text-xs text-stone-400">before delivery</span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-stone-100 px-5 py-4">
          <button type="button" onClick={reset} className="rounded-xl border border-stone-200 px-4 py-2.5 text-sm font-medium text-cocoa-800 hover:border-orange-300">
            Cancel
          </button>
          <button type="submit" disabled={busy || !priced.ok}
            className="rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700] disabled:cursor-not-allowed disabled:opacity-40">
            {busy ? "Creating…" : "Create order"}
          </button>
        </div>
      </form>
    </div>
  );
}
