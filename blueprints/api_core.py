"""Корневые эндпоинты: /, /api/health, /api/groups, /api/groups/custom,
резервная копия и восстановление базы."""
from collections import deque
import threading
import time

from flask import Blueprint, jsonify, render_template, request

from . import runtime
from .common import (validate_group, validate_subgroup, validate_slug, validate_date,
                     validate_time_range, validate_recurrence, validate_exceptions,
                     validate_subject_link,
                     load_local_groups, load_custom_groups,
                     save_custom_groups, custom_groups_lock)
from .db import get_db
from .extensions import limiter


bp = Blueprint('core', __name__)
_SERVER_START_TIME = time.time()
_SERVER_ACTION_LOG = deque(maxlen=600)
_SERVER_ACTION_LOCK = threading.Lock()
_SENSITIVE_PARAM_KEYS = frozenset(('password', 'pass', 'pwd', 'token', 'cookie', 'secret', 'auth'))


def sanitize_log_query(query_string):
    """Маскирует чувствительные параметры query string в логах."""
    if not query_string:
        return ""
    try:
        from urllib.parse import parse_qsl, urlencode
        raw = query_string.decode("utf-8", errors="replace") if isinstance(query_string, (bytes, bytearray)) else str(query_string)
        pairs = parse_qsl(raw, keep_blank_values=True)
        if not pairs:
            return raw[:300]
        cleaned = [
            (k, "***" if k.lower() in _SENSITIVE_PARAM_KEYS else v)
            for k, v in pairs
        ]
        return urlencode(cleaned, safe="*")[:400]
    except Exception:
        return ""


def record_server_log(level, source, message):
    """Записывает событие сервера в кольцевой буфер для режима разработчика."""
    from datetime import datetime
    norm_level = level if level in ("error", "warn", "info", "api", "action", "server") else "info"
    text = str(message if message is not None else "")
    if len(text) > 2000:
        text = text[:2000] + "…"
    entry = {
        "ts": datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3],
        "level": norm_level,
        "source": str(source or "server")[:60],
        "message": text,
    }
    with _SERVER_ACTION_LOCK:
        _SERVER_ACTION_LOG.append(entry)


def get_server_action_logs(limit=400):
    with _SERVER_ACTION_LOCK:
        items = list(_SERVER_ACTION_LOG)
    return items[-limit:] if limit and len(items) > limit else items


def clear_server_action_logs():
    with _SERVER_ACTION_LOCK:
        _SERVER_ACTION_LOG.clear()


def _safe_print(*args, **kwargs):
    try:
        import sys
        if sys.stdout is not None:
            print(*args, **kwargs)
    except Exception:
        pass


@bp.route("/")
def index():
    from flask import make_response
    resp = make_response(render_template("index.html"))
    resp.headers["Cache-Control"] = "no-store"
    return resp


@bp.route("/api/health")
def health():
    return jsonify({"ok": True, "version": runtime.APP_VERSION})


def _parse_server_log_entries(all_lines, max_entries=300):
    """Группирует строки moodle_errors.log в полные записи по заголовку [YYYY-MM-DD HH:MM:SS]."""
    import re
    header_re = re.compile(r"^\[(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\]\s*(.*)$")
    net_markers = (
        "NameResolutionError",
        "getaddrinfo failed",
        "ConnectionAbortedError",
        "ConnectionResetError",
        "ConnectionError",
        "ReadTimeout",
        "ConnectTimeout",
        "Max retries exceeded",
    )
    entries = []
    current = None

    def flush():
        if not current:
            return
        body = "\n".join(current["body"]).strip()
        is_net = any(m in body for m in net_markers)
        entries.append({
            "ts": current["ts"],
            "context": current["context"] or "moodle_errors.log",
            "message": body or current["context"],
            "is_network": is_net,
        })

    for line in all_lines:
        m = header_re.match(line)
        if m:
            flush()
            current = {"ts": m.group(1), "context": m.group(2).strip(), "body": []}
        elif current is not None:
            current["body"].append(line)
        elif line.strip():
            current = {"ts": "", "context": "moodle_errors.log", "body": [line]}
    flush()
    return entries[-max_entries:] if max_entries else entries, len(entries)


