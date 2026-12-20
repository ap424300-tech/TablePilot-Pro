import os
import secrets
import sqlite3
from datetime import datetime, timezone
from flask import g
from werkzeug.security import generate_password_hash

from config import (
    ADMIN_EMAIL,
    ADMIN_PASSWORD,
    ADMIN_PHONE,
    ADMIN_USERNAME,
    DB_PATH,
    DEFAULT_SETTINGS,
    UPLOAD_DIR,
)

# Seed menu (used only when menu_items table is empty)
SEED_MENU = [
    # category, name, description, price, icon, spicy, is_veg, is_vegan, is_gluten_free, is_featured, allergens, prep_time, calories, image_url
    ("Starters", "Paneer tikka", "Charred cottage cheese marinated in hung curd and spices, served with mint chutney", 240, "🧀", 1, 1, 0, 1, 1, "Dairy", 18, 320, "/images/paneer-tikka.jpg"),
    ("Starters", "Hara bhara kebab", "Crispy spinach, green pea and potato patties with coriander dip", 190, "🥬", 0, 1, 0, 0, 0, "Dairy, Gluten", 15, 240, ""),
    ("Starters", "Crispy corn", "Golden fried sweet corn tossed with cracked pepper, chilli and fresh lime", 180, "🌽", 1, 1, 1, 1, 0, "", 12, 260, ""),
    ("Starters", "Veg spring rolls", "Crunchy golden rolls packed with julienned veggies, sweet chilli dip", 170, "🥟", 0, 1, 1, 0, 0, "Gluten, Soy", 14, 290, ""),
    ("Starters", "Tomato shorba", "Slow-simmered spiced tomato broth finished with roasted cumin and herbs", 120, "🍲", 0, 1, 1, 1, 0, "", 10, 110, ""),
    ("Starters", "Masala papad", "Crisp roasted papad topped with spiced onion, tomato and chaat masala", 70, "🫓", 1, 1, 1, 1, 0, "", 6, 120, ""),
    ("Mains", "Paneer butter masala", "Velvety tomato and cashew gravy simmered with soft cubes of paneer", 290, "🍛", 0, 1, 0, 1, 1, "Dairy, Nuts", 20, 460, "/images/paneer-butter-masala.jpg"),
    ("Mains", "Dal makhani", "Black lentils slow-cooked overnight with tomato, cream and cultured butter", 240, "🍲", 0, 1, 0, 1, 1, "Dairy", 18, 390, "/images/dal-makhani.jpg"),
    ("Mains", "Kadai vegetables", "Seasonal peppers and garden vegetables tossed in freshly ground kadai masala", 250, "🥘", 1, 1, 1, 1, 0, "", 18, 280, ""),
    ("Mains", "Chole bhature", "Spiced Amritsari chickpea curry served with two fluffy golden bhature", 190, "🫓", 1, 1, 0, 0, 1, "Gluten, Dairy", 16, 540, "/images/chole-bhature.jpg"),
    ("Mains", "Veg thali", "A wholesome platter with dal, paneer curry, dry sabzi, rice, rotis, raita and sweet", 260, "🍱", 0, 1, 0, 0, 1, "Dairy, Gluten, Nuts", 20, 680, "/images/veg-thali.jpg"),
    ("Mains", "Paneer tikka roll", "Smoky tandoori paneer wrapped in a flaky paratha with pickled onions", 180, "🌯", 1, 1, 0, 0, 0, "Dairy, Gluten", 12, 410, ""),
    ("Breads and rice", "Butter naan", "Soft tandoor-baked leavened flatbread brushed with melted butter", 60, "🫓", 0, 1, 0, 0, 0, "Gluten, Dairy", 8, 210, ""),
    ("Breads and rice", "Tandoori roti", "Traditional whole wheat flatbread baked crisp in the clay oven", 30, "🫓", 0, 1, 1, 0, 0, "Gluten", 7, 130, ""),
    ("Breads and rice", "Jeera rice", "Aged basmati rice steamed and tempered with roasted cumin and ghee", 150, "🍚", 0, 1, 0, 1, 0, "Dairy", 12, 260, ""),
    ("Breads and rice", "Veg biryani", "Fragrant saffron basmati layered with spiced vegetables, served with raita", 260, "🍚", 1, 1, 0, 1, 1, "Dairy, Nuts", 22, 480, "/images/veg-biryani.jpg"),
    ("Drinks", "Masala chai", "Strong Assam tea brewed with crushed ginger, cardamom and whole spices", 40, "🍵", 0, 1, 0, 1, 0, "Dairy", 6, 90, "/images/masala-chai.jpg"),
    ("Drinks", "Sweet lassi", "Chilled whipped yogurt drink lightly scented with cardamom and saffron", 90, "🥛", 0, 1, 0, 1, 0, "Dairy", 5, 220, ""),
    ("Drinks", "Cold coffee", "Rich espresso blended smooth with chilled milk and vanilla ice cream", 140, "🥤", 0, 1, 0, 1, 1, "Dairy", 6, 280, "/images/cold-coffee.jpg"),
    ("Drinks", "Fresh lime soda", "Sparkling citrus refresher made sweet, salted or mixed to order", 80, "🍋", 0, 1, 1, 1, 0, "", 5, 85, ""),
    ("Drinks", "Mango shake", "Thick seasonal Alphonso mango milkshake served ice cold", 130, "🥭", 0, 1, 0, 1, 0, "Dairy", 5, 250, ""),
    ("Desserts", "Gulab jamun", "Two warm golden khoya dumplings steeped in rose-cardamom syrup", 90, "🍮", 0, 1, 0, 0, 1, "Dairy, Gluten", 6, 310, "/images/gulab-jamun.jpg"),
    ("Desserts", "Malai kulfi", "Slow-reduced traditional Indian ice cream studded with pistachio and saffron", 110, "🍨", 0, 1, 0, 1, 0, "Dairy, Nuts", 4, 240, ""),
    ("Desserts", "Brownie with ice cream", "Warm fudgy chocolate brownie topped with vanilla scoop and hot fudge sauce", 180, "🍫", 0, 1, 0, 0, 0, "Dairy, Gluten, Nuts", 8, 430, ""),
]

