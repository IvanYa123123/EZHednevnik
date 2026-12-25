"""Режим нескольких аккаунтов с полной изоляцией файлов по папкам.

Каждый аккаунт хранит личные данные в отдельной директории:
  <GLOBAL_DATA_DIR>/accounts/<account_id>/
    - planner.db (+ -wal / -shm)
    - schedules/
    - custom_groups.json
    - .sync_times.json
    - moodle_cookies.json
    - .moodle_creds
    - moodle_stats_cache.json
    - moodle_errors.log (+ .1)
    - .lock_key
    - notification_state.json
    - frontend_prefs.json (снимок localStorage этого аккаунта)

Общие публичные кэши (teachers.json, teacher_schedules/, locations_cache.json,
room_schedules/, weather/, updater_config.json, webview/) остаются в <GLOBAL_DATA_DIR>.
"""
import base64
import hmac
import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid

from flask import Blueprint, jsonify, request

from . import app_lock, common, db, runtime
from .common import atomic_write_json, validate_group, validate_slug, validate_subgroup
from .extensions import limiter

bp = Blueprint('accounts', __name__)

_ACCOUNTS_REGISTRY_FILE = "accounts.json"
_ACCOUNTS_DIRNAME = "accounts"
_PREFS_FILENAME = "frontend_prefs.json"
_ADMIN_LOCK_FILE = "accounts_admin_lock.json"
_ADMIN_PEPPER_FILE = ".accounts_admin_key"
_ADMIN_FAILURES_FILE = "accounts_admin_failures.json"
_DEFAULT_ACCOUNT_ID = "default"
_ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_VALID_ROLES = frozenset(("student", "teacher"))
_MAX_PREFS_KEYS = 250
_MAX_PREFS_VALUE_LEN = 32768
_MAX_ACCOUNTS = 20

_PER_ACCOUNT_ITEMS = (
    "planner.db", "planner.db-wal", "planner.db-shm",
    "schedules",
    "custom_groups.json", ".sync_times.json",
    "moodle_cookies.json", ".moodle_creds",
    "moodle_stats_cache.json",
    "moodle_errors.log", "moodle_errors.log.1",
    ".lock_key",
    "notification_state.json",
    _PREFS_FILENAME,
)

_switch_lock = threading.RLock()


def _global_data_dir():
    return runtime.GLOBAL_DATA_DIR or runtime.DATA_DIR or "."


def _accounts_root():
    return os.path.join(_global_data_dir(), _ACCOUNTS_DIRNAME)


def _registry_path():
    return os.path.join(_global_data_dir(), _ACCOUNTS_REGISTRY_FILE)


def _account_dir(acc_id: str) -> str:
    if not acc_id or not _ACCOUNT_ID_RE.match(acc_id):
        raise ValueError("invalid account id")
    root = os.path.abspath(_accounts_root())
    target = os.path.abspath(os.path.join(root, acc_id))
    if os.path.commonpath([root, target]) != root or target == root:
        raise ValueError("invalid account path")
    return target


def _prefs_path(acc_id: str) -> str:
    return os.path.join(_account_dir(acc_id), _PREFS_FILENAME)


def _sanitize_prefs(raw) -> dict:
    if not isinstance(raw, dict):
        return {}
    clean = {}
    count = 0
    for k, v in raw.items():
        if count >= _MAX_PREFS_KEYS:
            break
        key = str(k or "").strip()
        if not key or len(key) > 120:
            continue
        if v is None:
            continue
        val = str(v)
        if len(val) > _MAX_PREFS_VALUE_LEN:
            continue
        clean[key] = val
        count += 1
    return clean


def _load_prefs(acc_id: str) -> dict:
    path = _prefs_path(acc_id)
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return _sanitize_prefs(json.load(f))
    except (OSError, ValueError):
        return {}


def _save_prefs(acc_id: str, prefs: dict):
    clean = _sanitize_prefs(prefs)
    os.makedirs(_account_dir(acc_id), exist_ok=True)
    atomic_write_json(_prefs_path(acc_id), clean, ensure_ascii=False)


