import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getProducts, getSettings } from "@/lib/db";
import { quoteDelivery, zoneFromState } from "@/lib/delivery";
import { COLLECTIONS, getDb } from "@/lib/mongo";
import { placeOrder } from "@/lib/orders/checkout";
import { resolveAvailableOrderItems, StockUnavailableError } from "@/lib/product-availability";
import { validateCustomerPhone } from "@/lib/customer-phone";
import { minorToNaira, sumLinesMinor } from "@/lib/payment-methods";
import type { Fulfilment, Order, OrderItem, PayMethod, Zone } from "@/lib/types";

/*
 * Admin-created order.
 *
 * This exists so a phone or walk-in order that did not come through the website
 * or the POS till can be entered without touching the database by hand.
 *
 * It is a thin wrapper over the same machinery a website checkout uses:
 *  - items are priced from the catalogue with resolveAvailableOrderItems, so a
 *    line cannot be sold at a price the customer typed;
 *  - stock is taken by placeOrder, which writes the hold, the order and the
 *    ledger together — never by setting a quantity directly;
 *  - a repeated submission is recognised by its checkout key, so a double click
 *    or a retry after a timeout cannot create a second order.
 *
 * It deliberately cannot mark an order paid. Payment goes through the same
 * status the website uses (pending for bank/paystack), so money is only ever
 * recorded as received by the existing payment paths.
 */

const ALLOWED_FULFILMENT: Fulfilment[] = ["delivery", "pickup"];
/*
 * Card / POS is accepted here as well as bank and Paystack.
 *
 * The form offers all three, so the route must accept all three. It used to
 * only allow bank and Paystack, which meant a perfectly ordinary walk-in sale
 * paid on the terminal could not be entered: the operator got "Choose a payment
 * method" back while looking at a method they had already chosen.
 *
 * `cash` is absent on purpose and stays absent — the store is cashless, and
 * this route is a place where a method is chosen by hand.
 */
const ALLOWED_METHODS: PayMethod[] = ["bank", "card", "paystack"];
const ALLOWED_STATES = ["Lagos", "Outside Lagos"] as const;

type Input = Record<string, unknown>;

