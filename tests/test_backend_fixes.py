"""Регрессионные тесты для исправлений 1, 13, 14.

Запуск из корня проекта:
    python -m unittest tests.test_backend_fixes
"""

import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from datetime import date, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from blueprints import api_locations
import moodle_pro
from moodle_pro import (
    _attendance_session_start,
    _attendance_url_ok,
    _cached_timestamp,
    _cell_grade,
    _course_matches_subject,
    _course_timestamp_map,
    _find_attendance_mark_link,
    _is_login_url,
    _latest_course_timestamp,
    _mark_attendance,
    _merge_partial_courses,
    _normalize_grade_status,
    _parse_attendance_form,
    _parse_hhmm,
    _session_is_authenticated,
)
from blueprints.common import atomic_write_json, validate_slug
from teacher_parser import _pair_number, _parse_summary

_TEST_LOG_DIR = tempfile.TemporaryDirectory(prefix='ezh-test-logs-')
moodle_pro.ERROR_LOG_FILE = os.path.join(_TEST_LOG_DIR.name, 'moodle_errors.log')


class MoodleCacheTests(unittest.TestCase):
    def test_login_redirect_is_detected_on_both_pages(self):
        self.assertTrue(_is_login_url('https://auth.sevsu.ru/realms/sevsu/protocol/openid-connect/auth'))
        self.assertTrue(_is_login_url('https://do.sevsu.ru/login/index.php?testsession=1'))
        self.assertFalse(_is_login_url('https://do.sevsu.ru/course/view.php?id=1'))

    def test_partial_scrape_keeps_courses_with_failed_pages(self):
        cached = {
            "data": [
                {"id": 1, "name": "Математика", "assignments": [{"name": "old"}]},
                {"id": 2, "name": "Физика", "assignments": [{"name": "keep"}]},
            ],
        }
        fresh = [{"id": 1, "name": "Математика", "assignments": [{"name": "new"}]}]

        merged = _merge_partial_courses(fresh, cached)

        self.assertEqual([c["id"] for c in merged], [1, 2])
        self.assertEqual(merged[0]["assignments"], [{"name": "new"}])
        self.assertEqual(merged[1]["assignments"], [{"name": "keep"}])

    def test_only_refreshed_course_gets_new_timestamp(self):
        items = [{"id": 1}, {"id": 2}]
        old_map = {"1": 100.0, "2": 100.0}

        stamps = _course_timestamp_map(items, {"1"}, 200.0, old_map, 100.0)

        self.assertEqual(stamps, {"1": 200.0, "2": 100.0})

    def test_ui_timestamp_is_latest_update_not_oldest(self):
        # Обновление одного курса не должно оставлять в шапке старую дату.
        self.assertEqual(
            _latest_course_timestamp({"1": 200.0, "2": 100.0}, 0.0),
            200.0,
        )

    def test_cached_timestamp_uses_freshest_course(self):
        cached = {
            "timestamp": 100.0,
            "course_timestamps": {"1": 200.0, "2": 100.0},
        }
        self.assertEqual(_cached_timestamp(cached), 200.0)
        self.assertEqual(_cached_timestamp({"timestamp": 150.0}), 150.0)
        self.assertEqual(_cached_timestamp(None), 0)


class MoodleStatusTests(unittest.TestCase):
    def test_graded_work_stays_done(self):
        self.assertEqual(_normalize_grade_status("Сдано", "8", 8.0), "Сдано")

    def test_done_without_grade_is_attached(self):
        self.assertEqual(_normalize_grade_status("Сдано", "—", None), "Прикреплено")
        self.assertEqual(_normalize_grade_status("Сдано", "", None), "Прикреплено")

    def test_other_statuses_are_untouched(self):
        self.assertEqual(_normalize_grade_status("На проверке", "—", None), "На проверке")
        self.assertEqual(_normalize_grade_status("Не сдано", "", None), "Не сдано")


class InstallerEncodingTests(unittest.TestCase):
    def test_setup_py_is_readable_utf8(self):
        text = (ROOT / "installer" / "setup.py").read_text(encoding="utf-8-sig")
        self.assertIn("Установщик EZHednevnik", text)
        self.assertNotIn("РЈСЃС‚", text)
        self.assertNotIn("\ufffd", text)


class AcademicWeekTests(unittest.TestCase):
    def test_week_one_starts_on_monday_of_sep_first_week(self):
        # 1 сентября 2026 — вторник, значит учебная неделя началась 31 августа.
        self.assertEqual(
            api_locations._week_bounds(1, date(2026, 9, 10)),
            ("2026-08-31", "2026-09-06"),
        )

    def test_academic_week_is_monday_aligned(self):
        self.assertEqual(api_locations.academic_week(date(2026, 8, 31)), 1)
        self.assertEqual(api_locations.academic_week(date(2026, 9, 6)), 1)
        self.assertEqual(api_locations.academic_week(date(2026, 9, 7)), 2)

    def test_academic_week_is_clamped_to_52(self):
        # 30.08.2025 попадает в 53-й семидневный отрезок от старта 2024/25,
        # backend обязан отдать 52, иначе JS-клиент получает 400.
        self.assertEqual(api_locations.academic_week(date(2025, 8, 30)), 52)