def _build_initial_prefs(acc: dict) -> dict:
    role = acc.get("role") or "student"
    teacher = role == "teacher"
    prefs = {
        "ezhUserRole": role,
        "ezhWidgetsOnboarded": "1",
        "showWidgetMiniCal": "false",
        "showWidgetGlobal": "false",
        "showWidgetLabs": "false",
        "showWidgetSuggestions": "false",
        "showWidgetPacing": "false",
        "showWidgetWeather": "false",
        "showWidgetRoom": "true" if teacher else "false",
        "showWidgetTeachingLoad": "false",
        "showWidgetRoomOccupancy": "false",
        "showWidgetLabsPro": "false",
        "showWidgetMoodleAvg": "false",
        "showWidgetMoodleSubj": "false",
        "showWidgetAttendance": "false",
        "showFriendsSection": "false" if teacher else "true",
        "showTeachersSection": "true",
        "separateFriendsTeachers": "true" if teacher else "false",
        "friendsTeachersTab": "teachers" if teacher else "friends",
        "teacherMainTab": "teachers",
    }
    if teacher:
        if acc.get("teacher_slug"):
            prefs["ezhTeacherSlug"] = acc["teacher_slug"]
        if acc.get("teacher_name"):
            prefs["ezhTeacherName"] = acc["teacher_name"]
    else:
        if acc.get("group"):
            prefs["savedGroup"] = acc["group"]
        prefs["savedSubgroup"] = str(acc.get("subgroup") or "0")
    return prefs


def _default_label(role: str, group: str = "", teacher_name: str = "") -> str:
    if role == "teacher":
        return (teacher_name or "").strip() or "Преподаватель"
    return (group or "").strip() or "Студент"


def _make_account_entry(acc_id, role, group="", subgroup="0",
                        teacher_slug="", teacher_name="", label=""):
    role = role if role in _VALID_ROLES else "student"
    return {
        "id": acc_id,
        "role": role,
        "label": (label or "").strip()[:80] or _default_label(role, group, teacher_name),
        "group": (group or "").strip()[:96] if role == "student" else "",
        "subgroup": validate_subgroup(subgroup) if role == "student" else "0",
        "teacher_slug": (teacher_slug or "").strip()[:80] if role == "teacher" else "",
        "teacher_name": (teacher_name or "").strip()[:120] if role == "teacher" else "",
        "created_at": int(time.time()),
    }


def _admin_lock_path() -> str:
    return os.path.join(_global_data_dir(), _ADMIN_LOCK_FILE)


def _admin_pepper_path() -> str:
    return os.path.join(_global_data_dir(), _ADMIN_PEPPER_FILE)


def _read_admin_pepper() -> bytes:
    try:
        with open(_admin_pepper_path(), "rb") as f:
            raw = f.read()
        if len(raw) >= 32:
            return raw[:32]
    except OSError:
        pass
    return b""


def _get_or_create_admin_pepper() -> bytes:
    existing = _read_admin_pepper()
    if existing:
        return existing
    directory = _global_data_dir()
    os.makedirs(directory, exist_ok=True)
    pepper = os.urandom(32)
    path = _admin_pepper_path()
    fd, tmp = tempfile.mkstemp(prefix=".admlock-", dir=directory)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(pepper)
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
    return pepper


def has_admin_ops_password() -> bool:
    path = _admin_lock_path()
    if not os.path.isfile(path):
        return False
    try:
        with open(path, "r", encoding="utf-8") as f:
            rec = json.load(f)
        return isinstance(rec, dict) and bool(rec.get("hash")) and bool(rec.get("salt"))
    except (OSError, ValueError):
        return False


def set_admin_ops_password(password: str):
    password = app_lock.validate_new_password(password)
    pepper = _get_or_create_admin_pepper()
    salt = os.urandom(32)
    derived = app_lock._derive_key(password, salt, pepper)
    rec = {
        "v": 1,
        "alg": "scrypt",
        "n": app_lock._SCRYPT_N,
        "r": app_lock._SCRYPT_R,
        "p": app_lock._SCRYPT_P,
        "salt": base64.b64encode(salt).decode("ascii"),
        "hash": base64.b64encode(derived).decode("ascii"),
        "updated_at": int(time.time()),
    }
    atomic_write_json(_admin_lock_path(), rec, ensure_ascii=False)


