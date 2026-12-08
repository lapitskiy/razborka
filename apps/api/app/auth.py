import base64
import hashlib
import hmac
import json
import os
import time

from fastapi import HTTPException, Response
from pydantic import BaseModel, Field

SESSION_COOKIE = "session"
SESSION_TTL_SECONDS = 8 * 60 * 60


class Credentials(BaseModel):
    username: str = Field(max_length=100)
    password: str = Field(max_length=200)


def _secret() -> bytes:
    value = os.environ.get("JWT_SECRET", "")
    if not value:
        raise HTTPException(status_code=503, detail="Auth is not configured")
    return value.encode()


def _b64encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64decode(data: str) -> bytes:
    return base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))


def _sign(payload: str) -> str:
    return _b64encode(hmac.new(_secret(), payload.encode(), hashlib.sha256).digest())


def create_token(username: str, role: str) -> str:
    claims = {"sub": username, "role": role, "exp": int(time.time()) + SESSION_TTL_SECONDS}
    payload = _b64encode(json.dumps(claims).encode())
    return f"{payload}.{_sign(payload)}"


def read_session(token: str | None) -> dict | None:
    if not token or "." not in token:
        return None
    payload, signature = token.split(".", 1)
    try:
        if not hmac.compare_digest(signature, _sign(payload)):
            return None
        claims = json.loads(_b64decode(payload))
    except (ValueError, TypeError):
        return None
    if (not isinstance(claims, dict)
            or not isinstance(claims.get("sub"), str)
            or not isinstance(claims.get("role"), str)
            or not isinstance(claims.get("exp"), (int, float))
            or claims["exp"] <= time.time()):
        return None
    return claims


def authenticate(credentials: Credentials, response: Response) -> dict:
    expected_username = os.environ.get("ADMIN_USERNAME", "")
    expected_password = os.environ.get("ADMIN_PASSWORD", "")
    valid = (
        bool(expected_username and expected_password)
        and hmac.compare_digest(credentials.username.encode(), expected_username.encode())
        and hmac.compare_digest(credentials.password.encode(), expected_password.encode())
    )
    if not valid:
        raise HTTPException(status_code=401, detail="Invalid credentials")
    response.set_cookie(
        SESSION_COOKIE,
        create_token(expected_username, "admin"),
        max_age=SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=os.environ.get("COOKIE_SECURE") == "true",
        path="/",
    )
    return {"username": expected_username, "role": "admin"}
