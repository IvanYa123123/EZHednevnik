import os
import sys

# Лёгкий дочерний режим UI-окна (только WebView2, без Flask/Waitress/БД/фоновых потоков).
# При закрытии окна крестиком этот процесс завершается и освобождает всю память WebView2,
# пока родительский процесс продолжает работать в трее (уведомления, автообновления, сервер).
if "--ui-window" in sys.argv:
    from Prilozhtnie import desktop as _ezh_desktop
    raise SystemExit(_ezh_desktop.run_ui_child_from_argv(sys.argv[1:]))

import base64
import subprocess
import tempfile
import threading
import time
from moodle_pro import moodle_bp
from blueprints.moodle_materials import materials_bp

from flask import Flask, g, request, jsonify, send_from_directory

from planner import SevSUPlanner
from teacher_planner import SevSUTeacherPlanner

from blueprints import runtime
from blueprints.extensions import limiter
from Prilozhtnie.server_runtime import (
    create_waitress_server,
    port_is_busy,
    serve_in_thread,
    shutdown_server,
    wait_until_ready,
)


# ============================================================
#  ПУТИ И РЕЖИМ ЗАПУСКА
# ============================================================

IS_EXE = getattr(sys, 'frozen', False)

if IS_EXE and hasattr(sys, '_MEIPASS'):
    BASE_DIR   = os.path.dirname(sys.executable)
    BUNDLE_DIR = sys._MEIPASS
else:
    BASE_DIR   = os.path.dirname(os.path.abspath(__file__))
    BUNDLE_DIR = BASE_DIR

_CREATE_NO_WINDOW = 0x08000000 if sys.platform == 'win32' else 0

# Все изменяемые файлы (БД, кэши, cookies, логи) живут в подпапке data,
# чтобы рядом с exe не появлялась куча технических файлов.
DATA_DIR = os.path.join(BASE_DIR, "data")

_LEGACY_DATA_ITEMS = (
    "planner.db", "planner.db-wal", "planner.db-shm",
    "custom_groups.json", ".sync_times.json",
    ".shortcut_asked", "teachers.json", "schedules", "teacher_schedules",
    "moodle_cookies.json", "moodle_stats_cache.json",
    "moodle_errors.log", "moodle_errors.log.1",
)


def _migrate_legacy_data():
    """Переносит данные старой версии из корня установки в data/."""
    os.makedirs(DATA_DIR, exist_ok=True)
    db_migrated = False
    for name in _LEGACY_DATA_ITEMS:
        if name in ("planner.db-wal", "planner.db-shm") and not db_migrated:
            continue
        src = os.path.join(BASE_DIR, name)
        dst = os.path.join(DATA_DIR, name)
        if not os.path.exists(src) or os.path.exists(dst):
            continue
        try:
            os.replace(src, dst)
            if name == "planner.db":
                db_migrated = True
        except OSError:
            try:
                import shutil
                shutil.move(src, dst)
                if name == "planner.db":
                    db_migrated = True
            except OSError as e:
                _safe_print(f"[data] не удалось перенести {name}: {e}", flush=True)


def _safe_print(*args, **kwargs):
    try:
        if sys.stdout is not None:
            print(*args, **kwargs)
    except Exception:
        pass


# ============================================================
#  RUNTIME
# ============================================================

def _read_app_version():
    # В exe VERSION лежит в бандле (_MEIPASS), а не рядом с exe.
    # Раньше читался только BASE_DIR, поэтому собранное приложение
    # всегда показывало версию «dev» и ?v=dev у всех ассетов.
    for base in (BUNDLE_DIR, BASE_DIR):
        try:
            with open(os.path.join(base, "VERSION"), "r", encoding="utf-8") as f:
                v = f.read().strip()
                if v:
                    return v
        except OSError:
            continue
    return "dev"


_migrate_legacy_data()

from blueprints import accounts as _accounts
runtime.IS_EXE         = IS_EXE
runtime.BASE_DIR       = BASE_DIR
runtime.BUNDLE_DIR     = BUNDLE_DIR
runtime.GLOBAL_DATA_DIR = DATA_DIR
runtime.GROUPS_FILE    = os.path.join(BUNDLE_DIR, "Group.txt")
runtime.TEMPLATES_DIR  = os.path.join(BUNDLE_DIR, "templates")
runtime.STATIC_DIR     = os.path.join(BUNDLE_DIR, "static")
runtime.APP_VERSION    = _read_app_version()
runtime.MIN_SYNC_INTERVAL = 6 * 3600

_accounts.init_accounts(DATA_DIR)

os.makedirs(runtime.SCHEDULES_DIR, exist_ok=True)

_safe_print(f"[version] {runtime.APP_VERSION} (BASE_DIR = {BASE_DIR}, ACCOUNT = {runtime.ACTIVE_ACCOUNT_ID})", flush=True)

runtime.planner = SevSUPlanner()
runtime.teacher_planner = SevSUTeacherPlanner(runtime.GLOBAL_DATA_DIR)

try:
    runtime.teacher_planner.start_background_refresh(interval_hours=6)
except Exception as _e:
    _safe_print(f"[teacher_bg] не удалось запустить: {_e}", flush=True)