def verify_admin_ops_password(password: str) -> bool:
    if not isinstance(password, str) or not password or len(password) > app_lock.MAX_PASSWORD_LEN:
        return False
    if not has_admin_ops_password():
        return False
    pepper = _read_admin_pepper()
    if not pepper:
        return False
    try:
        with open(_admin_lock_path(), "r", encoding="utf-8") as f:
            rec = json.load(f)
        salt = base64.b64decode(rec["salt"])
        expected = base64.b64decode(rec["hash"])
        n = int(rec.get("n") or app_lock._SCRYPT_N)
        r = int(rec.get("r") or app_lock._SCRYPT_R)
        p = int(rec.get("p") or app_lock._SCRYPT_P)
        computed = app_lock._derive_key(password, salt, pepper, n=n, r=r, p=p)
        return hmac.compare_digest(computed, expected)
    except Exception:
        return False


def _admin_failures_path() -> str:
    return os.path.join(_global_data_dir(), _ADMIN_FAILURES_FILE)


def _check_admin_cooldown() -> int:
    try:
        with open(_admin_failures_path(), "r", encoding="utf-8") as f:
            st = json.load(f)
        locked_until = float(st.get("locked_until") or 0)
    except (OSError, ValueError, TypeError):
        return 0
    rem = locked_until - time.time()
    if rem > 0:
        import math
        return max(1, int(math.ceil(rem)))
    return 0


def _record_admin_failure() -> int:
    failures = 0
    try:
        with open(_admin_failures_path(), "r", encoding="utf-8") as f:
            st = json.load(f)
        failures = int(st.get("failures") or 0)
    except (OSError, ValueError, TypeError):
        failures = 0
    failures += 1
    cooldown = 0
    if failures == 5:
        cooldown = 30
    elif failures > 5:
        cooldown = 60
    payload = {
        "failures": failures,
        "locked_until": (time.time() + cooldown) if cooldown else 0,
    }
    try:
        atomic_write_json(_admin_failures_path(), payload)
    except OSError:
        pass
    return cooldown


def _clear_admin_failures():
    path = _admin_failures_path()
    try:
        if os.path.exists(path):
            os.remove(path)
    except OSError:
        pass


def _verify_admin_credential(admin_id: str, password: str) -> tuple:
    """Проверяет пароль администратора.

    Возвращает (ok, needs_password, reason_label).
    """
    admin_has_pw = bool(admin_id) and app_lock.has_password_in_dir(_account_dir(admin_id))
    ops_has_pw = has_admin_ops_password()
    if admin_has_pw:
        ok = bool(password) and app_lock.verify_password_in_dir(_account_dir(admin_id), password)
        return ok, True, "пароль аккаунта-администратора"
    if ops_has_pw:
        ok = bool(password) and verify_admin_ops_password(password)
        return ok, True, "пароль администрирования аккаунтами"
    return True, False, ""


def _load_registry() -> dict:
    path = _registry_path()
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {"active_id": "", "admin_id": "", "accounts": []}
    if not isinstance(raw, dict):
        return {"active_id": "", "admin_id": "", "accounts": []}
    raw_accounts = raw.get("accounts")
    accounts = []
    seen = set()
    if isinstance(raw_accounts, list):
        for item in raw_accounts:
            if not isinstance(item, dict):
                continue
            acc_id = str(item.get("id") or "").strip()
            if not acc_id or not _ACCOUNT_ID_RE.match(acc_id) or acc_id in seen:
                continue
            seen.add(acc_id)
            entry = _make_account_entry(
                acc_id=acc_id,
                role=str(item.get("role") or "student"),
                group=str(item.get("group") or ""),
                subgroup=str(item.get("subgroup") or "0"),
                teacher_slug=str(item.get("teacher_slug") or ""),
                teacher_name=str(item.get("teacher_name") or ""),
                label=str(item.get("label") or ""),
            )
            try:
                entry["created_at"] = int(item.get("created_at") or entry["created_at"])
            except (TypeError, ValueError):
                pass
            accounts.append(entry)
    active_id = str(raw.get("active_id") or "").strip()
    if active_id not in seen:
        active_id = accounts[0]["id"] if accounts else ""
    admin_id = str(raw.get("admin_id") or "").strip()
    if admin_id not in seen:
        admin_id = accounts[0]["id"] if accounts else ""
    return {"active_id": active_id, "admin_id": admin_id, "accounts": accounts}


def _save_registry(reg: dict):
    os.makedirs(_global_data_dir(), exist_ok=True)
    atomic_write_json(_registry_path(), reg, ensure_ascii=False, indent=2)


