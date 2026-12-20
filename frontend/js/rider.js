/* Mobile Rider Delivery Portal */
const rider = {
  user: null,
  partner: null,
  pollTimer: null,
  gpsWatchId: null,
  requireOtp: false,
};

function showLogin(msg = "") {
  clearInterval(rider.pollTimer);
  stopGpsWatch();
  rider.pollTimer = null;
  rider.user = null;
  $("#riderLoginView").hidden = false;
  $("#riderApp").hidden = true;
  const err = $("#riderLoginErr");
  if (msg) {
    err.textContent = msg;
    err.hidden = false;
  } else {
    err.hidden = true;
  }
}

async function enterPortal(user) {
  rider.user = user;
  $("#riderLoginView").hidden = true;
  $("#riderApp").hidden = false;
  $("#riderName").textContent = user.full_name || user.username;
  $("#riderSub").textContent = `${user.role.toUpperCase()} · TablePilot Delivery`;
  await refreshBoard();
  clearInterval(rider.pollTimer);
  rider.pollTimer = setInterval(() => refreshBoard().catch(() => {}), 6000);
}

async function refreshBoard() {
  try {
    const data = await api("/api/dispatch/board");
    rider.requireOtp = Boolean(data.require_delivery_otp);
    rider.partner = data.my_partner || null;

    if (rider.partner) {
      $("#riderProfileCard").hidden = false;
      $("#riderNoLinkBanner").hidden = true;
      $("#riderStatusSel").value = rider.partner.status;
      $("#riderGpsText").textContent = rider.partner.last_seen_at
        ? `Last shared: ${formatTimeAgo(rider.partner.last_seen_at)}`
        : "GPS not shared yet — tap Share GPS so customers & staff can track you.";
    } else if (rider.user.role === "rider") {
      $("#riderProfileCard").hidden = true;
      $("#riderNoLinkBanner").hidden = false;
    } else {
      $("#riderProfileCard").hidden = true;
      $("#riderNoLinkBanner").hidden = true;
    }

    const active = [...(data.out_for_delivery || []), ...(data.ready || [])];
    rider.activeOrders = active;
    const done = data.delivered_today || [];
    $("#riderActiveCount").textContent = active.length;
    $("#riderDoneCount").textContent = done.length;

    renderActive(active);
    renderDone(done);
  } catch (err) {
    if (err.status === 401 || err.status === 403) return showLogin(err.message);
    toast(err.message, "error");
  }
}

function renderActive(list) {
  const wrap = $("#riderActiveList");
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state"><strong>No active deliveries</strong>Assigned orders will appear here automatically.</div>`;
    return;
  }
  wrap.innerHTML = list
    .map((o) => {
      const hasPin = o.gps_lat !== null && o.gps_lat !== undefined && o.gps_lng !== null && o.gps_lng !== undefined;
      const navUrl = hasPin
        ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(o.gps_lat + "," + o.gps_lng)}`
        : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.delivery_address || "")}`;
      return `
        <article class="rider-card">
          <div class="rider-card-head">
            <strong style="font-size:17px">${esc(o.customer_name || "Guest")}</strong>
            <span class="badge badge-featured">${esc(o.status)}</span>
          </div>
          <div style="font-size:12.5px;color:var(--ink-muted)">
            ${esc(o.code)} · ${money(o.total)} · ${
              o.payment_status === "Paid"
                ? `<strong style="color:var(--success)">PREPAID ✓ (${esc(o.payment_method || "Paid")})</strong>`
                : o.payment_timing === "before"
                  ? `<strong style="color:var(--warning)">Pay Before (Pending)</strong>`
                  : `<strong style="color:var(--info)">Collect on delivery</strong>`
            }
            ${o.delivery_partner_name && rider.user.role !== "rider" ? ` · 🛵 ${esc(o.delivery_partner_name)}` : ""}
          </div>
          <div class="rider-addr">
            📍 ${esc(o.delivery_address || "—")}${o.delivery_landmark ? `<div style="font-size:12.5px;color:var(--ink-soft);margin-top:2px">Landmark: ${esc(o.delivery_landmark)}</div>` : ""}
          </div>
          <div style="font-size:13px;color:var(--ink-soft)">
            ${(o.items || []).map((i) => `${i.qty}× ${esc(i.item_name)}`).join(", ")}
          </div>
          ${o.delivery_notes ? `<div style="font-size:12.5px;color:#6b3c00;background:#fff4df;padding:6px 9px;border-radius:8px">Note: ${esc(o.delivery_notes)}</div>` : ""}
          <div class="rider-actions">
            ${o.customer_phone ? `<a class="btn btn-sm" href="tel:${esc(o.customer_phone)}">📞 Call</a>` : ""}
            <a class="btn btn-sm btn-dark" href="${esc(navUrl)}" target="_blank" rel="noopener">🗺 Navigate ↗</a>
            ${o.payment_status !== "Paid" ? `<button type="button" class="btn btn-sm" data-rider-qr="${esc(o.code)}">QR Pay</button>` : ""}
            <button type="button" class="btn btn-sm btn-primary" data-rider-deliver="${o.id}">✓ Delivered</button>
          </div>
        </article>
      `;
    })
    .join("");
}

