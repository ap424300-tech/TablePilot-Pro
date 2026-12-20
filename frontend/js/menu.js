/* Customer QR Menu, Delivery & Order Tracking App */
const params = new URLSearchParams(location.search);
const rawTable = Number(params.get("table"));
const rawMode = (params.get("mode") || "").trim().toLowerCase();
const qrToken = (params.get("t") || "").trim();
const initialTrack = (params.get("track") || "").trim().toUpperCase();

const state = {
  orderType: rawMode === "delivery" ? "delivery" : "dine_in",
  table: Number.isInteger(rawTable) && rawTable >= 1 ? rawTable : null,
  tableInfo: null,
  restaurant: {
    restaurant_name: "Kesari Cafe",
    currency_symbol: "₹",
    gst_rate: 5,
    service_charge_rate: 0,
    accepting_orders: true,
    announcement: "",
    delivery_enabled: true,
    delivery_fee: 40,
    free_delivery_above: 499,
    delivery_min_order: 150,
    delivery_eta_min: 35,
    delivery_max_km: 5,
    allow_pay_before: true,
    allow_pay_after: true,
    upi_id: "",
    upi_qr_enabled: false,
    razorpay_enabled: false,
    razorpay_key_id: "",
    gps_guard_enabled: false,
    gps_guard_configured: false,
    gps_guard_require_dine_in: true,
    gps_guard_require_delivery: true,
    gps_radius_m: 100,
    gps_max_accuracy_m: 200,
    restaurant_lat: null,
    restaurant_lng: null,
  },
  gps: {
    status: "idle", // idle | checking | ok | blocked | error | unsupported
    lat: null,
    lng: null,
    accuracy: null,
    distance_m: null,
    distance_label: "",
    max_distance_label: "",
    required: false,
    verified: false,
    allowed: true,
    message: "",
  },
  categories: [],
  menu: [],
  cart: {}, // { [itemId]: { qty, note } }
  paymentTiming: "after",
  activeCategory: "All",
  diet: "all",
  availableOnly: false,
  sort: "recommended",
  search: "",
  trackedCodes: [],
  pollTimer: null,
};

const STORAGE_ORDERS_KEY = () => `tp-orders-${state.orderType === "delivery" ? "delivery" : state.table || "guest"}`;
const STORAGE_CART_KEY = () => `tp-cart-shared`;
const STORAGE_DELIVERY_KEY = "tp-delivery-profile";

const DINE_IN_STEPS = ["New", "Accepted", "Preparing", "Ready", "Served"];
const DELIVERY_STEPS = ["New", "Accepted", "Preparing", "Ready", "Out for Delivery", "Delivered"];

function isGpsRequiredNow() {
  const r = state.restaurant;
  if (!r.gps_guard_enabled || !r.gps_guard_configured) return false;
  return state.orderType === "delivery" ? Boolean(r.gps_guard_require_delivery) : Boolean(r.gps_guard_require_dine_in);
}

function loadDeliveryProfile() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_DELIVERY_KEY) || "null");
    if (!saved) return;
    if (saved.name && $("#customerName")) $("#customerName").value = saved.name;
    if (saved.phone && $("#customerPhone")) $("#customerPhone").value = saved.phone;
    if (saved.address && $("#deliveryAddress")) $("#deliveryAddress").value = saved.address;
    if (saved.landmark && $("#deliveryLandmark")) $("#deliveryLandmark").value = saved.landmark;
  } catch {}
}

function saveDeliveryProfile() {
  try {
    localStorage.setItem(
      STORAGE_DELIVERY_KEY,
      JSON.stringify({
        name: $("#customerName")?.value.trim() || "",
        phone: $("#customerPhone")?.value.trim() || "",
        address: $("#deliveryAddress")?.value.trim() || "",
        landmark: $("#deliveryLandmark")?.value.trim() || "",
      })
    );
  } catch {}
}

function loadLocalState() {
  try {
    const merged = new Set([
      ...(JSON.parse(localStorage.getItem("tp-orders-delivery")) || []),
      ...(state.table ? JSON.parse(localStorage.getItem(`tp-orders-${state.table}`)) || [] : []),
      ...(JSON.parse(localStorage.getItem(STORAGE_ORDERS_KEY())) || []),
    ]);
    state.trackedCodes = [...merged];
  } catch {
    state.trackedCodes = [];
  }
  if (initialTrack && !state.trackedCodes.includes(initialTrack)) {
    state.trackedCodes.unshift(initialTrack);
  }
  try {
    const shared = JSON.parse(localStorage.getItem(STORAGE_CART_KEY()));
    if (shared && typeof shared === "object") {
      state.cart = shared;
    } else if (state.table) {
      state.cart = JSON.parse(localStorage.getItem(`tp-cart-${state.table}`)) || {};
    }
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
  } catch {
    toast("Could not load restaurant details.", "error");
  }

  if (state.orderType === "delivery" && !state.restaurant.delivery_enabled) {
    toast("Home delivery is currently paused. Please select a table for dine-in.", "warning");
    state.orderType = "dine_in";
  }

  // Delivery mode skips the table picker gate
  if (state.orderType === "delivery") {
    enterMenuApp();
    return;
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
  } catch {}

  enterMenuApp();
}

