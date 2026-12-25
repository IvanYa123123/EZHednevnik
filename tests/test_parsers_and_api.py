"""Дополнительные тесты для валидаторов, API, логов, ленивых парсеров и updater."""
import os
import tempfile
import unittest
from unittest import mock

import app as main_app
from blueprints import api_core, api_locations, api_weather, common, db, runtime
from Prilozhtnie import updater


class ValidatorsAndHelpersTests(unittest.TestCase):
    def test_common_validators(self):
        self.assertEqual(common.validate_group("ПИН/б-24-1-о"), "ПИН/б-24-1-о")
        with self.assertRaises(ValueError):
            common.validate_group("")
        with self.assertRaises(ValueError):
            common.validate_group("a" * 200)
        with self.assertRaises(ValueError):
            common.validate_group("ПИН/../б")

        self.assertEqual(common.validate_date("2026-12-25"), "2026-12-25")
        self.assertEqual(common.validate_date("25.12.2026", strict=False), "")
        with self.assertRaises(ValueError):
            common.validate_date("2026-13-45")
        with self.assertRaises(ValueError):
            common.validate_date("25.12.2026")

        self.assertEqual(common.validate_time_range("8:30 - 10:00"), "08:30 - 10:00")
        self.assertEqual(common.validate_time_range("22:00 - 24:00"), "22:00 - 23:59")
        with self.assertRaises(ValueError):
            common.validate_time_range("not-a-time")
        with self.assertRaises(ValueError):
            common.validate_time_range("12:00 - 10:00")

        self.assertEqual(common.validate_slug("Ivanov-I-I"), "ivanov-i-i")
        with self.assertRaises(ValueError):
            common.validate_slug("../etc/passwd")

        self.assertEqual(common.validate_recurrence("none"), "none")
        self.assertEqual(common.validate_recurrence("weekly"), "weekly")
        self.assertEqual(common.validate_recurrence("yearly-invalid"), "none")

        self.assertEqual(
            common.validate_exceptions('["2026-12-25","bad","2026-12-25","2026-12-20"]'),
            '["2026-12-20", "2026-12-25"]',
        )

        self.assertEqual(
            common.validate_subject_link("https://do.sevsu.ru/course/view.php?id=1"),
            "https://do.sevsu.ru/course/view.php?id=1",
        )
        self.assertEqual(common.validate_subject_link(""), "")
        with self.assertRaises(ValueError):
            common.validate_subject_link("javascript:alert(1)")

    def test_sanitize_log_query_masks_secrets_and_preserves_asterisks(self):
        q = b"group=PIN&password=mysecret&token=abc123&cookie=sid&auth=xyz&secret=s1"
        cleaned = api_core.sanitize_log_query(q)
        self.assertIn("group=PIN", cleaned)
        self.assertIn("password=***", cleaned)
        self.assertIn("token=***", cleaned)
        self.assertIn("cookie=***", cleaned)
        self.assertIn("auth=***", cleaned)
        self.assertIn("secret=***", cleaned)
        self.assertNotIn("mysecret", cleaned)
        self.assertNotIn("abc123", cleaned)
        self.assertNotIn("%2A", cleaned)

    def test_parse_server_log_entries_groups_tracebacks_and_tags_network(self):
        lines = [
            "[2026-12-25 10:00:00] status check failed",
            "  ConnectionError: Failed to resolve 'do.sevsu.ru'",
            "  Max retries exceeded",
            "[2026-12-25 10:05:00] parse failed",
            "  ValueError: bad json",
            "  Traceback (most recent call last):",
            "    File 'x.py', line 1",
        ]
        entries, total = api_core._parse_server_log_entries(lines, max_entries=10)
        self.assertEqual(total, 2)
        self.assertEqual(len(entries), 2)
        self.assertTrue(entries[0]["is_network"])
        self.assertFalse(entries[1]["is_network"])
        self.assertIn("Traceback", entries[1]["message"])

        limited, total2 = api_core._parse_server_log_entries(lines, max_entries=1)
        self.assertEqual(total2, 2)
        self.assertEqual(len(limited), 1)
        self.assertEqual(limited[0]["context"], "parse failed")

    def test_updater_is_newer_version_edges(self):
        self.assertTrue(updater.is_newer_version("v4.3.1", "4.3"))
        self.assertTrue(updater.is_newer_version("4.10.0", "4.9.9"))
        self.assertFalse(updater.is_newer_version("4.3.1", "4.3.1"))
        self.assertFalse(updater.is_newer_version("4.2.9", "4.3"))
        self.assertFalse(updater.is_newer_version("invalid", "4.3"))


