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
UPLOAD_DIR = os.path.join(ROOT, "frontend", "uploads")
FRONTEND_DIR = os.path.join(ROOT, "frontend")

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "5000"))

MAX_CONTENT_LENGTH = 5 * 1024 * 1024  # 5 MB max upload/request
SESSION_COOKIE_NAME = "tp_session"
SESSION_TTL_HOURS = max(1, int(os.environ.get("SESSION_TTL_HOURS", "12")))
SECURE_COOKIES = os.environ.get("SECURE_COOKIES", "").lower() in ("1", "true", "yes")

# Legacy / kiosk PIN support (optional override via env var)
ENV_STAFF_PIN = os.environ.get("STAFF_PIN", "").strip()
STAFF_PIN = ENV_STAFF_PIN or f"{secrets.randbelow(10**6):06d}"
STAFF_PIN_IS_AUTO = not bool(ENV_STAFF_PIN)

ADMIN_USERNAME = os.environ.get("ADMIN_USERNAME", "admin").strip().lower() or "admin"
ADMIN_PASSWORD = os.environ.get("ADMIN_PASSWORD", "").strip()

ALLOWED_IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
MAX_IMAGE_BYTES = 3 * 1024 * 1024  # 3 MB

ORDER_STATUSES = (
    "New",
    "Accepted",
    "Preparing",
    "Ready",
    "Served",
    "Paid",
    "Rejected",
    "Cancelled",
)
OPEN_ORDER_STATUSES = ("New", "Accepted", "Preparing", "Ready", "Served")
TERMINAL_ORDER_STATUSES = ("Paid", "Rejected", "Cancelled")

ALLOWED_STATUS_TRANSITIONS = {
    "New": {"Accepted", "Preparing", "Rejected", "Cancelled"},
    "Accepted": {"Preparing", "Ready", "Rejected", "Cancelled"},
    "Preparing": {"Ready", "Cancelled"},
    "Ready": {"Served", "Paid", "Cancelled"},
    "Served": {"Paid", "Cancelled"},
    "Paid": set(),
    "Rejected": set(),
    "Cancelled": set(),
}

CALL_KINDS = ("Waiter", "Bill", "Water", "Cutlery", "Help")
CALL_STATUSES = ("Open", "Acknowledged", "Resolved")

TABLE_STATUSES = ("Available", "Occupied", "Reserved", "Cleaning", "Disabled")

ENQUIRY_STATUSES = ("New", "Contacted", "Converted", "Closed")

PAYMENT_METHODS = ("Cash", "UPI", "Card", "Other")
PAYMENT_STATUSES = ("Unpaid", "Paid", "Refunded")

STAFF_ROLES = ("admin", "manager", "kitchen", "waiter")

DEFAULT_SETTINGS = {
    "restaurant_name": "Kesari Cafe",
    "tagline": "Warm North Indian Kitchen & Beverage Bar",
    "address": "12 MG Road, Indiranagar, Bengaluru",
    "phone": "+91 98765 43210",
    "email": "hello@kesaricafe.example",
    "currency_symbol": "₹",
    "gst_rate": "5",
    "service_charge_rate": "0",
    "opening_hours": "11:00 AM – 11:00 PM",
    "fssai_no": "",
    "gst_number": "",
    "accepting_orders": "1",
    "order_prefix": "TP",
    "announcement": "Freshly prepared to order — pay at the counter after your meal.",
    "show_marketing_home": "1",
}