@bp.route("/api/dev/logs", methods=["GET"])
@limiter.limit("60 per minute")
def dev_logs():
    """Полное чтение последних записей server/Moodle-лога и буфера действий сервера."""
    import os
    log_path = os.path.join(runtime.DATA_DIR, "moodle_errors.log")
    lines = []
    entries = []
    total_lines = 0
    total_entries = 0
    log_exists = os.path.isfile(log_path)
    if log_exists:
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                all_lines = f.read().splitlines()
            total_lines = len(all_lines)
            lines = all_lines[-1000:]
            parsed, total_entries = _parse_server_log_entries(all_lines, max_entries=300)
            entries = parsed
        except OSError:
            pass
    action_entries = get_server_action_logs(limit=400)
    return jsonify({
        "ok": True,
        "version": runtime.APP_VERSION,
        "uptime_sec": int(max(0, time.time() - _SERVER_START_TIME)),
        "log_exists": log_exists,
        "total_lines": total_lines,
        "total_entries": total_entries,
        "total_actions": len(action_entries),
        "entries": entries,
        "action_entries": action_entries,
        "lines": lines,
    })


@bp.route("/api/dev/logs/clear", methods=["POST"])
@limiter.limit("20 per minute")
def clear_dev_logs():
    """Очищает кольцевой буфер действий сервера и файлы moodle_errors.log(.1)."""
    import os
    clear_server_action_logs()
    removed_files = []
    errors = []
    for name in ("moodle_errors.log", "moodle_errors.log.1"):
        path = os.path.join(runtime.DATA_DIR, name)
        if not os.path.exists(path):
            continue
        try:
            os.remove(path)
            removed_files.append(name)
        except OSError:
            try:
                with open(path, "w", encoding="utf-8"):
                    pass
                removed_files.append(name)
            except OSError as e:
                errors.append(f"{name}: {e}")
    return jsonify({
        "ok": not errors,
        "version": runtime.APP_VERSION,
        "removed_files": removed_files,
        "errors": errors,
    })


@bp.route("/api/autostart", methods=["GET", "POST"])
@limiter.limit("30 per minute")
def autostart():
    from Prilozhtnie import autostart as autostart_module
    if request.method == "POST":
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({"success": False, "error": "invalid json"}), 400
        enabled = bool(data.get("enabled"))
        ok = (autostart_module.enable() if enabled
              else autostart_module.disable())
        payload = {
            "success": ok,
            "enabled": autostart_module.is_enabled(),
            "supported": autostart_module.is_supported(),
        }
        return jsonify(payload), (200 if ok else 500)
    return jsonify({
        "supported": autostart_module.is_supported(),
        "enabled": autostart_module.is_enabled(),
    })


@bp.route("/api/window_prefs", methods=["GET", "POST"])
@limiter.limit("60 per minute")
def window_prefs():
    """Настройки окна десктопного приложения (полный экран при запуске)."""
    from Prilozhtnie import desktop as desktop_module
    data_dir = runtime.GLOBAL_DATA_DIR or runtime.DATA_DIR
    if request.method == "POST":
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({"success": False, "error": "invalid json"}), 400
        start_fullscreen = bool(data.get("start_fullscreen", False))
        ok = desktop_module.save_window_prefs({"start_fullscreen": start_fullscreen}, data_dir=data_dir)
        return jsonify({
            "success": ok,
            "supported": bool(runtime.DESKTOP_MODE),
            "start_fullscreen": desktop_module.read_window_prefs(data_dir).get("start_fullscreen", False),
        }), (200 if ok else 500)
    prefs = desktop_module.read_window_prefs(data_dir)
    return jsonify({
        "supported": bool(runtime.DESKTOP_MODE),
        "start_fullscreen": bool(prefs.get("start_fullscreen", False)),
    })


