import asyncio
import base64
import json
import os
import unittest
from contextlib import contextmanager
from unittest.mock import MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException, Response
from starlette.requests import Request

from app.auth import create_token
from app.drafts import MAX_BODY, create_draft, draft_photo, list_drafts, marked_draft_photo, marked_support


def request(body=b'', role='admin', write=True):
    headers = []
    if role:
        headers.append((b'cookie', f'session={create_token("alice", role)}'.encode()))
    if write:
        headers.append((b'x-requested-with', b'XMLHttpRequest'))
    sent = False

    async def receive():
        nonlocal sent
        if sent:
            return {'type': 'http.disconnect'}
        sent = True
        return {'type': 'http.request', 'body': body, 'more_body': False}

    return Request({'type': 'http', 'method': 'POST', 'path': '/', 'headers': headers}, receive)


class DraftTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {'JWT_SECRET': 'test-secret'}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.connection = MagicMock()

        @contextmanager
        def database():
            yield self.connection

        db = patch('app.drafts.database', database)
        db.start()
        self.addCleanup(db.stop)
        self.payload = {'submission_id': str(uuid4()), 'title': ' Фара ', 'car': 'Авто',
                        'description': 'Целая', 'price': '123.45', 'photos': [
                            {'slot': 3, 'data': base64.b64encode(b'\xff\xd8\xffimage\xff\xd9').decode()}
                        ]}

    def submit(self, payload=None, **kwargs):
        body = json.dumps(self.payload if payload is None else payload).encode()
        return asyncio.run(create_draft(request(body, **kwargs)))

    def test_saves_draft_and_photo(self):
        self.connection.execute.return_value.fetchone.return_value = {'id': 7}
        self.assertEqual(self.submit(), {'id': 7})
        calls = self.connection.execute.call_args_list
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0].args[1][1:], ('alice', ' Фара ', 'Авто', 'Целая', '123.45'))
        self.assertEqual(calls[1].args[1], (7, 3, b'\xff\xd8\xffimage\xff\xd9', None))

    def test_marked_support_requires_admin(self):
        with self.assertRaises(HTTPException) as error:
            marked_support(request(role='user'))
        self.assertEqual(error.exception.status_code, 403)
        self.assertEqual(marked_support(request()), {'marked_photos': True})

    def test_saves_marked_photo_with_original(self):
        self.connection.execute.return_value.fetchone.return_value = {'id': 7}
        marked = base64.b64encode(b'\xff\xd8\xffmarked\xff\xd9').decode()
        self.payload['photos'][0]['marked_data'] = marked
        self.assertEqual(self.submit(), {'id': 7})
        self.assertEqual(self.connection.execute.call_args_list[1].args[1],
                         (7, 3, b'\xff\xd8\xffimage\xff\xd9', b'\xff\xd8\xffmarked\xff\xd9'))

    def test_invalid_marked_photo_is_rejected(self):
        self.payload['photos'][0]['marked_data'] = base64.b64encode(b'not jpeg').decode()
        with self.assertRaises(HTTPException) as error:
            self.submit()
        self.assertEqual(error.exception.status_code, 422)
        self.connection.execute.assert_not_called()

    def test_empty_draft_and_long_fields_are_saved(self):
        self.connection.execute.return_value.fetchone.return_value = {'id': 7}
        self.assertEqual(self.submit({'submission_id': str(uuid4())}), {'id': 7})
        self.assertEqual(self.connection.execute.call_args.args[1][1:], ('alice', '', '', '', None))
        self.connection.reset_mock()
        values = {'title': ' ' * 130, 'car': 'a' * 200, 'description': 'b' * 3000, 'price': '999999999999999999,999'}
        self.assertEqual(self.submit({'submission_id': str(uuid4()), **values}), {'id': 7})
        self.assertEqual(self.connection.execute.call_args.args[1][1:], ('alice', values['title'], values['car'], values['description'], values['price']))

    def test_retry_does_not_insert_photos_twice(self):
        self.connection.execute.return_value.fetchone.side_effect = [None, {'id': 7}]
        self.assertEqual(self.submit(), {'id': 7})
        self.assertEqual(self.connection.execute.call_count, 2)
        self.assertIn('SELECT id', self.connection.execute.call_args.args[0])

    def test_denies_unauthorized_and_missing_header(self):
        for role, write, status in [(None, True, 401), ('user', True, 403), ('admin', False, 403)]:
            with self.subTest(role=role, write=write), self.assertRaises(HTTPException) as error:
                self.submit(role=role, write=write)
            self.assertEqual(error.exception.status_code, status)
        self.connection.execute.assert_not_called()

    def test_invalid_payload_and_photos(self):
        for update in [{'photos': [{'slot': 11, 'data': 'AA=='}]},
                       {'photos': [{'slot': 0, 'data': 'bad!'}]},
                       {'photos': [{'slot': 0, 'data': base64.b64encode(b'not jpeg').decode()}]},
                       {'photos': [self.payload['photos'][0], self.payload['photos'][0]]}]:
            with self.subTest(update=update), self.assertRaises(HTTPException) as error:
                self.submit({**self.payload, **update})
            self.assertEqual(error.exception.status_code, 422)
        self.connection.execute.assert_not_called()

    def test_body_limit(self):
        with self.assertRaises(HTTPException) as error:
            asyncio.run(create_draft(request(b'x' * (MAX_BODY + 1))))
        self.assertEqual(error.exception.status_code, 413)

    def test_listing_requires_admin_and_paginates(self):
        with self.assertRaises(HTTPException) as error:
            list_drafts(request(role=None), Response())
        self.assertEqual(error.exception.status_code, 401)
        self.connection.execute.return_value.fetchall.return_value = [{'id': i} for i in range(21)]
        response = Response()
        result = list_drafts(request(), response, page=2)
        self.assertEqual(len(result['items']), 20)
        self.assertTrue(result['has_more'])
        self.assertEqual(self.connection.execute.call_args.args[1], (20,))
        self.assertEqual(response.headers['cache-control'], 'no-store')

    def test_marked_photo_requires_admin_and_handles_missing(self):
        with self.assertRaises(HTTPException) as error:
            marked_draft_photo(request(role='user'), 1, 0)
        self.assertEqual(error.exception.status_code, 403)
        self.connection.execute.return_value.fetchone.return_value = {'marked_data': None}
        with self.assertRaises(HTTPException) as error:
            marked_draft_photo(request(), 1, 0)
        self.assertEqual(error.exception.status_code, 404)
        self.connection.execute.return_value.fetchone.return_value = {'marked_data': b'marked'}
        response = marked_draft_photo(request(), 1, 0)
        self.assertEqual(response.body, b'marked')

    def test_photo_requires_admin_and_handles_missing(self):
        with self.assertRaises(HTTPException) as error:
            draft_photo(request(role='user'), 1, 0)
        self.assertEqual(error.exception.status_code, 403)
        self.connection.execute.return_value.fetchone.return_value = None
        with self.assertRaises(HTTPException) as error:
            draft_photo(request(), 1, 0)
        self.assertEqual(error.exception.status_code, 404)
        self.connection.execute.return_value.fetchone.return_value = {'data': b'image'}
        response = draft_photo(request(), 1, 0)
        self.assertEqual(response.body, b'image')
        self.assertEqual(response.headers['content-type'], 'image/jpeg')
        self.assertEqual(response.headers['x-content-type-options'], 'nosniff')


if __name__ == '__main__':
    unittest.main()
