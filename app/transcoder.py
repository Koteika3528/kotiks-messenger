"""
FFmpeg: HLS segments on demand, thumbnails, audio metadata, cover art, waveforms.

Note: uses subprocess.run via asyncio.to_thread() for Windows compatibility
(asyncio.create_subprocess_exec fails on Windows with uvicorn --reload).

GPU encoding: on first use, probes for a working hardware H.264 encoder
(NVIDIA NVENC -> Intel Quick Sync -> AMD AMF, in that order) and — if one
actually works on this machine — uses it for every transcode from then on,
falling back to the CPU encoder (libx264) automatically if no GPU is
available, or per-job if a GPU encode happens to fail. See
detect_hw_encoder() below.
"""
import asyncio
import json
import logging
import os
import subprocess
from pathlib import Path
from typing import Optional

from app.config import (
    UPLOAD_DIR, QUALITY_PRESETS, MAX_QUALITY_HEIGHT,
    HLS_SEGMENT_DURATION, JIT_CACHE_MAX_MB,
)
from app.database import db

logger = logging.getLogger(__name__)


def _run_cmd(cmd: list, capture=True, timeout=3600) -> subprocess.CompletedProcess:
    """Run a subprocess command (blocking). Use via asyncio.to_thread()."""
    return subprocess.run(
        cmd,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.PIPE if capture else subprocess.DEVNULL,
        timeout=timeout,  # 1-hour cap for long transcodes by default
    )


# ─── GPU (hardware) encoder auto-detection ──────────────────────────────────
# None = not probed yet. False = probed, nothing usable found (use CPU).
# dict = the working encoder to use.
_hw_encoder_cache = None

_HW_CANDIDATES = [
    {"name": "h264_nvenc", "label": "NVIDIA GPU (NVENC)", "encode_args": ["-preset", "fast"]},
    {"name": "h264_qsv", "label": "Intel GPU (Quick Sync)", "encode_args": ["-preset", "fast"]},
    {"name": "h264_amf", "label": "AMD GPU (AMF)", "encode_args": ["-quality", "speed"]},
]


async def detect_hw_encoder() -> Optional[dict]:
    """Probe once (and cache for the life of the process) for a GPU H.264
    encoder that actually works on this machine — not just one that's
    compiled into this ffmpeg build, but one that successfully encodes a
    throwaway test clip right now. Tries NVIDIA, then Intel, then AMD.
    Returns None (meaning: use libx264 on the CPU) if nothing works, and
    never raises — a probing hiccup just means "no GPU available"."""
    global _hw_encoder_cache
    if _hw_encoder_cache is not None:
        return _hw_encoder_cache or None

    for cand in _HW_CANDIDATES:
        test_cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "color=c=black:s=64x64:d=0.1",
            "-frames:v", "1", "-c:v", cand["name"], *cand["encode_args"],
            "-f", "null", "-",
        ]
        try:
            result = await asyncio.to_thread(_run_cmd, test_cmd, True, 15)
            if result.returncode == 0:
                logger.info(f"GPU-кодировщик найден и работает: {cand['label']} ({cand['name']}) — транскодирование будет идти на видеокарте.")
                _hw_encoder_cache = cand
                return cand
        except Exception:
            continue

    logger.info("Рабочий GPU-кодировщик не найден — используется CPU (libx264).")
    _hw_encoder_cache = False
    return None


def _video_encode_args(hw: Optional[dict], vbitrate: str) -> list:
    """Build the -c:v ... args for either the detected GPU encoder or the
    CPU fallback (libx264), targeting the same bitrate either way."""
    if hw:
        return ["-c:v", hw["name"], *hw["encode_args"], "-b:v", vbitrate]
    return ["-c:v", "libx264", "-preset", "fast", "-b:v", vbitrate]


async def get_video_info(filepath: str) -> dict:
    """Probe video with ffprobe -> dict with width, height, duration, etc."""
    cmd = [
        "ffprobe", "-v", "quiet", "-print_format", "json",
        "-show_format", "-show_streams", filepath,
    ]
    result = await asyncio.to_thread(_run_cmd, cmd)
    data = json.loads(result.stdout)
    video_stream = next(
        (s for s in data.get("streams", []) if s.get("codec_type") == "video"), {}
    )
    fmt = data.get("format", {})
    return {
        "width": int(video_stream.get("width", 0)),
        "height": int(video_stream.get("height", 0)),
        "duration": float(fmt.get("duration", 0)),
        "size": int(fmt.get("size", 0)),
        "codec": video_stream.get("codec_name", ""),
    }


