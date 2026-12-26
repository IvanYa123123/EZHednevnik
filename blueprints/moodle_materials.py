"""Сканирование и потоковое скачивание методичек/вложений курса Moodle."""
import os
import random
import re
import threading
import time
from urllib.parse import unquote, urljoin, urlparse

from flask import Blueprint, jsonify, request

import moodle_pro
from .extensions import limiter

materials_bp = Blueprint("moodle_materials", __name__)

MAX_FILE_BYTES = 150 * 1024 * 1024       # 150 МБ на один файл
MAX_TOTAL_BYTES = 1024 * 1024 * 1024     # 1 ГБ на одну загрузку
SCAN_CACHE_TTL_SEC = 300                 # 5 минут
DOWNLOAD_CHUNK_SIZE = 65536
_COURSE_ID_RE = re.compile(r"^\d{1,12}$")
_WIN_INVALID_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_WIN_RESERVED = frozenset({
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
})
_RFC5987_RE = re.compile(r"filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\s]+)")
_FILENAME_RE = re.compile(r'filename\s*=\s*"?([^";]+)"?', re.IGNORECASE)

_scan_lock = threading.Lock()
_scan_cache = {}  # course_id -> (ts, course_name, items)

_dl_lock = threading.Lock()
_dl_thread = None
_dl_cancel = threading.Event()
_dl_state = {
    "state": "idle",   # idle | running | done | cancelled | error
    "course_id": "",
    "course_name": "",
    "target_dir": "",
    "total": 0,
    "processed": 0,
    "downloaded": 0,
    "skipped": 0,
    "failed": 0,
    "bytes_downloaded": 0,
    "current_name": "",
    "errors": [],
    "last_output_dir": "",
    "job_id": 0,
}


def _moodle_host():
    return (urlparse(moodle_pro.MOODLE_URL).hostname or "").lower()


def _is_allowed_moodle_url(url):
    if not url:
        return False
    try:
        p = urlparse(str(url))
    except Exception:
        return False
    if p.scheme != "https":
        return False
    host = (p.hostname or "").lower()
    allowed = _moodle_host()
    return bool(host and allowed and host == allowed)


def _is_auth_redirect(url):
    low = str(url or "").lower()
    return "auth.sevsu.ru" in low or "login/index.php" in low


def sanitize_fs_name(raw, fallback="material", max_len=90):
    """Очищает имя файла или папки для безопасного сохранения на Windows."""
    s = str(raw or "").strip()
    s = _WIN_INVALID_RE.sub("_", s)
    s = re.sub(r"\s+", " ", s).strip(" .")
    if not s:
        s = fallback
    stem, ext = os.path.splitext(s)
    stem = stem.strip(" .") or fallback
    if stem.upper() in _WIN_RESERVED:
        stem = "_" + stem
    if len(ext) > 16 or not re.fullmatch(r"\.[A-Za-z0-9_-]*", ext or ""):
        ext = ""
    max_stem = max(8, max_len - len(ext))
    if len(stem) > max_stem:
        stem = stem[:max_stem].rstrip(" .") or fallback
    return stem + ext


def default_downloads_dir():
    home = os.environ.get("USERPROFILE") or os.path.expanduser("~")
    return os.path.join(home, "Downloads", "Ежедневник СевГУ")


def _extract_filename(resp, fallback_name="material"):
    cd = (resp.headers.get("Content-Disposition") or "") if resp is not None else ""
    m_utf = _RFC5987_RE.search(cd)
    if m_utf:
        return sanitize_fs_name(unquote(m_utf.group(1)), fallback=fallback_name)
    m_plain = _FILENAME_RE.search(cd)
    if m_plain:
        raw_name = m_plain.group(1).strip()
        try:
            # requests хранит заголовки в latin-1; пробуем восстановить UTF-8
            raw_name = raw_name.encode("latin-1").decode("utf-8")
        except (UnicodeEncodeError, UnicodeDecodeError):
            pass
        return sanitize_fs_name(raw_name, fallback=fallback_name)

    final_url = getattr(resp, "url", "") or ""
    path_name = unquote(os.path.basename(urlparse(final_url).path or ""))
    if path_name and path_name.lower() not in ("view.php", "pluginfile.php", "download_folder.php"):
        return sanitize_fs_name(path_name, fallback=fallback_name)
    return sanitize_fs_name(fallback_name, fallback="material")


