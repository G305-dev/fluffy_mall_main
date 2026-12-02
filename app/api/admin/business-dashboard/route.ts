import { NextRequest, NextResponse } from "next/server";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getDb } from "@/lib/mongo";
import { dayKey, loadBusinessDashboard, resolveWindow } from "@/lib/admin-business-dashboard";

/*
 * Business dashboard figures.
 *
 * Admin only — the existing Admin role that already controls the system. The
 * check is here, on the server, and not merely in the page: hiding a link does
 * nothing about someone calling this URL with a borrowed cookie.
 *
 * 401 when nobody is signed in; 403 when somebody is signed in but is not an
 * Admin. The two are kept distinct so the client can tell "signed out" from
 * "not allowed", and so a Manager gets a clear refusal rather than a login
 * redirect loop.
 */

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isAdminRole(session.role)) {
    return NextResponse.json(
      { error: "Only an Admin can view the business dashboard." },
      { status: 403 }
    );
  }

  const params = req.nextUrl.searchParams;
  const today = dayKey(new Date().toISOString());
  const window = resolveWindow(
    {
      period: params.get("period") || undefined,
      from: params.get("from") || undefined,
      to: params.get("to") || undefined,
    },
    today
  );

  try {
    const db = await getDb();
    const dashboard = await loadBusinessDashboard(db, window);
    return NextResponse.json(
      { dashboard },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    /*
     * Never return a half-filled dashboard on failure: a caller that sees a
     * 200 assumes every figure in it is real.
     */
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? `Could not load the business dashboard: ${error.message}`
            : "Could not load the business dashboard.",
      },
      { status: 500 }
    );
  }
}
