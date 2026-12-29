"""
Kotik's Messenger — dev. Kotik's — FastAPI backend.
Serves video/music streaming with HLS, auth, uploads.
"""
import logging
from logging.handlers import RotatingFileHandler
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse

from app.config import DATA_DIR, HOME, UPLOAD_DIR

_fmt = logging.Formatter("%(asctime)s  %(levelname)-8s  %(name)s: %(message)s",
                         datefmt="%Y-%m-%d %H:%M:%S")

# Console handler
_console = logging.StreamHandler()
_console.setFormatter(_fmt)

# File handler, 5 MB x 3 backups
_log_path = HOME / "logs.txt"
_file = RotatingFileHandler(_log_path, maxBytes=5 * 1024 * 1024, backupCount=3, encoding="utf-8")
_file.setFormatter(_fmt)

logging.basicConfig(level=logging.INFO, handlers=[_console, _file])
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Kotik's Messenger starting...")
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    for sub in ("videos", "hls", "music", "thumbnails", "covers", "avatars", "chat_files"):
        (UPLOAD_DIR / sub).mkdir(exist_ok=True)

    # Ensure the first registered user has the 'owner' role
    try:
        from app.database import db as _db
        users = await _db.users.all()
        has_owner = any(u.get("role") == "owner" for u in users)
        if not has_owner and users:
            first = users[0]
            await _db.users.update(first["id"], {"role": "owner"})
            logger.info(f"Promoted '{first.get('username')}' to owner (no owner existed)")
    except Exception as _e:
        logger.warning(f"Owner promotion check failed: {_e}")

    logger.info("Ready.")
    yield
    logger.info("Shutdown.")


app = FastAPI(
    title="Kotik's Messenger API",
    description="Chats, video and music on your own server",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# Import and register routers
from app.routers.auth_routes import router as auth_router
from app.routers.video_routes import router as video_router
from app.routers.music_routes import router as music_router
from app.routers.stream_routes import router as stream_router
from app.routers.chat_routes import router as chat_router
from app.routers.chat_routes import user_router as chat_user_router
from app.routers.admin_routes import router as admin_router
from app.routers.device_routes import router as device_router
from app.routers.servers_routes import router as servers_router

app.include_router(auth_router)
app.include_router(video_router)
app.include_router(music_router)
app.include_router(stream_router)
app.include_router(chat_router)
app.include_router(chat_user_router)
app.include_router(admin_router)
app.include_router(device_router)
app.include_router(servers_router)


@app.get("/api/health", tags=["health"])
async def health():
    return {"ok": True, "version": "1.0.0"}


# Serve frontend static files via catch-all GET (won't intercept WebSocket)
static_dir = Path(__file__).parent.parent / "static"


@app.get("/{full_path:path}")
async def serve_static(full_path: str):
    """Serve static files — MUST be last route (catches all GET)."""
    if static_dir.exists():
        file = static_dir / full_path
        if file.is_file() and static_dir in file.resolve().parents:
            # HTML: never cache. JS/CSS: revalidate every time (ETag-based).
            if file.suffix == ".html":
                headers = {"Cache-Control": "no-store, no-cache, must-revalidate", "Pragma": "no-cache"}
            else:
                headers = {"Cache-Control": "no-cache, must-revalidate"}
            return FileResponse(file, headers=headers)
        index = static_dir / "index.html"
        if index.is_file():
            headers = {"Cache-Control": "no-store, no-cache, must-revalidate", "Pragma": "no-cache"}
            return FileResponse(index, headers=headers)
    return HTMLResponse("<h1>Not Found</h1>", status_code=404)