# ============================================================
#  FLASK APP
# ============================================================

app = Flask(
    __name__,
    template_folder=runtime.TEMPLATES_DIR,
    static_folder=runtime.STATIC_DIR,
    static_url_path='/static',
)

limiter.init_app(app)


@app.route('/vendor/<path:filename>')
def vendor_assets(filename):
    """Локальные Bootstrap/Chart.js для offline-режима.

    Лежат в отдельной папке vendor (не в static), чтобы их можно было
    положить в бандл PyInstaller и обновлять независимо от static.
    """
    return send_from_directory(
        os.path.join(BUNDLE_DIR, 'vendor'), filename, max_age=31536000,
    )


# ============================================================
#  АУТЕНТИФИКАЦИЯ
# ------------------------------------------------------------
#  APP_TOKEN — опциональный общий токен (для шаринга по сети).
#  Все /api/*, включая Moodle Pro, требуют токен: клиент присылает
#  его заголовком X-Auth-Token (см. static/js/api.js). Раньше
#  /api/moodle/* был исключён, и при выставленном APP_TOKEN оценки
#  и cookies Moodle были доступны без авторизации.
# ============================================================

import secrets
APP_TOKEN = os.environ.get("APP_TOKEN", "").strip()
_AUTH_EXEMPT_PATHS = {"/", "/api/health"}
_AUTH_EXEMPT_PREFIXES = ("/static/", "/vendor/")


def _check_auth():
    if not APP_TOKEN:
        return True
    # Только заголовок: токен в query string попадает в логи, историю
    # браузера и Referer, поэтому больше не принимаем его из URL.
    token = request.headers.get("X-Auth-Token", "")
    try:
        # compare_digest для str требует ASCII; сравниваем байты,
        # чтобы кириллический/эмодзи-токен не давал 500.
        return secrets.compare_digest(
            token.encode("utf-8", "surrogatepass"),
            APP_TOKEN.encode("utf-8", "surrogatepass"),
        )
    except (AttributeError, UnicodeError):
        return False


@app.before_request
def _enforce_auth():
    if not APP_TOKEN:
        return
    path = request.path or ""
    if path in _AUTH_EXEMPT_PATHS:
        return
    for prefix in _AUTH_EXEMPT_PREFIXES:
        if path.startswith(prefix):
            return
    if not _check_auth():
        return jsonify({"error": "unauthorized"}), 401


# ============================================================
#  CSP NONCE + VERSION
# ============================================================

@app.before_request
def _generate_csp_nonce():
    if request.path.startswith('/static/') or request.path.startswith('/vendor/'):
        g.csp_nonce = ''
        return
    g.csp_nonce = secrets.token_urlsafe(16)


@app.context_processor
def _inject_csp_nonce():
    return {"csp_nonce": getattr(g, "csp_nonce", "")}


@app.context_processor
def _inject_app_version():
    locked = False
    try:
        from blueprints import app_lock
        locked = app_lock.is_request_locked()
    except Exception:
        locked = False
    return {
        "app_version": runtime.APP_VERSION,
        "desktop_mode": bool(runtime.DESKTOP_MODE),
        "app_locked": locked,
    }


# ============================================================
#  GZIP + SECURITY HEADERS
# ============================================================

import gzip

_GZIP_MIN_SIZE = 1024
_GZIP_TYPES = ('application/json', 'text/html', 'text/plain', 'text/css',
               'application/javascript', 'text/javascript', 'image/svg+xml')


@app.after_request
def _gzip_response(response):
    if (response.status_code < 200 or response.status_code >= 300
            or request.method == 'HEAD'
            or response.direct_passthrough
            or response.headers.get('Content-Encoding')):
        return response
    if 'gzip' not in request.headers.get('Accept-Encoding', ''):
        return response
    # На loopback (127.0.0.1 / ::1) данные идут по памяти — тратить CPU на gzip бессмысленно.
    if request.remote_addr in ('127.0.0.1', '::1'):
        return response

    ctype = (response.content_type or '').split(';', 1)[0].strip().lower()
    if ctype not in _GZIP_TYPES:
        return response

    data = response.get_data()
    if len(data) < _GZIP_MIN_SIZE:
        return response

    compressed = gzip.compress(data, compresslevel=1)
    if len(compressed) >= len(data):
        return response

    response.set_data(compressed)
    response.headers['Content-Encoding'] = 'gzip'
    response.headers['Content-Length'] = str(len(compressed))
    response.headers.add('Vary', 'Accept-Encoding')
    return response


@app.after_request
def _security_headers(response):
    nonce = getattr(g, "csp_nonce", "")
    script_src = "script-src 'self' https://cdn.jsdelivr.net"
    if nonce:
        script_src = f"script-src 'self' 'nonce-{nonce}' https://cdn.jsdelivr.net"

    csp_parts = [
        "default-src 'self'",
        script_src,
        "script-src-attr 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob:",
        "connect-src 'self' https://cdn.jsdelivr.net https://fonts.googleapis.com",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ]
    response.headers['Content-Security-Policy'] = "; ".join(csp_parts)
    response.headers['X-Frame-Options'] = 'DENY'
    response.headers['X-Content-Type-Options'] = 'nosniff'
    response.headers['Referrer-Policy'] = 'same-origin'
    response.headers['Permissions-Policy'] = 'geolocation=(), microphone=(), camera=()'
    response.headers.pop('Server', None)

    if request.path.startswith('/static/'):
        # no-cache вместо no-store: браузер хранит файл, но каждый раз
        # перепроверяет его по ETag/Last-Modified. Свежесть та же,
        # а при неизменённом файле сервер отдаёт 304 без тела.
        response.headers['Cache-Control'] = 'no-cache, must-revalidate, max-age=0'
    return response


