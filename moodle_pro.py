import os
import re
import sys
import json
import time
import random
import tempfile
import threading
import traceback
from datetime import datetime, timedelta, timezone
from html import unescape
from urllib.parse import urljoin
import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry
from flask import Blueprint, request, jsonify

from blueprints import runtime
from blueprints.extensions import limiter

BeautifulSoup = None
_HAS_BS4 = None


def _get_bs4():
    """Ленивый импорт BeautifulSoup: экономит память при старте до первого обращения к Moodle."""
    global BeautifulSoup, _HAS_BS4
    if _HAS_BS4 is False:
        return None
    if BeautifulSoup is not None:
        return BeautifulSoup
    try:
        from bs4 import BeautifulSoup as _BS4
        BeautifulSoup = _BS4
        _HAS_BS4 = True
    except ImportError:
        BeautifulSoup = None
        _HAS_BS4 = False
    return BeautifulSoup

moodle_bp = Blueprint('moodle_pro', __name__)

MOODLE_URL = "https://do.sevsu.ru"

if getattr(sys, 'frozen', False):
    BASE_DIR = os.path.dirname(sys.executable)
else:
    BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# Изменяемые файлы — в подпапке data рядом с приложением.
DATA_DIR = os.path.join(BASE_DIR, "data")
try:
    os.makedirs(DATA_DIR, exist_ok=True)
except OSError:
    DATA_DIR = BASE_DIR

COOKIES_FILE = os.path.join(DATA_DIR, "moodle_cookies.json")
CREDS_FILE = os.path.join(DATA_DIR, ".moodle_creds")
CACHE_FILE = os.path.join(DATA_DIR, "moodle_stats_cache.json")
ERROR_LOG_FILE = os.path.join(DATA_DIR, "moodle_errors.log")

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

# Кэш статистики живёт 30 минут: без TTL он отдавался вечно.
STATS_CACHE_TTL = 30 * 60
ERROR_LOG_MAX_BYTES = 1024 * 1024

_scrape_lock = threading.Lock()
_auth_lock = threading.Lock()
_log_lock = threading.Lock()
_relogin_lock = threading.Lock()
_cancel_event = threading.Event()
_orig_time_sleep = time.sleep
_auth_generation = 0
_cancel_scrape = False
_mem_creds = None
_last_relogin_at = 0.0
_RELOGIN_COOLDOWN_SEC = 30.0


def set_account_data_dir(data_dir: str):
    """Переключает файлы Moodle Pro на папку активного аккаунта."""
    global DATA_DIR, COOKIES_FILE, CREDS_FILE, CACHE_FILE, ERROR_LOG_FILE
    target = data_dir or BASE_DIR
    os.makedirs(target, exist_ok=True)
    with _auth_lock:
        DATA_DIR = target
        COOKIES_FILE = os.path.join(target, "moodle_cookies.json")
        CREDS_FILE = os.path.join(target, ".moodle_creds")
        CACHE_FILE = os.path.join(target, "moodle_stats_cache.json")
        ERROR_LOG_FILE = os.path.join(target, "moodle_errors.log")


def reset_runtime_state():
    """Сбрасывает in-memory состояние Moodle Pro при смене аккаунта."""
    global _mem_creds, _auth_generation, _cancel_scrape, _last_relogin_at
    with _auth_lock:
        _mem_creds = None
        _auth_generation += 1
        _cancel_scrape = True
        _cancel_event.set()
        _last_relogin_at = 0.0
    try:
        with _attendance_cache_lock:
            _attendance_cache["path"] = None
            _attendance_cache["mtime"] = None
            _attendance_cache["entries"] = []
            _attendance_cache["gen"] += 1
    except NameError:
        pass


def _dpapi_call(data: bytes, protect: bool) -> bytes:
    """Шифрование/расшифровка байтов через Windows DPAPI (привязка к пользователю ОС)."""
    if os.name != "nt" or not data:
        raise RuntimeError("DPAPI unavailable")
    import ctypes
    from ctypes import wintypes

    class _DATA_BLOB(ctypes.Structure):
        _fields_ = [
            ("cbData", wintypes.DWORD),
            ("pbData", ctypes.POINTER(ctypes.c_char)),
        ]

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.LocalFree.argtypes = [wintypes.HLOCAL]
    kernel32.LocalFree.restype = wintypes.HLOCAL

    buf = ctypes.create_string_buffer(data, len(data))
    in_blob = _DATA_BLOB(len(data), buf)
    out_blob = _DATA_BLOB()
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    if protect:
        fn.argtypes = [
            ctypes.POINTER(_DATA_BLOB), wintypes.LPCWSTR, ctypes.POINTER(_DATA_BLOB),
            wintypes.LPVOID, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(_DATA_BLOB),
        ]
    else:
        fn.argtypes = [
            ctypes.POINTER(_DATA_BLOB), ctypes.POINTER(wintypes.LPWSTR), ctypes.POINTER(_DATA_BLOB),
            wintypes.LPVOID, wintypes.LPVOID, wintypes.DWORD, ctypes.POINTER(_DATA_BLOB),
        ]
    fn.restype = wintypes.BOOL
    ok = fn(ctypes.byref(in_blob), None, None, None, None, 0x1, ctypes.byref(out_blob))
    if not ok:
        raise OSError(ctypes.get_last_error(), "DPAPI call failed")
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        if out_blob.pbData:
            kernel32.LocalFree(out_blob.pbData)


def _save_creds(username: str, password: str):
    """Сохраняет учётные данные для автовозобновления сессии (Windows DPAPI или только RAM)."""
    global _mem_creds
    _mem_creds = (username, password)
    if os.name != "nt":
        return
    try:
        raw = json.dumps({"u": username, "p": password}, ensure_ascii=False).encode("utf-8")
        enc = _dpapi_call(raw, protect=True)
        directory = os.path.dirname(os.path.abspath(CREDS_FILE)) or "."
        os.makedirs(directory, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".mcreds-", suffix=".bin", dir=directory)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(enc)
            try:
                os.chmod(tmp, 0o600)
            except OSError:
                pass
            os.replace(tmp, CREDS_FILE)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    except Exception as e:
        _log_error("failed to save encrypted moodle creds", exc=e)


def _load_creds():
    if _mem_creds is not None:
        return _mem_creds
    if os.name != "nt" or not os.path.exists(CREDS_FILE):
        return None
    try:
        with open(CREDS_FILE, "rb") as f:
            enc = f.read()
        raw = _dpapi_call(enc, protect=False)
        obj = json.loads(raw.decode("utf-8"))
        if isinstance(obj, dict) and isinstance(obj.get("u"), str) and isinstance(obj.get("p"), str):
            u, p = obj["u"].strip(), obj["p"]
            if u and p:
                return (u, p)
    except Exception as e:
        _log_error("failed to load encrypted moodle creds", exc=e)
    return None


def _clear_saved_creds_unlocked():
    global _mem_creds
    _mem_creds = None
    try:
        if os.path.exists(CREDS_FILE):
            os.remove(CREDS_FILE)
    except OSError as e:
        _log_error("failed to remove moodle creds file", exc=e)


def _clear_saved_creds(expected_gen=None):
    with _auth_lock:
        if expected_gen is not None and _auth_generation != expected_gen:
            return
        _clear_saved_creds_unlocked()


def _perform_sso_login(username: str, password: str, expected_gen=None, persist_creds: bool = False):
    """Выполняет вход в Moodle через SSO/Keycloak. Возвращает (ok, error_msg, status_code)."""
    global _cancel_scrape, _auth_generation
    session = _build_session()
    try:
        r = session.get(f"{MOODLE_URL}/login/index.php", timeout=15)
        match = _safe_re_search(r'href="([^"]*auth/oauth2/login\.php[^"]*)"', r.text, context='login: SSO button link')
        if not match:
            return False, "Не нашли кнопку входа через СевГУ", 500

        _random_sleep(0.3, 0.75)
        sso_url = urljoin(r.url, unescape(match.group(1)))
        r = session.get(sso_url, timeout=15)

        action_match = _safe_re_search(r'<form[^>]+action="([^"]+)"', r.text, context='login: Keycloak form action')
        if not action_match:
            return False, "Не нашли форму Keycloak", 500

        form_action = urljoin(r.url, unescape(action_match.group(1)))

        form_data = {}
        form_scope = r.text
        fm = re.search(r'<form[^>]+action="[^"]+"[^>]*>([\s\S]*?)</form>', r.text, re.IGNORECASE)
        if fm:
            form_scope = fm.group(1)
        for tag in re.findall(r'<input\b[^>]*>', form_scope, re.IGNORECASE):
            name = _input_attr(tag, 'name')
            if name:
                form_data[name] = _input_attr(tag, 'value')
        form_data["username"] = username
        form_data["password"] = password
        form_data.setdefault("credentialId", "")

        _random_sleep(0.35, 0.85)
        r = session.post(form_action, data=form_data, allow_redirects=True, timeout=15)

        final_url = (r.url or '').lower()
        if "auth.sevsu.ru" in final_url or "login/index.php" in final_url:
            return False, "Неверный логин или пароль", 401

        _random_sleep(0.25, 0.65)
        probe = session.get(f"{MOODLE_URL}/my/", timeout=15)
        probe_url = (probe.url or '').lower()
        if "auth.sevsu.ru" in probe_url or "login/index.php" in probe_url:
            return False, "Не удалось войти в Moodle", 401

        cookies = [
            {
                "name": c.name,
                "value": c.value,
                "domain": c.domain,
                "path": c.path or "/",
            }
            for c in session.cookies
        ]
        with _auth_lock:
            if expected_gen is not None and _auth_generation != expected_gen:
                return False, "Сессия была завершена", 401
            _cancel_scrape = True
            _cancel_event.set()
            _auth_generation += 1
            _atomic_write_json(COOKIES_FILE, cookies)
            if persist_creds:
                _save_creds(username, password)
        return True, "", 200
    except Exception as e:
        _log_error("login failed", exc=e)
        return False, "Не удалось выполнить вход в Moodle. Проверьте подключение.", 500
    finally:
        session.close()


