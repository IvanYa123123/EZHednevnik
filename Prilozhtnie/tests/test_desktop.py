import os
import unittest
from unittest import mock

from Prilozhtnie import desktop, server_runtime, shell_integration


class _Event:
    def __init__(self):
        self.handlers = []

    def __iadd__(self, handler):
        self.handlers.append(handler)
        return self


class _Events:
    def __init__(self):
        self.loaded = _Event()
        self.closing = _Event()


class _FakeWindow:
    def __init__(self):
        self.events = _Events()
        self.scripts = []
        self.hidden = False
        self.shown = False
        self.destroyed = False

    def evaluate_js(self, script):
        self.scripts.append(script)

    def hide(self):
        self.hidden = True

    def show(self):
        self.shown = True

    def destroy(self):
        self.destroyed = True


class _FakeWebview:
    def __init__(self, fail_start=False, raise_on_import=False):
        self.settings = {}
        self.window = _FakeWindow()
        self.start_kwargs = None
        self.fail_start = fail_start
        self.raise_on_import = raise_on_import

    def create_window(self, *args, **kwargs):
        self.window.kwargs = kwargs
        return self.window

    def start(self, **kwargs):
        self.start_kwargs = kwargs
        for handler in self.window.events.loaded.handlers:
            handler()
        if self.fail_start:
            raise RuntimeError("WebView2 unavailable")


class _FakeServer:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True


