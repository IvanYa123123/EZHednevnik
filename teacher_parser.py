"""
Парсеры для расписания преподавателей СевГУ.

Два формата:
  • HTML со страницы /teachers — список преподавателей
  • ICS со страницы /calendar/teacher/<slug> — расписание преподавателя

Если BeautifulSoup доступен — используем его. Если нет — резервный
regex-парсер. Это защищает от ситуации, когда зависимость забыли
установить или PyInstaller её не подхватил.
"""
import re
from html import unescape
from datetime import datetime

BeautifulSoup = None
_HAS_BS4 = None


def _get_bs4():
    """Ленивый импорт BeautifulSoup: не нагружает память при старте приложения."""
    global BeautifulSoup, _HAS_BS4
    if _HAS_BS4 is False:
        return None
    if BeautifulSoup is not None:
        return BeautifulSoup
    try:
        from bs4 import BeautifulSoup as _BS4
        BeautifulSoup = _BS4
        _HAS_BS4 = True
    except ImportError:
        BeautifulSoup = None
        _HAS_BS4 = False
    return BeautifulSoup


def _make_soup(html: str):
    bs4_cls = _get_bs4()
    if bs4_cls is None:
        return None
    for parser in ('lxml', 'html.parser'):
        try:
            return bs4_cls(html, parser)
        except Exception:
            continue
    return None

# ==================================================================
#  СПИСОК ПРЕПОДАВАТЕЛЕЙ (/teachers)
# ==================================================================

_SLUG_RE = re.compile(r'^/teachers/([a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)/?$')
_WS_RE = re.compile(r'\s+')

def parse_teachers_list(html: str) -> list:
    """Парсит HTML страницы /teachers.

    Возвращает список словарей:
      [{'name': 'Абаев Евгений Александрович',
        'slug': 'abaev-evgenij-aleksandrovich'}, ...]

    Преподаватели без опубликованного расписания в список НЕ попадают —
    на странице /teachers у них просто нет ссылки на /teachers/<slug>.
    """
    if not html:
        return []

    if _HAS_BS4:
        parsed = _parse_teachers_bs4(html)
        if parsed is not None:
            return parsed
    return _parse_teachers_regex(html)

def _parse_teachers_bs4(html: str):
    soup = _make_soup(html)
    if soup is None:
        return None
    result = []
    seen = set()

    for a in soup.find_all('a', href=True):
        href = a['href']
        m = _SLUG_RE.match(href)
        if not m:
            continue
        slug = m.group(1)
        if slug in seen:
            continue

        # Имя обычно в родительском li/div, не в самой ссылке.
        # Ссылка на странице выглядит как "Открыть расписание" или похоже.
        name = ''
        parent = a.find_parent(['li', 'div', 'tr', 'article'])
        if parent:
            # Сначала пытаемся взять текст из span/div/td/h3/h4 — до ссылки
            for tag in parent.find_all(['span', 'div', 'td', 'h3', 'h4', 'p'], limit=8):
                # Пропускаем теги, которые содержат ссылки
                if tag.find('a', href=True):
                    continue
                txt = tag.get_text(' ', strip=True)
                if txt and len(txt) > 4 and not _looks_like_button_text(txt):
                    name = txt
                    break
            if not name:
                # Fallback: весь текст родителя без текста внутри <a>
                text_parts = []
                for child in parent.descendants:
                    if getattr(child, 'name', None) == 'a':
                        continue
                    if isinstance(child, str):
                        find_p = getattr(child, 'find_parent', None)
                        if callable(find_p) and find_p('a') is not None:
                            continue
                        text_parts.append(child)
                name = ' '.join(''.join(text_parts).split())

        name = _WS_RE.sub(' ', name).strip()
        if not name or len(name) < 3:
            continue
        if _looks_like_button_text(name):
            continue

        seen.add(slug)
        result.append({'name': name, 'slug': slug})

    return result

