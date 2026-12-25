// Виджет «Занятость аудиторий» для режима преподавателя.
// Использует уже выбранные в разделе «Аудитория» комнаты (savedRooms).

const ROOM_OCCUPANCY_TTL = 10 * 60 * 1000;
const ROOM_OCCUPANCY_PAIR_STARTS = {
    1: '08:30', 2: '10:10', 3: '11:50', 4: '14:00',
    5: '15:40', 6: '17:20', 7: '19:00', 8: '20:40',
};

const roomOccupancyCache = {};
const roomOccupancyLoading = {};
const roomOccupancyErrors = {};

function _roomOccWeek() {
    if (typeof _academicWeekForDate === 'function') {
        return _academicWeekForDate(new Date());
    }
    return 1;
}

function _roomOccNowMins(now) {
    const d = now || new Date();
    return d.getHours() * 60 + d.getMinutes();
}

function _roomOccPairTimes(pair) {
    if (pair && pair.start && pair.end) {
        const [s] = parseTimeRangeToMins(`${pair.start} - ${pair.end}`);
        const [, e] = parseTimeRangeToMins(`${pair.start} - ${pair.end}`);
        if (s != null && e != null) return [s, e];
    }
    return parseTimeRangeToMins(pair && pair.time ? String(pair.time).replace(/[–—]/g, '-') : '');
}

function _roomOccPairNumber(pair, startMins) {
    const n = Number(pair && pair.n);
    if (n >= 1 && n <= 8) return n;
    for (let i = 1; i <= 8; i++) {
        const [mins] = parseTimeRangeToMins(`${ROOM_OCCUPANCY_PAIR_STARTS[i]} - ${ROOM_OCCUPANCY_PAIR_STARTS[i]}`);
        if (mins === startMins) return i;
    }
    return 0;
}

function _roomOccTeacherNames(raw) {
    return String(raw || '')
        .split(',')
        .map(part => part.trim().replace(/\s+/g, ' '))
        .filter(Boolean);
}