def _safe_unique_path(base_dir, rel_dir, filename, expected_size=None):
    """Возвращает безопасный абсолютный путь внутри base_dir и флаг skip."""
    base_abs = os.path.abspath(base_dir)
    safe_rel = sanitize_fs_name(rel_dir, fallback="Общее", max_len=64) if rel_dir else ""
    target_dir = os.path.abspath(os.path.join(base_abs, safe_rel)) if safe_rel else base_abs
    if os.path.commonpath([base_abs, target_dir]) != base_abs:
        target_dir = base_abs
    os.makedirs(target_dir, exist_ok=True)

    safe_file = sanitize_fs_name(filename, fallback="material", max_len=96)
    candidate = os.path.abspath(os.path.join(target_dir, safe_file))
    if os.path.commonpath([target_dir, candidate]) != target_dir:
        candidate = os.path.abspath(os.path.join(target_dir, "material"))

    if os.path.isfile(candidate):
        if expected_size and expected_size > 0:
            try:
                if os.path.getsize(candidate) == expected_size:
                    return candidate, True
            except OSError:
                pass
        stem, ext = os.path.splitext(safe_file)
        for idx in range(2, 500):
            alt = os.path.abspath(os.path.join(target_dir, f"{stem} ({idx}){ext}"))
            if not os.path.exists(alt):
                return alt, False
            if expected_size and expected_size > 0:
                try:
                    if os.path.getsize(alt) == expected_size:
                        return alt, True
                except OSError:
                    pass
    return candidate, False


def _clean_link_text(node, fallback=""):
    if node is None:
        return fallback
    # Убираем скрытые подписи Moodle (.accesshide), например " Файл" / " Папка".
    for hidden in node.select(".accesshide"):
        hidden.decompose()
    txt = " ".join(node.get_text(" ", strip=True).split())
    return txt or fallback


def _file_ext(name_or_url):
    path = urlparse(str(name_or_url or "")).path or str(name_or_url or "")
    ext = os.path.splitext(unquote(path))[1].lower().lstrip(".")
    return ext if len(ext) <= 8 and ext.isalnum() else ""


def _parse_pluginfile_links(container, base_url, section_name, kind, source_title, seen_urls, items):
    """Извлекает уникальные ссылки pluginfile.php из переданного узла BS4."""
    if container is None:
        return 0
    found = 0
    for a in container.find_all("a", href=True):
        href = a.get("href") or ""
        if "pluginfile.php" not in href:
            continue
        full = urljoin(base_url, href)
        if not _is_allowed_moodle_url(full):
            continue
        norm_key = full.split("#", 1)[0]
        if norm_key in seen_urls:
            continue
        seen_urls.add(norm_key)
        url_name = unquote(os.path.basename(urlparse(full).path or ""))
        label = _clean_link_text(a, fallback=url_name or source_title or "Файл")
        if url_name and len(url_name) <= 120:
            display_name = url_name
        else:
            display_name = label
        items.append({
            "id": f"m{len(items) + 1}",
            "name": display_name,
            "section": section_name,
            "kind": kind,
            "source_title": source_title,
            "url": full,
            "ext": _file_ext(url_name or display_name),
        })
        found += 1
    return found


def _extract_assign_teacher_scope(soup):
    """Возвращает только блоки описания/вложений задания, исключая ответы студента."""
    main = soup.select_one("#region-main") or soup
    scopes = []
    for sel in ("#intro", ".activity-description", ".assignintro"):
        for node in main.select(sel):
            scopes.append(node)
    if scopes:
        return scopes
    # Fallback: generalbox до блока submissionstatustable
    for box in main.select("div.box.generalbox"):
        cls = " ".join(box.get("class") or []).lower()
        if any(bad in cls for bad in ("submission", "feedback", "comment")):
            continue
        if box.select_one(".submissionstatustable, .fileuploadsubmission"):
            continue
        scopes.append(box)
    return scopes


