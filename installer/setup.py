# -*- coding: utf-8 -*-
"""Установщик EZHednevnik.

Собирается PyInstaller в один EzhSetup.exe. Внутри — готовое приложение
(payload/Ezh). Установка per-user, без прав администратора. По умолчанию
приложение ставится в подпапку Ezh рядом с установщиком; все изменяемые
данные приложения хранятся в подпапке data.

Тихий режим для проверки:
    EzhSetup.exe --silent --dir C:\\path --no-shortcut --no-launch
"""
import argparse
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import traceback
import winreg

APP_NAME = "Ezh"
APP_TITLE = "EZHednevnik"
APP_VERSION_FALLBACK = "4.3.3"
SHORTCUT_NAME = "EZHednevnik.lnk"
UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Ezh"
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE = "EzhDailyPlanner"
CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0
CREATE_NEW_PROCESS_GROUP = 0x00000200 if sys.platform == "win32" else 0

FROZEN = getattr(sys, "frozen", False)
if FROZEN:
    RES_DIR = getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))
    SETUP_DIR = os.path.dirname(os.path.abspath(sys.executable))
else:
    RES_DIR = os.path.dirname(os.path.abspath(__file__))
    RES_DIR = os.path.dirname(RES_DIR)  # корень проекта
    SETUP_DIR = RES_DIR


def _find_portable_exe():
    for candidate in (
        os.path.join(RES_DIR, "payload", "EzhPortable.exe"),
        os.path.join(RES_DIR, "EzhPortable.exe"),
    ):
        if os.path.isfile(candidate):
            return candidate
    return ""


PORTABLE_EXE = _find_portable_exe()
PAYLOAD_DIR = os.path.join(RES_DIR, "payload", "Ezh")
if not os.path.isdir(PAYLOAD_DIR):
    PAYLOAD_DIR = os.path.join(RES_DIR, "dist", "Ezh")

LAST_SHORTCUT_ERROR = ""


def _log_shortcut(message):
    """Диагностика ярлыка рядом с установщиком и в TEMP."""
    global LAST_SHORTCUT_ERROR
    LAST_SHORTCUT_ERROR = message
    stamp = time.strftime("%Y-%m-%d %H:%M:%S ")
    for path in (
        os.path.join(os.environ.get("TEMP", SETUP_DIR), "EzhSetup_shortcut.log"),
        os.path.join(SETUP_DIR, "EzhSetup_shortcut.log"),
    ):
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(stamp + message + "\n")
            break
        except OSError:
            continue


def payload_version():
    for base in (PAYLOAD_DIR, RES_DIR):
        try:
            with open(os.path.join(base, "VERSION"), "r", encoding="utf-8") as f:
                v = f.read().strip()
                if v:
                    return v
        except OSError:
            pass
    return APP_VERSION_FALLBACK


def _local_appdata_dir():
    local = os.environ.get("LOCALAPPDATA") or os.path.join(
        os.path.expanduser("~"), "AppData", "Local"
    )
    return os.path.join(local, "Programs", "Ezh")


def _dir_writable(path):
    probe = os.path.join(path, ".ezh_write_test")
    try:
        with open(probe, "w", encoding="utf-8") as f:
            f.write("x")
        os.remove(probe)
        return True
    except OSError:
        return False


def default_install_dir():
    """Папка Ezh рядом с установщиком, если туда можно писать."""
    if FROZEN and os.path.isdir(SETUP_DIR) and _dir_writable(SETUP_DIR):
        return os.path.join(SETUP_DIR, "Ezh")
    return _local_appdata_dir()


def desktop_dir():
    """Рабочий стол с учётом OneDrive-редиректа."""
    try:
        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders",
        )
        with key:
            value, _ = winreg.QueryValueEx(key, "Desktop")
            value = os.path.expandvars(value)
            if os.path.isdir(value):
                return value
    except OSError:
        pass
    d = os.path.join(os.path.expanduser("~"), "Desktop")
    return d if os.path.isdir(d) else os.path.expanduser("~")


def _ps_quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def _create_shortcut_com(exe_path, work_dir, link_path, arguments="--desktop"):
    try:
        import pythoncom
        from win32com.shell import shell
    except Exception as e:
        _log_shortcut(f"COM недоступен: {e}")
        return False
    initialized = False
    try:
        pythoncom.CoInitialize()
        initialized = True
        link = pythoncom.CoCreateInstance(
            shell.CLSID_ShellLink, None,
            pythoncom.CLSCTX_INPROC_SERVER, shell.IID_IShellLink,
        )
        link.SetPath(exe_path)
        link.SetArguments(arguments)
        link.SetWorkingDirectory(work_dir)
        link.SetDescription("EZHednevnik — дневник студента СевГУ")
        link.SetIconLocation(exe_path, 0)
        link.QueryInterface(pythoncom.IID_IPersistFile).Save(link_path, 0)
        ok = os.path.exists(link_path) and os.path.getsize(link_path) > 0
        _log_shortcut(f"COM: {'OK' if ok else 'файл не создан'} -> {link_path}")
        return ok
    except Exception as e:
        _log_shortcut(f"COM ошибка: {e}")
        return False
    finally:
        if initialized:
            try:
                pythoncom.CoUninitialize()
            except Exception:
                pass


