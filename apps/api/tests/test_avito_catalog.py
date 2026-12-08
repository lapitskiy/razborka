import os
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch
from urllib.parse import parse_qs

from fastapi import HTTPException, Response
from starlette.requests import Request

from app.auth import create_token
from app.avito_catalog import PAGE_SIZE, get_views, list_catalog, refresh_catalog
from app.avito_settings import encryption


def request(role=None, csrf=True):
    headers = []
    if role:
        headers.append((b'cookie', f'session={create_token("alice", role)}'.encode()))
    if csrf:
        headers.append((b'x-requested-with', b'XMLHttpRequest'))
    return Request({'type': 'http', 'headers': headers, 'method': 'POST', 'path': '/'})


class AvitoCatalogTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ, {'JWT_SECRET': 'test-secret', 'REDIS_HOST': 'redis', 'REDIS_PORT': '6379'}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.connection = MagicMock()
        self.connection.execute.return_value.fetchone.return_value = {
            'client_id': 'client', 'client_secret_encrypted': encryption().encrypt(b'secret').decode(),
        }

        @contextmanager
        def database():
            yield self.connection

        db = patch('app.avito_catalog.database', database)
        db.start()
        self.addCleanup(db.stop)

    def test_requires_admin_and_csrf(self):
        for role, csrf, status in [(None, True, 401), ('user', True, 403), ('admin', False, 403)]:
            with self.subTest(role=role, csrf=csrf), self.assertRaises(HTTPException) as error:
                refresh_catalog(request(role, csrf), Response(), 1)
            self.assertEqual(error.exception.status_code, status)
        self.connection.execute.assert_not_called()

    def test_read_requires_admin(self):
        for role, status in [(None, 401), ('user', 403)]:
            with self.subTest(role=role), self.assertRaises(HTTPException) as error:
                list_catalog(request(role), Response(), 1)
            self.assertEqual(error.exception.status_code, status)
        self.connection.execute.assert_not_called()

    def test_reads_saved_catalog_with_pagination(self):
        rows = [{'id': i, 'title': 'Товар'} for i in range(PAGE_SIZE + 1)]
        self.connection.execute.return_value.fetchall.return_value = rows
        response = Response()
        result = list_catalog(request('admin'), response, 2)
        self.assertEqual(result, {'items': rows[:PAGE_SIZE], 'page': 2, 'has_more': True})
        self.assertEqual(self.connection.execute.call_args.args[1], (PAGE_SIZE + 1, PAGE_SIZE))
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_missing_or_undecryptable_credentials(self):
        for settings in [None, {'client_id': 'client', 'client_secret_encrypted': 'invalid'}]:
            self.connection.execute.return_value.fetchone.return_value = settings
            with self.subTest(settings=settings), self.assertRaises(HTTPException) as error:
                refresh_catalog(request('admin'), Response(), 1)
            self.assertEqual(error.exception.status_code, 424)

    @patch('app.avito_catalog.redis.Redis')
    @patch('app.avito_catalog.avito_request')
    def test_views_request_and_cache(self, avito, redis):
        cache = redis.return_value
        cache.get.return_value = None
        cache.set.return_value = True
        avito.side_effect = [{'id': 123}, {'result': {'groupings': [{'id': 1, 'metrics': [{'slug': 'views', 'value': 42}]}]}}]
        self.assertEqual(get_views('token'), {'1': 42})
        self.assertEqual(avito.call_args_list[1].kwargs['json_body']['metrics'], ['views'])
        cache.set.assert_any_call('avito:views:123', '{"1": 42}', ex=65)

    @patch('app.avito_catalog.redis.Redis')
    @patch('app.avito_catalog.avito_request')
    def test_cached_views_and_missing_stats(self, avito, redis):
        cache = redis.return_value
        cache.get.return_value = '{"1": 42}'
        avito.return_value = {'id': 123}
        self.assertEqual(get_views('token'), {'1': 42})
        self.assertEqual(avito.call_count, 1)
        cache.get.return_value = None
        cache.set.return_value = False
        self.assertEqual(get_views('token'), {})

    @patch('app.avito_catalog.get_views', return_value={'1': 42})
    @patch('app.avito_catalog.avito_request')
    def test_fetches_page_and_filters_links(self, avito, views):
        avito.side_effect = [
            {'access_token': 'token'},
            {'resources': [
                {'id': 1, 'title': 'Дверь', 'price': 100, 'url': 'https://www.avito.ru/test', 'category': {'name': 'Запчасти'}},
                {'id': 2, 'title': 'Крыло', 'price': None, 'url': 'https://avito.ru.evil.test/test'},
            ]},
        ]
        response = Response()
        result = refresh_catalog(request('admin'), response, 2)
        self.assertEqual(result['page'], 2)
        self.assertFalse(result['has_more'])
        self.assertEqual(result['items'][0]['url'], 'https://www.avito.ru/test')
        self.assertIsNone(result['items'][1]['url'])
        self.assertEqual(result['items'][0]['category'], 'Запчасти')
        self.assertEqual(result['items'][0]['views'], 42)
        self.assertIsNone(result['items'][1]['views'])
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.assertEqual(parse_qs(avito.call_args_list[0].kwargs['data'].decode())['client_secret'], ['secret'])
        self.assertIn('page=2', avito.call_args_list[1].args[0])
        self.assertEqual(avito.call_args_list[1].kwargs['token'], 'token')
        inserts = self.connection.execute.call_args_list[1:]
        self.assertEqual(len(inserts), 2)
        self.assertIn('ON CONFLICT (id) DO UPDATE', inserts[0].args[0])
        self.assertIn('COALESCE(EXCLUDED.views, avito_catalog.views)', inserts[0].args[0])
        self.assertEqual(inserts[0].args[1], (1, 'Дверь', 100, 'https://www.avito.ru/test', 'Запчасти', 42))
        self.assertEqual(inserts[1].args[1], (2, 'Крыло', None, None, None, None))

    @patch('app.avito_catalog.get_views', return_value={})
    @patch('app.avito_catalog.avito_request')
    def test_full_page_has_next_page(self, avito, views):
        avito.side_effect = [{'access_token': 'token'}, {'resources': [{'id': i, 'title': 'Товар'} for i in range(1, PAGE_SIZE + 1)]}]
        self.assertTrue(refresh_catalog(request('admin'), Response(), 1)['has_more'])

    @patch('app.avito_catalog.get_views', return_value={})
    @patch('app.avito_catalog.avito_request')
    def test_invalid_upstream_response(self, avito, views):
        for replies in [[{}], [{'access_token': 'token'}, {'resources': [{}]}],
                        [{'access_token': 'token'}, {'resources': [{'id': 0, 'title': 'Товар'}]}]]:
            avito.side_effect = replies
            with self.subTest(replies=replies), self.assertRaises(HTTPException) as error:
                refresh_catalog(request('admin'), Response(), 1)
            self.assertEqual(error.exception.status_code, 502)


if __name__ == '__main__':
    unittest.main()
