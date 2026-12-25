import hashlib
import os
import sys
import tempfile
import unittest
from unittest import mock

from blueprints import runtime
from Prilozhtnie import updater


class _FakeResp:
    def __init__(self, status_code=200, json_data=None, text="", chunks=None, url="https://github.com/o/r/releases/download/v3.8.0/EzhPortable.exe", headers=None):
        self.status_code = status_code
        self._json = json_data
        self.text = text
        self._chunks = chunks or []
        self.url = url
        self.headers = headers or {}

    def json(self):
        return self._json

    def iter_content(self, chunk_size=65536):
        for c in self._chunks:
            yield c

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class UpdaterTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._old_data_dir = runtime.DATA_DIR
        self._old_base_dir = runtime.BASE_DIR
        self._old_version = runtime.APP_VERSION
        runtime.DATA_DIR = self._tmp.name
        runtime.BASE_DIR = self._tmp.name
        runtime.APP_VERSION = "3.7.0"
        with updater._lock:
            updater._state.update({
                "state": "idle",
                "latest_version": "",
                "release_url": "",
                "changelog": "",
                "asset_name": "",
                "asset_url": "",
                "asset_size": 0,
                "sha256": "",
                "downloaded_path": "",
                "downloaded_bytes": 0,
                "total_bytes": 0,
                "percent": 0,
                "checked_at": 0,
                "error": "",
            })
        updater.set_exit_callback(None)

    def tearDown(self):
        runtime.DATA_DIR = self._old_data_dir
        runtime.BASE_DIR = self._old_base_dir
        runtime.APP_VERSION = self._old_version
        self._tmp.cleanup()

    def test_validate_repo_and_version_comparison(self):
        self.assertEqual(updater.validate_repo("https://github.com/user/ezh-app.git"), "user/ezh-app")
        self.assertEqual(updater.validate_repo("user/ezh-app"), "user/ezh-app")
        self.assertEqual(updater.validate_repo(""), "")
        with self.assertRaises(ValueError):
            updater.validate_repo("https://evil.example.com/a/b")
        with self.assertRaises(ValueError):
            updater.validate_repo("../bad")

        self.assertTrue(updater.is_newer_version("v3.8.0", "3.7.0"))
        self.assertTrue(updater.is_newer_version("3.7.1", "3.7.0"))
        self.assertFalse(updater.is_newer_version("v3.7.0", "3.7.0"))
        self.assertFalse(updater.is_newer_version("3.6.9", "3.7.0"))

    def test_check_for_update_picks_portable_exe_and_digest(self):
        updater.save_config({"repo": "owner/ezh-releases", "auto_check": True})
        fake_digest = "a" * 64
        release = {
            "tag_name": "v3.8.0",
            "html_url": "https://github.com/owner/ezh-releases/releases/tag/v3.8.0",
            "body": "Исправления багов\nSHA256: " + fake_digest,
            "assets": [
                {
                    "name": "EzhPortable.exe",
                    "browser_download_url": "https://github.com/owner/ezh-releases/releases/download/v3.8.0/EzhPortable.exe",
                    "size": 12345,
                    "digest": "sha256:" + fake_digest,
                }
            ],
        }
        with mock.patch.object(updater.requests, "get", return_value=_FakeResp(200, json_data=release)):
            st = updater.check_for_update(force=True)
        self.assertTrue(st["update_available"])
        self.assertEqual(st["latest_version"], "3.8.0")
        self.assertEqual(st["asset_name"], "EzhPortable.exe")
        self.assertEqual(st["sha256"], fake_digest)
        self.assertEqual(st["state"], "available")

    def test_download_verifies_sha256_and_rejects_mismatch(self):
        payload = b"MZfake-exe-content-123456"
        good_hash = hashlib.sha256(payload).hexdigest()
        bad_hash = "0" * 64

        updater._state.update({
            "state": "available",
            "latest_version": "3.8.0",
            "asset_name": "EzhPortable.exe",
            "asset_url": "https://github.com/owner/r/releases/download/v3.8.0/EzhPortable.exe",
            "asset_size": len(payload),
            "sha256": bad_hash,
        })
        with mock.patch.object(
            updater.requests, "get",
            return_value=_FakeResp(200, chunks=[payload], headers={"Content-Length": str(len(payload))}),
        ):
            updater._download_worker(
                updater._state["asset_url"], "EzhPortable.exe", bad_hash, len(payload)
            )
        st = updater.get_status()
        self.assertEqual(st["state"], "error")
        self.assertIn("SHA-256", st["error"])

        updater._state["state"] = "available"
        updater._state["sha256"] = good_hash
        with mock.patch.object(
            updater.requests, "get",
            return_value=_FakeResp(200, chunks=[payload], headers={"Content-Length": str(len(payload))}),
        ):
            updater._download_worker(
                updater._state["asset_url"], "EzhPortable.exe", good_hash, len(payload)
            )
        st = updater.get_status()
        self.assertEqual(st["state"], "ready")
        self.assertEqual(st["percent"], 100)
        self.assertTrue(os.path.isfile(st["downloaded_path"]))

    def test_install_launches_helper_and_triggers_exit_in_frozen_mode(self):
        fake_exe = os.path.join(self._tmp.name, "EzhPortable.exe.new")
        with open(fake_exe, "wb") as f:
            f.write(b"MZ")
        updater._state.update({
            "state": "ready",
            "downloaded_path": fake_exe,
            "latest_version": "3.8.0",
        })
        exited = []
        updater.set_exit_callback(lambda: exited.append(True))

        with mock.patch.object(updater.os, "name", "nt"), \
                mock.patch.object(sys, "frozen", True, create=True), \
                mock.patch.object(updater, "_is_onefile_bootloader", return_value=True), \
                mock.patch.object(sys, "executable", os.path.join(self._tmp.name, "EzhPortable.exe")), \
                mock.patch.object(updater.subprocess, "Popen") as popen_mock, \
                mock.patch.object(updater.threading, "Timer") as timer_mock:
            payload, code = updater.install_downloaded_update()

        self.assertEqual(code, 200)
        self.assertEqual(payload["state"], "installing")
        popen_mock.assert_called_once()
        timer_mock.assert_called_once()
        script_path = os.path.join(self._tmp.name, "updates", "apply_update.ps1")
        self.assertTrue(os.path.isfile(script_path))
        with open(script_path, encoding="utf-8-sig") as f:
            content = f.read()
        self.assertIn("Move-Item", content)
        self.assertIn("Start-Process", content)

    def test_install_refuses_when_not_frozen(self):
        with mock.patch.object(sys, "frozen", False, create=True):
            payload, code = updater.install_downloaded_update()
        self.assertEqual(code, 400)
        self.assertFalse(payload["ok"])


if __name__ == "__main__":
    unittest.main()
