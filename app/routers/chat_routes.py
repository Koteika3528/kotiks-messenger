"""
Chat & Messenger endpoints with WebSocket support.
"""
import uuid
import asyncio
import json
from datetime import datetime
from typing import Optional, List, Dict, Set

import aiofiles
from pathlib import Path

from fastapi import APIRouter, HTTPException, Depends, WebSocket, WebSocketDisconnect, Query, UploadFile, File
from pydantic import BaseModel, Field

from app.auth import get_current_user, decode_token
from app.database import db, MSK
from app.config import UPLOAD_DIR, APP_URL
from app.email_service import send_new_message_notification, smtp_configured
from app.push import send_push_to_user

router = APIRouter(prefix="/chats", tags=["chats"])


# ─── WebSocket Connection Manager ────────────────────────────────────────────

class ConnectionManager:
    """Manages WebSocket connections. Supports multiple connections per user (tabs)."""

    ONLINE_GRACE_SECONDS = 180  # 3 minutes grace period

    def __init__(self):
        # user_id -> set of WebSocket connections
        self.connections: Dict[str, Set[WebSocket]] = {}
        # user_id -> last activity timestamp
        self.last_activity: Dict[str, float] = {}

    async def connect(self, user_id: str, ws: WebSocket):
        await ws.accept()
        if user_id not in self.connections:
            self.connections[user_id] = set()
        self.connections[user_id].add(ws)
        self.touch(user_id)

    def disconnect(self, user_id: str, ws: WebSocket):
        if user_id in self.connections:
            self.connections[user_id].discard(ws)
            if not self.connections[user_id]:
                del self.connections[user_id]
                # Keep last_activity for grace period

    def touch(self, user_id: str):
        """Update last activity timestamp."""
        import time
        self.last_activity[user_id] = time.time()

    async def send_to_user(self, user_id: str, data: dict):
        if user_id in self.connections:
            dead = []
            for ws in self.connections[user_id]:
                try:
                    await ws.send_json(data)
                except Exception:
                    dead.append(ws)
            for ws in dead:
                self.connections[user_id].discard(ws)
            if user_id in self.connections and not self.connections[user_id]:
                del self.connections[user_id]

    async def broadcast_to_users(self, user_ids: List[str], data: dict):
        for uid in user_ids:
            await self.send_to_user(uid, data)

    def is_online(self, user_id: str) -> bool:
        import time
        # Active WebSocket connection
        if user_id in self.connections and len(self.connections[user_id]) > 0:
            return True
        # Grace period: last activity within ONLINE_GRACE_SECONDS
        last = self.last_activity.get(user_id)
        if last and (time.time() - last) < self.ONLINE_GRACE_SECONDS:
            return True
        return False


manager = ConnectionManager()


# ─── Background: email notification for unread messages ──────────────────────

async def _notify_if_unread(chat_id: str, msg_id: str, recipient_id: str,
                             sender_name: str, preview: str, chat_url: str):
    """Sleep 2 minutes then send email if the message is still unread by recipient."""
    await asyncio.sleep(120)
    if not smtp_configured():
        return
    try:
        msg = await db.messages.get(msg_id)
        if not msg:
            return
        read_by = msg.get("read_by", [])
        if recipient_id in read_by:
            return  # already read — no notification needed
        user = await db.users.get(recipient_id)
        if not user or not user.get("email"):
            return
        time_str = ""
        try:
            sent_at = msg.get("created_at")
            if sent_at:
                time_str = datetime.fromisoformat(sent_at).strftime("%H:%M")
        except Exception:
            pass
        send_new_message_notification(
            to=user["email"],
            sender_name=sender_name,
            preview=preview,
            chat_url=chat_url,
            time_str=time_str,
        )
    except Exception:
        pass  # never crash the event loop from a background task


# ─── Pydantic models ─────────────────────────────────────────────────────────