class AttendanceAutoMarkTests(unittest.TestCase):
    def test_hhmm_parser(self):
        self.assertEqual(_parse_hhmm("8:30"), 510)
        self.assertEqual(_parse_hhmm("08:30 - 10:00"), 510)
        self.assertIsNone(_parse_hhmm("25:00"))

    def test_attendance_url_validation(self):
        self.assertTrue(_attendance_url_ok("https://do.sevsu.ru/mod/attendance/view.php?id=687773"))
        self.assertFalse(_attendance_url_ok("https://evil.example/mod/attendance/view.php?id=1"))
        self.assertFalse(_attendance_url_ok("https://do.sevsu.ru/mod/attendance/view.php?id=x"))

    def test_mark_link_and_form_are_parsed(self):
        view_html = '<a href="/mod/attendance/attendance.php?sessid=42&amp;sesskey=abc">Отметить</a>'
        link = _find_attendance_mark_link(view_html)
        self.assertIn("sessid=42", link)

        form_html = '''
        <form action="/mod/attendance/attendance.php" method="post">
          <input type="hidden" name="sessid" value="42">
          <input type="hidden" name="sesskey" value="abc">
          <label><input type="radio" name="status" value="7"> Присутствовал</label>
          <label><input type="radio" name="status" value="8"> Опоздал</label>
          <input type="submit" name="submitbutton" value="Сохранить">
        </form>'''
        form = _parse_attendance_form(form_html)
        self.assertIsNotNone(form)
        self.assertEqual(form["sessid"], "42")
        self.assertEqual(form["sesskey"], "abc")
        self.assertEqual(form["status_id"], "7")
        self.assertEqual(form["submit_name"], "submitbutton")

    def test_mark_sends_student_form_fields(self):
        class Resp:
            def __init__(self, text, url):
                self.text = text
                self.url = url
                self.encoding = 'utf-8'

        view = (
            '<a href="/mod/attendance/attendance.php?sessid=42&amp;sesskey=abc">'
            'Отметить</a>'
        )
        form = '''
        <form action="/mod/attendance/attendance.php" method="post">
          <input type="hidden" name="sessid" value="42">
          <input type="hidden" name="sesskey" value="abc">
          <label><input type="radio" name="status" value="7"> Присутствовал</label>
          <label><input type="radio" name="status" value="8"> Опоздал</label>
          <input type="submit" name="submitbutton" value="Сохранить">
        </form>'''

        class Session:
            def __init__(self):
                self.posted = None

            def get(self, url, timeout=0):
                if 'view.php' in url:
                    return Resp(view, 'https://do.sevsu.ru/mod/attendance/view.php?id=42')
                return Resp(form, 'https://do.sevsu.ru/mod/attendance/attendance.php')

            def post(self, url, data=None, timeout=0, allow_redirects=True):
                self.posted = data
                return Resp('', 'https://do.sevsu.ru/mod/attendance/view.php?id=42')

        session = Session()
        result = _mark_attendance(session, 'https://do.sevsu.ru/mod/attendance/view.php?id=42')

        self.assertEqual(result['status'], 'marked')
        self.assertEqual(session.posted['sessid'], '42')
        self.assertEqual(session.posted['sesskey'], 'abc')
        self.assertEqual(session.posted['status'], '7')

    def test_modern_moodle_markup_with_labels_for_and_button(self):
        form_html = '''
        <form action="https://do.sevsu.ru/mod/attendance/attendance.php?sessid=42" method="post">
          <input type="hidden" name="sessid" value="42">
          <input type="hidden" name="sesskey" value="abc">
          <div class="form-check">
            <input type="radio" name="status" value="7" id="id_status_7">
            <label class="form-check-label" for="id_status_7"><span class="statusdesc">Присутствовал</span></label>
          </div>
          <div class="form-check">
            <input type="radio" name="status" value="8" id="id_status_8">
            <label class="form-check-label" for="id_status_8">Опоздал</label>
          </div>
          <button type="submit" name="submitbutton" value="Сохранить">Сохранить</button>
        </form>'''
        form = _parse_attendance_form(form_html)
        self.assertIsNotNone(form)
        self.assertEqual(form["status_id"], "7")
        self.assertEqual(form["submit_name"], "submitbutton")
        self.assertIn("attendance.php", form["action"])

    def test_expired_session_is_detected_before_scan(self):
        class Resp:
            url = 'https://do.sevsu.ru/login/index.php'

        class Session:
            def get(self, url, timeout=0):
                return Resp()

        self.assertFalse(_session_is_authenticated(Session()))

        class OkResp:
            url = 'https://do.sevsu.ru/my/'

        class OkSession:
            def get(self, url, timeout=0):
                return OkResp()

        self.assertTrue(_session_is_authenticated(OkSession()))

        class BrokenSession:
            def get(self, url, timeout=0):
                raise OSError('network down')

        tmp_log = os.path.join(_TEST_LOG_DIR.name, 'moodle_errors.log')
        with mock.patch.object(moodle_pro, 'ERROR_LOG_FILE', tmp_log):
            self.assertIsNone(_session_is_authenticated(BrokenSession()))

    def test_no_present_option_means_unavailable_and_no_post(self):
        class Resp:
            def __init__(self, text, url):
                self.text = text
                self.url = url
                self.encoding = 'utf-8'

        view = '<a href="/mod/attendance/attendance.php?sessid=42">Отметить</a>'
        form = '''
        <form action="/mod/attendance/attendance.php" method="post">
          <input type="hidden" name="sessid" value="42">
          <input type="hidden" name="sesskey" value="abc">
          <label><input type="radio" name="status" value="8"> Опоздал</label>
          <input type="submit" name="submitbutton" value="Сохранить">
        </form>'''

        class Session:
            def __init__(self):
                self.posted = None

            def get(self, url, timeout=0):
                if 'view.php' in url:
                    return Resp(view, 'https://do.sevsu.ru/mod/attendance/view.php?id=42')
                return Resp(form, 'https://do.sevsu.ru/mod/attendance/attendance.php')

            def post(self, *args, **kwargs):
                self.posted = args

        session = Session()
        result = _mark_attendance(session, 'https://do.sevsu.ru/mod/attendance/view.php?id=42')
        self.assertEqual(result['status'], 'unavailable')
        self.assertIsNone(session.posted)


    def test_attendance_window_is_checked_on_the_server(self):
        html = '''
        <table>
          <tr><td>5.12.26 (Sat)</td><td>14:15 - 15:30</td><td>Ла.раб.8</td>
              <td><a href="/mod/attendance/attendance.php?sessid=42">Отправить</a></td></tr>
          <tr><td>5.12.26 (Sat)</td><td>15:40 - 17:10</td><td>Ла.раб.8</td>
              <td><a href="/mod/attendance/attendance.php?sessid=43">Отправить</a></td></tr>
        </table>'''
        self.assertEqual(
            _attendance_session_start(html, datetime(2026, 12, 5, 14, 20)), 14 * 60 + 15
        )
        self.assertEqual(
            _attendance_session_start(html, datetime(2026, 12, 5, 15, 45)), 15 * 60 + 40
        )
        self.assertIsNone(_attendance_session_start(html, datetime(2026, 12, 6, 14, 20)))

        class Resp:
            def __init__(self, text, url):
                self.text = text
                self.url = url
                self.encoding = 'utf-8'

        class Session:
            def __init__(self):
                self.posted = None

            def get(self, url, timeout=0):
                if 'view.php' in url:
                    return Resp(html, 'https://do.sevsu.ru/mod/attendance/view.php?id=42')
                return Resp('<form></form>', 'https://do.sevsu.ru/mod/attendance/attendance.php')

            def post(self, *args, **kwargs):
                self.posted = args

        session = Session()
        late = _mark_attendance(
            session,
            'https://do.sevsu.ru/mod/attendance/view.php?id=42',
            enforce_window=True,
            now=datetime(2026, 12, 5, 14, 31),
        )
        self.assertEqual(late['status'], 'outside_window')
        self.assertIsNone(session.posted)

        wrong_day = _mark_attendance(
            session,
            'https://do.sevsu.ru/mod/attendance/view.php?id=42',
            enforce_window=True,
            now=datetime(2026, 12, 6, 14, 20),
        )
        self.assertEqual(wrong_day['status'], 'no_session')
        self.assertIsNone(session.posted)

    def test_course_subject_matching_is_case_and_yo_insensitive(self):
        self.assertTrue(_course_matches_subject(
            'Разработка прикладного ПО', 'разработка прикладного по'
        ))
        self.assertTrue(_course_matches_subject('ОПиКвКС', 'ОПиКвКС'))
        self.assertFalse(_course_matches_subject('ОПиКвКС', 'Системное программирование'))
        self.assertFalse(_course_matches_subject(
            'Системное администрирование', 'Системное программирование'
        ))

    def test_short_teacher_slug_and_old_third_pair(self):
        self.assertEqual(validate_slug('a'), 'a')
        self.assertEqual(validate_slug('ya'), 'ya')
        self.assertEqual(_pair_number(13, 20), 3)
        self.assertEqual(_pair_number(13, 25), 0)


