"""Окно приложения на pywebview поверх локального Flask-сервера."""
import argparse
import os
import shutil
import subprocess
import sys
import threading
import time

from . import server_runtime

APP_TITLE = "Ежедневник СевГУ"
WINDOW_WIDTH = 1280
WINDOW_HEIGHT = 820
MIN_WIDTH = 960
MIN_HEIGHT = 640
BACKGROUND_COLOR = "#f8fafc"
TRAY_NAME = "EzhDailyPlanner"
MUTEX_NAME = "Local\\EzhDailyPlanner"
SHOW_EVENT_NAME = "Local\\EzhDailyPlannerShow"
UI_EXIT_QUIT = 42
CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
ERROR_ALREADY_EXISTS = 183
SW_MAXIMIZE = 3
SW_RESTORE = 9
SW_SHOW = 5
WM_SETICON = 0x0080
ICON_SMALL = 0
ICON_BIG = 1
IMAGE_ICON = 1
LR_LOADFROMFILE = 0x0010
SM_CXICON = 11
SM_CYICON = 12
SM_CXSMICON = 49
SM_CYSMICON = 50
GCLP_HICON = -14
GCLP_HICONSM = -34

# Ссылки на другие сайты должны уходить в системный браузер, а не
# открываться внутри приложения. target="_blank" обрабатывает сам
# pywebview, этот скрипт добавляет обычные ссылки без target.
EXTERNAL_LINKS_JS = r"""
(function () {
  if (window.__ezhExternalLinksInstalled) return;
  window.__ezhExternalLinksInstalled = true;
  document.addEventListener('click', function (event) {
    var link = event.target && event.target.closest
      ? event.target.closest('a[href]')
      : null;
    if (!link) return;
    var href = link.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#' || href.indexOf('javascript:') === 0) return;
    var url;
    try {
      url = new URL(link.href, window.location.href);
    } catch (err) {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    if (url.origin === window.location.origin) return;
    event.preventDefault();
    event.stopPropagation();
    window.open(url.href, '_blank');
  }, true);
})();
"""


def _log(message):
    try:
        print(f"[desktop] {message}", flush=True)
    except Exception:
        pass


def _show_error(message):
    """Показать пользователю ошибку запуска окна."""
    if os.name != "nt":
        return
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, message, APP_TITLE, 0x10)
    except Exception:
        pass


