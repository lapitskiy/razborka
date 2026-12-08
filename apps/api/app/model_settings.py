import re

import psycopg
from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, field_validator

from app.avito_settings import require_admin
from app.products import database

router = APIRouter(prefix='/api/admin/settings/models')


def initialize_model_settings():
    with database() as connection:
        connection.execute('''
            CREATE TABLE IF NOT EXISTS model_settings (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                public_id VARCHAR(100) NOT NULL UNIQUE,
                name VARCHAR(100) NOT NULL,
                router_id BIGINT NOT NULL REFERENCES router_settings(id) ON DELETE RESTRICT,
                upstream VARCHAR(255) NOT NULL,
                flex BOOLEAN NOT NULL DEFAULT FALSE,
                active BOOLEAN NOT NULL DEFAULT TRUE
            )
        ''')


class ModelInput(BaseModel):
    public_id: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=100)
    router_id: int = Field(gt=0)
    upstream: str = Field(min_length=1, max_length=255)
    flex: bool = False
    active: bool = True

    @field_validator('public_id', 'name', 'upstream')
    @classmethod
    def validate_text(cls, value):
        value = value.strip()
        if not value:
            raise ValueError('Required field')
        return value

    @field_validator('public_id')
    @classmethod
    def validate_public_id(cls, value):
        if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*', value):
            raise ValueError('Invalid model ID')
        return value


def integrity_error(error):
    if isinstance(error, psycopg.errors.UniqueViolation):
        raise HTTPException(status_code=409, detail='Model ID already exists') from None
    if isinstance(error, psycopg.errors.ForeignKeyViolation):
        raise HTTPException(status_code=400, detail='Router not found') from None
    raise error


@router.get('')
def list_models(request: Request, response: Response):
    require_admin(request)
    response.headers['Cache-Control'] = 'no-store'
    with database() as connection:
        return connection.execute('''
            SELECT m.id, m.public_id, m.name, m.router_id, r.name AS router_name,
                   m.upstream, m.flex, m.active
            FROM model_settings m JOIN router_settings r ON r.id = m.router_id ORDER BY m.id
        ''').fetchall()


@router.post('', status_code=201)
def create_model(settings: ModelInput, request: Request, response: Response):
    require_admin(request, write=True)
    try:
        with database() as connection:
            result = connection.execute('''
                INSERT INTO model_settings (public_id, name, router_id, upstream, flex, active)
                VALUES (%s, %s, %s, %s, %s, %s)
                RETURNING id, public_id, name, router_id, upstream, flex, active
            ''', (settings.public_id, settings.name, settings.router_id, settings.upstream, settings.flex, settings.active)).fetchone()
    except psycopg.IntegrityError as error:
        integrity_error(error)
    response.headers['Cache-Control'] = 'no-store'
    return result


@router.put('/{model_id}')
def update_model(model_id: int, settings: ModelInput, request: Request, response: Response):
    require_admin(request, write=True)
    try:
        with database() as connection:
            result = connection.execute('''
                UPDATE model_settings SET public_id = %s, name = %s, router_id = %s,
                    upstream = %s, flex = %s, active = %s WHERE id = %s
                RETURNING id, public_id, name, router_id, upstream, flex, active
            ''', (settings.public_id, settings.name, settings.router_id, settings.upstream, settings.flex, settings.active, model_id)).fetchone()
    except psycopg.IntegrityError as error:
        integrity_error(error)
    if result is None:
        raise HTTPException(status_code=404, detail='Model not found')
    response.headers['Cache-Control'] = 'no-store'
    return result


@router.delete('/{model_id}', status_code=204)
def delete_model(model_id: int, request: Request, response: Response):
    require_admin(request, write=True)
    with database() as connection:
        result = connection.execute('DELETE FROM model_settings WHERE id = %s RETURNING id', (model_id,)).fetchone()
    if result is None:
        raise HTTPException(status_code=404, detail='Model not found')
    response.headers['Cache-Control'] = 'no-store'
