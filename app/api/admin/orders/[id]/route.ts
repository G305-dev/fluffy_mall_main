import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getOrder } from "@/lib/db";
import { getDb } from "@/lib/mongo";
import {
  cancelOrder,
  confirmRefundAndRestock,
  markReturnReceived,
  resolveLatePaymentReview,
} from "@/lib/orders/lifecycle";
import { canTransition } from "@/lib/orders/transitions";
import { validateCustomerPhone } from "@/lib/customer-phone";
import type { OrderStatus } from "@/lib/types";

/*
 * Staff order actions.
 *
 * Cancelling a paid order no longer moves stock. Stock returns only through
 * `confirm_refund`, after the person has actually refunded the customer, and
 * a shipped order additionally requires the return to be recorded.
 */

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const order = await getOrder(id);
  if (!order) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Send valid JSON." }, { status: 400 });
  }

  const db = await getDb();
  const actor = session.email || session.name || "staff";

  /* Status change --------------------------------------------------- */

  if (body.status) {
    const next = String(body.status) as OrderStatus;

    if (!canTransition(order.status, next)) {
      return NextResponse.json(
        { error: `An order cannot move from ${order.status} to ${next}.` },
        { status: 409 }
      );
    }

    if (next === "cancelled") {
      const result = await cancelOrder(db, order, {
        by: actor,
        note: body.note ? String(body.note) : undefined,
      });

      return NextResponse.json({
        order: await getOrder(order.id),
        cancelled: result.kind,
        note: result.note,
      });
    }

    if (next === "refunded") {
      return NextResponse.json(
        {
          error:
            "Use the refund confirmation so the refund reference is recorded and stock is restored once.",
        },
        { status: 400 }
      );
    }

    if (next === "paid" && order.payment?.status !== "paid") {
      return NextResponse.json(
        {
          error:
            "An order is marked paid by Paystack verification, not by hand. Record the refund or resolve the review instead.",
        },
        { status: 400 }
      );
    }

    await db.collection("orders").updateOne(
      { id: order.id },
      { $set: { status: next, updatedAt: new Date().toISOString() } }
    );

    return NextResponse.json({ order: await getOrder(order.id) });
  }

  /* Explicit actions ------------------------------------------------ */

  const action = String(body.action || "");

  /*
   * Editing an order ---------------------------------------------------
   *
   * Admin only, and refused here rather than only in the menu. The fields are
   * limited to what can change without moving money or stock: the customer's
   * contact and delivery details, plus a note. Quantities, prices and payment
   * are deliberately not editable — a wrong quantity is a cancel or a return,
   * both of which already have rules that put stock back exactly once.
   */
  if (action === "edit") {
    if (!isAdminRole(session.role)) {
      return NextResponse.json(
        { error: "Only an Admin can edit an order." },
        { status: 403 }
      );
    }

    const patch = body.customer && typeof body.customer === "object"
      ? (body.customer as Record<string, unknown>)
      : {};

    const name = typeof patch.name === "string" ? patch.name.trim() : "";
    if (!name) {
      return NextResponse.json({ error: "Customer name is required." }, { status: 400 });
    }
    if (name.length > 100) {
      return NextResponse.json({ error: "Customer name is too long." }, { status: 400 });
    }

    const phoneCheck = validateCustomerPhone(patch.phone);
    if (!phoneCheck.ok) {
      return NextResponse.json({ error: phoneCheck.error }, { status: 400 });
    }

    const email = typeof patch.email === "string" ? patch.email.trim().slice(0, 160) : "";
    if (email && !/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email)) {
      return NextResponse.json({ error: "Customer email is not a valid address." }, { status: 400 });
    }

    /*
     * A delivery order must still have somewhere to go after the edit. A
     * pickup order keeps its address fields empty rather than storing a stale
     * one from before a fulfilment change.
     */
    const address = typeof patch.address === "string" ? patch.address.trim().slice(0, 300) : "";
    const state = typeof patch.state === "string" ? patch.state.trim().slice(0, 40) : "";
    const city = typeof patch.city === "string" ? patch.city.trim().slice(0, 80) : "";
    if (order.fulfilment === "delivery" && !address) {
      return NextResponse.json(
        { error: "This is a delivery order, so it needs a delivery address." },
        { status: 400 }
      );
    }

    const notes = typeof patch.notes === "string" ? patch.notes.trim().slice(0, 500) : "";

    await db.collection("orders").updateOne(
      { id: order.id },
      {
        $set: {
          "customer.name": name,
          "customer.phone": phoneCheck.phone,
          "customer.email": email,
          "customer.address": order.fulfilment === "delivery" ? address : "",
          "customer.state": order.fulfilment === "delivery" ? state : "",
          "customer.city": order.fulfilment === "delivery" ? city : "",
          "customer.notes": notes,
          updatedAt: new Date().toISOString(),
        },
      }
    );

    const fresh = await getOrder(order.id);
    return NextResponse.json({ order: fresh });
  }

  if (action === "cancel") {
    const result = await cancelOrder(db, order, {
      by: actor,
      note: body.note ? String(body.note) : undefined,
    });
    return NextResponse.json({ order: await getOrder(order.id), ...result });
  }

  if (action === "confirm_refund") {
    const refundReference = String(body.refundReference || "").trim();
    const result = await confirmRefundAndRestock(db, order, {
      refundReference,
      by: actor,
      note: body.note ? String(body.note) : undefined,
    });

    if (result.kind === "blocked") {
      return NextResponse.json({ error: result.note }, { status: 409 });
    }

    return NextResponse.json({
      order: await getOrder(order.id),
      restored: result.kind === "restored" ? result.restored : 0,
      skipped: result.kind === "restored" ? result.skipped : 0,
      note: result.note,
    });
  }

  if (action === "mark_return_received") {
    const result = await markReturnReceived(db, order, {
      by: actor,
      note: body.note ? String(body.note) : undefined,
    });
    if (result.kind === "blocked") {
      return NextResponse.json({ error: result.note }, { status: 409 });
    }
    return NextResponse.json({ order: await getOrder(order.id), note: result.note });
  }

  if (action === "resolve_review") {
    const decision = String(body.decision || "");
    if (decision !== "refunded" && decision !== "restocked_and_fulfil") {
      return NextResponse.json(
        { error: "Choose whether the late payment was refunded or restocked and fulfilled." },
        { status: 400 }
      );
    }

    const result = await resolveLatePaymentReview(db, order, {
      decision,
      by: actor,
      note: body.note ? String(body.note) : undefined,
      refundReference: body.refundReference ? String(body.refundReference) : undefined,
    });

    if (result.kind === "blocked") {
      return NextResponse.json({ error: result.note }, { status: 409 });
    }
    return NextResponse.json({ order: await getOrder(order.id), note: result.note });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
