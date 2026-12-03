"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  CreditCard,
  Download,
  FileText,
  MoreVertical,
  Pencil,
  Printer,
  Receipt,
  Truck,
  View,
} from "lucide-react";

/*
 * The order row action menu.
 *
 * What is offered is decided by the caller, which knows the signed-in role.
 * Edit is Admin-only and the server refuses it for anyone else — this menu just
 * avoids showing a door that will not open.
 *
 * Every entry is a real destination. Invoice, payments and the waybill are
 * pages on the order, so no entry is decoration.
 */

export type OrderActionFlags = {
  canEdit: boolean;
};

type Props = {
  orderId: string;
  flags: OrderActionFlags;
};

const items = [
  { key: "view", label: "View", icon: View, href: (id: string) => `/admin/orders/${encodeURIComponent(id)}` },
  { key: "edit", label: "Edit", icon: Pencil, href: (id: string) => `/admin/orders/${encodeURIComponent(id)}/edit`, adminOnly: true },
  { key: "payments", label: "View Payments", icon: CreditCard, href: (id: string) => `/admin/orders/${encodeURIComponent(id)}/payments` },
  { key: "pos-invoice", label: "POS Invoice", icon: Receipt, href: (id: string) => `/admin/orders/${encodeURIComponent(id)}/invoice?format=pos` },
  { key: "download-invoice", label: "Download Invoice", icon: Download, href: (id: string) => `/admin/orders/${encodeURIComponent(id)}/invoice?download=1` },
  { key: "print-invoice", label: "Print Invoice", icon: FileText, href: (id: string) => `/admin/orders/${encodeURIComponent(id)}/invoice?print=1` },
  { key: "waybill", label: "Print Waybill", icon: Truck, href: (id: string) => `/admin/orders/${encodeURIComponent(id)}/waybill` },
] as const;

export default function OrderActionMenu({ orderId, flags }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const shown = items.filter((item) => !("adminOnly" in item && item.adminOnly) || flags.canEdit);

  return (
    <div ref={ref} className="relative inline-block text-left">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Actions for order ${orderId}`}
        className="rounded-lg border border-stone-200 p-1.5 text-stone-600 hover:border-orange-300 hover:bg-orange-50"
      >
        <MoreVertical className="h-4 w-4" />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 z-30 mt-1 w-52 overflow-hidden rounded-xl border border-stone-200 bg-white py-1 shadow-xl"
        >
          {shown.map((item, index) => {
            const Icon = item.icon;
            const previous = shown[index - 1];
            /* Separators follow the screenshot's grouping: view/edit first,
               then money, then the two invoice outputs, then the waybill. */
            const divider =
              previous &&
              (item.key === "payments" || item.key === "print-invoice" || item.key === "waybill");
            const last = index === shown.length - 1;
            return (
              <div key={item.key}>
                {divider && <div className="my-1 border-t border-stone-100" />}
                {last && index > 0 && <div className="my-1 border-t border-stone-100" />}
                <Link
                  role="menuitem"
                  href={item.href(orderId)}
                  onClick={() => setOpen(false)}
                  className="flex items-center gap-2.5 px-3 py-2 text-sm text-cocoa-800 hover:bg-orange-50"
                >
                  <Icon className="h-4 w-4 text-stone-400" />
                  {item.label}
                </Link>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
