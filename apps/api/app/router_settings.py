import base64
import hashlib
import hmac
import os
from urllib.parse import urlsplit

import psycopg
from cryptography.fernet import Fernet
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, field_validator

from app.avito_settings import require_admin
from app.products import database

router = APIRouter(prefix='/api/admin/settings/routers')


def initialize_router_settings():
    with database() as connection:
        connection.execute('''
            CREATE TABLE IF NOT EXISTS router_settings (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                base_url VARCHAR(512) NOT NULL,
                model VARCHAR(255) NOT NULL,
                flex BOOLEAN NOT NULL DEFAULT FALSE,
                api_key_encrypted TEXT NOT NULL
            )
        ''')


def encryption():
    secret = os.environ.get('JWT_SECRET', '')
    if not secret:
        raise HTTPException(status_code=503, detail='Auth is not configured')
    key = hmac.new(secret.encode(), b'router-settings-encryption-v1', hashlib.sha256).digest()
    return Fernet(base64.urlsafe_b64encode(key))


class RouterInput(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    base_url: str = Field(min_length=1, max_length=512)
    model: str = Field(min_length=1, max_length=255)
    flex: bool = False
    api_key: str | None = Field(default=None, max_length=1024)

    @field_validator('name', 'model', 'api_key')
    @classmethod
    def validate_text(cls, value):
        if value is not None:
            value = value.strip()
            if not value:
                raise ValueError('Required field')
        return value

    @field_validator('base_url')
    @classmethod
    def validate_base_url(cls, value):
        value = value.strip().rstrip('/')
        try:
            url = urlsplit(value)
            if (url.scheme != 'https' or url.hostname != 'openrouter.ai' or url.port not in (None, 443)
                    or url.username is not None or url.password is not None or url.query or url.fragment
                    or url.path != '/api/v1'):
                raise ValueError('Use the OpenRouter API URL')
        except ValueError:
            raise ValueError('Use the OpenRouter API URL') from None
        return value


@router.get('')
def list_routers(request: Request, response: Response):
    require_admin(request)
    response.headers['Cache-Control'] = 'no-store'
    with database() as connection:
        return connection.execute('SELECT id, name, base_url, model, flex FROM router_settings ORDER BY id').fetchall()


@router.post('', status_code=201)
def create_router(settings: RouterInput, request: Request, response: Response):
    require_admin(request, write=True)
    if not settings.api_key:
        raise HTTPException(status_code=422, detail='API key is required')
    encrypted = encryption().encrypt(settings.api_key.encode()).decode('ascii')
    with database() as connection:
        result = connection.execute('''
            INSERT INTO router_settings (name, base_url, model, flex, api_key_encrypted)
            VALUES (%s, %s, %s, %s, %s) RETURNING id, name, base_url, model, flex
        ''', (settings.name, settings.base_url, settings.model, settings.flex, encrypted)).fetchone()
    response.headers['Cache-Control'] = 'no-store'
    return result


@router.put('/{router_id}')
def update_router(router_id: int, settings: RouterInput, request: Request, response: Response):
    require_admin(request, write=True)
    encrypted = encryption().encrypt(settings.api_key.encode()).decode('ascii') if settings.api_key else None
    with database() as connection:
        result = connection.execute('''
            UPDATE router_settings SET name = %s, base_url = %s, model = %s, flex = %s,
                api_key_encrypted = COALESCE(%s, api_key_encrypted)
            WHERE id = %s RETURNING id, name, base_url, model, flex
        ''', (settings.name, settings.base_url, settings.model, settings.flex, encrypted, router_id)).fetchone()
    if result is None:
        raise HTTPException(status_code=404, detail='Router not found')
    response.headers['Cache-Control'] = 'no-store'
    return result


@router.delete('/{router_id}', status_code=204)
def delete_router(router_id: int, request: Request, response: Response):
    require_admin(request, write=True)
    try:
        with database() as connection:
            result = connection.execute('DELETE FROM router_settings WHERE id = %s RETURNING id', (router_id,)).fetchone()
    except psycopg.errors.ForeignKeyViolation:
        raise HTTPException(status_code=409, detail='Router is used by models') from None
    if result is None:
        raise HTTPException(status_code=404, detail='Router not found')
    response.headers['Cache-Control'] = 'no-store'