def _try_auto_relogin(expected_gen=None) -> bool:
    """Автоматически возобновляет сессию Moodle, если есть сохранённые учётные данные."""
    global _last_relogin_at
    with _relogin_lock:
        if expected_gen is not None and _current_auth_gen() != expected_gen and os.path.exists(COOKIES_FILE):
            return True
        now = time.monotonic()
        if _last_relogin_at and (now - _last_relogin_at) < _RELOGIN_COOLDOWN_SEC:
            return False
        creds = _load_creds()
        if not creds:
            return False
        _last_relogin_at = now
        ok, err, code = _perform_sso_login(creds[0], creds[1], expected_gen=expected_gen)
        if ok:
            return True
        # Пароль отклонён (изменён) — удаляем атомарно под _auth_lock, чтобы не затереть свежий ручной вход.
        if code == 401:
            _clear_saved_creds(expected_gen=expected_gen)
        return False


def _atomic_write_json(path: str, payload) -> None:
    """Пишет JSON атомарно (уникальный tmp + os.replace), чтобы обрыв не оставлял
    битый файл и параллельные потоки не конфликтовали. 0600 — там лежат cookies авторизации."""
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False)
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _build_session() -> requests.Session:
    """Сессия с повторами на временные сбои сети/сервера (только GET)."""
    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})
    retry = Retry(
        total=2,
        connect=2,
        read=1,
        status=2,
        backoff_factor=0.5,
        status_forcelist=(429, 500, 502, 503, 504),
        allowed_methods=frozenset(["GET"]),
        raise_on_status=False,
    )
    adapter = HTTPAdapter(max_retries=retry)
    session.mount("https://", adapter)
    session.mount("http://", adapter)
    return session

_MONTHS_RU = {
    'января': 1, 'февраля': 2, 'марта': 3, 'апреля': 4, 'мая': 5, 'июня': 6,
    'июля': 7, 'августа': 8, 'сентября': 9, 'октября': 10, 'ноября': 11, 'декабря': 12,
}

def _is_transient_network_error(exc: BaseException) -> bool:
    if exc is None:
        return False
    return isinstance(exc, (
        requests.exceptions.ConnectionError,
        requests.exceptions.Timeout,
        TimeoutError,
        ConnectionError,
    ))


def _log_error(context: str, extra: str = '', exc: BaseException = None):
    try:
        with _log_lock:
            try:
                if os.path.getsize(ERROR_LOG_FILE) > ERROR_LOG_MAX_BYTES:
                    os.replace(ERROR_LOG_FILE, ERROR_LOG_FILE + '.1')
            except OSError:
                pass
            ts = time.strftime('%Y-%m-%d %H:%M:%S')
            with open(ERROR_LOG_FILE, 'a', encoding='utf-8') as f:
                f.write(f"\n[{ts}] {context}\n")
                if extra: f.write(f"  extra: {extra}\n")
                if exc is not None:
                    f.write(f"  {type(exc).__name__}: {exc}\n")
                    if not _is_transient_network_error(exc):
                        f.write(traceback.format_exc())
    except OSError:
        pass

def _safe_re_search(pattern, text, flags=0, context=''):
    m = re.search(pattern, text, flags)
    if m is None and context:
        _log_error(f"regex miss: {context}", extra=f"pattern={pattern[:100]!r}")
    return m

def _current_auth_gen() -> int:
    with _auth_lock:
        return _auth_generation

def _clear_cookies_file(expected_gen=None):
    with _auth_lock:
        if expected_gen is not None and _auth_generation != expected_gen:
            return False
        try:
            if os.path.exists(COOKIES_FILE):
                os.remove(COOKIES_FILE)
        except OSError as e:
            _log_error("failed to remove cookies file", exc=e)
        return True

def _get_session() -> requests.Session:
    session = _build_session()
    if os.path.exists(COOKIES_FILE):
        try:
            with open(COOKIES_FILE, "r", encoding="utf-8") as f:
                cookies = json.load(f)
            if isinstance(cookies, list):
                for c in cookies:
                    if not isinstance(c, dict) or not c.get("name"):
                        continue
                    session.cookies.set(
                        c["name"],
                        c.get("value", ""),
                        domain=c.get("domain") or "do.sevsu.ru",
                        path=c.get("path") or "/",
                    )
            elif isinstance(cookies, dict):
                for name, value in cookies.items():
                    session.cookies.set(name, value, domain="do.sevsu.ru")
        except Exception as e:
            _log_error("failed to load cookies", exc=e)
    return session

def _clean_html(text: str) -> str:
    text = unescape(re.sub(r'<[^>]+>', ' ', text or ''))
    return re.sub(r'\s+', ' ', text).strip()


def _parse_grade_value(raw_html: str):
    """Возвращает (grade_text, grade_num) из ячейки «Оценка».

    Раньше `4.5` превращалось в `45` (replace('.', '')), а формат
    «4,5/5» давал мусор. Теперь берём первое число как есть.
    """
    text = _clean_html(raw_html or '').replace('&nbsp;', ' ')
    low = text.strip().lower()
    if low in ('зачтено', 'зачет', 'зачёт', 'сдано'):
        return text.strip(), None
    if low in ('не зачтено', 'незачет', 'незачёт'):
        return text.strip(), None
    text = re.sub(r'\s+', '', text)
    if not re.search(r'\d', text):
        return "—", None

    parts = text.split('/', 1)
    num_match = re.search(r'\d+(?:[.,]\d+)?', parts[0])
    if not num_match:
        return text, None
    num_text = num_match.group(0)
    try:
        grade_num = float(num_text.replace(',', '.'))
    except ValueError:
        grade_num = None

    if len(parts) == 2:
        total = re.search(r'\d+(?:[.,]\d+)?', parts[1])
        if total:
            return f"{num_text.replace(',', '.')}/{total.group(0).replace(',', '.')}", grade_num
        return text, grade_num
    return text, grade_num

def _random_sleep(min_s=0.45, max_s=1.35, cancelable=False):
    """Случайная пауза между запросами к Moodle (прерываемая при сборе статистики)."""
    lo = max(0.05, float(min_s))
    hi = max(lo, float(max_s))
    delay = random.uniform(lo, hi)
    if cancelable and (_cancel_scrape or _cancel_event.is_set()):
        return
    if time.sleep is not _orig_time_sleep:
        time.sleep(delay)
        return
    if cancelable:
        _cancel_event.wait(delay)
    else:
        time.sleep(delay)


def _has_valid_cache():
    if not os.path.exists(CACHE_FILE):
        return False
    try:
        with open(CACHE_FILE, "r", encoding="utf-8") as f:
            cached = json.load(f)
        return isinstance(cached, dict) and isinstance(cached.get("data"), list) and len(cached["data"]) > 0
    except Exception:
        return False

# ============================================================
#  BS4-ПАРСИНГ ТАБЛИЦЫ ОЦЕНОК
# ============================================================

_STATUS_RULES = (
    (re.compile(r'не\s+сдано|не\s+отправлен|не\s+прикреплен|неудовлетворительно|не\s+зачтено|not\s+submitted|not\s+attached', re.IGNORECASE), 'Не сдано'),
    (re.compile(r'не\s+оценен|not\s+graded|ungraded', re.IGNORECASE), 'На проверке'),
    (re.compile(r'прикреплен|attached', re.IGNORECASE), 'Прикреплено'),
    (re.compile(r'на\s+проверк|отправлен\s+на\s+проверку|submitted\s+for\s+grading', re.IGNORECASE), 'На проверке'),
    (re.compile(r'черновик|draft', re.IGNORECASE), 'Черновик'),
    (re.compile(r'\bсдано\b|\bоценено\b|\bgraded\b|\bcomplete\b|зачтено|зачёт|отлично|хорошо|удовлетворительно', re.IGNORECASE), 'Сдано'),
)


def _normalize_grade_status(status: str, grade_text: str, grade_num) -> str:
    """«Сдано» без оценки — это прикреплённая, но ещё не оценённая работа."""
    if status == 'Сдано' and grade_num is None:
        if (grade_text or '').strip() in ('', '—', '-', '–'):
            return 'Прикреплено'
    return status


def _normalize_stats_data(data):
    """Приводит статусы в старом кэше к актуальным названиям."""
    if not isinstance(data, list):
        return data
    for course in data:
        if not isinstance(course, dict):
            continue
        for act in course.get('assignments', []) or []:
            if isinstance(act, dict):
                act['status'] = _normalize_grade_status(
                    act.get('status', ''), act.get('grade', ''), act.get('grade_num')
                )
    return data



def _merge_partial_courses(result, cached_data):
    """Оставляет в кэше курсы, которые не удалось перепарсить при частичном сбое."""
    if not isinstance(cached_data, dict):
        return result
    base = cached_data.get('data', [])
    if not isinstance(base, list):
        return result
    by_id = {str(c.get('id')): c for c in result if isinstance(c, dict)}
    merged = []
    seen = set()
    for c in base:
        if not isinstance(c, dict):
            continue
        cid = str(c.get('id'))
        if cid in by_id:
            merged.append(by_id[cid])
            seen.add(cid)
        else:
            merged.append(c)
    for c in result:
        cid = str(c.get('id'))
        if cid not in seen:
            merged.append(c)
    return merged


def _course_timestamp_map(items, fresh_ids, fresh_ts, old_map, old_ts):
    """Время обновления по каждому курсу: один предмет не освежает остальные."""
    old_map = old_map if isinstance(old_map, dict) else {}

    def old_for(course_id):
        try:
            return float(old_map.get(str(course_id)))
        except (TypeError, ValueError):
            return old_ts

    return {
        str(c.get('id')): (fresh_ts if str(c.get('id')) in fresh_ids else old_for(c.get('id')))
        for c in items
        if isinstance(c, dict) and c.get('id') is not None
    }



