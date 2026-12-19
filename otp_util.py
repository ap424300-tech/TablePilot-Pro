"""Real Email/SMS OTP delivery and contact notification helpers (stdlib only)."""

import hashlib
import json
import re
import smtplib
import ssl
import urllib.request
from email.message import EmailMessage

from config import (
    ADMIN_EMAIL,
    OTP_DEV_CONSOLE,
    OTP_TTL_MINUTES,
    SMS_API_KEY,
    SMS_API_URL,
    SMTP_FROM,
    SMTP_HOST,
    SMTP_PASS,
    SMTP_PORT,
    SMTP_USE_TLS,
    SMTP_USER,
)


def smtp_configured():
    return bool(SMTP_HOST and SMTP_USER and SMTP_PASS and SMTP_FROM)


def sms_configured():
    return bool(SMS_API_URL and SMS_API_KEY)


def hash_otp(user_id, code):
    """Domain-separated SHA-256 hash so raw OTP is never stored in SQLite."""
    payload = f"tp-otp:{user_id}:{str(code).strip()}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def mask_email(email):
    email = (email or "").strip()
    if "@" not in email:
        return ""
    local, domain = email.split("@", 1)
    if len(local) <= 2:
        masked_local = local[0] + "***"
    else:
        masked_local = local[:2] + "*" * min(5, len(local) - 2)
    return f"{masked_local}@{domain}"


def mask_phone(phone):
    digits = re.sub(r"\D", "", phone or "")
    if len(digits) < 4:
        return ""
    return "*" * max(4, len(digits) - 4) + digits[-4:]


def send_email(to_email, subject, text_body, html_body=None):
    """Send an email over SMTP (SSL on 465 or STARTTLS when SMTP_USE_TLS=true / port 587)."""
    if not smtp_configured():
        raise RuntimeError("SMTP is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM in .env.")
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = SMTP_FROM
    msg["To"] = to_email
    msg.set_content(text_body)
    if html_body:
        msg.add_alternative(html_body, subtype="html")

    context = ssl.create_default_context()
    if SMTP_PORT == 465 and not SMTP_USE_TLS:
        with smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=12, context=context) as server:
            server.login(SMTP_USER, SMTP_PASS)
            server.send_message(msg)
    else:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=12) as server:
            server.ehlo()
            server.starttls(context=context)
            server.ehlo()
            server.login(SMTP_USER, SMTP_PASS)
            server.send_message(msg)


def send_otp_email(to_email, full_name, otp_code, restaurant_name="TablePilot Pro"):
    subject = f"{otp_code} is your {restaurant_name} admin login OTP"
    text_body = (
        f"Hello {full_name},\n\n"
        f"Your one-time password (OTP) to sign in to {restaurant_name} Admin Portal is:\n\n"
        f"    {otp_code}\n\n"
        f"This code expires in {OTP_TTL_MINUTES} minutes. Do not share it with anyone.\n"
        f"If you did not request this sign-in, please change your password immediately.\n"
    )
    html_body = (
        f'<div style="font-family:Segoe UI,Arial,sans-serif;max-width:480px;margin:auto;padding:24px;'
        f'border:1px solid #eadecf;border-radius:14px;background:#fffaf4;color:#122036">'
        f'<h2 style="margin:0 0 8px;color:#d95b16">{restaurant_name}</h2>'
        f'<p style="margin:0 0 16px">Hello {full_name}, use this one-time password to sign in to the Admin Portal:</p>'
        f'<div style="font-size:32px;font-weight:800;letter-spacing:8px;text-align:center;'
        f'padding:14px;background:#ffffff;border:2px dashed #d95b16;border-radius:10px;margin:12px 0">{otp_code}</div>'
        f'<p style="font-size:13px;color:#4e5b6e;margin:14px 0 0">Expires in <b>{OTP_TTL_MINUTES} minutes</b>. '
        f'Never share this code with anyone.</p>'
        f'</div>'
    )
    send_email(to_email, subject, text_body, html_body)


def send_otp_sms(phone, otp_code, restaurant_name="TablePilot Pro"):
    """Optional SMS OTP delivery via configured HTTP gateway (e.g. Fast2SMS or custom webhook)."""
    if not sms_configured():
        raise RuntimeError("SMS gateway is not configured. Set SMS_API_URL and SMS_API_KEY in .env.")
    digits = re.sub(r"\D", "", phone or "")
    if len(digits) > 10 and digits.startswith("91"):
        digits_local = digits[-10:]
    else:
        digits_local = digits

    msg_text = f"Your {restaurant_name} admin login OTP is {otp_code}. Valid for {OTP_TTL_MINUTES} minutes."
    if "fast2sms" in SMS_API_URL.lower():
        payload = {"route": "q", "message": msg_text, "numbers": digits_local}
        headers = {"authorization": SMS_API_KEY, "Content-Type": "application/json"}
    else:
        payload = {"to": phone, "message": msg_text, "otp": otp_code}
        headers = {"Authorization": f"Bearer {SMS_API_KEY}", "Content-Type": "application/json"}

    req = urllib.request.Request(
        SMS_API_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        resp.read()


def deliver_admin_otp(channel, destination, full_name, otp_code, restaurant_name="TablePilot Pro"):
    """Deliver OTP via email or SMS. Falls back to server terminal ONLY when OTP_DEV_CONSOLE=true."""
    if channel == "sms":
        if sms_configured():
            send_otp_sms(destination, otp_code, restaurant_name)
            return "sms", f"OTP sent via SMS to {mask_phone(destination)}."
        if OTP_DEV_CONSOLE:
            print(f"[DEV OTP] SMS to {destination} ({full_name}): {otp_code}", flush=True)
            return "console", f"SMS gateway not configured — OTP printed in server terminal (dev mode) for {mask_phone(destination)}."
        raise RuntimeError("SMS OTP is not configured on this server. Use Email OTP or configure SMS_API_URL / SMS_API_KEY in .env.")

    # Default: email
    if smtp_configured():
        send_otp_email(destination, full_name, otp_code, restaurant_name)
        return "email", f"OTP sent to {mask_email(destination)}."
    if OTP_DEV_CONSOLE:
        print(f"[DEV OTP] Email to {destination} ({full_name}): {otp_code}", flush=True)
        return "console", f"SMTP not configured — OTP printed in server terminal (dev mode) for {mask_email(destination)}."
    raise RuntimeError(
        "Email OTP requires SMTP settings in .env (SMTP_HOST, SMTP_USER, SMTP_PASS). "
        "For local testing only, set OTP_DEV_CONSOLE=true in .env."
    )


def notify_new_enquiry_email(name, business, phone, email, interest, message, restaurant_name="TablePilot Pro"):
    """Best-effort real email alert to ADMIN_EMAIL when a website enquiry arrives."""
    if not (smtp_configured() and ADMIN_EMAIL):
        return False
    subject = f"New {restaurant_name} enquiry from {name}"
    body = (
        f"New website enquiry received:\n\n"
        f"Name:       {name}\n"
        f"Restaurant: {business or '—'}\n"
        f"Phone:      {phone}\n"
        f"Email:      {email or '—'}\n"
        f"Interest:   {interest}\n"
        f"Message:    {message or '—'}\n"
    )
    send_email(ADMIN_EMAIL, subject, body)
    return True
