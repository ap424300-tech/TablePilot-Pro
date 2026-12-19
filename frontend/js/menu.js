/* Customer QR Menu & Order Tracking App */
const params = new URLSearchParams(location.search);
const rawTable = Number(params.get("table"));
const qrToken = (params.get("t") || "").trim();
const initialTrack = (params.get("track") || "").trim().toUpperCase();

const state = {
  table: Number.isInteger(rawTable) && rawTable >= 1 ? rawTable : null,
  tableInfo: null,
  restaurant: {
    restaurant_name: "Kesari Cafe",
    currency_symbol: "₹",
    gst_rate: 5,
    service_charge_rate: 0,
    accepting_orders: true,
    announcement: "",
  },
  categories: [],
  menu: [],
  cart: {}, // { [itemId]: { qty, note } }
  activeCategory: "All",
  diet: "all",
  availableOnly: false,
  sort: "recommended",
  search: "",
  trackedCodes: [],
  pollTimer: null,
};

const STORAGE_ORDERS_KEY = () => `tp-orders-${state.table || "guest"}`;
const STORAGE_CART_KEY = () => `tp-cart-${state.table || "guest"}`;

const TIMELINE_STEPS = ["New", "Accepted", "Preparing", "Ready", "Served"];

function loadLocalState() {
  try {
    state.trackedCodes = JSON.parse(localStorage.getItem(STORAGE_ORDERS_KEY())) || [];
  } catch {
    state.trackedCodes = [];
  }
  if (initialTrack && !state.trackedCodes.includes(initialTrack)) {
    state.trackedCodes.unshift(initialTrack);
  }
  try {
    state.cart = JSON.parse(localStorage.getItem(STORAGE_CART_KEY())) || {};
  } catch {
    state.cart = {};
  }
}

function saveCart() {
  try {
    localStorage.setItem(STORAGE_CART_KEY(), JSON.stringify(state.cart));
  } catch {}
}

function saveTrackedCodes() {
  try {
    localStorage.setItem(STORAGE_ORDERS_KEY(), JSON.stringify(state.trackedCodes.slice(0, 12)));
  } catch {}
}

async function init() {
  loadLocalState();
  try {
    const rest = await api("/api/public/restaurant");
    state.restaurant = { ...state.restaurant, ...rest };
    setCurrencySymbol(rest.currency_symbol);
    applyRestaurantBranding();
  } catch (err) {
    toast("Could not load restaurant details.", "error");
  }

  if (!state.table) {
    await renderTableGate();
    if (initialTrack) await refreshTrackedOrders();
    return;
  }

  try {
    const tables = await api("/api/tables/public");
    const found = tables.find((t) => t.table_number === state.table);
    if (!found) {
      toast(`Table ${state.table} is not currently active. Choose another table.`, "warning");
      await renderTableGate(tables);
      return;
    }
    state.tableInfo = found;
    $("#tableBadge").textContent = `${found.label || "Table " + found.table_number}${found.zone ? " · " + found.zone : ""}`;
    $("#tableBadge").hidden = false;
  } catch {
    $("#tableBadge").textContent = `Table ${state.table}`;
    $("#tableBadge").hidden = false;
  }

  $("#menuApp").hidden = false;
  $("#tableGate").hidden = true;
  bindControls();
  await refreshAll();
  state.pollTimer = setInterval(() => {
    refreshTrackedOrders().catch(() => {});
  }, 6000);
}

function applyRestaurantBranding() {
  const r = state.restaurant;
  document.title = `${r.restaurant_name} — Digital QR Menu`;
  $("#restName").textContent = r.restaurant_name;
  $("#restHours").textContent = r.opening_hours || "";
  const bar = $("#announcementBar");
  if (!r.accepting_orders) {
    bar.textContent = "Ordering is temporarily paused. Please ask your server for assistance.";
    bar.className = "announcement-bar paused";
    bar.hidden = false;
  } else if (r.announcement) {
    bar.textContent = r.announcement;
    bar.className = "announcement-bar";
    bar.hidden = false;
  } else {
    bar.hidden = true;
  }
}

