"""The tests run the application in a temporary folder. Video tests need ffmpeg in PATH."""
import os
import shutil
import subprocess
import tempfile
import time

import pytest

HOME = tempfile.mkdtemp(prefix="messenger-test-")
os.environ["MESSENGER_HOME"] = HOME
os.environ.pop("SMTP_HOST", None)

from fastapi.testclient import TestClient  # noqa: E402

from app.main import app  # noqa: E402

needs_ffmpeg = pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="no ffmpeg")


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c
    shutil.rmtree(HOME, ignore_errors=True)


@pytest.fixture(scope="module")
def users(client):
    """The first registered user becomes the owner."""
    out = {}
    for name in ("anna", "boris", "vera"):
        mail = f"{name}@example.com"
        client.post("/auth/send-verification", json={"email": mail})
        r = client.post("/auth/register", json={"username": name, "email": mail, "password": "secret-" + name})
        assert r.status_code == 200, r.text
        d = r.json()
        out[name] = {"id": d["user"]["id"], "role": d["user"]["role"], "token": d["token"],
                     "h": {"Authorization": "Bearer " + d["token"]}}
    return out


def test_roles_and_password_hash(client, users):
    assert [users[n]["role"] for n in ("anna", "boris")] == ["owner", "user"]
    me = client.get("/auth/me", headers=users["boris"]["h"]).json()
    assert "password_hash" not in str(me)


def test_login_is_throttled(client, users):
    codes = {client.post("/auth/login", json={"login": "vera", "password": "nope"}).status_code for _ in range(30)}
    assert codes == {401, 429}


def test_private_chat(client, users):
    a, b, v = users["anna"], users["boris"], users["vera"]
    chat = client.post("/chats", json={"type": "private", "members": [b["id"]]}, headers=a["h"]).json()
    with client.websocket_connect("/chats/ws?token=" + b["token"]) as ws:
        client.post(f"/chats/{chat['id']}/messages", json={"text": "hello"}, headers=a["h"])
        while (event := ws.receive_json())["type"] != "new_message":
            pass
        assert event["message"]["text"] == "hello"
    # somebody else can neither read nor write
    url = f"/chats/{chat['id']}/messages"
    assert client.get(url, headers=v["h"]).status_code == 403
    assert client.post(url, json={"text": "hi"}, headers=v["h"]).status_code == 403


def test_group_admin_rights(client, users):
    a, b, v = users["anna"], users["boris"], users["vera"]
    g = client.post("/chats", json={"type": "group", "name": "team", "members": [b["id"]]}, headers=a["h"]).json()
    add = {"user_ids": [v["id"]], "members": [v["id"]]}
    assert client.post(f"/chats/{g['id']}/members", json=add, headers=b["h"]).status_code == 403
    assert client.post(f"/chats/{g['id']}/members", json=add, headers=a["h"]).status_code == 200


def test_html_from_chat_is_downloaded_not_opened(client, users):
    r = client.post("/chats/upload", files={"file": ("x.html", b"<script>alert(1)</script>", "text/html")},
                    headers=users["anna"]["h"])
    got = client.get(r.json()["url"])
    assert got.headers["content-disposition"] == "attachment"


@pytest.fixture(scope="module")
def video(client, users):
    src = os.path.join(HOME, "src.mp4")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:d=7:r=10",
                    "-f", "lavfi", "-i", "sine=d=7", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", src], check=True)
    ids = {}
    for vis in ("public", "auth_only", "link_only"):
        with open(src, "rb") as f:
            r = client.post("/videos/upload", files={"file": ("src.mp4", f, "video/mp4")},
                            data={"title": vis, "visibility": vis}, headers=users["anna"]["h"])
        ids[vis] = r.json()["id"]
    for vid in ids.values():
        for _ in range(100):
            if client.get(f"/videos/{vid}/status").json()["status"] == "ready":
                break
            time.sleep(0.1)
    return ids


def playlist(client, url):
    r = client.get(url)
    return r.status_code, [ln for ln in r.text.splitlines() if ln and not ln.startswith("#")]


@needs_ffmpeg
def test_guest_gets_720p_and_user_gets_everything(client, users, video):
    url = f"/stream/{video['public']}/master.m3u8"
    assert [x.split(".")[0] for x in playlist(client, url)[1]] == ["360p", "480p", "720p"]
    full = playlist(client, url + "?token=" + users["boris"]["token"])[1]
    assert full[-1].startswith("1080p.m3u8?token=")
    assert playlist(client, f"/stream/{video['public']}/1080p.m3u8")[0] == 403


@needs_ffmpeg
def test_segments_are_made_on_request(client, video):
    base = f"/stream/{video['public']}/"
    cache = os.path.join(HOME, "uploads", "hls_cache", video["public"])
    segments = playlist(client, base + "360p.m3u8")[1]
    assert len(segments) == 3 and not os.path.exists(cache)       # 7 seconds, 3 per segment
    r = client.get(base + segments[-1])
    assert r.status_code == 200 and r.content[0] == 0x47          # MPEG-TS sync byte
    assert os.path.exists(os.path.join(cache, "360p", "2.ts"))


@needs_ffmpeg
def test_closed_video_cannot_be_opened_by_guessing_links(client, users, video):
    assert playlist(client, f"/stream/{video['auth_only']}/360p.m3u8")[0] == 403
    assert client.get(f"/stream/{video['auth_only']}/360p/0.ts").status_code == 403
    assert client.get(f"/uploads/videos/{video['auth_only']}.mp4").status_code == 400
    share = client.get(f"/videos/{video['link_only']}/share", headers=users["anna"]["h"]).json()
    token = next(str(v).split("share=")[-1] for v in share.values() if v)
    assert playlist(client, f"/stream/{video['link_only']}/master.m3u8")[0] == 403
    assert playlist(client, f"/stream/{video['link_only']}/master.m3u8?share={token}")[0] == 200
