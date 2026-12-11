import unittest

from app import app


class HealthRouteTest(unittest.TestCase):
    def test_health_route_returns_ok(self):
        route = next(route for route in app.routes if route.path == "/health")
        self.assertEqual(route.endpoint(), {"status": "ok"})


if __name__ == "__main__":
    unittest.main()
