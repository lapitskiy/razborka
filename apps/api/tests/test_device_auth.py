import asyncio
import hashlib
import json
import os
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException
from starlette.requests import Request

from app.auth import Credentials
from app.device_auth import create_device, credential_version, require_device, revoke_device
from app.drafts import create_draft, list_drafts, marked_support

ENV = {'JWT_SECRET': 'test-secret', 'ADMIN_USERNAME': 'admin', 'ADMIN_PASSWORD': 'password'}


def request(token=None, write=True, body=b''):
    headers = []
    if token is not None:
        headers.append((b'authorization', ('Bearer ' + token).encode()))
    if write:
        headers.append((b'x-requested-with', b'XMLHttpRequest'))
    async def receive():
        return {'type': 'http.request', 'body': body, 'more_body': False}
    return Request({'type': 'http', 'method': 'POST', 'path': '/', 'headers': headers}, receive)


class DeviceAuthTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, ENV, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.connection = MagicMock()
        @contextmanager
        def database():
            yield self.connection
        db = patch('app.device_auth.database', database)
        db.start()
        self.addCleanup(db.stop)

    def test_registration_stores_only_token_hash(self):
        token = create_device(Credentials(username='admin', password='password'))['token']
        args = self.connection.execute.call_args.args[1]
        self.assertEqual(args, (hashlib.sha256(token.encode()).hexdigest(), 'admin', credential_version()))
        self.assertNotEqual(args[0], token)

    def test_wrong_password_does_not_register(self):
        with self.assertRaises(HTTPException) as error:
            create_device(Credentials(username='admin', password='wrong'))
        self.assertEqual(error.exception.status_code, 401)
        self.connection.execute.assert_not_called()

    def test_device_access_and_password_change_revocation(self):
        token = 'a' * 43
        self.connection.execute.return_value.fetchone.return_value = {'username': 'admin', 'credential_version': credential_version()}
        self.assertEqual(require_device(request(token)), 'admin')
        self.assertEqual(marked_support(request(token)), {'marked_photos': True})
        with patch.dict(os.environ, {'ADMIN_PASSWORD': 'changed'}):
            with self.assertRaises(HTTPException) as error:
                require_device(request(token))
            self.assertEqual(error.exception.status_code, 401)

    def test_invalid_tokens_and_missing_write_header(self):
        for token in (None, '', 'x' * 39, 'x' * 101):
            with self.subTest(token=token), self.assertRaises(HTTPException) as error:
                require_device(request(token))
            self.assertEqual(error.exception.status_code, 401)
        with self.assertRaises(HTTPException) as error:
            asyncio.run(create_draft(request('x' * 43, write=False)))
        self.assertEqual(error.exception.status_code, 403)

    def test_device_can_create_draft_but_not_list(self):
        token = 'b' * 43
        self.connection.execute.return_value.fetchone.return_value = {'username': 'admin', 'credential_version': credential_version()}
        draft_connection = MagicMock()
        draft_connection.execute.return_value.fetchone.return_value = {'id': 1}
        @contextmanager
        def database():
            yield draft_connection
        body = json.dumps({'submission_id': str(uuid4())}).encode()
        with patch('app.drafts.database', database):
            self.assertEqual(asyncio.run(create_draft(request(token, body=body))), {'id': 1})
            self.assertEqual(draft_connection.execute.call_args.args[1][1], 'admin')
        with self.assertRaises(HTTPException) as error:
            list_drafts(request(token), None)
        self.assertEqual(error.exception.status_code, 401)

    def test_revoke_deletes_token_hash(self):
        token = 'c' * 43
        self.connection.execute.return_value.fetchone.return_value = {'username': 'admin', 'credential_version': credential_version()}
        revoke_device(request(token))
        self.assertIn('DELETE FROM mobile_devices', self.connection.execute.call_args.args[0])
        self.assertEqual(self.connection.execute.call_args.args[1], (hashlib.sha256(token.encode()).hexdigest(),))
