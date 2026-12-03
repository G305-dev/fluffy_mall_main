"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { validateCustomerPhone } from "@/lib/customer-phone";
import type { Fulfilment } from "@/lib/types";

/*
 * Edit form for an order.
 *
 * Only the customer and delivery details are editable. The products, the
 * amounts and the payment are shown as read-only facts because changing them
 * after the fact would need a stock and money correction, not a text edit.
 */

type Props = {
  orderId: string;
  fulfilment: Fulfilment;
  initial: {
    name: string;
    phone: string;
    email: string;
    address: string;
    state: string;
    city: string;
    notes: string;
  };
};

export default function EditOrderForm({ orderId, fulfilment, initial }: Props) {
  const router = useRouter();
  const [form, setForm] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  function update<K extends keyof typeof form>(key: K, value: string) {
    setForm((current) => ({ ...current, [key]: value }));
    if (error) setError("");
    if (done) setDone("");
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    setDone("");

    const phone = validateCustomerPhone(form.phone);
    if (!phone.ok) {
      setError(phone.error);
      return;
    }

    setBusy(true);
    try {
      const response = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "edit",
          customer: {
            name: form.name,
            phone: phone.phone,
            email: form.email,
            address: form.address,
            state: form.state,
            city: form.city,
            notes: form.notes,
          },
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "The order could not be updated.");
        return;
      }
      setDone("Order updated.");
      router.refresh();
    } catch {
      setError("Could not reach the server. Nothing was changed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mx-auto max-w-2xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.19em] text-orange-600">Admin only</p>
          <h1 className="mt-1 font-display text-2xl text-cocoa-800">Edit order</h1>
          <p className="mt-0.5 break-all text-xs text-stone-500">{orderId}</p>
        </div>
        <Link
          href={`/admin/orders/${encodeURIComponent(orderId)}`}
          className="rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm font-medium text-cocoa-800 hover:border-orange-300"
        >
          Back to order
        </Link>
      </div>

      {error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">{error}</p>
      )}
      {done && (
        <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{done}</p>
      )}

      <div className="grid gap-3 rounded-2xl border border-stone-100 bg-white p-5 sm:grid-cols-2">
        <label className="block text-xs font-medium text-stone-600">
          Customer name <span className="text-red-600">*</span>
          <input value={form.name} onChange={(e) => update("name", e.target.value)} required maxLength={100}
            className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
        </label>
        <label className="block text-xs font-medium text-stone-600">
          Phone <span className="text-red-600">*</span>
          <input type="tel" value={form.phone} onChange={(e) => update("phone", e.target.value)} required maxLength={40}
            placeholder="08012345678"
            className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
        </label>
        <label className="block text-xs font-medium text-stone-600 sm:col-span-2">
          Email
          <input type="email" value={form.email} onChange={(e) => update("email", e.target.value)} maxLength={160}
            className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
        </label>

        {fulfilment === "delivery" ? (
          <>
            <label className="block text-xs font-medium text-stone-600">
              State
              <select value={form.state} onChange={(e) => update("state", e.target.value)}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500">
                <option value="Lagos">Lagos</option>
                <option value="Outside Lagos">Outside Lagos</option>
              </select>
            </label>
            <label className="block text-xs font-medium text-stone-600">
              City
              <input value={form.city} onChange={(e) => update("city", e.target.value)} maxLength={80}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
            </label>
            <label className="block text-xs font-medium text-stone-600 sm:col-span-2">
              Delivery address <span className="text-red-600">*</span>
              <input value={form.address} onChange={(e) => update("address", e.target.value)} maxLength={300}
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
            </label>
          </>
        ) : (
          <p className="rounded-xl bg-stone-50 px-3 py-2 text-xs text-stone-600 sm:col-span-2">
            This order is for pickup at Anthony Village, so it has no delivery address.
          </p>
        )}

        <label className="block text-xs font-medium text-stone-600 sm:col-span-2">
          Order notes
          <input value={form.notes} onChange={(e) => update("notes", e.target.value)} maxLength={500}
            className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500" />
        </label>
      </div>

      <p className="rounded-xl border border-stone-200 bg-stone-50 px-4 py-3 text-xs leading-relaxed text-stone-600">
        Products, quantities, prices and payment are not editable here. To correct what was sold,
        cancel or refund the order so stock returns through the existing rules; to correct a
        payment, confirm the refund or resolve the review on the order.
      </p>

      <div className="flex flex-wrap justify-end gap-2">
        <Link
          href={`/admin/orders/${encodeURIComponent(orderId)}`}
          className="rounded-xl border border-stone-200 px-4 py-2.5 text-sm font-medium text-cocoa-800 hover:border-orange-300"
        >
          Cancel
        </Link>
        <button
          type="submit"
          disabled={busy}
          className="rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}