def create_shortcut(exe_path, work_dir, link_path=None, arguments="--desktop"):
    global LAST_SHORTCUT_ERROR
    LAST_SHORTCUT_ERROR = ""
    if not link_path:
        link_path = os.path.join(desktop_dir(), SHORTCUT_NAME)
    os.makedirs(os.path.dirname(link_path), exist_ok=True)

    if _create_shortcut_com(exe_path, work_dir, link_path, arguments):
        return True

    system_root = os.environ.get("SystemRoot", r"C:\Windows")
    powershell = os.path.join(
        system_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if not os.path.exists(powershell):
        powershell = "powershell"

    ps = (
        '$ErrorActionPreference = "Stop"; '
        '$ws = New-Object -ComObject WScript.Shell; '
        f'$s = $ws.CreateShortcut({_ps_quote(link_path)}); '
        f'$s.TargetPath = {_ps_quote(exe_path)}; '
        f'$s.Arguments = {_ps_quote(arguments)}; '
        f'$s.WorkingDirectory = {_ps_quote(work_dir)}; '
        f'$s.IconLocation = {_ps_quote(exe_path + ",0")}; '
        f'$s.Description = {_ps_quote("EZHednevnik — дневник студента СевГУ")}; '
        '$s.Save(); '
    )
    try:
        r = subprocess.run(
            [powershell, "-NoProfile", "-NonInteractive",
             "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
             "-Command", ps],
            capture_output=True, timeout=40, creationflags=CREATE_NO_WINDOW,
        )
        if r.returncode == 0 and os.path.exists(link_path):
            _log_shortcut("PowerShell: OK")
            return True
        err = (r.stderr or b"").decode("cp866", "replace")[:400]
        _log_shortcut(f"PowerShell rc={r.returncode}: {err}")
    except Exception as e:
        _log_shortcut(f"PowerShell ошибка: {e}")

    def _vbs_escape(val):
        return str(val or "").replace("\r", "").replace("\n", "").replace('"', '""')

    vbs_path = os.path.join(os.environ.get("TEMP", SETUP_DIR), "ezh_shortcut.vbs")
    vbs = (
        'Set oWS = WScript.CreateObject("WScript.Shell")\r\n'
        f'Set oLink = oWS.CreateShortcut("{_vbs_escape(link_path)}")\r\n'
        f'oLink.TargetPath = "{_vbs_escape(exe_path)}"\r\n'
        f'oLink.Arguments = "{_vbs_escape(arguments)}"\r\n'
        f'oLink.WorkingDirectory = "{_vbs_escape(work_dir)}"\r\n'
        f'oLink.IconLocation = "{_vbs_escape(exe_path)},0"\r\n'
        'oLink.Save\r\n'
    )
    try:
        with open(vbs_path, "w", encoding="utf-16") as f:
            f.write(vbs)
        wscript = os.path.join(system_root, "System32", "cscript.exe")
        if not os.path.exists(wscript):
            wscript = "cscript"
        r = subprocess.run(
            [wscript, "//nologo", vbs_path],
            capture_output=True, timeout=40, creationflags=CREATE_NO_WINDOW,
        )
        ok = r.returncode == 0 and os.path.exists(link_path)
        _log_shortcut(f"VBScript: {'OK' if ok else 'rc=' + str(r.returncode)}")
        return ok
    except Exception as e:
        _log_shortcut(f"VBScript ошибка: {e}")
        return False
    finally:
        try:
            os.remove(vbs_path)
        except OSError:
            pass


def _ps_quote(value):
    s = str(value)
    for ch in ("'", "\u2018", "\u2019", "\u201a", "\u201b"):
        s = s.replace(ch, ch + ch)
    return "'" + s + "'"


def _is_onefile_bootloader():
    meipass = getattr(sys, "_MEIPASS", "") or ""
    return (
        bool(FROZEN)
        and bool(meipass)
        and os.path.basename(os.path.abspath(meipass)).startswith("_MEI")
    )


def _can_self_delete(target_dir):
    if not FROZEN or os.name != "nt":
        return False
    self_exe = os.path.abspath(sys.executable)
    if not os.path.isfile(self_exe):
        return False
    target_abs = os.path.abspath(target_dir)
    # Защита: не удаляем себя, если установщик лежит прямо внутри целевой папки Ezh.
    try:
        if os.path.commonpath([self_exe, target_abs]).lower() == target_abs.lower():
            return False
    except ValueError:
        pass
    return True


def _build_post_install_script(self_exe, launch_exe, target_dir, wait_pids, do_delete, do_launch):
    pids_literal = "@(" + ", ".join(str(int(p)) for p in wait_pids if int(p) > 0) + ")"
    lines = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        f"$pidsToWait = {pids_literal}",
        f"$selfExe = {_ps_quote(self_exe)}",
        f"$launchExe = {_ps_quote(launch_exe)}",
        f"$targetDir = {_ps_quote(target_dir)}",
        "$deadline = (Get-Date).AddSeconds(25)",
        "while ((Get-Date) -lt $deadline) {",
        "    $alive = $false",
        "    foreach ($p in $pidsToWait) {",
        "        $proc = Get-Process -Id $p -ErrorAction SilentlyContinue",
        "        if ($proc) {",
        "            $same = $true",
        "            try { if ($proc.Path -and ($proc.Path -ine $selfExe)) { $same = $false } } catch { }",
        "            if ($same) { $alive = $true; break }",
        "        }",
        "    }",
        "    if (-not $alive) { break }",
        "    Start-Sleep -Milliseconds 250",
        "}",
        "Start-Sleep -Milliseconds 350",
    ]
    if do_delete:
        lines += [
            "for ($i = 0; $i -lt 12; $i++) {",
            "    if (-not (Test-Path -LiteralPath $selfExe)) { break }",
            "    Remove-Item -LiteralPath $selfExe -Force -ErrorAction SilentlyContinue",
            "    if (-not (Test-Path -LiteralPath $selfExe)) { break }",
            "    Start-Sleep -Milliseconds 400",
            "}",
        ]
    if do_launch:
        lines += [
            "if (Test-Path -LiteralPath $launchExe) {",
            "    Get-ChildItem Env:_PYI_* -ErrorAction SilentlyContinue | Remove-Item -ErrorAction SilentlyContinue",
            "    $env:PYINSTALLER_RESET_ENVIRONMENT = '1'",
            "    Start-Process -FilePath $launchExe -ArgumentList '--desktop' -WorkingDirectory $targetDir -WindowStyle Normal",
            "}",
        ]
    lines += [
        "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
    ]
    return "\n".join(lines) + "\n"