@bp.route("/api/notifications", methods=["GET", "POST"])
@limiter.limit("60 per minute")
def notifications_settings():
    """Настройки фоновых Windows-уведомлений (desktop-режим)."""
    from Prilozhtnie import notification_service
    if request.method == "POST":
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({"success": False, "error": "invalid json"}), 400
        try:
            settings = notification_service.save_settings(data)
        except ValueError as e:
            return jsonify({"success": False, "error": str(e)}), 400
        return jsonify({"success": True, **settings})
    return jsonify(notification_service.read_settings())


@bp.route("/api/update/status", methods=["GET"])
@limiter.limit("300 per minute")
def update_status():
    from Prilozhtnie import updater
    return jsonify(updater.get_status())


@bp.route("/api/update/check", methods=["POST"])
@limiter.limit("20 per minute")
def update_check():
    from Prilozhtnie import updater
    raw = request.get_json(silent=True)
    if raw is not None and not isinstance(raw, dict):
        return jsonify({"ok": False, "error": "invalid json"}), 400
    data = raw or {}
    force = bool(data.get("force", True))
    return jsonify(updater.check_for_update(force=force))


@bp.route("/api/update/config", methods=["POST"])
@limiter.limit("30 per minute")
def update_config():
    from Prilozhtnie import updater
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"ok": False, "error": "invalid json"}), 400
    try:
        cfg = updater.save_config(data)
    except ValueError as e:
        return jsonify({"ok": False, "error": str(e)}), 400
    return jsonify({"ok": True, **cfg})


@bp.route("/api/update/download", methods=["POST"])
@limiter.limit("10 per minute")
def update_download():
    from Prilozhtnie import updater
    payload, code = updater.start_download()
    return jsonify(payload), code


@bp.route("/api/update/install", methods=["POST"])
@limiter.limit("10 per minute")
def update_install():
    from Prilozhtnie import updater
    payload, code = updater.install_downloaded_update()
    return jsonify(payload), code


@bp.route("/api/groups")
@limiter.limit("60 per minute")
def get_groups():
    local_groups = load_local_groups()
    if local_groups:
        resp = jsonify(local_groups)
        resp.headers['Cache-Control'] = 'no-store'
        return resp

    # Локального справочника нет — пробуем API СевГУ.
    # Любая ошибка сети здесь НЕ должна ронять весь /api/groups:
    # группа автокомплита просто останется пустой.
    try:
        params = {"v": "6.2", "section": "0"}
        r = runtime.planner._session_for_thread().get(runtime.planner.groups_api, params=params, timeout=5)
        if r.status_code == 200:
            try:
                resp = jsonify(r.json())
                resp.headers['Cache-Control'] = 'no-store'
                return resp
            except ValueError:
                _safe_print("[groups] API вернул не JSON", flush=True)
    except Exception as e:
        _safe_print(f"[groups] ошибка запроса к СевГУ: {e}", flush=True)
    return jsonify([])


@bp.route("/api/groups/custom", methods=["POST"])
@limiter.limit("30 per minute")
def add_custom_group():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "invalid json"}), 400
    raw_name = data.get('name')
    if not isinstance(raw_name, str):
        return jsonify({"success": False, "error": "invalid name"}), 400
    name = raw_name.strip()
    if not name:
        return jsonify({"success": False, "error": "empty name"}), 400
    try:
        name = validate_group(name)
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400

    with custom_groups_lock:
        existing = load_local_groups()
        if any(g.lower() == name.lower() for g in existing):
            return jsonify({"success": True, "already": True})

        custom = load_custom_groups()
        if not any(g.lower() == name.lower() for g in custom):
            custom.append(name)
            if not save_custom_groups(custom):
                return jsonify({"success": False, "error": "failed to save group"}), 500

    return jsonify({"success": True})


