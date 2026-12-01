"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { Order } from "@/lib/types";
import { naira } from "@/lib/format";
import StatusBadge from "@/components/StatusBadge";
import { orderWaHref } from "@/lib/whatsapp";
import Link from "next/link";

export default function OrderPage() {
  const params = useParams<{ id: string }>();
  const [order, setOrder] =
    useState<Order | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let active = true;
    let timer:
      | ReturnType<typeof setTimeout>
      | undefined;

    async function loadOrder() {
      const response = await fetch(
        `/api/orders/${params.id}`,
        { cache: "no-store" }
      );

      const data = await response.json();

      if (!active) {
        return;
      }

      if (!response.ok) {
        if (
          response.status === 401 ||
          response.status === 403
        ) {
          window.location.href =
            `/login?next=${encodeURIComponent(
              `/order/${params.id}`
            )}`;

          return;
        }

        setMissing(true);
        return;
      }

      setOrder(data.order);

      if (data.order.payment.status !== "paid") {
        timer = setTimeout(loadOrder, 3000);
      }
    }

    loadOrder();

    return () => {
      active = false;

      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [params.id]);

  if (missing) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16 text-center sm:px-6 sm:py-20">
        <h1 className="font-display text-3xl">
          Order not found
        </h1>

        <Link
          href="/track"
          className="mt-4 inline-block text-terracotta-600"
        >
          Track another order
        </Link>
      </div>
    );
  }

  if (!order) {
    return (
      <p className="p-10 text-center">
        Loading…
      </p>
    );
  }

  const paymentUrl =
    `/pay/paystack/${order.id}`;

  const paymentMessage =
    "Your payment has not been completed yet. Continue to Paystack to complete your payment.";

  const paymentConfirmation =
    "Your Paystack payment was successful and your order has been confirmed.";

  return (
    <div className="mx-auto max-w-2xl px-4 py-8 sm:px-6 sm:py-12">
      <p className="text-xs uppercase tracking-[0.22em] text-gold-600">
        Thank you
      </p>

      <h1 className="mt-2 break-words font-display text-2xl leading-tight text-cocoa-800 sm:text-4xl">
        Order {order.id}
      </h1>

      <div className="mt-4">
        <StatusBadge status={order.status} />
      </div>

      {/*
        A payment that could not be matched to stock is never silently
        confirmed. The customer is told plainly that our team will be in touch.
      */}
      {order.review?.state === "needs_review" && (
        <div className="mt-5 rounded-2xl bg-amber-50 p-4 text-sm text-amber-900 ring-1 ring-amber-200">
          <p className="font-semibold">We&apos;re checking your payment</p>
          <p className="mt-1">
            Your payment reached us, but the items sold out before it was confirmed. Our team
            will contact you to arrange a refund or a replacement. No further payment is needed.
          </p>
        </div>
      )}

      {order.review?.state === "refund_pending" && (
        <div className="mt-5 rounded-2xl bg-amber-50 p-4 text-sm text-amber-900 ring-1 ring-amber-200">
          <p className="font-semibold">Refund in progress</p>
          <p className="mt-1">
            This order was cancelled after payment. Our team is processing your refund and will
            confirm it with you.
          </p>
        </div>
      )}

      {order.payment.status === "paid" && order.review?.state !== "needs_review" && (
        <div className="mt-5 rounded-2xl bg-emerald-50 p-4 text-sm text-emerald-900 ring-1 ring-emerald-200">
          <p className="font-semibold">
            Payment confirmed
          </p>

          <p className="mt-1">
            {paymentConfirmation}
          </p>
        </div>
      )}

      {order.payment.status === "pending" && (
        <div className="mt-5 rounded-2xl bg-amber-50 p-4 text-sm text-amber-900 ring-1 ring-amber-200">
          <p>{paymentMessage}</p>

          {order.reservationExpiresAt && (
            <p className="mt-2 text-xs text-amber-900/80">
              Your items are held for you until{" "}
              {new Date(order.reservationExpiresAt).toLocaleTimeString("en-NG", {
                hour: "2-digit",
                minute: "2-digit",
              })}
              . After that they may be released for other shoppers.
            </p>
          )}

          <Link
            href={paymentUrl}
            className="mt-4 inline-flex rounded-full bg-terracotta-500 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-terracotta-600"
          >
            Pay now
          </Link>
        </div>
      )}

      <p className="mt-4 text-sm text-cocoa-700">
        Save this order ID and use your signed-in account to track the order.
      </p>

      <ul className="mt-6 divide-y divide-cream-200 rounded-3xl bg-white ring-1 ring-cream-200">
        {order.items.map((item, index) => (
          <li
            key={index}
            className="flex min-w-0 justify-between gap-3 p-4 text-sm"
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
      </ul>

      <dl className="mt-4 space-y-1 text-sm">
        <div className="flex justify-between">
          <dt>Subtotal</dt>
          <dd>{naira(order.subtotal)}</dd>
        </div>

        {(order.discount || 0) > 0 && (
          <div className="flex justify-between text-sage-600">
            <dt>
              New customer discount
              {order.discountPercent
                ? ` (${order.discountPercent}%)`
                : ""}
            </dt>

            <dd>
              -{naira(order.discount || 0)}
            </dd>
          </div>
        )}

        {order.pickupDiscount > 0 && (
          <div className="flex justify-between text-sage-600">
            <dt>Pickup discount</dt>
            <dd>
              -{naira(order.pickupDiscount)}
            </dd>
          </div>
        )}

         <div className="flex justify-between">
          <dt>Delivery</dt>

          <dd>
            {order.zone === "outside"
              ? "To be communicated"
              : naira(order.deliveryFee)}
          </dd>
        </div>

        <div className="flex justify-between font-semibold">
          <dt>Total</dt>
          <dd>{naira(order.total)}</dd>
        </div>
      </dl>

      <p className="mt-4 break-words text-sm text-cocoa-700">
        {order.fulfilment === "pickup"
          ? "Pickup at 30A Oseni Street, Anthony Village, opposite GTBank."
          : order.zone === "outside"
            ? `Outside Lagos delivery · ${order.customer.address || ""}. The delivery fee will be communicated by phone call or WhatsApp.`
            : `Delivering to ${order.customer.state}${
                order.customer.address
                  ? ` · ${order.customer.address}`
                  : ""
              }`}
      </p>

      <div className="mt-6 flex flex-wrap gap-3">
        <a
          href={orderWaHref(order)}
          target="_blank"
          rel="noreferrer"
          className="rounded-full bg-[#25D366] px-5 py-2.5 text-sm font-semibold text-white"
        >
          Send this order on WhatsApp
        </a>

        <Link
          href="/shop"
          className="rounded-full px-5 py-2.5 text-sm ring-1 ring-cream-300"
        >
          Continue shopping
        </Link>
      </div>
    </div>
  );
}