def _scan_course_html(course_html, course_url, session=None, fetch_subpages=True):
    """Парсит страницу курса (и при необходимости папки/задания) и возвращает список файлов."""
    bs_cls = moodle_pro._get_bs4()
    if bs_cls is None:
        raise RuntimeError("BeautifulSoup не установлен")

    soup = bs_cls(course_html, "html.parser")
    sections = soup.select("li.section.main, div.course-section, li[id^='section-']")
    if not sections:
        sections = [soup.select_one("#region-main") or soup]

    items = []
    seen_urls = set()
    folders_to_scan = []
    assigns_to_scan = []

    for sec in sections:
        sec_title_el = (
            sec.select_one(".sectionname")
            or sec.select_one("h3.sectionname")
            or sec.select_one("h3")
        )
        section_name = sec.get("data-sectionname") or (
            " ".join(sec_title_el.get_text(" ", strip=True).split()) if sec_title_el else ""
        )
        if not section_name:
            section_name = "Общее"
        section_name = section_name[:80]

        for a in sec.find_all("a", href=True):
            href = a.get("href") or ""
            full = urljoin(course_url, href)
            if not _is_allowed_moodle_url(full):
                continue
            norm_key = full.split("#", 1)[0]

            if "/mod/resource/view.php" in href:
                if norm_key in seen_urls:
                    continue
                seen_urls.add(norm_key)
                label = _clean_link_text(a, fallback="Файл")
                items.append({
                    "id": f"m{len(items) + 1}",
                    "name": label,
                    "section": section_name,
                    "kind": "resource",
                    "source_title": label,
                    "url": full,
                    "ext": _file_ext(label),
                })
            elif "/mod/folder/view.php" in href:
                if norm_key in seen_urls:
                    continue
                seen_urls.add(norm_key)
                label = _clean_link_text(a, fallback="Папка")
                folders_to_scan.append((section_name, label, full))
            elif "/mod/assign/view.php" in href:
                if norm_key in seen_urls:
                    continue
                seen_urls.add(norm_key)
                label = _clean_link_text(a, fallback="Задание")
                assigns_to_scan.append((section_name, label, full))
            elif "pluginfile.php" in href:
                if norm_key in seen_urls:
                    continue
                seen_urls.add(norm_key)
                url_name = unquote(os.path.basename(urlparse(full).path or ""))
                label = _clean_link_text(a, fallback=url_name or "Файл")
                display_name = url_name if (url_name and len(url_name) <= 120) else label
                items.append({
                    "id": f"m{len(items) + 1}",
                    "name": display_name,
                    "section": section_name,
                    "kind": "direct",
                    "source_title": section_name,
                    "url": full,
                    "ext": _file_ext(url_name or display_name),
                })

    if fetch_subpages and session is not None:
        for section_name, folder_title, folder_url in folders_to_scan[:25]:
            try:
                fr = session.get(folder_url, timeout=12)
                if _is_auth_redirect(fr.url):
                    continue
                if fr.status_code != 200:
                    continue
                fsoup = bs_cls(fr.text, "html.parser")
                fmain = fsoup.select_one("#region-main") or fsoup
                count_before = len(items)
                _parse_pluginfile_links(fmain, fr.url, section_name, "folder", folder_title, seen_urls, items)
                if len(items) == count_before:
                    # Если прямых ссылок нет, проверяем кнопку/ссылку скачивания архивом папки
                    dl_form = fmain.select_one("form[action*='download_folder.php']")
                    if dl_form:
                        act = urljoin(fr.url, dl_form.get("action") or "")
                        hid = {
                            inp.get("name"): inp.get("value") or ""
                            for inp in dl_form.select("input[name]")
                        }
                        if _is_allowed_moodle_url(act):
                            items.append({
                                "id": f"m{len(items) + 1}",
                                "name": f"{folder_title}.zip",
                                "section": section_name,
                                "kind": "folder",
                                "source_title": folder_title,
                                "url": act,
                                "post_data": hid,
                                "ext": "zip",
                            })
                moodle_pro._random_sleep(0.3, 0.85)
            except Exception as e:
                moodle_pro._log_error(f"materials: folder scan failed ({folder_title})", exc=e)

        for section_name, assign_title, assign_url in assigns_to_scan[:40]:
            try:
                ar = session.get(assign_url, timeout=12)
                if _is_auth_redirect(ar.url) or ar.status_code != 200:
                    continue
                asoup = bs_cls(ar.text, "html.parser")
                scopes = _extract_assign_teacher_scope(asoup)
                for scope in scopes:
                    _parse_pluginfile_links(scope, ar.url, section_name, "assign", assign_title, seen_urls, items)
                moodle_pro._random_sleep(0.3, 0.85)
            except Exception as e:
                moodle_pro._log_error(f"materials: assign scan failed ({assign_title})", exc=e)

    # Переиндексируем id стабильно от m1
    for i, item in enumerate(items, start=1):
        item["id"] = f"m{i}"
    return items


