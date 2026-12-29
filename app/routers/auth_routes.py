"""
Auth endpoints: register, login, profile, password reset.
"""
import time
import secrets
from collections import defaultdict, deque
from datetime import datetime, timedelta

from fastapi import APIRouter, HTTPException, Depends, UploadFile, File, Request
from pydantic import BaseModel

from app.auth import hash_password, verify_password, create_access_token, get_current_user
from app.database import db
from app.config import UPLOAD_DIR
from app.email_service import send_password_reset, send_verification_email, smtp_configured

router = APIRouter(prefix="/auth", tags=["auth"])

# In-memory password reset tokens: { token: {user_id, expires} }
_reset_tokens: dict = {}

# In-memory email verification codes: { email: {code, expires} }
# code is None when SMTP is not configured (skip verification)
_verification_codes: dict = {}


# ─── Brute-force protection ──────────────────────────────────────────────────
# Sliding-window limiter, in memory. Two kinds of buckets:
#   • failed login attempts per IP and per account name — locks that IP (or
#     that account for everyone) out of /login for a while after too many
#     wrong passwords;
#   • plain request counters for the email-sending endpoints, so a bot can't
#     use us as a mail cannon or enumerate accounts.
# Successful login clears the counters for that IP+account.

_fail_buckets: dict = defaultdict(deque)   # key -> deque[timestamps]

LOGIN_MAX_FAILS = 7          # wrong passwords allowed…
LOGIN_WINDOW = 15 * 60       # …per 15 minutes (per IP and per account)
EMAIL_MAX_REQ = 5            # verification/reset emails…
EMAIL_WINDOW = 60 * 60       # …per hour per IP


def _bucket_count(key: str, window: int) -> int:
    q = _fail_buckets[key]
    now = time.monotonic()
    while q and now - q[0] > window:
        q.popleft()
    if not q:
        _fail_buckets.pop(key, None)
        return 0
    return len(q)


def _bucket_add(key: str):
    _fail_buckets[key].append(time.monotonic())


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "?"


def _check_login_allowed(ip: str, login: str):
    if _bucket_count(f"login:ip:{ip}", LOGIN_WINDOW) >= LOGIN_MAX_FAILS \
       or _bucket_count(f"login:acc:{login.lower()}", LOGIN_WINDOW) >= LOGIN_MAX_FAILS:
        raise HTTPException(429, "Слишком много неудачных попыток входа. Попробуйте через 15 минут.")


def _register_login_failure(ip: str, login: str):
    _bucket_add(f"login:ip:{ip}")
    _bucket_add(f"login:acc:{login.lower()}")


def _clear_login_failures(ip: str, login: str):
    _fail_buckets.pop(f"login:ip:{ip}", None)
    _fail_buckets.pop(f"login:acc:{login.lower()}", None)


def _check_email_quota(ip: str, kind: str):
    key = f"{kind}:ip:{ip}"
    if _bucket_count(key, EMAIL_WINDOW) >= EMAIL_MAX_REQ:
        raise HTTPException(429, "Слишком много запросов. Попробуйте позже.")
    _bucket_add(key)


class RegisterRequest(BaseModel):
    username: str
    email: str
    password: str
    display_name: str = ""
    verification_code: str = ""


class SendVerificationRequest(BaseModel):
    email: str
    username: str = ""


class LoginRequest(BaseModel):
    login: str  # email or username
    password: str


class ForgotPasswordRequest(BaseModel):
    email: str


class ResetPasswordRequest(BaseModel):
    token: str
    new_password: str


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


@router.post("/send-verification")
async def send_verification(req: SendVerificationRequest, request: Request):
    """Send a 5-digit verification code to the email. If SMTP is not configured, skip silently."""
    _check_email_quota(_client_ip(request), "verif")
    if not smtp_configured():
        # Mark email as pre-verified so register can proceed without a code
        _verification_codes[req.email] = {"code": None, "expires": datetime.utcnow() + timedelta(minutes=15)}
        return {"ok": True, "smtp_configured": False}

    # Rate-limit: don't resend if a valid code was sent less than 60 seconds ago
    existing = _verification_codes.get(req.email)
    if existing and existing.get("code") and existing["expires"] > datetime.utcnow() + timedelta(minutes=14):
        raise HTTPException(429, "Подождите перед повторной отправкой")

    code = str(10000 + secrets.randbelow(90000))
    _verification_codes[req.email] = {"code": code, "expires": datetime.utcnow() + timedelta(minutes=15)}
    sent = send_verification_email(to=req.email, code=code, username=req.username)
    if not sent:
        raise HTTPException(503, "Не удалось отправить письмо. Попробуйте позже.")
    return {"ok": True, "smtp_configured": True}


@router.post("/register")
async def register(req: RegisterRequest):
    if len(req.password) < 6:
        raise HTTPException(400, "Пароль минимум 6 символов")
    if len(req.username) < 3:
        raise HTTPException(400, "Имя пользователя минимум 3 символа")

    # Validate email verification code (skip if SMTP not configured)
    vc = _verification_codes.get(req.email)
    if vc is None:
        raise HTTPException(400, "Сначала подтвердите email — нажмите «Получить код»")
    if vc["expires"] < datetime.utcnow():
        _verification_codes.pop(req.email, None)
        raise HTTPException(400, "Код устарел. Запросите новый")
    if vc["code"] is not None:
        # SMTP is configured — check the code
        if not req.verification_code:
            raise HTTPException(400, "Введите код подтверждения из письма")
        if req.verification_code.strip() != vc["code"]:
            vc["tries"] = vc.get("tries", 0) + 1
            if vc["tries"] >= 5:
                _verification_codes.pop(req.email, None)
            raise HTTPException(400, "Неверный код подтверждения")
    # Code is valid (or SMTP skipped) — remove from dict
    _verification_codes.pop(req.email, None)

    existing = await db.users.find_one(
        lambda u: u.get("email") == req.email or u.get("username") == req.username.lower()
    )
    if existing:
        raise HTTPException(409, "Пользователь уже существует")

    # First user becomes owner; subsequent users are regular users
    any_owner = await db.users.find_one(lambda u: u.get("role") == "owner")
    role = "user" if any_owner else "owner"

    user = await db.users.insert({
        "username": req.username.lower(),
        "email": req.email,
        "display_name": req.display_name or req.username,
        "password_hash": hash_password(req.password),
        "avatar": None,
        "role": role,
    })
    token, expires_in = create_access_token(user["id"])
    safe = {k: v for k, v in user.items() if k != "password_hash"}
    return {"token": token, "expires_in": expires_in, "user": safe}