# ============================================================
#  РЕЗЕРВНАЯ КОПИЯ / ВОССТАНОВЛЕНИЕ
# ------------------------------------------------------------
#  Один JSON-файл со всеми пользовательскими данными. Кэши СевГУ
#  (schedules/, teacher_schedules/) сюда не входят: они восстанавливаются
#  с сервера. Внутри — только то, что нельзя скачать заново.
# ============================================================

_BACKUP_APP_ID = "EZHednevnik"

_BACKUP_TABLES = {
    'tasks': ('id', 'date', 'text', 'status'),
    'friends': ('id', 'name', 'group_name', 'subgroup', 'category'),
    'lab_progress': ('group_name', 'subject', 'completed', 'total'),
    'lab_items': ('id', 'group_name', 'subject', 'idx', 'title', 'completed'),
    'subject_settings': ('subject', 'custom_name', 'link', 'teacher', 'location'),
    'custom_schedule': (
        'id', 'group_name', 'base_date', 'time_range', 'lesson', 'type_name',
        'teacher', 'location', 'is_event', 'recurrence', 'exceptions',
    ),
    'tracked_teachers': ('id', 'name', 'slug'),
    'notification_settings': (
        'id', 'enabled', 'advance', 'unit', 'group_name', 'subgroup',
        'notify_before', 'notify_at_start', 'notify_before_end', 'end_advance', 'end_unit',
    ),
}

_BACKUP_INT_COLUMNS = frozenset(('id', 'idx', 'completed', 'total', 'is_event',
                                 'enabled', 'advance', 'notify_before',
                                 'notify_at_start', 'notify_before_end', 'end_advance'))

# Лимиты, чтобы битый файл не разнёс БД и не подвесил SQLite.
_BACKUP_MAX_ROWS_PER_TABLE = 20000
_BACKUP_MAX_TEXT = 4000
# exceptions — JSON-список дат: 366 дат ≈ 4.7 КБ, поэтому общий
# лимит 4000 его обрезал и ломал JSON.parse на клиенте.
_BACKUP_TEXT_LIMITS = {'exceptions': 200_000}


_VALID_TASK_STATUSES = frozenset(('green', 'orange', 'red', 'completed'))
_VALID_NOTIFY_UNITS = frozenset(('min', 'hour', 'day', 'week'))


def _coerce_backup_value(column, value):
    if column in _BACKUP_INT_COLUMNS:
        try:
            return int(value or 0)
        except (TypeError, ValueError):
            return 0
    if value is None:
        return ''
    if column == 'exceptions' and isinstance(value, list):
        return value
    limit = _BACKUP_TEXT_LIMITS.get(column, _BACKUP_MAX_TEXT)
    return str(value)[:limit]


