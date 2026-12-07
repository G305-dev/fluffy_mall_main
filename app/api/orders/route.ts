import { NextRequest, NextResponse } from "next/server";
import { getProducts, getSettings } from "@/lib/db";
import { minorToNaira, sumLinesMinor } from "@/lib/payment-methods";
import {
  DELIVERY_CITIES,
  quoteDelivery,
  zoneFromState,
} from "@/lib/delivery";
import {
  CartItem,
  Order,
  OrderItem,
  PayMethod,
} from "@/lib/types";
import {
  CUSTOMER_COOKIE,
  claimNewCustomerDiscount,
  findCustomerAccount,
  readCustomerSession,
} from "@/lib/customer-auth";
import {
  NEW_CUSTOMER_DISCOUNT_PERCENT,
  roundMoney,
} from "@/lib/promotions";
import { resolveAvailableOrderItems, StockUnavailableError } from "@/lib/product-availability";
import { getDb, getMongoClient } from "@/lib/mongo";
import { RESERVATION_TTL_MS } from "@/lib/reservations/policy";
import { placeOrder } from "@/lib/orders/checkout";
import { newCheckoutKey } from "@/lib/orders/checkout-attempt";

const ALLOWED_DELIVERY_STATES = [
  "Lagos",
  "Outside Lagos",
] as const;

