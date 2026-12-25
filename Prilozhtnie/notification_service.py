"""Серверный планировщик уведомлений о парах и событиях.

В desktop-режиме браузерный планировщик отключён: окно может быть
свёрнуто в трей, а страница — неактивна. Этот поток читает расписание
из обычного кэша и события из SQLite, показывает Windows-тосты через
winotify и хранит отметки об уже отправленных уведомлениях в файле,
чтобы после перезапуска не присылать одно и то же повторно.
"""
import inspect
import json
import os
import re
import sqlite3
import threading
import time
from datetime import date, datetime, timedelta

from blueprints import runtime
from blueprints.common import validate_group, validate_subgroup
from blueprints.db import ensure_db_initialized


DEFAULT_SETTINGS = {
    "enabled": False,
    "advance": 10,
    "unit": "min",
    "group": "",
    "subgroup": "0",
    "notify_before": True,
    "notify_at_start": True,
    "notify_before_end": False,
    "end_advance": 5,
    "end_unit": "min",
}
UNITS = ("min", "hour", "day", "week")
END_UNITS = ("min", "hour")
MAX_ADVANCE = 60
NOTIFIED_TTL_SECONDS = 30 * 24 * 60 * 60
NOTIFIED_MAX_ENTRIES = 300
CHECK_INTERVAL = 60.0
PAIR_START_WINDOW = timedelta(minutes=15)
_settings_lock = threading.Lock()


def _log(message):
    try:
        print(f"[notifications] {message}", flush=True)
    except Exception:
        pass


def advance_delta(advance, unit):
    """Возвращает timedelta для настройки «напомнить за N ...»."""
    try:
        value = int(advance)
    except (TypeError, ValueError):
        value = 1
    value = max(1, min(MAX_ADVANCE, value))
    multipliers = {
        "min": timedelta(minutes=1),
        "hour": timedelta(hours=1),
        "day": timedelta(days=1),
        "week": timedelta(weeks=1),
    }
    return multipliers.get(unit, multipliers["min"]) * value


def normalize_settings(patch, base=None):
    """Проверяет частичное обновление настроек уведомлений."""
    if not isinstance(patch, dict):
        raise ValueError("invalid json")
    result = dict(DEFAULT_SETTINGS)
    if isinstance(base, dict):
        result.update(base)

    if "enabled" in patch:
        value = patch["enabled"]
        if isinstance(value, str):
            value = value.strip().lower() in ("1", "true", "yes", "on")
        result["enabled"] = bool(value)
    for bool_key in ("notify_before", "notify_at_start", "notify_before_end"):
        if bool_key in patch:
            value = patch[bool_key]
            if isinstance(value, str):
                value = value.strip().lower() in ("1", "true", "yes", "on")
            result[bool_key] = bool(value)
    if "advance" in patch:
        value = patch["advance"]
        if isinstance(value, bool):
            raise ValueError("advance must be a number")
        try:
            value = int(value)
        except (TypeError, ValueError):
            raise ValueError("advance must be a number")
        if value < 1 or value > MAX_ADVANCE:
            raise ValueError("advance out of range")
        result["advance"] = value
    if "unit" in patch:
        unit = str(patch["unit"] or "").strip()
        if unit not in UNITS:
            raise ValueError("invalid unit")
        result["unit"] = unit
    if "end_advance" in patch:
        value = patch["end_advance"]
        if isinstance(value, bool):
            raise ValueError("end_advance must be a number")
        try:
            value = int(value)
        except (TypeError, ValueError):
            raise ValueError("end_advance must be a number")
        if value < 1 or value > MAX_ADVANCE:
            raise ValueError("end_advance out of range")
        result["end_advance"] = value
    if "end_unit" in patch:
        unit = str(patch["end_unit"] or "").strip()
        if unit not in END_UNITS:
            raise ValueError("invalid end_unit")
        result["end_unit"] = unit
    if "group" in patch:
        group = str(patch["group"] or "").strip()
        if group:
            try:
                group = validate_group(group)
            except ValueError:
                raise ValueError("invalid group")
            if ".." in group or group.startswith(("/", "\\")):
                raise ValueError("invalid group")
        result["group"] = group
        if not group:
            result["subgroup"] = "0"
    if "subgroup" in patch and result["group"]:
        result["subgroup"] = validate_subgroup(patch["subgroup"])
    if not result["group"]:
        result["subgroup"] = "0"
    return result


