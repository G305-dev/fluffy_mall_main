(() => {
  const DB_NAME = "fluffy-pos-offline";
  const DB_VERSION = 2;
  window.addEventListener("online", () => window.location.reload(), { once: true });
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const paymentLabel = method => ({ bank: "Bank transfer", card: "Card / POS", paystack: "Paystack", cash: "Cash (historical)" })[method] || "Not recorded";
  const money = (value) => `₦${Number(value || 0).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const date = (value) => {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? "Unknown" : parsed.toLocaleString("en-NG");
  };
  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("catalog")) db.createObjectStore("catalog", { keyPath: "id" });
        if (!db.objectStoreNames.contains("pending-sales")) {
          const sales = db.createObjectStore("pending-sales", { keyPath: "key" });
          sales.createIndex("createdAt", "createdAt");
        }
        if (!db.objectStoreNames.contains("orders-snapshot")) db.createObjectStore("orders-snapshot", { keyPath: "id" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Could not open local order storage."));
    });
  }
  function read(db, store) {
    return new Promise((resolve, reject) => {
      const request = db.transaction(store, "readonly").objectStore(store).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error || new Error("Could not read saved data."));
    });
  }
  function renderOrders(snapshot) {
    const root = document.getElementById("orders");
    const sync = document.getElementById("sync-time");
    const input = document.getElementById("search");
    const channel = document.getElementById("channel");
    const requestedChannel = new URLSearchParams(location.search).get("channel");
    if (["website", "pos", "admin"].includes(requestedChannel)) channel.value = requestedChannel;
    if (!snapshot) {
      sync.textContent = "No saved orders on this desktop. Connect to the internet and open Orders once to save a view.";
      root.innerHTML = '<p class="empty">No offline order snapshot is available.</p>';
      return;
    }
    sync.textContent = `Last saved ${date(snapshot.syncedAt)}${snapshot.truncated ? " · Showing the 500 most recent orders" : ""}`;
    const orders = Array.isArray(snapshot.orders) ? snapshot.orders : [];
    const draw = () => {
      const query = input.value.trim().toLowerCase();
      const source = channel.value;
      const filtered = orders.filter((order) => {
        if (source !== "all" && (order.channel || "website") !== source) return false;
        const haystack = [order.id, order.customer?.name, ...(order.items || []).map((item) => item.name)].join(" ").toLowerCase();
        return !query || haystack.includes(query);
      });
      if (!filtered.length) { root.innerHTML = '<p class="empty">No saved orders match this search.</p>'; return; }
      root.innerHTML = `<table><thead><tr><th>Order</th><th>Date</th><th>Customer</th><th>Items</th><th>Total</th><th>Payment</th><th>Status</th></tr></thead><tbody>${filtered.map((order) => {
        const items = (order.items || []).map((item) => `${item.qty} × ${item.name}${item.variantName ? ` (${item.variantName})` : ""}`).join(", ") || "No items";
        const channelLabel = order.channel === "pos" ? "POS" : order.channel === "admin" ? "Admin entered" : "Website";
        return `<tr><td><strong>${esc(order.id)}</strong><br><span class="tag">${esc(channelLabel)}</span></td><td>${esc(date(order.createdAt))}</td><td>${esc(order.customer?.name)}</td><td>${esc(items)}</td><td>${esc(money(order.total))}</td><td>${esc(paymentLabel(order.payment?.method))} · ${esc(order.payment?.status)}</td><td>${esc(String(order.status || "").replaceAll("_", " "))}</td></tr>`;
      }).join("")}</tbody></table>`;
    };
    input.addEventListener("input", draw);
    channel.addEventListener("change", draw);
    draw();
  }
  function renderPending(sales) {
    const root = document.getElementById("pending-sales");
    if (!sales.length) { root.innerHTML = '<p class="empty">No POS sales are waiting to sync.</p>'; return; }
    root.innerHTML = sales.map((sale) => `<article><strong>${esc(sale.summary?.customerName || "Walk-in customer")}</strong> · ${esc(date(sale.createdAt))}<br>${esc((sale.summary?.items || []).map((item) => `${item.qty} × ${item.name}`).join(", "))}<br>${esc(money(sale.summary?.total))} · ${esc(paymentLabel(sale.body?.paymentMethod))} · <span class="tag pending">${esc(sale.status === "needs_review" ? "Needs review after sync" : "Pending sync")}</span>${sale.lastError ? `<br><span class="muted">${esc(sale.lastError)}</span>` : ""}</article>`).join("");
  }
  openDb().then(async (db) => {
    try {
      const [snapshots, sales] = await Promise.all([read(db, "orders-snapshot"), read(db, "pending-sales")]);
      renderOrders(snapshots.find((item) => item.id === "current") || null);
      renderPending(sales.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))));
    } finally { db.close(); }
  }).catch(() => {
    document.getElementById("sync-time").textContent = "Offline order storage is unavailable in this browser.";
    document.getElementById("orders").innerHTML = '<p class="empty">Reconnect to the internet and open Orders to prepare this desktop for offline viewing.</p>';
    document.getElementById("pending-sales").innerHTML = '<p class="empty">Could not read pending POS sales.</p>';
  });
})();
