import os
from contextlib import asynccontextmanager

import psycopg
import redis
from fastapi import FastAPI, HTTPException, Request, Response

from app.auth import SESSION_COOKIE, Credentials, authenticate, read_session
from app.avito_catalog import initialize_avito_catalog, router as avito_catalog_router
from app.avito_settings import initialize_avito_settings, router as avito_settings_router
from app.router_settings import initialize_router_settings, router as router_settings_router
from app.model_settings import initialize_model_settings, router as model_settings_router
from app.products import initialize_products, router as products_router
from app.drafts import initialize_drafts, router as drafts_router
from app.device_auth import create_device, initialize_device_auth, revoke_device


@asynccontextmanager
async def lifespan(app: FastAPI):
    initialize_products()
    initialize_avito_settings()
    initialize_router_settings()
    initialize_model_settings()
    initialize_avito_catalog()
    initialize_drafts()
    initialize_device_auth()
    yield


app = FastAPI(title="Разборка API", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.include_router(products_router)
app.include_router(avito_settings_router)
app.include_router(router_settings_router)
app.include_router(model_settings_router)
app.include_router(avito_catalog_router)
app.include_router(drafts_router)


@app.get("/api/health")
def health():
    try:
        with psycopg.connect(
            host=os.environ["POSTGRES_HOST"],
            port=os.environ["POSTGRES_PORT"],
            dbname=os.environ["POSTGRES_DB"],
            user=os.environ["POSTGRES_USER"],
            password=os.environ["POSTGRES_PASSWORD"],
            connect_timeout=2,
        ) as connection:
            connection.execute("SELECT 1")
        with redis.Redis(
            host=os.environ["REDIS_HOST"],
            port=int(os.environ["REDIS_PORT"]),
            socket_connect_timeout=2,
            socket_timeout=2,
        ) as client:
            client.ping()
    except (psycopg.Error, redis.RedisError, OSError, KeyError, ValueError):
        raise HTTPException(status_code=503, detail="Dependencies unavailable") from None
    return {"status": "ok"}


@app.post("/api/auth/login")
def login(credentials: Credentials, response: Response, request: Request):
    if request.headers.get('x-requested-with') != 'XMLHttpRequest':
        raise HTTPException(status_code=403, detail='Missing request header')
    return authenticate(credentials, response)


@app.post("/api/auth/device")
def register_device(credentials: Credentials, request: Request):
    if request.headers.get('x-requested-with') != 'XMLHttpRequest':
        raise HTTPException(status_code=403, detail='Missing request header')
    return create_device(credentials)


@app.post("/api/auth/device/revoke")
def logout_device(request: Request):
    if request.headers.get('x-requested-with') != 'XMLHttpRequest':
        raise HTTPException(status_code=403, detail='Missing request header')
    revoke_device(request)
    return {'status': 'ok'}


@app.get("/api/auth/me")
def me(request: Request):
    session = read_session(request.cookies.get(SESSION_COOKIE))
    if session is None:
        raise HTTPException(status_code=401, detail="Login required")
    return {"username": session["sub"], "role": session["role"]}


@app.post("/api/auth/logout")
def logout(response: Response, request: Request):
    if request.headers.get('x-requested-with') != 'XMLHttpRequest':
        raise HTTPException(status_code=403, detail='Missing request header')
    response.delete_cookie(SESSION_COOKIE, path="/")
    return {"status": "ok"}