function renderDone(list) {
  const wrap = $("#riderDoneList");
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state" style="padding:20px"><strong>No completed deliveries yet today</strong></div>`;
    return;
  }
  wrap.innerHTML = list
    .map(
      (o) => `
      <article class="rider-card done">
        <div class="rider-card-head">
          <strong>${esc(o.customer_name || "Guest")} · ${esc(o.code)}</strong>
          <span class="badge badge-veg">${esc(o.status)}</span>
        </div>
        <div style="font-size:12.5px;color:var(--ink-muted)">
          ${money(o.total)} (${esc(o.payment_method || o.payment_status)}) · ${formatDateTime(o.delivered_at || o.updated_at)}
        </div>
      </article>
    `
    )
    .join("");
}

function sendCurrentGps(silent = false) {
  if (!rider.partner || !("geolocation" in navigator)) {
    if (!silent) toast("GPS not available on this device.", "error");
    return;
  }
  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      try {
        await api(`/api/delivery-partners/${rider.partner.id}/location`, "POST", {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        });
        $("#riderGpsText").textContent = `Last shared: just now (±${Math.round(pos.coords.accuracy)} m)`;
        if (!silent) toast("Live GPS location updated!", "success");
      } catch (err) {
        if (!silent) toast(err.message, "error");
      }
    },
    (err) => {
      if (!silent) toast(err.message || "Could not read GPS location.", "error");
    },
    { enableHighAccuracy: true, timeout: 12000 }
  );
}

function stopGpsWatch() {
  if (rider.gpsWatchId !== null && "geolocation" in navigator) {
    navigator.geolocation.clearWatch(rider.gpsWatchId);
    rider.gpsWatchId = null;
  }
}

function startGpsWatch() {
  stopGpsWatch();
  if (!rider.partner || !("geolocation" in navigator)) return;
  rider.gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      api(`/api/delivery-partners/${rider.partner.id}/location`, "POST", {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
      })
        .then(() => {
          $("#riderGpsText").textContent = `Auto-sharing live GPS (±${Math.round(pos.coords.accuracy)} m)`;
        })
        .catch(() => {});
    },
    () => {},
    { enableHighAccuracy: true, maximumAge: 15000 }
  );
}