async def extract_thumbnail(filepath: str, output: str, at_second: float = 1.0):
    """Extract a single frame as JPEG thumbnail."""
    cmd = [
        "ffmpeg", "-y", "-ss", str(at_second), "-i", filepath,
        "-vframes", "1", "-vf", "scale=640:-2", "-q:v", "5", output,
    ]
    await asyncio.to_thread(_run_cmd, cmd)


# ═══ JIT (on-the-fly) pipeline ═══════════════════════════════════════════════
# Videos are NOT transcoded upfront anymore. Upload just probes the file and
# extracts a thumbnail — the video is watchable seconds later. Actual HLS
# segments are encoded the moment a player asks for them (and cached), so
# disk only ever holds what people actually watch.

async def prepare_video(video_id: str, source_path: str):
    """Probe + thumbnail + mark ready. Replaces upfront transcoding."""
    try:
        info = await get_video_info(source_path)
    except Exception:
        await db.videos.update(video_id, {"status": "error"})
        return

    src_height = info["height"]
    src_width = info["width"]
    effective_height = min(src_height, MAX_QUALITY_HEIGHT)
    presets = [p for p in QUALITY_PRESETS if p[1] <= effective_height]
    if not presets:
        presets = [QUALITY_PRESETS[0]]

    thumb_path = str(UPLOAD_DIR / "thumbnails" / f"{video_id}.jpg")
    try:
        await extract_thumbnail(source_path, thumb_path, at_second=min(1.0, info["duration"] / 3))
    except Exception:
        pass

    await db.videos.update(video_id, {
        "status": "ready",
        "jit": True,  # marks the on-the-fly pipeline (no pregenerated files)
        "duration": info["duration"],
        "source_width": src_width,
        "source_height": src_height,
        "thumbnail": f"/uploads/thumbnails/{video_id}.jpg",
        "qualities": [{"label": p[0], "height": p[1], "playlist": f"{p[0]}.m3u8"} for p in presets],
        "hls_path": f"/uploads/hls/{video_id}/master.m3u8",
        "transcode_current": None,
    })
    logger.info(f"Video {video_id} ready (JIT, {src_width}x{src_height}, {info['duration']:.0f}s)")


_seg_locks: dict = {}
_jit_gen_count = 0


def jit_cache_dir(video_id: str, label: str) -> Path:
    return UPLOAD_DIR / "hls_cache" / video_id / label


async def generate_jit_segment(video: dict, label: str, seg_idx: int) -> Optional[Path]:
    """Encode ONE HLS segment on demand (with per-segment locking so two
    players asking for the same piece don't spawn two ffmpegs). Cached —
    the second viewer gets it straight from disk."""
    global _jit_gen_count
    video_id = video["id"]
    out_dir = jit_cache_dir(video_id, label)
    out_path = out_dir / f"{seg_idx}.ts"
    if out_path.exists():
        return out_path

    preset = next((p for p in QUALITY_PRESETS if p[0] == label), None)
    source_path = video.get("source_path")
    duration = float(video.get("duration") or 0)
    if not preset or not source_path or not Path(source_path).is_file():
        return None

    start = seg_idx * HLS_SEGMENT_DURATION
    if start >= duration:
        return None
    seg_dur = min(HLS_SEGMENT_DURATION, duration - start)

    key = (video_id, label, seg_idx)
    lock = _seg_locks.setdefault(key, asyncio.Lock())
    async with lock:
        if out_path.exists():
            return out_path
        out_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = out_dir / f"{seg_idx}.ts.tmp"

        _, height, vbitrate, abitrate = preset
        hw = await detect_hw_encoder()

        def _build(encode_args):
            return [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                # -ss BEFORE -i is frame-accurate when re-encoding, and fast
                "-ss", f"{start:.3f}", "-t", f"{seg_dur:.3f}",
                "-i", source_path,
                "-vf", f"scale=-2:{height}",
                *encode_args,
                "-c:a", "aac", "-b:a", abitrate, "-ac", "2",
                # Shift timestamps so independently-encoded segments line up
                # into one continuous timeline for the player
                "-muxdelay", "0", "-muxpreload", "0",
                "-output_ts_offset", f"{start:.3f}",
                "-f", "mpegts", str(tmp_path),
            ]

        result = await asyncio.to_thread(_run_cmd, _build(_video_encode_args(hw, vbitrate)), True, 120)
        if result.returncode != 0 and hw:
            logger.warning(f"GPU JIT-сегмент не удался ({video_id}/{label}/{seg_idx}) — повтор на CPU.")
            result = await asyncio.to_thread(_run_cmd, _build(_video_encode_args(None, vbitrate)), True, 120)
        if result.returncode != 0 or not tmp_path.exists():
            logger.error(f"JIT segment failed: {video_id}/{label}/{seg_idx}: {(result.stderr or b'')[:300]}")
            tmp_path.unlink(missing_ok=True)
            return None
        tmp_path.replace(out_path)

    _seg_locks.pop(key, None)
    _jit_gen_count += 1
    # Pruning only if a cache cap is configured (default: keep everything —
    # watched segments accumulate into complete videos over time)
    if JIT_CACHE_MAX_MB > 0 and _jit_gen_count % 40 == 0:
        asyncio.get_event_loop().run_in_executor(None, _prune_jit_cache)
    return out_path


