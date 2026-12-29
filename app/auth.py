"""
JWT authentication helpers.
"""
import hashlib
import bcrypt
from datetime import datetime, timedelta
from typing import Optional

from jose import JWTError, jwt
from fastapi import Depends, HTTPException, status, Request, Query
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials

from app.config import SECRET_KEY, ALGORITHM, ACCESS_TOKEN_EXPIRE_MINUTES
from app.database import db

bearer_scheme = HTTPBearer(auto_error=False)


def hash_password(password: str) -> str:
    h = hashlib.sha256(password.encode()).hexdigest().encode()
    return bcrypt.hashpw(h, bcrypt.gensalt()).decode()


def verify_password(plain: str, hashed: str) -> bool:
    try:
        h = hashlib.sha256(plain.encode()).hexdigest().encode()
        return bcrypt.checkpw(h, hashed.encode())
    except Exception:
        return False


def create_access_token(user_id: str, role: str = "user") -> tuple[str, int]:
    expire = datetime.utcnow() + timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)
    payload = {"sub": user_id, "role": role, "exp": expire, "type": "access"}
    token = jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)
    return token, ACCESS_TOKEN_EXPIRE_MINUTES * 60


def decode_token(token: str) -> Optional[dict]:
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "access":
            return None
        return payload
    except JWTError:
        return None


async def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> dict:
    if not credentials:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Требуется авторизация")
    payload = decode_token(credentials.credentials)
    if not payload:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Невалидный токен")
    user = await db.users.get(payload["sub"])
    if not user:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Пользователь не найден")
    return user


async def get_optional_user(
    request: Request,
    token: Optional[str] = Query(None),
) -> Optional[dict]:
    """Resolve user from header or ?token= query. Returns None if unauthenticated."""
    # Try Authorization header
    auth = request.headers.get("authorization")
    if auth and auth.lower().startswith("bearer "):
        payload = decode_token(auth[7:])
        if payload:
            user = await db.users.get(payload["sub"])
            if user:
                return user
    # Try ?token= query param
    if token:
        payload = decode_token(token)
        if payload:
            user = await db.users.get(payload["sub"])
            if user:
                return user
    return None
