# TablePilot Pro — Restaurant QR Ordering & Management Platform

TablePilot Pro is a full-stack restaurant QR ordering, kitchen operations, and admin management platform built with **Python (Flask)**, **SQLite (WAL + Foreign Keys)**, and responsive vanilla **HTML / CSS / JavaScript** with **zero external CDN dependencies**.

---

## Features

### 1. Customer Experience
- **Modern public website** (`/`) with responsive mobile navigation, live restaurant info from the database, featured dish showcase with food photography, quick table-number jump, order-code tracker, ten-step rollout, pricing overview, interactive FAQ accordion, and validated callback enquiry form.
- **QR-based table identification** (`/menu.html?table=7` or signed `/menu.html?table=7&t=<token>`), plus a dynamic table picker grid showing active zones and seating capacity when scanned without a table parameter.
- **Home Delivery option** (`/menu.html?mode=delivery`) with live delivery fee / free-delivery threshold calculation, minimum order enforcement, delivery address & landmark capture, phone validation, delivery timeline (`New` → `Accepted` → `Preparing` → `Ready` → `Out for Delivery` → `Delivered`), and staff map pin links.
- **GPS Guard (geofencing)** using Haversine distance checks on both client and server (`POST /api/gps/check` and enforced in `POST /api/orders`) to block fake remote dine-in QR orders outside the restaurant radius and reject out-of-range delivery pins, with GPS accuracy validation and one-click restaurant coordinate capture in Settings.
- **Digital menu** with real food photos (local optimized JPEGs), categories, search (dishes, descriptions, ingredients, allergens), sort options, and dietary filters (**Veg**, **Vegan**, **Gluten-free**, **Spicy**, **Popular**, **Available only**).
- **Rich dish details** with veg/non-veg indicator, spice level, allergen notes, prep time, and calories.
- **Cart & ordering** with quantity controls, per-item cooking notes, overall special instructions, optional customer name, live GST & service charge calculation, and a mobile floating cart bar / slide-up drawer.
- **Live order tracking** with visual progress timeline (`New` → `Accepted` → `Preparing` → `Ready` → `Served` → `Paid`), manual order-code lookup from any device, and rejection/cancellation reason display.
- **Service requests** (`Waiter`, `Bill`, `Water`, `Cutlery`, `Help`) with optional guest note and automatic duplicate prevention.

### 2. Dedicated Kitchen Display System (`/kitchen.html`)
- **High-contrast dark KDS** designed for kitchen monitors and tablets with large touch targets, live digital clock, fullscreen toggle, and keyboard shortcuts (`1–4`, `R`, `M`, `F`).
- **Live priority ticket board** ordered FIFO with color-coded elapsed timers (green → amber → pulsing red overdue), **tappable item plating checklists** (persisted locally), special cooking notes, Dine-in / Delivery / GPS badges, quick **`−5m` / `+5m` / `+10m`** prep-time buttons, and one-tap **Accept / Start Cook / Mark Ready / Reject** actions.
- **All-Day Prep Batching** aggregating total quantities of each dish queued across active cooking tickets with per-table/delivery breakdowns and notes.
- **Quick 86 / Stock Control** to mark dishes sold out or back in stock in one tap directly from the kitchen.
- **Recently Completed Today** recall list showing actual vs. estimated preparation times.

### 3. Dispatch & Rider Delivery Portal (`/rider.html` + Staff → Dispatch & Riders)
- **Delivery Partner Fleet Management:** Create, edit, toggle (`Available` / `On Delivery` / `Offline`), delete riders, and optionally link them to a `rider` login account.
- **3-Stage Dispatch Pipeline:** `Preparing & Ready` → `Out for Delivery` → `Delivered Today` with pre-assignment, rider reassignment, live customer & rider GPS links, and **4-digit Delivery Handover OTP** generation.
- **Mobile Rider Portal (`/rider.html`):** Delivery partners view assigned orders, share live GPS (one-tap or auto-share), call customers, open turn-by-turn Google Maps navigation, and mark orders delivered with optional/enforced OTP verification and Cash/UPI/Card settlement.