class CreateChatRequest(BaseModel):
    type: str = Field(..., pattern="^(private|group)$")
    name: Optional[str] = None
    members: List[str] = []


class UpdateChatRequest(BaseModel):
    name: Optional[str] = None
    avatar: Optional[str] = None


class AddMembersRequest(BaseModel):
    user_ids: List[str]


class SendMessageRequest(BaseModel):
    text: str = Field("", max_length=4096)
    attachments: Optional[List[dict]] = None  # [{type: 'image'|'video'|'audio'|'file', url, name, ...}]
    reply_to: Optional[dict] = None  # {id, text, sender_name}


class MarkReadRequest(BaseModel):
    message_ids: Optional[List[str]] = None  # None = mark all


class EditMessageRequest(BaseModel):
    text: str = Field(..., max_length=4096)


# ─── Helper functions ─────────────────────────────────────────────────────────

def now_msk() -> str:
    return datetime.now(MSK).isoformat()


async def get_chat_or_404(chat_id: str) -> dict:
    chat = await db.chats.get(chat_id)
    if not chat:
        raise HTTPException(404, "Чат не найден")
    return chat


async def assert_member(chat_id: str, user_id: str) -> dict:
    chat = await get_chat_or_404(chat_id)
    if user_id not in chat.get("members", []):
        raise HTTPException(403, "Нет доступа к этому чату")
    return chat


async def assert_admin(chat_id: str, user_id: str) -> dict:
    chat = await assert_member(chat_id, user_id)
    if chat["type"] == "group" and user_id not in chat.get("admins", []):
        raise HTTPException(403, "Требуются права администратора")
    return chat


async def assert_creator(chat_id: str, user_id: str) -> dict:
    chat = await assert_member(chat_id, user_id)
    if chat["type"] == "group" and chat.get("creator_id") != user_id:
        raise HTTPException(403, "Требуются права создателя")
    return chat


# ─── User search endpoint ────────────────────────────────────────────────────

user_router = APIRouter(prefix="/users", tags=["users"])


@user_router.get("/all")
async def list_all_users(user: dict = Depends(get_current_user)):
    """List all registered users (except current)."""
    all_users = await db.users.find(lambda u: u["id"] != user["id"])
    return {"users": [
        {
            "id": u["id"],
            "username": u.get("username"),
            "display_name": u.get("display_name"),
            "avatar": u.get("avatar"),
            "is_online": manager.is_online(u["id"]),
        }
        for u in all_users
    ]}


@user_router.get("/search")
async def search_users(
    q: str = Query(""),
    user_id: Optional[str] = Query(None),
    user: dict = Depends(get_current_user),
):
    """Search users by username/display_name, or get a specific user by user_id."""
    if user_id:
        u = await db.users.get(user_id)
        if not u:
            return {"users": []}
        return {"users": [{
            "id": u["id"],
            "username": u.get("username"),
            "display_name": u.get("display_name"),
            "avatar": u.get("avatar"),
        }]}
    if not q:
        return {"users": []}
    query = q.lower()
    results = await db.users.find(
        lambda u: query in u.get("username", "").lower()
        or query in u.get("display_name", "").lower()
    )
    return {"users": [
        {
            "id": u["id"],
            "username": u.get("username"),
            "display_name": u.get("display_name"),
            "avatar": u.get("avatar"),
        }
        for u in results[:20]
        if u["id"] != user["id"]
    ]}


async def _get_contact_ids(user_id: str) -> list:
    """Get all unique user IDs that share a chat with user_id."""
    chats = await db.chats.find(lambda c: user_id in c.get("members", []))
    contacts = set()
    for c in chats:
        for m in c.get("members", []):
            if m != user_id:
                contacts.add(m)
    return list(contacts)


# ─── Online status endpoint ──────────────────────────────────────────────────

@user_router.get("/online")
async def get_online_users(user: dict = Depends(get_current_user)):
    """Get list of online user IDs (among user's contacts)."""
    contact_ids = await _get_contact_ids(user["id"])
    online = [uid for uid in contact_ids if manager.is_online(uid)]
    return {"online": online}


