import os
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from app.main import health

ENV = {
    "POSTGRES_HOST": "db",
    "POSTGRES_PORT": "5432",
    "POSTGRES_DB": "test",
    "POSTGRES_USER": "test",
    "POSTGRES_PASSWORD": "test",
    "REDIS_HOST": "redis",
    "REDIS_PORT": "6379",
}


class HealthTests(unittest.TestCase):
    @patch.dict(os.environ, ENV, clear=True)
    @patch("app.main.redis.Redis")
    @patch("app.main.psycopg.connect")
    def test_dependencies_are_checked(self, connect, redis_client):
        connection = connect.return_value.__enter__.return_value
        cache = redis_client.return_value.__enter__.return_value
        self.assertEqual(health(), {"status": "ok"})
        connection.execute.assert_called_once_with("SELECT 1")
        cache.ping.assert_called_once_with()

    @patch.dict(os.environ, ENV, clear=True)
    @patch("app.main.psycopg.connect", side_effect=OSError("unavailable"))
    def test_dependency_failure_is_unavailable(self, connect):
        with self.assertRaises(HTTPException) as error:
            health()
        self.assertEqual(error.exception.status_code, 503)

    @patch.dict(os.environ, {}, clear=True)
    def test_missing_configuration_is_unavailable(self):
        with self.assertRaises(HTTPException) as error:
            health()
        self.assertEqual(error.exception.status_code, 503)


if __name__ == "__main__":
    unittest.main()