async def readahead_jit_segments(video: dict, label: str, from_idx: int, count: int = 3):
    """Fire-and-forget: pre-encode the next few segments so playback never
    has to wait for ffmpeg once it's rolling."""
    duration = float(video.get("duration") or 0)
    total = max(1, int(-(-duration // HLS_SEGMENT_DURATION)))  # ceil
    for i in range(from_idx + 1, min(from_idx + 1 + count, total)):
        try:
            await generate_jit_segment(video, label, i)
        except Exception:
            break


def _prune_jit_cache():
    """Keep the JIT cache under JIT_CACHE_MAX_MB by deleting the segments
    nobody has touched for the longest time. No-op when the cap is 0
    (unlimited — the default)."""
    if JIT_CACHE_MAX_MB <= 0:
        return
    root = UPLOAD_DIR / "hls_cache"
    if not root.exists():
        return
    files = []
    total = 0
    for p in root.rglob("*.ts"):
        try:
            st = p.stat()
            files.append((st.st_atime, st.st_size, p))
            total += st.st_size
        except OSError:
            continue
    cap = JIT_CACHE_MAX_MB * 1024 * 1024
    if total <= cap:
        return
    files.sort()  # oldest atime first
    for _, size, p in files:
        try:
            p.unlink()
            total -= size
        except OSError:
            pass
        if total <= cap * 0.9:
            break
    logger.info(f"JIT cache pruned to {total // (1024*1024)} MB")


async def get_audio_info(filepath: str) -> dict:
    """Probe audio file for metadata."""
    cmd = [
        "ffprobe", "-v", "quiet", "-print_format", "json",
        "-show_format", "-show_streams", filepath,
    ]
    result = await asyncio.to_thread(_run_cmd, cmd)
    data = json.loads(result.stdout)
    fmt = data.get("format", {})
    tags = fmt.get("tags", {})

    norm = {k.lower(): v for k, v in tags.items()}

    return {
        "duration": float(fmt.get("duration", 0)),
        "size": int(fmt.get("size", 0)),
        "bitrate": int(fmt.get("bit_rate", 0)),
        "title": norm.get("title", ""),
        "artist": norm.get("artist", norm.get("album_artist", "")),
        "album": norm.get("album", ""),
        "genre": norm.get("genre", ""),
        "year": norm.get("date", norm.get("year", "")),
    }


async def extract_cover_art(filepath: str, output: str) -> bool:
    """Extract embedded cover art from audio file."""
    cmd = [
        "ffmpeg", "-y", "-i", filepath,
        "-an", "-vcodec", "mjpeg", "-vframes", "1", output,
    ]
    result = await asyncio.to_thread(_run_cmd, cmd)
    return result.returncode == 0 and os.path.exists(output) and os.path.getsize(output) > 0


async def generate_waveform(filepath: str, output_json: str, bars: int = 200):
    """Generate waveform data as JSON array of amplitudes (0-1)."""
    cmd = [
        "ffmpeg", "-i", filepath,
        "-ac", "1", "-f", "s16le", "-ar", "8000", "-"
    ]
    result = await asyncio.to_thread(_run_cmd, cmd)
    if not result.stdout:
        return

    import struct
    samples = struct.unpack(f"<{len(result.stdout)//2}h", result.stdout)
    chunk_size = max(1, len(samples) // bars)
    waveform = []
    for i in range(0, len(samples), chunk_size):
        chunk = samples[i:i+chunk_size]
        rms = (sum(s*s for s in chunk) / len(chunk)) ** 0.5
        waveform.append(round(min(rms / 32768, 1.0), 4))

    with open(output_json, "w") as f:
        json.dump(waveform[:bars], f)