### 4. Staff & Kitchen Dashboard (`/staff.html`)
- **Secure authentication** using named staff accounts (`scrypt`-hashed passwords + SHA-256-hashed `HttpOnly; SameSite=Lax` expiring server-side sessions), **6-digit Email/SMS OTP admin login** (with optional 2FA toggle after password sign-in), or optional quick kiosk PIN sign-in.
- **Role-based access control (RBAC)** enforced server-side across four roles: `admin`, `manager`, `kitchen`, and `waiter`.
- **Live Kanban order board** (`New`, `Accepted`, `Preparing`, `Ready`, `Served`) with accept, start prep, mark ready, mark served, settle payment (`Cash`, `UPI`, `Card`, `Other`), reject/cancel with reason modal, sound alert toggle, and live connection indicator.
- **Service calls queue** with acknowledge/resolve workflow and resolution history.
- **Tables & floor plan manager** grouped by zone with live status (`Available`, `Occupied`, `Reserved`, `Cleaning`, `Disabled`), open order counts, open bill totals, CRUD operations, and QR token rotation.
- **Offline vector QR code generator** producing spec-compliant ISO/IEC 18004 SVG QR codes locally from the backend (supports printable standees, custom base URL, optional signed tokens, and SVG downloads).
- **Menu availability toggle** for instant sold-out / restock updates.

### 3. Admin Functionality (`/staff.html`)
- **Sales & order analytics** (`7`, `14`, `30`, `90` days) with pure-SVG daily revenue chart, top-selling dishes, revenue by category, payment method breakdown, order status distribution, peak hours, average order value, and tax collected.
- **Menu & category CRUD** including real food image uploads (validated and resized with Pillow, EXIF-stripped, UUID filenames).
- **Order history & CSV export** with filters by code/customer, status, and date range (CSV formula-injection safe).
- **Restaurant profile & settings** (name, tagline, address, phone, email, hours, currency symbol, GST %, service charge %, order prefix, FSSAI/GSTIN numbers, public announcement, and master pause/accept orders switch).
- **Staff management & permissions** (create, edit, enable/disable, delete accounts, reset passwords/optional kiosk PINs) plus built-in **role permissions matrix**.
- **Enquiry CRM** to track callback requests (`New`, `Contacted`, `Converted`, `Closed`).
- **Audit log** recording logins, logouts, order transitions, menu edits, settings changes, table changes, and staff actions.

---

## Project Structure

```
TablePilot_Pro_Upgraded/
├── app.py                # Flask app, REST APIs, security headers, error handlers
├── config.py             # Environment loading (.env parser) and constants
├── db.py                 # SQLite WAL schema, indexes, idempotent migrations, seed data
├── auth.py               # scrypt hashing, session tokens, RBAC, rate limiter, audit logs
├── geo_util.py           # Haversine distance calculation & GPS Guard evaluator
├── qr_util.py            # Pure-Python ISO/IEC 18004 SVG QR code generator
├── requirements.txt      # Flask, waitress, Pillow
├── .env.example          # Environment configuration template
├── run_windows.bat       # Windows venv setup & launcher
├── run_mac_linux.sh      # macOS/Linux venv setup & launcher
├── tablepilot_v2.db      # SQLite database (auto-migrated on startup)
└── frontend/
    ├── index.html        # Public website & featured menu showcase
    ├── menu.html         # Customer QR ordering & live tracking app
    ├── staff.html        # Staff operations & admin dashboard
    ├── styles/           # tokens.css, site.css, menu.css, dashboard.css
    ├── js/               # common.js, site.js, menu.js, dashboard.js
    ├── images/           # Local optimized food photography (9 featured dishes)
    └── uploads/          # Admin-uploaded dish images (created automatically)
```

---

## Installation & Running

### Windows (PowerShell)
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt

# Optional: configure explicit credentials (otherwise generated & printed on first launch)
$env:ADMIN_USERNAME = "admin"
$env:ADMIN_PASSWORD = "ChangeThisStrongPassword123!"
$env:STAFF_PIN = "choose-a-private-pin"

python app.py
```
Or simply double-click `run_windows.bat`.

### macOS / Linux
```bash
chmod +x run_mac_linux.sh
./run_mac_linux.sh
```

### URLs
- **Public website:** `http://127.0.0.1:5000/`
- **Customer QR menu:** `http://127.0.0.1:5000/menu.html?table=7`
- **Staff & Admin dashboard:** `http://127.0.0.1:5000/staff.html`
- **Kitchen Display (KDS):** `http://127.0.0.1:5000/kitchen.html`
- **Rider Delivery Portal:** `http://127.0.0.1:5000/rider.html`

> On first launch with an empty `staff_users` table, if `ADMIN_PASSWORD` is not set, a strong random password is generated and **printed once in the terminal**. Change it immediately after signing in.

### Production Deployment