# ─── Chat CRUD endpoints ─────────────────────────────────────────────────────

@router.get("/unread")
async def get_unread_count(user: dict = Depends(get_current_user)):
    """Get total unread message count across all chats."""
    user_id = user["id"]
    chats = await db.chats.find(lambda c: user_id in c.get("members", []))
    total_unread = 0
    for chat in chats:
        messages = await db.messages.find(
            lambda m: m["chat_id"] == chat["id"]
            and m["sender_id"] != user_id
            and user_id not in m.get("read_by", [])
        )
        total_unread += len(messages)
    return {"unread_count": total_unread}


@router.get("")
async def list_chats(user: dict = Depends(get_current_user)):
    """List all chats for the current user, sorted by last message time."""
    user_id = user["id"]
    chats = await db.chats.find(lambda c: user_id in c.get("members", []))

    # Enrich each chat with other_user info (for private chats) and unread_count
    enriched = []
    for chat in chats:
        c = dict(chat)
        # Unread count
        unread = await db.messages.find(
            lambda m, cid=c["id"]: m["chat_id"] == cid
            and m["sender_id"] != user_id
            and user_id not in m.get("read_by", [])
        )
        c["unread_count"] = len(unread)

        # For private chats, attach other_user info
        if c.get("type") == "private":
            other_ids = [mid for mid in c.get("members", []) if mid != user_id]
            if other_ids:
                other = await db.users.get(other_ids[0])
                if other:
                    c["other_user"] = {
                        "id": other["id"],
                        "username": other.get("username"),
                        "display_name": other.get("display_name"),
                        "avatar": other.get("avatar"),
                        "is_online": manager.is_online(other["id"]),
                    }
        enriched.append(c)

    # Sort by last_message time, then created_at
    def sort_key(c):
        lm = c.get("last_message")
        if lm and lm.get("created_at"):
            return lm["created_at"]
        return c.get("created_at", "")

    enriched.sort(key=sort_key, reverse=True)
    return {"chats": enriched}


@router.post("", status_code=201)
async def create_chat(req: CreateChatRequest, user: dict = Depends(get_current_user)):
    """Create a new private or group chat."""
    user_id = user["id"]

    if req.type == "private":
        # Private chat: exactly 2 members (current user + one other)
        if len(req.members) != 1:
            raise HTTPException(400, "Личный чат должен содержать ровно одного собеседника")
        other_id = req.members[0]
        if other_id == user_id:
            raise HTTPException(400, "Нельзя создать чат с самим собой")

        # Check other user exists
        other_user = await db.users.get(other_id)
        if not other_user:
            raise HTTPException(404, "Пользователь не найден")

        # Check if private chat already exists between these two
        member_set = {user_id, other_id}
        existing = await db.chats.find_one(
            lambda c: c["type"] == "private" and set(c.get("members", [])) == member_set
        )
        if existing:
            return existing

        chat = await db.chats.insert({
            "id": uuid.uuid4().hex,
            "type": "private",
            "name": None,
            "avatar": None,
            "creator_id": None,
            "admins": [],
            "members": [user_id, other_id],
            "created_at": now_msk(),
            "last_message": None,
        })
        return chat

    elif req.type == "group":
        if not req.name:
            raise HTTPException(400, "Название группы обязательно")

        members = list(set([user_id] + req.members))
        # Validate all members exist
        for mid in req.members:
            member_user = await db.users.get(mid)
            if not member_user:
                raise HTTPException(404, f"Пользователь {mid} не найден")

        chat = await db.chats.insert({
            "id": uuid.uuid4().hex,
            "type": "group",
            "name": req.name,
            "avatar": None,
            "creator_id": user_id,
            "admins": [user_id],
            "members": members,
            "created_at": now_msk(),
            "last_message": None,
        })
        return chat