def _row_to_settings(row):
    if row is None:
        return dict(DEFAULT_SETTINGS)
    return {
        "enabled": bool(row[0]),
        "advance": int(row[1] or 1),
        "unit": row[2] if row[2] in UNITS else "min",
        "group": row[3] or "",
        "subgroup": str(row[4] or "0"),
        "notify_before": bool(row[5]) if len(row) > 5 and row[5] is not None else True,
        "notify_at_start": bool(row[6]) if len(row) > 6 and row[6] is not None else True,
        "notify_before_end": bool(row[7]) if len(row) > 7 and row[7] is not None else False,
        "end_advance": max(1, min(MAX_ADVANCE, int(row[8] or 5))) if len(row) > 8 and row[8] is not None else 5,
        "end_unit": row[9] if len(row) > 9 and row[9] in END_UNITS else "min",
    }


def read_settings():
    """Читает настройки из SQLite; при отсутствии таблицы — значения по умолчанию."""
    try:
        ensure_db_initialized()
        conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
        try:
            row = conn.execute(
                "SELECT enabled, advance, unit, group_name, subgroup, "
                "notify_before, notify_at_start, notify_before_end, "
                "end_advance, end_unit "
                "FROM notification_settings WHERE id=1"
            ).fetchone()
        finally:
            conn.close()
        return _row_to_settings(row)
    except Exception as e:
        _log(f"не удалось прочитать настройки: {e}")
        return dict(DEFAULT_SETTINGS)


def save_settings(patch):
    """Сохраняет частичное обновление настроек атомарно и возвращает полный набор."""
    with _settings_lock:
        ensure_db_initialized()
        conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
        try:
            prev_isolation = conn.isolation_level
            conn.isolation_level = None
            try:
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute(
                    "SELECT enabled, advance, unit, group_name, subgroup, "
                    "notify_before, notify_at_start, notify_before_end, "
                    "end_advance, end_unit "
                    "FROM notification_settings WHERE id=1"
                ).fetchone()
                current = _row_to_settings(row)
                settings = normalize_settings(patch, current)
                conn.execute(
                    "INSERT INTO notification_settings "
                    "(id, enabled, advance, unit, group_name, subgroup, "
                    "notify_before, notify_at_start, notify_before_end, "
                    "end_advance, end_unit) "
                    "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                    "ON CONFLICT(id) DO UPDATE SET "
                    "enabled=excluded.enabled, advance=excluded.advance, "
                    "unit=excluded.unit, group_name=excluded.group_name, "
                    "subgroup=excluded.subgroup, "
                    "notify_before=excluded.notify_before, "
                    "notify_at_start=excluded.notify_at_start, "
                    "notify_before_end=excluded.notify_before_end, "
                    "end_advance=excluded.end_advance, "
                    "end_unit=excluded.end_unit",
                    (
                        1 if settings["enabled"] else 0,
                        settings["advance"],
                        settings["unit"],
                        settings["group"],
                        settings["subgroup"],
                        1 if settings["notify_before"] else 0,
                        1 if settings["notify_at_start"] else 0,
                        1 if settings["notify_before_end"] else 0,
                        settings["end_advance"],
                        settings["end_unit"],
                    ),
                )
                conn.execute("COMMIT")
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                raise
            finally:
                conn.isolation_level = prev_isolation
        finally:
            conn.close()
        return settings


def _parse_hhmm_part(part):
    parts = str(part or "").strip().split(":")
    if len(parts) != 2:
        return None
    try:
        hour, minute = int(parts[0]), int(parts[1])
    except (TypeError, ValueError):
        return None
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        return None
    return hour, minute


def _parse_hhmm(value):
    text = re.split(r"\s*[-–—]\s*", str(value or "").strip(), maxsplit=1)[0].strip()
    return _parse_hhmm_part(text)


def _item_start(date_str, time_range):
    try:
        parsed = date.fromisoformat(str(date_str))
    except (TypeError, ValueError):
        return None
    hhmm = _parse_hhmm(time_range)
    if hhmm is None:
        return None
    return datetime(parsed.year, parsed.month, parsed.day, hhmm[0], hhmm[1])


