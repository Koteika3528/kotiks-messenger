"""
Music endpoints: upload, list, search, playlists.
"""
import uuid
from pathlib import Path

import aiofiles
from fastapi import APIRouter, HTTPException, Depends, UploadFile, File, Form, Query
from typing import Optional

from app.auth import get_current_user
from app.database import db
from app.config import UPLOAD_DIR, ALLOWED_AUDIO_TYPES
from app.transcoder import get_audio_info, extract_cover_art, generate_waveform

router = APIRouter(prefix="/music", tags=["music"])


@router.post("/upload")
async def upload_track(
    file: UploadFile = File(...),
    title: str = Form(""),
    artist: str = Form(""),
    album: str = Form(""),
    user: dict = Depends(get_current_user),
):
    # Accept by extension if content_type is ambiguous
    audio_exts = {".mp3", ".ogg", ".wav", ".flac", ".aac", ".m4a", ".wma", ".opus"}
    ext_check = ""
    if file.filename and "." in file.filename:
        ext_check = "." + file.filename.rsplit(".", 1)[-1].lower()
    if file.content_type and file.content_type not in ALLOWED_AUDIO_TYPES and ext_check not in audio_exts:
        raise HTTPException(400, f"Неподдерживаемый формат: {file.content_type}")

    track_id = uuid.uuid4().hex
    ext = ""
    if file.filename and "." in file.filename:
        ext = "." + file.filename.rsplit(".", 1)[-1].lower()

    audio_path = UPLOAD_DIR / "music" / f"{track_id}{ext}"
    total = 0
    async with aiofiles.open(audio_path, "wb") as f:
        while chunk := await file.read(1024 * 1024):
            await f.write(chunk)
            total += len(chunk)

    # Extract metadata from file
    info = await get_audio_info(str(audio_path))

    # Use provided metadata or fall back to extracted
    final_title = title or info.get("title") or file.filename or "Без названия"
    final_artist = artist or info.get("artist") or "Неизвестный исполнитель"
    final_album = album or info.get("album") or ""

    # Extract cover art
    cover_path = str(UPLOAD_DIR / "covers" / f"{track_id}.jpg")
    has_cover = await extract_cover_art(str(audio_path), cover_path)

    # Generate waveform
    waveform_path = str(UPLOAD_DIR / "music" / f"{track_id}_wave.json")
    await generate_waveform(str(audio_path), waveform_path)

    track = await db.music.insert({
        "id": track_id,
        "title": final_title,
        "artist": final_artist,
        "album": final_album,
        "genre": info.get("genre", ""),
        "year": info.get("year", ""),
        "duration": info.get("duration", 0),
        "size": total,
        "bitrate": info.get("bitrate", 0),
        "filename": file.filename,
        "url": f"/uploads/music/{track_id}{ext}",
        "cover": f"/uploads/covers/{track_id}.jpg" if has_cover else None,
        "waveform_url": f"/uploads/music/{track_id}_wave.json",
        "uploader_id": user["id"],
        "uploader_name": user.get("display_name", user.get("username", "")),
        "plays": 0,
    })

    return track


@router.get("")
async def list_tracks(
    page: int = Query(1, ge=1),
    limit: int = Query(30, ge=1, le=100),
    search: Optional[str] = Query(None),
    sort: str = Query("newest"),
):
    all_tracks = await db.music.all()

    if search:
        q = search.lower()
        all_tracks = [
            t for t in all_tracks
            if q in t.get("title", "").lower()
            or q in t.get("artist", "").lower()
            or q in t.get("album", "").lower()
        ]

    if sort == "popular":
        all_tracks.sort(key=lambda t: t.get("plays", 0), reverse=True)
    elif sort == "oldest":
        all_tracks.sort(key=lambda t: t.get("created_at", ""))
    else:
        all_tracks.sort(key=lambda t: t.get("created_at", ""), reverse=True)

    total = len(all_tracks)
    start = (page - 1) * limit
    page_tracks = all_tracks[start:start + limit]

    return {"tracks": page_tracks, "total": total, "page": page}


@router.get("/{track_id}")
async def get_track(track_id: str):
    track = await db.music.get(track_id)
    if not track:
        raise HTTPException(404, "Трек не найден")

    plays = track.get("plays", 0) + 1
    await db.music.update(track_id, {"plays": plays})
    track["plays"] = plays

    return track


@router.patch("/{track_id}")
async def edit_track(
    track_id: str,
    title: Optional[str] = Form(None),
    artist: Optional[str] = Form(None),
    album: Optional[str] = Form(None),
    cover: Optional[UploadFile] = File(None),
    user: dict = Depends(get_current_user),
):
    track = await db.music.get(track_id)
    if not track:
        raise HTTPException(404, "Трек не найден")
    if track["uploader_id"] != user["id"] and user.get("role") != "admin":
        raise HTTPException(403, "Нет прав на редактирование")

    updates = {}

    if title is not None:
        updates["title"] = title
    if artist is not None:
        updates["artist"] = artist
    if album is not None:
        updates["album"] = album

    if cover is not None:
        import time as _time
        cover_dir = UPLOAD_DIR / "covers"
        cover_dir.mkdir(parents=True, exist_ok=True)
        # Detect actual extension so MIME type is served correctly
        ct = cover.content_type or ""
        _ext_map = {
            "image/jpeg": ".jpg", "image/jpg": ".jpg",
            "image/png": ".png", "image/webp": ".webp",
            "image/gif": ".gif", "image/bmp": ".bmp",
        }
        _cover_ext = _ext_map.get(ct, "")
        if not _cover_ext and cover.filename:
            _fe = Path(cover.filename).suffix.lower()
            if _fe in (".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"):
                _cover_ext = _fe if _fe != ".jpeg" else ".jpg"
        if not _cover_ext:
            _cover_ext = ".jpg"  # fallback
        cover_filename = f"{track_id}{_cover_ext}"
        cover_path = cover_dir / cover_filename
        async with aiofiles.open(cover_path, "wb") as f:
            while chunk := await cover.read(1024 * 1024):
                await f.write(chunk)
        # Append cache-bust so browsers re-fetch after cover change
        updates["cover"] = f"/uploads/covers/{cover_filename}?v={int(_time.time())}"

    if updates:
        await db.music.update(track_id, updates)

    updated = await db.music.get(track_id)
    return updated


@router.post("/{track_id}/like")
async def like_track(track_id: str, user: dict = Depends(get_current_user)):
    track = await db.music.get(track_id)
    if not track:
        raise HTTPException(404, "Трек не найден")
    likes = set(track.get("liked_by", []))
    uid = user["id"]
    if uid in likes:
        likes.discard(uid)
    else:
        likes.add(uid)
    await db.music.update(track_id, {"liked_by": list(likes)})
    return {"likes": len(likes), "liked": uid in likes}


@router.delete("/{track_id}")
async def delete_track(
    track_id: str,
    user: dict = Depends(get_current_user),
):
    track = await db.music.get(track_id)
    if not track:
        raise HTTPException(404, "Трек не найден")
    if track["uploader_id"] != user["id"] and user.get("role") != "admin":
        raise HTTPException(403, "Нет прав")
    await db.music.delete(track_id)
    return {"ok": True}
