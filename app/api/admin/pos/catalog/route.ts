import { NextResponse } from "next/server";
import { isStaffAuthed } from "@/lib/auth";
import { getProducts } from "@/lib/db";
import { toPosCatalogItems } from "@/lib/pos-catalog";

export const dynamic = "force-dynamic";

export async function GET() {
  if (!await isStaffAuthed()) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const items = toPosCatalogItems(await getProducts());
    return NextResponse.json(
      { items, syncedAt: new Date().toISOString() },
      { headers: { "Cache-Control": "no-store, private" } }
    );
  } catch {
    return NextResponse.json(
      { error: "The product list could not be refreshed." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}
