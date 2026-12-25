"""Общие утилиты: валидаторы, mtime-кэш JSON-файлов, троттлинг синхронизации."""
import hashlib
import os
import re
import json
import time
import tempfile
import threading
from datetime import datetime

from . import runtime


# ============================================================
#  ВАЛИДАЦИЯ
# ============================================================

_VALID_SUBGROUPS = frozenset(("0", "1", "2"))
_GROUP_RE = re.compile(r'^[A-Za-zА-Яа-яЁё0-9/._\-]{1,96}$')
_SLUG_RE = re.compile(r'^[a-z0-9](?:[a-z0-9\-]{0,80}[a-z0-9])?$')

_FORBIDDEN_CHARS = str.maketrans({
    '/': '_', '\\': '_', ':': '_', '*': '_', '?': '_',
    '"': '_', '<': '_', '>': '_', '|': '_'
})


def validate_subgroup(raw) -> str:
    s = str(raw if raw is not None else "0").strip()
    return s if s in _VALID_SUBGROUPS else "0"


_GROUP_DASH_MAP = str.maketrans({
    '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-',
    '\u2014': '-', '\u2015': '-', '\u2212': '-',
    '\u00a0': ' ', '\u200b': '', '\ufeff': '',
})


def validate_group(raw) -> str:
    s = str(raw or "").translate(_GROUP_DASH_MAP).strip()
    if not s:
        raise ValueError("group required")
    if len(s) > 96:
        raise ValueError("group too long")
    if ".." in s or s.startswith("/") or s.endswith("/"):
        raise ValueError("invalid group format")
    if not _GROUP_RE.match(s):
        raise ValueError("invalid group format")
    return s


def validate_slug(raw) -> str:
    s = str(raw or "").strip().lower()
    if not _SLUG_RE.match(s):
        raise ValueError("invalid slug")
    return s


# ------------------------------------------------------------
#  ДАТА / ВРЕМЯ / ПОВТОРЕНИЕ
# ------------------------------------------------------------
#  Раньше custom_schedule принимал от клиента любые строки:
#  base_date="", time_range="без времени", recurrence="иногда".
#  Такая запись сохранялась в БД, но никогда не попадала в календарь
#  и ломала сортировку/рендер. Теперь формат проверяется на входе.
# ------------------------------------------------------------

_DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')
_TIME_RANGE_RE = re.compile(r'^(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})$')
_VALID_RECURRENCE = frozenset(("none", "weekly", "biweekly"))


def validate_date(raw, strict: bool = True) -> str:
    s = str(raw or "").strip()
    if not _DATE_RE.match(s):
        if strict:
            raise ValueError("invalid date")
        return ""
    try:
        datetime.strptime(s, "%Y-%m-%d")
    except ValueError:
        if strict:
            raise ValueError("invalid date")
        return ""
    return s


def validate_time_range(raw) -> str:
    """Нормализует «8:30 - 10:00» → «08:30 - 10:00» и проверяет порядок."""
    s = str(raw or "").strip()
    m = _TIME_RANGE_RE.match(s)
    if not m:
        raise ValueError("invalid time range")
    h1, m1, h2, m2 = (int(x) for x in m.groups())
    if not (0 <= h1 <= 23 and 0 <= m1 <= 59 and 0 <= h2 <= 24 and 0 <= m2 <= 59):
        raise ValueError("invalid time range")
    if (h1, m1) >= (h2, m2) or (h2, m2) > (24, 0):
        raise ValueError("time range must be positive")
    # ICS не допускает времени 24:00 (T240000): конечная граница
    # «до полуночи» записывается как 23:59.
    if (h2, m2) == (24, 0):
        h2, m2 = 23, 59
        if (h1, m1) >= (h2, m2):
            raise ValueError("time range must be positive")
    return f"{h1:02d}:{m1:02d} - {h2:02d}:{m2:02d}"


def validate_recurrence(raw) -> str:
    s = str(raw or "none").strip().lower()
    return s if s in _VALID_RECURRENCE else "none"


def validate_exceptions(raw) -> str:
    """Список ISO-дат исключений для повторяющихся событий."""
    data = raw
    if isinstance(raw, str):
        try:
            data = json.loads(raw or "[]")
        except (ValueError, TypeError):
            data = []
    if not isinstance(data, list):
        data = []
    cleaned = []
    for item in data[:366]:
        try:
            cleaned.append(validate_date(item))
        except ValueError:
            continue
    return json.dumps(sorted(set(cleaned)), ensure_ascii=False)


def validate_subject_link(raw) -> str:
    """Проверяет ссылку предмета (только http(s)/mailto и без кавычек/управляющих символов)."""
    link = str(raw or '').strip()
    if not link:
        return ''
    if (
        not (link.startswith('http://') or link.startswith('https://') or link.startswith('mailto:'))
        or any(ch in link for ch in ('"', "'", '<', '>', '\r', '\n', '\t'))
    ):
        raise ValueError("invalid link")
    return link[:2000]


def make_safe_filename(name):
    """Безопасное имя файла кэша, уникальное для исходной строки.

    Раньше «А/Б» и «А_Б» давали одно имя и делили файл кэша. Теперь
    к очищенному имени добавляется короткий хэш оригинала.
    """
    raw = str(name)
    result = raw.translate(_FORBIDDEN_CHARS)
    result = result.replace('..', '__').strip('. ')
    digest = hashlib.sha1(raw.encode('utf-8')).hexdigest()[:8]
    return f"{(result or '_')[:100]}_{digest}"


