"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";

/*
 * "Add New Adjustment" and "Stock Reconciliation".
 *
 * Both write through the existing /api/admin/inventory/adjust endpoint, which
 * does a compare-and-set and writes the stock ledger. Nothing here talks to the
 * products collection directly, so there is still exactly one way stock moves.
 *
 * `expectedBefore` is sent with every change: if a sale lands while the panel
 * is open, the save is refused with the current number rather than overwriting
 * another person's change.
 */

type Item = {
  key: string;
  productId: string;
  variantId: string;
  label: string;
  stock: number;
};

type Props = {
  canAdjust: boolean;
  items: Item[];
};

type Line = { key: string; counted: string };

export default function AdjustmentWorkspace({ canAdjust, items }: Props) {
  const router = useRouter();
  const [mode, setMode] = useState<"none" | "single" | "reconcile">("none");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [picker, setPicker] = useState("");

  // Single adjustment
  const [selected, setSelected] = useState<Item | null>(null);
  const [direction, setDirection] = useState<"add" | "remove" | "set">("remove");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");

  // Reconciliation
  const [lines, setLines] = useState<Line[]>([]);
  const [reconcileReason, setReconcileReason] = useState("Stock reconciliation");

  const byKey = useMemo(() => new Map(items.map((item) => [item.key, item])), [items]);
  const matches = useMemo(() => {
    const query = picker.trim().toLocaleLowerCase();
    if (!query) return [];
    return items.filter((item) => item.label.toLocaleLowerCase().includes(query)).slice(0, 8);
  }, [picker, items]);

  function reset() {
    setMode("none");
    setPicker("");
    setSelected(null);
    setAmount("");
    setReason("");
    setLines([]);
    setReconcileReason("Stock reconciliation");
    setError("");
  }

  async function post(payload: Record<string, unknown>) {
    const response = await fetch("/api/admin/inventory/adjust", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        typeof data.error === "string" && data.error
          ? data.error
          : "The change could not be saved."
      );
    }
    return data;
  }

  async function saveSingle(event: React.FormEvent) {
    event.preventDefault();
    if (!selected) return;
    if (!reason.trim()) {
      setError("A reason is required for every adjustment.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await post({
        productId: selected.productId,
        variantId: selected.variantId || undefined,
        mode: direction,
        amount: Number(amount),
        reason: reason.trim(),
        expectedBefore: selected.stock,
      });
      setDone(`Adjusted ${selected.label}.`);
      reset();
      router.refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The change could not be saved.");
    } finally {
      setBusy(false);
    }
  }

  async function saveReconciliation(event: React.FormEvent) {
    event.preventDefault();
    if (!lines.length) {
      setError("Add at least one counted product.");
      return;
    }
    if (!reconcileReason.trim()) {
      setError("A reason is required for every adjustment.");
      return;
    }
    setBusy(true);
    setError("");
    const failed: string[] = [];
    let changed = 0;
    /*
     * One request per line, so each line is its own compare-and-set. A line
     * that clashes does not roll back the ones that succeeded — that is why
     * the result reports exactly which lines were refused.
     */
    for (const line of lines) {
      const item = byKey.get(line.key);
      if (!item) continue;
      try {
        await post({
          productId: item.productId,
          variantId: item.variantId || undefined,
          mode: "set",
          amount: Number(line.counted),
          reason: reconcileReason.trim(),
          expectedBefore: item.stock,
        });
        changed += 1;
      } catch (caught) {
        failed.push(`${item.label}: ${caught instanceof Error ? caught.message : "failed"}`);
      }
    }
    setBusy(false);
    if (failed.length) {
      setError(`${changed} line(s) saved, ${failed.length} refused — ${failed.join("; ")}`);
    } else {
      setDone(`Reconciled ${changed} line(s).`);
      reset();
    }
    router.refresh();
  }

  if (!canAdjust) return null;

  return (
    <section className="rounded-2xl border border-stone-100 bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-5">
        <div>
          <h2 className="font-semibold text-cocoa-800">Adjustments</h2>
          <p className="mt-0.5 text-xs text-stone-500">
            Admin only. A reason is required and the stock before and after is recorded.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => { setMode("single"); setError(""); setDone(""); }}
            className="rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700]"
          >
            Add New Adjustment
          </button>
          <button
            type="button"
            onClick={() => { setMode("reconcile"); setError(""); setDone(""); }}
            className="rounded-xl border border-stone-200 bg-white px-4 py-2.5 text-sm font-medium text-cocoa-800 hover:border-orange-300"
          >
            Stock Reconciliation
          </button>
        </div>
      </div>

      {done && (
        <p role="status" className="mx-4 mb-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 sm:mx-5">
          {done}
        </p>
      )}
      {error && (
        <p role="alert" className="mx-4 mb-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 sm:mx-5">
          {error}
        </p>
      )}

      {mode === "single" && (
        <form onSubmit={saveSingle} className="border-t border-stone-100 px-4 py-4 sm:px-5">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-cocoa-800">Add New Adjustment</h3>
            <button type="button" onClick={reset} className="rounded-lg p-1 text-stone-400 hover:bg-stone-100" aria-label="Close">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <div className="relative">
              <label className="block text-xs font-medium text-stone-600" htmlFor="adj-product">
                Product or variant <span className="text-red-600">*</span>
              </label>
              <input
                id="adj-product"
                value={selected ? selected.label : picker}
                onChange={(event) => { setSelected(null); setPicker(event.target.value); }}
                placeholder="Search by product name"
                className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500"
              />
              {!selected && matches.length > 0 && (
                <ul className="absolute z-10 mt-1 max-h-56 w-full overflow-auto rounded-xl border border-stone-200 bg-white py-1 shadow-lg">
                  {matches.map((item) => (
                    <li key={item.key}>
                      <button
                        type="button"
                        onClick={() => { setSelected(item); setPicker(""); }}
                        className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-orange-50"
                      >
                        <span className="truncate text-cocoa-800">{item.label}</span>
                        <span className="shrink-0 text-xs text-stone-500">{item.stock} in stock</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {selected && (
                <p className="mt-1 text-xs text-stone-500">
                  Current stock: <strong className="text-cocoa-800">{selected.stock}</strong>
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-stone-600">
                Method <span className="text-red-600">*</span>
                <select
                  value={direction}
                  onChange={(event) => setDirection(event.target.value as "add" | "remove" | "set")}
                  className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500"
                >
                  <option value="remove">Remove units</option>
                  <option value="add">Add units</option>
                  <option value="set">Set counted quantity</option>
                </select>
              </label>
              <label className="block text-xs font-medium text-stone-600">
                Quantity <span className="text-red-600">*</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500"
                  placeholder="0"
                  required
                />
              </label>
            </div>
          </div>

          <label className="mt-3 block text-xs font-medium text-stone-600">
            Reason <span className="text-red-600">*</span>
            <input
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              maxLength={200}
              required
              placeholder="Damaged in transit, stock count correction…"
              className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500"
            />
          </label>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={busy || !selected || amount === ""}
              className="rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? "Saving…" : "Save adjustment"}
            </button>
            <button
              type="button"
              onClick={reset}
              className="rounded-xl border border-stone-200 px-4 py-2.5 text-sm font-medium text-cocoa-800 hover:border-orange-300"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {mode === "reconcile" && (
        <form onSubmit={saveReconciliation} className="border-t border-stone-100 px-4 py-4 sm:px-5">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-cocoa-800">Stock Reconciliation</h3>
              <p className="mt-0.5 text-xs text-stone-500">
                Enter the quantity counted on the shelf. Only lines that differ from the system
                figure are recorded.
              </p>
            </div>
            <button type="button" onClick={reset} className="rounded-lg p-1 text-stone-400 hover:bg-stone-100" aria-label="Close">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="relative mt-3 max-w-lg">
            <label className="block text-xs font-medium text-stone-600" htmlFor="rec-product">
              Add a product to count
            </label>
            <input
              id="rec-product"
              value={picker}
              onChange={(event) => setPicker(event.target.value)}
              placeholder="Search by product name"
              className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500"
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
                            : [...current, { key: item.key, counted: String(item.stock) }]
                        );
                        setPicker("");
                      }}
                      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-orange-50"
                    >
                      <span className="truncate text-cocoa-800">{item.label}</span>
                      <span className="shrink-0 text-xs text-stone-500">{item.stock} in stock</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {lines.length > 0 && (
            <div className="mt-3 overflow-x-auto rounded-xl border border-stone-100">
              <table className="w-full min-w-[560px] text-left text-sm">
                <thead className="bg-[#fafafa] text-xs text-stone-500">
                  <tr>
                    <th className="px-3 py-2 font-medium">Product</th>
                    <th className="px-3 py-2 text-right font-medium">System</th>
                    <th className="px-3 py-2 text-right font-medium">Counted</th>
                    <th className="px-3 py-2 text-right font-medium">Difference</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {lines.map((line) => {
                    const item = byKey.get(line.key);
                    if (!item) return null;
                    const counted = Number(line.counted);
                    const diff = Number.isFinite(counted) ? counted - item.stock : 0;
                    return (
                      <tr key={line.key}>
                        <td className="px-3 py-2 text-cocoa-800">{item.label}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-stone-600">{item.stock}</td>
                        <td className="px-3 py-2 text-right">
                          <input
                            type="number"
                            inputMode="numeric"
                            min={0}
                            step={1}
                            value={line.counted}
                            onChange={(event) =>
                              setLines((current) =>
                                current.map((entry) =>
                                  entry.key === line.key ? { ...entry, counted: event.target.value } : entry
                                )
                              )
                            }
                            className="w-24 rounded-lg border border-stone-200 px-2 py-1.5 text-right text-sm outline-none focus:border-orange-500"
                          />
                        </td>
                        <td className={`px-3 py-2 text-right tabular-nums ${diff === 0 ? "text-stone-400" : diff > 0 ? "text-emerald-700" : "text-red-700"}`}>
                          {diff === 0 ? "—" : diff > 0 ? `+${diff}` : diff}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => setLines((current) => current.filter((entry) => entry.key !== line.key))}
                            className="rounded-lg p-1 text-stone-400 hover:bg-stone-100"
                            aria-label={`Remove ${item.label}`}
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <label className="mt-3 block max-w-lg text-xs font-medium text-stone-600">
            Reason <span className="text-red-600">*</span>
            <input
              value={reconcileReason}
              onChange={(event) => setReconcileReason(event.target.value)}
              maxLength={200}
              required
              className="mt-1 block w-full rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2.5 text-sm outline-none focus:border-orange-500"
            />
          </label>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={busy || !lines.length}
              className="rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? "Saving…" : `Save ${lines.length} line(s)`}
            </button>
            <button
              type="button"
              onClick={reset}
              className="rounded-xl border border-stone-200 px-4 py-2.5 text-sm font-medium text-cocoa-800 hover:border-orange-300"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
