"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Download, Printer, Receipt } from "lucide-react";

/*
 * Toolbar for the invoice.
 *
 * Download saves the invoice as an HTML file. That is a deliberate choice over
 * adding a PDF library: the browser can already save or print this page, and a
 * new dependency for that would be a bigger change than the job needs.
 */

type Props = {
  orderId: string;
  pos: boolean;
  downloadFilename: string;
};

function invoicePath(orderId: string, query: string) {
  return `/admin/orders/${encodeURIComponent(orderId)}/invoice${query}`;
}

export default function InvoiceToolbar({ orderId, pos, downloadFilename }: Props) {
  /*
   * "Print Invoice" and "Print Waybill" open a page with ?print=1, which lands
   * here. Starting the browser's print dialog on arrival is what makes those
   * menu entries feel like the screenshot. A short delay lets the layout settle
   * so the preview is not blank.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!new URLSearchParams(window.location.search).has("print")) return;
    const timer = window.setTimeout(() => window.print(), 350);
    return () => window.clearTimeout(timer);
  }, []);

  function download() {
    /*
     * The visible invoice is the document, so its own markup is what gets
     * saved. Copying the node instead of fetching it again means the file
     * matches exactly what is on screen.
     */
    const article = document.getElementById("invoice");
    if (!article) return;
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Invoice ${orderId}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; margin: 32px; color: #3b2f2a; }
  table { border-collapse: collapse; width: 100%; }
  tfoot tr td { padding: 4px 0; }
  .tabular-nums { font-variant-numeric: tabular-nums; }
</style>
</head>
<body>${article.innerHTML}</body>
</html>`;
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = downloadFilename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
      <Link
        href={invoicePath(orderId, "")}
        className="rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm font-medium text-cocoa-800 hover:border-orange-300"
      >
        Back to order
      </Link>

      <div className="flex flex-wrap gap-2">
        <Link
          href={invoicePath(orderId, pos ? "" : "?format=pos")}
          className="inline-flex items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm font-medium text-cocoa-800 hover:border-orange-300"
        >
          <Receipt className="h-4 w-4" />
          {pos ? "Full invoice" : "POS receipt"}
        </Link>
        <Link
          href={invoicePath(orderId, "?print=1")}
          className="inline-flex items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 py-2 text-sm font-medium text-cocoa-800 hover:border-orange-300"
        >
          <Printer className="h-4 w-4" />
          Print
        </Link>
        <button
          type="button"
          onClick={download}
          className="inline-flex items-center gap-2 rounded-xl bg-[#ff8200] px-3 py-2 text-sm font-semibold text-white hover:bg-[#e87700]"
        >
          <Download className="h-4 w-4" />
          Download
        </button>
      </div>
    </div>
  );
}
