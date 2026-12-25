"""Слой работы с БД: подключение, схема, миграции."""
import atexit
import os
import json
import tempfile
import time
import sqlite3
import threading
import weakref

from flask import current_app, g

from . import runtime
from .common import atomic_write_json


_db_init_lock = threading.Lock()
_db_ready = False

_thread_db = threading.local()
_pooled_holders_lock = threading.Lock()
_pooled_holders = weakref.WeakSet()
_pool_gen = 0
_TEMP_DIR_PREFIX = os.path.normcase(os.path.abspath(tempfile.gettempdir())) + os.sep

_MIGRATION_PS_LZ_KEY = 'ps_lz_swap_v1'


class _ThreadConnHolder:
    """Владеет SQLite-соединением одного потока и закрывает его при GC/atexit."""

    __slots__ = ('conn', 'path', 'gen', '__weakref__')

    def __init__(self, conn, path, gen):
        self.conn = conn
        self.path = path
        self.gen = gen

    def close(self):
        conn = self.conn
        self.conn = None
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    def __del__(self):
        self.close()


def _safe_print(*args, **kwargs):
    try:
        import sys
        if sys.stdout is not None:
            print(*args, **kwargs)
    except Exception:
        pass


def _is_temp_db_path(path):
    try:
        return os.path.normcase(os.path.abspath(path)).startswith(_TEMP_DIR_PREFIX)
    except Exception:
        return False


