import hashlib
import secrets
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from functools import wraps
from flask import g, jsonify, request

from config import SESSION_COOKIE_NAME, SESSION_TTL_HOURS, STAFF_PIN
from db import execute, get_db, now_iso, query_one


class SlidingWindowLimiter:
    """Memory-bounded rate limiter with automatic expiry cleanup."""

    def __init__(self, max_keys=4096):
        self.max_keys = max_keys
        self._hits = defaultdict(list)

    def _prune(self, bucket_key, window_sec, now):
        cutoff = now - window_sec
        arr = [t for t in self._hits[bucket_key] if t > cutoff]
        if arr:
            self._hits[bucket_key] = arr
        else:
            self._hits.pop(bucket_key, None)
        return arr

    def is_limited(self, bucket_key, max_attempts, window_sec):
        now = time.monotonic()
        return len(self._prune(bucket_key, window_sec, now)) >= max_attempts

    def record(self, bucket_key, window_sec):
        now = time.monotonic()
        if len(self._hits) >= self.max_keys:
            # Drop oldest/arbitrary stale keys to avoid unbounded memory growth
            for k in list(self._hits.keys())[: self.max_keys // 4]:
                self._prune(k, window_sec, now)
        arr = self._prune(bucket_key, window_sec, now)
        arr.append(now)
        self._hits[bucket_key] = arr

    def clear(self, bucket_key):
        self._hits.pop(bucket_key, None)


login_limiter = SlidingWindowLimiter()
public_limiter = SlidingWindowLimiter()


def hash_token(raw_token):
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def client_ip():
    return (request.remote_addr or "unknown")[:64]


def log_audit(action, entity_type, entity_id="", details="", actor=None):
    user = actor or getattr(g, "staff", None) or {"display_name": "System", "role": "system"}
    try:
        get_db().execute(
            """
            INSERT INTO audit_logs(actor_name, actor_role, action, entity_type, entity_id, details, ip_address, created_at)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                str(user.get("display_name") or user.get("username") or "Staff")[:80],
                str(user.get("role") or "staff")[:24],
                str(action)[:80],
                str(entity_type)[:40],
                str(entity_id)[:64],
                str(details)[:500],
                client_ip(),
                now_iso(),
            ),
        )
        get_db().commit()
    except Exception:
        pass


def create_session(user_id, display_name, role):
    raw_token = secrets.token_urlsafe(32)
    now_dt = datetime.now(timezone.utc)
    expires_dt = now_dt + timedelta(hours=SESSION_TTL_HOURS)
    ua = (request.headers.get("User-Agent") or "")[:200]

    # Opportunistic cleanup of expired sessions
    get_db().execute("DELETE FROM staff_sessions WHERE expires_at <= ?", (now_dt.isoformat(timespec="seconds"),))
    get_db().execute(
        """
        INSERT INTO staff_sessions(token_hash, user_id, display_name, role, created_at, expires_at, ip_address, user_agent)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            hash_token(raw_token),
            user_id,
            display_name,
            role,
            now_dt.isoformat(timespec="seconds"),
            expires_dt.isoformat(timespec="seconds"),
            client_ip(),
            ua,
        ),
    )
    get_db().commit()
    return raw_token, expires_dt.isoformat(timespec="seconds")


def revoke_session(raw_token):
    if not raw_token:
        return
    execute("DELETE FROM staff_sessions WHERE token_hash = ?", (hash_token(raw_token),))


def _extract_bearer_or_cookie_token():
    auth_hdr = request.headers.get("Authorization", "")
    if auth_hdr.startswith("Bearer "):
        tok = auth_hdr[7:].strip()
        if tok:
            return tok, "bearer"
    cookie_tok = request.cookies.get(SESSION_COOKIE_NAME, "").strip()
    if cookie_tok:
        return cookie_tok, "cookie"
    return "", None


def _origin_ok_for_cookie_csrf():
    if request.method in ("GET", "HEAD", "OPTIONS"):
        return True
    origin = request.headers.get("Origin")
    if not origin:
        return True
    host_origin = f"{request.scheme}://{request.host}"
    return origin.rstrip("/") == host_origin.rstrip("/")


def resolve_staff_identity():
    """Return staff identity dict if authenticated, else (None, error_message, status_code)."""
    token, source = _extract_bearer_or_cookie_token()
    if token:
        if source == "cookie" and not _origin_ok_for_cookie_csrf():
            return None, "Cross-origin request blocked.", 403
        row = query_one(
            """
            SELECT s.token_hash, s.user_id, s.display_name, s.role, s.expires_at,
                   u.username, u.is_active
            FROM staff_sessions s
            LEFT JOIN staff_users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            """,
            (hash_token(token),),
        )
        if row and row["expires_at"] > now_iso():
            if row["user_id"] is not None and not row["is_active"]:
                execute("DELETE FROM staff_sessions WHERE token_hash = ?", (row["token_hash"],))
                return None, "Account is disabled.", 403
            return {
                "id": row["user_id"],
                "username": row["username"] or "pin-kiosk",
                "display_name": row["display_name"],
                "role": row["role"],
                "auth_source": source,
                "token": token,
            }, None, None
        return None, "Session expired. Please sign in again.", 401

    # Backward-compatible X-Staff-Pin header authentication (rate limited & constant-time)
    pin_hdr = request.headers.get("X-Staff-Pin", "")
    if pin_hdr:
        ip_key = f"pin:{client_ip()}"
        if login_limiter.is_limited(ip_key, 10, 300):
            return None, "Too many wrong PIN attempts. Wait 5 minutes.", 429
        if STAFF_PIN and secrets.compare_digest(pin_hdr.encode("utf-8"), STAFF_PIN.encode("utf-8")):
            login_limiter.clear(ip_key)
            return {
                "id": None,
                "username": "pin-kiosk",
                "display_name": "PIN Operator",
                "role": "admin",
                "auth_source": "pin",
                "token": None,
            }, None, None
        login_limiter.record(ip_key, 300)
        return None, "Invalid staff PIN.", 401

    return None, "Authentication required.", 401


def require_roles(*allowed_roles):
    """Decorator requiring an authenticated staff session/PIN with one of the allowed roles."""
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            identity, err, status = resolve_staff_identity()
            if not identity:
                return jsonify(error=err), status
            if allowed_roles and identity["role"] not in allowed_roles:
                return jsonify(error="You do not have permission to perform this action."), 403
            g.staff = identity
            return fn(*args, **kwargs)
        return wrapper
    return decorator


def require_auth(fn):
    return require_roles()(fn)
