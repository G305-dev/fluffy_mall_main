import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getOrder } from "@/lib/db";
import { getDb } from "@/lib/mongo";
import { confirmManualBankTransfer } from "@/lib/payments/manual-bank";

export const dynamic = "force-dynamic";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getAdminSession();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!isAdminRole(session.role)) {
    return NextResponse.json({ error: "Only an Admin can confirm a bank transfer." }, { status: 403 });
  }

  const { id } = await params;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Send valid JSON." }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Invalid confirmation details." }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  if (input.confirmedReceived !== true) {
    return NextResponse.json(
      { error: "Confirm that the transfer appears in the business bank account before continuing." },
      { status: 400 }
    );
  }

  const reference = typeof input.reference === "string" ? input.reference.trim() : "";
  const amountNaira = Number(input.amountNaira);
  if (!Number.isSafeInteger(amountNaira) || amountNaira < 0) {
    return NextResponse.json({ error: "Enter the exact amount received in naira." }, { status: 400 });
  }

  const db = await getDb();
  const confirmation = await confirmManualBankTransfer(db, {
    orderId: id,
    reference,
    amountMinor: amountNaira * 100,
    actor: session.email || session.name || session.staffId,
  });
  if (!confirmation.ok) {
    return NextResponse.json({ error: confirmation.error }, { status: confirmation.status });
  }

  const order = await getOrder(id);
  const { result } = confirmation;
  if (result.outcome === "amount_mismatch") {
    return NextResponse.json({ error: result.note }, { status: 400 });
  }
  if (result.outcome === "in_progress") {
    return NextResponse.json({ error: result.note, retry: true }, { status: 409 });
  }

  return NextResponse.json(
    {
      ok: true,
      needsReview: result.outcome === "needs_review",
      alreadyProcessed: result.alreadyProcessed,
      note: result.note,
      order,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}