def _ensure_authenticated_session():
    if not os.path.exists(moodle_pro.COOKIES_FILE):
        if not moodle_pro._try_auto_relogin(moodle_pro._current_auth_gen()):
            return None
    if not os.path.exists(moodle_pro.COOKIES_FILE):
        return None
    return moodle_pro._get_session()


def _download_single_item(session, item, course_out_dir, bytes_so_far):
    url = item.get("url") or ""
    if not _is_allowed_moodle_url(url):
        raise RuntimeError("Недопустимый URL материала")

    post_data = item.get("post_data")
    req_ctx = (
        session.post(url, data=post_data, stream=True, allow_redirects=True, timeout=(10, 60))
        if isinstance(post_data, dict)
        else session.get(url, stream=True, allow_redirects=True, timeout=(10, 60))
    )
    with req_ctx as resp:
        if _is_auth_redirect(resp.url):
            raise RuntimeError("Сессия Moodle истекла")
        if not _is_allowed_moodle_url(resp.url):
            raise RuntimeError("Перенаправление на сторонний сайт")
        if resp.status_code != 200:
            raise RuntimeError(f"HTTP {resp.status_code}")

        ctype = (resp.headers.get("Content-Type") or "").lower()
        if "text/html" in ctype and item.get("kind") != "resource":
            raise RuntimeError("Сервер вернул HTML-страницу вместо файла")
        if "text/html" in ctype and item.get("kind") == "resource":
            # Некоторые ресурсы Moodle показывают промежуточную страницу со ссылкой pluginfile.php
            html_chunk = b""
            for chunk in resp.iter_content(chunk_size=16384):
                html_chunk += chunk
                if len(html_chunk) > 512 * 1024:
                    break
            bs_cls = moodle_pro._get_bs4()
            if bs_cls is None:
                raise RuntimeError("Не удалось разобрать страницу файла")
            rsoup = bs_cls(html_chunk.decode("utf-8", errors="replace"), "html.parser")
            nested = None
            for a in rsoup.find_all("a", href=True):
                if "pluginfile.php" in (a.get("href") or ""):
                    cand = urljoin(resp.url, a.get("href"))
                    if _is_allowed_moodle_url(cand):
                        nested = cand
                        break
            if not nested:
                raise RuntimeError("Ссылка на файл не найдена на странице ресурса")
            return _download_single_item(
                session,
                {**item, "url": nested, "kind": "direct", "post_data": None},
                course_out_dir,
                bytes_so_far,
            )

        expected_size = None
        cl = resp.headers.get("Content-Length")
        if cl and cl.isdigit():
            expected_size = int(cl)
            if expected_size > MAX_FILE_BYTES:
                raise RuntimeError("Файл превышает лимит 150 МБ")
            if bytes_so_far + expected_size > MAX_TOTAL_BYTES:
                raise RuntimeError("Превышен лимит 1 ГБ за одну загрузку")

        filename = _extract_filename(resp, fallback_name=item.get("name") or "material")
        dest_path, skip = _safe_unique_path(course_out_dir, item.get("section") or "", filename, expected_size)
        if skip:
            return "skipped", 0, os.path.basename(dest_path)

        tmp_path = dest_path + ".part"
        written = 0
        try:
            with open(tmp_path, "wb") as f:
                for chunk in resp.iter_content(chunk_size=DOWNLOAD_CHUNK_SIZE):
                    if _dl_cancel.is_set():
                        raise RuntimeError("__CANCELLED__")
                    if not chunk:
                        continue
                    written += len(chunk)
                    if written > MAX_FILE_BYTES:
                        raise RuntimeError("Файл превышает лимит 150 МБ")
                    if bytes_so_far + written > MAX_TOTAL_BYTES:
                        raise RuntimeError("Превышен лимит 1 ГБ за одну загрузку")
                    f.write(chunk)
            os.replace(tmp_path, dest_path)
        except BaseException:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
            raise
        return "downloaded", written, os.path.basename(dest_path)


