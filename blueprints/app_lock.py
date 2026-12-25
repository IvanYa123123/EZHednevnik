"""Защита входа паролем: хранение scrypt-хэша + pepper и сессии только в RAM.

Пароль никогда не хранится в открытом виде:
- соль (32 байта) и параметры scrypt лежат в SQLite (_meta), которая не
  экспортируется в JSON-бэкап;
- дополнительный 32-байтный pepper хранится отдельно в data/.lock_key (0600);
- токены разблокированных сессий живут исключительно в памяти процесса,
  поэтому после перезапуска приложения вход всегда требует пароль заново.
"""
import base64
from contextlib import contextmanager
import hashlib
import hmac
import json
import math
import os
import secrets
import sqlite3
import tempfile
import threading
import time

from flask import has_app_context, request

from . import runtime
from .db import ensure_db_initialized, get_db


LOCK_COOKIE_NAME = "ezh_lock_session"

_META_LOCK_KEY = "app_lock_v1"
_META_NEVER_ASK_KEY = "app_lock_never_ask"
_META_FAILURES_KEY = "app_lock_failures"
_META_LOCKED_UNTIL_KEY = "app_lock_locked_until"
_PEPPER_FILENAME = ".lock_key"

_SCRYPT_N = 2 ** 15
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 64
_SCRYPT_MAXMEM = 64 * 1024 * 1024

MIN_PASSWORD_LEN = 4
MAX_PASSWORD_LEN = 256
_MAX_SESSIONS = 64

_state_lock = threading.Lock()
_unlocked_sessions = {}
_prompted_this_run = False


def _pepper_path() -> str:
    if runtime.DB_FILE:
        base = os.path.dirname(os.path.abspath(runtime.DB_FILE))
    else:
        base = runtime.DATA_DIR or "."
    return os.path.join(base, _PEPPER_FILENAME)


def _read_pepper() -> bytes:
    path = _pepper_path()
    try:
        with open(path, "rb") as f:
            raw = f.read()
        if len(raw) >= 32:
            return raw[:32]
    except OSError:
        pass
    return b""


def _get_or_create_pepper() -> bytes:
    with _state_lock:
        existing = _read_pepper()
        if existing:
            return existing
        path = _pepper_path()
        directory = os.path.dirname(os.path.abspath(path)) or "."
        os.makedirs(directory, exist_ok=True)
        pepper = os.urandom(32)
        fd, tmp = tempfile.mkstemp(prefix=".lock-", dir=directory)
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


def _derive_key(password: str, salt: bytes, pepper: bytes,
                n: int = _SCRYPT_N, r: int = _SCRYPT_R, p: int = _SCRYPT_P) -> bytes:
    pw_hmac = hmac.new(pepper, password.encode("utf-8"), hashlib.sha256).digest()
    return hashlib.scrypt(
        pw_hmac,
        salt=salt,
        n=n,
        r=r,
        p=p,
        maxmem=_SCRYPT_MAXMEM,
        dklen=_SCRYPT_DKLEN,
    )


def _get_meta(conn, key: str, default=None):
    row = conn.execute("SELECT value FROM _meta WHERE key=?", (key,)).fetchone()
    return row["value"] if row is not None else default


def _set_meta(conn, key: str, value: str):
    conn.execute(
        "INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)",
        (key, str(value)),
    )


def _del_meta(conn, key: str):
    conn.execute("DELETE FROM _meta WHERE key=?", (key,))


def _read_lock_record(conn):
    raw = _get_meta(conn, _META_LOCK_KEY)
    if not raw:
        return None
    try:
        rec = json.loads(raw)
        if not isinstance(rec, dict) or not rec.get("hash") or not rec.get("salt"):
            return None
        return rec
    except (ValueError, TypeError):
        return None