def _item_end(date_str, time_range):
    try:
        parsed = date.fromisoformat(str(date_str))
    except (TypeError, ValueError):
        return None
    parts = re.split(r"\s*[-–—]\s*", str(time_range or "").strip(), maxsplit=1)
    if len(parts) < 2:
        return None
    hhmm_start = _parse_hhmm_part(parts[0])
    hhmm_end = _parse_hhmm_part(parts[1])
    if hhmm_start is None or hhmm_end is None:
        return None
    start_dt = datetime(parsed.year, parsed.month, parsed.day, hhmm_start[0], hhmm_start[1])
    end_dt = datetime(parsed.year, parsed.month, parsed.day, hhmm_end[0], hhmm_end[1])
    if end_dt <= start_dt:
        return None
    return end_dt


def _event_occurrence_dates(event, start_date, end_date):
    base = _item_start(event.get("base_date"), event.get("time_range"))
    if base is None:
        return
    base_date = base.date()
    recurrence = str(event.get("recurrence") or "none")
    if recurrence == "none":
        if start_date <= base_date <= end_date:
            yield base_date
        return
    step = 7 if recurrence == "weekly" else 14 if recurrence == "biweekly" else 0
    if not step:
        return
    if base_date > end_date:
        return
    if base_date < start_date:
        k = (start_date - base_date).days // step
        current = base_date + timedelta(days=k * step)
        if current < start_date:
            current += timedelta(days=step)
    else:
        current = base_date
    while current <= end_date:
        yield current
        current += timedelta(days=step)


def _format_advance(advance, unit):
    value = max(1, min(MAX_ADVANCE, int(advance)))
    forms = {
        "min": ("минуту", "минуты", "минут"),
        "hour": ("час", "часа", "часов"),
        "day": ("день", "дня", "дней"),
        "week": ("неделю", "недели", "недель"),
    }
    one, few, many = forms.get(unit, forms["min"])
    mod100 = value % 100
    mod10 = value % 10
    if 11 <= mod100 <= 14:
        word = many
    elif mod10 == 1:
        word = one
    elif 2 <= mod10 <= 4:
        word = few
    else:
        word = many
    return f"{value} {word}"


def _format_date_ru(value):
    try:
        d = date.fromisoformat(value)
        return d.strftime("%d.%m.%Y")
    except (TypeError, ValueError):
        return value


def _default_schedule_loader(group, subgroup):
    from blueprints.api_schedule import _read_schedule_file, _resolve_schedule_file
    path = _resolve_schedule_file(group, subgroup)
    data = _read_schedule_file(path)
    return data if isinstance(data, list) else []


def _default_events_loader(group):
    try:
        ensure_db_initialized()
        conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
        try:
            rows = conn.execute(
                "SELECT id, group_name, base_date, time_range, lesson, "
                "type_name, teacher, location, is_event, recurrence, exceptions "
                "FROM custom_schedule WHERE group_name=?",
                (group,),
            ).fetchall()
        finally:
            conn.close()
    except Exception as e:
        _log(f"не удалось прочитать события: {e}")
        return []
    return [
        {
            "id": row[0],
            "group_name": row[1],
            "base_date": row[2],
            "time_range": row[3],
            "lesson": row[4],
            "type_name": row[5],
            "teacher": row[6],
            "location": row[7],
            "is_event": row[8],
            "recurrence": row[9],
            "exceptions": row[10],
        }
        for row in rows
    ]


def _default_attendance_url_loader(subject):
    """Ищет ссылку на посещаемость в Moodle (если активен кэш режима Pro)."""
    try:
        from moodle_pro import find_attendance_url_for_subject
        return find_attendance_url_for_subject(subject)
    except Exception as e:
        _log(f"не удалось найти ссылку посещаемости Moodle: {e}")
        return ""


def _accepts_action_url(fn):
    """Проверяет, принимает ли toast_sender третий аргумент/kwarg action_url."""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    params = list(sig.parameters.values())
    if any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params):
        return "kwarg"
    if "action_url" in sig.parameters:
        return "kwarg"
    pos = [
        p for p in params
        if p.kind in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
        )
    ]
    if len(pos) >= 3 or any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params):
        return "pos"
    return False