function _roomOccNormTeacher(raw) {
    if (typeof normalizeTeacherName === 'function') return normalizeTeacherName(raw);
    return String(raw || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[.,]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function _roomOccSameTeacher(roomTeacher, myTeacher) {
    if (typeof isSameTeacherName === 'function') return isSameTeacherName(roomTeacher, myTeacher);
    const a = _roomOccNormTeacher(roomTeacher).split(' ').filter(Boolean);
    const b = _roomOccNormTeacher(myTeacher).split(' ').filter(Boolean);
    if (!a.length || !b.length || a[0] !== b[0]) return false;
    // «Иванов И.И.» разворачивается в ['иванов', 'и', 'и'] и должен совпадать
    // с «Иванов Иван Иванович» — сравниваем части по префиксу.
    const prefixOf = (short, long) => short.length <= long.length
        && short.every((part, i) => long[i].startsWith(part));
    return prefixOf(a, b) || prefixOf(b, a);
}

function _roomOccTeacherInfo(raw) {
    const names = _roomOccTeacherNames(raw);
    const me = (typeof getEzhTeacher === 'function') ? (getEzhTeacher().name || '') : '';
    const own = !!me && names.some(name => _roomOccSameTeacher(name, me));
    const surnames = names
        .map(name => name.split(' ')[0])
        .filter(Boolean);
    return { own, surname: surnames.join(', ') };
}

// Короткий статус аудитории на текущий момент.
function _roomOccStatus(data, now = new Date()) {
    const today = getLocalDateStr(now);
    const day = (data && Array.isArray(data.days) ? data.days : [])
        .find(d => d && d.date === today);
    const pairs = (day && Array.isArray(day.pairs)) ? day.pairs : [];
    const occupied = new Set();
    const currentTeachers = [];
    let currentN = 0;
    let isBusyNow = false;
    const nowMins = _roomOccNowMins(now);

    pairs.forEach(pair => {
        const [start, end] = _roomOccPairTimes(pair);
        const n = _roomOccPairNumber(pair, start);
        if (n) occupied.add(n);
        if (start == null || end == null || end <= start) return;
        if (nowMins >= start && nowMins < end) {
            isBusyNow = true;
            if (n) currentN = n;
            if (pair && pair.teacher) currentTeachers.push(pair.teacher);
        }
    });

    const teacher = _roomOccTeacherInfo(currentTeachers.join(', '));
    const who = teacher.own ? 'Аудитория ваша' : teacher.surname;
    const allEightBusy = [1, 2, 3, 4, 5, 6, 7, 8].every(n => occupied.has(n));
    if (allEightBusy) {
        return {
            state: teacher.own ? 'own' : 'full',
            label: who ? `Сегодня аудитория занята · ${who}` : 'Сегодня аудитория занята',
        };
    }
    if (!isBusyNow) {
        return { state: 'free', label: 'Свободна сейчас' };
    }
    if (teacher.own) {
        return { state: 'own', label: 'Аудитория ваша' };
    }
    const busyPrefix = teacher.surname ? `Занята · ${teacher.surname}` : 'Занята';
    if (!currentN) {
        return { state: 'busy', label: teacher.surname ? `Занята сейчас · ${teacher.surname}` : 'Занята сейчас' };
    }
    for (let n = currentN + 1; n <= 8; n++) {
        if (!occupied.has(n)) {
            return { state: 'busy', label: `${busyPrefix} · свободна на ${n} паре` };
        }
    }
    if (!teacher.surname) return { state: 'busy', label: 'Занята до конца дня' };
    return { state: 'busy', label: `${busyPrefix} · до конца дня` };
}

function _roomOccRooms() {
    const rooms = (typeof getSavedRooms === 'function') ? getSavedRooms() : [];
    if (typeof getVisibleRoomSlugs !== 'function') return rooms;
    const visible = getVisibleRoomSlugs();
    return rooms.filter(room => visible.includes(room.slug));
}

function _roomOccRender() {
    const card = document.getElementById('widgetRoomOccupancyCard');
    if (!card) return;
    const teacher = typeof isTeacherRole === 'function' && isTeacherRole();
    const enabled = typeof showWidgetRoomOccupancy === 'undefined' || !!showWidgetRoomOccupancy;
    if (!teacher || !enabled) {
        card.style.display = 'none';
        return;
    }
    card.style.display = '';

    const body = document.getElementById('roomOccupancyBody');
    if (!body) return;
    const rooms = _roomOccRooms();
    if (!rooms.length) {
        body.innerHTML = `<div class="room-occupancy-empty">
            <div class="small text-muted mb-2">Аудитории пока не выбраны</div>
            <button type="button" class="btn btn-sm btn-outline-primary fw-bold" onclick="openRoomPicker()">+ Выбрать аудитории</button>
        </div>`;
        return;
    }

    const week = _roomOccWeek();
    const now = new Date();
    body.innerHTML = rooms.map(room => {
        const cached = roomOccupancyCache[room.slug];
        const data = (cached && cached.week === week) ? cached.data : null;
        let label = 'Нет данных';
        let state = 'loading';
        if (roomOccupancyLoading[room.slug] && !data) {
            label = 'Загрузка…';
        } else if (!data) {
            label = 'Не удалось загрузить';
            state = 'error';
        } else {
            const status = _roomOccStatus(data, now);
            state = status.state;
            label = status.label;
            if (data.stale && state !== 'full') label += ' · офлайн';
        }
        return `<div class="room-occupancy-row">
            <span class="room-occupancy-name">${escapeHtml(room.name)}</span>
            <span class="room-occupancy-status room-occupancy-${state}">${escapeHtml(label)}</span>
            <button type="button" class="room-occupancy-remove" onclick="removeSavedRoom('${escapeJsString(room.slug)}')" title="Удалить аудиторию" aria-label="Удалить аудиторию">×</button>
        </div>`;
    }).join('');
}

function renderRoomOccupancy() {
    _roomOccRender();
}

function _roomOccClearCache(slug) {
    if (!slug) return;
    delete roomOccupancyCache[slug];
}

async function loadRoomOccupancy(force = false) {
    const teacher = typeof isTeacherRole === 'function' && isTeacherRole();
    const enabled = typeof showWidgetRoomOccupancy === 'undefined' || !!showWidgetRoomOccupancy;
    if (!teacher || !enabled) return;
    const rooms = _roomOccRooms();
    if (!rooms.length) {
        _roomOccRender();
        return;
    }
    const week = _roomOccWeek();
    const nowTs = Date.now();
    await Promise.all(rooms.map(async room => {
        const slug = room.slug;
        if (roomOccupancyLoading[slug]) return;
        const cached = roomOccupancyCache[slug];
        const fresh = cached && cached.week === week && (nowTs - cached.ts) < ROOM_OCCUPANCY_TTL;
        if (!force && fresh) return;
        roomOccupancyLoading[slug] = true;
        roomOccupancyErrors[slug] = false;
        _roomOccRender();
        try {
            const url = `/api/room_schedule?slug=${encodeURIComponent(slug)}&week=${week}${force ? '&force=1' : ''}`;
            const data = await apiGet(url);
            if (data && !data.error) {
                roomOccupancyCache[slug] = { week, data, ts: Date.now() };
            } else {
                roomOccupancyErrors[slug] = true;
            }
        } catch (e) {
            console.error('room occupancy:', slug, e);
            roomOccupancyErrors[slug] = true;
        } finally {
            roomOccupancyLoading[slug] = false;
        }
    }));
    _roomOccRender();
}

function refreshRoomOccupancy(force = true) {
    return loadRoomOccupancy(!!force);
}

if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', function () {
        if (typeof isAppLocked === 'function' && isAppLocked()) return;
        if (typeof isTeacherRole === 'function' && isTeacherRole()) {
            refreshRoomOccupancy(false);
        }
        // Статус меняется по времени пар — обновляем подписи каждую минуту.
        setInterval(function () {
            if (document.hidden) return;
            if (typeof isTeacherRole !== 'function' || !isTeacherRole()) return;
            _roomOccRender();
        }, 60 * 1000);
        // Само расписание аудитории тоже могло измениться.
        setInterval(function () {
            if (document.hidden) return;
            if (typeof isTeacherRole !== 'function' || !isTeacherRole()) return;
            loadRoomOccupancy(false);
        }, 5 * 60 * 1000);
    });
}