let _controlsBound = false;
async function enterMenuApp() {
  $("#menuApp").hidden = false;
  $("#tableGate").hidden = true;
  loadDeliveryProfile();
  applyOrderTypeUI();
  if (!_controlsBound) {
    bindControls();
    _controlsBound = true;
  }
  await refreshAll();
  if (isGpsRequiredNow()) {
    verifyGpsLocation({ silent: true });
  } else {
    renderGpsUI();
  }
  if (!state.pollTimer) {
    state.pollTimer = setInterval(() => {
      refreshTrackedOrders().catch(() => {});
    }, 6000);
  }
}

function applyOrderTypeUI() {
  const isDelivery = state.orderType === "delivery";
  const delEnabled = Boolean(state.restaurant.delivery_enabled);

  // Header & cart mode switches
  $("#headerModeSwitch").hidden = !delEnabled;
  $("#cartModeTabs").hidden = !delEnabled;
  $$("[data-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === state.orderType);
  });

  // Badge in header
  const badge = $("#tableBadge");
  if (isDelivery) {
    badge.textContent = `🛵 Delivery · ~${state.restaurant.delivery_eta_min || 35} min`;
    badge.hidden = false;
  } else if (state.tableInfo) {
    badge.textContent = `${state.tableInfo.label || "Table " + state.tableInfo.table_number}${state.tableInfo.zone ? " · " + state.tableInfo.zone : ""}`;
    badge.hidden = false;
  } else if (state.table) {
    badge.textContent = `Table ${state.table}`;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }

  // Service request button only applies to dine-in
  $("#serviceReqBtn").hidden = isDelivery || !state.table;

  // Delivery checkout fields
  $("#deliveryFields").hidden = !isDelivery;
  $("#customerNameLabel").textContent = isDelivery ? "Your name *" : "Your name (optional)";
  applyPaymentTimingUI();

  renderGpsUI();
  renderCart();
}

function applyPaymentTimingUI() {
  const isDelivery = state.orderType === "delivery";
  const allowBefore = state.restaurant.allow_pay_before !== false;
  const allowAfter = state.restaurant.allow_pay_after !== false;

  if (state.paymentTiming === "before" && !allowBefore) state.paymentTiming = "after";
  if (state.paymentTiming === "after" && !allowAfter) state.paymentTiming = "before";

  const beforeBtn = $("#payBeforeBtn");
  const afterBtn = $("#payAfterBtn");
  const box = $("#payTimingBox");
  if (!box) return;

  beforeBtn.hidden = !allowBefore;
  afterBtn.hidden = !allowAfter;
  beforeBtn.classList.toggle("active", state.paymentTiming === "before");
  afterBtn.classList.toggle("active", state.paymentTiming === "after");

  $("#payBeforeHint").textContent = isDelivery ? "Prepaid / Online" : "Pay before meal";
  $("#payAfterHint").textContent = isDelivery ? "Pay on delivery" : "Pay at counter";

  const isBefore = state.paymentTiming === "before";
  $("#payBeforeFields").hidden = !isBefore;

  const method = $("#payMethodSelect")?.value || "UPI";
  const upiId = (state.restaurant.upi_id || "").trim();
  const upiBox = $("#upiInfoBox");
  const qrWrap = $("#cartUpiQrWrap");
  const qrSetup = $("#cartUpiSetupNote");
  const qrImg = $("#cartUpiQrImg");
  const qrLbl = $("#cartUpiQrLabel");

  // Compute current cart total for exact live UPI QR inside "Your order"
  let cartSub = 0;
  for (const [idStr, entry] of Object.entries(state.cart)) {
    const it = state.menu.find((m) => m.id === Number(idStr));
    if (it && entry && entry.qty > 0) cartSub += it.price * entry.qty;
  }
  const cartTotal = cartSub > 0 ? calcBill(cartSub).total : 0;

  if (upiBox) {
    if (isBefore && method === "UPI" && upiId) {
      $("#upiIdText").textContent = upiId;
      upiBox.hidden = false;
    } else {
      upiBox.hidden = true;
    }
  }
  if (qrWrap && qrImg && qrSetup) {
    if (isBefore && method === "UPI") {
      if (upiId && cartTotal >= 1) {
        const note = isDelivery ? "Delivery Order" : `Table ${state.table || ""}`.trim();
        const nextSrc = `/api/payments/upi-qr.svg?amount=${encodeURIComponent(cartTotal)}&note=${encodeURIComponent(note)}`;
        if (qrImg.dataset.src !== nextSrc) {
          qrImg.src = nextSrc;
          qrImg.dataset.src = nextSrc;
        }
        if (qrLbl) qrLbl.textContent = `Scan to pay ${money(cartTotal)} via GPay / PhonePe / Paytm`;
        qrWrap.hidden = false;
        qrSetup.hidden = true;
      } else if (upiId && cartTotal === 0) {
        qrWrap.hidden = true;
        qrSetup.hidden = true;
      } else {
        qrWrap.hidden = true;
        qrSetup.hidden = false;
      }
    } else {
      qrWrap.hidden = true;
      qrSetup.hidden = true;
    }
  }

  const eta = state.restaurant.delivery_eta_min || 35;
  if (isDelivery) {
    $("#cartDisclaimer").textContent = isBefore
      ? `Pay before dispatch (${method}) · Staff verifies payment · Est. ${eta} min.`
      : `Pay on delivery (Cash / UPI / Card) · Est. ${eta} min.`;
  } else {
    $("#cartDisclaimer").textContent = isBefore
      ? `Pay before your meal (${method}) · Staff confirms payment before serving.`
      : "Pay at the counter after your meal.";
  }
}