def _download_worker(job_id, target_root, course_name, selected_items):
    session = None
    try:
        session = _ensure_authenticated_session()
        if session is None:
            raise RuntimeError("Сессия Moodle не найдена — войдите в Pro-режим")

        course_folder = sanitize_fs_name(course_name, fallback="Предмет", max_len=70)
        course_out_dir = os.path.abspath(os.path.join(os.path.abspath(target_root), course_folder))
        if os.path.commonpath([os.path.abspath(target_root), course_out_dir]) != os.path.abspath(target_root):
            raise RuntimeError("Недопустимый путь папки назначения")
        os.makedirs(course_out_dir, exist_ok=True)

        with _dl_lock:
            if _dl_state["job_id"] != job_id:
                return
            _dl_state["target_dir"] = course_out_dir
            _dl_state["last_output_dir"] = course_out_dir

        total_bytes = 0
        for item in selected_items:
            if _dl_cancel.is_set():
                break
            with _dl_lock:
                _dl_state["current_name"] = item.get("name") or ""
            try:
                status, written, _fname = _download_single_item(session, item, course_out_dir, total_bytes)
                total_bytes += written
                with _dl_lock:
                    _dl_state["processed"] += 1
                    _dl_state["bytes_downloaded"] = total_bytes
                    if status == "skipped":
                        _dl_state["skipped"] += 1
                    else:
                        _dl_state["downloaded"] += 1
            except Exception as e:
                if str(e) == "__CANCELLED__":
                    break
                with _dl_lock:
                    _dl_state["processed"] += 1
                    _dl_state["failed"] += 1
                    if len(_dl_state["errors"]) < 20:
                        _dl_state["errors"].append(f"{item.get('name', 'Файл')}: {e}")
            if _dl_cancel.wait(random.uniform(0.4, 1.0)):
                break

        with _dl_lock:
            if _dl_state["job_id"] == job_id:
                _dl_state["current_name"] = ""
                _dl_state["state"] = "cancelled" if _dl_cancel.is_set() else "done"
    except Exception as e:
        moodle_pro._log_error("materials: download worker failed", exc=e)
        with _dl_lock:
            if _dl_state["job_id"] == job_id:
                _dl_state["current_name"] = ""
                _dl_state["state"] = "error"
                if len(_dl_state["errors"]) < 20:
                    _dl_state["errors"].append(str(e))
    finally:
        if session is not None:
            try:
                session.close()
            except Exception:
                pass


def _public_dl_state():
    with _dl_lock:
        return dict(_dl_state)


@materials_bp.route("/api/moodle/materials/default_dir", methods=["GET"])
def materials_default_dir():
    return jsonify({"ok": True, "dir": default_downloads_dir()})


@materials_bp.route("/api/moodle/materials/scan", methods=["POST"])
@limiter.limit("20 per minute")
def materials_scan():
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Некорректный запрос"}), 400
    course_id = str(data.get("course_id") or "").strip()
    course_name = str(data.get("course_name") or "Предмет").strip()[:160]
    force = bool(data.get("force", False))
    if not _COURSE_ID_RE.match(course_id):
        return jsonify({"error": "Некорректный ID курса"}), 400

    if not force:
        with _scan_lock:
            cached = _scan_cache.get(course_id)
            if cached and (time.time() - cached[0] < SCAN_CACHE_TTL_SEC):
                _, c_name, c_items = cached
                public_items = [{k: v for k, v in it.items() if k not in ("url", "post_data")} for it in c_items]
                return jsonify({
                    "ok": True,
                    "course_id": course_id,
                    "course_name": c_name,
                    "cached": True,
                    "items": public_items,
                    "default_dir": default_downloads_dir(),
                })

    session = _ensure_authenticated_session()
    if session is None:
        return jsonify({"error": "Нужно войти в Pro-режим"}), 401

    try:
        course_url = f"{moodle_pro.MOODLE_URL}/course/view.php?id={course_id}"
        cr = session.get(course_url, timeout=15)
        if _is_auth_redirect(cr.url):
            session.close()
            if not moodle_pro._try_auto_relogin(moodle_pro._current_auth_gen()):
                return jsonify({"error": "Сессия Moodle истекла — войдите заново"}), 401
            session = moodle_pro._get_session()
            if session is None:
                return jsonify({"error": "Сессия Moodle истекла — войдите заново"}), 401
            cr = session.get(course_url, timeout=15)
            if _is_auth_redirect(cr.url):
                return jsonify({"error": "Сессия Moodle истекла — войдите заново"}), 401

        if cr.status_code != 200:
            return jsonify({"error": f"Не удалось открыть курс (HTTP {cr.status_code})"}), 502

        items = _scan_course_html(cr.text, cr.url, session=session, fetch_subpages=True)
        with _scan_lock:
            _scan_cache[course_id] = (time.time(), course_name, items)
        public_items = [{k: v for k, v in it.items() if k not in ("url", "post_data")} for it in items]
        return jsonify({
            "ok": True,
            "course_id": course_id,
            "course_name": course_name,
            "cached": False,
            "items": public_items,
            "default_dir": default_downloads_dir(),
        })
    except Exception as e:
        moodle_pro._log_error("materials: scan failed", exc=e)
        return jsonify({"error": "Не удалось получить список материалов курса"}), 500
    finally:
        try:
            session.close()
        except Exception:
            pass