@router.get("/{chat_id}")
async def get_chat(chat_id: str, user: dict = Depends(get_current_user)):
    """Get chat details (must be a member)."""
    chat = dict(await assert_member(chat_id, user["id"]))
    user_id = user["id"]
    # Enrich private chats with other_user
    if chat.get("type") == "private":
        other_ids = [mid for mid in chat.get("members", []) if mid != user_id]
        if other_ids:
            other = await db.users.get(other_ids[0])
            if other:
                chat["other_user"] = {
                    "id": other["id"],
                    "username": other.get("username"),
                    "display_name": other.get("display_name"),
                    "avatar": other.get("avatar"),
                    "is_online": manager.is_online(other["id"]),
                }
    return chat


@router.put("/{chat_id}")
async def update_chat(
    chat_id: str,
    req: UpdateChatRequest,
    user: dict = Depends(get_current_user),
):
    """Update chat name/avatar. Admin only for groups."""
    chat = await assert_member(chat_id, user["id"])
    if chat["type"] == "group":
        if user["id"] not in chat.get("admins", []):
            raise HTTPException(403, "Требуются права администратора")

    updates = {}
    if req.name is not None:
        updates["name"] = req.name
    if req.avatar is not None:
        updates["avatar"] = req.avatar

    if updates:
        updated = await db.chats.update(chat_id, updates)
        return updated
    return chat


@router.delete("/{chat_id}")
async def delete_chat(chat_id: str, user: dict = Depends(get_current_user)):
    """Delete chat. Creator only for groups."""
    chat = await get_chat_or_404(chat_id)
    if chat["type"] == "group":
        if chat.get("creator_id") != user["id"]:
            raise HTTPException(403, "Только создатель может удалить группу")
    elif chat["type"] == "private":
        if user["id"] not in chat.get("members", []):
            raise HTTPException(403, "Нет доступа к этому чату")

    # Delete all messages in the chat
    messages = await db.messages.find(lambda m: m["chat_id"] == chat_id)
    for msg in messages:
        await db.messages.delete(msg["id"])

    await db.chats.delete(chat_id)
    return {"ok": True}


# ─── Member management ───────────────────────────────────────────────────────

@router.post("/{chat_id}/members")
async def add_members(
    chat_id: str,
    req: AddMembersRequest,
    user: dict = Depends(get_current_user),
):
    """Add members to a group chat (admin only)."""
    chat = await assert_admin(chat_id, user["id"])

    if chat["type"] != "group":
        raise HTTPException(400, "Нельзя добавлять участников в личный чат")

    members = chat.get("members", [])
    added = []
    for uid in req.user_ids:
        if uid in members:
            continue
        member_user = await db.users.get(uid)
        if not member_user:
            raise HTTPException(404, f"Пользователь {uid} не найден")
        members.append(uid)
        added.append(uid)

    if added:
        await db.chats.update(chat_id, {"members": members})

    return {"ok": True, "added": added}


@router.delete("/{chat_id}/members/{user_id}")
async def remove_member(
    chat_id: str,
    user_id: str,
    user: dict = Depends(get_current_user),
):
    """Remove member from group (admin or self-leave)."""
    chat = await assert_member(chat_id, user["id"])

    if chat["type"] != "group":
        raise HTTPException(400, "Нельзя удалять участников из личного чата")

    # Self-leave or admin action
    if user_id != user["id"]:
        if user["id"] not in chat.get("admins", []):
            raise HTTPException(403, "Требуются права администратора")

    members = chat.get("members", [])
    if user_id not in members:
        raise HTTPException(404, "Участник не найден в чате")

    members = [m for m in members if m != user_id]
    admins = [a for a in chat.get("admins", []) if a != user_id]

    await db.chats.update(chat_id, {"members": members, "admins": admins})
    return {"ok": True}


# ─── Admin management ────────────────────────────────────────────────────────