def _looks_like_button_text(text: str) -> bool:
    low = text.lower().strip(' :.-—')
    return low in ('открыть расписание', 'открыть', 'расписание', 'показать')

def _parse_teachers_regex(html: str) -> list:
    """Резервный парсер без bs4 — по регуляркам."""
    result = []
    seen = set()

    for m in re.finditer(r'href=["\'](/teachers/([a-z0-9][a-z0-9\-]*[a-z0-9])/?)["\']', html):
        slug = m.group(2)
        if slug in seen:
            continue

        # Контекст ограничиваем последним li/tr/div перед ссылкой:
        # иначе имя бралось из соседнего блока (или лейбла фильтра)
        # и в teachers.json тихо попадал не тот преподаватель.
        start = max(0, m.start() - 400)
        block_start = start
        for marker in ('<li', '<tr', '<div', '<article'):
            pos = html.rfind(marker, start, m.start())
            if pos > block_start:
                block_start = pos
        ctx = html[block_start:m.start()]
        text_blocks = re.findall(r'>([^<>]{5,120})<', ctx)
        name = ''
        for tb in reversed(text_blocks):
            cleaned = unescape(tb).strip()
            if cleaned and not _looks_like_button_text(cleaned):
                name = cleaned
                break

        name = _WS_RE.sub(' ', name).strip()
        # ФИО содержит кириллицу; служебные подписи — нет.
        if not re.search(r'[А-Яа-яЁё]', name):
            name = ''
        if name and len(name) >= 5 and len(name.split()) >= 2:
            seen.add(slug)
            result.append({'name': name, 'slug': slug})

    return result

# ==================================================================
#  РАСПИСАНИЕ ПРЕПОДАВАТЕЛЯ (ICS)
# ==================================================================

def parse_ics_schedule(ics_text: str) -> list:
    """Парсит ICS-календарь в наш формат расписания.

    Возвращает список словарей:
      [{'date': '2025-10-13',
        'n': 1,                       # номер пары (1-8), 0 — не определено
        'time_range': '08:30 - 10:00',
        'lesson': 'Математика',
        'type_name': 'Лекция',
        'location': 'Ауд. I-416',
        'groups': ['ПИН/б-24-1-о']}, ...]

    Отсортирован по дате и номеру пары.
    """
    if not ics_text or 'BEGIN:VCALENDAR' not in ics_text:
        return []

    events = _split_events(ics_text)
    result = []
    for ev in events:
        parsed = _parse_event(ev)
        if parsed:
            result.append(parsed)

    result.sort(key=lambda x: (x['date'], x['n']))
    return result

def _split_events(ics_text: str) -> list:
    """Разбивает ICS на отдельные VEVENT-блоки.

    Обрабатывает:
      • \r\n и \n переносы
      • folded lines (продолжения строк, начинающиеся с пробела/таба)
    """
    text = ics_text.replace('\r\n', '\n').replace('\r', '\n')
    text = re.sub(r'\n[ \t]', '', text)
    return re.findall(r'BEGIN:VEVENT(.*?)END:VEVENT', text, re.DOTALL)

def _unfold_field(value: str) -> str:
    """Декодирует экранирование ICS-значений.

    Порядок важен: сначала прячем экранированный обратный слэш,
    иначе «\\\\n» (литерал \\ + n) превратится в перевод строки.
    """
    return (value
            .replace('\\\\', '\x00')
            .replace('\\n', '\n')
            .replace('\\N', '\n')
            .replace('\\,', ',')
            .replace('\\;', ';')
            .replace('\x00', '\\'))

def _get_field_raw(event_block: str, name: str):
    """Возвращает (значение, TZID) для поля VEVENT."""
    m = re.search(rf'^{name}((?:;[^:\n]+)?):(.*)$', event_block, re.MULTILINE)
    if not m:
        return '', ''
    params = m.group(1) or ''
    tzid = ''
    tm = re.search(r';TZID=([^;:]+)', params, re.I)
    if tm:
        tzid = tm.group(1).strip()
    return _unfold_field(m.group(2).strip()), tzid