def _is_login_url(url):
    """Moodle уводит на SSO или на свою страницу входа при истёкшей сессии."""
    u = (url or '').lower()
    return 'auth.sevsu.ru' in u or 'login/index.php' in u


def _session_is_authenticated(session):
    """True — сессия жива, False — истекла, None — сеть недоступна."""
    try:
        resp = session.get(f"{MOODLE_URL}/my/", timeout=10)
        return not _is_login_url(resp.url)
    except Exception as e:
        _log_error("attendance: auth probe failed", exc=e)
        return None


def _latest_course_timestamp(course_ts, fallback):
    """Верхний timestamp — время последнего обновления любых данных."""
    return max(course_ts.values()) if course_ts else fallback


def _cached_timestamp(cached_data):
    """Дата кэша для UI: самый свежий курс, а не самый старый."""
    if not isinstance(cached_data, dict):
        return 0
    try:
        ts = float(cached_data.get("timestamp", 0) or 0)
    except (TypeError, ValueError):
        ts = 0
    course_ts = cached_data.get("course_timestamps")
    if isinstance(course_ts, dict):
        ts = _latest_course_timestamp(course_ts, ts)
    return ts


def _now_moscow():
    """Текущее время по Москве без зависимости от часового пояса ОС."""
    return datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(hours=3)


def _parse_hhmm(value):
    """«08:30» / «8:30» → минуты от полуночи, иначе None."""
    m = re.match(r'^\s*(\d{1,2}):(\d{2})', str(value or ''))
    if not m:
        return None
    hours, minutes = int(m.group(1)), int(m.group(2))
    if hours > 23 or minutes > 59:
        return None
    return hours * 60 + minutes


def _attendance_url_ok(url):
    return bool(re.match(r'^https://do\.sevsu\.ru/mod/attendance/view\.php\?id=\d+$', str(url or '').strip()))


def _normalize_key(value):
    return re.sub(r'[^a-zа-я0-9]+', '', str(value or '').lower().replace('ё', 'е'))


def _course_matches_subject(course_key, subject_key):
    """Достаточно ли похожи название курса Moodle и предмет из расписания."""
    course_key = _normalize_key(course_key)
    subject_key = _normalize_key(subject_key)
    if not course_key or not subject_key:
        return False
    if subject_key in course_key or course_key in subject_key:
        return True
    if len(subject_key) >= 12 and len(course_key) >= 12:
        return subject_key[:12] == course_key[:12]
    return False


_attendance_cache_lock = threading.Lock()
_attendance_cache = {"path": None, "mtime": None, "entries": [], "gen": 0}


def find_attendance_url_for_subject(subject: str, cache_file: str = None) -> str:
    """Возвращает URL элемента посещаемости в Moodle для предмета из кэша Pro."""
    subject_key = _normalize_key(subject)
    if not subject_key:
        return ''
    path = cache_file or CACHE_FILE
    if not path:
        return ''
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return ''
    with _attendance_cache_lock:
        if _attendance_cache["path"] == path and _attendance_cache["mtime"] == mtime:
            entries = _attendance_cache["entries"]
            start_gen = _attendance_cache["gen"]
        else:
            entries = None
            start_gen = _attendance_cache["gen"]
    if entries is None:
        try:
            with open(path, 'r', encoding='utf-8') as f:
                cache = json.load(f)
        except Exception:
            return ''
        if not isinstance(cache, dict):
            return ''
        entries = []
        for course in (cache.get('data') or []):
            if not isinstance(course, dict):
                continue
            course_name = str(course.get('name') or course.get('shortname') or '')
            for att in (course.get('attendance') or []):
                url = att.get('url') if isinstance(att, dict) else ''
                if _attendance_url_ok(url):
                    entries.append((course_name, url))
                    break
        with _attendance_cache_lock:
            if _attendance_cache["gen"] == start_gen:
                _attendance_cache["path"] = path
                _attendance_cache["mtime"] = mtime
                _attendance_cache["entries"] = entries
                _attendance_cache["gen"] += 1

    for course_name, url in entries:
        if _course_matches_subject(course_name, subject_key):
            return url
    return ''


def _attendance_session_start(html, now=None):
    """Начало сегодняшней сессии (минуты) по таблице посещаемости.

    Moodle показывает строки вида «5.12.26 (Sat) | 14 - 15:30».
    Возвращает None, если сегодняшней сессии на странице нет: значит,
    отмечать нечего, даже если ссылка почему-то осталась.
    """
    now = now or _now_moscow()
    now_minutes = now.hour * 60 + now.minute
    starts = []
    for row in re.findall(r'<tr\b.*?</tr>', html or '', re.IGNORECASE | re.DOTALL):
        text = unescape(re.sub(r'<[^>]+>', ' ', row))
        date_match = re.search(r'\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})\b', text)
        if not date_match:
            continue
        day, month, year = (int(date_match.group(i)) for i in range(1, 4))
        if year < 100:
            year += 2000
        if (day, month, year) != (now.day, now.month, now.year):
            continue
        time_match = re.search(
            r'\b(\d{1,2})(?::(\d{2}))?\s*[-–]\s*(\d{1,2})(?::(\d{2}))?\b',
            text,
        )
        if time_match:
            h1 = int(time_match.group(1))
            m1 = int(time_match.group(2) or 0)
            h2 = int(time_match.group(3))
            m2 = int(time_match.group(4) or 0)
            if (0 <= h1 <= 23 and 0 <= m1 <= 59
                    and 0 <= h2 <= 24 and 0 <= m2 <= 59
                    and (h1, m1) < (h2, m2)):
                starts.append(h1 * 60 + m1)
    # В день может быть несколько пар. Берём ближайшую уже начавшуюся:
    # в 15:45 это пара 15:40, а не первая пара дня.
    suitable = [start for start in starts if start <= now_minutes]
    return max(suitable) if suitable else None


def _find_attendance_mark_link(html):
    """Ссылка на форму самоотметки на странице посещаемости."""
    bs4_cls = _get_bs4()
    if bs4_cls is not None:
        try:
            soup = bs4_cls(html, 'lxml')
            for a in soup.find_all('a', href=True):
                href = a['href']
                if 'attendance.php' in href and re.search(r'[?&]sessid=\d+', href):
                    return unescape(href)
        except Exception:
            pass
    for m in re.finditer(r'<a[^>]+href="([^"]+)"', html, re.IGNORECASE):
        href = unescape(m.group(1))
        if 'attendance.php' in href and re.search(r'[?&]sessid=\d+', href):
            return href
    return ''


def _input_attr(tag, name):
    m = re.search(r'\b' + re.escape(name) + r'="([^"]*)"', tag, re.IGNORECASE)
    return unescape(m.group(1)) if m else ''


def _parse_attendance_form(html, base_url=None):
    """Достаёт поля формы «Присутствовал/Опоздал/Не был» со страницы attendance.php."""
    resolve_base = base_url or (MOODLE_URL + '/')
    bs4_cls = _get_bs4()
    if bs4_cls is not None:
        try:
            soup = bs4_cls(html, 'lxml')
            form = None
            for f in soup.find_all('form'):
                if 'attendance.php' in (f.get('action') or ''):
                    form = f
                    break
            if form is not None:
                action = form.get('action') or '/mod/attendance/attendance.php'
                sessid = form.find('input', {'name': 'sessid'})
                sesskey = form.find('input', {'name': 'sesskey'})
                status_id = ''
                for inp in form.find_all('input', {'type': 'radio'}):
                    if inp.get('name') != 'status':
                        continue
                    label = inp.find_parent('label')
                    if label is None and inp.get('id'):
                        label = form.find('label', {'for': inp.get('id')})
                    text = label.get_text(' ', strip=True) if label else ''
                    if not text:
                        sibling = inp.find_next_sibling(string=True)
                        text = str(sibling or '')
                    if 'присутств' in text.lower():
                        status_id = inp.get('value') or ''
                        break
                submit = form.find(['input', 'button'], {'type': 'submit'})
                return {
                    'action': urljoin(resolve_base, action),
                    'sessid': (sessid.get('value') or '') if sessid else '',
                    'sesskey': (sesskey.get('value') or '') if sesskey else '',
                    'status_id': status_id,
                    'submit_name': (submit.get('name') or '') if submit else '',
                    'submit_value': (submit.get('value') or '') if submit else '',
                }
        except Exception:
            pass

    form_match = None
    for candidate in re.finditer(r'<form\b[^>]*>(.*?)</form>', html, re.IGNORECASE | re.DOTALL):
        body = candidate.group(1)
        if re.search(r'name="sessid"', body, re.IGNORECASE) and \
                re.search(r'name="status"', body, re.IGNORECASE):
            form_match = candidate
            break
    if not form_match:
        return None
    form_html = form_match.group(1)
    action_match = re.search(r'\baction="([^"]*)"', form_match.group(0), re.IGNORECASE)
    action = unescape(action_match.group(1)) if action_match else ''
    sessid = re.search(r'<input[^>]+name="sessid"[^>]*>', form_html, re.IGNORECASE)
    sesskey = re.search(r'<input[^>]+name="sesskey"[^>]*>', form_html, re.IGNORECASE)

    # Moodle рисует радио как <input id="id_status_7"><label for="id_status_7">,
    # а не вложенным в label, поэтому ищем текст по id.
    label_texts = {}
    for lm in re.finditer(r'<label[^>]*for="([^"]+)"[^>]*>(.*?)</label>',
                          form_html, re.IGNORECASE | re.DOTALL):
        label_texts[lm.group(1)] = _clean_html(lm.group(2))

    status_id = ''
    for radio in re.finditer(r'<input[^>]+type="radio"[^>]*>', form_html, re.IGNORECASE):
        tag = radio.group(0)
        if _input_attr(tag, 'name') != 'status':
            continue
        radio_id = _input_attr(tag, 'id')
        text = label_texts.get(radio_id, '')
        if not text:
            # Запасной вариант: label, внутри которого лежит этот input
            # (текст может быть и до, и после самого input).
            before = form_html[:radio.start()]
            opens = list(re.finditer(r'<label[^>]*>', before, re.IGNORECASE))
            if opens:
                last_open = opens[-1]
                tail = before[last_open.end():]
                if not re.search(r'</label>', tail, re.IGNORECASE):
                    close = form_html.lower().find('</label>', radio.end())
                    if close != -1:
                        text = _clean_html(form_html[last_open.end():close])
        if 'присутств' in text.lower():
            status_id = _input_attr(tag, 'value')
            break

    submit = re.search(r'<(?:input|button)\b[^>]*type="submit"[^>]*>',
                       form_html, re.IGNORECASE)
    return {
        'action': urljoin(resolve_base, action or '/mod/attendance/attendance.php'),
        'sessid': _input_attr(sessid.group(0), 'value') if sessid else '',
        'sesskey': _input_attr(sesskey.group(0), 'value') if sesskey else '',
        'status_id': status_id,
        'submit_name': _input_attr(submit.group(0), 'name') if submit else '',
        'submit_value': _input_attr(submit.group(0), 'value') if submit else '',
    }


