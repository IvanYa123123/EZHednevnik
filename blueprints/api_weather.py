"""Погода с rp5.ru (HTML-таблица прогноза на 7 суток).

По умолчанию — Севастополь. Пользователь может выбрать другой город:
готовый список в интерфейсе или ссылка на страницу города с rp5.ru.
"""
import atexit
import hashlib
import json
import os
import re
import threading
import time
from datetime import date, timedelta
from urllib.parse import unquote, urlsplit, urlunsplit

import requests
from flask import Blueprint, jsonify, request

from . import runtime
from .common import atomic_write_json
from .extensions import limiter

bp = Blueprint('weather', __name__)

DEFAULT_CITY = "Севастополь"
WEATHER_URL = "https://rp5.ru/Погода_в_Севастополе,_Севастополь"
CACHE_DIR = os.path.join(runtime.DATA_DIR, "weather")
CACHE_FILE = os.path.join(runtime.DATA_DIR, "weather_cache.json")  # старый кэш Севастополя
CACHE_TTL = 30 * 60  # 30 минут
MAX_CITY_NAME = 80

_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Ezh/3.7",
    "Accept-Language": "ru-RU,ru;q=0.9",
}

_WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"]

_PRECIP_CLASSES = ("rain-snow", "snow", "hf-rain", "rain", "drizzle")


def _city_url(raw):
    """Разрешает только страницы rp5.ru — без SSRF на произвольные хосты/порты."""
    raw = (raw or "").strip()
    if not raw:
        return WEATHER_URL
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https"):
        raise ValueError("city_url must be http(s)")
    host = (parts.hostname or "").lower()
    if host not in ("rp5.ru", "www.rp5.ru"):
        raise ValueError("city_url must point to rp5.ru")
    if parts.port is not None or parts.username or parts.password:
        raise ValueError("city_url must not include port or credentials")
    if not parts.path or parts.path == "/":
        raise ValueError("city_url has no city path")
    return urlunsplit((parts.scheme, host, parts.path, parts.query, ""))


def _city_name_from_url(url):
    path = unquote(urlsplit(url).path)
    tail = path.rsplit("/", 1)[-1]
    if "," in tail:
        tail = tail.rsplit(",", 1)[-1]
    tail = tail.replace("Погода_в_", "").replace("_", " ").strip()
    return tail[:MAX_CITY_NAME] or DEFAULT_CITY


def _cache_path(url):
    data_dir = runtime.GLOBAL_DATA_DIR or runtime.DATA_DIR or os.path.dirname(CACHE_FILE) or "."
    if url == WEATHER_URL:
        return os.path.join(data_dir, "weather_cache.json")
    digest = hashlib.sha1(url.encode("utf-8")).hexdigest()[:12]
    return os.path.join(data_dir, "weather", f"weather_{digest}.json")


def _text(el):
    return " ".join("".join(el.itertext()).split())


def _int(value):
    if value is None:
        return None
    s = str(value).replace("\u2212", "-").replace("+", "").strip()
    m = re.search(r"-?\d+", s)
    return int(m.group(0)) if m else None


def _tooltip(el):
    for node in [el] + el.xpath(".//*[@onmouseover]"):
        raw = node.get("onmouseover") or ""
        m = re.search(r"tooltip\(this,\s*'([^']*)'", raw)
        if m:
            return m.group(1)
        title = node.get("title")
        if title:
            return title
    return el.get("title") or ""


def _clean_condition(text):
    text = re.sub(r"<[^>]+>", "", text or "")
    text = text.replace("Cлаб", "Слаб").strip()
    text = re.split(r"\s*\(", text, maxsplit=1)[0].strip()
    return text


def _icon_for(condition, cloud_text):
    c = (condition or "").lower()
    if "гроза" in c:
        return "⛈️"
    if "снег" in c and "дожд" in c:
        return "🌨️"
    if "снег" in c:
        return "❄️"
    if "дожд" in c or "морос" in c:
        return "🌧️" if "слаб" not in c else "🌦️"
    t = (cloud_text or "").lower()
    if "ясно" in t:
        return "☀️"
    if "малооблач" in t or "небольшая" in t:
        return "🌤️"
    if "проясн" in t or "переменн" in t:
        return "⛅"
    if "пасмур" in t or "значительн" in t or "облач" in t:
        return "☁️"
    return "🌡️"


def _cloud_rank(text):
    t = (text or "").lower()
    if "пасмур" in t:
        return 5
    if "значительн" in t:
        return 4
    if "облачно с проясн" in t:
        return 3
    if "переменн" in t:
        return 3
    if "небольш" in t or "малооблач" in t:
        return 2
    if "ясно" in t:
        return 1
    return 0


_weather_local = threading.local()
_weather_sessions_lock = threading.Lock()
_weather_sessions = []


def _close_weather_sessions():
    with _weather_sessions_lock:
        conns = list(_weather_sessions)
        _weather_sessions.clear()
    for s in conns:
        try:
            s.close()
        except Exception:
            pass


atexit.register(_close_weather_sessions)


