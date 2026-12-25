"""HTTP-эндпоинты блокировки входа паролем."""
from flask import Blueprint, jsonify, request

from . import app_lock
from .extensions import limiter


bp = Blueprint("app_lock", __name__)


@bp.route("/api/lock/status", methods=["GET"])
@limiter.limit("120 per minute")
def lock_status():
    enabled = app_lock.is_password_enabled()
    locked = app_lock.is_request_locked() if enabled else False
    return jsonify({
        "enabled": enabled,
        "locked": locked,
        "never_ask": app_lock.is_never_ask(),
        "prompted_this_run": app_lock.is_prompted_this_run(),
        "retry_after": app_lock.get_retry_after() if locked else 0,
    })


@bp.route("/api/lock/setup", methods=["POST"])
@limiter.limit("20 per minute")
def lock_setup():
    if app_lock.is_password_enabled():
        return jsonify({"success": False, "error": "Пароль уже установлен"}), 409

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "invalid json"}), 400

    try:
        password = app_lock.validate_new_password(data.get("password"))
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400

    if not app_lock.set_password(password, only_if_unset=True):
        return jsonify({"success": False, "error": "Пароль уже установлен"}), 409
    app_lock.mark_prompted_this_run(True)
    token = app_lock.create_session_token()
    resp = jsonify({"success": True, "enabled": True, "locked": False})
    app_lock.attach_session_cookie(resp, token)
    return resp


@bp.route("/api/lock/unlock", methods=["POST"])
@limiter.limit("30 per minute")
def lock_unlock():
    if not app_lock.is_password_enabled():
        return jsonify({"success": True, "enabled": False, "locked": False})

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "invalid json"}), 400

    password = data.get("password") or ""
    ok, retry_after = app_lock.verify_password(password)
    if not ok:
        if retry_after > 0:
            return jsonify({
                "success": False,
                "error": f"Слишком много неверных попыток. Подождите {retry_after} сек.",
                "retry_after": retry_after,
            }), 429
        return jsonify({"success": False, "error": "Неверный пароль"}), 401

    token = app_lock.create_session_token()
    resp = jsonify({"success": True, "enabled": True, "locked": False})
    app_lock.attach_session_cookie(resp, token)
    return resp


@bp.route("/api/lock/lock", methods=["POST"])
@limiter.limit("60 per minute")
def lock_now():
    if not app_lock.is_password_enabled():
        return jsonify({"success": False, "error": "Пароль не задан"}), 400
    token = request.cookies.get(app_lock.LOCK_COOKIE_NAME, "")
    app_lock.revoke_token(token)
    resp = jsonify({"success": True, "locked": True})
    app_lock.clear_session_cookie(resp)
    return resp


@bp.route("/api/lock/change", methods=["POST"])
@limiter.limit("20 per minute")
def lock_change():
    if not app_lock.is_password_enabled():
        return jsonify({"success": False, "error": "Пароль ещё не установлен"}), 400
    if app_lock.is_request_locked():
        return jsonify({"success": False, "error": "Сначала разблокируйте приложение"}), 423

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "invalid json"}), 400

    current = data.get("current_password") or ""
    ok, retry_after = app_lock.verify_password(current)
    if not ok:
        if retry_after > 0:
            return jsonify({
                "success": False,
                "error": f"Слишком много неверных попыток. Подождите {retry_after} сек.",
                "retry_after": retry_after,
            }), 429
        return jsonify({"success": False, "error": "Текущий пароль неверен"}), 401

    try:
        new_pw = app_lock.validate_new_password(data.get("new_password"))
    except ValueError as e:
        return jsonify({"success": False, "error": str(e)}), 400

    app_lock.set_password(new_pw)
    app_lock.revoke_all_sessions()
    token = app_lock.create_session_token()
    resp = jsonify({"success": True, "enabled": True, "locked": False})
    app_lock.attach_session_cookie(resp, token)
    return resp


@bp.route("/api/lock/disable", methods=["POST"])
@limiter.limit("20 per minute")
def lock_disable():
    if not app_lock.is_password_enabled():
        return jsonify({"success": True, "enabled": False, "locked": False})
    if app_lock.is_request_locked():
        return jsonify({"success": False, "error": "Сначала разблокируйте приложение"}), 423

    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"success": False, "error": "invalid json"}), 400

    current = data.get("current_password") or ""
    ok, retry_after = app_lock.verify_password(current)
    if not ok:
        if retry_after > 0:
            return jsonify({
                "success": False,
                "error": f"Слишком много неверных попыток. Подождите {retry_after} сек.",
                "retry_after": retry_after,
            }), 429
        return jsonify({"success": False, "error": "Неверный пароль"}), 401

    app_lock.clear_password()
    resp = jsonify({"success": True, "enabled": False, "locked": False})
    app_lock.clear_session_cookie(resp)
    return resp


@bp.route("/api/lock/dismiss", methods=["POST"])
@limiter.limit("60 per minute")
def lock_dismiss():
    if app_lock.is_password_enabled():
        return jsonify({"success": True, "enabled": True})
    data = request.get_json(silent=True)
    never_ask = bool(data.get("never_ask")) if isinstance(data, dict) else False
    if never_ask:
        app_lock.set_never_ask(True)
    app_lock.mark_prompted_this_run(True)
    return jsonify({"success": True, "never_ask": app_lock.is_never_ask()})
