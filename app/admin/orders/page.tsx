import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getOrders, getProducts } from "@/lib/db";
import { toInventoryItems } from "@/lib/admin-inventory";
import { STATUS_LABEL } from "@/lib/status";
import type { OrderStatus } from "@/lib/types";
import OrdersDashboard from "./OrdersDashboard";
import type { ChannelFilter, StatusFilter } from "./OrdersTable";

export const dynamic = "force-dynamic";

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams?: Promise<{ status?: string | string[]; channel?: string | string[] }>;
}) {
  const query = await searchParams;
  const requested = query?.status;
  const value = typeof requested === "string" ? requested : "all";
  const initialStatus: StatusFilter = value === "pending" ||
    Object.prototype.hasOwnProperty.call(STATUS_LABEL, value)
    ? value as "pending" | OrderStatus : "all";
  const requestedChannel = query?.channel;
  const channel = typeof requestedChannel === "string" ? requestedChannel : "all";
  const initialChannel: ChannelFilter = channel === "website" || channel === "pos" || channel === "admin"
    ? channel : "all";
  const [orders, session, products] = await Promise.all([
    getOrders(),
    getAdminSession(),
    getProducts(),
  ]);

  /*
   * The role is passed down for presentation only. Every action this unlocks is
   * checked again on the server, so a hidden button is never the protection.
   */
  const isAdmin = Boolean(session && isAdminRole(session.role));
  const sellable = toInventoryItems(products)
    .filter((item) => item.stock > 0)
    .map((item) => ({
      key: item.key,
      productId: item.productId,
      variantId: item.variantId || "",
      label: item.variantName ? `${item.productName} — ${item.variantName}` : item.productName,
      price: item.price,
      stock: item.stock,
    }));

  return (
    <OrdersDashboard
      key={`${initialStatus}-${initialChannel}`}
      orders={orders}
      initialStatus={initialStatus}
      initialChannel={initialChannel}
      nowISO={new Date().toISOString()}
      isAdmin={isAdmin}
      sellable={sellable}
    />
  );
}
