import os
from contextlib import contextmanager
from typing import Annotated

import psycopg
from fastapi import APIRouter, HTTPException, Path, Request
from psycopg.rows import dict_row
from pydantic import BaseModel, Field, field_validator

from app.auth import SESSION_COOKIE, read_session

router = APIRouter(prefix='/api/products', tags=['products'])


@contextmanager
def database():
    with psycopg.connect(
        host=os.environ['POSTGRES_HOST'],
        port=os.environ['POSTGRES_PORT'],
        dbname=os.environ['POSTGRES_DB'],
        user=os.environ['POSTGRES_USER'],
        password=os.environ['POSTGRES_PASSWORD'],
        connect_timeout=2,
        row_factory=dict_row,
    ) as connection:
        yield connection


def initialize_products():
    with database() as connection:
        connection.execute('''
            CREATE TABLE IF NOT EXISTS products (
                id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                owner VARCHAR(100) NOT NULL,
                title VARCHAR(120) NOT NULL,
                description VARCHAR(2000) NOT NULL DEFAULT '',
                price INTEGER NOT NULL CHECK (price >= 0),
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        ''')


class ProductInput(BaseModel):
    title: Annotated[str, Field(min_length=1, max_length=120)]
    description: Annotated[str, Field(max_length=2000)] = ''
    price: Annotated[int, Field(strict=True, ge=0, le=1000000000)]

    @field_validator('title')
    @classmethod
    def title_not_blank(cls, value):
        value = value.strip()
        if not value:
            raise ValueError('Title must not be blank')
        return value


def owner(request: Request, *, write: bool = False) -> str:
    if write and request.headers.get('x-requested-with') != 'XMLHttpRequest':
        raise HTTPException(status_code=403, detail='Missing request header')
    session = read_session(request.cookies.get(SESSION_COOKIE))
    if not session or not isinstance(session.get('sub'), str) or not session['sub']:
        raise HTTPException(status_code=401, detail='Login required')
    return session['sub']


@router.get('')
def list_products(q: str = '', limit: Annotated[int, Field(ge=1, le=100)] = 24, offset: Annotated[int, Field(ge=0, le=1000000)] = 0):
    q = q.strip()[:120]
    with database() as connection:
        return connection.execute(
            "SELECT id, title, description, price FROM products WHERE position(lower(%s) in lower(title)) > 0 OR %s = '' ORDER BY id DESC LIMIT %s OFFSET %s",
            (q, q, limit, offset),
        ).fetchall()


@router.get('/mine')
def my_products(request: Request):
    username = owner(request)
    with database() as connection:
        return connection.execute(
            'SELECT id, title, description, price FROM products WHERE owner = %s ORDER BY id DESC',
            (username,),
        ).fetchall()


@router.get('/{product_id}')
def get_product(product_id: Annotated[int, Path(ge=1, le=9223372036854775807)]):
    with database() as connection:
        product = connection.execute(
            'SELECT id, title, description, price FROM products WHERE id = %s', (product_id,)
        ).fetchone()
    if product is None:
        raise HTTPException(status_code=404, detail='Product not found')
    return product


@router.post('', status_code=201)
def create_product(product: ProductInput, request: Request):
    username = owner(request, write=True)
    with database() as connection:
        return connection.execute(
            'INSERT INTO products (owner, title, description, price) VALUES (%s, %s, %s, %s) RETURNING id, title, description, price',
            (username, product.title, product.description, product.price),
        ).fetchone()


@router.put('/{product_id}')
def update_product(product: ProductInput, request: Request, product_id: Annotated[int, Path(ge=1, le=9223372036854775807)]):
    username = owner(request, write=True)
    with database() as connection:
        updated = connection.execute(
            'UPDATE products SET title = %s, description = %s, price = %s WHERE id = %s AND owner = %s RETURNING id, title, description, price',
            (product.title, product.description, product.price, product_id, username),
        ).fetchone()
    if updated is None:
        raise HTTPException(status_code=404, detail='Product not found')
    return updated


@router.delete('/{product_id}', status_code=204)
def delete_product(request: Request, product_id: Annotated[int, Path(ge=1, le=9223372036854775807)]):
    username = owner(request, write=True)
    with database() as connection:
        deleted = connection.execute(
            'DELETE FROM products WHERE id = %s AND owner = %s RETURNING id', (product_id, username)
        ).fetchone()
    if deleted is None:
        raise HTTPException(status_code=404, detail='Product not found')
