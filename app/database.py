"""
Simple JSON-file database (same pattern as nova_messenger).
Thread-safe with asyncio locks.
Writes are atomic (temp file + os.replace) to prevent corruption on crash/reload.
"""
import json
import asyncio
import uuid
import os
import logging
from datetime import datetime, timezone, timedelta

MSK = timezone(timedelta(hours=3))
from typing import Optional, Callable

from app.config import DATA_DIR

logger = logging.getLogger(__name__)


class JsonCollection:
    def __init__(self, name: str):
        self.path = DATA_DIR / f"{name}.json"
        self._lock = asyncio.Lock()
        if not self.path.exists():
            self.path.write_text("[]", encoding="utf-8")

    async def _read(self) -> list:
        try:
            data = self.path.read_text(encoding="utf-8")
            return json.loads(data) if data.strip() else []
        except json.JSONDecodeError as e:
            # File is corrupt — back it up and reset to empty
            backup = self.path.with_suffix(".corrupt")
            logger.error(
                f"Corrupt JSON in {self.path.name}: {e}. "
                f"Backing up to {backup.name} and resetting to []."
            )
            try:
                self.path.rename(backup)
            except Exception:
                pass
            self.path.write_text("[]", encoding="utf-8")
            return []

    async def _write(self, data: list):
        # Atomic write: write to .tmp then rename so a crash never leaves a partial file
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.path)  # atomic on same filesystem (both Linux & Windows)

    async def all(self) -> list:
        async with self._lock:
            return await self._read()

    async def get(self, id: str) -> Optional[dict]:
        async with self._lock:
            items = await self._read()
            return next((i for i in items if i.get("id") == id), None)

    async def find(self, predicate: Callable) -> list:
        async with self._lock:
            items = await self._read()
            return [i for i in items if predicate(i)]

    async def find_one(self, predicate: Callable) -> Optional[dict]:
        async with self._lock:
            items = await self._read()
            return next((i for i in items if predicate(i)), None)

    async def insert(self, item: dict) -> dict:
        async with self._lock:
            items = await self._read()
            if "id" not in item:
                item["id"] = uuid.uuid4().hex
            if "created_at" not in item:
                item["created_at"] = datetime.now(MSK).isoformat()
            items.append(item)
            await self._write(items)
            return item

    async def update(self, id: str, updates: dict) -> Optional[dict]:
        async with self._lock:
            items = await self._read()
            for i, item in enumerate(items):
                if item.get("id") == id:
                    items[i].update(updates)
                    items[i]["updated_at"] = datetime.now(MSK).isoformat()
                    await self._write(items)
                    return items[i]
            return None

    async def delete(self, id: str) -> bool:
        async with self._lock:
            items = await self._read()
            new = [i for i in items if i.get("id") != id]
            if len(new) < len(items):
                await self._write(new)
                return True
            return False

    async def count(self) -> int:
        async with self._lock:
            items = await self._read()
            return len(items)


class Database:
    def __init__(self):
        self.users = JsonCollection("users")
        self.videos = JsonCollection("videos")
        self.music = JsonCollection("music")
        self.playlists = JsonCollection("playlists")
        self.chats = JsonCollection("chats")
        self.messages = JsonCollection("messages")
        self.push_tokens = JsonCollection("push_tokens")
        # Pool of known-good addresses the mobile app can connect through
        # (managed via the admin panel, auto-synced by every client — see
        # app/routers/servers_routes.py).
        self.server_pool = JsonCollection("server_pool")


db = Database()