def _sanitize_backup_row(table, values_by_col):
    """Нормализует и проверяет опасные поля при восстановлении из JSON-бэкапа."""
    if table == 'tasks':
        if values_by_col.get('status') not in _VALID_TASK_STATUSES:
            values_by_col['status'] = 'green'
        values_by_col['date'] = validate_date(values_by_col.get('date'), strict=False)
        if not values_by_col['date'] or not str(values_by_col.get('text') or '').strip():
            return False
    elif table == 'friends':
        values_by_col['subgroup'] = validate_subgroup(values_by_col.get('subgroup'))
        name = str(values_by_col.get('name') or '').strip()[:100]
        try:
            group_name = validate_group(values_by_col.get('group_name'))
        except ValueError:
            return False
        if not name:
            return False
        values_by_col['name'] = name
        values_by_col['group_name'] = group_name
        values_by_col['category'] = str(values_by_col.get('category') or '').strip()[:100]
    elif table == 'subject_settings':
        subj = str(values_by_col.get('subject') or '').strip()[:200]
        if not subj:
            return False
        values_by_col['subject'] = subj
        try:
            values_by_col['link'] = validate_subject_link(values_by_col.get('link'))
        except ValueError:
            values_by_col['link'] = ''
    elif table == 'tracked_teachers':
        name = str(values_by_col.get('name') or '').strip()[:120]
        try:
            slug = validate_slug(values_by_col.get('slug'))
        except ValueError:
            return False
        if not name:
            return False
        values_by_col['name'] = name
        values_by_col['slug'] = slug
    elif table == 'lab_progress':
        try:
            values_by_col['group_name'] = validate_group(values_by_col.get('group_name'))
        except ValueError:
            return False
        subj = str(values_by_col.get('subject') or '').strip()[:200]
        if not subj:
            return False
        values_by_col['subject'] = subj
        tot = max(0, min(500, int(values_by_col.get('total') or 0)))
        comp = max(0, min(tot, int(values_by_col.get('completed') or 0)))
        values_by_col['total'] = tot
        values_by_col['completed'] = comp
    elif table == 'lab_items':
        try:
            values_by_col['group_name'] = validate_group(values_by_col.get('group_name'))
        except ValueError:
            return False
        subj = str(values_by_col.get('subject') or '').strip()[:200]
        if not subj:
            return False
        values_by_col['subject'] = subj
        values_by_col['idx'] = max(1, min(500, int(values_by_col.get('idx') or 1)))
        values_by_col['completed'] = 1 if values_by_col.get('completed') else 0
    elif table == 'custom_schedule':
        try:
            values_by_col['group_name'] = validate_group(values_by_col.get('group_name'))
        except ValueError:
            return False
        values_by_col['base_date'] = validate_date(values_by_col.get('base_date'), strict=False)
        try:
            values_by_col['time_range'] = validate_time_range(values_by_col.get('time_range'))
        except ValueError:
            return False
        values_by_col['recurrence'] = validate_recurrence(values_by_col.get('recurrence'))
        values_by_col['exceptions'] = validate_exceptions(values_by_col.get('exceptions'))
        values_by_col['is_event'] = 1 if values_by_col.get('is_event') else 0
        if not values_by_col['base_date'] or not values_by_col['time_range'] or not str(values_by_col.get('lesson') or '').strip():
            return False
    elif table == 'notification_settings':
        values_by_col['id'] = 1
        values_by_col['enabled'] = 1 if values_by_col.get('enabled') else 0
        raw_grp = str(values_by_col.get('group_name') or '').strip()
        if raw_grp:
            try:
                values_by_col['group_name'] = validate_group(raw_grp)
            except ValueError:
                values_by_col['group_name'] = ''
        else:
            values_by_col['group_name'] = ''
        adv = int(values_by_col.get('advance') or 10)
        values_by_col['advance'] = max(1, min(60, adv))
        if values_by_col.get('unit') not in _VALID_NOTIFY_UNITS:
            values_by_col['unit'] = 'min'
        values_by_col['subgroup'] = validate_subgroup(values_by_col.get('subgroup'))
        values_by_col['notify_before'] = 1 if values_by_col.get('notify_before') in (None, '') or values_by_col.get('notify_before') else 0
        values_by_col['notify_at_start'] = 1 if values_by_col.get('notify_at_start') in (None, '') or values_by_col.get('notify_at_start') else 0
        values_by_col['notify_before_end'] = 1 if values_by_col.get('notify_before_end', 0) else 0
        try:
            end_adv = int(values_by_col.get('end_advance') or 5)
        except (TypeError, ValueError):
            end_adv = 5
        values_by_col['end_advance'] = max(1, min(60, end_adv))
        if values_by_col.get('end_unit') not in ('min', 'hour'):
            values_by_col['end_unit'] = 'min'
    return True


