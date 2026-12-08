import base64
import binascii
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, HTTPException, Path, Request, Response
from pydantic import BaseModel, Field, ValidationError, field_validator

from app.avito_settings import require_admin
from app.device_auth import require_draft_access
from app.products import database

router = APIRouter(prefix='/api/admin/drafts')
MAX_BODY = 32 * 1024 * 1024
MAX_PHOTO = 1024 * 1024


def initialize_drafts():
    with database() as connection:
        connection.execute('''
            CREATE TABLE IF NOT EXISTS drafts (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                submission_id UUID NOT NULL UNIQUE,
                owner VARCHAR(100) NOT NULL,
                title TEXT NOT NULL DEFAULT '',
                car TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                price TEXT,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        ''')
        connection.execute('''
            ALTER TABLE drafts
                ALTER COLUMN title TYPE TEXT,
                ALTER COLUMN title SET DEFAULT '',
                ALTER COLUMN car TYPE TEXT,
                ALTER COLUMN description TYPE TEXT,
                ALTER COLUMN price TYPE TEXT USING price::text
        ''')
        connection.execute('''
            CREATE TABLE IF NOT EXISTS draft_photos (
                draft_id BIGINT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
                slot SMALLINT NOT NULL CHECK (slot BETWEEN 0 AND 10),
                data BYTEA NOT NULL,
                PRIMARY KEY (draft_id, slot)
            )
        ''')
        connection.execute('ALTER TABLE draft_photos ADD COLUMN IF NOT EXISTS marked_data BYTEA')


class PhotoInput(BaseModel):
    slot: int = Field(strict=True, ge=0, le=10)
    data: str = Field(max_length=((MAX_PHOTO + 2) // 3) * 4)
    marked_data: str | None = Field(default=None, max_length=((MAX_PHOTO + 2) // 3) * 4)


class DraftInput(BaseModel):
    submission_id: UUID
    title: str = ''
    car: str = ''
    description: str = ''
    price: str = ''
    photos: list[PhotoInput] = Field(default_factory=list, max_length=11)

    @field_validator('photos')
    @classmethod
    def unique_slots(cls, value):
        if len({photo.slot for photo in value}) != len(value):
            raise ValueError('Duplicate photo slot')
        return value


@router.get('/marked-support')
def marked_support(request: Request):
    require_draft_access(request)
    return {'marked_photos': True}


@router.post('', status_code=201)
async def create_draft(request: Request):
    username = require_draft_access(request, write=True)
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_BODY:
            raise HTTPException(status_code=413, detail='Draft is too large')
        data.extend(chunk)
    try:
        draft = DraftInput.model_validate_json(data)
    except ValidationError:
        raise HTTPException(status_code=422, detail='Invalid draft') from None
    photos = []
    for photo in draft.photos:
        images = []
        for encoded in (photo.data, photo.marked_data):
            if encoded is None:
                images.append(None)
                continue
            try:
                image = base64.b64decode(encoded, validate=True)
            except (ValueError, binascii.Error):
                raise HTTPException(status_code=422, detail='Invalid photo') from None
            if len(image) > MAX_PHOTO or not image.startswith(b'\xff\xd8\xff') or not image.endswith(b'\xff\xd9'):
                raise HTTPException(status_code=422, detail='Invalid photo')
            images.append(image)
        photos.append((photo.slot, *images))
    with database() as connection:
        inserted = connection.execute('''
            INSERT INTO drafts (submission_id, owner, title, car, description, price)
            VALUES (%s, %s, %s, %s, %s, %s)
            ON CONFLICT (submission_id) DO NOTHING RETURNING id
        ''', (draft.submission_id, username, draft.title, draft.car, draft.description, draft.price or None)).fetchone()
        if inserted is None:
            inserted = connection.execute('SELECT id FROM drafts WHERE submission_id = %s AND owner = %s',
                                          (draft.submission_id, username)).fetchone()
            if inserted is None:
                raise HTTPException(status_code=409, detail='Submission already exists')
        else:
            for slot, image, marked_image in photos:
                connection.execute('INSERT INTO draft_photos (draft_id, slot, data, marked_data) VALUES (%s, %s, %s, %s)',
                                   (inserted['id'], slot, image, marked_image))
    return {'id': inserted['id']}


@router.get('')
def list_drafts(request: Request, response: Response, page: Annotated[int, Field(ge=1, le=100000)] = 1):
    require_admin(request)
    response.headers['Cache-Control'] = 'no-store'
    with database() as connection:
        items = connection.execute('''
            SELECT d.id, d.title, d.car, d.description, d.price, d.created_at,
                   COALESCE(array_agg(p.slot ORDER BY p.slot) FILTER (WHERE p.slot IS NOT NULL), '{}') AS photos,
                   COALESCE(array_agg(p.slot ORDER BY p.slot) FILTER (WHERE p.marked_data IS NOT NULL), '{}') AS marked_photos
            FROM drafts d LEFT JOIN draft_photos p ON p.draft_id = d.id
            GROUP BY d.id ORDER BY d.id DESC LIMIT 21 OFFSET %s
        ''', ((page - 1) * 20,)).fetchall()
    return {'items': items[:20], 'page': page, 'has_more': len(items) > 20}


@router.get('/{draft_id}/photos/{slot}/marked')
def marked_draft_photo(request: Request, draft_id: Annotated[int, Path(ge=1, le=9223372036854775807)],
                       slot: Annotated[int, Path(ge=0, le=10)]):
    require_admin(request)
    with database() as connection:
        photo = connection.execute('SELECT marked_data FROM draft_photos WHERE draft_id = %s AND slot = %s',
                                   (draft_id, slot)).fetchone()
    if photo is None or photo['marked_data'] is None:
        raise HTTPException(status_code=404, detail='Photo not found')
    return Response(content=bytes(photo['marked_data']), media_type='image/jpeg',
                    headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})


@router.get('/{draft_id}/photos/{slot}')
def draft_photo(request: Request, draft_id: Annotated[int, Path(ge=1, le=9223372036854775807)],
                slot: Annotated[int, Path(ge=0, le=10)]):
    require_admin(request)
    with database() as connection:
        photo = connection.execute('SELECT data FROM draft_photos WHERE draft_id = %s AND slot = %s',
                                   (draft_id, slot)).fetchone()
    if photo is None:
        raise HTTPException(status_code=404, detail='Photo not found')
    return Response(content=bytes(photo['data']), media_type='image/jpeg',
                    headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})