async function switchOrderMode(nextMode) {
  if (nextMode === state.orderType) return;
  if (nextMode === "delivery" && !state.restaurant.delivery_enabled) {
    toast("Home delivery is currently paused.", "warning");
    return;
  }
  if (nextMode === "dine_in" && !state.table) {
    state.orderType = "dine_in";
    await renderTableGate();
    return;
  }
  state.orderType = nextMode;
  applyOrderTypeUI();
  if (state.gps.lat !== null && state.gps.lng !== null) {
    await checkGpsWithServer(state.gps.lat, state.gps.lng, state.gps.accuracy);
  } else if (isGpsRequiredNow()) {
    verifyGpsLocation({ silent: true });
  } else {
    renderGpsUI();
  }
}

async function checkGpsWithServer(lat, lng, accuracy) {
  try {
    const res = await api("/api/gps/check", "POST", {
      order_type: state.orderType,
      lat,
      lng,
      accuracy,
    });
    state.gps = {
      status: res.allowed ? "ok" : "blocked",
      lat,
      lng,
      accuracy,
      distance_m: res.distance_m,
      distance_label: res.distance_label || "",
      max_distance_label: res.max_distance_label || "",
      required: res.required,
      verified: res.verified,
      allowed: res.allowed,
      message: res.reason,
    };
  } catch (err) {
    state.gps = {
      ...state.gps,
      status: "error",
      allowed: !isGpsRequiredNow(),
      message: err.message || "Could not verify GPS location.",
    };
  }
  renderGpsUI();
  renderCart();
}

function verifyGpsLocation({ silent = false } = {}) {
  if (!("geolocation" in navigator)) {
    state.gps = {
      ...state.gps,
      status: "unsupported",
      allowed: !isGpsRequiredNow(),
      message: "Your browser does not support GPS location.",
    };
    renderGpsUI();
    renderCart();
    return;
  }
  state.gps.status = "checking";
  state.gps.message = "Checking your GPS location…";
  renderGpsUI();
  renderCart();

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      const { latitude, longitude, accuracy } = pos.coords;
      await checkGpsWithServer(latitude, longitude, accuracy);
      if (!silent) {
        if (state.gps.allowed && state.gps.verified) toast("GPS location verified!", "success");
        else if (!state.gps.allowed) toast(state.gps.message, "error", 5000);
      }
    },
    (err) => {
      let msg = "Location permission was denied. Enable GPS in your browser settings to continue.";
      if (err.code === 2) msg = "GPS signal unavailable. Please move near a window and retry.";
      else if (err.code === 3) msg = "Location request timed out. Tap retry to try again.";
      state.gps = {
        ...state.gps,
        status: "error",
        allowed: !isGpsRequiredNow(),
        message: msg,
      };
      renderGpsUI();
      renderCart();
      if (!silent) toast(msg, "warning", 4500);
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
  );
}

