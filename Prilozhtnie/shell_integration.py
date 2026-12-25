"""Регистрация приложения в оболочке Windows.

Portable-сборка не проходит через установщик, поэтому при первом запуске
создаём ярлык в меню «Пуск» и один раз предлагаем ярлык на рабочем столе.
"""
import base64
import json
import os
import shutil
import subprocess
import sys

APP_ID = "EzhDailyPlanner"
APP_NAME = "Ежедневник СевГУ"
SHORTCUT_NAME = APP_NAME + ".lnk"
PREFS_NAME = "shell_prefs.json"
import threading
_LAST_ERROR = ""
_ERR_LOCK = threading.Lock()


def _ps_quote(value):
    s = str(value)
    for ch in ("'", "\u2018", "\u2019", "\u201a", "\u201b"):
        s = s.replace(ch, ch + ch)
    return "'" + s + "'"


def _is_meipass_path(path):
    if not path:
        return False
    meipass = getattr(sys, "_MEIPASS", "") or ""
    if not meipass:
        return False
    try:
        norm_mei = os.path.abspath(meipass)
        return (
            os.path.basename(norm_mei).startswith("_MEI")
            and os.path.commonpath([os.path.abspath(path), norm_mei]) == norm_mei
        )
    except ValueError:
        return False


def _resolve_shortcut_icon(target, icon_path):
    """Avoid baking transient PyInstaller onefile _MEI* paths into .lnk files."""
    if icon_path and os.path.isfile(icon_path):
        if _is_meipass_path(icon_path):
            return target
        return icon_path
    return target


def _shortcut_script(folder, link_name, target, arguments, workdir, icon_path):
    icon = _resolve_shortcut_icon(target, icon_path)
    return "\n".join([
        "$ErrorActionPreference = 'Stop'",
        "$ws = New-Object -ComObject WScript.Shell",
        f"$dir = [Environment]::GetFolderPath({_ps_quote(folder)})",
        "if (-not $dir -or -not (Test-Path $dir)) { exit 1 }",
        f"$lnk = Join-Path $dir {_ps_quote(link_name)}",
        "$s = $ws.CreateShortcut($lnk)",
        f"$s.TargetPath = {_ps_quote(target)}",
        f"$s.Arguments = {_ps_quote(arguments)}",
        f"$s.WorkingDirectory = {_ps_quote(workdir)}",
        f"$s.IconLocation = {_ps_quote(icon + ',0')}",
        f"$s.Description = {_ps_quote(APP_NAME)}",
        "$s.Save()",
        "if (-not (Test-Path $lnk)) { exit 2 }",
    ])


def _set_last_error(msg):
    global _LAST_ERROR
    with _ERR_LOCK:
        _LAST_ERROR = msg


def _get_last_error():
    with _ERR_LOCK:
        return _LAST_ERROR


def _run_powershell(script, timeout=20):
    sys_ps = os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"),
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    )
    exe = sys_ps if os.path.isfile(sys_ps) else (shutil.which("powershell.exe") or shutil.which("powershell"))
    if not exe:
        return False
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    flags = 0x08000000 if os.name == "nt" else 0
    try:
        result = subprocess.run(
            [exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-EncodedCommand", encoded],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            creationflags=flags,
            check=False,
        )
        if result.returncode != 0:
            _set_last_error(
                f"PowerShell rc={result.returncode}: "
                f"{(result.stderr or result.stdout or '').strip()[:300]}"
            )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError) as e:
        _set_last_error(f"PowerShell: {e!r}")
        return False


_KNOWN_FOLDERS = {
    "Programs": 0x0002,  # CSIDL_PROGRAMS
    "Desktop": 0x0010,   # CSIDL_DESKTOPDIRECTORY
}


def _known_folder(folder):
    """Return a Windows known-folder path without launching PowerShell."""
    try:
        import ctypes
        buf = ctypes.create_unicode_buffer(260)
        result = ctypes.windll.shell32.SHGetFolderPathW(
            None, _KNOWN_FOLDERS[folder], None, 0, buf)
        return buf.value if result == 0 else ""
    except (AttributeError, KeyError, OSError):
        return ""


