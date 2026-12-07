import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { makeOrderId } from "@/lib/db";
import { COLLECTIONS, getDb, getMongoClient } from "@/lib/mongo";
import { recordMovement } from "@/lib/stock-movements";
import { validateCustomerPhone } from "@/lib/customer-phone";
import { resolveAvailableOrderItems, StockUnavailableError } from "@/lib/product-availability";
import { notClaimedFilter, touchInc, touchOn } from "@/lib/inventory/product-touch";
import {
  INSTORE_PAYMENT_METHODS,
  compareManualPaymentMinor,
  isInstorePaymentMethod,
  minorToNaira,
  nairaToMinor,
  priceToMinor,
  minorToDecimal,
  sumLinesMinor,
  validatePaymentReference,
} from "@/lib/payment-methods";
import type { Order, Product } from "@/lib/types";

type PosSelection = {
  productId: string;
  variantId?: string;
  qty: number;
  expectedUnitPrice?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/*
 * Raised when the money the cashier confirmed does not equal the total the
 * server calculated. Its own class so the catch block can answer with a 409
 * and a sentence about the money rather than a generic failure.
 */
class AmountMismatchError extends Error {}

export async function POST(req: NextRequest) {
  /*
   * The cashier is identified here rather than trusted from the body: a sale
   * records who confirmed the money, and a client must not be able to nominate
   * someone else for that.
   */
  const staffSession = await getAdminSession();
  if (!staffSession) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const staffId = staffSession.staffId || staffSession.email || staffSession.name || "unknown";

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return NextResponse.json({ error: "Invalid sale details." }, { status: 400 });
  }

  /*
   * Goods only leave the shop once the money is settled.
   *
   * The store is cashless: a sale is paid by bank transfer or by card on the
   * POS terminal, and nothing else. An unsupported method — cash, credit, a
   * typo, or an attempt to post straight to "paid" — is refused here, before a
   * transaction opens and before any stock can move. Refusing only in the form
   * would leave the API open, and the API is what protects the books.
   *
   * A request that names no method is refused. There is deliberately no
   * default: a missing method means the caller did not say how the money
   * arrived, and guessing "bank transfer" would record a payment nobody
   * declared. The website flow is unaffected — it does not use this route.
   */
  if (body.paymentMethod === undefined || body.paymentMethod === null || body.paymentMethod === "") {
    return NextResponse.json(
      {
        error:
          "Say how the customer paid — bank transfer or card on the POS terminal. The store is cashless.",
        acceptedMethods: INSTORE_PAYMENT_METHODS,
      },
      { status: 400 }
    );
  }
  const methodRaw = body.paymentMethod;
  if (!isInstorePaymentMethod(methodRaw)) {
    const requested = typeof methodRaw === "string" ? `"${methodRaw.trim().slice(0, 24)}"` : "that method";
    return NextResponse.json(
      {
        error:
          `The store is cashless. Pay by bank transfer or card on the POS terminal — ${requested} is not accepted.`,
        acceptedMethods: INSTORE_PAYMENT_METHODS,
      },
      { status: 400 }
    );
  }
  const paymentMethod = methodRaw;

  if (body.confirmedReceived !== true) {
    return NextResponse.json(
      {
        error: paymentMethod === "card"
          ? "Confirm that the card terminal approved the full amount before completing the sale."
          : "Confirm that the bank transfer has been received before completing the sale.",
      },
      { status: 400 }
    );
  }

  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
    return NextResponse.json({ error: "Add between 1 and 50 items to the sale." }, { status: 400 });
  }

  const selections = new Map<string, PosSelection>();
  for (const rawItem of body.items) {
    if (!isRecord(rawItem)) {
      return NextResponse.json({ error: "A sale item is invalid." }, { status: 400 });
    }
    const productId = typeof rawItem.productId === "string" ? rawItem.productId.trim() : "";
    const variantId = typeof rawItem.variantId === "string" ? rawItem.variantId.trim() : "";
    const qty = Number(rawItem.qty);
    const expectedUnitPrice = rawItem.expectedUnitPrice === undefined ? undefined : priceToMinor(rawItem.expectedUnitPrice);
    if (expectedUnitPrice === null) return NextResponse.json({ error: "Invalid saved product price." }, { status: 400 });
    if (!productId || productId.length > 160 || !Number.isSafeInteger(qty) || qty <= 0) {
      return NextResponse.json({ error: "A sale item has an invalid product or quantity." }, { status: 400 });
    }

    const key = JSON.stringify([productId, variantId]);
    const existing = selections.get(key);
    if (existing && existing.expectedUnitPrice !== expectedUnitPrice) return NextResponse.json({ error: "Conflicting saved product prices." }, { status: 400 });
    const totalQty = (existing?.qty ?? 0) + qty;
    if (!Number.isSafeInteger(totalQty)) {
      return NextResponse.json({ error: "A sale quantity is too large." }, { status: 400 });
    }
    selections.set(key, { productId, variantId: variantId || undefined, qty: totalQty, expectedUnitPrice });
  }

  const customerName = typeof body.customerName === "string" ? body.customerName.trim() : "";

  /*
   * A transaction reference is mandatory for both methods.
   *
   * It is the only thing that ties a till sale to the money that actually
   * arrived — the transfer narration the customer's bank sent, or the approval
   * code the card terminal printed. Without it a sale cannot be reconciled
   * against a bank statement, and "we took a payment" is an assertion nobody
   * can check. This is enforced here, not in the form.
   */
  if (typeof body.paymentReference !== "string" || !body.paymentReference.trim()) {
    return NextResponse.json(
      {
        error:
          paymentMethod === "card"
            ? "Enter the transaction reference the card terminal printed."
            : "Enter the bank transfer reference.",
      },
      { status: 400 }
    );
  }
  let paymentReference = body.paymentReference.trim();
  if (customerName.length > 100 || paymentReference.length > 120) {
    return NextResponse.json({ error: "Customer details or payment reference are too long." }, { status: 400 });
  }

  /*
   * A reference must look like one, not like a placeholder. Two characters is
   * enough to type accidentally; six is not.
   */
  const referenceCheck = validatePaymentReference(paymentReference);
  if (!referenceCheck.ok) {
    return NextResponse.json({ error: referenceCheck.error }, { status: 400 });
  }

  /*
   * What the cashier says was taken. It is checked against the server's own
   * total inside the transaction — see the integer comparison below. Refusing
   * a missing value here just saves a round trip; the authoritative check is
   * the one that runs against the catalogue.
   */
  paymentReference = referenceCheck.reference;
  const receivedMinor = nairaToMinor(body.amountReceived);
  if (receivedMinor === null) return NextResponse.json({ error: "Enter an amount with at most two decimal places." }, { status: 400 });
  const confirmedAmount = minorToDecimal(receivedMinor);

  /*
   * The phone number is required and validated here, not only in the form.
   * A sale is the shop's only record of who bought the goods, so a missing or
   * unusable number is refused before any stock moves.
   */
  const phoneCheck = validateCustomerPhone(body.customerPhone);
  if (!phoneCheck.ok) {
    return NextResponse.json({ error: phoneCheck.error }, { status: 400 });
  }
  const customerPhone = phoneCheck.phone;

  const requestKey = req.headers.get("idempotency-key")?.trim() || "";
  if (!/^[a-f0-9-]{36}$/i.test(requestKey)) {
    return NextResponse.json({ error: "A valid sale idempotency key is required." }, { status: 400 });
  }
  const normalizedItems = Array.from(selections.values()).sort((a, b) =>
    JSON.stringify([a.productId, a.variantId || ""]).localeCompare(JSON.stringify([b.productId, b.variantId || ""]))
  );
  /*
   * Everything that defines the sale is in the fingerprint, including the
   * amount the cashier confirmed. Without the amount, replaying the same key
   * with a corrected total would be treated as the same sale and return the
   * first result — the cashier would see "success" for a sale that was never
   * recorded at the new figure.
   */
  const fingerprint = createHash("sha256").update(JSON.stringify({
    items: normalizedItems,
    customerName,
    customerPhone,
    paymentMethod,
    paymentReference,
    amountReceived: confirmedAmount,
    confirmedReceived: true,
  })).digest("hex");

  const client = await getMongoClient();
  const db = await getDb();
  const session = client.startSession();
  const orderId = makeOrderId();
  let createdOrder: Order | undefined;
  let replayed = false;
  const requests = db.collection<{ _id: string; fingerprint: string; order?: Order }>("pos_idempotency");

  try {
    await session.withTransaction(async () => {
      const previous = await requests.findOne({ _id: requestKey }, { session });
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("IDEMPOTENCY_MISMATCH");
        if (!previous.order) throw new Error("IDEMPOTENCY_PENDING");
        createdOrder = previous.order;
        replayed = true;
        return;
      }
      // The unique MongoDB _id protects concurrent submissions without a migration.
      await requests.insertOne({ _id: requestKey, fingerprint }, { session });
      const productCollection = db.collection(COLLECTIONS.PRODUCTS);
      const productDocs = await productCollection
        .find(
          { id: { $in: Array.from(new Set(Array.from(selections.values(), (item) => item.productId))) } },
          { session }
        )
        .toArray();
      const products = productDocs.map((document) => {
        const { _id, sortOrder, key, ...product } = document;
        return product as Product;
      });
      const requestedItems = Array.from(selections.values());
      const items = resolveAvailableOrderItems(requestedItems, products);
      for (let index = 0; index < requestedItems.length; index++) {
        const requested = requestedItems[index];
        if (requested.expectedUnitPrice !== undefined && requested.expectedUnitPrice !== priceToMinor(items[index].unitPrice)) {
          throw new StockUnavailableError(`The saved price for ${items[index].name} has changed. Keep this sale for Admin review before syncing.`);
        }
      }

      /*
       * Read the quantities before the sale so the audit record can state the
       * before and after figures. The read and the conditional update are both
       * inside the transaction, so nothing can slip between them.
       */
      const beforeQuantities = new Map<string, number>();
      for (const requested of requestedItems) {
        const snapshot = products.find((product) => product.id === requested.productId);
        if (!snapshot) continue;
        const key = JSON.stringify([requested.productId, requested.variantId || ""]);
        if (requested.variantId) {
          const variant = (snapshot.variants || []).find(
            (entry: { id: string; stock: number }) => entry.id === requested.variantId
          );
          beforeQuantities.set(key, Number(variant?.stock ?? 0));
        } else {
          beforeQuantities.set(key, Number(snapshot.stock ?? 0));
        }
      }

      for (let index = 0; index < requestedItems.length; index += 1) {
        const requested = requestedItems[index];
        /*
         * A product claimed by an import rollback is being removed. Selling it
         * would leave the POS receipt referencing a deleted product, so the
         * claim is part of the filter and the write cannot land.
         */
        const query = requested.variantId
          ? {
              id: requested.productId,
              variants: {
                $elemMatch: { id: requested.variantId, stock: { $gte: requested.qty } },
              },
              ...notClaimedFilter(),
            }
          : {
              id: requested.productId,
              stock: { $gte: requested.qty },
              ...notClaimedFilter(),
            };
        /*
         * The revision bump rides in the same update, so the sale and its
         * "this product changed" evidence are atomic.
         */
        const update = requested.variantId
          ? {
              $inc: { "variants.$.stock": -requested.qty, ...touchInc() },
              $set: touchOn("pos_sale"),
            }
          : {
              $inc: { stock: -requested.qty, ...touchInc() },
              $set: touchOn("pos_sale"),
            };
        const result = await productCollection.updateOne(query, update, {
          session,
        });

        if (result.modifiedCount !== 1) {
          const item = items[index];
          throw new StockUnavailableError(
            `Stock for ${item.name}${item.variantName ? ` — ${item.variantName}` : ""} changed. Refresh the POS and try again.`
          );
        }
      }

      const now = new Date().toISOString();
      /*
       * Priced in integer kobo, then converted once. Adding naira prices
       * together lets the fractions drift, and a drifted total rounds wrongly
       * when a discount or a threshold is applied to it.
       */
      const priced = sumLinesMinor(
        items.map((item) => ({ unitPrice: item.unitPrice, qty: item.qty }))
      );
      if (!priced.ok) {
        throw new AmountMismatchError(priced.error);
      }
      const subtotal = minorToNaira(priced.subtotalMinor);

      /*
       * The amount confirmed must equal what the server just calculated from
       * the catalogue — not what the till had on screen a moment ago, and never
       * a figure taken on trust from the request body.
       *
       * This is checked here, inside the transaction, because it is the last
       * moment before stock is committed: a price that changed while the
       * cashier was at the terminal would otherwise let a sale settle at the
       * old total. A mismatch rolls the whole sale back.
       */
      /*
       * Parsed into integer kobo and compared there. A malformed amount, an
       * underpayment and an overpayment are all refused. The authoritative
       * value stays in integer kobo; no conversion back from naira is needed.
       */
      const expectedMinor = priced.subtotalMinor;
      const amountCheck = compareManualPaymentMinor(nairaToMinor(confirmedAmount), expectedMinor, {
        label: "amount received",
      });
      if (!amountCheck.ok) {
        throw new AmountMismatchError(amountCheck.error);
      }

      /*
       * Reuse the name already on file for this number rather than creating a
       * second, differently-spelled record for the same customer. The number is
       * matched in its stored form, so 0801..., 801... and +234801... all find
       * the same history.
       *
       * The orders collection is the customer record for a walk-in sale: there
       * is no separate POS contact book, and inventing one would mean two
       * places to keep in step. The newest previous order wins.
       */
      const priorOrder = await db
        .collection<Order>(COLLECTIONS.ORDERS)
        .findOne(
          { "customer.phone": customerPhone },
          { session, sort: { createdAt: -1 }, projection: { customer: 1 } }
        )
        .catch(() => null);
      const previousName = priorOrder?.customer?.name?.trim() || "";

      const order: Order = {
        id: orderId,
        createdAt: now,
        updatedAt: now,
        channel: "pos",
        customer: {
          /*
           * A typed name always wins — staff may be correcting it. Otherwise
           * fall back to the name on this number's last order, then to the
           * walk-in placeholder.
           */
          name: customerName || previousName || "Walk-in customer",
          phone: customerPhone,
          email: "",
          address: "",
          state: "Lagos",
        },
        items: items.map((item, index) => ({ ...item, unitPrice: minorToNaira(priced.unitPricesMinor[index]) })),
        fulfilment: "pickup",
        zone: "lagos",
        subtotal,
        deliveryFee: 0,
        pickupDiscount: 0,
        total: subtotal,
        status: "completed",
        payment: {
          /*
           * The method the cashier chose at the till. Both accepted methods are
           * settled at the counter, so this records what was actually taken
           * rather than filing every sale as a transfer. A staff confirmation
           * block records that a person, not a processor, vouched for it.
           */
          method: paymentMethod,
          status: "paid",
          amount: subtotal,
          reference: paymentReference || orderId,
          paidAt: now,
          confirmation: {
            by: staffId,
            at: now,
            method: paymentMethod,
            /*
             * The external reference is mandatory on this route, so it is
             * always the real one rather than an order-id fallback. The amount
             * is recorded in both units so nothing downstream has to divide.
             */
            amountReceived: subtotal,
            amountReceivedMinor: expectedMinor,
            reference: paymentReference,
          },
        },
      };

      await db.collection(COLLECTIONS.ORDERS).insertOne(order, { session });

      /*
       * One movement per line, written in the same transaction as the sale so
       * the history cannot disagree with the stock.
       */
      for (const item of items) {
        const key = JSON.stringify([item.productId, item.variantId || ""]);
        const before = beforeQuantities.get(key);
        if (before === undefined) continue;
        await recordMovement(
          db,
          {
            productId: item.productId,
            variantId: item.variantId,
            before,
            after: before - item.qty,
            delta: -item.qty,
            reason: `POS sale ${orderId}`,
            source: "pos_sale",
            reference: orderId,
            actor: "staff",
            claimKey: `pos:${orderId}:${item.productId}:${item.variantId || "default"}`,
          },
          session
        );
      }

      await requests.updateOne({ _id: requestKey }, { $set: { order } }, { session });
      createdOrder = order;
    });
  } catch (error) {
    if (error instanceof Error && error.message === "IDEMPOTENCY_MISMATCH") {
      return NextResponse.json({ error: "This sale key was already used for different details. Check the previous sale before proceeding." }, { status: 409 });
    }
    if (error && typeof error === "object" && "code" in error && error.code === 11000) {
      const previous = await requests.findOne({ _id: requestKey });
      if (previous?.fingerprint === fingerprint && previous.order) {
        return NextResponse.json({ order: previous.order, replayed: true }, { status: 200 });
      }
      if (previous && previous.fingerprint !== fingerprint) {
        return NextResponse.json({ error: "This sale key was already used for different details." }, { status: 409 });
      }
      return NextResponse.json({ error: "The sale may still be processing. Retry the same sale." }, { status: 409 });
    }
    if (error instanceof StockUnavailableError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof AmountMismatchError) {
      /* Nothing was committed: the transaction rolled back. */
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    throw error;
  } finally {
    await session.endSession();
  }

  if (!createdOrder) {
    throw new Error("POS sale transaction completed without creating an order.");
  }

  return NextResponse.json({ order: createdOrder, replayed }, { status: replayed ? 200 : 201 });
}
