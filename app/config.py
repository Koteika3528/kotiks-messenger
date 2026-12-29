"""
Kotik's Messenger configuration.
"""
import os
import secrets
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
# Where the data lives. Separate from the code, so that it can be put on another disk.
HOME = Path(os.getenv("MESSENGER_HOME", BASE_DIR))
DATA_DIR = HOME / "data"
UPLOAD_DIR = HOME / "uploads"

HOME.mkdir(parents=True, exist_ok=True)
DATA_DIR.mkdir(exist_ok=True)
UPLOAD_DIR.mkdir(exist_ok=True)
for sub in ("videos", "hls", "music", "thumbnails", "covers", "avatars"):
    (UPLOAD_DIR / sub).mkdir(exist_ok=True)



def _load_secret() -> str:
    """JWT key: from JWT_SECRET, otherwise generated once and kept in data/secret.key.
    Changing it logs everyone out."""
    if os.getenv("JWT_SECRET"):
        return os.environ["JWT_SECRET"]
    path = DATA_DIR / "secret.key"
    if not path.exists():
        path.touch(mode=0o600)
        path.write_text(secrets.token_urlsafe(48), encoding="utf-8")
    return path.read_text(encoding="utf-8").strip()


SECRET_KEY = _load_secret()

# SMTP (email)
SMTP_HOST = os.getenv("SMTP_HOST", "")
SMTP_PORT = int(os.getenv("SMTP_PORT", "587"))
SMTP_USER = os.getenv("SMTP_USER", "")
SMTP_PASS = os.getenv("SMTP_PASS", "")
SMTP_FROM = os.getenv("SMTP_FROM", SMTP_USER)
SMTP_TLS  = os.getenv("SMTP_TLS", "true").lower() == "true"  # STARTTLS
APP_URL   = os.getenv("APP_URL", "http://localhost:8000")  # used in email links
ALGORITHM = "HS256"

# Push notifications (Firebase Cloud Messaging) — optional. If either of these
# isn't set, push notifications are silently disabled and everything else
# keeps working normally (WebSocket + email fallback still apply).
FCM_PROJECT_ID = os.getenv("FCM_PROJECT_ID", "")
FCM_SERVICE_ACCOUNT_FILE = os.getenv(
    "FCM_SERVICE_ACCOUNT_FILE", str(BASE_DIR / "firebase-service-account.json")
)
ACCESS_TOKEN_EXPIRE_MINUTES = 60 * 24 * 7   # 7 days
REFRESH_TOKEN_EXPIRE_DAYS = 30

# Video quality presets  (label, height, video_bitrate, audio_bitrate)
QUALITY_PRESETS = [
    ("360p",  360,  "800k",   "96k"),
    ("480p",  480,  "1400k",  "128k"),
    ("720p",  720,  "2800k",  "128k"),
    ("1080p", 1080, "5000k",  "192k"),
    ("1440p", 1440, "8000k",  "192k"),
    ("2160p", 2160, "14000k", "256k"),
    ("4320p", 4320, "40000k", "256k"),
]

MAX_QUALITY_HEIGHT = 4320  # 8K cap

# Short segments = the player can switch quality / recover from a network
# hiccup much faster (matters on flaky mobile connections). With JIT
# transcoding there's no "more files on disk" downside to going small.
HLS_SEGMENT_DURATION = 3  # seconds

# JIT (on-the-fly) HLS: segments are generated when first requested and kept
# forever — over time each watched video accumulates its full segment set, so
# repeat views cost nothing. Set JIT_CACHE_MAX_MB to a number > 0 to instead
# cap the cache and auto-prune the least-recently-watched segments.
JIT_CACHE_MAX_MB = int(os.getenv("JIT_CACHE_MAX_MB", "0"))  # 0 = keep everything

GUEST_MAX_HEIGHT = 720  # max quality without auth

ALLOWED_VIDEO_TYPES = {
    "video/mp4", "video/webm", "video/x-matroska", "video/quicktime",
    "video/avi", "video/x-msvideo", "video/x-flv",
}
ALLOWED_AUDIO_TYPES = {
    "audio/mpeg", "audio/mp3", "audio/ogg", "audio/wav", "audio/flac",
    "audio/aac", "audio/x-m4a", "audio/mp4", "audio/webm",
    "audio/x-wav", "audio/x-flac", "audio/x-aac",
    "application/octet-stream",  # fallback when browser can't detect
}
