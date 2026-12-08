import os
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch

import psycopg
from fastapi import HTTPException, Response
from pydantic import ValidationError
from starlette.requests import Request

from app.auth import create_token
from app.model_settings import ModelInput, create_model, delete_model, list_models, update_model
from app.router_settings import delete_router


def request(role=None, csrf=True):
    headers = []
    if role:
        headers.append((b'cookie', f'session={create_token("alice", role)}'.encode()))
    if csrf:
        headers.append((b'x-requested-with', b'XMLHttpRequest'))
    return Request({'type': 'http', 'headers': headers, 'method': 'POST', 'path': '/'})


class ModelSettingsTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ, {'JWT_SECRET': 'test-secret'}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.connection = MagicMock()

        @contextmanager
        def database():
            yield self.connection

        for target in ('app.model_settings.database', 'app.router_settings.database'):
            db = patch(target, database)
            db.start()
            self.addCleanup(db.stop)
        self.settings = ModelInput(public_id='model-1', name='Model', router_id=3, upstream='openai/gpt-4o-mini', flex=True, active=True)
        self.row = {'id': 1, **self.settings.model_dump()}
        self.connection.execute.return_value.fetchone.return_value = self.row

    def test_access_and_csrf(self):
        for role, csrf, status in [(None, True, 401), ('user', True, 403), ('admin', False, 403)]:
            for action in (lambda: create_model(self.settings, request(role, csrf), Response()),
                           lambda: update_model(1, self.settings, request(role, csrf), Response()),
                           lambda: delete_model(1, request(role, csrf), Response())):
                with self.subTest(role=role, csrf=csrf), self.assertRaises(HTTPException) as error:
                    action()
                self.assertEqual(error.exception.status_code, status)
        for role, status in [(None, 401), ('user', 403)]:
            with self.assertRaises(HTTPException) as error:
                list_models(request(role), Response())
            self.assertEqual(error.exception.status_code, status)
        self.connection.execute.assert_not_called()

    def test_create_list_update_delete(self):
        response = Response()
        self.assertEqual(create_model(self.settings, request('admin'), response), self.row)
        self.assertEqual(self.connection.execute.call_args.args[1], ('model-1', 'Model', 3, 'openai/gpt-4o-mini', True, True))
        self.assertEqual(response.headers['cache-control'], 'no-store')
        self.connection.execute.return_value.fetchall.return_value = [self.row]
        self.assertEqual(list_models(request('admin'), Response()), [self.row])
        updated = self.settings.model_copy(update={'active': False, 'flex': False})
        self.assertEqual(update_model(1, updated, request('admin'), Response()), self.row)
        self.assertEqual(self.connection.execute.call_args.args[1][-3:], (False, False, 1))
        response = Response()
        delete_model(1, request('admin'), response)
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_missing_model_and_integrity_errors(self):
        self.connection.execute.return_value.fetchone.return_value = None
        for action in (lambda: update_model(99, self.settings, request('admin'), Response()),
                       lambda: delete_model(99, request('admin'), Response())):
            with self.assertRaises(HTTPException) as error:
                action()
            self.assertEqual(error.exception.status_code, 404)
        for exception, status in [(psycopg.errors.UniqueViolation(), 409), (psycopg.errors.ForeignKeyViolation(), 400)]:
            self.connection.execute.side_effect = exception
            for action in (lambda: create_model(self.settings, request('admin'), Response()),
                           lambda: update_model(1, self.settings, request('admin'), Response())):
                with self.assertRaises(HTTPException) as error:
                    action()
                self.assertEqual(error.exception.status_code, status)
        self.connection.execute.side_effect = psycopg.errors.ForeignKeyViolation()
        with self.assertRaises(HTTPException) as error:
            delete_router(3, request('admin'), Response())
        self.assertEqual(error.exception.status_code, 409)

    def test_validation(self):
        for field, value in [('public_id', 'a/b'), ('public_id', ' '), ('name', ' '), ('upstream', ' '), ('router_id', 0)]:
            data = self.settings.model_dump()
            data[field] = value
            with self.subTest(field=field, value=value), self.assertRaises(ValidationError):
                ModelInput(**data)
        settings = ModelInput(public_id=' model-1 ', name=' Test ', router_id=1, upstream=' openai/test ')
        self.assertEqual((settings.public_id, settings.name, settings.upstream), ('model-1', 'Test', 'openai/test'))


if __name__ == '__main__':
    unittest.main()