def _show_windows_toast(title, body, action_url=""):
    """Показывает Windows toast через PowerShell WinRT без инъекций и коллизий Tag."""
    if os.name != "nt":
        return False
    import subprocess
    import uuid
    from xml.sax.saxutils import escape as xml_escape, quoteattr as xml_quoteattr

    icon = ""
    for base in (runtime.BASE_DIR, runtime.BUNDLE_DIR):
        if not base:
            continue
        candidate = os.path.join(base, "icon.ico")
        if os.path.exists(candidate):
            icon = os.path.abspath(candidate)
            break
    safe_url = str(action_url or "").strip()
    if not safe_url.startswith(("http://", "https://")):
        safe_url = ""

    launch_attr = f" launch={xml_quoteattr(safe_url)}" if safe_url else ""
    img_xml = f'<image placement="appLogoOverride" src={xml_quoteattr(icon)}/>' if icon else ""
    actions_xml = (
        f'<actions><action content="Отметиться в Moodle" arguments={xml_quoteattr(safe_url)} '
        f'activationType="protocol"/></actions>'
        if safe_url else ""
    )
    toast_xml = (
        f'<toast duration="short"{launch_attr}>'
        f'<visual><binding template="ToastGeneric">'
        f'{img_xml}'
        f'<text>{xml_escape(str(title or ""))}</text>'
        f'<text>{xml_escape(str(body or ""))}</text>'
        f'</binding></visual>'
        f'{actions_xml}'
        f'</toast>'
    )
    toast_tag = uuid.uuid4().hex[:16]
    ps_script = (
        "$ErrorActionPreference = 'Stop'\n"
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null\n"
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null\n"
        "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument\n"
        "$xml.LoadXml($env:EZH_TOAST_XML)\n"
        "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)\n"
        "$toast.Tag = $env:EZH_TOAST_TAG\n"
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('EzhDailyPlanner').Show($toast)\n"
    )
    ps_exe = os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"),
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    )
    if not os.path.isfile(ps_exe):
        ps_exe = "powershell.exe"
    env = dict(os.environ)
    env["EZH_TOAST_XML"] = toast_xml
    env["EZH_TOAST_TAG"] = toast_tag
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(
            [ps_exe, "-NoProfile", "-NonInteractive", "-Command", ps_script],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=10,
            creationflags=creationflags,
        )
        if proc.returncode != 0:
            err = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
            _log(f"не удалось показать тост (rc={proc.returncode}): {err[:300]}")
            return False
        return True
    except Exception as e:
        _log(f"не удалось показать тост: {e}")
        return False


