#!/usr/bin/env python3
"""Production web server for Habs GCSE Vocab List (2028 Exam)."""

import base64
import datetime
import email.mime.multipart
import email.mime.text
import email.utils
import http.cookies
import http.server
import json
import os
import pathlib
import re
import secrets
import shutil
import smtplib
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import unicodedata
import urllib.parse
import urllib.request
import uuid
import xml.etree.ElementTree as ET
import zipfile

BASE_DIR = pathlib.Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
DATA_DIR = pathlib.Path(os.environ.get("DATA_DIR", str(BASE_DIR / "data")))
EMAIL_OUTBOX_DIR = DATA_DIR / "sent_emails"
DB_PATH = DATA_DIR / "user_progress.db"
VOCAB_PATH = BASE_DIR / "data" / "vocab_data.json"
VISION_OCR_BIN = BASE_DIR / "bin" / "vision_ocr"

SESSION_COOKIE = "habs_latin_session"
ALLOWED_EMAIL_DOMAIN = "@habselstree.org.uk"


def load_dotenv():
    env_file = BASE_DIR / ".env"
    if not env_file.exists():
        return
    for raw in env_file.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


load_dotenv()
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8788"))
IS_PUBLIC_DEPLOY = (
    os.environ.get("PUBLIC_MODE", "").lower() in {"1", "true", "yes"}
    or bool(os.environ.get("RENDER"))
    or bool(os.environ.get("RAILWAY_ENVIRONMENT"))
    or bool(os.environ.get("FLY_APP_NAME"))
)

with open(VOCAB_PATH, "r", encoding="utf-8") as f:
    VOCAB_PAYLOAD = json.load(f)
WORDS = VOCAB_PAYLOAD["words"]


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc)


def utc_now_iso():
    return utc_now().replace(microsecond=0).isoformat()


def init_db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    EMAIL_OUTBOX_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'student',
            email TEXT,
            verified INTEGER NOT NULL DEFAULT 0,
            accepted_terms_at TEXT,
            created_at TEXT NOT NULL
        )
        """
    )
    existing_cols = {row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
    if "email" not in existing_cols:
        conn.execute("ALTER TABLE users ADD COLUMN email TEXT")
    if "verified" not in existing_cols:
        conn.execute("ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0")
    if "accepted_terms_at" not in existing_cols:
        conn.execute("ALTER TABLE users ADD COLUMN accepted_terms_at TEXT")

    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS verification_codes (
            email TEXT PRIMARY KEY,
            code TEXT NOT NULL,
            name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'student',
            expires_at TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS user_state (
            user_id TEXT PRIMARY KEY,
            state_json TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS saved_papers (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            shared INTEGER NOT NULL DEFAULT 0,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            scheduled_date TEXT NOT NULL,
            word_ids_json TEXT NOT NULL,
            config_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
        """
    )
    conn.commit()
    conn.close()


# ==================== SESSIONS & AUTH ====================
def create_session(user_id: str) -> str:
    token = secrets.token_urlsafe(32)
    now = utc_now()
    expires = (now + datetime.timedelta(days=30)).replace(microsecond=0).isoformat()
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        "INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        (token, user_id, now.replace(microsecond=0).isoformat(), expires),
    )
    conn.commit()
    conn.close()
    return token


def revoke_session(token: str):
    if not token:
        return
    conn = sqlite3.connect(DB_PATH)
    conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
    conn.commit()
    conn.close()


def get_user_by_session(token: str):
    if not token:
        return None
    conn = sqlite3.connect(DB_PATH)
    row = conn.execute(
        """
        SELECT u.id, u.name, u.role, u.email, u.verified, s.expires_at
        FROM sessions s
        JOIN users u ON s.user_id = u.id
        WHERE s.token = ?
        """,
        (token,),
    ).fetchone()
    conn.close()
    if not row:
        return None
    uid, name, role, em, verified, expires_at = row
    if utc_now_iso() > expires_at:
        revoke_session(token)
        return None
    return {
        "id": uid,
        "name": name,
        "role": role,
        "email": em or "",
        "verified": bool(verified),
    }


def normalize_habs_email(raw_email: str) -> str:
    em = (raw_email or "").strip().lower()
    if not re.match(r"^[a-z0-9._%+-]+@habselstree\.org\.uk$", em):
        raise ValueError("Please enter a valid @habselstree.org.uk email address.")
    return em


def infer_name_from_email(em: str) -> str:
    local = em.split("@", 1)[0]
    parts = [p for p in re.split(r"[._-]+", local) if p and not p.isdigit()]
    if not parts:
        return "Scholar"
    return " ".join(p.capitalize() for p in parts[:2])


