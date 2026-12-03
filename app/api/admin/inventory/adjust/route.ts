import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { COLLECTIONS, getDb } from "@/lib/mongo";
import { adjustStock, StockConflictError } from "@/lib/inventory/atomic-stock";
import { recordMovement } from "@/lib/stock-movements";
import { StockValidationError, parseLowStockThreshold } from "@/lib/stock-validation";

/*
 * Manual stock adjustment.
 *
 * Admin only. Changing a stock figure by hand is the one way to make the
 * ledger disagree with the shelf, so it stays with the role that owns the
 * books — no new permission is created for anyone else, and no other staff
 * role gains access. Every adjustment is a compare-and-set against the
 * quantity the form was opened with, so two people editing the same row cannot
 * silently overwrite each other, and every change writes an audit record.
 */

export async function POST(req: NextRequest) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  /*
   * Refused here, on the server, not just hidden in the screen. A signed-in
   * member of staff without the Admin role cannot move stock by hand.
   */
  if (!isAdminRole(session.role)) {
    return NextResponse.json(
      { error: "Only an Admin can adjust stock." },
      { status: 403 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Send valid JSON." }, { status: 400 });
  }

  const productId = String(body.productId || "").trim();
  const variantId = body.variantId ? String(body.variantId).trim() : undefined;
  const mode = String(body.mode || "");
  const reason = String(body.reason || "").trim();

  if (!productId) {
    return NextResponse.json({ error: "Choose a product." }, { status: 400 });
  }
  if (!["add", "remove", "set"].includes(mode)) {
    return NextResponse.json(
      { error: "Choose add, remove, or set an exact quantity." },
      { status: 400 }
    );
  }
  if (!reason) {
    return NextResponse.json(
      { error: "A reason is required for every stock adjustment." },
      { status: 400 }
    );
  }
  if (reason.length > 300) {
    return NextResponse.json({ error: "Keep the reason under 300 characters." }, { status: 400 });
  }

  /*
   * The alert level can be changed on the same screen. undefined means "leave
   * it alone"; an explicit blank or null means "clear it".
   */
  let thresholdUpdate: { value: number | null } | undefined;
  if (body.lowStockThreshold !== undefined) {
    if (
      body.lowStockThreshold === null ||
      (typeof body.lowStockThreshold === "string" && body.lowStockThreshold.trim() === "")
    ) {
      thresholdUpdate = { value: null };
    } else {
      try {
        thresholdUpdate = {
          value: parseLowStockThreshold(body.lowStockThreshold, "Low-stock alert level"),
        };
      } catch (error) {
        return NextResponse.json({ error: (error as Error).message }, { status: 400 });
      }
    }
  }

  const expectedBefore =
    body.expectedBefore === undefined || body.expectedBefore === null
      ? undefined
      : Number(body.expectedBefore);

  const db = await getDb();

  try {
    const adjustmentId = randomUUID();
    const result = await adjustStock(
      db,
      { productId, variantId },
      mode as "add" | "remove" | "set",
      // Passed through untouched: parseStockQuantity rejects anything that is
      // not a whole number, so the validator decides rather than a cast.
      body.amount as number,
      {
        expectedBefore,
        /*
         * The movement is stored with the quantity change, not after it, so a
         * crash between the two cannot leave an unexplained stock change.
         */
        movement: ({ before, after, delta }) =>
          delta === 0
            ? null
            : {
                productId,
                variantId,
                before,
                after,
                delta,
                reason,
                source: "adjustment",
                reference: adjustmentId,
                actor: session.email || session.name || "staff",
                claimKey: `adjust:${adjustmentId}:${productId}:${variantId || "default"}`,
              },
      }
    );

    /*
     * Save the alert level even when the quantity did not change, so staff can
     * tune the warning without having to invent a stock movement.
     */
    if (thresholdUpdate) {
      const thresholdField = variantId ? "variants.$.lowStockThreshold" : "lowStockThreshold";
      await db.collection(COLLECTIONS.PRODUCTS).updateOne(
        { id: productId, ...(variantId ? { "variants.id": variantId } : {}) },
        { $set: { [thresholdField]: thresholdUpdate.value } } as Record<string, unknown>
      );
    }

    /* The movement was written with the change itself — see adjustStock. */

    return NextResponse.json({
      ok: true,
      before: result.before,
      after: result.after,
      change: result.delta,
      unchanged: result.delta === 0,
      threshold: thresholdUpdate ? thresholdUpdate.value : undefined,
    });
  } catch (error) {
    if (error instanceof StockConflictError || (error as Error)?.name === "StockConflictError") {
      const conflict = error as StockConflictError;
      return NextResponse.json(
        {
          error: conflict.message,
          currentStock: conflict.currentStock,
          productId: conflict.productId,
          variantId: conflict.variantId,
        },
        { status: 409 }
      );
    }

    if (error instanceof StockValidationError || (error as Error)?.name === "StockValidationError") {
      return NextResponse.json({ error: (error as Error).message }, { status: 400 });
    }

    throw error;
  }
}