def _mark_attendance(session, attendance_url, enforce_window=False, now=None):
    """Ставит «Присутствовал» теми же полями, что и форма Moodle.

    enforce_window=True — отметить можно только в первые 15 минут
    сегодняшней сессии; начало берём со страницы Moodle, а не от клиента.
    """
    try:
        view = session.get(attendance_url, timeout=15)
        view.encoding = 'utf-8'
        if _is_login_url(view.url):
            return {'status': 'auth'}
        if enforce_window:
            now = now or _now_moscow()
            start = _attendance_session_start(view.text, now)
            if start is None:
                return {'status': 'no_session'}
            minutes = now.hour * 60 + now.minute
            if minutes < start or minutes > start + 15:
                return {'status': 'outside_window'}
        link = _find_attendance_mark_link(view.text)
        if not link:
            return {'status': 'no_open'}
        _random_sleep(0.25, 0.65)
        form_url = urljoin(attendance_url, link)
        form_page = session.get(form_url, timeout=15)
        form_page.encoding = 'utf-8'
        if _is_login_url(form_page.url):
            return {'status': 'auth'}
        form = _parse_attendance_form(form_page.text, base_url=form_page.url or form_url)
        if not form or not form.get('sessid') or not form.get('status_id'):
            return {'status': 'unavailable'}
        payload = {
            'sessid': form['sessid'],
            'sesskey': form['sesskey'],
            'status': form['status_id'],
        }
        if form.get('submit_name'):
            payload[form['submit_name']] = form.get('submit_value') or '1'
        _random_sleep(0.3, 0.75)
        result = session.post(form['action'], data=payload, timeout=15, allow_redirects=True)
        result.encoding = 'utf-8'
        if _is_login_url(result.url):
            return {'status': 'auth'}
        text = result.text or ''
        if 'attendance_already_submitted' in text:
            return {'status': 'already'}
        if 'attendance.php' in (result.url or ''):
            return {'status': 'failed'}
        return {'status': 'marked'}
    except Exception as e:
        _log_error("attendance: mark failed", exc=e)
        return {'status': 'error'}


def _status_from_text(text: str) -> str:
    """Возвращает статус по тексту ячейки ('' если не распознан)."""
    for pattern, status in _STATUS_RULES:
        if pattern.search(text or ''):
            return status
    return ''


def _cell_grade(cell: str):
    """Извлекает (grade_text, grade_num) из ячейки оценки.

    Ячейки с процентами и весами игнорируются — раньше именно они
    часто попадали в «оценку» (последняя числовая колонка справа).
    """
    if not cell:
        return "—", None
    clean = cell.strip()
    if not clean or clean in ('-', '—', '–'):
        return "—", None
    if '%' in clean or re.search(r'вес|weight', clean, re.IGNORECASE):
        return "—", None
    m = re.fullmatch(r'\s*(\d+(?:[.,]\d+)?)\s*(?:/\s*(\d+(?:[.,]\d+)?))?\s*(?:\(.*\))?\s*', clean)
    if not m:
        # Текстовые оценки: «Зачтено», «Отлично», «Хорошо», …
        low = clean.lower()
        if re.search(r'не\s*зач[е]?т', low.replace('ё', 'е')):
            return "Не зачтено", None
        words = (
            ('неудовлетворительно', 'Неудовлетворительно', 2.0),
            ('удовлетворительно', 'Удовлетворительно', 3.0),
            ('отлично', 'Отлично', 5.0),
            ('хорошо', 'Хорошо', 4.0),
            ('зачёт', 'Зачтено', None),
            ('зачет', 'Зачтено', None),
            ('зачтено', 'Зачтено', None),
        )
        for needle, text, num in words:
            if needle in low:
                return text, num
        return "—", None
    num = m.group(1).replace(',', '.')
    grade_text = clean.replace(',', '.')
    try:
        return grade_text, float(num)
    except ValueError:
        return grade_text, None


_ASSIGN_HREF_RE = re.compile(r'/mod/assign/view\.php\?id=\d+')
_ASSIGN_ID_RE = re.compile(r'id=(\d+)')
_GRADE_HEADER_RE = re.compile(r'оценк|итог|балл|\bgrade\b')
_STATUS_HEADER_RE = re.compile(r'статус|\bstatus\b')


def _parse_gradebook_bs4(html: str) -> dict:
    """Парсит таблицу оценок на /grade/report/overview/index.php.

    Возвращает {assign_id: {name, status, grade, grade_num}}.
    Колонка оценки определяется по заголовку таблицы, а не «первое
    число справа»: иначе вес работы или процент становились оценкой.
    """
    bs4_cls = _get_bs4()
    if bs4_cls is None:
        return {}
    try:
        soup = bs4_cls(html, 'lxml')
    except Exception as e:
        _log_error("bs4: failed to parse gradebook", exc=e)
        return {}

    result = {}
    for table in soup.find_all('table'):
        grade_idx = None
        status_idx = None
        for tr in table.find_all('tr'):
            link = tr.find('a', href=_ASSIGN_HREF_RE)
            if not link:
                ths = tr.find_all('th')
                if ths:
                    headers = [_clean_html(th.get_text(' ', strip=True)).lower() for th in ths]
                    grade_idx = None
                    status_idx = None
                    for i, h in enumerate(headers):
                        if grade_idx is None and _GRADE_HEADER_RE.search(h):
                            grade_idx = i
                        if status_idx is None and _STATUS_HEADER_RE.search(h):
                            status_idx = i
                continue

            m = _ASSIGN_ID_RE.search(link.get('href', ''))
            if not m:
                continue
            aid = m.group(1)
            aname = _clean_html(link.get_text(' ', strip=True))
            cells = [_clean_html(cell.get_text(' ', strip=True)) for cell in tr.find_all(['th', 'td'], recursive=False)]
            if not cells:
                continue

            grade_text, grade_num = "—", None
            if grade_idx is not None and grade_idx < len(cells):
                grade_text, grade_num = _cell_grade(cells[grade_idx])
            if grade_num is None and grade_text == "—":
                # Fallback без заголовков: справа налево, пропуская
                # проценты, веса и текстовые статусы.
                for c in reversed(cells):
                    g_text, g_num = _cell_grade(c)
                    if g_num is not None:
                        grade_text, grade_num = g_text, g_num
                        break

            status = ''
            if status_idx is not None and status_idx < len(cells):
                status = _status_from_text(cells[status_idx])
            if not status:
                # Первая ячейка — название работы (в нём бывает «(не сдано)»),
                # ячейку оценки тоже не считаем статусом.
                for idx, c in enumerate(cells):
                    if idx == 0 or idx == grade_idx:
                        continue
                    if grade_text != "—" and c == grade_text:
                        continue
                    status = _status_from_text(c)
                    if status:
                        break
            if not status and grade_text != "—":
                status = _status_from_text(grade_text)
            if not status:
                status = 'Сдано' if (grade_num is not None or grade_text != "—") else 'Не сдано'
            status = _normalize_grade_status(status, grade_text, grade_num)

            result[aid] = {
                "name": aname,
                "status": status,
                "grade": grade_text,
                "grade_num": grade_num,
            }
    return result


def _parse_gradebook_regex(html: str) -> dict:
    """Fallback, если bs4/lxml не установлены."""
    result = {}
    tr_pattern = re.compile(r'<tr[^>]*>(.*?)</tr>', re.IGNORECASE | re.DOTALL)
    for tr_match in tr_pattern.finditer(html):
        tr_html = tr_match.group(1)
        assign_link = re.search(
            r'href="[^"]*?/mod/assign/view\.php\?id=(\d+)"[^>]*>(.*?)</a>',
            tr_html, re.IGNORECASE | re.DOTALL,
        )
        if not assign_link:
            continue
        aid = assign_link.group(1)
        aname = _clean_html(assign_link.group(2))
        tds = re.findall(r'<td[^>]*>(.*?)</td>', tr_html, re.IGNORECASE | re.DOTALL)
        cells = [_clean_html(td) for td in tds]

        grade_text, grade_num = "—", None
        for c in reversed(cells):
            g_text, g_num = _cell_grade(c)
            if g_num is not None:
                grade_text, grade_num = g_text, g_num
                break

        status = ''
        for idx, c in enumerate(cells):
            if idx == 0:
                continue
            if grade_text != "—" and c == grade_text:
                continue
            status = _status_from_text(c)
            if status:
                break
        if not status:
            status = 'Сдано' if (grade_num is not None or grade_text != "—") else 'Не сдано'
        status = _normalize_grade_status(status, grade_text, grade_num)

        result[aid] = {
            "name": aname,
            "status": status,
            "grade": grade_text,
            "grade_num": grade_num,
        }
    return result


