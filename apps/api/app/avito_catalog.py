import json
import os
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import redis
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request as UrlRequest, build_opener

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, HTTPException, Query, Request, Response

from app.avito_settings import encryption, require_admin
from app.products import database

router = APIRouter(prefix='/api/admin/catalog')
PAGE_SIZE = 50


def initialize_avito_catalog():
    with database() as connection:
        connection.execute('''
            CREATE TABLE IF NOT EXISTS avito_catalog (
                id BIGINT PRIMARY KEY,
                title TEXT NOT NULL,
                price BIGINT,
                url TEXT,
                category TEXT,
                views DOUBLE PRECISION
            )
        ''')


@router.get('')
def list_catalog(request: Request, response: Response, page: int = Query(default=1, ge=1, le=10000)):
    require_admin(request)
    response.headers['Cache-Control'] = 'no-store'
    with database() as connection:
        items = connection.execute(
            'SELECT id, title, price, url, category, views FROM avito_catalog ORDER BY id DESC LIMIT %s OFFSET %s',
            (PAGE_SIZE + 1, (page - 1) * PAGE_SIZE),
        ).fetchall()
    return {'items': items[:PAGE_SIZE], 'page': page, 'has_more': len(items) > PAGE_SIZE and page < 10000}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def avito_request(url, data=None, token=None, json_body=None):
    headers = {'Accept': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    if json_body is not None:
        data = json.dumps(json_body).encode()
        headers['Content-Type'] = 'application/json'
    elif data is not None:
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
    try:
        request = UrlRequest(url, data=data, headers=headers)
        with build_opener(NoRedirect()).open(request, timeout=15) as response:
            return json.loads(response.read(2_000_001))
    except (HTTPError, URLError, OSError, ValueError, UnicodeError):
        raise HTTPException(status_code=502, detail='Avito request failed') from None


def get_views(token):
    try:
        account = avito_request('https://api.avito.ru/core/v1/accounts/self', token=token)
        if not isinstance(account, dict) or type(account.get('id')) is not int or account['id'] <= 0:
            return {}
        account_id = account['id']
        cache = redis.Redis(host=os.environ['REDIS_HOST'], port=int(os.environ['REDIS_PORT']), socket_connect_timeout=2, socket_timeout=2, decode_responses=True)
        key = f'avito:views:{account_id}'
        cached = cache.get(key)
        if cached:
            return json.loads(cached)
        if not cache.set(f'{key}:lock', '1', nx=True, ex=65):
            return {}
        today = datetime.now(ZoneInfo('Europe/Moscow')).date()
        body = {'dateFrom': str(today - timedelta(days=269)), 'dateTo': str(today), 'grouping': 'item', 'metrics': ['views'], 'limit': 1000, 'offset': 0}
        stats = avito_request(f'https://api.avito.ru/stats/v2/accounts/{account_id}/items', token=token, json_body=body)
        groups = stats.get('result', {}).get('groupings') if isinstance(stats, dict) and isinstance(stats.get('result'), dict) else None
        if not isinstance(groups, list):
            return {}
        views = {}
        for group in groups:
            if not isinstance(group, dict) or type(group.get('id')) is not int or not isinstance(group.get('metrics'), list):
                continue
            for metric in group['metrics']:
                if isinstance(metric, dict) and metric.get('slug') == 'views' and type(metric.get('value')) in (int, float) and metric['value'] >= 0:
                    views[str(group['id'])] = metric['value']
        cache.set(key, json.dumps(views), ex=65)
        return views
    except (HTTPException, redis.RedisError, KeyError, ValueError, TypeError):
        return {}


@router.post('/refresh')
def refresh_catalog(request: Request, response: Response, page: int = Query(default=1, ge=1, le=10000)):
    require_admin(request, write=True)
    response.headers['Cache-Control'] = 'no-store'
    with database() as connection:
        settings = connection.execute('SELECT client_id, client_secret_encrypted FROM avito_settings WHERE id = 1').fetchone()
    if not settings:
        raise HTTPException(status_code=424, detail='Avito credentials not configured')
    try:
        secret = encryption().decrypt(settings['client_secret_encrypted'].encode()).decode()
    except (InvalidToken, ValueError, UnicodeError):
        raise HTTPException(status_code=424, detail='Avito credentials cannot be decrypted') from None
    data = urlencode({'grant_type': 'client_credentials', 'client_id': settings['client_id'], 'client_secret': secret}).encode()
    auth = avito_request('https://api.avito.ru/token', data=data)
    if not isinstance(auth, dict) or not isinstance(auth.get('access_token'), str) or not auth['access_token']:
        raise HTTPException(status_code=502, detail='Invalid Avito response')
    query = urlencode({'page': page, 'per_page': PAGE_SIZE, 'status': 'active'})
    result = avito_request(f'https://api.avito.ru/core/v1/items?{query}', token=auth['access_token'])
    if not isinstance(result, dict) or not isinstance(result.get('resources'), list) or len(result['resources']) > PAGE_SIZE:
        raise HTTPException(status_code=502, detail='Invalid Avito response')
    views = get_views(auth['access_token']) if result['resources'] else {}
    items = []
    for item in result['resources']:
        if not isinstance(item, dict) or type(item.get('id')) is not int or not 0 < item['id'] <= 9223372036854775807 or not isinstance(item.get('title'), str):
            raise HTTPException(status_code=502, detail='Invalid Avito response')
        url = item.get('url')
        if not isinstance(url, str):
            url = None
        else:
            try:
                parts = urlsplit(url)
                if parts.scheme != 'https' or parts.netloc.lower() not in ('avito.ru', 'www.avito.ru'):
                    url = None
            except ValueError:
                url = None
        price = item.get('price')
        category = item.get('category')
        category_name = category.get('name') if isinstance(category, dict) else None
        items.append({'id': item['id'], 'title': item['title'], 'price': price if type(price) is int and 0 <= price <= 9223372036854775807 else None, 'url': url, 'category': category_name if isinstance(category_name, str) else None, 'views': views.get(str(item['id']))})
    with database() as connection:
        for item in items:
            connection.execute('''
                INSERT INTO avito_catalog (id, title, price, url, category, views)
                VALUES (%s, %s, %s, %s, %s, %s)
                ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, price = EXCLUDED.price,
                    url = EXCLUDED.url, category = EXCLUDED.category,
                    views = COALESCE(EXCLUDED.views, avito_catalog.views)
            ''', (item['id'], item['title'], item['price'], item['url'], item['category'], item['views']))
    return {'items': items, 'page': page, 'has_more': len(items) == PAGE_SIZE and page < 10000}
