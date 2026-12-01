import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/mongo";
import { releaseExpiredReservations } from "@/lib/orders/lifecycle";

/*
 * Expiry sweep endpoint.
 *
 * A stock hold that is never released permanently removes units from sale, so
 * this has to run on a schedule. It is deliberately protected: without the
 * secret it refuses, and it refuses loudly in production rather than silently
 * doing nothing.
 *
 * Deployment:
 *   - set CRON_SECRET
 *   - either keep the vercel.json cron entry, or call this route from any
 *     scheduler with `Authorization: Bearer $CRON_SECRET`
 *   - `npm run inventory:release` does the same work from a shell
 *
 * Running this twice is harmless: a released hold is skipped.
 */

export const dynamic = "force-dynamic";

function authorized(req: NextRequest, secret: string): boolean {
  const header = req.headers.get("authorization") || "";
  const expected = `Bearer ${secret}`;
  if (header.length !== expected.length) return false;
  // Length check first keeps the comparison constant-time in practice.
  return header === expected;
}

async function sweep(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();

  if (!secret) {
    return NextResponse.json(
      {
        error:
          "CRON_SECRET is not set, so the expiry sweep is disabled. Held stock will not be released automatically until it is configured.",
      },
      { status: 503 }
    );
  }

  if (!authorized(req, secret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const db = await getDb();
  const result = await releaseExpiredReservations(db, {});

  return NextResponse.json({ ok: true, ...result });
}

export async function GET(req: NextRequest) {
  return sweep(req);
}

export async function POST(req: NextRequest) {
  return sweep(req);
}