class RegressionFixesTests(unittest.TestCase):
    def test_failed_grade_is_not_passed(self):
        self.assertEqual(_cell_grade("Не зачтено"), ("Не зачтено", None))
        self.assertEqual(_cell_grade("Зачтено"), ("Зачтено", None))
        self.assertEqual(_cell_grade("Неудовлетворительно"), ("Неудовлетворительно", 2.0))

    def test_subject_type_matches_whole_words_only(self):
        lesson, type_name, _ = _parse_summary("Физическая культура", "")
        self.assertEqual((lesson, type_name), ("Физическая культура", ""))
        lesson, type_name, _ = _parse_summary("Лекция. Математика", "")
        self.assertEqual((lesson, type_name), ("Математика", "Лекция"))

    def test_atomic_write_replaces_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "cache.json")
            atomic_write_json(path, {"a": 1})
            atomic_write_json(path, {"a": 2})
            with open(path, encoding="utf-8") as f:
                self.assertEqual(json.load(f), {"a": 2})

    def test_attendance_whole_hour_end_time_first_pair(self):
        html = '''
        <table>
          <tr><td>5.12.26 (Sat)</td><td>8:30 - 10</td><td>Лаб 1</td></tr>
        </table>'''
        self.assertEqual(
            _attendance_session_start(html, datetime(2026, 12, 5, 8, 35)),
            8 * 60 + 30,
        )

    def test_planner_keeps_null_and_empty_subgroup_for_subgroup_filter(self):
        from unittest import mock
        from planner import SevSUPlanner

        p = SevSUPlanner()
        sample = [
            {"date": "2026-09-01", "n": 1, "lesson": "Лекция A", "subgroup": None, "type": 0},
            {"date": "2026-09-01", "n": 2, "lesson": "Лекция B", "subgroup": "", "type": 0},
            {"date": "2026-09-01", "n": 3, "lesson": "ПЗ 1", "subgroup": 1, "type": 2},
            {"date": "2026-09-01", "n": 4, "lesson": "ПЗ 2", "subgroup": 2, "type": 2},
        ]
        with mock.patch.object(p, "_fetch_weeks_parallel", return_value={1: sample}):
            sched = p.get_semester_schedule("ПИН/б-24-1-о", target_subgroup="1", max_weeks=1)
        lessons = [item["lesson"] for item in sched]
        self.assertEqual(lessons, ["Лекция A", "Лекция B", "ПЗ 1"])

    def test_teacher_parser_bs4_find_parent_and_lxml_fallback(self):
        from unittest import mock
        import teacher_parser

        # Even if BS4 is mocked with real find_parent semantics (rejecting limit= kwarg),
        # _parse_teachers_bs4 must not pass limit=5 and must fall back cleanly if lxml fails.
        class FakeTag:
            def __init__(self, href, parent):
                self._href = href
                self._parent = parent

            def __getitem__(self, key):
                if key == 'href':
                    return self._href
                raise KeyError(key)

            def find_parent(self, name=None, attrs=None, **kwargs):
                if 'limit' in kwargs:
                    raise TypeError("find_parents() got multiple values for argument 'limit'")
                return self._parent

        class FakeParent:
            def find_all(self, *args, **kwargs):
                return [self]

            def find(self, *args, **kwargs):
                return None

            def get_text(self, *args, **kwargs):
                return "Иванов Иван Иванович"

        class FakeSoup:
            def __init__(self, html, parser):
                if parser == 'lxml':
                    raise RuntimeError("Couldn't find a tree builder with the features you requested: lxml")
                self._parent = FakeParent()
                self._a = FakeTag("/teachers/ivanov", self._parent)

            def find_all(self, name, **kwargs):
                return [self._a]

        with mock.patch.object(teacher_parser, "_HAS_BS4", True), \
                mock.patch.object(teacher_parser, "BeautifulSoup", FakeSoup, create=True):
            res = teacher_parser.parse_teachers_list('<div><a href="/teachers/ivanov">Открыть</a></div>')
        self.assertEqual(res, [{"name": "Иванов Иван Иванович", "slug": "ivanov"}])

    def test_gradebook_bs4_th_col0_and_failed_grade_status(self):
        from unittest import mock
        import moodle_pro

        # Verify _parse_gradebook_bs4 logic directly with a minimal BS4-like DOM stub
        # so it is tested even in environments without bs4 installed.
        class Cell:
            def __init__(self, text, href=None):
                self._text = text
                self._href = href

            def get_text(self, *a, **kw):
                return self._text

            def get(self, key, default=None):
                return self._href if key == 'href' else default

        class Row:
            def __init__(self, cells, link=None):
                self._cells = cells
                self._link = link

            def find_all(self, tags, recursive=True):
                if tags == 'th':
                    return [c for kind, c in self._cells if kind == 'th']
                if tags == 'td':
                    return [c for kind, c in self._cells if kind == 'td']
                return [c for _kind, c in self._cells]

            def find(self, tag, href=None):
                return self._link

        class Table:
            def __init__(self, rows):
                self._rows = rows

            def find_all(self, tag):
                return self._rows if tag == 'tr' else []

        class Soup:
            def __init__(self, html, parser):
                header = Row([('th', Cell('Элемент')), ('th', Cell('Оценка')), ('th', Cell('Статус'))])
                r1 = Row(
                    [('th', Cell('Лаб 1')), ('td', Cell('Не зачтено')), ('td', Cell('-'))],
                    link=Cell('Лаб 1', '/mod/assign/view.php?id=101'),
                )
                r2 = Row(
                    [('th', Cell('Лаб 2')), ('td', Cell('Неудовлетворительно (2)')), ('td', Cell('-'))],
                    link=Cell('Лаб 2', '/mod/assign/view.php?id=102'),
                )
                self._tables = [Table([header, r1, r2])]

            def find_all(self, tag):
                return self._tables if tag == 'table' else []

        with mock.patch.object(moodle_pro, "_HAS_BS4", True), \
                mock.patch.object(moodle_pro, "BeautifulSoup", Soup, create=True):
            parsed = moodle_pro._parse_gradebook_bs4("<table></table>")
        self.assertEqual(parsed["101"]["status"], "Не сдано")
        self.assertEqual(parsed["102"]["status"], "Не сдано")

    def test_backup_restore_sanitizes_xss_and_keeps_notification_row(self):
        from blueprints import db, runtime
        from blueprints.common import validate_group
        from Prilozhtnie import notification_service as ns
        import app as app_module

        self.assertEqual(validate_group("teacher/" + "a" * 80), "teacher/" + "a" * 80)
        self.assertEqual(validate_group("ИИ/б\u201324\u20141\u2013о\u00a0"), "ИИ/б-24-1-о")

        with tempfile.TemporaryDirectory() as d:
            old_db = runtime.DB_FILE
            old_groups = runtime.CUSTOM_GROUPS_FILE
            old_ready = db._db_ready
            runtime.DB_FILE = os.path.join(d, "test.db")
            runtime.CUSTOM_GROUPS_FILE = os.path.join(d, "custom_groups.json")
            db._db_ready = False
            try:
                client = app_module.app.test_client()
                resp = client.post("/api/backup", json={
                    "tables": {
                        "tasks": [
                            {"date": "2026-12-18", "text": "ok", "status": "<img src=x onerror=1>"}
                        ],
                        "friends": [
                            {"name": "A", "group_name": "ПИН/б-24-1-о", "subgroup": "1',alert(1),'"}
                        ],
                        "subject_settings": [
                            {"subject": "Математика (ЛК)", "link": "javascript:alert(1)"}
                        ],
                        "notification_settings": []
                    }
                })
                self.assertEqual(resp.status_code, 200)
                saved = ns.save_settings({"enabled": True, "group": "ПИН/б-24-1-о"})
                self.assertTrue(saved["enabled"])
                self.assertTrue(ns.read_settings()["enabled"])
                subj = client.get("/api/subjects").get_json()
                self.assertEqual(subj["Математика (ЛК)"]["link"], "")
                tasks = client.get("/api/tasks?start=2026-12-01&end=2026-12-31").get_json()
                self.assertEqual(tasks[0]["status"], "green")
                friends = client.get("/api/friends").get_json()
                self.assertEqual(friends[0]["subgroup"], "0")
            finally:
                runtime.DB_FILE = old_db
                runtime.CUSTOM_GROUPS_FILE = old_groups
                db._db_ready = old_ready

    def test_moodle_clean_html_unescapes_entities(self):
        from moodle_pro import _clean_html
        self.assertEqual(_clean_html("На&nbsp;проверке &laquo;ЛР&raquo;"), "На проверке «ЛР»")

    def test_normalize_schedule_cache_types_fixes_swapped_type_names(self):
        import json
        from blueprints import db, runtime
        with tempfile.TemporaryDirectory() as d:
            old_dir = runtime.SCHEDULES_DIR
            old_db = runtime.DB_FILE
            runtime.SCHEDULES_DIR = d
            runtime.DB_FILE = os.path.join(d, "test_norm.db")
            try:
                p = os.path.join(d, "test_group_2.json")
                with open(p, "w", encoding="utf-8") as f:
                    json.dump([
                        {"date": "2026-12-21", "type": 1, "type_name": "ПЗ", "lesson": "ОС"},
                        {"date": "2026-12-21", "type": 2, "type_name": "ЛЗ", "lesson": "БЖД"},
                        {"date": "2026-12-21", "type": 0, "type_name": "Лекция", "lesson": "Физика"},
                    ], f, ensure_ascii=False)
                fixed = db._normalize_schedule_cache_types()
                self.assertEqual(fixed, 1)
                with open(p, "r", encoding="utf-8") as f:
                    out = json.load(f)
                self.assertEqual([x["type_name"] for x in out], ["ЛЗ", "ПЗ", "Лекция"])
            finally:
                runtime.SCHEDULES_DIR = old_dir
                runtime.DB_FILE = old_db

    def test_teacher_parser_summary_parenthetical_and_group_patterns(self):
        from teacher_parser import _parse_summary
        lesson, type_name, groups = _parse_summary(
            "Иностранный язык (английский)",
            "Для потока ИИ/б-25-10-о и 121/a-25-1",
        )
        self.assertEqual(lesson, "Иностранный язык (английский)")
        self.assertEqual(type_name, "")
        self.assertIn("ИИ/б-25-10-о", groups)
        self.assertIn("121/a-25-1", groups)

    def test_weather_prefers_cloud_when_no_precipitation(self):
        from blueprints.api_weather import _parse_page
        html = '''
        <table id="forecastTable">
          <tr><td>Сегодня</td></tr>
          <tr><td>Время</td><td>12:00</td></tr>
          <tr><td>Облачность</td><td><div class="cn5" onmouseover="tooltip(this, 'Пасмурно')"></div></td></tr>
          <tr><td>Осадки</td><td><div class="pr0" onmouseover="tooltip(this, 'Явления погоды отсутствуют')"></div></td></tr>
          <tr><td>Темп</td><td><div class="t_0">10</div></td></tr>
          <tr><td>Ощущ</td><td><div class="t_0">9</div></td></tr>
          <tr><td>Давл</td><td>760</td></tr>
          <tr><td>Ветер</td><td><div class="wv_0">3</div></td></tr>
        </table>'''
        days = _parse_page(html)
        self.assertEqual(days[0]["condition"], "Пасмурно")

    def test_ics_pads_single_digit_hour_and_separates_subgroups(self):
        from blueprints.api_schedule import _generate_ics
        ics = _generate_ics([
            {"date": "2026-09-01", "n": 1, "time_range": "8:30 - 10:00", "lesson": "Физика", "type_name": "ЛЗ", "subgroup": "1", "location": "А-1"},
            {"date": "2026-09-01", "n": 1, "time_range": "8:30 - 10:00", "lesson": "Физика", "type_name": "ЛЗ", "subgroup": "2", "location": "А-2"},
        ], "ПИН/б-24-1-о")
        self.assertIn("DTSTART:20260901T083000", ics)
        uids = [line for line in ics.splitlines() if line.startswith("UID:")]
        self.assertEqual(len(set(uids)), 2)


