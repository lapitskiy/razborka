import os
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch

from fastapi import HTTPException
from pydantic import ValidationError
from starlette.requests import Request

from app.auth import create_token
from app.products import ProductInput, create_product, delete_product, list_products, my_products, update_product


def request(username=None, write=True):
    headers = []
    if username:
        headers.append((b'cookie', f'session={create_token(username, "user")}'.encode()))
    if write:
        headers.append((b'x-requested-with', b'XMLHttpRequest'))
    return Request({'type': 'http', 'headers': headers, 'method': 'POST', 'path': '/'})


class ProductTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {'JWT_SECRET': 'test-secret'}, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)
        self.connection = MagicMock()

        @contextmanager
        def database():
            yield self.connection

        self.db = patch('app.products.database', database)
        self.db.start()
        self.addCleanup(self.db.stop)
        self.product = ProductInput(title=' Дверь ', description='Правая', price=123)

    def test_validation_rejects_invalid_product(self):
        self.assertEqual(self.product.title, 'Дверь')
        for title, price in [('  ', 1), ('Запчасть', -1), ('Запчасть', 1.5)]:
            with self.subTest(title=title, price=price), self.assertRaises(ValidationError):
                ProductInput(title=title, price=price)

    def test_public_search_uses_parameters(self):
        list_products('дверь', 24, 0)
        args = self.connection.execute.call_args.args
        self.assertEqual(args[1], ('дверь', 'дверь', 24, 0))

    def test_create_requires_session_and_csrf_header(self):
        for req, status in [(request(), 401), (request('alice', False), 403)]:
            with self.subTest(status=status), self.assertRaises(HTTPException) as error:
                create_product(self.product, req)
            self.assertEqual(error.exception.status_code, status)
        self.connection.execute.assert_not_called()

    def test_create_sets_owner_from_session(self):
        create_product(self.product, request('alice'))
        self.assertEqual(self.connection.execute.call_args.args[1], ('alice', 'Дверь', 'Правая', 123))

    def test_mine_filters_owner(self):
        my_products(request('alice'))
        self.assertEqual(self.connection.execute.call_args.args[1], ('alice',))

    def test_update_and_delete_restrict_owner(self):
        self.connection.execute.return_value.fetchone.return_value = None
        with self.assertRaises(HTTPException) as error:
            update_product(self.product, request('alice'), 7)
        self.assertEqual(error.exception.status_code, 404)
        self.assertEqual(self.connection.execute.call_args.args[1], ('Дверь', 'Правая', 123, 7, 'alice'))
        with self.assertRaises(HTTPException) as error:
            delete_product(request('alice'), 7)
        self.assertEqual(error.exception.status_code, 404)
        self.assertEqual(self.connection.execute.call_args.args[1], (7, 'alice'))


if __name__ == '__main__':
    unittest.main()
