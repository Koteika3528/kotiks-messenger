"""
Push notifications via Firebase Cloud Messaging (FCM).

This is entirely optional: if FCM_PROJECT_ID / the service-account key file
aren't configured (see app/config.py), every function here is a silent
no-op — the rest of the app (WebSocket live updates, the 2-minute email
fallback) keeps working exactly as before.

Setup (one-time, done by the site owner, not part of this codebase):
  1. https://console.firebase.google.com -> Add project.
  2. Add an Android app with the same package name as the mobile app's
     appId (see mobile-app/capacitor.config.json).
  3. Project Settings -> Service accounts -> Generate new private key.
     Save that JSON file as `firebase-service-account.json` next to this
     project's run.py (or point FCM_SERVICE_ACCOUNT_FILE at it).
  4. Set FCM_PROJECT_ID to the Firebase project id (same env var style as
     everything else in app/config.py).
"""
import logging
from pathlib import Path
from typing import Optional

import httpx
from google.auth.transport.requests import Request as GoogleAuthRequest
from google.oauth2 import service_account

from app.config import FCM_PROJECT_ID, FCM_SERVICE_ACCOUNT_FILE
from app.database import db

logger = logging.getLogger(__name__)

_SCOPES = ["https://www.googleapis.com/auth/firebase.messaging"]

_credentials = None
_disabled_reason_logged = False


def _load_credentials():
    """Lazily load + cache the service-account credentials. Returns None
    (and logs once) if push isn't configured."""
    global _credentials, _disabled_reason_logged
    if _credentials is not None:
        return _credentials

    path = Path(FCM_SERVICE_ACCOUNT_FILE)
    if not FCM_PROJECT_ID or not path.is_file():
        if not _disabled_reason_logged:
            logger.info(
                "Push notifications disabled (FCM_PROJECT_ID not set or "
                f"service account file not found at {path}). "
                "This is fine — the app works normally without it."
            )
            _disabled_reason_logged = True
        return None

    try:
        _credentials = service_account.Credentials.from_service_account_file(
            str(path), scopes=_SCOPES
        )
        logger.info("Push notifications enabled (FCM configured).")
        return _credentials
    except Exception as e:
        logger.error(f"Failed to load FCM service account file: {e}")
        return None


def _get_access_token() -> Optional[str]:
    creds = _load_credentials()
    if not creds:
        return None
    try:
        if not creds.valid:
            creds.refresh(GoogleAuthRequest())
        return creds.token
    except Exception as e:
        logger.error(f"Failed to refresh FCM access token: {e}")
        return None


async def register_device(user_id: str, token: str, platform: str = "android") -> dict:
    """Save (or update) a device's push token for a user. Called from the
    mobile app right after it obtains an FCM token."""
    existing = await db.push_tokens.find_one(lambda d: d.get("token") == token)
    if existing:
        return await db.push_tokens.update(existing["id"], {
            "user_id": user_id, "platform": platform,
        })
    return await db.push_tokens.insert({
        "user_id": user_id, "token": token, "platform": platform,
    })


async def unregister_device(token: str) -> bool:
    existing = await db.push_tokens.find_one(lambda d: d.get("token") == token)
    if not existing:
        return False
    return await db.push_tokens.delete(existing["id"])


async def send_push_to_user(user_id: str, title: str, body: str, data: Optional[dict] = None):
    """Send a push notification to every device registered for this user.
    Never raises — a push failure must not break the caller (e.g. sending
    a chat message should succeed even if FCM is down or misconfigured)."""
    access_token = _get_access_token()
    if not access_token:
        return

    try:
        devices = await db.push_tokens.find(lambda d: d.get("user_id") == user_id)
    except Exception as e:
        logger.warning(f"Could not look up push tokens for {user_id}: {e}")
        return
    if not devices:
        return

    url = f"https://fcm.googleapis.com/v1/projects/{FCM_PROJECT_ID}/messages:send"
    headers = {"Authorization": f"Bearer {access_token}", "Content-Type": "application/json"}
    str_data = {str(k): str(v) for k, v in (data or {}).items()}

    async with httpx.AsyncClient(timeout=10) as client:
        for device in devices:
            fcm_token = device.get("token")
            if not fcm_token:
                continue
            payload = {
                "message": {
                    "token": fcm_token,
                    "notification": {"title": title, "body": body},
                    "data": str_data,
                    "android": {"priority": "high"},
                }
            }
            try:
                resp = await client.post(url, headers=headers, json=payload)
                if resp.status_code >= 400:
                    text = resp.text
                    if "UNREGISTERED" in text or "NOT_FOUND" in text or "INVALID_ARGUMENT" in text:
                        # Token is stale (app uninstalled / reinstalled) — clean it up
                        await db.push_tokens.delete(device["id"])
                    else:
                        logger.warning(f"FCM send failed ({resp.status_code}): {text[:300]}")
            except Exception as e:
                logger.warning(f"FCM send error for user {user_id}: {e}")