@materials_bp.route("/api/moodle/materials/download", methods=["POST"])
@limiter.limit("20 per minute")
def materials_download():
    global _dl_thread
    data = request.get_json(silent=True) or {}
    if not isinstance(data, dict):
        return jsonify({"error": "Некорректный запрос"}), 400

    course_id = str(data.get("course_id") or "").strip()
    target_dir = str(data.get("target_dir") or "").strip() or default_downloads_dir()
    item_ids = data.get("item_ids")
    if not _COURSE_ID_RE.match(course_id):
        return jsonify({"error": "Некорректный ID курса"}), 400
    if not isinstance(item_ids, list) or not item_ids:
        return jsonify({"error": "Выберите хотя бы один файл"}), 400
    if not os.path.isabs(target_dir):
        return jsonify({"error": "Укажите полный путь к папке"}), 400

    with _scan_lock:
        cached = _scan_cache.get(course_id)
    if not cached:
        return jsonify({"error": "Список материалов устарел — нажмите «Пересканировать»"}), 409
    _, course_name, all_items = cached
    wanted = {str(x) for x in item_ids}
    selected = [it for it in all_items if it["id"] in wanted]
    if not selected:
        return jsonify({"error": "Выбранные файлы не найдены"}), 400

    with _dl_lock:
        if _dl_state["state"] == "running" and _dl_thread is not None and _dl_thread.is_alive():
            return jsonify({"error": "Загрузка уже выполняется"}), 409
        _dl_cancel.clear()
        new_job_id = _dl_state["job_id"] + 1
        _dl_state.update({
            "state": "running",
            "course_id": course_id,
            "course_name": course_name,
            "target_dir": target_dir,
            "total": len(selected),
            "processed": 0,
            "downloaded": 0,
            "skipped": 0,
            "failed": 0,
            "bytes_downloaded": 0,
            "current_name": "",
            "errors": [],
            "job_id": new_job_id,
        })

    _dl_thread = threading.Thread(
        target=_download_worker,
        args=(new_job_id, target_dir, course_name, selected),
        name="ezh-moodle-dl",
        daemon=True,
    )
    _dl_thread.start()
    return jsonify({"ok": True, **_public_dl_state()})


@materials_bp.route("/api/moodle/materials/status", methods=["GET"])
def materials_status():
    return jsonify({"ok": True, **_public_dl_state()})


@materials_bp.route("/api/moodle/materials/cancel", methods=["POST"])
def materials_cancel():
    _dl_cancel.set()
    return jsonify({"ok": True, **_public_dl_state()})


@materials_bp.route("/api/moodle/materials/open_folder", methods=["POST"])
def materials_open_folder():
    with _dl_lock:
        out_dir = _dl_state.get("last_output_dir") or ""
    if not out_dir or not os.path.isdir(out_dir):
        return jsonify({"error": "Папка ещё не создана"}), 400
    try:
        if os.name == "nt":
            os.startfile(out_dir)
        else:
            return jsonify({"error": "Открытие папки поддерживается только на Windows"}), 400
        return jsonify({"ok": True, "path": out_dir})
    except OSError as e:
        return jsonify({"error": f"Не удалось открыть папку: {e}"}), 500