@router.post("/{chat_id}/admins/{user_id}")
async def grant_admin(
    chat_id: str,
    user_id: str,
    user: dict = Depends(get_current_user),
):
    """Grant admin rights (creator only)."""
    chat = await assert_creator(chat_id, user["id"])

    if user_id not in chat.get("members", []):
        raise HTTPException(404, "Участник не найден в чате")

    admins = chat.get("admins", [])
    if user_id in admins:
        raise HTTPException(409, "Пользователь уже администратор")

    admins.append(user_id)
    await db.chats.update(chat_id, {"admins": admins})
    return {"ok": True}


@router.delete("/{chat_id}/admins/{user_id}")
async def revoke_admin(
    chat_id: str,
    user_id: str,
    user: dict = Depends(get_current_user),
):
    """Revoke admin rights (creator only, can't remove self)."""
    chat = await assert_creator(chat_id, user["id"])

    if user_id == user["id"]:
        raise HTTPException(400, "Нельзя снять права администратора с себя")

    admins = chat.get("admins", [])
    if user_id not in admins:
        raise HTTPException(404, "Пользователь не является администратором")

    admins = [a for a in admins if a != user_id]
    await db.chats.update(chat_id, {"admins": admins})
    return {"ok": True}


# ─── Messages ────────────────────────────────────────────────────────────────

@router.get("/{chat_id}/messages")
async def get_messages(
    chat_id: str,
    limit: int = Query(50, ge=1, le=100),
    before: Optional[str] = Query(None),
    user: dict = Depends(get_current_user),
):
    """Get messages with cursor-based pagination."""
    await assert_member(chat_id, user["id"])

    messages = await db.messages.find(lambda m: m["chat_id"] == chat_id)
    messages.sort(key=lambda m: m["created_at"])

    if before:
        # Find the index of the 'before' message
        idx = next((i for i, m in enumerate(messages) if m["id"] == before), None)
        if idx is not None:
            messages = messages[:idx]

    # Return last `limit` messages, enriched with sender_name
    messages = messages[-limit:]
    enriched = []
    for m in messages:
        m = dict(m)
        sender = await db.users.get(m["sender_id"])
        m["sender_name"] = sender.get("display_name") or sender.get("username", "?") if sender else "?"
        enriched.append(m)
    return {"messages": enriched}


@router.post("/{chat_id}/messages", status_code=201)
async def send_message(
    chat_id: str,
    req: SendMessageRequest,
    user: dict = Depends(get_current_user),
):
    """Send a message to a chat."""
    chat = await assert_member(chat_id, user["id"])

    if not req.text and not req.attachments:
        raise HTTPException(400, "Сообщение не может быть пустым")

    sender_name = user.get("display_name") or user.get("username", "?")
    msg_data = {
        "id": uuid.uuid4().hex,
        "chat_id": chat_id,
        "sender_id": user["id"],
        "sender_name": sender_name,
        "text": req.text or "",
        "created_at": now_msk(),
        "read_by": [user["id"]],
    }
    if req.attachments:
        msg_data["attachments"] = req.attachments
    if req.reply_to:
        msg_data["reply_to"] = req.reply_to
    msg = await db.messages.insert(msg_data)

    # Update chat's last_message
    last_message = {
        "text": req.text,
        "sender_id": user["id"],
        "created_at": msg["created_at"],
    }
    await db.chats.update(chat_id, {"last_message": last_message})

    # Broadcast to all online members via WebSocket
    members = chat.get("members", [])
    ws_data = {
        "type": "new_message",
        "chat_id": chat_id,
        "message": msg,
    }
    await manager.broadcast_to_users(members, ws_data)

    # Schedule email notifications for non-sender members (fires after 2 minutes if unread)
    chat_url = f"{APP_URL}/#chat/{chat_id}"
    preview = (req.text or "📎 Вложение")[:200]
    push_title = chat.get("name") if chat.get("type") == "group" else sender_name
    for member_id in members:
        if member_id != user["id"]:
            asyncio.create_task(_notify_if_unread(
                chat_id=chat_id,
                msg_id=msg["id"],
                recipient_id=member_id,
                sender_name=sender_name,
                preview=preview,
                chat_url=chat_url,
            ))
            # Push notification (instant, mobile app only) — only for members
            # who aren't actively connected right now (they already get the
            # message live via WebSocket in that case).
            if not manager.is_online(member_id):
                asyncio.create_task(send_push_to_user(
                    user_id=member_id,
                    title=push_title or sender_name,
                    body=preview,
                    data={"type": "chat_message", "chat_id": chat_id},
                ))

    return msg