def _acquire_single_instance():
    """Не даёт открыть второе окно приложения.

    Возвращает (можно_продолжать, handle). На не-Windows ограничение
    не применяется.
    """
    if os.name != "nt":
        return True, None
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.argtypes = [
            wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CreateMutexW.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.CreateMutexW(None, False, MUTEX_NAME)
        if not handle:
            return True, None
        if ctypes.get_last_error() == ERROR_ALREADY_EXISTS:
            kernel32.CloseHandle(handle)
            return False, None
        return True, handle
    except Exception as e:
        _log(f"не удалось проверить второй экземпляр: {e}")
        return True, None


def _release_single_instance(handle):
    if not handle or os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle(handle)
    except Exception:
        pass


def _create_show_event():
    """Создаёт именованное событие Windows для пробуждения окна из трея."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateEventW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CreateEventW.restype = wintypes.HANDLE
        return kernel32.CreateEventW(None, False, False, SHOW_EVENT_NAME) or None
    except Exception:
        return None


def _signal_show_event():
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes
        EVENT_MODIFY_STATE = 0x0002
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.OpenEventW.restype = wintypes.HANDLE
        kernel32.SetEvent.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenEventW(EVENT_MODIFY_STATE, False, SHOW_EVENT_NAME)
        if not handle:
            return False
        try:
            return bool(kernel32.SetEvent(handle))
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return False


def _trim_working_set():
    """Мягко сбрасывает неиспользуемые страницы памяти процесса в трее."""
    if os.name != "nt":
        return False
    try:
        import ctypes
        import gc
        from ctypes import wintypes
        gc.collect()
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.SetProcessWorkingSetSize.argtypes = [wintypes.HANDLE, ctypes.c_size_t, ctypes.c_size_t]
        kernel32.SetProcessWorkingSetSize.restype = wintypes.BOOL
        return bool(kernel32.SetProcessWorkingSetSize(kernel32.GetCurrentProcess(), ctypes.c_size_t(-1), ctypes.c_size_t(-1)))
    except Exception:
        return False


def _focus_pid_window(target_pid):
    """Выводит окно конкретного PID на передний план."""
    if os.name != "nt" or not target_pid:
        return False
    try:
        import ctypes
        from ctypes import wintypes
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows.argtypes = [EnumProc, wintypes.LPARAM]
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]

        found = []

        def _cb(hwnd, _lparam):
            pid = wintypes.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value == target_pid:
                length = user32.GetWindowTextLengthW(hwnd)
                if length == len(APP_TITLE):
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    if buf.value == APP_TITLE:
                        found.append(hwnd)
                        return False
            return True

        user32.EnumWindows(EnumProc(_cb), 0)
        if found:
            hwnd = found[0]
            user32.ShowWindow(hwnd, SW_RESTORE)
            user32.SetForegroundWindow(hwnd)
            return True
    except Exception:
        pass
    return False


def _show_existing_window(timeout=2.0):
    """Показывает окно уже запущенного экземпляра через событие или WinAPI."""
    if _signal_show_event():
        return True
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        user32.EnumWindows.argtypes = [ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM), wintypes.LPARAM]
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def _is_ezh_pid(pid):
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return False
            try:
                size = wintypes.DWORD(520)
                buf = ctypes.create_unicode_buffer(520)
                if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
                    return False
                exe_name = os.path.basename(buf.value).lower()
                return exe_name in ("ezh.exe", "ezhportable.exe", "python.exe", "pythonw.exe")
            finally:
                kernel32.CloseHandle(handle)

        deadline = time.monotonic() + timeout
        while True:
            found = []

            def _cb(hwnd, _lparam):
                length = user32.GetWindowTextLengthW(hwnd)
                if length == len(APP_TITLE):
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    if buf.value == APP_TITLE:
                        pid = wintypes.DWORD(0)
                        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                        if pid.value and pid.value != os.getpid() and _is_ezh_pid(pid.value):
                            found.append(hwnd)
                            return False
                return True

            user32.EnumWindows(EnumProc(_cb), 0)
            if found:
                hwnd = found[0]
                user32.ShowWindow(hwnd, SW_RESTORE)
                user32.SetForegroundWindow(hwnd)
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.1)
    except Exception as e:
        _log(f"не удалось показать существующее окно: {e}")
        return False


def _install_pystray_compat():
    """pystray зовёт ChangeWindowMessageFilterEx без обработки ошибки.

    В ограниченном окружении этот вызов может вернуть WinError 5, хотя сам
    трей работает. Настройка нужна только для WM_TASKBARCREATED, поэтому
    ошибку безопасно игнорировать.
    """
    try:
        from pystray import _win32 as pystray_win32
        original = pystray_win32.win32.ChangeWindowMessageFilterEx
        if getattr(original, "_ezh_safe", False):
            return

        def safe_change(*args, **kwargs):
            try:
                return original(*args, **kwargs)
            except OSError:
                return 1

        safe_change._ezh_safe = True
        pystray_win32.win32.ChangeWindowMessageFilterEx = safe_change
    except Exception:
        pass


def _ensure_net_config():
    """Кладёт Ezh.exe.config рядом с EXE для pythonnet.

    В .NET Framework сборка Python.Runtime.dll в frozen-режиме может
    считаться полученной из внешнего источника. Конфигурация
    loadFromRemoteSources разрешает её загрузку. Файл кладётся из
    ресурсов сборки, поэтому portable EXE остаётся одним файлом.
    """
    if not getattr(sys, "frozen", False):
        return
    target = sys.executable + ".config"
    try:
        with open(target, "rb") as f:
            if b"loadFromRemoteSources" in f.read():
                return
    except OSError:
        pass
    sources = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        sources.append(os.path.join(meipass, "Ezh.exe.config"))
    sources.append(os.path.join(os.path.dirname(sys.executable), "Ezh.exe.config"))
    for source in sources:
        if not os.path.isfile(source) or os.path.abspath(source) == os.path.abspath(target):
            continue
        try:
            shutil.copyfile(source, target)
            return
        except OSError:
            continue


class _TrayController:
    """Иконка pystray, показывающая и закрывающая окно приложения."""

    def __init__(self, window, icon_path, on_exit, window_api=None, on_show=None):
        self.window = window
        self.icon_path = icon_path
        self.on_exit = on_exit
        self.window_api = window_api
        self.on_show = on_show
        self.icon = None
        self.thread = None
        self.ready = threading.Event()
        self._exiting = threading.Event()

    @property
    def exiting(self):
        return self._exiting.is_set()

    @exiting.setter
    def exiting(self, value):
        if value:
            self._exiting.set()
        else:
            self._exiting.clear()

    def _load_image(self):
        from PIL import Image
        resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS")
        if self.icon_path and os.path.exists(self.icon_path):
            with Image.open(self.icon_path) as raw_img:
                return raw_img.convert("RGBA").resize((32, 32), resample)
        return Image.new("RGBA", (64, 64), (34, 197, 94, 255)).resize((32, 32), resample)

    def start(self):
        try:
            import pystray
            _install_pystray_compat()
            icon = pystray.Icon(
                TRAY_NAME,
                self._load_image(),
                APP_TITLE,
                pystray.Menu(
                    pystray.MenuItem("Открыть", self._show, default=True),
                    pystray.MenuItem("Выйти", self._exit),
                ),
            )
            self.icon = icon
            self.thread = threading.Thread(
                target=self._run, name="ezh-tray", daemon=True)
            self.thread.start()
            return True
        except Exception as e:
            _log(f"трей недоступен: {e}")
            return False

    def _run(self):
        try:
            self.icon.run(setup=self._setup)
        except Exception as e:
            _log(f"ошибка иконки в трее: {e}")

    def _setup(self, icon):
        icon.visible = True
        self.ready.set()

    def _show(self, icon=None, item=None):
        if self.on_show is not None:
            try:
                self.on_show()
            except Exception as e:
                _log(f"не удалось открыть окно из трея: {e}")
            return
        api = self.window_api
        if api is not None and getattr(api, "_pending_lock_reload", False):
            target_url = getattr(api, "_app_url", "") or ""
            try:
                if target_url and hasattr(self.window, "load_url"):
                    self.window.load_url(target_url)
                else:
                    self.window.evaluate_js("location.reload()")
            except Exception as e:
                _log(f"не удалось обновить окно перед показом из трея: {e}")
        try:
            self.window.show()
        except Exception as e:
            _log(f"не удалось показать окно из трея: {e}")

    def _exit(self, icon=None, item=None):
        if self._exiting.is_set():
            return
        self._exiting.set()
        try:
            if icon is not None:
                icon.stop()
            elif self.icon is not None:
                self.icon.stop()
        except Exception:
            pass
        # На фоновом потоке ezh-tray вызываем window.destroy() асинхронно, чтобы
        # ezh-tray не блокировался в Invoke навстречу tray.stop().join().
        if self.thread is not None and threading.current_thread() is self.thread:
            def _destroy_async():
                try:
                    self.on_exit()
                except Exception as e:
                    _log(f"не удалось закрыть окно из трея: {e}")

            threading.Thread(
                target=_destroy_async, name="ezh-tray-exit", daemon=True
            ).start()
        else:
            try:
                self.on_exit()
            except Exception as e:
                _log(f"не удалось закрыть окно из трея: {e}")

    def is_ready(self):
        return self.ready.is_set()

    def stop(self):
        self._exiting.set()
        try:
            if self.icon is not None:
                self.icon.stop()
        except Exception:
            pass
        if (
            self.thread is not None
            and self.thread.is_alive()
            and threading.current_thread() is not self.thread
        ):
            self.thread.join(timeout=2.0)


WINDOW_PREFS_FILENAME = "window_prefs.json"


def _window_prefs_path(data_dir=None):
    base = data_dir
    if not base:
        try:
            from blueprints import runtime
            base = runtime.GLOBAL_DATA_DIR or runtime.DATA_DIR
        except Exception:
            base = None
    if not base:
        return ""
    return os.path.join(base, WINDOW_PREFS_FILENAME)


def read_window_prefs(data_dir=None):
    path = _window_prefs_path(data_dir)
    if path and os.path.isfile(path):
        try:
            import json
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return {"start_fullscreen": bool(data.get("start_fullscreen", False))}
        except Exception:
            pass
    return {"start_fullscreen": False}


def save_window_prefs(prefs, data_dir=None):
    path = _window_prefs_path(data_dir)
    if not path:
        return False
    import json
    import tempfile
    clean = {"start_fullscreen": bool((prefs or {}).get("start_fullscreen", False))}
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".wprefs-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(clean, f, ensure_ascii=False)
        os.replace(tmp, path)
        return True
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False


class _WindowApi:
    """Методы, доступные странице как window.pywebview.api."""

    def __init__(self):
        # Private: pywebview recursively inspects public attributes of js_api
        # and would walk the Window object through .native (infinite recursion).
        self._window = None
        self._tray = None
        self._app_url = ""
        self._tray_unavailable = False
        self._pending_lock_reload = False
        self._fullscreen = False
        self._child_mode = False
        self._exit_code = 0
        self.force_exit = False

    def is_fullscreen(self):
        return bool(self._fullscreen)

    def pick_folder(self, initial_dir=""):
        if self._window is None:
            return ""
        try:
            import webview
            dialog_type = (
                webview.FileDialog.FOLDER
                if hasattr(webview, "FileDialog") and hasattr(webview.FileDialog, "FOLDER")
                else getattr(webview, "FOLDER_DIALOG", 20)
            )
            start = str(initial_dir or "").strip()
            if not start or not os.path.isdir(start):
                home = os.environ.get("USERPROFILE") or os.path.expanduser("~")
                dl = os.path.join(home, "Downloads")
                start = dl if os.path.isdir(dl) else home
            result = self._window.create_file_dialog(dialog_type, directory=start)
            if not result:
                return ""
            if isinstance(result, (list, tuple)):
                return str(result[0] or "")
            return str(result)
        except Exception as e:
            _log(f"не удалось открыть диалог выбора папки: {e}")
            return ""

    def toggle_fullscreen(self):
        if self._window is None:
            return False
        try:
            self._window.toggle_fullscreen()
            self._fullscreen = not self._fullscreen
            return bool(self._fullscreen)
        except Exception as e:
            _log(f"не удалось переключить полноэкранный режим: {e}")
            return bool(self._fullscreen)

    def hide_to_tray(self):
        if self._child_mode:
            self._exit_code = 0
            try:
                if self._window is not None:
                    self._window.destroy()
                    return True
            except Exception as e:
                _log(f"не удалось закрыть UI-окно в трей: {e}")
            return False
        if self._tray_unavailable:
            return False
        if self._tray is not None and not self._tray.is_ready():
            return False
        try:
            if self._window is not None:
                try:
                    self._window.evaluate_js("if (window.stopSleepMode) window.stopSleepMode();")
                except Exception:
                    pass
                self._window.hide()
                _reset_lock_on_tray_hide(self._window, self._app_url, window_api=self)
                return True
        except Exception as e:
            _log(f"не удалось свернуть окно в трей: {e}")
        return False

    def exit_app(self):
        self.force_exit = True
        self._exit_code = UI_EXIT_QUIT
        try:
            if self._window is not None:
                self._window.destroy()
                return True
        except Exception as e:
            _log(f"не удалось закрыть приложение: {e}")
        return False


def _find_own_hwnd(window=None):
    """Возвращает HWND главного окна текущего процесса на Windows."""
    if os.name != "nt":
        return 0
    if window is not None:
        try:
            native = getattr(window, "native", None)
            if native is not None and hasattr(native, "Handle"):
                hwnd = int(native.Handle.ToInt64())
                if hwnd:
                    return hwnd
        except Exception:
            pass
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
        user32.EnumWindows.argtypes = [EnumProc, wintypes.LPARAM]
        user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
        user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]

        my_pid = os.getpid()
        found = []

        def _cb(hwnd, _lparam):
            pid = wintypes.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value == my_pid:
                length = user32.GetWindowTextLengthW(hwnd)
                if length == len(APP_TITLE):
                    buf = ctypes.create_unicode_buffer(length + 1)
                    user32.GetWindowTextW(hwnd, buf, length + 1)
                    if buf.value == APP_TITLE:
                        found.append(int(hwnd))
                        return False
            return True

        user32.EnumWindows(EnumProc(_cb), 0)
        return found[0] if found else 0
    except Exception:
        return 0


_ICON_LOCK = threading.Lock()
_ICON_CACHE = {
    "path": "",
    "net_icon": None,
    "hicon_big": None,
    "hicon_small": None,
    "hwnd": 0,
}


def _dispose_window_icons_unlocked():
    """Освобождает кэшированные дескрипторы HICON и System.Drawing.Icon."""
    net_icon = _ICON_CACHE.get("net_icon")
    if net_icon is not None:
        try:
            net_icon.Dispose()
        except Exception:
            pass
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes
            user32 = ctypes.WinDLL("user32", use_last_error=True)
            user32.DestroyIcon.argtypes = [wintypes.HANDLE]
            user32.DestroyIcon.restype = wintypes.BOOL
            for key in ("hicon_big", "hicon_small"):
                h = _ICON_CACHE.get(key)
                if h:
                    try:
                        user32.DestroyIcon(h)
                    except Exception:
                        pass
        except Exception:
            pass
    _ICON_CACHE.update({
        "path": "",
        "net_icon": None,
        "hicon_big": None,
        "hicon_small": None,
        "hwnd": 0,
    })


def _dispose_window_icons():
    with _ICON_LOCK:
        _dispose_window_icons_unlocked()


def _apply_window_icon(window, icon_path):
    """Назначает иконку окна и панели задач Windows без утечки HICON/NetIcon."""
    if not icon_path or not os.path.isfile(icon_path):
        return False
    abs_icon = os.path.abspath(icon_path)
    with _ICON_LOCK:
        if _ICON_CACHE["path"] and _ICON_CACHE["path"] != abs_icon:
            _dispose_window_icons_unlocked()
        _ICON_CACHE["path"] = abs_icon

        applied = False
        try:
            native = getattr(window, "native", None) if window is not None else None
            if native is not None:
                created_icon = _ICON_CACHE["net_icon"] is None
                if created_icon:
                    from System.Drawing import Icon as NetIcon
                    _ICON_CACHE["net_icon"] = NetIcon(abs_icon)
                net_icon = _ICON_CACHE["net_icon"]

                def _set_winforms():
                    native.ShowInTaskbar = True
                    if native.Icon is not net_icon:
                        native.Icon = net_icon

                if getattr(native, "InvokeRequired", False):
                    from System import Action
                    native.Invoke(Action(_set_winforms))
                else:
                    _set_winforms()
                applied = True
        except Exception:
            pass

        if os.name != "nt":
            return applied

        try:
            import ctypes
            from ctypes import wintypes

            hwnd = _find_own_hwnd(window)
            if not hwnd:
                return applied
            if _ICON_CACHE["hwnd"] == hwnd and (_ICON_CACHE["hicon_big"] or _ICON_CACHE["hicon_small"]):
                return True

            user32 = ctypes.WinDLL("user32", use_last_error=True)
            user32.GetSystemMetrics.argtypes = [ctypes.c_int]
            user32.LoadImageW.argtypes = [
                wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT,
                ctypes.c_int, ctypes.c_int, wintypes.UINT,
            ]
            user32.LoadImageW.restype = wintypes.HANDLE
            user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            user32.SendMessageW.restype = wintypes.LPARAM

            if not _ICON_CACHE["hicon_big"]:
                big_w = max(32, user32.GetSystemMetrics(SM_CXICON))
                big_h = max(32, user32.GetSystemMetrics(SM_CYICON))
                _ICON_CACHE["hicon_big"] = user32.LoadImageW(None, abs_icon, IMAGE_ICON, big_w, big_h, LR_LOADFROMFILE)
            if not _ICON_CACHE["hicon_small"]:
                sm_w = max(16, user32.GetSystemMetrics(SM_CXSMICON))
                sm_h = max(16, user32.GetSystemMetrics(SM_CYSMICON))
                _ICON_CACHE["hicon_small"] = user32.LoadImageW(None, abs_icon, IMAGE_ICON, sm_w, sm_h, LR_LOADFROMFILE)

            hicon_big = _ICON_CACHE["hicon_big"]
            hicon_small = _ICON_CACHE["hicon_small"]
            if hicon_big:
                user32.SendMessageW(hwnd, WM_SETICON, ICON_BIG, hicon_big)
                applied = True
            if hicon_small:
                user32.SendMessageW(hwnd, WM_SETICON, ICON_SMALL, hicon_small)
                applied = True
            if applied:
                _ICON_CACHE["hwnd"] = hwnd
        except Exception as e:
            _log(f"не удалось применить иконку окна: {e}")
        return applied


def _bring_window_to_front(window, fullscreen=False):
    """Гарантирует показ полноценного окна при запуске (даже после SW_HIDE)."""
    try:
        if window is not None:
            window.show()
    except Exception as e:
        _log(f"не удалось показать окно: {e}")

    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes

        hwnd = _find_own_hwnd(window)
        if not hwnd:
            return
        user32 = ctypes.WinDLL("user32", use_last_error=True)
        user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.IsIconic.argtypes = [wintypes.HWND]
        user32.IsIconic.restype = wintypes.BOOL
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        if not fullscreen:
            user32.ShowWindow(hwnd, SW_MAXIMIZE)
        user32.SetForegroundWindow(hwnd)
    except Exception as e:
        _log(f"не удалось вывести окно на передний план: {e}")


def _create_window(webview, url, icon_path=None, start_fullscreen=False):
    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True
    window_api = _WindowApi()
    use_fullscreen = bool(start_fullscreen)
    window = webview.create_window(
        APP_TITLE,
        url=url,
        width=WINDOW_WIDTH,
        height=WINDOW_HEIGHT,
        min_size=(MIN_WIDTH, MIN_HEIGHT),
        background_color=BACKGROUND_COLOR,
        text_select=True,
        confirm_close=False,
        hidden=False,
        maximized=not use_fullscreen,
        fullscreen=use_fullscreen,
        js_api=window_api,
    )
    window_api._window = window
    window_api._app_url = url
    window_api._fullscreen = use_fullscreen
    startup_state = {"shown": False}

    def _on_loaded():
        window_api._pending_lock_reload = False
        try:
            window.evaluate_js(EXTERNAL_LINKS_JS)
        except Exception as e:
            _log(f"не удалось установить обработчик внешних ссылок: {e}")
        _apply_window_icon(window, icon_path)
        if not startup_state["shown"]:
            startup_state["shown"] = True
            _bring_window_to_front(window, fullscreen=window_api._fullscreen)

    window.events.loaded += _on_loaded
    return window, window_api


def _reset_lock_on_tray_hide(window, app_url="", window_api=None):
    """Сбрасывает разблокированную сессию при сворачивании в трей."""
    try:
        from blueprints import app_lock
        app_lock.revoke_all_sessions()
        locked = app_lock.is_password_enabled()
        never_ask = app_lock.is_never_ask()
    except Exception as e:
        _log(f"не удалось сбросить сессию блокировки: {e}")
        return

    if window is None or (not locked and never_ask):
        return

    if window_api is not None:
        window_api._pending_lock_reload = True

    def _reload_window():
        try:
            if not locked and not never_ask:
                try:
                    window.evaluate_js(
                        "try { sessionStorage.removeItem('ezhLockPromptDismissed'); } catch (e) {}"
                    )
                except Exception:
                    pass
            if app_url and hasattr(window, "load_url"):
                try:
                    window.load_url(app_url)
                except Exception as load_err:
                    _log(f"load_url при скрытии в трей не сработал: {load_err}")
                    window.evaluate_js("location.reload()")
            else:
                window.evaluate_js("location.reload()")
        except Exception as e:
            _log(f"не удалось обновить окно для запроса пароля: {e}")

    threading.Thread(
        target=_reload_window, name="ezh-tray-lock", daemon=True
    ).start()


def _make_close_handler(window, hide_on_close, tray=None, window_api=None, app_url=""):
    def _on_closing():
        if window_api is not None and window_api.force_exit:
            return None
        if tray is not None and tray.exiting:
            return None
        if hide_on_close:
            if tray is not None and not tray.is_ready():
                return None
            try:
                try:
                    window.evaluate_js("if (window.stopSleepMode) window.stopSleepMode();")
                except Exception:
                    pass
                window.hide()
                target_url = app_url or (getattr(window_api, "_app_url", "") if window_api is not None else "")
                _reset_lock_on_tray_hide(window, target_url, window_api=window_api)
            except Exception as e:
                _log(f"не удалось скрыть окно: {e}")
            return False
        return None

    return _on_closing


def _build_ui_child_command(url, storage_path=None, icon_path=None, debug=False, start_fullscreen=False, parent_pid=None):
    if getattr(sys, "frozen", False):
        cmd = [sys.executable, "--ui-window"]
    else:
        cmd = [sys.executable, os.path.abspath(sys.argv[0]), "--ui-window"]
    cmd.extend(["--url", str(url)])
    if storage_path:
        cmd.extend(["--storage", str(storage_path)])
    if icon_path:
        cmd.extend(["--icon", str(icon_path)])
    if debug:
        cmd.append("--debug")
    if start_fullscreen:
        cmd.append("--fullscreen")
    if parent_pid:
        cmd.extend(["--parent-pid", str(int(parent_pid))])
    return cmd


def _start_parent_watch(parent_pid, window):
    """Закрывает UI-окно, если родительский host-процесс завершился."""
    if os.name != "nt" or not parent_pid:
        return

    def _watch():
        try:
            import ctypes
            from ctypes import wintypes
            SYNCHRONIZE = 0x00100000
            INFINITE = 0xFFFFFFFF
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            handle = kernel32.OpenProcess(SYNCHRONIZE, False, int(parent_pid))
            if not handle:
                return
            try:
                kernel32.WaitForSingleObject(handle, INFINITE)
            finally:
                kernel32.CloseHandle(handle)
            try:
                window.destroy()
            except Exception:
                pass
        except Exception:
            pass

    threading.Thread(target=_watch, name="ezh-parent-watch", daemon=True).start()


_WEBVIEW2_SLIM_FLAGS = (
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-domain-reliability",
)
_WEBVIEW2_DISABLED_FEATURES = (
    "Translate",
    "OptimizationHints",
    "MediaRouter",
    "msSmartScreenProtection",
)


def _apply_webview2_slim_flags(env=None):
    """Добавляет лёгкие флаги Chromium/WebView2, сохраняя пользовательские аргументы."""
    target = os.environ if env is None else env
    raw = str(target.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") or "").strip()
    tokens = raw.split() if raw else []
    existing_lower = {t.lower() for t in tokens}

    for flag in _WEBVIEW2_SLIM_FLAGS:
        if flag.lower() not in existing_lower:
            tokens.append(flag)
            existing_lower.add(flag.lower())

    feat_idx = next((i for i, t in enumerate(tokens) if t.startswith("--disable-features=")), None)
    if feat_idx is None:
        tokens.append("--disable-features=" + ",".join(_WEBVIEW2_DISABLED_FEATURES))
    else:
        cur_raw = tokens[feat_idx].split("=", 1)[1]
        cur_list = [f.strip() for f in cur_raw.split(",") if f.strip()]
        cur_lower = {f.lower() for f in cur_list}
        for feat in _WEBVIEW2_DISABLED_FEATURES:
            if feat.lower() not in cur_lower:
                cur_list.append(feat)
                cur_lower.add(feat.lower())
        tokens[feat_idx] = "--disable-features=" + ",".join(cur_list)

    merged = " ".join(tokens)
    target["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = merged
    return merged


def run_ui_child_from_argv(argv):
    """Точка входа дочернего процесса WebView2 (без Flask/Waitress/БД/уведомлений)."""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--ui-window", action="store_true")
    parser.add_argument("--url", required=True)
    parser.add_argument("--storage", default=None)
    parser.add_argument("--icon", default=None)
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--debug", action="store_true")
    parser.add_argument("--fullscreen", action="store_true")
    args, _unknown = parser.parse_known_args(argv)

    _ensure_net_config()
    _apply_webview2_slim_flags()
    try:
        import webview
    except ImportError as e:
        _show_error(f"pywebview недоступен: {e}\nПереустановите приложение.")
        return 1

    try:
        window, window_api = _create_window(
            webview,
            args.url,
            icon_path=args.icon or None,
            start_fullscreen=bool(args.fullscreen),
        )
    except Exception as e:
        _show_error(
            f"Не удалось создать окно: {e}\n\n"
            "Установите Microsoft Edge WebView2 Runtime и запустите приложение снова."
        )
        return 1

    window_api._child_mode = True
    window_api._exit_code = 0

    def _on_webview_started():
        for _ in range(20):
            if _apply_window_icon(window, args.icon or None):
                break
            time.sleep(0.1)
        _bring_window_to_front(window, fullscreen=window_api._fullscreen)

    if args.parent_pid:
        _start_parent_watch(args.parent_pid, window)

    try:
        webview.start(
            func=_on_webview_started,
            debug=bool(args.debug),
            icon=args.icon or None,
            private_mode=False,
            storage_path=args.storage or None,
        )
    except Exception as e:
        _log(f"ошибка UI-окна: {e}")
        return 1
    return int(window_api._exit_code or 0)


class _DesktopHost:
    """Лёгкий host-процесс в трее: сервер + уведомления + спавн/выгрузка UI-окна."""

    def __init__(self, url, storage_path=None, icon_path=None, debug=False, data_dir=None, popen_fn=None):
        self.url = url
        self.storage_path = storage_path
        self.icon_path = icon_path
        self.debug = debug
        self.data_dir = data_dir
        self._popen_fn = popen_fn or subprocess.Popen
        self._lock = threading.Lock()
        self._ui_proc = None
        self._exiting = threading.Event()
        self.tray = None

    def _is_ui_running(self):
        proc = self._ui_proc
        return proc is not None and proc.poll() is None

    def open_or_focus_ui(self):
        with self._lock:
            if self._exiting.is_set():
                return False
            if self._is_ui_running():
                pid = self._ui_proc.pid
                threading.Thread(target=_focus_pid_window, args=(pid,), daemon=True).start()
                return True
            start_fullscreen = bool(read_window_prefs(self.data_dir).get("start_fullscreen", False))
            cmd = _build_ui_child_command(
                self.url,
                storage_path=self.storage_path,
                icon_path=self.icon_path,
                debug=self.debug,
                start_fullscreen=start_fullscreen,
                parent_pid=os.getpid(),
            )
            kwargs = {}
            child_env = os.environ.copy()
            child_env.pop("_MEIPASS2", None)
            if getattr(sys, "frozen", False):
                child_env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
            kwargs["env"] = child_env
            if os.name == "nt" and not getattr(sys, "frozen", False):
                kwargs["creationflags"] = CREATE_NO_WINDOW
            try:
                proc = self._popen_fn(cmd, **kwargs)
            except Exception as e:
                _log(f"не удалось запустить UI-окно: {e}")
                return False
            self._ui_proc = proc
        threading.Thread(target=self._watch_ui_proc, args=(proc,), name="ezh-ui-watch", daemon=True).start()
        return True

    def _watch_ui_proc(self, proc):
        try:
            rc = proc.wait()
        except Exception:
            rc = 0
        with self._lock:
            if self._ui_proc is proc:
                self._ui_proc = None
        if self._exiting.is_set():
            return
        if rc == UI_EXIT_QUIT:
            self.request_exit()
            return
        # Окно закрыто крестиком: WebView2 полностью выгружен из памяти.
        try:
            from blueprints import app_lock
            app_lock.revoke_all_sessions()
        except Exception as e:
            _log(f"не удалось сбросить сессию блокировки при выходе в трей: {e}")
        _trim_working_set()

    def request_exit(self):
        if self._exiting.is_set():
            return
        self._exiting.set()
        with self._lock:
            proc = self._ui_proc
            self._ui_proc = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
        if self.tray is not None:
            try:
                self.tray.stop()
            except Exception:
                pass


def _start_show_event_watcher(event_handle, on_show, stop_event):
    if os.name != "nt" or not event_handle:
        return

    def _watch():
        try:
            import ctypes
            from ctypes import wintypes
            WAIT_OBJECT_0 = 0
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            try:
                while not stop_event.is_set():
                    res = kernel32.WaitForSingleObject(event_handle, 300)
                    if res == WAIT_OBJECT_0 and not stop_event.is_set():
                        on_show()
            finally:
                kernel32.CloseHandle(event_handle)
        except Exception:
            pass

    threading.Thread(target=_watch, name="ezh-show-watch", daemon=True).start()


def run_desktop(app, port, icon_path=None, storage_path=None,
                hide_on_close=False, debug=False, show_errors=False,
                single_instance=True, start_notifications=False,
                use_child_ui=True):
    """Запускает локальный сервер, окно pywebview и трей.

    В режиме hide_on_close + use_child_ui окно WebView2 живёт в отдельном
    лёгком процессе: при закрытии крестиком он полностью выгружается из памяти,
    а в трее остаётся только Python-процесс с уведомлениями и сервером.
    """
    _ensure_net_config()

    def _fail(message, hint=""):
        _log(message)
        if show_errors:
            text = "Не удалось запустить приложение.\n\n" + message
            if hint:
                text += "\n\n" + hint
            _show_error(text)
        return False

    # В host-режиме проверяем наличие webview без загрузки pythonnet/CLR в память трея.
    if hide_on_close and use_child_ui:
        if sys.modules.get("webview") is None:
            import importlib.util
            try:
                spec = importlib.util.find_spec("webview")
            except (ImportError, ValueError):
                spec = None
            if spec is None:
                return _fail("pywebview недоступен", "Переустановите приложение.")
        webview = None
    else:
        _apply_webview2_slim_flags()
        try:
            import webview
        except ImportError as e:
            return _fail(f"pywebview недоступен: {e}", "Переустановите приложение.")

    instance_handle = None
    if single_instance:
        acquired, instance_handle = _acquire_single_instance()
        if not acquired:
            _show_existing_window()
            return None

    try:
        try:
            server, actual_port, _thread = server_runtime.serve_in_thread(app, port)
        except ImportError as e:
            return _fail(f"waitress недоступен: {e}", "Переустановите приложение.")
        except OSError as e:
            return _fail(
                f"не удалось запустить сервер: {e}",
                "Возможно, порт 5000–5019 уже занят. Закройте другой экземпляр и повторите запуск.",
            )

        if not server_runtime.wait_until_ready("127.0.0.1", actual_port, timeout=10.0, thread=_thread):
            server_runtime.shutdown_server(server)
            return _fail(
                f"сервер не ответил на порту {actual_port}",
                "Попробуйте перезапустить приложение.",
            )

        url = f"http://127.0.0.1:{actual_port}"
        data_dir = os.path.dirname(storage_path) if storage_path else None
        if os.name == "nt":
            try:
                from . import shell_integration
                shell_integration.register_app(
                    data_dir=data_dir,
                    exe_path=sys.executable,
                    icon_path=icon_path,
                    background=True,
                )
            except Exception as e:
                _log(f"регистрация приложения в Windows не выполнена: {e}")

        # === Режим выгрузки WebView2 в трее (отдельный лёгкий UI-процесс) ===
        if hide_on_close and use_child_ui:
            host = _DesktopHost(
                url,
                storage_path=storage_path,
                icon_path=icon_path,
                debug=debug,
                data_dir=data_dir,
            )
            tray = _TrayController(
                None,
                icon_path,
                on_exit=host.request_exit,
                on_show=host.open_or_focus_ui,
            )
            if tray.start():
                host.tray = tray
                notification_service = None
                updater_module = None
                show_event = _create_show_event()
                try:
                    try:
                        from . import updater as _updater
                        updater_module = _updater
                        updater_module.set_exit_callback(host.request_exit)
                        updater_module.start_background_checker()
                    except Exception as e:
                        _log(f"модуль обновлений недоступен: {e}")
                        updater_module = None

                    if start_notifications:
                        try:
                            from .notification_service import NotificationService
                            notification_service = NotificationService()
                            notification_service.start()
                        except Exception as e:
                            _log(f"уведомления недоступны: {e}")
                            notification_service = None

                    _start_show_event_watcher(show_event, host.open_or_focus_ui, host._exiting)
                    if not host.open_or_focus_ui():
                        return _fail(
                            "не удалось запустить процесс окна",
                            "Установите Microsoft Edge WebView2 Runtime и запустите приложение снова.",
                        )
                    host._exiting.wait()
                    return True
                finally:
                    host.request_exit()
                    try:
                        import moodle_pro as _moodle_pro
                        _moodle_pro.stop_auto_attendance_worker()
                    except Exception:
                        pass
                    if updater_module is not None:
                        try:
                            updater_module.stop_background_checker()
                        except Exception:
                            pass
                    if notification_service is not None:
                        notification_service.stop()
                    tray.stop()
                    _dispose_window_icons()
                    server_runtime.shutdown_server(server)
            else:
                _log("трей недоступен — откат в однопроцессный режим окна")
                _apply_webview2_slim_flags()
                try:
                    import webview
                except ImportError as e:
                    return _fail(f"pywebview недоступен: {e}", "Переустановите приложение.")

        start_fullscreen = bool(read_window_prefs(data_dir).get("start_fullscreen", False))
        try:
            window, window_api = _create_window(
                webview, url, icon_path=icon_path, start_fullscreen=start_fullscreen)
        except Exception as e:
            server_runtime.shutdown_server(server)
            return _fail(
                f"не удалось создать окно: {e}",
                "Установите Microsoft Edge WebView2 Runtime и запустите приложение снова.",
            )

        notification_service = None
        updater_module = None
        tray = None
        try:
            try:
                from . import updater as _updater
                updater_module = _updater
                updater_module.set_exit_callback(window_api.exit_app)
                updater_module.start_background_checker()
            except Exception as e:
                _log(f"модуль обновлений недоступен: {e}")
                updater_module = None

            if start_notifications:
                try:
                    from .notification_service import NotificationService
                    notification_service = NotificationService()
                    notification_service.start()
                except Exception as e:
                    _log(f"уведомления недоступны: {e}")
                    notification_service = None

            if hide_on_close:
                tray = _TrayController(
                    window, icon_path, on_exit=window.destroy, window_api=window_api)
                if tray.start():
                    window_api._tray = tray
                    window.events.closing += _make_close_handler(
                        window, True, tray, window_api, app_url=url)
                else:
                    tray = None
                    window_api._tray_unavailable = True
                    _log("трей недоступен — крестик будет закрывать приложение")

            def _on_webview_started():
                for _ in range(20):
                    if _apply_window_icon(window, icon_path):
                        break
                    time.sleep(0.1)
                _bring_window_to_front(window, fullscreen=window_api._fullscreen)

            webview.start(
                func=_on_webview_started,
                debug=debug,
                icon=icon_path,
                private_mode=False,
                storage_path=storage_path,
            )
            return True
        except Exception as e:
            try:
                window.destroy()
            except Exception:
                pass
            return _fail(
                f"не удалось открыть окно: {e}",
                "Установите Microsoft Edge WebView2 Runtime и запустите приложение снова.",
            )
        finally:
            try:
                import moodle_pro as _moodle_pro
                _moodle_pro.stop_auto_attendance_worker()
            except Exception:
                pass
            if updater_module is not None:
                try:
                    updater_module.stop_background_checker()
                except Exception:
                    pass
            if notification_service is not None:
                notification_service.stop()
            if tray is not None:
                tray.stop()
            _dispose_window_icons()
            server_runtime.shutdown_server(server)
    finally:
        _release_single_instance(instance_handle)
