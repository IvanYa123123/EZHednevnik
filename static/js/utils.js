// Утилиты: экранирование, работа с датами/временем, склонения, определение корпуса.

function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escapeAttr(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeJsString(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n');
}

function getLocalDateStr(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function fixTime(str, pairNum) {
    if (!str) return '';
    // Точечная коррекция старых данных СевГУ. Применяется только при
    // известном номере пары — пользовательские пары/события не трогаем.
    const n = Number(pairNum);
    if (n === 3) return str.replace('13:50', '14:00');
    if (n === 4) return str.replace('15:20', '15:30');
    return str;
}

function applyTimeFix(scheduleArray) {
    if (!scheduleArray) return [];
    scheduleArray.forEach(item => {
        if (item.time_range) item.time_range = fixTime(item.time_range, item.n);
    });
    return scheduleArray;
}

function isScheduleDifferent(newSched, oldSched) {
    if (!newSched || !oldSched) return true;
    if (newSched.length !== oldSched.length) return true;
    // Время, аудитория и преподаватель тоже входят в состояние пары:
    // без них изменение аудитории/времени не замечалось и календарь
    // оставался со старыми данными.
    const getHash = (arr) => arr.map(x =>
        `${x.date}_${x.n}_${x.lesson}_${x.type_name}_${x.time_range || ''}_${x.location || ''}_${x.teacher || ''}`
    ).sort().join('|');
    return getHash(newSched) !== getHash(oldSched);
}

// ============================================================
//  КОРПУС ПО РИМСКОЙ ЦИФРЕ
// ------------------------------------------------------------
//  Раньше цифра искалась только в НАЧАЛЕ строки аудитории, поэтому
//  «Ауд. I-416» (так пишут кастомные пары и часть ICS) давал
//  unknown, и сравнение «разных корпусов» у друзей врало.
// ============================================================

const _CAMPUS_BY_ROMAN = {
    VII: 'galosha', VIII: 'galosha', IX: 'galosha',
    V: 'gogol', VI: 'gogol',
    I: 'univer', II: 'univer', III: 'univer', IV: 'univer'
};

const _ROMAN_LOCATION_RE = /(?:^|[^A-ZА-ЯЁ])(VIII|VII|IX|VI|IV|V|III|II|I)(?=[^A-ZА-ЯЁ0-9]|$)/;

function _romanFromLocation(text) {
    if (!text || typeof text !== 'string') return null;
    const m = text.toUpperCase().match(_ROMAN_LOCATION_RE);
    return m ? m[1] : null;
}

function _romanFromLesson(text) {
    if (!text || typeof text !== 'string') return null;
    const up = text.toUpperCase();

    // В названии предмета корпус упоминается только явно:
    // «Ауд. I-416» или «корпус V».
    const labelled = up.match(
        /(?:АУД|КАБ|КОРП|КОРПУС|АУДИТОРИЯ)[.\s]*[:\-]?\s*(VIII|VII|IX|VI|IV|V|III|II|I)(?=[^A-ZА-ЯЁ0-9]|$)/
    );
    if (labelled) return labelled[1];

    // ...или как «I-416» — цифра сразу после номера корпуса.
    const plain = up.match(/(?:^|[^A-ZА-ЯЁ])(VIII|VII|IX|VI|IV|V|III|II|I)\s*[-–]\s*\d/);
    return plain ? plain[1] : null;
}

function getCampus(item) {
    if (!item) return 'unknown';
    const roman = _romanFromLocation(item.location) || _romanFromLesson(item.lesson);
    return (roman && _CAMPUS_BY_ROMAN[roman]) || 'unknown';
}

function highlightMatch(text, query) {
    if (!query) return escapeHtml(text);
    let lower = text.toLowerCase();
    let q = query.toLowerCase();
    let idx = lower.indexOf(q);
    if (idx === -1) return escapeHtml(text);
    return escapeHtml(text.slice(0, idx)) + '<b>' + escapeHtml(text.slice(idx, idx + q.length)) + '</b>' + escapeHtml(text.slice(idx + q.length));
}

function parseTimeRangeToMins(tr) {
    if (typeof tr !== 'string' || !tr) return [0, 0];
    let parts = tr.split('-');
    if (parts.length < 2) return [0, 0];
    let s = parts[0].trim().split(':');
    let e = parts[1].trim().split(':');
    return [parseInt(s[0]||0)*60 + parseInt(s[1]||0), parseInt(e[0]||0)*60 + parseInt(e[1]||0)];
}

function isTimeOverlap(tr1, tr2) {
    let [s1, e1] = parseTimeRangeToMins(tr1);
    let [s2, e2] = parseTimeRangeToMins(tr2);
    return Math.max(s1, s2) < Math.min(e1, e2);
}

function getDisplaySubjectKey(subjKey) {
    if (cachedSubjectSettings && cachedSubjectSettings[subjKey] && cachedSubjectSettings[subjKey].custom_name) {
        return cachedSubjectSettings[subjKey].custom_name;
    }
    return subjKey;
}

function truncateSubjectWords(name, maxWords = 4) {
    const raw = String(name == null ? '' : name).trim();
    if (!raw) return '';
    // Сохраняем суффикс типа занятия в скобках в конце, например « (ЛЗ)» или « (ПЗ)»
    const suffixMatch = raw.match(/(\s+\([^()]+\))$/);
    const suffix = suffixMatch ? suffixMatch[1] : '';
    const base = suffix ? raw.slice(0, -suffix.length).trim() : raw;
    const words = base.split(/\s+/).filter(Boolean);
    if (words.length <= maxWords) return raw;
    return `${words.slice(0, maxWords).join(' ')}...${suffix}`;
}

function plural(n, one, few, many) {
    let mod10 = n % 10;
    let mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
}

function formatDateRu(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return '';
    let [y, m, d] = dateStr.split('-').map(Number);
    if (!m || !d) return dateStr;
    let months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
                  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
    return `${d} ${months[m - 1] || ''}`.trim();
}

// ============================================================
//  ДЛИТЕЛЬНОСТЬ С ТОЧНОСТЬЮ (для статус-строки)
// ============================================================
function formatDurationMs(ms, precision = 'min') {
    if (!isFinite(ms) || ms < 0) return "0 секунд";

    const MS_SEC = 1000;
    const MS_MIN = 60 * MS_SEC;
    const MS_HOUR = 60 * MS_MIN;
    const MS_DAY = 24 * MS_HOUR;

    if (ms >= MS_DAY) {
        let days = Math.floor(ms / MS_DAY);
        let hours = Math.floor((ms % MS_DAY) / MS_HOUR);
        let dayStr = `${days} ${plural(days, 'день', 'дня', 'дней')}`;
        if (hours === 0) return dayStr;
        return `${dayStr} ${hours} ${plural(hours, 'час', 'часа', 'часов')}`;
    }

    let hours = Math.floor(ms / MS_HOUR);
    let mins  = Math.floor((ms % MS_HOUR) / MS_MIN);
    let secs  = Math.floor((ms % MS_MIN) / MS_SEC);
    let cs    = Math.floor((ms % MS_SEC) / 10);

    if (ms < MS_MIN) {
        if (precision === 'min') return "меньше минуты";
        if (precision === 'sec') return `${secs} ${plural(secs, 'секунду', 'секунды', 'секунд')}`;
        let csStr = String(cs).padStart(2, '0');
        return `${secs}.${csStr} ${plural(secs, 'секунды', 'секунд', 'секунд')}`;
    }

    let parts = [];

    if (hours > 0) {
        parts.push(`${hours} ${plural(hours, 'час', 'часа', 'часов')}`);
        parts.push(`${mins} ${plural(mins, 'минуту', 'минуты', 'минут')}`);
    } else {
        parts.push(`${mins} ${plural(mins, 'минуту', 'минуты', 'минут')}`);
    }

    if (precision === 'sec' || precision === 'cs') {
        if (precision === 'sec') {
            if (secs > 0 || hours > 0 || mins > 0) {
                parts.push(`${secs} ${plural(secs, 'секунду', 'секунды', 'секунд')}`);
            }
        } else {
            let csStr = String(cs).padStart(2, '0');
            parts.push(`${secs}.${csStr} ${plural(secs, 'секунды', 'секунд', 'секунд')}`);
        }
    }

    return parts.join(' ');
}

// ============================================================
//  ТЕМЫ
// ------------------------------------------------------------
//  getComputedStyle().getPropertyValue() заставляет браузер
//  пересчитывать стили. renderCharts вызывает её ~10 раз за
//  отрисовку, а отрисовок за сессию много. Значения переменных
//  меняются только вместе с темой, поэтому кэшируем их и
//  сбрасываем кэш в applyTheme()/applyCustomTheme().
// ============================================================

let _themeColorCache = new Map();

function getThemeColor(varName, fallback = '#000000') {
    if (_themeColorCache.has(varName)) return _themeColorCache.get(varName);
    let value = fallback;
    try {
        const v = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
        if (v) value = v;
    } catch (e) { /* fallback */ }
    _themeColorCache.set(varName, value);
    return value;
}

function resetThemeColorCache() {
    _themeColorCache = new Map();
}

// ============================================================
//  УВЕДОМЛЕНИЯ — форматирование интервала оповещения
// ============================================================
// Принимает число + единицу ('min' | 'hour' | 'day' | 'week') и
// возвращает «15 минут», «2 часа», «1 день», «3 недели» и т.п.
function formatAdvanceText(value, unit) {
    const n = parseInt(value, 10) || 0;
    const forms = {
        min:  ['минуту', 'минуты', 'минут'],
        hour: ['час',    'часа',   'часов'],
        day:  ['день',   'дня',    'дней'],
        week: ['неделю', 'недели', 'недель'],
    };
    const f = forms[unit] || forms.min;
    return `${n} ${plural(n, f[0], f[1], f[2])}`;
}

// Границы текущего учебного семестра (осень: 1 сентября — 31 января, весна: 1 февраля — 30 июня).
function getCurrentSemesterBounds(now) {
    const d = now || new Date();
    const year = d.getFullYear();
    const month = d.getMonth(); // 0 = январь
    if (month >= 7 || month === 0) {
        const startYear = month >= 7 ? year : year - 1;
        return { start: `${startYear}-09-01`, end: `${startYear + 1}-01-31` };
    }
    return { start: `${year}-02-01`, end: `${year}-06-30` };
}

function isInCurrentSemester(dateStr, now) {
    if (!dateStr || typeof dateStr !== 'string') return false;
    const bounds = getCurrentSemesterBounds(now);
    return dateStr >= bounds.start && dateStr <= bounds.end;
}

// Нормализация ФИО преподавателя и сравнение «Иванов И.И.» ↔ «Иванов Иван Иванович».
function normalizeTeacherName(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[.,]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function isSameTeacherName(nameA, nameB) {
    const a = normalizeTeacherName(nameA).split(' ').filter(Boolean);
    const b = normalizeTeacherName(nameB).split(' ').filter(Boolean);
    if (!a.length || !b.length || a[0] !== b[0]) return false;
    const prefixOf = (short, long) => short.length <= long.length
        && short.every((part, i) => long[i].startsWith(part));
    return prefixOf(a, b) || prefixOf(b, a);
}

// Парсит «08:30 - 10:00» / «08:30–10:00» в { start, end } (минуты от 00:00) или null.
function parseTimeRangeMinutesObj(timeRange) {
    const parts = String(timeRange || '').trim().split(/\s*[-–—]\s*/);
    if (parts.length !== 2) return null;
    const ms = parts[0].trim().match(/^(\d{1,2}):(\d{2})$/);
    const me = parts[1].trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!ms || !me) return null;
    const start = Number(ms[1]) * 60 + Number(ms[2]);
    const end = Number(me[1]) * 60 + Number(me[2]);
    if (end <= start) return null;
    return { start, end };
}

// Индексирует массив расписания по дате (O(N)) для быстрого доступа по дням.
function buildScheduleByDateMap(schedule) {
    const map = new Map();
    if (!Array.isArray(schedule)) return map;
    for (let i = 0; i < schedule.length; i++) {
        const it = schedule[i];
        if (!it || !it.date) continue;
        let bucket = map.get(it.date);
        if (!bucket) {
            bucket = [];
            map.set(it.date, bucket);
        }
        bucket.push(it);
    }
    return map;
}

// Миллисекунды для пары (число, единица).
function advanceToMs(value, unit) {
    const n = parseInt(value, 10) || 0;
    switch (unit) {
        case 'hour': return n * 60 * 60 * 1000;
        case 'day':  return n * 24 * 60 * 60 * 1000;
        case 'week': return n * 7 * 24 * 60 * 60 * 1000;
        case 'min':
        default:     return n * 60 * 1000;
    }
}