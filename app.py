import base64
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from uuid import uuid4

from flask import Flask, Response, g, jsonify, make_response, request, send_from_directory
from werkzeug.exceptions import HTTPException
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.security import check_password_hash, generate_password_hash

from auth import (
    client_ip,
    create_session,
    log_audit,
    login_limiter,
    public_limiter,
    require_auth,
    require_roles,
    resolve_staff_identity,
    revoke_session,
)
from config import (
    ALLOWED_IMAGE_EXTENSIONS,
    ALLOWED_STATUS_TRANSITIONS,
    CALL_KINDS,
    CALL_STATUSES,
    DEFAULT_SETTINGS,
    ENQUIRY_STATUSES,
    FRONTEND_DIR,
    HOST,
    MAX_CONTENT_LENGTH,
    MAX_IMAGE_BYTES,
    OPEN_ORDER_STATUSES,
    ORDER_STATUSES,
    ORDER_TYPES,
    OTP_DEV_CONSOLE,
    OTP_MAX_ATTEMPTS,
    OTP_RESEND_COOLDOWN_SEC,
    OTP_TTL_MINUTES,
    PAYMENT_METHODS,
    PAYMENT_TIMINGS,
    PORT,
    RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET,
    RIDER_STATUSES,
    SECURE_COOKIES,
    SESSION_COOKIE_NAME,
    SESSION_TTL_HOURS,
    STAFF_PIN,
    STAFF_PIN_IS_AUTO,
    STAFF_ROLES,
    TABLE_STATUSES,
    TRUST_PROXY,
    TRUST_PROXY_HOPS,
    UPLOAD_DIR,
    VEHICLE_TYPES,
)
from db import (
    close_db,
    execute,
    get_db,
    get_settings,
    init_db,
    now_iso,
    query_all,
    query_one,
)
from otp_util import (
    deliver_admin_otp,
    hash_otp,
    mask_email,
    mask_phone,
    notify_new_enquiry_email,
    sms_configured,
    smtp_configured,
)
from geo_util import evaluate_gps_guard, format_distance, get_gps_config, parse_coords
from qr_util import qr_svg

app = Flask(__name__, static_folder=FRONTEND_DIR, static_url_path="")
app.config["MAX_CONTENT_LENGTH"] = MAX_CONTENT_LENGTH
if TRUST_PROXY:
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=TRUST_PROXY_HOPS, x_proto=TRUST_PROXY_HOPS, x_host=TRUST_PROXY_HOPS)
app.teardown_appcontext(close_db)

PHONE_RE = re.compile(r"^[+0-9][0-9\s\-().]{6,20}$")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
USERNAME_RE = re.compile(r"^[a-zA-Z0-9._-]{3,32}$")
ORDER_CODE_RE = re.compile(r"^[A-Z0-9\-]{4,24}$")


# ---------------------------------------------------------------------------
# Security headers & error handling
# ---------------------------------------------------------------------------
@app.after_request
def add_security_headers(resp):
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    resp.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    resp.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=(self)")
    if SECURE_COOKIES or request.is_secure:
        resp.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    if request.path.startswith("/api/"):
        resp.headers.setdefault("Cache-Control", "no-store")
    return resp


@app.errorhandler(HTTPException)
def handle_http_exception(exc):
    if request.path.startswith("/api/"):
        msg = "Request body is too large (max 5 MB)." if exc.code == 413 else (exc.description or "Request error.")
        return jsonify(error=msg), exc.code
    return exc


@app.errorhandler(Exception)
def handle_unexpected_exception(exc):
    app.logger.exception("Unhandled error on %s %s: %s", request.method, request.path, exc)
    if request.path.startswith("/api/"):
        return jsonify(error="Internal server error. Please try again."), 500
    return "Internal server error", 500


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
def json_body():
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def clean_text(val, max_len=200):
    if val is None:
        return ""
    s = str(val).replace("\x00", "").strip()
    return s[:max_len]


def to_int(val, default=None):
    try:
        if isinstance(val, bool):
            return default
        return int(val)
    except (TypeError, ValueError):
        return default


def to_float(val, default=None):
    try:
        if isinstance(val, bool):
            return default
        return float(val)
    except (TypeError, ValueError):
        return default


def csv_safe(val):
    s = str(val if val is not None else "")
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + s
    return s


def estimate_order_prep_min(prep_times):
    """Estimate total order preparation time in minutes from dish prep times."""
    valid = [max(1, min(180, to_int(p, 15) or 15)) for p in prep_times]
    if not valid:
        return 15
    base = max(valid)
    extra_dishes = max(0, len(valid) - 1)
    # Parallel kitchen prep buffer: +2 min per extra distinct dish (capped at +14 min)
    buffer_min = min(14, extra_dishes * 2)
    return max(1, min(180, base + buffer_min))


def enrich_order_prep(order):
    if not order:
        return order
    est = to_int(order.get("estimated_prep_min"), 15) or 15
    order["estimated_prep_min"] = est
    start_iso = order.get("accepted_at") or order.get("created")
    if start_iso and order.get("status") in ("New", "Accepted", "Preparing"):
        try:
            start_dt = datetime.fromisoformat(start_iso)
            order["expected_ready_at"] = (start_dt + timedelta(minutes=est)).isoformat(timespec="seconds")
        except ValueError:
            order["expected_ready_at"] = None
    else:
        order["expected_ready_at"] = None
    return order


def attach_order_items(orders):
    if not orders:
        return orders
    ids = [o["id"] for o in orders]
    placeholders = ",".join("?" for _ in ids)
    items = query_all(
        f"SELECT id, order_id, menu_item_id, item_name, qty, price, item_notes FROM order_items WHERE order_id IN ({placeholders}) ORDER BY id",
        tuple(ids),
    )
    by_order = {}
    for it in items:
        by_order.setdefault(it["order_id"], []).append(it)
    for o in orders:
        o["items"] = by_order.get(o["id"], [])
        enrich_order_prep(o)
    return orders


def get_active_table(table_number):
    num = to_int(table_number)
    if num is None or num < 1:
        return None
    return query_one(
        "SELECT * FROM restaurant_tables WHERE table_number = ? AND is_active = 1 AND status != 'Disabled'",
        (num,),
    )


def calc_totals(subtotal, settings, order_type="dine_in"):
    gst_rate = max(0.0, min(28.0, to_float(settings.get("gst_rate"), 5.0) or 0.0))
    sc_rate = max(0.0, min(25.0, to_float(settings.get("service_charge_rate"), 0.0) or 0.0))
    tax_amount = int(round(subtotal * gst_rate / 100.0))
    service_charge = int(round(subtotal * sc_rate / 100.0)) if order_type == "dine_in" else 0
    delivery_fee = 0
    if order_type == "delivery":
        base_fee = max(0, to_int(settings.get("delivery_fee"), 40) or 0)
        free_above = max(0, to_int(settings.get("free_delivery_above"), 0) or 0)
        if subtotal > 0 and not (free_above > 0 and subtotal >= free_above):
            delivery_fee = base_fee
    total = subtotal + tax_amount + service_charge + delivery_fee
    return {
        "subtotal": subtotal,
        "tax_rate": gst_rate,
        "tax_amount": tax_amount,
        "service_charge_rate": sc_rate if order_type == "dine_in" else 0.0,
        "service_charge": service_charge,
        "delivery_fee": delivery_fee,
        "total": total,
    }


def _send_whatsapp_order_notice(order_code, table_num, total, currency="₹", order_type="dine_in", address=""):
    """Optional Meta WhatsApp Cloud API notification. No-op unless configured."""
    token = os.environ.get("WHATSAPP_TOKEN")
    phone_id = os.environ.get("WHATSAPP_PHONE_NUMBER_ID")
    recipient = os.environ.get("RESTAURANT_WHATSAPP_TO")
    if not (token and phone_id and recipient):
        return
    label = f"DELIVERY ({address[:60]})" if order_type == "delivery" else f"Table {table_num}"
    payload = {
        "messaging_product": "whatsapp",
        "to": recipient,
        "type": "text",
        "text": {"body": f"New TablePilot order {order_code} · {label} · {currency}{total}"},
    }
    req = urllib.request.Request(
        f"https://graph.facebook.com/v21.0/{phone_id}/messages",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=4) as response:
            response.read()
    except Exception as exc:
        app.logger.warning("WhatsApp notification was not sent: %s", exc)


def _razorpay_configured():
    return bool(RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET)


def _build_upi_uri(upi_id, payee_name, amount, order_code):
    pa = clean_text(upi_id, 100)
    if not pa:
        return ""
    pn = clean_text(payee_name, 50) or "Restaurant"
    params = {
        "pa": pa,
        "pn": pn,
        "am": f"{max(0, float(amount)):.2f}",
        "cu": "INR",
        "tn": f"Order {order_code}",
    }
    return f"upi://pay?{urlencode(params)}"


