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
APP_VERSION_FALLBACK = "3.7.0"
SHORTCUT_NAME = "EZHednevnik.lnk"
UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Ezh"
RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
RUN_VALUE = "EzhDailyPlanner"
CREATE_NO_WINDOW = 0x08000000 if sys.platform == "win32" else 0

FROZEN = getattr(sys, "frozen", False)
if FROZEN:
    RES_DIR = getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))
    SETUP_DIR = os.path.dirname(sys.executable)
else:
    RES_DIR = os.path.dirname(os.path.abspath(__file__))
    RES_DIR = os.path.dirname(RES_DIR)  # корень проекта
    SETUP_DIR = RES_DIR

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


def _write_uninstaller(target, exe_path, size_kb):
    bat = os.path.join(target, "uninstall.bat")
    content = r"""@echo off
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
>> "%SELF%" echo taskkill /im Ezh.exe /f /t ^>nul 2^>^&1
>> "%SELF%" echo timeout /t 2 /nobreak ^>nul
>> "%SELF%" echo if exist "%APP_DIR%\_internal" rmdir /s /q "%APP_DIR%\_internal"
>> "%SELF%" echo del /q "%APP_DIR%\Ezh.exe" "%APP_DIR%\Ezh.exe.config" "%APP_DIR%\uninstall.bat" ^>nul 2^>^&1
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


def _payload_stats(src):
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
  planner.db              — база данных приложения (заметки, ЛР, друзья)
  custom_groups.json      — пользовательские группы
  teachers.json           — кэш списка преподавателей
  schedules\\              — кэш расписания групп
  teacher_schedules\\      — кэш расписания преподавателей
  moodle_cookies.json     — сохранённая сессия Moodle
  moodle_stats_cache.json — кэш оценок Moodle
  moodle_errors.log       — журнал ошибок Moodle
  .sync_times.json        — время последней синхронизации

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
            shortcut_dir=None, autostart=False):
    """Копирует приложение. progress(percent, text), log(text)."""
    def emit(pct, text):
        if progress:
            progress(pct, text)

    def say(text):
        if log:
            log(text)

    target = os.path.abspath(target)
    if not os.path.isdir(PAYLOAD_DIR):
        raise RuntimeError("Не найдены файлы приложения для установки.")
    payload_exe = os.path.join(PAYLOAD_DIR, "Ezh.exe")
    if not os.path.exists(payload_exe):
        raise RuntimeError("В установщике отсутствует Ezh.exe.")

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

    total_files, total_bytes = _payload_stats(PAYLOAD_DIR)
    say(f"Установка в {target}")
    say(f"Файлов: {total_files}, объём: {total_bytes / 1048576:.1f} МБ")

    existing_exe = os.path.join(target, "Ezh.exe")
    if os.path.isfile(existing_exe):
        emit(1, "Остановка работающего приложения…")
        try:
            subprocess.run(
                ["taskkill", "/im", "Ezh.exe", "/f", "/t"],
                capture_output=True, timeout=10, creationflags=CREATE_NO_WINDOW,
            )
            time.sleep(0.6)
        except Exception:
            pass
        try:
            with open(existing_exe, "r+b"):
                pass
        except OSError as e:
            raise RuntimeError(
                "Закройте работающий EZHednevnik (в том числе значок в трее) "
                f"и повторите установку.\n({e})"
            )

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

    exe_path = os.path.join(target, "Ezh.exe")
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

    if want_launch:
        emit(99, "Запуск приложения…")
        try:
            subprocess.Popen([exe_path, "--desktop"], cwd=target, close_fds=True)
        except Exception as e:
            say(f"Не удалось запустить приложение: {e}")

    emit(100, "Готово")
    return shortcut_ok


# ============================================================
#  GUI
# ============================================================

BG = "#f4f6fb"
CARD = "#ffffff"
ACCENT = "#4f46e5"
ACCENT_HOVER = "#4338ca"
ACCENT_SOFT = "#eef2ff"
TEXT = "#111827"
MUTED = "#6b7280"
BORDER = "#e5e7eb"
SUCCESS = "#059669"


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
            fill = "#c7cbd6"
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


def run_gui(default_dir, want_shortcut=True, want_launch=True, preselect_shortcut=None,
            preselect_launch=None, shortcut_dir=None, autostart=False):
    import tkinter as tk
    from tkinter import filedialog, messagebox, ttk

    if preselect_shortcut is not None:
        want_shortcut = preselect_shortcut
    if preselect_launch is not None:
        want_launch = preselect_launch

    root = tk.Tk()
    root.title(f"Установка {APP_TITLE}")
    root.geometry("660x640")
    root.resizable(False, False)
    root.configure(bg=BG)

    try:
        root.iconbitmap(os.path.join(RES_DIR, "icon.ico"))
    except Exception:
        pass

    header = tk.Canvas(root, width=660, height=118, highlightthickness=0, bg=BG)
    header.pack(fill="x")
    _gradient(header, 660, 118, "#4f46e5", "#7c3aed")
    _rounded(header, 30, 34, 78, 82, 14, fill="#ffffff", outline="")
    header.create_text(54, 58, text="E", font=("Segoe UI", 24, "bold"),
                       fill="#4f46e5", anchor="c")
    header.create_text(98, 40, text="EZHednevnik", font=("Segoe UI", 21, "bold"),
                       fill="white", anchor="w")
    header.create_text(99, 72, text="дневник студента СевГУ", font=("Segoe UI", 10),
                       fill="#e0e7ff", anchor="w")
    header.create_text(99, 94, text="Установка приложения", font=("Segoe UI", 9),
                       fill="#c7d2fe", anchor="w")
    header.create_text(
        620, 30, text="версия " + payload_version(),
        font=("Segoe UI", 9), fill="#e0e7ff", anchor="e")

    footer = tk.Frame(root, bg=BG)
    footer.pack(side="bottom", fill="x", padx=28, pady=(0, 16))

    body = tk.Frame(root, bg=BG)
    body.pack(fill="both", expand=True, padx=28, pady=(16, 0))

    tk.Label(body, text="Куда установить", font=("Segoe UI", 10, "bold"),
             bg=BG, fg=TEXT).pack(anchor="w")

    path_row = tk.Frame(body, bg=BG)
    path_row.pack(fill="x", pady=(6, 4))
    entry_wrap = tk.Frame(path_row, bg=CARD, highlightbackground=BORDER,
                          highlightthickness=1)
    entry_wrap.pack(side="left", fill="x", expand=True)
    path_var = tk.StringVar(value=default_dir)
    path_entry = tk.Entry(entry_wrap, textvariable=path_var, bd=0,
                          font=("Segoe UI", 10), bg=CARD, fg=TEXT,
                          insertbackground=TEXT)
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
                           font=("Segoe UI", 9), bg=CARD, fg=TEXT,
                           activebackground="#f3f4f6", relief="flat",
                           bd=0, padx=14, pady=9, cursor="hand2",
                           highlightthickness=1, highlightbackground=BORDER)
    browse_btn.pack(side="left", padx=(8, 0))

    tk.Label(body, text="Установщик создаст папку Ezh и подпапку data "
                        "для расписаний, заметок и кэша.",
             font=("Segoe UI", 8), bg=BG, fg=MUTED,
             justify="left").pack(anchor="w", pady=(0, 14))

    card = tk.Frame(body, bg=ACCENT_SOFT, highlightbackground="#dbe3ff",
                    highlightthickness=1)
    card.pack(fill="x")
    tk.Label(card, text="Что будет установлено", font=("Segoe UI", 9, "bold"),
             bg=ACCENT_SOFT, fg=ACCENT).pack(anchor="w", padx=14, pady=(10, 2))
    files_count, total_bytes = _payload_stats(PAYLOAD_DIR)
    tk.Label(card,
             text=f"Приложение Ezh.exe  •  {total_bytes / 1048576:.0f} МБ  •  "
                  f"{files_count} файлов\n"
                  "Ярлык запуска — по желанию. Права администратора не нужны.",
             font=("Segoe UI", 8), bg=ACCENT_SOFT, fg="#374151",
             justify="left").pack(anchor="w", padx=14, pady=(0, 10))

    opts = tk.Frame(body, bg=BG)
    opts.pack(fill="x", pady=(16, 0))
    sc_var = tk.BooleanVar(value=want_shortcut)
    ln_var = tk.BooleanVar(value=want_launch)
    for text, var in (
        ("Создать ярлык на рабочем столе", sc_var),
        ("Запустить приложение после установки", ln_var),
    ):
        cb = tk.Checkbutton(opts, text=text, variable=var, bg=BG,
                            activebackground=BG, fg=TEXT, font=("Segoe UI", 9),
                            anchor="w", bd=0, highlightthickness=0,
                            selectcolor=CARD, cursor="hand2")
        cb.pack(anchor="w", pady=1)

    progress_canvas = tk.Canvas(body, width=604, height=10, bg=BG,
                                highlightthickness=0)
    progress_canvas.pack(fill="x", pady=(18, 6))
    status_var = tk.StringVar(value="Готово к установке")
    status_lbl = tk.Label(body, textvariable=status_var, font=("Segoe UI", 8),
                          bg=BG, fg=MUTED, anchor="w")
    status_lbl.pack(fill="x")

    def draw_progress(pct):
        progress_canvas.delete("all")
        w = max(progress_canvas.winfo_width(), 604)
        _rounded(progress_canvas, 0, 0, w, 9, 5, fill="#e5e7eb", outline="")
        if pct > 0:
            _rounded(progress_canvas, 0, 0, max(10, w * pct / 100), 9, 5,
                     fill=ACCENT, outline="")

    draw_progress(0)

    buttons = tk.Frame(footer, bg=BG)
    buttons.pack(fill="x")

    state = {"busy": False, "ok": False}
    q = queue.Queue()

    install_btn = RoundButton(buttons, "Установить", None, width=190, height=46,
                              font=("Segoe UI", 11, "bold"))
    install_btn.canvas.pack(side="right")

    cancel_btn = RoundButton(buttons, "Отмена", root.destroy, bg="#e5e7eb",
                             fg=TEXT, hover="#d1d5db", width=120, height=46,
                             font=("Segoe UI", 10))
    cancel_btn.canvas.pack(side="right", padx=(0, 10))

    def worker(target, shortcut, launch):
        try:
            def prog(pct, text):
                q.put(("progress", pct, text))

            def log(text):
                q.put(("log", 0, text))

            ok = install(target, shortcut, launch, progress=prog, log=log,
                         shortcut_dir=shortcut_dir, autostart=autostart)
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
                    msg = f"{APP_TITLE} установлен в:\n{path_var.get()}"
                    msg += "\n\nДанные приложения: подпапка data."
                    if text is False:
                        msg += ("\n\nЯрлык на рабочем столе создать не удалось."
                                "\nПодробности: EzhSetup_shortcut.log")
                    if ln_var.get():
                        msg += "\n\nПриложение запускается…"
                    messagebox.showinfo("Установка завершена", msg, parent=root)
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
        if os.path.exists(os.path.join(target, "Ezh.exe")) and not messagebox.askyesno(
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
        threading.Thread(
            target=worker, args=(target, sc_var.get(), ln_var.get()), daemon=True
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
    ap.add_argument("--autostart", action="store_true",
                    help="включить автозапуск desktop-режима")
    ap.add_argument("--shortcut-dir", default=None, help=argparse.SUPPRESS)
    args = ap.parse_args()

    target = args.dir or default_install_dir()
    shortcut = True if args.shortcut is None else args.shortcut
    launch = True if args.launch is None else args.launch

    if args.silent:
        try:
            ok = install(
                target, shortcut, launch,
                progress=lambda p, t: print(f"[{p:3d}%] {t}", flush=True),
                log=lambda t: print(t, flush=True),
                shortcut_dir=args.shortcut_dir,
                autostart=args.autostart,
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
        shortcut_dir=args.shortcut_dir,
        autostart=args.autostart,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())