def _parse_gradebook(html: str) -> dict:
    """Пытается BS4, падает на регэксп."""
    if _get_bs4() is not None:
        parsed = _parse_gradebook_bs4(html)
        # Если BS4 вернул пусто, а регэксп что-то находит — вероятно,
        # вёрстка нестандартная. Не смешиваем результаты: если BS4
        # нашёл хоть что-то, доверяем ему.
        if parsed:
            return parsed
    return _parse_gradebook_regex(html)


# ============================================================
#  ЭНДПОИНТЫ
# ============================================================

@moodle_bp.route('/api/moodle/status', methods=['GET'])
@limiter.limit("60 per minute")
def get_status():
    has_cache = _has_valid_cache()
    if not os.path.exists(COOKIES_FILE):
        if _try_auto_relogin(_current_auth_gen()):
            return jsonify({"logged_in": True, "has_cache": has_cache, "renewed": True})
        return jsonify({"logged_in": False, "has_cache": has_cache})
    my_auth_gen = _current_auth_gen()
    session = _get_session()
    try:
        r = session.get(f"{MOODLE_URL}/my/", timeout=10)
        final_url = (r.url or '').lower()
        if "auth.sevsu.ru" in final_url or "login/index.php" in final_url:
            if _try_auto_relogin(my_auth_gen):
                return jsonify({"logged_in": True, "has_cache": has_cache, "renewed": True})
            _clear_cookies_file(expected_gen=my_auth_gen)
            return jsonify({"logged_in": False, "has_cache": has_cache})
        return jsonify({"logged_in": True, "has_cache": has_cache})
    except Exception as e:
        _log_error("status check failed", exc=e)
        return jsonify({"logged_in": False, "has_cache": has_cache, "offline": True})
    finally:
        session.close()

@moodle_bp.route('/api/moodle/login', methods=['POST'])
@limiter.limit("15 per minute")
def login():
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Некорректный запрос"}), 400
    username = data.get('username')
    password = data.get('password')
    if not isinstance(username, str) or not isinstance(password, str) or not username.strip() or not password:
        return jsonify({"error": "Введите логин и пароль"}), 400
    username = username.strip()

    my_gen = _current_auth_gen()
    ok, err, code = _perform_sso_login(username, password, expected_gen=my_gen, persist_creds=True)
    if not ok:
        return jsonify({"error": err}), code
    return jsonify({"success": True})

@moodle_bp.route('/api/moodle/logout', methods=['POST'])
def logout():
    global _cancel_scrape, _auth_generation
    set_auto_attendance_enabled(False)
    with _auth_lock:
        _cancel_scrape = True
        _cancel_event.set()
        _auth_generation += 1
        _clear_saved_creds_unlocked()
        for file in [COOKIES_FILE, CACHE_FILE]:
            if os.path.exists(file):
                try:
                    os.remove(file)
                except OSError:
                    pass
    return jsonify({"success": True})

@moodle_bp.route('/api/moodle/cancel', methods=['POST'])
def cancel_moodle_scrape():
    global _cancel_scrape
    _cancel_scrape = True
    _cancel_event.set()
    return jsonify({"success": True})

def run_auto_attendance_for_subject(subject):
    """Выполняет попытку автоотметки «Присутствовал» по предмету.

    Возвращает (payload_dict, http_status). Используется и HTTP-ручкой,
    и фоновым потоком, чтобы автоотметка работала при свёрнутом окне в трее.
    """
    if not os.path.exists(COOKIES_FILE):
        if not _try_auto_relogin(_current_auth_gen()):
            return {"error": "Нужно войти в Pro-режим", "status": "auth"}, 401

    my_auth_gen = _current_auth_gen()
    session = _get_session()
    try:
        auth_state = _session_is_authenticated(session)
        if auth_state is False:
            if _try_auto_relogin(my_auth_gen):
                session.close()
                my_auth_gen = _current_auth_gen()
                session = _get_session()
                auth_state = _session_is_authenticated(session)
            if auth_state is False:
                _clear_cookies_file(expected_gen=my_auth_gen)
                return {"error": "Сессия Moodle истекла — войдите заново",
                        "status": "auth"}, 401
        if auth_state is None:
            return {"error": "Нет связи с Moodle", "status": "network"}, 503

        urls = []
        seen_urls = set()
        subject_key = _normalize_key(subject)
        if not subject_key:
            return {"error": "Нужен предмет", "status": "bad_request"}, 400
        try:
            if os.path.exists(CACHE_FILE):
                with open(CACHE_FILE, 'r', encoding='utf-8') as f:
                    cache = json.load(f)
                for course in cache.get('data', []) or []:
                    if not isinstance(course, dict):
                        continue
                    course_name = str(course.get('name') or '')
                    course_key = _normalize_key(course_name)
                    for att in (course.get('attendance') or []):
                        url = att.get('url') if isinstance(att, dict) else ''
                        if _attendance_url_ok(url) and url not in seen_urls:
                            seen_urls.add(url)
                            urls.append((url, course_key))
        except Exception as e:
            _log_error("attendance: failed to read cache", exc=e)

        if not urls:
            return {"status": "no_attendance"}, 200

        # Отмечаем только курс, соответствующий текущему предмету.
        # Сканировать чужие курсы нельзя: у них может быть открыта
        # своя сессия, и тогда отметка уйдёт не туда.
        if subject_key:
            urls = [
                pair for pair in urls
                if _course_matches_subject(pair[1], subject_key)
            ]
            if not urls:
                return {"status": "no_open"}, 200

        deadline = time.monotonic() + 20
        saw_unavailable = False
        now = _now_moscow()
        for url, _ in urls[:30]:
            if time.monotonic() > deadline:
                break
            result = _mark_attendance(
                session, url, enforce_window=True, now=now,
            )
            status = result.get('status')
            if status == 'auth':
                _clear_cookies_file(expected_gen=my_auth_gen)
                return {"error": "Сессия Moodle истекла — войдите заново",
                        "status": "auth"}, 401
            if status in ('marked', 'already'):
                return {"status": status}, 200
            if status == 'outside_window':
                # У одного предмета может быть несколько активностей
                # посещаемости; проверяем следующую, а не сдаёмся сразу.
                saw_unavailable = True
                continue
            if status in ('unavailable', 'no_session'):
                saw_unavailable = True
        if saw_unavailable:
            return {"status": "unavailable"}, 200
        return {"status": "no_open"}, 200
    finally:
        session.close()


_auto_att_lock = threading.Lock()
_auto_att_stop = threading.Event()
_auto_att_thread = None
_auto_att_state = {
    "enabled": False,
    "group": "",
    "subgroup": "0",
    "done_keys": set(),
    "notified_keys": set(),
    "unavailable_keys": set(),
    "marked_log": [],
    "attempts": {},
    "last_event": None,
    "next_check_at": "",
    "next_pair_lesson": "",
}
_AUTO_ATT_INTERVAL_SEC = 20.0
_AUTO_ATT_RETRY_SEC = 30.0
_AUTO_ATT_MAX_SLEEP_SEC = 3600.0
_AUTO_ATT_COOLDOWN_SEC = 30.0


def _auto_att_state_file():
    return os.path.join(DATA_DIR, "auto_attendance_state.json")


def _load_auto_att_today_log(today_str):
    path = _auto_att_state_file()
    if not os.path.isfile(path):
        return set(), []
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        if not isinstance(raw, dict) or raw.get("date") != today_str:
            return set(), []
        items = raw.get("marked") if isinstance(raw.get("marked"), list) else []
        done = {str(x.get("key")) for x in items if isinstance(x, dict) and x.get("key")}
        return done, [x for x in items if isinstance(x, dict)]
    except Exception:
        return set(), []


def _save_auto_att_today_log(today_str, marked_log):
    try:
        _atomic_write_json(_auto_att_state_file(), {
            "date": today_str,
            "marked": marked_log[-50:],
        })
    except Exception:
        pass


def _find_current_pair_for_auto_attendance(items, today_str, now_minutes):
    if not isinstance(items, list) or not today_str or now_minutes is None:
        return None
    for item in items:
        if not isinstance(item, dict) or item.get("is_event") or item.get("date") != today_str:
            continue
        parts = re.split(r'\s*[-–—]\s*', str(item.get("time_range") or ''))
        start = _parse_hhmm(parts[0]) if parts else None
        if start is None:
            continue
        end = _parse_hhmm(parts[1]) if len(parts) > 1 else None
        if start <= now_minutes <= start + 15 and (end is None or start < end):
            return item
    return None