SEED_CATEGORIES = [
    ("Starters", "Crispy small plates and warm soups to begin your meal", "🥗", 1),
    ("Mains", "Comforting curries, platters and signature bowls", "🍛", 2),
    ("Breads and rice", "Clay-oven breads and fragrant basmati classics", "🫓", 3),
    ("Drinks", "Freshly brewed chai, shakes and cooling refreshers", "🥤", 4),
    ("Desserts", "Traditional sweets and warm indulgences", "🍮", 5),
]

ENRICH_EXISTING_MENU = {
    row[1]: {
        "description": row[2],
        "spicy": row[5],
        "is_veg": row[6],
        "is_vegan": row[7],
        "is_gluten_free": row[8],
        "is_featured": row[9],
        "allergens": row[10],
        "prep_time_min": row[11],
        "calories": row[12],
        "image_url": row[13],
    }
    for row in SEED_MENU
}


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def connect_db(path=None):
    conn = sqlite3.connect(path or DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    try:
        conn.execute("PRAGMA journal_mode = WAL")
    except sqlite3.OperationalError:
        pass
    return conn


def get_db():
    if "db" not in g:
        g.db = connect_db()
    return g.db


def close_db(_exc=None):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


def query_all(sql, params=()):
    return [dict(r) for r in get_db().execute(sql, params).fetchall()]


def query_one(sql, params=()):
    row = get_db().execute(sql, params).fetchone()
    return dict(row) if row else None


def execute(sql, params=()):
    cur = get_db().execute(sql, params)
    get_db().commit()
    return cur


def _column_names(conn, table):
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}


def _add_column_if_missing(conn, table, column, definition):
    if column not in _column_names(conn, table):
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def get_settings(conn=None):
    c = conn or get_db()
    rows = c.execute("SELECT key, value FROM settings").fetchall()
    data = dict(DEFAULT_SETTINGS)
    for r in rows:
        data[r["key"]] = r["value"]
    return data


