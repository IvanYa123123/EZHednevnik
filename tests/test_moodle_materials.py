"""Тесты сканирования и безопасного скачивания методичек курса Moodle."""
import os
import tempfile
import unittest
from unittest import mock

from blueprints import moodle_materials as mm


class _FakeResp:
    def __init__(self, url, text="", status_code=200, headers=None, chunks=None):
        self.url = url
        self.text = text
        self.status_code = status_code
        self.headers = headers or {}
        self._chunks = chunks if chunks is not None else [text.encode("utf-8")]

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def iter_content(self, chunk_size=65536):
        yield from self._chunks


class MoodleMaterialsTests(unittest.TestCase):
    def test_sanitize_fs_name_and_reserved(self):
        self.assertEqual(mm.sanitize_fs_name('Лекция: 1/2*?.pdf  '), "Лекция_ 1_2__.pdf")
        self.assertEqual(mm.sanitize_fs_name("CON.txt"), "_CON.txt")
        self.assertEqual(mm.sanitize_fs_name("lpt1"), "_lpt1")
        self.assertEqual(mm.sanitize_fs_name("..."), "material")
        long_name = "А" * 150 + ".docx"
        cleaned = mm.sanitize_fs_name(long_name, max_len=60)
        self.assertTrue(cleaned.endswith(".docx"))
        self.assertLessEqual(len(cleaned), 60)

    def test_allowed_moodle_url(self):
        self.assertTrue(mm._is_allowed_moodle_url("https://do.sevsu.ru/mod/resource/view.php?id=10"))
        self.assertFalse(mm._is_allowed_moodle_url("http://do.sevsu.ru/mod/resource/view.php?id=10"))
        self.assertFalse(mm._is_allowed_moodle_url("https://evil.example/file.pdf"))
        self.assertFalse(mm._is_allowed_moodle_url("javascript:alert(1)"))

    def test_safe_unique_path_dedup_and_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            p1, skip1 = mm._safe_unique_path(tmp, "../../escape", "guide.pdf", expected_size=5)
            self.assertFalse(skip1)
            self.assertEqual(os.path.commonpath([os.path.abspath(tmp), p1]), os.path.abspath(tmp))
            with open(p1, "wb") as f:
                f.write(b"12345")

            p_same, skip_same = mm._safe_unique_path(tmp, "../../escape", "guide.pdf", expected_size=5)
            self.assertTrue(skip_same)
            self.assertEqual(p_same, p1)

            p_diff, skip_diff = mm._safe_unique_path(tmp, "../../escape", "guide.pdf", expected_size=9)
            self.assertFalse(skip_diff)
            self.assertNotEqual(p_diff, p1)
            self.assertIn("(2)", os.path.basename(p_diff))

    def test_extract_filename_utf8_rfc5987(self):
        r = _FakeResp(
            "https://do.sevsu.ru/pluginfile.php/1/a/b/fallback.pdf",
            headers={"Content-Disposition": "attachment; filename*=UTF-8''%D0%9C%D0%B5%D1%82%D0%BE%D0%B4%D0%B8%D1%87%D0%BA%D0%B0.pdf"},
        )
        self.assertEqual(mm._extract_filename(r), "Методичка.pdf")

        r2 = _FakeResp("https://do.sevsu.ru/pluginfile.php/1/a/b/lab_1.docx")
        self.assertEqual(mm._extract_filename(r2), "lab_1.docx")

    def test_scan_course_html_collects_resources_folders_and_teacher_assign_files_only(self):
        course_html = """
        <html><body>
          <li class="section main" data-sectionname="Тема 1. Введение">
            <a href="https://do.sevsu.ru/mod/resource/view.php?id=10">Лекция 1 <span class="accesshide">Файл</span></a>
            <a href="https://do.sevsu.ru/mod/folder/view.php?id=20">Архив методичек</a>
            <a href="https://do.sevsu.ru/mod/assign/view.php?id=30">Лабораторная работа 1</a>
            <a href="https://evil.example/mod/resource/view.php?id=99">Внешний фейк</a>
          </li>
        </body></html>
        """
        folder_html = """
        <html><body><div id="region-main">
          <a href="https://do.sevsu.ru/pluginfile.php/20/mod_folder/content/0/manual_a.pdf">manual_a.pdf</a>
        </div></body></html>
        """
        assign_html = """
        <html><body><div id="region-main">
          <div id="intro">
            <a href="https://do.sevsu.ru/pluginfile.php/30/mod_assign/introattachment/0/task1.pdf">task1.pdf</a>
          </div>
          <div class="submissionstatustable">
            <div class="fileuploadsubmission">
              <a href="https://do.sevsu.ru/pluginfile.php/30/assignsubmission_file/submission_files/1/my_answer.pdf">my_answer.pdf</a>
            </div>
          </div>
        </div></body></html>
        """

        class _FakeSession:
            def get(self, url, timeout=12):
                if "folder/view.php" in url:
                    return _FakeResp(url, folder_html)
                if "assign/view.php" in url:
                    return _FakeResp(url, assign_html)
                raise AssertionError(f"unexpected URL: {url}")

        items = mm._scan_course_html(
            course_html,
            "https://do.sevsu.ru/course/view.php?id=7",
            session=_FakeSession(),
            fetch_subpages=True,
        )
        names = [x["name"] for x in items]
        self.assertIn("Лекция 1", names)
        self.assertIn("manual_a.pdf", names)
        self.assertIn("task1.pdf", names)
        self.assertNotIn("my_answer.pdf", names)
        self.assertNotIn("Внешний фейк", names)
        kinds = {x["name"]: x["kind"] for x in items}
        self.assertEqual(kinds["Лекция 1"], "resource")
        self.assertEqual(kinds["manual_a.pdf"], "folder")
        self.assertEqual(kinds["task1.pdf"], "assign")

    def test_download_single_item_streams_and_rejects_foreign_redirect(self):
        with tempfile.TemporaryDirectory() as tmp:
            class _GoodSession:
                def get(self, url, stream=True, allow_redirects=True, timeout=None):
                    return _FakeResp(
                        "https://do.sevsu.ru/pluginfile.php/1/content/0/guide.pdf",
                        headers={"Content-Type": "application/pdf", "Content-Length": "7"},
                        chunks=[b"%PDF", b"-1\n"],
                    )

            status, written, fname = mm._download_single_item(
                _GoodSession(),
                {"name": "guide", "section": "Тема 1", "kind": "direct", "url": "https://do.sevsu.ru/pluginfile.php/1/x"},
                tmp,
                0,
            )
            self.assertEqual(status, "downloaded")
            self.assertEqual(written, 7)
            self.assertEqual(fname, "guide.pdf")

            status2, written2, _ = mm._download_single_item(
                _GoodSession(),
                {"name": "guide", "section": "Тема 1", "kind": "direct", "url": "https://do.sevsu.ru/pluginfile.php/1/x"},
                tmp,
                0,
            )
            self.assertEqual(status2, "skipped")
            self.assertEqual(written2, 0)

            class _BadRedirectSession:
                def get(self, url, stream=True, allow_redirects=True, timeout=None):
                    return _FakeResp("https://evil.example/payload.exe", headers={"Content-Type": "application/octet-stream"})

            with self.assertRaises(RuntimeError):
                mm._download_single_item(
                    _BadRedirectSession(),
                    {"name": "bad", "section": "Тема 1", "kind": "direct", "url": "https://do.sevsu.ru/pluginfile.php/1/x"},
                    tmp,
                    0,
                )

    def test_scan_uses_random_sleep_and_attendance_resolves_relative_action(self):
        import moodle_pro
        html_form = """
        <form action="attendance.php" method="post">
          <input type="hidden" name="sessid" value="123">
          <input type="hidden" name="sesskey" value="abc">
          <label><input type="radio" name="status" value="7"> Присутствовал</label>
          <button type="submit" name="submitbutton" value="1">Сохранить</button>
        </form>
        """
        parsed = moodle_pro._parse_attendance_form(
            html_form,
            base_url="https://do.sevsu.ru/mod/attendance/attendance.php?sessid=123",
        )
        self.assertEqual(parsed["action"], "https://do.sevsu.ru/mod/attendance/attendance.php")
        self.assertEqual(parsed["status_id"], "7")

        sleeps = []
        course_html = '<li class="section main" data-sectionname="T1"><a href="https://do.sevsu.ru/mod/folder/view.php?id=5">F</a></li>'
        class _FS:
            def get(self, url, timeout=12):
                return _FakeResp(url, '<div id="region-main"></div>')
        with mock.patch.object(moodle_pro, "_random_sleep", side_effect=lambda a, b: sleeps.append((a, b))):
            mm._scan_course_html(course_html, "https://do.sevsu.ru/course/view.php?id=1", session=_FS(), fetch_subpages=True)
        self.assertEqual(len(sleeps), 1)
        self.assertGreaterEqual(sleeps[0][0], 0.3)
        self.assertGreater(sleeps[0][1], sleeps[0][0])

    def test_background_auto_attendance_marks_once_and_disables_on_auth(self):
        from datetime import datetime
        import moodle_pro

        events = []
        calls = []
        now = datetime(2026, 12, 26, 8, 35)
        sched = [
            {"date": "2026-12-26", "time_range": "08:30 - 10:00", "lesson": "Личное событие", "is_event": True},
            {"date": "2026-12-26", "time_range": "08:30–10:00", "lesson": "Физика"},
        ]

        moodle_pro.set_auto_attendance_enabled(True, group="ПИН-1", subgroup="1", start_worker=False)
        try:
            st1 = moodle_pro.auto_attendance_tick(
                now=now,
                schedule_loader=lambda g, s: sched,
                marker=lambda subj: (calls.append(subj) or ({"status": "marked"}, 200)),
                notifier=lambda t, b: events.append((t, b)),
            )
            self.assertEqual(st1, "marked")
            self.assertEqual(calls, ["Физика"])
            self.assertEqual(len(events), 1)
            self.assertIn("Физика", events[0][1])

            # Повторный тик по той же паре не дублирует запрос
            st2 = moodle_pro.auto_attendance_tick(
                now=now,
                schedule_loader=lambda g, s: sched,
                marker=lambda subj: (calls.append(subj) or ({"status": "marked"}, 200)),
                notifier=lambda t, b: events.append((t, b)),
            )
            self.assertIsNone(st2)
            self.assertEqual(len(calls), 1)

            # При 401/auth фоновая автоотметка сама выключается
            moodle_pro.set_auto_attendance_enabled(True, group="ПИН-1", subgroup="1", start_worker=False)
            st3 = moodle_pro.auto_attendance_tick(
                now=now,
                schedule_loader=lambda g, s: sched,
                marker=lambda subj: ({"status": "auth"}, 401),
                notifier=lambda t, b: events.append((t, b)),
            )
            self.assertEqual(st3, "auth")
            self.assertFalse(moodle_pro.get_auto_attendance_state()["enabled"])
        finally:
            moodle_pro.set_auto_attendance_enabled(False, start_worker=False)

    def test_auto_attendance_computes_exact_sleep_until_next_pair(self):
        from datetime import datetime
        import moodle_pro

        sched = [
            {"date": "2026-12-26", "time_range": "08:30 - 10:00", "lesson": "Физика"},
            {"date": "2026-12-26", "time_range": "10:10 - 11:40", "lesson": "Математика"},
            {"date": "2026-12-26", "time_range": "11:50 - 13:20", "lesson": "Событие", "is_event": True},
        ]
        # До первой пары (08:15) -> спит 15 минут (900 сек) до 08:30
        s1, lbl1, les1 = moodle_pro._compute_next_auto_att_sleep(
            sched, datetime(2026, 12, 26, 8, 15), set(), set()
        )
        self.assertEqual(s1, 900.0)
        self.assertEqual(lbl1, "2026-12-26 08:30")
        self.assertEqual(les1, "Физика")

        # В 08:35 Физика УЖЕ отмечена -> засыпает ровно до 10:10 (95 мин = 5700 сек, ограничено max=3600)
        s2, lbl2, les2 = moodle_pro._compute_next_auto_att_sleep(
            sched, datetime(2026, 12, 26, 8, 35), {"2026-12-26|08:30|Физика"}, set()
        )
        self.assertEqual(s2, 3600.0)
        self.assertEqual(lbl2, "2026-12-26 10:10")
        self.assertEqual(les2, "Математика")

        # В 09:50 до Математики 20 мин -> спит ровно 1200 сек
        s3, lbl3, les3 = moodle_pro._compute_next_auto_att_sleep(
            sched, datetime(2026, 12, 26, 9, 50), {"2026-12-26|08:30|Физика"}, set()
        )
        self.assertEqual(s3, 1200.0)
        self.assertEqual(lbl3, "2026-12-26 10:10")
        self.assertEqual(les3, "Математика")

        # Все пары отмечены -> личное событие пропускается, засыпает до 1 часа
        s4, lbl4, _ = moodle_pro._compute_next_auto_att_sleep(
            sched, datetime(2026, 12, 26, 10, 15),
            {"2026-12-26|08:30|Физика", "2026-12-26|10:10|Математика"}, set()
        )
        self.assertEqual(s4, 3600.0)
        self.assertEqual(lbl4, "")


if __name__ == "__main__":
    unittest.main()
