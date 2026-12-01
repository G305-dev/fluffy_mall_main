"use client";

import { useCart } from "@/components/CartProvider";
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { Order } from "@/lib/types";
import { naira } from "@/lib/format";

const PAYSTACK_PUBLIC_KEY = process.env.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY || "";

declare global {
  interface Window {
    PaystackPop?: {
      setup(options: Record<string, unknown>): { openIframe(): void };
    };
  }
}

/*
 * Payment screen.
 *
 * The stock for this order is already held. If the customer leaves without
 * paying, the hold is released explicitly (so the units go back on sale at
 * once) or expires on its own after the checkout window.
 *
 * Nothing on this page can mark an order paid. Only /api/paystack/verify and
 * the signed webhook do that, after checking with Paystack and settling the
 * stock hold.
 */

function remainingLabel(expiresAt?: string): { expired: boolean; label: string } {
  if (!expiresAt) return { expired: false, label: "" };
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(ms)) return { expired: false, label: "" };
  if (ms <= 0) return { expired: true, label: "The hold on these items has expired." };
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return {
    expired: false,
    label: `Items held for ${minutes}:${String(seconds).padStart(2, "0")}`,
  };
}

export default function PaystackPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { clear } = useCart();
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [payError, setPayError] = useState("");
  const [scriptReady, setScriptReady] = useState(false);
  const [remaining, setRemaining] = useState<{ expired: boolean; label: string }>({
    expired: false,
    label: "",
  });
  const scriptRequested = useRef(false);

  const liveMode = Boolean(PAYSTACK_PUBLIC_KEY);

  useEffect(() => {
    fetch(`/api/orders/${params.id}`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load this order.");
        setOrder(data.order);
        setRemaining(remainingLabel(data.order?.reservationExpiresAt));
      })
      .catch((error) => setLoadError(error.message));
  }, [params.id]);

  // Keep the countdown honest without a round trip.
  useEffect(() => {
    if (!order?.reservationExpiresAt) return;
    const timer = setInterval(() => {
      setRemaining(remainingLabel(order.reservationExpiresAt));
    }, 1000);
    return () => clearInterval(timer);
  }, [order?.reservationExpiresAt]);

  useEffect(() => {
    if (!liveMode || scriptRequested.current) return;
    scriptRequested.current = true;
    if (window.PaystackPop) {
      setScriptReady(true);
      return;
    }
    const script = document.createElement("script");
    script.src = "https://js.paystack.co/v1/inline.js";
    script.async = true;
    script.onload = () => setScriptReady(true);
    script.onerror = () =>
      setPayError("Could not load Paystack. Check your connection and refresh.");
    document.body.appendChild(script);
  }, [liveMode]);

  /** Release the held units because the customer is leaving without paying. */
  const abandon = useCallback(
    async (then?: () => void) => {
      if (!order) {
        if (then) then();
        return;
      }
      try {
        await fetch(`/api/orders/${order.id}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "abandon" }),
        });
      } catch {
        // The hold expires on its own even if this call never lands.
      }
      if (then) then();
    },
    [order]
  );

  if (loadError) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 sm:px-6 sm:py-20 text-center">
        <h1 className="font-display text-3xl text-cocoa-800">Payment could not start</h1>
        <p className="mt-3 text-sm text-rose-700">{loadError}</p>
        <button
          onClick={() => router.push("/track")}
          className="mt-6 rounded-full bg-cocoa-800 px-6 py-3 text-sm font-semibold text-cream-50"
        >
          Track my order
        </button>
      </div>
    );
  }

  if (!order) return <p className="p-10 text-center">Starting Paystack…</p>;

  const paid = order.payment.status === "paid";

  /* ---------- LIVE mode: real Paystack inline popup ---------- */
  function payLive() {
    if (!window.PaystackPop || !order) return;
    setPayError("");
    setBusy(true);
    const reference = `PSK-${order.id}-${Date.now() % 100000}`;
    const handler = window.PaystackPop.setup({
      key: PAYSTACK_PUBLIC_KEY,
      email: order.customer.email || "orders@fluffynyummystore.com",
      amount: Math.round(order.total * 100), // kobo
      currency: "NGN",
      ref: reference,
      metadata: {
        order_id: order.id,
        customer_name: order.customer.name,
        custom_fields: [
          { display_name: "Order", variable_name: "order_id", value: order.id },
        ],
      },
      callback: (response: { reference: string }) => {
        // The server asks Paystack what happened before changing anything.
        fetch("/api/paystack/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reference: response.reference }),
        })
          .then(async (r) => {
            const d = await r.json();
            if (!r.ok) throw new Error(d.error || "Verification failed");
            clear();
            router.push(`/order/${order.id}`);
          })
          .catch((error) => {
            setPayError(
              `${error.message} — if you were debited, your payment will be confirmed automatically; contact us with reference ${response.reference}.`
            );
            setBusy(false);
          });
      },
      onClose: () => {
        setBusy(false);
      },
    });
    handler.openIframe();
  }

  return (
    <div className="mx-auto max-w-md px-4 py-10 sm:px-6 sm:py-16">
      <div className="rounded-3xl bg-white p-5 shadow-card sm:rounded-[2rem] sm:p-8 ring-1 ring-cream-200">
        <p className="text-center text-xs uppercase tracking-[0.25em] text-[#0ba4db]">
          Paystack checkout
        </p>
        <h1 className="mt-3 text-center font-display text-3xl">Pay {naira(order.total)}</h1>
        <p className="mt-2 break-words text-center text-sm text-stone-500">
          {order.customer.email || order.customer.phone} · {order.id}
        </p>

        {paid ? (
          <div className="mt-6 rounded-2xl bg-emerald-50 p-4 text-center text-sm text-emerald-800">
            This order is already paid.{" "}
            <button onClick={() => router.push(`/order/${order.id}`)} className="font-semibold underline">
              View the order
            </button>
          </div>
        ) : (
          <>
            {remaining.label && (
              <p
                className={`mt-4 rounded-xl px-3 py-2 text-center text-xs font-medium ${
                  remaining.expired
                    ? "bg-amber-50 text-amber-800"
                    : "bg-cream-100 text-cocoa-700"
                }`}
              >
                {remaining.label}
              </p>
            )}

            {remaining.expired && (
              <p className="mt-2 text-center text-xs text-stone-500">
                You can still pay — if the items are still available your order completes
                normally, otherwise our team will contact you.
              </p>
            )}

            {liveMode ? (
              <>
                <p className="mt-6 rounded-2xl bg-cream-100 p-4 text-xs leading-relaxed text-cocoa-700">
                  You&apos;ll pay securely in the Paystack window — card, bank transfer or USSD.
                  Your card details never touch our servers.
                </p>
                {payError && <p className="mt-4 text-sm text-rose-700">{payError}</p>}
                <div className="mt-6 grid gap-2">
                  <button
                    disabled={busy || !scriptReady}
                    onClick={payLive}
                    className="rounded-full bg-[#0ba4db] py-3 text-sm font-semibold text-white disabled:opacity-60"
                  >
                    {busy
                      ? "Waiting for Paystack…"
                      : scriptReady
                        ? "Pay with card / transfer / USSD"
                        : "Loading Paystack…"}
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => abandon(() => router.push("/cart"))}
                    className="rounded-full py-3 text-sm ring-1 ring-stone-200"
                  >
                    Modify cart
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="mt-6 rounded-2xl bg-amber-50 p-4 text-xs leading-relaxed text-amber-900">
                  <strong>Payment is not configured in this environment.</strong> Live Paystack
                  keys are not set, so this order cannot be paid from the website. Your items are
                  held for 30 minutes and then released. Add{" "}
                  <code>PAYSTACK_SECRET_KEY</code> and{" "}
                  <code>NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY</code> to accept payment.
                </p>
                <div className="mt-6 grid gap-2">
                  <button
                    disabled={busy}
                    onClick={() => abandon(() => router.push("/cart"))}
                    className="rounded-full py-3 text-sm ring-1 ring-stone-200"
                  >
                    Back to cart
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