def _compute_next_auto_att_sleep(items, cur_now, done_keys, unavailable_keys):
    """Вычисляет, сколько секунд спать до следующей пары/попытки отметки."""
    today_str = cur_now.strftime("%Y-%m-%d")
    now_minutes = cur_now.hour * 60 + cur_now.minute
    now_sec = cur_now.hour * 3600 + cur_now.minute * 60 + cur_now.second

    # 1) Проверяем, есть ли прямо сейчас активная пара, по которой ещё нужно отметиться.
    cur_pair = _find_current_pair_for_auto_attendance(items, today_str, now_minutes)
    if cur_pair:
        lesson = str(cur_pair.get("lesson") or "").strip()
        start_part = re.split(r'\s*[-–—]\s*', str(cur_pair.get("time_range") or ''))[0].strip()
        cur_key = f"{cur_pair.get('date')}|{start_part}|{lesson}"
        if cur_key not in done_keys and cur_key not in unavailable_keys:
            return _AUTO_ATT_RETRY_SEC, f"{today_str} {start_part}", lesson

    # 2) Иначе ищем ближайшую будущую пару (не отмеченную) и спим ровно до её начала.
    nearest_dt = None
    nearest_lesson = ""
    for item in (items or []):
        if not isinstance(item, dict) or item.get("is_event"):
            continue
        d_str = str(item.get("date") or "").strip()
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", d_str):
            continue
        parts = re.split(r'\s*[-–—]\s*', str(item.get("time_range") or ''))
        start = _parse_hhmm(parts[0]) if parts else None
        if start is None:
            continue
        lesson = str(item.get("lesson") or "").strip()
        start_part = f"{start // 60:02d}:{start % 60:02d}"
        key = f"{d_str}|{start_part}|{lesson}"
        if key in done_keys or key in unavailable_keys:
            continue
        try:
            cand_dt = datetime.strptime(f"{d_str} {start_part}", "%Y-%m-%d %H:%M")
        except ValueError:
            continue
        if cand_dt <= cur_now:
            continue
        if nearest_dt is None or cand_dt < nearest_dt:
            nearest_dt = cand_dt
            nearest_lesson = lesson

    if nearest_dt is not None:
        delta = max(1.0, (nearest_dt - cur_now).total_seconds())
        sleep_s = min(_AUTO_ATT_MAX_SLEEP_SEC, delta)
        label = nearest_dt.strftime("%Y-%m-%d %H:%M")
        return sleep_s, label, nearest_lesson

    # Если будущих пар в кэше нет — спим до 1 часа (перепроверка обновлений расписания).
    _ = now_sec
    return _AUTO_ATT_MAX_SLEEP_SEC, "", ""


def _default_auto_att_toast(title, body):
    try:
        from Prilozhtnie import notification_service
        notification_service._show_windows_toast(title, body)
    except Exception:
        pass


def _default_auto_att_schedule(group, subgroup):
    from Prilozhtnie import notification_service
    if not group:
        ns = notification_service.read_settings()
        group = ns.get("group") or ""
        subgroup = ns.get("subgroup") or subgroup or "0"
    if not group:
        return []
    return notification_service._default_schedule_loader(group, subgroup)


def _auto_att_record_event(status, message, notifier=None):
    ev = {"ts": time.time(), "status": status, "message": message}
    with _auto_att_lock:
        _auto_att_state["last_event"] = ev
    if message:
        fn = notifier if callable(notifier) else _default_auto_att_toast
        try:
            fn("Ежедневник СевГУ · Автопосещаемость", message)
        except Exception:
            pass


def auto_attendance_tick(now=None, schedule_loader=None, marker=None, notifier=None):
    """Одна проверка фоновой автоотметки. Возвращает статус или None."""
    with _auto_att_lock:
        if not _auto_att_state["enabled"]:
            return None
        group = _auto_att_state["group"]
        subgroup = _auto_att_state["subgroup"]

    loader = schedule_loader if callable(schedule_loader) else _default_auto_att_schedule
    try:
        items = loader(group, subgroup)
    except Exception as e:
        _log_error("attendance bg: schedule load failed", exc=e)
        return None

    cur_now = now or _now_moscow()
    today_str = cur_now.strftime("%Y-%m-%d")
    now_minutes = cur_now.hour * 60 + cur_now.minute

    # Подгружаем учёт отметок за сегодня (если перезапускали приложение в тот же день)
    if schedule_loader is None:
        disk_done, disk_log = _load_auto_att_today_log(today_str)
        if disk_done:
            with _auto_att_lock:
                _auto_att_state["done_keys"].update(disk_done)
                if not _auto_att_state["marked_log"] and disk_log:
                    _auto_att_state["marked_log"] = disk_log

    pair = _find_current_pair_for_auto_attendance(items, today_str, now_minutes)
    status = None
    if pair:
        lesson = str(pair.get("lesson") or "").strip()
        start_part = re.split(r'\s*[-–—]\s*', str(pair.get("time_range") or ''))[0].strip()
        key = f"{pair.get('date')}|{start_part}|{lesson}"
        now_ts = time.time()

        should_try = False
        with _auto_att_lock:
            if not _auto_att_state["enabled"]:
                return None
            if key not in _auto_att_state["done_keys"] and key not in _auto_att_state["unavailable_keys"]:
                last_try = _auto_att_state["attempts"].get(key, 0.0)
                if now_ts - last_try >= _AUTO_ATT_COOLDOWN_SEC:
                    _auto_att_state["attempts"][key] = now_ts
                    should_try = True

        if should_try:
            mark_fn = marker if callable(marker) else run_auto_attendance_for_subject
            try:
                payload, code = mark_fn(lesson)
            except Exception as e:
                _log_error("attendance bg: marker error", exc=e)
                payload, code = {"status": "error"}, 500

            status = (payload or {}).get("status") if isinstance(payload, dict) else ""
            if status in ("marked", "already"):
                entry = {
                    "key": key,
                    "lesson": lesson,
                    "time": start_part,
                    "status": status,
                    "ts": time.time(),
                }
                with _auto_att_lock:
                    _auto_att_state["done_keys"].add(key)
                    if not any(x.get("key") == key for x in _auto_att_state["marked_log"]):
                        _auto_att_state["marked_log"].append(entry)
                    log_copy = list(_auto_att_state["marked_log"])
                if schedule_loader is None:
                    _save_auto_att_today_log(today_str, log_copy)
                msg = (
                    f"✅ Посещаемость проставлена: {lesson}"
                    if status == "marked"
                    else f"ℹ️ Посещаемость уже проставлена: {lesson}"
                )
                _auto_att_record_event(status, msg, notifier=notifier)
            elif status == "auth" or code == 401:
                with _auto_att_lock:
                    _auto_att_state["enabled"] = False
                    _auto_att_state["next_check_at"] = ""
                    _auto_att_state["next_pair_lesson"] = ""
                _auto_att_record_event("auth", "⚠️ Сессия Moodle истекла — войдите в Pro-режим заново", notifier=notifier)
                return status
            elif status == "unavailable":
                should_notify = False
                with _auto_att_lock:
                    _auto_att_state["unavailable_keys"].add(key)
                    if key not in _auto_att_state["notified_keys"]:
                        _auto_att_state["notified_keys"].add(key)
                        should_notify = True
                if should_notify:
                    _auto_att_record_event("unavailable", "ℹ️ «Присутствовал» уже недоступен — окно отметки закрыто", notifier=notifier)
            elif status == "network" or code == 503:
                should_notify = False
                with _auto_att_lock:
                    if key not in _auto_att_state["notified_keys"]:
                        _auto_att_state["notified_keys"].add(key)
                        should_notify = True
                if should_notify:
                    _auto_att_record_event("network", "⚠️ Нет связи с Moodle — автоотметка ждёт", notifier=notifier)

    with _auto_att_lock:
        done_copy = set(_auto_att_state["done_keys"])
        unavail_copy = set(_auto_att_state["unavailable_keys"])
    sleep_sec, next_label, next_lesson = _compute_next_auto_att_sleep(items, cur_now, done_copy, unavail_copy)
    with _auto_att_lock:
        _auto_att_state["next_check_at"] = next_label
        _auto_att_state["next_pair_lesson"] = next_lesson
        _auto_att_state["_next_sleep_sec"] = sleep_sec
    return status


def _auto_att_loop():
    while not _auto_att_stop.is_set():
        with _auto_att_lock:
            active = _auto_att_state["enabled"]
        if not active:
            return
        try:
            auto_attendance_tick()
        except Exception as e:
            _log_error("attendance bg: tick failed", exc=e)
        with _auto_att_lock:
            if not _auto_att_state["enabled"]:
                return
            wait_sec = float(_auto_att_state.get("_next_sleep_sec") or _AUTO_ATT_INTERVAL_SEC)
        wait_sec = max(5.0, min(_AUTO_ATT_MAX_SLEEP_SEC, wait_sec))
        if _auto_att_stop.wait(wait_sec):
            return


def get_auto_attendance_state():
    with _auto_att_lock:
        return {
            "ok": True,
            "enabled": bool(_auto_att_state["enabled"]),
            "group": _auto_att_state["group"],
            "subgroup": _auto_att_state["subgroup"],
            "done_count": len(_auto_att_state["done_keys"]),
            "marked_today": list(_auto_att_state["marked_log"]),
            "next_check_at": _auto_att_state.get("next_check_at") or "",
            "next_pair_lesson": _auto_att_state.get("next_pair_lesson") or "",
            "last_event": _auto_att_state["last_event"],
        }


def set_auto_attendance_enabled(enabled, group=None, subgroup=None, start_worker=True):
    global _auto_att_thread
    on = bool(enabled)
    with _auto_att_lock:
        _auto_att_state["enabled"] = on
        if group is not None and str(group).strip():
            _auto_att_state["group"] = str(group).strip()
        if subgroup is not None and str(subgroup).strip() != "":
            _auto_att_state["subgroup"] = str(subgroup).strip()
        if on:
            today_str = _now_moscow().strftime("%Y-%m-%d")
            disk_done, disk_log = _load_auto_att_today_log(today_str)
            _auto_att_state["done_keys"].clear()
            _auto_att_state["done_keys"].update(disk_done)
            _auto_att_state["marked_log"] = disk_log
            _auto_att_state["notified_keys"].clear()
            _auto_att_state["unavailable_keys"].clear()
            _auto_att_state["attempts"].clear()
            _auto_att_stop.clear()
        else:
            _auto_att_state["next_check_at"] = ""
            _auto_att_state["next_pair_lesson"] = ""
            _auto_att_stop.set()
    if on and start_worker:
        if _auto_att_thread is None or not _auto_att_thread.is_alive():
            _auto_att_thread = threading.Thread(
                target=_auto_att_loop, name="ezh-auto-attendance", daemon=True
            )
            _auto_att_thread.start()
    return get_auto_attendance_state()


