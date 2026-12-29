"""
Video endpoints: upload, list, get, search, delete, edit, recommendations.
"""
import asyncio
import re
import shutil
import uuid
from pathlib import Path

import aiofiles
from fastapi import APIRouter, HTTPException, Depends, UploadFile, File, Form, Query, Request
from pydantic import BaseModel
from typing import Optional

from app.auth import get_current_user, get_optional_user
from app.database import db
from app.config import UPLOAD_DIR, ALLOWED_VIDEO_TYPES
from app.transcoder import prepare_video

router = APIRouter(prefix="/videos", tags=["videos"])


def delete_video_files_on_disk(video: dict):
    """Best-effort removal of everything a video record left on disk: the
    original upload, its HLS renditions, and its thumbnail. Never raises —
    a missing/already-gone file is not an error here."""
    source_path = video.get("source_path")
    if source_path:
        try:
            Path(source_path).unlink(missing_ok=True)
        except Exception:
            pass

    video_id = video.get("id")
    if not video_id:
        return

    hls_dir = UPLOAD_DIR / "hls" / video_id
    if hls_dir.exists():
        shutil.rmtree(hls_dir, ignore_errors=True)

    # JIT segment cache (on-the-fly pipeline)
    jit_dir = UPLOAD_DIR / "hls_cache" / video_id
    if jit_dir.exists():
        shutil.rmtree(jit_dir, ignore_errors=True)

    thumb_path = UPLOAD_DIR / "thumbnails" / f"{video_id}.jpg"
    try:
        thumb_path.unlink(missing_ok=True)
    except Exception:
        pass


@router.post("/upload")
async def upload_video(
    file: UploadFile = File(...),
    title: str = Form(...),
    description: str = Form(""),
    visibility: str = Form("public"),
    tags: str = Form(""),
    user: dict = Depends(get_current_user),
):
    if file.content_type and file.content_type not in ALLOWED_VIDEO_TYPES:
        raise HTTPException(400, f"Неподдерживаемый формат: {file.content_type}")

    if visibility not in ("public", "auth_only", "link_only"):
        raise HTTPException(400, "Недопустимое значение visibility")

    video_id = uuid.uuid4().hex
    ext = ""
    if file.filename and "." in file.filename:
        ext = "." + file.filename.rsplit(".", 1)[-1].lower()

    source_dir = UPLOAD_DIR / "videos"
    source_path = source_dir / f"{video_id}{ext}"

    # Save uploaded file
    total = 0
    async with aiofiles.open(source_path, "wb") as f:
        while chunk := await file.read(1024 * 1024):
            await f.write(chunk)
            total += len(chunk)

    # Parse tags
    tag_list = [t.strip() for t in tags.split(",") if t.strip()] if tags else []

    # Generate share_token for link_only
    share_token = None
    if visibility == "link_only":
        share_token = uuid.uuid4().hex

    # Create video record
    await db.videos.insert({
        "id": video_id,
        "title": title,
        "description": description,
        "uploader_id": user["id"],
        "uploader_name": user.get("display_name", user.get("username", "")),
        "source_path": str(source_path),
        "source_size": total,
        "status": "processing",  # processing → transcoding → ready
        "qualities": [],
        "hls_path": None,
        "thumbnail": None,
        "duration": 0,
        "views": 0,
        "visibility": visibility,
        "tags": tag_list,
        "share_token": share_token,
    })

    # JIT pipeline: just probe + thumbnail — the video is watchable within
    # seconds; actual transcoding happens per-segment during playback.
    asyncio.create_task(prepare_video(video_id, str(source_path)))

    return {"id": video_id, "status": "processing", "message": "Видео загружено, началась обработка"}


# ─── Import from URL (yt-dlp) ────────────────────────────────────────────────

class ImportUrlRequest(BaseModel):
    url: str
    title: str = ""
    visibility: str = "public"


def _ytdlp_download(video_id: str, url: str, out_path: str) -> dict:
    """Blocking yt-dlp download (run via asyncio.to_thread). Best available
    video+audio, merged to mp4. Returns the info dict."""
    import yt_dlp

    last_pct = {"v": -10}

    def hook(d):
        if d.get("status") != "downloading" or _MAIN_LOOP is None:
            return
        total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
        done = d.get("downloaded_bytes") or 0
        if total:
            pct = int(done / total * 100)
            # Throttle DB writes: only every 10%
            if pct >= last_pct["v"] + 10:
                last_pct["v"] = pct
                try:
                    asyncio.run_coroutine_threadsafe(
                        db.videos.update(video_id, {"transcode_current": f"Скачивание {pct}%"}),
                        _MAIN_LOOP,
                    )
                except Exception:
                    pass

    opts = {
        "format": "bestvideo+bestaudio/best",
        "merge_output_format": "mp4",
        "outtmpl": out_path,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "progress_hooks": [hook],
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=True)
    return info or {}


