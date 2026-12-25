import os
import sys
import unittest
from unittest import mock

from Prilozhtnie import autostart


class AutostartEndpointTests(unittest.TestCase):
    def setUp(self):
        from flask import Flask
        from blueprints.api_core import bp

        app = Flask(__name__)
        app.register_blueprint(bp)
        self.client = app.test_client()

    def test_get_returns_supported_and_enabled(self):
        with mock.patch.object(autostart, "is_supported", return_value=True), \
             mock.patch.object(autostart, "is_enabled", return_value=False):
            response = self.client.get("/api/autostart")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(),
                         {"supported": True, "enabled": False})

    def test_post_enables_and_reports_result(self):
        with mock.patch.object(autostart, "is_supported", return_value=True), \
             mock.patch.object(autostart, "enable", return_value=True) as enable, \
             mock.patch.object(autostart, "is_enabled", return_value=True):
            response = self.client.post("/api/autostart",
                                        json={"enabled": True})
        enable.assert_called_once()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(),
                         {"success": True, "supported": True,
                          "enabled": True})

    def test_post_rejects_non_json(self):
        response = self.client.post("/api/autostart", data="x",
                                    content_type="text/plain")
        self.assertEqual(response.status_code, 400)


class AutostartTests(unittest.TestCase):
    def test_source_command_runs_desktop_mode(self):
        project_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        app_script = os.path.join(project_root, "app.py")
        command = autostart.build_command(
            app_script=app_script,
            python_exe=r"C:\Python\python.exe",
        )
        self.assertIn(app_script, command)
        self.assertTrue(command.endswith("--desktop"))

    def test_frozen_command_runs_exe_in_desktop_mode(self):
        with mock.patch.object(sys, "frozen", True, create=True), \
             mock.patch.object(sys, "executable",
                               r"C:\Program Files\Ezh.exe"):
            command = autostart.build_command()
        self.assertEqual(command,
                         r'"C:\Program Files\Ezh.exe" --desktop')

    def test_enable_writes_command_and_reports_enabled(self):
        with mock.patch.object(autostart, "is_supported", return_value=True), \
             mock.patch.object(autostart, "_write_value") as write, \
             mock.patch.object(autostart, "_read_value",
                               return_value="command"):
            self.assertTrue(autostart.enable("command"))
            write.assert_called_once_with("command")
            self.assertTrue(autostart.is_enabled())

    def test_enable_failure_returns_false(self):
        with mock.patch.object(autostart, "is_supported", return_value=True), \
             mock.patch.object(autostart, "_write_value",
                               side_effect=OSError("denied")):
            self.assertFalse(autostart.enable("command"))

    def test_disable_removes_value(self):
        with mock.patch.object(autostart, "is_supported", return_value=True), \
             mock.patch.object(autostart, "_delete_value") as delete:
            self.assertTrue(autostart.disable())
            delete.assert_called_once()

    def test_non_windows_is_not_supported(self):
        if os.name != "nt":
            self.assertFalse(autostart.is_supported())
        else:
            self.assertTrue(autostart.is_supported())


if __name__ == "__main__":
    unittest.main()