def _spawn_post_install_helper(launch_exe, target_dir, do_delete=False, do_launch=False):
    if not do_delete and not do_launch:
        return False
    if os.name != "nt":
        return False
    self_exe = os.path.abspath(sys.executable)
    wait_pids = [os.getpid()]
    if _is_onefile_bootloader():
        ppid = os.getppid()
        if ppid and ppid != os.getpid():
            wait_pids.append(ppid)
    import tempfile
    temp_dir = os.environ.get("TEMP") or tempfile.gettempdir()
    script_path = os.path.join(temp_dir, f"ezh_setup_cleanup_{os.getpid()}.ps1")
    with open(script_path, "w", encoding="utf-8-sig") as f:
        f.write(_build_post_install_script(
            self_exe, launch_exe, target_dir, wait_pids, do_delete, do_launch
        ))
    ps_exe = os.path.join(
        os.environ.get("SystemRoot", r"C:\Windows"),
        "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    )
    if not os.path.isfile(ps_exe):
        ps_exe = "powershell.exe"
    clean_env = {
        k: v for k, v in os.environ.items()
        if not k.startswith("_PYI_") and k not in ("TCL_LIBRARY", "TK_LIBRARY")
    }
    clean_env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    # НЕ используем DETACHED_PROCESS: на Windows 11 PowerShell 5.1 завершается без запуска скрипта.
    subprocess.Popen(
        [ps_exe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script_path],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        cwd=temp_dir if os.path.isdir(temp_dir) else None,
        close_fds=True,
        creationflags=CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW,
        env=clean_env,
    )
    return True


def _write_uninstaller(target, exe_path, size_kb):
    bat = os.path.join(target, "uninstall.bat")
    exe_name = os.path.basename(exe_path)
    content = rf"""@echo off
chcp 65001 >nul 2>&1
setlocal
set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
set "DEL_DATA=n"
if /i not "%~1"=="/S" (
    set /p "CONFIRM=Удалить EZHednevnik из %APP_DIR%? [y/N]: "
    if /i not "%CONFIRM%"=="y" if /i not "%CONFIRM%"=="yes" exit /b 0
    set /p "DEL_DATA=Удалить также пользовательские данные в папке data (заметки, БД)? [y/N]: "
)
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Ezh" /f >nul 2>&1
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "EzhDailyPlanner" /f >nul 2>&1
for %%L in ("EZHednevnik.lnk" "Ежедневник СевГУ.lnk") do (
    del "%USERPROFILE%\Desktop\%%~L" >nul 2>&1
    del "%USERPROFILE%\OneDrive\Desktop\%%~L" >nul 2>&1
    del "%OneDrive%\Desktop\%%~L" >nul 2>&1
    del "%PUBLIC%\Desktop\%%~L" >nul 2>&1
    del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\%%~L" >nul 2>&1
)
set "SELF=%TEMP%\Ezh_uninstall_%RANDOM%%RANDOM%.bat"
> "%SELF%" echo @echo off
>> "%SELF%" echo timeout /t 2 /nobreak ^>nul
>> "%SELF%" echo taskkill /im {exe_name} /f /t ^>nul 2^>^&1
>> "%SELF%" echo taskkill /im Ezh.exe /f /t ^>nul 2^>^&1
>> "%SELF%" echo timeout /t 2 /nobreak ^>nul
>> "%SELF%" echo if exist "%APP_DIR%\_internal" rmdir /s /q "%APP_DIR%\_internal"
>> "%SELF%" echo del /q "%APP_DIR%\{exe_name}" "%APP_DIR%\Ezh.exe" "%APP_DIR%\Ezh.exe.config" "%APP_DIR%\EzhPortable.exe.config" "%APP_DIR%\uninstall.bat" ^>nul 2^>^&1
>> "%SELF%" echo if /i "%DEL_DATA%"=="y" if exist "%APP_DIR%\data" rmdir /s /q "%APP_DIR%\data"
>> "%SELF%" echo rmdir "%APP_DIR%" ^>nul 2^>^&1
>> "%SELF%" echo del "%%~f0"
start "" /min "%SELF%"
exit /b 0
"""
    with open(bat, "w", encoding="utf-8", newline="\r\n") as f:
        f.write(content)

    registry_ok = True
    try:
        key = winreg.CreateKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY)
        with key:
            values = {
                "DisplayName": APP_TITLE,
                "DisplayVersion": payload_version(),
                "Publisher": "EZHednevnik",
                "InstallLocation": target,
                "DisplayIcon": exe_path + ",0",
                "UninstallString": f'"{bat}"',
                "NoModify": 1,
                "NoRepair": 1,
                "EstimatedSize": max(1, int(size_kb)),
            }
            for name, value in values.items():
                if isinstance(value, int):
                    winreg.SetValueEx(key, name, 0, winreg.REG_DWORD, value)
                else:
                    winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
    except OSError:
        registry_ok = False
    return registry_ok


def _payload_stats(src=None):
    if PORTABLE_EXE and os.path.isfile(PORTABLE_EXE):
        try:
            return 1, os.path.getsize(PORTABLE_EXE)
        except OSError:
            return 1, 0
    src = src or PAYLOAD_DIR
    total_files = 0
    total_bytes = 0
    for root, _dirs, files in os.walk(src):
        for name in files:
            try:
                total_bytes += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
            total_files += 1
    return total_files, total_bytes


DATA_README = """Папка данных EZHednevnik.

Здесь хранятся:
  accounts\\               — профили пользователей (база данных, лабы, заметки, сессия Moodle)
  teachers.json           — кэш списка преподавателей
  teacher_schedules\\      — кэш расписания преподавателей
  room_schedules\\         — кэш расписания аудиторий
  weather\\                — кэш погоды
  updater_config.json     — настройки обновлений

При обновлении приложения эта папка сохраняется.
"""


def enable_autostart(exe_path):
    """Включает автозапуск desktop-режима в HKCU\\...\\Run."""
    try:
        command = subprocess.list2cmdline([exe_path, "--desktop"])
        with winreg.CreateKeyEx(
            winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE
        ) as key:
            winreg.SetValueEx(key, RUN_VALUE, 0, winreg.REG_SZ, command)
        return True
    except OSError:
        return False


