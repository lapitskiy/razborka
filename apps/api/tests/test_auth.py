import os
import unittest
from unittest.mock import patch

from fastapi import HTTPException, Response

from app.auth import Credentials, authenticate, create_token, read_session

ENV = {"JWT_SECRET": "test-secret", "ADMIN_USERNAME": "admin", "ADMIN_PASSWORD": "admin"}


class AuthTests(unittest.TestCase):
    @patch.dict(os.environ, ENV, clear=True)
    def test_admin_login_sets_httponly_session_cookie(self):
        response = Response()
        result = authenticate(Credentials(username="admin", password="admin"), response)
        self.assertEqual(result, {"username": "admin", "role": "admin"})
        cookie = response.headers["set-cookie"]
        self.assertIn("session=", cookie)
        self.assertIn("HttpOnly", cookie)

    @patch.dict(os.environ, ENV, clear=True)
    def test_wrong_password_is_rejected(self):
        with self.assertRaises(HTTPException) as error:
            authenticate(Credentials(username="admin", password="wrong"), Response())
        self.assertEqual(error.exception.status_code, 401)

    @patch.dict(os.environ, {"ADMIN_USERNAME": "admin", "ADMIN_PASSWORD": "admin"}, clear=True)
    def test_missing_secret_is_unavailable(self):
        with self.assertRaises(HTTPException) as error:
            authenticate(Credentials(username="admin", password="admin"), Response())
        self.assertEqual(error.exception.status_code, 503)

    @patch.dict(os.environ, ENV, clear=True)
    def test_session_token_roundtrip(self):
        claims = read_session(create_token("admin", "admin"))
        self.assertEqual(claims["sub"], "admin")
        self.assertEqual(claims["role"], "admin")

    @patch.dict(os.environ, ENV, clear=True)
    def test_tampered_token_is_rejected(self):
        payload, _ = create_token("admin", "admin").split(".", 1)
        self.assertIsNone(read_session(f"{payload}.forged"))

    @patch.dict(os.environ, ENV, clear=True)
    def test_non_ascii_signature_is_rejected(self):
        payload, _ = create_token("admin", "admin").split(".", 1)
        self.assertIsNone(read_session(f"{payload}.\u043f\u043e\u0434\u043f\u0438\u0441\u044c"))

    @patch.dict(os.environ, ENV, clear=True)
    def test_expired_token_is_rejected(self):
        token = create_token("admin", "admin")
        with patch("app.auth.time.time", return_value=10**12):
            self.assertIsNone(read_session(token))


if __name__ == "__main__":
    unittest.main()