function openDeliverModal(orderId) {
  const activeOrders = rider.activeOrders || [];
  const ord = activeOrders.find((o) => o.id === orderId);
  const alreadyPaid = Boolean(ord && ord.payment_status === "Paid");
  openModal({
    title: "Confirm Delivery",
    bodyHtml: `
      <form id="rDelivForm">
        ${alreadyPaid ? `<div style="background:var(--success-soft);color:var(--success);padding:8px 10px;border-radius:8px;font-size:12.5px;font-weight:700;margin-bottom:10px">✓ Already Paid — no cash collection needed.</div>` : ""}
        <div class="field">
          <label for="rOtp">Customer 4-digit OTP ${rider.requireOtp ? "*" : "(optional)"}</label>
          <input class="input" id="rOtp" name="otp" inputmode="numeric" maxlength="4" placeholder="e.g. 4829" ${rider.requireOtp ? "required" : ""}>
        </div>
        <div class="check-row">
          <label class="check-label"><input type="checkbox" name="mark_paid" id="rPaid" ${alreadyPaid ? "" : "checked"}> ${alreadyPaid ? "Close order as Paid" : "Payment collected"}</label>
        </div>
        <div class="field" id="rPayWrap" ${alreadyPaid ? "hidden" : ""}>
          <label for="rMethod">Payment method</label>
          <select class="select" id="rMethod" name="payment_method">
            <option value="UPI">UPI</option>
            <option value="Cash">Cash</option>
            <option value="Card">Card</option>
          </select>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="submit" class="btn btn-primary">Mark Delivered</button>
        </div>
      </form>
    `,
    onMount(el, close) {
      el.querySelector("#rPaid").onchange = (e) => {
        el.querySelector("#rPayWrap").hidden = !e.target.checked || alreadyPaid;
      };
      el.querySelector("#rDelivForm").onsubmit = async (e) => {
        e.preventDefault();
        const f = e.target;
        try {
          const res = await api(`/api/orders/${orderId}/deliver`, "POST", {
            otp: f.otp.value.trim(),
            mark_paid: f.mark_paid.checked,
            payment_method: alreadyPaid ? (ord.payment_method || "UPI") : f.payment_method.value,
          });
          toast(`Delivered ${res.code}!`, "success");
          close();
          await refreshBoard();
        } catch (err) {
          toast(err.message, "error");
        }
      };
    },
  });
}

$("#riderLoginForm").onsubmit = async (e) => {
  e.preventDefault();
  $("#riderLoginErr").hidden = true;
  try {
    const res = await api("/api/auth/login", "POST", {
      mode: "account",
      username: $("#riderUser").value.trim(),
      password: $("#riderPass").value,
    });
    await enterPortal(res.user);
  } catch (err) {
    $("#riderLoginErr").textContent = err.message;
    $("#riderLoginErr").hidden = false;
  }
};

$("#riderRefreshBtn").onclick = () => refreshBoard();
$("#riderLogoutBtn").onclick = async () => {
  try {
    await api("/api/auth/logout", "POST");
  } catch {}
  showLogin();
};
$("#riderShareGpsBtn").onclick = () => sendCurrentGps(false);
$("#riderAutoGps").onchange = (e) => {
  if (e.target.checked) startGpsWatch();
  else stopGpsWatch();
};
$("#riderStatusSel").onchange = async (e) => {
  if (!rider.partner) return;
  try {
    await api(`/api/delivery-partners/${rider.partner.id}`, "PATCH", { status: e.target.value });
    toast(`Status set to ${e.target.value}.`, "success");
  } catch (err) {
    toast(err.message, "error");
  }
};

document.addEventListener("click", (e) => {
  const qrBtn = e.target.closest("[data-rider-qr]");
  if (qrBtn) {
    const code = qrBtn.dataset.riderQr;
    api(`/api/orders/${encodeURIComponent(code)}/payment-options`)
      .then((info) => {
        openModal({
          title: `Collect UPI Payment — ${info.order_code}`,
          bodyHtml: info.upi_id
            ? `
              <div style="text-align:center;background:var(--navy);color:#fff;padding:10px;border-radius:12px;margin-bottom:10px">
                <small style="color:#b7c4d6">Amount to collect</small>
                <div style="font-size:26px;font-weight:850">${money(info.total)}</div>
              </div>
              <div style="display:grid;place-items:center;padding:10px;background:#fff;border:1px solid var(--line);border-radius:12px">
                <img src="${esc(info.upi_qr_url)}?_=${Date.now()}" alt="UPI QR" style="width:220px;height:220px">
              </div>
              <p style="text-align:center;font-size:12.5px;color:var(--ink-soft);margin:8px 0 0">UPI ID: <strong>${esc(info.upi_id)}</strong></p>
              <div class="modal-actions"><button type="button" class="btn btn-primary" data-modal-close>Done</button></div>
            `
            : `<div class="empty-state"><strong>UPI ID not configured</strong>Ask an admin to add the restaurant UPI ID in Staff Settings.</div>`,
        });
      })
      .catch((err) => toast(err.message, "error"));
    return;
  }
  const dBtn = e.target.closest("[data-rider-deliver]");
  if (dBtn) openDeliverModal(Number(dBtn.dataset.riderDeliver));
});

(async () => {
  try {
    const me = await api("/api/auth/me");
    await enterPortal(me);
  } catch {
    showLogin();
  }
})();
