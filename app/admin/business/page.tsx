import Link from "next/link";
import { redirect } from "next/navigation";
import {
  ArrowRight,
  Banknote,
  Boxes,
  CalendarDays,
  CircleDollarSign,
  PackageSearch,
  Receipt,
  ShoppingCart,
  TriangleAlert,
  Wallet,
} from "lucide-react";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getDb } from "@/lib/mongo";
import { naira } from "@/lib/format";
import {
  dayKey,
  loadBusinessDashboard,
  resolveWindow,
  type Metric,
  type Period,
} from "@/lib/admin-business-dashboard";

export const dynamic = "force-dynamic";

const PERIODS: Array<{ id: Period; label: string }> = [
  { id: "7", label: "Last 7 days" },
  { id: "30", label: "Last 30 days" },
  { id: "90", label: "Last 90 days" },
  { id: "all", label: "All time" },
  { id: "custom", label: "Custom" },
];

/**
 * The chip shown wherever a figure is not available.
 *
 * Deliberately a chip and not a zero or a dash: a zero is a factual claim about
 * money ("nothing came in"), and a dash is ambiguous. The reason is stated
 * underneath each card and again at the bottom of the page.
 */
function Unavailable({ label = "Not available" }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-lg bg-stone-100 px-2 py-1 text-xs font-medium text-stone-500">
      <TriangleAlert size={13} aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Render a figure, or say plainly why there isn't one.
 */
function Figure({
  metric,
  format,
  fallbackLabel = "Not available",
}: {
  metric: Metric<number>;
  format: (value: number) => string;
  fallbackLabel?: string;
}) {
  if (metric.state === "unavailable") {
    return <Unavailable label={fallbackLabel} />;
  }
  return <>{format(metric.value)}</>;
}

/**
 * Narrow a metric that carries a group of figures down to one of them.
 *
 * Cost of goods sold is computed together with "sales less recorded product
 * cost", and cash flow as a triple, so the figures in a group can never
 * disagree. Unavailability carries over unchanged.
 *
 * Typed rather than cast: if one of these groups ever becomes computable, the
 * right number is formatted instead of an object, which is what a cast would
 * have hidden.
 */
function pickField<T, K extends keyof T>(metric: Metric<T>, key: K): Metric<T[K]> {
  if (metric.state === "unavailable") {
    return { state: "unavailable", reason: metric.reason };
  }
  return { state: "ok", value: metric.value[key] };
}

function toNumberMetric(
  metric: Metric<{ costOfGoodsSold: number; salesLessCost: number }>,
  key: "costOfGoodsSold" | "salesLessCost" = "costOfGoodsSold"
): Metric<number> {
  return pickField(metric, key);
}

function MetricCard({
  label,
  value,
  detail,
  icon: Icon,
  tone = "plain",
  unavailableReason,
}: {
  label: string;
  value: React.ReactNode;
  detail: string;
  icon: typeof ShoppingCart;
  tone?: "plain" | "cream";
  unavailableReason?: string;
}) {
  return (
    <section
      className={`min-w-0 rounded-2xl border border-stone-100 p-5 ${
        tone === "cream" ? "bg-[#fff0df]" : "bg-white"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm text-stone-500">{label}</p>
        <span className="rounded-lg bg-orange-50 p-2 text-orange-600">
          <Icon size={18} aria-hidden="true" />
        </span>
      </div>
      <div className="mt-5 break-words text-2xl font-bold text-cocoa-800 sm:text-3xl">
        {value}
      </div>
      <p className="mt-2 text-xs leading-relaxed text-stone-500">
        {unavailableReason ?? detail}
      </p>
    </section>
  );
}

export default async function BusinessDashboardPage({
  searchParams,
}: {
  /*
   * Next.js 15 hands `searchParams` over as a promise, so it has to be awaited
   * before use. Same shape as the inventory and reports pages on this branch.
   */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getAdminSession();

  /*
   * Server-side gate, before a single figure is read.
   *
   * Only the existing Admin role may see these figures. Managers, Accountants,
   * CFOs, Sales representatives and custom roles are sent back to the stock
   * overview they can see; a signed-out visitor goes to the login screen with a
   * return path. Neither branch renders anything from this page.
   */
  if (!session) redirect("/admin/login?next=%2Fadmin%2Fbusiness");
  if (!isAdminRole(session.role)) redirect("/admin");

  const first = (value: string | string[] | undefined) =>
    (Array.isArray(value) ? value[0] : value) || "";

  const query = await searchParams;

  const today = dayKey(new Date().toISOString());
  const window = resolveWindow(
    {
      period: first(query.period),
      from: first(query.from),
      to: first(query.to),
    },
    today
  );

  const db = await getDb();
  const data = await loadBusinessDashboard(db, window);

  const periodLabel =
    window.all
      ? "All time"
      : `${window.start} to ${window.end}`;

  const sales = data.sales;
  const cog = data.costOfGoods;

  /*
   * "Sales less recorded product cost" as a share of sales. Labelled as such on
   * the card — it is not a margin in the accounting sense, because expenses are
   * not included and the product cost is today's rather than the sale date's.
   */
  const salesLessCostPercent =
    sales.state === "ok" && cog.state === "ok" && sales.value.total > 0
      ? cog.value.salesLessCost / sales.value.total
      : null;

  const unavailable: Array<{ label: string; reason: string }> = [];
  if (data.purchases.state === "unavailable") {
    unavailable.push({ label: "Total purchases", reason: data.purchases.reason });
  }
  if (data.expenses.state === "unavailable") {
    unavailable.push({ label: "Total expenses", reason: data.expenses.reason });
  }
  if (data.netIncome.state === "unavailable") {
    unavailable.push({ label: "Net income", reason: data.netIncome.reason });
  }
  if (data.attention.expiring.state === "unavailable") {
    unavailable.push({
      label: "Expiring soon",
      reason: data.attention.expiring.reason,
    });
  }
  if (data.inventory.value.state === "unavailable") {
    unavailable.push({
      label: "Inventory value",
      reason: data.inventory.value.reason,
    });
  }
  if (data.cashFlow.state === "unavailable") {
    unavailable.push({ label: "Cash flow", reason: data.cashFlow.reason });
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.19em] text-orange-600">
            Admin only
          </p>
          <h1 className="mt-1 font-display text-2xl text-cocoa-800 sm:text-3xl">
            Business dashboard
          </h1>
          <p className="mt-1 text-sm text-stone-500">
            Money and stock across the whole business. Stock figures are a
            balance as of now; the period applies to sales and cash.
          </p>
        </div>
        <Link
          href="/admin"
          className="inline-flex items-center gap-2 rounded-xl border border-stone-200 bg-white px-4 py-2.5 text-sm font-semibold text-stone-700 hover:border-orange-300 hover:text-orange-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500"
        >
          Stock overview <ArrowRight size={16} aria-hidden="true" />
        </Link>
      </div>

      {/* Date filter. Server-rendered links so it works without JavaScript. */}
      <div className="rounded-2xl border border-stone-100 bg-white p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-stone-500">
            <CalendarDays size={15} aria-hidden="true" /> Period
          </span>
          {PERIODS.filter((option) => option.id !== "custom").map((option) => {
            const active = window.all
              ? option.id === "all"
              : first(query.period) === option.id ||
                (!first(query.period) && option.id === "30");
            return (
              <Link
                key={option.id}
                href={`/admin/business?period=${option.id}`}
                aria-current={active ? "page" : undefined}
                className={`rounded-lg px-3 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500 ${
                  active
                    ? "bg-[#ff8200] text-white"
                    : "bg-stone-50 text-stone-600 hover:bg-orange-50 hover:text-orange-700"
                }`}
              >
                {option.label}
              </Link>
            );
          })}
        </div>

        <form method="get" action="/admin/business" className="mt-3 flex flex-wrap items-end gap-2">
          <input type="hidden" name="period" value="custom" />
          <label className="text-xs text-stone-500">
            <span className="mb-1 block">From</span>
            <input
              type="date"
              name="from"
              defaultValue={window.all ? "" : window.start}
              className="rounded-lg border border-stone-200 px-2.5 py-1.5 text-sm text-stone-700 focus:border-orange-400 focus:outline-none focus:ring-2 focus:ring-orange-200"
            />
          </label>
          <label className="text-xs text-stone-500">
            <span className="mb-1 block">To</span>
            <input
              type="date"
              name="to"
              defaultValue={window.all ? "" : window.end}
              className="rounded-lg border border-stone-200 px-2.5 py-1.5 text-sm text-stone-700 focus:border-orange-400 focus:outline-none focus:ring-2 focus:ring-orange-200"
            />
          </label>
          <button
            type="submit"
            className="rounded-lg bg-[#ff8200] px-3 py-1.5 text-sm font-semibold text-white hover:bg-[#e87700] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500"
          >
            Apply
          </button>
          <span className="ml-auto text-xs text-stone-500">Showing {periodLabel}</span>
        </form>
      </div>

      {window.invalid ? (
        <p
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
        >
          That date range starts after it ends. No period figures are shown —
          correct the dates above.
        </p>
      ) : null}

      {/* Sales — the one revenue figure this database fully supports. */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Total sales"
          tone="cream"
          icon={ShoppingCart}
          value={
            sales.state === "ok" ? (
              naira(sales.value.total)
            ) : (
              <Unavailable />
            )
          }
          detail={
            sales.state === "ok"
              ? `${sales.value.count.toLocaleString("en-NG")} paid ${
                  sales.value.count === 1 ? "sale" : "sales"
                } in this period`
              : ""
          }
        />
        <MetricCard
          label="Number of sales"
          icon={Receipt}
          value={
            sales.state === "ok" ? sales.value.count.toLocaleString("en-NG") : "—"
          }
          detail="Paid orders, excluding cancelled and refunded"
        />
        <MetricCard
          label="Cost of goods sold"
          icon={PackageSearch}
          value={<Figure metric={toNumberMetric(cog)} format={(v) => naira(v)} />}
          detail="Recorded purchase cost of the units sold in this period"
          unavailableReason={
            cog.state === "unavailable" ? cog.reason : undefined
          }
        />
        <MetricCard
          label="Sales less recorded product cost"
          icon={CircleDollarSign}
          value={<Figure metric={toNumberMetric(cog, "salesLessCost")} format={(v) => naira(v)} />}
          detail={
            salesLessCostPercent === null
              ? "Sales minus cost of goods sold — not profit, and not cash flow"
              : `${(salesLessCostPercent * 100).toFixed(1)}% of sales. Not profit: expenses are not included.`
          }
          unavailableReason={
            cog.state === "unavailable" ? cog.reason : undefined
          }
        />
      </div>

      {/* Cash flow — genuinely unavailable, said plainly where it would be. */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Cash inflow"
          icon={Banknote}
            value={
              <Figure metric={pickField(data.cashFlow, "inflow")} format={(v) => naira(v)} />
            }
          detail=""
          unavailableReason={
            data.cashFlow.state === "unavailable" ? data.cashFlow.reason : undefined
          }
        />
        <MetricCard
          label="Cash outflow"
          icon={Wallet}
            value={
              <Figure metric={pickField(data.cashFlow, "outflow")} format={(v) => naira(v)} />
            }
          detail=""
          unavailableReason={
            data.cashFlow.state === "unavailable" ? data.cashFlow.reason : undefined
          }
        />
        <MetricCard
          label="Net cash flow"
          icon={CircleDollarSign}
            value={
              <Figure metric={pickField(data.cashFlow, "net")} format={(v) => naira(v)} />
            }
          detail=""
          unavailableReason={
            data.cashFlow.state === "unavailable" ? data.cashFlow.reason : undefined
          }
        />
        <MetricCard
          label="Net income"
          icon={CircleDollarSign}
          value={<Figure metric={data.netIncome} format={(v) => naira(v)} />}
          detail=""
          unavailableReason={
            data.netIncome.state === "unavailable" ? data.netIncome.reason : undefined
          }
        />
      </div>

      {/* Stock — a present balance, not a period figure. */}
      <div>
        <h2 className="mb-3 font-semibold text-cocoa-800">Inventory right now</h2>
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <MetricCard
            label="Stock balance"
            icon={Boxes}
            value={data.inventory.stockUnits.toLocaleString("en-NG")}
            detail={`Across ${data.inventory.options.toLocaleString("en-NG")} sellable options`}
          />
          <MetricCard
            label="Inventory value"
            icon={CircleDollarSign}
            value={<Figure metric={data.inventory.value} format={(v) => naira(v)} />}
            detail={`Stock units × recorded purchase cost${
              data.inventory.rowsWithoutCost
                ? ` · ${data.inventory.rowsWithoutCost} option(s) excluded for missing cost`
                : ""
            }`}
            unavailableReason={
              data.inventory.value.state === "unavailable"
                ? data.inventory.value.reason
                : undefined
            }
          />
          <MetricCard
            label="Out of stock"
            icon={TriangleAlert}
            value={data.attention.out.toLocaleString("en-NG")}
            detail="Sellable options at zero units"
          />
          <MetricCard
            label="Low stock"
            icon={TriangleAlert}
            value={data.attention.low.toLocaleString("en-NG")}
            detail="At or below the item's own alert level"
          />
        </div>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <section className="min-w-0 rounded-2xl border border-stone-100 bg-white p-5">
          <h2 className="font-semibold text-cocoa-800">Expiring soon</h2>
          <p className="mt-1 text-xs text-stone-500">
            Stock that will pass its use-by date
          </p>
          <div className="mt-4">
            <Figure metric={data.attention.expiring} format={(v) => v.toLocaleString("en-NG")} />
          </div>
          {data.attention.expiring.state === "unavailable" ? (
            <p className="mt-3 text-xs leading-relaxed text-stone-500">
              {data.attention.expiring.reason}
            </p>
          ) : null}
        </section>

        <section className="min-w-0 rounded-2xl border border-stone-100 bg-white p-5">
          <h2 className="font-semibold text-cocoa-800">How these figures are worked out</h2>
          <ul className="mt-3 space-y-2.5 text-xs leading-relaxed text-stone-600">
            <li>
              <strong className="text-cocoa-800">A sale</strong> is an order marked
              paid that is neither cancelled nor refunded, dated by when it was
              paid — the same rule the reports page uses.
            </li>
            <li>
              <strong className="text-cocoa-800">Stock</strong> is counted per
              sellable option, so each variant counts separately, with the
              item&apos;s own low-stock level.
            </li>
            <li>
              <strong className="text-cocoa-800">Cost of goods sold</strong> is
              the recorded purchase cost of the units sold. A recorded product
              cost is <em>not</em> a supplier payment, and it is{" "}
              <strong>today&apos;s</strong> cost, not the cost on the day of the
              sale — the shop keeps one current figure per product with no
              history.
            </li>
            <li>
              <strong className="text-cocoa-800">
                Sales less recorded product cost
              </strong>{" "}
              is not profit and not cash flow. Operating expenses are not
              recorded anywhere, so nothing is subtracted for rent, salaries or
              transport.
            </li>
            {data.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </section>
      </div>

      {unavailable.length ? (
        <section className="rounded-2xl border border-amber-200 bg-amber-50 p-5">
          <h2 className="font-semibold text-cocoa-800">
            What this dashboard cannot tell you yet
          </h2>
          <p className="mt-1 text-xs text-stone-600">
            These are shown as unavailable rather than invented. Each one needs
            data the shop does not record today.
          </p>
          <dl className="mt-4 space-y-3">
            {unavailable.map((item) => (
              <div key={item.label}>
                <dt className="text-sm font-semibold text-cocoa-800">{item.label}</dt>
                <dd className="mt-0.5 text-xs leading-relaxed text-stone-600">
                  {item.reason}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ) : null}

      <p className="text-xs text-stone-400">
        Figures generated {new Date(data.generatedAt).toLocaleString("en-NG", {
          timeZone: "Africa/Lagos",
        })}
        . Reload for the latest.
      </p>
    </div>
  );
}
