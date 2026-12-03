import { notFound } from "next/navigation";
import Link from "next/link";
import { getAdminSession } from "@/lib/auth";
import { getOrder } from "@/lib/db";
import { naira } from "@/lib/format";
import WaybillPrintButton from "./WaybillPrintButton";

export const dynamic = "force-dynamic";

/*
 * Waybill / dispatch note.
 *
 * A delivery order's waybill carries the recipient, the phone number and the
 * address — nothing about money. Pickup orders have no waybill, and the page
 * says so rather than printing an empty one.
 */
export default async function WaybillPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  const session = await getAdminSession();
  if (!session) {
    return (
      <div className="rounded-2xl border border-stone-100 bg-white p-8 text-center text-sm text-stone-500">
        Sign in to view this waybill.
      </div>
    );
  }

  const order = await getOrder(id);
  if (!order) notFound();

  if (order.fulfilment !== "delivery") {
    return (
      <div className="mx-auto max-w-xl rounded-2xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-900">
        <p className="font-semibold">This order is for pickup.</p>
        <p className="mt-1">There is no waybill to print. The customer collects at Anthony Village.</p>
        <Link href={`/admin/orders/${encodeURIComponent(order.id)}`} className="mt-3 inline-block font-medium text-orange-700 hover:underline">
          Back to order
        </Link>
      </div>
    );
  }

  const items = order.items.reduce((sum, item) => sum + item.qty, 0);

  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <WaybillPrintButton orderId={order.id} />

      <article id="waybill" className="rounded-2xl border border-stone-200 bg-white p-6">
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-100 pb-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-widest text-orange-600">Waybill</p>
            <p className="mt-1 font-display text-lg text-cocoa-800">Fluffy Mall · Anthony Village, Lagos</p>
          </div>
          <div className="text-right">
            <p className="break-all font-mono text-xs text-stone-600">{order.id}</p>
          </div>
        </header>

        <section className="grid gap-4 py-4 text-sm sm:grid-cols-2">
          <div>
            <p className="text-xs text-stone-500">Consignee</p>
            <p className="mt-1 font-medium text-cocoa-800">{order.customer.name}</p>
            <p className="text-stone-600">{order.customer.phone}</p>
          </div>
          <div>
            <p className="text-xs text-stone-500">Deliver to</p>
            <p className="mt-1 text-stone-800">{order.customer.address}</p>
            <p className="text-stone-600">
              {[order.customer.city, order.customer.state].filter(Boolean).join(", ")}
            </p>
          </div>
        </section>

        <table className="w-full text-left text-sm">
          <thead className="border-y border-stone-100 text-xs text-stone-500">
            <tr>
              <th scope="col" className="py-2 font-medium">Item</th>
              <th scope="col" className="py-2 text-right font-medium">Qty</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {order.items.map((item, index) => (
              <tr key={`${item.productId}-${item.variantId || ""}-${index}`}>
                <td className="py-2 text-cocoa-800">
                  {item.name}
                  {item.variantName ? ` — ${item.variantName}` : ""}
                </td>
                <td className="py-2 text-right tabular-nums text-stone-600">{item.qty}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <p className="mt-3 text-xs text-stone-500">
          {items} unit(s) · Payment: {order.payment.status === "paid" ? "Paid" : order.payment.status === "pending" ? "Pending" : order.payment.status} · {naira(order.total)} on the invoice
        </p>

        {order.customer.notes && (
          <p className="mt-3 rounded-xl bg-stone-50 px-3 py-2 text-xs text-stone-600">
            Note: {order.customer.notes}
          </p>
        )}

        <div className="mt-8 grid grid-cols-2 gap-6 text-xs text-stone-500">
          <div className="border-t border-stone-300 pt-1">Dispatched by</div>
          <div className="border-t border-stone-300 pt-1">Received by / signature</div>
        </div>
      </article>
    </div>
  );
}