# ============================================================
#  ИНИЦИАЛИЗАЦИЯ БД + МИГРАЦИЯ
# ------------------------------------------------------------
#  Единственная точка инициализации — ensure_db_initialized()
#  в blueprints/db.py (включая миграцию ПЗ↔ЛЗ до начала
#  обслуживания запросов).
#  Раньше в app.py был свой _db_init_lock/_db_ready — это давало
#  две параллельные инициализации (одна в app.py, одна в db.py),
#  и правки приходилось вносить в двух местах. Убрано.
# ============================================================

from blueprints.db import ensure_db_initialized, close_db

# Закрываем SQLite-соединение в конце каждого запроса. Без этого
# соединения жили до сборки мусора — латентная утечка fd и WAL-локов.
app.teardown_appcontext(close_db)


@app.before_request
def _csrf_origin_guard():
    if request.method in ("GET", "HEAD", "OPTIONS"):
        return
    if not (request.path or "").startswith("/api/"):
        return
    origin = request.headers.get("Origin")
    if origin:
        if origin.strip().lower() == "null":
            return jsonify({"error": "null origin blocked"}), 403
        from urllib.parse import urlsplit
        parsed = urlsplit(origin)
        origin_host = (parsed.netloc or "").lower()
        req_host = (request.host or "").lower()
        if parsed.scheme not in ("http", "https") or not origin_host or (req_host and origin_host != req_host):
            return jsonify({"error": "cross-origin request blocked"}), 403
    sec_site = (request.headers.get("Sec-Fetch-Site") or "").lower()
    if sec_site == "cross-site":
        return jsonify({"error": "cross-site request blocked"}), 403


@app.before_request
def _ensure_db_initialized():
    ensure_db_initialized()


@app.before_request
def _start_request_timer():
    path = request.path or ""
    if path.startswith("/api/") and path not in ("/api/dev/logs", "/api/dev/logs/clear"):
        g._ezh_req_start = time.monotonic()


@app.after_request
def _record_api_action_log(response):
    path = request.path or ""
    if not path.startswith("/api/") or path in ("/api/dev/logs", "/api/dev/logs/clear"):
        return response
    try:
        from blueprints.api_core import record_server_log, sanitize_log_query
        start = getattr(g, "_ezh_req_start", None)
        elapsed = f" {int((time.monotonic() - start) * 1000)}ms" if start is not None else ""
        qs = sanitize_log_query(request.query_string)
        target = f"{path}?{qs}" if qs else path
        code = int(getattr(response, "status_code", 0) or 0)
        level = "error" if code >= 500 else ("warn" if code >= 400 else "api")
        record_server_log(level, "server-api", f"{request.method} {target} → HTTP {code}{elapsed}")
    except Exception:
        pass
    return response


_LOCK_EXEMPT_PATHS = {
    "/",
    "/api/health",
    "/api/lock/status",
    "/api/lock/unlock",
    "/api/lock/setup",
    "/api/lock/dismiss",
}


@app.before_request
def _enforce_app_lock():
    path = request.path or ""
    if path in _LOCK_EXEMPT_PATHS:
        return
    for prefix in _AUTH_EXEMPT_PREFIXES:
        if path.startswith(prefix):
            return
    from blueprints import app_lock
    if app_lock.is_request_locked():
        return jsonify({
            "error": "Приложение заблокировано. Введите пароль.",
            "locked": True,
        }), 423


# ============================================================
#  BLUEPRINTS
# ============================================================

from blueprints.api_core     import bp as bp_core
from blueprints.api_people   import bp as bp_people
from blueprints.api_schedule import bp as bp_schedule
from blueprints.api_tasks    import bp as bp_tasks
from blueprints.api_labs     import bp as bp_labs
from blueprints.api_weather  import bp as bp_weather
from blueprints.api_locations import bp as bp_locations
from blueprints.api_lock     import bp as bp_lock
from blueprints.accounts     import bp as bp_accounts

app.register_blueprint(bp_core)
app.register_blueprint(bp_people)
app.register_blueprint(bp_schedule)
app.register_blueprint(bp_tasks)
app.register_blueprint(bp_labs)
app.register_blueprint(bp_weather)
app.register_blueprint(bp_locations)
app.register_blueprint(bp_lock)
app.register_blueprint(bp_accounts)

# РЕГИСТРАЦИЯ ЕЖ ПРО (MOODLE)
app.register_blueprint(moodle_bp)
app.register_blueprint(materials_bp)


# ============================================================
#  ЗАПУСК
# ============================================================