def _get_field(event_block: str, name: str) -> str:
    """Извлекает значение поля X-NAME из VEVENT (без TZID)."""
    return _get_field_raw(event_block, name)[0]

def _parse_ics_datetime(s: str, tzid: str = ''):
    """Поддерживает форматы:
      20251013T083000
      20251013T083000Z
      20251013
    UTC-время приводится к московскому (СевГУ работает по МСК),
    иначе вечерние пары «уезжали» на предыдущий день.
    """
    s = (s or '').strip()
    if not s:
        return None

    m = re.match(r'^(\d{8})T(\d{6})(Z?)$', s)
    if m:
        try:
            dt = datetime.strptime(m.group(1) + m.group(2), '%Y%m%d%H%M%S')
        except ValueError:
            return None
        is_utc = bool(m.group(3)) or tzid.strip().upper() in ('UTC', 'Z', 'GMT')
        if is_utc:
            from datetime import timedelta
            dt += timedelta(hours=3)
        return dt

    m = re.match(r'^(\d{8})$', s)
    if m:
        try:
            return datetime.strptime(m.group(1), '%Y%m%d')
        except ValueError:
            return None

    return None

_TIME_TO_PAIR = {
    (8, 30): 1,
    (10, 10): 2,
    (11, 50): 3,
    (13, 20): 3,   # старое время 3 пары
    (13, 50): 3,   # старое время 3 пары
    (14, 0): 4,
    (15, 20): 4,   # старое время 4 пары
    (15, 40): 5,
    (17, 20): 6,
    (19, 0): 7,
    (20, 40): 8,
}

def _pair_number(h: int, m: int) -> int:
    return _TIME_TO_PAIR.get((h, m), 0)

_TYPE_PATTERNS = [
    (re.compile(r'\bконсультаци[а-я]*(?:\s+перед\s+экзаменом)?\b', re.I), 'Консультация'),
    (re.compile(r'\b(?:диф(?:ференц\w*\.?)?\s+зач[её]т[а-я]*|зач[её]т[а-я]*\s+дифференц\w*\.?)\b', re.I), 'Диф. зачёт'),
    (re.compile(r'\bлекци[а-я]*\b|\bлек\b', re.I), 'Лекция'),
    (re.compile(r'\bпз\b|\bпрактич[а-я]*\b|\bпрактик[а-я]*\b', re.I), 'ПЗ'),
    (re.compile(r'\bлз\b|\bлаборатор[а-я]*\b|\bлаб\b', re.I), 'ЛЗ'),
    (re.compile(r'\bзач[её]т[а-я]*\b', re.I), 'Зачёт'),
    (re.compile(r'\bэкзамен[а-я]*\b', re.I), 'Экзамен'),
    (re.compile(r'\bсеминар[а-я]*\b', re.I), 'Семинар'),
]

def _parse_event(block: str):
    """Парсит один VEVENT в наш формат."""
    dtstart, start_tz = _get_field_raw(block, 'DTSTART')
    dtend, end_tz = _get_field_raw(block, 'DTEND')
    if not dtstart or not dtend:
        return None

    start_dt = _parse_ics_datetime(dtstart, start_tz)
    end_dt = _parse_ics_datetime(dtend, end_tz)
    if not start_dt or not end_dt:
        return None

    summary = _get_field(block, 'SUMMARY')
    location = _get_field(block, 'LOCATION')
    description = _get_field(block, 'DESCRIPTION')

    lesson, type_name, groups = _parse_summary(summary, description)

    return {
        'date': start_dt.strftime('%Y-%m-%d'),
        'n': _pair_number(start_dt.hour, start_dt.minute),
        'time_range': f'{start_dt.strftime("%H:%M")} - {end_dt.strftime("%H:%M")}',
        'lesson': lesson or summary,
        'type_name': type_name,
        'location': location or '',
        'groups': groups,
    }