def init_db():
    """Create and migrate database schema idempotently without losing existing data."""
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    parent = os.path.dirname(os.path.abspath(DB_PATH))
    if parent:
        os.makedirs(parent, exist_ok=True)

    conn = connect_db(DB_PATH)
    ts = now_iso()
    generated_admin_password = None

    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS settings(
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS categories(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                description TEXT NOT NULL DEFAULT '',
                icon TEXT NOT NULL DEFAULT '🍽️',
                sort_order INTEGER NOT NULL DEFAULT 0,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS menu_items(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
                category TEXT NOT NULL,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                price INTEGER NOT NULL CHECK(price >= 0),
                icon TEXT NOT NULL DEFAULT '🍽️',
                image_url TEXT NOT NULL DEFAULT '',
                spicy INTEGER NOT NULL DEFAULT 0,
                is_veg INTEGER NOT NULL DEFAULT 1,
                is_vegan INTEGER NOT NULL DEFAULT 0,
                is_gluten_free INTEGER NOT NULL DEFAULT 0,
                is_featured INTEGER NOT NULL DEFAULT 0,
                allergens TEXT NOT NULL DEFAULT '',
                prep_time_min INTEGER NOT NULL DEFAULT 15,
                calories INTEGER,
                sort_order INTEGER NOT NULL DEFAULT 0,
                available INTEGER NOT NULL DEFAULT 1,
                updated_at TEXT
            );

            CREATE TABLE IF NOT EXISTS restaurant_tables(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                table_number INTEGER NOT NULL UNIQUE CHECK(table_number >= 1),
                label TEXT NOT NULL DEFAULT '',
                zone TEXT NOT NULL DEFAULT 'Main Hall',
                capacity INTEGER NOT NULL DEFAULT 4 CHECK(capacity >= 1 AND capacity <= 50),
                status TEXT NOT NULL DEFAULT 'Available',
                qr_token TEXT NOT NULL UNIQUE,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS orders(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT NOT NULL UNIQUE,
                table_no INTEGER NOT NULL,
                customer_name TEXT NOT NULL DEFAULT '',
                notes TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'New',
                subtotal INTEGER NOT NULL DEFAULT 0,
                tax_rate REAL NOT NULL DEFAULT 5,
                tax_amount INTEGER NOT NULL DEFAULT 0,
                service_charge INTEGER NOT NULL DEFAULT 0,
                discount_amount INTEGER NOT NULL DEFAULT 0,
                delivery_fee INTEGER NOT NULL DEFAULT 0,
                total INTEGER NOT NULL DEFAULT 0,
                order_type TEXT NOT NULL DEFAULT 'dine_in',
                customer_phone TEXT NOT NULL DEFAULT '',
                delivery_address TEXT NOT NULL DEFAULT '',
                delivery_landmark TEXT NOT NULL DEFAULT '',
                gps_lat REAL,
                gps_lng REAL,
                gps_accuracy REAL,
                gps_distance_m REAL,
                gps_verified INTEGER NOT NULL DEFAULT 0,
                payment_status TEXT NOT NULL DEFAULT 'Unpaid',
                payment_timing TEXT NOT NULL DEFAULT 'after',
                payment_method TEXT NOT NULL DEFAULT '',
                payment_ref TEXT NOT NULL DEFAULT '',
                payment_gateway TEXT NOT NULL DEFAULT '',
                gateway_order_id TEXT NOT NULL DEFAULT '',
                gateway_payment_id TEXT NOT NULL DEFAULT '',
                delivery_partner_id INTEGER,
                delivery_partner_name TEXT NOT NULL DEFAULT '',
                delivery_partner_phone TEXT NOT NULL DEFAULT '',
                delivery_otp TEXT NOT NULL DEFAULT '',
                delivery_notes TEXT NOT NULL DEFAULT '',
                dispatched_at TEXT,
                delivered_at TEXT,
                rejection_reason TEXT NOT NULL DEFAULT '',
                handled_by TEXT NOT NULL DEFAULT '',
                created TEXT NOT NULL,
                updated_at TEXT,
                accepted_at TEXT,
                ready_at TEXT,
                completed_at TEXT,
                estimated_prep_min INTEGER NOT NULL DEFAULT 15,
                actual_prep_min INTEGER
            );

            CREATE TABLE IF NOT EXISTS order_items(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                menu_item_id INTEGER REFERENCES menu_items(id) ON DELETE SET NULL,
                item_name TEXT NOT NULL,
                qty INTEGER NOT NULL CHECK(qty >= 1 AND qty <= 50),
                price INTEGER NOT NULL CHECK(price >= 0),
                item_notes TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS calls(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                table_no INTEGER NOT NULL,
                kind TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'Open',
                created TEXT NOT NULL,
                resolved_at TEXT,
                resolved_by TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS enquiries(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                business TEXT NOT NULL DEFAULT '',
                phone TEXT NOT NULL,
                email TEXT NOT NULL DEFAULT '',
                interest TEXT NOT NULL DEFAULT '',
                message TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'New',
                staff_notes TEXT NOT NULL DEFAULT '',
                created TEXT NOT NULL,
                updated_at TEXT
            );

            CREATE TABLE IF NOT EXISTS staff_users(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                full_name TEXT NOT NULL,
                role TEXT NOT NULL,
                email TEXT NOT NULL DEFAULT '',
                phone TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL,
                pin_hash TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                last_login_at TEXT,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS admin_otps(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES staff_users(id) ON DELETE CASCADE,
                channel TEXT NOT NULL,
                destination TEXT NOT NULL,
                otp_hash TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                expires_at TEXT NOT NULL,
                used_at TEXT,
                ip_address TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS staff_sessions(
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER REFERENCES staff_users(id) ON DELETE CASCADE,
                display_name TEXT NOT NULL,
                role TEXT NOT NULL,
                created_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                ip_address TEXT NOT NULL DEFAULT '',
                user_agent TEXT NOT NULL DEFAULT ''
            );

            CREATE TABLE IF NOT EXISTS delivery_partners(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER REFERENCES staff_users(id) ON DELETE SET NULL,
                name TEXT NOT NULL,
                phone TEXT NOT NULL,
                vehicle_type TEXT NOT NULL DEFAULT 'Bike',
                vehicle_no TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'Available',
                last_lat REAL,
                last_lng REAL,
                last_seen_at TEXT,
                is_active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS audit_logs(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                actor_name TEXT NOT NULL,
                actor_role TEXT NOT NULL,
                action TEXT NOT NULL,
                entity_type TEXT NOT NULL,
                entity_id TEXT NOT NULL DEFAULT '',
                details TEXT NOT NULL DEFAULT '',
                ip_address TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            """
        )

        # Idempotent column upgrades for legacy databases
        _add_column_if_missing(conn, "menu_items", "category_id", "INTEGER REFERENCES categories(id) ON DELETE SET NULL")
        _add_column_if_missing(conn, "menu_items", "image_url", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "menu_items", "is_veg", "INTEGER NOT NULL DEFAULT 1")
        _add_column_if_missing(conn, "menu_items", "is_vegan", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "menu_items", "is_gluten_free", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "menu_items", "is_featured", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "menu_items", "allergens", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "menu_items", "prep_time_min", "INTEGER NOT NULL DEFAULT 15")
        _add_column_if_missing(conn, "menu_items", "calories", "INTEGER")
        _add_column_if_missing(conn, "menu_items", "sort_order", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "menu_items", "updated_at", "TEXT")

        _add_column_if_missing(conn, "orders", "customer_name", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "subtotal", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "orders", "tax_rate", "REAL NOT NULL DEFAULT 5")
        _add_column_if_missing(conn, "orders", "tax_amount", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "orders", "service_charge", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "orders", "discount_amount", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "orders", "delivery_fee", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "orders", "order_type", "TEXT NOT NULL DEFAULT 'dine_in'")
        _add_column_if_missing(conn, "orders", "customer_phone", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "delivery_address", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "delivery_landmark", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "gps_lat", "REAL")
        _add_column_if_missing(conn, "orders", "gps_lng", "REAL")
        _add_column_if_missing(conn, "orders", "gps_accuracy", "REAL")
        _add_column_if_missing(conn, "orders", "gps_distance_m", "REAL")
        _add_column_if_missing(conn, "orders", "gps_verified", "INTEGER NOT NULL DEFAULT 0")
        _add_column_if_missing(conn, "orders", "payment_status", "TEXT NOT NULL DEFAULT 'Unpaid'")
        _add_column_if_missing(conn, "orders", "payment_timing", "TEXT NOT NULL DEFAULT 'after'")
        _add_column_if_missing(conn, "orders", "payment_method", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "payment_ref", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "payment_gateway", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "gateway_order_id", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "gateway_payment_id", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "rejection_reason", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "handled_by", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "updated_at", "TEXT")
        _add_column_if_missing(conn, "orders", "accepted_at", "TEXT")
        _add_column_if_missing(conn, "orders", "ready_at", "TEXT")
        _add_column_if_missing(conn, "orders", "completed_at", "TEXT")
        _add_column_if_missing(conn, "orders", "estimated_prep_min", "INTEGER NOT NULL DEFAULT 15")
        _add_column_if_missing(conn, "orders", "actual_prep_min", "INTEGER")
        _add_column_if_missing(conn, "orders", "delivery_partner_id", "INTEGER")
        _add_column_if_missing(conn, "orders", "delivery_partner_name", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "delivery_partner_phone", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "delivery_otp", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "delivery_notes", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "orders", "dispatched_at", "TEXT")
        _add_column_if_missing(conn, "orders", "delivered_at", "TEXT")

        # Upgrade legacy order_items table (missing PK / FK / menu_item_id / item_notes)
        oi_cols = _column_names(conn, "order_items")
        if "id" not in oi_cols or "item_notes" not in oi_cols:
            conn.execute("ALTER TABLE order_items RENAME TO order_items_legacy")
            conn.execute(
                """
                CREATE TABLE order_items(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                    menu_item_id INTEGER REFERENCES menu_items(id) ON DELETE SET NULL,
                    item_name TEXT NOT NULL,
                    qty INTEGER NOT NULL CHECK(qty >= 1 AND qty <= 50),
                    price INTEGER NOT NULL CHECK(price >= 0),
                    item_notes TEXT NOT NULL DEFAULT ''
                )
                """
            )
            conn.execute(
                """
                INSERT INTO order_items(order_id, item_name, qty, price)
                SELECT order_id, item_name, qty, price FROM order_items_legacy
                WHERE order_id IN (SELECT id FROM orders)
                """
            )
            conn.execute("DROP TABLE order_items_legacy")

        _add_column_if_missing(conn, "calls", "note", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "calls", "status", "TEXT NOT NULL DEFAULT 'Open'")
        _add_column_if_missing(conn, "calls", "resolved_at", "TEXT")
        _add_column_if_missing(conn, "calls", "resolved_by", "TEXT NOT NULL DEFAULT ''")

        _add_column_if_missing(conn, "enquiries", "email", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "enquiries", "message", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "enquiries", "status", "TEXT NOT NULL DEFAULT 'New'")
        _add_column_if_missing(conn, "enquiries", "staff_notes", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "enquiries", "updated_at", "TEXT")

        _add_column_if_missing(conn, "staff_users", "email", "TEXT NOT NULL DEFAULT ''")
        _add_column_if_missing(conn, "staff_users", "phone", "TEXT NOT NULL DEFAULT ''")

        # Indexes
        conn.executescript(
            """
            CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
            CREATE INDEX IF NOT EXISTS idx_orders_type ON orders(order_type);
            CREATE INDEX IF NOT EXISTS idx_orders_partner ON orders(delivery_partner_id);
            CREATE INDEX IF NOT EXISTS idx_delivery_partners_status ON delivery_partners(status, is_active);
            CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created);
            CREATE INDEX IF NOT EXISTS idx_orders_table_no ON orders(table_no);
            CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);
            CREATE INDEX IF NOT EXISTS idx_calls_status ON calls(status);
            CREATE INDEX IF NOT EXISTS idx_calls_table_kind ON calls(table_no, kind, status);
            CREATE INDEX IF NOT EXISTS idx_menu_category_id ON menu_items(category_id);
            CREATE INDEX IF NOT EXISTS idx_sessions_expires ON staff_sessions(expires_at);
            CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
            CREATE INDEX IF NOT EXISTS idx_admin_otps_user ON admin_otps(user_id, used_at, expires_at);
            """
        )

        # Backfill default settings
        for k, v in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES(?, ?, ?)",
                (k, v, ts),
            )

        # Seed categories if empty
        if conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0] == 0:
            conn.executemany(
                "INSERT INTO categories(name, description, icon, sort_order, is_active, created_at) VALUES(?,?,?,?,1,?)",
                [(name, desc, icon, order, ts) for name, desc, icon, order in SEED_CATEGORIES],
            )

        # Ensure every category referenced in menu_items exists
        for row in conn.execute("SELECT DISTINCT category FROM menu_items WHERE category IS NOT NULL AND category != ''").fetchall():
            conn.execute(
                "INSERT OR IGNORE INTO categories(name, description, icon, sort_order, is_active, created_at) VALUES(?, '', '🍽️', 99, 1, ?)",
                (row[0], ts),
            )

        # Seed menu items if empty
        if conn.execute("SELECT COUNT(*) FROM menu_items").fetchone()[0] == 0:
            cat_map = {r["name"]: r["id"] for r in conn.execute("SELECT id, name FROM categories").fetchall()}
            for idx, item in enumerate(SEED_MENU):
                (cat, name, desc, price, icon, spicy, is_veg, is_vegan, is_gf, is_feat, allergens, prep, cal, img) = item
                conn.execute(
                    """
                    INSERT INTO menu_items(
                        category_id, category, name, description, price, icon, image_url,
                        spicy, is_veg, is_vegan, is_gluten_free, is_featured, allergens,
                        prep_time_min, calories, sort_order, available, updated_at
                    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
                    """,
                    (cat_map.get(cat), cat, name, desc, price, icon, img, spicy, is_veg, is_vegan, is_gf, is_feat, allergens, prep, cal, idx + 1, ts),
                )
        else:
            # Link category_id and enrich existing starter rows with dietary info/images if not yet set
            cat_map = {r["name"]: r["id"] for r in conn.execute("SELECT id, name FROM categories").fetchall()}
            for row in conn.execute("SELECT id, category, name, image_url, allergens, updated_at FROM menu_items").fetchall():
                cid = cat_map.get(row["category"])
                if row["updated_at"] is None and row["name"] in ENRICH_EXISTING_MENU:
                    meta = ENRICH_EXISTING_MENU[row["name"]]
                    conn.execute(
                        """
                        UPDATE menu_items SET
                            category_id = COALESCE(category_id, ?),
                            description = CASE WHEN length(description) < 40 THEN ? ELSE description END,
                            spicy = ?, is_veg = ?, is_vegan = ?, is_gluten_free = ?,
                            is_featured = ?, allergens = ?, prep_time_min = ?, calories = ?,
                            image_url = CASE WHEN image_url = '' THEN ? ELSE image_url END,
                            sort_order = CASE WHEN sort_order = 0 THEN id ELSE sort_order END,
                            updated_at = ?
                        WHERE id = ?
                        """,
                        (
                            cid,
                            meta["description"],
                            meta["spicy"],
                            meta["is_veg"],
                            meta["is_vegan"],
                            meta["is_gluten_free"],
                            meta["is_featured"],
                            meta["allergens"],
                            meta["prep_time_min"],
                            meta["calories"],
                            meta["image_url"],
                            ts,
                            row["id"],
                        ),
                    )
                elif cid is not None:
                    conn.execute(
                        "UPDATE menu_items SET category_id = ? WHERE id = ? AND category_id IS NULL",
                        (cid, row["id"]),
                    )

        # Backfill legacy order totals if subtotal is 0 while total > 0
        for row in conn.execute("SELECT id, total FROM orders WHERE subtotal = 0 AND total > 0").fetchall():
            items_sum = conn.execute(
                "SELECT COALESCE(SUM(qty * price), 0) FROM order_items WHERE order_id = ?",
                (row["id"],),
            ).fetchone()[0]
            tax = max(0, row["total"] - items_sum)
            conn.execute(
                "UPDATE orders SET subtotal = ?, tax_amount = ?, updated_at = COALESCE(updated_at, created) WHERE id = ?",
                (items_sum, tax, row["id"]),
            )

        # Seed restaurant tables (1..20) if empty
        if conn.execute("SELECT COUNT(*) FROM restaurant_tables").fetchone()[0] == 0:
            for num in range(1, 21):
                if num <= 8:
                    zone, cap = "Main Hall", 4 if num % 2 else 2
                elif num <= 14:
                    zone, cap = "Window Side", 4
                elif num <= 18:
                    zone, cap = "Patio", 6 if num % 2 else 4
                else:
                    zone, cap = "Private Dining", 8
                conn.execute(
                    """
                    INSERT INTO restaurant_tables(table_number, label, zone, capacity, status, qr_token, is_active, created_at)
                    VALUES(?, ?, ?, ?, 'Available', ?, 1, ?)
                    """,
                    (num, f"Table {num:02d}", zone, cap, secrets.token_urlsafe(12), ts),
                )

        # Clean up expired sessions and old OTPs
        conn.execute("DELETE FROM staff_sessions WHERE expires_at <= ?", (ts,))
        conn.execute("DELETE FROM admin_otps WHERE expires_at <= ? OR used_at IS NOT NULL", (ts,))

        # Seed initial admin user if no staff accounts exist
        if conn.execute("SELECT COUNT(*) FROM staff_users").fetchone()[0] == 0:
            pw = ADMIN_PASSWORD or secrets.token_urlsafe(9)
            if not ADMIN_PASSWORD:
                generated_admin_password = pw
            conn.execute(
                """
                INSERT INTO staff_users(username, full_name, role, email, phone, password_hash, is_active, created_at)
                VALUES(?, 'Ayush (Admin)', 'admin', ?, ?, ?, 1, ?)
                """,
                (ADMIN_USERNAME, ADMIN_EMAIL, ADMIN_PHONE, generate_password_hash(pw, method="scrypt"), ts),
            )

        conn.commit()
    finally:
        conn.close()

    return generated_admin_password
