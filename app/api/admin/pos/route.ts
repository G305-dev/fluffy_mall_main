import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { isStaffAuthed } from "@/lib/auth";
import { makeOrderId } from "@/lib/db";
import { COLLECTIONS, getDb, getMongoClient } from "@/lib/mongo";
import { recordMovement } from "@/lib/stock-movements";
import { validateCustomerPhone } from "@/lib/customer-phone";
import { resolveAvailableOrderItems, StockUnavailableError } from "@/lib/product-availability";
import { notClaimedFilter, touchInc, touchOn } from "@/lib/inventory/product-touch";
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

export async function POST(req: NextRequest) {
  if (!await isStaffAuthed()) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return NextResponse.json({ error: "Invalid sale details." }, { status: 400 });
  }

  const paymentMethod = body.paymentMethod === "cash" ? "cash" : body.paymentMethod === "bank" || body.paymentMethod === undefined ? "bank" : "";
  if (!paymentMethod) {
    return NextResponse.json({ error: "Choose cash or bank transfer for a POS sale." }, { status: 400 });
  }

  if (body.confirmedReceived !== true) {
    return NextResponse.json(
      { error: paymentMethod === "cash" ? "Confirm that the customer paid cash before completing the sale." : "Confirm that the bank transfer has been received before completing the sale." },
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
    const expectedUnitPrice = rawItem.expectedUnitPrice === undefined ? undefined : Number(rawItem.expectedUnitPrice);
    if (!productId || productId.length > 160 || !Number.isSafeInteger(qty) || qty <= 0) {
      return NextResponse.json({ error: "A sale item has an invalid product or quantity." }, { status: 400 });
    }
    if (expectedUnitPrice !== undefined && (!Number.isFinite(expectedUnitPrice) || expectedUnitPrice < 0)) {
      return NextResponse.json({ error: "A sale item has an invalid expected price." }, { status: 400 });
    }

    const key = JSON.stringify([productId, variantId]);
    const existing = selections.get(key);
    if (existing && existing.expectedUnitPrice !== expectedUnitPrice) {
      return NextResponse.json({ error: "The same product has conflicting prices in this sale." }, { status: 400 });
    }
    const totalQty = (existing?.qty ?? 0) + qty;
    if (!Number.isSafeInteger(totalQty)) {
      return NextResponse.json({ error: "A sale quantity is too large." }, { status: 400 });
    }
    selections.set(key, { productId, variantId: variantId || undefined, qty: totalQty, expectedUnitPrice });
  }

  const customerName = typeof body.customerName === "string" ? body.customerName.trim() : "";
  const paymentReference = typeof body.paymentReference === "string" ? body.paymentReference.trim() : "";
  if (customerName.length > 100 || paymentReference.length > 120) {
    return NextResponse.json({ error: "Customer details or payment reference are too long." }, { status: 400 });
  }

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
  const fingerprint = createHash("sha256").update(JSON.stringify({
    items: normalizedItems, customerName, customerPhone, paymentReference, paymentMethod, confirmedReceived: true,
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
      for (let index = 0; index < requestedItems.length; index += 1) {
        const requested = requestedItems[index];
        if (requested.expectedUnitPrice !== undefined && requested.expectedUnitPrice !== items[index].unitPrice) {
          const label = `${items[index].name}${items[index].variantName ? ` — ${items[index].variantName}` : ""}`;
          throw new StockUnavailableError(`The saved price for ${label} changed from ${requested.expectedUnitPrice} to ${items[index].unitPrice}. Keep this sale for Admin review before syncing.`);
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
      const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.qty, 0);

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
        items,
        fulfilment: "pickup",
        zone: "lagos",
        subtotal,
        deliveryFee: 0,
        pickupDiscount: 0,
        total: subtotal,
        status: "completed",
        payment: {
          method: paymentMethod,
          status: "paid",
          amount: subtotal,
          reference: paymentReference || orderId,
          paidAt: now,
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
    throw error;
  } finally {
    await session.endSession();
  }

  if (!createdOrder) {
    throw new Error("POS sale transaction completed without creating an order.");
  }

  return NextResponse.json({ order: createdOrder, replayed }, { status: replayed ? 200 : 201 });
}