class NotificationService:
    """Фоновый поток, который каждую минуту проверяет расписание."""

    def __init__(self, state_path=None, toast_sender=None,
                 schedule_loader=None, events_loader=None, interval=CHECK_INTERVAL,
                 clock=None, attendance_url_loader=None):
        self._fixed_state_path = state_path
        self.state_path = state_path or os.path.join(
            runtime.DATA_DIR or ".", "notification_state.json")
        self.toast_sender = toast_sender or _show_windows_toast
        self._toast_action_mode = _accepts_action_url(self.toast_sender)
        self.schedule_loader = schedule_loader or _default_schedule_loader
        self.events_loader = events_loader or _default_events_loader
        self.attendance_url_loader = (
            attendance_url_loader or _default_attendance_url_loader
        )
        self.interval = max(5.0, float(interval))
        self.clock = clock or datetime.now
        self._stop_event = threading.Event()
        self._thread = None
        self._lock = threading.Lock()
        self._notified = self._load_state()

    def _sync_state_path(self):
        if self._fixed_state_path:
            return
        expected = os.path.join(runtime.DATA_DIR or ".", "notification_state.json")
        if expected != self.state_path:
            self.state_path = expected
            self._notified = self._load_state()

    def _load_state(self):
        try:
            with open(self.state_path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if not isinstance(raw, dict):
                return {}
            result = {}
            for key, ts in raw.items():
                try:
                    value = float(ts)
                except (TypeError, ValueError):
                    continue
                if key and value > 0:
                    result[str(key)] = value
            return result
        except (OSError, ValueError, TypeError):
            return {}

    def _save_state(self):
        self._sync_state_path()
        try:
            os.makedirs(os.path.dirname(self.state_path) or ".", exist_ok=True)
            tmp = self.state_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self._notified, f, ensure_ascii=False)
            os.replace(tmp, self.state_path)
        except OSError as e:
            _log(f"не удалось сохранить состояние: {e}")

    def _prune_state(self, now_ts):
        cutoff = now_ts - NOTIFIED_TTL_SECONDS
        for key, ts in list(self._notified.items()):
            if ts < cutoff:
                self._notified.pop(key, None)
        if len(self._notified) > NOTIFIED_MAX_ENTRIES:
            newest = sorted(
                self._notified.items(), key=lambda item: item[1], reverse=True)
            self._notified = dict(newest[:NOTIFIED_MAX_ENTRIES])

    def _send(self, key, title, body, now_ts, action_url=""):
        try:
            if action_url and self._toast_action_mode == "kwarg":
                sent = self.toast_sender(title, body, action_url=action_url)
            elif action_url and self._toast_action_mode == "pos":
                sent = self.toast_sender(title, body, action_url)
            else:
                sent = self.toast_sender(title, body)
        except Exception as e:
            _log(f"ошибка отправки: {e}")
            return False
        if sent is False:
            return False
        self._notified[key] = now_ts
        return True

    @staticmethod
    def _parse_exceptions(event):
        raw_exceptions = event.get("exceptions")
        try:
            parsed = json.loads(raw_exceptions) if raw_exceptions else []
            if isinstance(parsed, list):
                return {str(x) for x in parsed}
        except (TypeError, ValueError):
            pass
        return set()

    def _pair_start_notification(self, item, date_str, now):
        start = _item_start(date_str, item.get("time_range"))
        if start is None or now < start or now >= start + PAIR_START_WINDOW:
            return None
        time_range = str(item.get("time_range") or "")
        lesson = str(item.get("lesson") or "Пара")
        key = f"pair_start|{date_str}|{lesson}|{time_range}"
        if key in self._notified:
            return None
        title = "Началась пара, не забудь отметиться"
        body = lesson
        if item.get("location"):
            body += f" — {item['location']}"
        if item.get("teacher"):
            body += f"\n{item['teacher']}"
        att_url = ""
        if self.attendance_url_loader:
            try:
                candidate = str(self.attendance_url_loader(lesson) or "").strip()
                if candidate.startswith(("http://", "https://")):
                    att_url = candidate
            except Exception as e:
                _log(f"ошибка получения ссылки Moodle: {e}")
        if att_url:
            body += f"\n🔗 Отметиться в Moodle: {att_url}"
        return key, title, body, att_url

    def _pair_end_notification(self, item, date_str, now, end_advance):
        start = _item_start(date_str, item.get("time_range"))
        end = _item_end(date_str, item.get("time_range"))
        if start is None or end is None:
            return None
        notify_from = max(start, end - end_advance)
        if now < notify_from or now >= end:
            return None
        time_range = str(item.get("time_range") or "")
        lesson = str(item.get("lesson") or "Пара")
        key = f"pair_end|{date_str}|{lesson}|{time_range}"
        if key in self._notified:
            return None
        adv_text = _format_advance(
            self.settings.get("end_advance", 5),
            self.settings.get("end_unit", "min"),
        )
        title = f"До конца пары {adv_text}"
        body = lesson
        if item.get("location"):
            body += f" — {item['location']}"
        if item.get("teacher"):
            body += f"\n{item['teacher']}"
        end_str = end.strftime("%H:%M")
        body += f"\n🏁 Конец в {end_str}"
        return key, title, body

    def _pair_notification(self, pair, now, advance):
        start = _item_start(pair.get("date"), pair.get("time_range"))
        if start is None:
            return None
        if start <= now or now < start - advance:
            return None
        time_range = str(pair.get("time_range") or "")
        key = "pair|{}|{}|{}|{}".format(
            pair.get("date", ""), pair.get("n", ""),
            pair.get("lesson", ""), time_range)
        if key in self._notified:
            return None
        title = f"Пара через {_format_advance(self.settings['advance'], self.settings['unit'])}"
        body = str(pair.get("lesson") or "Пара")
        if pair.get("location"):
            body += f" — {pair['location']}"
        if pair.get("teacher"):
            body += f"\n{pair['teacher']}"
        return key, title, body

    def _event_notifications(self, event, now, advance):
        exceptions = set()
        raw_exceptions = event.get("exceptions")
        try:
            parsed = json.loads(raw_exceptions) if raw_exceptions else []
            if isinstance(parsed, list):
                exceptions = {str(x) for x in parsed}
        except (TypeError, ValueError):
            pass
        for occurrence in _event_occurrence_dates(
                event, now.date(), (now + advance).date()):
            date_str = occurrence.isoformat()
            if date_str in exceptions:
                continue
            start = _item_start(date_str, event.get("time_range"))
            if start is None or start <= now or now < start - advance:
                continue
            time_range = str(event.get("time_range") or "")
            key = f"event|{date_str}|{event.get('lesson', '')}|{time_range}"
            if key in self._notified:
                continue
            title_kind = "Событие" if event.get("is_event") in (1, True, "1") else "Пара"
            title = f"{title_kind} через {_format_advance(self.settings['advance'], self.settings['unit'])}"
            body = str(event.get("lesson") or "Событие")
            if event.get("location"):
                body += f" — {event['location']}"
            if event.get("teacher"):
                body += f"\n{event['teacher']}"
            body += f"\n📅 {_format_date_ru(date_str)}, {time_range}"
            yield key, title, body

    def check_once(self, now=None):
        """Проверяет расписание и отправляет подходящие уведомления.

        Возвращает список отправленных уведомлений (для тестов и логов).
        """
        with self._lock:
            self._sync_state_path()
            if now is None:
                now = self.clock()
            if now.tzinfo is not None:
                now = now.astimezone().replace(tzinfo=None)

            settings = read_settings()
            self.settings = settings
            if not settings["enabled"] or not settings["group"]:
                return []

            notify_before = settings.get("notify_before", True)
            notify_at_start = settings.get("notify_at_start", True)
            notify_before_end = settings.get("notify_before_end", False)
            advance = advance_delta(settings["advance"], settings["unit"])
            end_advance = advance_delta(
                settings.get("end_advance", 5), settings.get("end_unit", "min")
            )
            now_ts = now.timestamp()
            self._prune_state(now_ts)
            sent = []
            changed = False

            def _emit_pair_phase(item, date_str):
                nonlocal changed
                if notify_at_start:
                    sc = self._pair_start_notification(item, date_str, now)
                    if sc is not None:
                        key, title, body, att_url = sc
                        if self._send(key, title, body, now_ts, action_url=att_url):
                            out = {"key": key, "title": title, "body": body}
                            if att_url:
                                out["action_url"] = att_url
                            sent.append(out)
                            changed = True
                if notify_before_end:
                    ec = self._pair_end_notification(item, date_str, now, end_advance)
                    if ec is not None:
                        key, title, body = ec
                        if self._send(key, title, body, now_ts):
                            sent.append({"key": key, "title": title, "body": body})
                            changed = True

            try:
                pairs = self.schedule_loader(settings["group"], settings["subgroup"])
            except Exception as e:
                _log(f"не удалось прочитать расписание: {e}")
                pairs = []
            for pair in pairs or []:
                if notify_before:
                    candidate = self._pair_notification(pair, now, advance)
                    if candidate is not None:
                        key, title, body = candidate
                        if self._send(key, title, body, now_ts):
                            sent.append({"key": key, "title": title, "body": body})
                            changed = True
                _emit_pair_phase(pair, str(pair.get("date") or ""))

            try:
                events = self.events_loader(settings["group"])
            except Exception as e:
                _log(f"не удалось прочитать события: {e}")
                events = []
            for event in events or []:
                if notify_before:
                    for key, title, body in self._event_notifications(
                            event, now, advance):
                        if self._send(key, title, body, now_ts):
                            sent.append({"key": key, "title": title, "body": body})
                            changed = True
                if event.get("is_event") not in (1, True, "1"):
                    exceptions = self._parse_exceptions(event)
                    for occurrence in _event_occurrence_dates(
                            event, now.date(), now.date()):
                        date_str = occurrence.isoformat()
                        if date_str in exceptions:
                            continue
                        _emit_pair_phase(event, date_str)

            if changed:
                self._save_state()
            return sent

    def start(self):
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._thread = threading.Thread(
                target=self._run, name="ezh-notifications", daemon=True)
            self._thread.start()

    def _run(self):
        while not self._stop_event.is_set():
            try:
                self.check_once()
            except Exception as e:
                _log(f"ошибка проверки: {e}")
            if self._stop_event.wait(self.interval):
                break

    def stop(self):
        self._stop_event.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=3.0)
        self._thread = None