def install(target, want_shortcut, want_launch, progress=None, log=None,
            shortcut_dir=None, autostart=False, defer_launch=False):
    """Копирует приложение. progress(percent, text), log(text)."""
    def emit(pct, text):
        if progress:
            progress(pct, text)

    def say(text):
        if log:
            log(text)

    target = os.path.abspath(target)
    portable_mode = bool(PORTABLE_EXE and os.path.isfile(PORTABLE_EXE))
    if not portable_mode:
        if not os.path.isdir(PAYLOAD_DIR):
            raise RuntimeError("Не найдены файлы приложения для установки.")
        payload_exe = os.path.join(PAYLOAD_DIR, "Ezh.exe")
        if not os.path.exists(payload_exe):
            raise RuntimeError("В установщике отсутствует EzhPortable.exe / Ezh.exe.")

    if os.path.exists(target):
        if not os.path.isdir(target):
            raise RuntimeError("Выбранный путь указывает на файл, а не на папку.")
        if not _dir_writable(target):
            raise RuntimeError(
                "Нет прав на запись в выбранную папку.\n"
                "Выберите папку в профиле пользователя, например "
                + _local_appdata_dir()
            )

    os.makedirs(target, exist_ok=True)

    exe_name = "EzhPortable.exe" if portable_mode else "Ezh.exe"
    exe_path = os.path.join(target, exe_name)
    total_files, total_bytes = _payload_stats(PAYLOAD_DIR)
    say(f"Установка в {target}")
    say(f"Файлов: {total_files}, объём: {total_bytes / 1048576:.1f} МБ")

    if os.path.isfile(exe_path):
        emit(1, "Остановка работающего приложения…")
        try:
            subprocess.run(
                ["taskkill", "/im", exe_name, "/f", "/t"],
                capture_output=True, timeout=10, creationflags=CREATE_NO_WINDOW,
            )
            time.sleep(0.6)
        except Exception:
            pass
        try:
            with open(exe_path, "r+b"):
                pass
        except OSError as e:
            raise RuntimeError(
                "Закройте работающий EZHednevnik (в том числе значок в трее) "
                f"и повторите установку.\n({e})"
            )

    if portable_mode:
        emit(10, "Копирование EzhPortable.exe…")
        tmp_dst = exe_path + ".install_tmp"
        try:
            copied_bytes = 0
            with open(PORTABLE_EXE, "rb") as src_f, open(tmp_dst, "wb") as dst_f:
                while True:
                    chunk = src_f.read(512 * 1024)
                    if not chunk:
                        break
                    dst_f.write(chunk)
                    copied_bytes += len(chunk)
                    pct = 10 + int(65 * copied_bytes / max(1, total_bytes))
                    emit(pct, f"Копирование EzhPortable.exe… {copied_bytes / 1048576:.1f} / {total_bytes / 1048576:.1f} МБ")
            os.replace(tmp_dst, exe_path)
        except OSError as e:
            try:
                if os.path.exists(tmp_dst):
                    os.unlink(tmp_dst)
            except OSError:
                pass
            raise RuntimeError(f"Не удалось скопировать EzhPortable.exe: {e}")
    else:
        internal = os.path.join(target, "_internal")
        if os.path.isdir(internal):
            emit(2, "Удаление предыдущей версии…")
            shutil.rmtree(internal, ignore_errors=True)

        done_bytes = 0
        copied = 0
        for root, _dirs, files in os.walk(PAYLOAD_DIR):
            rel = os.path.relpath(root, PAYLOAD_DIR)
            dst_root = target if rel == "." else os.path.join(target, rel)
            os.makedirs(dst_root, exist_ok=True)
            for name in files:
                src = os.path.join(root, name)
                dst = os.path.join(dst_root, name)
                try:
                    shutil.copy2(src, dst)
                    done_bytes += os.path.getsize(src)
                except OSError as e:
                    raise RuntimeError(f"Не удалось скопировать {name}: {e}")
                copied += 1
                if copied % 25 == 0 or copied == total_files:
                    pct = 3 + int(72 * done_bytes / max(1, total_bytes))
                    emit(pct, f"Копирование файлов… {copied}/{total_files}")

    data_dir = os.path.join(target, "data")
    os.makedirs(data_dir, exist_ok=True)
    readme = os.path.join(data_dir, "README.txt")
    if not os.path.exists(readme):
        try:
            with open(readme, "w", encoding="utf-8") as f:
                f.write(DATA_README)
        except OSError:
            pass

    emit(80, "Создание записи об удалении…")
    registry_ok = _write_uninstaller(target, exe_path, total_bytes / 1024)
    if not registry_ok:
        say("Запись в «Установка и удаление программ» создать не удалось; "
            "удалить приложение можно файлом uninstall.bat в папке установки.")

    shortcut_ok = None
    if want_shortcut:
        emit(88, "Создание ярлыка на рабочем столе…")
        link_path = None
        if shortcut_dir:
            link_path = os.path.join(shortcut_dir, SHORTCUT_NAME)
        shortcut_ok = create_shortcut(exe_path, target, link_path)
        say("Ярлык создан." if shortcut_ok else
            "Ярлык создать не удалось: " + (LAST_SHORTCUT_ERROR or "неизвестная ошибка"))

    if autostart:
        if enable_autostart(exe_path):
            say("Автозапуск включён.")
        else:
            say("Автозапуск включить не удалось.")

    emit(96, "Завершение…")
    time.sleep(0.2)

    if want_launch and not defer_launch:
        emit(99, "Запуск приложения…")
        try:
            clean_env = {
                k: v for k, v in os.environ.items()
                if not k.startswith("_PYI_") and k not in ("TCL_LIBRARY", "TK_LIBRARY")
            }
            clean_env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
            subprocess.Popen(
                [exe_path, "--desktop"],
                cwd=target,
                close_fds=True,
                env=clean_env,
            )
        except Exception as e:
            say(f"Не удалось запустить приложение: {e}")

    emit(100, "Готово")
    return shortcut_ok


# ============================================================
#  GUI (зелёная лесная тема с ёжиками)
# ============================================================

BG = "#f2f7f2"
CARD = "#ffffff"
ACCENT = "#1f7a4c"
ACCENT_HOVER = "#17613c"
ACCENT_SOFT = "#e5f3ea"
ACCENT_BORDER = "#b8dcc6"
TEXT = "#14261c"
MUTED = "#4e6759"
BORDER = "#c9dfd1"
SUCCESS = "#15803d"


def _rounded(canvas, x1, y1, x2, y2, r, **kw):
    points = [
        x1 + r, y1, x2 - r, y1, x2, y1, x2, y1 + r,
        x2, y2 - r, x2, y2, x2 - r, y2, x1 + r, y2,
        x1, y2, x1, y2 - r, x1, y1 + r, x1, y1,
    ]
    return canvas.create_polygon(points, smooth=True, splinesteps=24, **kw)


