"""Тесты серверных уведомлений desktop-режима."""
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT))

from blueprints import db, runtime
from Prilozhtnie import notification_service as ns


class NotificationServiceTests(unittest.TestCase):
    def setUp(self):
        tmp_dir = os.path.join(str(ROOT), ".tmp")
        os.makedirs(tmp_dir, exist_ok=True)
        self.tmp = tmp_dir
        fd, self.db_path = tempfile.mkstemp(prefix="ezh-notify-", suffix=".db", dir=tmp_dir)
        os.close(fd)
        self.state_path = os.path.join(tmp_dir, f"notified-{os.path.basename(self.db_path)}.json")
        self.old_db = runtime.DB_FILE
        self.old_data = runtime.DATA_DIR
        runtime.DB_FILE = self.db_path
        runtime.DATA_DIR = tmp_dir
        db._db_ready = False
        db.init_db()
        ns.save_settings({
            "enabled": True,
            "advance": 10,
            "unit": "min",
            "group": "ПИН/6-24-1-о",
            "subgroup": "2",
        })
        self.sent = []

    def tearDown(self):
        runtime.DB_FILE = self.old_db
        runtime.DATA_DIR = self.old_data
        db._db_ready = False
        for suffix in ("", "-wal", "-shm"):
            try:
                os.remove(self.db_path + suffix)
            except OSError:
                pass
        try:
            os.remove(self.state_path)
        except OSError:
            pass

    def _service(self, pairs=None, events=None):
        return ns.NotificationService(
            state_path=self.state_path,
            toast_sender=lambda title, body: self.sent.append((title, body)) or True,
            schedule_loader=lambda group, subgroup: pairs or [],
            events_loader=lambda group: events or [],
            clock=lambda: datetime(2026, 12, 2, 9, 55),
        )

    def test_settings_are_persisted(self):
        self.assertEqual(ns.read_settings()["enabled"], True)
        self.assertEqual(ns.read_settings()["advance"], 10)
        self.assertEqual(ns.read_settings()["group"], "ПИН/6-24-1-о")
        self.assertEqual(ns.read_settings()["subgroup"], "2")

    def test_advance_delta_units(self):
        self.assertEqual(ns.advance_delta(15, "min").total_seconds(), 900)
        self.assertEqual(ns.advance_delta(2, "hour").total_seconds(), 7200)
        self.assertEqual(ns.advance_delta(1, "day").total_seconds(), 86400)

    def test_pair_is_sent_once_and_survives_restart(self):
        pairs = [{
            "date": "2026-12-02",
            "n": 3,
            "time_range": "10:00 - 11:30",
            "lesson": "Системное программирование",
            "location": "I-421",
            "teacher": "Шалимова Елена Михайловна",
        }]
        service = self._service(pairs)
        sent = service.check_once(datetime(2026, 12, 2, 9, 55))
        self.assertEqual(len(sent), 1)
        self.assertIn("Пара через 10 минут", sent[0]["title"])
        self.assertIn("I-421", sent[0]["body"])
        self.assertEqual(service.check_once(datetime(2026, 12, 2, 9, 56)), [])

        again = self._service(pairs)
        self.assertEqual(again.check_once(datetime(2026, 12, 2, 9, 57)), [])

    def test_pair_not_sent_outside_window(self):
        pairs = [{
            "date": "2026-12-02",
            "n": 1,
            "time_range": "10:00 - 11:30",
            "lesson": "БЖД",
        }]
        service = self._service(pairs)
        self.assertEqual(service.check_once(datetime(2026, 12, 2, 9, 20)), [])
        at_start = service.check_once(datetime(2026, 12, 2, 10, 0))
        self.assertFalse(any("через" in item["title"] for item in at_start))
        self.assertEqual([item["title"] for item in at_start], ["Началась пара, не забудь отметиться"])
        self.assertEqual(self._service(pairs).check_once(datetime(2026, 12, 2, 10, 20)), [])

    def test_disabled_does_not_send(self):
        ns.save_settings({"enabled": False})
        pairs = [{
            "date": "2026-12-02",
            "n": 1,
            "time_range": "10:00 - 11:30",
            "lesson": "БЖД",
        }]
        self.assertEqual(self._service(pairs).check_once(), [])

    def test_recurring_event_is_sent_once_per_date(self):
        events = [{
            "id": 1,
            "base_date": "2026-12-02",
            "time_range": "10:00 - 11:30",
            "lesson": "Дежурство",
            "type_name": "Событие",
            "teacher": "",
            "location": "Корпус",
            "is_event": 1,
            "recurrence": "weekly",
            "exceptions": "[]",
        }]
        service = self._service(events=events)
        sent = service.check_once(datetime(2026, 12, 2, 9, 55))
        self.assertEqual(len(sent), 1)
        self.assertIn("Событие через 10 минут", sent[0]["title"])
        self.assertEqual(len(service.check_once(datetime(2026, 12, 2, 9, 56))), 0)

    def test_event_exception_is_respected(self):
        events = [{
            "base_date": "2026-12-02",
            "time_range": "10:00 - 11:30",
            "lesson": "Дежурство",
            "is_event": 1,
            "recurrence": "none",
            "exceptions": json.dumps(["2026-12-02"]),
        }]
        self.assertEqual(self._service(events=events).check_once(), [])

    def test_normalize_rejects_bad_values(self):
        with self.assertRaises(ValueError):
            ns.normalize_settings({"advance": 0})
        with self.assertRaises(ValueError):
            ns.normalize_settings({"unit": "century"})
        with self.assertRaises(ValueError):
            ns.normalize_settings({"group": "../evil"})
        self.assertEqual(
            ns.normalize_settings({"subgroup": "9"}, {"group": "ПИН/6-24-1-о"})["subgroup"],
            "0",
        )

    def test_format_advance_russian_plurals(self):
        self.assertEqual(ns._format_advance(21, "min"), "21 минуту")
        self.assertEqual(ns._format_advance(22, "hour"), "22 часа")
        self.assertEqual(ns._format_advance(11, "day"), "11 дней")

    def test_pair_start_notification_with_moodle_link(self):
        calls = []
        pairs = [{
            "date": "2026-12-02",
            "n": 2,
            "time_range": "10:00 - 11:30",
            "lesson": "Операционные системы",
            "teacher": "Иванов И.И.",
            "location": "Г-301",
        }]
        service = ns.NotificationService(
            state_path=self.state_path,
            toast_sender=lambda title, body, action_url="": calls.append((title, body, action_url)),
            schedule_loader=lambda g, s: pairs,
            events_loader=lambda g: [],
            attendance_url_loader=lambda subj: (
                "https://do.sevsu.ru/mod/attendance/view.php?id=999"
                if "Операционные" in subj else ""
            ),
            clock=lambda: datetime(2026, 12, 2, 10, 2),
        )
        sent = service.check_once()
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]["title"], "Началась пара, не забудь отметиться")
        self.assertEqual(sent[0]["action_url"], "https://do.sevsu.ru/mod/attendance/view.php?id=999")
        self.assertIn("https://do.sevsu.ru/mod/attendance/view.php?id=999", sent[0]["body"])
        self.assertEqual(len(calls), 1)

        # Повторно в пределах той же пары не присылает
        self.assertEqual(service.check_once(datetime(2026, 12, 2, 10, 5)), [])

        # Через 20 минут (вне 15-минутного окна старта) другая пара уже не стартует заново
        pairs_late = [{
            "date": "2026-12-02",
            "n": 3,
            "time_range": "12:00 - 13:30",
            "lesson": "Базы данных",
        }]
        with tempfile.TemporaryDirectory() as late_dir:
            service_late = ns.NotificationService(
                state_path=os.path.join(late_dir, "state2.json"),
                toast_sender=lambda title, body, action_url="": calls.append((title, body, action_url)),
                schedule_loader=lambda g, s: pairs_late,
                events_loader=lambda g: [],
                attendance_url_loader=lambda subj: "",
                clock=lambda: datetime(2026, 12, 2, 12, 20),
            )
            self.assertEqual(service_late.check_once(), [])

    def test_custom_pair_triggers_pair_start_notification(self):
        events = [{
            "id": 7,
            "base_date": "2026-12-02",
            "time_range": "10:00 - 11:30",
            "lesson": "Проектный практикум",
            "is_event": 0,
            "recurrence": "none",
            "exceptions": "[]",
        }]
        service = self._service(events=events)
        sent = service.check_once(datetime(2026, 12, 2, 10, 1))
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0]["title"], "Началась пара, не забудь отметиться")

    def test_notification_modes_before_start_and_before_end(self):
        ns.save_settings({
            "enabled": True,
            "notify_before": False,
            "notify_at_start": False,
            "notify_before_end": True,
            "end_advance": 5,
            "end_unit": "min",
        })
        pairs = [{
            "date": "2026-12-02",
            "n": 2,
            "time_range": "10:00 - 11:30",
            "lesson": "Базы данных",
            "location": "Б-204",
        }]
        service = self._service(pairs=pairs)
        # За 10 минут до начала и в момент старта не срабатывает, так как режимы выключены
        self.assertEqual(service.check_once(datetime(2026, 12, 2, 9, 55)), [])
        self.assertEqual(service.check_once(datetime(2026, 12, 2, 10, 2)), [])
        # За 3 минуты до конца (11:27) — срабатывает
        sent_end = service.check_once(datetime(2026, 12, 2, 11, 27))
        self.assertEqual(len(sent_end), 1)
        self.assertEqual(sent_end[0]["title"], "До конца пары 5 минут")
        self.assertIn("11:30", sent_end[0]["body"])
        # Повторно не дублируется
        self.assertEqual(service.check_once(datetime(2026, 12, 2, 11, 28)), [])


if __name__ == "__main__":
    unittest.main()