def _get_desktop_dir() -> str:
    home = os.path.expanduser('~')
    desktop = os.path.join(home, 'Desktop')
    onedrive_desktop = os.path.join(home, 'OneDrive', 'Desktop')
    if os.path.isdir(onedrive_desktop):
        return onedrive_desktop
    if not os.path.isdir(desktop):
        try:
            os.makedirs(desktop, exist_ok=True)
        except OSError:
            pass
    return desktop


def _shortcut_log(message: str) -> None:
    """Диагностика создания ярлыка: data\\shortcut.log."""
    try:
        with open(os.path.join(DATA_DIR, 'shortcut.log'), 'a', encoding='utf-8') as f:
            f.write(time.strftime('%Y-%m-%d %H:%M:%S ') + message + '\n')
    except OSError:
        pass


def _ps_quote(value: str) -> str:
    """Строковый литерал PowerShell в одинарных кавычках."""
    s = str(value)
    for ch in ("'", "\u2018", "\u2019", "\u201a", "\u201b"):
        s = s.replace(ch, ch + ch)
    return "'" + s + "'"


def _create_shortcut_com(exe_path: str, exe_dir: str, shortcut_path: str) -> bool:
    """Создаёт .lnk через IShellLink (pywin32), без запуска скриптов.

    Это самый надёжный путь: не зависит от ExecutionPolicy, антивирус
    меньше реагирует, чем на powershell -EncodedCommand.
    """
    try:
        import pythoncom
        from win32com.shell import shell
    except Exception as e:
        _shortcut_log(f"COM: pywin32 недоступен: {e}")
        return False

    pythoncom.CoInitialize()
    try:
        link = pythoncom.CoCreateInstance(
            shell.CLSID_ShellLink, None,
            pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IShellLink,
        )
        link.SetPath(exe_path)
        link.SetArguments("--desktop")
        link.SetWorkingDirectory(exe_dir)
        link.SetDescription("EZHednevnik - дневник студента СевГУ")
        link.SetIconLocation(exe_path, 0)
        link.QueryInterface(pythoncom.IID_IPersistFile).Save(shortcut_path, 0)
        ok = os.path.exists(shortcut_path) and os.path.getsize(shortcut_path) > 0
        _shortcut_log(f"COM: {'OK' if ok else 'файл не создан'} -> {shortcut_path}")
        return ok
    except Exception as e:
        _shortcut_log(f"COM: ошибка: {e}")
        return False
    finally:
        try:
            pythoncom.CoUninitialize()
        except Exception:
            pass


def _create_desktop_shortcut() -> bool:
    if sys.platform != 'win32':
        return False
    if not IS_EXE:
        _shortcut_log("пропуск: приложение запущено не из exe")
        return False

    exe_path = sys.executable
    exe_dir = os.path.dirname(exe_path)
    desktop = os.environ.get('EZH_SHORTCUT_DIR') or _get_desktop_dir()
    shortcut_path = os.path.join(desktop, 'EZHednevnik.lnk')

    if _create_shortcut_com(exe_path, exe_dir, shortcut_path):
        return True

    system_root = os.environ.get('SystemRoot', r'C:\Windows')
    powershell = os.path.join(
        system_root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if not os.path.exists(powershell):
        powershell = 'powershell'

    ps_script = (
        '$ErrorActionPreference = "Stop"; '
        '$ws = New-Object -ComObject WScript.Shell; '
        f'$s = $ws.CreateShortcut({_ps_quote(shortcut_path)}); '
        f'$s.TargetPath = {_ps_quote(exe_path)}; '
        '$s.Arguments = \'--desktop\'; '
        f'$s.WorkingDirectory = {_ps_quote(exe_dir)}; '
        f'$s.IconLocation = {_ps_quote(exe_path + ",0")}; '
        '$s.Description = "EZHednevnik - дневник студента СевГУ"; '
        '$s.Save(); '
        'exit 0'
    )

    for args in (
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
         '-WindowStyle', 'Hidden', '-Command', ps_script],
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
         '-WindowStyle', 'Hidden', '-EncodedCommand',
         base64.b64encode(ps_script.encode('utf-16-le')).decode('ascii')],
    ):
        try:
            result = subprocess.run(
                [powershell] + args,
                capture_output=True, timeout=25, text=True,
                creationflags=_CREATE_NO_WINDOW,
            )
            if result.returncode == 0 and os.path.exists(shortcut_path):
                _shortcut_log("powershell: OK")
                return True
            err = (result.stderr or '').strip()[:300]
            _shortcut_log(f"powershell rc={result.returncode}: {err}")
        except Exception as e:
            _shortcut_log(f"powershell: {e}")

    exe_path_esc = exe_path.replace('\r', '').replace('\n', '').replace('"', '""')
    exe_dir_esc = exe_dir.replace('\r', '').replace('\n', '').replace('"', '""')
    lnk_path_esc = shortcut_path.replace('\r', '').replace('\n', '').replace('"', '""')

    vbs = (
        'Set oWS = WScript.CreateObject("WScript.Shell")\n'
        f'Set oLink = oWS.CreateShortcut("{lnk_path_esc}")\n'
        f'oLink.TargetPath = "{exe_path_esc}"\n'
        'oLink.Arguments = "--desktop"\n'
        f'oLink.WorkingDirectory = "{exe_dir_esc}"\n'
        f'oLink.IconLocation = "{exe_path_esc},0"\n'
        'oLink.Description = "EZHednevnik"\n'
        'oLink.Save\n'
    )

    vbs_path = None
    try:
        with tempfile.NamedTemporaryFile(
            mode='w', suffix='.vbs', delete=False, encoding='utf-16'
        ) as f:
            f.write(vbs)
            vbs_path = f.name

        wscript = os.path.join(system_root, 'System32', 'cscript.exe')
        if not os.path.exists(wscript):
            wscript = 'cscript'
        result = subprocess.run(
            [wscript, '//Nologo', vbs_path],
            capture_output=True, timeout=15, text=True,
            creationflags=_CREATE_NO_WINDOW,
        )
        if result.returncode == 0 and os.path.exists(shortcut_path):
            _shortcut_log("vbscript: OK")
            return True
        err = (result.stderr or '').strip()[:300]
        _shortcut_log(f"vbscript rc={result.returncode}: {err}")
    except Exception as e:
        _shortcut_log(f"vbscript: {e}")
    finally:
        if vbs_path:
            try:
                os.unlink(vbs_path)
            except OSError:
                pass

    _shortcut_log("ИТОГ: не удалось создать ярлык")
    return False