def _weather_session():
    s = getattr(_weather_local, "session", None)
    if s is None:
        s = requests.Session()
        s.headers.update(_HEADERS)
        _weather_local.session = s
        with _weather_sessions_lock:
            _weather_sessions.append(s)
    return s


def _fetch_html(url):
    # rp5.ru отдаёт цепочку сертификатов, которой нет в certifi: с проверкой
    # TLS запрос висит до таймаута. Данные публичные и read-only, поэтому
    # проверяем хост вручную на каждом редиректе (без SSRF на внешние хосты).
    from urllib.parse import urljoin
    session = _weather_session()
    current = url
    for _ in range(6):
        parts = urlsplit(current)
        if parts.scheme not in ("http", "https") or (parts.hostname or "").lower() not in ("rp5.ru", "www.rp5.ru") or parts.port is not None:
            raise ValueError("weather redirect to unexpected host")
        resp = session.get(current, timeout=20, verify=False, allow_redirects=False)
        if resp.status_code in (301, 302, 303, 307, 308):
            loc = resp.headers.get("Location")
            resp.close()
            if not loc:
                raise ValueError("weather redirect without Location")
            current = urljoin(current, loc)
            continue
        resp.raise_for_status()
        resp.encoding = "utf-8"
        return resp.text
    raise ValueError("weather too many redirects")


def _parse_page(text):
    from lxml import html as lxml_html
    doc = lxml_html.fromstring(text)
    table = doc.get_element_by_id("forecastTable")
    rows = table.xpath("./tr|./tbody/tr")
    if len(rows) < 8:
        raise ValueError("rp5: неожиданная структура таблицы")

    # Строка дат: каждый td — день, colspan — число слотов этого дня.
    labels = []
    for td in rows[0].xpath("./td"):
        label = _text(td)
        try:
            span = max(1, int(td.get("colspan") or 1))
        except (TypeError, ValueError):
            span = 1
        labels.extend([label] * span)

    today = date.today()
    label_date = {}
    day_index = 0
    # Пропускаем labels[0] только если td[0] — текстовый заголовок строки, а не дата («Сегодня»).
    start_idx = 0
    if len(labels) > 1 and labels[0] != labels[1]:
        first_low = labels[0].lower()
        second_low = labels[1].lower()
        if "сегодня" not in first_low and ("сегодня" in second_low or not any(ch.isdigit() for ch in labels[0])):
            start_idx = 1
    for label in labels[start_idx:]:
        if not label or label in label_date:
            continue
        label_date[label] = today + timedelta(days=day_index)
        day_index += 1

    # Динамически определяем строки таблицы по заголовку td[0]:
    # rp5.ru может вставлять строку «Туман, %» перед температурой.
    row_cells = [r.xpath("./td") for r in rows]
    row_map = {"cloud": 2, "precip": 3, "temp": 4, "feels": 5, "press": 6, "wind": 7}
    for idx, cells in enumerate(row_cells):
        if idx < 2 or not cells:
            continue
        hdr = _text(cells[0]).lower()
        if not hdr:
            continue
        if "облачн" in hdr:
            row_map["cloud"] = idx
        elif "осадк" in hdr or "явлен" in hdr:
            row_map["precip"] = idx
        elif "ощущ" in hdr:
            row_map["feels"] = idx
        elif "темпер" in hdr:
            row_map["temp"] = idx
        elif "давлен" in hdr:
            row_map["press"] = idx
        elif "ветер" in hdr and "порыв" not in hdr:
            row_map["wind"] = idx

    times = [_text(td) for td in row_cells[1][1:]] if len(row_cells) > 1 else []
    days = {}
    for offset, tm in enumerate(times, start=1):
        if not re.fullmatch(r"\d{1,2}:\d{2}|\d{1,2}", tm):
            continue
        label = labels[offset] if offset < len(labels) else ""
        slot_date = label_date.get(label, today)

        def cell(row_index):
            if row_index >= len(row_cells):
                return None
            cells = row_cells[row_index]
            return cells[offset] if offset < len(cells) else None

        temp_cell = cell(row_map["temp"])
        if temp_cell is None:
            continue
        temp_el = temp_cell.xpath('.//div[contains(@class,"t_0")]')
        temp = _int(_text(temp_el[0])) if temp_el else None
        if temp is None:
            continue

        feels_cell = cell(row_map["feels"])
        feels_el = feels_cell.xpath('.//div[contains(@class,"t_0")]') if feels_cell is not None else []
        feels = _int(_text(feels_el[0])) if feels_el else temp

        cloud_cell = cell(row_map["cloud"])
        cloud_text = ""
        cloud_rank = 0
        if cloud_cell is not None:
            cloud_text = _clean_condition(_tooltip(cloud_cell))
            cloud_rank = _cloud_rank(cloud_text)
            if cloud_rank == 0:
                # fallback: класс cn7/cd7 — чем больше цифра, тем пасмурнее
                for d in cloud_cell.xpath(".//div"):
                    cls = d.get("class") or ""
                    m = re.fullmatch(r"c[dn](\d+)", cls)
                    if m:
                        cloud_rank = int(m.group(1))
                        break

        prec_cell = cell(row_map["precip"])
        prec_text = ""
        prec_rank = 0
        if prec_cell is not None:
            prec_text = _clean_condition(_tooltip(prec_cell))
            classes = " ".join(
                d.get("class") or "" for d in prec_cell.xpath(".//div")
            ).lower()
            for idx, token in enumerate(_PRECIP_CLASSES):
                if token in classes:
                    prec_rank = len(_PRECIP_CLASSES) - idx
                    break

        wind = None
        wind_cell = cell(row_map["wind"])
        if wind_cell is not None:
            wind_el = wind_cell.xpath('.//div[contains(@class,"wv_0")]')
            wind = _int(_text(wind_el[0])) if wind_el else None

        press = None
        press_cell = cell(row_map["press"])
        if press_cell is not None:
            press = _int(_text(press_cell))

        day = days.setdefault(slot_date.isoformat(), {
            "date": slot_date.isoformat(),
            "weekday": _WEEKDAYS[slot_date.weekday()],
            "temps": [],
            "feels": [],
            "conds": [],
            "winds": [],
            "press": [],
        })
        day["temps"].append(temp)
        day["feels"].append(feels if feels is not None else temp)
        if wind is not None:
            day["winds"].append(wind)
        if press is not None:
            day["press"].append(press)
        if prec_rank or cloud_rank:
            day["conds"].append((prec_rank, cloud_rank, prec_text if prec_rank > 0 else "", cloud_text))

    if not days:
        raise ValueError("rp5: прогноз не найден")

    result = []
    for iso, day in days.items():
        best = max(day["conds"], key=lambda c: (c[0], c[1])) if day["conds"] else (0, 0, "", "")
        prec_rank, cloud_rank, prec_text, cloud_text = best
        condition = prec_text or cloud_text or "Без осадков"
        temps = [t for t in day["temps"] if t is not None]
        feels = [t for t in day["feels"] if t is not None]
        result.append({
            "date": iso,
            "weekday": day["weekday"],
            "temp_min": min(temps),
            "temp_max": max(temps),
            "feels_min": min(feels),
            "feels_max": max(feels),
            "condition": condition,
            "icon": _icon_for(condition, cloud_text),
            "wind_max": max(day["winds"]) if day["winds"] else None,
            "pressure": round(sum(day["press"]) / len(day["press"])) if day["press"] else None,
        })

    result.sort(key=lambda d: d["date"])
    return result[:7]


