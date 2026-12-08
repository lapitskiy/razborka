import os
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch

from fastapi import HTTPException, Response
from pydantic import ValidationError
from starlette.requests import Request

from app.auth import create_token
from app.avito_settings import AvitoCredentials, delete_avito_settings, encryption, get_avito_settings, save_avito_settings


def request(role=None, csrf=True):
    headers = []
    if role:
        headers.append((b'cookie', f'session={create_token("alice", role)}'.encode()))
    if csrf:
        headers.append((b'x-requested-with', b'XMLHttpRequest'))
    return Request({'type': 'http', 'headers': headers, 'method': 'PUT', 'path': '/'})


class AvitoSettingsTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ, {'JWT_SECRET': 'test-key'}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.connection = MagicMock()

        @contextmanager
        def database():
            yield self.connection

        db = patch('app.avito_settings.database', database)
        db.start()
        self.addCleanup(db.stop)
        self.credentials = AvitoCredentials(client_id='my-client', client_secret='my-secret')

    def test_only_admin_can_read_or_write(self):
        for role, status in [(None, 401), ('user', 403)]:
            with self.subTest(role=role), self.assertRaises(HTTPException) as error:
                get_avito_settings(request(role), Response())
            self.assertEqual(error.exception.status_code, status)
            with self.subTest(role=role), self.assertRaises(HTTPException) as error:
                save_avito_settings(self.credentials, request(role), Response())
            self.assertEqual(error.exception.status_code, status)
            with self.subTest(role=role), self.assertRaises(HTTPException) as error:
                delete_avito_settings(request(role), Response())
            self.assertEqual(error.exception.status_code, status)
        self.connection.execute.assert_not_called()

    def test_write_requires_csrf_header(self):
        for function in (lambda: save_avito_settings(self.credentials, request('admin', False), Response()),
                         lambda: delete_avito_settings(request('admin', False), Response())):
            with self.assertRaises(HTTPException) as error:
                function()
            self.assertEqual(error.exception.status_code, 403)
        self.connection.execute.assert_not_called()

    def test_save_encrypts_secret_and_never_returns_it(self):
        response = Response()
        result = save_avito_settings(self.credentials, request('admin'), response)
        client_id, ciphertext = self.connection.execute.call_args.args[1]
        self.assertEqual(client_id, 'my-client')
        self.assertNotIn('my-secret', ciphertext)
        self.assertEqual(encryption().decrypt(ciphertext.encode()).decode(), 'my-secret')
        self.assertEqual(result, {'configured': True, 'client_id': 'my-client'})
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_read_never_selects_secret(self):
        self.connection.execute.return_value.fetchone.return_value = {'client_id': 'my-client'}
        response = Response()
        self.assertEqual(get_avito_settings(request('admin'), response), {'configured': True, 'client_id': 'my-client'})
        self.assertNotIn('secret', self.connection.execute.call_args.args[0])
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.connection.execute.return_value.fetchone.return_value = None
        self.assertEqual(get_avito_settings(request('admin'), Response()), {'configured': False, 'client_id': ''})

    def test_missing_auth_secret_rejects_encryption(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(HTTPException) as error:
                encryption()
            self.assertEqual(error.exception.status_code, 503)

    def test_encryption_key_is_stable_for_same_secret(self):
        encrypted = encryption().encrypt(b'credential')
        self.assertEqual(encryption().decrypt(encrypted), b'credential')

    def test_validation_rejects_empty_credentials(self):
        for client_id, secret in [('', 'secret'), ('id', '  '), ('x' * 256, 'secret')]:
            with self.subTest(client_id=client_id), self.assertRaises(ValidationError):
                AvitoCredentials(client_id=client_id, client_secret=secret)

    def test_admin_can_delete(self):
        response = Response()
        delete_avito_settings(request('admin'), response)
        self.connection.execute.assert_called_once_with('DELETE FROM avito_settings WHERE id = 1')
        self.assertEqual(response.headers['cache-control'], 'no-store')


if __name__ == '__main__':
    unittest.main()