def _default_browser_command(url: str):
    """Возвращает argv браузера по умолчанию из реестра или None."""
    if sys.platform != 'win32':
        return None
    try:
        import winreg
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r'Software\Microsoft\Windows\Shell\Associations'
            r'\UrlAssociations\http\UserChoice',
        ) as key:
            prog_id = winreg.QueryValueEx(key, 'ProgId')[0]
        if not prog_id:
            return None
        with winreg.OpenKey(
            winreg.HKEY_CLASSES_ROOT,
            prog_id + r'\shell\open\command',
        ) as key:
            command = winreg.QueryValueEx(key, '')[0]
        if not command:
            return None
        command = command.strip()
        if command.startswith('"'):
            end = command.find('"', 1)
            if end < 0:
                return None
            exe = command[1:end]
            rest = command[end + 1:].strip()
        else:
            parts = command.split(None, 1)
            exe = parts[0]
            rest = parts[1] if len(parts) > 1 else ''
        if not os.path.exists(exe):
            return None
        import shlex
        args = shlex.split(rest, posix=False) if rest else []
        cleaned = []
        for a in args:
            a = a.replace('%1', url).replace('%L', url)
            if len(a) > 1 and a[0] == '"' and a[-1] == '"':
                a = a[1:-1]
            cleaned.append(a)
        args = cleaned
        if not any(url in a for a in args):
            args.append(url)
        return [exe] + args
    except Exception:
        return None


def _open_url_in_browser(url: str) -> bool:
    if sys.platform == 'win32':
        # 1) ShellExecuteW: штатный путь Windows, но иногда браузер
        #    открывает вкладку в фоновом окне и ничего не показывает.
        try:
            import ctypes
            rc = ctypes.windll.shell32.ShellExecuteW(
                None, "open", url, None, None, 1)
            if rc > 32:
                _shortcut_log(f"browser: ShellExecuteW OK ({url})")
                return True
            _shortcut_log(f"browser: ShellExecuteW rc={rc}")
        except Exception as e:
            _shortcut_log(f"browser: ShellExecuteW {e}")

        # 2) Явный запуск браузера по умолчанию.
        argv = _default_browser_command(url)
        if argv:
            try:
                subprocess.Popen(argv, close_fds=True,
                                 creationflags=_CREATE_NO_WINDOW)
                _shortcut_log(f"browser: прямой запуск OK ({argv[0]})")
                return True
            except Exception as e:
                _shortcut_log(f"browser: прямой запуск {e}")

        # 3) os.startfile
        try:
            os.startfile(url)
            _shortcut_log("browser: os.startfile OK")
            return True
        except Exception as e:
            _shortcut_log(f"browser: os.startfile {e}")

        # 4) cmd start
        try:
            subprocess.Popen(['cmd', '/c', 'start', '', url],
                             shell=False, close_fds=True,
                             creationflags=_CREATE_NO_WINDOW)
            _shortcut_log("browser: cmd start OK")
            return True
        except Exception as e:
            _shortcut_log(f"browser: cmd start {e}")
    try:
        import webbrowser
        return bool(webbrowser.open(url, new=2))
    except Exception:
        return False


def _server_is_up(host: str, port: int, timeout: float = 0.2) -> bool:
    return port_is_busy(port, host, timeout=timeout)


_GUI = {
    'bg':         '#f8fafc',
    'surface':    '#ffffff',
    'border':     '#e2e8f0',
    'accent':     '#6366f1',
    'accent_h':   '#4f46e5',
    'accent_soft':'#eef2ff',
    'success':    '#10b981',
    'danger':     '#ef4444',
    'danger_bg':  '#fee2e2',
    'danger_h':   '#fecaca',
    'text':       '#1e293b',
    'text_muted': '#64748b',
    'text_light': '#94a3b8',
    'neutral_bg': '#f1f5f9',
    'neutral_h':  '#e2e8f0',
}