def _move_item(src: str, dst: str):
    if not os.path.exists(src) or os.path.exists(dst):
        return False
    try:
        os.replace(src, dst)
        return True
    except OSError:
        try:
            if os.path.isdir(src):
                shutil.copytree(src, dst)
            else:
                shutil.copy2(src, dst)
            return True
        except OSError:
            return False


def _migrate_legacy_to_default(global_dir: str, default_dir: str):
    os.makedirs(default_dir, exist_ok=True)
    db_moved = False
    for name in _PER_ACCOUNT_ITEMS:
        if name in ("planner.db-wal", "planner.db-shm") and not db_moved:
            continue
        src = os.path.join(global_dir, name)
        dst = os.path.join(default_dir, name)
        if not os.path.exists(src) or os.path.exists(dst):
            continue
        ok = _move_item(src, dst)
        if ok and name == "planner.db":
            db_moved = True


def _apply_runtime_paths(acc_id: str, reinit_db: bool = True, reset_auth: bool = False):
    acc_dir = _account_dir(acc_id)
    schedules_dir = os.path.join(acc_dir, "schedules")
    os.makedirs(schedules_dir, exist_ok=True)

    runtime.ACTIVE_ACCOUNT_ID = acc_id
    runtime.DATA_DIR = acc_dir
    runtime.DB_FILE = os.path.join(acc_dir, "planner.db")
    runtime.SCHEDULES_DIR = schedules_dir
    runtime.CUSTOM_GROUPS_FILE = os.path.join(acc_dir, "custom_groups.json")
    runtime.SYNC_TIMES_FILE = os.path.join(acc_dir, ".sync_times.json")

    if hasattr(common, "reset_path_caches"):
        common.reset_path_caches()

    try:
        from . import api_tasks
        if hasattr(api_tasks, "reset_schedule_cache"):
            api_tasks.reset_schedule_cache()
    except Exception:
        pass

    if reinit_db:
        db.close_all_dbs()
        db._db_ready = False
        db.ensure_db_initialized()

    try:
        app_lock._invalidate_enabled_cache()
        if reset_auth:
            with app_lock._state_lock:
                app_lock._unlocked_sessions.clear()
            app_lock.mark_prompted_this_run(False)
    except Exception:
        pass

    if reset_auth or reinit_db:
        try:
            import moodle_pro
            if hasattr(moodle_pro, "set_account_data_dir"):
                moodle_pro.set_account_data_dir(acc_dir)
            if reset_auth and hasattr(moodle_pro, "reset_runtime_state"):
                moodle_pro.reset_runtime_state()
        except Exception:
            pass
    else:
        try:
            import moodle_pro
            if hasattr(moodle_pro, "set_account_data_dir"):
                moodle_pro.set_account_data_dir(acc_dir)
        except Exception:
            pass


def _account_has_password(acc_id: str) -> bool:
    return app_lock.has_password_in_dir(_account_dir(acc_id))


def _serialize_account(acc: dict, admin_id: str = "") -> dict:
    out = dict(acc)
    out["has_password"] = _account_has_password(acc["id"])
    out["is_admin"] = bool(admin_id and acc["id"] == admin_id)
    return out


def _registry_payload(reg: dict) -> dict:
    admin_id = reg.get("admin_id") or (reg["accounts"][0]["id"] if reg["accounts"] else "")
    admin_has_pw = bool(admin_id) and _account_has_password(admin_id)
    ops_has_pw = has_admin_ops_password()
    return {
        "active_id": reg["active_id"],
        "admin_id": admin_id,
        "admin_has_password": admin_has_pw,
        "admin_ops_password_set": ops_has_pw,
        "needs_admin_protection": not admin_has_pw and not ops_has_pw,
        "accounts": [_serialize_account(a, admin_id) for a in reg["accounts"]],
    }


