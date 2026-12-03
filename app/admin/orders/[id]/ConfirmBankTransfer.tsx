"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { naira } from "@/lib/format";

export default function ConfirmBankTransfer({
  orderId,
  total,
}: {
  orderId: string;
  total: number;
}) {
  const router = useRouter();
  const [reference, setReference] = useState("");
  const [amountNaira, setAmountNaira] = useState(String(total));
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (!confirmed) {
      setError("Confirm that you checked the business bank account.");
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reference,
          amountNaira: Number(amountNaira),
          confirmedReceived: confirmed,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === "string" ? data.error : "The transfer could not be recorded.");
        return;
      }
      setMessage(data.needsReview
        ? `Payment recorded, but this order needs stock review: ${data.note}`
        : data.note || "Bank transfer confirmed and payment recorded.");
      router.refresh();
    } catch {
      setError("Could not reach the server. Check the order before trying again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-5 rounded-2xl border border-amber-200 bg-amber-50 p-4 sm:p-5">
      <h2 className="font-semibold text-cocoa-800">Confirm bank transfer</h2>
      <p className="mt-1 text-sm text-stone-600">
        Confirm only after the payment appears in the business bank account. The expected total is {naira(total)}.
        The transfer reference and your Admin account are recorded for audit.
      </p>

      {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="mt-3 text-sm text-emerald-800">{message}</p>}

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-xs font-medium text-stone-600">
          Bank transfer reference
          <input
            value={reference}
            onChange={(event) => setReference(event.target.value)}
            required
            maxLength={120}
            autoComplete="off"
            className="mt-1 block w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
          />
        </label>
        <label className="text-xs font-medium text-stone-600">
          Amount received (₦)
          <input
            type="number"
            inputMode="numeric"
            min="0"
            step="1"
            value={amountNaira}
            onChange={(event) => setAmountNaira(event.target.value)}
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
        <span>I verified that the exact amount has arrived in the business bank account.</span>
      </label>

      <button
        type="submit"
        disabled={busy || !confirmed}
        className="mt-4 rounded-lg bg-cocoa-800 px-4 py-2 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? "Recording…" : "Confirm transfer received"}
      </button>
    </form>
  );
}