@bp.route("/api/backup", methods=["GET", "POST"])
@limiter.limit("15 per minute")
def backup():
    conn = get_db()

    if request.method == "POST":
        return _restore_backup(conn)

    tables = {}
    for table, columns in _BACKUP_TABLES.items():
        cursor = conn.execute(f"SELECT {', '.join(columns)} FROM {table}")
        tables[table] = [dict(row) for row in cursor.fetchall()]

    return jsonify({
        "app": _BACKUP_APP_ID,
        "version": runtime.APP_VERSION,
        "format": 1,
        "exported_at": int(time.time()),
        "custom_groups": load_custom_groups(),
        "tables": tables,
    })


def _restore_backup(conn):
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "invalid json"}), 400

    # Принимаем и обёрнутый {"tables": {...}}, и «плоский» вариант.
    tables = data.get('tables') if isinstance(data.get('tables'), dict) else data
    if not isinstance(tables, dict):
        return jsonify({"success": False, "error": "no tables in backup"}), 400

    # Предварительно проверяем формат всех таблиц до любых DELETE.
    for table in _BACKUP_TABLES:
        rows = tables.get(table)
        if rows is not None and not isinstance(rows, list):
            return jsonify({"success": False, "error": f"{table}: expected list"}), 400

    restored = {}
    file_warning = None
    try:
        for table, columns in _BACKUP_TABLES.items():
            rows = tables.get(table)
            if rows is None:
                continue  # таблицы нет в файле — не трогаем
            if not isinstance(rows, list):
                conn.rollback()
                return jsonify({"success": False, "error": f"{table}: expected list"}), 400

            conn.execute(f"DELETE FROM {table}")

            inserted = 0
            for row in rows[:_BACKUP_MAX_ROWS_PER_TABLE]:
                if not isinstance(row, dict):
                    continue
                row_map = {}
                for col in columns:
                    if col == 'id':
                        # Битая/отсутствующая id раньше превращалась
                        # в 0, и INSERT OR REPLACE схлопывал все
                        # такие строки в одну. Теперь колонку id
                        # просто опускаем — SQLite выдаст новый.
                        try:
                            ident = int(row.get('id'))
                        except (TypeError, ValueError):
                            ident = 0
                        if ident > 0:
                            row_map[col] = ident
                    elif table == 'notification_settings' and col in ('notify_before', 'notify_at_start') and row.get(col) is None:
                        # В старых бэкапах этих полей нет — оставляем дефолт 1.
                        row_map[col] = 1
                    else:
                        row_map[col] = _coerce_backup_value(col, row.get(col))
                if not _sanitize_backup_row(table, row_map):
                    continue
                cols = list(row_map.keys())
                values = [row_map[c] for c in cols]
                if not cols:
                    continue
                placeholders = ', '.join('?' * len(cols))
                sql = (f"INSERT OR REPLACE INTO {table} ({', '.join(cols)}) "
                       f"VALUES ({placeholders})")
                conn.execute(sql, values)
                inserted += 1
            if table == 'notification_settings':
                # Строка id=1 обязательна для UPDATE/read в notification_service.
                conn.execute("INSERT OR IGNORE INTO notification_settings (id) VALUES (1)")
            restored[table] = inserted

        groups = data.get('custom_groups')
        cleaned = None
        if isinstance(groups, list):
            cleaned = []
            for name in groups[:500]:
                try:
                    cleaned.append(validate_group(str(name)))
                except ValueError:
                    continue

        conn.commit()

        # Файл групп пишем только ПОСЛЕ успешного commit: иначе при
        # ошибке БД файл оставался изменённым при откатанной базе.
        if cleaned is not None:
            with custom_groups_lock:
                saved = save_custom_groups(cleaned)
            if saved:
                restored['custom_groups'] = len(cleaned)
            else:
                restored['custom_groups'] = 0
                file_warning = "custom_groups file was not saved"
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        _safe_print(f"[backup] restore failed: {e}", flush=True)
        return jsonify({"success": False, "error": "restore failed"}), 500

    _safe_print(f"[backup] restore ok: {restored}", flush=True)
    payload = {"success": True, "restored": restored}
    if file_warning:
        payload["warning"] = file_warning
    return jsonify(payload)