def build_verification_email(recipient_email: str, display_name: str, code: str, role: str):
    first_name = (display_name.split() or ["Scholar"])[0]
    role_greeting = (
        "Thank you for signing in to set class vocab lists, Wednesday tests, and exams."
        if role == "teacher"
        else "Welcome to your GCSE 2028 Latin revision space."
    )
    subject = f"Salve {first_name}! Your Habs Classics App verification code: {code}"

    plain_text = (
        f"Salve {first_name},\n\n"
        f"{role_greeting}\n\n"
        f"Use the 6-digit verification code below to verify your {recipient_email} account on Habs GCSE Vocab List (2028 Exam):\n\n"
        f"    {code}\n\n"
        f"This code expires in 15 minutes.\n\n"
        f"Privacy note: Your vocabulary progress, Wednesday tests, and uploaded study sheets stay private to your account and are never shared with external AI training services.\n\n"
        f"Bene vale,\n"
        f"Habs Classics App\n"
    )

    html_body = f"""<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px;background:#0d0d0f;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <div style="max-width:540px;margin:0 auto;background:#141417;border:1px solid #28282e;border-radius:12px;padding:32px 30px;">
    <div style="font-size:13px;letter-spacing:0.06em;text-transform:uppercase;color:#8cb4ff;font-weight:600;margin-bottom:8px;">Habs Classics App</div>
    <h1 style="margin:0 0 14px;font-family:Georgia,serif;font-weight:400;font-size:30px;color:#ffffff;">Salve, {first_name}</h1>
    <p style="margin:0 0 18px;font-size:15.5px;line-height:1.6;color:#c8c8d0;">
      {role_greeting} Enter this 6-digit code to finish signing in with <strong style="color:#ffffff;">{recipient_email}</strong> on <em>Habs GCSE Vocab List (2028 Exam)</em>:
    </p>
    <div style="margin:22px 0;padding:18px;background:#0b0b0d;border:1px solid #35353d;border-radius:10px;text-align:center;">
      <div style="font-size:34px;font-weight:700;letter-spacing:0.24em;color:#ffffff;padding-left:0.24em;">{code}</div>
      <div style="margin-top:8px;font-size:13px;color:#8a8a96;">Valid for 15 minutes</div>
    </div>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.55;color:#9b9ba6;">
      Your vocabulary progress, Wednesday tests, and study uploads remain private to your profile and are processed strictly in line with school data guidelines.
    </p>
    <div style="border-top:1px solid #25252b;padding-top:16px;font-size:14px;color:#c8c8d0;">
      Bene vale,<br />
      <strong style="color:#ffffff;">Habs Classics App</strong>
    </div>
  </div>
</body>
</html>"""
    return subject, plain_text, html_body


def build_tls_context():
    for ca in ("/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt"):
        if os.path.exists(ca):
            return ssl.create_default_context(cafile=ca)
    return ssl.create_default_context()


def get_mail_config_summary():
    resend_key = os.environ.get("RESEND_API_KEY", "").strip()
    smtp_host = os.environ.get("SMTP_HOST", "").strip()
    smtp_user = os.environ.get("SMTP_USER", "").strip()
    smtp_pass = os.environ.get("SMTP_PASS", "").strip()
    smtp_port = os.environ.get("SMTP_PORT", "587").strip() or "587"
    from_email = os.environ.get("SMTP_FROM_EMAIL", "").strip() or os.environ.get("RESEND_FROM", "").strip() or smtp_user

    if resend_key:
        return {
            "configured": True,
            "provider": "resend",
            "host": "api.resend.com",
            "port": "443",
            "user": "",
            "fromEmail": os.environ.get("RESEND_FROM", "onboarding@resend.dev").strip(),
            "publicMode": IS_PUBLIC_DEPLOY,
        }
    if smtp_host and smtp_user and smtp_pass:
        return {
            "configured": True,
            "provider": "smtp",
            "host": smtp_host,
            "port": smtp_port,
            "user": smtp_user,
            "fromEmail": from_email,
            "publicMode": IS_PUBLIC_DEPLOY,
        }
    return {
        "configured": False,
        "provider": "none",
        "host": smtp_host or "smtp.gmail.com",
        "port": smtp_port,
        "user": smtp_user,
        "fromEmail": from_email,
        "publicMode": IS_PUBLIC_DEPLOY,
    }


def save_mail_config(cfg: dict):
    provider = (cfg.get("provider") or "smtp").strip().lower()
    env_lines = ["# Habs Classics App email delivery settings (private, do not commit)"]

    if provider == "resend":
        api_key = (cfg.get("resendApiKey") or os.environ.get("RESEND_API_KEY", "")).strip()
        resend_from = (cfg.get("fromEmail") or "onboarding@resend.dev").strip()
        if not api_key:
            raise ValueError("Please enter your Resend API key (starts with re_).")
        os.environ["RESEND_API_KEY"] = api_key
        os.environ["RESEND_FROM"] = resend_from
        os.environ.pop("SMTP_HOST", None)
        os.environ.pop("SMTP_USER", None)
        os.environ.pop("SMTP_PASS", None)
        env_lines.append(f"RESEND_API_KEY={api_key}")
        env_lines.append(f"RESEND_FROM={resend_from}")
    else:
        host = (cfg.get("host") or "").strip()
        port = str(cfg.get("port") or "587").strip()
        user = (cfg.get("user") or "").strip()
        pw = (cfg.get("password") or os.environ.get("SMTP_PASS", "")).strip()
        from_email = (cfg.get("fromEmail") or user).strip()
        if not host or not user or not pw:
            raise ValueError("Please enter SMTP host, email address, and app password.")
        os.environ["SMTP_HOST"] = host
        os.environ["SMTP_PORT"] = port
        os.environ["SMTP_USER"] = user
        os.environ["SMTP_PASS"] = pw
        os.environ["SMTP_FROM_EMAIL"] = from_email
        os.environ.pop("RESEND_API_KEY", None)
        env_lines.append(f"SMTP_HOST={host}")
        env_lines.append(f"SMTP_PORT={port}")
        env_lines.append(f"SMTP_USER={user}")
        env_lines.append(f"SMTP_PASS={pw}")
        env_lines.append(f"SMTP_FROM_EMAIL={from_email}")

    env_path = BASE_DIR / ".env"
    env_path.write_text("\n".join(env_lines) + "\n", encoding="utf-8")
    try:
        os.chmod(env_path, 0o600)
    except Exception:
        pass
    return get_mail_config_summary()


