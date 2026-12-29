"""
Device push-token registration, used by the mobile app (Capacitor) to tell
the backend where to send push notifications for the current user.
"""
from fastapi import APIRouter, Depends
from pydantic import BaseModel

from app.auth import get_current_user
from app.push import register_device, unregister_device

router = APIRouter(prefix="/devices", tags=["devices"])


class RegisterDeviceRequest(BaseModel):
    token: str
    platform: str = "android"


class UnregisterDeviceRequest(BaseModel):
    token: str


@router.post("/register", status_code=201)
async def register(req: RegisterDeviceRequest, user: dict = Depends(get_current_user)):
    await register_device(user["id"], req.token, req.platform)
    return {"ok": True}


@router.post("/unregister")
async def unregister(req: UnregisterDeviceRequest, user: dict = Depends(get_current_user)):
    await unregister_device(req.token)
    return {"ok": True}