@contextmanager
def _db_conn():
    ensure_db_initialized()
    if has_app_context():
        yield get_db()
        return
    conn = sqlite3.connect(runtime.DB_FILE, timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


_enabled_cache = {"db_file": None, "value": None, "gen": 0}


def _invalidate_enabled_cache():
    with _state_lock:
        _enabled_cache["gen"] += 1
        _enabled_cache["db_file"] = None
        _enabled_cache["value"] = None


def is_password_enabled() -> bool:
    cur_db = runtime.DB_FILE
    with _state_lock:
        if _enabled_cache["db_file"] == cur_db and _enabled_cache["value"] is not None:
            return _enabled_cache["value"]
        start_gen = _enabled_cache["gen"]
    with _db_conn() as conn:
        enabled = _read_lock_record(conn) is not None
    with _state_lock:
        if _enabled_cache["gen"] == start_gen:
            _enabled_cache["db_file"] = cur_db
            _enabled_cache["value"] = enabled
    return enabled


def is_never_ask() -> bool:
    with _db_conn() as conn:
        return _get_meta(conn, _META_NEVER_ASK_KEY, "0") == "1"


def set_never_ask(value: bool):
    with _db_conn() as conn:
        _set_meta(conn, _META_NEVER_ASK_KEY, "1" if value else "0")
        conn.commit()


def is_prompted_this_run() -> bool:
    with _state_lock:
        return _prompted_this_run


def mark_prompted_this_run(value: bool = True):
    global _prompted_this_run
    with _state_lock:
        _prompted_this_run = bool(value)


def get_retry_after() -> int:
    with _db_conn() as conn:
        try:
            locked_until = float(_get_meta(conn, _META_LOCKED_UNTIL_KEY, "0") or 0)
        except (TypeError, ValueError):
            locked_until = 0.0
    remaining = locked_until - time.time()
    return max(0, int(math.ceil(remaining))) if remaining > 0 else 0


def _record_failure(conn) -> int:
    try:
        failures = int(_get_meta(conn, _META_FAILURES_KEY, "0") or 0) + 1
    except (TypeError, ValueError):
        failures = 1
    cooldown = 0
    if failures == 5:
        cooldown = 30
    elif failures > 5:
        cooldown = 60
    _set_meta(conn, _META_FAILURES_KEY, str(failures))
    if cooldown:
        _set_meta(conn, _META_LOCKED_UNTIL_KEY, f"{time.time() + cooldown:.3f}")
    else:
        _del_meta(conn, _META_LOCKED_UNTIL_KEY)
    conn.commit()
    return cooldown


def _clear_failures(conn):
    _del_meta(conn, _META_FAILURES_KEY)
    _del_meta(conn, _META_LOCKED_UNTIL_KEY)


def validate_new_password(password) -> str:
    if not isinstance(password, str):
        raise ValueError("Пароль должен быть строкой")
    if len(password) < MIN_PASSWORD_LEN:
        raise ValueError(f"Пароль должен быть не короче {MIN_PASSWORD_LEN} символов")
    if len(password) > MAX_PASSWORD_LEN:
        raise ValueError(f"Пароль не должен превышать {MAX_PASSWORD_LEN} символов")
    return password


def set_password(password: str, only_if_unset: bool = False) -> bool:
    password = validate_new_password(password)
    pepper = _get_or_create_pepper()
    salt = os.urandom(32)
    derived = _derive_key(password, salt, pepper)
    record = {
        "v": 1,
        "alg": "scrypt",
        "n": _SCRYPT_N,
        "r": _SCRYPT_R,
        "p": _SCRYPT_P,
        "salt": base64.b64encode(salt).decode("ascii"),
        "hash": base64.b64encode(derived).decode("ascii"),
        "updated_at": int(time.time()),
    }
    encoded = json.dumps(record, separators=(",", ":"))
    with _db_conn() as conn:
        prev_isolation = conn.isolation_level
        conn.isolation_level = None
        try:
            conn.execute("BEGIN IMMEDIATE")
            if only_if_unset:
                if _read_lock_record(conn) is not None:
                    conn.execute("ROLLBACK")
                    return False
            _set_meta(conn, _META_LOCK_KEY, encoded)
            _clear_failures(conn)
            conn.execute("COMMIT")
            _invalidate_enabled_cache()
            return True
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise
        finally:
            conn.isolation_level = prev_isolation


def verify_password(password: str) -> tuple:
    """Возвращает (ok, retry_after_seconds)."""
    if not isinstance(password, str) or not password:
        return False, get_retry_after()
    if len(password) > MAX_PASSWORD_LEN:
        return False, get_retry_after()

    with _db_conn() as conn:
        try:
            locked_until = float(_get_meta(conn, _META_LOCKED_UNTIL_KEY, "0") or 0)
        except (TypeError, ValueError):
            locked_until = 0.0
        remaining = locked_until - time.time()
        if remaining > 0:
            return False, max(0, int(math.ceil(remaining)))

        rec = _read_lock_record(conn)
        if rec is None:
            return True, 0

        pepper = _read_pepper()
        if not pepper:
            return False, 0

        rec_hash = rec.get("hash")
        compute_err = False
        matched = False
        try:
            salt = base64.b64decode(rec["salt"])
            expected = base64.b64decode(rec["hash"])
            n = int(rec.get("n") or _SCRYPT_N)
            r = int(rec.get("r") or _SCRYPT_R)
            p = int(rec.get("p") or _SCRYPT_P)
            computed = _derive_key(password, salt, pepper, n=n, r=r, p=p)
            matched = hmac.compare_digest(computed, expected)
        except Exception:
            compute_err = True

        prev_isolation = conn.isolation_level
        conn.isolation_level = None
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                locked_until_now = float(_get_meta(conn, _META_LOCKED_UNTIL_KEY, "0") or 0)
            except (TypeError, ValueError):
                locked_until_now = 0.0
            remaining_now = locked_until_now - time.time()
            if remaining_now > 0:
                conn.execute("ROLLBACK")
                return False, max(0, int(math.ceil(remaining_now)))

            if matched and not compute_err:
                current_rec = _read_lock_record(conn)
                if current_rec is not None and current_rec.get("hash") != rec_hash:
                    conn.execute("ROLLBACK")
                    return False, 0
                _clear_failures(conn)
                conn.execute("COMMIT")
                return True, 0

            # Инкрементируем счётчик неудач внутри write-транзакции (без потери инкрементов).
            try:
                failures = int(_get_meta(conn, _META_FAILURES_KEY, "0") or 0) + 1
            except (TypeError, ValueError):
                failures = 1
            cooldown = 0
            if failures >= 12:
                cooldown = 300
            elif failures >= 8:
                cooldown = 120
            elif failures >= 5:
                cooldown = 30
            _set_meta(conn, _META_FAILURES_KEY, str(failures))
            if cooldown:
                _set_meta(conn, _META_LOCKED_UNTIL_KEY, f"{time.time() + cooldown:.3f}")
            else:
                _del_meta(conn, _META_LOCKED_UNTIL_KEY)
            conn.execute("COMMIT")
            return False, cooldown
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise
        finally:
            conn.isolation_level = prev_isolation


def clear_password():
    with _db_conn() as conn:
        _del_meta(conn, _META_LOCK_KEY)
        _clear_failures(conn)
        conn.commit()
    _invalidate_enabled_cache()
    revoke_all_sessions()


def _hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def create_session_token() -> str:
    raw = secrets.token_urlsafe(32)
    digest = _hash_token(raw)
    now = time.monotonic()
    with _state_lock:
        if len(_unlocked_sessions) >= _MAX_SESSIONS:
            oldest = min(_unlocked_sessions, key=_unlocked_sessions.get)
            _unlocked_sessions.pop(oldest, None)
        _unlocked_sessions[digest] = now
    return raw


def is_token_valid(raw_token: str) -> bool:
    if not raw_token or not isinstance(raw_token, str):
        return False
    digest = _hash_token(raw_token)
    with _state_lock:
        if digest in _unlocked_sessions:
            _unlocked_sessions[digest] = time.monotonic()
            return True
    return False


def revoke_token(raw_token: str):
    if not raw_token:
        return
    digest = _hash_token(raw_token)
    with _state_lock:
        _unlocked_sessions.pop(digest, None)


def revoke_all_sessions():
    with _state_lock:
        _unlocked_sessions.clear()


def is_request_locked() -> bool:
    if not is_password_enabled():
        return False
    token = request.cookies.get(LOCK_COOKIE_NAME, "")
    return not is_token_valid(token)


def attach_session_cookie(response, raw_token: str):
    response.set_cookie(
        LOCK_COOKIE_NAME,
        raw_token,
        httponly=True,
        samesite="Strict",
        path="/",
    )


def clear_session_cookie(response):
    response.delete_cookie(LOCK_COOKIE_NAME, path="/")


def _read_pepper_from_dir(acc_dir: str) -> bytes:
    path = os.path.join(acc_dir, _PEPPER_FILENAME)
    try:
        with open(path, "rb") as f:
            raw = f.read()
        if len(raw) >= 32:
            return raw[:32]
    except OSError:
        pass
    return b""


def _get_or_create_pepper_in_dir(acc_dir: str) -> bytes:
    with _state_lock:
        existing = _read_pepper_from_dir(acc_dir)
        if existing:
            return existing
        os.makedirs(acc_dir, exist_ok=True)
        path = os.path.join(acc_dir, _PEPPER_FILENAME)
        pepper = os.urandom(32)
        fd, tmp = tempfile.mkstemp(prefix=".lock-", dir=acc_dir)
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


def has_password_in_dir(acc_dir: str) -> bool:
    """Проверяет, задан ли пароль входа в конкретной папке аккаунта."""
    db_path = os.path.join(acc_dir, "planner.db")
    if not os.path.isfile(db_path):
        return False
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=5)
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='_meta'"
        ).fetchone()
        if not row:
            return False
        return _read_lock_record(conn) is not None
    except sqlite3.Error:
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def verify_password_in_dir(acc_dir: str, password: str) -> bool:
    """Проверяет пароль для указанного аккаунта без переключения runtime.DB_FILE."""
    if not isinstance(password, str) or not password or len(password) > MAX_PASSWORD_LEN:
        return False
    db_path = os.path.join(acc_dir, "planner.db")
    if not os.path.isfile(db_path):
        return False
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=5)
        conn.row_factory = sqlite3.Row
        rec = _read_lock_record(conn)
        if rec is None:
            return False
        pepper = _read_pepper_from_dir(acc_dir)
        if not pepper:
            return False
        salt = base64.b64decode(rec["salt"])
        expected = base64.b64decode(rec["hash"])
        n = int(rec.get("n") or _SCRYPT_N)
        r = int(rec.get("r") or _SCRYPT_R)
        p = int(rec.get("p") or _SCRYPT_P)
        computed = _derive_key(password, salt, pepper, n=n, r=r, p=p)
        return hmac.compare_digest(computed, expected)
    except Exception:
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def set_password_in_dir(acc_dir: str, password: str, only_if_unset: bool = False) -> bool:
    """Устанавливает пароль входа в указанной папке аккаунта (scrypt + .lock_key)."""
    password = validate_new_password(password)
    os.makedirs(acc_dir, exist_ok=True)
    db_path = os.path.join(acc_dir, "planner.db")
    pepper = _get_or_create_pepper_in_dir(acc_dir)
    salt = os.urandom(32)
    derived = _derive_key(password, salt, pepper)
    record = {
        "v": 1,
        "alg": "scrypt",
        "n": _SCRYPT_N,
        "r": _SCRYPT_R,
        "p": _SCRYPT_P,
        "salt": base64.b64encode(salt).decode("ascii"),
        "hash": base64.b64encode(derived).decode("ascii"),
        "updated_at": int(time.time()),
    }
    encoded = json.dumps(record, separators=(",", ":"))
    conn = None
    try:
        conn = sqlite3.connect(db_path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("CREATE TABLE IF NOT EXISTS _meta (key TEXT PRIMARY KEY, value TEXT)")
        if only_if_unset and _read_lock_record(conn) is not None:
            return False
        _set_meta(conn, _META_LOCK_KEY, encoded)
        _clear_failures(conn)
        conn.commit()
        if runtime.DB_FILE and os.path.abspath(runtime.DB_FILE) == os.path.abspath(db_path):
            _invalidate_enabled_cache()
        return True
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
