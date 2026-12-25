import unittest

from Prilozhtnie import server_runtime


class _DummyApp:
    def __call__(self, environ, start_response):
        start_response("200 OK", [("Content-Type", "text/plain")])
        return [b"ok"]


class ServerRuntimeTests(unittest.TestCase):
    def test_serve_in_thread_becomes_ready_and_stops(self):
        server, port, thread = server_runtime.serve_in_thread(
            _DummyApp(), preferred=49152, attempts=10)
        try:
            self.assertTrue(server_runtime.wait_until_ready("127.0.0.1", port, timeout=5))
            self.assertTrue(thread.is_alive())
        finally:
            server_runtime.shutdown_server(server)
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive())

    def test_wait_until_ready_times_out_without_server(self):
        self.assertFalse(server_runtime.wait_until_ready(
            "127.0.0.1", 1, timeout=0.1, interval=0.02))


if __name__ == "__main__":
    unittest.main()