_MAIN_LOOP = None  # set on first import request; used by the progress hook


async def _import_from_url(video_id: str, url: str):
    source_path = str(UPLOAD_DIR / "videos" / f"{video_id}.mp4")
    try:
        await db.videos.update(video_id, {"transcode_current": "Скачивание..."})
        info = await asyncio.to_thread(_ytdlp_download, video_id, url, source_path)
        video = await db.videos.get(video_id)
        if video is not None and not video.get("title"):
            await db.videos.update(video_id, {"title": info.get("title") or "Импортированное видео"})
        total = 0
        p = Path(source_path)
        if p.is_file():
            total = p.stat().st_size
        await db.videos.update(video_id, {
            "source_size": total,
            "transcode_current": None,
        })
        await prepare_video(video_id, source_path)
    except Exception as e:
        await db.videos.update(video_id, {
            "status": "error",
            "transcode_current": None,
            "error": f"Не удалось скачать: {e}"[:300],
        })


@router.post("/import-url")
async def import_video_from_url(
    req: ImportUrlRequest,
    user: dict = Depends(get_current_user),
):
    """Download a video from an external URL (YouTube etc.) via yt-dlp at the
    best available quality and run it through the normal video pipeline."""
    global _MAIN_LOOP
    _MAIN_LOOP = asyncio.get_running_loop()

    url = req.url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(400, "Укажите корректную ссылку (http/https)")
    if req.visibility not in ("public", "auth_only", "link_only"):
        raise HTTPException(400, "Недопустимое значение visibility")

    try:
        import yt_dlp  # noqa: F401
    except ImportError:
        raise HTTPException(500, "yt-dlp не установлен на сервере — выполните pip install yt-dlp и перезапустите")

    video_id = uuid.uuid4().hex
    share_token = uuid.uuid4().hex if req.visibility == "link_only" else None
    await db.videos.insert({
        "id": video_id,
        "title": req.title.strip(),
        "description": "",
        "uploader_id": user["id"],
        "uploader_name": user.get("display_name", user.get("username", "")),
        "source_path": str(UPLOAD_DIR / "videos" / f"{video_id}.mp4"),
        "source_size": 0,
        "status": "processing",
        "qualities": [],
        "hls_path": None,
        "thumbnail": None,
        "duration": 0,
        "views": 0,
        "visibility": req.visibility,
        "tags": [],
        "share_token": share_token,
        "imported_from": url,
    })
    asyncio.create_task(_import_from_url(video_id, url))
    return {"id": video_id, "status": "processing", "message": "Скачивание началось — видео появится после загрузки"}