class RoundButton:
    def __init__(self, parent, text, command, bg=ACCENT, fg="#ffffff",
                 hover=ACCENT_HOVER, width=180, height=44, font=("Segoe UI", 10, "bold")):
        import tkinter as tk
        self.parent = parent
        self.command = command
        self.bg = bg
        self.fg = fg
        self.hover = hover
        self.enabled = True
        self.text = text
        self.canvas = tk.Canvas(parent, width=width, height=height,
                                bg=parent["bg"], highlightthickness=0, cursor="hand2")
        self.w, self.h = width, height
        self.font = font
        self._draw()
        self.canvas.bind("<Enter>", lambda _e: self._draw(self.hover))
        self.canvas.bind("<Leave>", lambda _e: self._draw())
        self.canvas.bind("<Button-1>", self._click)

    def _draw(self, fill=None):
        self.canvas.delete("all")
        fill = fill or self.bg
        if not self.enabled:
            fill = "#bfd0c6"
        _rounded(self.canvas, 1, 1, self.w - 1, self.h - 1, 12,
                 fill=fill, outline="")
        self.canvas.create_text(self.w / 2, self.h / 2, text=self.text,
                                fill=self.fg, font=self.font)

    def _click(self, _e):
        if self.enabled and self.command:
            self.command()

    def set_state(self, enabled):
        self.enabled = enabled
        self.canvas.configure(cursor="hand2" if enabled else "arrow")
        self._draw()

    def set_text(self, text):
        self.text = text
        self._draw()

    def place(self, **kw):
        self.canvas.place(**kw)


def _gradient(canvas, width, height, top, bottom):
    """Вертикальный градиент в шапке."""
    def hex_rgb(c):
        return int(c[1:3], 16), int(c[3:5], 16), int(c[5:7], 16)
    r1, g1, b1 = hex_rgb(top)
    r2, g2, b2 = hex_rgb(bottom)
    for y in range(height):
        t = y / max(1, height - 1)
        color = "#%02x%02x%02x" % (
            int(r1 + (r2 - r1) * t),
            int(g1 + (g2 - g1) * t),
            int(b1 + (b2 - b1) * t),
        )
        canvas.create_line(0, y, width, y, fill=color)


def _draw_pine(canvas, cx, base_y, height, color, trunk_color=None):
    """Рисует аккуратную ярусную ёлочку."""
    w = height * 0.42
    if trunk_color:
        tw = max(2, height * 0.08)
        canvas.create_rectangle(
            cx - tw / 2, base_y - height * 0.14, cx + tw / 2, base_y,
            fill=trunk_color, outline=""
        )
    tiers = [
        (0.14, 0.56, 1.00),
        (0.38, 0.78, 0.80),
        (0.62, 1.00, 0.56),
    ]
    for y_lo, y_hi, wf in tiers:
        canvas.create_polygon(
            cx, base_y - height * y_hi,
            cx - w * wf, base_y - height * y_lo,
            cx + w * wf, base_y - height * y_lo,
            fill=color, outline=""
        )


def _draw_hedgehog(canvas, cx, base_y, scale=1.0, facing=1, with_mushroom=False, with_leaf=False):
    """Рисует милого векторного ёжика (facing=1 вправо, -1 влево)."""
    s = scale
    f = facing

    def px(dx, dy):
        return cx + dx * s * f, base_y + dy * s

    # Лапки
    for lx in (-10, -3, 6, 12):
        x1, y1 = px(lx - 2.6, -4.5)
        x2, y2 = px(lx + 2.6, 0.6)
        canvas.create_oval(min(x1, x2), y1, max(x1, x2), y2, fill="#8b6647", outline="")

    # Колючая спинка (тёмно-коричневый полуовал + зубчики иголок)
    body_pts = []
    for deg in range(180, -1, -18):
        import math
        a = math.radians(deg)
        rx, ry = 18.5, 16.5
        bx = -3.0 + math.cos(a) * rx
        by = -10.5 - math.sin(a) * ry
        body_pts.extend(px(bx, by))
    # Добавляем основание спинки
    body_pts.extend(px(15.5, -5.5))
    body_pts.extend(px(-20.0, -5.5))
    canvas.create_polygon(body_pts, fill="#4f3320", outline="", smooth=True)

    # Иголки-зубчики сверху
    for dx, dy, ox, oy in (
        (-18, -11, -24, -15),
        (-16, -18, -22, -25),
        (-10, -24, -14, -31),
        (-3, -27, -4, -34),
        (5, -25, 6, -32),
        (11, -20, 14, -26),
    ):
        x1, y1 = px(dx, dy)
        x2, y2 = px(ox, oy)
        x3, y3 = px(dx + 4.5, dy - 1.5)
        canvas.create_polygon(x1, y1, x2, y2, x3, y3, fill="#634028", outline="")

    # Грибок на спинке
    if with_mushroom:
        sx1, sy1 = px(-6.5, -31)
        sx2, sy2 = px(-1.5, -22)
        canvas.create_rectangle(min(sx1, sx2), sy1, max(sx1, sx2), sy2, fill="#f5ead6", outline="")
        cx1, cy1 = px(-10.5, -36)
        cx2, cy2 = px(2.5, -27.5)
        canvas.create_arc(min(cx1, cx2), cy1, max(cx1, cx2), cy2, start=0, extent=180,
                          fill="#d9483b", outline="")
        for mx, my in ((-6.8, -32.2), (-2.2, -33.4), (-4.4, -30.5)):
            dx1, dy1 = px(mx - 1.1, my - 1.1)
            dx2, dy2 = px(mx + 1.1, my + 1.1)
            canvas.create_oval(min(dx1, dx2), dy1, max(dx1, dx2), dy2, fill="#fff8ee", outline="")

    # Листик на спинке
    if with_leaf:
        lx1, ly1 = px(-6, -26)
        lx2, ly2 = px(1, -33)
        lx3, ly3 = px(6, -27)
        lx4, ly4 = px(-1, -24)
        canvas.create_polygon(lx1, ly1, lx2, ly2, lx3, ly3, lx4, ly4, fill="#74c365", outline="", smooth=True)

    # Ушко
    ex1, ey1 = px(5.5, -22.5)
    ex2, ey2 = px(11.5, -16.5)
    canvas.create_oval(min(ex1, ex2), ey1, max(ex1, ex2), ey2, fill="#d8b48e", outline="#6e4d32", width=max(1, int(s)))

    # Светлая мордочка (каплей/овалом)
    fx1, fy1 = px(-2.0, -19.5)
    fx2, fy2 = px(19.5, -4.5)
    canvas.create_oval(min(fx1, fx2), fy1, max(fx1, fx2), fy2, fill="#efd4b0", outline="")
    # Заострённый носик
    nx1, ny1 = px(12, -16)
    nx2, ny2 = px(23.5, -11.0)
    nx3, ny3 = px(13.5, -6.5)
    canvas.create_polygon(nx1, ny1, nx2, ny2, nx3, ny3, fill="#efd4b0", outline="")

    # Чёрный нос
    bn1, by1 = px(21.2, -13.3)
    bn2, by2 = px(25.4, -9.1)
    canvas.create_oval(min(bn1, bn2), by1, max(bn1, bn2), by2, fill="#241914", outline="")

    # Глазик + блик
    gx1, gy1 = px(10.5, -16.0)
    gx2, gy2 = px(14.5, -12.0)
    canvas.create_oval(min(gx1, gx2), gy1, max(gx1, gx2), gy2, fill="#1f1612", outline="")
    hl1, hy1 = px(12.2, -15.5)
    hl2, hy2 = px(13.6, -14.1)
    canvas.create_oval(min(hl1, hl2), hy1, max(hl1, hl2), hy2, fill="#ffffff", outline="")

    # Румянец
    ck1, cy1 = px(7.5, -10.8)
    ck2, cy2 = px(12.0, -7.8)
    canvas.create_oval(min(ck1, ck2), cy1, max(ck1, ck2), cy2, fill="#e9a09a", outline="")


