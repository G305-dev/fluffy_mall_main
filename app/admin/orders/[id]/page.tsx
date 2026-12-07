import { getOrder } from "@/lib/db";
import { notFound } from "next/navigation";
import { paymentMethodLabel, effectivePaymentMethod, displayPaymentReference } from "@/lib/payment-methods";
import { naira } from "@/lib/format";
import StatusBadge from "@/components/StatusBadge";
import { orderWaHref } from "@/lib/whatsapp";
import OrderActions from "./OrderActions";
import ReviewPanel from "./ReviewPanel";
import ConfirmBankTransfer from "./ConfirmBankTransfer";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";

export default async function AdminOrderDetail({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const [order, session] = await Promise.all([getOrder(id), getAdminSession()]);

  if (!order) {
    notFound();
  }

  return (
    <div className="max-w-3xl">
      <p className="text-xs uppercase tracking-widest text-gold-600">
        Order
      </p>

      <div className="mt-1 flex flex-wrap items-center gap-3">
        <h1 className="break-words font-display text-2xl sm:text-3xl">
          {order.id}
        </h1>

        <StatusBadge status={order.status} />
      </div>

      <dl className="mt-6 grid gap-3 rounded-3xl bg-white p-4 text-sm ring-1 ring-cream-200 sm:grid-cols-2 sm:p-6">
        <div>
          <dt className="text-xs text-gold-600">
            Customer
          </dt>

          <dd className="mt-1 break-words">
            {order.customer.name}
            <br />
            {order.customer.phone}
            <br />
            {order.customer.email}
          </dd>
        </div>

        <div>
          <dt className="text-xs text-gold-600">
            Fulfilment
          </dt>

          <dd className="mt-1 break-words">
            {order.fulfilment === "pickup"
              ? "Pickup · Anthony Village"
              : `Delivery · ${order.customer.state}`}
            <br />
            {order.customer.address}
          </dd>
        </div>
      </dl>

      <ul className="mt-4 rounded-3xl bg-white p-4 text-sm ring-1 ring-cream-200 sm:p-6">
        {order.items.map((item, index) => (
          <li
            key={index}
            className="flex min-w-0 justify-between gap-3 py-1.5"
          >
            <span className="min-w-0 break-words">
              {item.name}
              {item.variantName
                ? ` (${item.variantName})`
                : ""}{" "}
              × {item.qty}
            </span>

            <span className="shrink-0">
              {naira(
                item.unitPrice * item.qty
              )}
            </span>
          </li>
        ))}

        <li className="mt-2 flex justify-between gap-3 border-t border-cream-200 pt-2">
          <span>Subtotal</span>
          <span>{naira(order.subtotal)}</span>
        </li>

        {(order.discount || 0) > 0 && (
          <li className="flex justify-between gap-3 py-1.5 text-sage-600">
            <span>
              New customer discount
              {order.discountPercent
                ? ` (${order.discountPercent}%)`
                : ""}
            </span>

            <span>
              -{naira(order.discount || 0)}
            </span>
          </li>
        )}

        {order.pickupDiscount > 0 && (
          <li className="flex justify-between gap-3 py-1.5 text-sage-600">
            <span>Pickup discount</span>
            <span>
              -{naira(order.pickupDiscount)}
            </span>
          </li>
        )}

        <li className="mt-2 flex justify-between gap-3 border-t border-cream-200 pt-2">
          <span>Delivery</span>
          <span>{naira(order.deliveryFee)}</span>
        </li>

        <li className="mt-2 flex justify-between gap-3 border-t border-cream-200 pt-2 font-semibold">
          <span>Total</span>
          <span>{naira(order.total)}</span>
        </li>
      </ul>

      <p className="mt-3 break-words text-xs text-cocoa-700">
        Payment: {paymentMethodLabel(effectivePaymentMethod(order))} ·{" "}
        {order.payment.status}
        {displayPaymentReference(order)
          ? ` · ref ${displayPaymentReference(order)}`
          : ""}
      </p>

      {order.payment.confirmation && <p className="mt-1 text-xs text-stone-500">Confirmed by staff · {order.payment.confirmation.by}</p>}
      {session && isAdminRole(session.role) &&
        order.channel === "admin" &&
        (order.payment.method === "bank" || order.payment.method === "card") &&
        order.payment.status === "pending" &&
        <ConfirmBankTransfer orderId={order.id} total={order.total} method={order.payment.method} />}

      <OrderActions
        id={order.id}
        status={order.status}
      />

      <ReviewPanel
        id={order.id}
        status={order.status}
        paymentStatus={order.payment.status}
        reviewState={order.review?.state}
        reviewKind={order.review?.kind}
        reviewReason={order.review?.reason}
        awaitingReturn={order.review?.awaitingReturn}
        returnReceived={order.review?.returnReceived}
        refundReference={order.payment.refundReference}
      />

      <a
        href={orderWaHref(
          order,
          order.customer.phone
        )}
        target="_blank"
        rel="noreferrer"
        className="mt-4 inline-block text-sm text-[#128C46]"
      >
        Open WhatsApp thread for this order
      </a>
    </div>
  );
}
