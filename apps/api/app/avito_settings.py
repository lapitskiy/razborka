import base64
import hashlib
import hmac
import os

from cryptography.fernet import Fernet
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, field_validator

from app.auth import SESSION_COOKIE, read_session
from app.products import database

router = APIRouter(prefix='/api/admin/settings/avito')


def initialize_avito_settings():
    with database() as connection:
        connection.execute('''
            CREATE TABLE IF NOT EXISTS avito_settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                client_id VARCHAR(255) NOT NULL,
                client_secret_encrypted TEXT NOT NULL
            )
        ''')


def require_admin(request: Request, write: bool = False):
    if write and request.headers.get('x-requested-with') != 'XMLHttpRequest':
        raise HTTPException(status_code=403, detail='Missing request header')
    session = read_session(request.cookies.get(SESSION_COOKIE))
    if session is None:
        raise HTTPException(status_code=401, detail='Login required')
    if session.get('role') != 'admin':
        raise HTTPException(status_code=403, detail='Admin access required')


def encryption():
    secret = os.environ.get('JWT_SECRET', '')
    if not secret:
        raise HTTPException(status_code=503, detail='Auth is not configured')
    key = hmac.new(secret.encode(), b'avito-settings-encryption-v1', hashlib.sha256).digest()
    return Fernet(base64.urlsafe_b64encode(key))


class AvitoCredentials(BaseModel):
    client_id: str = Field(min_length=1, max_length=255)
    client_secret: str = Field(min_length=1, max_length=1024)

    @field_validator('client_id', 'client_secret')
    @classmethod
    def validate_credentials(cls, value):
        value = value.strip()
        if not value:
            raise ValueError('Required field')
        return value


@router.get('')
def get_avito_settings(request: Request, response: Response):
    require_admin(request)
    response.headers['Cache-Control'] = 'no-store'
    with database() as connection:
        settings = connection.execute('SELECT client_id FROM avito_settings WHERE id = 1').fetchone()
    return {'configured': settings is not None, 'client_id': settings['client_id'] if settings else ''}


@router.put('')
def save_avito_settings(credentials: AvitoCredentials, request: Request, response: Response):
    require_admin(request, write=True)
    secret = encryption().encrypt(credentials.client_secret.encode()).decode('ascii')
    with database() as connection:
        connection.execute('''
            INSERT INTO avito_settings (id, client_id, client_secret_encrypted) VALUES (1, %s, %s)
            ON CONFLICT (id) DO UPDATE SET client_id = EXCLUDED.client_id,
                client_secret_encrypted = EXCLUDED.client_secret_encrypted
        ''', (credentials.client_id, secret))
    response.headers['Cache-Control'] = 'no-store'
    return {'configured': True, 'client_id': credentials.client_id}


@router.delete('', status_code=204)
def delete_avito_settings(request: Request, response: Response):
    require_admin(request, write=True)
    with database() as connection:
        connection.execute('DELETE FROM avito_settings WHERE id = 1')
    response.headers['Cache-Control'] = 'no-store'