class AppLockAndAttendanceLinkTests(unittest.TestCase):
    def _token_headers(self):
        import app as main_app
        token = main_app.app.config.get("APP_TOKEN")
        return {"X-App-Token": token} if token else {}

    def test_app_lock_scrypt_enforcement_and_lifecycle(self):
        import sqlite3
        import app as main_app
        from blueprints import app_lock, db, runtime

        with tempfile.TemporaryDirectory() as tmp:
            old_db = runtime.DB_FILE
            old_ready = db._db_ready
            old_prompted = app_lock._prompted_this_run
            old_sessions = dict(app_lock._unlocked_sessions)
            try:
                runtime.DB_FILE = os.path.join(tmp, "ezh.db")
                db._db_ready = False
                app_lock._unlocked_sessions.clear()
                app_lock.mark_prompted_this_run(False)
                db.ensure_db_initialized()

                headers = self._token_headers()
                client = main_app.app.test_client()

                # Начальное состояние: пароль не задан
                st = client.get("/api/lock/status", headers=headers).get_json()
                self.assertFalse(st["enabled"])
                self.assertFalse(st["locked"])
                self.assertFalse(st["never_ask"])

                # Короткий пароль отклоняется
                bad = client.post("/api/lock/setup", json={"password": "123"}, headers=headers)
                self.assertEqual(bad.status_code, 400)

                # Установка пароля: scrypt + .lock_key в tmp, открытый текст не хранится
                setup = client.post("/api/lock/setup", json={"password": "MySecret#1"}, headers=headers)
                self.assertEqual(setup.status_code, 200)
                set_cookie = setup.headers.get("Set-Cookie", "")
                self.assertIn("HttpOnly", set_cookie)
                self.assertIn("SameSite=Strict", set_cookie)
                self.assertTrue(os.path.exists(os.path.join(tmp, ".lock_key")))

                with sqlite3.connect(runtime.DB_FILE) as conn:
                    rows = dict(conn.execute("SELECT key, value FROM _meta").fetchall())
                conn.close()
                self.assertIn("app_lock_v1", rows)
                self.assertNotIn("MySecret#1", rows["app_lock_v1"])
                record = json.loads(rows["app_lock_v1"])
                self.assertEqual(record["alg"], "scrypt")

                # Бэкап не должен содержать хеш или секреты блокировки
                backup_resp = client.get("/api/backup", headers=headers)
                self.assertEqual(backup_resp.status_code, 200)
                self.assertNotIn("app_lock_v1", json.dumps(backup_resp.get_json()))

                # Новый клиент без cookie — всё защищено (423 Locked)
                locked_client = main_app.app.test_client()
                self.assertEqual(locked_client.get("/api/tasks", headers=headers).status_code, 423)
                self.assertEqual(locked_client.get("/api/moodle/stats", headers=headers).status_code, 423)
                self.assertEqual(locked_client.get("/api/backup", headers=headers).status_code, 423)
                page_html = locked_client.get("/").get_data(as_text=True)
                self.assertIn('id="appLockOverlay"', page_html)

                # 5 неверных попыток -> 429 cooldown
                for i in range(5):
                    resp = locked_client.post(
                        "/api/lock/unlock",
                        json={"password": f"wrong-{i}"},
                        headers=headers,
                    )
                self.assertEqual(resp.status_code, 429)
                self.assertGreater(resp.get_json()["retry_after"], 0)

                # Сброс временного кулдауна для проверки правильного пароля
                with sqlite3.connect(runtime.DB_FILE) as conn:
                    conn.execute("DELETE FROM _meta WHERE key IN ('app_lock_failures', 'app_lock_locked_until')")
                conn.close()

                ok = locked_client.post("/api/lock/unlock", json={"password": "MySecret#1"}, headers=headers)
                self.assertEqual(ok.status_code, 200)
                self.assertEqual(locked_client.get("/api/tasks", headers=headers).status_code, 200)

                # Смена пароля
                chg = locked_client.post(
                    "/api/lock/change",
                    json={"current_password": "MySecret#1", "new_password": "NewSecret#2"},
                    headers=headers,
                )
                self.assertEqual(chg.status_code, 200)

                # Блокировка вручную и повторный вход новым паролем
                self.assertEqual(locked_client.post("/api/lock/lock", json={}, headers=headers).status_code, 200)
                self.assertEqual(locked_client.get("/api/tasks", headers=headers).status_code, 423)
                self.assertEqual(
                    locked_client.post("/api/lock/unlock", json={"password": "NewSecret#2"}, headers=headers).status_code,
                    200,
                )

                # Отключение пароля
                dis = locked_client.post("/api/lock/disable", json={"current_password": "NewSecret#2"}, headers=headers)
                self.assertEqual(dis.status_code, 200)
                fresh = main_app.app.test_client()
                self.assertEqual(fresh.get("/api/tasks", headers=headers).status_code, 200)
            finally:
                app_lock._unlocked_sessions.clear()
                app_lock._unlocked_sessions.update(old_sessions)
                app_lock.mark_prompted_this_run(old_prompted)
                runtime.DB_FILE = old_db
                db._db_ready = old_ready

    def test_app_lock_dismiss_respects_never_ask_flag(self):
        import app as main_app
        from blueprints import app_lock, db, runtime

        with tempfile.TemporaryDirectory() as tmp:
            old_db = runtime.DB_FILE
            old_ready = db._db_ready
            old_prompted = app_lock._prompted_this_run
            try:
                runtime.DB_FILE = os.path.join(tmp, "ezh.db")
                db._db_ready = False
                app_lock.mark_prompted_this_run(False)
                db.ensure_db_initialized()

                headers = self._token_headers()
                client = main_app.app.test_client()

                r1 = client.post("/api/lock/dismiss", json={"never_ask": False}, headers=headers).get_json()
                self.assertFalse(r1["never_ask"])
                self.assertFalse(client.get("/api/lock/status", headers=headers).get_json()["never_ask"])

                r2 = client.post("/api/lock/dismiss", json={"never_ask": True}, headers=headers).get_json()
                self.assertTrue(r2["never_ask"])
                self.assertTrue(client.get("/api/lock/status", headers=headers).get_json()["never_ask"])
            finally:
                app_lock.mark_prompted_this_run(old_prompted)
                runtime.DB_FILE = old_db
                db._db_ready = old_ready

    def test_find_attendance_url_for_subject(self):
        from moodle_pro import find_attendance_url_for_subject
        with tempfile.TemporaryDirectory() as tmp:
            cache_path = os.path.join(tmp, "moodle_stats_cache.json")
            with open(cache_path, "w", encoding="utf-8") as f:
                json.dump({
                    "timestamp": 1234567890,
                    "data": [{
                        "id": 10,
                        "name": "Операционные системы (ЛК)",
                        "attendance": [
                            {"name": "Посещаемость", "url": "https://do.sevsu.ru/mod/attendance/view.php?id=777"}
                        ],
                    }],
                }, f, ensure_ascii=False)
            self.assertEqual(
                find_attendance_url_for_subject("Операционные системы", cache_file=cache_path),
                "https://do.sevsu.ru/mod/attendance/view.php?id=777",
            )
            self.assertEqual(
                find_attendance_url_for_subject("Неизвестный предмет", cache_file=cache_path),
                "",
            )

    def test_moodle_status_reports_offline_cache_and_random_sleep_varies(self):
        from unittest import mock
        import app as main_app
        import moodle_pro
        from blueprints import db, runtime

        sleeps = []
        with mock.patch("moodle_pro.time.sleep", side_effect=lambda s: sleeps.append(s)):
            for _ in range(5):
                moodle_pro._random_sleep(0.3, 0.8)
        self.assertEqual(len(sleeps), 5)
        self.assertTrue(all(0.3 <= s <= 0.8 for s in sleeps))
        self.assertGreater(len(set(round(s, 4) for s in sleeps)), 1)

        with tempfile.TemporaryDirectory() as tmp:
            old_db = runtime.DB_FILE
            old_ready = db._db_ready
            old_cookies = moodle_pro.COOKIES_FILE
            old_creds = moodle_pro.CREDS_FILE
            old_mem_creds = moodle_pro._mem_creds
            old_cache = moodle_pro.CACHE_FILE
            try:
                runtime.DB_FILE = os.path.join(tmp, "ezh.db")
                db._db_ready = False
                db.ensure_db_initialized()
                moodle_pro.COOKIES_FILE = os.path.join(tmp, "missing_cookies.json")
                moodle_pro.CREDS_FILE = os.path.join(tmp, "missing_creds.bin")
                moodle_pro._mem_creds = None
                moodle_pro.CACHE_FILE = os.path.join(tmp, "moodle_stats_cache.json")
                with open(moodle_pro.CACHE_FILE, "w", encoding="utf-8") as f:
                    json.dump({"timestamp": 123, "data": [{"id": 1, "name": "Course"}]}, f)
                client = main_app.app.test_client()
                resp = client.get("/api/moodle/status", headers=self._token_headers())
                self.assertEqual(resp.status_code, 200)
                st = resp.get_json()
                self.assertFalse(st["logged_in"])
                self.assertTrue(st["has_cache"])
            finally:
                moodle_pro.COOKIES_FILE = old_cookies
                moodle_pro.CREDS_FILE = old_creds
                moodle_pro._mem_creds = old_mem_creds
                moodle_pro.CACHE_FILE = old_cache
                runtime.DB_FILE = old_db
                db._db_ready = old_ready

    def test_clear_dev_logs_clears_buffer_and_files(self):
        import app as main_app
        from blueprints import api_core, db, runtime
        with tempfile.TemporaryDirectory() as tmp:
            old_data_dir = runtime.DATA_DIR
            old_db = runtime.DB_FILE
            old_ready = db._db_ready
            try:
                runtime.DATA_DIR = tmp
                runtime.DB_FILE = os.path.join(tmp, "ezh.db")
                db._db_ready = False
                db.ensure_db_initialized()
                log1 = os.path.join(tmp, "moodle_errors.log")
                log2 = os.path.join(tmp, "moodle_errors.log.1")
                with open(log1, "w", encoding="utf-8") as f:
                    f.write("[2026-12-25 12:00:00] test error\n  boom\n")
                with open(log2, "w", encoding="utf-8") as f:
                    f.write("[2026-12-24 12:00:00] older error\n")
                api_core.record_server_log("api", "server-api", "GET /api/test → HTTP 200")
                client = main_app.app.test_client()
                headers = self._token_headers()

                resp_clear = client.post("/api/dev/logs/clear", headers=headers)
                self.assertEqual(resp_clear.status_code, 200)
                cleared = resp_clear.get_json()
                self.assertTrue(cleared["ok"])
                self.assertFalse(os.path.exists(log1))
                self.assertFalse(os.path.exists(log2))

                resp_get = client.get("/api/dev/logs", headers=headers)
                self.assertEqual(resp_get.status_code, 200)
                data = resp_get.get_json()
                self.assertFalse(data["log_exists"])
                self.assertEqual(data["total_entries"], 0)
                self.assertEqual(data["total_actions"], 0)
            finally:
                runtime.DATA_DIR = old_data_dir
                runtime.DB_FILE = old_db
                db._db_ready = old_ready


if __name__ == "__main__":
    unittest.main()
