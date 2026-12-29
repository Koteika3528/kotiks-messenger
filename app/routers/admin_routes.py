"""
Admin panel — owner-only endpoints.
"""
from fastapi import APIRouter, HTTPException, Depends
from pydantic import BaseModel

from app.auth import get_current_user, hash_password
from app.database import db
from app.routers.video_routes import delete_video_files_on_disk

router = APIRouter(prefix="/admin", tags=["admin"])


async def require_owner(user: dict = Depends(get_current_user)) -> dict:
    """Dependency: only users with role == 'owner' can access."""
    if user.get("role") != "owner":
        raise HTTPException(403, "Доступ только для владельца")
    return user


@router.get("/users")
async def list_users(owner: dict = Depends(require_owner)):
    """Return all users (excluding password_hash)."""
    users = await db.users.all()
    return {"users": [
        {k: v for k, v in u.items() if k != "password_hash"}
        for u in users
    ]}


class ResetPasswordRequest(BaseModel):
    new_password: str


@router.post("/users/{user_id}/reset-password")
async def reset_password(
    user_id: str,
    req: ResetPasswordRequest,
    owner: dict = Depends(require_owner),
):
    """Set a new password for any user."""
    if len(req.new_password) < 6:
        raise HTTPException(400, "Пароль минимум 6 символов")
    user = await db.users.get(user_id)
    if not user:
        raise HTTPException(404, "Пользователь не найден")
    await db.users.update(user_id, {"password_hash": hash_password(req.new_password)})
    return {"ok": True}


class SetRoleRequest(BaseModel):
    role: str


@router.put("/users/{user_id}/role")
async def set_role(
    user_id: str,
    req: SetRoleRequest,
    owner: dict = Depends(require_owner),
):
    """Change user role (user / moderator / owner)."""
    allowed = {"user", "moderator", "owner"}
    if req.role not in allowed:
        raise HTTPException(400, f"Роль должна быть одной из: {', '.join(sorted(allowed))}")
    if user_id == owner["id"] and req.role != "owner":
        raise HTTPException(400, "Нельзя снять роль владельца с себя")
    user = await db.users.get(user_id)
    if not user:
        raise HTTPException(404, "Пользователь не найден")
    updated = await db.users.update(user_id, {"role": req.role})
    return {k: v for k, v in updated.items() if k != "password_hash"}


@router.post("/users/{user_id}/block")
async def toggle_block(
    user_id: str,
    owner: dict = Depends(require_owner),
):
    """Toggle user's blocked status."""
    if user_id == owner["id"]:
        raise HTTPException(400, "Нельзя заблокировать себя")
    user = await db.users.get(user_id)
    if not user:
        raise HTTPException(404, "Пользователь не найден")
    new_blocked = not user.get("blocked", False)
    await db.users.update(user_id, {"blocked": new_blocked})
    return {"blocked": new_blocked}


@router.delete("/users/{user_id}")
async def delete_user(
    user_id: str,
    owner: dict = Depends(require_owner),
):
    """Permanently delete a user account."""
    if user_id == owner["id"]:
        raise HTTPException(400, "Нельзя удалить себя")
    user = await db.users.get(user_id)
    if not user:
        raise HTTPException(404, "Пользователь не найден")
    await db.users.delete(user_id)
    return {"ok": True}


# ─── Server pool (mobile app "pick a server" auto-sync list) ────────────────
# Public read at GET /servers (servers_routes.py); managed here, owner-only.

class ServerEntryRequest(BaseModel):
    name: str = ""
    url: str


def _normalize_url(raw: str) -> str:
    url = raw.strip().rstrip("/")
    if url and not url.startswith("http://") and not url.startswith("https://"):
        url = "http://" + url
    return url


@router.get("/servers")
async def admin_list_servers(owner: dict = Depends(require_owner)):
    items = await db.server_pool.all()
    items.sort(key=lambda s: s.get("created_at", ""))
    return {"servers": items}


@router.post("/servers", status_code=201)
async def admin_add_server(req: ServerEntryRequest, owner: dict = Depends(require_owner)):
    url = _normalize_url(req.url)
    if not url:
        raise HTTPException(400, "Адрес не может быть пустым")
    existing = await db.server_pool.find_one(lambda s: s.get("url") == url)
    if existing:
        raise HTTPException(400, "Такой адрес уже есть в списке")
    return await db.server_pool.insert({"name": req.name.strip(), "url": url})


@router.patch("/servers/{server_id}")
async def admin_edit_server(server_id: str, req: ServerEntryRequest, owner: dict = Depends(require_owner)):
    item = await db.server_pool.get(server_id)
    if not item:
        raise HTTPException(404, "Не найдено")
    url = _normalize_url(req.url) or item["url"]
    updated = await db.server_pool.update(server_id, {"name": req.name.strip(), "url": url})
    return updated


@router.delete("/servers/{server_id}")
async def admin_delete_server(server_id: str, owner: dict = Depends(require_owner)):
    ok = await db.server_pool.delete(server_id)
    if not ok:
        raise HTTPException(404, "Не найдено")
    return {"ok": True}


# ─── Bulk video cleanup ──────────────────────────────────────────────────────

@router.get("/videos/count")
async def admin_video_count(owner: dict = Depends(require_owner)):
    videos = await db.videos.all()
    return {"count": len(videos)}


@router.delete("/videos")
async def admin_delete_all_videos(owner: dict = Depends(require_owner)):
    """Permanently delete every video on the platform — DB records AND their
    files on disk (source upload, HLS renditions, thumbnail). Irreversible.
    Meant for one-off cleanup (e.g. clearing out test content)."""
    videos = await db.videos.all()
    deleted = 0
    for v in videos:
        delete_video_files_on_disk(v)
        await db.videos.delete(v["id"])
        deleted += 1
    return {"ok": True, "deleted": deleted}