def send_or_stage_verification_email(recipient_email: str, display_name: str, code: str, role: str):
    subject, plain_text, html_body = build_verification_email(recipient_email, display_name, code, role)
    tls_ctx = build_tls_context()

    # Live Option 1: Resend API
    resend_key = os.environ.get("RESEND_API_KEY", "").strip()
    if resend_key:
        resend_from_addr = os.environ.get("RESEND_FROM", "onboarding@resend.dev").strip()
        from_header = f"Habs Classics App <{resend_from_addr}>" if "<" not in resend_from_addr else resend_from_addr
        payload = json.dumps(
            {
                "from": from_header,
                "to": [recipient_email],
                "subject": subject,
                "html": html_body,
                "text": plain_text,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            "https://api.resend.com/emails",
            data=payload,
            headers={
                "Authorization": f"Bearer {resend_key}",
                "Content-Type": "application/json",
                "User-Agent": "HabsClassicsApp/1.0",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, context=tls_ctx, timeout=15) as resp:
                if 200 <= resp.status < 300:
                    return {
                        "deliveryMode": "live_email",
                        "provider": "Resend",
                        "fromHeader": "Habs Classics App",
                        "subject": subject,
                        "previewHtml": None,
                    }
        except urllib.error.HTTPError as he:
            detail = he.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"Resend email error ({he.code}): {detail[:220]}")

    # Live Option 2: SMTP (Gmail App Password, Outlook/Office 365, Brevo, etc.)
    smtp_host = os.environ.get("SMTP_HOST", "").strip()
    smtp_port = int(os.environ.get("SMTP_PORT", "587") or "587")
    smtp_user = os.environ.get("SMTP_USER", "").strip()
    smtp_pass = os.environ.get("SMTP_PASS", "").strip()
    from_email = os.environ.get("SMTP_FROM_EMAIL", smtp_user or "classics-app@habselstree.org.uk").strip()
    from_header = email.utils.formataddr(("Habs Classics App", from_email))

    if smtp_host and smtp_user and smtp_pass:
        msg = email.mime.multipart.MIMEMultipart("alternative")
        msg["Subject"] = subject
        msg["From"] = from_header
        msg["To"] = recipient_email
        msg.attach(email.mime.text.MIMEText(plain_text, "plain", "utf-8"))
        msg.attach(email.mime.text.MIMEText(html_body, "html", "utf-8"))
        try:
            if smtp_port == 465:
                with smtplib.SMTP_SSL(smtp_host, smtp_port, context=tls_ctx, timeout=15) as server:
                    server.login(smtp_user, smtp_pass)
                    server.sendmail(from_email, [recipient_email], msg.as_string())
            else:
                with smtplib.SMTP(smtp_host, smtp_port, timeout=15) as server:
                    server.ehlo()
                    server.starttls(context=tls_ctx)
                    server.ehlo()
                    server.login(smtp_user, smtp_pass)
                    server.sendmail(from_email, [recipient_email], msg.as_string())
        except smtplib.SMTPAuthenticationError:
            raise RuntimeError(
                "SMTP login rejected. For Gmail, use a 16-character Google App Password (not your regular password)."
            )
        except Exception as exc:
            raise RuntimeError(f"SMTP send failed: {exc}")

        return {
            "deliveryMode": "live_email",
            "provider": smtp_host,
            "fromHeader": "Habs Classics App",
            "subject": subject,
            "previewHtml": None,
        }

    # On public deployment, refuse silent unconfigured preview unless explicitly allowed
    if IS_PUBLIC_DEPLOY:
        raise RuntimeError(
            "Email delivery is not configured on this server yet. Add SMTP_HOST / SMTP_USER / SMTP_PASS (or RESEND_API_KEY) in your hosting Environment Variables."
        )

    # Local dev preview fallback
    EMAIL_OUTBOX_DIR.mkdir(parents=True, exist_ok=True)
    safe_ts = utc_now().strftime("%Y%m%d_%H%M%S")
    safe_user = re.sub(r"[^a-z0-9]+", "_", recipient_email.split("@")[0])
    (EMAIL_OUTBOX_DIR / f"verify_{safe_user}_{safe_ts}.html").write_text(html_body, encoding="utf-8")
    return {
        "deliveryMode": "local_preview",
        "provider": "none",
        "fromHeader": "Habs Classics App",
        "subject": subject,
        "previewHtml": html_body,
    }


def request_login_code(raw_email: str, raw_name: str, role: str, accepted_terms: bool):
    if not accepted_terms:
        raise ValueError("Please tick the Terms & Data Policy box before signing in.")
    em = normalize_habs_email(raw_email)
    clean_name = re.sub(r"\s+", " ", (raw_name or "").strip())[:40] or infer_name_from_email(em)
    clean_role = "teacher" if role == "teacher" else "student"

    conn = sqlite3.connect(DB_PATH)
    existing = conn.execute("SELECT name, role FROM users WHERE LOWER(email) = ?", (em,)).fetchone()
    if existing and not (raw_name or "").strip():
        clean_name = existing[0]
        clean_role = existing[1]

    code = f"{secrets.randbelow(1000000):06d}"
    now = utc_now()
    expires = (now + datetime.timedelta(minutes=15)).replace(microsecond=0).isoformat()
    conn.execute(
        """
        INSERT INTO verification_codes (email, code, name, role, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(email) DO UPDATE SET
            code = excluded.code,
            name = excluded.name,
            role = excluded.role,
            expires_at = excluded.expires_at,
            created_at = excluded.created_at
        """,
        (em, code, clean_name, clean_role, expires, now.replace(microsecond=0).isoformat()),
    )
    conn.commit()
    conn.close()

    delivery = send_or_stage_verification_email(em, clean_name, code, clean_role)
    return {"email": em, "name": clean_name, "role": clean_role, **delivery}


def verify_login_code(raw_email: str, raw_code: str):
    em = normalize_habs_email(raw_email)
    code = re.sub(r"\s+", "", raw_code or "")
    if not re.match(r"^\d{6}$", code):
        raise ValueError("Please enter the 6-digit verification code.")

    conn = sqlite3.connect(DB_PATH)
    row = conn.execute(
        "SELECT code, name, role, expires_at FROM verification_codes WHERE email = ?",
        (em,),
    ).fetchone()
    if not row:
        conn.close()
        raise ValueError("No active verification code for this email. Please request a new code.")

    stored_code, name, role, expires_at = row
    if stored_code != code:
        conn.close()
        raise ValueError("That verification code does not match. Please check your email and try again.")
    if utc_now_iso() > expires_at:
        conn.close()
        raise ValueError("That code has expired. Please request a fresh code.")

    now = utc_now_iso()
    existing = conn.execute("SELECT id FROM users WHERE LOWER(email) = ?", (em,)).fetchone()
    if existing:
        uid = existing[0]
        conn.execute(
            "UPDATE users SET verified = 1, accepted_terms_at = ?, name = ?, role = ? WHERE id = ?",
            (now, name, role, uid),
        )
    else:
        uid = "u-" + uuid.uuid4().hex[:10]
        conn.execute(
            "INSERT INTO users (id, name, role, email, verified, accepted_terms_at, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)",
            (uid, name, role, em, now, now),
        )
    conn.execute("DELETE FROM verification_codes WHERE email = ?", (em,))
    conn.commit()
    conn.close()

    token = create_session(uid)
    user_obj = {"id": uid, "name": name, "role": role, "email": em, "verified": True}
    return user_obj, token


# ==================== USER DATA & CLASS SUMMARY ====================
def list_class_stats_for_teacher():
    conn = sqlite3.connect(DB_PATH)
    rows = conn.execute(
        """
        SELECT u.id, u.name, u.role, u.email, u.verified, u.created_at, s.state_json, s.updated_at
        FROM users u
        LEFT JOIN user_state s ON u.id = s.user_id
        WHERE u.verified = 1
        ORDER BY u.name ASC
        """
    ).fetchall()
    conn.close()

    result = []
    for uid, name, role, em, verified, created_at, state_json, updated_at in rows:
        mastered = 0
        tests_taken = 0
        sessions_done = 0
        last_score = None
        if state_json:
            try:
                st = json.loads(state_json)
                for ws in st.get("wordStats", {}).values():
                    if ws.get("level", 0) >= 3:
                        mastered += 1
                hist = st.get("testHistory", [])
                tests_taken = len(hist)
                if hist:
                    last_score = hist[0].get("percent")
                sessions_done = len(st.get("revisionLog", []))
            except Exception:
                pass
        result.append(
            {
                "id": uid,
                "name": name,
                "role": role,
                "email": em or "",
                "verified": bool(verified),
                "masteredCount": mastered,
                "testsTaken": tests_taken,
                "sessionsDone": sessions_done,
                "lastScore": last_score,
            }
        )
    return result


def delete_account(uid: str):
    conn = sqlite3.connect(DB_PATH)
    conn.execute("DELETE FROM sessions WHERE user_id = ?", (uid,))
    conn.execute("DELETE FROM user_state WHERE user_id = ?", (uid,))
    conn.execute("DELETE FROM saved_papers WHERE owner_id = ?", (uid,))
    conn.execute("DELETE FROM users WHERE id = ?", (uid,))
    conn.commit()
    conn.close()


def get_user_state(uid: str):
    conn = sqlite3.connect(DB_PATH)
    row = conn.execute("SELECT state_json FROM user_state WHERE user_id = ?", (uid,)).fetchone()
    conn.close()
    if row:
        try:
            return json.loads(row[0])
        except Exception:
            return {}
    return {}


def save_user_state(uid: str, state_obj):
    now = utc_now_iso()
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """
        INSERT INTO user_state (user_id, state_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
        """,
        (uid, json.dumps(state_obj, ensure_ascii=False), now),
    )
    conn.commit()
    conn.close()


