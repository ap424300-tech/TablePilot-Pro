/* Dedicated Kitchen Display System (KDS) */
const kds = {
  user: null,
  view: "tickets",
  filter: "all",
  sound: true,
  audioCtx: null,
  pollTimer: null,
  tickTimer: null,
  firstLoad: true,
  seenOrderId: 0,
  lastOverdueCount: 0,
  openOrders: [],
  completedToday: [],
  allDay: [],
  stats: {},
  menu: [],
  checked: {}, // { [orderId]: { [itemId]: true } }
};

const CHECKED_KEY = "tp-kds-checked";

function loadChecked() {
  try {
    kds.checked = JSON.parse(localStorage.getItem(CHECKED_KEY) || "{}") || {};
  } catch {
    kds.checked = {};
  }
}

function saveChecked() {
  try {
    localStorage.setItem(CHECKED_KEY, JSON.stringify(kds.checked));
  } catch {}
}

function pruneChecked(openIds) {
  const keep = new Set(openIds.map(String));
  let changed = false;
  for (const key of Object.keys(kds.checked)) {
    if (!keep.has(key)) {
      delete kds.checked[key];
      changed = true;
    }
  }
  if (changed) saveChecked();
}

function initAudio() {
  try {
    if (!kds.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) kds.audioCtx = new Ctx();
    }
    if (kds.audioCtx && kds.audioCtx.state === "suspended") {
      kds.audioCtx.resume().catch(() => {});
    }
  } catch {}
}

function beep(freq = 740, dur = 0.22, delay = 0) {
  if (!kds.sound || !kds.audioCtx) return;
  try {
    const start = kds.audioCtx.currentTime + delay;
    const osc = kds.audioCtx.createOscillator();
    const gain = kds.audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.11, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
    osc.connect(gain);
    gain.connect(kds.audioCtx.destination);
    osc.start(start);
    osc.stop(start + dur);
  } catch {}
}

function playNewOrderChime() {
  beep(784, 0.22, 0);
  beep(1046, 0.34, 0.18);
}

function playOverdueAlert() {
  beep(440, 0.18, 0);
  beep(440, 0.18, 0.24);
}

