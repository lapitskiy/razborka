import hashlib
import hmac
import os
import secrets

from fastapi import HTTPException, Request, Response

from app.auth import Credentials, _secret, authenticate
from app.products import database


def initialize_device_auth():
    with database() as connection:
        connection.execute('''
            CREATE TABLE IF NOT EXISTS mobile_devices (
                token_hash TEXT PRIMARY KEY,
                username VARCHAR(100) NOT NULL,
                credential_version TEXT NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        ''')


def credential_version():
    username = os.environ.get('ADMIN_USERNAME', '')
    password = os.environ.get('ADMIN_PASSWORD', '')
    if not username or not password:
        raise HTTPException(status_code=503, detail='Auth is not configured')
    return hmac.new(_secret(), (username + '\0' + password).encode(), hashlib.sha256).hexdigest()


def create_device(credentials: Credentials):
    authenticate(credentials, Response())
    token = secrets.token_urlsafe(32)
    with database() as connection:
        connection.execute(
            'INSERT INTO mobile_devices (token_hash, username, credential_version) VALUES (%s, %s, %s)',
            (hashlib.sha256(token.encode()).hexdigest(), credentials.username, credential_version()),
        )
    return {'token': token}


def require_device(request: Request):
    authorization = request.headers.get('authorization', '')
    scheme, separator, token = authorization.partition(' ')
    if scheme.lower() != 'bearer' or not separator or not token.isascii() or not 40 <= len(token) <= 100:
        raise HTTPException(status_code=401, detail='Device authentication required')
    with database() as connection:
        row = connection.execute(
            'SELECT username, credential_version FROM mobile_devices WHERE token_hash = %s',
            (hashlib.sha256(token.encode()).hexdigest(),),
        ).fetchone()
    if not row or not hmac.compare_digest(row['credential_version'], credential_version()):
        raise HTTPException(status_code=401, detail='Device authentication required')
    return row['username']


def revoke_device(request: Request):
    require_device(request)
    token = request.headers['authorization'].partition(' ')[2]
    with database() as connection:
        connection.execute('DELETE FROM mobile_devices WHERE token_hash = %s',
                           (hashlib.sha256(token.encode()).hexdigest(),))


def require_draft_access(request: Request, write: bool = False):
    if request.headers.get('authorization'):
        if write and request.headers.get('x-requested-with') != 'XMLHttpRequest':
            raise HTTPException(status_code=403, detail='Missing request header')
        return require_device(request)
    from app.auth import SESSION_COOKIE, read_session
    from app.avito_settings import require_admin
    require_admin(request, write=write)
    return read_session(request.cookies.get(SESSION_COOKIE))['sub']
