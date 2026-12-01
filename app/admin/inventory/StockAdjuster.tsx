"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";

/*
 * Manual stock adjustment for one product or option.
 *
 * The current quantity is sent with the request as `expectedBefore`, so if a
 * sale lands while this panel is open the save is refused with the real
 * current number instead of overwriting it.
 */

type Props = {
  productId: string;
  variantId?: string;
  label: string;
  stock: number;
  threshold: number;
};

export default function StockAdjuster({ productId, variantId, label, stock, threshold }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"add" | "remove" | "set">("add");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [alertLevel, setAlertLevel] = useState(String(threshold));

  const expected = stock;

  function close() {
    setOpen(false);
    setError("");
    setDone("");
    setAmount("");
    setReason("");
    setAlertLevel(String(threshold));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");

    try {
      /*
       * Only send the alert level when it was actually edited. Otherwise a
       * plain quantity adjustment would quietly pin an inherited product-level
       * setting onto this row.
       */
      const starting = String(threshold);
      const payload: Record<string, unknown> = {
        productId,
        variantId,
        mode,
        amount,
        expectedBefore: expected,
        reason,
      };
      if (alertLevel.trim() !== starting.trim()) {
        payload.lowStockThreshold =
          alertLevel.trim() === "" ? null : alertLevel.trim();
      }

      const response = await fetch("/api/admin/inventory/adjust", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = await response.json();

      if (!response.ok) {
        setError(
          response.status === 409 && data.currentStock !== undefined
            ? `${data.error} Current quantity: ${data.currentStock}.`
            : data.error || "Could not save this adjustment."
        );
        setBusy(false);
        return;
      }

      setDone(
        data.unchanged
          ? "Saved — the quantity was already that value."
          : `Saved. ${data.before} → ${data.after}.`
      );
      setAmount("");
      setReason("");
      router.refresh();
    } catch {
      setError("Network error. Check the connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-lg border border-stone-200 px-3 py-1.5 text-xs font-medium text-cocoa-800 hover:border-orange-300 hover:bg-orange-50"
      >
        Adjust
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-cocoa-900/40 p-0 sm:items-center sm:p-4">
      <div className="w-full max-w-md rounded-t-2xl bg-white p-5 shadow-xl sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="font-semibold text-cocoa-800">Adjust stock</h3>
            <p className="mt-0.5 text-sm text-stone-500">{label}</p>
          </div>
          <button
            type="button"
            onClick={close}
            className="rounded-lg p-1 text-stone-400 hover:bg-stone-100"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mt-3 rounded-lg bg-stone-50 px-3 py-2 text-sm text-stone-600">
          Currently <strong className="text-cocoa-800">{stock}</strong> in stock · alerts at{" "}
          {threshold} or fewer
        </p>

        <form onSubmit={submit} className="mt-4 space-y-4">
          <div>
            <span className="text-xs font-medium text-stone-600">Change</span>
            <div className="mt-1.5 grid grid-cols-3 gap-2">
              {(["add", "remove", "set"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setMode(option)}
                  className={`rounded-lg border px-3 py-2 text-sm font-medium capitalize ${
                    mode === option
                      ? "border-orange-400 bg-orange-50 text-orange-700"
                      : "border-stone-200 text-stone-600 hover:border-stone-300"
                  }`}
                >
                  {option === "set" ? "Set to" : option}
                </button>
              ))}
            </div>
          </div>

          <label className="block">
            <span className="text-xs font-medium text-stone-600">
              {mode === "set" ? "New quantity" : "Units"}
            </span>
            <input
              type="number"
              min="0"
              step="1"
              inputMode="numeric"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              required
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400"
              placeholder="0"
            />
            <span className="mt-1 block text-xs text-stone-500">
              Whole numbers only. Fractions and negative values are rejected.
            </span>
          </label>

          <label className="block">
            <span className="text-xs font-medium text-stone-600">Reason (required)</span>
            <input
              type="text"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              required
              maxLength={300}
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400"
              placeholder="e.g. Delivery received, damaged item, stock count"
            />
          </label>

          <label className="block text-xs font-medium text-stone-600">
            Alert me at (units or fewer)
            <input
              type="number"
              min="0"
              step="1"
              value={alertLevel}
              onChange={(event) => setAlertLevel(event.target.value)}
              className="mt-1 w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400"
              placeholder="5"
            />
            <span className="mt-1 block text-[11px] font-normal text-stone-500">
              Saved with this row. Leave blank to inherit the product&apos;s level, or the default
              of 5.
            </span>
          </label>

          {error && (
            <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
          )}
          {done && (
            <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{done}</p>
          )}

          <div className="flex gap-2">
            <button
              type="submit"
              disabled={busy}
              className="flex-1 rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700] disabled:opacity-60"
            >
              {busy ? "Saving…" : "Save adjustment"}
            </button>
            <button
              type="button"
              onClick={close}
              className="rounded-xl border border-stone-200 px-4 py-2.5 text-sm font-medium text-stone-600 hover:bg-stone-50"
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