def _draw_forest_header(canvas, width, height, version_text):
    """Рисует зелёную лесную шапку установщика с ёлками, светлячками и ёжиками."""
    _gradient(canvas, width, height, "#0f3c26", "#23784a")

    # Мягкое свечение солнца/луны над лесом
    for rad, col in ((64, "#2c8a57"), (44, "#3ba167"), (28, "#7fd497"), (18, "#d9f7c9")):
        canvas.create_oval(520 - rad, 46 - rad, 520 + rad, 46 + rad, fill=col, outline="")

    # Дальние звёзды/светлячки
    for fx, fy, fr, fc in (
        (365, 28, 2.2, "#fef08a"),
        (415, 58, 1.8, "#d9f99d"),
        (456, 34, 2.6, "#fef08a"),
        (586, 48, 2.0, "#fde68a"),
        (618, 26, 1.8, "#d9f99d"),
        (312, 54, 1.6, "#bef264"),
        (634, 72, 2.1, "#fef08a"),
        (440, 88, 1.7, "#fde047"),
    ):
        canvas.create_oval(fx - fr - 3, fy - fr - 3, fx + fr + 3, fy + fr + 3,
                           fill="#399a62", outline="")
        canvas.create_oval(fx - fr, fy - fr, fx + fr, fy + fr, fill=fc, outline="")

    # Дальний слой холмов
    canvas.create_oval(-80, 92, 420, 220, fill="#195c3a", outline="")
    canvas.create_oval(250, 84, 740, 230, fill="#1d6541", outline="")

    # Дальние ёлки
    for px, h in ((330, 56), (368, 70), (412, 52), (468, 74), (558, 66), (602, 78), (640, 58)):
        _draw_pine(canvas, px, 128, h, "#155233")

    # Передние ёлки
    for px, h in ((390, 62), (446, 54), (582, 72), (626, 60)):
        _draw_pine(canvas, px, 140, h, "#104028", trunk_color="#3b281c")

    # Ближний мшистый холм и трава
    canvas.create_oval(-120, 124, 520, 240, fill="#13472d", outline="")
    canvas.create_oval(320, 120, 780, 240, fill="#185738", outline="")
    canvas.create_rectangle(0, 142, width, height, fill="#12422a", outline="")

    # Небольшие травинки
    for gx in (350, 385, 422, 495, 550, 608, 636):
        canvas.create_line(gx, 144, gx - 3, 136, fill="#49a86d", width=2)
        canvas.create_line(gx, 144, gx + 4, 135, fill="#63be82", width=2)

    # Два милых ёжика на полянке
    _draw_hedgehog(canvas, 466, 143, scale=1.08, facing=1, with_mushroom=True)
    _draw_hedgehog(canvas, 524, 144, scale=0.74, facing=1, with_leaf=True)

    # Значок слева (мягкая карточка с мини-ёжиком вместо буквы E)
    _rounded(canvas, 28, 38, 86, 96, 16, fill="#eaf7ef", outline="")
    _draw_hedgehog(canvas, 56, 80, scale=0.82, facing=1, with_mushroom=True)

    # Заголовок и подписи
    canvas.create_text(104, 49, text="EZHednevnik", font=("Segoe UI", 22, "bold"),
                       fill="#ffffff", anchor="w")
    canvas.create_text(105, 79, text="дневник студента СевГУ", font=("Segoe UI", 10),
                       fill="#d6f5e3", anchor="w")
    canvas.create_text(105, 100, text="Лесная установка приложения", font=("Segoe UI", 9),
                       fill="#a9e3c2", anchor="w")