def init_accounts(global_data_dir: str) -> str:
    """Инициализирует хранилище аккаунтов и активирует текущий профиль.

    Вызывается один раз на старте в app.py. При первом запуске после
    обновления переносит существующие личные файлы из data/ в data/accounts/default/.
    """
    with _switch_lock:
        runtime.GLOBAL_DATA_DIR = global_data_dir
        os.makedirs(_accounts_root(), exist_ok=True)

        reg = _load_registry()
        if not reg["accounts"]:
            default_dir = _account_dir(_DEFAULT_ACCOUNT_ID)
            _migrate_legacy_to_default(global_data_dir, default_dir)
            entry = _make_account_entry(
                acc_id=_DEFAULT_ACCOUNT_ID,
                role="student",
                label="Основной аккаунт",
            )
            reg = {"active_id": _DEFAULT_ACCOUNT_ID, "admin_id": _DEFAULT_ACCOUNT_ID, "accounts": [entry]}
            _save_registry(reg)

        active_id = reg["active_id"] or reg["accounts"][0]["id"]
        _apply_runtime_paths(active_id, reinit_db=False, reset_auth=False)
        return active_id


def _merge_identity_prefs(prefs: dict, acc: dict) -> dict:
    out = dict(prefs or {})
    role = acc.get("role") or "student"
    out["ezhUserRole"] = role
    if role == "teacher":
        if acc.get("teacher_slug") and not out.get("ezhTeacherSlug"):
            out["ezhTeacherSlug"] = acc["teacher_slug"]
        if acc.get("teacher_name") and not out.get("ezhTeacherName"):
            out["ezhTeacherName"] = acc["teacher_name"]
    else:
        if acc.get("group") and not out.get("savedGroup"):
            out["savedGroup"] = acc["group"]
        if "savedSubgroup" not in out:
            out["savedSubgroup"] = str(acc.get("subgroup") or "0")
    return out


# ============================================================
#  HTTP API
# ============================================================

@bp.route("/api/accounts", methods=["GET"])
@limiter.limit("120 per minute")
def list_accounts():
    with _switch_lock:
        reg = _load_registry()
        return jsonify(_registry_payload(reg))


@bp.route("/api/accounts/admin/set-password", methods=["POST"])
@limiter.limit("20 per minute")
def set_admin_password():
    """Задаёт пароль либо на аккаунт-администратор, либо на администрирование аккаунтами."""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "invalid json"}), 400

    mode = str(data.get("mode") or "").strip()
    password = data.get("password")
    current_password = str(data.get("current_password") or "")
    if mode not in ("admin_account", "admin_ops"):
        return jsonify({"error": "mode must be 'admin_account' or 'admin_ops'"}), 400

    try:
        app_lock.validate_new_password(password)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    with _switch_lock:
        reg = _load_registry()
        admin_id = reg["admin_id"]
        if not admin_id:
            return jsonify({"error": "no admin account"}), 404

        if mode == "admin_account":
            admin_dir = _account_dir(admin_id)
            if app_lock.has_password_in_dir(admin_dir):
                retry = _check_admin_cooldown()
                if retry > 0:
                    return jsonify({
                        "error": f"Слишком много неверных попыток. Подождите {retry} сек.",
                        "retry_after": retry,
                    }), 429
                if not app_lock.verify_password_in_dir(admin_dir, current_password):
                    cd = _record_admin_failure()
                    if cd > 0:
                        return jsonify({
                            "error": f"Слишком много неверных попыток. Подождите {cd} сек.",
                            "retry_after": cd,
                        }), 429
                    return jsonify({"error": "Неверный текущий пароль администратора"}), 403
                _clear_admin_failures()
            app_lock.set_password_in_dir(admin_dir, password)
            if admin_id == reg["active_id"]:
                app_lock.mark_prompted_this_run(True)
        else:
            if has_admin_ops_password():
                retry = _check_admin_cooldown()
                if retry > 0:
                    return jsonify({
                        "error": f"Слишком много неверных попыток. Подождите {retry} сек.",
                        "retry_after": retry,
                    }), 429
                ok, _, _ = _verify_admin_credential(admin_id, current_password)
                if not ok:
                    cd = _record_admin_failure()
                    if cd > 0:
                        return jsonify({
                            "error": f"Слишком много неверных попыток. Подождите {cd} сек.",
                            "retry_after": cd,
                        }), 429
                    return jsonify({"error": "Неверный текущий пароль администрирования"}), 403
                _clear_admin_failures()
            set_admin_ops_password(password)

        payload = _registry_payload(reg)
        payload["ok"] = True
        payload["mode"] = mode
        resp = jsonify(payload)
        if mode == "admin_account" and admin_id == reg["active_id"]:
            app_lock.attach_session_cookie(resp, app_lock.create_session_token())
        return resp