def _create_shortcut_com(link_path, target, arguments, workdir, icon_path):
    """Create a .lnk directly through IShellLink (no PowerShell policy)."""
    _set_last_error("")
    try:
        import pythoncom
        from win32com.shell import shell
    except Exception as e:
        _set_last_error(f"COM import: {e!r}")
        return False

    try:
        pythoncom.CoInitialize()
    except Exception as e:
        _set_last_error(f"COM CoInitialize: {e!r}")
        return False
    try:
        try:
            link = pythoncom.CoCreateInstance(
                shell.CLSID_ShellLink, None,
                pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IShellLink,
            )
        except Exception as e:
            _set_last_error(f"COM CoCreateInstance: {e!r}")
            return False
        try:
            link.SetPath(target)
            link.SetArguments(arguments)
            link.SetWorkingDirectory(workdir)
            link.SetDescription(APP_NAME)
            icon = _resolve_shortcut_icon(target, icon_path)
            link.SetIconLocation(icon, 0)
            # Записываем System.AppUserModel.ID в свойства ярлыка для Windows Toast.
            try:
                from win32com.propsys import propsys
                ps = link.QueryInterface(propsys.IID_IPropertyStore)
                key = propsys.PSGetPropertyKeyFromName("System.AppUserModel.ID")
                ps.SetValue(key, propsys.PROPVARIANTType(APP_ID, pythoncom.VT_LPWSTR))
                ps.Commit()
            except Exception:
                pass
            os.makedirs(os.path.dirname(link_path), exist_ok=True)
            persist = link.QueryInterface(pythoncom.IID_IPersistFile)
        except Exception as e:
            _set_last_error(f"COM setup: {e!r}")
            return False
        try:
            persist.Save(link_path, 0)
        except Exception as e:
            _set_last_error(f"COM Save: {e!r}")
            return False
        try:
            ok = os.path.isfile(link_path) and os.path.getsize(link_path) > 0
            if not ok:
                _set_last_error("COM: link file was not created")
            return ok
        except OSError as e:
            _set_last_error(f"COM verify: {e!r}")
            return False
    finally:
        try:
            pythoncom.CoUninitialize()
        except Exception:
            pass


def _write_log(data_dir, message):
    if not data_dir:
        return
    try:
        os.makedirs(data_dir, exist_ok=True)
        log_path = os.path.join(data_dir, "shortcut.log")
        try:
            if os.path.isfile(log_path) and os.path.getsize(log_path) > 256 * 1024:
                os.replace(log_path, log_path + ".1")
        except OSError:
            pass
        import time
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}\n")
    except OSError:
        pass


def create_shortcut(folder, target, arguments, workdir, icon_path=None,
                    data_dir=None):
    """Создать ярлык в special-folder Windows: Programs или Desktop."""
    if not target or not os.path.isfile(target):
        return False

    folder_path = _known_folder(folder)
    if folder_path:
        link_path = os.path.join(folder_path, SHORTCUT_NAME)
        if _create_shortcut_com(
                link_path, target, arguments, workdir, icon_path):
            _write_log(data_dir, f"{folder}: COM OK -> {link_path}")
            return True
        _write_log(data_dir, f"{folder}: COM failed -> {link_path}: {_get_last_error()}")

    script = _shortcut_script(
        folder, SHORTCUT_NAME, target, arguments, workdir, icon_path)
    if _run_powershell(script):
        _write_log(data_dir, f"{folder}: PowerShell OK")
        return True
    _write_log(data_dir, f"{folder}: PowerShell failed: {_get_last_error()}")
    return False


def _prefs_path(data_dir):
    if not data_dir:
        base = os.path.dirname(sys.executable) if getattr(sys, "frozen", False) else os.getcwd()
        data_dir = os.path.join(base, "data")
    return os.path.join(data_dir, PREFS_NAME)


def _load_prefs(path):
    try:
        with open(path, encoding="utf-8") as f:
            value = json.load(f)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_prefs(path, value):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        temp = path + ".tmp"
        with open(temp, "w", encoding="utf-8") as f:
            json.dump(value, f, ensure_ascii=False)
        os.replace(temp, path)
    except OSError:
        pass


def _ask_yes_no(text):
    if os.name != "nt":
        return False
    try:
        import ctypes
        result = ctypes.windll.user32.MessageBoxW(
            None, text, APP_NAME, 0x24)
        return result == 6  # IDYES
    except Exception:
        return False


def _set_app_user_model_id():
    if os.name != "nt":
        return
    try:
        import ctypes
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_ID)
    except Exception:
        pass


