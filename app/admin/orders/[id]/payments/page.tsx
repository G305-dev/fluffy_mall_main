import { notFound } from "next/navigation";
import Link from "next/link";
import { getAdminSession } from "@/lib/auth";
import { getOrder } from "@/lib/db";
import { COLLECTIONS, getDb } from "@/lib/mongo";
import type { PaymentEvent } from "@/lib/payments/reconcile";
import { naira } from "@/lib/format";
import { displayPaymentReference, effectivePaymentMethod, paymentMethodLabel } from "@/lib/payment-methods";
import StatusBadge from "@/components/StatusBadge";

export const dynamic = "force-dynamic";

/*
 * Payments for one order.
 *
 * Read-only. It shows what the existing payment machinery already recorded: the
 * order's payment block, plus any Paystack events logged against the order in
 * `payment_events`. Confirming, refunding and reviewing money still happen only
 * through the existing order actions, which enforce their own rules — this page
 * cannot change a payment.
 */

const KIND_LABEL: Record<string, string> = {
  "charge.success": "Charge succeeded",
  "charge.failed": "Charge failed",
  verify: "Verified with Paystack",
  manual_bank: "Bank transfer confirmed by staff",
  manual_card: "Card payment confirmed by staff",
  staff_confirmed: "Confirmed by an Admin",
};

const OUTCOME_LABEL: Record<string, string> = {
  processing: "Processing",
  done: "Processed",
  failed: "Failed",
};

function when(value: unknown): string {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-NG", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default async function OrderPaymentsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  const session = await getAdminSession();
  if (!session) {
    return (
      <div className="rounded-2xl border border-stone-100 bg-white p-8 text-center text-sm text-stone-500">
        Sign in to view payments.
      </div>
    );
  }

  const order = await getOrder(id);
  if (!order) notFound();

  /*
   * Best effort. A deployment that has never seen a Paystack callback has no
   * events, and that is not an error — the order's own payment block is the
   * record either way.
   */
  let events: PaymentEvent[] = [];
  try {
    const db = await getDb();
    events = await db
      .collection<PaymentEvent>(COLLECTIONS.PAYMENT_EVENTS)
      .find({ orderId: order.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
  } catch {
    events = [];
  }

  const payment = order.payment;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.19em] text-orange-600">Money</p>
          <h1 className="mt-1 font-display text-2xl text-cocoa-800">Payments</h1>
          <p className="mt-0.5 break-all text-xs text-stone-500">Order {order.id}</p>
        </div>
        <Link
          href={`/admin/orders/${encodeURIComponent(order.id)}`}
          className="rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm font-medium text-cocoa-800 hover:border-orange-300"
        >
          Back to order
        </Link>
      </div>

      <section className="rounded-2xl border border-stone-100 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold text-cocoa-800">Current payment</h2>
          <StatusBadge status={order.status} />
        </div>
        <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-stone-500">Method</dt>
            <dd className="mt-0.5 text-cocoa-800">
              {/* Card and bank must not both read as "Bank transfer". */}
              {paymentMethodLabel(effectivePaymentMethod(order))}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-stone-500">Amount</dt>
            <dd className="mt-0.5 tabular-nums text-cocoa-800">{naira(payment.amount ?? order.total)}</dd>
          </div>
          <div>
            <dt className="text-xs text-stone-500">Payment status</dt>
            <dd className="mt-0.5 text-cocoa-800">{payment.status}</dd>
          </div>
          <div>
            <dt className="text-xs text-stone-500">Reference</dt>
            <dd className="mt-0.5 break-all font-mono text-xs text-stone-600">{displayPaymentReference(order) || "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-stone-500">Paid at</dt>
            <dd className="mt-0.5 text-cocoa-800">{when(payment.paidAt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-stone-500">Refunded at</dt>
            <dd className="mt-0.5 text-cocoa-800">{when(payment.refundedAt)}</dd>
          </div>
          {payment.refundReference && (
            <div className="sm:col-span-2">
              <dt className="text-xs text-stone-500">Refund reference</dt>
              <dd className="mt-0.5 break-all font-mono text-xs text-stone-600">{payment.refundReference}</dd>
            </div>
          )}
          {payment.confirmation && (
            <div className="sm:col-span-2">
              <dt className="text-xs text-stone-500">Confirmed by hand</dt>
              <dd className="mt-0.5 text-stone-800">
                {naira(payment.confirmation.amountReceived)} received as{" "}
                {/* Old orders can still say "cash"; the label marks it as historical. */}
                {paymentMethodLabel(payment.confirmation.method).toLowerCase()} ·{" "}
                {when(payment.confirmation.at)}
                <span className="block text-xs text-stone-500">
                  Recorded by {payment.confirmation.by || "unknown"}
                  {payment.confirmation.note ? ` · ${payment.confirmation.note}` : ""}
                </span>
              </dd>
            </div>
          )}
          {payment.needsReview && (
            <div className="sm:col-span-2">
              <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                This payment is flagged for review. Resolve it from the order page so the
                existing review rules apply.
              </p>
            </div>
          )}
        </dl>
      </section>

      <section className="overflow-hidden rounded-2xl border border-stone-100 bg-white">
        <h2 className="px-5 py-4 font-semibold text-cocoa-800">Payment events</h2>
        {events.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left text-sm">
              <thead className="border-y border-stone-100 bg-[#fafafa] text-xs text-stone-500">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">Reference</th>
                  <th scope="col" className="px-4 py-3 font-medium">Event</th>
                  <th scope="col" className="px-4 py-3 font-medium">Outcome</th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">Amount</th>
                  <th scope="col" className="px-4 py-3 font-medium">When</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {events.map((event) => (
                  <tr key={event._id}>
                    <td className="break-all px-5 py-3 font-mono text-xs text-stone-600">{event.reference}</td>
                    <td className="px-4 py-3 text-stone-700">{KIND_LABEL[event.kind] || event.kind}</td>
                    <td className="px-4 py-3 text-stone-700">
                      {OUTCOME_LABEL[event.status] || event.status}
                      {event.result ? <span className="block text-xs text-stone-500">{event.result}</span> : null}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-stone-700">
                      {typeof event.amountMinor === "number" ? naira(event.amountMinor / 100) : "—"}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-stone-600">{when(event.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="border-t border-stone-100 px-5 py-8 text-center text-sm text-stone-500">
            No payment events were recorded against this order. The figures above are from the
            order itself.
          </p>
        )}
      </section>
    </div>
  );
}