def run_gui(default_dir, want_shortcut=True, want_launch=True, preselect_shortcut=None,
            preselect_launch=None, preselect_self_delete=None, shortcut_dir=None, autostart=False):
    import tkinter as tk
    from tkinter import filedialog, messagebox

    if preselect_shortcut is not None:
        want_shortcut = preselect_shortcut
    if preselect_launch is not None:
        want_launch = preselect_launch

    root = tk.Tk()
    root.title(f"Установка {APP_TITLE}")
    root.geometry("660x695")
    root.resizable(False, False)
    root.configure(bg=BG)

    try:
        root.iconbitmap(os.path.join(RES_DIR, "icon.ico"))
    except Exception:
        pass

    header = tk.Canvas(root, width=660, height=152, highlightthickness=0, bg="#0f3c26")
    header.pack(fill="x")
    _draw_forest_header(header, 660, 152, payload_version())

    footer = tk.Frame(root, bg=BG)
    footer.pack(side="bottom", fill="x", padx=28, pady=(0, 18))

    body = tk.Frame(root, bg=BG)
    body.pack(fill="both", expand=True, padx=28, pady=(16, 0))

    tk.Label(body, text="Куда установить", font=("Segoe UI", 10, "bold"),
             bg=BG, fg=TEXT).pack(anchor="w")

    path_row = tk.Frame(body, bg=BG)
    path_row.pack(fill="x", pady=(6, 4))
    entry_wrap = tk.Frame(path_row, bg=CARD, highlightbackground=BORDER,
                          highlightcolor=ACCENT, highlightthickness=1)
    entry_wrap.pack(side="left", fill="x", expand=True)
    path_var = tk.StringVar(value=default_dir)
    path_entry = tk.Entry(entry_wrap, textvariable=path_var, bd=0,
                          font=("Segoe UI", 10), bg=CARD, fg=TEXT,
                          insertbackground=ACCENT)
    path_entry.pack(fill="x", padx=10, pady=9)

    def browse():
        chosen = filedialog.askdirectory(
            title="Куда установить Ezh",
            initialdir=os.path.dirname(path_var.get()) or SETUP_DIR,
        )
        if chosen:
            path_var.set(
                chosen if os.path.basename(chosen).lower() == "ezh"
                else os.path.join(chosen, "Ezh"))

    browse_btn = tk.Button(path_row, text="Обзор…", command=browse,
                           font=("Segoe UI", 9, "bold"), bg=CARD, fg=TEXT,
                           activebackground=ACCENT_SOFT, activeforeground=ACCENT,
                           relief="flat", bd=0, padx=14, pady=9, cursor="hand2",
                           highlightthickness=1, highlightbackground=BORDER)
    browse_btn.pack(side="left", padx=(8, 0))

    tk.Label(body, text="Установщик создаст папку Ezh и подпапку data "
                        "для расписаний, заметок и кэша.",
             font=("Segoe UI", 8), bg=BG, fg=MUTED,
             justify="left").pack(anchor="w", pady=(0, 14))

    card = tk.Frame(body, bg=ACCENT_SOFT, highlightbackground=ACCENT_BORDER,
                    highlightthickness=1)
    card.pack(fill="x")
    tk.Label(card, text="Что будет установлено", font=("Segoe UI", 9, "bold"),
             bg=ACCENT_SOFT, fg=ACCENT).pack(anchor="w", padx=14, pady=(10, 2))
    files_count, total_bytes = _payload_stats(PAYLOAD_DIR)
    exe_label = "EzhPortable.exe" if (PORTABLE_EXE and os.path.isfile(PORTABLE_EXE)) else "Ezh.exe"
    detail_line = (
        f"Приложение {exe_label}  •  {total_bytes / 1048576:.1f} МБ"
        if exe_label == "EzhPortable.exe"
        else f"Приложение {exe_label}  •  {total_bytes / 1048576:.0f} МБ  •  {files_count} файлов"
    )
    tk.Label(card,
             text=f"{detail_line}\n"
                  "Все данные хранятся в подпапке data. Права администратора не нужны.",
             font=("Segoe UI", 8), bg=ACCENT_SOFT, fg="#244032",
             justify="left").pack(anchor="w", padx=14, pady=(0, 10))

    opts = tk.Frame(body, bg=BG)
    opts.pack(fill="x", pady=(16, 0))
    sc_var = tk.BooleanVar(value=want_shortcut)
    ln_var = tk.BooleanVar(value=want_launch)
    default_del = FROZEN if preselect_self_delete is None else bool(preselect_self_delete)
    sd_var = tk.BooleanVar(value=default_del)
    opt_items = [
        ("Создать ярлык на рабочем столе", sc_var),
        ("Запустить приложение после установки", ln_var),
    ]
    if FROZEN:
        opt_items.append(("Удалить установщик после установки", sd_var))
    for text, var in opt_items:
        cb = tk.Checkbutton(opts, text=text, variable=var, bg=BG,
                            activebackground=BG, fg=TEXT, font=("Segoe UI", 9),
                            anchor="w", bd=0, highlightthickness=0,
                            selectcolor=CARD, cursor="hand2")
        cb.pack(anchor="w", pady=1)

    progress_canvas = tk.Canvas(body, width=604, height=12, bg=BG,
                                highlightthickness=0)
    progress_canvas.pack(fill="x", pady=(18, 6))
    status_var = tk.StringVar(value="Готово к установке")
    status_lbl = tk.Label(body, textvariable=status_var, font=("Segoe UI", 8),
                          bg=BG, fg=MUTED, anchor="w")
    status_lbl.pack(fill="x")

    def draw_progress(pct):
        progress_canvas.delete("all")
        w = max(progress_canvas.winfo_width(), 604)
        _rounded(progress_canvas, 0, 1, w, 10, 5, fill="#d5e5db", outline="")
        if pct > 0:
            _rounded(progress_canvas, 0, 1, max(10, w * pct / 100), 10, 5,
                     fill=ACCENT, outline="")

    draw_progress(0)

    buttons = tk.Frame(footer, bg=BG)
    buttons.pack(fill="x")

    # Маленькая лесная деталь слева внизу футера
    footer_deco = tk.Canvas(buttons, width=140, height=42, bg=BG, highlightthickness=0)
    footer_deco.pack(side="left")
    _draw_pine(footer_deco, 16, 40, 26, "#88c29f")
    _draw_pine(footer_deco, 32, 40, 19, "#69ae84")
    _draw_hedgehog(footer_deco, 68, 40, scale=0.62, facing=1, with_leaf=True)

    state = {"busy": False, "ok": False}
    q = queue.Queue()

    install_btn = RoundButton(buttons, "Установить", None, width=190, height=46,
                              font=("Segoe UI", 11, "bold"))
    install_btn.canvas.pack(side="right")

    cancel_btn = RoundButton(buttons, "Отмена", root.destroy, bg="#dcebe1",
                             fg=TEXT, hover="#c8dfd0", width=120, height=46,
                             font=("Segoe UI", 10))
    cancel_btn.canvas.pack(side="right", padx=(0, 10))

    def worker(target, shortcut, launch, defer_launch):
        try:
            def prog(pct, text):
                q.put(("progress", pct, text))

            def log(text):
                q.put(("log", 0, text))

            ok = install(target, shortcut, launch, progress=prog, log=log,
                         shortcut_dir=shortcut_dir, autostart=autostart,
                         defer_launch=defer_launch)
            q.put(("done", 0, ok))
        except Exception as e:
            q.put(("error", 0, str(e)))

    def poll():
        try:
            while True:
                kind, pct, text = q.get_nowait()
                if kind == "progress":
                    draw_progress(pct)
                    status_var.set(text)
                elif kind == "log":
                    status_var.set(text)
                elif kind == "done":
                    state["busy"] = False
                    state["ok"] = True
                    draw_progress(100)
                    status_var.set("Установка завершена.")
                    status_lbl.configure(fg=SUCCESS)
                    install_btn.set_text("Закрыть")
                    install_btn.command = root.destroy
                    install_btn.set_state(True)
                    cancel_btn.set_state(False)
                    target_dir = os.path.abspath(path_var.get().strip().strip('"'))
                    installed_exe = os.path.join(target_dir, exe_label)
                    do_delete = bool(sd_var.get()) and _can_self_delete(target_dir)
                    do_launch = bool(ln_var.get())
                    msg = f"{APP_TITLE} установлен в:\n{target_dir}"
                    msg += "\n\nДанные приложения: подпапка data."
                    if text is False:
                        msg += ("\n\nЯрлык на рабочем столе создать не удалось."
                                "\nПодробности: EzhSetup_shortcut.log")
                    if do_delete:
                        msg += "\n\nПосле нажатия OK установщик удалит сам себя"
                        msg += " и запустит приложение." if do_launch else "."
                    elif do_launch:
                        msg += "\n\nПриложение запускается…"
                    messagebox.showinfo("Установка завершена", msg, parent=root)
                    if do_delete:
                        try:
                            _spawn_post_install_helper(
                                installed_exe, target_dir,
                                do_delete=True, do_launch=do_launch,
                            )
                        except Exception:
                            pass
                        root.destroy()
                    return
                elif kind == "error":
                    state["busy"] = False
                    install_btn.set_state(True)
                    cancel_btn.set_state(True)
                    status_var.set("Установка не выполнена.")
                    status_lbl.configure(fg="#dc2626")
                    messagebox.showerror("Ошибка установки", text, parent=root)
                    return
        except queue.Empty:
            pass
        if state["busy"]:
            root.after(120, poll)

    def start():
        if state["busy"]:
            return
        target = path_var.get().strip().strip('"')
        if not target:
            messagebox.showwarning("Папка установки", "Укажите папку установки.",
                                   parent=root)
            return
        existing_any = (
            os.path.exists(os.path.join(target, "EzhPortable.exe"))
            or os.path.exists(os.path.join(target, "Ezh.exe"))
        )
        if existing_any and not messagebox.askyesno(
            "Обновление",
            "В этой папке уже установлен EZHednevnik.\n\n"
            "Обновить программу? Личные данные в папке data сохранятся.",
            parent=root,
        ):
            return
        state["busy"] = True
        install_btn.set_state(False)
        cancel_btn.set_state(False)
        draw_progress(0)
        status_lbl.configure(fg=MUTED)
        status_var.set("Подготовка…")
        defer_launch = bool(sd_var.get()) and _can_self_delete(target)
        threading.Thread(
            target=worker, args=(target, sc_var.get(), ln_var.get(), defer_launch), daemon=True
        ).start()
        root.after(120, poll)

    install_btn.command = start
    root.bind("<Return>", lambda _e: install_btn.command() if (not state["busy"] and install_btn.command) else None)
    if os.environ.get("EZH_DEBUG_GEOM"):
        root.update_idletasks()
        print("GEOM", root.winfo_height(), body.winfo_height(),
              footer.winfo_height(), buttons.winfo_height(),
              install_btn.canvas.winfo_ismapped(),
              "rooty", root.winfo_rooty(), "footer_y", footer.winfo_rooty(),
              "btn_y", install_btn.canvas.winfo_rooty(),
              "btn_w", install_btn.canvas.winfo_width(),
              "items", len(install_btn.canvas.find_all()),
              "at", root.winfo_containing(root.winfo_rootx() + 500,
                                          root.winfo_rooty() + 620), flush=True)
    root.mainloop()