def _parse_summary(summary: str, description: str):
    """Из SUMMARY + DESCRIPTION пытается выделить предмет, тип, группы.

    Возможные форматы SUMMARY:
      "Математика"
      "Математика (Лекция)"
      "Лекция. Математика"
      "Математика, ЛЗ"
      "Математика (ЛЗ, ПИН/б-24-1-о)"
    """
    summary = (summary or '').strip()
    description = (description or '').strip()

    lesson = summary
    type_name = ''

    # 1) Тип в скобках: "Математика (Лекция)" или "Математика (ЛЗ, ПИН/б-24-1-о)"
    # Не трогаем скобки вроде "Иностранный язык (английский)".
    m = re.search(r'^(.*?)\s*\(([^)]+)\)\s*$', summary)
    if m:
        inner = m.group(2).strip()
        candidate = inner.split(',')[0].strip()
        for p, canonical in _TYPE_PATTERNS:
            if p.search(candidate):
                lesson = m.group(1).strip()
                type_name = canonical
                break

    # 2) Тип через запятую: "Математика, ЛЗ"
    if not type_name:
        m = re.search(r'^(.*?),\s*([^,]+)$', summary)
        if m:
            candidate = m.group(2).strip()
            for p, canonical in _TYPE_PATTERNS:
                if p.search(candidate):
                    lesson = m.group(1).strip()
                    type_name = canonical
                    break

    # 3) Тип в начале: "Лекция. Математика", "Консультация перед экзаменом: ...", "Зачет дифференцированный: ..."
    if not type_name:
        m = re.match(
            r'^(Консультация(?:\s+перед\s+экзаменом)?|Зач[её]т\s+дифференцированный|Диф\.?\s*зач[её]т|Лекция|ПЗ|ЛЗ|Семинар|Зач[её]т|Экзамен)\.?\s*[:\-—]?\s*(.+)$',
            summary,
            re.I,
        )
        if m:
            raw_t = m.group(1).strip().lower()
            if raw_t.startswith('консультац'):
                type_name = 'Консультация'
            elif 'диф' in raw_t:
                type_name = 'Диф. зачёт'
            elif raw_t.startswith('зач'):
                type_name = 'Зачёт'
            else:
                type_name = m.group(1).strip()
            lesson = m.group(2).strip()

    # 4) Угадываем по паттернам
    if not type_name:
        for pattern, label in _TYPE_PATTERNS:
            if pattern.search(summary):
                type_name = label
                lesson = pattern.sub('', lesson).strip(' ,.;-—')
                break

    groups = _extract_groups(description, summary)
    return lesson, type_name, groups

_GROUP_IN_DESC_RE = re.compile(
    r'(?:групп[аы]?|groups?)\s*[:\-—]?\s*([^\n]+)',
    re.I
)
_GROUP_NAME_RE = re.compile(r'[А-Яа-яЁёA-Za-z0-9]{1,8}/[А-Яа-яЁёA-Za-z]{0,4}-?\d{2}-\d{1,2}(?:-[А-Яа-яЁёA-Za-z0-9\-]+)?')

def _extract_groups(description: str, summary: str) -> list:
    """Ищет упоминания групп в DESCRIPTION и SUMMARY.

    Группы СевГУ имеют вид: "ПИН/б-24-1-о", "ИВТ/б-24-2-о", "АСп/с-25-1-о".
    """
    text = (description or '') + '\n' + (summary or '')

    # 1) Явная метка "Группа: X, Y"
    m = _GROUP_IN_DESC_RE.search(text)
    if m:
        raw = m.group(1).strip()
        parts = re.split(r'[,;]', raw)
        return [p.strip() for p in parts if p.strip()]

    # 2) Просто ищем паттерн группы в тексте
    found = _GROUP_NAME_RE.findall(text)
    # Уникализируем, сохраняя порядок
    seen = set()
    result = []
    for g in found:
        if g not in seen:
            seen.add(g)
            result.append(g)
    return result
