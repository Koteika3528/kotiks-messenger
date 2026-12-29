# Kotik's Messenger

[По-русски](README.ru.md)

A self-hosted messenger with a video and music library in the same app. I made it for a small group of people, so that chats and shared files stay on our own computer. The backend is FastAPI, the web client is plain JavaScript, and there is a small Android wrapper made with Capacitor.

![Group chat](docs/chat.png)

Chats are private or group. You can reply, edit and delete messages, send files, see who is typing and who has read a message. New messages arrive over WebSocket; if the person is offline, they get a push notification and later an e-mail. There are no calls.

Video can be uploaded or imported by link. Each video is open to everyone, to registered users, or only by link. Guests see up to 720p. Music has a queue and artist pages.

## Video without waiting

At first the server converted every video to all qualities right after upload. It took a long time and a lot of disk space, and most of the result was never watched.

Now an upload only reads the metadata and takes a thumbnail, and the video can be opened a few seconds later. HLS playlists are built in memory. When the player asks for a 3-second segment, ffmpeg encodes just that segment and puts it in a cache, and the next few are prepared in advance. If two people ask for the same segment, it is encoded once. The server looks for a working NVIDIA, Intel or AMD encoder and falls back to the CPU. The code is in [app/transcoder.py](app/transcoder.py) and [app/routers/stream_routes.py](app/routers/stream_routes.py).

## Running

Python 3.11 or newer. If ffmpeg is not installed, it is downloaded on the first start.

```
pip install -r requirements.txt
python run.py
```

Open http://127.0.0.1:8000. The first registered user becomes the owner.

Settings are environment variables:

| Variable | Default | |
|---|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `8000` | where to listen |
| `MESSENGER_HOME` | project folder | where `data` and `uploads` live |
| `APP_URL` | `http://localhost:8000` | address used in e-mails |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | empty | without them registration does not ask for an e-mail code |
| `FCM_PROJECT_ID` | empty | push notifications |
| `JIT_CACHE_MAX_MB` | `0` | cache limit for video segments, 0 means no limit |

The Android app is described in [mobile-app/README.md](mobile-app/README.md).

## Tests

```
pip install pytest httpx
pytest
```

They cover registration, login limits, chats with WebSocket, access rights and streaming. The video tests generate a clip with ffmpeg and are skipped if it is not installed.

## Limitations

Data is stored in JSON files that are rewritten on every change. That was enough for a small group; for more people it should be SQLite or PostgreSQL. Files sent to chats are available to anyone who has the full link. The interface is in Russian.

## Contact

I take on work like this: web services, chats, video streaming. Telegram [@kotik3528](https://t.me/kotik3528). Bugs go to [Issues](https://github.com/Koteika3528/kotiks-messenger/issues).

MIT license. <sub>Written with the help of Claude.</sub>