@router.post("/{chat_id}/messages/read")
async def mark_messages_read(
    chat_id: str,
    req: MarkReadRequest,
    user: dict = Depends(get_current_user),
):
    """Mark messages as read."""
    chat = await assert_member(chat_id, user["id"])
    user_id = user["id"]

    if req.message_ids:
        # Mark specific messages
        message_ids = req.message_ids
    else:
        # Mark all unread messages in this chat
        unread = await db.messages.find(
            lambda m: m["chat_id"] == chat_id
            and user_id not in m.get("read_by", [])
        )
        message_ids = [m["id"] for m in unread]

    updated_ids = []
    for mid in message_ids:
        msg = await db.messages.get(mid)
        if msg and msg["chat_id"] == chat_id:
            read_by = msg.get("read_by", [])
            if user_id not in read_by:
                read_by.append(user_id)
                await db.messages.update(mid, {"read_by": read_by})
                updated_ids.append(mid)

    # Broadcast read receipt to members
    if updated_ids:
        members = chat.get("members", [])
        ws_data = {
            "type": "read",
            "chat_id": chat_id,
            "user_id": user_id,
            "message_ids": updated_ids,
        }
        await manager.broadcast_to_users(members, ws_data)

    return {"ok": True, "marked": len(updated_ids)}


# ─── Edit message ────────────────────────────────────────────────────────────

@router.patch("/{chat_id}/messages/{message_id}")
async def edit_message(
    chat_id: str,
    message_id: str,
    req: EditMessageRequest,
    user: dict = Depends(get_current_user),
):
    """Edit a message text. Only the sender can edit."""
    chat = await assert_member(chat_id, user["id"])
    msg = await db.messages.get(message_id)
    if not msg or msg["chat_id"] != chat_id:
        raise HTTPException(404, "Сообщение не найдено")
    if msg["sender_id"] != user["id"]:
        raise HTTPException(403, "Нельзя редактировать чужое сообщение")
    if not req.text.strip():
        raise HTTPException(400, "Текст не может быть пустым")

    updated = await db.messages.update(message_id, {
        "text": req.text.strip(),
        "is_edited": True,
        "edited_at": now_msk(),
    })

    members = chat.get("members", [])
    await manager.broadcast_to_users(members, {
        "type": "message_edited",
        "chat_id": chat_id,
        "message_id": message_id,
        "text": req.text.strip(),
    })
    return updated


# ─── Delete message ──────────────────────────────────────────────────────────

@router.delete("/{chat_id}/messages/{message_id}")
async def delete_message(
    chat_id: str,
    message_id: str,
    user: dict = Depends(get_current_user),
):
    """Delete a message. Sender or chat admin can delete."""
    chat = await assert_member(chat_id, user["id"])
    msg = await db.messages.get(message_id)
    if not msg or msg["chat_id"] != chat_id:
        raise HTTPException(404, "Сообщение не найдено")

    # Only sender or admin can delete
    if msg["sender_id"] != user["id"] and user["id"] not in chat.get("admins", []):
        raise HTTPException(403, "Нет прав на удаление")

    await db.messages.delete(message_id)

    # Broadcast deletion to members
    members = chat.get("members", [])
    await manager.broadcast_to_users(members, {
        "type": "message_deleted",
        "chat_id": chat_id,
        "message_id": message_id,
    })
    return {"ok": True}