def stop_auto_attendance_worker():
    with _auto_att_lock:
        _auto_att_state["enabled"] = False
    _auto_att_stop.set()
    t = _auto_att_thread
    if t is not None and t.is_alive() and threading.current_thread() is not t:
        t.join(timeout=1.5)


@moodle_bp.route('/api/moodle/attendance/auto/config', methods=['GET', 'POST'])
@limiter.limit("60 per minute")
def auto_attendance_config():
    if request.method == 'POST':
        data = request.get_json(silent=True) or {}
        if not isinstance(data, dict):
            return jsonify({"error": "Некорректный запрос"}), 400
        enabled = bool(data.get("enabled", False))
        group = data.get("group")
        subgroup = data.get("subgroup")
        return jsonify(set_auto_attendance_enabled(enabled, group=group, subgroup=subgroup))
    return jsonify(get_auto_attendance_state())


@moodle_bp.route('/api/moodle/attendance/auto', methods=['POST'])
@limiter.limit("30 per minute")
def auto_mark_attendance():
    """Автоотметка «Присутствовал» с началом пары.

    Сканирует активности из кэша и отправляет ту же форму самоотметки,
    что и студент в Moodle. Доступность кнопки и статусов определяет
    сам Moodle — обходить его ограничения мы не пытаемся.
    """
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Некорректный запрос", "status": "bad_request"}), 400
    payload, code = run_auto_attendance_for_subject(data.get('subject'))
    return jsonify(payload), code