async function renderTableGate(preloadedTables = null) {
  $("#menuApp").hidden = true;
  $("#tableGate").hidden = false;
  let tables = preloadedTables;
  if (!tables) {
    try {
      tables = await api("/api/tables/public");
    } catch {
      tables = [];
    }
  }
  const grid = $("#gateTableGrid");
  if (!tables.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><strong>Enter your table number below</strong></div>`;
    return;
  }
  grid.innerHTML = tables
    .map(
      (t) => `
      <a class="table-tile" href="/menu.html?table=${encodeURIComponent(t.table_number)}">
        <strong>${esc(t.label || "Table " + t.table_number)}</strong>
        <span>${esc(t.zone || "Main Hall")} · ${t.capacity} seats</span>
      </a>
    `
    )
    .join("");
  $("#gateForm").onsubmit = (e) => {
    e.preventDefault();
    const num = Number($("#gateTableInput").value);
    if (!Number.isInteger(num) || num < 1) return;
    location.href = `/menu.html?table=${encodeURIComponent(num)}`;
  };
}

async function refreshAll() {
  try {
    const [cats, menu] = await Promise.all([api("/api/categories"), api("/api/menu")]);
    state.categories = cats;
    state.menu = menu;
    // Prune cart entries for deleted/unavailable items? Keep showing them flagged in cart!
    renderChips();
    renderMenu();
    renderCart();
  } catch (err) {
    toast(err.message || "Failed to load menu.", "error");
  }
  await refreshTrackedOrders();
}

function renderChips() {
  const catNames = ["All", ...state.categories.map((c) => c.name)];
  const extraCats = state.menu.map((m) => m.category).filter((c) => c && !catNames.includes(c));
  const allCats = [...catNames, ...new Set(extraCats)];
  $("#catChips").innerHTML = allCats
    .map(
      (c) => `<button type="button" class="chip ${c === state.activeCategory ? "active" : ""}" data-cat="${esc(c)}">${esc(c)}</button>`
    )
    .join("");
}

function filteredMenu() {
  const q = state.search.trim().toLowerCase();
  let items = state.menu.filter((m) => {
    if (state.activeCategory !== "All" && m.category !== state.activeCategory) return false;
    if (state.availableOnly && !m.available) return false;
    if (state.diet === "veg" && !m.is_veg) return false;
    if (state.diet === "vegan" && !m.is_vegan) return false;
    if (state.diet === "gf" && !m.is_gluten_free) return false;
    if (state.diet === "spicy" && (m.spicy || 0) < 1) return false;
    if (state.diet === "featured" && !m.is_featured) return false;
    if (q) {
      const hay = `${m.name} ${m.description} ${m.category} ${m.allergens}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (state.sort === "price_asc") items = [...items].sort((a, b) => a.price - b.price);
  else if (state.sort === "price_desc") items = [...items].sort((a, b) => b.price - a.price);
  else if (state.sort === "prep") items = [...items].sort((a, b) => (a.prep_time_min || 15) - (b.prep_time_min || 15));
  return items;
}

function qtyBtnHtml(item) {
  const entry = state.cart[item.id];
  if (!item.available) {
    return `<span class="badge badge-muted">Sold out</span>`;
  }
  if (!entry || entry.qty <= 0) {
    return `<button type="button" class="btn btn-primary btn-sm" data-add="${item.id}">+ Add</button>`;
  }
  return `
    <span class="qty-control" aria-label="Quantity for ${esc(item.name)}">
      <button type="button" data-dec="${item.id}" aria-label="Remove one">−</button>
      <span>${entry.qty}</span>
      <button type="button" data-inc="${item.id}" aria-label="Add one">+</button>
    </span>
  `;
}

function renderMenu() {
  const items = filteredMenu();
  const container = $("#menuList");
  if (!items.length) {
    container.innerHTML = `<div class="empty-state"><strong>No dishes match your filters</strong>Try clearing your search or selecting another category.</div>`;
    return;
  }

  // Group by category when showing recommended order
  const shouldGroup = state.sort === "recommended" && state.activeCategory === "All";
  const renderCard = (m) => `
    <article class="dish-item ${m.available ? "" : "sold-out"}">
      ${dishVisualHtml(m)}
      <div class="dish-content">
        <div class="dish-top">
          <h3 class="dish-name">
            <span class="veg-mark ${m.is_veg ? "" : "nonveg"}" title="${m.is_veg ? "Vegetarian" : "Non-vegetarian"}"></span>
            ${esc(m.name)}
          </h3>
          <span class="price-tag">${money(m.price)}</span>
        </div>
        ${m.description ? `<p class="dish-desc-sm">${esc(m.description)}</p>` : ""}
        <div class="dish-tags">
          ${m.is_featured ? `<span class="badge badge-featured">Popular</span>` : ""}
          ${m.is_vegan ? `<span class="badge badge-vegan">Vegan</span>` : ""}
          ${m.is_gluten_free ? `<span class="badge badge-gf">GF</span>` : ""}
          ${m.spicy >= 2 ? `<span class="badge badge-spicy">🌶️🌶️ Very spicy</span>` : m.spicy === 1 ? `<span class="badge badge-spicy">🌶️ Spicy</span>` : ""}
          <span class="badge badge-muted">~${m.prep_time_min || 15} min</span>
          ${m.calories ? `<span class="badge badge-muted">${m.calories} kcal</span>` : ""}
        </div>
        <div class="dish-footer">
          <span class="allergen-text">${m.allergens ? "Allergens: " + esc(m.allergens) : "No listed allergens"}</span>
          ${qtyBtnHtml(m)}
        </div>
      </div>
    </article>
  `;

  if (!shouldGroup) {
    container.innerHTML = `<div class="menu-list">${items.map(renderCard).join("")}</div>`;
    return;
  }

  const groups = new Map();
  items.forEach((m) => {
    const key = m.category || "Menu";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  });

  let html = "";
  for (const [catName, list] of groups.entries()) {
    html += `
      <div class="category-heading">
        <h2>${esc(catName)}</h2>
        <span>${list.length} item${list.length === 1 ? "" : "s"}</span>
      </div>
      <div class="menu-list">${list.map(renderCard).join("")}</div>
    `;
  }
  container.innerHTML = html;
}

function calcBill(subtotal) {
  const gstRate = Number(state.restaurant.gst_rate || 0);
  const scRate = Number(state.restaurant.service_charge_rate || 0);
  const tax = Math.round((subtotal * gstRate) / 100);
  const service = Math.round((subtotal * scRate) / 100);
  return { subtotal, gstRate, tax, scRate, service, total: subtotal + tax + service };
}

function renderCart() {
  const lines = [];
  let itemCount = 0;
  let subtotal = 0;
  for (const [idStr, entry] of Object.entries(state.cart)) {
    const item = state.menu.find((m) => m.id === Number(idStr));
    if (!item || !entry || entry.qty <= 0) continue;
    itemCount += entry.qty;
    subtotal += item.price * entry.qty;
    lines.push({ item, ...entry });
  }

  $("#cartCountBadge").textContent = `${itemCount} item${itemCount === 1 ? "" : "s"}`;

  if (!lines.length) {
    $("#cartLines").innerHTML = `<div class="empty-state" style="padding:20px 14px"><strong>Your cart is empty</strong>Add dishes from the menu to start your order.</div>`;
  } else {
    $("#cartLines").innerHTML = lines
      .map(
        ({ item, qty, note }) => `
        <div class="cart-line">
          <div class="cart-line-top">
            <span class="cart-line-name">${esc(item.name)}${!item.available ? ` <span class="badge badge-spicy">Sold out</span>` : ""}</span>
            <span class="qty-control">
              <button type="button" data-dec="${item.id}">−</button>
              <span>${qty}</span>
              <button type="button" data-inc="${item.id}">+</button>
            </span>
            <span class="cart-line-price">${money(item.price * qty)}</span>
          </div>
          <div class="cart-line-note">
            <input type="text" maxlength="120" value="${esc(note || "")}" placeholder="Dish note (e.g. no onion)" data-item-note="${item.id}">
          </div>
        </div>
      `
      )
      .join("");
  }

  const bill = calcBill(subtotal);
  $("#cartBill").innerHTML = `
    <div class="bill-row"><span>Subtotal</span><span>${money(bill.subtotal)}</span></div>
    ${bill.gstRate > 0 ? `<div class="bill-row"><span>GST (${bill.gstRate}%)</span><span>${money(bill.tax)}</span></div>` : ""}
    ${bill.scRate > 0 ? `<div class="bill-row"><span>Service charge (${bill.scRate}%)</span><span>${money(bill.service)}</span></div>` : ""}
    <div class="bill-row bill-total"><span>Total</span><span>${money(bill.total)}</span></div>
  `;

  const placeBtn = $("#placeOrderBtn");
  placeBtn.disabled = !lines.length || !state.restaurant.accepting_orders;
  placeBtn.textContent = state.restaurant.accepting_orders ? `Place order · ${money(bill.total)}` : "Ordering paused";

  const mobBar = $("#mobileCartBar");
  if (itemCount > 0) {
    mobBar.classList.add("visible");
    $("#mobileCartSummary").textContent = `${itemCount} item${itemCount === 1 ? "" : "s"} · ${money(bill.total)}`;
  } else {
    mobBar.classList.remove("visible");
    $("#cartCard").classList.remove("mobile-open");
  }
}

async function refreshTrackedOrders() {
  const wrap = $("#ordersStrip");
  if (!state.trackedCodes.length) {
    wrap.innerHTML = "";
    return;
  }
  const results = await Promise.all(
    state.trackedCodes.slice(0, 6).map((code) => api(`/api/track/${encodeURIComponent(code)}`).catch(() => null))
  );
  const valid = results.filter(Boolean);
  if (!valid.length) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = valid
    .map((o) => {
      const isCancelled = o.status === "Rejected" || o.status === "Cancelled";
      const stepIdx = o.status === "Paid" ? 4 : TIMELINE_STEPS.indexOf(o.status);
      return `
      <div class="track-card">
        <div class="track-head">
          <div>
            <span class="track-code">${esc(o.code)}</span>
            <span style="font-size:12.5px;color:var(--ink-muted);margin-left:8px">Table ${o.table_no} · ${money(o.total)} · ${formatTimeAgo(o.created)}</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            <span class="status-badge status-${esc(o.status)}">${esc(o.status)}</span>
            <button type="button" class="btn btn-ghost btn-sm" data-dismiss-track="${esc(o.code)}" title="Hide from view">✕</button>
          </div>
        </div>
        <div class="track-items">${o.items.map((it) => `${it.qty} × ${esc(it.item_name)}${it.item_notes ? ` <em>(${esc(it.item_notes)})</em>` : ""}`).join(", ")}</div>
        ${
          isCancelled
            ? `<div style="font-size:12.5px;color:var(--danger);font-weight:600">Reason: ${esc(o.rejection_reason || "Cancelled by restaurant")}</div>`
            : `<div class="timeline">${TIMELINE_STEPS.map((st, idx) => {
                const cls = idx < stepIdx ? "done" : idx === stepIdx ? "active" : "";
                return `<div class="tl-step ${cls}"><div class="tl-bar"></div>${esc(st)}</div>`;
              }).join("")}</div>`
        }
      </div>
      `;
    })
    .join("");
}

function adjustCart(itemId, delta) {
  const item = state.menu.find((m) => m.id === itemId);
  if (!item) return;
  const cur = state.cart[itemId] || { qty: 0, note: "" };
  const nextQty = Math.min(50, cur.qty + delta);
  if (nextQty <= 0) {
    delete state.cart[itemId];
  } else {
    state.cart[itemId] = { ...cur, qty: nextQty };
  }
  saveCart();
  renderMenu();
  renderCart();
}

function openServiceRequestModal() {
  openModal({
    title: `Service request — Table ${state.table}`,
    bodyHtml: `
      <p style="margin:0 0 14px;color:var(--ink-soft);font-size:14px">Need assistance? Choose a request and our floor team will be notified right away.</p>
      <div class="field">
        <label for="callKind">Request type</label>
        <select class="select" id="callKind">
          <option value="Waiter">Call waiter</option>
          <option value="Bill">Request the bill</option>
          <option value="Water">Drinking water</option>
          <option value="Cutlery">Extra plates / cutlery</option>
          <option value="Help">General assistance</option>
        </select>
      </div>
      <div class="field">
        <label for="callNote">Optional note</label>
        <input class="input" id="callNote" maxlength="160" placeholder="e.g. Split bill by 2, warm water">
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-modal-close>Cancel</button>
        <button type="button" class="btn btn-primary" id="sendCallBtn">Send request</button>
      </div>
    `,
    onMount(el, close) {
      el.querySelector("#sendCallBtn").onclick = async () => {
        const btn = el.querySelector("#sendCallBtn");
        btn.disabled = true;
        try {
          const res = await api("/api/calls", "POST", {
            table_number: state.table,
            kind: el.querySelector("#callKind").value,
            note: el.querySelector("#callNote").value,
          });
          toast(res.message || "Request sent! Our team will be right with you.", "success");
          close();
        } catch (err) {
          toast(err.message, "error");
          btn.disabled = false;
        }
      };
    },
  });
}

function openTrackLookupModal() {
  openModal({
    title: "Track an order",
    bodyHtml: `
      <p style="margin:0 0 14px;color:var(--ink-soft);font-size:14px">Enter the order code shown after checkout to view live status updates.</p>
      <div class="field">
        <label for="lookupCode">Order code</label>
        <input class="input" id="lookupCode" placeholder="e.g. TP-A1B2C3D4" autocomplete="off">
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-modal-close>Close</button>
        <button type="button" class="btn btn-primary" id="lookupBtn">Track order</button>
      </div>
    `,
    onMount(el, close) {
      el.querySelector("#lookupBtn").onclick = async () => {
        const code = el.querySelector("#lookupCode").value.trim().toUpperCase();
        if (!code) return toast("Enter an order code.", "error");
        try {
          const ord = await api(`/api/track/${encodeURIComponent(code)}`);
          if (!state.trackedCodes.includes(ord.code)) {
            state.trackedCodes.unshift(ord.code);
            saveTrackedCodes();
          }
          await refreshTrackedOrders();
          toast(`Order ${ord.code} is currently ${ord.status}.`, "success");
          close();
          scrollTo({ top: 0, behavior: "smooth" });
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

async function placeOrder() {
  const items = Object.entries(state.cart)
    .filter(([, entry]) => entry && entry.qty > 0)
    .map(([id, entry]) => ({
      menu_item_id: Number(id),
      quantity: entry.qty,
      notes: entry.note || "",
    }));
  if (!items.length) return toast("Add at least one dish first.", "warning");

  const btn = $("#placeOrderBtn");
  btn.disabled = true;
  btn.textContent = "Placing order…";
  try {
    const payload = {
      table_number: state.table,
      items,
      notes: $("#orderNotes").value,
      customer_name: $("#customerName").value,
    };
    if (qrToken) payload.qr_token = qrToken;
    const res = await api("/api/orders", "POST", payload);
    state.trackedCodes.unshift(res.order_code);
    state.trackedCodes = [...new Set(state.trackedCodes)];
    saveTrackedCodes();
    state.cart = {};
    saveCart();
    $("#orderNotes").value = "";
    $("#customerName").value = "";
    $("#cartCard").classList.remove("mobile-open");
    toast(`Order ${res.order_code} placed!`, "success", 4500);
    await refreshAll();
    scrollTo({ top: 0, behavior: "smooth" });
  } catch (err) {
    toast(err.message, "error");
  } finally {
    renderCart();
  }
}

function bindControls() {
  $("#searchInput").addEventListener(
    "input",
    debounce((e) => {
      state.search = e.target.value;
      renderMenu();
    }, 120)
  );
  $("#sortSelect").addEventListener("change", (e) => {
    state.sort = e.target.value;
    renderMenu();
  });
  $("#serviceReqBtn").addEventListener("click", openServiceRequestModal);
  $("#trackBtn").addEventListener("click", openTrackLookupModal);
  $("#placeOrderBtn").addEventListener("click", placeOrder);
  $("#mobileCartBar").addEventListener("click", () => {
    $("#cartCard").classList.toggle("mobile-open");
  });
  $("#closeCartBtn").addEventListener("click", () => {
    $("#cartCard").classList.remove("mobile-open");
  });
  $("#clearCartBtn").addEventListener("click", async () => {
    if (!Object.keys(state.cart).length) return;
    const ok = await confirmDialog({ title: "Clear cart", message: "Remove all items from your cart?", confirmText: "Clear cart", danger: true });
    if (ok) {
      state.cart = {};
      saveCart();
      renderMenu();
      renderCart();
    }
  });

  document.addEventListener("click", (e) => {
    const catBtn = e.target.closest("[data-cat]");
    if (catBtn) {
      state.activeCategory = catBtn.dataset.cat;
      renderChips();
      renderMenu();
      return;
    }
    const dietBtn = e.target.closest("[data-diet]");
    if (dietBtn) {
      state.diet = dietBtn.dataset.diet;
      $$("[data-diet]").forEach((b) => b.classList.toggle("active", b === dietBtn));
      renderMenu();
      return;
    }
    const availBtn = e.target.closest("#availOnlyBtn");
    if (availBtn) {
      state.availableOnly = !state.availableOnly;
      availBtn.classList.toggle("active", state.availableOnly);
      renderMenu();
      return;
    }
    const addBtn = e.target.closest("[data-add]");
    if (addBtn) return adjustCart(Number(addBtn.dataset.add), 1);
    const incBtn = e.target.closest("[data-inc]");
    if (incBtn) return adjustCart(Number(incBtn.dataset.inc), 1);
    const decBtn = e.target.closest("[data-dec]");
    if (decBtn) return adjustCart(Number(decBtn.dataset.dec), -1);
    const dismissBtn = e.target.closest("[data-dismiss-track]");
    if (dismissBtn) {
      const code = dismissBtn.dataset.dismissTrack;
      state.trackedCodes = state.trackedCodes.filter((c) => c !== code);
      saveTrackedCodes();
      refreshTrackedOrders();
    }
  });

  document.addEventListener("input", (e) => {
    const noteEl = e.target.closest("[data-item-note]");
    if (noteEl) {
      const id = Number(noteEl.dataset.itemNote);
      if (state.cart[id]) {
        state.cart[id].note = noteEl.value.slice(0, 120);
        saveCart();
      }
    }
  });
}

init();