@bp.route("/api/accounts/admin/transfer", methods=["POST"])
@limiter.limit("20 per minute")
def transfer_admin_role():
    """Переносит звание «Администратор» на другой аккаунт."""
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "invalid json"}), 400

    target_id = str(data.get("target_id") or "").strip()
    admin_password = str(data.get("admin_password") or "")
    target_password = str(data.get("target_password") or "")

    if not target_id or not _ACCOUNT_ID_RE.match(target_id):
        return jsonify({"error": "invalid target_id"}), 400

    with _switch_lock:
        reg = _load_registry()
        admin_id = reg["admin_id"]
        if target_id == admin_id:
            return jsonify({"error": "Этот аккаунт уже является администратором"}), 400
        target = next((a for a in reg["accounts"] if a["id"] == target_id), None)
        if target is None:
            return jsonify({"error": "Целевой аккаунт не найден"}), 404

        admin_has_pw = bool(admin_id) and app_lock.has_password_in_dir(_account_dir(admin_id))
        ops_has_pw = has_admin_ops_password()
        target_has_pw = app_lock.has_password_in_dir(_account_dir(target_id))
        if admin_has_pw or ops_has_pw or target_has_pw:
            retry = _check_admin_cooldown()
            if retry > 0:
                return jsonify({
                    "error": f"Слишком много неверных попыток. Подождите {retry} сек.",
                    "retry_after": retry,
                }), 429

        admin_ok, admin_needs_pw, admin_reason = _verify_admin_credential(admin_id, admin_password)
        if admin_needs_pw and not admin_ok:
            cd = _record_admin_failure() if admin_password else 0
            if cd > 0:
                return jsonify({
                    "error": f"Слишком много неверных попыток. Подождите {cd} сек.",
                    "retry_after": cd,
                    "field": "admin_password",
                }), 429
            return jsonify({
                "error": f"Неверный {admin_reason}",
                "field": "admin_password",
            }), 403

        if target_has_pw:
            if not app_lock.verify_password_in_dir(_account_dir(target_id), target_password):
                cd = _record_admin_failure() if target_password else 0
                if cd > 0:
                    return jsonify({
                        "error": f"Слишком много неверных попыток. Подождите {cd} сек.",
                        "retry_after": cd,
                        "field": "target_password",
                    }), 429
                return jsonify({
                    "error": "Неверный пароль целевого аккаунта",
                    "field": "target_password",
                }), 403

        if admin_needs_pw or target_has_pw:
            _clear_admin_failures()
        reg["admin_id"] = target_id
        _save_registry(reg)

        payload = _registry_payload(reg)
        payload["ok"] = True
        return jsonify(payload)


@bp.route("/api/accounts", methods=["POST"])
@limiter.limit("30 per minute")
def create_account():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "invalid json"}), 400

    role = str(data.get("role") or "").strip().lower()
    if role not in _VALID_ROLES:
        return jsonify({"error": "role must be 'student' or 'teacher'"}), 400

    group = ""
    subgroup = "0"
    teacher_slug = ""
    teacher_name = ""
    if role == "student":
        raw_group = str(data.get("group") or "").strip()
        if raw_group:
            try:
                group = validate_group(raw_group)
            except ValueError as e:
                return jsonify({"error": str(e)}), 400
        subgroup = validate_subgroup(data.get("subgroup"))
    else:
        raw_slug = str(data.get("teacher_slug") or "").strip()
        if raw_slug:
            try:
                teacher_slug = validate_slug(raw_slug)
            except ValueError as e:
                return jsonify({"error": str(e)}), 400
        teacher_name = str(data.get("teacher_name") or "").strip()[:120]

    label = str(data.get("label") or "").strip()[:80]
    do_switch = bool(data.get("switch", True))
    current_prefs = data.get("current_prefs")

    with _switch_lock:
        reg = _load_registry()
        if len(reg["accounts"]) >= _MAX_ACCOUNTS:
            return jsonify({"error": f"Максимум {_MAX_ACCOUNTS} аккаунтов"}), 400

        existing_ids = {a["id"] for a in reg["accounts"]}
        acc_id = ""
        for _ in range(10):
            cand = "acc_" + uuid.uuid4().hex[:10]
            if cand not in existing_ids:
                acc_id = cand
                break
        if not acc_id:
            return jsonify({"error": "failed to generate account id"}), 500

        prev_id = reg["active_id"]
        if do_switch and prev_id and isinstance(current_prefs, dict):
            _save_prefs(prev_id, current_prefs)

        entry = _make_account_entry(
            acc_id=acc_id,
            role=role,
            group=group,
            subgroup=subgroup,
            teacher_slug=teacher_slug,
            teacher_name=teacher_name,
            label=label,
        )
        new_prefs = _build_initial_prefs(entry)
        os.makedirs(os.path.join(_account_dir(acc_id), "schedules"), exist_ok=True)
        _save_prefs(acc_id, new_prefs)

        reg["accounts"].append(entry)
        if do_switch:
            reg["active_id"] = acc_id
        _save_registry(reg)

        if do_switch:
            _apply_runtime_paths(acc_id, reinit_db=True, reset_auth=True)

        payload = _registry_payload(reg)
        payload.update({
            "ok": True,
            "account": _serialize_account(entry, reg["admin_id"]),
            "prefs": new_prefs if do_switch else None,
            "locked": False,
        })
        return jsonify(payload)