#### Option A: Render (using `render.yaml`)
1. Push your latest code to GitHub (`main` branch).
2. In Render, choose **New → Blueprint** and select `TablePilot-Pro` (it detects [render.yaml](render.yaml)).
3. Fill in the secret environment variables prompted by Render (`ADMIN_PASSWORD`, `STAFF_PIN`, `SMTP_PASS` — your 16-char Gmail App Password — and optionally SMS/WhatsApp keys).
4. **Important for live data:** On paid Render plans, uncomment the `disk:` section in `render.yaml` and set `DATABASE_PATH=/var/data/tablepilot_v2.db` and `UPLOAD_DIR=/var/data/uploads` so orders and uploaded dish photos persist across redeploys.

#### Option B: Railway / Fly.io / Any Docker Host
This repo includes a production non-root [Dockerfile](Dockerfile), [.dockerignore](.dockerignore), and [Procfile](Procfile):
```bash
docker build -t tablepilot-pro .
docker run -d -p 5000:5000 \
  -e ADMIN_USERNAME=Ayush15 \
  -e ADMIN_PASSWORD="your-strong-password" \
  -e SMTP_HOST=smtp.gmail.com -e SMTP_PORT=465 \
  -e SMTP_USER=ap424300@gmail.com -e SMTP_FROM=ap424300@gmail.com \
  -e SMTP_PASS="your-16-char-app-password" \
  -v tablepilot_data:/app/data \
  -e DATABASE_PATH=/app/data/tablepilot_v2.db \
  -e UPLOAD_DIR=/app/data/uploads \
  tablepilot-pro
```
*(Run with a single Gunicorn worker + threads, as configured in `Procfile` and `Dockerfile`, so SQLite WAL writes and in-memory rate limiting stay consistent.)*