def _razorpay_api_request(method, path, payload=None):
    auth_raw = f"{RAZORPAY_KEY_ID}:{RAZORPAY_KEY_SECRET}".encode("utf-8")
    auth_hdr = "Basic " + base64.b64encode(auth_raw).decode("ascii")
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        f"https://api.razorpay.com{path}",
        data=body,
        headers={
            "Authorization": auth_hdr,
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method=method,
    )
    with urllib.request.urlopen(req, timeout=12) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _verify_razorpay_signature(rzp_order_id, rzp_payment_id, signature):
    if not (RAZORPAY_KEY_SECRET and rzp_order_id and rzp_payment_id and signature):
        return False
    msg = f"{rzp_order_id}|{rzp_payment_id}".encode("utf-8")
    expected = hmac.new(RAZORPAY_KEY_SECRET.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return secrets.compare_digest(expected.encode("utf-8"), str(signature).encode("utf-8"))


def _verify_razorpay_webhook(raw_bytes, signature):
    if not (RAZORPAY_WEBHOOK_SECRET and signature):
        return False
    expected = hmac.new(RAZORPAY_WEBHOOK_SECRET.encode("utf-8"), raw_bytes, hashlib.sha256).hexdigest()
    return secrets.compare_digest(expected.encode("utf-8"), str(signature).encode("utf-8"))


def _public_settings_payload(settings):
    gps_cfg = get_gps_config(settings)
    upi_id = clean_text(settings.get("upi_id"), 100)
    return {
        "restaurant_name": settings.get("restaurant_name", "Kesari Cafe"),
        "tagline": settings.get("tagline", ""),
        "address": settings.get("address", ""),
        "phone": settings.get("phone", ""),
        "email": settings.get("email", ""),
        "currency_symbol": settings.get("currency_symbol", "₹"),
        "gst_rate": to_float(settings.get("gst_rate"), 5.0),
        "service_charge_rate": to_float(settings.get("service_charge_rate"), 0.0),
        "opening_hours": settings.get("opening_hours", ""),
        "fssai_no": settings.get("fssai_no", ""),
        "gst_number": settings.get("gst_number", ""),
        "accepting_orders": settings.get("accepting_orders", "1") == "1",
        "announcement": settings.get("announcement", ""),
        "delivery_enabled": settings.get("delivery_enabled", "1") == "1",
        "delivery_fee": max(0, to_int(settings.get("delivery_fee"), 40) or 0),
        "free_delivery_above": max(0, to_int(settings.get("free_delivery_above"), 499) or 0),
        "delivery_min_order": max(0, to_int(settings.get("delivery_min_order"), 150) or 0),
        "delivery_eta_min": max(10, to_int(settings.get("delivery_eta_min"), 35) or 35),
        "delivery_max_km": gps_cfg["delivery_max_km"],
        "allow_pay_before": settings.get("allow_pay_before", "1") == "1",
        "allow_pay_after": settings.get("allow_pay_after", "1") == "1",
        "upi_id": upi_id,
        "upi_qr_enabled": bool(upi_id),
        "razorpay_enabled": _razorpay_configured(),
        "razorpay_key_id": RAZORPAY_KEY_ID if _razorpay_configured() else "",
        "gps_guard_enabled": gps_cfg["enabled"],
        "gps_guard_configured": gps_cfg["configured"],
        "gps_guard_require_dine_in": gps_cfg["require_dine_in"],
        "gps_guard_require_delivery": gps_cfg["require_delivery"],
        "gps_radius_m": gps_cfg["radius_m"],
        "gps_max_accuracy_m": gps_cfg["max_accuracy_m"],
        "restaurant_lat": gps_cfg["restaurant_lat"],
        "restaurant_lng": gps_cfg["restaurant_lng"],
    }


def _safe_image_url(url):
    u = clean_text(url, 300)
    if not u:
        return ""
    if u.startswith("/images/") or u.startswith("/uploads/"):
        return u
    if u.startswith("https://") or u.startswith("http://"):
        return u
    return ""


def _parse_local_day_start_utc(days_ago=0):
    local_now = datetime.now().astimezone()
    start_local = (local_now - timedelta(days=days_ago)).replace(hour=0, minute=0, second=0, microsecond=0)
    return start_local.astimezone(timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# Static pages
# ---------------------------------------------------------------------------
@app.get("/")
def home():
    return app.send_static_file("index.html")


@app.get("/uploads/<path:filename>")
def serve_upload(filename):
    return send_from_directory(UPLOAD_DIR, filename)


# ---------------------------------------------------------------------------
# Public API endpoints
# ---------------------------------------------------------------------------
@app.get("/api/health")
def health():
    try:
        get_db().execute("SELECT 1").fetchone()
        db_ok = True
    except Exception:
        db_ok = False
    return jsonify(status="ok" if db_ok else "degraded", db=db_ok, time=now_iso())


@app.get("/api/public/restaurant")
def public_restaurant():
    settings = get_settings()
    tables_count = query_one(
        "SELECT COUNT(*) AS count FROM restaurant_tables WHERE is_active = 1 AND status != 'Disabled'"
    )["count"]
    dish_count = query_one("SELECT COUNT(*) AS count FROM menu_items WHERE available = 1")["count"]
    return jsonify(
        **_public_settings_payload(settings),
        active_tables=tables_count,
        available_dishes=dish_count,
    )


@app.get("/api/tables/public")
def public_tables():
    rows = query_all(
        """
        SELECT table_number, label, zone, capacity, status
        FROM restaurant_tables
        WHERE is_active = 1 AND status != 'Disabled'
        ORDER BY table_number
        """
    )
    return jsonify(rows)


@app.get("/api/categories")
def public_categories():
    rows = query_all(
        """
        SELECT c.id, c.name, c.description, c.icon, c.sort_order,
               COUNT(m.id) AS item_count
        FROM categories c
        LEFT JOIN menu_items m ON m.category_id = c.id
        WHERE c.is_active = 1
        GROUP BY c.id
        ORDER BY c.sort_order, c.name
        """
    )
    return jsonify(rows)


@app.get("/api/menu")
def public_menu():
    sql = """
        SELECT m.id, m.category_id, m.category, m.name, m.description, m.price, m.icon,
               m.image_url, m.spicy, m.is_veg, m.is_vegan, m.is_gluten_free, m.is_featured,
               m.allergens, m.prep_time_min, m.calories, m.sort_order, m.available
        FROM menu_items m
        LEFT JOIN categories c ON c.id = m.category_id
        WHERE COALESCE(c.is_active, 1) = 1
    """
    params = []
    cat = clean_text(request.args.get("category"), 80)
    if cat and cat.lower() != "all":
        sql += " AND m.category = ?"
        params.append(cat)

    q = clean_text(request.args.get("q"), 80).lower()
    if q:
        sql += " AND (lower(m.name) LIKE ? OR lower(m.description) LIKE ? OR lower(m.category) LIKE ? OR lower(m.allergens) LIKE ?)"
        like = f"%{q}%"
        params.extend([like, like, like, like])

    diet = clean_text(request.args.get("diet"), 20).lower()
    if diet == "veg":
        sql += " AND m.is_veg = 1"
    elif diet == "vegan":
        sql += " AND m.is_vegan = 1"
    elif diet == "gf":
        sql += " AND m.is_gluten_free = 1"
    elif diet == "spicy":
        sql += " AND m.spicy >= 1"

    if request.args.get("available_only") in ("1", "true"):
        sql += " AND m.available = 1"
    if request.args.get("featured") in ("1", "true"):
        sql += " AND m.is_featured = 1"

    sql += " ORDER BY COALESCE(c.sort_order, 999), m.sort_order, m.id"
    return jsonify(query_all(sql, tuple(params)))


@app.post("/api/gps/check")
def check_gps():
    ip_key = f"gps:{client_ip()}"
    if public_limiter.is_limited(ip_key, 60, 300):
        return jsonify(error="Too many location checks. Please wait a moment."), 429
    public_limiter.record(ip_key, 300)

    data = json_body()
    order_type = clean_text(data.get("order_type"), 16).lower() or "dine_in"
    if order_type not in ORDER_TYPES:
        return jsonify(error="Invalid order type."), 400
    settings = get_settings()
    result = evaluate_gps_guard(
        order_type,
        data.get("lat"),
        data.get("lng"),
        data.get("accuracy"),
        settings,
    )
    return jsonify(
        order_type=order_type,
        required=result["required"],
        configured=result["configured"],
        verified=result["verified"],
        allowed=result["allowed"],
        distance_m=result["distance_m"],
        distance_label=format_distance(result["distance_m"]),
        max_distance_m=result["max_distance_m"],
        max_distance_label=format_distance(result["max_distance_m"]),
        accuracy_m=result["accuracy_m"],
        reason=result["reason"],
    )


@app.post("/api/orders")
def create_order():
    ip_key = f"order:{client_ip()}"
    if public_limiter.is_limited(ip_key, 30, 300):
        return jsonify(error="Too many orders submitted recently. Please wait a moment."), 429

    settings = get_settings()
    if settings.get("accepting_orders", "1") != "1":
        return jsonify(error="The restaurant is temporarily paused for new online orders."), 503

    data = json_body()
    order_type = clean_text(data.get("order_type"), 16).lower() or "dine_in"
    if order_type not in ORDER_TYPES:
        return jsonify(error="Invalid order type. Choose dine_in or delivery."), 400
    is_delivery = order_type == "delivery"

    tbl = None
    table_no = 0
    customer_phone = clean_text(data.get("customer_phone"), 30)
    delivery_address = clean_text(data.get("delivery_address"), 280)
    delivery_landmark = clean_text(data.get("delivery_landmark"), 120)
    customer_name = clean_text(data.get("customer_name"), 60)

    if is_delivery:
        if settings.get("delivery_enabled", "1") != "1":
            return jsonify(error="Home delivery is currently unavailable."), 503
        if len(customer_name) < 2:
            return jsonify(error="Please enter your name for delivery."), 400
        if not PHONE_RE.match(customer_phone):
            return jsonify(error="Please enter a valid phone number for delivery."), 400
        if len(delivery_address) < 8:
            return jsonify(error="Please enter a complete delivery address."), 400
    else:
        tbl = get_active_table(data.get("table_number"))
        if not tbl:
            return jsonify(error="Please choose a valid, active table number."), 400
        table_no = tbl["table_number"]
        # Optional QR token verification if supplied
        provided_token = clean_text(data.get("qr_token"), 64)
        if provided_token and not secrets.compare_digest(provided_token.encode(), tbl["qr_token"].encode()):
            return jsonify(error="This QR code is no longer valid. Please scan the latest table QR."), 400

    # Server-side GPS Guard enforcement
    gps_res = evaluate_gps_guard(
        order_type,
        data.get("gps_lat") if "gps_lat" in data else data.get("lat"),
        data.get("gps_lng") if "gps_lng" in data else data.get("lng"),
        data.get("gps_accuracy") if "gps_accuracy" in data else data.get("accuracy"),
        settings,
    )
    if not gps_res["allowed"]:
        log_audit(
            "gps_guard_blocked",
            "orders",
            f"table:{table_no}" if not is_delivery else "delivery",
            f"{order_type} blocked — dist={format_distance(gps_res['distance_m']) or 'missing'}, "
            f"acc={gps_res['accuracy_m'] or 'n/a'}m: {gps_res['reason']}",
            actor={"display_name": customer_name or "Guest", "role": "guest"},
        )
        return jsonify(
            error=gps_res["reason"],
            gps_guard=True,
            distance_m=gps_res["distance_m"],
            max_distance_m=gps_res["max_distance_m"],
            order_type=order_type,
        ), gps_res["status_code"]

    raw_items = data.get("items")
    if not isinstance(raw_items, list) or not (0 < len(raw_items) <= 40):
        return jsonify(error="Please add at least one dish to place an order."), 400

    # Merge duplicate menu_item_id entries safely
    merged = {}
    for entry in raw_items:
        if not isinstance(entry, dict):
            return jsonify(error="Invalid order item format."), 400
        item_id = to_int(entry.get("menu_item_id"))
        qty = to_int(entry.get("quantity"))
        note = clean_text(entry.get("notes") or entry.get("item_notes"), 120)
        if item_id is None or qty is None or not (1 <= qty <= 50):
            return jsonify(error="Each dish must have a valid quantity (1 to 50)."), 400
        if item_id in merged:
            new_qty = merged[item_id]["qty"] + qty
            if new_qty > 50:
                return jsonify(error="Maximum quantity per dish is 50."), 400
            merged[item_id]["qty"] = new_qty
            if note:
                combined = (merged[item_id]["note"] + "; " + note).strip("; ")
                merged[item_id]["note"] = combined[:120]
        else:
            merged[item_id] = {"qty": qty, "note": note}

    picked = []
    for item_id, info in merged.items():
        row = query_one(
            "SELECT id, name, price, available, prep_time_min FROM menu_items WHERE id = ?",
            (item_id,),
        )
        if not row or not row["available"]:
            return jsonify(error="One or more selected dishes are currently sold out. Please refresh the menu."), 400
        picked.append((row["id"], row["name"], info["qty"], row["price"], info["note"], row["prep_time_min"] or 15))

    subtotal = sum(qty * price for _, _, qty, price, _, _ in picked)
    if is_delivery:
        min_order = max(0, to_int(settings.get("delivery_min_order"), 150) or 0)
        if min_order > 0 and subtotal < min_order:
            sym = settings.get("currency_symbol", "₹")
            return jsonify(error=f"Minimum order value for delivery is {sym}{min_order}."), 400

    totals = calc_totals(subtotal, settings, order_type=order_type)
    estimated_prep_min = estimate_order_prep_min([p[5] for p in picked])

    # Payment timing: before (prepaid / pay now) or after (pay after meal / on delivery)
    allow_before = settings.get("allow_pay_before", "1") == "1"
    allow_after = settings.get("allow_pay_after", "1") == "1"
    payment_timing = clean_text(data.get("payment_timing"), 16).lower() or ("after" if allow_after else "before")
    if payment_timing not in PAYMENT_TIMINGS:
        return jsonify(error="Invalid payment timing. Choose 'before' or 'after'."), 400
    if payment_timing == "before" and not allow_before:
        return jsonify(error="Pay Before ordering is currently disabled."), 400
    if payment_timing == "after" and not allow_after:
        return jsonify(error="Pay After ordering is currently disabled."), 400

    payment_method = clean_text(data.get("payment_method"), 24)
    if payment_method and payment_method not in PAYMENT_METHODS:
        return jsonify(error="Invalid payment method."), 400
    payment_ref = clean_text(data.get("payment_ref"), 64)
    if payment_timing == "before":
        payment_status = "Pending"
        if not payment_method:
            payment_method = "UPI"
    else:
        payment_status = "Unpaid"
        payment_ref = ""

    prefix = re.sub(r"[^A-Z0-9]", "", (settings.get("order_prefix") or "TP").upper())[:4] or "TP"
    code = f"{prefix}-{secrets.token_hex(4).upper()}"
    notes = clean_text(data.get("notes"), 240)
    ts = now_iso()

    conn = get_db()
    cur = conn.execute(
        """
        INSERT INTO orders(
            code, table_no, order_type, customer_name, customer_phone,
            delivery_address, delivery_landmark,
            gps_lat, gps_lng, gps_accuracy, gps_distance_m, gps_verified,
            notes, status,
            subtotal, tax_rate, tax_amount, service_charge, discount_amount, delivery_fee, total,
            estimated_prep_min, payment_status, payment_timing, payment_method, payment_ref, created, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?, 'New', ?,?,?,?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            code,
            table_no,
            order_type,
            customer_name,
            customer_phone,
            delivery_address,
            delivery_landmark,
            gps_res["lat"],
            gps_res["lng"],
            gps_res["accuracy_m"],
            gps_res["distance_m"],
            1 if gps_res["verified"] else 0,
            notes,
            totals["subtotal"],
            totals["tax_rate"],
            totals["tax_amount"],
            totals["service_charge"],
            totals["delivery_fee"],
            totals["total"],
            estimated_prep_min,
            payment_status,
            payment_timing,
            payment_method,
            payment_ref,
            ts,
            ts,
        ),
    )
    order_id = cur.lastrowid
    conn.executemany(
        "INSERT INTO order_items(order_id, menu_item_id, item_name, qty, price, item_notes) VALUES(?,?,?,?,?,?)",
        [(order_id, mid, name, qty, price, inote) for mid, name, qty, price, inote, _ in picked],
    )
    if tbl and tbl["status"] == "Available":
        conn.execute(
            "UPDATE restaurant_tables SET status = 'Occupied' WHERE id = ?",
            (tbl["id"],),
        )
    conn.commit()

    public_limiter.record(ip_key, 300)
    _send_whatsapp_order_notice(
        code,
        table_no,
        totals["total"],
        settings.get("currency_symbol", "₹"),
        order_type=order_type,
        address=delivery_address,
    )

    expected_ready_at = (datetime.fromisoformat(ts) + timedelta(minutes=estimated_prep_min)).isoformat(timespec="seconds")
    return jsonify(
        order_code=code,
        order_type=order_type,
        table_no=table_no,
        status="New",
        gps_verified=gps_res["verified"],
        gps_distance_m=gps_res["distance_m"],
        estimated_prep_min=estimated_prep_min,
        expected_ready_at=expected_ready_at,
        payment_timing=payment_timing,
        payment_status=payment_status,
        payment_method=payment_method,
        payment_ref=payment_ref,
        **totals,
        created=ts,
    ), 201


@app.get("/api/track/<code>")
def track_order(code):
    norm_code = clean_text(code, 24).upper()
    if not ORDER_CODE_RE.match(norm_code):
        return jsonify(error="Invalid order code format."), 400
    row = query_one(
        """
        SELECT o.id, o.code, o.table_no, o.order_type, o.customer_name, o.customer_phone,
               o.delivery_address, o.delivery_landmark,
               o.gps_verified, o.gps_distance_m,
               o.notes, o.status,
               o.subtotal, o.tax_rate, o.tax_amount, o.service_charge, o.delivery_fee, o.total,
               o.estimated_prep_min, o.actual_prep_min,
               o.delivery_partner_name, o.delivery_partner_phone, o.delivery_otp,
               o.delivery_notes, o.dispatched_at, o.delivered_at,
               dp.last_lat AS rider_lat, dp.last_lng AS rider_lng, dp.last_seen_at AS rider_last_seen_at,
               dp.vehicle_type AS rider_vehicle_type, dp.vehicle_no AS rider_vehicle_no,
               o.payment_status, o.payment_timing, o.payment_method, o.payment_ref,
               o.payment_gateway, o.gateway_payment_id, o.rejection_reason,
               o.created, o.updated_at, o.accepted_at, o.ready_at, o.completed_at
        FROM orders o
        LEFT JOIN delivery_partners dp ON dp.id = o.delivery_partner_id
        WHERE o.code = ?
        """,
        (norm_code,),
    )
    if not row:
        return jsonify(error="Order not found. Please check your order code."), 404
    attach_order_items([row])
    return jsonify(row)


@app.post("/api/calls")
def create_call():
    ip_key = f"call:{client_ip()}"
    if public_limiter.is_limited(ip_key, 20, 300):
        return jsonify(error="Too many service requests. Please wait a moment."), 429

    data = json_body()
    tbl = get_active_table(data.get("table_number"))
    if not tbl:
        return jsonify(error="Invalid or inactive table number."), 400

    # Prevent fake remote waiter/bill/help calls using GPS Guard
    settings = get_settings()
    gps_res = evaluate_gps_guard(
        "dine_in",
        data.get("gps_lat") if "gps_lat" in data else data.get("lat"),
        data.get("gps_lng") if "gps_lng" in data else data.get("lng"),
        data.get("gps_accuracy") if "gps_accuracy" in data else data.get("accuracy"),
        settings,
    )
    if not gps_res["allowed"]:
        log_audit(
            "gps_guard_blocked",
            "calls",
            f"table:{tbl['table_number']}",
            f"call blocked — dist={format_distance(gps_res['distance_m']) or 'missing'}, "
            f"acc={gps_res['accuracy_m'] or 'n/a'}m: {gps_res['reason']}",
            actor={"display_name": "Guest", "role": "guest"},
        )
        return jsonify(
            error=gps_res["reason"],
            gps_guard=True,
            distance_m=gps_res["distance_m"],
            max_distance_m=gps_res["max_distance_m"],
        ), gps_res["status_code"]

    kind = clean_text(data.get("kind"), 24)
    if kind not in CALL_KINDS:
        kind = "Waiter"
    note = clean_text(data.get("note"), 160)

    existing = query_one(
        "SELECT id FROM calls WHERE table_no = ? AND kind = ? AND status IN ('Open', 'Acknowledged')",
        (tbl["table_number"], kind),
    )
    if existing:
        if note:
            execute("UPDATE calls SET note = ? WHERE id = ?", (note, existing["id"]))
        return jsonify(ok=True, duplicate=True, message=f"Your {kind.lower()} request is already active."), 200

    execute(
        "INSERT INTO calls(table_no, kind, note, status, created) VALUES(?,?,?, 'Open', ?)",
        (tbl["table_number"], kind, note, now_iso()),
    )
    public_limiter.record(ip_key, 300)
    return jsonify(ok=True, kind=kind, table_no=tbl["table_number"]), 201


@app.post("/api/enquiries")
def create_enquiry():
    ip_key = f"enq:{client_ip()}"
    if public_limiter.is_limited(ip_key, 8, 600):
        return jsonify(error="Too many enquiries submitted. Please try again later."), 429

    data = json_body()
    name = clean_text(data.get("name"), 100)
    business = clean_text(data.get("business"), 120)
    phone = clean_text(data.get("phone"), 30)
    email = clean_text(data.get("email"), 120)
    interest = clean_text(data.get("interest"), 80) or "QR ordering + kitchen workflow"
    message = clean_text(data.get("message"), 600)

    if len(name) < 2:
        return jsonify(error="Please enter your full name."), 400
    if not PHONE_RE.match(phone):
        return jsonify(error="Please enter a valid phone number."), 400
    if email and not EMAIL_RE.match(email):
        return jsonify(error="Please enter a valid email address."), 400

    ts = now_iso()
    execute(
        """
        INSERT INTO enquiries(name, business, phone, email, interest, message, status, created, updated_at)
        VALUES(?,?,?,?,?,?, 'New', ?, ?)
        """,
        (name, business, phone, email, interest, message, ts, ts),
    )
    public_limiter.record(ip_key, 600)
    try:
        rest_name = get_settings().get("restaurant_name", "TablePilot Pro")
        notify_new_enquiry_email(name, business, phone, email, interest, message, rest_name)
    except Exception as exc:
        app.logger.warning("Enquiry email alert failed: %s", exc)
    return jsonify(message="Thank you! Your enquiry has been saved and our team will call you back."), 201


# ---------------------------------------------------------------------------
# Authentication API
# ---------------------------------------------------------------------------
def _find_staff_for_otp(identifier):
    ident = clean_text(identifier, 120)
    if not ident:
        return None
    low = ident.lower()
    digits = re.sub(r"\D", "", ident)
    row = query_one(
        "SELECT * FROM staff_users WHERE lower(username) = ? OR lower(email) = ?",
        (low, low),
    )
    if row:
        return row
    if len(digits) >= 10:
        tail = digits[-10:]
        for cand in query_all("SELECT * FROM staff_users WHERE phone != ''"):
            cdigits = re.sub(r"\D", "", cand.get("phone") or "")
            if len(cdigits) >= 10 and cdigits[-10:] == tail:
                return cand
    return None


def _issue_admin_otp(user_row, channel="email"):
    channel = "sms" if str(channel).lower() == "sms" else "email"
    destination = (user_row.get("phone") if channel == "sms" else user_row.get("email")) or ""
    destination = destination.strip()
    if not destination:
        label = "phone number" if channel == "sms" else "email address"
        return None, (jsonify(error=f"No {label} is configured for this account."), 400)

    # Resend cooldown check
    latest = query_one(
        "SELECT created_at FROM admin_otps WHERE user_id = ? AND channel = ? ORDER BY id DESC LIMIT 1",
        (user_row["id"], channel),
    )
    if latest:
        try:
            elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(latest["created_at"])).total_seconds()
            if elapsed < OTP_RESEND_COOLDOWN_SEC:
                wait = int(OTP_RESEND_COOLDOWN_SEC - elapsed) + 1
                return None, (jsonify(error=f"Please wait {wait} seconds before requesting another OTP."), 429)
        except ValueError:
            pass

    otp_code = f"{secrets.randbelow(10**6):06d}"
    now_dt = datetime.now(timezone.utc)
    expires_dt = now_dt + timedelta(minutes=OTP_TTL_MINUTES)
    rest_name = get_settings().get("restaurant_name", "TablePilot Pro")

    try:
        delivery_mode, message = deliver_admin_otp(channel, destination, user_row["full_name"], otp_code, rest_name)
    except Exception as exc:
        app.logger.warning("OTP delivery failed (%s): %s", channel, exc)
        return None, (jsonify(error=str(exc)), 503)

    # Invalidate older unused OTPs for this user and store only hash
    conn = get_db()
    conn.execute("UPDATE admin_otps SET used_at = ? WHERE user_id = ? AND used_at IS NULL", (now_iso(), user_row["id"]))
    conn.execute(
        """
        INSERT INTO admin_otps(user_id, channel, destination, otp_hash, attempts, expires_at, ip_address, created_at)
        VALUES(?, ?, ?, ?, 0, ?, ?, ?)
        """,
        (
            user_row["id"],
            channel,
            destination,
            hash_otp(user_row["id"], otp_code),
            expires_dt.isoformat(timespec="seconds"),
            client_ip(),
            now_dt.isoformat(timespec="seconds"),
        ),
    )
    conn.commit()

    masked = mask_phone(destination) if channel == "sms" else mask_email(destination)
    return {
        "ok": True,
        "channel": channel,
        "delivery": delivery_mode,
        "destination": masked,
        "expires_in_minutes": OTP_TTL_MINUTES,
        "cooldown_seconds": OTP_RESEND_COOLDOWN_SEC,
        "message": message,
    }, None


def _build_login_response(user_id, username, display_name, role, method_label):
    ts = now_iso()
    if user_id is not None:
        execute("UPDATE staff_users SET last_login_at = ? WHERE id = ?", (ts, user_id))
    token, expires_at = create_session(user_id, display_name, role)
    actor = {"display_name": display_name, "role": role}
    log_audit("login", "auth", str(user_id or "pin"), f"Signed in ({method_label})", actor=actor)
    resp = make_response(
        jsonify(
            user={
                "id": user_id,
                "username": username or "pin-kiosk",
                "full_name": display_name,
                "role": role,
            },
            token=token,
            expires_at=expires_at,
        )
    )
    resp.set_cookie(
        SESSION_COOKIE_NAME,
        token,
        httponly=True,
        samesite="Lax",
        secure=SECURE_COOKIES,
        max_age=SESSION_TTL_HOURS * 3600,
        path="/",
    )
    return resp


@app.get("/api/auth/otp/status")
def otp_status():
    return jsonify(
        email_configured=smtp_configured(),
        sms_configured=sms_configured(),
        dev_console=OTP_DEV_CONSOLE,
        ttl_minutes=OTP_TTL_MINUTES,
    )


@app.post("/api/auth/otp/request")
def auth_otp_request():
    ip_key = f"otp_req:{client_ip()}"
    if login_limiter.is_limited(ip_key, 8, 300):
        return jsonify(error="Too many OTP requests. Please wait 5 minutes."), 429

    data = json_body()
    identifier = clean_text(data.get("identifier") or data.get("username") or data.get("email"), 120)
    channel = clean_text(data.get("channel"), 16).lower() or "email"
    if not identifier:
        return jsonify(error="Enter your admin username, email, or phone number."), 400

    user_row = _find_staff_for_otp(identifier)
    if not user_row or not user_row["is_active"]:
        login_limiter.record(ip_key, 300)
        return jsonify(error="No active staff account found for those details."), 404
    if user_row["role"] not in ("admin", "manager"):
        return jsonify(error="OTP login is enabled for admin and manager accounts."), 403

    payload, err_resp = _issue_admin_otp(user_row, channel=channel)
    if err_resp:
        return err_resp
    login_limiter.record(ip_key, 300)
    log_audit(
        "otp_requested",
        "auth",
        str(user_row["id"]),
        f"OTP requested via {channel} ({payload['delivery']})",
        actor={"display_name": user_row["full_name"], "role": user_row["role"]},
    )
    return jsonify(payload)


@app.post("/api/auth/otp/verify")
def auth_otp_verify():
    ip_key = f"otp_ver:{client_ip()}"
    if login_limiter.is_limited(ip_key, 15, 300):
        return jsonify(error="Too many invalid OTP attempts. Please wait 5 minutes."), 429

    data = json_body()
    identifier = clean_text(data.get("identifier") or data.get("username") or data.get("email"), 120)
    code = re.sub(r"\D", "", str(data.get("otp") or data.get("code") or ""))
    if not identifier or len(code) != 6:
        return jsonify(error="Enter your username/email and the 6-digit OTP."), 400

    user_row = _find_staff_for_otp(identifier)
    if not user_row or not user_row["is_active"]:
        login_limiter.record(ip_key, 300)
        return jsonify(error="Invalid account or OTP."), 401

    otp_row = query_one(
        """
        SELECT * FROM admin_otps
        WHERE user_id = ? AND used_at IS NULL
        ORDER BY id DESC LIMIT 1
        """,
        (user_row["id"],),
    )
    if not otp_row:
        return jsonify(error="No active OTP found. Please request a new code."), 401
    if otp_row["expires_at"] <= now_iso():
        execute("UPDATE admin_otps SET used_at = ? WHERE id = ?", (now_iso(), otp_row["id"]))
        return jsonify(error="This OTP has expired. Please request a new code."), 401
    if otp_row["attempts"] >= OTP_MAX_ATTEMPTS:
        execute("UPDATE admin_otps SET used_at = ? WHERE id = ?", (now_iso(), otp_row["id"]))
        return jsonify(error="Maximum attempts exceeded. Please request a new OTP."), 429

    expected_hash = otp_row["otp_hash"]
    given_hash = hash_otp(user_row["id"], code)
    if not secrets.compare_digest(given_hash.encode("utf-8"), expected_hash.encode("utf-8")):
        attempts = otp_row["attempts"] + 1
        execute(
            "UPDATE admin_otps SET attempts = ?, used_at = CASE WHEN ? >= ? THEN ? ELSE used_at END WHERE id = ?",
            (attempts, attempts, OTP_MAX_ATTEMPTS, now_iso(), otp_row["id"]),
        )
        login_limiter.record(ip_key, 300)
        left = max(0, OTP_MAX_ATTEMPTS - attempts)
        return jsonify(error=f"Incorrect OTP. {left} attempt(s) remaining."), 401

    execute("UPDATE admin_otps SET used_at = ? WHERE id = ?", (now_iso(), otp_row["id"]))
    login_limiter.clear(ip_key)
    return _build_login_response(user_row["id"], user_row["username"], user_row["full_name"], user_row["role"], f"OTP/{otp_row['channel']}")


@app.post("/api/auth/login")
def auth_login():
    data = json_body()
    ip_key = f"login:{client_ip()}"
    if login_limiter.is_limited(ip_key, 12, 300):
        return jsonify(error="Too many failed login attempts. Please wait 5 minutes."), 429

    mode = clean_text(data.get("mode"), 16).lower()
    pin = str(data.get("pin") or "").strip()
    username = clean_text(data.get("username"), 40).lower()
    password = str(data.get("password") or "")

    user_row = None
    display_name = None
    role = None
    user_id = None

    if mode == "pin" or (pin and not username):
        if STAFF_PIN and secrets.compare_digest(pin.encode("utf-8"), STAFF_PIN.encode("utf-8")):
            display_name = "PIN Operator"
            role = "admin"
            user_id = None
        else:
            candidates = query_all("SELECT id, username, full_name, role, pin_hash FROM staff_users WHERE is_active = 1 AND pin_hash IS NOT NULL")
            for cand in candidates:
                if check_password_hash(cand["pin_hash"], pin):
                    user_id = cand["id"]
                    display_name = cand["full_name"]
                    role = cand["role"]
                    username = cand["username"]
                    break
            if not role:
                login_limiter.record(ip_key, 300)
                return jsonify(error="Incorrect staff PIN."), 401
    else:
        if not username or not password:
            return jsonify(error="Username and password are required."), 400
        user_row = query_one(
            "SELECT * FROM staff_users WHERE lower(username) = ? OR lower(email) = ?",
            (username, username),
        )
        if not user_row or not check_password_hash(user_row["password_hash"], password):
            login_limiter.record(ip_key, 300)
            return jsonify(error="Invalid username or password."), 401
        if not user_row["is_active"]:
            return jsonify(error="This staff account is disabled. Contact an admin."), 403
        user_id = user_row["id"]
        username = user_row["username"]
        display_name = user_row["full_name"]
        role = user_row["role"]

        # Optional 2FA enforcement for admin accounts when enabled in Settings
        require_otp = get_settings().get("require_admin_otp", "0") == "1"
        if role == "admin" and require_otp:
            ch = "email" if user_row.get("email") else "sms"
            payload, err_resp = _issue_admin_otp(user_row, channel=ch)
            if err_resp:
                return err_resp
            return jsonify(otp_required=True, identifier=user_row["username"], **payload), 202

    login_limiter.clear(ip_key)
    return _build_login_response(user_id, username, display_name, role, "PIN" if not user_row else "password")


@app.post("/api/auth/logout")
def auth_logout():
    identity, _, _ = resolve_staff_identity()
    if identity and identity.get("token"):
        revoke_session(identity["token"])
        log_audit("logout", "auth", str(identity.get("id") or "pin"), "Signed out", actor=identity)
    resp = make_response(jsonify(ok=True))
    resp.delete_cookie(SESSION_COOKIE_NAME, path="/")
    return resp


@app.get("/api/auth/me")
@require_auth
def auth_me():
    u = g.staff
    return jsonify(
        id=u["id"],
        username=u["username"],
        full_name=u["display_name"],
        role=u["role"],
        auth_source=u["auth_source"],
    )


@app.post("/api/auth/change-password")
@require_auth
def change_password():
    if g.staff["id"] is None:
        return jsonify(error="Password changes require a named staff account."), 400
    data = json_body()
    current_pw = str(data.get("current_password") or "")
    new_pw = str(data.get("new_password") or "")
    if len(new_pw) < 8:
        return jsonify(error="New password must be at least 8 characters long."), 400
    row = query_one("SELECT password_hash FROM staff_users WHERE id = ?", (g.staff["id"],))
    if not row or not check_password_hash(row["password_hash"], current_pw):
        return jsonify(error="Current password is incorrect."), 400
    execute(
        "UPDATE staff_users SET password_hash = ? WHERE id = ?",
        (generate_password_hash(new_pw, method="scrypt"), g.staff["id"]),
    )
    log_audit("change_password", "staff_users", str(g.staff["id"]), "Updated own password")
    return jsonify(ok=True, message="Password updated.")


# ---------------------------------------------------------------------------
# Staff Order Operations
# ---------------------------------------------------------------------------
@app.get("/api/orders")
@require_auth
def list_open_orders():
    placeholders = ",".join("?" for _ in OPEN_ORDER_STATUSES)
    rows = query_all(
        f"SELECT * FROM orders WHERE status IN ({placeholders}) ORDER BY id ASC",
        OPEN_ORDER_STATUSES,
    )
    return jsonify(attach_order_items(rows))


@app.get("/api/orders/history")
@require_roles("admin", "manager", "waiter")
def orders_history():
    sql = "SELECT * FROM orders WHERE 1=1"
    params = []

    status = clean_text(request.args.get("status"), 24)
    if status and status in ORDER_STATUSES:
        sql += " AND status = ?"
        params.append(status)

    order_type = clean_text(request.args.get("order_type"), 16).lower()
    if order_type in ORDER_TYPES:
        sql += " AND order_type = ?"
        params.append(order_type)

    table_no = to_int(request.args.get("table_no"))
    if table_no is not None and table_no >= 1:
        sql += " AND table_no = ?"
        params.append(table_no)

    q = clean_text(request.args.get("q"), 80)
    if q:
        sql += " AND (upper(code) LIKE ? OR lower(customer_name) LIKE ? OR lower(customer_phone) LIKE ? OR lower(delivery_address) LIKE ? OR lower(notes) LIKE ?)"
        params.extend([f"%{q.upper()}%", f"%{q.lower()}%", f"%{q.lower()}%", f"%{q.lower()}%", f"%{q.lower()}%"])

    date_from = clean_text(request.args.get("from"), 32)
    date_to = clean_text(request.args.get("to"), 32)
    if g.staff["role"] == "waiter":
        sql += " AND created >= ?"
        params.append(_parse_local_day_start_utc(0))
    else:
        if date_from:
            sql += " AND created >= ?"
            params.append(date_from)
        if date_to:
            sql += " AND created <= ?"
            params.append(date_to + "T23:59:59+00:00" if len(date_to) == 10 else date_to)

    limit = max(1, min(500, to_int(request.args.get("limit"), 100) or 100))
    sql += " ORDER BY id DESC LIMIT ?"
    params.append(limit)
    return jsonify(attach_order_items(query_all(sql, tuple(params))))


@app.get("/api/orders/export.csv")
@require_roles("admin", "manager")
def export_orders_csv():
    status = clean_text(request.args.get("status"), 24)
    order_type = clean_text(request.args.get("order_type"), 16).lower()
    date_from = clean_text(request.args.get("from"), 32)
    date_to = clean_text(request.args.get("to"), 32)

    sql = "SELECT * FROM orders WHERE 1=1"
    params = []
    if status and status in ORDER_STATUSES:
        sql += " AND status = ?"
        params.append(status)
    if order_type in ORDER_TYPES:
        sql += " AND order_type = ?"
        params.append(order_type)
    if date_from:
        sql += " AND created >= ?"
        params.append(date_from)
    if date_to:
        sql += " AND created <= ?"
        params.append(date_to + "T23:59:59+00:00" if len(date_to) == 10 else date_to)
    sql += " ORDER BY id DESC LIMIT 2000"

    orders = attach_order_items(query_all(sql, tuple(params)))
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        [
            "Order Code",
            "Order Type",
            "Table",
            "Customer",
            "Phone",
            "Delivery Address",
            "Status",
            "Items",
            "Subtotal",
            "Tax",
            "Service Charge",
            "Delivery Fee",
            "Total",
            "Est. Prep (min)",
            "Actual Prep (min)",
            "Delivery Partner",
            "Dispatched At",
            "Delivered At",
            "GPS Verified",
            "GPS Distance (m)",
            "Payment Status",
            "Payment Timing",
            "Payment Method",
            "Payment Ref",
            "Payment Gateway",
            "Gateway Payment ID",
            "Notes",
            "Rejection Reason",
            "Handled By",
            "Created At",
        ]
    )
    for o in orders:
        item_str = "; ".join(f"{it['qty']}x {it['item_name']}" for it in o["items"])
        writer.writerow(
            [
                csv_safe(o["code"]),
                csv_safe(o.get("order_type") or "dine_in"),
                "Delivery" if (o.get("order_type") == "delivery") else o["table_no"],
                csv_safe(o["customer_name"]),
                csv_safe(o.get("customer_phone", "")),
                csv_safe(o.get("delivery_address", "")),
                csv_safe(o["status"]),
                csv_safe(item_str),
                o["subtotal"],
                o["tax_amount"],
                o["service_charge"],
                o.get("delivery_fee", 0),
                o["total"],
                o.get("estimated_prep_min", ""),
                o.get("actual_prep_min") if o.get("actual_prep_min") is not None else "",
                csv_safe(o.get("delivery_partner_name", "")),
                csv_safe(o.get("dispatched_at", "")),
                csv_safe(o.get("delivered_at", "")),
                "Yes" if o.get("gps_verified") else "No",
                o.get("gps_distance_m") if o.get("gps_distance_m") is not None else "",
                csv_safe(o["payment_status"]),
                "Pay Before" if o.get("payment_timing") == "before" else "Pay After",
                csv_safe(o["payment_method"]),
                csv_safe(o.get("payment_ref", "")),
                csv_safe(o.get("payment_gateway", "")),
                csv_safe(o.get("gateway_payment_id", "")),
                csv_safe(o["notes"]),
                csv_safe(o["rejection_reason"]),
                csv_safe(o["handled_by"]),
                csv_safe(o["created"]),
            ]
        )
    log_audit("export_csv", "orders", "", f"Exported {len(orders)} orders")
    return Response(
        buf.getvalue(),
        mimetype="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="tablepilot-orders.csv"'},
    )


@app.patch("/api/orders/<int:order_id>")
@require_auth
def update_order(order_id):
    order = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    if not order:
        return jsonify(error="Order not found."), 404

    data = json_body()
    role = g.staff["role"]
    current_status = order["status"]

    # Optional standalone or combined prep-time update (kitchen / manager / admin)
    new_prep_min = None
    if "estimated_prep_min" in data and data.get("estimated_prep_min") is not None:
        if role == "waiter":
            return jsonify(error="Kitchen, manager, or admin role is required to adjust preparation time."), 403
        parsed_prep = to_int(data.get("estimated_prep_min"))
        if parsed_prep is None or not (1 <= parsed_prep <= 180):
            return jsonify(error="Preparation time must be between 1 and 180 minutes."), 400
        new_prep_min = parsed_prep

    raw_status = clean_text(data.get("status"), 24)
    new_status = raw_status or current_status
    if new_status not in ORDER_STATUSES:
        return jsonify(error="Invalid order status."), 400

    # Pure prep-time update without changing status
    if not raw_status and new_prep_min is not None:
        ts = now_iso()
        execute(
            "UPDATE orders SET estimated_prep_min = ?, updated_at = ? WHERE id = ?",
            (new_prep_min, ts, order_id),
        )
        log_audit("order_prep_time", "orders", order["code"], f"Prep time {order.get('estimated_prep_min')}m -> {new_prep_min}m")
        updated = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
        attach_order_items([updated])
        return jsonify(updated)

    # Role-specific workflow guards
    if role == "rider":
        if (order.get("order_type") or "dine_in") != "delivery":
            return jsonify(error="Riders can only update assigned delivery orders."), 403
        if new_status not in ("Delivered", "Paid"):
            return jsonify(error="Riders can only mark delivery orders Delivered or Paid."), 403
        partner = _get_partner_for_user(g.staff["id"])
        if partner and order.get("delivery_partner_id") != partner["id"]:
            return jsonify(error="This delivery is not assigned to you."), 403
    if role == "waiter" and new_status in ("Preparing", "Ready"):
        return jsonify(error="Kitchen, manager, or admin role is required to mark orders preparing or ready."), 403
    if role == "kitchen" and new_status in ("Served", "Out for Delivery", "Delivered", "Paid"):
        return jsonify(error="Waiter, manager, or admin role is required to serve, dispatch, or settle orders."), 403

    order_type = order.get("order_type") or "dine_in"
    if order_type == "delivery" and new_status == "Served":
        return jsonify(error="Use 'Out for Delivery' or 'Delivered' for delivery orders."), 400
    if order_type == "dine_in" and new_status in ("Out for Delivery", "Delivered"):
        return jsonify(error="Delivery statuses apply only to delivery orders."), 400

    if new_status != current_status:
        allowed = ALLOWED_STATUS_TRANSITIONS.get(current_status, set())
        if new_status not in allowed:
            return jsonify(error=f"Cannot move order from '{current_status}' to '{new_status}'."), 400

    reason = clean_text(data.get("rejection_reason") or data.get("reason"), 200)
    if new_status in ("Rejected", "Cancelled") and not reason:
        reason = "Rejected by kitchen" if new_status == "Rejected" else "Cancelled by staff"

    payment_method = clean_text(data.get("payment_method"), 24)
    if payment_method and payment_method not in PAYMENT_METHODS:
        return jsonify(error="Invalid payment method."), 400

    ts = now_iso()
    payment_status = order["payment_status"]
    accepted_at = order["accepted_at"]
    ready_at = order.get("ready_at")
    dispatched_at = order.get("dispatched_at")
    delivered_at = order.get("delivered_at")
    delivery_otp = order.get("delivery_otp") or ""
    actual_prep_min = order.get("actual_prep_min")
    completed_at = order["completed_at"]
    est_prep_min = new_prep_min if new_prep_min is not None else (order.get("estimated_prep_min") or 15)

    if new_status in ("Accepted", "Preparing") and not accepted_at:
        accepted_at = ts
    if new_status == "Ready" and not ready_at:
        ready_at = ts
        start_ref = accepted_at or order.get("created")
        if start_ref:
            try:
                mins = (datetime.fromisoformat(ts) - datetime.fromisoformat(start_ref)).total_seconds() / 60.0
                actual_prep_min = max(1, int(round(mins)))
            except ValueError:
                actual_prep_min = None
    if new_status == "Out for Delivery":
        if not dispatched_at:
            dispatched_at = ts
        if not delivery_otp:
            delivery_otp = f"{secrets.randbelow(9000) + 1000}"
    if new_status == "Delivered" and not delivered_at:
        delivered_at = ts
    if new_status == "Paid":
        payment_status = "Paid"
        completed_at = ts
        if not payment_method:
            payment_method = order["payment_method"] or "Cash"
    elif new_status in ("Rejected", "Cancelled"):
        completed_at = ts

    execute(
        """
        UPDATE orders
        SET status = ?, payment_status = ?, payment_method = ?,
            rejection_reason = CASE WHEN ? != '' THEN ? ELSE rejection_reason END,
            estimated_prep_min = ?, ready_at = ?, actual_prep_min = ?,
            dispatched_at = ?, delivered_at = ?, delivery_otp = ?,
            handled_by = ?, updated_at = ?, accepted_at = ?, completed_at = ?
        WHERE id = ?
        """,
        (
            new_status,
            payment_status,
            payment_method or order["payment_method"],
            reason,
            reason,
            est_prep_min,
            ready_at,
            actual_prep_min,
            dispatched_at,
            delivered_at,
            delivery_otp,
            g.staff["display_name"],
            ts,
            accepted_at,
            completed_at,
            order_id,
        ),
    )

    if order.get("delivery_partner_id") and new_status in ("Out for Delivery", "Delivered", "Paid", "Rejected", "Cancelled"):
        _sync_partner_availability(order["delivery_partner_id"])

    # Free table automatically if no other open orders remain on it (dine-in only)
    if new_status in ("Paid", "Rejected", "Cancelled") and order_type == "dine_in" and order["table_no"] >= 1:
        placeholders = ",".join("?" for _ in OPEN_ORDER_STATUSES)
        remaining = query_one(
            f"SELECT COUNT(*) AS cnt FROM orders WHERE order_type = 'dine_in' AND table_no = ? AND status IN ({placeholders})",
            (order["table_no"], *OPEN_ORDER_STATUSES),
        )["cnt"]
        if remaining == 0:
            execute(
                "UPDATE restaurant_tables SET status = ? WHERE table_number = ? AND status = 'Occupied'",
                ("Cleaning" if new_status == "Paid" else "Available", order["table_no"]),
            )

    log_audit(
        "order_status",
        "orders",
        order["code"],
        f"{current_status} -> {new_status}" + (f" ({reason})" if reason else ""),
    )
    updated = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    attach_order_items([updated])
    return jsonify(updated)


@app.post("/api/orders/<int:order_id>/verify-payment")
@require_roles("admin", "manager", "waiter")
def verify_order_payment(order_id):
    """Mark an active order's payment as Paid (e.g. Pay Before UPI verified) without closing the kitchen ticket."""
    order = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    if not order:
        return jsonify(error="Order not found."), 404
    if order["status"] in ("Rejected", "Cancelled"):
        return jsonify(error="Cannot mark a rejected or cancelled order as paid."), 400
    data = json_body()
    payment_method = clean_text(data.get("payment_method"), 24) or order.get("payment_method") or "UPI"
    if payment_method not in PAYMENT_METHODS:
        return jsonify(error="Invalid payment method."), 400
    payment_ref = clean_text(data.get("payment_ref"), 64) if "payment_ref" in data else (order.get("payment_ref") or "")
    ts = now_iso()
    execute(
        """
        UPDATE orders
        SET payment_status = 'Paid', payment_method = ?, payment_ref = ?,
            handled_by = ?, updated_at = ?
        WHERE id = ?
        """,
        (payment_method, payment_ref, g.staff["display_name"], ts, order_id),
    )
    log_audit(
        "order_payment_verified",
        "orders",
        order["code"],
        f"Verified {order.get('payment_timing', 'before')} payment ({payment_method}" + (f" ref={payment_ref}" if payment_ref else "") + ")",
    )
    updated = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    attach_order_items([updated])
    return jsonify(updated)


# ---------------------------------------------------------------------------
# Delivery Partners & Dispatch Workflow API
# ---------------------------------------------------------------------------
def _get_partner_for_user(user_id):
    if user_id is None:
        return None
    return query_one("SELECT * FROM delivery_partners WHERE user_id = ? AND is_active = 1", (user_id,))


def _sync_partner_availability(partner_id):
    if not partner_id:
        return
    partner = query_one("SELECT id, status FROM delivery_partners WHERE id = ?", (partner_id,))
    if not partner or partner["status"] == "Offline":
        return
    active_cnt = query_one(
        """
        SELECT COUNT(*) AS cnt FROM orders
        WHERE delivery_partner_id = ? AND order_type = 'delivery' AND status = 'Out for Delivery'
        """,
        (partner_id,),
    )["cnt"]
    new_status = "On Delivery" if active_cnt > 0 else "Available"
    if new_status != partner["status"]:
        execute("UPDATE delivery_partners SET status = ? WHERE id = ?", (new_status, partner_id))


def _partners_with_stats():
    day_start = _parse_local_day_start_utc(0)
    return query_all(
        """
        SELECT dp.*,
               u.username AS linked_username,
               (SELECT COUNT(*) FROM orders o
                WHERE o.delivery_partner_id = dp.id
                  AND o.order_type = 'delivery'
                  AND o.status = 'Out for Delivery') AS active_deliveries,
               (SELECT COUNT(*) FROM orders o
                WHERE o.delivery_partner_id = dp.id
                  AND o.order_type = 'delivery'
                  AND o.status IN ('Delivered', 'Paid')
                  AND COALESCE(o.delivered_at, o.completed_at, o.updated_at, o.created) >= ?) AS delivered_today
        FROM delivery_partners dp
        LEFT JOIN staff_users u ON u.id = dp.user_id
        ORDER BY dp.is_active DESC, dp.status ASC, dp.name ASC
        """,
        (day_start,),
    )


@app.get("/api/delivery-partners")
@require_roles("admin", "manager", "waiter", "rider")
def list_delivery_partners():
    rows = _partners_with_stats()
    if g.staff["role"] == "rider":
        rows = [r for r in rows if r.get("user_id") == g.staff["id"]]
    return jsonify(rows)


@app.post("/api/delivery-partners")
@require_roles("admin", "manager")
def create_delivery_partner():
    data = json_body()
    name = clean_text(data.get("name"), 80)
    phone = clean_text(data.get("phone"), 30)
    vehicle_type = clean_text(data.get("vehicle_type"), 24) or "Bike"
    vehicle_no = clean_text(data.get("vehicle_no"), 32).upper()
    status = clean_text(data.get("status"), 24) or "Available"
    user_id = to_int(data.get("user_id"))

    if len(name) < 2:
        return jsonify(error="Partner name must be at least 2 characters."), 400
    if not PHONE_RE.match(phone):
        return jsonify(error="Please enter a valid phone number."), 400
    if vehicle_type not in VEHICLE_TYPES:
        vehicle_type = "Bike"
    if status not in RIDER_STATUSES:
        status = "Available"
    if user_id is not None:
        if not query_one("SELECT id FROM staff_users WHERE id = ?", (user_id,)):
            return jsonify(error="Selected staff account was not found."), 400
        if query_one("SELECT id FROM delivery_partners WHERE user_id = ?", (user_id,)):
            return jsonify(error="This staff account is already linked to a delivery partner."), 409

    cur = execute(
        """
        INSERT INTO delivery_partners(user_id, name, phone, vehicle_type, vehicle_no, status, is_active, created_at)
        VALUES(?,?,?,?,?,?,1,?)
        """,
        (user_id, name, phone, vehicle_type, vehicle_no, status, now_iso()),
    )
    log_audit("partner_create", "delivery_partners", str(cur.lastrowid), f"{name} ({vehicle_type})")
    row = query_one("SELECT * FROM delivery_partners WHERE id = ?", (cur.lastrowid,))
    row["active_deliveries"] = 0
    row["delivered_today"] = 0
    return jsonify(row), 201


@app.patch("/api/delivery-partners/<int:partner_id>")
@require_roles("admin", "manager", "rider")
def update_delivery_partner(partner_id):
    partner = query_one("SELECT * FROM delivery_partners WHERE id = ?", (partner_id,))
    if not partner:
        return jsonify(error="Delivery partner not found."), 404
    data = json_body()

    if g.staff["role"] == "rider":
        if partner.get("user_id") != g.staff["id"]:
            return jsonify(error="You can only update your own rider profile."), 403
        status = clean_text(data.get("status"), 24) or partner["status"]
        if status not in RIDER_STATUSES:
            return jsonify(error="Invalid rider status."), 400
        execute("UPDATE delivery_partners SET status = ? WHERE id = ?", (status, partner_id))
        return jsonify(query_one("SELECT * FROM delivery_partners WHERE id = ?", (partner_id,)))

    name = clean_text(data.get("name"), 80) if "name" in data else partner["name"]
    phone = clean_text(data.get("phone"), 30) if "phone" in data else partner["phone"]
    vehicle_type = clean_text(data.get("vehicle_type"), 24) if "vehicle_type" in data else partner["vehicle_type"]
    vehicle_no = clean_text(data.get("vehicle_no"), 32).upper() if "vehicle_no" in data else partner["vehicle_no"]
    status = clean_text(data.get("status"), 24) if "status" in data else partner["status"]
    is_active = int(bool(data["is_active"])) if "is_active" in data else partner["is_active"]
    user_id = partner["user_id"]
    if "user_id" in data:
        raw_uid = data.get("user_id")
        if raw_uid in (None, "", 0, "0"):
            user_id = None
        else:
            uid = to_int(raw_uid)
            if uid is None or not query_one("SELECT id FROM staff_users WHERE id = ?", (uid,)):
                return jsonify(error="Invalid linked staff account."), 400
            conflict = query_one("SELECT id FROM delivery_partners WHERE user_id = ? AND id != ?", (uid, partner_id))
            if conflict:
                return jsonify(error="That staff account is already linked to another rider."), 409
            user_id = uid

    if len(name) < 2:
        return jsonify(error="Partner name must be at least 2 characters."), 400
    if not PHONE_RE.match(phone):
        return jsonify(error="Please enter a valid phone number."), 400
    if vehicle_type not in VEHICLE_TYPES:
        vehicle_type = "Bike"
    if status not in RIDER_STATUSES:
        return jsonify(error="Invalid rider status."), 400

    execute(
        """
        UPDATE delivery_partners
        SET user_id=?, name=?, phone=?, vehicle_type=?, vehicle_no=?, status=?, is_active=?
        WHERE id=?
        """,
        (user_id, name, phone, vehicle_type, vehicle_no, status, is_active, partner_id),
    )
    log_audit("partner_update", "delivery_partners", str(partner_id), f"{name} (status={status}, active={is_active})")
    return jsonify(query_one("SELECT * FROM delivery_partners WHERE id = ?", (partner_id,)))


@app.post("/api/delivery-partners/<int:partner_id>/location")
@require_roles("admin", "manager", "rider")
def update_partner_location(partner_id):
    partner = query_one("SELECT * FROM delivery_partners WHERE id = ?", (partner_id,))
    if not partner:
        return jsonify(error="Delivery partner not found."), 404
    if g.staff["role"] == "rider" and partner.get("user_id") != g.staff["id"]:
        return jsonify(error="You can only share location for your own rider profile."), 403
    data = json_body()
    coords = parse_coords(data.get("lat"), data.get("lng"))
    if not coords:
        return jsonify(error="Valid GPS latitude and longitude are required."), 400
    ts = now_iso()
    execute(
        "UPDATE delivery_partners SET last_lat = ?, last_lng = ?, last_seen_at = ? WHERE id = ?",
        (coords[0], coords[1], ts, partner_id),
    )
    return jsonify(ok=True, lat=coords[0], lng=coords[1], last_seen_at=ts)


@app.delete("/api/delivery-partners/<int:partner_id>")
@require_roles("admin", "manager")
def delete_delivery_partner(partner_id):
    partner = query_one("SELECT * FROM delivery_partners WHERE id = ?", (partner_id,))
    if not partner:
        return jsonify(error="Delivery partner not found."), 404
    active_cnt = query_one(
        "SELECT COUNT(*) AS cnt FROM orders WHERE delivery_partner_id = ? AND status = 'Out for Delivery'",
        (partner_id,),
    )["cnt"]
    if active_cnt > 0:
        return jsonify(error="Cannot delete a rider with active deliveries in progress."), 409
    execute("DELETE FROM delivery_partners WHERE id = ?", (partner_id,))
    log_audit("partner_delete", "delivery_partners", str(partner_id), partner["name"])
    return jsonify(ok=True)


@app.get("/api/dispatch/board")
@require_roles("admin", "manager", "waiter", "rider")
def dispatch_board():
    day_start = _parse_local_day_start_utc(0)
    is_rider = g.staff["role"] == "rider"
    my_partner = _get_partner_for_user(g.staff["id"]) if is_rider else None

    active_delivery = attach_order_items(
        query_all(
            """
            SELECT o.*,
                   dp.last_lat AS rider_lat, dp.last_lng AS rider_lng,
                   dp.last_seen_at AS rider_last_seen_at,
                   dp.vehicle_type AS rider_vehicle_type, dp.vehicle_no AS rider_vehicle_no
            FROM orders o
            LEFT JOIN delivery_partners dp ON dp.id = o.delivery_partner_id
            WHERE o.order_type = 'delivery'
              AND o.status IN ('New', 'Accepted', 'Preparing', 'Ready', 'Out for Delivery')
            ORDER BY o.id ASC
            """
        )
    )
    delivered_today = attach_order_items(
        query_all(
            """
            SELECT o.*,
                   dp.vehicle_type AS rider_vehicle_type, dp.vehicle_no AS rider_vehicle_no
            FROM orders o
            LEFT JOIN delivery_partners dp ON dp.id = o.delivery_partner_id
            WHERE o.order_type = 'delivery'
              AND o.status IN ('Delivered', 'Paid')
              AND COALESCE(o.delivered_at, o.completed_at, o.updated_at, o.created) >= ?
            ORDER BY COALESCE(o.delivered_at, o.completed_at, o.updated_at, o.created) DESC
            LIMIT 40
            """,
            (day_start,),
        )
    )

    if is_rider:
        pid = my_partner["id"] if my_partner else -1
        active_delivery = [o for o in active_delivery if o.get("delivery_partner_id") == pid]
        delivered_today = [o for o in delivered_today if o.get("delivery_partner_id") == pid]
        partners = _partners_with_stats()
        partners = [p for p in partners if p["id"] == pid]
    else:
        partners = _partners_with_stats()

    preparing = [o for o in active_delivery if o["status"] in ("New", "Accepted", "Preparing")]
    ready = [o for o in active_delivery if o["status"] == "Ready"]
    out = [o for o in active_delivery if o["status"] == "Out for Delivery"]
    settings = get_settings()

    return jsonify(
        preparing=preparing,
        ready=ready,
        out_for_delivery=out,
        delivered_today=delivered_today,
        partners=partners,
        my_partner=my_partner,
        require_delivery_otp=settings.get("require_delivery_otp", "0") == "1",
        stats={
            "preparing_count": len(preparing),
            "ready_count": len(ready),
            "out_count": len(out),
            "delivered_today_count": len(delivered_today),
            "available_riders": sum(1 for p in partners if p["is_active"] and p["status"] == "Available"),
            "active_riders": sum(1 for p in partners if p["is_active"]),
        },
    )


@app.post("/api/orders/<int:order_id>/assign-partner")
@require_roles("admin", "manager", "waiter")
def assign_delivery_partner(order_id):
    order = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    if not order:
        return jsonify(error="Order not found."), 404
    if (order.get("order_type") or "dine_in") != "delivery":
        return jsonify(error="Only delivery orders can be assigned to a rider."), 400
    if order["status"] in ("Delivered", "Paid", "Rejected", "Cancelled"):
        return jsonify(error="Cannot reassign a completed or cancelled delivery order."), 400

    data = json_body()
    partner_id = to_int(data.get("partner_id"))
    old_partner_id = order.get("delivery_partner_id")
    if not partner_id:
        execute(
            "UPDATE orders SET delivery_partner_id = NULL, delivery_partner_name = '', delivery_partner_phone = '', updated_at = ? WHERE id = ?",
            (now_iso(), order_id),
        )
        if old_partner_id:
            _sync_partner_availability(old_partner_id)
        updated = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
        attach_order_items([updated])
        return jsonify(updated)

    partner = query_one("SELECT * FROM delivery_partners WHERE id = ? AND is_active = 1", (partner_id,))
    if not partner:
        return jsonify(error="Selected delivery partner was not found or is inactive."), 404

    note = clean_text(data.get("delivery_notes"), 200)
    execute(
        """
        UPDATE orders
        SET delivery_partner_id = ?, delivery_partner_name = ?, delivery_partner_phone = ?,
            delivery_notes = CASE WHEN ? != '' THEN ? ELSE delivery_notes END,
            updated_at = ?
        WHERE id = ?
        """,
        (partner["id"], partner["name"], partner["phone"], note, note, now_iso(), order_id),
    )
    if old_partner_id and old_partner_id != partner["id"]:
        _sync_partner_availability(old_partner_id)
    if order["status"] == "Out for Delivery":
        _sync_partner_availability(partner["id"])
    log_audit("order_assign_rider", "orders", order["code"], f"Assigned rider {partner['name']}")
    updated = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    attach_order_items([updated])
    return jsonify(updated)


@app.post("/api/orders/<int:order_id>/dispatch")
@require_roles("admin", "manager", "waiter")
def dispatch_delivery_order(order_id):
    order = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    if not order:
        return jsonify(error="Order not found."), 404
    if (order.get("order_type") or "dine_in") != "delivery":
        return jsonify(error="Only delivery orders can be dispatched."), 400
    if order["status"] not in ("Ready", "Out for Delivery"):
        return jsonify(error=f"Order must be Ready before dispatch (currently '{order['status']}')."), 400

    data = json_body()
    partner_id = to_int(data.get("partner_id")) or order.get("delivery_partner_id")
    if not partner_id:
        return jsonify(error="Please select a delivery partner to dispatch this order."), 400
    partner = query_one("SELECT * FROM delivery_partners WHERE id = ? AND is_active = 1", (partner_id,))
    if not partner:
        return jsonify(error="Selected delivery partner was not found or is inactive."), 404

    old_partner_id = order.get("delivery_partner_id")
    ts = now_iso()
    otp = order.get("delivery_otp") or f"{secrets.randbelow(9000) + 1000}"
    note = clean_text(data.get("delivery_notes"), 200)
    dispatched_at = order.get("dispatched_at") or ts

    execute(
        """
        UPDATE orders
        SET status = 'Out for Delivery',
            delivery_partner_id = ?, delivery_partner_name = ?, delivery_partner_phone = ?,
            delivery_otp = ?, delivery_notes = CASE WHEN ? != '' THEN ? ELSE delivery_notes END,
            dispatched_at = ?, handled_by = ?, updated_at = ?
        WHERE id = ?
        """,
        (partner["id"], partner["name"], partner["phone"], otp, note, note, dispatched_at, g.staff["display_name"], ts, order_id),
    )
    if old_partner_id and old_partner_id != partner["id"]:
        _sync_partner_availability(old_partner_id)
    execute("UPDATE delivery_partners SET status = 'On Delivery' WHERE id = ? AND status != 'Offline'", (partner["id"],))
    log_audit("order_dispatch", "orders", order["code"], f"Dispatched with {partner['name']} (OTP {otp})")

    updated = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    attach_order_items([updated])
    return jsonify(updated)


@app.post("/api/orders/<int:order_id>/deliver")
@require_roles("admin", "manager", "waiter", "rider")
def deliver_order(order_id):
    order = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    if not order:
        return jsonify(error="Order not found."), 404
    if (order.get("order_type") or "dine_in") != "delivery":
        return jsonify(error="This endpoint is for delivery orders only."), 400
    if order["status"] not in ("Out for Delivery", "Ready"):
        return jsonify(error=f"Cannot mark order delivered from '{order['status']}'."), 400

    if g.staff["role"] == "rider":
        partner = _get_partner_for_user(g.staff["id"])
        if not partner or order.get("delivery_partner_id") != partner["id"]:
            return jsonify(error="This delivery is not assigned to you."), 403

    data = json_body()
    settings = get_settings()
    require_otp = settings.get("require_delivery_otp", "0") == "1"
    expected_otp = (order.get("delivery_otp") or "").strip()
    given_otp = re.sub(r"\D", "", str(data.get("otp") or ""))

    if require_otp and expected_otp and not given_otp:
        return jsonify(error="Please enter the 4-digit delivery handover OTP from the customer."), 400
    if given_otp and expected_otp and not secrets.compare_digest(given_otp.encode(), expected_otp.encode()):
        return jsonify(error="Incorrect delivery OTP. Please confirm the code with the customer."), 400

    mark_paid = bool(data.get("mark_paid", False))
    payment_method = clean_text(data.get("payment_method"), 24)
    if payment_method and payment_method not in PAYMENT_METHODS:
        return jsonify(error="Invalid payment method."), 400

    ts = now_iso()
    new_status = "Paid" if mark_paid else "Delivered"
    payment_status = "Paid" if mark_paid else order["payment_status"]
    completed_at = ts if mark_paid else order["completed_at"]
    if mark_paid and not payment_method:
        payment_method = order["payment_method"] or "Cash"

    execute(
        """
        UPDATE orders
        SET status = ?, payment_status = ?, payment_method = ?,
            delivered_at = COALESCE(delivered_at, ?), completed_at = ?,
            handled_by = ?, updated_at = ?
        WHERE id = ?
        """,
        (new_status, payment_status, payment_method or order["payment_method"], ts, completed_at, g.staff["display_name"], ts, order_id),
    )
    if order.get("delivery_partner_id"):
        _sync_partner_availability(order["delivery_partner_id"])
    log_audit(
        "order_delivered",
        "orders",
        order["code"],
        f"Marked {new_status}" + (f" ({payment_method})" if mark_paid else "") + (" · OTP verified" if given_otp else ""),
    )
    updated = query_one("SELECT * FROM orders WHERE id = ?", (order_id,))
    attach_order_items([updated])
    return jsonify(updated)


# ---------------------------------------------------------------------------
# Kitchen Display System (KDS) API
# ---------------------------------------------------------------------------
@app.get("/api/kitchen/state")
@require_auth
def kitchen_state():
    day_start = _parse_local_day_start_utc(0)
    placeholders = ",".join("?" for _ in OPEN_ORDER_STATUSES)
    open_orders = attach_order_items(
        query_all(
            f"SELECT * FROM orders WHERE status IN ({placeholders}) ORDER BY id ASC",
            OPEN_ORDER_STATUSES,
        )
    )
    completed_today = attach_order_items(
        query_all(
            """
            SELECT * FROM orders
            WHERE created >= ? AND status IN ('Ready', 'Served', 'Out for Delivery', 'Delivered', 'Paid', 'Rejected', 'Cancelled')
            ORDER BY COALESCE(ready_at, completed_at, updated_at, created) DESC
            LIMIT 30
            """,
            (day_start,),
        )
    )

    now_dt = datetime.now(timezone.utc)
    active_cooking = [o for o in open_orders if o["status"] in ("New", "Accepted", "Preparing")]
    overdue_count = 0
    for o in active_cooking:
        exp = o.get("expected_ready_at")
        if exp:
            try:
                if datetime.fromisoformat(exp) < now_dt:
                    overdue_count += 1
            except ValueError:
                pass

    # Aggregate All-Day dish batch summary across active cooking orders
    batch = {}
    items_to_cook = 0
    for o in active_cooking:
        ref_label = "DEL" if o.get("order_type") == "delivery" else f"T{o['table_no']}"
        for it in o.get("items", []):
            name = it["item_name"]
            qty = int(it["qty"] or 0)
            items_to_cook += qty
            entry = batch.setdefault(
                name,
                {"name": name, "qty": 0, "tickets": [], "notes": []},
            )
            entry["qty"] += qty
            entry["tickets"].append({"label": ref_label, "qty": qty, "code": o["code"], "status": o["status"]})
            if it.get("item_notes"):
                entry["notes"].append(f"{ref_label}: {it['item_notes']}")

    all_day = sorted(batch.values(), key=lambda x: (-x["qty"], x["name"].lower()))

    prep_row = query_one(
        """
        SELECT AVG(actual_prep_min) AS avg_prep,
               COUNT(CASE WHEN status IN ('Ready', 'Served', 'Out for Delivery', 'Delivered', 'Paid') THEN 1 END) AS completed_cnt
        FROM orders
        WHERE created >= ?
        """,
        (day_start,),
    )
    avg_prep_today = int(round(prep_row["avg_prep"])) if prep_row and prep_row["avg_prep"] is not None else None
    settings = get_settings()

    return jsonify(
        restaurant_name=settings.get("restaurant_name", "Kesari Cafe"),
        currency_symbol=settings.get("currency_symbol", "₹"),
        server_time=now_iso(),
        open_orders=open_orders,
        completed_today=completed_today,
        all_day=all_day,
        stats={
            "new_count": sum(1 for o in open_orders if o["status"] == "New"),
            "accepted_count": sum(1 for o in open_orders if o["status"] == "Accepted"),
            "preparing_count": sum(1 for o in open_orders if o["status"] == "Preparing"),
            "ready_count": sum(1 for o in open_orders if o["status"] == "Ready"),
            "overdue_count": overdue_count,
            "items_to_cook": items_to_cook,
            "avg_prep_today": avg_prep_today,
            "completed_count": int(prep_row["completed_cnt"] or 0) if prep_row else 0,
        },
    )


# ---------------------------------------------------------------------------
# Online Payment Endpoints (UPI QR + Razorpay Checkout)
# ---------------------------------------------------------------------------
@app.get("/api/orders/<code>/payment-options")
def order_payment_options(code):
    norm_code = clean_text(code, 24).upper()
    if not ORDER_CODE_RE.match(norm_code):
        return jsonify(error="Invalid order code format."), 400
    order = query_one("SELECT * FROM orders WHERE code = ?", (norm_code,))
    if not order:
        return jsonify(error="Order not found."), 404
    settings = get_settings()
    upi_id = clean_text(settings.get("upi_id"), 100)
    rest_name = settings.get("restaurant_name", "Kesari Cafe")
    upi_uri = _build_upi_uri(upi_id, rest_name, order["total"], order["code"]) if upi_id else ""
    return jsonify(
        order_code=order["code"],
        order_type=order.get("order_type") or "dine_in",
        status=order["status"],
        total=order["total"],
        currency_symbol=settings.get("currency_symbol", "₹"),
        restaurant_name=rest_name,
        payment_status=order["payment_status"],
        payment_timing=order.get("payment_timing") or "after",
        payment_method=order.get("payment_method") or "",
        payment_ref=order.get("payment_ref") or "",
        payment_gateway=order.get("payment_gateway") or "",
        gateway_payment_id=order.get("gateway_payment_id") or "",
        upi_id=upi_id,
        upi_uri=upi_uri,
        upi_qr_url=f"/api/orders/{order['code']}/upi-qr.svg" if upi_uri else "",
        razorpay_enabled=_razorpay_configured(),
        razorpay_key_id=RAZORPAY_KEY_ID if _razorpay_configured() else "",
    )


@app.get("/api/payments/upi-qr.svg")
def preview_upi_qr_svg():
    """Live exact-amount UPI QR SVG for the customer cart / checkout preview."""
    settings = get_settings()
    upi_id = clean_text(settings.get("upi_id"), 100)
    if not upi_id:
        return jsonify(error="Restaurant UPI ID is not configured in Settings."), 400
    amount = to_float(request.args.get("amount"), 0.0)
    if amount is None or amount < 1 or amount > 1000000:
        return jsonify(error="Amount must be between 1 and 1000000."), 400
    note = clean_text(request.args.get("note"), 40) or "TablePilot Order"
    upi_uri = _build_upi_uri(upi_id, settings.get("restaurant_name", "Kesari Cafe"), amount, note)
    try:
        svg = qr_svg(upi_uri, box_size=6, quiet=4, title=f"UPI Payment QR ({settings.get('currency_symbol', '₹')}{int(round(amount))})")
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return Response(svg, mimetype="image/svg+xml", headers={"Cache-Control": "no-store"})


@app.get("/api/orders/<code>/upi-qr.svg")
def order_upi_qr_svg(code):
    norm_code = clean_text(code, 24).upper()
    if not ORDER_CODE_RE.match(norm_code):
        return jsonify(error="Invalid order code format."), 400
    order = query_one("SELECT * FROM orders WHERE code = ?", (norm_code,))
    if not order:
        return jsonify(error="Order not found."), 404
    if order["status"] in ("Rejected", "Cancelled"):
        return jsonify(error="Order is cancelled or rejected."), 400
    settings = get_settings()
    upi_id = clean_text(settings.get("upi_id"), 100)
    if not upi_id:
        return jsonify(error="Restaurant UPI ID is not configured in Settings."), 400
    upi_uri = _build_upi_uri(upi_id, settings.get("restaurant_name", "Kesari Cafe"), order["total"], order["code"])
    try:
        svg = qr_svg(upi_uri, box_size=6, quiet=4, title=f"UPI Payment QR for {order['code']}")
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return Response(svg, mimetype="image/svg+xml", headers={"Cache-Control": "no-store"})


@app.post("/api/orders/<code>/submit-payment-ref")
def submit_order_payment_ref(code):
    ip_key = f"payref:{client_ip()}"
    if public_limiter.is_limited(ip_key, 20, 300):
        return jsonify(error="Too many payment submissions. Please wait a moment."), 429
    public_limiter.record(ip_key, 300)

    norm_code = clean_text(code, 24).upper()
    if not ORDER_CODE_RE.match(norm_code):
        return jsonify(error="Invalid order code format."), 400
    order = query_one("SELECT * FROM orders WHERE code = ?", (norm_code,))
    if not order:
        return jsonify(error="Order not found."), 404
    if order["status"] in ("Rejected", "Cancelled"):
        return jsonify(error="Cannot submit payment for a cancelled or rejected order."), 400
    if order["payment_status"] == "Paid":
        return jsonify(ok=True, already_paid=True, message="This order is already marked Paid.")

    data = json_body()
    ref = clean_text(data.get("payment_ref"), 64)
    method = clean_text(data.get("payment_method"), 24) or "UPI"
    if method not in PAYMENT_METHODS:
        method = "UPI"
    if len(ref) < 4:
        return jsonify(error="Please enter a valid UPI / transaction reference ID (min 4 characters)."), 400

    execute(
        """
        UPDATE orders
        SET payment_timing = 'before', payment_status = 'Pending',
            payment_method = ?, payment_ref = ?, payment_gateway = 'upi_qr',
            updated_at = ?
        WHERE id = ?
        """,
        (method, ref, now_iso(), order["id"]),
    )
    log_audit(
        "payment_ref_submitted",
        "orders",
        order["code"],
        f"Guest submitted {method} ref={ref}",
        actor={"display_name": order.get("customer_name") or "Guest", "role": "guest"},
    )
    return jsonify(
        ok=True,
        order_code=order["code"],
        payment_status="Pending",
        payment_method=method,
        payment_ref=ref,
        message="Payment reference submitted! Our staff will verify and confirm shortly.",
    )


@app.post("/api/payments/razorpay/create-order")
def razorpay_create_order():
    ip_key = f"rzp:{client_ip()}"
    if public_limiter.is_limited(ip_key, 20, 300):
        return jsonify(error="Too many payment requests. Please wait a moment."), 429
    public_limiter.record(ip_key, 300)

    if not _razorpay_configured():
        return jsonify(
            error="Online card/gateway checkout (Razorpay) is not configured yet. Please pay via UPI QR or configure RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env."
        ), 503

    data = json_body()
    norm_code = clean_text(data.get("order_code"), 24).upper()
    if not ORDER_CODE_RE.match(norm_code):
        return jsonify(error="Invalid order code."), 400
    order = query_one("SELECT * FROM orders WHERE code = ?", (norm_code,))
    if not order:
        return jsonify(error="Order not found."), 404
    if order["status"] in ("Rejected", "Cancelled"):
        return jsonify(error="Order is cancelled or rejected."), 400
    if order["payment_status"] == "Paid":
        return jsonify(error="This order is already paid."), 409

    amount_paise = int(round(order["total"] * 100))
    if amount_paise < 100:
        return jsonify(error="Order amount must be at least ₹1 for online payment."), 400

    try:
        rzp_order = _razorpay_api_request(
            "POST",
            "/v1/orders",
            {
                "amount": amount_paise,
                "currency": "INR",
                "receipt": order["code"],
                "notes": {
                    "tablepilot_order": order["code"],
                    "order_type": order.get("order_type") or "dine_in",
                },
            },
        )
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="ignore")[:300]
        app.logger.warning("Razorpay order creation failed: %s %s", exc.code, err_body)
        return jsonify(error="Could not start online payment with Razorpay. Please try UPI QR."), 502
    except Exception as exc:
        app.logger.warning("Razorpay connection error: %s", exc)
        return jsonify(error="Could not reach Razorpay payment gateway."), 502

    rzp_order_id = rzp_order.get("id", "")
    execute(
        """
        UPDATE orders
        SET payment_timing = 'before', payment_gateway = 'razorpay',
            gateway_order_id = ?, updated_at = ?
        WHERE id = ?
        """,
        (rzp_order_id, now_iso(), order["id"]),
    )
    settings = get_settings()
    return jsonify(
        key_id=RAZORPAY_KEY_ID,
        razorpay_order_id=rzp_order_id,
        amount=amount_paise,
        currency="INR",
        order_code=order["code"],
        restaurant_name=settings.get("restaurant_name", "Kesari Cafe"),
        customer_name=order.get("customer_name") or "",
        customer_phone=order.get("customer_phone") or "",
    )


@app.post("/api/payments/razorpay/verify")
def razorpay_verify_payment():
    data = json_body()
    norm_code = clean_text(data.get("order_code"), 24).upper()
    rzp_order_id = clean_text(data.get("razorpay_order_id"), 80)
    rzp_payment_id = clean_text(data.get("razorpay_payment_id"), 80)
    signature = clean_text(data.get("razorpay_signature"), 200)

    if not ORDER_CODE_RE.match(norm_code) or not (rzp_order_id and rzp_payment_id and signature):
        return jsonify(error="Missing payment verification details."), 400
    if not _razorpay_configured():
        return jsonify(error="Razorpay is not configured on the server."), 503

    order = query_one("SELECT * FROM orders WHERE code = ?", (norm_code,))
    if not order:
        return jsonify(error="Order not found."), 404
    if order.get("gateway_order_id") and order["gateway_order_id"] != rzp_order_id:
        return jsonify(error="Payment order ID mismatch."), 400
    if not _verify_razorpay_signature(rzp_order_id, rzp_payment_id, signature):
        log_audit(
            "payment_verify_failed",
            "orders",
            order["code"],
            f"Invalid Razorpay signature for {rzp_payment_id}",
            actor={"display_name": order.get("customer_name") or "Guest", "role": "guest"},
        )
        return jsonify(error="Payment signature verification failed."), 400

    execute(
        """
        UPDATE orders
        SET payment_status = 'Paid', payment_timing = 'before',
            payment_gateway = 'razorpay', payment_method = 'UPI',
            gateway_order_id = ?, gateway_payment_id = ?, payment_ref = ?,
            updated_at = ?
        WHERE id = ?
        """,
        (rzp_order_id, rzp_payment_id, rzp_payment_id, now_iso(), order["id"]),
    )
    log_audit(
        "order_online_paid",
        "orders",
        order["code"],
        f"Razorpay payment verified ({rzp_payment_id})",
        actor={"display_name": order.get("customer_name") or "Guest", "role": "guest"},
    )
    return jsonify(ok=True, order_code=order["code"], payment_status="Paid", payment_id=rzp_payment_id)


@app.post("/api/payments/razorpay/webhook")
def razorpay_webhook():
    raw_body = request.get_data(cache=True) or b""
    sig = request.headers.get("X-Razorpay-Signature", "")
    if not _verify_razorpay_webhook(raw_body, sig):
        return jsonify(error="Invalid webhook signature."), 401
    try:
        event = json.loads(raw_body.decode("utf-8"))
    except ValueError:
        return jsonify(error="Invalid JSON payload."), 400

    ev_type = event.get("event", "")
    if ev_type in ("payment.captured", "order.paid"):
        pay_entity = (((event.get("payload") or {}).get("payment") or {}).get("entity")) or {}
        rzp_order_id = pay_entity.get("order_id") or ""
        rzp_payment_id = pay_entity.get("id") or ""
        method = str(pay_entity.get("method") or "UPI").upper()
        method_norm = "Card" if method == "CARD" else "UPI" if method == "UPI" else "Other"
        if rzp_order_id:
            order = query_one("SELECT id, code, payment_status FROM orders WHERE gateway_order_id = ?", (rzp_order_id,))
            if order and order["payment_status"] != "Paid":
                execute(
                    """
                    UPDATE orders
                    SET payment_status = 'Paid', payment_timing = 'before',
                        payment_gateway = 'razorpay', payment_method = ?,
                        gateway_payment_id = ?, payment_ref = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (method_norm, rzp_payment_id, rzp_payment_id, now_iso(), order["id"]),
                )
                log_audit(
                    "order_online_paid",
                    "orders",
                    order["code"],
                    f"Razorpay webhook {ev_type} ({rzp_payment_id})",
                    actor={"display_name": "Razorpay", "role": "system"},
                )
    return jsonify(ok=True)


# ---------------------------------------------------------------------------
# Service Requests (Calls)
# ---------------------------------------------------------------------------
@app.get("/api/calls")
@require_auth
def list_calls():
    show_all = request.args.get("status") == "all"
    if show_all:
        rows = query_all("SELECT * FROM calls ORDER BY id DESC LIMIT 100")
    else:
        rows = query_all("SELECT * FROM calls WHERE status IN ('Open', 'Acknowledged') ORDER BY id ASC")
    return jsonify(rows)


@app.patch("/api/calls/<int:call_id>")
@require_roles("admin", "manager", "waiter")
def update_call(call_id):
    row = query_one("SELECT * FROM calls WHERE id = ?", (call_id,))
    if not row:
        return jsonify(error="Service request not found."), 404
    status = clean_text(json_body().get("status"), 24)
    if status not in CALL_STATUSES:
        return jsonify(error="Invalid request status."), 400
    ts = now_iso() if status == "Resolved" else row["resolved_at"]
    by = g.staff["display_name"] if status == "Resolved" else row["resolved_by"]
    execute(
        "UPDATE calls SET status = ?, resolved_at = ?, resolved_by = ? WHERE id = ?",
        (status, ts, by, call_id),
    )
    log_audit("call_status", "calls", str(call_id), f"Table {row['table_no']} {row['kind']} -> {status}")
    return jsonify(ok=True, status=status)


@app.delete("/api/calls/<int:call_id>")
@require_roles("admin", "manager", "waiter")
def resolve_call(call_id):
    row = query_one("SELECT * FROM calls WHERE id = ?", (call_id,))
    if not row:
        return jsonify(error="Service request not found."), 404
    execute(
        "UPDATE calls SET status = 'Resolved', resolved_at = ?, resolved_by = ? WHERE id = ?",
        (now_iso(), g.staff["display_name"], call_id),
    )
    log_audit("call_resolved", "calls", str(call_id), f"Table {row['table_no']} {row['kind']}")
    return jsonify(ok=True)


# ---------------------------------------------------------------------------
# Tables Management & QR Codes
# ---------------------------------------------------------------------------
@app.get("/api/tables")
@require_auth
def list_tables():
    placeholders = ",".join("?" for _ in OPEN_ORDER_STATUSES)
    rows = query_all(
        f"""
        SELECT t.*,
               (SELECT COUNT(*) FROM orders o WHERE o.table_no = t.table_number AND o.status IN ({placeholders})) AS open_orders,
               (SELECT COALESCE(SUM(o.total), 0) FROM orders o WHERE o.table_no = t.table_number AND o.status IN ({placeholders})) AS open_amount,
               (SELECT COUNT(*) FROM calls c WHERE c.table_no = t.table_number AND c.status IN ('Open', 'Acknowledged')) AS open_calls
        FROM restaurant_tables t
        ORDER BY t.table_number
        """,
        (*OPEN_ORDER_STATUSES, *OPEN_ORDER_STATUSES),
    )
    return jsonify(rows)


@app.post("/api/tables")
@require_roles("admin", "manager")
def create_table():
    data = json_body()
    num = to_int(data.get("table_number"))
    if num is None or not (1 <= num <= 500):
        return jsonify(error="Table number must be between 1 and 500."), 400
    if query_one("SELECT id FROM restaurant_tables WHERE table_number = ?", (num,)):
        return jsonify(error=f"Table {num} already exists."), 409

    label = clean_text(data.get("label"), 60) or f"Table {num:02d}"
    zone = clean_text(data.get("zone"), 40) or "Main Hall"
    capacity = to_int(data.get("capacity"), 4)
    if capacity is None or not (1 <= capacity <= 50):
        return jsonify(error="Capacity must be between 1 and 50."), 400
    status = clean_text(data.get("status"), 24) or "Available"
    if status not in TABLE_STATUSES:
        status = "Available"

    cur = execute(
        """
        INSERT INTO restaurant_tables(table_number, label, zone, capacity, status, qr_token, is_active, created_at)
        VALUES(?,?,?,?,?,?,1,?)
        """,
        (num, label, zone, capacity, status, secrets.token_urlsafe(12), now_iso()),
    )
    log_audit("table_create", "restaurant_tables", str(num), f"{label} ({zone}, {capacity} seats)")
    return jsonify(query_one("SELECT * FROM restaurant_tables WHERE id = ?", (cur.lastrowid,))), 201


@app.patch("/api/tables/<int:table_id>")
@require_roles("admin", "manager", "waiter")
def update_table(table_id):
    tbl = query_one("SELECT * FROM restaurant_tables WHERE id = ?", (table_id,))
    if not tbl:
        return jsonify(error="Table not found."), 404
    data = json_body()
    role = g.staff["role"]

    status = clean_text(data.get("status"), 24) or tbl["status"]
    if status not in TABLE_STATUSES:
        return jsonify(error="Invalid table status."), 400

    if role == "waiter":
        # Waiters can update operational status only
        execute("UPDATE restaurant_tables SET status = ? WHERE id = ?", (status, table_id))
        log_audit("table_status", "restaurant_tables", str(tbl["table_number"]), f"{tbl['status']} -> {status}")
        return jsonify(query_one("SELECT * FROM restaurant_tables WHERE id = ?", (table_id,)))

    label = clean_text(data.get("label"), 60) if "label" in data else tbl["label"]
    zone = clean_text(data.get("zone"), 40) if "zone" in data else tbl["zone"]
    capacity = to_int(data.get("capacity"), tbl["capacity"]) if "capacity" in data else tbl["capacity"]
    if capacity is None or not (1 <= capacity <= 50):
        return jsonify(error="Capacity must be between 1 and 50."), 400
    is_active = int(bool(data["is_active"])) if "is_active" in data else tbl["is_active"]

    execute(
        "UPDATE restaurant_tables SET label=?, zone=?, capacity=?, status=?, is_active=? WHERE id=?",
        (label or f"Table {tbl['table_number']:02d}", zone or "Main Hall", capacity, status, is_active, table_id),
    )
    log_audit("table_update", "restaurant_tables", str(tbl["table_number"]), f"status={status}, zone={zone}, cap={capacity}")
    return jsonify(query_one("SELECT * FROM restaurant_tables WHERE id = ?", (table_id,)))


@app.delete("/api/tables/<int:table_id>")
@require_roles("admin", "manager")
def delete_table(table_id):
    tbl = query_one("SELECT * FROM restaurant_tables WHERE id = ?", (table_id,))
    if not tbl:
        return jsonify(error="Table not found."), 404
    placeholders = ",".join("?" for _ in OPEN_ORDER_STATUSES)
    open_cnt = query_one(
        f"SELECT COUNT(*) AS cnt FROM orders WHERE table_no = ? AND status IN ({placeholders})",
        (tbl["table_number"], *OPEN_ORDER_STATUSES),
    )["cnt"]
    if open_cnt > 0:
        return jsonify(error="Cannot delete a table with open orders."), 409
    execute("DELETE FROM restaurant_tables WHERE id = ?", (table_id,))
    log_audit("table_delete", "restaurant_tables", str(tbl["table_number"]), tbl["label"])
    return jsonify(ok=True)


@app.post("/api/tables/<int:table_id>/rotate-qr")
@require_roles("admin", "manager")
def rotate_table_qr(table_id):
    tbl = query_one("SELECT * FROM restaurant_tables WHERE id = ?", (table_id,))
    if not tbl:
        return jsonify(error="Table not found."), 404
    new_token = secrets.token_urlsafe(12)
    execute("UPDATE restaurant_tables SET qr_token = ? WHERE id = ?", (new_token, table_id))
    log_audit("table_rotate_qr", "restaurant_tables", str(tbl["table_number"]), "Rotated QR token")
    return jsonify(ok=True, qr_token=new_token)


@app.get("/api/tables/<int:table_id>/qr.svg")
@require_roles("admin", "manager", "waiter")
def table_qr_svg(table_id):
    tbl = query_one("SELECT * FROM restaurant_tables WHERE id = ?", (table_id,))
    if not tbl:
        return jsonify(error="Table not found."), 404
    base_url = clean_text(request.args.get("base"), 200).rstrip("/") or request.host_url.rstrip("/")
    include_token = request.args.get("secure") in ("1", "true")
    params = {"table": tbl["table_number"]}
    if include_token:
        params["t"] = tbl["qr_token"]
    target_url = f"{base_url}/menu.html?{urlencode(params)}"
    try:
        svg = qr_svg(target_url, box_size=7, quiet=4, title=f"QR Code for Table {tbl['table_number']}")
    except ValueError as exc:
        return jsonify(error=str(exc)), 400
    return Response(svg, mimetype="image/svg+xml", headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------------------
# Categories & Menu Management
# ---------------------------------------------------------------------------
@app.get("/api/categories/manage")
@require_roles("admin", "manager")
def manage_categories():
    rows = query_all(
        """
        SELECT c.*, COUNT(m.id) AS item_count
        FROM categories c
        LEFT JOIN menu_items m ON m.category_id = c.id
        GROUP BY c.id
        ORDER BY c.sort_order, c.name
        """
    )
    return jsonify(rows)


@app.post("/api/categories")
@require_roles("admin", "manager")
def create_category():
    data = json_body()
    name = clean_text(data.get("name"), 60)
    if len(name) < 2:
        return jsonify(error="Category name must be at least 2 characters."), 400
    if query_one("SELECT id FROM categories WHERE lower(name) = lower(?)", (name,)):
        return jsonify(error="A category with that name already exists."), 409
    desc = clean_text(data.get("description"), 160)
    icon = clean_text(data.get("icon"), 8) or "🍽️"
    sort_order = to_int(data.get("sort_order"), 50) or 50
    is_active = int(bool(data.get("is_active", True)))
    cur = execute(
        "INSERT INTO categories(name, description, icon, sort_order, is_active, created_at) VALUES(?,?,?,?,?,?)",
        (name, desc, icon, sort_order, is_active, now_iso()),
    )
    log_audit("category_create", "categories", str(cur.lastrowid), name)
    return jsonify(query_one("SELECT * FROM categories WHERE id = ?", (cur.lastrowid,))), 201


@app.patch("/api/categories/<int:cat_id>")
@require_roles("admin", "manager")
def update_category(cat_id):
    cat = query_one("SELECT * FROM categories WHERE id = ?", (cat_id,))
    if not cat:
        return jsonify(error="Category not found."), 404
    data = json_body()
    name = clean_text(data.get("name"), 60) if "name" in data else cat["name"]
    if len(name) < 2:
        return jsonify(error="Category name must be at least 2 characters."), 400
    conflict = query_one("SELECT id FROM categories WHERE lower(name) = lower(?) AND id != ?", (name, cat_id))
    if conflict:
        return jsonify(error="Another category already uses this name."), 409
    desc = clean_text(data.get("description"), 160) if "description" in data else cat["description"]
    icon = clean_text(data.get("icon"), 8) if "icon" in data else cat["icon"]
    sort_order = to_int(data.get("sort_order"), cat["sort_order"]) if "sort_order" in data else cat["sort_order"]
    is_active = int(bool(data["is_active"])) if "is_active" in data else cat["is_active"]

    conn = get_db()
    conn.execute(
        "UPDATE categories SET name=?, description=?, icon=?, sort_order=?, is_active=? WHERE id=?",
        (name, desc, icon or "🍽️", sort_order if sort_order is not None else 0, is_active, cat_id),
    )
    if name != cat["name"]:
        conn.execute("UPDATE menu_items SET category = ? WHERE category_id = ?", (name, cat_id))
    conn.commit()
    log_audit("category_update", "categories", str(cat_id), name)
    return jsonify(query_one("SELECT * FROM categories WHERE id = ?", (cat_id,)))


@app.delete("/api/categories/<int:cat_id>")
@require_roles("admin", "manager")
def delete_category(cat_id):
    cat = query_one("SELECT * FROM categories WHERE id = ?", (cat_id,))
    if not cat:
        return jsonify(error="Category not found."), 404
    used = query_one("SELECT COUNT(*) AS cnt FROM menu_items WHERE category_id = ?", (cat_id,))["cnt"]
    if used > 0:
        return jsonify(error=f"Cannot delete category with {used} menu item(s). Move or delete those dishes first."), 409
    execute("DELETE FROM categories WHERE id = ?", (cat_id,))
    log_audit("category_delete", "categories", str(cat_id), cat["name"])
    return jsonify(ok=True)


@app.get("/api/menu/manage")
@require_auth
def manage_menu():
    rows = query_all(
        """
        SELECT m.*, c.is_active AS category_active
        FROM menu_items m
        LEFT JOIN categories c ON c.id = m.category_id
        ORDER BY COALESCE(c.sort_order, 999), m.sort_order, m.id
        """
    )
    return jsonify(rows)


@app.post("/api/menu")
@require_roles("admin", "manager")
def create_menu_item():
    data = json_body()
    name = clean_text(data.get("name"), 80)
    if len(name) < 2:
        return jsonify(error="Dish name must be at least 2 characters."), 400
    price = to_int(data.get("price"))
    if price is None or not (0 <= price <= 100000):
        return jsonify(error="Price must be a valid non-negative integer."), 400

    cat_id = to_int(data.get("category_id"))
    cat_row = None
    if cat_id:
        cat_row = query_one("SELECT * FROM categories WHERE id = ?", (cat_id,))
    if not cat_row:
        cat_name = clean_text(data.get("category"), 60)
        if cat_name:
            cat_row = query_one("SELECT * FROM categories WHERE lower(name) = lower(?)", (cat_name,))
    if not cat_row:
        return jsonify(error="Please select a valid category."), 400

    spicy = max(0, min(2, to_int(data.get("spicy"), 0) or 0))
    prep_time = max(1, min(180, to_int(data.get("prep_time_min"), 15) or 15))
    calories = to_int(data.get("calories"))
    if calories is not None and not (0 <= calories <= 10000):
        calories = None
    sort_order = to_int(data.get("sort_order"), 0) or 0

    cur = execute(
        """
        INSERT INTO menu_items(
            category_id, category, name, description, price, icon, image_url,
            spicy, is_veg, is_vegan, is_gluten_free, is_featured, allergens,
            prep_time_min, calories, sort_order, available, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """,
        (
            cat_row["id"],
            cat_row["name"],
            name,
            clean_text(data.get("description"), 280),
            price,
            clean_text(data.get("icon"), 8) or "🍽️",
            _safe_image_url(data.get("image_url")),
            spicy,
            int(bool(data.get("is_veg", True))),
            int(bool(data.get("is_vegan", False))),
            int(bool(data.get("is_gluten_free", False))),
            int(bool(data.get("is_featured", False))),
            clean_text(data.get("allergens"), 160),
            prep_time,
            calories,
            sort_order,
            int(bool(data.get("available", True))),
            now_iso(),
        ),
    )
    log_audit("menu_create", "menu_items", str(cur.lastrowid), f"{name} (₹{price})")
    return jsonify(query_one("SELECT * FROM menu_items WHERE id = ?", (cur.lastrowid,))), 201


@app.patch("/api/menu/<int:item_id>")
@require_roles("admin", "manager", "kitchen")
def update_menu_item(item_id):
    item = query_one("SELECT * FROM menu_items WHERE id = ?", (item_id,))
    if not item:
        return jsonify(error="Menu item not found."), 404
    data = json_body()

    # Kitchen role can only toggle availability
    if g.staff["role"] == "kitchen":
        if "available" not in data:
            return jsonify(error="Kitchen role can only update dish availability."), 403
        avail = int(bool(data["available"]))
        execute("UPDATE menu_items SET available = ?, updated_at = ? WHERE id = ?", (avail, now_iso(), item_id))
        log_audit("menu_availability", "menu_items", str(item_id), f"{item['name']} -> {'Available' if avail else 'Sold out'}")
        return jsonify(ok=True, available=avail)

    name = clean_text(data.get("name"), 80) if "name" in data else item["name"]
    if len(name) < 2:
        return jsonify(error="Dish name must be at least 2 characters."), 400
    price = to_int(data.get("price"), item["price"]) if "price" in data else item["price"]
    if price is None or not (0 <= price <= 100000):
        return jsonify(error="Price must be a valid non-negative integer."), 400

    cat_id = item["category_id"]
    cat_name = item["category"]
    if "category_id" in data:
        cat_row = query_one("SELECT id, name FROM categories WHERE id = ?", (to_int(data.get("category_id")),))
        if not cat_row:
            return jsonify(error="Invalid category."), 400
        cat_id, cat_name = cat_row["id"], cat_row["name"]
    elif "category" in data:
        cat_row = query_one("SELECT id, name FROM categories WHERE lower(name) = lower(?)", (clean_text(data.get("category"), 60),))
        if not cat_row:
            return jsonify(error="Invalid category."), 400
        cat_id, cat_name = cat_row["id"], cat_row["name"]

    spicy = max(0, min(2, to_int(data.get("spicy"), item["spicy"]) or 0)) if "spicy" in data else item["spicy"]
    prep_time = max(1, min(180, to_int(data.get("prep_time_min"), item["prep_time_min"]) or 15)) if "prep_time_min" in data else item["prep_time_min"]
    calories = to_int(data.get("calories")) if "calories" in data else item["calories"]
    if calories is not None and not (0 <= calories <= 10000):
        calories = None

    execute(
        """
        UPDATE menu_items SET
            category_id=?, category=?, name=?, description=?, price=?, icon=?, image_url=?,
            spicy=?, is_veg=?, is_vegan=?, is_gluten_free=?, is_featured=?, allergens=?,
            prep_time_min=?, calories=?, sort_order=?, available=?, updated_at=?
        WHERE id=?
        """,
        (
            cat_id,
            cat_name,
            name,
            clean_text(data.get("description"), 280) if "description" in data else item["description"],
            price,
            (clean_text(data.get("icon"), 8) or "🍽️") if "icon" in data else item["icon"],
            _safe_image_url(data.get("image_url")) if "image_url" in data else item["image_url"],
            spicy,
            int(bool(data["is_veg"])) if "is_veg" in data else item["is_veg"],
            int(bool(data["is_vegan"])) if "is_vegan" in data else item["is_vegan"],
            int(bool(data["is_gluten_free"])) if "is_gluten_free" in data else item["is_gluten_free"],
            int(bool(data["is_featured"])) if "is_featured" in data else item["is_featured"],
            clean_text(data.get("allergens"), 160) if "allergens" in data else item["allergens"],
            prep_time,
            calories,
            (to_int(data.get("sort_order"), item["sort_order"]) or 0) if "sort_order" in data else item["sort_order"],
            int(bool(data["available"])) if "available" in data else item["available"],
            now_iso(),
            item_id,
        ),
    )
    log_audit("menu_update", "menu_items", str(item_id), name)
    return jsonify(ok=True, item=query_one("SELECT * FROM menu_items WHERE id = ?", (item_id,)))


@app.delete("/api/menu/<int:item_id>")
@require_roles("admin", "manager")
def delete_menu_item(item_id):
    item = query_one("SELECT * FROM menu_items WHERE id = ?", (item_id,))
    if not item:
        return jsonify(error="Menu item not found."), 404
    execute("DELETE FROM menu_items WHERE id = ?", (item_id,))
    log_audit("menu_delete", "menu_items", str(item_id), item["name"])
    return jsonify(ok=True)


@app.post("/api/uploads/menu-image")
@require_roles("admin", "manager")
def upload_menu_image():
    file = request.files.get("image")
    if not file or not file.filename:
        return jsonify(error="Please choose an image file."), 400
    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in ALLOWED_IMAGE_EXTENSIONS:
        return jsonify(error="Only PNG, JPG, JPEG, and WEBP images are allowed."), 400

    raw = file.read(MAX_IMAGE_BYTES + 1)
    if len(raw) > MAX_IMAGE_BYTES:
        return jsonify(error="Image must be 3 MB or smaller."), 400
    if not raw:
        return jsonify(error="Uploaded file is empty."), 400

    os.makedirs(UPLOAD_DIR, exist_ok=True)
    # Re-encode with Pillow to validate image integrity, resize, and strip EXIF metadata
    try:
        from PIL import Image, ImageOps

        img = Image.open(io.BytesIO(raw))
        img = ImageOps.exif_transpose(img)
        if img.mode in ("RGBA", "P", "LA"):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            rgba = img.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[3])
            img = bg
        else:
            img = img.convert("RGB")
        img.thumbnail((1200, 900))
        filename = f"dish-{uuid4().hex[:16]}.jpg"
        out_path = os.path.join(UPLOAD_DIR, filename)
        img.save(out_path, format="JPEG", quality=86, optimize=True)
    except Exception:
        return jsonify(error="Invalid or corrupted image file."), 400

    url = f"/uploads/{filename}"
    log_audit("image_upload", "uploads", filename, "Uploaded menu dish photo")
    return jsonify(image_url=url), 201


# ---------------------------------------------------------------------------
# Enquiries Management
# ---------------------------------------------------------------------------
@app.get("/api/enquiries")
@require_roles("admin", "manager")
def list_enquiries():
    status = clean_text(request.args.get("status"), 24)
    if status and status in ENQUIRY_STATUSES:
        rows = query_all("SELECT * FROM enquiries WHERE status = ? ORDER BY id DESC", (status,))
    else:
        rows = query_all("SELECT * FROM enquiries ORDER BY id DESC")
    return jsonify(rows)


@app.patch("/api/enquiries/<int:enq_id>")
@require_roles("admin", "manager")
def update_enquiry(enq_id):
    row = query_one("SELECT * FROM enquiries WHERE id = ?", (enq_id,))
    if not row:
        return jsonify(error="Enquiry not found."), 404
    data = json_body()
    status = clean_text(data.get("status"), 24) or row["status"]
    if status not in ENQUIRY_STATUSES:
        return jsonify(error="Invalid enquiry status."), 400
    notes = clean_text(data.get("staff_notes"), 500) if "staff_notes" in data else row["staff_notes"]
    execute(
        "UPDATE enquiries SET status = ?, staff_notes = ?, updated_at = ? WHERE id = ?",
        (status, notes, now_iso(), enq_id),
    )
    log_audit("enquiry_update", "enquiries", str(enq_id), f"{row['name']} -> {status}")
    return jsonify(query_one("SELECT * FROM enquiries WHERE id = ?", (enq_id,)))


@app.delete("/api/enquiries/<int:enq_id>")
@require_roles("admin", "manager")
def delete_enquiry(enq_id):
    cur = execute("DELETE FROM enquiries WHERE id = ?", (enq_id,))
    if not cur.rowcount:
        return jsonify(error="Enquiry not found."), 404
    log_audit("enquiry_delete", "enquiries", str(enq_id), "Deleted enquiry")
    return jsonify(ok=True)


# ---------------------------------------------------------------------------
# Summary & Analytics
# ---------------------------------------------------------------------------
@app.get("/api/admin/summary")
@require_auth
def admin_summary():
    day_start = _parse_local_day_start_utc(0)
    placeholders = ",".join("?" for _ in OPEN_ORDER_STATUSES)
    stats = query_one(
        f"""
        SELECT
            COUNT(*) AS orders,
            COALESCE(SUM(CASE WHEN status = 'Paid' THEN total ELSE 0 END), 0) AS sales,
            COALESCE(SUM(CASE WHEN status IN ({placeholders}) THEN 1 ELSE 0 END), 0) AS open,
            COALESCE(SUM(CASE WHEN status = 'Paid' THEN 1 ELSE 0 END), 0) AS paid_count,
            COALESCE(SUM(CASE WHEN status IN ('Rejected', 'Cancelled') THEN 1 ELSE 0 END), 0) AS cancelled_count
        FROM orders
        WHERE created >= ?
        """,
        (*OPEN_ORDER_STATUSES, day_start),
    )
    open_calls = query_one("SELECT COUNT(*) AS cnt FROM calls WHERE status IN ('Open', 'Acknowledged')")["cnt"]
    open_delivery = query_one(
        f"SELECT COUNT(*) AS cnt FROM orders WHERE order_type = 'delivery' AND status IN ({placeholders})",
        OPEN_ORDER_STATUSES,
    )["cnt"]
    dispatch_queue = query_one(
        "SELECT COUNT(*) AS cnt FROM orders WHERE order_type = 'delivery' AND status IN ('Ready', 'Out for Delivery')"
    )["cnt"]
    new_enquiries = query_one("SELECT COUNT(*) AS cnt FROM enquiries WHERE status = 'New'")["cnt"]
    sold_out = query_one("SELECT COUNT(*) AS cnt FROM menu_items WHERE available = 0")["cnt"]
    occupied_tables = query_one("SELECT COUNT(*) AS cnt FROM restaurant_tables WHERE status = 'Occupied' AND is_active = 1")["cnt"]
    total_tables = query_one("SELECT COUNT(*) AS cnt FROM restaurant_tables WHERE is_active = 1 AND status != 'Disabled'")["cnt"]
    avg_order = int(round(stats["sales"] / stats["paid_count"])) if stats["paid_count"] else 0
    gps_cfg = get_gps_config(get_settings())
    gps_blocked_today = query_one(
        "SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'gps_guard_blocked' AND created_at >= ?",
        (day_start,),
    )["cnt"]

    return jsonify(
        **stats,
        avg_order=avg_order,
        open_calls=open_calls,
        open_delivery=open_delivery,
        dispatch_queue=dispatch_queue,
        new_enquiries=new_enquiries,
        sold_out=sold_out,
        occupied_tables=occupied_tables,
        total_tables=total_tables,
        gps_guard_enabled=gps_cfg["enabled"],
        gps_guard_configured=gps_cfg["configured"],
        gps_blocked_today=gps_blocked_today,
    )


@app.get("/api/admin/analytics")
@require_roles("admin", "manager")
def admin_analytics():
    days = to_int(request.args.get("days"), 7) or 7
    if days not in (7, 14, 30, 90):
        days = 7
    start_iso = _parse_local_day_start_utc(days - 1)

    overview = query_one(
        """
        SELECT
            COUNT(*) AS total_orders,
            COALESCE(SUM(CASE WHEN status = 'Paid' THEN 1 ELSE 0 END), 0) AS paid_orders,
            COALESCE(SUM(CASE WHEN status IN ('Rejected', 'Cancelled') THEN 1 ELSE 0 END), 0) AS cancelled_orders,
            COALESCE(SUM(CASE WHEN status = 'Paid' THEN total ELSE 0 END), 0) AS revenue,
            COALESCE(SUM(CASE WHEN status = 'Paid' THEN tax_amount ELSE 0 END), 0) AS tax_collected,
            AVG(CASE WHEN actual_prep_min IS NOT NULL THEN actual_prep_min END) AS avg_prep_min
        FROM orders
        WHERE created >= ?
        """,
        (start_iso,),
    )
    overview["avg_order_value"] = int(round(overview["revenue"] / overview["paid_orders"])) if overview["paid_orders"] else 0
    overview["avg_prep_min"] = int(round(overview["avg_prep_min"])) if overview.get("avg_prep_min") is not None else None

    # Daily revenue series
    daily_rows = query_all(
        """
        SELECT substr(created, 1, 10) AS day,
               COUNT(*) AS orders,
               COALESCE(SUM(CASE WHEN status = 'Paid' THEN total ELSE 0 END), 0) AS revenue
        FROM orders
        WHERE created >= ?
        GROUP BY substr(created, 1, 10)
        ORDER BY day ASC
        """,
        (start_iso,),
    )
    daily_map = {r["day"]: r for r in daily_rows}
    today_utc = datetime.now(timezone.utc).date()
    daily = []
    for i in range(days - 1, -1, -1):
        d = (today_utc - timedelta(days=i)).isoformat()
        row = daily_map.get(d, {"day": d, "orders": 0, "revenue": 0})
        daily.append(row)

    status_breakdown = query_all(
        """
        SELECT status, COUNT(*) AS count
        FROM orders
        WHERE created >= ?
        GROUP BY status
        ORDER BY count DESC
        """,
        (start_iso,),
    )

    top_dishes = query_all(
        """
        SELECT oi.item_name AS name,
               SUM(oi.qty) AS qty,
               SUM(oi.qty * oi.price) AS revenue
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        WHERE o.created >= ? AND o.status NOT IN ('Rejected', 'Cancelled')
        GROUP BY oi.item_name
        ORDER BY qty DESC, revenue DESC
        LIMIT 8
        """,
        (start_iso,),
    )

    category_revenue = query_all(
        """
        SELECT COALESCE(m.category, 'Other') AS category,
               SUM(oi.qty) AS qty,
               SUM(oi.qty * oi.price) AS revenue
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        LEFT JOIN menu_items m ON m.id = oi.menu_item_id
        WHERE o.created >= ? AND o.status NOT IN ('Rejected', 'Cancelled')
        GROUP BY COALESCE(m.category, 'Other')
        ORDER BY revenue DESC
        """,
        (start_iso,),
    )

    payment_breakdown = query_all(
        """
        SELECT COALESCE(NULLIF(payment_method, ''), 'Unspecified') AS method,
               COUNT(*) AS count,
               COALESCE(SUM(total), 0) AS revenue
        FROM orders
        WHERE created >= ? AND status = 'Paid'
        GROUP BY method
        ORDER BY revenue DESC
        """,
        (start_iso,),
    )

    peak_hours = query_all(
        """
        SELECT substr(created, 12, 2) AS hour,
               COUNT(*) AS orders
        FROM orders
        WHERE created >= ?
        GROUP BY hour
        ORDER BY hour ASC
        """,
        (start_iso,),
    )

    order_type_breakdown = query_all(
        """
        SELECT COALESCE(NULLIF(order_type, ''), 'dine_in') AS order_type,
               COUNT(*) AS count,
               COALESCE(SUM(CASE WHEN status = 'Paid' THEN total ELSE 0 END), 0) AS revenue
        FROM orders
        WHERE created >= ?
        GROUP BY order_type
        ORDER BY count DESC
        """,
        (start_iso,),
    )

    return jsonify(
        days=days,
        overview=overview,
        daily=daily,
        status_breakdown=status_breakdown,
        top_dishes=top_dishes,
        category_revenue=category_revenue,
        payment_breakdown=payment_breakdown,
        order_type_breakdown=order_type_breakdown,
        peak_hours=peak_hours,
    )


# ---------------------------------------------------------------------------
# Restaurant Settings
# ---------------------------------------------------------------------------
@app.get("/api/admin/settings")
@require_roles("admin", "manager")
def admin_get_settings():
    return jsonify(get_settings())


@app.patch("/api/admin/settings")
@require_roles("admin", "manager")
def admin_update_settings():
    data = json_body()
    ts = now_iso()
    allowed = set(DEFAULT_SETTINGS.keys())
    changed = []
    conn = get_db()
    for key, raw_val in data.items():
        if key not in allowed:
            continue
        if key == "gst_rate":
            v = max(0.0, min(28.0, to_float(raw_val, 5.0) or 0.0))
            val = f"{v:g}"
        elif key == "service_charge_rate":
            v = max(0.0, min(25.0, to_float(raw_val, 0.0) or 0.0))
            val = f"{v:g}"
        elif key in (
            "accepting_orders",
            "show_marketing_home",
            "require_admin_otp",
            "delivery_enabled",
            "require_delivery_otp",
            "allow_pay_before",
            "allow_pay_after",
            "gps_guard_enabled",
            "gps_guard_require_dine_in",
            "gps_guard_require_delivery",
        ):
            val = "1" if str(raw_val).lower() in ("1", "true", "yes") else "0"
        elif key in ("delivery_fee", "free_delivery_above", "delivery_min_order"):
            v = max(0, min(100000, to_int(raw_val, 0) or 0))
            val = str(v)
        elif key == "delivery_eta_min":
            v = max(10, min(180, to_int(raw_val, 35) or 35))
            val = str(v)
        elif key == "delivery_max_km":
            v = max(0.5, min(50.0, to_float(raw_val, 5.0) or 5.0))
            val = f"{v:g}"
        elif key == "gps_radius_m":
            v = max(25.0, min(2000.0, to_float(raw_val, 100.0) or 100.0))
            val = f"{v:g}"
        elif key == "gps_max_accuracy_m":
            v = max(20.0, min(5000.0, to_float(raw_val, 200.0) or 200.0))
            val = f"{v:g}"
        elif key == "restaurant_lat":
            s = clean_text(raw_val, 32)
            if s:
                fv = to_float(s)
                if fv is None or not (-90.0 <= fv <= 90.0):
                    return jsonify(error="Restaurant latitude must be between -90 and 90."), 400
                val = f"{fv:.6f}"
            else:
                val = ""
        elif key == "restaurant_lng":
            s = clean_text(raw_val, 32)
            if s:
                fv = to_float(s)
                if fv is None or not (-180.0 <= fv <= 180.0):
                    return jsonify(error="Restaurant longitude must be between -180 and 180."), 400
                val = f"{fv:.6f}"
            else:
                val = ""
        elif key == "order_prefix":
            val = re.sub(r"[^A-Z0-9]", "", str(raw_val).upper())[:4] or "TP"
        elif key == "currency_symbol":
            val = clean_text(raw_val, 6) or "₹"
        elif key == "email":
            val = clean_text(raw_val, 120)
            if val and not EMAIL_RE.match(val):
                return jsonify(error="Please enter a valid contact email."), 400
        else:
            val = clean_text(raw_val, 240)
        conn.execute(
            """
            INSERT INTO settings(key, value, updated_at) VALUES(?,?,?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
            """,
            (key, val, ts),
        )
        changed.append(key)
    if "allow_pay_before" in data or "allow_pay_after" in data:
        cur_settings = get_settings()
        next_before = (
            "1" if str(data.get("allow_pay_before", cur_settings.get("allow_pay_before", "1"))).lower() in ("1", "true", "yes") else "0"
        )
        next_after = (
            "1" if str(data.get("allow_pay_after", cur_settings.get("allow_pay_after", "1"))).lower() in ("1", "true", "yes") else "0"
        )
        if next_before == "0" and next_after == "0":
            conn.rollback()
            return jsonify(error="At least one payment option (Pay Before or Pay After) must stay enabled."), 400
    conn.commit()
    if changed:
        log_audit("settings_update", "settings", "", ", ".join(changed))
    return jsonify(get_settings())


# ---------------------------------------------------------------------------
# Staff Management & Audit Logs
# ---------------------------------------------------------------------------
@app.get("/api/admin/staff")
@require_roles("admin", "manager")
def list_staff():
    rows = query_all(
        """
        SELECT id, username, full_name, role, email, phone, is_active, last_login_at, created_at,
               CASE WHEN pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin
        FROM staff_users
        ORDER BY role, full_name
        """
    )
    return jsonify(rows)


@app.post("/api/admin/staff")
@require_roles("admin")
def create_staff():
    data = json_body()
    username = clean_text(data.get("username"), 32)
    full_name = clean_text(data.get("full_name"), 80)
    role = clean_text(data.get("role"), 24).lower()
    email = clean_text(data.get("email"), 120)
    phone = clean_text(data.get("phone"), 30)
    password = str(data.get("password") or "")
    pin = clean_text(data.get("pin"), 12)

    if not USERNAME_RE.match(username):
        return jsonify(error="Username must be 3-32 characters (letters, numbers, ., _, -)."), 400
    if len(full_name) < 2:
        return jsonify(error="Full name is required."), 400
    if role not in STAFF_ROLES:
        return jsonify(error="Invalid role selected."), 400
    if email and not EMAIL_RE.match(email):
        return jsonify(error="Please enter a valid email address."), 400
    if phone and not PHONE_RE.match(phone):
        return jsonify(error="Please enter a valid phone number."), 400
    if len(password) < 8:
        return jsonify(error="Password must be at least 8 characters long."), 400
    if pin and (not pin.isdigit() or not (4 <= len(pin) <= 10)):
        return jsonify(error="Optional kiosk PIN must be 4-10 digits."), 400
    if query_one("SELECT id FROM staff_users WHERE lower(username) = lower(?)", (username,)):
        return jsonify(error="Username is already taken."), 409

    cur = execute(
        """
        INSERT INTO staff_users(username, full_name, role, email, phone, password_hash, pin_hash, is_active, created_at)
        VALUES(?,?,?,?,?,?,?,?,?)
        """,
        (
            username,
            full_name,
            role,
            email,
            phone,
            generate_password_hash(password, method="scrypt"),
            generate_password_hash(pin, method="scrypt") if pin else None,
            1,
            now_iso(),
        ),
    )
    log_audit("staff_create", "staff_users", str(cur.lastrowid), f"{username} ({role})")
    return jsonify(
        query_one(
            "SELECT id, username, full_name, role, email, phone, is_active, last_login_at, created_at FROM staff_users WHERE id = ?",
            (cur.lastrowid,),
        )
    ), 201


@app.patch("/api/admin/staff/<int:user_id>")
@require_roles("admin")
def update_staff(user_id):
    user = query_one("SELECT * FROM staff_users WHERE id = ?", (user_id,))
    if not user:
        return jsonify(error="Staff member not found."), 404
    data = json_body()
    full_name = clean_text(data.get("full_name"), 80) if "full_name" in data else user["full_name"]
    role = clean_text(data.get("role"), 24).lower() if "role" in data else user["role"]
    email = clean_text(data.get("email"), 120) if "email" in data else user.get("email", "")
    phone = clean_text(data.get("phone"), 30) if "phone" in data else user.get("phone", "")
    is_active = int(bool(data["is_active"])) if "is_active" in data else user["is_active"]

    if role not in STAFF_ROLES:
        return jsonify(error="Invalid role."), 400
    if email and not EMAIL_RE.match(email):
        return jsonify(error="Please enter a valid email address."), 400
    if phone and not PHONE_RE.match(phone):
        return jsonify(error="Please enter a valid phone number."), 400
    if user["role"] == "admin" and (role != "admin" or not is_active):
        active_admins = query_one(
            "SELECT COUNT(*) AS cnt FROM staff_users WHERE role = 'admin' AND is_active = 1 AND id != ?",
            (user_id,),
        )["cnt"]
        if active_admins == 0:
            return jsonify(error="At least one active admin account must remain."), 400
    if g.staff["id"] == user_id and not is_active:
        return jsonify(error="You cannot disable your own account."), 400

    pw_hash = user["password_hash"]
    new_pw = str(data.get("password") or "")
    if new_pw:
        if len(new_pw) < 8:
            return jsonify(error="New password must be at least 8 characters."), 400
        pw_hash = generate_password_hash(new_pw, method="scrypt")

    pin_hash = user["pin_hash"]
    if "pin" in data:
        pin = clean_text(data.get("pin"), 12)
        if pin == "":
            pin_hash = None
        elif pin.isdigit() and 4 <= len(pin) <= 10:
            pin_hash = generate_password_hash(pin, method="scrypt")
        else:
            return jsonify(error="PIN must be 4-10 digits or empty to clear."), 400

    execute(
        "UPDATE staff_users SET full_name=?, role=?, email=?, phone=?, is_active=?, password_hash=?, pin_hash=? WHERE id=?",
        (full_name or user["full_name"], role, email, phone, is_active, pw_hash, pin_hash, user_id),
    )
    if not is_active:
        execute("DELETE FROM staff_sessions WHERE user_id = ?", (user_id,))
    log_audit("staff_update", "staff_users", str(user_id), f"{user['username']} (role={role}, active={is_active})")
    return jsonify(
        query_one(
            "SELECT id, username, full_name, role, email, phone, is_active, last_login_at, created_at FROM staff_users WHERE id = ?",
            (user_id,),
        )
    )


@app.delete("/api/admin/staff/<int:user_id>")
@require_roles("admin")
def delete_staff(user_id):
    user = query_one("SELECT * FROM staff_users WHERE id = ?", (user_id,))
    if not user:
        return jsonify(error="Staff member not found."), 404
    if g.staff["id"] == user_id:
        return jsonify(error="You cannot delete your own account."), 400
    if user["role"] == "admin":
        active_admins = query_one(
            "SELECT COUNT(*) AS cnt FROM staff_users WHERE role = 'admin' AND is_active = 1 AND id != ?",
            (user_id,),
        )["cnt"]
        if active_admins == 0:
            return jsonify(error="Cannot delete the last active admin account."), 400
    execute("DELETE FROM staff_users WHERE id = ?", (user_id,))
    log_audit("staff_delete", "staff_users", str(user_id), user["username"])
    return jsonify(ok=True)


@app.get("/api/admin/audit-logs")
@require_roles("admin", "manager")
def list_audit_logs():
    limit = max(1, min(300, to_int(request.args.get("limit"), 100) or 100))
    return jsonify(query_all("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?", (limit,)))


# ---------------------------------------------------------------------------
# Bootstrap
# ---------------------------------------------------------------------------
generated_pw = init_db()
print("-------------------------------------------------------", flush=True)
print(f"TablePilot Pro running on http://{HOST}:{PORT}", flush=True)
print(f"  Public site:      http://{HOST}:{PORT}/", flush=True)
print(f"  Customer QR menu: http://{HOST}:{PORT}/menu.html?table=7", flush=True)
print(f"  Delivery menu:    http://{HOST}:{PORT}/menu.html?mode=delivery", flush=True)
print(f"  Kitchen KDS:      http://{HOST}:{PORT}/kitchen.html", flush=True)
print(f"  Rider Portal:     http://{HOST}:{PORT}/rider.html", flush=True)
print(f"  Staff dashboard:  http://{HOST}:{PORT}/staff.html", flush=True)
if generated_pw:
    print(f"  Initial Admin:    username='admin'  password='{generated_pw}'", flush=True)
if STAFF_PIN_IS_AUTO:
    print(f"  Kiosk PIN (temp): {STAFF_PIN}", flush=True)
else:
    print("  Kiosk PIN:        using STAFF_PIN env var", flush=True)
print("-------------------------------------------------------", flush=True)


if __name__ == "__main__":
    app.run(host=HOST, port=PORT, debug=False)