@bp.route("/api/accounts/switch", methods=["POST"])
@limiter.limit("60 per minute")
def switch_account():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "invalid json"}), 400

    target_id = str(data.get("account_id") or "").strip()
    if not target_id or not _ACCOUNT_ID_RE.match(target_id):
        return jsonify({"error": "invalid account_id"}), 400

    current_prefs = data.get("current_prefs")

    with _switch_lock:
        reg = _load_registry()
        target = next((a for a in reg["accounts"] if a["id"] == target_id), None)
        if target is None:
            return jsonify({"error": "account not found"}), 404

        prev_id = reg["active_id"]
        if prev_id and isinstance(current_prefs, dict):
            _save_prefs(prev_id, current_prefs)

        if prev_id != target_id:
            reg["active_id"] = target_id
            _save_registry(reg)
            _apply_runtime_paths(target_id, reinit_db=True, reset_auth=True)

        prefs = _merge_identity_prefs(_load_prefs(target_id), target)
        payload = _registry_payload(reg)
        payload.update({
            "ok": True,
            "account": _serialize_account(target, reg["admin_id"]),
            "prefs": prefs,
            "locked": app_lock.is_password_enabled(),
        })
        return jsonify(payload)


@bp.route("/api/accounts/current/meta", methods=["POST"])
@limiter.limit("120 per minute")
def update_current_account_meta():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "invalid json"}), 400

    with _switch_lock:
        reg = _load_registry()
        active_id = reg["active_id"]
        cur = next((a for a in reg["accounts"] if a["id"] == active_id), None)
        if cur is None:
            return jsonify({"error": "no active account"}), 404

        role = str(data.get("role") or cur["role"]).strip().lower()
        if role in _VALID_ROLES:
            cur["role"] = role

        if cur["role"] == "student":
            if "group" in data:
                raw_group = str(data.get("group") or "").strip()
                if raw_group:
                    try:
                        cur["group"] = validate_group(raw_group)
                    except ValueError:
                        pass
                else:
                    cur["group"] = ""
            if "subgroup" in data:
                cur["subgroup"] = validate_subgroup(data.get("subgroup"))
            cur["teacher_slug"] = ""
            cur["teacher_name"] = ""
        else:
            if "teacher_slug" in data:
                raw_slug = str(data.get("teacher_slug") or "").strip()
                if raw_slug:
                    try:
                        cur["teacher_slug"] = validate_slug(raw_slug)
                    except ValueError:
                        pass
                else:
                    cur["teacher_slug"] = ""
            if "teacher_name" in data:
                cur["teacher_name"] = str(data.get("teacher_name") or "").strip()[:120]
            cur["group"] = ""
            cur["subgroup"] = "0"

        if "label" in data and str(data.get("label") or "").strip():
            cur["label"] = str(data.get("label")).strip()[:80]
        else:
            cur["label"] = _default_label(cur["role"], cur["group"], cur["teacher_name"])

        _save_registry(reg)

        if isinstance(data.get("prefs"), dict):
            _save_prefs(active_id, data["prefs"])

        payload = _registry_payload(reg)
        payload.update({
            "ok": True,
            "account": _serialize_account(cur, reg["admin_id"]),
        })
        return jsonify(payload)


