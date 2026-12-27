// Регрессионные тесты для фронтенд-исправлений 2–14.
// Запуск из корня проекта:
//   node tests/js/fixes.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const jsFile = name => path.join(ROOT, 'static', 'js', name);

function load(name, sandbox = {}) {
    const ctx = vm.createContext({ console, ...sandbox });
    const file = jsFile(name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    return ctx;
}

function makeEl(value = '') {
    return {
        value,
        checked: false,
        textContent: '',
        style: {},
        focused: false,
        classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
        querySelector: () => null,
        focus() { this.focused = true; },
        select() { this.selected = true; },
    };
}

function makeDom() {
    const els = {};
    const ids = [
        'csTargetDate', 'customScheduleModalTitle', 'csDeleteBtn', 'csId',
        'csBaseDate', 'csTimeStart', 'csTimeEnd', 'csTypeEvent', 'csTypeClass',
        'csClassNum', 'csLesson', 'csTypeName', 'csTeacher', 'csLocation',
        'csRecurrence', 'customScheduleModal', 'csClassFields', 'csLessonLabel',
        'csTimeWrapper', 'groupSelect',
    ];
    ids.forEach(id => { els[id] = makeEl(); });
    els.csId.value = '';
    els.customScheduleModalTitle.textContent = '';
    return els;
}

function customScheduleContext() {
    const els = makeDom();
    const ctx = load('custom-schedule.js', {
        document: {
            getElementById: id => els[id] || null,
            querySelector: () => null,
        },
        bootstrap: {
            Modal: class {
                static getInstance() { return null; }
                show() {}
                hide() {}
            },
        },
        alert: () => {},
        confirm: () => true,
    });
    ctx.__els = els;
    return ctx;
}

test('editing a class keeps a non-standard time', () => {
    const ctx = customScheduleContext();
    const els = ctx.__els;
    els.csClassNum.value = '3'; // значение, оставшееся от прошлого открытия
    ctx.customScheduleItems = [{
        id: 1,
        base_date: '2026-06-03',
        time_range: '09:15 - 10:45',
        is_event: 0,
        lesson: 'Математика',
        recurrence: 'none',
        exceptions: '[]',
    }];

    ctx.openCustomScheduleModal('2026-06-10', 1);

    assert.equal(els.csTimeStart.value, '09:15');
    assert.equal(els.csTimeEnd.value, '10:45');
});

test('new event at 23:xx gets a valid end time', () => {
    const ctx = customScheduleContext();
    assert.equal(ctx._defaultEventEndTime(23), '23:59');
    assert.equal(ctx._defaultEventEndTime(10), '11:00');
});

test('single-occurrence edit checks conflicts with recurrence none', async () => {
    const ctx = customScheduleContext();
    const els = ctx.__els;
    els.groupSelect.value = 'ИС-101';
    els.csId.value = '1';
    els.csTargetDate.value = '2026-06-10';
    els.csBaseDate.value = '2026-06-03';
    els.csTimeStart.value = '09:15';
    els.csTimeEnd.value = '10:45';
    els.csLesson.value = 'Математика';
    els.csRecurrence.value = 'weekly';

    ctx.customScheduleItems = [{
        id: 1,
        base_date: '2026-06-03',
        time_range: '08:30 - 10:00',
        is_event: 0,
        lesson: 'Математика',
        recurrence: 'weekly',
        exceptions: '[]',
    }];
    const calls = [];
    ctx.askRecurrenceMode = async () => '1';
    ctx.checkScheduleConflict = (base, range, recurrence) => {
        calls.push({ base, recurrence });
        return null;
    };
    ctx.apiUpdateCustomSchedule = async () => {};
    ctx.apiCreateCustomSchedule = async () => {};
    ctx.refreshCustomSchedule = async () => {};

    await ctx.saveCustomSchedule();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].base, '2026-06-10');
    assert.equal(calls[0].recurrence, 'none');
});

test('hide-sunday reveals an opened Sunday column and hides it again', () => {
    const ctx = load('calendar.js', {});
    ctx.hideSunday = true;
    ctx.expandedDayDateStr = '';
    assert.equal(ctx._calendarVisibleDays(), 6);

    ctx.expandedDayDateStr = '2026-06-07'; // воскресенье
    assert.equal(ctx._calendarVisibleDays(), 7);

    ctx.expandedDayDateStr = '2026-06-06'; // суббота
    assert.equal(ctx._calendarVisibleDays(), 6);
});