class DesktopTests(unittest.TestCase):
    def setUp(self):
        self._saved_webview = __import__("sys").modules.get("webview")
        self._saved_serve = server_runtime.serve_in_thread
        self._saved_wait = server_runtime.wait_until_ready
        self._saved_shutdown = server_runtime.shutdown_server
        self.server = _FakeServer()
        server_runtime.serve_in_thread = (
            lambda app, preferred: (self.server, 5011, object()))
        server_runtime.wait_until_ready = lambda host, port, timeout=10.0, **kwargs: True
        server_runtime.shutdown_server = self._shutdown

    def tearDown(self):
        import sys
        if self._saved_webview is None:
            sys.modules.pop("webview", None)
        else:
            sys.modules["webview"] = self._saved_webview
        server_runtime.serve_in_thread = self._saved_serve
        server_runtime.wait_until_ready = self._saved_wait
        server_runtime.shutdown_server = self._saved_shutdown

    def _shutdown(self, server):
        self.server.closed = True

    def test_window_uses_local_url_persistent_storage_and_external_links(self):
        import sys
        fake = _FakeWebview()
        sys.modules["webview"] = fake
        project_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        storage = os.path.join(project_root, "data", "webview")
        icon_path = os.path.join(project_root, "icon.ico")
        ok = desktop.run_desktop(
            object(), 5000, icon_path=icon_path,
            storage_path=storage, single_instance=False)
        self.assertTrue(ok)
        self.assertTrue(self.server.closed)
        self.assertEqual(fake.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"], True)
        self.assertEqual(fake.window.kwargs["url"], "http://127.0.0.1:5011")
        self.assertEqual(fake.window.kwargs["min_size"], (960, 640))
        self.assertEqual(fake.start_kwargs["storage_path"], storage)
        self.assertFalse(fake.start_kwargs["private_mode"])
        self.assertEqual(len(fake.window.scripts), 1)
        self.assertIn("__ezhExternalLinksInstalled", fake.window.scripts[0])
        window_api = fake.window.kwargs["js_api"]
        # pywebview walks public non-callable attributes of js_api; exposing
        # the Window there recurses through .native and freezes the UI thread.
        self.assertFalse(hasattr(window_api, "window"))
        self.assertTrue(hasattr(window_api, "_window"))
        self.assertTrue(window_api.hide_to_tray())
        self.assertTrue(fake.window.hidden)
        self.assertTrue(window_api.exit_app())
        self.assertTrue(fake.window.destroyed)

    def test_exit_app_forces_close_even_with_tray(self):
        import sys
        fake = _FakeWebview()
        sys.modules["webview"] = fake
        with mock.patch.object(desktop._TrayController, "start",
                               return_value=True), \
             mock.patch.object(desktop._TrayController, "stop"):
            ok = desktop.run_desktop(
                object(), 5000, hide_on_close=True, single_instance=False, use_child_ui=False)
        self.assertTrue(ok)
        window_api = fake.window.kwargs["js_api"]
        self.assertTrue(window_api.exit_app())
        self.assertTrue(fake.window.destroyed)
        self.assertIsNone(fake.window.events.closing.handlers[0]())

    def test_tray_mode_attaches_close_handler_and_stops_server(self):
        import sys
        fake = _FakeWebview()
        sys.modules["webview"] = fake
        with mock.patch.object(desktop._TrayController, "start",
                               return_value=True), \
             mock.patch.object(desktop._TrayController, "stop") as stop:
            ok = desktop.run_desktop(
                object(), 5000, hide_on_close=True, single_instance=False, use_child_ui=False)
        self.assertTrue(ok)
        stop.assert_called_once()
        self.assertEqual(len(fake.window.events.closing.handlers), 1)
        self.assertTrue(self.server.closed)

    def test_close_handler_hides_only_when_enabled(self):
        fake = _FakeWebview()
        fake.window.events.closing += desktop._make_close_handler(fake.window, True)
        result = fake.window.events.closing.handlers[0]()
        self.assertFalse(result)
        self.assertTrue(fake.window.hidden)

    def test_start_failure_returns_false_and_closes_server(self):
        import sys
        fake = _FakeWebview(fail_start=True)
        sys.modules["webview"] = fake
        ok = desktop.run_desktop(object(), 5000, single_instance=False)
        self.assertFalse(ok)
        self.assertTrue(self.server.closed)
        self.assertTrue(fake.window.destroyed)

    def test_missing_webview_returns_false_before_starting_server(self):
        import sys
        sys.modules["webview"] = None
        ok = desktop.run_desktop(object(), 5000, single_instance=False)
        self.assertFalse(ok)
        self.assertFalse(self.server.closed)

    def test_second_instance_returns_none_and_shows_window(self):
        import sys
        fake = _FakeWebview()
        sys.modules["webview"] = fake
        with mock.patch.object(
                desktop, "_acquire_single_instance",
                return_value=(False, None)), \
             mock.patch.object(desktop, "_show_existing_window") as show:
            ok = desktop.run_desktop(object(), 5000)
        self.assertIsNone(ok)
        show.assert_called_once()
        self.assertFalse(self.server.closed)

    def test_close_handler_with_ready_tray_hides_and_exit_allows_close(self):
        class _Tray:
            def __init__(self, ready=True):
                self.ready = ready
                self.exiting = False

            def is_ready(self):
                return self.ready

        window = _FakeWindow()
        tray = _Tray()
        handler = desktop._make_close_handler(window, True, tray)
        self.assertFalse(handler())
        self.assertTrue(window.hidden)

        tray.exiting = True
        self.assertIsNone(handler())

        tray.exiting = False
        tray.ready = False
        self.assertIsNone(handler())

    def test_tray_exit_destroys_window_and_stops_icon(self):
        class _Icon:
            stopped = False

            def stop(self):
                self.stopped = True

        window = _FakeWindow()
        tray = desktop._TrayController(window, None, window.destroy)
        tray.icon = _Icon()
        tray._exit()
        self.assertTrue(tray.exiting)
        self.assertTrue(window.destroyed)
        self.assertTrue(tray.icon.stopped)

    def test_tray_open_shows_window(self):
        window = _FakeWindow()
        tray = desktop._TrayController(window, None, window.destroy)
        tray._show()
        self.assertTrue(window.shown)

    def test_tray_controller_starts_and_stops(self):
        window = _FakeWindow()
        tray = desktop._TrayController(window, None, window.destroy)
        with mock.patch.object(desktop._TrayController, "_run",
                               lambda self: self.ready.set()):
            self.assertTrue(tray.start())
            self.assertTrue(tray.ready.wait(1))
            tray.stop()
        self.assertTrue(tray.exiting)

    def test_desktop_starts_and_stops_notification_service(self):
        import sys
        fake = _FakeWebview()
        sys.modules["webview"] = fake

        class _FakeService:
            instances = []

            def __init__(self):
                self.started = False
                self.stopped = False
                _FakeService.instances.append(self)

            def start(self):
                self.started = True

            def stop(self):
                self.stopped = True

        with mock.patch("Prilozhtnie.notification_service.NotificationService",
                        _FakeService):
            ok = desktop.run_desktop(
                object(), 5000, single_instance=False,
                start_notifications=True)
        self.assertTrue(ok)
        self.assertEqual(len(_FakeService.instances), 1)
        service = _FakeService.instances[0]
        self.assertTrue(service.started)
        self.assertTrue(service.stopped)

    def test_ensure_net_config_copies_bundled_config(self):
        import os
        import sys

        project_root = os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.abspath(__file__))))
        root = os.path.join(project_root, ".ezh-config-test")
        bundle = os.path.join(root, "bundle")
        app_dir = os.path.join(root, "app")
        os.makedirs(bundle, exist_ok=True)
        os.makedirs(app_dir, exist_ok=True)
        with open(os.path.join(bundle, "Ezh.exe.config"), "w",
                  encoding="utf-8") as f:
            f.write("<loadFromRemoteSources />")
        exe = os.path.join(app_dir, "Ezh.exe")
        open(exe, "w").close()
        with mock.patch.object(sys, "frozen", True, create=True), \
                mock.patch.object(sys, "_MEIPASS", bundle, create=True), \
                mock.patch.object(sys, "executable", exe):
            desktop._ensure_net_config()
        self.assertTrue(os.path.isfile(exe + ".config"))
        with open(exe + ".config", encoding="utf-8") as f:
            self.assertIn("loadFromRemoteSources", f.read())


