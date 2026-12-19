/* Shared helpers for TablePilot Pro */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const esc = (val) =>
  String(val ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return ch;
    }
  });

let _currencySymbol = "₹";
const setCurrencySymbol = (sym) => {
  if (sym) _currencySymbol = String(sym);
};
const money = (amount, sym = _currencySymbol) =>
  sym + Number(amount || 0).toLocaleString("en-IN");

function formatTimeAgo(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

function formatDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function api(path, method = "GET", body = undefined, headers = {}) {
  const opts = {
    method,
    credentials: "same-origin",
    headers: { ...headers },
  };
  if (body instanceof FormData) {
    opts.body = body;
  } else if (body !== undefined) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(path, opts);
  const ct = resp.headers.get("content-type") || "";
  const data = ct.includes("application/json")
    ? await resp.json().catch(() => ({}))
    : null;
  if (!resp.ok) {
    const err = new Error((data && data.error) || `Request failed (${resp.status})`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

let _toastRoot = null;
function toast(message, kind = "info", durationMs = 3400) {
  if (!_toastRoot) {
    _toastRoot = document.createElement("div");
    _toastRoot.className = "toast-region";
    _toastRoot.setAttribute("role", "status");
    _toastRoot.setAttribute("aria-live", "polite");
    document.body.appendChild(_toastRoot);
  }
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  _toastRoot.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    el.style.transition = "opacity 0.2s ease, transform 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}

function debounce(fn, wait = 200) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}

function openModal({ title, bodyHtml, onMount, closeOnBackdrop = true, wide = false }) {
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  const maxWidth = wide ? "min(760px, 100%)" : "min(560px, 100%)";
  backdrop.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true" style="width:${maxWidth}">
      <div class="modal-head">
        <h3>${esc(title)}</h3>
        <button type="button" class="btn btn-ghost btn-sm" data-modal-close aria-label="Close">✕</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  `;
  const close = () => {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };
  backdrop.addEventListener("click", (e) => {
    if (e.target.closest("[data-modal-close]") || (closeOnBackdrop && e.target === backdrop)) {
      close();
    }
  });
  document.addEventListener("keydown", onKey);
  document.body.appendChild(backdrop);
  if (typeof onMount === "function") onMount(backdrop, close);
  return close;
}

function confirmDialog({ title = "Confirm action", message, confirmText = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val, close) => {
      if (settled) return;
      settled = true;
      close();
      resolve(val);
    };
    const closeFn = openModal({
      title,
      bodyHtml: `
        <p style="margin:0;color:var(--ink-soft)">${esc(message)}</p>
        <div class="modal-actions">
          <button type="button" class="btn" data-cancel>Cancel</button>
          <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-ok>${esc(confirmText)}</button>
        </div>
      `,
      onMount(el, close) {
        el.querySelector("[data-cancel]").onclick = () => finish(false, close);
        el.querySelector("[data-ok]").onclick = () => finish(true, close);
        el.querySelector("[data-modal-close]").onclick = () => finish(false, close);
      },
    });
    void closeFn;
  });
}

function dishVisualHtml(item, cls = "dish-thumb") {
  if (item && item.image_url) {
    return `<div class="${cls} has-img"><img src="${esc(item.image_url)}" alt="${esc(item.name)}" loading="lazy" onerror="this.parentElement.classList.remove('has-img');this.replaceWith(Object.assign(document.createElement('span'),{textContent:this.dataset.icon||'🍽️'}))" data-icon="${esc(item.icon || "🍽️")}"></div>`;
  }
  return `<div class="${cls}"><span>${esc((item && item.icon) || "🍽️")}</span></div>`;
}