@router.get("")
async def list_videos(
    page: int = Query(1, ge=1),
    limit: int = Query(20, ge=1, le=50),
    search: Optional[str] = Query(None),
    sort: str = Query("newest"),  # newest, popular, oldest
    status: str = Query("ready"),
    request: Request = None,
    token: Optional[str] = Query(None),
):
    user = await get_optional_user(request, token)
    all_videos = await db.videos.all()

    # Filter by status
    if status == "all":
        videos = all_videos
    else:
        videos = [v for v in all_videos if v.get("status") == "ready"]

    # Visibility filtering
    filtered = []
    for v in videos:
        vis = v.get("visibility", "public")
        if vis == "link_only":
            # Only show to owner
            if user and v.get("uploader_id") == user["id"]:
                filtered.append(v)
        elif vis == "auth_only":
            # Show only to authenticated users
            if user:
                filtered.append(v)
        else:
            # public
            filtered.append(v)
    videos = filtered

    # Search filter
    if search:
        q = search.lower()
        videos = [
            v for v in videos
            if q in v.get("title", "").lower()
            or q in v.get("description", "").lower()
            or q in v.get("uploader_name", "").lower()
        ]

    # Sort
    if sort == "popular":
        videos.sort(key=lambda v: v.get("views", 0), reverse=True)
    elif sort == "oldest":
        videos.sort(key=lambda v: v.get("created_at", ""))
    else:
        videos.sort(key=lambda v: v.get("created_at", ""), reverse=True)

    total = len(videos)
    start = (page - 1) * limit
    page_videos = videos[start:start + limit]

    # Strip source_path from response
    safe = []
    for v in page_videos:
        s = {k: v2 for k, v2 in v.items() if k != "source_path"}
        safe.append(s)

    return {"videos": safe, "total": total, "page": page, "pages": (total + limit - 1) // limit}


@router.get("/{video_id}")
async def get_video(
    video_id: str,
    request: Request = None,
    token: Optional[str] = Query(None),
    share: Optional[str] = Query(None),
):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")

    vis = video.get("visibility", "public")

    if vis == "auth_only":
        user = await get_optional_user(request, token)
        if not user:
            raise HTTPException(403, "Это видео доступно только авторизованным пользователям")

    elif vis == "link_only":
        user = await get_optional_user(request, token)
        is_owner = user and user["id"] == video.get("uploader_id")
        has_share = share and share == video.get("share_token")
        if not is_owner and not has_share:
            raise HTTPException(403, "Это видео доступно только по ссылке")

    # Increment views
    views = video.get("views", 0) + 1
    await db.videos.update(video_id, {"views": views})
    video["views"] = views

    safe = {k: v for k, v in video.items() if k != "source_path"}
    return safe


@router.patch("/{video_id}")
async def edit_video(
    video_id: str,
    title: Optional[str] = Form(None),
    description: Optional[str] = Form(None),
    visibility: Optional[str] = Form(None),
    tags: Optional[str] = Form(None),
    thumbnail: Optional[UploadFile] = File(None),
    user: dict = Depends(get_current_user),
):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")
    if video["uploader_id"] != user["id"] and user.get("role") != "admin":
        raise HTTPException(403, "Нет прав на редактирование")

    updates = {}

    if title is not None:
        updates["title"] = title
    if description is not None:
        updates["description"] = description
    if tags is not None:
        updates["tags"] = [t.strip() for t in tags.split(",") if t.strip()]
    if visibility is not None:
        if visibility not in ("public", "auth_only", "link_only"):
            raise HTTPException(400, "Недопустимое значение visibility")
        updates["visibility"] = visibility
        if visibility == "link_only" and not video.get("share_token"):
            updates["share_token"] = uuid.uuid4().hex

    if thumbnail is not None:
        thumb_dir = UPLOAD_DIR / "thumbnails"
        thumb_dir.mkdir(parents=True, exist_ok=True)
        thumb_path = thumb_dir / f"{video_id}.jpg"
        async with aiofiles.open(thumb_path, "wb") as f:
            while chunk := await thumbnail.read(1024 * 1024):
                await f.write(chunk)
        updates["thumbnail"] = f"/uploads/thumbnails/{video_id}.jpg"

    if updates:
        await db.videos.update(video_id, updates)

    updated = await db.videos.get(video_id)
    safe = {k: v for k, v in updated.items() if k != "source_path"}
    return safe


@router.get("/{video_id}/share")
async def get_share_link(
    video_id: str,
    request: Request,
    user: dict = Depends(get_current_user),
):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")
    if video["uploader_id"] != user["id"] and user.get("role") != "admin":
        raise HTTPException(403, "Нет прав")

    share_token = video.get("share_token")
    if not share_token:
        raise HTTPException(400, "Видео не имеет share-токена (visibility != link_only)")

    base_url = str(request.base_url).rstrip("/")
    share_link = f"{base_url}/videos/{video_id}?share={share_token}"
    return {"share_link": share_link, "share_token": share_token}


@router.delete("/{video_id}")
async def delete_video(
    video_id: str,
    user: dict = Depends(get_current_user),
):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")
    if video["uploader_id"] != user["id"] and user.get("role") not in ("admin", "owner", "moderator"):
        raise HTTPException(403, "Нет прав на удаление")

    delete_video_files_on_disk(video)
    await db.videos.delete(video_id)
    return {"ok": True}


@router.post("/{video_id}/like")
async def like_video(video_id: str, user: dict = Depends(get_current_user)):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")
    likes = set(video.get("liked_by", []))
    dislikes = set(video.get("disliked_by", []))
    uid = user["id"]
    if uid in likes:
        likes.discard(uid)
    else:
        likes.add(uid)
        dislikes.discard(uid)
    await db.videos.update(video_id, {"liked_by": list(likes), "disliked_by": list(dislikes)})
    return {"likes": len(likes), "dislikes": len(dislikes), "my_vote": "like" if uid in likes else None}


@router.post("/{video_id}/dislike")
async def dislike_video(video_id: str, user: dict = Depends(get_current_user)):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")
    likes = set(video.get("liked_by", []))
    dislikes = set(video.get("disliked_by", []))
    uid = user["id"]
    if uid in dislikes:
        dislikes.discard(uid)
    else:
        dislikes.add(uid)
        likes.discard(uid)
    await db.videos.update(video_id, {"liked_by": list(likes), "disliked_by": list(dislikes)})
    return {"likes": len(likes), "dislikes": len(dislikes), "my_vote": "dislike" if uid in dislikes else None}


@router.get("/{video_id}/status")
async def video_status(video_id: str):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")
    return {
        "id": video_id,
        "status": video.get("status"),
        "transcode_current": video.get("transcode_current"),
        "qualities": video.get("qualities", []),
    }


# --- Recommendations ---

STOP_WORDS = {
    "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for",
    "of", "with", "by", "from", "is", "it", "this", "that", "as", "are",
    "was", "were", "be", "been", "has", "have", "had", "do", "does", "did",
    "not", "no", "so", "if", "my", "your", "his", "her", "its", "our",
    "their", "we", "you", "he", "she", "they", "me", "him", "us", "them",
    "и", "в", "на", "с", "по", "из", "за", "к", "о", "у", "не", "что",
    "как", "это", "все", "для", "от", "до",
}

EPISODE_PATTERNS = [
    r'[Ss]\d+[Ee]\d+',
    r'Сезон\s*\d+',
    r'Серия\s*\d+',
    r'Episode\s+\d+',
    r'Season\s+\d+',
    r'Ep\.?\s*\d+',
    r'#\d+',
    r'\s+-\s+\d+$',
    r'\s+\d+$',
]


def _extract_series_base(title: str) -> Optional[str]:
    """Remove episode/season indicators to get a base series name."""
    base = title.strip()
    for pattern in EPISODE_PATTERNS:
        base = re.sub(pattern, '', base, flags=re.IGNORECASE)
    base = base.strip().rstrip(' -.,!?:;')
    if base and base != title.strip():
        return base.lower()
    return None


def _extract_episode_number(title: str) -> Optional[int]:
    """Try to extract an episode number from the title."""
    patterns = [
        r'[Ss]\d+[Ee](\d+)',
        r'Серия\s*(\d+)',
        r'Episode\s+(\d+)',
        r'Ep\.?\s*(\d+)',
        r'#(\d+)',
        r'\s+-\s+(\d+)$',
        r'\s+(\d+)$',
    ]
    for pattern in patterns:
        m = re.search(pattern, title, re.IGNORECASE)
        if m:
            return int(m.group(1))
    return None


def _title_words(title: str) -> set:
    """Get set of meaningful lowercase words from a title."""
    words = set(re.findall(r'[a-zA-Zа-яА-ЯёЁ]+', title.lower()))
    return words - STOP_WORDS


@router.get("/{video_id}/recommendations")
async def get_recommendations(video_id: str):
    video = await db.videos.get(video_id)
    if not video:
        raise HTTPException(404, "Видео не найдено")

    current_title = video.get("title", "")
    current_tags = set(video.get("tags", []))
    current_uploader = video.get("uploader_id", "")
    current_base = _extract_series_base(current_title)
    current_ep = _extract_episode_number(current_title)
    current_words = _title_words(current_title)

    all_videos = await db.videos.all()

    scored = []
    for v in all_videos:
        if v.get("id") == video_id:
            continue
        if v.get("status") != "ready":
            continue
        vis = v.get("visibility", "public")
        if vis != "public":
            continue

        score = 0
        reason = "similar"
        v_title = v.get("title", "")
        v_tags = set(v.get("tags", []))
        v_uploader = v.get("uploader_id", "")

        # Series detection
        v_base = _extract_series_base(v_title)
        if current_base and v_base and current_base == v_base:
            score += 100
            reason = "series"
            # Episode proximity bonus
            v_ep = _extract_episode_number(v_title)
            if current_ep is not None and v_ep is not None:
                distance = abs(current_ep - v_ep)
                if distance <= 1:
                    score += 50
                else:
                    score += max(0, 50 - distance * 5)

        # Shared tags
        shared_tags = current_tags & v_tags
        if shared_tags:
            tag_score = len(shared_tags) * 20
            score += tag_score
            if reason == "similar":
                reason = "tags"

        # Same uploader
        if v_uploader and v_uploader == current_uploader:
            score += 10
            if reason == "similar":
                reason = "uploader"

        # Title word overlap (Jaccard)
        v_words = _title_words(v_title)
        if current_words and v_words:
            intersection = current_words & v_words
            union = current_words | v_words
            if union:
                overlap_ratio = len(intersection) / len(union)
                score += 5 * overlap_ratio

        if score > 0:
            scored.append((score, reason, v))

    # Sort by score descending
    scored.sort(key=lambda x: x[0], reverse=True)

    # Return top 12
    results = []
    for score, reason, v in scored[:12]:
        item = {k: val for k, val in v.items() if k != "source_path"}
        item["match_reason"] = reason
        results.append(item)

    return {"recommendations": results}
