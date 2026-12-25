"""Tests for multi-account folder isolation, migration, switching, and deletion."""
import json
import os
import shutil
import sqlite3
import tempfile
import unittest

import app as main_app
import moodle_pro
from blueprints import accounts, db, runtime


class AccountsIsolationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ezh_acc_test_")
        self.orig = {
            "GLOBAL_DATA_DIR": runtime.GLOBAL_DATA_DIR,
            "DATA_DIR": runtime.DATA_DIR,
            "ACTIVE_ACCOUNT_ID": runtime.ACTIVE_ACCOUNT_ID,
            "DB_FILE": runtime.DB_FILE,
            "SCHEDULES_DIR": runtime.SCHEDULES_DIR,
            "CUSTOM_GROUPS_FILE": runtime.CUSTOM_GROUPS_FILE,
            "SYNC_TIMES_FILE": runtime.SYNC_TIMES_FILE,
            "db_ready": db._db_ready,
            "m_data": moodle_pro.DATA_DIR,
            "m_cookies": moodle_pro.COOKIES_FILE,
            "m_creds": moodle_pro.CREDS_FILE,
            "m_cache": moodle_pro.CACHE_FILE,
            "m_log": moodle_pro.ERROR_LOG_FILE,
        }
        self.client = main_app.app.test_client()
        token = main_app.app.config.get("APP_TOKEN")
        self.headers = {"X-App-Token": token} if token else {}

    def tearDown(self):
        db.close_all_dbs()
        runtime.GLOBAL_DATA_DIR = self.orig["GLOBAL_DATA_DIR"]
        runtime.DATA_DIR = self.orig["DATA_DIR"]
        runtime.ACTIVE_ACCOUNT_ID = self.orig["ACTIVE_ACCOUNT_ID"]
        runtime.DB_FILE = self.orig["DB_FILE"]
        runtime.SCHEDULES_DIR = self.orig["SCHEDULES_DIR"]
        runtime.CUSTOM_GROUPS_FILE = self.orig["CUSTOM_GROUPS_FILE"]
        runtime.SYNC_TIMES_FILE = self.orig["SYNC_TIMES_FILE"]
        db._db_ready = self.orig["db_ready"]
        moodle_pro.DATA_DIR = self.orig["m_data"]
        moodle_pro.COOKIES_FILE = self.orig["m_cookies"]
        moodle_pro.CREDS_FILE = self.orig["m_creds"]
        moodle_pro.CACHE_FILE = self.orig["m_cache"]
        moodle_pro.ERROR_LOG_FILE = self.orig["m_log"]
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_legacy_migration_and_full_isolation(self):
        # Legacy personal + shared files in root data dir
        legacy_db = os.path.join(self.tmp, "planner.db")
        c = sqlite3.connect(legacy_db)
        c.execute("CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'green')")
        c.execute("INSERT INTO tasks (date, text, status) VALUES ('2026-12-25', 'Legacy task', 'green')")
        c.commit()
        c.close()
        with open(os.path.join(self.tmp, "moodle_cookies.json"), "w", encoding="utf-8") as f:
            json.dump([{"name": "MoodleSession", "value": "legacy"}], f)
        with open(os.path.join(self.tmp, "teachers.json"), "w", encoding="utf-8") as f:
            json.dump([{"slug": "ivanov", "name": "Иванов Иван"}], f)

        # Initialize accounts -> migrates legacy personal files to accounts/default, keeps teachers.json global
        active_id = accounts.init_accounts(self.tmp)
        self.assertEqual(active_id, "default")
        self.assertTrue(os.path.isfile(os.path.join(self.tmp, "teachers.json")))
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "planner.db")))
        self.assertTrue(os.path.isfile(os.path.join(self.tmp, "accounts", "default", "planner.db")))
        self.assertTrue(os.path.isfile(os.path.join(self.tmp, "accounts", "default", "moodle_cookies.json")))
        self.assertEqual(
            os.path.abspath(moodle_pro.COOKIES_FILE),
            os.path.abspath(os.path.join(self.tmp, "accounts", "default", "moodle_cookies.json")),
        )

        # Ensure DB initialized on default account and verify legacy task is intact
        db.close_all_dbs()
        db._db_ready = False
        db.ensure_db_initialized()
        r = self.client.get("/api/tasks?start=2026-12-01&end=2026-12-31", headers=self.headers)
        self.assertEqual(r.status_code, 200)
        self.assertEqual([t["text"] for t in r.get_json()], ["Legacy task"])

        # Cannot delete last remaining account
        r_del_last = self.client.delete("/api/accounts/default", headers=self.headers)
        self.assertEqual(r_del_last.status_code, 400)

        # Create Teacher account and verify separate folder & empty DB
        r_new = self.client.post("/api/accounts", json={
            "role": "teacher",
            "teacher_slug": "ivanov",
            "teacher_name": "Иванов Иван Иванович",
            "current_prefs": {"ezhUserRole": "student", "savedGroup": "ИВТ/б-24-2-о", "theme": "dark"},
        }, headers=self.headers)
        self.assertEqual(r_new.status_code, 200)
        body = r_new.get_json()
        teacher_id = body["account"]["id"]
        self.assertNotEqual(teacher_id, "default")
        self.assertEqual(body["active_id"], teacher_id)
        self.assertEqual(body["account"]["role"], "teacher")
        self.assertEqual(body["prefs"]["ezhUserRole"], "teacher")
        self.assertEqual(body["prefs"]["ezhTeacherSlug"], "ivanov")
        self.assertNotIn("savedGroup", body["prefs"])
        self.assertEqual(
            os.path.abspath(moodle_pro.COOKIES_FILE),
            os.path.abspath(os.path.join(self.tmp, "accounts", teacher_id, "moodle_cookies.json")),
        )

        # Teacher DB must NOT contain student's legacy task
        r_tasks_t = self.client.get("/api/tasks?start=2026-12-01&end=2026-12-31", headers=self.headers)
        self.assertEqual(r_tasks_t.get_json(), [])

        # Add a teacher-only task
        r_add = self.client.post("/api/tasks", json={
            "date": "2026-12-25",
            "text": "Teacher note",
            "status": "orange",
        }, headers=self.headers)
        self.assertEqual(r_add.status_code, 200)

        # Switch back to default student account -> sees ONLY legacy task & saved prefs
        r_sw = self.client.post("/api/accounts/switch", json={
            "account_id": "default",
            "current_prefs": {"ezhUserRole": "teacher", "ezhTeacherSlug": "ivanov", "theme": "light"},
        }, headers=self.headers)
        self.assertEqual(r_sw.status_code, 200)
        sw = r_sw.get_json()
        self.assertEqual(sw["active_id"], "default")
        self.assertEqual(sw["prefs"]["savedGroup"], "ИВТ/б-24-2-о")
        self.assertEqual(sw["prefs"]["theme"], "dark")

        r_tasks_s = self.client.get("/api/tasks?start=2026-12-01&end=2026-12-31", headers=self.headers)
        self.assertEqual([t["text"] for t in r_tasks_s.get_json()], ["Legacy task"])

        # Switch back to teacher -> sees ONLY teacher task & teacher prefs
        r_sw2 = self.client.post("/api/accounts/switch", json={
            "account_id": teacher_id,
            "current_prefs": sw["prefs"],
        }, headers=self.headers)
        self.assertEqual(r_sw2.status_code, 200)
        sw2 = r_sw2.get_json()
        self.assertEqual(sw2["prefs"]["theme"], "light")
        r_tasks_t2 = self.client.get("/api/tasks?start=2026-12-01&end=2026-12-31", headers=self.headers)
        self.assertEqual([t["text"] for t in r_tasks_t2.get_json()], ["Teacher note"])

        # Path traversal rejected
        r_bad = self.client.post("/api/accounts/switch", json={"account_id": "../secret"}, headers=self.headers)
        self.assertEqual(r_bad.status_code, 400)

        # Deleting active teacher account switches cleanly back to default and removes teacher folder
        teacher_dir = os.path.join(self.tmp, "accounts", teacher_id)
        self.assertTrue(os.path.isdir(teacher_dir))
        r_del = self.client.delete(f"/api/accounts/{teacher_id}", headers=self.headers)
        self.assertEqual(r_del.status_code, 200)
        del_body = r_del.get_json()
        self.assertTrue(del_body["switched"])
        self.assertEqual(del_body["active_id"], "default")
        self.assertFalse(os.path.exists(teacher_dir))
        self.assertTrue(os.path.isdir(os.path.join(self.tmp, "accounts", "default")))

    def test_admin_protection_delete_and_transfer(self):
        accounts.init_accounts(self.tmp)
        db.close_all_dbs()
        db._db_ready = False
        db.ensure_db_initialized()

        # Initially first account is admin and unprotected
        st = self.client.get("/api/accounts", headers=self.headers).get_json()
        self.assertEqual(st["admin_id"], "default")
        self.assertTrue(st["needs_admin_protection"])
        self.assertFalse(st["admin_has_password"])
        self.assertFalse(st["admin_ops_password_set"])

        # Option A: set separate admin_ops password (does not lock daily entry)
        r_ops = self.client.post("/api/accounts/admin/set-password", json={
            "mode": "admin_ops",
            "password": "OpsPass#1",
        }, headers=self.headers)
        self.assertEqual(r_ops.status_code, 200)
        ops_st = r_ops.get_json()
        self.assertTrue(ops_st["admin_ops_password_set"])
        self.assertFalse(ops_st["admin_has_password"])
        self.assertFalse(ops_st["needs_admin_protection"])

        # Create second account (student) and third account (teacher)
        r_s2 = self.client.post("/api/accounts", json={
            "role": "student",
            "group": "ИВТ/б-24-3-о",
            "switch": False,
        }, headers=self.headers)
        s2_id = r_s2.get_json()["account"]["id"]
        r_t1 = self.client.post("/api/accounts", json={
            "role": "teacher",
            "teacher_slug": "petrov",
            "teacher_name": "Петров Пётр",
            "switch": False,
        }, headers=self.headers)
        t1_id = r_t1.get_json()["account"]["id"]

        # Deleting s2 without password or wrong password MUST fail while ops password is set
        self.assertEqual(
            self.client.delete(f"/api/accounts/{s2_id}", headers=self.headers).status_code,
            403,
        )
        self.assertEqual(
            self.client.delete(
                f"/api/accounts/{s2_id}",
                json={"password": "wrong"},
                headers=self.headers,
            ).status_code,
            403,
        )
        # Deleting s2 with ops password succeeds (resets failure counter)
        self.assertEqual(
            self.client.delete(
                f"/api/accounts/{s2_id}",
                json={"password": "OpsPass#1"},
                headers=self.headers,
            ).status_code,
            200,
        )

        # Verify exact cooldown rule on app_lock._record_failure (5 -> 30s, 6+ -> 60s)
        conn_check = sqlite3.connect(os.path.join(self.tmp, "accounts", "default", "planner.db"))
        conn_check.row_factory = sqlite3.Row
        conn_check.execute("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT)")
        from blueprints import app_lock
        app_lock._clear_failures(conn_check)
        cds = [app_lock._record_failure(conn_check) for _ in range(7)]
        conn_check.close()
        self.assertEqual(cds, [0, 0, 0, 0, 30, 60, 60])

        # Verify exact cooldown rule on admin failures (5 -> 30s, 6+ -> 60s)
        accounts._clear_admin_failures()
        adm_cds = [accounts._record_admin_failure() for _ in range(7)]
        self.assertEqual(adm_cds, [0, 0, 0, 0, 30, 60, 60])
        accounts._clear_admin_failures()

        # Now set password on admin account itself AND on target teacher account
        r_adm_pw = self.client.post("/api/accounts/admin/set-password", json={
            "mode": "admin_account",
            "password": "AdminPass#1",
        }, headers=self.headers)
        self.assertEqual(r_adm_pw.status_code, 200)
        app_lock.set_password_in_dir(os.path.join(self.tmp, "accounts", t1_id), "TeacherPass#1")

        # Transfer admin requires BOTH current admin password AND target account password
        self.assertEqual(self.client.post("/api/accounts/admin/transfer", json={
            "target_id": t1_id,
            "admin_password": "wrong",
            "target_password": "TeacherPass#1",
        }, headers=self.headers).status_code, 403)
        self.assertEqual(self.client.post("/api/accounts/admin/transfer", json={
            "target_id": t1_id,
            "admin_password": "AdminPass#1",
            "target_password": "wrong",
        }, headers=self.headers).status_code, 403)
        r_tr = self.client.post("/api/accounts/admin/transfer", json={
            "target_id": t1_id,
            "admin_password": "AdminPass#1",
            "target_password": "TeacherPass#1",
        }, headers=self.headers)
        self.assertEqual(r_tr.status_code, 200)
        self.assertEqual(r_tr.get_json()["admin_id"], t1_id)

        # Now default (non-admin) can be deleted using EITHER its own password OR new admin's password
        self.assertEqual(self.client.delete(
            "/api/accounts/default",
            json={"password": "wrong"},
            headers=self.headers,
        ).status_code, 403)
        # Try deleting admin account t1 using non-admin password -> MUST fail (403)
        self.assertEqual(self.client.delete(
            f"/api/accounts/{t1_id}",
            json={"password": "AdminPass#1"},
            headers=self.headers,
        ).status_code, 403)
        # Deleting non-admin default using new admin password (TeacherPass#1) succeeds!
        r_del_def = self.client.delete(
            "/api/accounts/default",
            json={"password": "TeacherPass#1"},
            headers=self.headers,
        )
        self.assertEqual(r_del_def.status_code, 200)
        self.assertEqual(r_del_def.get_json()["admin_id"], t1_id)


if __name__ == "__main__":
    unittest.main()