@bp.route("/api/accounts/<acc_id>", methods=["DELETE"])
@limiter.limit("30 per minute")
def delete_account(acc_id: str):
    if not acc_id or not _ACCOUNT_ID_RE.match(acc_id):
        return jsonify({"error": "invalid account id"}), 400

    body = request.get_json(silent=True)
    if isinstance(body, dict) and "password" in body:
        password = str(body.get("password") or "")
    else:
        password = str(request.headers.get("X-Account-Password") or "")

    with _switch_lock:
        reg = _load_registry()
        target = next((a for a in reg["accounts"] if a["id"] == acc_id), None)
        if target is None:
            return jsonify({"error": "account not found"}), 404
        if len(reg["accounts"]) <= 1:
            return jsonify({"error": "Нельзя удалить последний аккаунт"}), 400

        admin_id = reg["admin_id"]
        target_has_pw = app_lock.has_password_in_dir(_account_dir(acc_id))
        admin_has_pw = bool(admin_id) and app_lock.has_password_in_dir(_account_dir(admin_id))
        ops_has_pw = has_admin_ops_password()

        if acc_id == admin_id:
            # Удаление администратора требует пароль администратора (или пароль администрирования).
            if admin_has_pw or ops_has_pw:
                retry = _check_admin_cooldown()
                if retry > 0:
                    return jsonify({
                        "error": f"Слишком много неверных попыток. Подождите {retry} сек.",
                        "retry_after": retry,
                        "requires_password": True,
                    }), 429
                admin_ok, _, reason = _verify_admin_credential(admin_id, password)
                if not admin_ok:
                    cd = _record_admin_failure() if password else 0
                    if cd > 0:
                        return jsonify({
                            "error": f"Слишком много неверных попыток. Подождите {cd} сек.",
                            "retry_after": cd,
                            "requires_password": True,
                        }), 429
                    return jsonify({
                        "error": f"Для удаления администратора введите {reason}" if not password else f"Неверный {reason}",
                        "requires_password": True,
                    }), 403
                _clear_admin_failures()
        elif target_has_pw or admin_has_pw or ops_has_pw:
            # Для удаления обычного аккаунта подходит пароль удаляемого ИЛИ пароль администратора
            # (либо отдельный пароль администрирования, если у администратора нет своего пароля).
            retry = _check_admin_cooldown()
            if retry > 0:
                return jsonify({
                    "error": f"Слишком много неверных попыток. Подождите {retry} сек.",
                    "retry_after": retry,
                    "requires_password": True,
                }), 429
            ok = False
            if password:
                if target_has_pw and app_lock.verify_password_in_dir(_account_dir(acc_id), password):
                    ok = True
                elif admin_has_pw and app_lock.verify_password_in_dir(_account_dir(admin_id), password):
                    ok = True
                elif not admin_has_pw and ops_has_pw and verify_admin_ops_password(password):
                    ok = True
            if not ok:
                cd = _record_admin_failure() if password else 0
                if cd > 0:
                    return jsonify({
                        "error": f"Слишком много неверных попыток. Подождите {cd} сек.",
                        "retry_after": cd,
                        "requires_password": True,
                    }), 429
                return jsonify({
                    "error": "Введите пароль удаляемого аккаунта или пароль администратора" if not password else "Неверный пароль",
                    "requires_password": True,
                }), 403
            _clear_admin_failures()

        deleting_active = (reg["active_id"] == acc_id)
        deleting_admin = (reg["admin_id"] == acc_id)
        reg["accounts"] = [a for a in reg["accounts"] if a["id"] != acc_id]
        if deleting_admin:
            reg["admin_id"] = reg["accounts"][0]["id"]

        next_prefs = None
        next_locked = False
        if deleting_active:
            next_acc = reg["accounts"][0]
            reg["active_id"] = next_acc["id"]
            _save_registry(reg)
            _apply_runtime_paths(next_acc["id"], reinit_db=True, reset_auth=True)
            next_prefs = _merge_identity_prefs(_load_prefs(next_acc["id"]), next_acc)
            next_locked = app_lock.is_password_enabled()
        else:
            _save_registry(reg)

        target_dir = _account_dir(acc_id)
        if os.path.isdir(target_dir):
            try:
                shutil.rmtree(target_dir)
            except OSError:
                pass

        payload = _registry_payload(reg)
        payload.update({
            "ok": True,
            "switched": deleting_active,
            "prefs": next_prefs,
            "locked": next_locked,
        })
        return jsonify(payload)
