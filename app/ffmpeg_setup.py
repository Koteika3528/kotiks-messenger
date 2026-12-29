"""
FFmpeg setup — find local full build or download from GitHub if needed.
Works on Windows and Linux.
"""
import os
import platform
import shutil
import zipfile
import tarfile
import urllib.request
import tempfile

from app.config import BASE_DIR

# Auto-discover any ffmpeg*full_build directories in project root
FFMPEG_LOCAL_DIRS = []
for d in sorted(BASE_DIR.iterdir()):
    if d.is_dir() and d.name.lower().startswith("ffmpeg") and "full_build" in d.name.lower():
        bin_dir = d / "bin"
        if bin_dir.exists():
            FFMPEG_LOCAL_DIRS.append(bin_dir)
        else:
            FFMPEG_LOCAL_DIRS.append(d)

# Fallback download directory (only used if no local build and not on PATH)
FFMPEG_DL_DIR = BASE_DIR / "ffmpeg_dl"

# BtbN GitHub releases — reliable, up-to-date builds
FFMPEG_URLS = {
    "Windows": "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
    "Linux": "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz",
}


def _find_ffmpeg() -> bool:
    """Check if ffmpeg is on PATH (including our added dirs)."""
    return shutil.which("ffmpeg") is not None


def _add_to_path():
    """Add all known FFmpeg dirs to PATH."""
    path = os.environ.get("PATH", "")
    for d in FFMPEG_LOCAL_DIRS + [FFMPEG_DL_DIR]:
        s = str(d)
        if s not in path:
            os.environ["PATH"] = s + os.pathsep + os.environ.get("PATH", "")


def ensure_ffmpeg():
    """Find or download FFmpeg, add to PATH."""
    _add_to_path()
    if _find_ffmpeg():
        where = shutil.which("ffmpeg")
        print(f"[FFmpeg] Found: {where}")
        return

    system = platform.system()
    url = FFMPEG_URLS.get(system)
    if not url:
        print(f"[FFmpeg] No auto-download for {system}. Install FFmpeg manually.")
        return

    print(f"[FFmpeg] Not found. Downloading for {system}...")
    FFMPEG_DL_DIR.mkdir(exist_ok=True)

    try:
        with tempfile.TemporaryDirectory() as tmp:
            archive_name = url.rsplit("/", 1)[-1]
            archive_path = os.path.join(tmp, archive_name)

            def _progress(block, block_size, total):
                done = block * block_size
                if total > 0:
                    pct = min(100, done * 100 // total)
                    print(f"\r[FFmpeg] Downloading... {pct}%", end="", flush=True)

            urllib.request.urlretrieve(url, archive_path, _progress)
            print()

            print("[FFmpeg] Extracting...")
            if archive_name.endswith(".zip"):
                with zipfile.ZipFile(archive_path) as zf:
                    zf.extractall(tmp)
            elif archive_name.endswith(".tar.xz"):
                with tarfile.open(archive_path, "r:xz") as tf:
                    tf.extractall(tmp)

            for root, dirs, files in os.walk(tmp):
                for fname in files:
                    if fname in ("ffmpeg", "ffmpeg.exe", "ffprobe", "ffprobe.exe"):
                        src = os.path.join(root, fname)
                        dst = FFMPEG_DL_DIR / fname
                        shutil.copy2(src, dst)
                        if system != "Windows":
                            os.chmod(str(dst), 0o755)

        _add_to_path()
        if _find_ffmpeg():
            print(f"[FFmpeg] Successfully installed to {FFMPEG_DL_DIR}")
        else:
            print("[FFmpeg] Warning: downloaded but binary not found")

    except Exception as e:
        print(f"[FFmpeg] Download failed: {e}")
        print("[FFmpeg] Please install FFmpeg manually: https://ffmpeg.org/download.html")