def _register_toast_aumid(icon_path=None, data_dir=None):
    """Регистрирует AUMID в HKCU, чтобы Windows 10/11 не отбрасывал toast-уведомления."""
    if os.name != "nt":
        return
    try:
        import winreg
        stable_icon = None
        if icon_path and os.path.isfile(icon_path):
            if _is_meipass_path(icon_path):
                # В onefile EXE путь _MEI* удаляется при выходе — копируем иконку в стабильную data/.
                if data_dir:
                    try:
                        os.makedirs(data_dir, exist_ok=True)
                        dst = os.path.join(data_dir, "icon.ico")
                        if not os.path.isfile(dst) or os.path.getsize(dst) != os.path.getsize(icon_path):
                            shutil.copy2(icon_path, dst)
                        if os.path.isfile(dst):
                            stable_icon = os.path.abspath(dst)
                    except OSError:
                        stable_icon = None
            else:
                stable_icon = os.path.abspath(icon_path)

        key_path = rf"Software\Classes\AppUserModelId\{APP_ID}"
        with winreg.CreateKeyEx(
            winreg.HKEY_CURRENT_USER, key_path, 0, winreg.KEY_SET_VALUE | winreg.KEY_QUERY_VALUE
        ) as key:
            winreg.SetValueEx(key, "DisplayName", 0, winreg.REG_SZ, APP_NAME)
            if stable_icon:
                winreg.SetValueEx(key, "IconUri", 0, winreg.REG_SZ, stable_icon)
            else:
                try:
                    existing, _ = winreg.QueryValueEx(key, "IconUri")
                    if isinstance(existing, str) and "_MEI" in existing:
                        winreg.DeleteValue(key, "IconUri")
                except OSError:
                    pass
    except Exception:
        pass


def _sync_shortcuts(data_dir, target, icon_path, prompt):
    workdir = os.path.dirname(target)
    start_ok = create_shortcut(
        "Programs", target, "--desktop", workdir, icon_path, data_dir)
    _write_log(data_dir, f"Start Menu shortcut: {start_ok}")

    prefs_path = _prefs_path(data_dir)
    prefs = _load_prefs(prefs_path)
    desktop_folder = _known_folder("Desktop")
    desktop_link = os.path.join(desktop_folder, SHORTCUT_NAME) if desktop_folder else ""
    legacy_link = os.path.join(desktop_folder, "EZHednevnik.lnk") if desktop_folder else ""
    has_desktop_shortcut = (
        (desktop_link and os.path.isfile(desktop_link))
        or (legacy_link and os.path.isfile(legacy_link))
    )
    # Старые сборки записывали desktop_prompted=True до попытки создания.
    # Если ярлыка нет и пользователь не отказывался явно, даём ещё один шанс.
    if (prefs.get("desktop_prompted") and not prefs.get("desktop_shortcut")
            and not prefs.get("desktop_declined")
            and desktop_link and not has_desktop_shortcut):
        prefs["desktop_prompted"] = False

    desktop_ok = False
    if not prefs.get("desktop_prompted") and prompt and not has_desktop_shortcut:
        answer = _ask_yes_no(
            "Создать ярлык «Ежедневник СевГУ» на рабочем столе?")
        if answer:
            desktop_ok = create_shortcut(
                "Desktop", target, "--desktop", workdir, icon_path, data_dir)
            if desktop_ok:
                prefs["desktop_shortcut"] = True
                prefs["desktop_prompted"] = True
                prefs["desktop_declined"] = False
            else:
                prefs["desktop_shortcut"] = False
                prefs["desktop_prompted"] = False
        else:
            prefs["desktop_shortcut"] = False
            prefs["desktop_prompted"] = True
            prefs["desktop_declined"] = True
        _save_prefs(prefs_path, prefs)
    elif prefs.get("desktop_shortcut"):
        desktop_ok = create_shortcut(
            "Desktop", target, "--desktop", workdir, icon_path, data_dir)
        _write_log(data_dir, f"Desktop shortcut: {desktop_ok}")
        if not desktop_ok and desktop_link and not os.path.isfile(desktop_link):
            prefs["desktop_shortcut"] = False
            prefs["desktop_prompted"] = False
            _save_prefs(prefs_path, prefs)
    return start_ok or desktop_ok


def register_app(data_dir=None, exe_path=None, icon_path=None, prompt=True, background=False):
    """Добавить приложение в «Пуск» и предложить ярлык на рабочем столе.

    AppUserModelID выставляется всегда на Windows синхронно (<2 мс),
    чтобы панель задач не группировала окно под иконкой pythonw.exe,
    а Windows 10/11 доставляла toast-уведомления. При background=True
    проверка/обновление .lnk-ярлыков выполняется в фоновом потоке,
    не задерживая открытие окна.
    """
    if os.name != "nt":
        return False
    _set_app_user_model_id()
    _register_toast_aumid(icon_path=icon_path, data_dir=data_dir)
    if not getattr(sys, "frozen", False):
        return False
    target = exe_path or sys.executable
    if not target or not os.path.isfile(target):
        return False
    if background:
        threading.Thread(
            target=_sync_shortcuts,
            args=(data_dir, target, icon_path, prompt),
            name="ezh-shortcuts",
            daemon=True,
        ).start()
        return True
    return _sync_shortcuts(data_dir, target, icon_path, prompt)