def _open_db_connection(db_path):
    # check_same_thread=False нужен только для штатного закрытия пула из
    # главного потока при atexit/close_all_dbs(); во время работы каждое
    # соединение принадлежит строго одному потоку через _thread_db.
    conn = sqlite3.connect(db_path, timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    conn.execute("PRAGMA cache_size = -64000")
    conn.execute("PRAGMA mmap_size = 268435456")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA synchronous = NORMAL")
    return conn


def _drop_holder(holder):
    if holder is None:
        return
    with _pooled_holders_lock:
        _pooled_holders.discard(holder)
    holder.close()


def close_all_dbs():
    """Закрывает все кэшированные по потокам SQLite-соединения."""
    global _pool_gen
    with _pooled_holders_lock:
        _pool_gen += 1
        holders = list(_pooled_holders)
        _pooled_holders.clear()
    for holder in holders:
        holder.close()
    if hasattr(_thread_db, 'holder'):
        try:
            delattr(_thread_db, 'holder')
        except AttributeError:
            pass


atexit.register(close_all_dbs)


def get_db():
    if 'db' not in g:
        db_path = runtime.DB_FILE
        holder = getattr(_thread_db, 'holder', None)
        if holder is not None:
            if holder.conn is not None and holder.path == db_path and holder.gen == _pool_gen:
                try:
                    if holder.conn.in_transaction:
                        holder.conn.rollback()
                    g.db = holder.conn
                    g._db_holder = holder
                    return g.db
                except sqlite3.Error:
                    pass
            _drop_holder(holder)
            _thread_db.holder = None

        conn = _open_db_connection(db_path)
        g.db = conn
        try:
            testing = bool(current_app.testing)
        except RuntimeError:
            testing = False
        if not testing and not _is_temp_db_path(db_path):
            with _pooled_holders_lock:
                holder = _ThreadConnHolder(conn, db_path, _pool_gen)
                _pooled_holders.add(holder)
            _thread_db.holder = holder
            g._db_holder = holder
        else:
            g._db_holder = None
    return g.db


def close_db(exc=None):
    """Завершает работу с БД в конце запроса.

    Для постоянной БД переиспользует одно соединение на рабочий поток
    (откатывая незавершённые транзакции), экономя 6 PRAGMA и открытие
    файла на каждом HTTP-запросе. При ошибке запроса, в тестах или для
    временной БД соединение закрывается сразу.
    """
    db = g.pop('db', None)
    holder = g.pop('_db_holder', None)
    if db is None:
        return
    is_pooled = (holder is not None and getattr(_thread_db, 'holder', None) is holder and holder.conn is db)
    if is_pooled and exc is None and holder.gen == _pool_gen:
        try:
            if db.in_transaction:
                db.rollback()
            return
        except sqlite3.Error:
            pass
    if is_pooled:
        _thread_db.holder = None
        _drop_holder(holder)
    else:
        try:
            db.close()
        except Exception:
            pass


def ensure_db_initialized():
    """Единственная точка инициализации БД.

    Раньше в app.py был собственный _db_init_lock/_db_ready,
    а здесь — свой. Оба создавали потокобезопасную инициализацию,
    но правки приходилось вносить в двух местах. Теперь всё
    здесь, а app.py просто вызывает эту функцию из before_request.
    """
    global _db_ready
    if _db_ready:
        return
    with _db_init_lock:
        if not _db_ready:
            init_db()
            try:
                _migrate_ps_lz_swap()
            except Exception as e:
                _safe_print(f"[migration] failed: {e}", flush=True)
            try:
                _normalize_schedule_cache_types()
            except Exception as e:
                _safe_print(f"[migration] schedule type normalize failed: {e}", flush=True)
            _db_ready = True


def _column_exists(conn, table, column):
    rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    return any(r[1] == column for r in rows)


def _add_column_if_missing(conn, table, column, ddl):
    if not _column_exists(conn, table, column):
        try:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")
        except sqlite3.OperationalError as e:
            if "duplicate column" not in str(e).lower():
                raise


def init_db(retries: int = 5):
    """Создаёт таблицы и индексы.

    ВАЖНО: `with sqlite3.connect(...) as conn:` НЕ закрывает соединение
    — контекст-менеджер делает только commit/rollback. Раньше здесь
    использовался `with`, из-за чего соединение жило до сборки мусора.
    Теперь явный try/finally с close().
    """
    last_err = None
    for attempt in range(retries):
        conn = None
        try:
            conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
            conn.execute("PRAGMA journal_mode = WAL")
            conn.execute("PRAGMA synchronous = NORMAL")
            conn.execute("PRAGMA mmap_size = 268435456")
            conn.execute("PRAGMA temp_store = MEMORY")
            conn.execute("PRAGMA cache_size = -64000")

            conn.execute('''CREATE TABLE IF NOT EXISTS tasks
                            (id INTEGER PRIMARY KEY AUTOINCREMENT,
                             date TEXT NOT NULL,
                             text TEXT NOT NULL,
                             status TEXT NOT NULL DEFAULT 'green')''')
            conn.execute('''CREATE TABLE IF NOT EXISTS lab_progress
                            (group_name TEXT NOT NULL,
                             subject TEXT NOT NULL,
                             completed INTEGER NOT NULL DEFAULT 0,
                             total INTEGER NOT NULL DEFAULT 0,
                             PRIMARY KEY(group_name, subject))''')
            conn.execute('''CREATE TABLE IF NOT EXISTS lab_items
                            (id INTEGER PRIMARY KEY AUTOINCREMENT,
                             group_name TEXT NOT NULL,
                             subject TEXT NOT NULL,
                             idx INTEGER NOT NULL,
                             title TEXT NOT NULL,
                             completed INTEGER NOT NULL DEFAULT 0,
                             UNIQUE(group_name, subject, idx))''')
            conn.execute('''CREATE TABLE IF NOT EXISTS friends
                            (id INTEGER PRIMARY KEY AUTOINCREMENT,
                             name TEXT NOT NULL,
                             group_name TEXT NOT NULL,
                             subgroup TEXT NOT NULL DEFAULT '0',
                             category TEXT DEFAULT 'Мои друзья')''')
            conn.execute('''CREATE TABLE IF NOT EXISTS subject_settings
                            (subject TEXT PRIMARY KEY,
                             custom_name TEXT,
                             link TEXT)''')
            conn.execute('''CREATE TABLE IF NOT EXISTS custom_schedule
                            (id INTEGER PRIMARY KEY AUTOINCREMENT,
                             group_name TEXT,
                             base_date TEXT,
                             time_range TEXT,
                             lesson TEXT,
                             type_name TEXT,
                             teacher TEXT,
                             location TEXT,
                             is_event INTEGER,
                             recurrence TEXT,
                             exceptions TEXT DEFAULT '[]')''')
            conn.execute('''CREATE TABLE IF NOT EXISTS tracked_teachers
                            (id INTEGER PRIMARY KEY AUTOINCREMENT,
                             name TEXT NOT NULL,
                             slug TEXT NOT NULL UNIQUE)''')
            conn.execute('''CREATE TABLE IF NOT EXISTS notification_settings
                            (id INTEGER PRIMARY KEY CHECK (id = 1),
                             enabled INTEGER NOT NULL DEFAULT 0,
                             advance INTEGER NOT NULL DEFAULT 10,
                             unit TEXT NOT NULL DEFAULT 'min',
                             group_name TEXT NOT NULL DEFAULT '',
                             subgroup TEXT NOT NULL DEFAULT '0',
                             notify_before INTEGER NOT NULL DEFAULT 1,
                             notify_at_start INTEGER NOT NULL DEFAULT 1,
                             notify_before_end INTEGER NOT NULL DEFAULT 0,
                             end_advance INTEGER NOT NULL DEFAULT 5,
                             end_unit TEXT NOT NULL DEFAULT 'min')''')
            conn.execute("INSERT OR IGNORE INTO notification_settings (id) VALUES (1)")
            conn.execute('''CREATE TABLE IF NOT EXISTS _meta
                            (key TEXT PRIMARY KEY,
                             value TEXT)''')

            _add_column_if_missing(conn, "subject_settings", "teacher", "TEXT")
            _add_column_if_missing(conn, "subject_settings", "location", "TEXT")
            _add_column_if_missing(conn, "friends", "category", "TEXT DEFAULT 'Мои друзья'")
            _add_column_if_missing(conn, "custom_schedule", "exceptions", "TEXT DEFAULT '[]'")
            _add_column_if_missing(conn, "notification_settings", "notify_before", "INTEGER NOT NULL DEFAULT 1")
            _add_column_if_missing(conn, "notification_settings", "notify_at_start", "INTEGER NOT NULL DEFAULT 1")
            _add_column_if_missing(conn, "notification_settings", "notify_before_end", "INTEGER NOT NULL DEFAULT 0")
            _add_column_if_missing(conn, "notification_settings", "end_advance", "INTEGER NOT NULL DEFAULT 5")
            _add_column_if_missing(conn, "notification_settings", "end_unit", "TEXT NOT NULL DEFAULT 'min'")

            conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_date_status ON tasks(date, status)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_custom_group ON custom_schedule(group_name)")
            # Удаляем избыточные индексы, дублирующие PK/UNIQUE/ведущий столбец составного индекса.
            for obsolete_idx in (
                "idx_tasks_date",
                "idx_friends_category",
                "idx_lab_group",
                "idx_lab_items_group",
                "idx_tracked_slug",
            ):
                conn.execute(f"DROP INDEX IF EXISTS {obsolete_idx}")
            conn.commit()
            return
        except sqlite3.OperationalError as e:
            last_err = e
            if attempt < retries - 1:
                time.sleep(0.2 * (attempt + 1))
            else:
                raise
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
    if last_err:
        raise last_err


# ============================================================
#  МИГРАЦИЯ ПЗ ↔ ЛЗ
# ============================================================

def _swap_ps_lz_suffix(subject):
    if not subject or '(' not in subject or not subject.endswith(')'):
        return subject
    i = subject.rfind('(')
    base = subject[:i].rstrip()
    suffix = subject[i + 1:-1].strip()
    if suffix == 'ЛЗ':
        return f"{base} (ПЗ)"
    if suffix == 'ПЗ':
        return f"{base} (ЛЗ)"
    return subject


def _migrate_ps_lz_swap():
    """Одноразовая миграция ПЗ↔ЛЗ.

    Порядок важен: сначала в ОДНОЙ транзакции обновляются БД и пишется маркер,
    и только потом переписываются файлы кэша. Если процесс упадёт на файлах,
    маркер уже стоит и миграция не выполнится повторно (иначе типы пар
    бесконечно «переворачивались» бы при каждом запуске). Файлы кэша при
    необходимости просто перезапишутся следующей синхронизацией.
    """
    conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
    try:
        conn.execute("PRAGMA busy_timeout = 30000")
        conn.execute("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT)")

        row = conn.execute(
            "SELECT value FROM _meta WHERE key=?", (_MIGRATION_PS_LZ_KEY,)
        ).fetchone()
        if row:
            return

        # Проверяем, действительно ли кэши расписаний используют старую инверсию (1=ПЗ/2=ЛЗ).
        # Если кэш уже нормализован (1=ЛЗ, 2=ПЗ), нельзя инвертировать таблицы лаб в БД —
        # иначе после _normalize_schedule_cache_types() БД и кэш окажутся в противофазе.
        caches_already_normalized = False
        caches_have_legacy_swap = False
        try:
            check_files = [f for f in os.listdir(runtime.SCHEDULES_DIR) if f.endswith('.json')]
        except OSError:
            check_files = []
        for fname in check_files:
            path = os.path.join(runtime.SCHEDULES_DIR, fname)
            try:
                with open(path, 'r', encoding='utf-8') as f:
                    data = json.load(f)
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(data, list):
                continue
            for item in data:
                if not isinstance(item, dict):
                    continue
                code = item.get('type')
                tn = item.get('type_name')
                if code == 1 and tn == 'ПЗ' or code == 2 and tn == 'ЛЗ':
                    caches_have_legacy_swap = True
                elif code == 1 and tn == 'ЛЗ' or code == 2 and tn == 'ПЗ':
                    caches_already_normalized = True

        if caches_already_normalized:
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)",
                    (_MIGRATION_PS_LZ_KEY, str(int(time.time()))),
                )
            return

        _safe_print("[migration] инвертирую ПЗ/ЛЗ в кэшах и таблицах лаб...", flush=True)

        lab_items_changed = 0
        lab_progress_changed = 0

        try:
            with conn:
                # --- lab_items: двухфазный своп через временные subject'ы,
                # чтобы не нарушать UNIQUE(group_name, subject, idx).
                rows = conn.execute("SELECT id, subject FROM lab_items").fetchall()
                changes = [
                    (rid, old, _swap_ps_lz_suffix(old))
                    for rid, old in rows
                    if _swap_ps_lz_suffix(old) != old
                ]
                for rid, _old, _new in changes:
                    conn.execute(
                        "UPDATE lab_items SET subject=? WHERE id=?",
                        (f"__pslz_tmp_{rid}", rid),
                    )
                for rid, _old, new in changes:
                    src = conn.execute(
                        "SELECT group_name, idx, completed FROM lab_items WHERE id=?", (rid,)
                    ).fetchone()
                    if src is None:
                        continue
                    target = conn.execute(
                        "SELECT id FROM lab_items WHERE group_name=? AND subject=? AND idx=?",
                        (src[0], new, src[1]),
                    ).fetchone()
                    if target is not None and target[0] != rid:
                        # После свопа две записи претендуют на один слот —
                        # сливаем их, сохраняя максимальный прогресс.
                        conn.execute(
                            "UPDATE lab_items SET completed=MAX(completed, ?) WHERE id=?",
                            (src[2], target[0]),
                        )
                        conn.execute("DELETE FROM lab_items WHERE id=?", (rid,))
                    else:
                        conn.execute(
                            "UPDATE lab_items SET subject=? WHERE id=?", (new, rid)
                        )
                    lab_items_changed += 1

                # --- lab_progress: удаляем только меняющиеся строки и
                # вставляем результат слияния (max прогресса), не затирая
                # существующую запись второго типа.
                rows = conn.execute(
                    "SELECT rowid, group_name, subject, completed, total FROM lab_progress"
                ).fetchall()
                changed = [
                    r for r in rows if _swap_ps_lz_suffix(r[2]) != r[2]
                ]
                if changed:
                    merged = {}
                    for _rid, g, s, completed, total in changed:
                        key = (g, _swap_ps_lz_suffix(s))
                        if key in merged:
                            merged[key] = (
                                max(merged[key][0], completed),
                                max(merged[key][1], total),
                            )
                        else:
                            merged[key] = (completed, total)

                    # В целевой строке (subject, который уже существует,
                    # но сам не меняется) прогресс может быть больше —
                    # раньше INSERT OR REPLACE его затирал.
                    for key in list(merged):
                        existing = conn.execute(
                            "SELECT completed, total FROM lab_progress "
                            "WHERE group_name=? AND subject=?",
                            (key[0], key[1]),
                        ).fetchone()
                        if existing is not None:
                            merged[key] = (
                                max(merged[key][0], existing[0]),
                                max(merged[key][1], existing[1]),
                            )

                    for _rid, g, s, _c, _t in changed:
                        conn.execute(
                            "DELETE FROM lab_progress WHERE group_name=? AND subject=?",
                            (g, s),
                        )
                    for (g, new_subj), (completed, total) in merged.items():
                        conn.execute(
                            "INSERT OR REPLACE INTO lab_progress "
                            "(group_name, subject, completed, total) VALUES (?, ?, ?, ?)",
                            (g, new_subj, completed, total),
                        )
                    lab_progress_changed = len(merged)

                conn.execute(
                    "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)",
                    (_MIGRATION_PS_LZ_KEY, str(int(time.time()))),
                )
        except sqlite3.Error as e:
            _safe_print(f"[migration] БД не изменена: {e}", flush=True)
            return

        # БД и маркер зафиксированы — теперь можно безопасно обновить кэш.
        swapped_files = 0
        try:
            filenames = [f for f in os.listdir(runtime.SCHEDULES_DIR) if f.endswith('.json')]
        except OSError:
            filenames = []

        for fname in filenames:
            path = os.path.join(runtime.SCHEDULES_DIR, fname)
            try:
                with open(path, 'r', encoding='utf-8') as f:
                    data = json.load(f)
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(data, list):
                continue

            changed = False
            for item in data:
                if not isinstance(item, dict):
                    continue
                tn = item.get('type_name')
                if tn == 'ЛЗ':
                    item['type_name'] = 'ПЗ'
                    changed = True
                elif tn == 'ПЗ':
                    item['type_name'] = 'ЛЗ'
                    changed = True

            if not changed:
                continue

            try:
                atomic_write_json(path, data, ensure_ascii=False)
                swapped_files += 1
            except OSError as e:
                _safe_print(f"[migration] не удалось перезаписать {fname}: {e}", flush=True)

        _safe_print(
            f"[migration] готово: schedules={swapped_files}, "
            f"lab_items={lab_items_changed}, lab_progress={lab_progress_changed}",
            flush=True,
        )
    except (sqlite3.Error, OSError) as e:
        _safe_print(f"[migration] ошибка: {e}", flush=True)
    finally:
        conn.close()