function renderGpsUI() {
  const banner = $("#gpsBanner");
  const cartBox = $("#gpsCartBox");
  const r = state.restaurant;
  const required = isGpsRequiredNow();
  const isDelivery = state.orderType === "delivery";
  const showForDelivery = isDelivery && r.gps_guard_configured;

  if (!required && !showForDelivery) {
    banner.hidden = true;
    cartBox.hidden = true;
    return;
  }

  let cls = "warn";
  let text = "";
  let actionHtml = `<button type="button" class="btn btn-sm btn-dark" data-gps-verify>${state.gps.lat ? "Re-check GPS" : "Verify GPS"}</button>`;

  if (state.gps.status === "checking") {
    cls = "warn";
    text = "📍 Checking your GPS location against our zone…";
    actionHtml = "";
  } else if (state.gps.status === "ok" && state.gps.verified) {
    cls = "ok";
    text = isDelivery
      ? `✓ Delivery available · ${esc(state.gps.distance_label)} away (max ${esc(state.gps.max_distance_label || r.delivery_max_km + " km")})`
      : `✓ GPS Guard verified · ${esc(state.gps.distance_label)} from ${esc(r.restaurant_name)}`;
  } else if (state.gps.status === "blocked") {
    cls = "err";
    text = `✕ ${esc(state.gps.message)}`;
    if (!isDelivery && r.delivery_enabled) {
      actionHtml = `<div style="display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="btn btn-sm" data-gps-verify>Retry GPS</button><button type="button" class="btn btn-sm btn-primary" data-mode="delivery">Switch to Delivery</button></div>`;
    }
  } else if (state.gps.status === "error" || state.gps.status === "unsupported") {
    cls = required ? "err" : "warn";
    text = `⚠ ${esc(state.gps.message)}`;
  } else {
    cls = required ? "warn" : "";
    text = isDelivery
      ? `📍 Share your GPS pin to check delivery range (max ${r.delivery_max_km} km from ${esc(r.address || r.restaurant_name)})${required ? " — required" : " — optional"}.`
      : `🛡 GPS Guard is active: verify you are within ${Math.round(r.gps_radius_m)} m of ${esc(r.restaurant_name)}${r.address ? ` (${esc(r.address)})` : ""} to place a dine-in order.`;
  }

  banner.className = `gps-banner ${cls}`;
  banner.innerHTML = `<span>${text}</span>${actionHtml}`;
  banner.hidden = false;

  cartBox.className = `gps-cart-box ${cls === "ok" ? "ok" : cls === "err" ? "err" : ""}`;
  cartBox.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
      <strong>${isDelivery ? "📍 Delivery GPS pin" : "🛡 GPS Guard"}</strong>
      <button type="button" class="btn btn-sm ${state.gps.verified ? "" : "btn-dark"}" data-gps-verify>${state.gps.lat ? "Refresh pin" : isDelivery ? "Share my location" : "Verify location"}</button>
    </div>
    <span>${
      state.gps.status === "ok" && state.gps.verified
        ? `Verified · ${esc(state.gps.distance_label)} away${state.gps.accuracy ? ` (±${Math.round(state.gps.accuracy)} m)` : ""}`
        : state.gps.message
          ? esc(state.gps.message)
          : required
            ? "Location check required before placing order."
            : "Optional — helps our rider find your doorstep faster."
    }</span>
  `;
  cartBox.hidden = false;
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
  const delCta = $("#gateDeliveryCta");
  if (delCta) {
    delCta.hidden = !state.restaurant.delivery_enabled;
    const min = Number(state.restaurant.delivery_min_order || 0);
    const eta = Number(state.restaurant.delivery_eta_min || 35);
    const fee = Number(state.restaurant.delivery_fee || 0);
    const freeAbove = Number(state.restaurant.free_delivery_above || 0);
    $("#gateDeliveryMeta").textContent = `Est. ${eta} min · ${fee ? money(fee) + " fee" : "Free delivery"}${freeAbove > 0 ? ` (free over ${money(freeAbove)})` : ""}${min > 0 ? ` · Min ${money(min)}` : ""}`;
  }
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
  const isDelivery = state.orderType === "delivery";
  const gstRate = Number(state.restaurant.gst_rate || 0);
  const scRate = isDelivery ? 0 : Number(state.restaurant.service_charge_rate || 0);
  const tax = Math.round((subtotal * gstRate) / 100);
  const service = Math.round((subtotal * scRate) / 100);
  let deliveryFee = 0;
  const baseFee = Number(state.restaurant.delivery_fee || 0);
  const freeAbove = Number(state.restaurant.free_delivery_above || 0);
  const minOrder = Number(state.restaurant.delivery_min_order || 0);
  if (isDelivery && subtotal > 0) {
    deliveryFee = freeAbove > 0 && subtotal >= freeAbove ? 0 : baseFee;
  }
  return {
    subtotal,
    gstRate,
    tax,
    scRate,
    service,
    deliveryFee,
    baseFee,
    freeAbove,
    minOrder,
    total: subtotal + tax + service + deliveryFee,
  };
}

function estimateCartPrepMin(lines) {
  if (!lines || !lines.length) return 0;
  const times = lines.map((l) => Math.max(1, Number(l.item.prep_time_min || 15)));
  const base = Math.max(...times);
  const buffer = Math.min(14, Math.max(0, times.length - 1) * 2);
  return Math.min(180, base + buffer);
}

function formatPrepBadge(o) {
  const est = Number(o.estimated_prep_min || 15);
  const active = o.status === "New" || o.status === "Accepted" || o.status === "Preparing";
  const cancelled = o.status === "Rejected" || o.status === "Cancelled";
  if (cancelled) return "";
  if (!active) {
    if (o.actual_prep_min) {
      return `<span class="prep-pill done">✓ Prepared in ${o.actual_prep_min} min</span>`;
    }
    return `<span class="prep-pill done">⏱ Est. ${est} min</span>`;
  }
  const refIso = o.expected_ready_at || null;
  let refMs = refIso ? new Date(refIso).getTime() : NaN;
  if (Number.isNaN(refMs)) {
    const startMs = new Date(o.accepted_at || o.created).getTime();
    if (!Number.isNaN(startMs)) refMs = startMs + est * 60000;
  }
  if (Number.isNaN(refMs)) {
    return `<span class="prep-pill">⏱ Prep ~${est} min</span>`;
  }
  const diffMin = Math.ceil((refMs - Date.now()) / 60000);
  if (diffMin > 0) {
    return `<span class="prep-pill">⏱ ~${diffMin} min left <small style="opacity:.75">(est. ${est}m)</small></span>`;
  }
  const lateBy = Math.max(1, Math.abs(diffMin));
  return `<span class="prep-pill late">⏱ Finishing soon (+${lateBy}m)</span>`;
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

  const isDelivery = state.orderType === "delivery";
  const bill = calcBill(subtotal);
  const nudgeEl = $("#deliveryNudge");
  if (isDelivery && lines.length) {
    if (bill.minOrder > 0 && bill.subtotal < bill.minOrder) {
      nudgeEl.className = "delivery-nudge min";
      nudgeEl.textContent = `Add ${money(bill.minOrder - bill.subtotal)} more to meet the ${money(bill.minOrder)} delivery minimum.`;
      nudgeEl.hidden = false;
    } else if (bill.freeAbove > 0 && bill.deliveryFee > 0) {
      nudgeEl.className = "delivery-nudge";
      nudgeEl.textContent = `Add ${money(bill.freeAbove - bill.subtotal)} more for FREE delivery!`;
      nudgeEl.hidden = false;
    } else if (bill.freeAbove > 0 && bill.subtotal >= bill.freeAbove) {
      nudgeEl.className = "delivery-nudge";
      nudgeEl.textContent = "🎉 Free delivery unlocked on this order!";
      nudgeEl.hidden = false;
    } else {
      nudgeEl.hidden = true;
    }
  } else if (nudgeEl) {
    nudgeEl.hidden = true;
  }

  const estPrepMin = estimateCartPrepMin(lines);
  if (typeof applyPaymentTimingUI === "function") {
    // Keep live exact-amount UPI QR inside "Your order" synced with cart total
    const qrWrap = $("#cartUpiQrWrap");
    const qrImg = $("#cartUpiQrImg");
    const qrLbl = $("#cartUpiQrLabel");
    const qrSetup = $("#cartUpiSetupNote");
    const method = $("#payMethodSelect")?.value || "UPI";
    const upiId = (state.restaurant.upi_id || "").trim();
    if (qrWrap && qrImg && qrSetup) {
      if (state.paymentTiming === "before" && method === "UPI") {
        if (upiId && bill.total >= 1) {
          const note = isDelivery ? "Delivery Order" : `Table ${state.table || ""}`.trim();
          const nextSrc = `/api/payments/upi-qr.svg?amount=${encodeURIComponent(bill.total)}&note=${encodeURIComponent(note)}`;
          if (qrImg.dataset.src !== nextSrc) {
            qrImg.src = nextSrc;
            qrImg.dataset.src = nextSrc;
          }
          if (qrLbl) qrLbl.textContent = `Scan to pay ${money(bill.total)} via GPay / PhonePe / Paytm`;
          qrWrap.hidden = false;
          qrSetup.hidden = true;
        } else {
          qrWrap.hidden = true;
          qrSetup.hidden = Boolean(upiId);
        }
      } else {
        qrWrap.hidden = true;
        qrSetup.hidden = true;
      }
    }
  }
  $("#cartBill").innerHTML = `
    <div class="bill-row"><span>Subtotal</span><span>${money(bill.subtotal)}</span></div>
    ${bill.gstRate > 0 ? `<div class="bill-row"><span>GST (${bill.gstRate}%)</span><span>${money(bill.tax)}</span></div>` : ""}
    ${bill.scRate > 0 ? `<div class="bill-row"><span>Service charge (${bill.scRate}%)</span><span>${money(bill.service)}</span></div>` : ""}
    ${
      isDelivery
        ? `<div class="bill-row"><span>Delivery fee</span><span>${bill.deliveryFee === 0 && bill.subtotal > 0 ? `<strong style="color:var(--success)">FREE</strong>` : money(bill.deliveryFee)}</span></div>`
        : ""
    }
    ${estPrepMin > 0 ? `<div class="bill-row"><span>Est. prep time</span><strong style="color:var(--info)">~${estPrepMin} min</strong></div>` : ""}
    <div class="bill-row bill-total"><span>Total</span><span>${money(bill.total)}</span></div>
  `;

  const placeBtn = $("#placeOrderBtn");
  const blockedByMin = isDelivery && bill.minOrder > 0 && bill.subtotal < bill.minOrder;
  const blockedByGps = isGpsRequiredNow() && !state.gps.verified;
  placeBtn.disabled = !lines.length || !state.restaurant.accepting_orders || blockedByMin || (isDelivery && !state.restaurant.delivery_enabled);
  if (!state.restaurant.accepting_orders) {
    placeBtn.textContent = "Ordering paused";
  } else if (blockedByMin) {
    placeBtn.textContent = `Min order ${money(bill.minOrder)}`;
  } else if (blockedByGps) {
    placeBtn.textContent = `Verify GPS & Order · ${money(bill.total)}`;
  } else {
    placeBtn.textContent = isDelivery ? `Place delivery order · ${money(bill.total)}` : `Place order · ${money(bill.total)}`;
  }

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
      const isDel = o.order_type === "delivery";
      const steps = isDel ? DELIVERY_STEPS : DINE_IN_STEPS;
      const isCancelled = o.status === "Rejected" || o.status === "Cancelled";
      const stepIdx = o.status === "Paid" ? steps.length - 1 : steps.indexOf(o.status);
      const stCls = String(o.status || "").split(" ")[0];
      return `
      <div class="track-card">
        <div class="track-head">
          <div>
            <span class="type-badge ${isDel ? "delivery" : "dine_in"}">${isDel ? "🛵 Delivery" : "🍽 Dine-in"}</span>
            <span class="track-code" style="margin-left:6px">${esc(o.code)}</span>
            <span style="font-size:12.5px;color:var(--ink-muted);margin-left:8px">${isDel ? "Home delivery" : "Table " + o.table_no} · ${money(o.total)} · ${formatTimeAgo(o.created)}</span>
            ${o.gps_verified ? `<span class="badge badge-veg" style="margin-left:6px">GPS ✓</span>` : ""}
            ${
              o.payment_status === "Paid"
                ? `<span class="pay-pill paid">✓ Paid${o.payment_method ? " · " + esc(o.payment_method) : ""}</span>`
                : o.payment_timing === "before"
                  ? `<span class="pay-pill pending">Pay Before · ${esc(o.payment_status || "Pending")}</span>`
                  : `<span class="pay-pill after">${isDel ? "Pay on Delivery" : "Pay After"}</span>`
            }
            ${formatPrepBadge(o)}
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            ${
              !isCancelled && o.payment_status !== "Paid"
                ? `<button type="button" class="btn btn-sm btn-primary" data-pay-order="${esc(o.code)}">Pay Online</button>`
                : ""
            }
            <span class="status-badge status-${esc(stCls)}">${esc(o.status)}</span>
            <button type="button" class="btn btn-ghost btn-sm" data-dismiss-track="${esc(o.code)}" title="Hide from view">✕</button>
          </div>
        </div>
        ${isDel && o.delivery_address ? `<div style="font-size:12.5px;color:var(--ink-soft);margin-top:4px">📍 ${esc(o.delivery_address)}${o.delivery_landmark ? " (" + esc(o.delivery_landmark) + ")" : ""}</div>` : ""}
        ${
          isDel && (o.delivery_partner_name || o.delivery_otp)
            ? `<div style="margin-top:6px;padding:8px 10px;border-radius:10px;background:#f5f7ff;border:1px solid #dbe2fc;font-size:12.5px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                <div>
                  ${o.delivery_partner_name ? `<strong>🛵 ${esc(o.delivery_partner_name)}</strong>${o.rider_vehicle_type ? ` <span style="color:var(--ink-muted)">(${esc(o.rider_vehicle_type)}${o.rider_vehicle_no ? " · " + esc(o.rider_vehicle_no) : ""})</span>` : ""}` : "<strong>🛵 Rider assigned</strong>"}
                  ${o.delivery_partner_phone ? ` · <a href="tel:${esc(o.delivery_partner_phone)}" style="color:var(--info);font-weight:700">Call rider</a>` : ""}
                  ${
                    o.rider_lat !== null && o.rider_lat !== undefined && o.rider_lng !== null && o.rider_lng !== undefined
                      ? ` · <a href="https://www.google.com/maps?q=${encodeURIComponent(o.rider_lat + "," + o.rider_lng)}" target="_blank" rel="noopener" style="color:var(--success);font-weight:700">Track rider ↗</a>`
                      : ""
                  }
                </div>
                ${
                  o.delivery_otp && (o.status === "Out for Delivery" || o.status === "Ready")
                    ? `<span style="background:#122036;color:#fff;padding:3px 9px;border-radius:6px;font-family:ui-monospace,monospace;font-weight:800;letter-spacing:0.08em">OTP: ${esc(o.delivery_otp)}</span>`
                    : ""
                }
              </div>`
            : ""
        }
        <div class="track-items">${o.items.map((it) => `${it.qty} × ${esc(it.item_name)}${it.item_notes ? ` <em>(${esc(it.item_notes)})</em>` : ""}`).join(", ")}</div>
        ${
          isCancelled
            ? `<div style="font-size:12.5px;color:var(--danger);font-weight:600">Reason: ${esc(o.rejection_reason || "Cancelled by restaurant")}</div>`
            : `<div class="timeline ${isDel ? "delivery-tl" : ""}">${steps.map((st, idx) => {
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
        if (isGpsRequiredNow() && !state.gps.verified) {
          toast("Please verify your GPS location first to send a table request.", "warning", 4000);
          verifyGpsLocation({ silent: false });
          return;
        }
        const btn = el.querySelector("#sendCallBtn");
        btn.disabled = true;
        try {
          const payload = {
            table_number: state.table,
            kind: el.querySelector("#callKind").value,
            note: el.querySelector("#callNote").value,
          };
          if (state.gps.lat !== null && state.gps.lng !== null) {
            payload.gps_lat = state.gps.lat;
            payload.gps_lng = state.gps.lng;
            payload.gps_accuracy = state.gps.accuracy;
          }
          const res = await api("/api/calls", "POST", payload);
          toast(res.message || "Request sent! Our team will be right with you.", "success");
          close();
        } catch (err) {
          toast(err.message, "error", 5000);
          if (err.data && err.data.gps_guard) {
            state.gps.status = "blocked";
            state.gps.allowed = false;
            state.gps.verified = false;
            state.gps.message = err.message;
            renderGpsUI();
          }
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

  const isDelivery = state.orderType === "delivery";
  const customerName = $("#customerName").value.trim();
  const customerPhone = $("#customerPhone")?.value.trim() || "";
  const deliveryAddress = $("#deliveryAddress")?.value.trim() || "";
  const deliveryLandmark = $("#deliveryLandmark")?.value.trim() || "";

  if (isDelivery) {
    if (customerName.length < 2) return toast("Please enter your name for delivery.", "warning");
    if (customerPhone.length < 7) return toast("Please enter a valid phone number.", "warning");
    if (deliveryAddress.length < 8) return toast("Please enter your complete delivery address.", "warning");
    saveDeliveryProfile();
  }

  if (isGpsRequiredNow() && !state.gps.verified) {
    if (state.gps.status === "blocked") {
      return toast(state.gps.message || "Outside allowed GPS radius.", "error", 5000);
    }
    toast("Please verify your GPS location first.", "warning", 4000);
    verifyGpsLocation({ silent: false });
    return;
  }

  const btn = $("#placeOrderBtn");
  btn.disabled = true;
  btn.textContent = "Placing order…";
  try {
    const payload = {
      order_type: state.orderType,
      items,
      notes: $("#orderNotes").value,
      customer_name: customerName,
      payment_timing: state.paymentTiming,
    };
    if (state.paymentTiming === "before") {
      payload.payment_method = $("#payMethodSelect")?.value || "UPI";
      payload.payment_ref = $("#payRefInput")?.value.trim() || "";
    }
    if (isDelivery) {
      payload.customer_phone = customerPhone;
      payload.delivery_address = deliveryAddress;
      payload.delivery_landmark = deliveryLandmark;
    } else {
      payload.table_number = state.table;
      if (qrToken) payload.qr_token = qrToken;
    }
    if (state.gps.lat !== null && state.gps.lng !== null) {
      payload.gps_lat = state.gps.lat;
      payload.gps_lng = state.gps.lng;
      payload.gps_accuracy = state.gps.accuracy;
    }

    const res = await api("/api/orders", "POST", payload);
    state.trackedCodes.unshift(res.order_code);
    state.trackedCodes = [...new Set(state.trackedCodes)];
    saveTrackedCodes();
    state.cart = {};
    saveCart();
    $("#orderNotes").value = "";
    if ($("#payRefInput")) $("#payRefInput").value = "";
    if (!isDelivery) $("#customerName").value = "";
    $("#cartCard").classList.remove("mobile-open");
    const wasPayBefore = state.paymentTiming === "before";
    toast(
      `${isDelivery ? "Delivery order" : "Order"} ${res.order_code} placed! Est. prep ~${res.estimated_prep_min || 15} min.`,
      "success",
      5000
    );
    await refreshAll();
    scrollTo({ top: 0, behavior: "smooth" });
    if (wasPayBefore) {
      openOnlinePaymentModal(res.order_code);
    }
  } catch (err) {
    toast(err.message, "error", 5000);
    if (err.data && err.data.gps_guard) {
      state.gps.status = "blocked";
      state.gps.allowed = false;
      state.gps.verified = false;
      state.gps.message = err.message;
      renderGpsUI();
    }
  } finally {
    renderCart();
  }
}

function loadRazorpayScript() {
  return new Promise((resolve, reject) => {
    if (window.Razorpay) return resolve(window.Razorpay);
    const s = document.createElement("script");
    s.src = "https://checkout.razorpay.com/v1/checkout.js";
    s.onload = () => resolve(window.Razorpay);
    s.onerror = () => reject(new Error("Could not load Razorpay Checkout script."));
    document.head.appendChild(s);
  });
}

async function openOnlinePaymentModal(orderCode) {
  let info;
  try {
    info = await api(`/api/orders/${encodeURIComponent(orderCode)}/payment-options`);
  } catch (err) {
    return toast(err.message || "Could not load payment details.", "error");
  }

  if (info.payment_status === "Paid") {
    return toast(`Order ${info.order_code} is already Paid!`, "success");
  }

  const rzpHtml = info.razorpay_enabled
    ? `
      <div class="pay-option-card">
        <h4><span>Card / UPI / Netbanking / Wallet</span><span class="badge badge-veg">Instant Verify</span></h4>
        <p style="margin:0;font-size:12.5px;color:var(--ink-soft)">Secure online checkout powered by Razorpay. Order flips to <strong>Paid ✓</strong> automatically.</p>
        <button type="button" class="btn btn-primary btn-block" id="payRzpBtn">Pay ${money(info.total)} Online Now</button>
      </div>
    `
    : `
      <div class="pay-option-card">
        <h4><span>Online Gateway (Razorpay)</span><span class="badge badge-muted">Setup needed</span></h4>
        <div class="pay-muted-note">Card / Netbanking gateway is ready — add <code>RAZORPAY_KEY_ID</code> and <code>RAZORPAY_KEY_SECRET</code> in <code>.env</code> to enable instant online checkout.</div>
      </div>
    `;

  const upiHtml = info.upi_id
    ? `
      <div class="pay-option-card">
        <h4><span>Scan &amp; Pay via UPI</span><span class="badge badge-featured">0% Fee</span></h4>
        <div class="upi-qr-wrap">
          <img src="${esc(info.upi_qr_url)}?_=${Date.now()}" alt="UPI QR for ${esc(info.order_code)}">
        </div>
        <div class="upi-info-box" style="margin:0">
          <span>UPI ID: <strong>${esc(info.upi_id)}</strong></span>
          <button type="button" class="btn btn-sm" id="modalCopyUpiBtn">Copy</button>
        </div>
        <a class="btn btn-dark btn-block btn-sm" href="${esc(info.upi_uri)}">Open UPI App (GPay / PhonePe / Paytm) ↗</a>
        <form id="submitUtrForm" style="display:grid;gap:8px;padding-top:8px;border-top:1px dashed var(--line)">
          <label for="modalUtrInput" style="font-size:12px;font-weight:700;color:var(--ink-soft)">Already paid? Submit UPI / UTR Reference ID</label>
          <div style="display:flex;gap:8px">
            <input class="input" id="modalUtrInput" maxlength="64" required value="${esc(info.payment_ref || "")}" placeholder="e.g. 435612345678">
            <button type="submit" class="btn btn-primary btn-sm">Submit</button>
          </div>
        </form>
      </div>
    `
    : `
      <div class="pay-option-card">
        <h4><span>UPI QR Code</span><span class="badge badge-muted">Setup needed</span></h4>
        <div class="pay-muted-note">Add your restaurant <strong>UPI ID</strong> in <strong>Staff Portal → Settings → Payment Timing Options</strong> to display an exact-amount scannable UPI QR here.</div>
      </div>
    `;

  openModal({
    title: `Pay Before Meal — ${info.order_code}`,
    bodyHtml: `
      <div class="pay-modal-summary">
        <div>
          <small>${info.order_type === "delivery" ? "Home Delivery" : "Dine-in"} · ${esc(info.restaurant_name)}</small>
          <span style="font-size:13px;font-weight:700">${esc(info.order_code)}</span>
        </div>
        <strong>${money(info.total)}</strong>
      </div>
      ${rzpHtml}
      ${upiHtml}
      <div class="modal-actions">
        <button type="button" class="btn" data-modal-close>I'll pay later</button>
      </div>
    `,
    onMount(el, close) {
      const rzpBtn = el.querySelector("#payRzpBtn");
      if (rzpBtn) {
        rzpBtn.onclick = async () => {
          rzpBtn.disabled = true;
          rzpBtn.textContent = "Starting secure checkout…";
          try {
            const [Razorpay, orderData] = await Promise.all([
              loadRazorpayScript(),
              api("/api/payments/razorpay/create-order", "POST", { order_code: info.order_code }),
            ]);
            const rzp = new Razorpay({
              key: orderData.key_id,
              amount: orderData.amount,
              currency: orderData.currency,
              name: orderData.restaurant_name,
              description: `Order ${orderData.order_code}`,
              order_id: orderData.razorpay_order_id,
              prefill: {
                name: orderData.customer_name || "",
                contact: orderData.customer_phone || "",
              },
              theme: { color: "#d95b16" },
              handler: async (response) => {
                try {
                  await api("/api/payments/razorpay/verify", "POST", {
                    order_code: orderData.order_code,
                    razorpay_order_id: response.razorpay_order_id,
                    razorpay_payment_id: response.razorpay_payment_id,
                    razorpay_signature: response.razorpay_signature,
                  });
                  toast(`Payment successful! Order ${orderData.order_code} is PAID.`, "success", 5000);
                  close();
                  await refreshTrackedOrders();
                } catch (err) {
                  toast(err.message || "Payment verification failed.", "error", 5000);
                }
              },
              modal: {
                ondismiss: () => {
                  rzpBtn.disabled = false;
                  rzpBtn.textContent = `Pay ${money(info.total)} Online Now`;
                },
              },
            });
            rzp.open();
          } catch (err) {
            toast(err.message || "Could not launch Razorpay checkout.", "error", 5000);
            rzpBtn.disabled = false;
            rzpBtn.textContent = `Pay ${money(info.total)} Online Now`;
          }
        };
      }

      const copyBtn = el.querySelector("#modalCopyUpiBtn");
      if (copyBtn) {
        copyBtn.onclick = () => {
          navigator.clipboard?.writeText(info.upi_id).then(() => toast("UPI ID copied!", "success")).catch(() => {});
        };
      }

      const utrForm = el.querySelector("#submitUtrForm");
      if (utrForm) {
        utrForm.onsubmit = async (e) => {
          e.preventDefault();
          const ref = el.querySelector("#modalUtrInput").value.trim();
          try {
            const res = await api(`/api/orders/${encodeURIComponent(info.order_code)}/submit-payment-ref`, "POST", {
              payment_ref: ref,
              payment_method: "UPI",
            });
            toast(res.message || "Payment reference submitted!", "success", 4500);
            close();
            await refreshTrackedOrders();
          } catch (err) {
            toast(err.message, "error");
          }
        };
      }
    },
  });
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
  $("#payMethodSelect")?.addEventListener("change", applyPaymentTimingUI);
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
    const payTimingBtn = e.target.closest("[data-pay-timing]");
    if (payTimingBtn) {
      state.paymentTiming = payTimingBtn.dataset.payTiming;
      applyPaymentTimingUI();
      return;
    }
    const copyUpi = e.target.closest("#copyUpiBtn");
    if (copyUpi) {
      const id = (state.restaurant.upi_id || "").trim();
      if (id && navigator.clipboard) {
        navigator.clipboard.writeText(id).then(() => toast("UPI ID copied!", "success")).catch(() => {});
      }
      return;
    }
    const payOrderBtn = e.target.closest("[data-pay-order]");
    if (payOrderBtn) {
      openOnlinePaymentModal(payOrderBtn.dataset.payOrder);
      return;
    }
    const modeBtn = e.target.closest("[data-mode]");
    if (modeBtn) {
      switchOrderMode(modeBtn.dataset.mode);
      return;
    }
    const gpsBtn = e.target.closest("[data-gps-verify]");
    if (gpsBtn) {
      verifyGpsLocation({ silent: false });
      return;
    }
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
