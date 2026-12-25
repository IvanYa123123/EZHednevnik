"""Проверка и установка обновлений приложения через GitHub Releases."""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlparse

import requests

from blueprints import runtime

DEFAULT_GITHUB_REPO = "IvanYa123123/EZHednevnik"
CHECK_INTERVAL_SEC = 6 * 60 * 60
INITIAL_CHECK_DELAY_SEC = 8.0
MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024

_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_SHA256_RE = re.compile(r"\b([a-fA-F0-9]{64})\b")
_ALLOWED_HOSTS = frozenset((
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
))

_lock = threading.RLock()
_exit_callback = None
_bg_thread = None
_bg_stop = threading.Event()
_download_thread = None

_state = {
    "state": "idle",  # idle | checking | available | downloading | ready | installing | error
    "latest_version": "",
    "release_url": "",
    "changelog": "",
    "asset_name": "",
    "asset_url": "",
    "asset_size": 0,
    "sha256": "",
    "downloaded_path": "",
    "downloaded_bytes": 0,
    "total_bytes": 0,
    "percent": 0,
    "checked_at": 0,
    "error": "",
}


def _safe_print(msg):
    try:
        print(f"[updater] {msg}", flush=True)
    except Exception:
        pass


def set_exit_callback(callback):
    """Регистрирует колбэк корректного закрытия приложения перед заменой EXE."""
    global _exit_callback
    _exit_callback = callback


def _base_dir():
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return runtime.BASE_DIR or os.getcwd()


def _data_dir():
    return runtime.GLOBAL_DATA_DIR or runtime.DATA_DIR or os.path.join(_base_dir(), "data")


def _config_path():
    return os.path.join(_data_dir(), "updater_config.json")


def _bundled_config_path():
    return os.path.join(_base_dir(), "updater_config.json")


def validate_repo(repo):
    s = str(repo or "").strip()
    if not s:
        return ""
    if s.startswith("https://github.com/") or s.startswith("http://github.com/"):
        s = re.sub(r"^https?://github\.com/", "", s).strip("/")
        s = re.sub(r"\.git$", "", s)
    if not _REPO_RE.match(s) or ".." in s:
        raise ValueError("Укажите репозиторий в формате owner/repo")
    return s


def _is_safe_download_url(url):
    try:
        parsed = urlparse(str(url or ""))
    except Exception:
        return False
    return (
        parsed.scheme == "https"
        and (parsed.hostname or "").lower() in _ALLOWED_HOSTS
    )


def parse_version(raw):
    text = str(raw or "").strip().lstrip("vV")
    nums = [int(part) for part in re.findall(r"\d+", text.split("-")[0])]
    return tuple(nums) if nums else (0,)


def is_newer_version(remote, current):
    r_parts = list(parse_version(remote))
    c_parts = list(parse_version(current))
    max_len = max(len(r_parts), len(c_parts))
    r_parts.extend([0] * (max_len - len(r_parts)))
    c_parts.extend([0] * (max_len - len(c_parts)))
    return tuple(r_parts) > tuple(c_parts)


_cfg_cache = {"key": None, "value": None, "gen": 0}


def _config_cache_key():
    key = []
    for path in (_bundled_config_path(), _config_path()):
        try:
            key.append((path, os.path.getmtime(path)))
        except OSError:
            key.append((path, None))
    key.append(("env", os.environ.get("EZH_GITHUB_REPO", "").strip()))
    return tuple(key)