def _read_cache(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            payload = json.load(fh)
        if isinstance(payload, dict) and isinstance(payload.get("days"), list):
            return payload
    except (OSError, ValueError):
        pass
    return None


def _write_cache(path, payload):
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        atomic_write_json(path, payload, ensure_ascii=False)
    except OSError:
        pass


def _trim_expired_days(payload):
    """Обрезает прошедшие дни из кэша прогноза (если просрочены все — оставляет последний)."""
    if not isinstance(payload, dict):
        return payload
    days = payload.get("days")
    if not isinstance(days, list) or not days:
        return payload
    today_iso = date.today().isoformat()
    upcoming = [d for d in days if isinstance(d, dict) and str(d.get("date") or "") >= today_iso]
    trimmed = upcoming if upcoming else [days[-1]]
    if len(trimmed) == len(days):
        return payload
    return {**payload, "days": trimmed}


@bp.route("/api/weather")
@limiter.limit("60 per minute")
def get_weather():
    try:
        url = _city_url(request.args.get("city_url"))
    except ValueError as exc:
        return jsonify({"error": "bad city", "details": str(exc)}), 400
    city = (request.args.get("city_name") or "").strip()[:MAX_CITY_NAME] or _city_name_from_url(url)
    path = _cache_path(url)

    force = request.args.get("force") == "1"
    cached = _read_cache(path)
    try:
        cached_updated = float((cached or {}).get("updated") or 0)
    except (TypeError, ValueError):
        cached_updated = 0.0
    age = time.time() - cached_updated
    today_iso = date.today().isoformat()
    first_date = ""
    if isinstance(cached, dict) and isinstance(cached.get("days"), list) and cached["days"]:
        first_day = cached["days"][0]
        if isinstance(first_day, dict):
            first_date = str(first_day.get("date") or "")
    is_stale = (age >= CACHE_TTL) or (age < 0) or (bool(first_date) and first_date < today_iso)

    if not force and cached:
        return jsonify({**_trim_expired_days(cached), "stale": is_stale})
    if not force:
        # Кэша нет: не держим первый экран на сетевом запросе.
        # Виджет сразу попросит force=1 и покажет загрузку.
        return jsonify({"city": city, "url": url, "updated": 0,
                        "days": [], "stale": True, "empty": True})

    try:
        days = _parse_page(_fetch_html(url))
        payload = {
            "city": city,
            "source": "rp5.ru",
            "url": url,
            "updated": int(time.time()),
            "days": days,
        }
        _write_cache(path, payload)
        return jsonify({**payload, "stale": False})
    except Exception as exc:  # noqa: BLE001 - сеть/парсинг, отдаём кэш
        if cached:
            return jsonify({**_trim_expired_days(cached), "stale": True})
        return jsonify({"error": "weather unavailable", "details": str(exc)[:200]}), 502
