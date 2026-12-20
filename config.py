import os
import secrets

ROOT = os.path.dirname(os.path.abspath(__file__))


def _load_dotenv(path):
    """Lightweight .env loader (no python-dotenv dependency required)."""
    if not os.path.isfile(path):
        return
    try:
        with open(path, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                key = key.strip()
                value = value.strip().strip('"').strip("'")
                if key and key not in os.environ:
                    os.environ[key] = value
    except OSError:
        pass


_load_dotenv(os.path.join(ROOT, ".env"))

DB_PATH = os.environ.get("DATABASE_PATH") or os.path.join(ROOT, "tablepilot_v2.db")
UPLOAD_DIR = os.environ.get("UPLOAD_DIR") or os.path.join(ROOT, "frontend", "uploads")
FRONTEND_DIR = os.path.join(ROOT, "frontend")

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "5000"))
TRUST_PROXY = os.environ.get("TRUST_PROXY", "").lower() in ("1", "true", "yes")
TRUST_PROXY_HOPS = max(1, int(os.environ.get("TRUST_PROXY_HOPS", "1")))
ENVIRONMENT = os.environ.get("ENVIRONMENT", "development").strip().lower()

MAX_CONTENT_LENGTH = 5 * 1024 * 1024  # 5 MB max upload/request
SESSION_COOKIE_NAME = "tp_session"
SESSION_TTL_HOURS = max(1, int(os.environ.get("SESSION_TTL_HOURS", "12")))
SECURE_COOKIES = os.environ.get("SECURE_COOKIES", "").lower() in ("1", "true", "yes")

# Legacy / kiosk PIN support (optional override via env var)
ENV_STAFF_PIN = os.environ.get("STAFF_PIN", "").strip()
STAFF_PIN = ENV_STAFF_PIN or f"{secrets.randbelow(10**6):06d}"
STAFF_PIN_IS_AUTO = not bool(ENV_STAFF_PIN)

ADMIN_USERNAME = os.environ.get("ADMIN_USERNAME", "Ayush15").strip() or "Ayush15"
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "").strip()
ADMIN_EMAIL = os.environ.get("ADMIN_EMAIL", "ap424300@gmail.com").strip()
ADMIN_PHONE = os.environ.get("ADMIN_PHONE", "+91 7535970735").strip()

# Email / OTP settings (configure SMTP_* in .env for real Gmail/SMTP delivery)
SMTP_HOST = os.environ.get("SMTP_HOST", "").strip()
SMTP_PORT = int(os.environ.get("SMTP_PORT", "465"))
SMTP_USER = os.environ.get("SMTP_USER", "").strip()
SMTP_PASS = os.environ.get("SMTP_PASS", "").strip()
SMTP_FROM = os.environ.get("SMTP_FROM", "").strip() or SMTP_USER or ADMIN_EMAIL
SMTP_USE_TLS = os.environ.get("SMTP_USE_TLS", "").lower() in ("1", "true", "yes")
OTP_TTL_MINUTES = max(2, min(15, int(os.environ.get("OTP_TTL_MINUTES", "5"))))
OTP_DEV_CONSOLE = os.environ.get("OTP_DEV_CONSOLE", "").lower() in ("1", "true", "yes")
OTP_MAX_ATTEMPTS = 5
OTP_RESEND_COOLDOWN_SEC = 45

# Optional SMS OTP gateway (generic JSON POST webhook or Fast2SMS)
SMS_API_URL = os.environ.get("SMS_API_URL", "").strip()
SMS_API_KEY = os.environ.get("SMS_API_KEY", "").strip()

# Optional Razorpay online payment gateway (Cards, UPI, Netbanking, Wallets)
RAZORPAY_KEY_ID = os.environ.get("RAZORPAY_KEY_ID", "").strip()
RAZORPAY_KEY_SECRET = os.environ.get("RAZORPAY_KEY_SECRET", "").strip()
RAZORPAY_WEBHOOK_SECRET = os.environ.get("RAZORPAY_WEBHOOK_SECRET", "").strip()

ALLOWED_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
MAX_IMAGE_BYTES = 3 * 1024 * 1024  # 3 MB

ORDER_TYPES = ("dine_in", "delivery")

ORDER_STATUSES = (
    "New",
    "Accepted",
    "Preparing",
    "Ready",
    "Served",
    "Out for Delivery",
    "Delivered",
    "Paid",
    "Rejected",
    "Cancelled",
)
OPEN_ORDER_STATUSES = (
    "New",
    "Accepted",
    "Preparing",
    "Ready",
    "Served",
    "Out for Delivery",
    "Delivered",
)
TERMINAL_ORDER_STATUSES = ("Paid", "Rejected", "Cancelled")

ALLOWED_STATUS_TRANSITIONS = {
    "New": {"Accepted", "Preparing", "Rejected", "Cancelled"},
    "Accepted": {"Preparing", "Ready", "Rejected", "Cancelled"},
    "Preparing": {"Ready", "Cancelled"},
    "Ready": {"Served", "Out for Delivery", "Paid", "Cancelled"},
    "Served": {"Paid", "Cancelled"},
    "Out for Delivery": {"Delivered", "Paid", "Cancelled"},
    "Delivered": {"Paid", "Cancelled"},
    "Paid": set(),
    "Rejected": set(),
    "Cancelled": set(),
}

CALL_KINDS = ("Waiter", "Bill", "Water", "Cutlery", "Help")
CALL_STATUSES = ("Open", "Acknowledged", "Resolved")

TABLE_STATUSES = ("Available", "Occupied", "Reserved", "Cleaning", "Disabled")

ENQUIRY_STATUSES = ("New", "Contacted", "Converted", "Closed")

PAYMENT_METHODS = ("Cash", "UPI", "Card", "Other")
PAYMENT_STATUSES = ("Unpaid", "Pending", "Paid", "Refunded")
PAYMENT_TIMINGS = ("before", "after")

STAFF_ROLES = ("admin", "manager", "kitchen", "waiter", "rider")
RIDER_STATUSES = ("Available", "On Delivery", "Offline")
VEHICLE_TYPES = ("Bike", "Scooter", "Bicycle", "Car", "Walk")

DEFAULT_SETTINGS = {
    "restaurant_name": "Kesari Cafe",
    "tagline": "Warm North Indian Kitchen & Beverage Bar",
    "address": "Mohanpura, Roorkee, Uttarakhand",
    "phone": "+91 7535970735",
    "email": "ap424300@gmail.com",
    "currency_symbol": "₹",
    "gst_rate": "5",
    "service_charge_rate": "0",
    "opening_hours": "11:00 AM – 11:00 PM",
    "fssai_no": "",
    "gst_number": "",
    "accepting_orders": "1",
    "require_admin_otp": "0",
    "order_prefix": "TP",
    "announcement": "Freshly prepared to order — pay at the counter after your meal.",
    "show_marketing_home": "1",
    # Delivery settings
    "delivery_enabled": "1",
    "delivery_fee": "40",
    "free_delivery_above": "499",
    "delivery_min_order": "150",
    "delivery_eta_min": "35",
    "delivery_max_km": "5",
    "require_delivery_otp": "0",
    # Payment timing options (for both dine-in and delivery)
    "allow_pay_before": "1",
    "allow_pay_after": "1",
    "upi_id": "",
    # GPS Guard (geofencing) settings
    "gps_guard_enabled": "1",
    "gps_guard_require_dine_in": "1",
    "gps_guard_require_delivery": "1",
    "restaurant_lat": "29.842333",
    "restaurant_lng": "77.889806",
    "gps_radius_m": "100",
    "gps_max_accuracy_m": "200",
}