#### Option C: Windows Server (Waitress)
```powershell
python wsgi.py
```
Always deploy behind an HTTPS reverse proxy (Nginx, Caddy, Cloudflare, or your host's TLS terminator) with `TRUST_PROXY=true`, `SECURE_COOKIES=true`, and `OTP_DEV_CONSOLE=false`.

---

## Environment Variables (`.env`)

Copy `.env.example` to `.env` for local configuration:
- `HOST` / `PORT` — server binding (defaults: `127.0.0.1:5000`)
- `ADMIN_USERNAME` / `ADMIN_PASSWORD` — initial admin account (only used if `staff_users` is empty)
- `STAFF_PIN` — optional kiosk/legacy `X-Staff-Pin` secret
- `SECURE_COOKIES` — set `true` under HTTPS
- `SESSION_TTL_HOURS` — server-side session lifetime (default: `12`)
- `DATABASE_PATH` — optional override for SQLite DB file path
- `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `RESTAURANT_WHATSAPP_TO` — optional Meta WhatsApp Cloud API hook
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_USE_TLS` — real Email OTP delivery & enquiry email alerts (for Gmail, use `smtp.gmail.com:465` with a 16-char Google App Password)
- `SMS_API_URL`, `SMS_API_KEY` — optional SMS OTP gateway (e.g. Fast2SMS or JSON webhook)
- `OTP_DEV_CONSOLE` — local dev fallback only (`true` prints OTP in server terminal when SMTP/SMS is not configured; keep `false` in production)
- `OTP_TTL_MINUTES` — OTP expiry window (default: `5`)

---

## API Overview

**Public**
- `GET /api/health`
- `GET /api/public/restaurant`
- `GET /api/tables/public`
- `GET /api/categories`
- `GET /api/menu` (`?category=`, `?q=`, `?diet=veg|vegan|gf|spicy`, `?available_only=1`, `?featured=1`)
- `POST /api/gps/check` (validate guest GPS coordinates against restaurant dine-in geofence or delivery radius)
- `POST /api/orders` (supports `order_type`: `dine_in` or `delivery`, `payment_timing`: `before` or `after`, with server-side GPS Guard enforcement)
- Online Payments: `GET /api/orders/<code>/payment-options`, `GET /api/orders/<code>/upi-qr.svg`, `POST /api/orders/<code>/submit-payment-ref`, `POST /api/payments/razorpay/create-order`, `POST /api/payments/razorpay/verify`, `POST /api/payments/razorpay/webhook`
- `GET /api/track/<code>`
- `POST /api/calls`
- `POST /api/enquiries`

**Authentication**
- `POST /api/auth/login` (account or PIN; returns `202` with `otp_required: true` when Admin OTP 2FA is enabled in Settings)
- `GET /api/auth/otp/status`
- `POST /api/auth/otp/request` (send 6-digit OTP via Email or SMS)
- `POST /api/auth/otp/verify` (verify OTP & create session)
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `POST /api/auth/change-password`

**Staff & Admin (Session Cookie, Bearer Token, or `X-Staff-Pin`)**
- Orders: `GET /api/orders`, `PATCH /api/orders/<id>`, `GET /api/orders/history`, `GET /api/orders/export.csv`
- Kitchen KDS: `GET /api/kitchen/state` (open tickets, all-day dish batching, overdue count, completed today, avg prep time)
- Dispatch & Riders: `GET /api/dispatch/board`, `GET/POST /api/delivery-partners`, `PATCH/DELETE /api/delivery-partners/<id>`, `POST /api/delivery-partners/<id>/location`, `POST /api/orders/<id>/assign-partner`, `POST /api/orders/<id>/dispatch`, `POST /api/orders/<id>/deliver`
- Calls: `GET /api/calls`, `PATCH /api/calls/<id>`, `DELETE /api/calls/<id>`
- Tables & QR: `GET /api/tables`, `POST /api/tables`, `PATCH /api/tables/<id>`, `DELETE /api/tables/<id>`, `POST /api/tables/<id>/rotate-qr`, `GET /api/tables/<id>/qr.svg`
- Menu & Categories: `GET /api/menu/manage`, `POST /api/menu`, `PATCH /api/menu/<id>`, `DELETE /api/menu/<id>`, `POST /api/uploads/menu-image`, `GET /api/categories/manage`, `POST /api/categories`, `PATCH /api/categories/<id>`, `DELETE /api/categories/<id>`
- Enquiries: `GET /api/enquiries`, `PATCH /api/enquiries/<id>`, `DELETE /api/enquiries/<id>`
- Reports & Analytics: `GET /api/admin/summary`, `GET /api/admin/analytics?days=7|14|30|90`
- Settings: `GET /api/admin/settings`, `PATCH /api/admin/settings`
- Staff & Audit: `GET /api/admin/staff`, `POST /api/admin/staff`, `PATCH /api/admin/staff/<id>`, `DELETE /api/admin/staff/<id>`, `GET /api/admin/audit-logs`

---

## Verification Summary

Tested end-to-end against a migrated copy of `tablepilot_v2.db`:
- Python bytecode compilation (`py_compile`) passed on all modules (`config.py`, `db.py`, `auth.py`, `qr_util.py`, `app.py`).
- JavaScript syntax validation (`node --check`) passed on all frontend scripts (`common.js`, `site.js`, `menu.js`, `dashboard.js`).
- SQLite migration verified idempotent with zero loss of the existing 24 menu items and 2 service calls.
- ISO/IEC 18004 QR encoder verified against official Annex C format strings (ECC Level M masks 0–7) and BCH version codes.
- All 12 automated API/workflow test suites passed: public routes, menu filtering, order validation & duplicate-item merging, live tracking, service call deduplication, enquiries validation, session/PIN auth, order state transition guards, rejection flow, menu/category CRUD + Pillow image upload, table CRUD + QR SVG generation, analytics + CSV export + settings pause, RBAC enforcement across `admin`/`kitchen`/`waiter`, and audit logging.

---

## Remaining Limitations & Production Notes

1. **Online payments:** Orders are currently pay-at-counter with payment method recording (`Cash`, `UPI`, `Card`, `Other`). No live payment gateway (Razorpay/Stripe) webhook integration is configured.
2. **Real-time transport:** Live updates use lightweight HTTP polling (4.5s on staff board, 6s on guest tracker). For high-volume multi-terminal deployments, consider WebSockets / Server-Sent Events.
3. **Database scaling:** SQLite with WAL mode works well for a single restaurant instance. For multi-branch or high-concurrency deployments, migrate to PostgreSQL with managed backups.
4. **Rate limiting:** The built-in sliding-window rate limiter is in-memory per process; use Redis or reverse-proxy rate limiting if running multiple worker processes.
5. **Food photography coverage:** 9 featured dishes include custom local photographs in `frontend/images/`; remaining dishes display emoji fallbacks until photos are uploaded via **Menu & Stock**.
6. **WhatsApp notifications:** Built as an optional server-side hook; inactive until valid Meta WhatsApp Cloud API credentials are provided.
7. **Deployment security:** Put the app behind HTTPS, set `SECURE_COOKIES=true`, define strong `ADMIN_PASSWORD` / `STAFF_PIN` values, disable or remove default sample copy, and configure automated off-site database backups before accepting real customer orders.
8. **Peak hours timezone:** Peak hour analytics currently bucket orders by UTC hour stored in ISO timestamps; localize if your restaurant needs local-timezone hour buckets in reports.