def _run_console_mode(port: int, debug: bool, open_browser: bool, offer_shortcut: bool):
    try:
        sys.stdout.reconfigure(line_buffering=True)
    except Exception:
        pass

    srv = None
    if debug:
        # Отладка: Flask dev-сервер с автоперезагрузкой.
        _safe_print("[server] FLASK_DEBUG=1 — запускаю Flask dev-сервер", flush=True)
    else:
        try:
            srv, port = create_waitress_server(app, port)
        except ImportError:
            _safe_print("[warn] waitress не найден — использую Flask dev-сервер.", flush=True)
        except OSError as e:
            _safe_print(f"[server] не удалось занять порт: {e}", flush=True)
            return

    INNER = 56
    line = '-' * INNER
    def row(text):
        content = ' ' + text
        pad = max(0, INNER - len(content) - 1)
        return '|' + content + ' ' * pad + '|'

    _safe_print(flush=True)
    _safe_print('+' + line + '+', flush=True)
    _safe_print(row('EZHednevnik'), flush=True)
    _safe_print('+' + line + '+', flush=True)
    _safe_print(row(f'Версия: {runtime.APP_VERSION}'), flush=True)
    _safe_print(row(f'Сервер:  http://127.0.0.1:{port}'), flush=True)
    _safe_print(row('Стоп:    Ctrl+C или закрыть это окно'), flush=True)
    _safe_print('+' + line + '+', flush=True)
    _safe_print(flush=True)

    if open_browser:
        def _open_later():
            if wait_until_ready("127.0.0.1", port, timeout=9.0):
                if _open_url_in_browser(f"http://127.0.0.1:{port}"):
                    _safe_print("[browser] открыт", flush=True)
                    return
            _safe_print(f"[browser] открой вручную: http://127.0.0.1:{port}", flush=True)

        t = threading.Timer(0.3, _open_later)
        t.daemon = True
        t.start()

    if offer_shortcut and IS_EXE and sys.platform == 'win32' and sys.stdin is not None:
        try:
            desktop = _get_desktop_dir()
            shortcut_path = os.path.join(desktop, 'EZHednevnik.lnk')
            if not os.path.exists(shortcut_path):
                flag_file = os.path.join(DATA_DIR, '.shortcut_asked')
                if not os.path.exists(flag_file):
                    try:
                        with open(flag_file, 'w', encoding='utf-8') as f:
                            f.write('asked\n')
                    except OSError:
                        pass
                    _safe_print(flush=True)
                    _safe_print('  Это первый запуск EZHednevnik.', flush=True)
                    try:
                        answer = input('  Создать ярлык на рабочем столе? [Y/n]: ').strip().lower()
                    except (EOFError, KeyboardInterrupt):
                        answer = 'n'
                    if answer in ('', 'y', 'yes', 'д', 'да'):
                        if _create_desktop_shortcut():
                            _safe_print('  [OK] Ярлык создан.', flush=True)
                        else:
                            _safe_print('  [FAIL] Не удалось создать ярлык.', flush=True)
                    _safe_print(flush=True)
        except Exception as e:
            _safe_print(f"[shortcut] пропущено: {e}", flush=True)

    if srv is not None:
        _safe_print(f"[server] запускаю waitress на порту {port} ...", flush=True)
        srv.run()
    else:
        _safe_print(f"[server] запускаю встроенный сервер Flask на порту {port} ...", flush=True)
        app.run(debug=debug, host="127.0.0.1", port=port)


def _show_desktop_error(message: str):
    if sys.platform != 'win32':
        _safe_print(message, flush=True)
        return
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, message, "Ежедневник СевГУ", 0x10)
    except Exception:
        _safe_print(message, flush=True)


def _run_desktop_mode(port: int, debug: bool = False) -> bool:
    """Запускает нативное окно. При сбое показывает ошибку и не открывает браузер."""
    try:
        from Prilozhtnie import desktop
    except ImportError as e:
        _safe_print(f"[desktop] модуль окна недоступен: {e}", flush=True)
        _show_desktop_error(
            "Не удалось запустить приложение.\n\n"
            f"Модуль окна недоступен: {e}\n\n"
            "Переустановите приложение."
        )
        return False

    icon = next(
        (p for p in (os.path.join(BASE_DIR, "icon.ico"),
                     os.path.join(BUNDLE_DIR, "icon.ico"))
         if os.path.exists(p)),
        None,
    )
    runtime.DESKTOP_MODE = True
    try:
        ok = desktop.run_desktop(
            app,
            port,
            icon_path=icon,
            storage_path=os.path.join(DATA_DIR, "webview"),
            hide_on_close=True,
            debug=debug,
            show_errors=True,
            start_notifications=True,
        )
    except Exception as e:
        _safe_print(f"[desktop] ошибка запуска окна: {e}", flush=True)
        _show_desktop_error(
            "Не удалось запустить приложение.\n\n"
            f"Ошибка: {e}\n\n"
            "Установите Microsoft Edge WebView2 Runtime и запустите приложение снова."
        )
        ok = False
    if ok:
        return True
    runtime.DESKTOP_MODE = False
    if ok is None:
        return True

    _safe_print("[desktop] окно не открылось; браузерный режим отключён", flush=True)
    return False