def read_config():
    with _lock:
        ck = _config_cache_key()
        if _cfg_cache["key"] == ck and _cfg_cache["value"] is not None:
            return dict(_cfg_cache["value"])
        start_gen = _cfg_cache["gen"]

    cfg = {
        "repo": DEFAULT_GITHUB_REPO,
        "auto_check": True,
        "dismissed_version": "",
    }
    bundled = _bundled_config_path()
    user_cfg = _config_path()
    for path in (bundled, user_cfg):
        if not path or not os.path.isfile(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                if "repo" in raw and (raw["repo"] or path == user_cfg):
                    cfg["repo"] = validate_repo(raw["repo"])
                if "auto_check" in raw:
                    cfg["auto_check"] = bool(raw["auto_check"])
                if "dismissed_version" in raw:
                    cfg["dismissed_version"] = str(raw["dismissed_version"] or "").strip()
        except (OSError, ValueError):
            continue

    env_repo = os.environ.get("EZH_GITHUB_REPO", "").strip()
    if env_repo:
        try:
            cfg["repo"] = validate_repo(env_repo)
        except ValueError:
            pass
    with _lock:
        if _cfg_cache["gen"] == start_gen:
            _cfg_cache["key"] = ck
            _cfg_cache["value"] = dict(cfg)
    return cfg


def save_config(data):
    current = read_config()
    if "repo" in data:
        current["repo"] = validate_repo(data.get("repo"))
    if "auto_check" in data:
        current["auto_check"] = bool(data.get("auto_check"))
    if "dismissed_version" in data:
        current["dismissed_version"] = str(data.get("dismissed_version") or "").strip()[:40]

    path = _config_path()
    cfg_dir = os.path.dirname(path)
    os.makedirs(cfg_dir, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="updater_cfg_", suffix=".tmp", dir=cfg_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(current, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
        with _lock:
            _cfg_cache["gen"] += 1
            _cfg_cache["key"] = None
            _cfg_cache["value"] = None
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return current


def _is_onefile_bootloader():
    meipass = getattr(sys, "_MEIPASS", "") or ""
    return (
        bool(getattr(sys, "frozen", False))
        and bool(meipass)
        and os.path.basename(os.path.abspath(meipass)).startswith("_MEI")
    )


def can_self_install():
    return (
        os.name == "nt"
        and _is_onefile_bootloader()
        and callable(_exit_callback)
    )


def _get_status_unlocked(cfg=None):
    if cfg is None:
        cfg = read_config()
    current_version = str(runtime.APP_VERSION or "0.0.0")
    snap = dict(_state)
    latest = snap["latest_version"]
    update_available = bool(latest) and is_newer_version(latest, current_version)
    return {
        "ok": True,
        "configured": bool(cfg["repo"]),
        "repo": cfg["repo"],
        "auto_check": cfg["auto_check"],
        "dismissed_version": cfg["dismissed_version"],
        "current_version": current_version,
        "update_available": update_available,
        "can_self_install": can_self_install() and bool(snap["asset_url"]),
        "is_frozen": bool(getattr(sys, "frozen", False)),
        **snap,
    }


def get_status():
    cfg = read_config()
    with _lock:
        return _get_status_unlocked(cfg)


def _safe_http_get(url, headers=None, timeout=10, stream=False, max_redirects=5):
    """Выполняет GET с ручной проверкой каждого редиректа по белому списку хостов."""
    from urllib.parse import urljoin

    current = url
    for _ in range(max_redirects + 1):
        if not _is_safe_download_url(current):
            raise RuntimeError("Небезопасный URL или перенаправление на недоверенный хост")
        resp = requests.get(
            current,
            headers=headers,
            timeout=timeout,
            stream=stream,
            allow_redirects=False,
        )
        if resp.status_code in (301, 302, 303, 307, 308):
            loc = resp.headers.get("Location")
            try:
                resp.close()
            except Exception:
                pass
            if not loc:
                raise RuntimeError("Некорректный редирект при загрузке")
            current = urljoin(current, loc)
            continue
        if not _is_safe_download_url(getattr(resp, "url", current) or current):
            try:
                resp.close()
            except Exception:
                pass
            raise RuntimeError("Перенаправление на недоверенный хост")
        return resp
    raise RuntimeError("Слишком много перенаправлений при загрузке")


def _extract_sha256_from_asset(asset, release_body, headers):
    # 1) Поле digest от GitHub REST API (формат "sha256:<hex>").
    digest = str(asset.get("digest") or "")
    if digest.lower().startswith("sha256:"):
        cand = digest.split(":", 1)[1].strip()
        if _SHA256_RE.fullmatch(cand):
            return cand.lower()

    # 2) Явная строка SHA256 в описании релиза (при нескольких файлах ищем строку с именем ассета).
    body_str = str(release_body or "")
    asset_name = str(asset.get("name") or "").lower()
    body_matches = list(re.finditer(r"sha-?256\s*[:=]\s*([a-fA-F0-9]{64})\b", body_str, re.I))
    if asset_name:
        name_re = re.compile(
            r"(?:^|[\s*`'\"/\\(\[:|])"
            + re.escape(asset_name)
            + r"(?:$|[\s*`'\",:;)\]|]|\.(?=\s|$))"
        )
        for line in body_str.splitlines():
            if name_re.search(line.lower()):
                m_line = _SHA256_RE.search(line)
                if m_line:
                    return m_line.group(1).lower()
    if len(body_matches) == 1:
        m_only = body_matches[0]
        line_start = body_str.rfind("\n", 0, m_only.start()) + 1
        line_end = body_str.find("\n", m_only.end())
        only_line = body_str[line_start:(len(body_str) if line_end == -1 else line_end)].lower()
        mentioned_exes = [
            os.path.basename(x.replace("\\", "/"))
            for x in re.findall(r"[a-z0-9_./\\-]+\.exe\b", only_line)
        ]
        if not mentioned_exes or not asset_name or asset_name in mentioned_exes:
            return m_only.group(1).lower()

    return ""


def _pick_release_asset(release):
    assets = release.get("assets") or []
    if not isinstance(assets, list):
        return None, ""
    exe_assets = [
        a for a in assets
        if isinstance(a, dict)
        and str(a.get("name") or "").lower().endswith(".exe")
        and not any(bad in str(a.get("name") or "").lower() for bad in ("setup", "installer", "unins"))
        and _is_safe_download_url(a.get("browser_download_url"))
    ]
    if not exe_assets:
        return None, ""

    preferred = None
    # Приоритет: сначала portable-сборка (onefile), потом ezh.exe, затем первый безопасный .exe.
    for a in exe_assets:
        low = str(a.get("name") or "").lower()
        if "portable" in low:
            preferred = a
            break
    if preferred is None:
        for a in exe_assets:
            low = str(a.get("name") or "").lower()
            if low == "ezh.exe":
                preferred = a
                break
    chosen = preferred or exe_assets[0]
    chosen_name = str(chosen.get("name") or "").lower()

    sha256 = _extract_sha256_from_asset(chosen, release.get("body", ""), None)
    if not sha256:
        # 3) Необязательный sidecar-файл <name>.sha256 или sha256sums.txt
        for a in assets:
            if not isinstance(a, dict):
                continue
            aname = str(a.get("name") or "").lower()
            aurl = a.get("browser_download_url")
            if not _is_safe_download_url(aurl):
                continue
            if aname == f"{chosen_name}.sha256" or aname in ("sha256sums.txt", "checksums.txt"):
                try:
                    with _safe_http_get(aurl, timeout=8, stream=True) as r:
                        if r.status_code == 200:
                            chunks = []
                            size = 0
                            for chunk in r.iter_content(chunk_size=4096):
                                if not chunk:
                                    continue
                                size += len(chunk)
                                if size > 16384:
                                    chunks = None
                                    break
                                chunks.append(chunk)
                            if chunks is not None:
                                body_text = b"".join(chunks).decode("utf-8", errors="replace")
                                for line in body_text.splitlines():
                                    tokens = [os.path.basename(t.strip().lstrip("*").replace("\\", "/")).lower() for t in line.split()]
                                    if aname == f"{chosen_name}.sha256" or chosen_name in tokens:
                                        m = _SHA256_RE.search(line)
                                        if m:
                                            sha256 = m.group(1).lower()
                                            break
                except Exception:
                    pass
            if sha256:
                break
    return chosen, sha256


def check_for_update(force=False):
    cfg = read_config()
    repo = cfg["repo"]
    if not repo:
        with _lock:
            _state["state"] = "idle"
            _state["error"] = ""
        return get_status()

    prev_ready_state = None
    with _lock:
        if _state["state"] in ("downloading", "installing"):
            return _get_status_unlocked(cfg)
        if not force and _state["checked_at"] and (time.time() - _state["checked_at"] < 60):
            return _get_status_unlocked(cfg)
        if (
            _state["state"] == "ready"
            and _state["downloaded_path"]
            and os.path.isfile(_state["downloaded_path"])
        ):
            prev_ready_state = (_state["latest_version"], _state["downloaded_path"])
        _state["state"] = "checking"
        _state["error"] = ""

    current_version = str(runtime.APP_VERSION or "0.0.0")
    url = f"https://api.github.com/repos/{repo}/releases/latest"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": f"EzhDailyPlanner/{current_version}",
    }
    try:
        with _safe_http_get(url, headers=headers, timeout=10) as resp:
            if resp.status_code == 404:
                raise RuntimeError("Релизы не найдены в указанном репозитории")
            if resp.status_code == 403:
                raise RuntimeError("Превышен лимит запросов к GitHub API, попробуйте позже")
            if resp.status_code != 200:
                raise RuntimeError(f"GitHub API вернул HTTP {resp.status_code}")

            release = resp.json()
            if not isinstance(release, dict):
                raise RuntimeError("Некорректный ответ GitHub API")

        tag = str(release.get("tag_name") or release.get("name") or "").strip()
        latest_version = tag.lstrip("vV")
        release_url = str(release.get("html_url") or "")
        if release_url and not _is_safe_download_url(release_url):
            release_url = ""
        changelog = str(release.get("body") or "").strip()[:4000]
        asset, sha256 = _pick_release_asset(release)
        newer = bool(latest_version) and is_newer_version(latest_version, current_version)

        with _lock:
            if _state["state"] in ("downloading", "installing"):
                return _get_status_unlocked(cfg)
            still_ready = bool(
                newer
                and prev_ready_state
                and prev_ready_state[0] == latest_version
                and os.path.isfile(prev_ready_state[1])
            )
            _state.update({
                "state": "ready" if still_ready else ("available" if newer else "idle"),
                "latest_version": latest_version,
                "release_url": release_url,
                "changelog": changelog,
                "asset_name": str(asset.get("name") or "") if asset else "",
                "asset_url": str(asset.get("browser_download_url") or "") if asset else "",
                "asset_size": int(asset.get("size") or 0) if asset else 0,
                "sha256": sha256,
                "checked_at": time.time(),
                "error": "",
            })
            if not newer or not still_ready:
                _state["downloaded_path"] = ""
                _state["downloaded_bytes"] = 0
                _state["total_bytes"] = 0
                _state["percent"] = 0
    except Exception as e:
        _safe_print(f"ошибка проверки обновлений: {e}")
        with _lock:
            if _state["state"] not in ("downloading", "installing"):
                if prev_ready_state and os.path.isfile(prev_ready_state[1]):
                    _state["state"] = "ready"
                    _state["checked_at"] = time.time()
                    _state["error"] = ""
                else:
                    _state["state"] = "error"
                    _state["checked_at"] = time.time()
                    _state["error"] = str(e)

    return get_status()


def _target_download_path(asset_name):
    updates_dir = os.path.join(_data_dir(), "updates")
    os.makedirs(updates_dir, exist_ok=True)
    safe_name = os.path.basename(asset_name or "EzhUpdate.exe")
    if not safe_name.lower().endswith(".exe"):
        safe_name = "EzhUpdate.exe"
    return os.path.join(updates_dir, safe_name + ".new")


def _download_worker(asset_url, asset_name, expected_sha256, expected_size):
    tmp_path = None
    fd = -1
    try:
        if not _is_safe_download_url(asset_url):
            raise RuntimeError("Небезопасный URL загрузки")
        expected_sha256 = str(expected_sha256 or "").strip().lower()
        if not expected_sha256 or not _SHA256_RE.fullmatch(expected_sha256):
            raise RuntimeError("У релиза отсутствует контрольная сумма SHA-256 — загрузка отклонена")

        dest_path = _target_download_path(asset_name)
        hasher = hashlib.sha256()
        downloaded = 0

        with _safe_http_get(asset_url, stream=True, timeout=(10, 60)) as resp:
            if not _is_safe_download_url(resp.url):
                raise RuntimeError("Перенаправление на недоверенный хост")
            if resp.status_code != 200:
                raise RuntimeError(f"Ошибка загрузки: HTTP {resp.status_code}")

            try:
                header_len = int(resp.headers.get("Content-Length") or 0)
            except (TypeError, ValueError):
                header_len = 0
            try:
                expected_len = int(expected_size or 0)
            except (TypeError, ValueError):
                expected_len = 0
            total = header_len or expected_len
            if total > MAX_DOWNLOAD_BYTES:
                raise RuntimeError("Файл обновления слишком большой")

            with _lock:
                _state["total_bytes"] = total

            fd, tmp_path = tempfile.mkstemp(prefix="ezh-upd-", suffix=".tmp", dir=os.path.dirname(dest_path))
            last_reported_pct = -1
            last_reported_at = 0.0
            with os.fdopen(fd, "wb") as f:
                fd = -1
                for chunk in resp.iter_content(chunk_size=65536):
                    if not chunk:
                        continue
                    downloaded += len(chunk)
                    if downloaded > MAX_DOWNLOAD_BYTES:
                        raise RuntimeError("Превышен допустимый размер файла")
                    hasher.update(chunk)
                    f.write(chunk)
                    pct = int(min(99, (downloaded * 100) / total)) if total > 0 else 0
                    now = time.monotonic()
                    if pct != last_reported_pct or (now - last_reported_at) >= 0.1:
                        last_reported_pct = pct
                        last_reported_at = now
                        with _lock:
                            _state["downloaded_bytes"] = downloaded
                            _state["percent"] = pct

        actual_sha256 = hasher.hexdigest().lower()
        if actual_sha256 != expected_sha256:
            raise RuntimeError("Контрольная сумма SHA-256 не совпала — загрузка отклонена")

        os.replace(tmp_path, dest_path)
        tmp_path = None
        with _lock:
            _state["state"] = "ready"
            _state["downloaded_path"] = dest_path
            _state["downloaded_bytes"] = downloaded
            _state["total_bytes"] = max(_state["total_bytes"], downloaded)
            _state["percent"] = 100
            _state["error"] = ""
    except Exception as e:
        _safe_print(f"ошибка загрузки обновления: {e}")
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        with _lock:
            _state["state"] = "error"
            _state["error"] = str(e)
            _state["percent"] = 0


def start_download():
    global _download_thread
    cfg = read_config()
    with _lock:
        if _state["state"] in ("downloading", "installing"):
            return _get_status_unlocked(cfg), 200
        if _state["state"] == "ready" and _state["downloaded_path"] and os.path.isfile(_state["downloaded_path"]):
            return _get_status_unlocked(cfg), 200
        status = _get_status_unlocked(cfg)
        if not status["update_available"]:
            return {"ok": False, "error": "Нет доступного обновления"}, 400
        if not status["asset_url"]:
            return {"ok": False, "error": "В релизе не найден .exe-файл"}, 400
        if not _is_safe_download_url(status["asset_url"]):
            return {"ok": False, "error": "Небезопасный адрес файла"}, 400
        sha256 = str(_state["sha256"] or "").strip().lower()
        if not sha256 or not _SHA256_RE.fullmatch(sha256):
            return {"ok": False, "error": "В релизе отсутствует контрольная сумма SHA-256"}, 400

        _state["state"] = "downloading"
        _state["downloaded_bytes"] = 0
        _state["total_bytes"] = int(_state["asset_size"] or 0)
        _state["percent"] = 0
        _state["error"] = ""
        args = (
            _state["asset_url"],
            _state["asset_name"],
            sha256,
            _state["asset_size"],
        )
        result = _get_status_unlocked(cfg)

    _download_thread = threading.Thread(
        target=_download_worker, args=args, name="ezh-updater-dl", daemon=True
    )
    _download_thread.start()
    return result, 200


def _ps_quote(value):
    s = str(value)
    for ch in ("'", "\u2018", "\u2019", "\u201a", "\u201b"):
        s = s.replace(ch, ch + ch)
    return "'" + s + "'"


def _build_apply_script(pid, new_exe, target_exe, parent_pid=0):
    backup_exe = target_exe + ".bak"
    wait_pids = [int(pid)]
    if parent_pid and int(parent_pid) > 0 and int(parent_pid) != int(pid):
        wait_pids.append(int(parent_pid))
    pids_literal = "@(" + ", ".join(str(p) for p in wait_pids) + ")"
    return "\n".join([
        "$ErrorActionPreference = 'Stop'",
        f"$pidsToWait = {pids_literal}",
        f"$newExe = {_ps_quote(new_exe)}",
        f"$targetExe = {_ps_quote(target_exe)}",
        f"$backupExe = {_ps_quote(backup_exe)}",
        "$logPath = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'apply_update.log'",
        "function Write-UpdLog($msg) {",
        "    try { Add-Content -LiteralPath $logPath -Value ('[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $msg) -Encoding UTF8 } catch { }",
        "}",
        "try { Set-Content -LiteralPath $logPath -Value '' -Encoding UTF8 } catch { }",
        "Write-UpdLog ('start pids=' + ($pidsToWait -join ',') + ' target=' + $targetExe)",
        "$deadline = (Get-Date).AddSeconds(30)",
        "$exited = $false",
        "while ((Get-Date) -lt $deadline) {",
        "    $alive = $false",
        "    foreach ($p in $pidsToWait) {",
        "        $proc = Get-Process -Id $p -ErrorAction SilentlyContinue",
        "        if ($proc) {",
        "            $same = $true",
        "            try {",
        "                if ($proc.Path -and ($proc.Path -ine $targetExe)) { $same = $false }",
        "            } catch { }",
        "            if ($same) { $alive = $true; break }",
        "        }",
        "    }",
        "    if (-not $alive) { $exited = $true; break }",
        "    Start-Sleep -Milliseconds 300",
        "}",
        "if (-not $exited) {",
        "    Write-UpdLog 'timeout waiting for old process exit'",
        "    Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
        "    exit 1",
        "}",
        "Write-UpdLog 'old process exited'",
        "Start-Sleep -Milliseconds 400",
        "$replaced = $false",
        "for ($i = 0; $i -lt 10; $i++) {",
        "    try {",
        "        if (-not (Test-Path -LiteralPath $newExe)) { Write-UpdLog 'new exe missing'; break }",
        "        if (Test-Path -LiteralPath $backupExe) { Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue }",
        "        if (Test-Path -LiteralPath $targetExe) { Move-Item -LiteralPath $targetExe -Destination $backupExe -Force }",
        "        Move-Item -LiteralPath $newExe -Destination $targetExe -Force",
        "        $replaced = $true",
        "        break",
        "    } catch {",
        "        Write-UpdLog ('replace attempt ' + ($i + 1) + ' failed: ' + $_.Exception.Message)",
        "        if ((-not (Test-Path -LiteralPath $targetExe)) -and (Test-Path -LiteralPath $backupExe)) {",
        "            Move-Item -LiteralPath $backupExe -Destination $targetExe -Force -ErrorAction SilentlyContinue",
        "        }",
        "        Start-Sleep -Milliseconds 500",
        "    }",
        "}",
        "if ($replaced) {",
        "    Write-UpdLog 'replaced ok; launching new exe'",
        "    try {",
        "        Get-ChildItem Env:_PYI_* -ErrorAction SilentlyContinue | Remove-Item -ErrorAction SilentlyContinue",
        "        $env:PYINSTALLER_RESET_ENVIRONMENT = '1'",
        "        $started = Start-Process -FilePath $targetExe -ArgumentList '--desktop' -WorkingDirectory (Split-Path -Parent $targetExe) -WindowStyle Normal -PassThru",
        "        Write-UpdLog ('launched pid=' + $started.Id)",
        "        Start-Sleep -Milliseconds 800",
        "        if ($started -and (-not $started.HasExited -or $started.ExitCode -eq 0)) {",
        "            Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue",
        "            Write-UpdLog 'cleanup backup ok'",
        "        } else {",
        "            Write-UpdLog ('new exe exited early code=' + $started.ExitCode + '; keeping backup')",
        "        }",
        "    } catch {",
        "        Write-UpdLog ('launch failed: ' + $_.Exception.Message + '; keeping backup')",
        "    }",
        "} else {",
        "    Write-UpdLog 'replace failed'",
        "}",
        "Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue",
    ]) + "\n"


def install_downloaded_update():
    if not can_self_install():
        return {"ok": False, "error": "Автоустановка доступна только в собранной .exe версии для Windows"}, 400

    cfg = read_config()
    with _lock:
        if _state["state"] == "installing":
            return _get_status_unlocked(cfg), 200
        new_exe = _state["downloaded_path"]
        if _state["state"] != "ready" or not new_exe or not os.path.isfile(new_exe):
            return {"ok": False, "error": "Сначала скачайте обновление"}, 400
        _state["state"] = "installing"
        _state["error"] = ""

    try:
        updates_dir = os.path.join(_data_dir(), "updates")
        os.makedirs(updates_dir, exist_ok=True)
        script_path = os.path.join(updates_dir, "apply_update.ps1")
        # Ждём родительский PID ТОЛЬКО в PyInstaller onefile (_MEI*),
        # иначе в onedir или при запуске из shell/Explorer скрипт ждал бы
        # неубиваемого родителя и отменял обновление через 30 секунд.
        is_onefile_bootloader = _is_onefile_bootloader()
        parent_pid = os.getppid() if is_onefile_bootloader else 0
        with open(script_path, "w", encoding="utf-8-sig") as f:
            f.write(_build_apply_script(os.getpid(), new_exe, os.path.abspath(sys.executable), parent_pid=parent_pid))

        # НЕ добавляем DETACHED_PROCESS (0x00000008): вместе с CREATE_NO_WINDOW
        # (или в одиночку) он заставляет Windows PowerShell 5.1 завершаться сразу
        # с кодом 0 без выполнения скрипта обновления.
        flags = 0x00000200 | 0x08000000  # CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW
        ps_exe = os.path.join(
            os.environ.get("SystemRoot", r"C:\Windows"),
            "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
        )
        if not os.path.isfile(ps_exe):
            ps_exe = "powershell.exe"
        # PyInstaller 6.9+ onefile передаёт дочерним процессам _PYI_APPLICATION_HOME_DIR;
        # очищаем _PYI_* и выставляем PYINSTALLER_RESET_ENVIRONMENT=1, чтобы
        # перезапущенный EXE не пытался грузиться из удалённой старой _MEI*.
        clean_env = {
            k: v for k, v in os.environ.items()
            if not k.startswith("_PYI_") and k not in ("TCL_LIBRARY", "TK_LIBRARY")
        }
        clean_env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
        target_dir = os.path.dirname(os.path.abspath(sys.executable))
        subprocess.Popen(
            [ps_exe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script_path],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            cwd=target_dir if os.path.isdir(target_dir) else None,
            close_fds=True,
            creationflags=flags,
            env=clean_env,
        )
    except Exception as e:
        err_msg = f"Не удалось запустить установщик: {e}"
        with _lock:
            _state["state"] = "error"
            _state["error"] = err_msg
        return {"ok": False, "error": err_msg}, 500

    cb = _exit_callback
    if callable(cb):
        timer = threading.Timer(0.4, cb)
        timer.daemon = True
        timer.start()
    return get_status(), 200


def _bg_loop():
    if _bg_stop.wait(INITIAL_CHECK_DELAY_SEC):
        return
    while not _bg_stop.is_set():
        cfg = read_config()
        if cfg["auto_check"] and cfg["repo"]:
            check_for_update(force=True)
        if _bg_stop.wait(CHECK_INTERVAL_SEC):
            return


def start_background_checker():
    global _bg_thread
    if _bg_thread is not None and _bg_thread.is_alive():
        return
    _bg_stop.clear()
    _bg_thread = threading.Thread(target=_bg_loop, name="ezh-updater", daemon=True)
    _bg_thread.start()


def stop_background_checker():
    _bg_stop.set()
    t = _bg_thread
    if t is not None and t.is_alive() and threading.current_thread() is not t:
        t.join(timeout=1.5)