function isRecord(value: unknown): value is Input {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export async function POST(req: NextRequest) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  /*
   * Admin only, checked on the server. The button is hidden for everyone else,
   * but hiding a button is not access control — this is.
   */
  if (!isAdminRole(session.role)) {
    return NextResponse.json(
      { error: "Only an Admin can create an order from this screen." },
      { status: 403 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return NextResponse.json({ error: "Invalid order details." }, { status: 400 });
  }

  /*
   * Idempotency. The browser sends one key per form; resubmitting the same key
   * returns the order that already exists instead of creating a second one.
   */
  const requestKey = text(req.headers.get("idempotency-key"), 80);
  if (!/^[a-zA-Z0-9-]{16,80}$/.test(requestKey)) {
    return NextResponse.json(
      { error: "A valid submission key is required. Reload the form and try again." },
      { status: 400 }
    );
  }

  const customer = isRecord(body.customer) ? body.customer : {};
  const name = text(customer.name, 100);
  if (!name) {
    return NextResponse.json({ error: "Customer name is required." }, { status: 400 });
  }

  const phoneCheck = validateCustomerPhone(customer.phone);
  if (!phoneCheck.ok) {
    return NextResponse.json({ error: phoneCheck.error }, { status: 400 });
  }
  const phone = phoneCheck.phone;

  const email = text(customer.email, 160);
  if (email && !/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email)) {
    return NextResponse.json({ error: "Customer email is not a valid address." }, { status: 400 });
  }

  const fulfilment = (ALLOWED_FULFILMENT as string[]).includes(String(body.fulfilment))
    ? (body.fulfilment as Fulfilment)
    : null;
  if (!fulfilment) {
    return NextResponse.json({ error: "Choose delivery or pickup." }, { status: 400 });
  }

  const method = (ALLOWED_METHODS as string[]).includes(String(body.paymentMethod))
    ? (body.paymentMethod as PayMethod)
    : null;
  if (!method) {
    return NextResponse.json({ error: "Choose a payment method." }, { status: 400 });
  }

  const rawState = text(customer.state, 40);
  const state = (ALLOWED_STATES as readonly string[]).includes(rawState) ? rawState : "";
  if (fulfilment === "delivery" && !state) {
    return NextResponse.json(
      { error: "Choose a delivery state — Lagos or Outside Lagos." },
      { status: 400 }
    );
  }
  const zone: Zone = fulfilment === "delivery" ? zoneFromState(state) : "lagos";
  const address = text(customer.address, 300);
  if (fulfilment === "delivery" && !address) {
    return NextResponse.json({ error: "A delivery address is required." }, { status: 400 });
  }
  if (fulfilment === "delivery" && rawState === "Lagos" && !text(customer.city, 80)) {
    return NextResponse.json({ error: "A delivery city is required for Lagos." }, { status: 400 });
  }

  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
    return NextResponse.json({ error: "Add between 1 and 50 products." }, { status: 400 });
  }

  /*
   * Collapse duplicate lines before pricing. Two rows of the same variant would
   * otherwise reserve stock twice for one physical product.
   */
  const merged = new Map<string, { productId: string; variantId?: string; qty: number }>();
  for (const raw of body.items) {
    if (!isRecord(raw)) {
      return NextResponse.json({ error: "One of the products is invalid." }, { status: 400 });
    }
    const productId = text(raw.productId, 160);
    const variantId = text(raw.variantId, 160);
    const qty = Number(raw.qty);
    if (!productId) {
      return NextResponse.json({ error: "One of the products is missing." }, { status: 400 });
    }
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      return NextResponse.json(
        { error: "Each quantity must be a whole number of at least 1." },
        { status: 400 }
      );
    }
    const key = JSON.stringify([productId, variantId]);
    const existing = merged.get(key);
    const total = (existing?.qty ?? 0) + qty;
    if (!Number.isSafeInteger(total)) {
      return NextResponse.json({ error: "A quantity is too large." }, { status: 400 });
    }
    merged.set(key, { productId, variantId: variantId || undefined, qty: total });
  }
  const lines = Array.from(merged.values());

  const catalog = await getProducts();
  let resolved: OrderItem[];
  try {
    resolved = resolveAvailableOrderItems(lines, catalog);
  } catch (error) {
    if (error instanceof StockUnavailableError) {
      /*
       * The specific message says which product is short, which is what the
       * person filling the form needs to know.
       */
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  }

  /*
   * Priced in integer kobo, then converted once.
   *
   * Multiplying naira prices by quantities and adding the results lets the
   * fractions drift: 7 × ₦10.68 + 3 × ₦0.08 comes out as 74.99999999999999
   * rather than 75. That is invisible until something rounds it — a 10% pickup
   * discount on that order is ₦8, but the drifted figure rounds down to ₦7.
   * Counting in the smallest unit makes the total exact by construction.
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
    city: text(customer.city, 80),
  });
  const total = Math.max(0, quote.total);

  const db = await getDb();
  const now = new Date();
  const nowIso = now.toISOString();

  const placed = await placeOrder(db, {
    checkoutKey: `admin-${requestKey}`,
    /*
     * There is no customer login behind an order typed here, so the operator's
     * own address names the checkout attempt. This keeps the attempt record
     * auditable without inventing a customer account for someone who has none.
     */
    email: email || session.email || "admin-order@local",
    lines,
    now,
    buildOrder: (orderId) => {
      const order: Order = {
        id: orderId,
        createdAt: nowIso,
        updatedAt: nowIso,
        /*
         * An order typed in here is its own source. It is not a POS sale: the
         * till is a different flow with its own payment confirmation, and
         * using the POS channel would have reported these orders as counter takings
         * in the POS summary and the "Store sales" filter.
         */
        channel: "admin",
        source: {
          kind: "admin",
          by: session.email || session.name || "admin",
          at: nowIso,
        },
        customer: {
          name,
          phone,
          email,
          address: fulfilment === "delivery" ? address : "",
          state: fulfilment === "delivery" ? state : "",
          city: fulfilment === "delivery" && zone === "lagos" ? text(customer.city, 80) : "",
          notes: text(customer.notes, 500),
        },
        items: resolved.map((item, index) => ({ ...item, unitPrice: minorToNaira(priced.unitPricesMinor[index]) })),
        fulfilment,
        zone,
        subtotal,
        discount: 0,
        discountPercent: 0,
        deliveryFee: quote.deliveryFee,
        pickupDiscount: quote.pickupDiscount,
        total,
        /*
         * Every admin order starts unpaid, exactly like a website order. The
         * existing payment and review paths are the only things that may move
         * this forward.
         */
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

  /*
   * The hold was taken by placeOrder, which writes its ledger entry as
   * "website_order". Relabel that entry for this order so the inventory history
   * does not report an admin-entered order as a website sale.
   *
   * Only the label moves: the quantity, before/after and claim key written by
   * the reservation are left exactly as they are, so the stock math and the
   * crash-recovery markers are untouched. If this update fails the order still
   * exists and is correct — the history merely keeps the generic label, which is
   * why the result is not allowed to change the response.
   */
  if (placed.ok) {
    await db
      .collection(COLLECTIONS.MOVEMENTS)
      .updateMany(
        { reference: placed.order.id, source: "website_order" },
        { $set: { source: "admin_order", reason: `Held for admin-entered order ${placed.order.id}` } }
      )
      .catch(() => undefined);
  }

  if (!placed.ok) {
    const message =
      placed.kind === "key_reused"
        ? "This submission was already used for a different order. Reload the form and try again."
        : placed.message;
    return NextResponse.json(
      { error: message, ...(placed.productId ? { productId: placed.productId } : {}) },
      { status: placed.kind === "in_progress" ? 409 : 409 }
    );
  }

  return NextResponse.json(
    {
      order: {
        id: placed.order.id,
        total: placed.order.total,
        status: placed.order.status,
      },
      replayed: placed.replayed,
    },
    { status: placed.replayed ? 200 : 201 }
  );
}
