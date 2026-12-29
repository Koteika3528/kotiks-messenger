"""
Video streaming (HLS) and uploaded files.

Nothing is transcoded in advance. Playlists are built in memory from the video's metadata,
and a .ts segment is encoded the first time a player asks for it (see transcoder.py), then
kept in the cache.

Access is checked when a playlist is requested. Players fetch segments without the user's
token, so every segment link carries a signature for this video and quality.
"""
import asyncio
import hashlib
import hmac
import mimetypes
from typing import Optional
from urllib.parse import urlencode

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse

from app.auth import get_optional_user
from app.config import GUEST_MAX_HEIGHT, HLS_SEGMENT_DURATION, QUALITY_PRESETS, SECRET_KEY, UPLOAD_DIR
from app.database import db
from app.transcoder import generate_jit_segment, readahead_jit_segments

router = APIRouter(tags=["streaming"])

PLAYLIST = "application/vnd.apple.mpegurl"
NO_CACHE = {"Cache-Control": "no-cache"}
_background: set = set()


def _signature(video_id: str, label: str) -> str:
    return hmac.new(SECRET_KEY.encode(), f"hls:{video_id}:{label}".encode(), hashlib.sha256).hexdigest()[:32]


def _check_video_access(video, user, share):
    vis = video.get("visibility", "public")
    if vis == "auth_only" and not user:
        raise HTTPException(403, "Это видео доступно только авторизованным пользователям")
    if vis == "link_only":
        is_owner = user and user["id"] == video.get("uploader_id")
        if not is_owner and not (share and share == video.get("share_token")):
            raise HTTPException(403, "Это видео доступно только по ссылке")


async def _ready_video(video_id: str) -> dict:
    video = await db.videos.get(video_id)
    if not video or video.get("status") != "ready":
        raise HTTPException(404, "Видео не найдено или ещё обрабатывается")
    return video


def _master_playlist(video, is_authed: bool, query: str) -> str:
    src_w, src_h = video.get("source_width") or 0, video.get("source_height") or 1
    presets = {p[0]: p for p in QUALITY_PRESETS}
    lines = ["#EXTM3U"]
    for q in video.get("qualities", []):
        height, preset = q["height"], presets.get(q["label"])
        if not preset or (height > GUEST_MAX_HEIGHT and not is_authed):
            continue
        bandwidth = sum(int(rate.rstrip("k")) * 1000 for rate in preset[2:4])
        width = int(src_w * height / src_h)
        width += width % 2
        lines.append(f'#EXT-X-STREAM-INF:BANDWIDTH={bandwidth},RESOLUTION={width}x{height},NAME="{q["label"]}"')
        lines.append(q["label"] + ".m3u8" + query)
    return "\n".join(lines) + "\n"


def _variant_playlist(video, label: str) -> str:
    duration, seg = float(video.get("duration") or 0), HLS_SEGMENT_DURATION
    total = max(1, int(-(-duration // seg)))  # round up
    sig = _signature(video["id"], label)
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", f"#EXT-X-TARGETDURATION:{seg}",
             "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD"]
    for n in range(total):
        lines.append(f"#EXTINF:{min(seg, duration - n * seg):.3f},")
        lines.append(f"{label}/{n}.ts?sig={sig}")
    lines.append("#EXT-X-ENDLIST")
    return "\n".join(lines) + "\n"


@router.get("/stream/{video_id}/{playlist}.m3u8")
async def stream_playlist(video_id: str, playlist: str, request: Request,
                          token: Optional[str] = Query(None), share: Optional[str] = Query(None)):
    """master.m3u8 lists the qualities, 720p.m3u8 and so on list the segments."""
    user = await get_optional_user(request, token)
    video = await _ready_video(video_id)
    _check_video_access(video, user, share)

    if playlist == "master":
        params = {k: v for k, v in (("token", token if user else None), ("share", share)) if v}
        body = _master_playlist(video, user is not None, "?" + urlencode(params) if params else "")
    else:
        quality = next((q for q in video.get("qualities", []) if q["label"] == playlist), None)
        if not quality:
            raise HTTPException(404, "Качество не найдено")
        if quality["height"] > GUEST_MAX_HEIGHT and not user:
            raise HTTPException(403, f"Качество {playlist} доступно только авторизованным пользователям")
        body = _variant_playlist(video, playlist)
    return Response(body, media_type=PLAYLIST, headers=NO_CACHE)


@router.get("/stream/{video_id}/{label}/{segment}.ts")
async def stream_segment(video_id: str, label: str, segment: int, sig: str = Query("")):
    """Encode the segment on the first request, then serve it from the cache."""
    if not hmac.compare_digest(sig, _signature(video_id, label)):
        raise HTTPException(403, "Неверная ссылка на сегмент")
    video = await _ready_video(video_id)
    path = await generate_jit_segment(video, label, segment) if segment >= 0 else None
    if not path:
        raise HTTPException(404, "Сегмент не найден")

    # prepare the next segments while this one is playing
    task = asyncio.create_task(readahead_jit_segments(video, label, segment))
    _background.add(task)
    task.add_done_callback(_background.discard)
    return FileResponse(path, media_type="video/MP2T", headers={"Cache-Control": "public, max-age=31536000"})


@router.get("/uploads/{media_type}/{filename}")
async def serve_upload(media_type: str, filename: str):
    """Thumbnails, covers, avatars, music and chat files. Range requests are handled by FileResponse.
    Source videos are not served: they are available only through /stream with its access checks."""
    if media_type not in ("thumbnails", "covers", "music", "avatars", "chat_files"):
        raise HTTPException(400, "Недопустимый тип")
    folder = (UPLOAD_DIR / media_type).resolve()
    path = (folder / filename).resolve()
    if path.parent != folder:
        raise HTTPException(400, "Недопустимый путь")
    if not path.is_file():
        raise HTTPException(404, "Файл не найден")
    mime = mimetypes.guess_type(path.name)[0]
    headers = {"X-Content-Type-Options": "nosniff",
               "Cache-Control": "public, max-age=86400" if media_type in ("thumbnails", "covers", "avatars") else "no-cache"}
    # a file sent to a chat must not run as a page of this site
    if media_type == "chat_files" and not (mime or "").startswith(("image/", "video/", "audio/")) or mime == "image/svg+xml":
        headers["Content-Disposition"] = "attachment"
    return FileResponse(path, media_type=mime or "application/octet-stream", headers=headers)
