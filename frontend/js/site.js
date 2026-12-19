/* Public TablePilot / Restaurant landing page script */
const siteState = { restaurant: null, featured: [] };

async function loadSiteData() {
  try {
    const [rest, featured] = await Promise.all([
      api("/api/public/restaurant"),
      api("/api/menu?featured=1&available_only=1"),
    ]);
    siteState.restaurant = rest;
    siteState.featured = featured.slice(0, 6);
    setCurrencySymbol(rest.currency_symbol);

    const name = rest.restaurant_name || "Kesari Cafe";
    document.title = `${name} — QR Dining by TablePilot Pro`;
    $$("[data-rest-name]").forEach((el) => (el.textContent = name));
    $$("[data-rest-tagline]").forEach((el) => (el.textContent = rest.tagline || ""));
    $$("[data-rest-address]").forEach((el) => (el.textContent = rest.address || "Visit us in person"));
    $$("[data-rest-phone]").forEach((el) => (el.textContent = rest.phone || ""));
    $$("[data-rest-phone-link]").forEach((el) => {
      if (rest.phone) el.href = "tel:" + rest.phone.replace(/[^\d+]/g, "");
    });
    $$("[data-rest-email]").forEach((el) => (el.textContent = rest.email || ""));
    $$("[data-rest-email-link]").forEach((el) => {
      if (rest.email) el.href = "mailto:" + rest.email;
    });
    $$("[data-rest-hours]").forEach((el) => (el.textContent = rest.opening_hours || ""));
    $$("[data-rest-tables]").forEach((el) => (el.textContent = String(rest.active_tables || 20)));
    $$("[data-rest-dishes]").forEach((el) => (el.textContent = String(rest.available_dishes || 0)));

    const delBtn = $("#homeDeliveryBtn");
    if (delBtn && rest.delivery_enabled === false) {
      delBtn.hidden = true;
    }

    renderPhonePreview(siteState.featured.slice(0, 3));
    renderFeaturedGrid(siteState.featured);
  } catch {
    renderFeaturedGrid([]);
  }
}

function renderPhonePreview(items) {
  const el = $("#phonePreviewItems");
  if (!el) return;
  if (!items.length) return;
  el.innerHTML = items
    .map(
      (item) => `
      <div class="phone-item">
        ${
          item.image_url
            ? `<img src="${esc(item.image_url)}" alt="${esc(item.name)}" loading="lazy">`
            : `<span style="font-size:26px;width:40px;text-align:center">${esc(item.icon || "🍽️")}</span>`
        }
        <div>
          <strong>${esc(item.name)}</strong>
          <span>${esc(item.category)} · ${item.prep_time_min || 15} min</span>
        </div>
        <b class="phone-price">${money(item.price)}</b>
      </div>
    `
    )
    .join("");
}

function renderFeaturedGrid(items) {
  const grid = $("#featuredDishes");
  if (!grid) return;
  if (!items.length) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1"><strong>Menu loading soon</strong>Open the live QR menu to explore every dish.</div>`;
    return;
  }
  grid.innerHTML = items
    .map(
      (m) => `
      <article class="dish-card">
        <div class="dish-photo">
          ${
            m.image_url
              ? `<img src="${esc(m.image_url)}" alt="${esc(m.name)}" loading="lazy">`
              : `<span>${esc(m.icon || "🍽️")}</span>`
          }
        </div>
        <div class="dish-body">
          <div class="dish-title-row">
            <h3><span class="veg-mark ${m.is_veg ? "" : "nonveg"}" title="${m.is_veg ? "Vegetarian" : "Non-vegetarian"}"></span>${esc(m.name)}</h3>
            <span class="dish-price">${money(m.price)}</span>
          </div>
          <p class="dish-desc">${esc(m.description || "")}</p>
          <div class="dish-meta">
            <span>${esc(m.category)} · ~${m.prep_time_min || 15} min</span>
            <span>${m.spicy ? "🌶️ Spicy" : m.is_vegan ? "Vegan" : m.is_gluten_free ? "Gluten-free" : "Chef pick"}</span>
          </div>
        </div>
      </article>
    `
    )
    .join("");
}

// Mobile nav drawer
const menuToggle = $("#menuToggle");
const siteNav = $("#siteNav");
if (menuToggle && siteNav) {
  menuToggle.addEventListener("click", () => {
    const isOpen = siteNav.classList.toggle("open");
    menuToggle.setAttribute("aria-expanded", String(isOpen));
  });
  siteNav.addEventListener("click", (e) => {
    if (e.target.closest("a")) {
      siteNav.classList.remove("open");
      menuToggle.setAttribute("aria-expanded", "false");
    }
  });
}

// Quick table jump
$("#tableJumpForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const num = Number($("#tableJumpInput").value);
  if (!Number.isInteger(num) || num < 1) {
    toast("Enter a valid table number.", "error");
    return;
  }
  location.href = `/menu.html?table=${encodeURIComponent(num)}`;
});

// Quick order tracking
$("#trackJumpForm")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const code = $("#trackJumpInput").value.trim().toUpperCase();
  if (!code) {
    toast("Enter your order code (e.g. TP-A1B2C3D4).", "error");
    return;
  }
  location.href = `/menu.html?track=${encodeURIComponent(code)}`;
});

// Enquiry callback form
$("#leadForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const btn = form.querySelector("button[type='submit']");
  const feedback = $("#leadMessage");
  feedback.hidden = true;
  feedback.className = "form-feedback";
  btn.disabled = true;
  btn.textContent = "Submitting…";
  try {
    const payload = Object.fromEntries(new FormData(form));
    const res = await api("/api/enquiries", "POST", payload);
    feedback.textContent = res.message;
    feedback.classList.add("ok");
    feedback.hidden = false;
    form.reset();
    toast("Enquiry submitted successfully.", "success");
  } catch (err) {
    feedback.textContent = err.message;
    feedback.classList.add("err");
    feedback.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = "Submit enquiry →";
  }
});

$("#year").textContent = new Date().getFullYear();
loadSiteData();
