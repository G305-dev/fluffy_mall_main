import Link from "next/link";
import { getAdminSession } from "@/lib/auth";
import { getDb, COLLECTIONS } from "@/lib/mongo";
import { listMovements, type MovementSource } from "@/lib/stock-movements";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

const SOURCE_LABEL: Record<MovementSource, string> = {
  adjustment: "Manual adjustment",
  pos_sale: "Point of sale",
  website_order: "Website order",
  admin_order: "Admin-entered order",
  import: "Spreadsheet import",
  reservation_release: "Hold released",
  restock: "Restock",
};

const SOURCE_TONE: Record<MovementSource, string> = {
  adjustment: "bg-sky-50 text-sky-700",
  pos_sale: "bg-violet-50 text-violet-700",
  website_order: "bg-emerald-50 text-emerald-700",
  admin_order: "bg-sky-50 text-sky-700",
  import: "bg-amber-50 text-amber-800",
  reservation_release: "bg-stone-100 text-stone-600",
  restock: "bg-teal-50 text-teal-700",
};

function first(value: string | string[] | undefined) {
  return (Array.isArray(value) ? value[0] : value) || "";
}

function when(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-NG", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default async function MovementHistoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const session = await getAdminSession();
  if (!session) {
    return (
      <div className="rounded-2xl border border-stone-100 bg-white p-8 text-center text-sm text-stone-500">
        Sign in to view stock history.
      </div>
    );
  }

  const db = await getDb();
  const productId = first(query.productId).trim().slice(0, 160);
  const rawSource = first(query.source).trim();
  const source = Object.keys(SOURCE_LABEL).includes(rawSource)
    ? (rawSource as MovementSource)
    : "";

  const movements = await listMovements(db, {
    productId: productId || undefined,
    source: (source || undefined) as MovementSource | undefined,
    limit: PAGE_SIZE,
  });

  // Resolve product names for the rows on screen.
  const ids = Array.from(new Set(movements.map((entry) => entry.productId)));
  const products = ids.length
    ? await db
        .collection(COLLECTIONS.PRODUCTS)
        .find({ id: { $in: ids } })
        .toArray()
    : [];

  const names = new Map<string, string>();
  for (const doc of products) {
    const name = String((doc as { name?: unknown }).name || "");
    const variants = ((doc as { variants?: Array<{ id: string; name: string }> }).variants || []);
    names.set(String((doc as { id?: unknown }).id), name);
    for (const variant of variants) {
      names.set(`${(doc as { id?: unknown }).id}::${variant.id}`, variant.name);
    }
  }

  function href(next: { productId?: string; source?: string }) {
    const params = new URLSearchParams();
    const nextProduct = next.productId !== undefined ? next.productId : productId;
    const nextSource = next.source !== undefined ? next.source : source;
    if (nextProduct) params.set("productId", nextProduct);
    if (nextSource) params.set("source", nextSource);
    const query = params.toString();
    return `/admin/inventory/history${query ? `?${query}` : ""}`;
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.19em] text-orange-600">
            Audit trail
          </p>
          <h1 className="mt-1 font-display text-2xl text-cocoa-800 sm:text-3xl">Stock movements</h1>
          <p className="mt-1 text-sm text-stone-500">
            Every stock change, oldest records never edited or deleted. Showing the latest{" "}
            {PAGE_SIZE}.
          </p>
        </div>
        <Link
          href="/admin/inventory"
          className="rounded-xl border border-stone-200 bg-white px-4 py-2.5 text-sm font-medium text-cocoa-800 hover:border-orange-300"
        >
          Back to inventory
        </Link>
      </div>

      <div className="flex flex-wrap gap-2">
        <Link
          href={href({ source: "" })}
          className={`rounded-full px-3 py-1.5 text-xs font-medium ${
            !source ? "bg-cocoa-800 text-white" : "bg-white text-stone-600 ring-1 ring-stone-200"
          }`}
        >
          All
        </Link>
        {(Object.keys(SOURCE_LABEL) as MovementSource[]).map((key) => (
          <Link
            key={key}
            href={href({ source: key })}
            className={`rounded-full px-3 py-1.5 text-xs font-medium ${
              source === key ? "bg-cocoa-800 text-white" : "bg-white text-stone-600 ring-1 ring-stone-200"
            }`}
          >
            {SOURCE_LABEL[key]}
          </Link>
        ))}
        {(productId || source) && (
          <Link href="/admin/inventory/history" className="px-2 py-1.5 text-xs font-medium text-orange-600 hover:underline">
            Clear filters
          </Link>
        )}
      </div>

      <section className="overflow-hidden rounded-2xl border border-stone-100 bg-white">
        {movements.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] border-collapse text-left text-sm">
              <thead className="border-b border-stone-100 bg-[#fafafa] text-xs text-stone-500">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium">When</th>
                  <th scope="col" className="px-4 py-3 font-medium">Product / option</th>
                  <th scope="col" className="px-4 py-3 font-medium">Source</th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">Change</th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">Before → after</th>
                  <th scope="col" className="px-4 py-3 font-medium">Reason</th>
                  <th scope="col" className="px-4 py-3 font-medium">Reference</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {movements.map((entry) => {
                  const optionName = entry.variantId
                    ? names.get(`${entry.productId}::${entry.variantId}`)
                    : undefined;
                  const productName = names.get(entry.productId) || entry.productId;
                  return (
                    <tr key={entry._id} className="hover:bg-orange-50/40">
                      <td className="whitespace-nowrap px-4 py-3 text-stone-600">{when(entry.createdAt)}</td>
                      <td className="max-w-[16rem] px-4 py-3">
                        <span className="block truncate font-medium text-cocoa-800" title={productName}>
                          {productName}
                        </span>
                        {optionName && (
                          <span className="block truncate text-xs text-stone-500">{optionName}</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${SOURCE_TONE[entry.source] || "bg-stone-100 text-stone-600"}`}>
                          {SOURCE_LABEL[entry.source] || entry.source}
                        </span>
                      </td>
                      <td className={`px-4 py-3 text-right font-semibold ${entry.delta > 0 ? "text-emerald-700" : entry.delta < 0 ? "text-red-700" : "text-stone-500"}`}>
                        {entry.delta > 0 ? `+${entry.delta}` : entry.delta}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right text-stone-600">
                        {entry.before === null || entry.after === null
                          ? "—"
                          : `${entry.before} → ${entry.after}`}
                      </td>
                      <td className="max-w-[18rem] px-4 py-3 text-stone-600">
                        <span className="line-clamp-2" title={entry.reason}>{entry.reason}</span>
                        {entry.actor && (
                          <span className="mt-0.5 block text-xs text-stone-400">by {entry.actor}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-stone-500">
                        {entry.reference ? (
                          <span className="line-clamp-1" title={entry.reference}>{entry.reference}</span>
                        ) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="px-5 py-12 text-center text-sm text-stone-500">
            No stock movements recorded yet. Adjustments, sales, imports and released holds all appear here.
          </p>
        )}
      </section>
    </div>
  );
}