test('expanded day column renders class, not a bare attribute', () => {
    const ctx = load('calendar.js', {});
    ctx._safePairTime = (item, which) => (which === 'start' ? '08:30' : '10:00');
    ctx._renderPairCard = () => '<div class="pair">pair</div>';

    const open = ctx._renderDayColumn('2026-06-01', 'ПН', false, [], [{}], true);
    const closed = ctx._renderDayColumn('2026-06-02', 'ВТ', false, [], [{}], false);

    assert.match(open, /id="schedule-details-2026-06-01" class="expanded"/);
    assert.doesNotMatch(open, /schedule-details-2026-06-01" expanded/);
    assert.doesNotMatch(closed, /class="expanded"/);
});

test('expand-pairs mode renders all pairs expanded without the collapse row', () => {
    const ctx = load('calendar.js', {});
    ctx.expandPairsMode = true;
    ctx._safePairTime = (item, which) => (which === 'start' ? '08:30' : '10:00');
    ctx._renderPairCard = () => '<div class="pair">pair</div>';

    const html = ctx._renderDayColumn('2026-06-01', 'ПН', false, [], [{}], false);
    assert.doesNotMatch(html, /schedule-summary/);
    assert.match(html, /id="schedule-details-2026-06-01" class="expanded" data-forced-expand="1"/);

    ctx.expandPairsMode = false;
    const normal = ctx._renderDayColumn('2026-06-01', 'ПН', false, [], [{}], false);
    assert.doesNotMatch(normal, /data-forced-expand/);
});

test('expand-pairs table inserts a spacer for a missing pair number', () => {
    const ctx = load('calendar.js', {});
    ctx.expandPairsMode = true;
    ctx._safePairTime = (item, which) => (which === 'start' ? '08:30' : '10:00');
    ctx._renderPairCard = (item) => `<div class="pair" data-pair-n="${item.n}">pair</div>`;

    const html = ctx._renderDayColumn(
        '2026-06-01', 'ПН', false, [], [{ n: 1 }], false, [1, 3]
    );
    assert.match(html, /class="pair" data-pair-n="1"/);
    assert.match(html, /class="schedule-item pair-row-spacer pair-add-slot"/);
    assert.match(html, /class="pair-num-badge pair-add-num"[^>]*>3</);
    assert.match(html, /data-pair-n="3" role="button"/);
    assert.match(html, /onclick="openCustomScheduleModal\('2026-06-01', null, 3\)"/);
    assert.ok(html.indexOf('data-pair-n="1"') < html.indexOf('pair-add-slot'));
    assert.doesNotMatch(html, /data-pair-n="2"/);
});

test('expand table shows add slots even on a day without pairs', () => {
    const ctx = load('calendar.js', {});
    ctx.expandPairsMode = true;
    ctx._renderPairCard = () => '<div class="pair">pair</div>';

    const html = ctx._renderDayColumn(
        '2026-06-07', 'ВС', false, [], [], false, [2]
    );
    assert.match(html, /pair-add-slot/);
    assert.match(html, /data-pair-n="2"/);
    assert.doesNotMatch(html, /Свободный день/);
});

test('goToToday resets the weather widget to today', () => {
    const ctx = load('weeks.js', {});
    let weatherReset = 0;
    ctx.weatherToday = () => { weatherReset++; };
    ctx.renderCalendar = () => {};
    ctx.refreshMiniCalendar = () => {};
    ctx.getLocalDateStr = () => '2026-12-03';
    ctx.currentBaseDate = new Date(2026, 11, 3);
    ctx.expandedDayDateStr = null;
    ctx._verticalDayOffset = null;
    ctx.goToToday();
    assert.equal(weatherReset, 1);
});

test('expanded pairs with the same number get equal row height', () => {
    const ctx = load('calendar.js', {});
    ctx.expandPairsMode = true;
    const cards = [
        { dataset: { pairN: '1' }, style: {}, offsetHeight: 40 },
        { dataset: { pairN: '1' }, style: {}, offsetHeight: 64 },
        { dataset: { pairN: '2' }, style: {}, offsetHeight: 50 },
    ];
    ctx._alignExpandedPairRows({ querySelectorAll: () => cards });
    assert.equal(cards[0].style.minHeight, '64px');
    assert.equal(cards[1].style.minHeight, '64px');
    assert.equal(cards[2].style.minHeight, '50px');
});

test('row alignment is skipped while a day is fullscreen', () => {
    const ctx = load('calendar.js', {});
    ctx.expandPairsMode = true;
    let queried = false;
    ctx._alignExpandedPairRows({
        classList: { contains: () => true },
        querySelectorAll: () => { queried = true; return []; },
    });
    assert.equal(queried, false);
});

test('navigation anchors on today inside the visible week', () => {
    const ctx = load('navigation.js', {});
    ctx.getLocalDateStr = d => {
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    };
    ctx.currentBaseDate = new Date(2026, 5, 1); // понедельник
    ctx.expandedDayDateStr = null;

    assert.equal(ctx._navAnchorDate('2026-06-03'), '2026-06-03');
    assert.equal(ctx._navAnchorDate('2026-06-08'), '2026-06-01');
});

test('hotkeys: shift+bracket is an event, bracket is a note, ctrl+K works', () => {
    let handler = null;
    const input = makeEl();
    const ctx = load('hotkeys.js', {
        document: {
            addEventListener: (type, fn) => { if (type === 'keydown') handler = fn; },
            querySelector: () => null,
            getElementById: id => (id === 'globalSearchInput' ? input : null),
        },
    });

    assert.equal(ctx._classifyNavKey({ code: 'BracketLeft', shiftKey: true }).isEvent, true);
    assert.equal(ctx._classifyNavKey({ code: 'BracketLeft', shiftKey: false }).isEvent, false);
    assert.equal(ctx._classifyNavKey({ code: 'BraceLeft', shiftKey: true }), null);

    const notes = [];
    const events = [];
    ctx.navigateNoteFromHere = dir => notes.push(dir);
    ctx.navigateEventFromHere = dir => events.push(dir);
    const baseEvent = { target: { tagName: 'BODY' }, preventDefault() {}, ctrlKey: false, metaKey: false, altKey: false };

    handler({ ...baseEvent, code: 'BracketRight', shiftKey: false, key: ']' });
    handler({ ...baseEvent, code: 'BracketLeft', shiftKey: true, key: '{' });
    assert.deepEqual(notes, [1]);
    assert.deepEqual(events, [-1]);

    let prevented = false;
    handler({
        ...baseEvent,
        code: 'KeyK',
        key: 'з',
        ctrlKey: true,
        preventDefault() { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(input.focused, true);
});

test('mini-calendar month shift stays inside the requested month', () => {
    const ctx = load('mini-calendar.js', {});
    const may = ctx._miniCalTargetBase(new Date(2026, 5, 1), -1);
    assert.deepEqual(
        [may.getFullYear(), may.getMonth(), may.getDate()],
        [2026, 4, 4],
    );

    const july = ctx._miniCalTargetBase(new Date(2026, 5, 15), 1);
    assert.deepEqual(
        [july.getFullYear(), july.getMonth(), july.getDate()],
        [2026, 6, 13],
    );
});

test('mini-calendar task range ends at the last rendered day', () => {
    const ctx = load('state.js', {
        window: {},
        document: {},
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    ctx.getLocalDateStr = d => {
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    };

    assert.equal(ctx._miniCalTasksEnd(new Date(2026, 0, 1), 90), '2026-03-31');
});

test('mini-calendar invalidates an in-flight render when collapsed', async () => {
    const store = {};
    const container = { innerHTML: 'stale' };
    const card = { classList: { contains: () => false } };
    const ctx = load('state.js', {
        localStorage: {
            getItem: key => (key in store ? store[key] : null),
            setItem: (key, value) => { store[key] = String(value); },
            removeItem: key => { delete store[key]; },
        },
        window: {},
        document: {
            getElementById: id => (
                id === 'miniCalEvents' ? container
                    : id === 'widgetMiniCalCard' ? card
                        : null
            ),
        },
    });

    await ctx._renderMiniCalEventsNow();

    assert.equal(container.innerHTML, '');
    assert.equal(vm.runInContext('_miniCalEventsToken', ctx), 1);
});

test('fullscreen day is applied before tasks finish loading', async () => {
    const ctx = load('calendar.js', {});
    const makeClasses = () => {
        const set = new Set();
        return {
            add: (...names) => names.forEach(n => set.add(n)),
            remove: (...names) => names.forEach(n => set.delete(n)),
            contains: name => set.has(name),
            toggle: (name, force) => {
                const on = force === undefined ? !set.has(name) : !!force;
                if (on) set.add(name); else set.delete(name);
                return on;
            },
        };
    };
    const cal = { innerHTML: '', offsetWidth: 0, classList: makeClasses() };
    const grid = { classList: makeClasses() };
    const col = { classList: makeClasses() };
    const details = { classList: makeClasses() };
    const arrow = { textContent: '' };
    const btn = { classList: makeClasses(), querySelector: () => null };
    const group = { value: 'ИС-101' };

    ctx.window = { _calDir: null };
    ctx.document = {
        getElementById(id) {
            if (id === 'calendar') return cal;
            if (id === 'groupSelect') return group;
            if (id === 'day-col-2026-06-01') return col;
            if (id === 'schedule-details-2026-06-01') return details;
            if (id === 'arrow-2026-06-01') return arrow;
            return null;
        },
        querySelector(selector) {
            if (selector === '.calendar-grid') return grid;
            if (selector.includes('day-expand-btn')) return btn;
            return null;
        },
        querySelectorAll() { return []; },
    };
    ctx.currentBaseDate = new Date(2026, 5, 1);
    ctx.expandedDayDateStr = '2026-06-01';
    ctx.getLocalDateStr = d => {
        const p = n => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    };
    ctx.cachedSchedule = [{ date: '2026-05-01', n: 1 }];
    ctx.getCustomItemsForDate = () => [];
    ctx.updateWeekDropdown = () => {};
    ctx._layoutScheduleNotes = () => {};
    ctx.renderFriendsCalendar = () => {};
    ctx.renderTeachersCalendars = () => {};
    ctx.renderTeachingLoad = () => {};
    ctx.refreshRoomsForCurrentWeek = () => {};
    ctx.renderSyncFreshness = () => {};
    ctx.renderMiniCalendar = () => {};
    ctx.renderSuggestions = () => {};
    ctx.rebalanceDayText = () => {};
    ctx.renderTasksStaggered = () => {};

    let resolveTasks;
    ctx.apiLoadTasks = () => new Promise(resolve => { resolveTasks = resolve; });

    const rendered = ctx.renderCalendar();

    // Классы полного экрана должны стоять до завершения загрузки заметок.
    assert.equal(grid.classList.contains('has-fullscreen'), true);
    assert.equal(col.classList.contains('fullscreen-day'), true);

    resolveTasks([]);
    await rendered;

    ctx.expandedDayDateStr = null;
    ctx._applyExpandedDayState();
    assert.equal(grid.classList.contains('has-fullscreen'), false);
});

test('room academic week is Monday-aligned and clamped', () => {
    const ctx = load('room-schedule.js', {
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        document: { addEventListener() {} },
    });
    assert.equal(ctx._academicWeekForDate(new Date(2026, 8, 1)), 1);
    assert.equal(ctx._academicWeekForDate(new Date(2026, 8, 7)), 2);
    assert.equal(ctx._academicWeekForDate(new Date(2026, 7, 31)), 1);
    assert.equal(ctx._academicWeekForDate(new Date(2026, 7, 24)), 52);
    assert.equal(ctx._academicWeekForDate(new Date(2025, 7, 30)), 52);
});

test('failed room refresh does not render previous week data', async () => {
    const ctx = load('room-schedule.js', {
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        document: { addEventListener() {} },
    });
    ctx.currentBaseDate = new Date(2026, 8, 7); // вторая учебная неделя
    ctx.renderRoomsSection = () => {};
    ctx.apiGet = async () => { throw new Error('network'); };
    vm.runInContext('roomSchedules["room-1"] = { week: 1, days: [] };', ctx);

    await ctx.refreshRoomCard('room-1');

    assert.equal(vm.runInContext('roomSchedules["room-1"]', ctx), undefined);
    assert.equal(vm.runInContext('roomErrors["room-1"]', ctx), true);
});

test('weather labels the first feed day by its real date', () => {
    const pad = n => String(n).padStart(2, '0');
    const dateStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const ctx = load('weather.js', {
        getLocalDateStr: dateStr,
        document: { addEventListener() {} },
    });
    const now = new Date();
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const past = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 5);

    assert.equal(ctx._weatherDayLabel(dateStr(now), 0), 'Сегодня');
    assert.equal(ctx._weatherDayLabel(dateStr(tomorrow), 1), 'Завтра');
    // Пятый день прогноза — не «Завтра», даже если он первый в ленте.
    assert.notEqual(ctx._weatherDayLabel(dateStr(past), 0), 'Завтра');
});

test('moodle: attached but ungraded work is not counted as done', () => {
    const store = {};
    const ctx = load('moodle-pro.js', {
        window: {},
        document: {
            addEventListener() {},
            getElementById: () => null,
            querySelectorAll: () => [],
            body: {},
        },
        localStorage: {
            getItem: key => (key in store ? store[key] : null),
            setItem: (key, value) => { store[key] = String(value); },
            removeItem: key => { delete store[key]; },
        },
        Chart: class {},
    });
    const course = { id: 1, name: 'Математика', assignments: [] };
    const attached = { status: 'Сдано', grade: '—', grade_num: null };
    const graded = { status: 'Сдано', grade: '8', grade_num: 8 };

    assert.equal(ctx._courseEffectiveStatus(course, attached), 'Прикреплено');
    assert.equal(ctx._groupIsDone(course, { acts: [attached] }), false);
    assert.equal(ctx._groupIsDone(course, { acts: [graded] }), true);

    ctx.setCourseForcedDone(1, true);
    assert.equal(ctx._groupIsDone(course, { acts: [{ status: 'Не сдано' }] }), true);
});

test('moodle: auto attendance marks only the first 15 minutes', () => {
    const store = {};
    const ctx = load('moodle-pro.js', {
        window: {},
        document: {
            addEventListener() {},
            getElementById: () => null,
            querySelectorAll: () => [],
            body: {},
        },
        localStorage: {
            getItem: key => (key in store ? store[key] : null),
            setItem: (key, value) => { store[key] = String(value); },
            removeItem: key => { delete store[key]; },
        },
        Chart: class {},
    });
    const items = [{ date: '2026-12-02', time_range: '08:30 - 10:00', lesson: 'ОПиКвКС' }];

    assert.equal(ctx._autoAttendanceCurrentPair(items, '2026-12-02', 8 * 60 + 30).lesson, 'ОПиКвКС');
    assert.equal(ctx._autoAttendanceCurrentPair(items, '2026-12-02', 8 * 60 + 45).lesson, 'ОПиКвКС');
    assert.equal(ctx._autoAttendanceCurrentPair(items, '2026-12-02', 8 * 60 + 46), null);
    assert.equal(ctx._autoAttendanceCurrentPair(items, '2026-12-02', 9 * 60 + 59), null);
    assert.equal(ctx._autoAttendanceCurrentPair(items, '2026-12-02', 8 * 60 + 29), null);
    assert.equal(ctx._autoAttendanceCurrentPair(items, '2026-12-03', 8 * 60 + 30), null);
});



test('suggestions: lab 1 is not considered already added by lab 10', async () => {
    const created = [];
    const ctx = load('widgets-suggestions.js', {
        document: {
            getElementById: id => (id === 'groupSelect' ? { value: 'G-1' } : null),
        },
        apiCreateCustomSchedule: async payload => { created.push(payload); },
        refreshCustomSchedule: async () => {},
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedSubjectSettings = {};
    ctx.customScheduleItems = [{
        is_event: 1,
        base_date: '2026-12-03',
        time_range: '08:30 - 10:00',
        lesson: 'Сдать ЛР 10 по X',
    }];
    const s = { date: '2026-12-03', time: '08:30 - 10:00', subj: 'X (ЛЗ)', labs: [1], teacher: 'T', location: 'A' };
    vm.runInContext(`_suggestionsCache = [${JSON.stringify(s)}]`, ctx);
    await ctx.addSuggestionToCalendar(0);
    assert.equal(created.length, 1);
    assert.equal(created[0].lesson, 'Сдать ЛР 1 по X');

    ctx.customScheduleItems.push({ is_event: 1, base_date: s.date, time_range: s.time, lesson: created[0].lesson });
    await ctx.addSuggestionToCalendar(0);
    assert.equal(created.length, 1);
});

test('suggestions: double click adds only one event', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let calls = 0;
    const ctx = load('widgets-suggestions.js', {
        document: {
            getElementById: id => (id === 'groupSelect' ? { value: 'G-1' } : null),
        },
        apiCreateCustomSchedule: async () => { calls++; await gate; },
        refreshCustomSchedule: async () => {},
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedSubjectSettings = {};
    ctx.customScheduleItems = [];
    const s = { date: '2026-12-03', time: '08:30 - 10:00', subj: 'X (ЛЗ)', labs: [2], teacher: 'T', location: 'A' };
    vm.runInContext(`_suggestionsCache = [${JSON.stringify(s)}]`, ctx);
    const first = ctx.addSuggestionToCalendar(0);
    const second = ctx.addSuggestionToCalendar(0);
    await second;
    assert.equal(calls, 1);
    release();
    await first;
});

test('suggestions: own and other-group pairs, but no past or overlapping pairs', async () => {
    const els = {};
    ['groupSelect', 'suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard'].forEach(id => {
        els[id] = makeEl(id === 'groupSelect' ? 'G-1' : '');
    });
    const pad = n => String(n).padStart(2, '0');
    const ctx = load('widgets-suggestions.js', {
        document: {
            getElementById: id => els[id] || null,
        },
        apiLoadLabItems: async () => ({ 'X (ЛЗ)': [{ idx: 1, completed: 0 }] }),
        _computeDueDate: () => '2026-12-01',
        _datesForSubject: () => [],
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        formatDateRu: value => value,
        escapeHtml: value => String(value),
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedLabs = { 'X (ЛЗ)': { total: 10 } };
    ctx.cachedSubjectSettings = {};
    ctx.cachedSchedule = [
        { date: '2026-12-02', time_range: '08:30 - 10:00', lesson: 'X', type_name: 'ЛЗ', n: 1, teacher: 'T', location: 'A' },
        // В это же время у пользователя другая пара — чужую пару предлагать нельзя.
        { date: '2026-12-03', time_range: '08:30 - 10:00', lesson: 'Y', type_name: 'ЛЗ', n: 1, teacher: 'Q', location: 'B' },
        { date: '2026-12-05', time_range: '11:50 - 13:20', lesson: 'X', type_name: 'ЛЗ', n: 3, teacher: 'T', location: 'A' },
    ];
    ctx.trackedTeachers = [{ name: 'T', slug: 't' }];
    ctx.teacherSchedulesCache = {
        t: [
            { date: '2026-12-01', time_range: '08:30 - 10:00', lesson: 'X', type_name: 'ЛЗ', n: 1, location: 'A' },
            { date: '2026-12-02', time_range: '08:30 - 10:00', lesson: 'X', type_name: 'ЛЗ', n: 1, location: 'A' },
            { date: '2026-12-03', time_range: '08:30 - 10:00', lesson: 'X', type_name: 'ЛЗ', n: 1, location: 'A' },
            { date: '2026-12-04', time_range: '10:10 - 11:40', lesson: 'X', type_name: 'ЛЗ', n: 2, location: 'A' },
        ],
    };

    await ctx.renderSuggestions(true, new Date(2026, 11, 2, 7, 0));
    const cached = vm.runInContext('_suggestionsCache', ctx);
    const dates = cached.map(s => s.date);
    assert.deepEqual(Array.from(dates), ['2026-12-02', '2026-12-04', '2026-12-05']);
    assert.equal(cached.find(s => s.date === '2026-12-02').isOwn, true);
    assert.equal(cached.find(s => s.date === '2026-12-04').isOwn, false);
});

test('suggestions: loads an untracked teacher schedule automatically', async () => {
    const els = {};
    ['groupSelect', 'suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard'].forEach(id => {
        els[id] = makeEl(id === 'groupSelect' ? 'G-1' : '');
    });
    const pad = n => String(n).padStart(2, '0');
    let loads = 0;
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        apiLoadLabItems: async () => ({ 'X (ЛЗ)': [{ idx: 1, completed: 0 }] }),
        _computeDueDate: () => '2026-12-01',
        _datesForSubject: () => [],
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        formatDateRu: value => value,
        escapeHtml: value => String(value),
        ensureAllTeachersLoaded: async () => [{ name: 'T', slug: 'auto-t' }],
        loadTeacherSchedule: async slug => {
            loads++;
            assert.equal(slug, 'auto-t');
            return [{ date: '2026-12-04', time_range: '10:10 - 11:40', lesson: 'X', type_name: 'ЛЗ', n: 2, location: 'A' }];
        },
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedLabs = { 'X (ЛЗ)': { total: 10 } };
    ctx.cachedSubjectSettings = { 'X (ЛЗ)': { teacher: 'T' } };
    ctx.cachedSchedule = [
        { date: '2026-11-25', time_range: '08:30 - 10:00', lesson: 'X', type_name: 'ЛЗ', n: 1, teacher: 'T', location: 'A' },
        { date: '2026-12-03', time_range: '08:30 - 10:00', lesson: 'Y', type_name: 'ЛЗ', n: 1, teacher: 'Q', location: 'B' },
    ];
    ctx.trackedTeachers = [];
    ctx.teacherSchedulesCache = {};

    await ctx.renderSuggestions(true, new Date(2026, 11, 2, 7, 0));
    const cached = vm.runInContext('_suggestionsCache', ctx);
    assert.equal(loads, 1);
    assert.deepEqual(Array.from(cached.map(s => s.date)), ['2026-12-04']);
    assert.equal(cached[0].isOwn, false);
});

test('suggestions: uses teacher_slug from the schedule without the teachers list', async () => {
    const els = {};
    ['groupSelect', 'suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard'].forEach(id => {
        els[id] = makeEl(id === 'groupSelect' ? 'G-1' : '');
    });
    const pad = n => String(n).padStart(2, '0');
    let listCalls = 0;
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        apiLoadLabItems: async () => ({ 'X (ЛЗ)': [{ idx: 1, completed: 0 }] }),
        _computeDueDate: () => '2026-12-01',
        _datesForSubject: () => [],
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        formatDateRu: value => value,
        escapeHtml: value => String(value),
        ensureAllTeachersLoaded: async () => { listCalls++; return []; },
        loadTeacherSchedule: async slug => {
            assert.equal(slug, 'auto-slug');
            return [{ date: '2026-12-04', time_range: '10:10 - 11:40', lesson: 'X', type_name: 'ЛЗ', n: 2, location: 'A' }];
        },
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedLabs = { 'X (ЛЗ)': { total: 10 } };
    ctx.cachedSubjectSettings = {};
    ctx.cachedSchedule = [
        { date: '2026-12-01', time_range: '08:30 - 10:00', lesson: 'X', type_name: 'ЛЗ', n: 1, teacher: 'T', teacher_slug: 'auto-slug', location: 'A' },
    ];
    ctx.trackedTeachers = [];
    ctx.teacherSchedulesCache = {};

    await ctx.renderSuggestions(true, new Date(2026, 11, 2, 7, 0));
    const cached = vm.runInContext('_suggestionsCache', ctx);
    assert.equal(listCalls, 0);
    assert.deepEqual(Array.from(cached.map(s => s.date)), ['2026-12-04']);
});

test('suggestions: one page shows only one subject', () => {
    const els = {};
    ['suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard'].forEach(id => {
        els[id] = makeEl();
    });
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        formatDateRu: value => value,
        escapeHtml: value => String(value),
    });
    const suggestions = [
        { date: '2026-12-04', time: '08:30 - 10:00', subj: 'A (ЛЗ)', labs: [1], teacher: 'T', location: 'A', isOwn: false },
        { date: '2026-12-05', time: '08:30 - 10:00', subj: 'A (ЛЗ)', labs: [1], teacher: 'T', location: 'A', isOwn: true },
        { date: '2026-12-06', time: '08:30 - 10:00', subj: 'B (ЛЗ)', labs: [2], teacher: 'Q', location: 'B', isOwn: false },
    ];
    vm.runInContext(`_suggestionsCache = ${JSON.stringify(suggestions)}`, ctx);
    ctx.cachedSubjectSettings = {};
    ctx.renderSuggestionsHtml(suggestions);
    assert.match(els.suggestionsContent.innerHTML, /A/);
    assert.doesNotMatch(els.suggestionsContent.innerHTML, /B/);
    assert.equal(els.suggestionsCounter.textContent, '1 / 2');

    ctx.suggestionsNext();
    assert.match(els.suggestionsContent.innerHTML, /B/);
    assert.equal(els.suggestionsCounter.textContent, '2 / 2');
});

test('suggestions: truncated teacher lesson name still matches the subject', async () => {
    const els = {};
    ['groupSelect', 'suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard'].forEach(id => {
        els[id] = makeEl(id === 'groupSelect' ? 'G-1' : '');
    });
    const pad = n => String(n).padStart(2, '0');
    const subj = 'Системное программирование (ЛЗ)';
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        apiLoadLabItems: async () => ({ [subj]: [{ idx: 1, completed: 0 }] }),
        _computeDueDate: () => '2026-12-01',
        _datesForSubject: () => [],
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        formatDateRu: value => value,
        escapeHtml: value => String(value),
        ensureAllTeachersLoaded: async () => [],
        loadTeacherSchedule: async () => ([
            { date: '2026-12-04', time_range: '10:10 - 11:40', lesson: 'Системное программное обеспечен', type_name: 'ЛЗ', n: 2, location: 'A' },
        ]),
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedLabs = { [subj]: { total: 10 } };
    ctx.cachedSubjectSettings = {};
    ctx.cachedSchedule = [
        { date: '2026-12-01', time_range: '08:30 - 10:00', lesson: 'Системное программирование', type_name: 'ЛЗ', n: 1, teacher: 'T', teacher_slug: 's1', location: 'A' },
    ];
    ctx.trackedTeachers = [];
    ctx.teacherSchedulesCache = {};

    await ctx.renderSuggestions(true, new Date(2026, 11, 2, 7, 0));
    const cached = vm.runInContext('_suggestionsCache', ctx);
    assert.deepEqual(Array.from(cached.map(s => s.date)), ['2026-12-04']);
    assert.equal(cached[0].noPairs, undefined);
});

test('suggestions: a pair that already ended today is not offered', async () => {
    const pad = n => String(n).padStart(2, '0');
    const ctx = load('widgets-suggestions.js', {
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    });
    const now = new Date(2026, 11, 2, 11, 0);
    assert.equal(ctx._suggestionIsFuture('2026-12-02', '08:30 - 10:00', now), false);
    assert.equal(ctx._suggestionIsFuture('2026-12-02', '10:10 - 11:40', now), true);
    assert.equal(ctx._suggestionIsFuture('2026-12-03', '08:30 - 10:00', now), true);
});


test('suggestions: no 8-card cap and subjects without future pairs stay visible', async () => {
    const els = {};
    ['groupSelect', 'suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard'].forEach(id => {
        els[id] = makeEl(id === 'groupSelect' ? 'G-1' : '');
    });
    const pad = n => String(n).padStart(2, '0');
    const subjects = Array.from({ length: 10 }, (_, i) => `S${i} (ЛЗ)`);
    const labItems = {};
    const cachedLabs = {};
    subjects.forEach(s => {
        labItems[s] = [{ idx: 1, completed: 0 }];
        cachedLabs[s] = { total: 5, completed: 0 };
    });
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        apiLoadLabItems: async () => labItems,
        _computeDueDate: () => '2026-12-01',
        _datesForSubject: () => [],
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        formatDateRu: value => value,
        escapeHtml: value => String(value),
        ensureAllTeachersLoaded: async () => [],
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedLabs = cachedLabs;
    ctx.cachedSubjectSettings = {};
    ctx.cachedSchedule = subjects.map((_, i) => (
        { date: '2026-11-25', time_range: '08:30 - 10:00', lesson: `S${i}`, type_name: 'ЛЗ', n: 1 }
    ));
    ctx.trackedTeachers = [];

    await ctx.renderSuggestions(true, new Date(2026, 11, 2, 7, 0));
    const cached = vm.runInContext('_suggestionsCache', ctx);
    assert.equal(cached.length, 10);
    assert.equal(cached.every(s => s.noPairs === true), true);
    ctx.renderSuggestionsHtml(cached);
    assert.match(els.suggestionsContent.innerHTML, /Будущих пар по этому предмету больше нет/);
});


test('attendance: filters by semester selection and shows custom subject name', () => {
    const els = { proAttendanceDetails: { innerHTML: '' } };
    const ctx = load('moodle-pro.js', {
        window: {},
        document: {
            addEventListener() {},
            getElementById: id => els[id] || null,
            querySelectorAll: () => [],
            body: {},
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        escapeHtml: value => String(value),
        Chart: class {},
    });
    const stats = [
        { id: '1', name: 'Subject (part 1)', assignments: [], attendance: [{ name: 'Посещаемость', url: 'https://do.sevsu.ru/mod/attendance/view.php?id=1' }] },
        { id: '2', name: 'Past subject', assignments: [], attendance: [{ name: 'Посещаемость', url: 'https://do.sevsu.ru/mod/attendance/view.php?id=2' }] },
    ];
    vm.runInContext(`moodleStats = ${JSON.stringify(stats)}`, ctx);
    vm.runInContext(`moodleSemesterConfig = ${JSON.stringify({ 1: 'current', 2: 'past' })}`, ctx);
    ctx.cachedSubjectSettings = { 'Subject (ЛЗ)': { custom_name: 'Мой предмет' } };
    ctx.cachedSchedule = [{ date: '2026-12-03', lesson: 'Subject', type_name: 'ЛЗ' }];
    ctx.renderProAttendance();
    assert.match(els.proAttendanceDetails.innerHTML, /Мой предмет/);
    assert.match(els.proAttendanceDetails.innerHTML, /view\.php\?id=1/);
    assert.doesNotMatch(els.proAttendanceDetails.innerHTML, /Past subject/);
});

test('suggestions: all teachers of the subject are checked', async () => {
    const els = {};
    ['groupSelect', 'suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard'].forEach(id => {
        els[id] = makeEl(id === 'groupSelect' ? 'G-1' : '');
    });
    const pad = n => String(n).padStart(2, '0');
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        apiLoadLabItems: async () => ({ 'X (ЛЗ)': [{ idx: 1, completed: 0 }] }),
        _computeDueDate: () => '2026-12-01',
        _datesForSubject: () => [],
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        formatDateRu: value => value,
        escapeHtml: value => String(value),
        loadTeacherSchedule: async () => [],
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedLabs = { 'X (ЛЗ)': { total: 5 } };
    ctx.cachedSubjectSettings = {};
    ctx.cachedSchedule = [
        { date: '2026-12-03', time_range: '08:30 - 10:00', lesson: 'X', type_name: 'ЛЗ', n: 1, teacher: 'A', teacher_slug: 'a' },
        { date: '2026-12-05', time_range: '10:10 - 11:40', lesson: 'X', type_name: 'ЛЗ', n: 2, teacher: 'B', teacher_slug: 'b' },
    ];
    ctx.trackedTeachers = [];
    ctx.teacherSchedulesCache = {
        a: [],
        b: [{ date: '2026-12-04', time_range: '10:10 - 11:40', lesson: 'X', type_name: 'ЛЗ', n: 2, location: 'A', teacher: 'B' }],
    };
    await ctx.renderSuggestions(true, new Date(2026, 11, 2, 7, 0));
    const cached = vm.runInContext('_suggestionsCache', ctx);
    const extra = cached.find(s => s.date === '2026-12-04');
    assert.ok(extra);
    assert.equal(extra.teacher, 'B');
    assert.equal(cached.some(s => s.noPairs), false);
});


test('attendance: rendered even when a course has no graded assignments', () => {
    const els = {
        proAttendanceDetails: { innerHTML: '' },
    };
    const ctx = load('moodle-pro.js', {
        window: {},
        document: {
            addEventListener() {},
            getElementById: id => els[id] || null,
            querySelectorAll: () => [],
            body: {},
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        escapeHtml: value => String(value),
        Chart: class {},
    });
    const stats = [{
        id: '1',
        name: 'Subject',
        assignments: [],
        attendance: [{ id: '1', name: 'Attendance', url: 'https://do.sevsu.ru/mod/attendance/view.php?id=1' }],
    }];
    vm.runInContext(`moodleStats = ${JSON.stringify(stats)}`, ctx);
    ctx.cachedSchedule = [];
    ctx.window.isProActive = true;
    ctx.renderProWidgets();
    assert.match(els.proAttendanceDetails.innerHTML, /attendance\/view\.php\?id=1/);
});

test('suggestions: max 3 cards and subject header once', () => {
    const els = {};
    ['suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard']
        .forEach(id => { els[id] = makeEl(); });
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        formatDateRu: value => value,
        escapeHtml: value => String(value),
    });
    const suggestions = Array.from({ length: 5 }, (_, i) => ({
        date: `2026-12-0${i + 3}`, time: '08:30 - 10:00', subj: 'A (ЛЗ)',
        labs: [1], teacher: 'T', location: 'A', isOwn: false,
    }));
    vm.runInContext(`_suggestionsCache = ${JSON.stringify(suggestions)}`, ctx);
    ctx.cachedSubjectSettings = {};
    ctx.renderSuggestionsHtml(suggestions);
    const html = els.suggestionsContent.innerHTML;
    assert.equal((html.match(/class="suggestion-card"/g) || []).length, 3);
    assert.equal((html.match(/class="suggestion-subject-header"/g) || []).length, 1);
    assert.match(html, /suggestion-subject-header">A</);
});

test('suggestions: only the teacher of this lesson type is used', async () => {
    const els = {};
    ['groupSelect', 'suggestionsContent', 'suggestionsNavRow', 'suggestionsCounter', 'widgetSuggestionsCard']
        .forEach(id => { els[id] = makeEl(id === 'groupSelect' ? 'G-1' : ''); });
    const pad = n => String(n).padStart(2, '0');
    const ctx = load('widgets-suggestions.js', {
        document: { getElementById: id => els[id] || null },
        apiLoadLabItems: async () => ({ 'Y (ПЗ)': [{ idx: 1, completed: 0 }] }),
        _computeDueDate: () => '2026-12-01',
        _datesForSubject: () => [],
        getLocalDateStr: d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        formatDateRu: value => value,
        escapeHtml: value => String(value),
        ensureAllTeachersLoaded: async () => [],
        loadTeacherSchedule: async () => [],
        showUpdateNotification: () => {},
        alert: () => {},
    });
    ctx.cachedLabs = { 'Y (ПЗ)': { total: 5 } };
    ctx.cachedSubjectSettings = {};
    ctx.cachedSchedule = [
        { date: '2026-12-03', time_range: '08:30 - 10:00', lesson: 'Y', type_name: 'ПЗ', n: 1, teacher: 'A', teacher_slug: 'a' },
        { date: '2026-12-05', time_range: '10:10 - 11:40', lesson: 'Y', type_name: 'ЛЗ', n: 2, teacher: 'B', teacher_slug: 'b' },
    ];
    ctx.trackedTeachers = [];
    ctx.teacherSchedulesCache = {
        a: [],
        b: [{ date: '2026-12-04', time_range: '10:10 - 11:40', lesson: 'Y', type_name: 'ПЗ', n: 2, location: 'B', teacher: 'B' }],
    };

    await ctx.renderSuggestions(true, new Date(2026, 11, 2, 7, 0));
    const cached = vm.runInContext('_suggestionsCache', ctx);
    assert.equal(cached.some(s => s.date === '2026-12-04'), false);
    assert.equal(cached.some(s => s.teacher === 'B'), false);
    assert.ok(cached.some(s => s.date === '2026-12-03' && s.teacher === 'A'));
});

test('calendar: pair number badge is rendered', () => {
    const ctx = load('calendar-cards.js', {
        cachedSubjectSettings: {},
        showTeacher: true,
        showLocation: true,
        isTeacherRole: () => false,
        _pairIsNow: () => false,
        getLocalDateStr: () => '2026-12-02',
        escapeHtml: value => String(value ?? ''),
        escapeAttr: value => String(value ?? ''),
        escapeJsString: value => String(value ?? ''),
        window: { location: { origin: 'http://127.0.0.1:5000' } },
    });

    const html = ctx._renderPairCard({
        date: '2026-12-02', time_range: '08:30 - 10:00', n: 2,
        lesson: 'Системное программирование', type_name: 'ЛЗ',
        teacher: 'Шалимова Е.М.', location: 'I-А-505',
    });
    assert.match(html, /class="pair-num-badge"[^>]*>2<\/span>/);
});

test('global search finds settings', () => {
    const ctx = load('search.js', { console });
    const weather = ctx._searchSettings('погод');
    assert.ok(weather.some(s => s.target === 'settingsToggleWidgetWeather' || s.target === 'settingsWeatherCityValue'));
    const theme = ctx._searchSettings('табличный');
    assert.ok(theme.some(s => s.target === 'settingsToggleExpandPairs'));
    const themeLegacy = ctx._searchSettings('развёрнутый');
    assert.ok(themeLegacy.some(s => s.target === 'settingsToggleExpandPairs'));
    const sunday = ctx._searchSettings('воскресенье');
    assert.ok(sunday.some(s => s.target === 'settingsToggleHideSunday'));
});

test('settings search highlights the whole setting row', () => {
    const ctx = load('search.js', { console, setTimeout: () => {} });
    const highlight = {
        classes: [],
        classList: {
            add(c) { this.classes = this.classes || []; highlight.classes.push(c); },
            remove() {},
        },
        scrollIntoView() { this.scrolled = true; },
    };
    const checkbox = {
        matches: () => true,
        closest: selector => (selector === 'label.settings-row' ? highlight : null),
        focus() { this.focused = true; },
        classList: { add() {}, remove() {} },
        scrollIntoView() {},
    };
    ctx._flashSearchTarget(checkbox);
    assert.ok(highlight.classes.includes('search-target-flash'));
    assert.equal(checkbox.focused, true);
});

test('pro lock banner is hidden while Pro mode is active', () => {
    const lock = {
        hidden: false,
        style: {
            props: {},
            setProperty(key, value) { this.props[key] = value; },
        },
    };
    const grid = { style: { display: 'none' } };
    const ctx = load('moodle-pro.js', {
        window: {},
        document: {
            addEventListener() {},
            getElementById: id => (id === 'proWidgetsLockedMsg' ? lock : (id === 'proWidgetsGrid' ? grid : null)),
            querySelectorAll: () => [],
            body: {},
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        Chart: class {},
    });

    ctx.syncProWidgetsLockUI(true);
    assert.equal(lock.hidden, true);
    assert.equal(lock.style.props.display, 'none');
    assert.equal(grid.style.display, '');

    ctx.syncProWidgetsLockUI(false);
    assert.equal(lock.hidden, false);
    assert.equal(lock.style.props.display, 'flex');
});

test('hide Sunday leaves six visible calendar days', () => {
    const normal = load('calendar.js', {});
    assert.equal(normal._calendarVisibleDays(), 7);

    const hidden = load('calendar.js', { hideSunday: true });
    assert.equal(hidden._calendarVisibleDays(), 6);
});

test('weather presets include Moscow and Saint Petersburg', () => {
    const ctx = load('weather.js', { document: { addEventListener() {} } });
    const presets = vm.runInContext(
        'WEATHER_CITY_PRESETS.map(p => p.name).join("|")',
        ctx
    );
    assert.equal(presets, 'Севастополь|Москва|Санкт-Петербург');
});

test('teaching load counts subjects for the current semester, not all years', () => {
    const ctx = load('teaching-load.js', {});
    const now = new Date(2026, 11, 5);
    const items = [
        { date: '2026-09-02', lesson: 'Математика' },
        { date: '2026-12-20', lesson: 'Математика' },
        { date: '2026-10-01', lesson: 'Физика' },
        { date: '2025-03-01', lesson: 'Химия' },
        { date: '2027-02-10', lesson: 'Информатика' },
    ];
    const range = ctx._teachingSemesterRange(now);
    assert.equal(range.start, '2026-09-01');
    assert.equal(range.end, '2027-01-31');
    assert.equal(ctx._teachingSubjectCount(ctx._teachingSemesterItems(items, now)), 2);
});

test('teaching load counts unique subjects', () => {
    const ctx = load('teaching-load.js', {});
    assert.equal(ctx._teachingSubjectCount([
        { lesson: 'Математика' },
        { lesson: ' математика ' },
        { lesson: 'Физика', is_event: 1 },
        { lesson: 'Физика' },
        { lesson: '' },
    ]), 2);
});

// ===== Виджет «Занятость аудиторий» =====
function roomOccContext(extra = {}) {
    return load('room-occupancy.js', Object.assign({
        getLocalDateStr: d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
        parseTimeRangeToMins: tr => {
            const parts = String(tr || '').split('-');
            if (parts.length < 2) return [0, 0];
            const s = parts[0].trim().split(':');
            const e = parts[1].trim().split(':');
            return [(+s[0] || 0) * 60 + (+s[1] || 0), (+e[0] || 0) * 60 + (+e[1] || 0)];
        },
    }, extra));
}

test('room occupancy reports free when there are no pairs', () => {
    const ctx = roomOccContext();
    const now = new Date(2026, 11, 16, 12, 30);
    assert.equal(ctx._roomOccStatus({ days: [] }, now).label, 'Свободна сейчас');
});

test('room occupancy reports the next free pair when the room is busy now', () => {
    const ctx = roomOccContext();
    const now = new Date(2026, 11, 16, 10, 30);
    const data = { days: [{ date: '2026-12-16', pairs: [
        { n: 2, time: '10:10–11:40', start: '10:10', end: '11:40', lesson: 'Математика' },
    ] }] };
    const status = ctx._roomOccStatus(data, now);
    assert.equal(status.state, 'busy');
    assert.equal(status.label, 'Занята · свободна на 3 паре');
});

test('room occupancy shows the surname of the teacher occupying the room', () => {
    const ctx = roomOccContext();
    const now = new Date(2026, 11, 16, 10, 30);
    const data = { days: [{ date: '2026-12-16', pairs: [
        { n: 2, start: '10:10', end: '11:40', teacher: 'Малицкая Александра Александровна' },
    ] }] };
    assert.equal(ctx._roomOccStatus(data, now).label, 'Занята · Малицкая · свободна на 3 паре');
});

test('room occupancy says the room is yours when you teach there now', () => {
    const ctx = roomOccContext({
        getEzhTeacher: () => ({ name: 'Малицкая Александра Александровна' }),
    });
    const now = new Date(2026, 11, 16, 10, 30);
    const data = { days: [{ date: '2026-12-16', pairs: [
        { n: 2, start: '10:10', end: '11:40', teacher: 'Малицкая Александра Александровна' },
    ] }] };
    assert.equal(ctx._roomOccStatus(data, now).label, 'Аудитория ваша');
    assert.equal(ctx._roomOccStatus(data, now).state, 'own');
});

test('room occupancy says the room is busy all day when all eight pairs are occupied', () => {
    const ctx = roomOccContext();
    const now = new Date(2026, 11, 16, 9, 0);
    const pairs = [1, 2, 3, 4, 5, 6, 7, 8].map(n => ({ n, time: '', start: '', end: '' }));
    const status = ctx._roomOccStatus({ days: [{ date: '2026-12-16', pairs }] }, now);
    assert.equal(status.state, 'full');
    assert.equal(status.label, 'Сегодня аудитория занята');
});

test('room occupancy keeps the current pair busy until the end of the day', () => {
    const ctx = roomOccContext();
    const now = new Date(2026, 11, 16, 21, 0);
    const data = { days: [{ date: '2026-12-16', pairs: [
        { n: 8, time: '20:40–22:10', start: '20:40', end: '22:10' },
    ] }] };
    assert.equal(ctx._roomOccStatus(data, now).label, 'Занята до конца дня');
});

test('room occupancy widget loads saved rooms and renders their current status', async () => {
    const card = { style: {} };
    const body = { innerHTML: '' };
    const document = {
        hidden: false,
        addEventListener() {},
        getElementById: id => (id === 'widgetRoomOccupancyCard' ? card : (id === 'roomOccupancyBody' ? body : null)),
    };
    const ctx = load('room-occupancy.js', {
        document,
        isTeacherRole: () => true,
        showWidgetRoomOccupancy: true,
        getSavedRooms: () => [{ slug: 'i-a-505', name: 'А-505' }],
        getLocalDateStr: d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
        parseTimeRangeToMins: () => [0, 0],
        escapeHtml: s => s,
        escapeJsString: s => s,
        _academicWeekForDate: () => 17,
        apiGet: async () => ({ week: 17, days: [] }),
    });
    await ctx.refreshRoomOccupancy(false);
    assert.equal(card.style.display, '');
    assert.match(body.innerHTML, /А-505/);
    assert.match(body.innerHTML, /Свободна сейчас/);
    assert.doesNotMatch(body.innerHTML, /🚪/);
    assert.match(body.innerHTML, /removeSavedRoom\('i-a-505'\)/);
});

test('desktop notification mode disables the browser scheduler', async () => {
    let intervalCalls = 0;
    let notificationCalls = 0;
    const els = {
        settingsNotifEnabled: makeEl(),
        settingsNotifAdvance: makeEl(),
        settingsNotifUnit: makeEl(),
    };
    const ctx = load('notifications.js', {
        desktopMode: true,
        notificationsEnabled: true,
        notificationAdvance: 10,
        notificationUnit: 'min',
        document: { addEventListener() {}, getElementById: id => els[id] || null },
        window: {},
        setInterval() { intervalCalls += 1; return 1; },
        clearInterval() {},
        Notification: class {
            static permission = 'granted';
            constructor() { notificationCalls += 1; }
        },
        apiGet: async () => ({
            enabled: true, advance: 15, unit: 'hour', group: 'X', subgroup: '0',
        }),
    });
    ctx.initNotifications();
    ctx.refreshNotifications();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(intervalCalls, 0);
    assert.equal(notificationCalls, 0);
    assert.equal(vm.runInContext('notificationAdvance', ctx), 15);
    assert.equal(vm.runInContext('notificationUnit', ctx), 'hour');
});

test('desktop notification settings are saved through the server API', async () => {
    let saved = null;
    const ctx = load('notifications.js', {
        desktopMode: true,
        document: {},
        apiPost: async (url, body) => { saved = { url, body }; },
    });
    await ctx.saveServerNotificationSettings({ enabled: true, group: 'X' });
    assert.equal(saved.url, '/api/notifications');
    assert.equal(saved.body.enabled, true);
});

test('desktop UI uses native window controls and shows notification settings without Windows suffix', () => {
    const els = {
        desktopTrayHint: makeEl(),
        settingsNotifEnabledLabel: makeEl(),
    };
    const ctx = vm.createContext({
        console,
        desktopMode: true,
        document: {
            getElementById: id => els[id] || null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: () => {},
        },
        window: { pywebview: { api: {} } },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        setTimeout, clearTimeout, setInterval, clearInterval,
    });
    vm.runInContext(fs.readFileSync(jsFile('settings.js'), 'utf8'), ctx,
        { filename: jsFile('settings.js') });
    ctx.applyDesktopUi();
    assert.equal(els.settingsNotifEnabledLabel.textContent, 'Включить уведомления');
    assert.equal(ctx.minimizeToTray, undefined);
    assert.equal(ctx.exitApp, undefined);
});

test('header has no duplicate desktop close or minimize buttons', () => {
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    assert.equal(html.includes('minimizeToTrayBtn'), false);
    assert.equal(html.includes('exitAppBtn'), false);
});

test('teachers vertical mode does not loop infinitely on schedule load failure', async () => {
    let calls = 0;
    const container = makeEl();
    container.classList = { add() {}, remove() {}, toggle() {} };
    const ctx = load('teachers.js', {
        localStorage: { getItem: () => null, setItem() {} },
        document: {
            addEventListener() {},
            getElementById: id => (id === 'teachersCalendarsContainer' ? container
                : id === 'teachersSection' ? { parentElement: {} } : null),
            querySelector: () => null,
        },
        escapeHtml: s => String(s || ''),
        escapeJsString: s => String(s || ''),
        _isWideZone: () => false,
        apiFetch: async () => {
            calls++;
            throw new Error('network down');
        },
    });
    vm.runInContext("trackedTeachers = [{ id: 1, name: 'Иванов И.И.', slug: 'ivanov' }];", ctx);
    await ctx._renderTeachersVertical();
    assert.equal(calls, 1);
    assert.match(container.innerHTML, /Не удалось загрузить расписание/);
    assert.match(container.innerHTML, /Повторить/);
});

test('teachers compare and friends render tolerate malformed time_range and escape HTML', () => {
    const ctx = load('teachers.js', {
        localStorage: { getItem: () => null, setItem() {} },
        document: { addEventListener() {} },
        escapeHtml: s => String(s || '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
        getCampus: () => 'unknown',
    });
    const html = ctx._teacherCompareHtml(
        [{ time_range: '<img src=x onerror=1> - 10:00', lesson: 'Математика' }],
        [{ time_range: '<img src=x onerror=1> - 10:00', lesson: 'Физика' }]
    );
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
    assert.equal(ctx._splitTimeRange('').end, '');
});

test('moodle error alert escapes error text against XSS', async () => {
    const container = makeEl();
    const area = { style: { display: 'block' } };
    const ctx = load('moodle-pro.js', {
        window: {},
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        Chart: class {},
        getHedgehogSvgHtml: () => '',
        document: {
            getElementById: id => (id === 'moodleStatsContent' ? container
                : id === 'moodleStatsArea' ? area : null),
            querySelectorAll: () => [],
            body: {},
            addEventListener: () => {},
        },
        escapeHtml: s => String(s || '').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
        authHeaders: () => ({}),
        fetch: async () => ({
            status: 500,
            json: async () => ({ error: '<img src=x onerror=alert(1)>' }),
        }),
    });
    await ctx.loadMoodleStats(false);
    assert.doesNotMatch(container.innerHTML, /<img/);
    assert.match(container.innerHTML, /&lt;img/);
});

test('sanitizeNoteHtml uses inert DOMParser before sanitizing', () => {
    let liveCreated = false;
    let parserUsed = false;
    function FakeNode(tag, text) {
        this.nodeType = tag ? 1 : 3;
        this.tagName = tag || '';
        this.attributes = tag === 'IMG' ? [{ name: 'onerror', value: 'alert(1)' }] : [];
        this.childNodes = [];
        this.classList = [];
        this.ownerDocument = {
            createElement: t => new FakeNode(t.toUpperCase()),
            createDocumentFragment: () => new FakeNode('#frag'),
        };
        this.removeAttribute = () => {};
        this.remove = function () { this._removed = true; };
        this.replaceWith = () => {};
        this.getAttribute = () => '';
        if (text !== undefined) this.textContent = text;
    }
    const ctx = load('state.js', {
        window: {},
        localStorage: { getItem: () => null, setItem() {} },
        document: {
            addEventListener: () => {},
            createElement: () => { liveCreated = true; return new FakeNode('DIV'); },
            documentElement: { style: { setProperty() {} } },
        },
        DOMParser: class {
            parseFromString() {
                parserUsed = true;
                const body = new FakeNode('BODY');
                const img = new FakeNode('IMG');
                body.childNodes = [img];
                body.innerHTML = '';
                return { body };
            }
        },
    });
    ctx.sanitizeNoteHtml('<img src=x onerror=alert(1)>');
    assert.equal(parserUsed, true);
    assert.equal(liveCreated, false);
});

test('calendar still renders day columns when currentGroup is set and cachedSchedule is empty', async () => {
    const ctx = load('calendar.js', {});
    const cal = { innerHTML: '', offsetWidth: 0, classList: { add() {}, remove() {}, toggle() {} } };
    let tasksLoaded = false;
    ctx.window = { _calDir: null };
    ctx.currentBaseDate = new Date(2026, 11, 14);
    ctx.openDays = new Set();
    ctx.expandedDayDateStr = null;
    ctx.getLocalDateStr = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    ctx.document = {
        getElementById: id => (id === 'calendar' ? cal
            : id === 'groupSelect' ? { value: 'ПИН/б-24-1-о' } : null),
        querySelector: () => null,
        querySelectorAll: () => [],
    };
    ctx.isTeacherRole = () => false;
    ctx.cachedSchedule = [];
    ctx.apiLoadTasks = async () => { tasksLoaded = true; return []; };
    ctx.getCustomItemsForDate = () => [];
    ctx.updateWeekDropdown = () => {};
    ctx._layoutScheduleNotes = () => {};
    ctx.renderFriendsCalendar = () => {};
    ctx.renderTeachersCalendars = () => {};
    ctx.renderTeachingLoad = () => {};
    ctx.refreshRoomsForCurrentWeek = () => {};
    ctx.renderSyncFreshness = () => {};
    ctx.renderMiniCalendar = () => {};
    ctx.renderSuggestions = () => {};
    ctx.rebalanceDayText = () => {};
    ctx.renderTasksStaggered = () => {};

    await ctx.renderCalendar();
    assert.equal(tasksLoaded, true);
    assert.match(cal.innerHTML, /day-col/);
});

test('academic week number is 1 on August 31 when Sep 1 is Tuesday', () => {
    const ctx = load('weeks.js', {});
    assert.equal(ctx._getAcademicWeekNumber(new Date(2026, 7, 31)), 1);
    assert.equal(ctx._getAcademicWeekNumber(new Date(2026, 8, 7)), 2);
});

test('custom pairs infer pair number n for table mode', () => {
    const ctx = load('calendar.js', {
        customScheduleItems: [
            { id: 1, base_date: '2026-12-14', time_range: '08:30 - 10:00', lesson: 'Доп. пара', is_event: 0, recurrence: 'none', exceptions: '[]' },
            { id: 2, base_date: '2026-12-14', time_range: '08:30 - 10:00', lesson: 'Событие', is_event: 1, recurrence: 'none', exceptions: '[]' },
        ],
    });
    const items = ctx.getCustomItemsForDate('2026-12-14');
    assert.equal(items[0].n, 1);
    assert.equal(items[1].n, null);
});

test('room occupancy normalizes yo and reports non-standard ongoing pair as busy', () => {
    const ctx = roomOccContext({
        getEzhTeacher: () => ({ name: 'Артемов Иван', slug: 'artemov' }),
    });
    const now = new Date(2026, 11, 16, 12, 30);
    const status = ctx._roomOccStatus({
        days: [{
            date: '2026-12-16',
            pairs: [{ n: 0, start: '12:00', end: '13:30', teacher: 'Артёмов И.' }],
        }],
    }, now);
    assert.equal(status.state, 'own');
    assert.equal(status.label, 'Аудитория ваша');
});

test('custom-theme stickersToSvgDataUri escapes XML special chars', () => {
    const ctx = load('custom-theme.js', {
        window: {},
        localStorage: { getItem: () => null, setItem() {} },
        document: { addEventListener() {}, documentElement: { style: { setProperty() {} } } },
    });
    const uri = ctx.stickersToSvgDataUri('<script>&', 0.5);
    const decoded = decodeURIComponent(uri.split(',')[1]);
    assert.doesNotMatch(decoded, /<script>/);
    assert.match(decoded, /&lt;script&gt;&amp;/);
});

test('pair-start notification fires with Moodle attendance link in Pro mode and opens on click', () => {
    const fired = [];
    const openedUrls = [];
    const now = new Date();
    const startDate = new Date(now.getTime() - 2 * 60 * 1000);
    const endDate = new Date(startDate.getTime() + 90 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${startDate.getFullYear()}-${pad(startDate.getMonth() + 1)}-${pad(startDate.getDate())}`;
    const timeRange = `${pad(startDate.getHours())}:${pad(startDate.getMinutes())} - ${pad(endDate.getHours())}:${pad(endDate.getMinutes())}`;

    function FakeNotification(title, options) {
        this.title = title;
        this.options = options;
        this.onclick = null;
        this.close = () => {};
        fired.push(this);
    }
    FakeNotification.permission = 'granted';

    const ctx = load('notifications.js', {
        desktopMode: false,
        notificationsEnabled: true,
        notificationAdvance: 10,
        notificationUnit: 'min',
        isProActive: true,
        moodleStats: [{
            id: 42,
            name: 'Операционные системы (ЛК)',
            attendance: [{ name: 'Посещаемость', url: 'https://do.sevsu.ru/mod/attendance/view.php?id=555' }],
        }],
        cachedSchedule: [{
            date: dateStr,
            n: 1,
            time_range: timeRange,
            lesson: 'Операционные системы',
            location: 'Г-301',
            teacher: 'Иванов И.И.',
        }],
        Notification: FakeNotification,
        advanceToMs: () => 10 * 60 * 1000,
        formatAdvanceText: () => '10 минут',
        getLocalDateStr: () => dateStr,
        localStorage: { getItem: () => null, setItem() {} },
        window: {
            isProActive: true,
            Notification: FakeNotification,
            focus() {},
            open(url) { openedUrls.push(url); },
        },
    });

    ctx.refreshNotifications();
    assert.equal(fired.length, 1);
    assert.equal(fired[0].title, 'Началась пара, не забудь отметиться');
    assert.match(fired[0].options.body, /https:\/\/do\.sevsu\.ru\/mod\/attendance\/view\.php\?id=555/);
    assert.equal(typeof fired[0].onclick, 'function');
    fired[0].onclick();
    assert.deepEqual(openedUrls, ['https://do.sevsu.ru/mod/attendance/view.php?id=555']);

    // Повторный вызов не дублирует уведомление
    ctx.refreshNotifications();
    assert.equal(fired.length, 1);
});

test('app-lock.js reports locked state, dismisses with never_ask, and allows prompt setup', async () => {
    const posts = [];
    const session = new Map();
    let lockedMeta = '1';
    const ctx = load('app-lock.js', {
        window: {
            sessionStorage: {
                getItem: (k) => session.get(k) || null,
                setItem: (k, v) => session.set(k, String(v)),
            },
        },
        sessionStorage: {
            getItem: (k) => session.get(k) || null,
            setItem: (k, v) => session.set(k, String(v)),
        },
        document: {
            querySelector: (sel) => (sel.includes('ezh-app-locked') ? { getAttribute: () => lockedMeta } : null),
            getElementById: (id) => {
                if (id === 'appLockNeverAskCheckbox') return { checked: true };
                return null;
            },
            addEventListener() {},
        },
        apiGet: async () => ({ enabled: false, never_ask: false }),
        apiPost: async (url, payload) => {
            posts.push({ url, payload });
            return { ok: true, json: async () => ({ success: true }) };
        },
    });

    assert.equal(ctx.window.isAppLocked(), true);
    lockedMeta = '0';
    assert.equal(ctx.window.isAppLocked(), false);

    await ctx.window.skipPromptLockSetup();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, '/api/lock/dismiss');
    assert.equal(posts[0].payload.never_ask, true);
    assert.equal(session.get('ezhLockPromptDismissed'), '1');
});

test('app-lock.js works with parsed-JSON apiPost for setup and disable without false errors', async () => {
    let lockEnabled = false;
    const makeInput = (val = '') => ({ value: val, focus() {}, select() {}, classList: makeEl().classList });
    const els = {
        appLockSettingsStatus: { textContent: '', className: '' },
        appLockSetupPanel: makeEl(),
        appLockManagePanel: makeEl(),
        appLockSettingsFeedback: makeEl(),
        appLockNeverAskNote: makeEl(),
        appLockSettingsNewPassword: makeInput('Pass1234'),
        appLockSettingsConfirmPassword: makeInput('Pass1234'),
        appLockCurrentPassword: makeInput('Pass1234'),
        appLockChangePassword: makeInput(''),
        appLockChangePasswordConfirm: makeInput(''),
    };
    const notifs = [];
    const ctx = load('app-lock.js', {
        window: {},
        document: {
            querySelector: () => null,
            getElementById: (id) => els[id] || null,
            addEventListener() {},
        },
        showUpdateNotification: (m) => notifs.push(m),
        apiGet: async (url) => {
            if (url === '/api/lock/status') return { enabled: lockEnabled, never_ask: false };
            return {};
        },
        apiPost: async (url, payload) => {
            // Имитируем реальный apiPost из api.js, который возвращает распарсенный JSON
            if (url === '/api/lock/setup') {
                lockEnabled = true;
                return { success: true, enabled: true, locked: false };
            }
            if (url === '/api/lock/disable') {
                if (payload.current_password !== 'Pass1234') {
                    const err = new Error('Неверный пароль (HTTP 401)');
                    err.status = 401;
                    err.response = { clone: () => ({ json: async () => ({ error: 'Неверный пароль' }) }) };
                    throw err;
                }
                lockEnabled = false;
                return { success: true, enabled: false, locked: false };
            }
            return { success: true };
        },
    });

    await ctx.window.submitAppLockSetupFromSettings();
    assert.equal(lockEnabled, true);
    assert.equal(els.appLockSettingsStatus.textContent, 'Включён');
    assert.equal(notifs.includes('Пароль при входе включён'), true);
    assert.match(els.appLockSettingsFeedback.textContent, /Пароль установлен/);

    els.appLockCurrentPassword.value = 'Pass1234';
    await ctx.window.submitAppLockDisable();
    assert.equal(lockEnabled, false);
    assert.equal(els.appLockSettingsStatus.textContent, 'Не задан');
    assert.equal(notifs.includes('Пароль при входе отключён'), true);
    assert.match(els.appLockSettingsFeedback.textContent, /Пароль отключён/);
});

test('notifications.js fires before-end notification when enabled and respects mode toggles', () => {
    const fired = [];
    const fixedNow = new Date(2026, 11, 19, 12, 0, 0);
    const startDate = new Date(fixedNow.getTime() - 87 * 60 * 1000);
    const endDate = new Date(fixedNow.getTime() + 3 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${startDate.getFullYear()}-${pad(startDate.getMonth() + 1)}-${pad(startDate.getDate())}`;
    const timeRange = `${pad(startDate.getHours())}:${pad(startDate.getMinutes())} - ${pad(endDate.getHours())}:${pad(endDate.getMinutes())}`;

    function FakeNotification(title, options) {
        this.title = title;
        this.options = options;
        fired.push(this);
    }
    FakeNotification.permission = 'granted';

    const FakeDate = class extends Date {
        constructor(...args) {
            if (args.length === 0) super(fixedNow.getTime());
            else super(...args);
        }
        static now() { return fixedNow.getTime(); }
    };

    const ctx = load('notifications.js', {
        Date: FakeDate,
        desktopMode: false,
        notificationsEnabled: true,
        notifBeforeEnabled: false,
        notifAtStartEnabled: false,
        notifBeforeEndEnabled: true,
        notifEndAdvance: 5,
        notifEndUnit: 'min',
        notificationAdvance: 10,
        notificationUnit: 'min',
        cachedSchedule: [{
            date: dateStr,
            n: 1,
            time_range: timeRange,
            lesson: 'Алгоритмы',
            location: 'А-101',
        }],
        Notification: FakeNotification,
        advanceToMs: (val, unit) => Number(val) * (unit === 'hour' ? 3600000 : 60000),
        formatAdvanceText: (val) => `${val} минут`,
        getLocalDateStr: () => dateStr,
        localStorage: { getItem: () => null, setItem() {} },
        window: { Notification: FakeNotification },
    });

    ctx.refreshNotifications();
    assert.equal(fired.length, 1);
    assert.equal(fired[0].title, 'До конца пары 5 минут');
    assert.match(fired[0].options.body, /Алгоритмы/);
});

test('settings HTML contains three notification modes, no Windows label, no desktopTrayHint, and Диаграмма hints', () => {
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    assert.equal(html.includes('settingsNotifBefore'), true);
    assert.equal(html.includes('settingsNotifAtStart'), true);
    assert.equal(html.includes('settingsNotifBeforeEnd'), true);
    assert.equal(html.includes('уведомления Windows'), false);
    assert.equal(html.includes('desktopTrayHint'), false);
    const widgetHints = html.match(/data-widget-hint="/g) || [];
    assert.equal(widgetHints.length >= 16, true);
    assert.match(html, /data-widget-hint="Диаграмма[^"]*">Остаток пар/);
    assert.match(html, /data-widget-hint="Диаграмма[^"]*">Статистика сдач/);
    assert.match(html, /data-widget-hint="Диаграмма[^"]*">Баллы по предмету/);
});

test('updateNotificationsHint stays hidden in desktop mode and when browser notifications are granted', () => {
    const hint = makeEl();
    hint.style.display = 'block';
    hint.textContent = 'old';
    const ctx = load('settings.js', {
        desktopMode: true,
        notificationsEnabled: true,
        document: {
            getElementById: (id) => (id === 'settingsNotifHint' ? hint : null),
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener() {},
        },
        window: {},
    });
    ctx.updateNotificationsHint();
    assert.equal(hint.style.display, 'none');
    assert.equal(hint.textContent, '');
});

test('notes settings popover shows visibility checkbox, first 10 chars, confirms deletion, and mounts in settingsModal', () => {
    const visibility = { 1: true, 2: false, 3: false };
    const storage = new Map([['noteTitle1', 'Очень длинное название заметки']]);
    const confirmCalls = [];
    let confirmResult = false;
    const makeDomNode = (tag = 'div', id = '') => {
        const children = [];
        const listeners = {};
        const node = {
            tagName: tag.toUpperCase(),
            id,
            className: '',
            textContent: '',
            title: '',
            value: '',
            checked: false,
            hidden: false,
            disabled: false,
            children,
            style: {},
            get innerHTML() { return ''; },
            set innerHTML(val) { if (val === '') children.length = 0; },
            classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
            setAttribute() {},
            contains: (el) => children.includes(el),
            appendChild(ch) { children.push(ch); ch.parentElement = node; return ch; },
            addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
            trigger(ev) { (listeners[ev] || []).forEach(fn => fn({ stopPropagation() {}, preventDefault() {}, key: 'Enter' })); },
            querySelector(sel) {
                if (!sel.startsWith('#')) return null;
                const target = sel.slice(1);
                if (this.id === target) return this;
                for (const c of children) {
                    const found = c.querySelector ? c.querySelector(sel) : null;
                    if (found) return found;
                }
                return null;
            },
        };
        return node;
    };

    const settingsModal = makeDomNode('div', 'settingsModal');
    const triggerEl = makeDomNode('div', 'notesSettingsTrigger');
    triggerEl.getBoundingClientRect = () => ({ left: 100, bottom: 200, top: 170 });
    const badge = makeDomNode('span', 'notesActiveCountBadge');
    const pop = makeDomNode('div', 'notesManagerPopover');
    pop.getBoundingClientRect = () => ({ width: 270, height: 150 });
    const counter = makeDomNode('span', 'notesPopoverCounter');
    const list = makeDomNode('div', 'notesPopoverList');
    const addBtn = makeDomNode('button', 'notesPopoverAddBtn');
    const titleInput = makeDomNode('input', 'notesPopoverNewTitle');
    pop.appendChild(counter);
    pop.appendChild(list);
    pop.appendChild(titleInput);
    pop.appendChild(addBtn);
    settingsModal.appendChild(pop);

    const els = {
        settingsModal,
        notesSettingsTrigger: triggerEl,
        notesActiveCountBadge: badge,
        notesManagerPopover: pop,
    };
    const ctx = load('settings.js', {
        getNoteWidgetVisibility: (i) => !!visibility[i],
        setNoteWidgetVisibility: (i, v) => { visibility[i] = !!v; },
        confirm: (msg) => { confirmCalls.push(msg); return confirmResult; },
        showWidgetMiniCal: false, showWidgetGlobal: false, showWidgetLabs: false,
        showWidgetSuggestions: false, showWidgetPacing: false, showWidgetWeather: false,
        showWidgetRoom: false, showWidgetTeachingLoad: false, showWidgetRoomOccupancy: false,
        showWidgetLabsPro: false, showWidgetMoodleAvg: false, showWidgetMoodleSubj: false, showWidgetAttendance: false,
        isTeacherRole: () => false,
        isMoodleProPersisted: () => false,
        localStorage: {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: (k) => storage.delete(k),
        },
        document: {
            body: makeDomNode('body'),
            createElement: (tag) => makeDomNode(tag),
            getElementById: (id) => els[id] || null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener() {},
        },
        window: { isProActive: false, innerWidth: 1200, innerHeight: 800 },
        requestAnimationFrame: null,
    });

    ctx.showNotesHoverPopover();
    assert.equal(settingsModal.children.includes(pop), true);
    assert.equal(badge.textContent, '1 / 10');
    assert.equal(list.children.length, 1);
    // [0] checkbox видимости слева, [1] название (10 символов), [2] крестик
    assert.equal(list.children[0].children[0].type, 'checkbox');
    assert.equal(list.children[0].children[0].checked, true);
    assert.equal(list.children[0].children[1].textContent, 'Очень длин');

    ctx.addNoteFromSettings('Лабораторные работы');
    assert.equal(visibility[2], true);
    assert.equal(badge.textContent, '2 / 10');
    assert.equal(list.children.length, 2);
    assert.equal(list.children[1].children[1].textContent, 'Лабораторн');

    // Снятие галочки слева скрывает виджет, но оставляет заметку в списке
    list.children[1].children[0].checked = false;
    list.children[1].children[0].trigger('change');
    assert.equal(visibility[2], false);
    assert.equal(badge.textContent, '2 / 10');

    // Отказ в подтверждении удаления сохраняет заметку
    list.children[0].children[2].trigger('click');
    assert.equal(confirmCalls[0], 'Вы действительно хотите удалить эту заметку и все ее содержимое?');
    assert.equal(badge.textContent, '2 / 10');

    // Подтверждение удаления полностью удаляет заметку
    confirmResult = true;
    list.children[0].children[2].trigger('click');
    assert.equal(badge.textContent, '1 / 10');
    assert.equal(storage.has('noteTitle1'), false);
    assert.equal(storage.get('noteCreated1'), '0');
});

test('Pro labs chart draws a visible fallback ring when counts are zero', () => {
    let createdConfig = null;
    const ctxEl = {
        width: 0,
        height: 0,
        style: {},
        parentElement: { clientWidth: 200, clientHeight: 160 },
        getContext: () => ({}),
    };
    const avgEl = makeEl();
    const selEl = makeEl();
    selEl.innerHTML = '';
    const stats = [{ id: 1, name: 'История', assignments: [] }];
    const ctx = load('moodle-pro.js', {
        cachedSchedule: [{ date: '2026-10-01', lesson: 'История', type_name: 'ЛК' }],
        globalLabChartPro: null,
        Chart: function (c, cfg) { createdConfig = cfg; this.canvas = ctxEl; this.data = cfg.data; this.options = cfg.options; this.update = () => {}; this.resize = () => {}; this.destroy = () => {}; },
        getThemeColor: (_v, fb) => fb,
        isCourseInCurrentSchedule: () => true,
        isCourseForcedDone: () => false,
        getCourseSubjectKeys: () => ['История (ЛК)'],
        isInCurrentSemester: () => true,
        window: {},
        document: {
            getElementById: (id) => {
                if (id === 'labStatsChartPro') return ctxEl;
                if (id === 'proAvgGradeText') return avgEl;
                if (id === 'proSubjectSelect') return selEl;
                return null;
            },
            querySelectorAll: () => [],
            addEventListener() {},
        },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    });

    vm.runInContext(`moodleStats = ${JSON.stringify(stats)}`, ctx);
    ctx.window.isProActive = true;
    ctx.window.hasLoadedMoodleStats = true;
    ctx.renderProWidgets();
    assert.ok(createdConfig);
    assert.deepEqual(Array.from(createdConfig.data.datasets[0].data), [1]);
    assert.deepEqual(Array.from(createdConfig.data.labels), ['Нет данных']);
});

test('_collectProLabStats counts course assignments without schedule ЛЗ/ПЗ and avoids double-counting', () => {
    const stats = [{
        id: 55,
        name: 'Алгоритмы и структуры данных',
        assignments: [
            { id: '1', type: 'assign', name: 'ЛР 1', status: 'Сдано', grade_num: 10 },
            { id: '2', type: 'assign', name: 'ЛР 2', status: 'На проверке', grade_num: null },
            { id: '3', type: 'assign', name: 'ЛР 3', status: 'Не сдано', grade_num: null },
        ],
    }];
    const ctx = load('moodle-pro.js', {
        cachedSchedule: [
            { date: '2026-10-01', lesson: 'Алгоритмы и структуры данных', type_name: 'ЛК' },
        ],
        window: {},
        document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    });
    vm.runInContext(`moodleStats = ${JSON.stringify(stats)}`, ctx);
    const collected = ctx._collectProLabStats();
    assert.equal(collected.totals.done, 1);
    assert.equal(collected.totals.attached, 1);
    assert.equal(collected.totals.remaining, 1);
});

test('loadMoodleStats reloads on 423 Locked and restores offline cache on 401', async () => {
    let reloaded = false;
    const storage = new Map();
    let fetchMode = 'ok';
    const ctx = load('moodle-pro.js', {
        fetch: async () => {
            if (fetchMode === '423') {
                return { ok: false, status: 423, json: async () => ({ error: 'Приложение заблокировано. Введите пароль.', locked: true }) };
            }
            if (fetchMode === '401') {
                return { ok: false, status: 401, json: async () => ({ error: 'Сессия устарела' }) };
            }
            return {
                ok: true,
                status: 200,
                json: async () => ({ data: [{ id: 1, name: 'Физика', assignments: [] }], timestamp: 1700000000 }),
            };
        },
        authHeaders: () => ({}),
        window: { location: { reload() { reloaded = true; } } },
        document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
        localStorage: {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: (k) => storage.delete(k),
        },
    });

    await ctx.loadMoodleStats(false);
    assert.equal(storage.has('moodleOfflineStatsCache_v1'), true);

    vm.runInContext('moodleStats = []', ctx);
    fetchMode = '401';
    await ctx.loadMoodleStats(false);
    assert.equal(vm.runInContext('moodleStats.length', ctx), 1);

    fetchMode = '423';
    await ctx.loadMoodleStats(false);
    assert.equal(reloaded, true);
});

test('Pro Subject Grades layout clamps horizontal width and isolates chart box height; tabular mode is renamed', () => {
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'static', 'css', 'fixes.css'), 'utf8');
    assert.equal(html.includes('Табличный режим пар'), true);
    assert.equal(html.includes('Развёрнутый режим пар'), false);
    assert.equal(html.includes('pro-subject-chart-box'), true);
    assert.equal(html.includes('pro-subject-select'), true);
    assert.match(css, /\.pro-subject-select\s*\{[^}]*width:\s*0;/);
    assert.match(css, /\.pro-subject-chart-box\s*\{[^}]*overflow:\s*hidden;/);
});

test('tabular empty slot shows clean + without circle ring and shows Предложение tab for PZ/LZ', () => {
    const calCtx = load('calendar.js', {
        expandPairsMode: true,
        cachedSchedule: [
            { date: '2026-12-14', n: 1, time_range: '08:30 - 10:00', lesson: 'Математика', teacher: 'Иванов И.И.', teacher_slug: 'ivanov' },
            { date: '2026-12-15', n: 2, time_range: '10:10 - 11:40', lesson: 'Физика', teacher: 'Петров П.П.', teacher_slug: 'petrov' },
        ],
        _renderPairCard: () => '<div>pair</div>',
        _safePairTime: () => '08:30',
        escapeHtml: (v) => String(v),
        window: { addEventListener() {} },
        document: { getElementById: () => null, querySelectorAll: () => [] },
    });
    const html = calCtx._renderDayColumn(
        '2026-12-14', 'ПН, 14 ДЕК', false, [],
        [{ date: '2026-12-14', n: 1, time_range: '08:30 - 10:00', lesson: 'Математика' }],
        false, [1, 2]
    );
    assert.match(html, /pair-add-slot/);
    assert.doesNotMatch(html, /has-suggestion-ring/);

    const csEls = makeDom();
    csEls.csTypeSuggestionWrap = makeEl();
    csEls.csTypeSuggestion = makeEl();
    csEls.csSuggestionPanel = makeEl();
    csEls.csSuggestionList = { innerHTML: '' };
    csEls.csStandardFieldsWrap = makeEl();
    csEls.csSaveBtn = makeEl();
    const csCtx = load('custom-schedule.js', {
        cachedSchedule: [
            { date: '2026-12-14', n: 1, time_range: '08:30 - 10:00', lesson: 'Математика', teacher: 'Иванов И.И.', teacher_slug: 'ivanov' },
        ],
        teacherSchedulesCache: {
            ivanov: [
                { date: '2026-12-14', n: 2, time_range: '10:10 - 11:40', lesson: 'Математика', type_name: 'ПЗ', teacher: 'Иванов И.И.', location: 'А-12', groups: ['ИИ-11'] },
                { date: '2026-12-14', n: 2, time_range: '10:10 - 11:40', lesson: 'Лекция по истории', type_name: 'ЛК', teacher: 'Иванов И.И.', location: 'Б-5', groups: ['ИИ-12'] },
            ],
        },
        trackedTeachers: [],
        document: { getElementById: (id) => csEls[id] || null, querySelectorAll: () => [] },
        bootstrap: { Modal: class { static getInstance() { return null; } show() {} hide() {} } },
    });

    const list = csCtx.getTableSlotSuggestions('2026-12-14', 2);
    assert.equal(list.length, 1);
    assert.equal(list[0].type_name, 'ПЗ');
    assert.equal(list[0].teacher, 'Иванов И.И.');

    csCtx.openCustomScheduleModal('2026-12-14', null, 2);
    assert.equal(csEls.csTypeSuggestionWrap.style.display, '');
    assert.match(csEls.csSuggestionList.innerHTML, /Иванов И\.И\./);
    assert.match(csEls.csSuggestionList.innerHTML, /Математика/);
    assert.doesNotMatch(csEls.csSuggestionList.innerHTML, /10:10 - 11:40|🕒|👨‍🏫|📍|👥|Лекция по истории/);

    const tplHtml = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    assert.match(tplHtml, /<label class="form-check-label small fw-bold" for="csTypeSuggestion">Предложение<\/label>/);

    csEls.csTypeSuggestion.checked = true;
    csCtx.toggleCsFields(false);
    assert.equal(csEls.csSuggestionPanel.style.display, 'block');
    assert.equal(csEls.csStandardFieldsWrap.style.display, 'none');
});

test('sleep-mode spawns 7 hedgehogs gradually (20s then +5s), supports curl sleep, edge peek, logo greet, conga, weather & theme reactions', async () => {
    let nextTimerId = 1;
    const timers = new Map();
    const clearedTimers = [];
    const fakeSetTimeout = (fn, delay = 0) => {
        const id = nextTimerId++;
        timers.set(id, { fn, delay });
        return id;
    };
    const fakeClearTimeout = (id) => {
        if (timers.has(id)) {
            timers.delete(id);
            clearedTimers.push(id);
        }
    };

    const classSet = (initial = []) => {
        const s = new Set(initial);
        return {
            add: (...cls) => cls.forEach(c => s.add(c)),
            remove: (...cls) => cls.forEach(c => s.delete(c)),
            toggle: (c, force) => (force === undefined ? (s.has(c) ? s.delete(c) : s.add(c)) : (force ? s.add(c) : s.delete(c))),
            contains: (c) => s.has(c),
        };
    };

    const makeNode = (tag = 'div') => {
        const node = {
            tagName: tag.toUpperCase(),
            id: '',
            className: '',
            classList: classSet(),
            style: {
                setProperty(k, v) { this[k] = v; },
                removeProperty(k) { delete this[k]; },
            },
            children: [],
            parentElement: null,
            innerHTML: '',
            textContent: '',
            appendChild(child) {
                child.parentElement = node;
                node.children.push(child);
                return child;
            },
            removeChild(child) {
                const idx = node.children.indexOf(child);
                if (idx >= 0) node.children.splice(idx, 1);
                child.parentElement = null;
                return child;
            },
            remove() {
                if (node.parentElement) node.parentElement.removeChild(node);
            },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            closest() { return null; },
            getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80 }; },
        };
        return node;
    };

    let openModals = [];
    let currentTheme = 'light';
    const docListeners = {};
    const bodyEl = makeNode('body');
    bodyEl.scrollWidth = 1280;
    bodyEl.scrollHeight = 900;
    const stageNodes = [];
    bodyEl.appendChild = (child) => {
        child.parentElement = bodyEl;
        stageNodes.push(child);
        return child;
    };

    const dayColNode = makeNode('div');
    dayColNode.classList.add('day-col');
    dayColNode.closest = (sel) => (sel.includes('.day-col') ? dayColNode : null);

    const scheduleCardNode = makeNode('div');
    scheduleCardNode.classList.add('schedule-item');
    scheduleCardNode.getBoundingClientRect = () => ({ left: 40, top: 60, right: 200, bottom: 140, width: 160, height: 80 });
    scheduleCardNode.closest = (sel) => (sel.includes('.schedule-item') ? scheduleCardNode : null);

    let canvasStrokeCount = 0;
    let canvasClearCount = 0;
    const makeCanvasCtx = () => ({
        setTransform() {},
        clearRect() { canvasClearCount++; },
        createRadialGradient() { return { addColorStop() {} }; },
        beginPath() {},
        roundRect() {},
        rect() {},
        stroke() { canvasStrokeCount++; },
        lineWidth: 1,
        strokeStyle: '',
    });

    const documentMock = {
        hidden: false,
        body: bodyEl,
        documentElement: { getAttribute: (k) => (k === 'data-theme' ? currentTheme : null) },
        createElement: (tag) => {
            const n = makeNode(tag);
            if (tag === 'canvas') n.getContext = () => makeCanvasCtx();
            return n;
        },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: (sel) => {
            if (sel === '.modal.show') return openModals;
            if (sel.includes('.schedule-item')) return [scheduleCardNode, dayColNode];
            return [];
        },
        addEventListener: (ev, fn) => {
            docListeners[ev] = docListeners[ev] || [];
            docListeners[ev].push(fn);
        },
        removeEventListener: () => {},
        elementFromPoint: () => { throw new Error('elementFromPoint should not be called by firefly glow'); },
    };

    let nextRafId = 1;
    let fakeNow = 1000;
    const rafCallbacks = new Map();
    const win = { innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 0 };
    class MockDate extends Date {
        static now() { return fakeNow; }
    }
    const sleepCtx = load('sleep-mode.js', {
        window: win,
        document: documentMock,
        Date: MockDate,
        localStorage: { getItem: () => 'true' },
        setTimeout: fakeSetTimeout,
        clearTimeout: fakeClearTimeout,
        setInterval: () => 9999,
        clearInterval: () => {},
        requestAnimationFrame: (fn) => {
            const id = nextRafId++;
            rafCallbacks.set(id, fn);
            return id;
        },
        cancelAnimationFrame: (id) => { rafCallbacks.delete(id); },
        performance: { now: () => fakeNow },
        weatherData: { days: [{ icon: '🌧️', condition: 'Дождь' }] },
        weatherDayOffset: 0,
    });

    // Attach window props returned on ctx.window
    const meta = win._sleepModeMeta;
    assert.ok(meta);
    assert.equal(meta.IDLE_MS, 20000);
    assert.equal(meta.SPAWN_STEP_MS, 5000);
    assert.equal(meta.CONGA_AFTER_SLEEP_MS, 160000);
    const pack = meta.getPack();
    assert.equal(pack.length, 7);
    assert.equal(pack[6].palette, 'lavender');
    assert.equal(pack[6].prop, 'berry');

    // Fireflies strictly only on dark / oled / oled-warm themes (NOT light theme even at night)
    currentTheme = 'light';
    assert.equal(meta.isDarkOrNightMode(), false);
    currentTheme = 'forest';
    assert.equal(meta.isDarkOrNightMode(), false);
    currentTheme = 'oled';
    assert.equal(meta.isDarkOrNightMode(), true);
    currentTheme = 'oled-warm';
    assert.equal(meta.isDarkOrNightMode(), true);
    currentTheme = 'dark';
    assert.equal(meta.isDarkOrNightMode(), true);
    assert.equal(meta.getCurrentWeatherInfo().kind, 'rain');
    sleepCtx.weatherData.days[0] = { icon: '❄️', condition: 'Снег' };
    assert.equal(meta.getCurrentWeatherInfo().kind, 'snow');

    // shouldIgnoreWake allows settingsModal and moodleModal for doEdgePeek, blocks others & app-locked
    openModals = [{ id: 'settingsModal' }];
    assert.equal(meta.shouldIgnoreWake(), false);
    openModals = [{ id: 'moodleModal' }];
    assert.equal(meta.shouldIgnoreWake(), false);
    openModals = [{ id: 'groupSetupModal' }];
    assert.equal(meta.shouldIgnoreWake(), true);
    openModals = [];
    bodyEl.classList.add('app-locked');
    assert.equal(meta.shouldIgnoreWake(), true);
    bodyEl.classList.remove('app-locked');

    // Verify gradual spawn delays (20s idle, then 0, 5000, 10000, ..., 30000)
    (docListeners.DOMContentLoaded || []).forEach(fn => fn());
    const idleEntry = Array.from(timers.entries()).find(([, v]) => v.delay === 20000);
    assert.ok(idleEntry, 'idle timer should be scheduled for 20000ms');
    timers.delete(idleEntry[0]);
    idleEntry[1].fn();

    const spawnEntries = Array.from(timers.entries()).sort((a, b) => a[1].delay - b[1].delay);
    assert.deepEqual(spawnEntries.map(([, v]) => v.delay), [0, 5000, 10000, 15000, 20000, 25000, 30000]);

    // Trigger only first two hedgehogs (0ms and 5000ms), then wake -> remaining 5 timers cancelled
    spawnEntries[0][1].fn();
    spawnEntries[1][1].fn();
    timers.delete(spawnEntries[0][0]);
    timers.delete(spawnEntries[1][0]);

    assert.equal(stageNodes[0].children.length, 3); // sparksContainer + 2 spawned hedgehogs
    const hh1Node = stageNodes[0].children[1];
    assert.match(hh1Node.children[0].children[0].innerHTML, /hh-ball-wrap/);
    assert.match(hh1Node.children[0].children[0].innerHTML, /hh-ball-body/);
    const ffNode = hh1Node.children.find(c => c.className === 'hh-firefly');
    assert.ok(ffNode, 'dark theme hedgehog should have a firefly element');
    assert.match(ffNode.innerHTML, /hh-firefly-wing/);
    assert.match(ffNode.innerHTML, /hh-firefly-halo/);
    assert.match(ffNode.innerHTML, /hh-firefly-core/);
    const tr0 = ffNode.style.transform;
    const stepRafs = (dtMs) => {
        fakeNow += dtMs;
        const list = Array.from(rafCallbacks.entries());
        rafCallbacks.clear();
        list.forEach(([, fn]) => fn(fakeNow));
    };
    // Step movement onto visible viewport and verify GPU canvas border glow runs with zero elementFromPoint calls
    win.scrollX = 0;
    win.scrollY = 0;
    win.innerWidth = 2000;
    win.innerHeight = 2000;
    scheduleCardNode.offsetParent = bodyEl;
    dayColNode.offsetParent = bodyEl;
    dayColNode.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 });
    scheduleCardNode.getBoundingClientRect = () => ({ left: 10, top: 10, right: 160, bottom: 120, width: 150, height: 110 });
    stepRafs(200);
    stepRafs(250);
    stepRafs(250);
    assert.notEqual(ffNode.style.transform, tr0);
    const glowCanvasNode = stageNodes.find(c => c.className === 'hh-firefly-glow-canvas');
    assert.ok(glowCanvasNode, 'body should mount GPU glow canvas');
    assert.ok(canvasClearCount > 0);
    assert.equal(dayColNode.classList.contains('hh-firefly-lit'), false);
    assert.equal(scheduleCardNode.classList.contains('hh-firefly-lit'), false);

    win.stopSleepMode();
    await Promise.resolve();
    assert.ok(clearedTimers.includes(spawnEntries[2][0]));
    assert.ok(clearedTimers.includes(spawnEntries[6][0]));

    // Check CSS & templates invariants
    const css = fs.readFileSync(path.join(ROOT, 'static', 'css', 'sleep-mode.css'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'static', 'js', 'sleep-mode.js'), 'utf8');
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    assert.match(css, /@keyframes calendarHop/);
    assert.match(css, /\.hh-firefly-glow-canvas/);
    assert.doesNotMatch(css, /\.hh-firefly-lit::after/);
    assert.match(css, /\.hh-sleep\.bumping/);
    assert.match(css, /\.hh-sleep\.sitting\.catching-breath/);
    assert.match(css, /\.hh-sleep\.rolling-down/);
    assert.match(css, /\.curled-sleeping/);
    assert.match(css, /\.hh-zzz/);
    assert.match(css, /\.hh-pillow/);
    assert.match(css, /\.hh-umbrella/);
    assert.match(css, /\.hh-firefly/);
    assert.match(css, /\.hh-firefly-wing/);
    assert.match(css, /\.hh-firefly-halo/);
    assert.match(css, /\.hh-firefly-core/);
    assert.match(css, /\.hh-firefly-dust/);
    assert.match(css, /\.conga-dancing/);
    assert.match(js, /const FIREFLY_GLOW_RADIUS = 125/);
    assert.match(js, /'\.schedule-item, \.widget-card, \.day-col,/);
    assert.match(js, /async function handleBumpPair/);
    assert.match(js, /function hedgehogBallSVG/);
    assert.match(js, /dy > 55 && dy > Math\.abs\(dx\) \* 0\.4[\s\S]*Math\.random\(\) < 0\.1/);
    assert.match(js, /async function doCurlSleep/);
    assert.match(js, /async function doEdgePeek/);
    assert.match(js, /async function doGreetLogo/);
    assert.match(js, /async function maybeRunCongaDance/);
    assert.match(js, /async function doWeatherReaction/);
    assert.doesNotMatch(html, /sleepModeStyle|quietSleepToggle/i);
});

test('saveFriend normalizes Unicode dashes, reports 423 clearly, and survives localStorage failure', async () => {
    const els = {
        friendName: { value: 'Иван' },
        friendGroup: { value: 'ИИ/б\u201324\u20141\u2013о\u00a0' },
        friendSubgroup: { value: '0' },
        friendCategory: { value: '' },
        groupSelect: { value: '' },
        subgroupSelect: { value: '0' },
        addFriendModal: { addEventListener() {} },
        friendTogglesDropdown: { innerHTML: '' },
        friendsCalendarSection: { style: {} },
        friendsCalendar: { innerHTML: '', style: {} },
        friendsContainer: { innerHTML: '', style: {} },
        friendsLoader: { style: {} },
    };
    const alerts = [];
    let lastCreatePayload = null;
    let createErr = null;
    let loadFriendsCalled = 0;

    const ctx = load('friends.js', {
        document: {
            getElementById: (id) => els[id] || null,
            querySelectorAll: () => [],
            addEventListener() {},
        },
        alert: (m) => alerts.push(m),
        confirm: () => true,
        ensureGroupsLoaded: async () => {},
        validGroups: new Set(['ИИ/Б-24-1-О']),
        allGroups: ['ИИ/б-24-1-о'],
        editingFriendId: null,
        friendsList: [],
        friendsSchedules: {},
        visibleFriends: new Set(),
        customCategories: [],
        saveVisibleFriends: () => { throw new Error('QuotaExceeded'); },
        localStorage: { getItem: () => '[]', setItem() {} },
        apiLoadFriends: async () => { loadFriendsCalled++; return []; },
        apiCreateFriend: async (p) => {
            if (createErr) throw createErr;
            lastCreatePayload = p;
            return { id: 42 };
        },
        apiUpdateFriend: async () => ({ success: true }),
        apiAddCustomGroup: async () => ({ success: true }),
        fetchAllFriendsSchedules: async () => {},
        escapeHtml: (v) => String(v),
        escapeAttr: (v) => String(v),
        escapeJsString: (v) => String(v),
        bootstrap: { Modal: { getInstance: () => ({ hide() {} }) } },
        console: { error() {}, warn() {} },
    });

    await ctx.saveFriend();
    assert.equal(lastCreatePayload.group, 'ИИ/б-24-1-о');
    assert.equal(loadFriendsCalled, 1);
    assert.equal(alerts.length, 0);

    createErr = Object.assign(new Error('Приложение заблокировано'), { status: 423 });
    els.friendName.value = 'Иван';
    els.friendGroup.value = 'ИИ/б-24-1-о';
    await ctx.saveFriend();
    assert.match(alerts[0], /заблокировано/i);
});

test('suggestions widget handles parens in subject name, empty labItems array, en-dash range, >14d fallback, and weather FX classes', async () => {
    const contentEl = { innerHTML: '', classList: makeEl().classList };
    const navRow = { style: { display: '' } };
    const counter = { textContent: '' };
    const onlyOwnToggle = { checked: true };
    const ctx = load('widgets-suggestions.js', {
        document: {
            getElementById: (id) => {
                if (id === 'suggestionsContent') return contentEl;
                if (id === 'suggestionsNavRow') return navRow;
                if (id === 'suggestionsCounter') return counter;
                if (id === 'groupSelect') return { value: 'ПИН/б-24-1-о' };
                if (id === 'suggestOnlyOwnGroups') return onlyOwnToggle;
                if (id === 'widgetSuggestionsCard') return makeEl();
                return null;
            },
        },
        cachedLabs: {
            'Моделирование (базовый курс) (ЛЗ)': { completed: 1, total: 3 },
        },
        cachedSubjectSettings: {},
        cachedSchedule: [
            {
                date: '2027-01-12',
                n: 2,
                time_range: '10:10–11:40',
                lesson: 'Моделирование (базовый курс)',
                type_name: 'ЛЗ',
                teacher: 'Иванов И.И.',
                location: 'А-101',
            },
        ],
        apiLoadLabItems: async () => ({ 'Моделирование (базовый курс) (ЛЗ)': [] }),
        getLocalDateStr: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        formatDateRu: (s) => s,
        escapeHtml: (v) => String(v),
    });

    await ctx.renderSuggestions(true, new Date(2026, 11, 19, 10, 0, 0));
    assert.match(contentEl.innerHTML, /2027-01-12/);
    assert.match(contentEl.innerHTML, /ЛР 2 и 3/);
    assert.doesNotMatch(contentEl.innerHTML, /Будущих пар по этому предмету больше нет/);

    const css = fs.readFileSync(path.join(ROOT, 'static', 'css', 'sleep-mode.css'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'static', 'js', 'sleep-mode.js'), 'utf8');
    assert.match(css, /\.hh-weather-temp/);
    assert.match(css, /\.hh-umbrella-sway/);
    assert.match(css, /\.hh-rain-splash/);
    assert.match(css, /\.hh-wind-line/);
    assert.match(css, /\.hh-sunglasses/);
    assert.match(js, /SUNGLASSES_SVG/);
    assert.match(js, /hh-weather-card-react/);
});

test('updater.js renders available update banner, respects dismissed version, and keeps HTML controls present', async () => {
    const makeBannerEl = () => {
        const s = new Set(['d-none']);
        return Object.assign(makeEl(), {
            classList: {
                contains: (c) => s.has(c),
                add: (...cs) => cs.forEach(c => s.add(c)),
                remove: (...cs) => cs.forEach(c => s.delete(c)),
                toggle: (c, force) => (force === undefined ? (s.has(c) ? s.delete(c) : s.add(c)) : (force ? s.add(c) : s.delete(c))),
            },
        });
    };
    const els = {
        updaterStatusBadge: makeEl(),
        updaterStatusInfo: makeEl(),
        updaterCurrentVersion: makeEl(),
        updaterRepoInput: Object.assign(makeEl(), { value: '', dataset: {}, addEventListener() {} }),
        updaterAutoCheck: makeEl(),
        updaterProgressWrap: makeEl(),
        updaterProgressBar: makeEl(),
        updaterActionBtn: makeEl(),
        updaterReleaseLink: makeEl(),
        appUpdateBanner: makeBannerEl(),
        appUpdateBannerTitle: makeEl(),
        appUpdateBannerBody: makeEl(),
        appUpdateBannerAction: makeEl(),
    };
    const statusResp = {
        ok: true,
        configured: true,
        repo: 'owner/ezh',
        auto_check: true,
        dismissed_version: '',
        current_version: '3.7.0',
        latest_version: '3.8.0',
        update_available: true,
        state: 'available',
        changelog: 'Новый модуль обновлений',
        release_url: 'https://github.com/owner/ezh/releases/tag/v3.8.0',
        can_self_install: true,
        percent: 0,
    };
    const postCalls = [];
    const win = {};
    load('updater.js', {
        window: win,
        document: {
            activeElement: null,
            getElementById: (id) => els[id] || null,
            querySelector: () => null,
            addEventListener() {},
        },
        apiGet: async () => statusResp,
        apiPost: async (u, p) => { postCalls.push({ u, p }); return statusResp; },
        setTimeout: () => 1,
        setInterval: () => 1,
        clearInterval: () => {},
        alert: () => {},
        console: { error() {}, warn() {} },
    });

    await win.refreshUpdateStatus(true);
    assert.equal(els.updaterStatusBadge.textContent, 'Доступно v3.8.0');
    assert.equal(els.appUpdateBanner.classList.contains('d-none'), false);
    assert.equal(els.appUpdateBannerTitle.textContent, 'Доступно обновление v3.8.0');
    assert.equal(els.appUpdateBannerAction.textContent, 'Обновить');

    await win.dismissUpdateBanner();
    assert.equal(els.appUpdateBanner.classList.contains('d-none'), true);
    assert.equal(postCalls[0].u, '/api/update/config');
    assert.equal(postCalls[0].p.dismissed_version, '3.8.0');

    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    assert.match(html, /id="updaterSettingsGroup"/);
    assert.match(html, /id="appUpdateBanner"/);
    assert.match(html, /\/static\/js\/updater\.js/);
});

test('apiFetch reloads once on HTTP 423 Locked and guards against reload loop', async () => {
    let reloads = 0;
    const logs = [];
    const sess = new Map();
    const win = {
        location: { href: 'http://127.0.0.1:5000/', reload() { reloads += 1; } },
        sessionStorage: {
            getItem: (k) => (sess.has(k) ? sess.get(k) : null),
            setItem: (k, v) => sess.set(k, String(v)),
        },
        ezhDevLog: (level, source, msg) => logs.push({ level, source, msg }),
    };
    const ctx = load('api.js', {
        window: win,
        fetch: async () => ({
            ok: false,
            status: 423,
            clone() {
                return { json: async () => ({ error: 'Приложение заблокировано. Введите пароль.', locked: true }) };
            },
        }),
    });

    await assert.rejects(() => ctx.apiFetch('/api/tasks?start=2026-12-21&end=2026-12-27'), (e) => e.status === 423 && e.locked === true);
    await assert.rejects(() => ctx.apiFetch('/api/autostart'), (e) => e.status === 423 && e.locked === true);
    assert.equal(reloads, 1);
    assert.equal(logs.filter((l) => l.level === 'warn' && l.source === 'lock').length, 1);
    assert.equal(logs.filter((l) => l.level === 'error' && l.source === 'api').length, 0);

    // Новая загрузка страницы сразу после перезагрузки: cooldown защищает от бесконечного цикла
    let reloads2 = 0;
    const ctx2 = load('api.js', {
        window: {
            location: { href: 'http://127.0.0.1:5000/', reload() { reloads2 += 1; } },
            sessionStorage: win.sessionStorage,
        },
        fetch: async () => ({
            ok: false,
            status: 423,
            clone() {
                return { json: async () => ({ error: 'Приложение заблокировано. Введите пароль.', locked: true }) };
            },
        }),
    });
    await assert.rejects(() => ctx2.apiFetch('/api/autostart'), (e) => e.status === 423);
    assert.equal(reloads2, 0);
});

test('search indexes all settings including dark special themes, OLED, backup, lock, updater, and dev mode', () => {
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    let devEnabled = false;
    const ctx = load('search.js', {
        isDevModeEnabled: () => devEnabled,
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    });
    const mustFind = [
        'лимон', 'лаван', 'осень', 'oled emerald', 'oled rose',
        'резервная копия', 'экспорт', 'пароль', 'обновления', 'автопроверка',
        'своя тема', 'стикеры', 'фото', 'запускать при включении',
        'уведомление до конца', 'формат статус', 'режим работы',
    ];
    for (const q of mustFind) {
        const res = ctx._searchSettings(q);
        assert.ok(res.length > 0, `settings search must find "${q}"`);
    }
    assert.equal(ctx._searchSettings('разработчик').length, 0);
    devEnabled = true;
    assert.ok(ctx._searchSettings('разработчик').length > 0);
    // Проверяем, что все явные target ID существуют в index.html
    const explicit = vm.runInContext('SEARCHABLE_SETTINGS', ctx);
    for (const s of explicit) {
        if (s.target) {
            assert.ok(html.includes(`id="${s.target}"`), `missing target id="${s.target}" in index.html`);
        }
        if (s.targetSelector) {
            const m = s.targetSelector.match(/data-theme-id="([^"]+)"/);
            if (m) assert.ok(html.includes(`data-theme-id="${m[1]}"`), `missing theme button ${m[1]}`);
        }
    }
});

test('dev-mode records full user actions, fetch calls, console.info/log, and masks passwords', async () => {
    const listeners = {};
    const docListeners = {};
    const win = {
        location: { href: 'http://127.0.0.1:5000/' },
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        fetch: async () => ({ status: 200, ok: true }),
    };
    const doc = {
        visibilityState: 'visible',
        documentElement: { getAttribute: () => 'forest-dark' },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: (ev, fn) => { docListeners[ev] = fn; },
    };
    const sess = new Map();
    const ctx = load('dev-mode.js', {
        window: win,
        document: doc,
        sessionStorage: {
            getItem: (k) => (sess.has(k) ? sess.get(k) : null),
            setItem: (k, v) => sess.set(k, String(v)),
        },
        localStorage: { getItem: () => '1', setItem() {}, removeItem() {} },
        console: { error() {}, warn() {}, info() {}, log() {} },
        setTimeout: () => 1,
        clearTimeout: () => {},
    });

    assert.equal(typeof win.fetch.__ezhWrapped, 'boolean');
    await win.fetch('/api/tasks?token=SECRET123&start=2026-12-21');
    docListeners.change({ target: { tagName: 'INPUT', id: 'appLockSettingsNewPassword', type: 'password', value: 'MySuperSecret' } });
    docListeners.click({ target: { closest: () => ({ tagName: 'BUTTON', id: 'refreshBtn', textContent: 'Обновить', getAttribute: () => null, closest: () => null }) } });

    const stored = [];
    win.ezhDevLog = ctx.window.ezhDevLog;
    const raw = Array.from(sess.values());
    assert.ok(ctx.window.ezhDevLog);
    // Сбрасываем буфер через clear? Проверим через copyDevLogs
    let copied = '';
    ctx.navigator = { clipboard: { writeText: async (t) => { copied = t; } } };
    await ctx.window.copyDevLogs();
    assert.ok(copied.includes('GET /api/tasks?token=***&start=2026-12-21 → HTTP 200'), copied);
    assert.ok(copied.includes('[ACTION] [ui.change] input#appLockSettingsNewPassword = ***'), copied);
    assert.ok(!copied.includes('MySuperSecret'), 'password leaked into dev logs!');
    assert.ok(!copied.includes('SECRET123'), 'token leaked into dev logs!');
    assert.ok(copied.includes('[ACTION] [ui.click] button#refreshBtn'), copied);
});

test('new-year mode toggles attribute, snow canvas, countdown, Santa hats, snow caps, and search entry', () => {
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'static', 'css', 'new-year.css'), 'utf8');
    const sleepJs = fs.readFileSync(path.join(ROOT, 'static', 'js', 'sleep-mode.js'), 'utf8');

    assert.ok(html.includes('id="settingsToggleNewYearMode"'));
    assert.ok(html.includes('id="newYearCountdown"'));
    assert.ok(html.includes('class="ezh-santa-hat"'));
    assert.ok(html.includes('class="hh-santa-hat"'));
    assert.ok(html.includes('class="role-santa-hat"'));
    assert.ok(html.includes('/static/css/new-year.css'));
    assert.ok(html.includes('/static/js/new-year.js'));
    assert.ok(sleepJs.includes('class="hh-santa-hat"'));
    assert.ok(css.includes('.controls-header::before'));
    assert.ok(css.includes('.day-col::before'));
    assert.ok(css.includes('.widget-card::before'));
    assert.ok(css.includes('.modal-content::before'));
    assert.ok(!html.includes('id="fullscreenToggleBtn"'), 'fullscreen header button must be removed');
    assert.ok(html.includes('id="settingsToggleStartFullscreen"'));
    assert.ok(css.includes('.new-year-snowman'));
    assert.ok(!css.includes('.controls-header::after'));

    const storage = new Map();
    const attrs = new Map();
    const classes = new Set();
    const children = [];
    const countdownEl = { textContent: '' };
    const toggleEl = { checked: false };
    const mockCanvas = {
        id: '', className: '', style: {}, width: 0, height: 0, parentNode: null,
        setAttribute() {},
        getContext: () => ({ setTransform() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {} }),
    };
    const doc = {
        hidden: false,
        documentElement: {
            getAttribute: (k) => attrs.get(k) || null,
            setAttribute: (k, v) => attrs.set(k, v),
            removeAttribute: (k) => attrs.delete(k),
        },
        body: {
            classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
            appendChild: (el) => { el.parentNode = doc.body; children.push(el); },
            removeChild: (el) => { const idx = children.indexOf(el); if (idx >= 0) children.splice(idx, 1); el.parentNode = null; },
        },
        getElementById: (id) => {
            if (id === 'newYearCountdown') return countdownEl;
            if (id === 'settingsToggleNewYearMode') return toggleEl;
            return null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => Object.assign({}, mockCanvas),
        addEventListener() {},
    };
    const win = {
        innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
        addEventListener() {},
    };
    const ctx = load('new-year.js', {
        window: win,
        document: doc,
        localStorage: {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => storage.set(k, String(v)),
            removeItem: (k) => storage.delete(k),
        },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn) => { return 1; },
        clearTimeout: () => {},
    });

    assert.equal(win.formatNewYearCountdown(new Date(2026, 11, 25, 19, 0, 0)), '🎄 До Нового года: 6 дней 05:00:00');
    assert.equal(win.formatNewYearCountdown(new Date(2027, 0, 1, 12, 0, 0)), '🎉 С Новым годом!');

    assert.equal(win.isNewYearModeEnabled(), true);
    win.setNewYearMode(true);
    assert.equal(storage.get('ezhNewYearMode'), '1');
    assert.equal(attrs.get('data-new-year'), '1');
    assert.equal(classes.has('new-year-mode'), true);
    assert.equal(children.length, 1);
    assert.equal(toggleEl.checked, true);
    assert.ok(countdownEl.textContent.includes('До Нового года') || countdownEl.textContent.includes('С Новым годом'));

    win.setNewYearMode(false);
    assert.equal(storage.get('ezhNewYearMode'), '0');
    assert.equal(win.isNewYearModeEnabled(), false);
    assert.equal(attrs.has('data-new-year'), false);
    assert.equal(children.length, 0);
    assert.equal(countdownEl.textContent, '');
    assert.equal(toggleEl.checked, false);

    // Проверка поиска
    const sCtx = load('search.js', {
        isDevModeEnabled: () => false,
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    });
    assert.ok(sCtx._searchSettings('новогод').length > 0);
    assert.ok(sCtx._searchSettings('снег').length > 0);
    assert.ok(sCtx._searchSettings('колпак').length > 0);
});

test('F5 reloads page, Tetris has no thought bubble, and truncateSubjectWords caps at 4 words', () => {
    let reloaded = 0;
    let prevented = 0;
    const keyHandlers = [];
    load('hotkeys.js', {
        isAppLocked: () => true,
        window: { location: { reload() { reloaded += 1; } } },
        document: {
            addEventListener: (ev, fn) => { if (ev === 'keydown') keyHandlers.push(fn); },
            querySelector: () => null,
            getElementById: () => null,
        },
    });
    keyHandlers[0]({ key: 'F5', code: 'F5', preventDefault() { prevented += 1; } });
    assert.equal(prevented, 1);
    assert.equal(reloaded, 1);

    const sleepSrc = fs.readFileSync(path.join(ROOT, 'static', 'js', 'sleep-mode.js'), 'utf8');
    assert.ok(!sleepSrc.includes("bubble.className = 'hh-tetris-bubble'"));

    const uCtx = load('utils.js', { cachedSubjectSettings: {} });
    assert.equal(uCtx.truncateSubjectWords('Физика'), 'Физика');
    assert.equal(uCtx.truncateSubjectWords('Основы российской государственности'), 'Основы российской государственности');
    assert.equal(uCtx.truncateSubjectWords('Безопасность жизнедеятельности и охрана труда'), 'Безопасность жизнедеятельности и охрана...');
    assert.equal(uCtx.truncateSubjectWords('Программирование на языках высокого уровня (ЛЗ)'), 'Программирование на языках высокого... (ЛЗ)');
});

test('snowmen persist across settings modal and re-mount after calendar rerender, and clearDevLogs clears server logs', async () => {
    const makeEl = (id, left, width = 180, height = 200, top = 80) => {
        const kids = [];
        const el = {
            id,
            kids,
            style: {},
            className: '',
            attrs: {},
            parentNode: null,
            setAttribute(k, v) { this.attrs[k] = v; },
            getBoundingClientRect() { return { left, right: left + width, top, bottom: top + height, width, height }; },
            closest() { return null; },
            appendChild(c) { c.parentNode = this; kids.push(c); return c; },
            removeChild(c) { const i = kids.indexOf(c); if (i >= 0) kids.splice(i, 1); c.parentNode = null; },
            querySelector(sel) {
                if (sel === '.new-year-snowman.ny-snowman-modal') {
                    return kids.find(k => (k.className || '').includes('ny-snowman-modal')) || null;
                }
                if (sel === '.new-year-snowman:not(.ny-snowman-modal)') {
                    return kids.find(k => (k.className || '').includes('new-year-snowman') && !(k.className || '').includes('ny-snowman-modal')) || null;
                }
                return null;
            },
        };
        return el;
    };

    let dayCols = [makeEl('d0', 10), makeEl('d1', 210), makeEl('d2', 410), makeEl('d3', 610)];
    const modalContent = makeEl('settingsContent', 300, 700, 500, 100);
    const listeners = {};
    const doc = {
        documentElement: { setAttribute() {}, removeAttribute() {}, getAttribute: () => 'dark' },
        body: { classList: { add() {}, remove() {} }, appendChild() {}, removeChild() {} },
        getElementById: () => null,
        querySelector: (sel) => (sel === '#settingsModal .modal-content' ? modalContent : null),
        querySelectorAll: (sel) => {
            if (sel === '.day-col') return dayCols;
            if (sel === '.widget-card') return [];
            if (sel === '.new-year-snowman.ny-snowman-modal') {
                return modalContent.kids.filter(k => (k.className || '').includes('ny-snowman-modal'));
            }
            if (sel === '.new-year-snowman' || sel === '.new-year-snowman:not(.ny-snowman-modal)') {
                const res = [];
                dayCols.forEach(c => c.kids.forEach(k => res.push(k)));
                if (sel === '.new-year-snowman') modalContent.kids.forEach(k => res.push(k));
                return res;
            }
            return [];
        },
        createElement: (tag) => makeEl(tag, 0, 26, 30, 0),
        addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
    };
    const win = { innerWidth: 1280, innerHeight: 720, addEventListener() {} };
    load('new-year.js', {
        window: win,
        document: doc,
        localStorage: { getItem: () => '1', setItem() {} },
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
    });

    win.placeRandomSnowmen();
    const snapshot = () => dayCols.map(c => c.kids.map(k => `${k.className}@${k.style.left}`).join(','));
    const before = snapshot();
    assert.ok(before.some(Boolean), 'background snowmen should be placed');

    // Открытие и закрытие настроек НЕ переспавнивают фоновых снеговиков
    (listeners['shown.bs.modal'] || []).forEach(fn => fn({ target: { id: 'settingsModal' } }));
    assert.deepEqual(snapshot(), before);
    assert.equal(modalContent.kids.length, 1);
    assert.ok(modalContent.kids[0].className.includes('ny-snowman-modal'));

    (listeners['hidden.bs.modal'] || []).forEach(fn => fn({ target: { id: 'settingsModal' } }));
    assert.deepEqual(snapshot(), before);
    assert.equal(modalContent.kids.length, 0);

    // Полная перерисовка колонок (как при нажатии «Сегодня») + ensureNewYearSnowmen() возвращает тех же снеговиков
    dayCols = [makeEl('d0n', 10), makeEl('d1n', 210), makeEl('d2n', 410), makeEl('d3n', 610)];
    win.ensureNewYearSnowmen();
    assert.deepEqual(snapshot(), before);

    // clearDevLogs() очищает и клиент, и сервер через POST /api/dev/logs/clear
    const fetches = [];
    const listEl = { innerHTML: '' };
    const metaEl = { textContent: '' };
    const badgeEl = { textContent: '', classList: { toggle() {} } };
    const devWin = { addEventListener() {}, location: { origin: 'http://127.0.0.1:5000' } };
    const devDoc = {
        documentElement: { getAttribute: () => 'dark' },
        getElementById: (id) => {
            if (id === 'devLogsList') return listEl;
            if (id === 'devLogsMeta') return metaEl;
            if (id === 'devErrorsCountBadge') return badgeEl;
            return null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
    };
    const devCtx = load('dev-mode.js', {
        window: devWin,
        document: devDoc,
        localStorage: { getItem: (k) => (k === 'ezhDevMode' ? '1' : null), setItem() {}, removeItem() {} },
        sessionStorage: { getItem: () => null, setItem() {} },
        isAppLocked: () => false,
        authHeaders: () => ({ 'X-Ezh-Token': 'tok' }),
        fetch: async (url, opts) => {
            fetches.push({ url, method: (opts && opts.method) || 'GET' });
            if (url === '/api/dev/logs') {
                return { ok: true, json: async () => ({ version: '4.3', total_entries: 1, total_actions: 1, entries: [{ ts: '2026-12-25 12:00:00', context: 'err', message: 'boom' }], action_entries: [] }) };
            }
            return { ok: true, json: async () => ({ ok: true, version: '4.3', removed_files: ['moodle_errors.log'] }) };
        },
        setTimeout: () => 1,
        clearTimeout: () => {},
        console: { error() {}, warn() {}, info() {}, log() {} },
    });
    await devWin.fetchServerDevLogs();
    assert.ok(listEl.innerHTML.includes('boom'));
    devWin.ezhDevLog('info', 'ui', 'hello');
    await devWin.clearDevLogs();
    assert.ok(fetches.some(f => f.url === '/api/dev/logs/clear' && f.method === 'POST'));
    assert.ok(listEl.innerHTML.includes('Записей пока нет'));
    assert.ok(metaEl.textContent.includes('Клиент: 0'));
});

test('empty pair slots have no snowdrifts and update banner formats 2-3 clean points without # or *', () => {
    const nyCss = fs.readFileSync(path.join(ROOT, 'static', 'css', 'new-year.css'), 'utf8');
    assert.ok(nyCss.includes('.schedule-item:not(.pair-row-spacer):not(.pair-add-slot)::before'));
    assert.ok(nyCss.includes('.schedule-item.pair-row-spacer::before'));

    const banner = { classList: { toggle() {} } };
    const bannerTitle = { textContent: '' };
    const bannerBody = { textContent: '' };
    const bannerAction = { disabled: false, textContent: '' };
    const uWin = { addEventListener() {} };
    load('updater.js', {
        window: uWin,
        document: {
            querySelector: () => null,
            getElementById: (id) => {
                if (id === 'appUpdateBanner') return banner;
                if (id === 'appUpdateBannerTitle') return bannerTitle;
                if (id === 'appUpdateBannerBody') return bannerBody;
                if (id === 'appUpdateBannerAction') return bannerAction;
                return null;
            },
            addEventListener() {},
        },
        apiGet: async () => ({}),
        apiPost: async () => ({}),
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
    });

    const sampleMd = [
        '## Что нового в v4.3',
        '',
        '### 🎄 Новогодняя атмосфера (включена по умолчанию)',
        '- Новый переключатель **«Новогодняя атмосфера»** в **Настройки → Оформление**',
        '### 🖥️ Полноэкранный режим (F11)',
        '- Переключатель в настройках',
        '### ⚡ Удобство и интерфейс',
        '- F5 обновляет страницу',
        '### 🔧 Файлы',
        '- EzhPortable.exe',
    ].join('\n');
    const summary = uWin.formatChangelogSummary(sampleMd, 3);
    assert.ok(!summary.includes('#'));
    assert.ok(!summary.includes('*'));
    const lines = summary.split('\n');
    assert.equal(lines.length, 3);
    assert.ok(lines[0].includes('Новогодняя атмосфера'));
    assert.ok(lines[1].includes('Полноэкранный режим'));
    assert.ok(lines[2].includes('Удобство и интерфейс'));

    const flatMd = '## Что нового\n- Исправлен **поиск**\n- Ускорено *открытие*\n- Добавлен [экспорт](https://example.com)\n- Четвёртый пункт';
    const flatSummary = uWin.formatChangelogSummary(flatMd, 3);
    assert.ok(!flatSummary.includes('#'));
    assert.ok(!flatSummary.includes('*'));
    assert.equal(flatSummary.split('\n').length, 3);
    assert.ok(flatSummary.includes('Добавлен экспорт'));
    assert.ok(!flatSummary.includes('Четвёртый'));
});

test('vertical friend/teacher snowdrift sits on the card and mini-calendar updates smoothly without flicker', () => {
    const nyCss = fs.readFileSync(path.join(ROOT, 'static', 'css', 'new-year.css'), 'utf8');
    assert.ok(nyCss.includes('[data-draggable-section].is-vertical #friendsControlsPanel::before'));
    assert.ok(nyCss.includes('[data-draggable-section].is-vertical #teachersControlsPanel::before'));
    assert.ok(nyCss.includes('.friend-vertical-card::before'));
    assert.ok(nyCss.includes('.teacher-vertical-card::before'));

    const animCss = fs.readFileSync(path.join(ROOT, 'static', 'css', 'animations.css'), 'utf8');
    assert.ok(animCss.includes('@keyframes miniCalSlideNext'));
    assert.ok(animCss.includes('0.58s'));

    const bodyEl = { innerHTML: '', querySelector: () => null };
    const titleEl = { textContent: '', offsetWidth: 100, classList: { remove() {}, add() {} } };
    let writes = 0;
    Object.defineProperty(bodyEl, 'innerHTML', {
        get() { return this._html || ''; },
        set(v) { this._html = v; writes += 1; },
    });
    const mCtx = load('mini-calendar.js', {
        currentBaseDate: new Date(2026, 11, 21),
        cachedSchedule: [],
        taskDatesSet: new Set(),
        taskCountsByDate: {},
        taskSeverityByDate: {},
        getLocalDateStr: (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        document: {
            getElementById: (id) => (id === 'miniCalendarBody' ? bodyEl : (id === 'miniCalendarTitle' ? titleEl : null)),
        },
        renderCalendar() {},
    });

    mCtx.renderMiniCalendar();
    assert.equal(writes, 1);
    assert.ok(!bodyEl.innerHTML.includes('mini-cal-enter-'));

    // Повторный идентичный вызов не переписывает DOM (без мерцания)
    mCtx.renderMiniCalendar();
    assert.equal(writes, 1);

    // Переключение на следующий месяц даёт плавную направленную анимацию
    mCtx.miniCalNextMonth();
    assert.equal(writes, 2);
    assert.ok(bodyEl.innerHTML.includes('mini-cal-enter-next'));
});

test('horizontal teaching load widget cannot stretch main column or wrap sidebar', () => {
    const fixesCss = fs.readFileSync(path.join(ROOT, 'static', 'css', 'fixes.css'), 'utf8');
    assert.ok(fixesCss.includes('.row:has(> .main-column)'));
    assert.ok(fixesCss.includes('flex-wrap: nowrap;'));
    assert.ok(fixesCss.includes('min-width: 0;'));
    assert.ok(fixesCss.includes('#underCalendarWidgetsZone > .widget-card'));
    assert.ok(fixesCss.includes('max-width: 100%;'));
    const stateSrc = fs.readFileSync(path.join(ROOT, 'static', 'js', 'state.js'), 'utf8');
    assert.ok(stateSrc.includes("return { w: '100%', h: _HORIZONTAL_PLACEHOLDER_H };"));
    assert.ok(stateSrc.includes('_formatPlaceholderDim'));
});

test('updater polls again on startup until initial background check completes', async () => {
    const timers = [];
    const posts = [];
    let statusCalls = 0;
    const banner = { hidden: true, classList: { toggle(cls, force) { if (cls === 'd-none') banner.hidden = Boolean(force); } } };
    const bannerTitle = { textContent: '' };
    const bannerBody = { textContent: '' };
    const bannerAction = { disabled: false, textContent: '' };
    const domListeners = {};
    const uWin = { addEventListener() {} };

    load('updater.js', {
        window: uWin,
        document: {
            querySelector: () => null,
            getElementById: (id) => {
                if (id === 'appUpdateBanner') return banner;
                if (id === 'appUpdateBannerTitle') return bannerTitle;
                if (id === 'appUpdateBannerBody') return bannerBody;
                if (id === 'appUpdateBannerAction') return bannerAction;
                return null;
            },
            addEventListener: (ev, fn) => { (domListeners[ev] = domListeners[ev] || []).push(fn); },
        },
        apiGet: async (url) => {
            if (url === '/api/update/status') {
                statusCalls += 1;
                if (statusCalls === 1) {
                    return { ok: true, configured: true, auto_check: true, state: 'idle', checked_at: 0, update_available: false, current_version: '4.3' };
                }
                return { ok: true, configured: true, auto_check: true, state: 'available', checked_at: 1700000001, update_available: true, latest_version: '4.3.1', current_version: '4.3', can_self_install: true, changelog: '- Фикс 1\n- Фикс 2' };
            }
            return {};
        },
        apiPost: async (url, body) => { posts.push({ url, body }); return {}; },
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {},
    });

    (domListeners.DOMContentLoaded || []).forEach(fn => fn());
    assert.equal(timers.length, 1);
    assert.equal(banner.hidden, true);

    // First check at t=2.5s gets idle/checked_at=0 -> schedules follow-up retry!
    await timers[0].fn();
    assert.equal(banner.hidden, true);
    assert.equal(timers.length, 2);
    assert.equal(timers[1].ms, 2000);

    // Second check gets available update -> shows banner and stops scheduling retries!
    await timers[1].fn();
    assert.equal(banner.hidden, false);
    assert.equal(bannerTitle.textContent, 'Доступно обновление v4.3.1');
    assert.ok(bannerBody.textContent.includes('Фикс 1'));
    assert.equal(timers.length, 2);
    assert.equal(posts.length, 0);
});

test('teacher mode keeps settingsToggleWidgetLabs hidden even when setProMode(false) runs', () => {
    const moodleSrc = fs.readFileSync(path.join(ROOT, 'static', 'js', 'moodle-pro.js'), 'utf8');
    assert.ok(moodleSrc.includes("(isActive || teacherMode) ? 'none' : ''"));
    const fixesCss = fs.readFileSync(path.join(ROOT, 'static', 'css', 'fixes.css'), 'utf8');
    assert.ok(fixesCss.includes('.role-teacher #label-settingsToggleWidgetLabs'));
});

test('moodle materials modal renders all checkboxes checked by default and toggles selection', () => {
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    assert.ok(html.includes('id="moodleMaterialsModal"'));
    assert.ok(html.includes('id="materialsTargetDir"'));
    assert.ok(html.includes('id="materialsOpenFolderBtn"'));

    const boxes = [];
    const listContainer = { innerHTML: '' };
    const listWrap = { style: { display: 'none' } };
    const countEl = { textContent: '' };
    const dlBtn = { disabled: true, textContent: '' };
    const ctx = load('moodle-pro.js', {
        window: {},
        document: {
            getElementById: (id) => {
                if (id === 'materialsListContainer') return listContainer;
                if (id === 'materialsListWrap') return listWrap;
                if (id === 'materialsSelectedCount') return countEl;
                if (id === 'materialsDownloadBtn') return dlBtn;
                return null;
            },
            querySelectorAll: (sel) => (sel.includes('materials-check') ? boxes : []),
            addEventListener() {},
        },
        escapeHtml: (s) => String(s),
    });

    ctx._renderMaterialsList([
        { id: 'm1', name: 'Лекция 1.pdf', section: 'Тема 1', kind: 'resource', ext: 'pdf' },
        { id: 'm2', name: 'task1.docx', section: 'Тема 1', kind: 'assign', source_title: 'Лаб 1', ext: 'docx' },
    ]);
    assert.ok(listContainer.innerHTML.includes('checked'));
    assert.ok(listContainer.innerHTML.includes('Из задания'));
    assert.ok(listContainer.innerHTML.includes('PDF'));

    boxes.push({ checked: true }, { checked: true });
    ctx._updateMaterialsSelectedCount();
    assert.equal(countEl.textContent, 'Выбрано: 2 из 2');
    assert.equal(dlBtn.disabled, false);

    ctx.toggleAllMaterials(false);
    assert.equal(countEl.textContent, 'Выбрано: 0 из 2');
    assert.equal(dlBtn.disabled, true);
});

test('sync badge hit area, static week button frame, no house emoji, and side mini-calendar arrows', () => {
    const html = fs.readFileSync(path.join(ROOT, 'templates', 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(ROOT, 'static', 'css', 'fixes.css'), 'utf8');

    // 1. syncFreshness wrapped inside right-aligned flex container, not full col-6
    assert.ok(html.includes('sync-freshness-wrap'));
    assert.ok(!html.includes('class="col-6 text-end small sync-freshness" id="syncFreshness"'));
    assert.ok(css.includes('.sync-freshness-wrap'));
    assert.ok(css.includes('width: fit-content'));

    // 2. weekDropdownBtn wraps inner label span without calendar emoji
    assert.ok(html.includes('class="week-label-content"'));
    assert.ok(!html.includes('📅 Неделя'));
    assert.ok(css.includes('.week-dropdown-btn'));
    assert.ok(css.includes('border: none;') && css.includes('background: transparent;'));
    assert.ok(css.includes('margin: 0 -11px;'));

    // 4. mini-calendar title button resets to today, prev/next arrows flank #miniCalendarBody
    assert.ok(html.includes('id="miniCalendarTitle" class="mini-cal-title-btn" onclick="miniCalToday()"'));
    assert.ok(html.includes('class="mini-cal-nav-wrap"'));
    const navStart = html.indexOf('<div class="mini-cal-nav-wrap">');
    const eventsStart = html.indexOf('id="miniCalEvents"');
    assert.ok(navStart >= 0 && eventsStart > navStart);
    const navHtml = html.slice(navStart, eventsStart);
    assert.ok(navHtml.indexOf('miniCalPrevMonth()') < navHtml.indexOf('id="miniCalendarBody"'));
    assert.ok(navHtml.indexOf('id="miniCalendarBody"') < navHtml.indexOf('miniCalNextMonth()'));
    assert.ok(!html.includes('title="К текущему месяцу"'));

    // Runtime check for renderSyncFreshness: outer #syncFreshness is NOT clickable
    const badgeEl = { style: {}, title: '', onclick: null };
    const syncEl = {
        style: { cursor: 'pointer' },
        title: 'old',
        onclick: () => {},
        innerHTML: '',
        textContent: '',
        querySelector: (sel) => (sel === '.sync-fresh' ? badgeEl : null),
    };
    let refreshed = 0;
    const calCtx = load('calendar.js', {
        document: {
            getElementById: (id) => {
                if (id === 'syncFreshness') return syncEl;
                if (id === 'groupSelect') return { value: 'ИС-21' };
                if (id === 'subgroupSelect') return { value: '0' };
                return null;
            },
        },
        isTeacherRole: () => false,
        getSyncTime: () => Date.now(),
        manualRefresh: () => { refreshed += 1; },
        Date,
    });
    calCtx.renderSyncFreshness();
    assert.equal(syncEl.onclick, null);
    assert.equal(syncEl.title, '');
    assert.equal(syncEl.style.cursor, '');
    assert.ok(syncEl.innerHTML.includes('<button type="button" class="sync-fresh'));
    assert.equal(badgeEl.style.cursor, 'pointer');
    assert.equal(typeof badgeEl.onclick, 'function');
    badgeEl.onclick({ stopPropagation() {} });
    assert.equal(refreshed, 1);

    // Runtime check for weeks.js: animate .week-label-content, not #weekDropdownBtn; no 🏠 emoji
    const makeClassList = () => {
        const s = new Set();
        return {
            add: (c) => s.add(c),
            remove: (c) => s.delete(c),
            contains: (c) => s.has(c),
        };
    };
    const innerSpan = { classList: makeClassList(), innerHTML: '', offsetWidth: 0 };
    const weekBtn = {
        classList: makeClassList(),
        innerHTML: '',
        _lastLabelHtml: '',
        querySelector: (sel) => (sel === '.week-label-content' ? innerSpan : null),
        addEventListener() {},
    };
    const items = [];
    const makeNode = (tag) => ({
        tag,
        className: '',
        dataset: {},
        href: '',
        title: '',
        innerHTML: '',
        children: [],
        onclick: null,
        classList: makeClassList(),
        appendChild(c) { this.children.push(c); return c; },
        querySelector() { return null; },
    });
    const weekMenu = {
        children: items,
        innerHTML: '',
        appendChild(frag) { items.push(...frag.children); },
        querySelector() { return null; },
    };
    const weeksCtx = load('weeks.js', {
        currentBaseDate: new Date(2026, 11, 21),
        Date,
        document: {
            getElementById: (id) => (id === 'weekDropdownBtn' ? weekBtn : (id === 'weekDropdownMenu' ? weekMenu : null)),
            createDocumentFragment: () => ({ children: [], appendChild(c) { this.children.push(c); } }),
            createElement: makeNode,
        },
    });
    weeksCtx.updateWeekDropdown();
    assert.equal(weekBtn.classList.contains('week-label-swap'), false);
    assert.equal(innerSpan.classList.contains('week-label-swap'), true);
    assert.ok(!innerSpan.innerHTML.includes('📅'));
    const currentItem = items.find((li) => li.children[0].dataset.weekOffset === '0');
    assert.ok(currentItem);
    assert.ok(currentItem.children[0].innerHTML.includes('Текущая:'));
    assert.ok(!currentItem.children[0].innerHTML.includes('🏠'));
});
