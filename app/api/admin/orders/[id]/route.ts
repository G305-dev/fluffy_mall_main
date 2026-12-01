import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { getOrder } from "@/lib/db";
import { getDb } from "@/lib/mongo";
import {
  cancelOrder,
  confirmRefundAndRestock,
  markReturnReceived,
  resolveLatePaymentReview,
} from "@/lib/orders/lifecycle";
import { canTransition } from "@/lib/orders/transitions";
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
