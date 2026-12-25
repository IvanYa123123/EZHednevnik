"""Автозапуск desktop-режима при входе пользователя в Windows."""
import os
import subprocess
import sys

RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
VALUE_NAME = "EzhDailyPlanner"


def is_supported():
    return os.name == "nt"


def _app_script():
    return os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        "app.py",
    )


def build_command(app_script=None, python_exe=None):
    """Команда запуска приложения в desktop-режиме для реестра Windows."""
    if getattr(sys, "frozen", False):
        return subprocess.list2cmdline([sys.executable, "--desktop"])
    script = app_script or _app_script()
    exe = python_exe or sys.executable
    pythonw = os.path.join(os.path.dirname(exe), "pythonw.exe")
    if os.path.exists(pythonw):
        exe = pythonw
    return subprocess.list2cmdline([exe, script, "--desktop"])


def _read_value():
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_READ) as key:
            value, _kind = winreg.QueryValueEx(key, VALUE_NAME)
            return str(value or "")
    except (OSError, ImportError):
        return ""


def _write_value(command):
    import winreg
    with winreg.CreateKeyEx(
        winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE
    ) as key:
        winreg.SetValueEx(key, VALUE_NAME, 0, winreg.REG_SZ, command)


def _delete_value():
    import winreg
    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE
        ) as key:
            winreg.DeleteValue(key, VALUE_NAME)
    except FileNotFoundError:
        pass


def is_enabled():
    if not is_supported():
        return False
    val = _read_value()
    if not val:
        return False
    import shlex
    try:
        parts = shlex.split(val, posix=False)
        exe = parts[0].strip('"') if parts else ""
        if exe and os.path.isabs(exe):
            return os.path.exists(exe)
        return bool(exe)
    except Exception:
        return bool(val)


def enable(command=None):
    if not is_supported():
        return False
    try:
        _write_value(command or build_command())
        return True
    except (OSError, ImportError):
        return False


def disable():
    if not is_supported():
        return False
    try:
        _delete_value()
        return True
    except (OSError, ImportError):
        return False
