import os
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch

from fastapi import HTTPException, Response
from pydantic import ValidationError
from starlette.requests import Request

from app.auth import create_token
from app.router_settings import RouterInput, create_router, delete_router, encryption, list_routers, update_router


def request(role=None, csrf=True):
    headers = []
    if role:
        headers.append((b'cookie', f'session={create_token("alice", role)}'.encode()))
    if csrf:
        headers.append((b'x-requested-with', b'XMLHttpRequest'))
    return Request({'type': 'http', 'headers': headers, 'method': 'POST', 'path': '/'})


class RouterSettingsTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ, {'JWT_SECRET': 'test-secret'}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.connection = MagicMock()

        @contextmanager
        def database():
            yield self.connection

        db = patch('app.router_settings.database', database)
        db.start()
        self.addCleanup(db.stop)
        self.settings = RouterInput(name='Main', base_url='https://openrouter.ai/api/v1', model='openai/gpt-4o-mini', flex=True, api_key='example-key')
        self.row = {'id': 1, 'name': 'Main', 'base_url': 'https://openrouter.ai/api/v1', 'model': 'openai/gpt-4o-mini', 'flex': True}
        self.connection.execute.return_value.fetchone.return_value = self.row

    def test_access_requires_admin_and_writes_require_header(self):
        for role, csrf, status in [(None, True, 401), ('user', True, 403), ('admin', False, 403)]:
            for action in (lambda: create_router(self.settings, request(role, csrf), Response()),
                           lambda: update_router(1, self.settings, request(role, csrf), Response()),
                           lambda: delete_router(1, request(role, csrf), Response())):
                with self.subTest(role=role, csrf=csrf), self.assertRaises(HTTPException) as error:
                    action()
                self.assertEqual(error.exception.status_code, status)
        for role, status in [(None, 401), ('user', 403)]:
            with self.assertRaises(HTTPException) as error:
                list_routers(request(role), Response())
            self.assertEqual(error.exception.status_code, status)
        self.connection.execute.assert_not_called()

    def test_create_encrypts_key_and_list_does_not_select_it(self):
        response = Response()
        self.assertEqual(create_router(self.settings, request('admin'), response), self.row)
        values = self.connection.execute.call_args.args[1]
        self.assertTrue(values[3])
        self.assertNotIn('example-key', values[4])
        self.assertEqual(encryption().decrypt(values[4].encode()), b'example-key')
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.connection.execute.return_value.fetchall.return_value = [self.row]
        response = Response()
        self.assertEqual(list_routers(request('admin'), response), [self.row])
        self.assertNotIn('api_key', self.connection.execute.call_args.args[0])
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_update_preserves_or_replaces_key_and_flex(self):
        settings = self.settings.model_copy(update={'api_key': None, 'flex': False})
        self.assertEqual(update_router(1, settings, request('admin'), Response()), self.row)
        values = self.connection.execute.call_args.args[1]
        self.assertFalse(values[3])
        self.assertIsNone(values[4])
        update_router(1, self.settings, request('admin'), Response())
        self.assertEqual(encryption().decrypt(self.connection.execute.call_args.args[1][4].encode()), b'example-key')

    def test_create_requires_key_and_missing_router_returns_404(self):
        with self.assertRaises(HTTPException) as error:
            create_router(self.settings.model_copy(update={'api_key': None}), request('admin'), Response())
        self.assertEqual(error.exception.status_code, 422)
        self.connection.execute.return_value.fetchone.return_value = None
        for action in (lambda: update_router(99, self.settings, request('admin'), Response()),
                       lambda: delete_router(99, request('admin'), Response())):
            with self.assertRaises(HTTPException) as error:
                action()
            self.assertEqual(error.exception.status_code, 404)

    def test_delete_and_no_store(self):
        response = Response()
        delete_router(1, request('admin'), response)
        self.connection.execute.assert_called_once_with('DELETE FROM router_settings WHERE id = %s RETURNING id', (1,))
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_validation(self):
        for url in ('http://openrouter.ai/api/v1', 'https://openrouter.ai.evil.example/api/v1',
                    'https://user@openrouter.ai/api/v1', 'https://openrouter.ai/api/v1?key=x',
                    'https://openrouter.ai:444/api/v1', 'https://127.0.0.1/api/v1'):
            with self.subTest(url=url), self.assertRaises(ValidationError):
                RouterInput(name='x', base_url=url, model='x', api_key='key')
        for field in ('name', 'model', 'api_key'):
            data = {'name': 'x', 'base_url': 'https://openrouter.ai/api/v1/', 'model': 'x', 'api_key': 'key'}
            data[field] = '  '
            with self.subTest(field=field), self.assertRaises(ValidationError):
                RouterInput(**data)
        self.assertEqual(RouterInput(name=' x ', base_url='https://openrouter.ai/api/v1/', model=' y ').base_url, 'https://openrouter.ai/api/v1')


if __name__ == '__main__':
    unittest.main()