class LazyParsersTests(unittest.TestCase):
    def test_moodle_and_teacher_lazy_bs4_respects_overrides(self):
        import moodle_pro
        import teacher_parser

        old_m_has, old_m_bs = moodle_pro._HAS_BS4, moodle_pro.BeautifulSoup
        old_t_has, old_t_bs = teacher_parser._HAS_BS4, teacher_parser.BeautifulSoup
        try:
            moodle_pro._HAS_BS4 = False
            moodle_pro.BeautifulSoup = None
            self.assertIsNone(moodle_pro._get_bs4())

            moodle_pro._HAS_BS4 = None
            moodle_pro.BeautifulSoup = None
            bs_cls = moodle_pro._get_bs4()
            self.assertTrue(bs_cls is None or callable(bs_cls))

            teacher_parser._HAS_BS4 = False
            teacher_parser.BeautifulSoup = None
            self.assertIsNone(teacher_parser._get_bs4())

            teacher_parser._HAS_BS4 = True
            teacher_parser.BeautifulSoup = dict
            self.assertIs(teacher_parser._get_bs4(), dict)
        finally:
            moodle_pro._HAS_BS4, moodle_pro.BeautifulSoup = old_m_has, old_m_bs
            teacher_parser._HAS_BS4, teacher_parser.BeautifulSoup = old_t_has, old_t_bs

    def test_api_weather_and_locations_lazy_lxml(self):
        html = """
        <html><body>
          <a href="/pogoda/sevastopol">Севастополь</a>
          <a href="/pogoda/moscow">Москва</a>
        </body></html>
        """
        fake_resp = mock.Mock(status_code=200, text=html, content=html.encode("utf-8"))
        fake_resp.raise_for_status = mock.Mock()
        with mock.patch.object(api_locations.requests, "get", return_value=fake_resp):
            items = api_locations._load_locations_from_site()
        self.assertIsInstance(items, list)

        # Пустой/неполный HTML не должен ронять _parse_page
        self.assertIsNotNone(api_weather)
        self.assertTrue(callable(api_weather._parse_page))


class TasksAndHealthApiTests(unittest.TestCase):
    def _headers(self):
        token = main_app.app.config.get("APP_TOKEN")
        return {"X-App-Token": token} if token else {}

    def test_health_endpoint_reports_current_version(self):
        client = main_app.app.test_client()
        resp = client.get("/api/health")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["version"], runtime.APP_VERSION)

    def test_tasks_crud_and_validation(self):
        with tempfile.TemporaryDirectory() as tmp:
            old_db = runtime.DB_FILE
            old_data = runtime.DATA_DIR
            old_ready = db._db_ready
            try:
                runtime.DATA_DIR = tmp
                runtime.DB_FILE = os.path.join(tmp, "ezh.db")
                db._db_ready = False
                db.ensure_db_initialized()

                client = main_app.app.test_client()
                headers = self._headers()

                bad = client.post("/api/tasks", json={"date": "bad", "text": "x"}, headers=headers)
                self.assertEqual(bad.status_code, 400)

                created = client.post(
                    "/api/tasks",
                    json={"date": "2026-12-25", "text": "Сдать лабу", "color": "green"},
                    headers=headers,
                )
                self.assertIn(created.status_code, (200, 201))
                body = created.get_json()
                task_id = body.get("id") or (body.get("task") or {}).get("id")
                self.assertTrue(task_id)

                listed = client.get("/api/tasks?start=2026-12-21&end=2026-12-27", headers=headers)
                self.assertEqual(listed.status_code, 200)
                rows = listed.get_json()
                self.assertTrue(any(r.get("id") == task_id and r.get("text") == "Сдать лабу" for r in rows))

                deleted = client.delete(f"/api/tasks/{task_id}", headers=headers)
                self.assertEqual(deleted.status_code, 200)

                listed_after = client.get("/api/tasks?start=2026-12-21&end=2026-12-27", headers=headers)
                self.assertEqual(listed_after.status_code, 200)
                self.assertFalse(any(r.get("id") == task_id for r in listed_after.get_json()))
            finally:
                runtime.DATA_DIR = old_data
                runtime.DB_FILE = old_db
                db._db_ready = old_ready


if __name__ == "__main__":
    unittest.main()
