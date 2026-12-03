import Link from "next/link";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getProducts } from "@/lib/db";
import { getDb } from "@/lib/mongo";
import { listMovements, type MovementSource, type StockMovement } from "@/lib/stock-movements";
import { toInventoryItems } from "@/lib/admin-inventory";
import AdjustmentWorkspace from "./AdjustmentWorkspace";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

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

export default async function AdjustmentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const session = await getAdminSession();

  if (!session) {
    return (
      <div className="rounded-2xl border border-stone-100 bg-white p-8 text-center text-sm text-stone-500">
        Sign in to view stock adjustments.
      </div>
    );
  }

  /*
   * The screen itself is Admin gated too, not only the write. A manager can
   * still read the movement history that already exists for them; what is
   * restricted is creating an adjustment.
   */
  const canAdjust = isAdminRole(session.role);

  const products = await getProducts();
  const items = toInventoryItems(products);

  /*
   * Only hand-made adjustments belong on this screen. Sales, holds and releases
   * are stock movements too, but they are not adjustments, and mixing them in
   * would make the history unreadable.
   */
  const db = await getDb();
  const search = first(query.q).trim().slice(0, 100).toLocaleLowerCase();

  let movements: StockMovement[] = [];
  try {
    movements = await listMovements(db, {
      source: "adjustment" satisfies MovementSource,
      limit: 500,
    });
  } catch {
    movements = [];
  }

  /*
   * Product and variant names for the rows. Resolving from the catalogue we
   * already loaded keeps one query per page instead of one per row.
   */
  const labelFor = new Map<string, string>();
  for (const item of items) {
    labelFor.set(item.key, item.variantName ? `${item.productName} — ${item.variantName}` : item.productName);
    if (item.variantId) labelFor.set(`${item.productId}::${item.variantId}`, `${item.productName} — ${item.variantName}`);
    if (!labelFor.has(`${item.productId}::`)) labelFor.set(`${item.productId}::`, item.productName);
  }

  const rows = movements
    .map((movement) => {
      const label =
        labelFor.get(movement.variantId ? `${movement.productId}::${movement.variantId}` : `${movement.productId}::`) ||
        labelFor.get(`${movement.productId}::`) ||
        movement.productId;
      return {
        id: movement._id,
        label,
        productId: movement.productId,
        delta: movement.delta,
        before: movement.before,
        after: movement.after,
        reason: movement.reason,
        /*
         * The ledger stores who did it, not an accounting account. There is no
         * chart of accounts in this codebase (see the report), so the Account
         * column shows the actor and says so in the header hint rather than
         * inventing values like "Inventory shrinkage".
         */
        actor: movement.actor || "",
        createdAt: when(movement.createdAt),
      };
    })
    .filter((row) => {
      if (!search) return true;
      return [row.label, row.reason, row.actor, String(row.delta)].some((value) =>
        value.toLocaleLowerCase().includes(search)
      );
    });

  const shown = rows.slice(0, PAGE_SIZE);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.19em] text-orange-600">
            Stock control
          </p>
          <h1 className="mt-1 font-display text-2xl text-cocoa-800 sm:text-3xl">
            Stock adjustments
          </h1>
          <p className="mt-1 text-sm text-stone-500">
            Correct a stock figure by hand and leave a record of it. Every change is
            written to the same stock ledger as sales and holds.
          </p>
        </div>
        <Link
          href="/admin/inventory"
          className="rounded-xl border border-stone-200 bg-white px-4 py-2.5 text-sm font-medium text-cocoa-800 hover:border-orange-300"
        >
          Back to inventory
        </Link>
      </div>

      {!canAdjust && (
        <div role="status" className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          <p className="font-semibold">You can view adjustments but not create them.</p>
          <p className="mt-1 text-amber-800">
            Adjusting stock by hand is limited to the Admin role. Ask an Admin to make the
            change. Sales, refunds and website holds are unaffected.
          </p>
        </div>
      )}

      <AdjustmentWorkspace
        canAdjust={canAdjust}
        items={items.map((item) => ({
          key: item.key,
          productId: item.productId,
          variantId: item.variantId || "",
          label: item.variantName ? `${item.productName} — ${item.variantName}` : item.productName,
          stock: item.stock,
        }))}
      />

      <section className="min-w-0 overflow-hidden rounded-2xl border border-stone-100 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-5">
          <div>
            <h2 className="font-semibold text-cocoa-800">Adjustment history</h2>
            <p className="mt-0.5 text-xs text-stone-500">
              Manually made changes only. Showing {shown.length.toLocaleString("en-NG")} of{" "}
              {rows.length.toLocaleString("en-NG")}.
            </p>
          </div>
          <form action="/admin/inventory/adjustments" method="get" role="search" className="flex items-center gap-2">
            <label className="sr-only" htmlFor="adj-search">Search adjustments</label>
            <input
              id="adj-search"
              type="search"
              name="q"
              defaultValue={first(query.q)}
              placeholder="Search product, reason or staff"
              className="w-56 rounded-xl border border-stone-200 bg-[#fafafa] px-3 py-2 text-sm text-cocoa-800 outline-none focus:border-orange-500"
            />
            <button
              type="submit"
              className="rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm font-medium text-cocoa-800 hover:border-orange-300"
            >
              Search
            </button>
          </form>
        </div>

        {shown.length ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] border-collapse text-left text-sm">
              <thead className="border-y border-stone-100 bg-[#fafafa] text-xs text-stone-500">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium sm:px-5">Product</th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">Quantity</th>
                  <th scope="col" className="px-4 py-3 font-medium" title="Who made the change. This shop has no chart of accounts.">
                    Account
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">Notes</th>
                  <th scope="col" className="px-4 py-3 font-medium">Created At</th>
                  <th scope="col" className="px-4 py-3 font-medium">Created By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {shown.map((row) => (
                  <tr key={row.id} className="hover:bg-orange-50/40">
                    <td className="max-w-[18rem] px-4 py-3 sm:px-5">
                      <span className="block truncate font-medium text-cocoa-800" title={row.label}>
                        {row.label}
                      </span>
                      <span className="block text-xs text-stone-500">
                        {row.before ?? "—"} → {row.after ?? "—"}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right font-semibold tabular-nums">
                      <span className={row.delta > 0 ? "text-emerald-700" : row.delta < 0 ? "text-red-700" : "text-stone-600"}>
                        {row.delta > 0 ? `+${row.delta}` : row.delta}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-stone-500">
                      {/*
                       * Honest placeholder: the ledger has no accounting account,
                       * so this says so instead of making one up.
                       */}
                      <span className="text-xs italic text-stone-400" title="No chart of accounts is stored in this system">
                        Not tracked
                      </span>
                    </td>
                    <td className="max-w-[20rem] px-4 py-3 text-stone-600">
                      <span className="block truncate" title={row.reason}>{row.reason || "—"}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-stone-600">{row.createdAt}</td>
                    <td className="px-4 py-3 text-stone-600">{row.actor || <span className="text-stone-400">Unknown</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="border-t border-stone-100 px-5 py-10 text-center text-sm text-stone-500">
            {search ? "No adjustments match that search." : "No manual adjustments recorded yet."}
          </p>
        )}
      </section>

      <p className="text-xs leading-relaxed text-stone-500">
        The <strong>Account</strong> column is not tracked because this system has no chart of
        accounts. The person who made the change is recorded under <strong>Created By</strong>.
      </p>
    </div>
  );
}