# ============================================================
#  ENTRY POINT
# ============================================================

def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--silent", action="store_true", help="без интерфейса")
    ap.add_argument("--dir", default=None, help="папка установки")
    ap.add_argument("--shortcut", dest="shortcut", action="store_true", default=None)
    ap.add_argument("--no-shortcut", dest="shortcut", action="store_false")
    ap.add_argument("--launch", dest="launch", action="store_true", default=None)
    ap.add_argument("--no-launch", dest="launch", action="store_false")
    ap.add_argument("--self-delete", dest="self_delete", action="store_true", default=None)
    ap.add_argument("--no-self-delete", dest="self_delete", action="store_false")
    ap.add_argument("--autostart", action="store_true",
                    help="включить автозапуск desktop-режима")
    ap.add_argument("--shortcut-dir", default=None, help=argparse.SUPPRESS)
    args = ap.parse_args()

    target = args.dir or default_install_dir()
    shortcut = True if args.shortcut is None else args.shortcut
    launch = True if args.launch is None else args.launch
    do_self_delete = bool(args.self_delete) and _can_self_delete(target)

    if args.silent:
        try:
            ok = install(
                target, shortcut, launch,
                progress=lambda p, t: print(f"[{p:3d}%] {t}", flush=True),
                log=lambda t: print(t, flush=True),
                shortcut_dir=args.shortcut_dir,
                autostart=args.autostart,
                defer_launch=do_self_delete,
            )
            if do_self_delete:
                exe_name = "EzhPortable.exe" if (PORTABLE_EXE and os.path.isfile(PORTABLE_EXE)) else "Ezh.exe"
                _spawn_post_install_helper(
                    os.path.join(os.path.abspath(target), exe_name),
                    os.path.abspath(target),
                    do_delete=True,
                    do_launch=launch,
                )
            print("OK" if ok is not False else "OK (без ярлыка)", flush=True)
            return 0
        except Exception as e:
            traceback.print_exc()
            print(f"ERROR: {e}", file=sys.stderr, flush=True)
            return 1

    run_gui(
        target,
        preselect_shortcut=args.shortcut,
        preselect_launch=args.launch,
        preselect_self_delete=args.self_delete,
        shortcut_dir=args.shortcut_dir,
        autostart=args.autostart,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())


