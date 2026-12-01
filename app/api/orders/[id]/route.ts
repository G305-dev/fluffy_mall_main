import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { getOrder } from "@/lib/db";
import {
  CUSTOMER_COOKIE,
  readCustomerSession,
} from "@/lib/customer-auth";
import { abandonCheckout } from "@/lib/orders/lifecycle";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const order = await getOrder(id);

  if (!order) {
    return NextResponse.json(
      { error: "Not found" },
      { status: 404 }
    );
  }

  const session = readCustomerSession(
    req.cookies.get(CUSTOMER_COOKIE)?.value
  );

  if (!session) {
    return NextResponse.json(
      {
        error: "You must sign in to view this order.",
      },
      { status: 401 }
    );
  }

  if (
    (order.customer.email || "").toLowerCase() !==
    session.email.toLowerCase()
  ) {
    return NextResponse.json(
      {
        error: "You can only view your own orders.",
      },
      { status: 403 }
    );
  }

  return NextResponse.json({ order });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const order = await getOrder(id);

  if (!order) {
    return NextResponse.json(
      { error: "Not found" },
      { status: 404 }
    );
  }

  const session = readCustomerSession(
    req.cookies.get(CUSTOMER_COOKIE)?.value
  );

  if (!session) {
    return NextResponse.json(
      {
        error: "You must sign in to update this order.",
      },
      { status: 401 }
    );
  }

  if (
    (order.customer.email || "").toLowerCase() !==
    session.email.toLowerCase()
  ) {
    return NextResponse.json(
      {
        error: "You can only update your own orders.",
      },
      { status: 403 }
    );
  }

  const body = await req.json();
  const action = body.action as string;

  /*
   * A customer may abandon their own unpaid checkout so the held units go
   * back on sale immediately.
   *
   * Deliberately absent: any action that marks an order paid. Payment status
   * is set only by the Paystack verification route or the signed webhook,
   * both of which settle stock first. The previous "paystack_success" action
   * let a browser mark any of its own orders as paid without a payment.
   */
  if (action === "abandon") {
    if (order.payment.status === "paid") {
      return NextResponse.json(
        { error: "This order is already paid. Contact the store to cancel it." },
        { status: 400 }
      );
    }

    const db = await getDb();
    const result = await abandonCheckout(db, order);

    return NextResponse.json({
      order: await getOrder(order.id),
      note: result.note,
    });
  }

  return NextResponse.json(
    { error: "Unknown action" },
    { status: 400 }
  );
}