export async function POST(
  req: NextRequest
) {
  const session = readCustomerSession(
    req.cookies.get(CUSTOMER_COOKIE)?.value
  );

  if (!session) {
    return NextResponse.json(
      {
        error:
          "You must sign in before placing an order.",
      },
      { status: 401 }
    );
  }

  const account = await findCustomerAccount(
    session.email
  );

  if (!account) {
    return NextResponse.json(
      {
        error:
          "Your customer account could not be found.",
      },
      { status: 401 }
    );
  }

  const body = await req.json();

  const items = Array.isArray(body?.items) ? body.items as CartItem[] : [];

  const fulfilment =
    body.fulfilment === "pickup"
      ? "pickup"
      : "delivery";

  /*
   * Paystack is the only checkout provider.
   */
  const method: PayMethod = "paystack";

  const customer =
    body.customer &&
    typeof body.customer === "object"
      ? body.customer
      : {};

  if (!items.length) {
    return NextResponse.json(
      { error: "Cart is empty" },
      { status: 400 }
    );
  }

  if (!customer.name || !customer.phone) {
    return NextResponse.json(
      {
        error:
          "Name and phone are required",
      },
      { status: 400 }
    );
  }

  const requestedState = String(
    customer.state || "Lagos"
  ).trim();

  if (
    fulfilment === "delivery" &&
    !ALLOWED_DELIVERY_STATES.includes(
      requestedState as
        (typeof ALLOWED_DELIVERY_STATES)[number]
    )
  ) {
    return NextResponse.json(
      {
        error:
          "Please select Lagos or Outside Lagos.",
      },
      { status: 400 }
    );
  }

  /*
   * Pickup does not use a delivery area.
   */
  const state =
    fulfilment === "pickup"
      ? "Lagos"
      : requestedState;

  const zone = zoneFromState(state);

  const city =
    fulfilment === "delivery" &&
    zone === "lagos"
      ? String(customer.city || "").trim()
      : "";

  if (
    fulfilment === "delivery" &&
    zone === "lagos" &&
    !DELIVERY_CITIES.some(
      (deliveryCity) => deliveryCity === city
    )
  ) {
    return NextResponse.json(
      {
        error:
          "Please select a valid Lagos delivery city.",
      },
      { status: 400 }
    );
  }

  if (
    fulfilment === "delivery" &&
    !String(customer.address || "").trim()
  ) {
    return NextResponse.json(
      {
        error:
          "Please add your delivery address.",
      },
      { status: 400 }
    );
  }

  const catalog = await getProducts();
  let resolved: OrderItem[];
  try {
    resolved = resolveAvailableOrderItems(items, catalog);
  } catch (error) {
    if (error instanceof StockUnavailableError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }

  /*
   * Priced in integer kobo and converted once — see the note in the admin order
   * route. Adding naira prices lets fractions drift, and the drift only shows
   * up when something rounds the total.
   */
  const priced = sumLinesMinor(
    resolved.map((item) => ({ unitPrice: item.unitPrice, qty: item.qty }))
  );
  if (!priced.ok) {
    return NextResponse.json({ error: priced.error }, { status: 400 });
  }
  const subtotal = minorToNaira(priced.subtotalMinor);

  const settings = await getSettings();

  const quote = quoteDelivery({
    settings,
    fulfilment,
    zone,
    subtotal,
    city,
  });

  /*
   * Prepare the discount from the account snapshot. The one-time claim is
   * made only after the order and stock reservation have succeeded.
   */
  const discountCandidate = account.newCustomerOfferEligible && !account.newCustomerDiscountUsedAt
    ? roundMoney(
        subtotal *
          (NEW_CUSTOMER_DISCOUNT_PERCENT / 100)
      )
    : 0;

  const total = roundMoney(
    Math.max(0, quote.total - discountCandidate)
  );

  /*
   * A stable key for this checkout attempt.
   *
   * The browser sends one per checkout, so a network retry of the same
   * request reuses it and the server returns the same order and hold instead
   * of creating a second one. A deliberate new checkout sends a new key.
   * When the client cannot send one we generate it, which preserves the old
   * behaviour for anything still calling this endpoint directly.
   */
  const checkoutKey =
    typeof body?.checkoutKey === "string" && body.checkoutKey.trim()
      ? body.checkoutKey.trim()
      : newCheckoutKey();

  const now = new Date();
  const nowIso = now.toISOString();

  const lines = resolved.map((item) => ({
    productId: item.productId,
    variantId: item.variantId,
    qty: item.qty,
  }));

  const db = await getDb();
  const client = await getMongoClient().catch(() => undefined);

  const placed = await placeOrder(db, {
    checkoutKey,
    email: session.email,
    lines,
    client: client ?? undefined,
    now,
    buildOrder: (orderId) => {
      const order: Order = {
        id: orderId,
        createdAt: nowIso,
        updatedAt: nowIso,

        customer: {
          name: String(customer.name).trim(),
          phone: String(customer.phone).trim(),

          /*
           * Always use the authenticated account email.
           */
          email: session.email,

          address: String(customer.address || "").trim(),

          state,

          city:
            fulfilment === "delivery" && zone === "lagos" ? city : "",

          notes: String(customer.notes || "").trim(),
        },

        items: resolved.map((item, index) => ({ ...item, unitPrice: minorToNaira(priced.unitPricesMinor[index]) })),
        fulfilment,
        zone,
        subtotal,
        discount: discountCandidate,
        discountPercent: discountCandidate > 0 ? NEW_CUSTOMER_DISCOUNT_PERCENT : 0,
        deliveryFee: quote.deliveryFee,
        pickupDiscount: quote.pickupDiscount,
        total,
        status: "pending_payment",

        payment: {
          method,
          status: "pending",
          amount: total,
          reference: orderId,
        },
      };
      return Promise.resolve(order);
    },
  });

  if (!placed.ok) {
    /*
     * Every failure here is a conflict the customer must resolve by
     * adjusting the basket or starting a fresh checkout. None of them
     * leaves stock held.
     */
    const status = 409;
    return NextResponse.json(
      {
        error: placed.message,
        ...(placed.productId ? { productId: placed.productId } : {}),
        kind: placed.kind,
        checkoutKey,
      },
      { status }
    );
  }

  let order = placed.order;
  if ((order.discount || 0) > 0) {
    // Keying the claim to the order keeps a retry safe if the process stopped
    // after reserving stock but before recording the discount claim.
    const discountClaimed = await claimNewCustomerDiscount(session.email, order.id);

    // Another checkout may have claimed the one-time offer first. Correct
    // this order before the customer can start payment.
    if (!discountClaimed) {
      const fullTotal = roundMoney(quote.total);
      const updated = await db.collection("orders").updateOne(
        { id: order.id, status: "pending_payment", "payment.status": "pending" },
        {
          $set: {
            discount: 0,
            discountPercent: 0,
            total: fullTotal,
            "payment.amount": fullTotal,
            updatedAt: new Date().toISOString(),
          },
        }
      );
      if (updated.modifiedCount !== 1) {
        return NextResponse.json(
          { error: "Could not finalize the checkout total. Please retry checkout." },
          { status: 503 }
        );
      }
      order = {
        ...order,
        discount: 0,
        discountPercent: 0,
        total: fullTotal,
        payment: { ...order.payment, amount: fullTotal },
      };
    }
  }

  return NextResponse.json({
    order: {
      ...order,
      reservationExpiresAt: placed.reservationExpiresAt.toISOString(),
      holdMinutes: Math.round(RESERVATION_TTL_MS / 60000),
    },
    checkoutKey,
    replayed: placed.replayed,
    mode: placed.mode,
  });
}