@router.post("/login")
async def login(req: LoginRequest, request: Request):
    ip = _client_ip(request)
    _check_login_allowed(ip, req.login)

    user = await db.users.find_one(
        lambda u: u.get("email") == req.login or u.get("username") == req.login.lower()
    )
    if not user or not verify_password(req.password, user.get("password_hash", "")):
        _register_login_failure(ip, req.login)
        raise HTTPException(401, "Неверные данные")

    if user.get("blocked"):
        raise HTTPException(403, "Аккаунт заблокирован")

    _clear_login_failures(ip, req.login)
    token, expires_in = create_access_token(user["id"])
    safe = {k: v for k, v in user.items() if k != "password_hash"}
    return {"token": token, "expires_in": expires_in, "user": safe}


@router.get("/me")
async def me(user: dict = Depends(get_current_user)):
    # If no owner exists yet, promote this user (handles existing installs after update)
    if user.get("role") != "owner":
        any_owner = await db.users.find_one(lambda u: u.get("role") == "owner")
        if not any_owner:
            user = await db.users.update(user["id"], {"role": "owner"}) or user
    safe = {k: v for k, v in user.items() if k != "password_hash"}
    return safe


@router.put("/me")
async def update_profile(
    display_name: str = None,
    user: dict = Depends(get_current_user),
):
    updates = {}
    if display_name is not None:
        updates["display_name"] = display_name
    if updates:
        user = await db.users.update(user["id"], updates)
    safe = {k: v for k, v in user.items() if k != "password_hash"}
    return safe


@router.post("/change-password")
async def change_password(req: ChangePasswordRequest, user: dict = Depends(get_current_user)):
    if not verify_password(req.current_password, user.get("password_hash", "")):
        raise HTTPException(400, "Неверный текущий пароль")
    if len(req.new_password) < 6:
        raise HTTPException(400, "Пароль минимум 6 символов")
    await db.users.update(user["id"], {"password_hash": hash_password(req.new_password)})
    return {"ok": True}


@router.post("/avatar")
async def upload_avatar(
    file: UploadFile = File(...),
    user: dict = Depends(get_current_user),
):
    ext = ""
    if file.filename and "." in file.filename:
        ext = "." + file.filename.rsplit(".", 1)[-1].lower()
    fname = f"{user['id']}{ext}"
    path = UPLOAD_DIR / "avatars" / fname

    content = await file.read()
    path.write_bytes(content)

    avatar_url = f"/uploads/avatars/{fname}"
    await db.users.update(user["id"], {"avatar": avatar_url})
    return {"avatar": avatar_url}


# ─── Password reset via email ───

@router.get("/smtp-status")
async def smtp_status():
    """Tell the frontend whether SMTP is configured so it can show/hide the forgot-password link."""
    return {"configured": smtp_configured()}


@router.post("/forgot-password")
async def forgot_password(req: ForgotPasswordRequest, request: Request):
    """Send a password-reset email. Always returns 200 to avoid user enumeration."""
    _check_email_quota(_client_ip(request), "reset")
    if not smtp_configured():
        raise HTTPException(503, "Email-сервер не настроен. Обратитесь к администратору.")

    user = await db.users.find_one(lambda u: u.get("email") == req.email)
    if user:
        # Clean up expired tokens for this user
        expired = [t for t, v in _reset_tokens.items()
                   if v["user_id"] == user["id"] or v["expires"] < datetime.utcnow()]
        for t in expired:
            _reset_tokens.pop(t, None)

        reset_token = secrets.token_urlsafe(32)
        _reset_tokens[reset_token] = {
            "user_id": user["id"],
            "expires": datetime.utcnow() + timedelta(hours=1),
        }
        send_password_reset(
            to=user["email"],
            reset_token=reset_token,
            username=user.get("display_name") or user.get("username", ""),
        )
    # Always return success (don't reveal if email exists)
    return {"ok": True, "message": "Если аккаунт существует, письмо отправлено"}


@router.post("/reset-password")
async def reset_password(req: ResetPasswordRequest, request: Request):
    """Apply a new password using a reset token received by email."""
    ip = _client_ip(request)
    if _bucket_count(f"rstok:ip:{ip}", LOGIN_WINDOW) >= LOGIN_MAX_FAILS:
        raise HTTPException(429, "Слишком много попыток. Попробуйте позже.")
    entry = _reset_tokens.get(req.token)
    if not entry or entry["expires"] < datetime.utcnow():
        _bucket_add(f"rstok:ip:{ip}")
        raise HTTPException(400, "Ссылка недействительна или устарела")
    if len(req.new_password) < 6:
        raise HTTPException(400, "Пароль минимум 6 символов")
    await db.users.update(entry["user_id"], {"password_hash": hash_password(req.new_password)})
    _reset_tokens.pop(req.token, None)
    return {"ok": True, "message": "Пароль изменён"}
