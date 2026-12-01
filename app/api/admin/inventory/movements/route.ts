import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { getDb } from "@/lib/mongo";
import { listMovements, type MovementSource } from "@/lib/stock-movements";

/*
 * Stock movement history, staff only. Read-only: the ledger is append-only
 * and nothing in the app edits or deletes a record.
 */

const SOURCES: MovementSource[] = [
  "adjustment",
  "pos_sale",
  "website_order",
  "import",
  "reservation_release",
  "restock",
];

export async function GET(req: NextRequest) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const params = req.nextUrl.searchParams;
  const productId = params.get("productId")?.trim() || undefined;
  const rawSource = params.get("source")?.trim() || "";
  const source = SOURCES.includes(rawSource as MovementSource)
    ? (rawSource as MovementSource)
    : undefined;
  const limit = Number(params.get("limit")) || 50;
  const beforeRaw = params.get("before");
  const before = beforeRaw ? new Date(beforeRaw) : undefined;

  const db = await getDb();
  const movements = await listMovements(db, {
    productId,
    source,
    limit,
    before: before && !Number.isNaN(before.getTime()) ? before : undefined,
  });

  return NextResponse.json({
    movements: movements.map((entry) => ({
      ...entry,
      createdAt: entry.createdAt instanceof Date ? entry.createdAt.toISOString() : entry.createdAt,
    })),
  });
}
