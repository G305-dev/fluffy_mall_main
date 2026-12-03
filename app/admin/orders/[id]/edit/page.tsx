import { notFound } from "next/navigation";
import { getAdminSession } from "@/lib/auth";
import { isAdminRole } from "@/lib/admin-staff";
import { getOrder } from "@/lib/db";
import EditOrderForm from "./EditOrderForm";

export const dynamic = "force-dynamic";

/*
 * Editing an order — Admin only.
 *
 * The page checks the role so a non-Admin does not get a form that will be
 * refused, and the PATCH endpoint checks it again because that is where the
 * refusal actually counts.
 */
export default async function EditOrderPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  const session = await getAdminSession();
  if (!session) {
    return (
      <div className="rounded-2xl border border-stone-100 bg-white p-8 text-center text-sm text-stone-500">
        Sign in to edit an order.
      </div>
    );
  }

  if (!isAdminRole(session.role)) {
    return (
      <div className="mx-auto max-w-xl rounded-2xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-900">
        <p className="font-semibold">Editing an order is limited to the Admin role.</p>
        <p className="mt-1">
          You can still view this order, take payment and print its documents.
        </p>
      </div>
    );
  }

  const order = await getOrder(id);
  if (!order) notFound();

  return (
    <EditOrderForm
      orderId={order.id}
      fulfilment={order.fulfilment}
      initial={{
        name: order.customer?.name || "",
        phone: order.customer?.phone || "",
        email: order.customer?.email || "",
        address: order.customer?.address || "",
        state: order.customer?.state || "",
        city: order.customer?.city || "",
        notes: order.customer?.notes || "",
      }}
    />
  );
}