# ==================== SAVED EXAMS & WEDNESDAY TESTS ====================
def list_saved_papers(user_id: str):
    conn = sqlite3.connect(DB_PATH)
    if user_id:
        rows = conn.execute(
            """
            SELECT p.id, p.owner_id, u.name, p.shared, p.kind, p.name, p.scheduled_date,
                   p.word_ids_json, p.config_json, p.created_at, p.updated_at
            FROM saved_papers p
            LEFT JOIN users u ON p.owner_id = u.id
            WHERE p.owner_id = ? OR p.shared = 1
            ORDER BY p.scheduled_date ASC, p.updated_at DESC
            """,
            (user_id,),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT p.id, p.owner_id, u.name, p.shared, p.kind, p.name, p.scheduled_date,
                   p.word_ids_json, p.config_json, p.created_at, p.updated_at
            FROM saved_papers p
            LEFT JOIN users u ON p.owner_id = u.id
            WHERE p.shared = 1
            ORDER BY p.scheduled_date ASC, p.updated_at DESC
            """
        ).fetchall()
    conn.close()

    papers = []
    for row in rows:
        pid, owner_id, owner_name, shared, kind, name, sched, wjson, cjson, cat, uat = row
        try:
            word_ids = json.loads(wjson)
        except Exception:
            word_ids = []
        try:
            config = json.loads(cjson)
        except Exception:
            config = {}
        papers.append(
            {
                "id": pid,
                "ownerId": owner_id,
                "ownerName": owner_name or "Class",
                "shared": bool(shared),
                "kind": kind,
                "name": name,
                "scheduledDate": sched,
                "wordIds": word_ids,
                "config": config,
                "createdAt": cat,
                "updatedAt": uat,
            }
        )
    return papers


def upsert_saved_paper(owner_id: str, payload: dict):
    pid = (payload.get("id") or "").strip() or ("p-" + uuid.uuid4().hex[:10])
    shared = 1 if payload.get("shared") else 0
    kind = "exam" if payload.get("kind") == "exam" else "wednesday"
    name = re.sub(r"\s+", " ", (payload.get("name") or "").strip())[:90]
    if not name:
        raise ValueError("Please give this test or exam a name.")
    scheduled_date = (payload.get("scheduledDate") or "").strip()
    word_ids = sorted({int(x) for x in (payload.get("wordIds") or []) if 1 <= int(x) <= 450})
    if not word_ids:
        raise ValueError("Select or scan at least one official OCR GCSE word.")
    config = payload.get("config") or {}
    now = utc_now_iso()

    conn = sqlite3.connect(DB_PATH)
    existing = conn.execute("SELECT owner_id, created_at FROM saved_papers WHERE id = ?", (pid,)).fetchone()
    if existing and existing[0] != owner_id:
        conn.close()
        raise PermissionError("You can only edit papers that you created.")
    created_at = existing[1] if existing else now
    conn.execute(
        """
        INSERT INTO saved_papers (id, owner_id, shared, kind, name, scheduled_date, word_ids_json, config_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            shared = excluded.shared,
            kind = excluded.kind,
            name = excluded.name,
            scheduled_date = excluded.scheduled_date,
            word_ids_json = excluded.word_ids_json,
            config_json = excluded.config_json,
            updated_at = excluded.updated_at
        """,
        (pid, owner_id, shared, kind, name, scheduled_date, json.dumps(word_ids), json.dumps(config, ensure_ascii=False), created_at, now),
    )
    conn.commit()
    conn.close()
    return pid


def delete_saved_paper(pid: str, owner_id: str):
    conn = sqlite3.connect(DB_PATH)
    row = conn.execute("SELECT owner_id FROM saved_papers WHERE id = ?", (pid,)).fetchone()
    if row and row[0] != owner_id:
        conn.close()
        raise PermissionError("You can only delete papers that you created.")
    conn.execute("DELETE FROM saved_papers WHERE id = ?", (pid,))
    conn.commit()
    conn.close()


# ==================== CROSS-PLATFORM PHOTO / FILE OCR MATCHER ====================
def strip_macrons(text: str) -> str:
    norm = unicodedata.normalize("NFD", text or "")
    return "".join(ch for ch in norm if unicodedata.category(ch) != "Mn")


def ocr_confusable_norm(word: str) -> str:
    w = strip_macrons(word).lower()
    w = w.replace("0", "o").replace("1", "i").replace("vv", "w")
    w = w.replace("rn", "m").replace("j", "i")
    w = re.sub(r"[^a-z]", "", w)
    return w


def levenshtein_bounded(a: str, b: str, max_dist: int) -> int:
    if abs(len(a) - len(b)) > max_dist:
        return max_dist + 1
    if a == b:
        return 0
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        curr = [i]
        min_row = i
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            val = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            curr.append(val)
            if val < min_row:
                min_row = val
        if min_row > max_dist:
            return max_dist + 1
        prev = curr
    return prev[-1]


GRAMMAR_NOISE = {
    "ablative", "accusative", "dative", "genitive", "indeclinable", "plural",
    "singular", "subjunctive", "indicative", "superlative", "adverb", "prefix",
    "used", "also", "with", "verbs", "compounds", "home", "rome", "at", "in",
    "and", "sum", "verb", "noun", "adjective", "preposition", "pronoun",
    "conjunction", "deponent", "irregular", "particle", "english", "latin",
    "meaning", "vocab", "vocabulary", "test", "exam", "wednesday", "week",
    "list", "gcse", "ocr", "page", "name", "date", "score", "marks", "learn",
}

ENGLISH_STOPWORDS = {
    "the", "and", "for", "from", "with", "into", "onto", "that", "this", "then",
    "when", "where", "what", "who", "how", "why", "not", "all", "one", "two",
    "some", "more", "most", "very", "much", "many", "also", "too", "out", "off",
    "over", "under", "down", "back", "away", "here", "there", "now", "well",
    "good", "bad", "big", "new", "old", "man", "men", "day", "way", "make",
    "take", "give", "come", "have", "hold", "find", "know", "look", "see",
    "say", "tell", "ask", "call", "keep", "put", "set", "run", "try", "use",
    "work", "live", "love", "like", "want", "feel", "seem", "hear", "read",
    "write", "send", "lead", "bring", "carry", "leave", "turn", "move", "stand",
    "sit", "lie", "fall", "die", "kill", "eat", "drink", "sleep", "walk",
    "learn", "test", "exam", "vocab", "latin", "english", "list", "words",
    "study", "class", "sheet", "homework", "wednesday", "monday", "tuesday",
    "thursday", "friday", "page", "section", "part", "noun", "verb", "adverb",
    "adjective", "pronoun", "preposition", "conjunction", "plural", "singular",
}

AMBIGUOUS_LATIN = {
    "a", "ab", "ac", "ad", "an", "ars", "cum", "cur", "de", "do", "dum", "e",
    "ea", "ego", "eo", "et", "ex", "hic", "iam", "ibi", "id", "idem", "in",
    "ira", "ire", "is", "ita", "ius", "lux", "me", "mei", "mos", "mox", "nam",
    "ne", "nec", "non", "nos", "num", "pax", "per", "pes", "plus", "post",
    "pro", "qui", "quo", "re", "res", "rex", "se", "sed", "si", "sic", "spes",
    "sto", "sub", "sui", "sum", "tam", "te", "tot", "tu", "tui", "tum", "ubi",
    "ut", "via", "vir", "vis", "vos", "vox",
}


def build_matcher_indices():
    unambig_latin = {}
    grammar_forms = {}
    headword_all = {}
    english_exact = {}
    fuzzy_candidates = []
    seen_fuzzy = set()

    for w in WORDS:
        wid = w["id"]
        lat_clean = strip_macrons(w["latin"].lower())
        lat_parts = [p.strip(" -?!.,()") for p in re.split(r"[,/]|(?:\.\.\.)", lat_clean) if p.strip(" -?!.,()")]
        for lp in lat_parts:
            headword_all.setdefault(lp, []).append(wid)
            if len(lp) >= 3 and lp not in AMBIGUOUS_LATIN and " " not in lp:
                unambig_latin.setdefault(lp, []).append(wid)
            if len(lp) >= 5 and " " not in lp:
                nl = ocr_confusable_norm(lp)
                if (nl, wid) not in seen_fuzzy:
                    seen_fuzzy.add((nl, wid))
                    fuzzy_candidates.append((nl, lp, wid))

        gram_clean = re.sub(r"\([^)]*\)", " ", strip_macrons(w["grammar"].lower()))
        for gp in re.split(r"[^a-z]+", gram_clean):
            if len(gp) >= 4 and gp not in GRAMMAR_NOISE and gp not in AMBIGUOUS_LATIN:
                grammar_forms.setdefault(gp, []).append(wid)
                if len(gp) >= 6:
                    ng = ocr_confusable_norm(gp)
                    if (ng, wid) not in seen_fuzzy:
                        seen_fuzzy.add((ng, wid))
                        fuzzy_candidates.append((ng, gp, wid))

        eng_clean = re.sub(r"\([^)]*\)", "", w["english"].lower())
        for ep in re.split(r"[,;/]", eng_clean):
            ep_s = re.sub(r"\s+", " ", ep.strip(" ?!."))
            if len(ep_s) >= 3:
                english_exact.setdefault(ep_s, []).append(wid)

    return unambig_latin, grammar_forms, headword_all, english_exact, fuzzy_candidates


UNAMBIG_LATIN, GRAMMAR_FORMS, HEADWORD_ALL, ENGLISH_EXACT, FUZZY_CANDS = build_matcher_indices()


def disambiguate_homographs(cands, line_low):
    if len(cands) <= 1:
        return cands
    narrowed = []
    for wid in cands:
        w = WORDS[wid - 1]
        if (
            (w["pos"] and w["pos"].lower() in line_low)
            or any(seg.strip() in line_low for seg in w["english"].lower().split(",") if len(seg.strip()) >= 3)
            or ("ablative" in line_low and "ablative" in w["grammar"].lower())
            or ("accusative" in line_low and "accusative" in w["grammar"].lower())
            or ("subjunctive" in line_low and "subjunctive" in w["grammar"].lower())
            or ("indicative" in line_low and "indicative" in w["grammar"].lower())
        ):
            narrowed.append(wid)
    return narrowed if narrowed else cands


def match_ocr_words_detailed(raw_text: str):
    if not raw_text or not raw_text.strip():
        return [], []
    norm_text = strip_macrons(raw_text)
    best_match = {}
    PRIORITY = {"exact": 4, "grammar": 3, "english": 2, "fuzzy": 1}

    def record(id_list, match_type, token):
        prio = PRIORITY[match_type]
        for wid in id_list:
            cur = best_match.get(wid)
            if cur is None or prio > cur["priority"]:
                best_match[wid] = {"id": wid, "matchType": match_type, "matchedToken": token, "priority": prio}

    lines = [ln.strip() for ln in re.split(r"[\r\n]+", norm_text) if ln.strip()]
    for line in lines:
        low = line.lower()
        if "poenas do" in low or "poenas dare" in low:
            record([293], "exact", "poenas do")
        if re.search(r"\balii\b.*\balii\b", low):
            record([13], "exact", "alii ... alii")
        if re.search(r"\bet\s*\.\.\.\s*et\b", low):
            record([119], "exact", "et ... et")
        if "nonne" in low:
            record([253], "exact", "nonne")

        line_matched_latin = False
        cells = [c.strip(" -•*0123456789.)(\t\"'") for c in re.split(r"[\t|:]|\s+-\s+|\s+=\s+", low)]
        if cells and cells[0]:
            first = cells[0].strip(" ?!")
            csv_first = first.split(",")[0].strip(" ?!\"'")
            for cand in (first, csv_first):
                if cand in HEADWORD_ALL:
                    record(disambiguate_homographs(HEADWORD_ALL[cand], low), "exact", cand)
                    line_matched_latin = True

        for raw_tok in re.findall(r"[a-zA-Z01]+", low):
            tok = re.sub(r"[^a-z]", "", raw_tok)
            if tok in UNAMBIG_LATIN:
                record(disambiguate_homographs(UNAMBIG_LATIN[tok], low), "exact", tok)
                line_matched_latin = True
                continue
            if tok in GRAMMAR_FORMS:
                record(GRAMMAR_FORMS[tok], "grammar", tok)
                line_matched_latin = True
                continue

            norm_tok = ocr_confusable_norm(raw_tok)
            if len(norm_tok) >= 5 and norm_tok not in GRAMMAR_NOISE and norm_tok not in ENGLISH_STOPWORDS:
                max_d = 1 if len(norm_tok) <= 7 else 2
                best_d = max_d + 1
                best_wids = []
                for cand_norm, _cand_raw, wid in FUZZY_CANDS:
                    if abs(len(cand_norm) - len(norm_tok)) > max_d:
                        continue
                    if cand_norm[0] != norm_tok[0] and not ({cand_norm[0], norm_tok[0]} <= {"i", "l"}):
                        continue
                    d = levenshtein_bounded(norm_tok, cand_norm, max_d)
                    if d < best_d:
                        best_d = d
                        best_wids = [wid]
                    elif d == best_d and d <= max_d and wid not in best_wids:
                        best_wids.append(wid)
                if best_d <= max_d and len(best_wids) <= 2:
                    record(best_wids, "exact" if best_d == 0 else "fuzzy", raw_tok)
                    line_matched_latin = True

        if not line_matched_latin:
            for cell in cells:
                clean_cell = re.sub(r"\s+", " ", cell.strip(" ?!."))
                for ep in re.split(r"[,;/]", clean_cell):
                    ep_s = ep.strip()
                    if ep_s in ENGLISH_EXACT and (len(ep_s) >= 5 or " " in ep_s) and ep_s not in ENGLISH_STOPWORDS:
                        record(ENGLISH_EXACT[ep_s], "english", ep_s)

        alpha_tokens = re.findall(r"[a-z]+", low)
        cleaned_line = re.sub(r"^[\d.)•\-\s]+", "", low).strip(" ?!.")
        if len(alpha_tokens) == 1 and alpha_tokens[0] in HEADWORD_ALL:
            record(disambiguate_homographs(HEADWORD_ALL[alpha_tokens[0]], low), "exact", alpha_tokens[0])
        elif not line_matched_latin and len(alpha_tokens) <= 4:
            if cleaned_line in HEADWORD_ALL:
                record(disambiguate_homographs(HEADWORD_ALL[cleaned_line], low), "exact", cleaned_line)
            elif cleaned_line in ENGLISH_EXACT and cleaned_line not in ENGLISH_STOPWORDS:
                record(ENGLISH_EXACT[cleaned_line], "english", cleaned_line)

    details = [
        {"id": m["id"], "matchType": m["matchType"], "matchedToken": m["matchedToken"]}
        for m in sorted(best_match.values(), key=lambda x: x["id"])
    ]
    return [d["id"] for d in details], details


def extract_xlsx_text(raw_bytes: bytes) -> str:
    with tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False) as tf:
        tf.write(raw_bytes)
        tmp_path = tf.name
    try:
        out_lines = []
        with zipfile.ZipFile(tmp_path) as z:
            ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
            shared = []
            if "xl/sharedStrings.xml" in z.namelist():
                ss = ET.fromstring(z.read("xl/sharedStrings.xml"))
                shared = ["".join(t.text or "" for t in si.findall(".//m:t", ns)) for si in ss.findall("m:si", ns)]
            for name in sorted(z.namelist()):
                if name.startswith("xl/worksheets/sheet") and name.endswith(".xml"):
                    root = ET.fromstring(z.read(name))
                    for row in root.findall(".//m:sheetData/m:row", ns):
                        row_vals = []
                        for c in row.findall("m:c", ns):
                            t = c.attrib.get("t")
                            v_el = c.find("m:v", ns)
                            if v_el is not None and v_el.text is not None:
                                row_vals.append(shared[int(v_el.text)] if t == "s" else v_el.text)
                        if any(x.strip() for x in row_vals):
                            out_lines.append("\t".join(row_vals))
        return "\n".join(out_lines)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def extract_docx_text(raw_bytes: bytes) -> str:
    with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as tf:
        tf.write(raw_bytes)
        tmp_path = tf.name
    try:
        with zipfile.ZipFile(tmp_path) as z:
            if "word/document.xml" not in z.namelist():
                return ""
            root = ET.fromstring(z.read("word/document.xml"))
            paras = []
            for p in root.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}p"):
                line = "".join(t.text or "" for t in p.iter("{http://schemas.openxmlformats.org/wordprocessingml/2006/main}t")).strip()
                if line:
                    paras.append(line)
            return "\n".join(paras)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def extract_image_or_pdf_text(raw_bytes: bytes, ext: str) -> str:
    suffix = ext if ext.startswith(".") else f".{ext}"
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tf:
        tf.write(raw_bytes)
        tmp_path = tf.name
    try:
        # Path 1: macOS Native Apple Vision OCR (when running on macOS)
        if sys.platform == "darwin" and VISION_OCR_BIN.exists():
            proc = subprocess.run([str(VISION_OCR_BIN), tmp_path, str(VOCAB_PATH)], capture_output=True, text=True, timeout=30)
            if proc.returncode == 0 and proc.stdout.strip():
                return proc.stdout

        # Path 2: Linux / Cloud server OCR (pdftotext / pdftoppm + tesseract)
        if suffix == ".pdf" and shutil.which("pdftotext"):
            proc = subprocess.run(["pdftotext", tmp_path, "-"], capture_output=True, text=True, timeout=20)
            if proc.returncode == 0 and len(proc.stdout.strip()) > 15:
                return proc.stdout
            if shutil.which("pdftoppm") and shutil.which("tesseract"):
                with tempfile.TemporaryDirectory() as td:
                    subprocess.run(["pdftoppm", "-png", "-r", "220", "-l", "8", tmp_path, os.path.join(td, "page")], check=False, timeout=25)
                    texts = []
                    for img in sorted(pathlib.Path(td).glob("page*.png")):
                        tproc = subprocess.run(["tesseract", str(img), "stdout", "--psm", "6"], capture_output=True, text=True, timeout=20)
                        if tproc.returncode == 0:
                            texts.append(tproc.stdout)
                    return "\n".join(texts)

        if shutil.which("tesseract"):
            tproc = subprocess.run(["tesseract", tmp_path, "stdout", "--psm", "6"], capture_output=True, text=True, timeout=25)
            if tproc.returncode == 0:
                return tproc.stdout

        return ""
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


# ==================== HTTP SERVER ====================
class VocabRequestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def log_message(self, fmt, *args):
        sys.stdout.write("[Habs Classics] " + (fmt % args) + "\n")

    def _get_session_token(self) -> str:
        auth_h = self.headers.get("Authorization", "")
        if auth_h.startswith("Bearer "):
            return auth_h[7:].strip()
        raw_cookie = self.headers.get("Cookie", "")
        if raw_cookie:
            c = http.cookies.SimpleCookie()
            try:
                c.load(raw_cookie)
                if SESSION_COOKIE in c:
                    return c[SESSION_COOKIE].value
            except Exception:
                pass
        return ""

    def _get_current_user(self):
        return get_user_by_session(self._get_session_token())

    def _send_json(self, payload, status=200, extra_headers=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _make_cookie_header(self, token: str, clear: bool = False):
        is_https = (
            self.headers.get("X-Forwarded-Proto", "").lower() == "https"
            or IS_PUBLIC_DEPLOY
        )
        attrs = [f"{SESSION_COOKIE}={'deleted' if clear else token}", "Path=/", "HttpOnly", "SameSite=Lax"]
        if clear:
            attrs.append("Max-Age=0")
        else:
            attrs.append("Max-Age=2592000")
        if is_https:
            attrs.append("Secure")
        return ("Set-Cookie", "; ".join(attrs))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/healthz":
            self._send_json({"ok": True})
            return

        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return

        if path == "/api/auth/me":
            user = self._get_current_user()
            self._send_json(
                {
                    "ok": True,
                    "user": user,
                    "publicMode": IS_PUBLIC_DEPLOY,
                    "mailConfigured": get_mail_config_summary()["configured"],
                }
            )
            return

        if path == "/api/class-progress":
            user = self._get_current_user()
            if not user:
                self._send_json({"ok": False, "error": "Sign in first."}, status=401)
                return
            if user["role"] != "teacher":
                self._send_json({"ok": True, "users": [u for u in list_class_stats_for_teacher() if u["id"] == user["id"]]})
                return
            self._send_json({"ok": True, "users": list_class_stats_for_teacher()})
            return

        if path == "/api/state":
            user = self._get_current_user()
            if not user:
                self._send_json({"ok": True, "state": {}})
                return
            self._send_json({"ok": True, "state": get_user_state(user["id"])})
            return

        if path == "/api/papers":
            user = self._get_current_user()
            uid = user["id"] if user else ""
            self._send_json({"ok": True, "papers": list_saved_papers(uid)})
            return

        if path == "/api/mail-config":
            self._send_json({"ok": True, "config": get_mail_config_summary()})
            return

        if path == "/api/vocab":
            self._send_json(VOCAB_PAYLOAD)
            return

        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        length = int(self.headers.get("Content-Length", "0"))
        raw_body = self.rfile.read(length) if length > 0 else b"{}"

        if path == "/api/mail-config":
            if IS_PUBLIC_DEPLOY:
                self._send_json({"ok": False, "error": "Configure email settings in your hosting Environment Variables."}, status=403)
                return
            try:
                cfg = save_mail_config(json.loads(raw_body.decode("utf-8")))
                self._send_json({"ok": True, "config": cfg})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        if path == "/api/auth/request-code":
            try:
                req = json.loads(raw_body.decode("utf-8"))
                info = request_login_code(
                    req.get("email", ""),
                    req.get("name", ""),
                    req.get("role", "student"),
                    bool(req.get("acceptedTerms")),
                )
                self._send_json({"ok": True, **info})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        if path == "/api/auth/verify-code":
            try:
                req = json.loads(raw_body.decode("utf-8"))
                user, token = verify_login_code(req.get("email", ""), req.get("code", ""))
                self._send_json(
                    {"ok": True, "user": user, "token": token},
                    extra_headers=[self._make_cookie_header(token)],
                )
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        if path == "/api/auth/logout":
            revoke_session(self._get_session_token())
            self._send_json({"ok": True}, extra_headers=[self._make_cookie_header("", clear=True)])
            return

        if path == "/api/state":
            user = self._get_current_user()
            if not user:
                self._send_json({"ok": False, "error": "Sign in to sync progress."}, status=401)
                return
            try:
                save_user_state(user["id"], json.loads(raw_body.decode("utf-8")))
                self._send_json({"ok": True})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        if path == "/api/papers":
            user = self._get_current_user()
            if not user:
                self._send_json({"ok": False, "error": "Sign in with your @habselstree.org.uk email to save papers online."}, status=401)
                return
            try:
                req = json.loads(raw_body.decode("utf-8"))
                pid = upsert_saved_paper(user["id"], req)
                self._send_json({"ok": True, "id": pid, "papers": list_saved_papers(user["id"])})
            except PermissionError as pe:
                self._send_json({"ok": False, "error": str(pe)}, status=403)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        if path == "/api/extract-vocab":
            try:
                req = json.loads(raw_body.decode("utf-8"))
                filename = req.get("filename", "upload.txt")
                b64 = req.get("dataBase64", "")
                pasted_text = req.get("text", "")

                if pasted_text and not b64:
                    extracted_text = pasted_text
                else:
                    if "," in b64 and b64.strip().startswith("data:"):
                        b64 = b64.split(",", 1)[1]
                    file_bytes = base64.b64decode(b64)
                    ext = pathlib.Path(filename).suffix.lower()

                    if ext in {".txt", ".csv", ".tsv", ".md", ".json"}:
                        extracted_text = file_bytes.decode("utf-8", errors="replace")
                    elif ext == ".xlsx":
                        extracted_text = extract_xlsx_text(file_bytes)
                    elif ext == ".docx":
                        extracted_text = extract_docx_text(file_bytes)
                    elif ext in {".png", ".jpg", ".jpeg", ".webp", ".heic", ".tiff", ".bmp", ".pdf"}:
                        extracted_text = extract_image_or_pdf_text(file_bytes, ext)
                    else:
                        extracted_text = file_bytes.decode("utf-8", errors="replace")

                matched_ids, details = match_ocr_words_detailed(extracted_text)
                self._send_json(
                    {
                        "ok": True,
                        "wordIds": matched_ids,
                        "matches": details,
                        "count": len(matched_ids),
                        "rawText": extracted_text[:4000],
                    }
                )
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        self._send_json({"ok": False, "error": "Not found"}, status=404)

    def do_DELETE(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/auth/account":
            user = self._get_current_user()
            if not user:
                self._send_json({"ok": False, "error": "Not signed in."}, status=401)
                return
            delete_account(user["id"])
            self._send_json({"ok": True}, extra_headers=[self._make_cookie_header("", clear=True)])
            return

        m_paper = re.match(r"^/api/papers/([a-zA-Z0-9_-]+)$", path)
        if m_paper:
            user = self._get_current_user()
            if not user:
                self._send_json({"ok": False, "error": "Sign in first."}, status=401)
                return
            try:
                delete_saved_paper(m_paper.group(1), user["id"])
                self._send_json({"ok": True})
            except PermissionError as pe:
                self._send_json({"ok": False, "error": str(pe)}, status=403)
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
            return

        self._send_json({"ok": False, "error": "Not found"}, status=404)


if __name__ == "__main__":
    init_db()
    server = http.server.ThreadingHTTPServer((HOST, PORT), VocabRequestHandler)
    print(f"Habs GCSE Vocab List (2028 Exam) running on http://{HOST}:{PORT} (public_mode={IS_PUBLIC_DEPLOY})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        server.server_close()
