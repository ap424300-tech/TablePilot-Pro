/* Staff Operations & Admin Management Dashboard */
const dash = {
  user: null,
  tab: "orders",
  pollTimer: null,
  soundEnabled: true,
  audioCtx: null,
  seenOrderId: 0,
  seenCallId: 0,
  firstLoad: true,
  callsFilter: "open",
  analyticsRange: 7,
  categories: [],
  menu: [],
  tables: [],
  orders: [],
  calls: [],
  enquiries: [],
  partners: [],
  dispatch: null,
  settings: null,
};

const TAB_TITLES = {
  orders: "Live Orders",
  dispatch: "Dispatch & Delivery Riders",
  calls: "Service Calls",
  tables: "Tables & Floor",
  qr: "Printable QR Codes",
  menu: "Menu & Stock",
  history: "Order History",
  analytics: "Sales & Order Analytics",
  enquiries: "Customer Enquiries",
  staff: "Staff & Permissions",
  settings: "Restaurant Settings",
  audit: "Audit Log",
};

const KANBAN_COLS = [
  { key: "New", label: "New", statuses: ["New"] },
  { key: "Accepted", label: "Accepted", statuses: ["Accepted"] },
  { key: "Preparing", label: "Preparing", statuses: ["Preparing"] },
  { key: "Ready", label: "Ready", statuses: ["Ready"] },
  { key: "Served", label: "Served / Out", statuses: ["Served", "Out for Delivery", "Delivered"] },
];
const TABLE_STATUSES = ["Available", "Occupied", "Reserved", "Cleaning", "Disabled"];
const ENQ_STATUSES = ["New", "Contacted", "Converted", "Closed"];
const STAFF_ROLES = ["admin", "manager", "kitchen", "waiter", "rider"];
const RIDER_STATUSES = ["Available", "On Delivery", "Offline"];
const VEHICLE_TYPES = ["Bike", "Scooter", "Bicycle", "Car", "Walk"];

const can = (...roles) => dash.user && roles.includes(dash.user.role);

function initAudio() {
  try {
    if (!dash.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) dash.audioCtx = new Ctx();
    }
    if (dash.audioCtx && dash.audioCtx.state === "suspended") {
      dash.audioCtx.resume().catch(() => {});
    }
  } catch {}
}

function playAlertTone(freq = 660) {
  if (!dash.soundEnabled || !dash.audioCtx) return;
  try {
    const osc = dash.audioCtx.createOscillator();
    const gain = dash.audioCtx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, dash.audioCtx.currentTime);
    gain.gain.setValueAtTime(0.08, dash.audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, dash.audioCtx.currentTime + 0.28);
    osc.connect(gain);
    gain.connect(dash.audioCtx.destination);
    osc.start();
    osc.stop(dash.audioCtx.currentTime + 0.28);
  } catch {}
}

function setLiveStatus(online) {
  const pill = $("#liveIndicator");
  if (!pill) return;
  pill.classList.toggle("offline", !online);
  pill.lastElementChild.textContent = online ? "Live" : "Reconnecting";
}

function applyRoleVisibility() {
  $$("[data-roles]").forEach((el) => {
    const allowed = el.dataset.roles.split(",").map((s) => s.trim());
    el.hidden = !allowed.includes(dash.user.role);
  });
}

