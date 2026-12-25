// Minimal checks for the four frontend features. Run: node tests/test_frontend_features.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function makeContext(store, extra) {
    const ctx = Object.assign({
        console,
        localStorage: {
            getItem: k => (k in store ? store[k] : null),
            setItem: (k, v) => { store[k] = String(v); },
            removeItem: k => { delete store[k]; },
        },
        document: {
            addEventListener() {},
            getElementById() { return null; },
            querySelectorAll() { return []; },
            querySelector() { return null; },
            createElement() { return { style: {}, appendChild() {} }; },
        },
        setTimeout,
        clearTimeout,
    }, extra || {});
    ctx.window = ctx;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    return ctx;
}

function load(ctx, relPath) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, relPath), 'utf8'), ctx);
}

// 1. First-run widget defaults by role.
for (const role of ['student', 'teacher']) {
    const store = {};
    const ctx = makeContext(store);
    load(ctx, 'static/js/state.js');
    vm.runInContext(`initFirstRunWidgets(${JSON.stringify(role)})`, ctx);
    for (const key of ['showWidgetMiniCal', 'showWidgetGlobal', 'showWidgetLabs', 'showWidgetSuggestions',
        'showWidgetPacing', 'showWidgetWeather', 'showWidgetTeachingLoad', 'showWidgetRoomOccupancy',
        'showWidgetLabsPro', 'showWidgetMoodleAvg', 'showWidgetMoodleSubj', 'showWidgetAttendance']) {
        assert.strictEqual(store[key], 'false', `${role}: ${key} must be off on first run`);
    }
    if (role === 'student') {
        assert.strictEqual(store.showFriendsSection, 'true');
        assert.strictEqual(store.separateFriendsTeachers, 'false');
        assert.strictEqual(store.showWidgetRoom, 'false');
    } else {
        assert.strictEqual(store.showFriendsSection, 'false');
        assert.strictEqual(store.showTeachersSection, 'true');
        assert.strictEqual(store.separateFriendsTeachers, 'true');
        assert.strictEqual(store.showWidgetRoom, 'true');
    }
}

// 2. Pro chart totals are the sum of the details rows.
{
    const ctx = makeContext({});
    load(ctx, 'static/js/moodle-pro.js');
    vm.runInContext(`
        cachedSchedule = [{ lesson: 'Математика', type_name: 'ЛЗ' }, { lesson: 'Математика', type_name: 'ЛК' }];
        moodleStats = [{ id: 1, name: 'Математика', assignments: [
            { type: 'assign', status: 'Сдано', grade_num: 5, grade: '5', name: 'ЛР 1' },
            { type: 'assign', status: 'Сдано', grade_num: null, grade: '', name: 'ЛР 2' },
            { type: 'assign', status: 'Не сдано', grade_num: null, grade: '', name: 'ЛР 3' },
            { type: 'quiz', status: 'Не сдано', name: 'Тест' }
        ] }];
    `, ctx);
    const data = JSON.parse(vm.runInContext('JSON.stringify(_collectProLabStats())', ctx));
    assert.deepStrictEqual(data.totals, { done: 1, attached: 1, remaining: 1 });
    assert.deepStrictEqual(JSON.parse(vm.runInContext("JSON.stringify(_getAllCourseSubjectKeys(moodleStats[0]).sort())", ctx)),
        ['Математика (ЛЗ)', 'Математика (ЛК)']);
}

// 3. Entering Pro adds course links only for subjects without a manual link.
(async () => {
    const store = {};
    const ctx = makeContext(store);
    load(ctx, 'static/js/moodle-pro.js');
    ctx.isProActive = true;
    ctx.savedLinks = [];
    ctx.apiLoadSubjects = async () => ({ 'Математика (ЛЗ)': { link: 'https://example.com/manual' } });
    ctx.apiSaveSubject = async payload => { ctx.savedLinks.push(payload); };
    vm.runInContext(`
        cachedSchedule = [{ lesson: 'Математика', type_name: 'ЛЗ' }, { lesson: 'Математика', type_name: 'ЛК' }];
        moodleStats = [{ id: 7, name: 'Математика', assignments: [] }];
    `, ctx);
    await vm.runInContext('syncMoodleCourseLinksToSchedule()', ctx);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(ctx.savedLinks)), [
        { subject: 'Математика (ЛК)', link: 'https://do.sevsu.ru/course/view.php?id=7' },
    ]);
    assert.strictEqual(ctx.cachedSubjectSettings['Математика (ЛЗ)'].link, 'https://example.com/manual');
    assert.strictEqual(ctx.cachedSubjectSettings['Математика (ЛК)'].link, 'https://do.sevsu.ru/course/view.php?id=7');

    // 4. The "Add widgets" card shows whenever no right-column widget is visible
    // (even if a draggable section under the calendar is visible).
    const empty = { style: { display: 'none' } };
    const rightWidget = { style: { display: '' } };
    const rightZone = { querySelectorAll() { return [rightWidget]; } };
    const section = { style: { display: '' } };
    const sctx = makeContext({}, {
        document: {
            getElementById(id) {
                if (id === 'widgetsEmptyState') return empty;
                if (id === 'rightWidgetsZone') return rightZone;
                return null;
            },
            querySelectorAll() { return [section]; },
        },
    });
    load(sctx, 'static/js/state.js');
    load(sctx, 'static/js/settings.js');
    vm.runInContext('applyWidgetVisibility()', sctx);
    assert.strictEqual(empty.style.display, 'none');
    rightWidget.style.display = 'none';
    vm.runInContext('applyWidgetVisibility()', sctx);
    assert.strictEqual(empty.style.display, '');
    console.log('Frontend feature checks OK');
})().catch(err => { console.error(err); process.exit(1); });
