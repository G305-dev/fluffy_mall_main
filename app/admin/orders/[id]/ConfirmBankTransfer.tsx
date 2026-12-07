"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { checkManualPaymentAmount, minorToDecimal, orderTotalToMinor, validatePaymentReference, type InstorePaymentMethod } from "@/lib/payment-methods";
import { naira } from "@/lib/format";

export default function ConfirmBankTransfer({
  orderId,
  total,
  method = "bank",
}: {
  orderId: string;
  total: number;
  method?: InstorePaymentMethod;
}) {
  const router = useRouter();
  const [reference, setReference] = useState("");
  const expected = orderTotalToMinor(total);
  const [amountNaira, setAmountNaira] = useState(expected === null ? "" : minorToDecimal(expected));
  const card = method === "card";
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (!confirmed) {
      setError("Confirm that you checked the actual payment.");
      return;
    }
    const amount = checkManualPaymentAmount(amountNaira, total);
    if (!amount.ok) { setError(amount.error); return; }
    const ref = validatePaymentReference(reference);
    if (!ref.ok) { setError(ref.error); return; }
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reference: ref.reference,
          amountNaira: minorToDecimal(amount.paidMinor),
          method,
          confirmedReceived: confirmed,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "The payment could not be recorded.");
        return;
      }
      setMessage(data.needsReview
        ? `Payment recorded, but this order needs stock review: ${data.note}`
        : data.note || "Payment confirmed by staff and recorded.");
      router.refresh();
    } catch {
      setError("Could not reach the server. Check the order before trying again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:p-5">
      <h2 className="font-semibold text-cocoa-800">Confirm {card ? "card payment" : "bank transfer"}</h2>
      <p className="mt-1 text-sm text-stone-600">
        {card ? "Confirm only after the terminal approves the payment." : "Confirm only after the payment appears in the business bank account."} The expected total is {naira(total)}.
        The payment reference and your Admin account are recorded for audit.
      </p>

      {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="mt-3 text-sm text-emerald-800">{message}</p>}

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-xs font-medium text-stone-600">
          {card ? "Card terminal transaction reference" : "Bank transfer reference"}
          <input
            value={reference}
            onChange={(event) => { setReference(event.target.value); setConfirmed(false); }}
            required
            maxLength={120}
            autoComplete="off"
            className="mt-1 block w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-stone-600">
          Amount received (₦)
          <input
            type="text"
            inputMode="decimal"
            value={amountNaira}
            onChange={(event) => { setAmountNaira(event.target.value); setConfirmed(false); }}
            required
            className="mt-1 block w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
          />
        </label>
      </div>

      <label className="mt-4 flex items-start gap-2 text-sm text-stone-700">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          className="mt-0.5"
        />
        <span>{card ? "I checked that the terminal approved the exact amount." : "I checked that the exact amount has arrived in the business bank account."}</span>
      </label>

      <button
        type="submit"
        disabled={busy || !confirmed}
        className="mt-4 rounded-lg bg-cocoa-800 px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? "Recording…" : "Confirm payment received"}
      </button>
    </form>
  );
}