# ─── Chat file upload ──────────────────────────────────────────────────────

@router.post("/upload")
async def upload_chat_file(
    file: UploadFile = File(...),
    user: dict = Depends(get_current_user),
):
    """Upload a file for use in chat messages."""
    max_size = 50 * 1024 * 1024  # 50MB
    chat_uploads = UPLOAD_DIR / "chat_files"
    chat_uploads.mkdir(exist_ok=True)

    ext = Path(file.filename).suffix.lower() if file.filename else ""
    file_id = uuid.uuid4().hex
    filename = f"{file_id}{ext}"
    filepath = chat_uploads / filename

    size = 0
    async with aiofiles.open(filepath, "wb") as f:
        while chunk := await file.read(1024 * 1024):
            size += len(chunk)
            if size > max_size:
                filepath.unlink(missing_ok=True)
                raise HTTPException(413, "Файл слишком большой (макс. 50 МБ)")
            await f.write(chunk)

    # Determine file type from content_type AND extension
    content_type = file.content_type or ""
    img_exts = {'.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'}
    vid_exts = {'.mp4', '.webm', '.mov', '.avi', '.mkv'}
    aud_exts = {'.mp3', '.ogg', '.wav', '.flac', '.m4a', '.aac'}
    if content_type.startswith("image/") or ext in img_exts:
        ftype = "image"
    elif content_type.startswith("video/") or ext in vid_exts:
        ftype = "video"
    elif content_type.startswith("audio/") or ext in aud_exts:
        ftype = "audio"
    else:
        ftype = "file"

    url = f"/uploads/chat_files/{filename}"
    return {
        "url": url,
        "name": file.filename,
        "type": ftype,
        "size": size,
    }


# ─── WebSocket endpoint ─────────────────────────────────────────────────────

@router.websocket("/ws")
async def websocket_chat(ws: WebSocket, token: str = Query(...)):
    """WebSocket for real-time chat. Authenticate via ?token= query param."""
    # Authenticate
    payload = decode_token(token)
    if not payload:
        await ws.close(code=4001, reason="Невалидный токен")
        return

    user_id = payload["sub"]
    user = await db.users.get(user_id)
    if not user:
        await ws.close(code=4001, reason="Пользователь не найден")
        return

    await manager.connect(user_id, ws)

    # Broadcast online status to contacts
    contact_ids = await _get_contact_ids(user_id)
    await manager.broadcast_to_users(contact_ids, {
        "type": "user_online", "user_id": user_id
    })

    try:
        while True:
            data = await ws.receive_text()
            try:
                msg = json.loads(data)
            except json.JSONDecodeError:
                continue

            msg_type = msg.get("type")
            manager.touch(user_id)

            if msg_type == "typing":
                chat_id = msg.get("chat_id")
                if not chat_id:
                    continue
                # Verify membership
                chat = await db.chats.get(chat_id)
                if not chat or user_id not in chat.get("members", []):
                    continue
                # Broadcast typing indicator to other members
                members = [m for m in chat.get("members", []) if m != user_id]
                ws_data = {
                    "type": "typing",
                    "chat_id": chat_id,
                    "user_id": user_id,
                }
                await manager.broadcast_to_users(members, ws_data)

            elif msg_type == "ping":
                await ws.send_json({"type": "pong"})

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        manager.disconnect(user_id, ws)
        # Delayed offline broadcast (after grace period)
        async def delayed_offline():
            await asyncio.sleep(manager.ONLINE_GRACE_SECONDS + 5)
            if not manager.is_online(user_id):
                contact_ids2 = await _get_contact_ids(user_id)
                await manager.broadcast_to_users(contact_ids2, {
                    "type": "user_offline", "user_id": user_id
                })
        if not manager.is_online(user_id):
            asyncio.create_task(delayed_offline())
