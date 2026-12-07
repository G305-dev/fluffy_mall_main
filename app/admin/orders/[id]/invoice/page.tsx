import { notFound } from "next/navigation";
import Link from "next/link";
import { getAdminSession } from "@/lib/auth";
import { getOrder } from "@/lib/db";
import { naira } from "@/lib/format";
import { STATUS_LABEL } from "@/lib/status";
import { effectivePaymentMethod, paymentMethodLabel } from "@/lib/payment-methods";
import InvoiceToolbar from "./InvoiceToolbar";

export const dynamic = "force-dynamic";

function first(value: string | string[] | undefined) {
  return (Array.isArray(value) ? value[0] : value) || "";
}

function when(value: string | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-NG", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/*
 * The invoice for one order.
 *
 * Three views of the same document, chosen with a query flag so there is one
 * source of truth for the figures:
 *   ?format=pos   a narrow receipt for the POS printer
 *   ?print=1      the same page, with printing started and the toolbar hidden
 *   ?download=1   the same page, sent to the browser as a file
 *
 * The document is HTML, not a generated PDF, because adding a PDF library would
 * mean a new dependency for a page the browser can already print or save. The
 * download is the same HTML file; that limitation is worth knowing and is
 * written in the report.
 */
export default async function InvoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = await searchParams;

  /*
   * Invoices carry customer details, so they are staff-only like the rest of
   * the admin area. No new permission is introduced here: if you can open the
   * order, you can print its invoice.
   */
  const session = await getAdminSession();
  if (!session) {
    return (
      <div className="rounded-2xl border border-stone-100 bg-white p-8 text-center text-sm text-stone-500">
        Sign in to view this invoice.
      </div>
    );
  }

  const order = await getOrder(id);
  if (!order) notFound();

  const pos = first(query.format) === "pos";
  const print = first(query.print) === "1";
  const download = first(query.download) === "1";

  const statusLabel = STATUS_LABEL[order.status] || order.status;

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      {!print && (
        <InvoiceToolbar
          orderId={order.id}
          pos={pos}
          downloadFilename={`invoice-${order.id}.html`}
        />
      )}

      <article
        id="invoice"
        className={`rounded-2xl border border-stone-200 bg-white p-6 ${pos ? "max-w-sm" : ""}`}
      >
        <header className="flex flex-wrap items-start justify-between gap-3 border-b border-stone-100 pb-4">
          <div>
            <p className="font-display text-xl text-cocoa-800">Fluffy Mall</p>
            <p className="mt-0.5 text-xs text-stone-500">Anthony Village, Lagos</p>
          </div>
          <div className="text-right">
            <p className="text-xs font-semibold uppercase tracking-widest text-orange-600">
              {pos ? "POS receipt" : "Invoice"}
            </p>
            <p className="mt-0.5 break-all font-mono text-xs text-stone-600">{order.id}</p>
            <p className="mt-0.5 text-xs text-stone-500">{when(order.createdAt)}</p>
          </div>
        </header>

        <section className="grid gap-3 border-b border-stone-100 py-4 text-sm sm:grid-cols-2">
          <div>
            <p className="text-xs text-stone-500">Bill to</p>
            <p className="mt-1 font-medium text-cocoa-800">{order.customer.name}</p>
            <p className="text-stone-600">{order.customer.phone}</p>
            {order.customer.email && <p className="break-all text-stone-600">{order.customer.email}</p>}
            {order.fulfilment === "delivery" && order.customer.address && (
              <p className="mt-1 text-stone-600">
                {order.customer.address}
                {order.customer.city ? `, ${order.customer.city}` : ""}
                {order.customer.state ? `, ${order.customer.state}` : ""}
              </p>
            )}
          </div>
          <div className="sm:text-right">
            <p className="text-xs text-stone-500">Fulfilment</p>
            <p className="mt-1 text-stone-800">
              {order.fulfilment === "pickup" ? "Pickup · Anthony Village" : "Delivery"}
            </p>
            <p className="mt-2 text-xs text-stone-500">Payment</p>
            <p className="text-stone-800">
              {paymentMethodLabel(effectivePaymentMethod(order))} · {order.payment.status}
            </p>
            {order.payment.confirmation && (
              /*
               * Said plainly on the printed page: a person confirmed this, a
               * payment processor did not. The two must never look alike.
               */
              <p className="mt-1 text-xs text-stone-500">
                Confirmed by staff ({paymentMethodLabel(order.payment.confirmation.method)})
                {order.payment.confirmation.reference
                  ? ` · ref ${order.payment.confirmation.reference}`
                  : ""}
              </p>
            )}
            <p className="mt-2 text-xs text-stone-500">Order status</p>
            <p className="text-stone-800">{statusLabel}</p>
          </div>
        </section>

        <table className="mt-4 w-full text-left text-sm">
          <thead className="border-b border-stone-100 text-xs text-stone-500">
            <tr>
              <th scope="col" className="py-2 font-medium">Item</th>
              <th scope="col" className="py-2 text-right font-medium">Qty</th>
              <th scope="col" className="py-2 text-right font-medium">Price</th>
              <th scope="col" className="py-2 text-right font-medium">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-stone-100">
            {order.items.map((item, index) => (
              <tr key={`${item.productId}-${item.variantId || ""}-${index}`}>
                <td className="py-2 pr-2 text-cocoa-800">
                  <span className="block">{item.name}</span>
                  {item.variantName && (
                    <span className="text-xs text-stone-500">{item.variantName}</span>
                  )}
                </td>
                <td className="py-2 text-right tabular-nums text-stone-600">{item.qty}</td>
                <td className="py-2 text-right tabular-nums text-stone-600">{naira(item.unitPrice)}</td>
                <td className="py-2 text-right tabular-nums text-cocoa-800">{naira(item.unitPrice * item.qty)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-stone-100 text-sm">
            <tr>
              <td colSpan={3} className="py-1.5 text-right text-stone-500">Subtotal</td>
              <td className="py-1.5 text-right tabular-nums">{naira(order.subtotal)}</td>
            </tr>
            {!!order.discount && (
              <tr>
                <td colSpan={3} className="py-1.5 text-right text-stone-500">
                  Discount{order.discountPercent ? ` (${order.discountPercent}%)` : ""}
                </td>
                <td className="py-1.5 text-right tabular-nums">−{naira(order.discount)}</td>
              </tr>
            )}
            <tr>
              <td colSpan={3} className="py-1.5 text-right text-stone-500">Delivery</td>
              <td className="py-1.5 text-right tabular-nums">
                {order.deliveryFee ? naira(order.deliveryFee) : "Free"}
              </td>
            </tr>
            {!!order.pickupDiscount && (
              <tr>
                <td colSpan={3} className="py-1.5 text-right text-stone-500">Pickup discount</td>
                <td className="py-1.5 text-right tabular-nums">−{naira(order.pickupDiscount)}</td>
              </tr>
            )}
            <tr className="border-t border-stone-100">
              <td colSpan={3} className="py-2 text-right font-semibold text-cocoa-800">Total</td>
              <td className="py-2 text-right font-semibold tabular-nums text-cocoa-800">{naira(order.total)}</td>
            </tr>
          </tfoot>
        </table>

        {order.customer.notes && (
          <p className="mt-4 rounded-xl bg-stone-50 px-3 py-2 text-xs text-stone-600">
            Note: {order.customer.notes}
          </p>
        )}

        <p className="mt-6 border-t border-stone-100 pt-3 text-center text-[11px] text-stone-500">
          Thank you for shopping with Fluffy Mall.
        </p>
      </article>

      {!print && (
        <p className="text-center text-xs text-stone-400">
          <Link href={`/admin/orders/${encodeURIComponent(order.id)}`} className="hover:underline">
            Back to order
          </Link>
        </p>
      )}
    </div>
  );
}
