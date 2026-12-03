"use client";

import Link from "next/link";
import { Printer } from "lucide-react";

/*
 * Print button for the waybill.
 *
 * The print itself is started by the browser's own dialog. Nothing is
 * generated server-side, so the sheet always matches what is on screen.
 */
export default function WaybillPrintButton({ orderId }: { orderId: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
      <Link
        href={`/admin/orders/${encodeURIComponent(orderId)}`}
        className="rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm font-medium text-cocoa-800 hover:border-orange-300"
      >
        Back to order
      </Link>
      <button
        type="button"
        onClick={() => window.print()}
        className="inline-flex items-center gap-2 rounded-xl bg-[#ff8200] px-3 py-2 text-sm font-semibold text-white hover:bg-[#e87700]"
      >
        <Printer className="h-4 w-4" />
        Print waybill
      </button>
    </div>
  );
}