@moodle_bp.route('/api/moodle/stats', methods=['GET'])
def get_stats():
    global _cancel_scrape
    force = request.args.get('force') == '1'
    only_course_id = (request.args.get('course_id') or '').strip()
    if only_course_id and not only_course_id.isdigit():
        return jsonify({"error": "Некорректный курс"}), 400

    cached_data = None
    if os.path.exists(CACHE_FILE):
        try:
            with open(CACHE_FILE, "r", encoding="utf-8") as f:
                cached_data = json.load(f)
        except Exception as e:
            _log_error("failed to read stats cache", exc=e)

    cached_ts = _cached_timestamp(cached_data)

    def _cached_response(stale=False, reason=''):
        return jsonify({
            "data": _normalize_stats_data(cached_data.get("data", [])) if isinstance(cached_data, dict) else [],
            "timestamp": cached_ts,
            "stale": stale,
            "reason": reason,
        })

    cache_age = None
    if isinstance(cached_data, dict):
        if cached_ts:
            cache_age = time.time() - cached_ts
    cache_fresh = cache_age is not None and 0 <= cache_age < STATS_CACHE_TTL

    # Без принудительного обновления всегда отдаём сохранённый кэш,
    # даже устаревший: Pro-режим должен показывать последние данные
    # с сайта, не дёргая Moodle при каждом входе.
    if not force:
        if cached_data:
            return _cached_response(stale=not cache_fresh, reason='cache')
        return jsonify({"data": [], "timestamp": 0, "stale": True, "empty": True})

    if not _scrape_lock.acquire(blocking=False):
        if cached_data:
            return _cached_response(stale=True, reason='busy')
        return jsonify({"error": "Обновление уже выполняется, подождите"}), 429

    with _auth_lock:
        _cancel_scrape = False
        _cancel_event.clear()
        my_auth_gen = _auth_generation
    session = None
    had_errors = False

    try:
        session = _get_session()
        r_my = session.get(f"{MOODLE_URL}/my/", timeout=15)
        r_my.raise_for_status()
        if _is_login_url(r_my.url):
            if _try_auto_relogin(my_auth_gen):
                session.close()
                with _auth_lock:
                    _cancel_scrape = False
                    _cancel_event.clear()
                    my_auth_gen = _auth_generation
                session = _get_session()
                r_my = session.get(f"{MOODLE_URL}/my/", timeout=15)
                r_my.raise_for_status()
            if _is_login_url(r_my.url):
                _clear_cookies_file(expected_gen=my_auth_gen)
                return jsonify({"error": "Сессия устарела"}), 401

        # --- 1. Получаем список курсов ---
        courses = []
        courses_api_ok = False
        sesskey_match = re.search(r'"sesskey":"([^"]+)"', r_my.text)
        sesskey = sesskey_match.group(1) if sesskey_match else ""

        if sesskey:
            _random_sleep(0.3, 0.75)
            api_url = f"{MOODLE_URL}/lib/ajax/service.php?sesskey={sesskey}&info=core_course_get_enrolled_courses_by_timeline_classification"
            payload = [{"index": 0, "methodname": "core_course_get_enrolled_courses_by_timeline_classification", "args": {"offset": 0, "limit": 0, "classification": "all", "sort": "fullname"}}]
            try:
                r_api = session.post(api_url, json=payload, timeout=15)
                r_api.raise_for_status()
                api_data = r_api.json()
                if isinstance(api_data, list) and api_data and isinstance(api_data[0], dict) and not api_data[0].get('error'):
                    courses_api_ok = True
                    raw_courses = api_data[0].get('data', {}).get('courses', [])
                    for c in raw_courses:
                        courses.append({"id": str(c['id']), "name": c['fullname']})
            except Exception as e:
                _log_error("stats: AJAX course list failed", exc=e)
                had_errors = True

        if not courses:
            course_pattern = re.compile(
                r'<a[^>]+href="[^"]*?/course/view\.php\?id=(\d+)"[^>]*>(.*?)</a>',
                re.IGNORECASE | re.DOTALL,
            )
            seen_courses = set()
            for match in course_pattern.finditer(r_my.text):
                cid = match.group(1)
                name = _clean_html(match.group(2))
                if name and len(name) > 3 and cid not in seen_courses:
                    seen_courses.add(cid)
                    courses.append({"id": cid, "name": name})
            if courses:
                courses_api_ok = True
                had_errors = False

        if only_course_id:
            courses = [c for c in courses if str(c.get('id')) == only_course_id]
            if not courses and isinstance(cached_data, dict):
                for c in cached_data.get('data', []) or []:
                    if isinstance(c, dict) and str(c.get('id')) == only_course_id:
                        courses = [{"id": str(c.get('id')), "name": c.get('name') or 'Предмет'}]
                        break
            if not courses:
                return jsonify({"error": "Предмет не найден в Moodle"}), 404

        if not courses:
            if not courses_api_ok:
                # Не смогли понять страницу — не выдаём это за «нет курсов».
                if cached_data:
                    return _cached_response(stale=True, reason='no_courses')
                return jsonify({"error": "Не удалось получить список курсов Moodle"}), 502
            return jsonify({"data": [], "timestamp": time.time(), "empty": True})

        # --- 2. Дедлайны из Календаря ---
        calendar_deadlines = {}
        if sesskey:
            _random_sleep(0.3, 0.8)
            course_ids = []
            for c in courses:
                try:
                    course_ids.append(int(c['id']))
                except (KeyError, TypeError, ValueError):
                    continue
            api_url = f"{MOODLE_URL}/lib/ajax/service.php?sesskey={sesskey}&info=core_calendar_get_action_events_by_courses"
            payload = [{"index": 0, "methodname": "core_calendar_get_action_events_by_courses", "args": {"courseids": course_ids, "limitnum": 100}}]
            try:
                if not course_ids:
                    raise ValueError("no valid course ids")
                r_cal = session.post(api_url, json=payload, timeout=15)
                cal_data = r_cal.json()
                if isinstance(cal_data, list) and cal_data and isinstance(cal_data[0], dict) and not cal_data[0].get('error'):
                    for ev in cal_data[0].get('data', {}).get('events', []):
                        if ev.get('modulename') not in ('assign', 'quiz'):
                            continue
                        # В событиях календаря instance — это id назначения
                        # (assign), а задания в курсе адресуются по cmid.
                        # Берём cmid из URL события, иначе дедлайны не
                        # находились вообще.
                        ev_url = str(ev.get('url') or '')
                        if not ev_url and isinstance(ev.get('action'), dict):
                            ev_url = str(ev['action'].get('url') or '')
                        id_match = re.search(r'/mod/(?:assign|quiz)/view\.php\?id=(\d+)', ev_url)
                        aid = id_match.group(1) if id_match else str(ev.get('instance') or '')
                        due_ts = ev.get('timesort') or ev.get('due')
                        if aid and due_ts:
                            try:
                                dt = datetime.fromtimestamp(
                                    float(due_ts), tz=timezone(timedelta(hours=3))
                                )
                            except (TypeError, ValueError, OSError):
                                continue
                            calendar_deadlines[aid] = {
                                "due": dt.strftime('%d.%m.%Y'),
                                "due_iso": dt.strftime('%Y-%m-%d'),
                            }
            except Exception as e:
                _log_error("stats: Calendar API failed", exc=e)

        # --- 3. Общая ведомость оценок (BS4 + fallback) ---
        gradebook_data = {}
        try:
            _random_sleep(0.35, 0.85)
            r_grade = session.get(f"{MOODLE_URL}/grade/report/overview/index.php", timeout=20)
            r_grade.raise_for_status()
            if _is_login_url(r_grade.url):
                had_errors = True
            else:
                gradebook_data = _parse_gradebook(r_grade.text)
        except Exception as e:
            _log_error("stats: gradebook request failed", exc=e)
            had_errors = True

        # --- 4. Гибридный сбор: идём по курсам, ищем пропущенные лабы ---
        act_pattern = re.compile(
            r'<a[^>]+href="[^"]*?/mod/(assign|quiz)/view\.php\?id=(\d+)"[^>]*>(.*?)</a>',
            re.IGNORECASE | re.DOTALL,
        )
        act_suffix_re = re.compile(r'\s+(Задание|Тест)$', re.IGNORECASE)
        att_pattern = re.compile(
            r'<a[^>]+href="[^"]*?/mod/attendance/view\.php\?id=(\d+)"[^>]*>(.*?)</a>',
            re.IGNORECASE | re.DOTALL,
        )
        result = []
        auth_redirects = 0
        last_course_idx = len(courses) - 1
        for idx, c in enumerate(courses):
            if _cancel_scrape or _auth_generation != my_auth_gen:
                return jsonify({"error": "Cancelled"}), 499

            c_res = {"id": c["id"], "name": c["name"], "assignments": [], "attendance": []}

            try:
                cr = session.get(f"{MOODLE_URL}/course/view.php?id={c['id']}", timeout=15)
                cr.raise_for_status()
            except Exception as e:
                _log_error(f"stats: course {c['id']} request failed", exc=e)
                had_errors = True
                continue
            if idx < last_course_idx:
                _random_sleep(cancelable=True)
            if _cancel_scrape or _auth_generation != my_auth_gen:
                return jsonify({"error": "Cancelled"}), 499
            if _is_login_url(cr.url):
                auth_redirects += 1
                had_errors = True
                continue

            seen_acts = set()

            for amatch in act_pattern.finditer(cr.text):
                mod_type = amatch.group(1).lower()
                mod_id = amatch.group(2)
                act_name = _clean_html(amatch.group(3))
                act_name = act_suffix_re.sub('', act_name)

                if not act_name or mod_id in seen_acts:
                    continue
                seen_acts.add(mod_id)

                act_res = {
                    "id": mod_id,
                    "type": mod_type,
                    "name": act_name,
                    "status": "—",
                    "grade": "—",
                    "due": "",
                    "due_iso": "",
                    "grade_num": None,
                }

                if mod_id in calendar_deadlines:
                    act_res["due"] = calendar_deadlines[mod_id]["due"]
                    act_res["due_iso"] = calendar_deadlines[mod_id]["due_iso"]

                if mod_type == "assign":
                    if mod_id in gradebook_data:
                        gb = gradebook_data[mod_id]
                        act_res["status"] = gb["status"]
                        act_res["grade"] = gb["grade"]
                        act_res["grade_num"] = gb["grade_num"]
                    else:
                        if _cancel_scrape or _auth_generation != my_auth_gen:
                            return jsonify({"error": "Cancelled"}), 499
                        _random_sleep()
                        try:
                            ar = session.get(f"{MOODLE_URL}/mod/assign/view.php?id={mod_id}", timeout=15)
                            ar.raise_for_status()
                        except Exception as e:
                            _log_error(f"stats: assign {mod_id} request failed", exc=e)
                            had_errors = True
                            c_res["assignments"].append(act_res)
                            continue
                        if _cancel_scrape or _auth_generation != my_auth_gen:
                            return jsonify({"error": "Cancelled"}), 499
                        if _is_login_url(ar.url):
                            had_errors = True
                            continue

                        if "submissiongraded" in ar.text or "Оценено" in ar.text:
                            act_res["status"] = "Сдано"
                        elif "submissionstatussubmitted" in ar.text or "Отправлено для оценивания" in ar.text:
                            act_res["status"] = "На проверке"
                        elif "submissionstatusnotsubmitted" in ar.text or "Не сдано" in ar.text:
                            act_res["status"] = "Не сдано"
                        elif "Черновик" in ar.text:
                            act_res["status"] = "Черновик"
                        else:
                            act_res["status"] = "Ожидает"

                        grade_match = re.search(
                            r'Оценка\s*</(?:th|td)>\s*<td[^>]*>(.*?)</td>',
                            ar.text, re.DOTALL | re.IGNORECASE,
                        )
                        if not grade_match:
                            grade_match = re.search(
                                r'class="[^"]*\bgrade\b[^"]*"[^>]*>(.*?)</td>',
                                ar.text, re.DOTALL | re.IGNORECASE,
                            )
                        if grade_match:
                            act_res["grade"], act_res["grade_num"] = _parse_grade_value(
                                grade_match.group(1)
                            )
                else:
                    act_res["status"] = "Тест"

                if mod_type == "assign":
                    # Свежий парсинг тоже должен трактовать «Сдано» без
                    # оценки как «Прикреплено», иначе бейдж и счётчик
                    # расходятся, а дедлайн не синхронизируется.
                    act_res["status"] = _normalize_grade_status(
                        act_res.get("status", ""),
                        act_res.get("grade", ""),
                        act_res.get("grade_num"),
                    )

                c_res["assignments"].append(act_res)

            # Посещаемость: ссылки на модули attendance в курсе.
            seen_att = set()
            for amatch in att_pattern.finditer(cr.text):
                att_id = amatch.group(1)
                att_name = _clean_html(amatch.group(2))
                if att_id in seen_att:
                    continue
                seen_att.add(att_id)
                c_res["attendance"].append({
                    "id": att_id,
                    "name": att_name or "Посещаемость",
                    "url": f"{MOODLE_URL}/mod/attendance/view.php?id={att_id}",
                })

            if c_res["assignments"] or c_res["attendance"]:
                result.append(c_res)

        # Все страницы курсов увели на вход — пытаемся возобновить сессию автоматически.
        if courses and auth_redirects == len(courses):
            if _try_auto_relogin(my_auth_gen):
                return jsonify({"error": "Сессия возобновлена, повторите обновление", "renewed": True}), 503
            _clear_cookies_file(expected_gen=my_auth_gen)
            return jsonify({"error": "Сессия устарела"}), 401

        # --- 5. Кэш ---
        ts = time.time()
        old_timestamps = {}
        old_timestamp = ts
        if isinstance(cached_data, dict):
            raw_ts = cached_data.get("course_timestamps")
            old_timestamps = raw_ts if isinstance(raw_ts, dict) else {}
            try:
                old_timestamp = float(cached_data.get("timestamp", ts) or ts)
            except (TypeError, ValueError):
                old_timestamp = ts

        def _cache_timestamps(items, fresh_ids):
            # Время обновления храним по каждому курсу: обновление одного
            # предмета не должно «освежать» остальные.
            return _course_timestamp_map(
                items, {str(i) for i in fresh_ids}, ts, old_timestamps, old_timestamp
            )

        if only_course_id:
            if not result and had_errors:
                return jsonify({"error": "Не удалось обновить предмет"}), 502
            base = cached_data.get('data', []) if isinstance(cached_data, dict) else []
            base = base if isinstance(base, list) else []
            new_item = result[0] if result else {
                "id": only_course_id,
                "name": next((c.get('name') for c in base if str(c.get('id')) == only_course_id), 'Предмет'),
                "assignments": [],
                "attendance": [],
            }
            merged = []
            replaced = False
            for c in base:
                if isinstance(c, dict) and str(c.get('id')) == only_course_id:
                    merged.append(new_item)
                    replaced = True
                else:
                    merged.append(c)
            if not replaced:
                merged.append(new_item)
            course_ts = _cache_timestamps(merged, {str(only_course_id)})
            # Верхний timestamp — время последнего обновления любых данных,
            # иначе после обновления одного предмета интерфейс показывает
            # старую дату и кажется, что ничего не обновилось.
            cache_ts = _latest_course_timestamp(course_ts, ts)
            try:
                with _auth_lock:
                    if _auth_generation != my_auth_gen or not os.path.exists(COOKIES_FILE):
                        return jsonify({"error": "Cancelled"}), 499
                    _atomic_write_json(
                        CACHE_FILE,
                        {
                            "timestamp": cache_ts,
                            "course_timestamps": course_ts,
                            "data": merged,
                            "partial": had_errors,
                        },
                    )
            except Exception as e:
                _log_error("stats: failed to write per-course cache", exc=e)
                return jsonify({"error": "Не удалось сохранить обновление"}), 500
            return jsonify({
                "data": _normalize_stats_data(merged),
                "timestamp": cache_ts,
                "course_timestamps": course_ts,
                "partial": had_errors,
                "course_id": only_course_id,
            })

        if not result and had_errors:
            if cached_data:
                return _cached_response(stale=True, reason='moodle')
            return jsonify({"error": "Не удалось загрузить данные Moodle"}), 502
        response_ts = ts
        if result or not had_errors:
            fresh_ids = {
                str(c.get("id")) for c in result
                if isinstance(c, dict) and c.get("id") is not None
            }
            if result and had_errors:
                # Частичный полный парсинг не должен выбрасывать курсы,
                # страницы которых временно не загрузились.
                result = _merge_partial_courses(result, cached_data)
            course_ts = _cache_timestamps(result, fresh_ids)
            response_ts = _latest_course_timestamp(course_ts, ts)
            try:
                with _auth_lock:
                    if _auth_generation != my_auth_gen or not os.path.exists(COOKIES_FILE):
                        return jsonify({"error": "Cancelled"}), 499
                    _atomic_write_json(
                        CACHE_FILE,
                        {
                            "timestamp": response_ts,
                            "course_timestamps": course_ts,
                            "data": result,
                            "partial": had_errors,
                        },
                    )
            except Exception as e:
                _log_error("stats: failed to write cache", exc=e)

        return jsonify({
            "data": _normalize_stats_data(result),
            "timestamp": response_ts,
            "course_timestamps": course_ts if (result or not had_errors) else {},
            "partial": had_errors,
        })

    except Exception as e:
        _log_error("stats: unhandled exception", exc=e)
        # Временный сбой сети не должен отбирать у пользователя уже
        # загруженную статистику.
        if cached_data:
            return _cached_response(stale=True, reason='network')
        return jsonify({"error": "Ошибка при загрузке статистики Moodle"}), 500
    finally:
        with _auth_lock:
            if _auth_generation == my_auth_gen:
                _cancel_scrape = False
                _cancel_event.clear()
        if session is not None:
            try:
                session.close()
            except Exception:
                pass
        _scrape_lock.release()