def _run_gui_mode(port: int):
    try:
        import tkinter as tk
        from tkinter import messagebox
    except ImportError:
        _safe_print("[gui] tkinter недоступен — откат в консоль", flush=True)
        _run_console_mode(port, debug=False, open_browser=True, offer_shortcut=True)
        return

    srv_holder = {'srv': None, 'failed': False, 'port': port}

    def _start_server():
        try:
            srv, actual_port, _thread = serve_in_thread(app, port)
        except ImportError:
            srv_holder['failed'] = True
            return
        except OSError as e:
            _safe_print(f"[gui] ошибка создания сервера: {e}", flush=True)
            srv_holder['failed'] = True
            return

        if not wait_until_ready("127.0.0.1", actual_port, timeout=10.0, thread=_thread):
            _safe_print(f"[gui] сервер не ответил на порту {actual_port}", flush=True)
            shutdown_server(srv)
            srv_holder['failed'] = True
            return
        srv_holder['srv'] = srv
        srv_holder['port'] = actual_port

    _start_server()
    port = srv_holder['port']

    if srv_holder['failed'] or srv_holder['srv'] is None:
        root = tk.Tk()
        root.title("EZHednevnik")
        root.geometry("380x160")
        root.resizable(False, False)
        root.configure(bg=_GUI['bg'])
        tk.Label(root, text="❌  Не удалось запустить сервер",
                 font=("Segoe UI", 12, "bold"),
                 bg=_GUI['bg'], fg=_GUI['danger']).pack(pady=(30, 6))
        tk.Label(root, text="Попробуйте перезапустить приложение",
                 font=("Segoe UI", 9),
                 bg=_GUI['bg'], fg=_GUI['text_muted']).pack()
        tk.Button(root, text="Закрыть", command=root.destroy,
                  font=("Segoe UI", 10), bg=_GUI['neutral_bg'], fg=_GUI['text'],
                  relief="flat", borderwidth=0, padx=20, pady=6,
                  cursor="hand2").pack(pady=20)
        root.mainloop()
        return

    root = tk.Tk()
    root.title("EZHednevnik")
    root.geometry("440x430")
    root.resizable(False, False)
    root.configure(bg=_GUI['bg'])

    try:
        if sys.platform == 'win32' and IS_EXE:
            root.iconbitmap(sys.executable)
    except Exception:
        pass

    def _flat_button(parent, text, bg, fg, hover_bg, command, font_size=10, height_pady=10):
        frame = tk.Frame(parent, bg=bg, cursor="hand2")
        label = tk.Label(frame, text=text, bg=bg, fg=fg,
                         font=("Segoe UI", font_size, "bold"),
                         padx=14, pady=height_pady, cursor="hand2")
        label.pack(fill="both", expand=True)

        def _click(_e): command()
        def _enter(_e):
            frame.configure(bg=hover_bg); label.configure(bg=hover_bg)
        def _leave(_e):
            frame.configure(bg=bg); label.configure(bg=bg)

        for w in (frame, label):
            w.bind("<Button-1>", _click)
            w.bind("<Enter>", _enter)
            w.bind("<Leave>", _leave)
        return frame

    header = tk.Frame(root, bg=_GUI['accent'], height=72)
    header.pack(fill="x")
    header.pack_propagate(False)

    tk.Label(header, text="🦔", font=("Segoe UI Emoji", 24),
             bg=_GUI['accent'], fg="white").pack(side="left", padx=(18, 10))

    header_text = tk.Frame(header, bg=_GUI['accent'])
    header_text.pack(side="left", fill="y", pady=(14, 0))
    tk.Label(header_text, text="EZHednevnik",
             font=("Segoe UI", 15, "bold"),
             bg=_GUI['accent'], fg="white").pack(anchor="w")
    tk.Label(header_text, text="дневник студента СевГУ",
             font=("Segoe UI", 9),
             bg=_GUI['accent'], fg="#c7d2fe").pack(anchor="w")

    status_wrap = tk.Frame(root, bg=_GUI['bg'])
    status_wrap.pack(fill="x", padx=20, pady=(16, 12))

    status_card = tk.Frame(status_wrap, bg=_GUI['surface'],
                            highlightbackground=_GUI['border'], highlightthickness=1)
    status_card.pack(fill="x")

    status_inner = tk.Frame(status_card, bg=_GUI['surface'])
    status_inner.pack(fill="x", padx=16, pady=12)

    status_row = tk.Frame(status_inner, bg=_GUI['surface'])
    status_row.pack(fill="x", anchor="w")
    tk.Label(status_row, text="●", font=("Segoe UI", 14),
             bg=_GUI['surface'], fg=_GUI['success']).pack(side="left")
    tk.Label(status_row, text="  Сервер работает",
             font=("Segoe UI", 11, "bold"),
             bg=_GUI['surface'], fg=_GUI['success']).pack(side="left")

    tk.Label(status_inner, text=f"http://127.0.0.1:{port}",
             font=("Consolas", 10),
             bg=_GUI['surface'], fg=_GUI['text_muted']).pack(anchor="w", pady=(4, 0))

    hint_var = tk.StringVar(value="")
    tk.Label(status_inner, textvariable=hint_var,
             font=("Segoe UI", 8), wraplength=360, justify="left",
             bg=_GUI['surface'], fg=_GUI['text_muted']).pack(anchor="w", pady=(3, 0))

    def _copy_url():
        url = f"http://127.0.0.1:{port}"
        try:
            root.clipboard_clear()
            root.clipboard_append(url)
            hint_var.set("Ссылка скопирована.")
        except Exception:
            hint_var.set("Не удалось скопировать ссылку.")

    copy_label = tk.Label(status_inner, text="Скопировать ссылку",
                          font=("Segoe UI", 8, "underline"),
                          bg=_GUI['surface'], fg=_GUI['accent'], cursor="hand2")
    copy_label.pack(anchor="w", pady=(2, 0))
    copy_label.bind("<Button-1>", lambda _e: _copy_url())

    buttons_wrap = tk.Frame(root, bg=_GUI['bg'])
    buttons_wrap.pack(fill="x", padx=20)

    def on_open_browser():
        url = f"http://127.0.0.1:{port}"
        ok = _open_url_in_browser(url)
        try:
            root.clipboard_clear()
            root.clipboard_append(url)
        except Exception:
            pass
        if ok:
            hint_var.set("Браузер запущен. Если окно не появилось — "
                         "ссылка уже скопирована, вставьте её в адресную строку.")
        else:
            hint_var.set("Не удалось открыть браузер. Ссылка скопирована.")
            messagebox.showwarning(
                "EZHednevnik",
                f"Не удалось открыть браузер.\n\n"
                f"Откройте вручную:\n{url}\n\n"
                f"Ссылка скопирована в буфер обмена."
            )

    def on_shortcut():
        root.withdraw()
        root.update_idletasks()
        ok = _create_desktop_shortcut()
        root.deiconify()
        if ok:
            messagebox.showinfo("EZHednevnik",
                                "✓ Ярлык «EZHednevnik» создан на рабочем столе.")
        else:
            messagebox.showwarning(
                "EZHednevnik",
                "Не удалось создать ярлык автоматически.\n\n"
                "Создайте вручную:\n"
                "правый клик на .exe → «Отправить» → «Рабочий стол (создать ярлык)».\n\n"
                "Подробности записаны в data\\shortcut.log"
            )

    def on_stop():
        if messagebox.askyesno("EZHednevnik",
                               "Остановить сервер и закрыть приложение?"):
            _close()

    def _close():
        try:
            srv_holder['srv'].close()
        except Exception:
            pass
        try:
            root.destroy()
        except Exception:
            pass

    _flat_button(buttons_wrap, "🌐   Открыть в браузере",
                 bg=_GUI['accent'], fg="white", hover_bg=_GUI['accent_h'],
                 command=on_open_browser, font_size=11, height_pady=11
                 ).pack(fill="x", pady=(0, 8))

    row2 = tk.Frame(buttons_wrap, bg=_GUI['bg'])
    row2.pack(fill="x")

    _flat_button(row2, "📌   Создать ярлык",
                 bg=_GUI['neutral_bg'], fg=_GUI['text'], hover_bg=_GUI['neutral_h'],
                 command=on_shortcut, font_size=10
                 ).pack(side="left", fill="x", expand=True, padx=(0, 4))

    _flat_button(row2, "⏹   Остановить",
                 bg=_GUI['danger_bg'], fg=_GUI['danger'], hover_bg=_GUI['danger_h'],
                 command=on_stop, font_size=10
                 ).pack(side="left", fill="x", expand=True, padx=(4, 0))

    footer = tk.Frame(root, bg=_GUI['bg'])
    footer.pack(side="bottom", fill="x", pady=(0, 10))
    tk.Label(footer, text="Every-SevGU",
             font=("Segoe UI", 8),
             bg=_GUI['bg'], fg=_GUI['text_light']).pack()

    root.protocol("WM_DELETE_WINDOW", _close)

    def _try_open_when_ready(attempt: int = 0):
        if attempt > 40:
            _safe_print("[gui] сервер не поднялся — браузер не открываю", flush=True)
            return
        if _server_is_up("127.0.0.1", port):
            on_open_browser()
            return
        root.after(300, lambda: _try_open_when_ready(attempt + 1))

    root.after(400, _try_open_when_ready)

    root.mainloop()

    shutdown_server(srv_holder['srv'])


if __name__ == "__main__":
    # Служебный режим для диагностики ярлыка без запуска GUI.
    if "--make-shortcut" in sys.argv:
        _ok = _create_desktop_shortcut()
        _safe_print(f"[shortcut] result={_ok}", flush=True)
        # os._exit: в этом режиме не должно оставаться висящих процессов.
        os._exit(0 if _ok else 1)

    debug = os.environ.get("FLASK_DEBUG", "0") == "1"

    PORT = 5000

    if "--console" in sys.argv:
        _run_console_mode(
            PORT,
            debug=debug,
            open_browser=True,
            offer_shortcut=IS_EXE,
        )
    elif "--gui" in sys.argv:
        _run_gui_mode(PORT)
    elif not _run_desktop_mode(PORT, debug=debug):
        sys.exit(1)