def legacy_safe_filename(name):
    """Имя кэша старого формата (без хэша).

    Нужно только для чтения файлов, созданных предыдущими версиями:
    без этого после обновления офлайн-расписание «пропадало», потому
    что новый код искал файл с хэшем, а на диске лежало старое имя.
    """
    result = str(name).translate(_FORBIDDEN_CHARS)
    result = result.replace('..', '__').strip('. ')
    return (result or '_')[:120]


# ============================================================
#  MTIME-КЭШ JSON
# ============================================================

def atomic_write_json(path, value, ensure_ascii=False, indent=None):
    """Пишет JSON через уникальный временный файл рядом с целевым.

    Общий .tmp на всех писателей приводил к тому, что параллельные
    запросы перезаписывали файл друг друга или падали на os.replace.
    """
    directory = os.path.dirname(os.path.abspath(path)) or "."
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(value, f, ensure_ascii=ensure_ascii, indent=indent)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


class MtimeJsonCache:
    __slots__ = ('path', 'lock', '_mtime', '_value', '_loaded')

    def __init__(self, path):
        self.path = path
        self.lock = threading.RLock()
        self._mtime = None
        self._value = None
        self._loaded = False

    def _mtime_now(self):
        try:
            return os.path.getmtime(self.path)
        except OSError:
            return None

    def read(self, default_factory=list):
        with self.lock:
            mt = self._mtime_now()
            if not self._loaded or mt != self._mtime:
                if mt is None:
                    self._value = default_factory()
                else:
                    try:
                        with open(self.path, 'r', encoding='utf-8') as f:
                            self._value = json.load(f)
                    except (json.JSONDecodeError, OSError):
                        self._value = default_factory()
                self._mtime = mt
                self._loaded = True
            return self._value

    def write(self, value, ensure_ascii=False, indent=None):
        """Атомарно пишет JSON. Возвращает False, если запись не удалась."""
        with self.lock:
            try:
                atomic_write_json(self.path, value, ensure_ascii=ensure_ascii, indent=indent)
                self._value = value
                self._mtime = self._mtime_now()
                self._loaded = True
                return True
            except OSError:
                return False


# Ленивая инициализация кэшей — пути известны только после app.py
_custom_groups_cache = None
_sync_times_cache = None
_groups_txt_lock = threading.RLock()
_groups_txt_mtime = None
_groups_txt_data = None
_groups_txt_loaded = False
_caches_lock = threading.Lock()
custom_groups_lock = threading.RLock()


def _ensure_caches():
    global _custom_groups_cache, _sync_times_cache
    if _custom_groups_cache is not None and _sync_times_cache is not None:
        return
    with _caches_lock:
        if _custom_groups_cache is None:
            _custom_groups_cache = MtimeJsonCache(runtime.CUSTOM_GROUPS_FILE)
        if _sync_times_cache is None:
            _sync_times_cache = MtimeJsonCache(runtime.SYNC_TIMES_FILE)


def reset_path_caches():
    """Сбрасывает кэши custom_groups.json / .sync_times.json при смене аккаунта."""
    global _custom_groups_cache, _sync_times_cache
    with _caches_lock:
        _custom_groups_cache = None
        _sync_times_cache = None


def _read_groups_txt():
    global _groups_txt_mtime, _groups_txt_data, _groups_txt_loaded
    try:
        mt = os.path.getmtime(runtime.GROUPS_FILE)
    except OSError:
        mt = None
    with _groups_txt_lock:
        if not _groups_txt_loaded or mt != _groups_txt_mtime:
            if mt is None:
                _groups_txt_data = []
            else:
                names = []
                seen = set()
                try:
                    with open(runtime.GROUPS_FILE, 'r', encoding='utf-8') as f:
                        for line in f:
                            name = line.strip()
                            if name and name not in seen:
                                seen.add(name)
                                names.append(name)
                except OSError:
                    pass
                _groups_txt_data = names
            _groups_txt_mtime = mt
            _groups_txt_loaded = True
        return _groups_txt_data


def load_custom_groups():
    _ensure_caches()
    data = _custom_groups_cache.read(default_factory=list)
    if isinstance(data, list):
        return [str(x).strip() for x in data if str(x).strip()]
    return []


def save_custom_groups(groups):
    _ensure_caches()
    with custom_groups_lock:
        return _custom_groups_cache.write(groups, ensure_ascii=False, indent=2)


def load_local_groups():
    groups = list(_read_groups_txt())
    seen = set(groups)
    for name in load_custom_groups():
        if name and name not in seen:
            seen.add(name)
            groups.append(name)
    return groups


# ============================================================
#  ТРОТТЛИНГ СИНХРОНИЗАЦИИ
# ============================================================

def needs_sync(key):
    _ensure_caches()
    cache = _sync_times_cache
    with cache.lock:
        data = cache.read(default_factory=dict)
        raw_last = data.get(key, 0) if isinstance(data, dict) else 0
    try:
        last = float(raw_last or 0)
    except (TypeError, ValueError):
        last = 0.0
    return (time.time() - last) > runtime.MIN_SYNC_INTERVAL


def mark_synced(key, interval=None):
    _ensure_caches()
    cache = _sync_times_cache
    with cache.lock:
        data = cache.read(default_factory=dict)
        if not isinstance(data, dict):
            data = {}
        if interval is None:
            data[key] = time.time()
        else:
            # Сдвигаем отметку так, чтобы следующий needs_sync() сработал
            # не раньше, чем через interval секунд.
            data[key] = time.time() - runtime.MIN_SYNC_INTERVAL + interval
        cache.write(data)