def _normalize_schedule_cache_types(force=False):
    """Приводит type_name в кэшах расписаний к текущему planner.type_map.

    Лечит рассинхрон после старой миграции ps_lz_swap_v1 и обновляет
    коды 3=Зачёт, 4=Диф. зачёт, 5=Консультация, 6=Экзамен в существующих кэшах.
    """
    marker_key = 'schedule_types_norm_v2'
    schedules_dir = runtime.SCHEDULES_DIR
    if not schedules_dir or not os.path.isdir(schedules_dir):
        return 0
    if not force:
        try:
            conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
            try:
                if conn.execute("SELECT value FROM _meta WHERE key=?", (marker_key,)).fetchone():
                    return 0
            finally:
                conn.close()
        except sqlite3.Error:
            pass
    expected = {
        1: 'ЛЗ',
        2: 'ПЗ',
        3: 'Зачёт',
        4: 'Диф. зачёт',
        5: 'Консультация',
        6: 'Экзамен',
    }
    fixed_files = 0
    try:
        filenames = [f for f in os.listdir(schedules_dir) if f.endswith('.json')]
    except OSError:
        return 0

    for fname in filenames:
        path = os.path.join(schedules_dir, fname)
        try:
            with open(path, 'r', encoding='utf-8') as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, list):
            continue

        changed = False
        for item in data:
            if not isinstance(item, dict):
                continue
            code = item.get('type')
            if isinstance(code, bool) or code not in expected:
                continue
            want = expected[code]
            tn = item.get('type_name')
            if code in (1, 2):
                if tn in ('ЛЗ', 'ПЗ') and tn != want:
                    item['type_name'] = want
                    changed = True
            elif tn != want:
                item['type_name'] = want
                changed = True

        if not changed:
            continue
        try:
            atomic_write_json(path, data, ensure_ascii=False)
            fixed_files += 1
        except OSError as e:
            _safe_print(f"[migration] не удалось нормализовать {fname}: {e}", flush=True)

    try:
        conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT)")
            conn.execute("INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)", (marker_key, str(int(time.time()))))
            conn.commit()
        finally:
            conn.close()
    except sqlite3.Error:
        pass

    if fixed_files:
        _safe_print(f"[migration] нормализованы типы ПЗ/ЛЗ в кэшах: {fixed_files}", flush=True)
    return fixed_files