function showLogin(errMsg = "") {
  clearInterval(dash.pollTimer);
  dash.pollTimer = null;
  dash.user = null;
  $("#loginView").hidden = false;
  $("#dashView").hidden = true;
  const errEl = $("#loginError");
  if (errMsg) {
    errEl.textContent = errMsg;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
}

async function enterDashboard(user) {
  dash.user = user;
  dash.firstLoad = true;
  dash.seenOrderId = 0;
  dash.seenCallId = 0;
  $("#loginView").hidden = true;
  $("#dashView").hidden = false;
  $("#userName").textContent = user.full_name || user.username;
  $("#userRole").textContent = user.role;
  $("#changePwBtn").hidden = user.id === null;
  $("#qrBaseUrl").value = location.origin;

  applyRoleVisibility();
  try {
    const rest = await api("/api/public/restaurant");
    setCurrencySymbol(rest.currency_symbol);
    $("#sideRestName").textContent = rest.restaurant_name || "Kesari Cafe";
  } catch {}

  switchTab("orders");
  await pollCore();
  clearInterval(dash.pollTimer);
  dash.pollTimer = setInterval(() => {
    pollCore().catch(() => {});
  }, 4500);
}

async function switchTab(tab) {
  dash.tab = tab;
  $("#pageTitle").textContent = TAB_TITLES[tab] || tab;
  $$(".nav-item[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".tab-panel").forEach((p) => (p.hidden = p.id !== `tab-${tab}`));
  $("#sidebar").classList.remove("open");

  try {
    if (tab === "orders") await pollCore();
    else if (tab === "dispatch") await loadDispatch();
    else if (tab === "calls") await loadCalls();
    else if (tab === "tables") await loadTables();
    else if (tab === "qr") await loadQRCodes();
    else if (tab === "menu") await loadMenuManager();
    else if (tab === "history") await loadHistory();
    else if (tab === "analytics") await loadAnalytics();
    else if (tab === "enquiries") await loadEnquiries();
    else if (tab === "staff") await loadStaff();
    else if (tab === "settings") await loadSettings();
    else if (tab === "audit") await loadAudit();
  } catch (err) {
    if (err.status === 401) return showLogin(err.message);
    toast(err.message, "error");
  }
}

/* ------------------------------------------------------------------
   Core Live Polling (Summary, Open Orders, Open Calls)
------------------------------------------------------------------- */
async function pollCore() {
  try {
    const [summary, orders, calls] = await Promise.all([
      api("/api/admin/summary"),
      api("/api/orders"),
      api("/api/calls"),
    ]);
    setLiveStatus(true);
    dash.orders = orders;
    dash.calls = calls;

    const topOrder = orders.reduce((m, o) => Math.max(m, o.id), 0);
    const topCall = calls.reduce((m, c) => Math.max(m, c.id), 0);
    if (!dash.firstLoad) {
      if (topOrder > dash.seenOrderId) {
        playAlertTone(720);
        toast("New order received!", "info");
      } else if (topCall > dash.seenCallId) {
        playAlertTone(520);
        toast("New guest service request!", "warning");
      }
    }
    dash.seenOrderId = Math.max(dash.seenOrderId, topOrder);
    dash.seenCallId = Math.max(dash.seenCallId, topCall);
    dash.firstLoad = false;

    // Sidebar badges
    const bo = $("#badgeOrders");
    bo.textContent = summary.open;
    bo.classList.toggle("alert", summary.open > 0);
    const bd = $("#badgeDispatch");
    if (bd) {
      bd.textContent = summary.dispatch_queue || 0;
      bd.classList.toggle("alert", (summary.dispatch_queue || 0) > 0);
    }
    const bc = $("#badgeCalls");
    bc.textContent = summary.open_calls;
    bc.classList.toggle("alert", summary.open_calls > 0);
    const be = $("#badgeEnquiries");
    if (be) {
      be.textContent = summary.new_enquiries;
      be.classList.toggle("alert", summary.new_enquiries > 0);
    }

    renderOrdersKpis(summary);
    renderOrdersCallsBanner(calls);
    renderKanban(orders);
    if (dash.tab === "dispatch") {
      loadDispatch().catch(() => {});
    }
    if (dash.tab === "calls" && dash.callsFilter === "open") {
      renderCallsTable(calls);
    }
  } catch (err) {
    if (err.status === 401 || err.status === 429) {
      showLogin(err.message);
      return;
    }
    setLiveStatus(false);
  }
}

function renderOrdersKpis(s) {
  const gpsWarn = s.gps_guard_enabled && !s.gps_guard_configured;
  const gpsVal = gpsWarn ? "Setup!" : s.gps_guard_enabled ? "ON" : "OFF";
  const gpsColor = gpsWarn ? "var(--danger)" : s.gps_guard_enabled ? "var(--success)" : "var(--ink-muted)";
  const gpsSub = gpsWarn
    ? "Set lat/lng in Settings"
    : `${s.gps_blocked_today || 0} blocked today`;
  $("#ordersKpis").innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Today's Paid Sales</div><div class="kpi-value">${money(s.sales)}</div><div class="kpi-sub">${s.paid_count} settled order${s.paid_count === 1 ? "" : "s"}</div></div>
    <div class="kpi-card"><div class="kpi-label">Orders Today</div><div class="kpi-value">${s.orders}</div><div class="kpi-sub">${s.cancelled_count} rejected/cancelled</div></div>
    <div class="kpi-card"><div class="kpi-label">Open Tickets</div><div class="kpi-value" style="color:${s.open ? "var(--brand)" : "inherit"}">${s.open}</div><div class="kpi-sub">${s.open_delivery || 0} delivery · ${Math.max(0, s.open - (s.open_delivery || 0))} dine-in</div></div>
    <div class="kpi-card"><div class="kpi-label">Avg. Order Value</div><div class="kpi-value">${money(s.avg_order)}</div><div class="kpi-sub">Paid orders today</div></div>
    <div class="kpi-card"><div class="kpi-label">Tables Occupied</div><div class="kpi-value">${s.occupied_tables}/${s.total_tables}</div><div class="kpi-sub">${s.sold_out} dish${s.sold_out === 1 ? "" : "es"} sold out</div></div>
    <div class="kpi-card"><div class="kpi-label">GPS Guard</div><div class="kpi-value" style="color:${gpsColor}">${gpsVal}</div><div class="kpi-sub">${gpsSub}</div></div>
  `;
}

function renderOrdersCallsBanner(calls) {
  const el = $("#ordersCallsBanner");
  if (!calls.length) {
    el.innerHTML = "";
    return;
  }
  const canAct = can("admin", "manager", "waiter");
  el.innerHTML = calls
    .map(
      (c) => `
      <div class="call-alert">
        <div>
          <strong>Table ${c.table_no} · ${esc(c.kind)} request</strong>
          ${c.note ? `<span style="margin-left:8px;color:#5c3a00">"${esc(c.note)}"</span>` : ""}
          <small style="margin-left:8px;color:#7a561e">${formatTimeAgo(c.created)} · ${esc(c.status)}</small>
        </div>
        ${
          canAct
            ? `<div style="display:flex;gap:6px">
                ${c.status === "Open" ? `<button type="button" class="btn btn-sm" data-call-ack="${c.id}">Acknowledge</button>` : ""}
                <button type="button" class="btn btn-sm btn-primary" data-call-resolve="${c.id}">Mark done</button>
              </div>`
            : ""
        }
      </div>
    `
    )
    .join("");
}

function orderActionsHtml(order) {
  const btns = [];
  const role = dash.user.role;
  const st = order.status;
  const isDelivery = order.order_type === "delivery";

  if (st === "New") {
    if (can("admin", "manager", "kitchen", "waiter"))
      btns.push(`<button type="button" class="btn btn-sm btn-primary" data-order-set="${order.id}:Accepted">Accept</button>`);
    if (can("admin", "manager", "kitchen"))
      btns.push(`<button type="button" class="btn btn-sm btn-dark" data-order-set="${order.id}:Preparing">Start prep</button>`);
    btns.push(`<button type="button" class="btn btn-sm btn-danger" data-order-reject="${order.id}:Rejected">Reject</button>`);
  } else if (st === "Accepted") {
    if (can("admin", "manager", "kitchen"))
      btns.push(`<button type="button" class="btn btn-sm btn-primary" data-order-set="${order.id}:Preparing">Start prep</button>`);
    btns.push(`<button type="button" class="btn btn-sm btn-danger" data-order-reject="${order.id}:Cancelled">Cancel</button>`);
  } else if (st === "Preparing") {
    if (can("admin", "manager", "kitchen"))
      btns.push(`<button type="button" class="btn btn-sm btn-primary" data-order-set="${order.id}:Ready">Mark ready</button>`);
    if (role !== "waiter")
      btns.push(`<button type="button" class="btn btn-sm btn-danger" data-order-reject="${order.id}:Cancelled">Cancel</button>`);
  } else if (st === "Ready") {
    if (can("admin", "manager", "waiter")) {
      if (isDelivery) {
        btns.push(`<button type="button" class="btn btn-sm btn-primary" data-order-dispatch="${order.id}">Dispatch rider</button>`);
      } else {
        btns.push(`<button type="button" class="btn btn-sm btn-primary" data-order-set="${order.id}:Served">Mark served</button>`);
      }
      btns.push(`<button type="button" class="btn btn-sm btn-dark" data-order-pay="${order.id}">Settle paid</button>`);
    }
  } else if (st === "Out for Delivery") {
    if (can("admin", "manager", "waiter")) {
      btns.push(`<button type="button" class="btn btn-sm btn-primary" data-order-deliver="${order.id}">Mark delivered</button>`);
      btns.push(`<button type="button" class="btn btn-sm btn-dark" data-order-pay="${order.id}">Settle paid</button>`);
      btns.push(`<button type="button" class="btn btn-sm btn-danger" data-order-reject="${order.id}:Cancelled">Cancel</button>`);
    }
  } else if (st === "Served" || st === "Delivered") {
    if (can("admin", "manager", "waiter")) {
      btns.push(`<button type="button" class="btn btn-sm btn-primary" data-order-pay="${order.id}">Mark paid</button>`);
      btns.push(`<button type="button" class="btn btn-sm btn-danger" data-order-reject="${order.id}:Cancelled">Cancel</button>`);
    }
  }
  if (st === "New" || st === "Accepted" || st === "Preparing" || st === "Ready" || st === "Out for Delivery" || st === "Served" || st === "Delivered") {
    if (order.payment_status !== "Paid" && can("admin", "manager", "waiter")) {
      btns.push(`<button type="button" class="btn btn-sm" data-order-pay-qr="${esc(order.code)}" title="Show exact-amount UPI Payment QR">QR Pay</button>`);
    }
    if (order.payment_timing === "before" && order.payment_status !== "Paid" && can("admin", "manager", "waiter")) {
      btns.push(`<button type="button" class="btn btn-sm btn-dark" data-order-verify-pay="${order.id}">Verify Paid</button>`);
    }
  }
  return btns.join("");
}

function payTimingBadgeHtml(o) {
  if (o.payment_status === "Paid") {
    return `<span class="status-pill st-Available" style="font-size:10px;padding:1px 6px">Paid${o.payment_method ? " · " + esc(o.payment_method) : ""}</span>`;
  }
  if (o.payment_timing === "before") {
    return `<span class="status-pill st-Preparing" style="font-size:10px;padding:1px 6px">Pay Before · Pending</span>`;
  }
  return `<span class="status-pill st-Paid" style="font-size:10px;padding:1px 6px">Pay After</span>`;
}

function fmtDist(m) {
  if (m === null || m === undefined) return "";
  return Number(m) >= 1000 ? `${(Number(m) / 1000).toFixed(1)}km` : `${Math.round(Number(m))}m`;
}

function ticketPrepHtml(o) {
  const est = Number(o.estimated_prep_min || 15);
  const active = o.status === "New" || o.status === "Accepted" || o.status === "Preparing";
  const canEdit = can("admin", "manager", "kitchen") && active;

  if (!active) {
    if (o.actual_prep_min) {
      return `<div class="ticket-prep-row done"><span>✓ Prepared in ${o.actual_prep_min}m <small style="font-weight:600;opacity:.8">(est. ${est}m)</small></span></div>`;
    }
    return `<div class="ticket-prep-row done"><span>⏱ Est. ${est}m</span></div>`;
  }

  let refMs = o.expected_ready_at ? new Date(o.expected_ready_at).getTime() : NaN;
  if (Number.isNaN(refMs)) {
    const startMs = new Date(o.accepted_at || o.created).getTime();
    if (!Number.isNaN(startMs)) refMs = startMs + est * 60000;
  }
  const diffMin = Number.isNaN(refMs) ? est : Math.ceil((refMs - Date.now()) / 60000);
  const late = diffMin <= 0;
  const label = late
    ? `⏱ Overdue +${Math.max(1, Math.abs(diffMin))}m (est. ${est}m)`
    : `⏱ ${diffMin}m left (est. ${est}m)`;
  return `
    <div class="ticket-prep-row ${late ? "late" : ""}">
      <span>${label}</span>
      ${
        canEdit
          ? `<span class="prep-adjust-btns">
              <button type="button" data-prep-adj="${o.id}:${Math.max(1, est - 5)}" title="Decrease prep time by 5m">−5m</button>
              <button type="button" data-prep-adj="${o.id}:${Math.min(180, est + 5)}" title="Increase prep time by 5m">+5m</button>
            </span>`
          : ""
      }
    </div>
  `;
}

function renderKanban(orders) {
  $("#kanbanBoard").innerHTML = KANBAN_COLS.map((col) => {
    const colOrders = orders.filter((o) => col.statuses.includes(o.status));
    return `
      <div class="kanban-col">
        <div class="kanban-head">
          <span>${esc(col.label)}</span>
          <span class="status-pill st-${esc(col.key)}">${colOrders.length}</span>
        </div>
        ${
          colOrders.length
            ? colOrders
                .map((o) => {
                  const isDel = o.order_type === "delivery";
                  const stShort = String(o.status || "").split(" ")[0];
                  const hasCoords = o.gps_lat !== null && o.gps_lat !== undefined && o.gps_lng !== null && o.gps_lng !== undefined;
                  const mapUrl = hasCoords ? `https://www.google.com/maps?q=${encodeURIComponent(o.gps_lat + "," + o.gps_lng)}` : "";
                  return `
              <article class="ticket-card">
                <div class="ticket-type-row">
                  <span class="ticket-type-pill ${isDel ? "delivery" : "dine_in"}">${isDel ? "🛵 Delivery" : "🍽 Dine-in"}</span>
                  ${o.gps_verified ? `<span class="ticket-gps-pill">GPS ✓ ${esc(fmtDist(o.gps_distance_m))}</span>` : ""}
                  ${col.statuses.length > 1 ? `<span class="status-pill st-${esc(stShort)}" style="font-size:10px;padding:1px 6px">${esc(o.status)}</span>` : ""}
                </div>
                <div class="ticket-top">
                  <strong>${isDel ? esc(o.customer_name || "Delivery Guest") : "Table " + o.table_no}</strong>
                  <span style="font-size:11.5px;color:var(--ink-muted)">${formatTimeAgo(o.created)}</span>
                </div>
                <div class="ticket-meta">${esc(o.code)}${!isDel && o.customer_name ? " · " + esc(o.customer_name) : ""}</div>
                ${
                  isDel
                    ? `<div class="ticket-delivery-info">
                        ${o.customer_phone ? `<div>📞 <strong>${esc(o.customer_phone)}</strong></div>` : ""}
                        ${o.delivery_address ? `<div>📍 ${esc(o.delivery_address)}${o.delivery_landmark ? " (" + esc(o.delivery_landmark) + ")" : ""}</div>` : ""}
                        ${o.delivery_partner_name ? `<div>🛵 Rider: <strong>${esc(o.delivery_partner_name)}</strong>${o.delivery_partner_phone ? ` (${esc(o.delivery_partner_phone)})` : ""}</div>` : ""}
                        ${o.delivery_otp ? `<div>🔐 Handover OTP: <span class="otp-chip">${esc(o.delivery_otp)}</span></div>` : ""}
                        ${mapUrl ? `<div><a href="${esc(mapUrl)}" target="_blank" rel="noopener">Open customer GPS pin ↗</a></div>` : ""}
                      </div>`
                    : ""
                }
                <ul class="ticket-items">
                  ${o.items.map((it) => `<li><b>${it.qty}×</b> ${esc(it.item_name)}${it.item_notes ? ` <em style="color:var(--warning)">(${esc(it.item_notes)})</em>` : ""}</li>`).join("")}
                </ul>
                ${ticketPrepHtml(o)}
                ${o.notes ? `<div class="ticket-note">Note: ${esc(o.notes)}</div>` : ""}
                <div class="ticket-total">
                  <span>${money(o.total)}${isDel && o.delivery_fee ? ` <small style="font-weight:500;color:var(--ink-muted)">(incl. ${money(o.delivery_fee)} del.)</small>` : ""}</span>
                  ${payTimingBadgeHtml(o)}
                </div>
                ${o.payment_ref ? `<div style="font-size:11px;color:var(--ink-soft);margin:-4px 0 6px">Ref: <strong>${esc(o.payment_ref)}</strong></div>` : ""}
                <div class="ticket-actions">${orderActionsHtml(o)}</div>
              </article>
            `;
                })
                .join("")
            : `<div style="font-size:12.5px;color:var(--ink-muted);text-align:center;padding:24px 8px">No orders</div>`
        }
      </div>
    `;
  }).join("");
}

function openRejectModal(orderId, statusWord) {
  openModal({
    title: `${statusWord} order`,
    bodyHtml: `
      <div class="field">
        <label for="rejectReason">Reason shown to guest &amp; logged in history</label>
        <input class="input" id="rejectReason" maxlength="180" placeholder="${statusWord === "Rejected" ? "e.g. Ingredient out of stock" : "e.g. Guest cancelled request"}" value="${statusWord === "Rejected" ? "Item temporarily unavailable" : ""}">
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-modal-close>Back</button>
        <button type="button" class="btn btn-danger" id="confirmRejectBtn">${esc(statusWord)} order</button>
      </div>
    `,
    onMount(el, close) {
      el.querySelector("#confirmRejectBtn").onclick = async () => {
        try {
          await api(`/api/orders/${orderId}`, "PATCH", {
            status: statusWord,
            rejection_reason: el.querySelector("#rejectReason").value.trim(),
          });
          toast(`Order marked ${statusWord.toLowerCase()}.`, "info");
          close();
          await pollCore();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

function openPayModal(orderId) {
  openModal({
    title: "Settle & mark order paid",
    bodyHtml: `
      <div class="field">
        <label for="payMethod">Payment method</label>
        <select class="select" id="payMethod">
          <option value="UPI">UPI</option>
          <option value="Cash">Cash</option>
          <option value="Card">Card</option>
          <option value="Other">Other</option>
        </select>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-modal-close>Cancel</button>
        <button type="button" class="btn btn-primary" id="confirmPayBtn">Confirm payment</button>
      </div>
    `,
    onMount(el, close) {
      el.querySelector("#confirmPayBtn").onclick = async () => {
        try {
          await api(`/api/orders/${orderId}`, "PATCH", {
            status: "Paid",
            payment_method: el.querySelector("#payMethod").value,
          });
          toast("Order marked Paid.", "success");
          close();
          await pollCore();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

/* ------------------------------------------------------------------
   Dispatch & Delivery Partners Tab
------------------------------------------------------------------- */
async function loadDispatch() {
  const data = await api("/api/dispatch/board");
  dash.dispatch = data;
  dash.partners = data.partners || [];
  const s = data.stats || {};

  $("#dispatchKpis").innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Preparing in Kitchen</div><div class="kpi-value">${s.preparing_count || 0}</div><div class="kpi-sub">Delivery orders cooking</div></div>
    <div class="kpi-card"><div class="kpi-label">Ready to Dispatch</div><div class="kpi-value" style="color:${s.ready_count ? "var(--brand)" : "inherit"}">${s.ready_count || 0}</div><div class="kpi-sub">Awaiting rider pickup</div></div>
    <div class="kpi-card"><div class="kpi-label">Out for Delivery</div><div class="kpi-value" style="color:${s.out_count ? "#3c3fb0" : "inherit"}">${s.out_count || 0}</div><div class="kpi-sub">Live on the road</div></div>
    <div class="kpi-card"><div class="kpi-label">Delivered Today</div><div class="kpi-value" style="color:var(--success)">${s.delivered_today_count || 0}</div><div class="kpi-sub">Completed handovers</div></div>
    <div class="kpi-card"><div class="kpi-label">Available Riders</div><div class="kpi-value">${s.available_riders || 0}/${s.active_riders || 0}</div><div class="kpi-sub">Active fleet</div></div>
  `;

  const renderCard = (o, kind) => {
    const hasCustPin = o.gps_lat !== null && o.gps_lat !== undefined && o.gps_lng !== null && o.gps_lng !== undefined;
    const custMap = hasCustPin ? `https://www.google.com/maps?q=${encodeURIComponent(o.gps_lat + "," + o.gps_lng)}` : "";
    const hasRiderPin = o.rider_lat !== null && o.rider_lat !== undefined && o.rider_lng !== null && o.rider_lng !== undefined;
    const riderMap = hasRiderPin ? `https://www.google.com/maps?q=${encodeURIComponent(o.rider_lat + "," + o.rider_lng)}` : "";
    return `
      <article class="dispatch-card ${kind}">
        <div style="display:flex;justify-content:space-between;align-items:baseline;gap:6px">
          <strong>${esc(o.customer_name || "Guest")} · ${esc(o.code)}</strong>
          <span class="status-pill st-${esc(String(o.status).split(" ")[0])}">${esc(o.status)}</span>
        </div>
        <div style="font-size:12.5px;color:var(--ink-soft)">
          ${o.customer_phone ? `📞 <a href="tel:${esc(o.customer_phone)}" style="color:var(--info);font-weight:700">${esc(o.customer_phone)}</a><br>` : ""}
          📍 ${esc(o.delivery_address || "—")}${o.delivery_landmark ? ` (${esc(o.delivery_landmark)})` : ""}
          ${custMap ? ` · <a href="${esc(custMap)}" target="_blank" rel="noopener" style="color:var(--info);font-weight:700">Map ↗</a>` : ""}
        </div>
        <div style="font-size:12px;color:var(--ink-muted);display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span>${(o.items || []).map((i) => `${i.qty}× ${esc(i.item_name)}`).join(", ")} · <strong>${money(o.total)}</strong></span>
          ${payTimingBadgeHtml(o)}
          ${o.payment_ref ? `<span>Ref: <strong>${esc(o.payment_ref)}</strong></span>` : ""}
        </div>
        ${
          o.delivery_partner_name
            ? `<div style="font-size:12.5px;font-weight:650">🛵 ${esc(o.delivery_partner_name)}${o.delivery_partner_phone ? ` (${esc(o.delivery_partner_phone)})` : ""}${riderMap ? ` · <a href="${esc(riderMap)}" target="_blank" rel="noopener" style="color:var(--success)">Rider GPS ↗</a>` : ""}</div>`
            : `<div style="font-size:12px;color:var(--warning);font-weight:650">No rider assigned yet</div>`
        }
        ${o.delivery_otp ? `<div><span class="otp-chip">OTP: ${esc(o.delivery_otp)}</span></div>` : ""}
        ${o.delivery_notes ? `<div style="font-size:12px;color:var(--ink-soft);background:var(--surface-alt);padding:5px 7px;border-radius:6px">Note: ${esc(o.delivery_notes)}</div>` : ""}
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:2px">
          ${o.payment_status !== "Paid" && kind !== "done" ? `<button type="button" class="btn btn-sm" data-order-pay-qr="${esc(o.code)}">QR Pay</button>` : ""}
          ${o.payment_timing === "before" && o.payment_status !== "Paid" && kind !== "done" ? `<button type="button" class="btn btn-sm btn-dark" data-order-verify-pay="${o.id}">Verify Paid</button>` : ""}
          ${kind === "prep" ? `<button type="button" class="btn btn-sm" data-order-dispatch="${o.id}:assign">Pre-assign rider</button>` : ""}
          ${kind === "ready" ? `<button type="button" class="btn btn-sm btn-primary" data-order-dispatch="${o.id}">Assign &amp; Dispatch</button>` : ""}
          ${
            kind === "out"
              ? `<button type="button" class="btn btn-sm btn-primary" data-order-deliver="${o.id}">Mark Delivered</button>
                 <button type="button" class="btn btn-sm" data-order-dispatch="${o.id}">Change rider</button>`
              : ""
          }
          ${kind === "done" && o.payment_status !== "Paid" ? `<button type="button" class="btn btn-sm btn-dark" data-order-pay="${o.id}">Settle paid</button>` : ""}
        </div>
      </article>
    `;
  };

  const preReady = [...(data.preparing || []), ...(data.ready || [])];
  $("#dispatchBoard").innerHTML = `
    <div class="dispatch-col">
      <div class="dispatch-head"><span>1 · Preparing &amp; Ready</span><span class="status-pill st-Ready">${preReady.length}</span></div>
      ${
        preReady.length
          ? preReady.map((o) => renderCard(o, o.status === "Ready" ? "ready" : "prep")).join("")
          : `<div style="text-align:center;color:var(--ink-muted);font-size:13px;padding:24px 8px">No orders waiting for dispatch</div>`
      }
    </div>
    <div class="dispatch-col">
      <div class="dispatch-head"><span>2 · Out for Delivery</span><span class="status-pill st-Out">${(data.out_for_delivery || []).length}</span></div>
      ${
        (data.out_for_delivery || []).length
          ? data.out_for_delivery.map((o) => renderCard(o, "out")).join("")
          : `<div style="text-align:center;color:var(--ink-muted);font-size:13px;padding:24px 8px">No orders currently in transit</div>`
      }
    </div>
    <div class="dispatch-col">
      <div class="dispatch-head"><span>3 · Delivered Today</span><span class="status-pill st-Delivered">${(data.delivered_today || []).length}</span></div>
      ${
        (data.delivered_today || []).length
          ? data.delivered_today.map((o) => renderCard(o, "done")).join("")
          : `<div style="text-align:center;color:var(--ink-muted);font-size:13px;padding:24px 8px">No completed deliveries yet today</div>`
      }
    </div>
  `;

  renderPartnersTable(dash.partners);
}

function renderPartnersTable(rows) {
  const isMgr = can("admin", "manager");
  if (!rows.length) {
    $("#partnersTable").innerHTML = `<div class="empty-state" style="border:0"><strong>No delivery partners added yet</strong>Click <b>+ Add rider</b> above to add your delivery fleet so you can dispatch orders.</div>`;
    return;
  }
  $("#partnersTable").innerHTML = `
    <table class="data-table">
      <thead><tr><th>Rider</th><th>Phone</th><th>Vehicle</th><th>Status</th><th>Active / Today</th><th>Last GPS</th><th>Linked Login</th><th>Actions</th></tr></thead>
      <tbody>
        ${rows
          .map((p) => {
            const stShort = String(p.status).split(" ")[0];
            const mapLink =
              p.last_lat !== null && p.last_lat !== undefined && p.last_lng !== null && p.last_lng !== undefined
                ? `<a href="https://www.google.com/maps?q=${encodeURIComponent(p.last_lat + "," + p.last_lng)}" target="_blank" rel="noopener" style="color:var(--info);font-weight:700">Map ↗</a><div style="font-size:11px;color:var(--ink-muted)">${formatTimeAgo(p.last_seen_at)}</div>`
                : `<span style="color:var(--ink-muted);font-size:12px">—</span>`;
            return `
              <tr>
                <td><strong>${esc(p.name)}</strong>${!p.is_active ? ` <span class="status-pill st-inactive">Inactive</span>` : ""}</td>
                <td><a href="tel:${esc(p.phone)}" style="color:var(--info);font-weight:600">${esc(p.phone)}</a></td>
                <td>${esc(p.vehicle_type)}${p.vehicle_no ? ` · <small>${esc(p.vehicle_no)}</small>` : ""}</td>
                <td><span class="status-pill st-${esc(stShort)}">${esc(p.status)}</span></td>
                <td><strong>${p.active_deliveries || 0}</strong> active / ${p.delivered_today || 0} today</td>
                <td>${mapLink}</td>
                <td>${p.linked_username ? esc(p.linked_username) : `<span style="color:var(--ink-muted)">—</span>`}</td>
                <td>
                  ${
                    isMgr
                      ? `<div style="display:flex;gap:6px">
                          <button type="button" class="btn btn-sm" data-partner-edit='${esc(JSON.stringify(p))}'>Edit</button>
                          <button type="button" class="btn btn-sm btn-danger" data-partner-del="${p.id}">Delete</button>
                        </div>`
                      : "—"
                  }
                </td>
              </tr>
            `;
          })
          .join("")}
      </tbody>
    </table>
  `;
}

async function openPartnerModal(partner = null) {
  const isEdit = Boolean(partner);
  let staffList = [];
  try {
    staffList = await api("/api/admin/staff");
  } catch {}
  openModal({
    title: isEdit ? `Edit rider — ${partner.name}` : "Add delivery partner (rider)",
    bodyHtml: `
      <form id="partnerForm">
        <div class="form-grid">
          <div class="field"><label>Full name *</label><input class="input" name="name" value="${esc(isEdit ? partner.name : "")}" required maxlength="80" placeholder="e.g. Ravi Kumar"></div>
          <div class="field"><label>Phone number *</label><input class="input" name="phone" type="tel" value="${esc(isEdit ? partner.phone : "")}" required placeholder="+91 9876543210"></div>
          <div class="field"><label>Vehicle type</label>
            <select class="select" name="vehicle_type">
              ${VEHICLE_TYPES.map((v) => `<option value="${v}" ${(isEdit ? partner.vehicle_type : "Bike") === v ? "selected" : ""}>${v}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Vehicle number (optional)</label><input class="input" name="vehicle_no" value="${esc(isEdit ? partner.vehicle_no || "" : "")}" placeholder="UK-08-AB-1234"></div>
          <div class="field"><label>Availability status</label>
            <select class="select" name="status">
              ${RIDER_STATUSES.map((s) => `<option value="${s}" ${(isEdit ? partner.status : "Available") === s ? "selected" : ""}>${s}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Link staff login (for /rider.html)</label>
            <select class="select" name="user_id">
              <option value="">None (dispatcher-managed)</option>
              ${staffList
                .filter((u) => u.is_active)
                .map((u) => `<option value="${u.id}" ${isEdit && partner.user_id === u.id ? "selected" : ""}>${esc(u.full_name)} (${esc(u.role)})</option>`)
                .join("")}
            </select>
          </div>
        </div>
        ${isEdit ? `<div class="check-row"><label class="check-label"><input type="checkbox" name="is_active" ${partner.is_active ? "checked" : ""}> Rider active</label></div>` : ""}
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save changes" : "Add rider"}</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#partnerForm").onsubmit = async (e) => {
        e.preventDefault();
        const f = e.target;
        const payload = {
          name: f.name.value.trim(),
          phone: f.phone.value.trim(),
          vehicle_type: f.vehicle_type.value,
          vehicle_no: f.vehicle_no.value.trim(),
          status: f.status.value,
          user_id: f.user_id.value ? Number(f.user_id.value) : null,
        };
        if (isEdit) payload.is_active = f.is_active.checked;
        try {
          if (isEdit) await api(`/api/delivery-partners/${partner.id}`, "PATCH", payload);
          else await api("/api/delivery-partners", "POST", payload);
          toast(isEdit ? "Rider updated." : "Rider added!", "success");
          close();
          await loadDispatch();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

async function openDispatchModal(orderId, assignOnly = false) {
  let partners = [];
  try {
    partners = (await api("/api/delivery-partners")).filter((p) => p.is_active);
  } catch (err) {
    return toast(err.message, "error");
  }
  if (!partners.length) {
    toast("Add a delivery partner first before dispatching.", "warning");
    if (can("admin", "manager")) return openPartnerModal(null);
    return;
  }
  const order =
    dash.orders.find((o) => o.id === orderId) ||
    [...(dash.dispatch?.preparing || []), ...(dash.dispatch?.ready || []), ...(dash.dispatch?.out_for_delivery || [])].find((o) => o.id === orderId);

  openModal({
    title: assignOnly ? `Pre-assign rider — ${order ? order.code : "#" + orderId}` : `Assign & Dispatch — ${order ? order.code : "#" + orderId}`,
    bodyHtml: `
      <form id="dispatchForm">
        ${order ? `<p style="margin:0 0 12px;font-size:13.5px;color:var(--ink-soft)"><strong>${esc(order.customer_name || "Guest")}</strong> · ${esc(order.delivery_address || "")}</p>` : ""}
        <div class="field">
          <label for="dispatchPartnerSel">Select delivery partner *</label>
          <select class="select" id="dispatchPartnerSel" name="partner_id" required>
            ${partners
              .map(
                (p) =>
                  `<option value="${p.id}" ${order && order.delivery_partner_id === p.id ? "selected" : ""}>${esc(p.name)} — ${esc(p.vehicle_type)} (${esc(p.status)}${p.active_deliveries ? `, ${p.active_deliveries} active` : ""})</option>`
              )
              .join("")}
          </select>
        </div>
        <div class="field">
          <label for="dispatchNote">Dispatch note (optional)</label>
          <input class="input" id="dispatchNote" name="delivery_notes" maxlength="200" value="${esc(order ? order.delivery_notes || "" : "")}" placeholder="e.g. Ring bell twice, carry UPI QR">
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">${assignOnly ? "Assign rider" : "Dispatch & Generate OTP"}</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#dispatchForm").onsubmit = async (e) => {
        e.preventDefault();
        const f = e.target;
        const payload = {
          partner_id: Number(f.partner_id.value),
          delivery_notes: f.delivery_notes.value.trim(),
        };
        try {
          const url = assignOnly ? `/api/orders/${orderId}/assign-partner` : `/api/orders/${orderId}/dispatch`;
          const res = await api(url, "POST", payload);
          toast(
            assignOnly
              ? `Assigned ${res.delivery_partner_name}.`
              : `Dispatched with ${res.delivery_partner_name}! OTP: ${res.delivery_otp}`,
            "success",
            5000
          );
          close();
          await pollCore();
          if (dash.tab === "dispatch") await loadDispatch();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

function openDeliverModal(orderId) {
  const requireOtp = Boolean(dash.dispatch && dash.dispatch.require_delivery_otp);
  const order =
    dash.orders.find((o) => o.id === orderId) ||
    [...(dash.dispatch?.out_for_delivery || []), ...(dash.dispatch?.ready || [])].find((o) => o.id === orderId);
  const alreadyPaid = Boolean(order && order.payment_status === "Paid");
  openModal({
    title: "Confirm order delivered",
    bodyHtml: `
      <form id="deliverForm">
        ${alreadyPaid ? `<div style="background:var(--success-soft);color:var(--success);padding:8px 10px;border-radius:8px;font-size:12.5px;font-weight:700;margin-bottom:10px">✓ Already Paid${order.payment_method ? " (" + esc(order.payment_method) + ")" : ""} — no cash collection needed.</div>` : ""}
        <div class="field">
          <label for="delOtp">Customer 4-digit handover OTP ${requireOtp ? "*" : "(optional)"}</label>
          <input class="input" id="delOtp" name="otp" inputmode="numeric" maxlength="4" placeholder="e.g. 4829" ${requireOtp ? "required" : ""}>
        </div>
        <div class="check-row">
          <label class="check-label"><input type="checkbox" name="mark_paid" id="delMarkPaid" ${alreadyPaid ? "" : "checked"}> ${alreadyPaid ? "Close order as Paid" : "Collect payment &amp; mark Paid"}</label>
        </div>
        <div class="field" id="delPayWrap" ${alreadyPaid ? "hidden" : ""}>
          <label for="delPayMethod">Payment method</label>
          <select class="select" id="delPayMethod" name="payment_method">
            <option value="UPI">UPI</option>
            <option value="Cash">Cash</option>
            <option value="Card">Card</option>
            <option value="Other">Other</option>
          </select>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">Confirm Delivered</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#delMarkPaid").onchange = (e) => {
        el.querySelector("#delPayWrap").hidden = !e.target.checked || alreadyPaid;
      };
      el.querySelector("#deliverForm").onsubmit = async (e) => {
        e.preventDefault();
        const f = e.target;
        try {
          const res = await api(`/api/orders/${orderId}/deliver`, "POST", {
            otp: f.otp.value.trim(),
            mark_paid: f.mark_paid.checked,
            payment_method: alreadyPaid ? (order.payment_method || "UPI") : f.payment_method.value,
          });
          toast(`Order ${res.code} marked ${res.status}!`, "success");
          close();
          await pollCore();
          if (dash.tab === "dispatch") await loadDispatch();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

function openOrderPaymentQrModal(orderCode) {
  api(`/api/orders/${encodeURIComponent(orderCode)}/payment-options`)
    .then((info) => {
      const qrBlock = info.upi_id
        ? `
          <div style="display:grid;place-items:center;padding:12px;background:#fff;border:1px solid var(--line-strong);border-radius:14px;margin:10px 0">
            <img src="${esc(info.upi_qr_url)}?_=${Date.now()}" alt="UPI QR for ${esc(info.order_code)}" style="width:220px;height:220px">
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:var(--surface-alt);padding:8px 11px;border-radius:10px;font-size:13px">
            <span>UPI ID: <strong>${esc(info.upi_id)}</strong></span>
            <button type="button" class="btn btn-sm" id="staffCopyUpi">Copy</button>
          </div>
        `
        : `<div class="empty-state" style="padding:20px"><strong>UPI ID not configured</strong>Go to <b>Settings → Payment Timing Options</b> and enter your Restaurant UPI ID to generate exact-amount payment QR codes.</div>`;

      const order =
        dash.orders.find((o) => o.code === orderCode) ||
        [...(dash.dispatch?.preparing || []), ...(dash.dispatch?.ready || []), ...(dash.dispatch?.out_for_delivery || [])].find((o) => o.code === orderCode);

      openModal({
        title: `Online Payment QR — ${info.order_code}`,
        bodyHtml: `
          <div style="display:flex;justify-content:space-between;align-items:center;background:var(--navy);color:#fff;padding:12px 15px;border-radius:12px">
            <div>
              <small style="display:block;color:#b7c4d6">${info.order_type === "delivery" ? "Home Delivery" : "Dine-in"} · ${esc(info.order_code)}</small>
              <span style="font-size:13px;font-weight:700">${esc(info.payment_status)}${info.payment_method ? " · " + esc(info.payment_method) : ""}</span>
            </div>
            <strong style="font-size:24px">${money(info.total)}</strong>
          </div>
          ${qrBlock}
          <div class="modal-actions">
            <button type="button" class="btn" data-modal-close>Close</button>
            ${
              order && info.payment_status !== "Paid"
                ? `<button type="button" class="btn btn-primary" id="staffQrMarkPaid">Verify &amp; Mark Paid</button>`
                : ""
            }
          </div>
        `,
        onMount(el, close) {
          const copyBtn = el.querySelector("#staffCopyUpi");
          if (copyBtn) {
            copyBtn.onclick = () => {
              navigator.clipboard?.writeText(info.upi_id).then(() => toast("UPI ID copied!", "success")).catch(() => {});
            };
          }
          const markBtn = el.querySelector("#staffQrMarkPaid");
          if (markBtn && order) {
            markBtn.onclick = async () => {
              try {
                await api(`/api/orders/${order.id}/verify-payment`, "POST", { payment_method: "UPI" });
                toast(`Order ${info.order_code} marked Paid!`, "success");
                close();
                await pollCore();
                if (dash.tab === "dispatch") await loadDispatch();
              } catch (err) {
                toast(err.message, "error");
              }
            };
          }
        },
      });
    })
    .catch((err) => toast(err.message || "Could not load payment QR.", "error"));
}

function openVerifyPayModal(orderId) {
  const order =
    dash.orders.find((o) => o.id === orderId) ||
    [...(dash.dispatch?.preparing || []), ...(dash.dispatch?.ready || []), ...(dash.dispatch?.out_for_delivery || [])].find((o) => o.id === orderId);
  openModal({
    title: `Verify Pay Before — ${order ? order.code : "#" + orderId}`,
    bodyHtml: `
      <form id="verifyPayForm">
        ${order ? `<p style="margin:0 0 12px;font-size:13.5px;color:var(--ink-soft)">Confirm receipt of <strong>${money(order.total)}</strong>. Order stays active in the kitchen queue.</p>` : ""}
        <div class="field">
          <label for="vpMethod">Payment method</label>
          <select class="select" id="vpMethod" name="payment_method">
            ${["UPI", "Card", "Cash", "Other"].map((m) => `<option value="${m}" ${(order && order.payment_method === m) ? "selected" : ""}>${m}</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label for="vpRef">Transaction / UTR Reference (optional)</label>
          <input class="input" id="vpRef" name="payment_ref" maxlength="64" value="${esc(order ? order.payment_ref || "" : "")}" placeholder="e.g. 435612345678">
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">Mark Payment Verified</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#verifyPayForm").onsubmit = async (e) => {
        e.preventDefault();
        const f = e.target;
        try {
          await api(`/api/orders/${orderId}/verify-payment`, "POST", {
            payment_method: f.payment_method.value,
            payment_ref: f.payment_ref.value.trim(),
          });
          toast("Payment verified & marked Paid!", "success");
          close();
          await pollCore();
          if (dash.tab === "dispatch") await loadDispatch();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

/* ------------------------------------------------------------------
   Service Calls Tab
------------------------------------------------------------------- */
async function loadCalls() {
  const qs = dash.callsFilter === "all" ? "?status=all" : "";
  const rows = await api(`/api/calls${qs}`);
  renderCallsTable(rows);
}

function renderCallsTable(rows) {
  const canAct = can("admin", "manager", "waiter");
  if (!rows.length) {
    $("#callsTable").innerHTML = `<div class="empty-state" style="border:0"><strong>No service requests</strong>Guest calls will appear here live.</div>`;
    return;
  }
  $("#callsTable").innerHTML = `
    <table class="data-table">
      <thead><tr><th>Table</th><th>Type</th><th>Note</th><th>Status</th><th>Requested</th><th>Resolved by</th><th>Actions</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (c) => `
          <tr>
            <td><strong>Table ${c.table_no}</strong></td>
            <td>${esc(c.kind)}</td>
            <td>${esc(c.note || "—")}</td>
            <td><span class="status-pill st-${esc(c.status)}">${esc(c.status)}</span></td>
            <td>${formatDateTime(c.created)}</td>
            <td>${esc(c.resolved_by || "—")}</td>
            <td>
              ${
                canAct && c.status !== "Resolved"
                  ? `<div style="display:flex;gap:6px">
                      ${c.status === "Open" ? `<button type="button" class="btn btn-sm" data-call-ack="${c.id}">Ack</button>` : ""}
                      <button type="button" class="btn btn-sm btn-primary" data-call-resolve="${c.id}">Resolve</button>
                    </div>`
                  : "—"
              }
            </td>
          </tr>
        `
          )
          .join("")}
      </tbody>
    </table>
  `;
}

/* ------------------------------------------------------------------
   Tables & Floor Tab
------------------------------------------------------------------- */
async function loadTables() {
  const tables = await api("/api/tables");
  dash.tables = tables;
  const zones = ["All", ...new Set(tables.map((t) => t.zone || "Main Hall"))];
  const sel = $("#zoneFilter");
  const curZone = sel.value || "All";
  sel.innerHTML = zones.map((z) => `<option value="${esc(z)}" ${z === curZone ? "selected" : ""}>${esc(z)}</option>`).join("");
  renderTables();
}

function renderTables() {
  const zone = $("#zoneFilter").value || "All";
  const list = zone === "All" ? dash.tables : dash.tables.filter((t) => (t.zone || "Main Hall") === zone);
  const occupied = dash.tables.filter((t) => t.status === "Occupied").length;
  $("#tablesMeta").textContent = `${dash.tables.length} tables · ${occupied} occupied`;
  const isMgr = can("admin", "manager");
  const canStatus = can("admin", "manager", "waiter");

  $("#floorGrid").innerHTML = list
    .map(
      (t) => `
      <div class="floor-card ${esc(t.status)}">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong style="font-size:16px">${esc(t.label || "Table " + t.table_number)}</strong>
          <span class="status-pill st-${esc(t.status)}">${esc(t.status)}</span>
        </div>
        <div style="font-size:12.5px;color:var(--ink-muted)">#${t.table_number} · ${esc(t.zone)} · ${t.capacity} seats</div>
        <div style="font-size:13px">
          ${t.open_orders ? `<strong>${t.open_orders}</strong> open (${money(t.open_amount)})` : "No active orders"}
          ${t.open_calls ? ` · <span style="color:var(--warning);font-weight:700">${t.open_calls} call(s)</span>` : ""}
        </div>
        ${
          canStatus
            ? `<select class="select" data-table-status="${t.id}" aria-label="Table status" style="padding:6px 8px;font-size:12.5px">
                ${TABLE_STATUSES.map((s) => `<option value="${s}" ${s === t.status ? "selected" : ""}>${s}</option>`).join("")}
              </select>`
            : ""
        }
        ${
          isMgr
            ? `<div style="display:flex;gap:6px;flex-wrap:wrap">
                <button type="button" class="btn btn-sm" data-table-edit="${t.id}">Edit</button>
                <button type="button" class="btn btn-sm" data-table-qr="${t.id}">Rotate QR</button>
                <button type="button" class="btn btn-sm btn-danger" data-table-del="${t.id}">Delete</button>
              </div>`
            : ""
        }
      </div>
    `
    )
    .join("");
}

function openTableModal(table = null) {
  const isEdit = Boolean(table);
  openModal({
    title: isEdit ? `Edit ${table.label}` : "Add new table",
    bodyHtml: `
      <form id="tableForm">
        <div class="form-grid">
          <div class="field"><label>Table number *</label><input class="input" name="table_number" type="number" min="1" max="500" value="${isEdit ? table.table_number : ""}" ${isEdit ? "disabled" : "required"}></div>
          <div class="field"><label>Capacity (seats)</label><input class="input" name="capacity" type="number" min="1" max="50" value="${isEdit ? table.capacity : 4}" required></div>
          <div class="field"><label>Label</label><input class="input" name="label" value="${esc(isEdit ? table.label : "")}" placeholder="e.g. Window 01"></div>
          <div class="field"><label>Zone</label><input class="input" name="zone" value="${esc(isEdit ? table.zone : "Main Hall")}" placeholder="Main Hall / Patio"></div>
        </div>
        <div class="field">
          <label>Status</label>
          <select class="select" name="status">
            ${TABLE_STATUSES.map((s) => `<option value="${s}" ${(isEdit ? table.status : "Available") === s ? "selected" : ""}>${s}</option>`).join("")}
          </select>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save changes" : "Create table"}</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#tableForm").onsubmit = async (e) => {
        e.preventDefault();
        const fd = Object.fromEntries(new FormData(e.target));
        try {
          if (isEdit) await api(`/api/tables/${table.id}`, "PATCH", fd);
          else await api("/api/tables", "POST", fd);
          toast(isEdit ? "Table updated." : "Table added.", "success");
          close();
          await loadTables();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

/* ------------------------------------------------------------------
   QR Codes Tab (Local backend-generated SVG)
------------------------------------------------------------------- */
async function loadQRCodes() {
  const tables = await api("/api/tables");
  dash.tables = tables;
  const base = ($("#qrBaseUrl").value || location.origin).replace(/\/$/, "");
  const secure = $("#qrIncludeToken").checked ? "1" : "0";
  const active = tables.filter((t) => t.is_active && t.status !== "Disabled");
  $("#qrGrid").innerHTML = active
    .map((t) => {
      const svgUrl = `/api/tables/${t.id}/qr.svg?base=${encodeURIComponent(base)}&secure=${secure}&_=${Date.now()}`;
      const guestHref = `${base}/menu.html?table=${t.table_number}${secure === "1" ? "&t=" + encodeURIComponent(t.qr_token) : ""}`;
      return `
        <article class="qr-card">
          <strong>${esc(t.label || "Table " + t.table_number)}</strong>
          <small>${esc(t.zone)} · Scan to order</small>
          <img src="${esc(svgUrl)}" alt="QR code for Table ${t.table_number}">
          <div class="noprint" style="display:flex;gap:6px;justify-content:center;margin-top:6px">
            <a class="btn btn-sm" href="${esc(guestHref)}" target="_blank" rel="noopener">Open</a>
            <a class="btn btn-sm" href="${esc(svgUrl)}" download="table-${t.table_number}-qr.svg">SVG</a>
          </div>
        </article>
      `;
    })
    .join("");
}

/* ------------------------------------------------------------------
   Menu & Categories Tab
------------------------------------------------------------------- */
async function loadMenuManager() {
  const [cats, items] = await Promise.all([
    can("admin", "manager") ? api("/api/categories/manage") : api("/api/categories"),
    api("/api/menu/manage"),
  ]);
  dash.categories = cats;
  dash.menu = items;
  const catSel = $("#menuCatFilter");
  const prev = catSel.value || "All";
  catSel.innerHTML =
    `<option value="All">All categories</option>` +
    cats.map((c) => `<option value="${esc(c.name)}" ${c.name === prev ? "selected" : ""}>${esc(c.name)}</option>`).join("");
  renderMenuTable();
}

function renderMenuTable() {
  const q = ($("#menuSearch").value || "").trim().toLowerCase();
  const cat = $("#menuCatFilter").value || "All";
  const rows = dash.menu.filter((m) => {
    if (cat !== "All" && m.category !== cat) return false;
    if (q && !`${m.name} ${m.description} ${m.category}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const isMgr = can("admin", "manager");
  const canToggle = can("admin", "manager", "kitchen");

  if (!rows.length) {
    $("#menuTable").innerHTML = `<div class="empty-state" style="border:0"><strong>No matching dishes</strong></div>`;
    return;
  }

  $("#menuTable").innerHTML = `
    <table class="data-table">
      <thead><tr><th>Dish</th><th>Category</th><th>Price</th><th>Dietary</th><th>Prep</th><th>Availability</th><th>Actions</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (m) => `
          <tr>
            <td>
              <div style="display:flex;align-items:center;gap:10px">
                <div class="mini-thumb">${m.image_url ? `<img src="${esc(m.image_url)}" alt="">` : esc(m.icon || "🍽️")}</div>
                <div>
                  <strong>${esc(m.name)}</strong>
                  ${m.is_featured ? `<span class="badge badge-featured" style="margin-left:4px">Popular</span>` : ""}
                  <div style="font-size:12px;color:var(--ink-muted);max-width:280px">${esc(m.description || "")}</div>
                </div>
              </div>
            </td>
            <td>${esc(m.category)}</td>
            <td><strong>${money(m.price)}</strong></td>
            <td>
              <div style="display:flex;flex-wrap:wrap;gap:4px">
                <span class="badge ${m.is_veg ? "badge-veg" : "badge-spicy"}">${m.is_veg ? "Veg" : "Non-veg"}</span>
                ${m.is_vegan ? `<span class="badge badge-vegan">Vegan</span>` : ""}
                ${m.is_gluten_free ? `<span class="badge badge-gf">GF</span>` : ""}
                ${m.spicy ? `<span class="badge badge-spicy">🌶️${m.spicy > 1 ? "🌶️" : ""}</span>` : ""}
              </div>
            </td>
            <td>${m.prep_time_min || 15}m</td>
            <td>
              ${
                canToggle
                  ? `<button type="button" class="btn btn-sm ${m.available ? "btn-primary" : "btn-danger"}" data-stock="${m.id}:${m.available ? 0 : 1}">${m.available ? "Available" : "Sold out"}</button>`
                  : `<span class="status-pill ${m.available ? "st-Available" : "st-Disabled"}">${m.available ? "Available" : "Sold out"}</span>`
              }
            </td>
            <td>
              ${
                isMgr
                  ? `<div style="display:flex;gap:6px">
                      <button type="button" class="btn btn-sm" data-dish-edit="${m.id}">Edit</button>
                      <button type="button" class="btn btn-sm btn-danger" data-dish-del="${m.id}">Delete</button>
                    </div>`
                  : "—"
              }
            </td>
          </tr>
        `
          )
          .join("")}
      </tbody>
    </table>
  `;
}

function openDishModal(dish = null) {
  const isEdit = Boolean(dish);
  const d = dish || {
    name: "",
    category_id: dash.categories[0]?.id || "",
    price: 150,
    description: "",
    icon: "🍽️",
    image_url: "",
    spicy: 0,
    is_veg: 1,
    is_vegan: 0,
    is_gluten_free: 0,
    is_featured: 0,
    allergens: "",
    prep_time_min: 15,
    calories: "",
    sort_order: 0,
    available: 1,
  };

  openModal({
    title: isEdit ? `Edit dish — ${d.name}` : "Add new dish",
    wide: true,
    bodyHtml: `
      <form id="dishForm">
        <div class="form-grid">
          <div class="field"><label>Dish name *</label><input class="input" name="name" value="${esc(d.name)}" required maxlength="80"></div>
          <div class="field"><label>Category *</label>
            <select class="select" name="category_id" required>
              ${dash.categories.map((c) => `<option value="${c.id}" ${c.id === d.category_id ? "selected" : ""}>${esc(c.name)}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Price *</label><input class="input" name="price" type="number" min="0" value="${esc(d.price)}" required></div>
          <div class="field"><label>Prep time (minutes)</label><input class="input" name="prep_time_min" type="number" min="1" max="180" value="${esc(d.prep_time_min || 15)}"></div>
          <div class="field"><label>Emoji icon (fallback)</label><input class="input" name="icon" maxlength="8" value="${esc(d.icon || "🍽️")}"></div>
          <div class="field"><label>Spice level</label>
            <select class="select" name="spicy">
              <option value="0" ${d.spicy == 0 ? "selected" : ""}>Mild / None</option>
              <option value="1" ${d.spicy == 1 ? "selected" : ""}>Medium spicy</option>
              <option value="2" ${d.spicy == 2 ? "selected" : ""}>Extra spicy</option>
            </select>
          </div>
          <div class="field"><label>Allergens</label><input class="input" name="allergens" maxlength="160" placeholder="e.g. Dairy, Nuts, Gluten" value="${esc(d.allergens || "")}"></div>
          <div class="field"><label>Calories (optional)</label><input class="input" name="calories" type="number" min="0" max="10000" value="${esc(d.calories ?? "")}"></div>
        </div>
        <div class="field"><label>Description</label><textarea class="textarea" name="description" maxlength="280">${esc(d.description || "")}</textarea></div>
        <div class="field">
          <label>Food photo (upload PNG/JPG/WEBP or paste URL)</label>
          <input class="input" name="image_url" id="dishImgUrl" placeholder="/images/paneer-tikka.jpg" value="${esc(d.image_url || "")}">
          <div class="upload-preview">
            <img id="dishImgPreview" src="${esc(d.image_url || "")}" ${d.image_url ? "" : "hidden"} alt="Preview">
            <input type="file" id="dishImgFile" accept="image/png,image/jpeg,image/webp">
          </div>
        </div>
        <div class="check-row">
          <label class="check-label"><input type="checkbox" name="is_veg" ${d.is_veg ? "checked" : ""}> Vegetarian</label>
          <label class="check-label"><input type="checkbox" name="is_vegan" ${d.is_vegan ? "checked" : ""}> Vegan</label>
          <label class="check-label"><input type="checkbox" name="is_gluten_free" ${d.is_gluten_free ? "checked" : ""}> Gluten-free</label>
          <label class="check-label"><input type="checkbox" name="is_featured" ${d.is_featured ? "checked" : ""}> Featured</label>
          <label class="check-label"><input type="checkbox" name="available" ${d.available ? "checked" : ""}> Available</label>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save dish" : "Create dish"}</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      const fileInput = el.querySelector("#dishImgFile");
      const urlInput = el.querySelector("#dishImgUrl");
      const preview = el.querySelector("#dishImgPreview");

      urlInput.oninput = () => {
        if (urlInput.value.trim()) {
          preview.src = urlInput.value.trim();
          preview.hidden = false;
        } else {
          preview.hidden = true;
        }
      };

      fileInput.onchange = async () => {
        const f = fileInput.files[0];
        if (!f) return;
        const fd = new FormData();
        fd.append("image", f);
        try {
          toast("Uploading image…", "info");
          const res = await api("/api/uploads/menu-image", "POST", fd);
          urlInput.value = res.image_url;
          preview.src = res.image_url;
          preview.hidden = false;
          toast("Image uploaded!", "success");
        } catch (err) {
          toast(err.message, "error");
        }
      };

      el.querySelector("#dishForm").onsubmit = async (e) => {
        e.preventDefault();
        const form = e.target;
        const payload = {
          name: form.name.value,
          category_id: Number(form.category_id.value),
          price: Number(form.price.value),
          prep_time_min: Number(form.prep_time_min.value || 15),
          icon: form.icon.value || "🍽️",
          spicy: Number(form.spicy.value || 0),
          allergens: form.allergens.value,
          calories: form.calories.value ? Number(form.calories.value) : null,
          description: form.description.value,
          image_url: form.image_url.value,
          is_veg: form.is_veg.checked,
          is_vegan: form.is_vegan.checked,
          is_gluten_free: form.is_gluten_free.checked,
          is_featured: form.is_featured.checked,
          available: form.available.checked,
        };
        try {
          if (isEdit) await api(`/api/menu/${dish.id}`, "PATCH", payload);
          else await api("/api/menu", "POST", payload);
          toast(isEdit ? "Dish updated." : "Dish added.", "success");
          close();
          await loadMenuManager();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

function openCategoriesModal() {
  openModal({
    title: "Manage menu categories",
    wide: true,
    bodyHtml: `
      <form id="addCatForm" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
        <input class="input" name="name" placeholder="Category name" required style="flex:1;min-width:150px">
        <input class="input" name="icon" placeholder="Icon" value="🍽️" style="width:70px">
        <input class="input" name="sort_order" type="number" placeholder="Order" value="10" style="width:82px">
        <button class="btn btn-primary btn-sm" type="submit">+ Add</button>
      </form>
      <div id="catsList" class="table-wrap"></div>
    `,
    onMount(el) {
      const renderCats = () => {
        el.querySelector("#catsList").innerHTML = `
          <table class="data-table">
            <thead><tr><th>Icon</th><th>Name</th><th>Items</th><th>Order</th><th>Active</th><th>Delete</th></tr></thead>
            <tbody>
              ${dash.categories
                .map(
                  (c) => `
                <tr>
                  <td>${esc(c.icon || "🍽️")}</td>
                  <td><strong>${esc(c.name)}</strong></td>
                  <td>${c.item_count || 0}</td>
                  <td>${c.sort_order ?? 0}</td>
                  <td><button type="button" class="btn btn-sm" data-cat-toggle="${c.id}:${c.is_active ? 0 : 1}">${c.is_active ? "Active" : "Hidden"}</button></td>
                  <td><button type="button" class="btn btn-sm btn-danger" data-cat-del="${c.id}">Delete</button></td>
                </tr>
              `
                )
                .join("")}
            </tbody>
          </table>
        `;
      };
      renderCats();

      el.querySelector("#addCatForm").onsubmit = async (e) => {
        e.preventDefault();
        try {
          await api("/api/categories", "POST", Object.fromEntries(new FormData(e.target)));
          e.target.reset();
          await loadMenuManager();
          renderCats();
          toast("Category created.", "success");
        } catch (err) {
          toast(err.message, "error");
        }
      };

      el.addEventListener("click", async (e) => {
        const tog = e.target.closest("[data-cat-toggle]");
        if (tog) {
          const [id, val] = tog.dataset.catToggle.split(":");
          try {
            await api(`/api/categories/${id}`, "PATCH", { is_active: Number(val) === 1 });
            await loadMenuManager();
            renderCats();
          } catch (err) {
            toast(err.message, "error");
          }
          return;
        }
        const del = e.target.closest("[data-cat-del]");
        if (del) {
          try {
            await api(`/api/categories/${del.dataset.catDel}`, "DELETE");
            await loadMenuManager();
            renderCats();
            toast("Category deleted.", "success");
          } catch (err) {
            toast(err.message, "error");
          }
        }
      });
    },
  });
}

/* ------------------------------------------------------------------
   Order History & CSV Export
------------------------------------------------------------------- */
async function loadHistory() {
  const params = new URLSearchParams();
  const q = $("#histSearch").value.trim();
  const type = $("#histType") ? $("#histType").value : "";
  const st = $("#histStatus").value;
  const from = $("#histFrom").value;
  const to = $("#histTo").value;
  if (q) params.set("q", q);
  if (type) params.set("order_type", type);
  if (st) params.set("status", st);
  if (from) params.set("from", from);
  if (to) params.set("to", to);

  const exportBtn = $("#histExportBtn");
  if (exportBtn) exportBtn.href = `/api/orders/export.csv?${params.toString()}`;

  const rows = await api(`/api/orders/history?${params.toString()}`);
  if (!rows.length) {
    $("#historyTable").innerHTML = `<div class="empty-state" style="border:0"><strong>No orders found</strong>Try adjusting your date or status filter.</div>`;
    return;
  }
  $("#historyTable").innerHTML = `
    <table class="data-table">
      <thead><tr><th>Code</th><th>Type / Location</th><th>Items</th><th>Prep Time</th><th>Total</th><th>GPS</th><th>Status</th><th>Payment</th><th>Created</th><th>Handled by</th></tr></thead>
      <tbody>
        ${rows
          .map((o) => {
            const isDel = o.order_type === "delivery";
            const stShort = String(o.status || "").split(" ")[0];
            const prepCell = o.actual_prep_min
              ? `<strong>${o.actual_prep_min}m</strong><div style="font-size:11px;color:var(--ink-muted)">est. ${o.estimated_prep_min || 15}m</div>`
              : `~${o.estimated_prep_min || 15}m`;
            return `
          <tr>
            <td><strong>${esc(o.code)}</strong></td>
            <td>
              <span class="ticket-type-pill ${isDel ? "delivery" : "dine_in"}">${isDel ? "Delivery" : "Dine-in"}</span>
              <div style="font-size:12px;color:var(--ink-soft);margin-top:2px">${isDel ? esc(o.customer_phone || o.customer_name || "—") : "Table " + o.table_no}</div>
              ${isDel && o.delivery_partner_name ? `<div style="font-size:11px;color:var(--info);font-weight:600">🛵 ${esc(o.delivery_partner_name)}</div>` : ""}
            </td>
            <td style="max-width:260px;font-size:12.5px">${o.items.map((it) => `${it.qty}× ${esc(it.item_name)}`).join(", ")}</td>
            <td style="white-space:nowrap">${prepCell}</td>
            <td><strong>${money(o.total)}</strong>${isDel && o.delivery_fee ? `<div style="font-size:11px;color:var(--ink-muted)">+${money(o.delivery_fee)} fee</div>` : ""}</td>
            <td>${o.gps_verified ? `<span class="ticket-gps-pill">✓ ${esc(fmtDist(o.gps_distance_m))}</span>` : `<span style="font-size:12px;color:var(--ink-muted)">—</span>`}</td>
            <td><span class="status-pill st-${esc(stShort)}">${esc(o.status)}</span></td>
            <td>${esc(o.payment_method || o.payment_status)}<div style="font-size:11px;color:var(--ink-muted)">${o.payment_timing === "before" ? "Pay Before" : "Pay After"}${o.payment_ref ? " · " + esc(o.payment_ref) : ""}</div></td>
            <td>${formatDateTime(o.created)}</td>
            <td>${esc(o.handled_by || "—")}</td>
          </tr>
        `;
          })
          .join("")}
      </tbody>
    </table>
  `;
}

/* ------------------------------------------------------------------
   Analytics Tab (Pure SVG Charts)
------------------------------------------------------------------- */
async function loadAnalytics() {
  const data = await api(`/api/admin/analytics?days=${dash.analyticsRange}`);
  const ov = data.overview;
  $("#analyticsKpis").innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Paid Revenue</div><div class="kpi-value">${money(ov.revenue)}</div><div class="kpi-sub">Last ${data.days} days</div></div>
    <div class="kpi-card"><div class="kpi-label">Total Orders</div><div class="kpi-value">${ov.total_orders}</div><div class="kpi-sub">${ov.paid_orders} paid · ${ov.cancelled_orders} cancelled</div></div>
    <div class="kpi-card"><div class="kpi-label">Avg. Order Value</div><div class="kpi-value">${money(ov.avg_order_value)}</div><div class="kpi-sub">Per settled bill</div></div>
    <div class="kpi-card"><div class="kpi-label">Avg. Prep Time</div><div class="kpi-value">${ov.avg_prep_min !== null && ov.avg_prep_min !== undefined ? ov.avg_prep_min + " min" : "—"}</div><div class="kpi-sub">Orders marked Ready</div></div>
    <div class="kpi-card"><div class="kpi-label">Tax Collected</div><div class="kpi-value">${money(ov.tax_collected)}</div><div class="kpi-sub">GST on settled orders</div></div>
  `;

  const maxRev = Math.max(1, ...data.daily.map((d) => d.revenue));
  const dailySvg = (() => {
    const w = 520;
    const h = 210;
    const padL = 38;
    const padB = 26;
    const plotW = w - padL - 10;
    const plotH = h - padB - 16;
    const bw = Math.max(4, plotW / data.daily.length - 4);
    const bars = data.daily
      .map((d, i) => {
        const bh = Math.round((d.revenue / maxRev) * plotH);
        const x = padL + i * (plotW / data.daily.length) + 2;
        const y = 12 + plotH - bh;
        const lbl = d.day.slice(5);
        const showLbl = data.daily.length <= 14 || i % Math.ceil(data.daily.length / 8) === 0;
        return `
          <rect x="${x.toFixed(1)}" y="${y}" width="${bw.toFixed(1)}" height="${bh}" rx="3" fill="${d.revenue ? "#d95b16" : "#eadecf"}">
            <title>${d.day}: ${money(d.revenue)} (${d.orders} orders)</title>
          </rect>
          ${showLbl ? `<text x="${(x + bw / 2).toFixed(1)}" y="${h - 8}" font-size="9.5" fill="#788292" text-anchor="middle">${lbl}</text>` : ""}
        `;
      })
      .join("");
    return `<svg class="svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Daily revenue chart">
      <line x1="${padL}" y1="12" x2="${padL}" y2="${12 + plotH}" stroke="#eadecf"/>
      <line x1="${padL}" y1="${12 + plotH}" x2="${w - 8}" y2="${12 + plotH}" stroke="#eadecf"/>
      <text x="4" y="20" font-size="9.5" fill="#788292">${money(maxRev)}</text>
      <text x="4" y="${12 + plotH}" font-size="9.5" fill="#788292">0</text>
      ${bars}
    </svg>`;
  })();

  const barList = (items, labelKey, valueKey, fmt, cls = "") => {
    if (!items.length) return `<p style="color:var(--ink-muted);font-size:13px">No data in this date range yet.</p>`;
    const mx = Math.max(1, ...items.map((x) => x[valueKey]));
    return `<div class="bar-list">${items
      .map(
        (x) => `
      <div class="bar-row">
        <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(x[labelKey])}</span>
        <div class="bar-track"><div class="bar-fill ${cls}" style="width:${Math.round((x[valueKey] / mx) * 100)}%"></div></div>
        <strong>${fmt(x)}</strong>
      </div>
    `
      )
      .join("")}</div>`;
  };

  const orderTypeRows = (data.order_type_breakdown || []).map((x) => ({
    ...x,
    label: x.order_type === "delivery" ? "Delivery" : "Dine-in",
  }));

  $("#analyticsCharts").innerHTML = `
    <div class="chart-card"><h3>Daily Paid Revenue</h3>${dailySvg}</div>
    <div class="chart-card"><h3>Dine-in vs Delivery</h3>${barList(orderTypeRows, "label", "count", (x) => `${x.count} (${money(x.revenue)})`, "green")}</div>
    <div class="chart-card"><h3>Top Selling Dishes</h3>${barList(data.top_dishes, "name", "qty", (x) => `${x.qty} (${money(x.revenue)})`)}</div>
    <div class="chart-card"><h3>Revenue by Category</h3>${barList(data.category_revenue, "category", "revenue", (x) => money(x.revenue), "navy")}</div>
    <div class="chart-card"><h3>Payment Methods</h3>${barList(data.payment_breakdown, "method", "revenue", (x) => `${money(x.revenue)} (${x.count})`, "green")}</div>
    <div class="chart-card"><h3>Orders by Status</h3>${barList(data.status_breakdown, "status", "count", (x) => String(x.count))}</div>
    <div class="chart-card"><h3>Peak Order Hours (UTC)</h3>${barList(data.peak_hours.map((p) => ({ ...p, lbl: p.hour + ":00" })), "lbl", "orders", (x) => String(x.orders), "navy")}</div>
  `;
}

/* ------------------------------------------------------------------
   Enquiries Tab
------------------------------------------------------------------- */
async function loadEnquiries() {
  const st = $("#enqStatusFilter").value;
  const rows = await api(`/api/enquiries${st ? "?status=" + encodeURIComponent(st) : ""}`);
  dash.enquiries = rows;
  if (!rows.length) {
    $("#enquiriesTable").innerHTML = `<div class="empty-state" style="border:0"><strong>No enquiries yet</strong>Callback submissions from the website will show up here.</div>`;
    return;
  }
  $("#enquiriesTable").innerHTML = `
    <table class="data-table">
      <thead><tr><th>Contact</th><th>Restaurant</th><th>Interest</th><th>Status</th><th>Date</th><th>Actions</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (l) => `
          <tr>
            <td><strong>${esc(l.name)}</strong><div style="font-size:12px;color:var(--ink-muted)">${esc(l.phone)}${l.email ? " · " + esc(l.email) : ""}</div></td>
            <td>${esc(l.business || "—")}</td>
            <td>${esc(l.interest)}${l.message ? `<div style="font-size:12px;color:var(--ink-muted)">${esc(l.message)}</div>` : ""}</td>
            <td>
              <select class="select" data-enq-status="${l.id}" style="padding:5px 8px;font-size:12.5px">
                ${ENQ_STATUSES.map((s) => `<option value="${s}" ${s === l.status ? "selected" : ""}>${s}</option>`).join("")}
              </select>
            </td>
            <td>${formatDateTime(l.created)}</td>
            <td><button type="button" class="btn btn-sm btn-danger" data-enq-del="${l.id}">Delete</button></td>
          </tr>
        `
          )
          .join("")}
      </tbody>
    </table>
  `;
}

/* ------------------------------------------------------------------
   Staff Management Tab
------------------------------------------------------------------- */
async function loadStaff() {
  const rows = await api("/api/admin/staff");
  const isAdmin = can("admin");
  $("#staffTable").innerHTML = `
    <table class="data-table">
      <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Contact</th><th>PIN</th><th>Status</th><th>Last login</th><th>Actions</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (u) => `
          <tr>
            <td><strong>${esc(u.full_name)}</strong></td>
            <td>${esc(u.username)}</td>
            <td><span class="role-tag">${esc(u.role)}</span></td>
            <td style="font-size:12px;color:var(--ink-soft)">${esc(u.email || "—")}${u.phone ? `<br>${esc(u.phone)}` : ""}</td>
            <td>${u.has_pin ? "Yes" : "No"}</td>
            <td><span class="status-pill ${u.is_active ? "st-active" : "st-inactive"}">${u.is_active ? "Active" : "Disabled"}</span></td>
            <td>${formatDateTime(u.last_login_at)}</td>
            <td>
              ${
                isAdmin
                  ? `<div style="display:flex;gap:6px">
                      <button type="button" class="btn btn-sm" data-staff-edit='${esc(JSON.stringify(u))}'>Edit</button>
                      <button type="button" class="btn btn-sm btn-danger" data-staff-del="${u.id}">Delete</button>
                    </div>`
                  : "View only"
              }
            </td>
          </tr>
        `
          )
          .join("")}
      </tbody>
    </table>
  `;
}

function openStaffModal(user = null) {
  const isEdit = Boolean(user);
  openModal({
    title: isEdit ? `Edit staff — ${user.username}` : "Add staff member",
    bodyHtml: `
      <form id="staffForm">
        <div class="form-grid">
          <div class="field"><label>Username *</label><input class="input" name="username" value="${esc(isEdit ? user.username : "")}" ${isEdit ? "disabled" : "required"} minlength="3" maxlength="32"></div>
          <div class="field"><label>Full name *</label><input class="input" name="full_name" value="${esc(isEdit ? user.full_name : "")}" required maxlength="80"></div>
          <div class="field"><label>Email (for OTP)</label><input class="input" name="email" type="email" maxlength="120" value="${esc(isEdit ? user.email || "" : "")}" placeholder="ap424300@gmail.com"></div>
          <div class="field"><label>Phone (for SMS OTP)</label><input class="input" name="phone" type="tel" maxlength="30" value="${esc(isEdit ? user.phone || "" : "")}" placeholder="+91 7535970735"></div>
          <div class="field"><label>Role *</label>
            <select class="select" name="role">
              ${STAFF_ROLES.map((r) => `<option value="${r}" ${(isEdit ? user.role : "waiter") === r ? "selected" : ""}>${r}</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>${isEdit ? "New password (optional)" : "Password (min 8 chars) *"}</label><input class="input" name="password" type="password" minlength="8" ${isEdit ? "" : "required"}></div>
          <div class="field"><label>Optional kiosk PIN (4-10 digits)</label><input class="input" name="pin" type="password" inputmode="numeric" placeholder="${isEdit ? "Leave blank to keep" : "Optional"}"></div>
        </div>
        ${isEdit ? `<div class="check-row"><label class="check-label"><input type="checkbox" name="is_active" ${user.is_active ? "checked" : ""}> Account active</label></div>` : ""}
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? "Save changes" : "Create account"}</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#staffForm").onsubmit = async (e) => {
        e.preventDefault();
        const f = e.target;
        const payload = {
          full_name: f.full_name.value,
          email: f.email.value.trim(),
          phone: f.phone.value.trim(),
          role: f.role.value,
        };
        if (!isEdit) payload.username = f.username.value;
        if (f.password.value) payload.password = f.password.value;
        if (!isEdit && f.pin.value) payload.pin = f.pin.value;
        else if (isEdit && f.pin.value) payload.pin = f.pin.value;
        if (isEdit) payload.is_active = f.is_active.checked;
        try {
          if (isEdit) await api(`/api/admin/staff/${user.id}`, "PATCH", payload);
          else await api("/api/admin/staff", "POST", payload);
          toast(isEdit ? "Staff updated." : "Staff account created.", "success");
          close();
          await loadStaff();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

/* ------------------------------------------------------------------
   Settings & Audit Log
------------------------------------------------------------------- */
async function loadSettings() {
  const s = await api("/api/admin/settings");
  dash.settings = s;
  const form = $("#settingsForm");
  for (const [k, v] of Object.entries(s)) {
    const field = form.elements[k];
    if (!field) continue;
    if (field.type === "checkbox") field.checked = v === "1";
    else field.value = v;
  }
  updateGpsHint();
}

function updateGpsHint() {
  const hint = $("#gpsConfigHint");
  if (!hint) return;
  const lat = $("#settingRestLat")?.value.trim();
  const lng = $("#settingRestLng")?.value.trim();
  if (lat && lng) {
    hint.textContent = `Configured pin: ${lat}, ${lng}`;
    hint.style.color = "var(--success)";
  } else {
    hint.textContent = "Set restaurant coordinates before enabling GPS Guard enforcement.";
    hint.style.color = "var(--ink-muted)";
  }
}

async function loadAudit() {
  const rows = await api("/api/admin/audit-logs?limit=150");
  if (!rows.length) {
    $("#auditTable").innerHTML = `<div class="empty-state" style="border:0"><strong>No audit entries yet</strong></div>`;
    return;
  }
  $("#auditTable").innerHTML = `
    <table class="data-table">
      <thead><tr><th>Time</th><th>Actor</th><th>Role</th><th>Action</th><th>Entity</th><th>Details</th><th>IP</th></tr></thead>
      <tbody>
        ${rows
          .map(
            (r) => `
          <tr>
            <td style="white-space:nowrap">${formatDateTime(r.created_at)}</td>
            <td><strong>${esc(r.actor_name)}</strong></td>
            <td><span class="role-tag">${esc(r.actor_role)}</span></td>
            <td>${esc(r.action)}</td>
            <td>${esc(r.entity_type)}${r.entity_id ? ` #${esc(r.entity_id)}` : ""}</td>
            <td style="max-width:280px">${esc(r.details)}</td>
            <td style="font-size:12px;color:var(--ink-muted)">${esc(r.ip_address)}</td>
          </tr>
        `
          )
          .join("")}
      </tbody>
    </table>
  `;
}

function openChangePasswordModal() {
  openModal({
    title: "Change your password",
    bodyHtml: `
      <form id="cpwForm">
        <div class="field"><label>Current password</label><input class="input" name="current_password" type="password" required></div>
        <div class="field"><label>New password (min 8 chars)</label><input class="input" name="new_password" type="password" minlength="8" required></div>
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">Update password</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#cpwForm").onsubmit = async (e) => {
        e.preventDefault();
        try {
          await api("/api/auth/change-password", "POST", Object.fromEntries(new FormData(e.target)));
          toast("Password updated successfully.", "success");
          close();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

/* ------------------------------------------------------------------
   Global Event Bindings
------------------------------------------------------------------- */
let _otpCooldownTimer = null;

function setLoginMode(mode) {
  $$("[data-login-mode]").forEach((b) => b.classList.toggle("active", b.dataset.loginMode === mode));
  $("#accountLoginForm").hidden = mode !== "account";
  $("#otpLoginForm").hidden = mode !== "otp";
  $("#pinLoginForm").hidden = mode !== "pin";
  $("#loginError").hidden = true;
}

function startOtpCooldown(seconds = 45) {
  clearInterval(_otpCooldownTimer);
  const btn = $("#sendOtpBtn");
  let left = seconds;
  btn.disabled = true;
  btn.textContent = `Resend OTP in ${left}s`;
  _otpCooldownTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(_otpCooldownTimer);
      btn.disabled = false;
      btn.textContent = "Resend 6-digit OTP";
    } else {
      btn.textContent = `Resend OTP in ${left}s`;
    }
  }, 1000);
}

$$("[data-login-mode]").forEach((tab) => {
  tab.onclick = () => setLoginMode(tab.dataset.loginMode);
});

async function handleLogin(payload) {
  initAudio();
  const errEl = $("#loginError");
  errEl.hidden = true;
  try {
    const res = await api("/api/auth/login", "POST", payload);
    if (res && res.otp_required) {
      setLoginMode("otp");
      $("#otpIdentifier").value = res.identifier || payload.username || "";
      $("#otpVerifyBox").hidden = false;
      const infoEl = $("#otpInfo");
      infoEl.textContent = res.message || `OTP sent to ${res.destination}.`;
      infoEl.hidden = false;
      startOtpCooldown(res.cooldown_seconds || 45);
      $("#otpCode").focus();
      toast("OTP verification required for admin login.", "info");
      return;
    }
    toast(`Welcome back, ${res.user.full_name}!`, "success");
    await enterDashboard(res.user);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
}

$("#sendOtpBtn").onclick = async () => {
  initAudio();
  const errEl = $("#loginError");
  const infoEl = $("#otpInfo");
  errEl.hidden = true;
  infoEl.hidden = true;
  const identifier = $("#otpIdentifier").value.trim();
  const channel = $("#otpChannel").value;
  if (!identifier) {
    errEl.textContent = "Enter your admin username, email, or phone number.";
    errEl.hidden = false;
    return;
  }
  const btn = $("#sendOtpBtn");
  btn.disabled = true;
  btn.textContent = "Sending OTP…";
  try {
    const res = await api("/api/auth/otp/request", "POST", { identifier, channel });
    $("#otpVerifyBox").hidden = false;
    infoEl.textContent = res.message || `OTP sent to ${res.destination}.`;
    infoEl.hidden = false;
    startOtpCooldown(res.cooldown_seconds || 45);
    $("#otpCode").focus();
    toast(res.message || "OTP sent!", "success");
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
    btn.disabled = false;
    btn.textContent = "Send 6-digit OTP";
  }
};

$("#otpLoginForm").onsubmit = async (e) => {
  e.preventDefault();
  initAudio();
  const errEl = $("#loginError");
  errEl.hidden = true;
  const identifier = $("#otpIdentifier").value.trim();
  const otp = $("#otpCode").value.replace(/\D/g, "");
  if (!identifier || otp.length !== 6) {
    errEl.textContent = "Enter the 6-digit OTP sent to you.";
    errEl.hidden = false;
    return;
  }
  const btn = $("#verifyOtpBtn");
  btn.disabled = true;
  try {
    const res = await api("/api/auth/otp/verify", "POST", { identifier, otp });
    clearInterval(_otpCooldownTimer);
    $("#otpCode").value = "";
    toast(`Welcome back, ${res.user.full_name}!`, "success");
    await enterDashboard(res.user);
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
  }
};

$("#accountLoginForm").onsubmit = (e) => {
  e.preventDefault();
  handleLogin({
    mode: "account",
    username: $("#loginUsername").value.trim(),
    password: $("#loginPassword").value,
  });
};

$("#pinLoginForm").onsubmit = (e) => {
  e.preventDefault();
  handleLogin({ mode: "pin", pin: $("#loginPin").value.trim() });
};

$("#logoutBtn").onclick = async () => {
  try {
    await api("/api/auth/logout", "POST");
  } catch {}
  showLogin();
  toast("Signed out safely.", "info");
};

$("#sideToggle").onclick = () => $("#sidebar").classList.toggle("open");
$("#changePwBtn").onclick = openChangePasswordModal;
$("#refreshNowBtn").onclick = () => switchTab(dash.tab);
$("#soundToggleBtn").onclick = () => {
  initAudio();
  dash.soundEnabled = !dash.soundEnabled;
  $("#soundToggleBtn").textContent = dash.soundEnabled ? "🔔 Sound on" : "🔕 Sound off";
};

$("#addTableBtn").onclick = () => openTableModal(null);
$("#addPartnerBtn").onclick = () => openPartnerModal(null);
$("#zoneFilter").onchange = renderTables;
$("#qrRegenBtn").onclick = loadQRCodes;
$("#qrIncludeToken").onchange = loadQRCodes;
$("#qrPrintBtn").onclick = () => print();
$("#addDishBtn").onclick = () => openDishModal(null);
$("#manageCatsBtn").onclick = openCategoriesModal;
$("#menuSearch").oninput = debounce(renderMenuTable, 120);
$("#menuCatFilter").onchange = renderMenuTable;
$("#histApplyBtn").onclick = loadHistory;
$("#enqStatusFilter").onchange = loadEnquiries;
$("#addStaffBtn").onclick = () => openStaffModal(null);
$("#reloadAuditBtn").onclick = loadAudit;

$("#captureRestGpsBtn").onclick = () => {
  if (!("geolocation" in navigator)) {
    return toast("Geolocation is not supported in this browser.", "error");
  }
  const btn = $("#captureRestGpsBtn");
  btn.disabled = true;
  btn.textContent = "Locating…";
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      $("#settingRestLat").value = pos.coords.latitude.toFixed(6);
      $("#settingRestLng").value = pos.coords.longitude.toFixed(6);
      updateGpsHint();
      toast(`Captured coordinates (±${Math.round(pos.coords.accuracy)} m). Click Save settings.`, "success", 4500);
      btn.disabled = false;
      btn.textContent = "📍 Use my current location";
    },
    (err) => {
      toast(err.message || "Could not get your current location.", "error");
      btn.disabled = false;
      btn.textContent = "📍 Use my current location";
    },
    { enableHighAccuracy: true, timeout: 12000 }
  );
};

$("#clearRestGpsBtn").onclick = () => {
  $("#settingRestLat").value = "";
  $("#settingRestLng").value = "";
  updateGpsHint();
};

$("#parseGpsPasteBtn").onclick = () => {
  const raw = ($("#gpsPasteInput").value || "").trim();
  if (!raw) return toast("Paste coordinates or a Google Maps URL first.", "warning");
  // Matches @lat,lng, ?q=lat,lng, ll=lat,lng, !3dlat!4dlng, or plain "lat, lng"
  const m =
    raw.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/) ||
    raw.match(/@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/) ||
    raw.match(/[?&](?:q|ll)=(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/) ||
    raw.match(/(-?\d{1,2}\.\d+)[,\s]+(-?\d{1,3}\.\d+)/);
  if (!m) {
    return toast("Could not find valid latitude & longitude in that text.", "error");
  }
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return toast("Parsed coordinates are out of range.", "error");
  }
  $("#settingRestLat").value = lat.toFixed(6);
  $("#settingRestLng").value = lng.toFixed(6);
  updateGpsHint();
  toast(`Applied ${lat.toFixed(6)}, ${lng.toFixed(6)}. Click Save settings.`, "success");
};

$("#settingRestLat").oninput = updateGpsHint;
$("#settingRestLng").oninput = updateGpsHint;

$("#settingsForm").onsubmit = async (e) => {
  e.preventDefault();
  const f = e.target;
  const payload = Object.fromEntries(new FormData(f));
  payload.accepting_orders = f.accepting_orders.checked ? "1" : "0";
  payload.require_admin_otp = f.require_admin_otp.checked ? "1" : "0";
  payload.delivery_enabled = f.delivery_enabled.checked ? "1" : "0";
  payload.require_delivery_otp = f.require_delivery_otp.checked ? "1" : "0";
  payload.allow_pay_before = f.allow_pay_before.checked ? "1" : "0";
  payload.allow_pay_after = f.allow_pay_after.checked ? "1" : "0";
  payload.gps_guard_enabled = f.gps_guard_enabled.checked ? "1" : "0";
  payload.gps_guard_require_dine_in = f.gps_guard_require_dine_in.checked ? "1" : "0";
  payload.gps_guard_require_delivery = f.gps_guard_require_delivery.checked ? "1" : "0";
  try {
    const saved = await api("/api/admin/settings", "PATCH", payload);
    setCurrencySymbol(saved.currency_symbol);
    $("#sideRestName").textContent = saved.restaurant_name;
    updateGpsHint();
    toast("Settings saved successfully.", "success");
  } catch (err) {
    toast(err.message, "error");
  }
};

document.addEventListener("click", async (e) => {
  const nav = e.target.closest(".nav-item[data-tab]");
  if (nav) return switchTab(nav.dataset.tab);

  const rangeBtn = e.target.closest("[data-range]");
  if (rangeBtn) {
    dash.analyticsRange = Number(rangeBtn.dataset.range);
    $$("[data-range]").forEach((b) => b.classList.toggle("btn-primary", b === rangeBtn));
    return loadAnalytics();
  }

  const cfBtn = e.target.closest("[data-calls-filter]");
  if (cfBtn) {
    dash.callsFilter = cfBtn.dataset.callsFilter;
    $$("[data-calls-filter]").forEach((b) => b.classList.toggle("btn-primary", b === cfBtn));
    return loadCalls();
  }

  try {
    const oSet = e.target.closest("[data-order-set]");
    if (oSet) {
      const [id, status] = oSet.dataset.orderSet.split(":");
      await api(`/api/orders/${id}`, "PATCH", { status });
      toast(`Order moved to ${status}.`, "success");
      return pollCore();
    }
    const oRej = e.target.closest("[data-order-reject]");
    if (oRej) {
      const [id, st] = oRej.dataset.orderReject.split(":");
      return openRejectModal(Number(id), st);
    }
    const oPay = e.target.closest("[data-order-pay]");
    if (oPay) return openPayModal(Number(oPay.dataset.orderPay));

    const oVerify = e.target.closest("[data-order-verify-pay]");
    if (oVerify) return openVerifyPayModal(Number(oVerify.dataset.orderVerifyPay));

    const oQrPay = e.target.closest("[data-order-pay-qr]");
    if (oQrPay) return openOrderPaymentQrModal(oQrPay.dataset.orderPayQr);

    const oDisp = e.target.closest("[data-order-dispatch]");
    if (oDisp) {
      const [id, mode] = oDisp.dataset.orderDispatch.split(":");
      return openDispatchModal(Number(id), mode === "assign");
    }
    const oDeliv = e.target.closest("[data-order-deliver]");
    if (oDeliv) return openDeliverModal(Number(oDeliv.dataset.orderDeliver));

    const pEdit = e.target.closest("[data-partner-edit]");
    if (pEdit) return openPartnerModal(JSON.parse(pEdit.dataset.partnerEdit));
    const pDel = e.target.closest("[data-partner-del]");
    if (pDel) {
      const ok = await confirmDialog({ title: "Delete rider", message: "Remove this delivery partner from your fleet?", confirmText: "Delete", danger: true });
      if (!ok) return;
      await api(`/api/delivery-partners/${pDel.dataset.partnerDel}`, "DELETE");
      toast("Rider deleted.", "success");
      return loadDispatch();
    }

    const prepAdj = e.target.closest("[data-prep-adj]");
    if (prepAdj) {
      const [id, mins] = prepAdj.dataset.prepAdj.split(":");
      await api(`/api/orders/${id}`, "PATCH", { estimated_prep_min: Number(mins) });
      toast(`Prep time updated to ${mins} min.`, "info");
      return pollCore();
    }

    const cAck = e.target.closest("[data-call-ack]");
    if (cAck) {
      await api(`/api/calls/${cAck.dataset.callAck}`, "PATCH", { status: "Acknowledged" });
      await pollCore();
      if (dash.tab === "calls") await loadCalls();
      return;
    }
    const cRes = e.target.closest("[data-call-resolve]");
    if (cRes) {
      await api(`/api/calls/${cRes.dataset.callResolve}`, "DELETE");
      toast("Request resolved.", "success");
      await pollCore();
      if (dash.tab === "calls") await loadCalls();
      return;
    }

    const stockBtn = e.target.closest("[data-stock]");
    if (stockBtn) {
      const [id, val] = stockBtn.dataset.stock.split(":");
      await api(`/api/menu/${id}`, "PATCH", { available: Number(val) === 1 });
      toast(Number(val) === 1 ? "Marked available." : "Marked sold out.", "success");
      return loadMenuManager();
    }

    const dEdit = e.target.closest("[data-dish-edit]");
    if (dEdit) {
      const item = dash.menu.find((m) => m.id === Number(dEdit.dataset.dishEdit));
      if (item) return openDishModal(item);
    }
    const dDel = e.target.closest("[data-dish-del]");
    if (dDel) {
      const ok = await confirmDialog({ title: "Delete dish", message: "Permanently remove this dish from the menu?", confirmText: "Delete", danger: true });
      if (!ok) return;
      await api(`/api/menu/${dDel.dataset.dishDel}`, "DELETE");
      toast("Dish deleted.", "success");
      return loadMenuManager();
    }

    const tEdit = e.target.closest("[data-table-edit]");
    if (tEdit) {
      const t = dash.tables.find((x) => x.id === Number(tEdit.dataset.tableEdit));
      if (t) return openTableModal(t);
    }
    const tQr = e.target.closest("[data-table-qr]");
    if (tQr) {
      const ok = await confirmDialog({ title: "Rotate QR token", message: "Previous signed QR codes for this table will stop working. Continue?", confirmText: "Rotate token", danger: true });
      if (!ok) return;
      await api(`/api/tables/${tQr.dataset.tableQr}/rotate-qr`, "POST");
      toast("QR token rotated. Reprint card if using signed tokens.", "success");
      return loadTables();
    }
    const tDel = e.target.closest("[data-table-del]");
    if (tDel) {
      const ok = await confirmDialog({ title: "Delete table", message: "Delete this table from the floor plan?", confirmText: "Delete", danger: true });
      if (!ok) return;
      await api(`/api/tables/${tDel.dataset.tableDel}`, "DELETE");
      toast("Table deleted.", "success");
      return loadTables();
    }

    const eDel = e.target.closest("[data-enq-del]");
    if (eDel) {
      const ok = await confirmDialog({ title: "Delete enquiry", message: "Remove this enquiry permanently?", confirmText: "Delete", danger: true });
      if (!ok) return;
      await api(`/api/enquiries/${eDel.dataset.enqDel}`, "DELETE");
      toast("Enquiry deleted.", "success");
      return loadEnquiries();
    }

    const sEdit = e.target.closest("[data-staff-edit]");
    if (sEdit) return openStaffModal(JSON.parse(sEdit.dataset.staffEdit));
    const sDel = e.target.closest("[data-staff-del]");
    if (sDel) {
      const ok = await confirmDialog({ title: "Delete staff member", message: "Remove this staff account permanently?", confirmText: "Delete", danger: true });
      if (!ok) return;
      await api(`/api/admin/staff/${sDel.dataset.staffDel}`, "DELETE");
      toast("Staff account deleted.", "success");
      return loadStaff();
    }
  } catch (err) {
    toast(err.message, "error");
  }
});

document.addEventListener("change", async (e) => {
  try {
    const tStat = e.target.closest("[data-table-status]");
    if (tStat) {
      await api(`/api/tables/${tStat.dataset.tableStatus}`, "PATCH", { status: tStat.value });
      toast("Table status updated.", "success");
      return loadTables();
    }
    const eStat = e.target.closest("[data-enq-status]");
    if (eStat) {
      await api(`/api/enquiries/${eStat.dataset.enqStatus}`, "PATCH", { status: eStat.value });
      toast("Enquiry status updated.", "success");
      return loadEnquiries();
    }
  } catch (err) {
    toast(err.message, "error");
  }
});

// Boot: check if an HttpOnly session is already active
(async () => {
  try {
    const me = await api("/api/auth/me");
    await enterDashboard(me);
  } catch {
    showLogin();
  }
})();
