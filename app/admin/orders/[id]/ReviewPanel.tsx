"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/*
 * Staff controls for orders that involve money.
 *
 * Two situations land here:
 *   1. A paid order was cancelled. The refund happens outside the app, and
 *      stock only returns once the person confirms it — with the refund
 *      reference recorded so it is auditable.
 *   2. A payment arrived after the hold expired and the goods had gone. Staff
 *      decide whether to refund, or restock by hand and fulfil.
 *
 * Nothing here refunds money. It records what a human did.
 */

type Props = {
  id: string;
  status: string;
  paymentStatus: string;
  reviewState?: string;
  reviewKind?: string;
  reviewReason?: string;
  awaitingReturn?: boolean;
  returnReceived?: boolean;
  refundReference?: string;
};

export default function ReviewPanel(props: Props) {
  const router = useRouter();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [refundReference, setRefundReference] = useState("");
  const [decision, setDecision] = useState<"refunded" | "restocked_and_fulfil">("refunded");

  const state = props.reviewState || "none";
  const paid = props.paymentStatus === "paid";

  const refundPending = state === "refund_pending";
  const needsReview = state === "needs_review";

  if (!refundPending && !needsReview) return null;

  async function act(action: string, payload: Record<string, unknown> = {}) {
    setBusy(action);
    setError("");
    try {
      const response = await fetch(`/api/admin/orders/${props.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...payload }),
      });
      const data = await response.json();
      if (!response.ok) {
        setError(data.error || "Could not complete that action.");
        return;
      }
      setRefundReference("");
      setNote("");
      router.refresh();
    } catch {
      setError("Network error. Try again.");
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="mt-6 rounded-2xl border border-amber-200 bg-amber-50/60 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="font-semibold text-amber-900">
            {needsReview ? "Payment needs a staff decision" : "Refund required"}
          </h3>
          <p className="mt-1 max-w-prose text-sm text-amber-900/80">
            {props.reviewReason ||
              (needsReview
                ? "This payment could not be matched to available stock."
                : "This paid order was cancelled. The customer must be refunded before stock returns.")}
          </p>
        </div>
        <span className="rounded-full bg-white px-3 py-1 text-xs font-medium text-amber-800 ring-1 ring-amber-200">
          {needsReview ? "Needs review" : "Refund pending"}
        </span>
      </div>

      {error && <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      {/* Shipped orders: the goods have to come back first. */}
      {refundPending && props.awaitingReturn && !props.returnReceived && (
        <div className="mt-4 rounded-xl border border-amber-300 bg-white p-4">
          <p className="text-sm text-stone-600">
            This order has shipped. Record the returned goods once they arrive and have been checked.
          </p>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => act("mark_return_received", { note })}
            className="mt-3 rounded-xl bg-cocoa-800 px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
          >
            {busy === "mark_return_received" ? "Saving…" : "Mark return received & inspected"}
          </button>
        </div>
      )}

      {/* Refund confirmation. */}
      {refundPending && (
        <div className="mt-4 rounded-xl border border-amber-300 bg-white p-4">
          <p className="text-sm font-medium text-cocoa-800">Confirm the refund you completed</p>
          <p className="mt-1 text-sm text-stone-600">
            Refund the customer through your bank or the Paystack dashboard first, then record the
            reference here. Stock returns once, when you confirm — never before.
          </p>

          {props.awaitingReturn && !props.returnReceived && (
            <p className="mt-2 rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-600">
              The return must be marked received before stock can be restored.
            </p>
          )}

          <div className="mt-3 space-y-2">
            <input
              type="text"
              value={refundReference}
              onChange={(event) => setRefundReference(event.target.value)}
              placeholder="Refund reference from the bank or Paystack"
              className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400"
            />
            <input
              type="text"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Optional note for the record"
              className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400"
            />
            <button
              type="button"
              disabled={Boolean(busy) || !refundReference.trim()}
              onClick={() => act("confirm_refund", { refundReference, note })}
              className="rounded-xl bg-[#ff8200] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#e87700] disabled:opacity-60"
            >
              {busy === "confirm_refund" ? "Restoring stock…" : "Confirm refund & restore stock"}
            </button>
          </div>
        </div>
      )}

      {/* Late-payment decision. */}
      {needsReview && (
        <div className="mt-4 rounded-xl border border-amber-300 bg-white p-4">
          <p className="text-sm font-medium text-cocoa-800">How was this resolved?</p>
          <div className="mt-2 space-y-2">
            <label className="flex items-start gap-2 text-sm text-stone-700">
              <input
                type="radio"
                name="decision"
                checked={decision === "refunded"}
                onChange={() => setDecision("refunded")}
                className="mt-1"
              />
              <span>Refunded the customer (money returned outside the app)</span>
            </label>
            <label className="flex items-start gap-2 text-sm text-stone-700">
              <input
                type="radio"
                name="decision"
                checked={decision === "restocked_and_fulfil"}
                onChange={() => setDecision("restocked_and_fulfil")}
                className="mt-1"
              />
              <span>Restocked the missing units and will fulfil the order</span>
            </label>
          </div>

          <div className="mt-3 space-y-2">
            {decision === "refunded" && (
              <input
                type="text"
                value={refundReference}
                onChange={(event) => setRefundReference(event.target.value)}
                placeholder="Refund reference (required)"
                className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400"
              />
            )}
            <input
              type="text"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Optional note for the record"
              className="w-full rounded-lg border border-stone-200 px-3 py-2 text-sm outline-none focus:border-orange-400"
            />
            <button
              type="button"
              disabled={Boolean(busy) || (decision === "refunded" && !refundReference.trim())}
              onClick={() => act("resolve_review", { decision, refundReference, note })}
              className="rounded-xl bg-cocoa-800 px-4 py-2.5 text-sm font-medium text-white disabled:opacity-60"
            >
              {busy === "resolve_review" ? "Saving…" : "Close this review"}
            </button>
          </div>
        </div>
      )}

      {!paid && (
        <p className="mt-3 text-xs text-amber-900/70">
          This order was never paid, so there is no refund to make.
        </p>
      )}
    </section>
  );
}