class ShellIntegrationTests(unittest.TestCase):
    def test_shortcut_script_escapes_and_uses_arguments(self):
        import os
        import sys

        project_root = os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.abspath(__file__))))
        icon = os.path.join(project_root, "icon.ico")
        script = shell_integration._shortcut_script(
            "Desktop", shell_integration.SHORTCUT_NAME,
            r"C:\My App\Ezh.exe", "--desktop", r"C:\My App", icon)
        self.assertIn("'Desktop'", script)
        self.assertIn("C:\\My App\\Ezh.exe", script)
        self.assertIn("'--desktop'", script)
        self.assertIn("icon.ico,0", script)
        self.assertIn("CreateShortcut", script)

    def _workspace_dir(self):
        import os
        import shutil
        import uuid

        project_root = os.path.dirname(os.path.dirname(os.path.dirname(
            os.path.abspath(__file__))))
        path = os.path.join(project_root, ".ezh-shell-test",
                            uuid.uuid4().hex[:8])
        os.makedirs(path, exist_ok=True)
        self.addCleanup(shutil.rmtree, path, True)
        return path

    def test_register_creates_start_menu_and_prompts_desktop_once(self):
        import os
        import sys

        tmp = self._workspace_dir()
        exe = os.path.join(tmp, "Ezh.exe")
        open(exe, "w").close()
        scripts = []
        prompts = []
        with mock.patch.object(sys, "frozen", True, create=True), \
                mock.patch.object(sys, "executable", exe), \
                mock.patch.object(shell_integration, "_set_app_user_model_id"), \
                mock.patch.object(shell_integration, "_known_folder", return_value=tmp), \
                mock.patch.object(shell_integration, "_create_shortcut_com", return_value=False), \
                mock.patch.object(shell_integration, "_run_powershell") as run, \
                mock.patch.object(shell_integration, "_ask_yes_no",
                                  side_effect=lambda text: prompts.append(text) or True):
            run.side_effect = lambda script: scripts.append(script) or True
            self.assertTrue(shell_integration.register_app(
                data_dir=tmp, exe_path=exe))
            self.assertTrue(shell_integration.register_app(
                data_dir=tmp, exe_path=exe))
        self.assertEqual(len(prompts), 1)
        self.assertIn("рабочем столе", prompts[0])
        self.assertEqual(len(scripts), 4)
        self.assertTrue(any("'Programs'" in s for s in scripts))
        self.assertTrue(any("'Desktop'" in s for s in scripts))
        prefs_path = os.path.join(tmp, shell_integration.PREFS_NAME)
        with open(prefs_path, encoding="utf-8") as f:
            self.assertIn('"desktop_shortcut": true', f.read())

    def test_register_no_desktop_when_user_declines(self):
        import os
        import sys

        tmp = self._workspace_dir()
        exe = os.path.join(tmp, "Ezh.exe")
        open(exe, "w").close()
        scripts = []
        with mock.patch.object(sys, "frozen", True, create=True), \
                mock.patch.object(sys, "executable", exe), \
                mock.patch.object(shell_integration, "_set_app_user_model_id"), \
                mock.patch.object(shell_integration, "_create_shortcut_com", return_value=False), \
                mock.patch.object(shell_integration, "_run_powershell",
                                  side_effect=lambda script: scripts.append(script) or True), \
                mock.patch.object(shell_integration, "_ask_yes_no", return_value=False):
            shell_integration.register_app(data_dir=tmp, exe_path=exe)
        self.assertEqual(len(scripts), 1)
        self.assertIn("'Programs'", scripts[0])
        self.assertNotIn("'Desktop'", scripts[0])

    def test_com_shortcut_creates_lnk_with_desktop_arguments(self):
        import os

        if os.name != "nt":
            self.skipTest("Windows only")
        try:
            import win32com.client  # noqa: F401
        except Exception:
            self.skipTest("pywin32 is not installed")
        tmp = self._workspace_dir()
        exe = os.path.join(tmp, "Ezh.exe")
        open(exe, "w").close()
        link = os.path.join(tmp, "shortcut.lnk")
        self.assertTrue(shell_integration._create_shortcut_com(
            link, exe, "--desktop", tmp, None))
        self.assertTrue(os.path.isfile(link))
        self.assertGreater(os.path.getsize(link), 0)
        import pythoncom
        pythoncom.CoInitialize()
        try:
            shortcut = win32com.client.Dispatch("WScript.Shell").CreateShortcut(link)
            self.assertEqual(shortcut.Arguments, "--desktop")
            self.assertEqual(shortcut.TargetPath, exe)
        finally:
            pythoncom.CoUninitialize()

    def test_register_skips_when_not_frozen(self):
        with mock.patch.object(shell_integration, "_run_powershell") as run:
            self.assertFalse(shell_integration.register_app())
            run.assert_not_called()

    def test_register_does_not_reprompt_after_user_declines(self):
        import os
        import sys

        tmp = self._workspace_dir()
        exe = os.path.join(tmp, "Ezh.exe")
        open(exe, "w").close()
        prompts = []
        with mock.patch.object(sys, "frozen", True, create=True), \
                mock.patch.object(sys, "executable", exe), \
                mock.patch.object(shell_integration, "_set_app_user_model_id"), \
                mock.patch.object(shell_integration, "_known_folder", return_value=tmp), \
                mock.patch.object(shell_integration, "_create_shortcut_com", return_value=False), \
                mock.patch.object(shell_integration, "_run_powershell", return_value=True), \
                mock.patch.object(shell_integration, "_ask_yes_no",
                                  side_effect=lambda text: prompts.append(text) or False):
            shell_integration.register_app(data_dir=tmp, exe_path=exe)
            shell_integration.register_app(data_dir=tmp, exe_path=exe)
        self.assertEqual(len(prompts), 1)

    def test_resolve_shortcut_icon_skips_ephemeral_meipass(self):
        import os
        import sys

        tmp = self._workspace_dir()
        mei = os.path.join(tmp, "_MEI12345")
        os.makedirs(mei, exist_ok=True)
        ico = os.path.join(mei, "icon.ico")
        open(ico, "w").close()
        exe = os.path.join(tmp, "EzhPortable.exe")
        with mock.patch.object(sys, "_MEIPASS", mei, create=True):
            self.assertEqual(shell_integration._resolve_shortcut_icon(exe, ico), exe)

    def test_close_to_tray_revokes_lock_sessions_and_reloads(self):
        import os
        import tempfile
        import time
        from blueprints import app_lock, db, runtime

        with tempfile.TemporaryDirectory() as tmp:
            old_db = runtime.DB_FILE
            old_ready = db._db_ready
            old_sessions = dict(app_lock._unlocked_sessions)
            try:
                runtime.DB_FILE = os.path.join(tmp, "ezh.db")
                db._db_ready = False
                app_lock._unlocked_sessions.clear()
                db.ensure_db_initialized()
                app_lock.set_password("TrayPass1")
                token = app_lock.create_session_token()
                self.assertTrue(app_lock.is_token_valid(token))

                reloaded = []
                win = mock.Mock()
                win.load_url.side_effect = lambda u: reloaded.append(u)
                tray = mock.Mock(exiting=False)
                tray.is_ready.return_value = True
                api = desktop._WindowApi()

                handler = desktop._make_close_handler(
                    win, hide_on_close=True, tray=tray, window_api=api, app_url="http://127.0.0.1:5000"
                )
                result = handler()
                self.assertIs(result, False)
                win.hide.assert_called_once()
                self.assertFalse(app_lock.is_token_valid(token))
                for _ in range(20):
                    if reloaded:
                        break
                    time.sleep(0.02)
                self.assertEqual(reloaded, ["http://127.0.0.1:5000"])
                self.assertTrue(api._pending_lock_reload)

                # Если окно показали из трея до завершения перезагрузки — _show должен повторить load_url
                tray_ctrl = desktop._TrayController(win, None, on_exit=lambda: None, window_api=api)
                api._app_url = "http://127.0.0.1:5000"
                tray_ctrl._show()
                self.assertEqual(reloaded, ["http://127.0.0.1:5000", "http://127.0.0.1:5000"])
                win.show.assert_called_once()
            finally:
                app_lock._unlocked_sessions.clear()
                app_lock._unlocked_sessions.update(old_sessions)
                runtime.DB_FILE = old_db
                db._db_ready = old_ready

    def test_fullscreen_pref_defaults_off_and_toggles(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(desktop.read_window_prefs(tmp), {"start_fullscreen": False})
            self.assertTrue(desktop.save_window_prefs({"start_fullscreen": True}, tmp))
            self.assertEqual(desktop.read_window_prefs(tmp), {"start_fullscreen": True})

            fake_webview = mock.Mock()
            fake_webview.settings = {}
            class _Ev:
                def __iadd__(self, fn):
                    return self
            fake_win = mock.Mock()
            fake_win.events.loaded = _Ev()
            fake_webview.create_window.return_value = fake_win

            _w1, api1 = desktop._create_window(fake_webview, "http://127.0.0.1:5000", start_fullscreen=False)
            kw1 = fake_webview.create_window.call_args.kwargs
            self.assertEqual(kw1["fullscreen"], False)
            self.assertEqual(kw1["maximized"], True)
            self.assertFalse(api1.is_fullscreen())
            self.assertTrue(api1.toggle_fullscreen())
            fake_win.toggle_fullscreen.assert_called_once()
            self.assertFalse(api1.toggle_fullscreen())

            _w2, api2 = desktop._create_window(fake_webview, "http://127.0.0.1:5000", start_fullscreen=True)
            kw2 = fake_webview.create_window.call_args.kwargs
            self.assertEqual(kw2["fullscreen"], True)
            self.assertEqual(kw2["maximized"], False)
            self.assertTrue(api2.is_fullscreen())

    def test_desktop_host_unloads_ui_child_to_tray_and_respawns(self):
        import threading
        import time
        from blueprints import app_lock

        spawned = []

        class _FakeProc:
            def __init__(self, pid):
                self.pid = pid
                self._done = threading.Event()
                self._rc = None
                self.terminated = False

            def poll(self):
                return self._rc

            def wait(self, timeout=None):
                self._done.wait(timeout=timeout)
                return self._rc if self._rc is not None else 0

            def finish(self, rc=0):
                self._rc = rc
                self._done.set()

            def terminate(self):
                self.terminated = True
                self.finish(0)

            def kill(self):
                self.terminated = True
                self.finish(-9)

        def fake_popen(cmd, **kwargs):
            p = _FakeProc(1000 + len(spawned))
            spawned.append((cmd, kwargs, p))
            return p

        host = desktop._DesktopHost(
            "http://127.0.0.1:5000",
            storage_path="data/webview",
            popen_fn=fake_popen,
        )
        host.tray = mock.Mock()

        # Первый запуск спавнит UI-процесс с --ui-window и --parent-pid
        self.assertTrue(host.open_or_focus_ui())
        self.assertEqual(len(spawned), 1)
        cmd0, kw0, proc0 = spawned[0]
        self.assertIn("--ui-window", cmd0)
        self.assertIn("http://127.0.0.1:5000", cmd0)
        self.assertIn("--parent-pid", cmd0)
        self.assertNotIn("_MEIPASS2", kw0.get("env", {}))

        # Повторный вызов пока окно живо НЕ спавнит второй процесс
        with mock.patch.object(desktop, "_focus_pid_window") as focus_mock:
            self.assertTrue(host.open_or_focus_ui())
            self.assertEqual(len(spawned), 1)

        # Закрытие окна крестиком (rc=0) выгружает WebView2, сбрасывает сессию и оставляет host живым
        with mock.patch.object(app_lock, "revoke_all_sessions") as revoke_mock, \
             mock.patch.object(desktop, "_trim_working_set") as trim_mock:
            proc0.finish(0)
            for _ in range(30):
                if host._ui_proc is None:
                    break
                time.sleep(0.02)
            self.assertIsNone(host._ui_proc)
            self.assertFalse(host._exiting.is_set())
            revoke_mock.assert_called_once()
            trim_mock.assert_called_once()

        # Клик «Открыть» в трее пересоздаёт UI-процесс
        self.assertTrue(host.open_or_focus_ui())
        self.assertEqual(len(spawned), 2)
        proc1 = spawned[1][2]

        # Код UI_EXIT_QUIT (42) завершает сам host-процесс
        proc1.finish(desktop.UI_EXIT_QUIT)
        self.assertTrue(host._exiting.wait(timeout=1.5))
        host.tray.stop.assert_called_once()

    def test_child_window_api_hide_to_tray_destroys_window(self):
        api = desktop._WindowApi()
        win = mock.Mock()
        api._window = win
        api._child_mode = True
        self.assertTrue(api.hide_to_tray())
        self.assertEqual(api._exit_code, 0)
        win.destroy.assert_called_once()
        api.exit_app()
        self.assertEqual(api._exit_code, desktop.UI_EXIT_QUIT)
        self.assertEqual(win.destroy.call_count, 2)

    def test_webview2_slim_flags_merge_with_user_args(self):
        env = {}
        res = desktop._apply_webview2_slim_flags(env)
        self.assertIn("--disable-extensions", res)
        self.assertIn("--disable-background-networking", res)
        self.assertIn("--disable-features=", res)
        self.assertIn("Translate", res)

        # Существующие флаги пользователя не затираются и не дублируются
        env2 = {"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS": "--proxy-server=http://127.0.0.1:8080 --disable-features=CustomFeat,Translate"}
        res2 = desktop._apply_webview2_slim_flags(env2)
        self.assertIn("--proxy-server=http://127.0.0.1:8080", res2)
        self.assertEqual(res2.count("--disable-features="), 1)
        self.assertIn("CustomFeat", res2)
        self.assertEqual(res2.count("Translate"), 1)
        self.assertIn("OptimizationHints", res2)


if __name__ == "__main__":
    unittest.main()