function formatMMSS(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function updateClock() {
  const el = $("#kdsClock");
  if (!el) return;
  el.textContent = new Date().toLocaleTimeString("en-IN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  // Refresh live elapsed & overdue timers smoothly every second on ticket cards
  if (kds.view === "tickets" && kds.openOrders.length) {
    $$("[data-elapsed-start]").forEach((node) => {
      const startMs = Number(node.dataset.elapsedStart);
      if (startMs) node.textContent = formatMMSS((Date.now() - startMs) / 1000);
    });
  }
}

function setLive(ok) {
  const el = $("#kdsLive");
  if (!el) return;
  el.classList.toggle("offline", !ok);
  el.lastElementChild.textContent = ok ? "Live" : "Reconnecting";
}

function showLogin(msg = "") {
  clearInterval(kds.pollTimer);
  clearInterval(kds.tickTimer);
  kds.pollTimer = null;
  kds.tickTimer = null;
  kds.user = null;
  $("#kdsLoginView").hidden = false;
  $("#kdsApp").hidden = true;
  const err = $("#kdsLoginErr");
  if (msg) {
    err.textContent = msg;
    err.hidden = false;
  } else {
    err.hidden = true;
  }
}

async function enterKds(user) {
  kds.user = user;
  kds.firstLoad = true;
  kds.seenOrderId = 0;
  kds.lastOverdueCount = 0;
  loadChecked();

  $("#kdsLoginView").hidden = true;
  $("#kdsApp").hidden = false;
  $("#kdsUserLabel").textContent = user.full_name || user.username;
  $("#kdsRoleLabel").textContent = user.role;

  updateClock();
  await pollKitchen();
  clearInterval(kds.pollTimer);
  clearInterval(kds.tickTimer);
  kds.pollTimer = setInterval(() => pollKitchen().catch(() => {}), 3500);
  kds.tickTimer = setInterval(updateClock, 1000);
}

async function pollKitchen() {
  try {
    const data = await api("/api/kitchen/state");
    setLive(true);
    setCurrencySymbol(data.currency_symbol);
    $("#kdsRestName").textContent = data.restaurant_name || "Kesari Cafe";

    kds.openOrders = data.open_orders || [];
    kds.completedToday = data.completed_today || [];
    kds.allDay = data.all_day || [];
    kds.stats = data.stats || {};

    pruneChecked(kds.openOrders.map((o) => o.id));

    const maxId = kds.openOrders.reduce((m, o) => Math.max(m, o.id), 0);
    const overdue = kds.stats.overdue_count || 0;
    if (!kds.firstLoad) {
      if (maxId > kds.seenOrderId) {
        playNewOrderChime();
        toast("New kitchen ticket received!", "info");
      } else if (overdue > kds.lastOverdueCount) {
        playOverdueAlert();
        toast(`${overdue} ticket(s) overdue!`, "warning");
      }
    }
    kds.seenOrderId = Math.max(kds.seenOrderId, maxId);
    kds.lastOverdueCount = overdue;
    kds.firstLoad = false;

    renderStats();
    if (kds.view === "tickets") renderTickets();
    else if (kds.view === "allday") renderAllDay();
    else if (kds.view === "completed") renderCompleted();
  } catch (err) {
    if (err.status === 401 || err.status === 429) return showLogin(err.message);
    setLive(false);
  }
}

function ticketUrgency(o) {
  if (o.status === "Ready" || o.status === "Served" || o.status === "Out for Delivery" || o.status === "Delivered") {
    return { cls: "ready", late: false, diffMin: 0, startMs: new Date(o.accepted_at || o.created).getTime() };
  }
  const est = Number(o.estimated_prep_min || 15);
  const startMs = new Date(o.accepted_at || o.created).getTime();
  const elapsedMin = Number.isNaN(startMs) ? 0 : (Date.now() - startMs) / 60000;
  const diffMin = Math.ceil(est - elapsedMin);
  if (elapsedMin >= est) return { cls: "late", late: true, diffMin, startMs };
  if (elapsedMin >= est * 0.65) return { cls: "warn", late: false, diffMin, startMs };
  return { cls: "", late: false, diffMin, startMs };
}

function renderStats() {
  const s = kds.stats;
  $("#kdsStats").innerHTML = `
    <div class="kds-stat info"><span>New</span><strong>${s.new_count || 0}</strong></div>
    <div class="kds-stat warn"><span>Preparing</span><strong>${(s.accepted_count || 0) + (s.preparing_count || 0)}</strong></div>
    <div class="kds-stat ${s.overdue_count ? "alert" : ""}"><span>Overdue</span><strong>${s.overdue_count || 0}</strong></div>
    <div class="kds-stat ok"><span>Ready</span><strong>${s.ready_count || 0}</strong></div>
    <div class="kds-stat"><span>Items to Cook</span><strong>${s.items_to_cook || 0}</strong></div>
    <div class="kds-stat"><span>Avg Prep Today</span><strong>${s.avg_prep_today ? s.avg_prep_today + "m" : "—"}</strong></div>
  `;
}

function filteredTickets() {
  // Show tickets relevant to the kitchen (hide already Served/Out/Delivered unless none)
  const kitchenOpen = kds.openOrders.filter((o) => ["New", "Accepted", "Preparing", "Ready"].includes(o.status));
  return kitchenOpen.filter((o) => {
    if (kds.filter === "new") return o.status === "New";
    if (kds.filter === "preparing") return o.status === "Accepted" || o.status === "Preparing";
    if (kds.filter === "ready") return o.status === "Ready";
    if (kds.filter === "dine_in") return (o.order_type || "dine_in") === "dine_in";
    if (kds.filter === "delivery") return o.order_type === "delivery";
    if (kds.filter === "overdue") return ticketUrgency(o).late;
    return true;
  });
}

function canKitchenAct() {
  return kds.user && ["admin", "manager", "kitchen"].includes(kds.user.role);
}

function renderTickets() {
  const list = filteredTickets();
  const grid = $("#kdsTicketGrid");
  if (!list.length) {
    grid.innerHTML = `<div class="kds-empty"><strong>Kitchen queue is clear</strong>New dine-in and delivery orders will appear here automatically.</div>`;
    return;
  }
  const canAct = canKitchenAct();
  grid.innerHTML = list
    .map((o) => {
      const urg = ticketUrgency(o);
      const isDel = o.order_type === "delivery";
      const est = Number(o.estimated_prep_min || 15);
      const orderChecked = kds.checked[o.id] || {};
      const stCls = o.status.toLowerCase();
      const etaLabel =
        o.status === "Ready"
          ? o.actual_prep_min
            ? `Done in ${o.actual_prep_min}m`
            : `Est. ${est}m`
          : urg.late
            ? `OVERDUE +${Math.max(1, Math.abs(urg.diffMin))}m`
            : `~${Math.max(1, urg.diffMin)}m left`;

      let actions = "";
      if (o.status === "New" && canAct) {
        actions = `
          <button type="button" class="kds-act accept" data-kds-set="${o.id}:Accepted">Accept</button>
          <button type="button" class="kds-act prep" data-kds-set="${o.id}:Preparing">Start Cook</button>
          <button type="button" class="kds-act reject" data-kds-rej="${o.id}:Rejected">Reject</button>
        `;
      } else if (o.status === "Accepted" && canAct) {
        actions = `
          <button type="button" class="kds-act prep" data-kds-set="${o.id}:Preparing">Start Cook</button>
          <button type="button" class="kds-act ready" data-kds-set="${o.id}:Ready">Mark Ready</button>
          <button type="button" class="kds-act reject" data-kds-rej="${o.id}:Cancelled">Cancel</button>
        `;
      } else if (o.status === "Preparing" && canAct) {
        actions = `
          <button type="button" class="kds-act ready" data-kds-set="${o.id}:Ready">Mark Ready</button>
          <button type="button" class="kds-act reject" data-kds-rej="${o.id}:Cancelled">Cancel</button>
        `;
      } else if (o.status === "Ready") {
        actions = `<div class="kds-ready-note">✓ Ready for ${isDel ? "rider dispatch" : "waiter pickup"}${o.actual_prep_min ? ` · Actual ${o.actual_prep_min} min` : ""}</div>`;
      } else {
        actions = `<div class="kds-ready-note" style="color:#9bb0cb">View-only mode (${esc(kds.user.role)})</div>`;
      }

      return `
        <article class="kds-ticket ${urg.cls}">
          <div class="kds-t-head">
            <div>
              <div class="kds-t-title">${isDel ? "DELIVERY" : `TABLE ${String(o.table_no).padStart(2, "0")}`}</div>
              <div class="kds-t-sub">
                <span class="kds-badge ${stCls}">${esc(o.status)}</span>
                ${isDel ? `<span class="kds-badge delivery">🛵 Delivery</span>` : ""}
                ${
                  o.payment_status === "Paid"
                    ? `<span class="kds-badge gps">PAID ✓</span>`
                    : o.payment_timing === "before"
                      ? `<span class="kds-badge preparing">PAY BEFORE</span>`
                      : `<span class="kds-badge new">PAY AFTER</span>`
                }
                ${o.gps_verified ? `<span class="kds-badge gps">GPS ✓</span>` : ""}
                <span>${esc(o.code)}</span>
                ${o.customer_name ? `<span>· ${esc(o.customer_name)}</span>` : ""}
              </div>
            </div>
            <div class="kds-timer-box">
              <div class="kds-elapsed" data-elapsed-start="${urg.startMs || 0}">${Number.isNaN(urg.startMs) ? "--:--" : formatMMSS((Date.now() - urg.startMs) / 1000)}</div>
              <div class="kds-eta">${esc(etaLabel)}</div>
            </div>
          </div>

          <ul class="kds-items">
            ${(o.items || [])
              .map((it) => {
                const isChk = Boolean(orderChecked[it.id]);
                return `
                  <li class="kds-item ${isChk ? "checked" : ""}" data-kds-chk="${o.id}:${it.id}">
                    <span class="kds-check">${isChk ? "✓" : ""}</span>
                    <span class="kds-item-qty">${it.qty}×</span>
                    <div style="flex:1;min-width:0">
                      <div class="kds-item-name">${esc(it.item_name)}</div>
                      ${it.item_notes ? `<span class="kds-item-note">⚠ ${esc(it.item_notes)}</span>` : ""}
                    </div>
                  </li>
                `;
              })
              .join("")}
          </ul>

          ${o.notes ? `<div class="kds-order-note">📝 Order note: ${esc(o.notes)}</div>` : ""}

          ${
            o.status !== "Ready"
              ? `<div class="kds-prep-bar">
                  <span>Target prep: ${est} min</span>
                  ${
                    canAct
                      ? `<span class="kds-prep-btns">
                          <button type="button" data-kds-prep="${o.id}:${Math.max(1, est - 5)}">−5m</button>
                          <button type="button" data-kds-prep="${o.id}:${Math.min(180, est + 5)}">+5m</button>
                          <button type="button" data-kds-prep="${o.id}:${Math.min(180, est + 10)}">+10m</button>
                        </span>`
                      : ""
                  }
                </div>`
              : ""
          }

          <div class="kds-t-actions">${actions}</div>
        </article>
      `;
    })
    .join("");
}

function renderAllDay() {
  const grid = $("#kdsAllDayGrid");
  if (!kds.allDay.length) {
    grid.innerHTML = `<div class="kds-empty"><strong>Nothing queued to cook</strong>All-day batch totals appear when active tickets arrive.</div>`;
    return;
  }
  grid.innerHTML = kds.allDay
    .map(
      (b) => `
      <div class="kds-batch-card">
        <div class="kds-batch-top">
          <div class="kds-batch-name">${esc(b.name)}</div>
          <div class="kds-batch-qty">×${b.qty}</div>
        </div>
        <div class="kds-batch-chips">
          ${b.tickets.map((t) => `<span class="kds-bchip">${esc(t.label)} · ${t.qty}× (${esc(t.status)})</span>`).join("")}
        </div>
        ${b.notes && b.notes.length ? `<div style="font-size:12px;color:#fde68a;font-weight:650">⚠ ${b.notes.map(esc).join(" | ")}</div>` : ""}
      </div>
    `
    )
    .join("");
}

async function loadStock() {
  try {
    kds.menu = await api("/api/menu/manage");
    const cats = ["All", ...new Set(kds.menu.map((m) => m.category).filter(Boolean))];
    const sel = $("#kdsStockCat");
    const cur = sel.value || "All";
    sel.innerHTML = cats.map((c) => `<option value="${esc(c)}" ${c === cur ? "selected" : ""}>${esc(c)}</option>`).join("");
    renderStock();
  } catch (err) {
    toast(err.message, "error");
  }
}

function renderStock() {
  const q = ($("#kdsStockSearch").value || "").trim().toLowerCase();
  const cat = $("#kdsStockCat").value || "All";
  const rows = kds.menu.filter((m) => {
    if (cat !== "All" && m.category !== cat) return false;
    if (q && !`${m.name} ${m.category}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const canToggle = canKitchenAct();
  const grid = $("#kdsStockGrid");
  if (!rows.length) {
    grid.innerHTML = `<div class="kds-empty"><strong>No matching dishes</strong></div>`;
    return;
  }
  grid.innerHTML = rows
    .map(
      (m) => `
      <div class="kds-stock-card ${m.available ? "" : "soldout"}">
        <div>
          <strong>${esc(m.name)}</strong>
          <small>${esc(m.category)} · ~${m.prep_time_min || 15}m</small>
        </div>
        ${
          canToggle
            ? `<button type="button" class="kds-stock-btn ${m.available ? "on" : "off"}" data-kds-stock="${m.id}:${m.available ? 0 : 1}">${m.available ? "In Stock" : "86 / Out"}</button>`
            : `<span class="kds-badge ${m.available ? "ready" : "delivery"}">${m.available ? "In Stock" : "Out"}</span>`
        }
      </div>
    `
    )
    .join("");
}

function renderCompleted() {
  const wrap = $("#kdsCompletedList");
  if (!kds.completedToday.length) {
    wrap.innerHTML = `<div class="kds-empty"><strong>No completed tickets yet today</strong>Orders marked Ready or finished will appear here.</div>`;
    return;
  }
  wrap.innerHTML = kds.completedToday
    .map((o) => {
      const isDel = o.order_type === "delivery";
      const prepStr = o.actual_prep_min
        ? `Actual ${o.actual_prep_min}m / Est ${o.estimated_prep_min || 15}m`
        : `Est ${o.estimated_prep_min || 15}m`;
      return `
        <div class="kds-comp-row">
          <div>
            <strong>${isDel ? "🛵 Delivery" : `Table ${o.table_no}`} · ${esc(o.code)}</strong>
            <div class="kds-comp-items">${(o.items || []).map((i) => `${i.qty}× ${esc(i.item_name)}`).join(", ")}</div>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span style="font-size:12px;color:#9bb0cb;font-weight:700">${esc(prepStr)}</span>
            <span class="kds-badge ${o.status === "Rejected" || o.status === "Cancelled" ? "delivery" : "ready"}">${esc(o.status)}</span>
            <span style="font-size:12px;color:#8ea3c2">${formatDateTime(o.ready_at || o.completed_at || o.updated_at || o.created)}</span>
          </div>
        </div>
      `;
    })
    .join("");
}

function switchView(view) {
  kds.view = view;
  $$("[data-kds-view]").forEach((b) => b.classList.toggle("active", b.dataset.kdsView === view));
  ["tickets", "allday", "stock", "completed"].forEach((v) => {
    const el = $(`#kdsView-${v}`);
    if (el) el.hidden = v !== view;
  });
  $("#kdsTicketFilters").hidden = view !== "tickets";
  if (view === "tickets") renderTickets();
  else if (view === "allday") renderAllDay();
  else if (view === "stock") loadStock();
  else if (view === "completed") renderCompleted();
}

function openRejectModal(orderId, statusWord) {
  openModal({
    title: `${statusWord} kitchen ticket`,
    bodyHtml: `
      <div class="field">
        <label for="kdsRejReason">Reason shown to guest &amp; logged</label>
        <input class="input" id="kdsRejReason" maxlength="180" value="${statusWord === "Rejected" ? "Ingredient temporarily out of stock" : "Cancelled by kitchen"}">
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-modal-close>Back</button>
        <button type="button" class="btn btn-danger" id="kdsRejConfirm">${esc(statusWord)} order</button>
      </div>
    `,
    onMount(el, close) {
      el.querySelector("#kdsRejConfirm").onclick = async () => {
        try {
          await api(`/api/orders/${orderId}`, "PATCH", {
            status: statusWord,
            rejection_reason: el.querySelector("#kdsRejReason").value.trim(),
          });
          toast(`Order marked ${statusWord.toLowerCase()}.`, "info");
          close();
          await pollKitchen();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

function toggleSound() {
  initAudio();
  kds.sound = !kds.sound;
  $("#kdsSoundBtn").textContent = kds.sound ? "🔔 Sound on" : "🔕 Muted";
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

/* Login form bindings */
$$("[data-kds-lmode]").forEach((tab) => {
  tab.onclick = () => {
    const mode = tab.dataset.kdsLmode;
    $$("[data-kds-lmode]").forEach((b) => b.classList.toggle("active", b === tab));
    $("#kdsAccountForm").hidden = mode !== "account";
    $("#kdsPinForm").hidden = mode !== "pin";
    $("#kdsLoginErr").hidden = true;
  };
});

async function doLogin(payload) {
  initAudio();
  $("#kdsLoginErr").hidden = true;
  try {
    const res = await api("/api/auth/login", "POST", payload);
    if (res && res.otp_required) {
      $("#kdsLoginErr").textContent = "Admin OTP 2FA is active. Please sign in via the Staff Portal first.";
      $("#kdsLoginErr").hidden = false;
      return;
    }
    toast(`Kitchen Display ready — ${res.user.full_name}`, "success");
    await enterKds(res.user);
  } catch (err) {
    $("#kdsLoginErr").textContent = err.message;
    $("#kdsLoginErr").hidden = false;
  }
}

$("#kdsAccountForm").onsubmit = (e) => {
  e.preventDefault();
  doLogin({ mode: "account", username: $("#kdsUser").value.trim(), password: $("#kdsPass").value });
};

$("#kdsPinForm").onsubmit = (e) => {
  e.preventDefault();
  doLogin({ mode: "pin", pin: $("#kdsPin").value.trim() });
};

/* Global KDS Controls */
$("#kdsSoundBtn").onclick = toggleSound;
$("#kdsTestSoundBtn").onclick = () => {
  initAudio();
  const prev = kds.sound;
  kds.sound = true;
  playNewOrderChime();
  kds.sound = prev;
};
$("#kdsRefreshBtn").onclick = () => pollKitchen();
$("#kdsFullBtn").onclick = toggleFullscreen;
$("#kdsLogoutBtn").onclick = async () => {
  try {
    await api("/api/auth/logout", "POST");
  } catch {}
  showLogin();
};
$("#kdsStockSearch").oninput = debounce(renderStock, 120);
$("#kdsStockCat").onchange = renderStock;

document.addEventListener("click", async (e) => {
  const vTab = e.target.closest("[data-kds-view]");
  if (vTab) return switchView(vTab.dataset.kdsView);

  const fPill = e.target.closest("[data-kds-filter]");
  if (fPill) {
    kds.filter = fPill.dataset.kdsFilter;
    $$("[data-kds-filter]").forEach((b) => b.classList.toggle("active", b === fPill));
    return renderTickets();
  }

  const chk = e.target.closest("[data-kds-chk]");
  if (chk) {
    const [oid, iid] = chk.dataset.kdsChk.split(":");
    kds.checked[oid] = kds.checked[oid] || {};
    if (kds.checked[oid][iid]) delete kds.checked[oid][iid];
    else kds.checked[oid][iid] = true;
    saveChecked();
    renderTickets();
    return;
  }

  try {
    const setBtn = e.target.closest("[data-kds-set]");
    if (setBtn) {
      initAudio();
      const [id, status] = setBtn.dataset.kdsSet.split(":");
      await api(`/api/orders/${id}`, "PATCH", { status });
      toast(`Ticket moved to ${status}.`, "success");
      return pollKitchen();
    }

    const rejBtn = e.target.closest("[data-kds-rej]");
    if (rejBtn) {
      const [id, st] = rejBtn.dataset.kdsRej.split(":");
      return openRejectModal(Number(id), st);
    }

    const prepBtn = e.target.closest("[data-kds-prep]");
    if (prepBtn) {
      const [id, mins] = prepBtn.dataset.kdsPrep.split(":");
      await api(`/api/orders/${id}`, "PATCH", { estimated_prep_min: Number(mins) });
      toast(`Prep time updated to ${mins} min.`, "info");
      return pollKitchen();
    }

    const stockBtn = e.target.closest("[data-kds-stock]");
    if (stockBtn) {
      const [id, val] = stockBtn.dataset.kdsStock.split(":");
      const avail = Number(val) === 1;
      await api(`/api/menu/${id}`, "PATCH", { available: avail });
      toast(avail ? "Dish marked IN STOCK." : "Dish marked 86 / SOLD OUT.", avail ? "success" : "warning");
      return loadStock();
    }
  } catch (err) {
    toast(err.message, "error");
  }
});

// Keyboard shortcuts (ignored when typing inside inputs/modals)
document.addEventListener("keydown", (e) => {
  if (!kds.user) return;
  const tag = (e.target && e.target.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.key === "1") switchView("tickets");
  else if (e.key === "2") switchView("allday");
  else if (e.key === "3") switchView("stock");
  else if (e.key === "4") switchView("completed");
  else if (e.key === "r" || e.key === "R") pollKitchen();
  else if (e.key === "m" || e.key === "M") toggleSound();
  else if (e.key === "f" || e.key === "F") toggleFullscreen();
});

// Boot: check active HttpOnly session
(async () => {
  try {
    const me = await api("/api/auth/me");
    await enterKds(me);
  } catch {
    showLogin();
  }
})();
