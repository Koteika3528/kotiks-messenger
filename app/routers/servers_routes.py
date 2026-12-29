"""
Public endpoint listing known-good server addresses for the mobile app's
"pick a server" screen to auto-sync from. The actual list is managed from
the admin panel (see the /admin/servers endpoints in admin_routes.py) — this
endpoint is intentionally unauthenticated, since the mobile app needs it
*before* anyone is logged in (that's the whole point: it's how a fresh
install discovers where to connect, and how existing installs pick up new /
retired addresses without a new APK build).
"""
from fastapi import APIRouter

from app.database import db

router = APIRouter(prefix="/servers", tags=["servers"])


@router.get("")
async def list_servers():
    items = await db.server_pool.all()
    items.sort(key=lambda s: s.get("created_at", ""))
    return {"servers": [
        {"id": s["id"], "name": s.get("name", ""), "url": s["url"]}
        for s in items
    ]}
