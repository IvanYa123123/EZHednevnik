// Расписание преподавателей.

let teachersAllList = null;
let trackedTeachers = [];
let teacherSchedulesCache = {};
const _teacherScheduleFailed = new Set();
function _loadVisibleTeachers() {
    try {
        const parsed = JSON.parse(localStorage.getItem('visibleTeachers') || '[]');
        return new Set(Array.isArray(parsed) ? parsed : []);
    } catch (e) {
        console.error('[teachers] visibleTeachers parse failed', e);
        return new Set();
    }
}
let visibleTeachers = _loadVisibleTeachers();
let _teacherInitDone = false;

let _verticalTeacherIndex = 0;

let _teachersOrderOverride = null;
let _teachersGeneration = 0;
let draggingTeacherId = null;

function loadTeachersOrder() {
    if (Array.isArray(_teachersOrderOverride)) return _teachersOrderOverride.slice();
    try {
        const raw = localStorage.getItem('teachersOrder');
        return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
}

function saveTeachersOrder() {
    const ids = trackedTeachers.map(t => t.id);
    _teachersOrderOverride = ids.slice();
    try {
        localStorage.setItem('teachersOrder', JSON.stringify(ids));
    } catch (e) {
        console.warn('[teachers] не удалось записать порядок в localStorage:', e);
    }
}

function applyTeachersOrder() {
    const order = loadTeachersOrder();
    if (!Array.isArray(order) || order.length === 0) return;
    trackedTeachers.sort((a, b) => {
        let ai = order.indexOf(a.id); if (ai === -1) ai = Number.MAX_SAFE_INTEGER;
        let bi = order.indexOf(b.id); if (bi === -1) bi = Number.MAX_SAFE_INTEGER;
        return ai - bi;
    });
}

// ============================================================
//  ПРОКРУТКА ПО КРУГУ
// ============================================================

let _rotateTeachersBusy = false;

function rotateTeachersRight() {
    if (_rotateTeachersBusy) return;
    if (!Array.isArray(trackedTeachers) || trackedTeachers.length < 2) return;

    _rotateTeachersBusy = true;
    _teachersGeneration++;

    const before = trackedTeachers.map(t => t.id);

    const last = trackedTeachers.pop();
    trackedTeachers.unshift(last);
    saveTeachersOrder();
    _verticalTeacherIndex = 0;
    renderTeachersCalendars();

    const after = trackedTeachers.map(t => t.id);
    if (before.length > 1 && before[0] === after[0] && before.join(',') === after.join(',')) {
        console.warn('[teachers] ротация не дала изменений', { before, after });
    }

    if (typeof _syncFriendsTeachersZone === 'function') {
        try { _syncFriendsTeachersZone(); } catch (e) {}
    }

    setTimeout(() => { _rotateTeachersBusy = false; }, 250);
}

function toggleTeacherPairDetails(cardEl) {
    if (!cardEl) return;
    const details = cardEl.querySelector('.teacher-pair-details');
    if (!details) return;
    details.hidden = !details.hidden;
    cardEl.classList.toggle('is-details-open', !details.hidden);
}

document.addEventListener('DOMContentLoaded', () => {
    if (typeof isAppLocked === 'function' && isAppLocked()) return;
    setTimeout(() => {
        if (_teacherInitDone) return;
        _teacherInitDone = true;
        initTeachers();
    }, 900);
});

async function initTeachers() {
    await fetchTrackedTeachers();
    renderTeacherDropdown();
    renderTeachersCalendars();
    
    // Загружаем расписания преподавателей и обновляем виджет предложений
    fetchAllTeacherSchedules().then(() => {
        renderTeachersCalendars();
        if (typeof renderSuggestions === 'function') {
            try { renderSuggestions(true); } catch (e) { console.error(e); }
        }
    });
}

function saveVisibleTeachers() {
    try {
        localStorage.setItem('visibleTeachers', JSON.stringify([...visibleTeachers]));
    } catch (e) {}
}

function toggleTeacherVisibility(id) {
    visibleTeachers.has(id) ? visibleTeachers.delete(id) : visibleTeachers.add(id);
    saveVisibleTeachers();
    renderTeacherDropdown();
    renderTeachersCalendars();
}

function hideAllTeachers(e) {
    if (e) e.preventDefault();
    visibleTeachers.clear();
    saveVisibleTeachers();
    renderTeacherDropdown();
    renderTeachersCalendars();
}

function showAllTeachers(e) {
    if (e) e.preventDefault();
    trackedTeachers.forEach(t => visibleTeachers.add(t.id));
    saveVisibleTeachers();
    renderTeacherDropdown();
    renderTeachersCalendars();
}

function renderTeacherDropdown() {
    const dropdown = document.getElementById('teacherTogglesDropdown');
    if (!dropdown) return;

    const parts = [];

    if (trackedTeachers.length === 0) {
        parts.push('<li><span class="dropdown-item text-muted small text-center d-block py-2">Пока никого нет</span></li>');
    } else {
        const allVisible = trackedTeachers.every(t => visibleTeachers.has(t.id));
        const toggleText = allVisible ? '🚫 Скрыть всех' : '👁 Показать всех';
        const toggleFn = allVisible ? 'hideAllTeachers' : 'showAllTeachers';
        parts.push(
            `<li><a class="dropdown-item text-primary fw-bold" href="#" onclick="${toggleFn}(event)">${toggleText}</a></li>`
          + `<li><hr class="dropdown-divider m-0"></li>`
        );

        trackedTeachers.forEach(t => {
            const isChecked = visibleTeachers.has(t.id) ? 'checked' : '';
            parts.push(`
                <li>
                    <div class="dropdown-item d-flex justify-content-between align-items-center py-1"
                         onclick="toggleTeacherVisibility(${t.id}); event.stopPropagation();"
                         style="cursor: pointer;">
                        <div class="form-check m-0 flex-grow-1" style="cursor: pointer;">
                            <input class="form-check-input" type="checkbox" ${isChecked} style="pointer-events: none;">
                            <label class="form-check-label fw-bold" style="cursor: pointer; font-size: 0.9em;">
                                🎓 ${escapeHtml(t.name)}
                            </label>
                        </div>
                    </div>
                </li>
            `);
        });
    }

    dropdown.innerHTML = parts.join('');
}

let _teachersListInFlight = null;

async function ensureAllTeachersLoaded() {
    if (teachersAllList) return teachersAllList;
    if (_teachersListInFlight) return _teachersListInFlight;
    _teachersListInFlight = (async () => {
        try {
            const resp = await apiFetch('/api/teachers');
            const data = await resp.json();
            teachersAllList = Array.isArray(data) ? data : null;
            return teachersAllList || [];
        } catch (e) {
            console.error('[teachers] load all failed', e);
            teachersAllList = null;
            return [];
        } finally {
            _teachersListInFlight = null;
        }
    })();
    return _teachersListInFlight;
}

async function fetchTrackedTeachers() {
    const myGen = ++_teachersGeneration;

    let list = [];
    let failed = false;
    try {
        const resp = await apiFetch('/api/tracked_teachers');
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        list = await resp.json();
    } catch (e) {
        console.error('[teachers] load tracked failed', e);
        failed = true;
        list = [];
    }

    if (myGen !== _teachersGeneration) return;
    // Сетевой сбой не должен стирать уже показанный список.
    if (failed) return;

    trackedTeachers = Array.isArray(list) ? list : [];
    applyTeachersOrder();

    let changed = false;
    let savedVisibleRaw = null;
    try { savedVisibleRaw = localStorage.getItem('visibleTeachers'); } catch (e) {}
    trackedTeachers.forEach(t => {
        if (!visibleTeachers.has(t.id) && savedVisibleRaw === null) {
            visibleTeachers.add(t.id);
            changed = true;
        }
    });
    if (changed) saveVisibleTeachers();
}

async function fetchAllTeacherSchedules() {
    const promises = trackedTeachers.map(t => loadTeacherSchedule(t.slug));
    await Promise.all(promises);
}

function _splitTimeRange(tr) {
    const parts = String(tr || '').split(/\s*[-–—]\s*/);
    return {
        start: (parts[0] || '').trim(),
        end: (parts[1] || '').trim(),
    };
}

async function loadTeacherSchedule(slug, force, throwOnError = false) {
    if (teacherSchedulesCache[slug] && !force) return teacherSchedulesCache[slug];
    if (force) _teacherScheduleFailed.delete(slug);
    try {
        const url = '/api/teacher_schedule?slug=' + encodeURIComponent(slug) + (force ? '&force=1' : '');
        const resp = await apiFetch(url);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = await resp.json();
        _teacherScheduleFailed.delete(slug);
        teacherSchedulesCache[slug] = Array.isArray(data) ? data : [];
        return teacherSchedulesCache[slug];
    } catch (e) {
        console.error('[teachers] schedule load failed', slug, e);
        _teacherScheduleFailed.add(slug);
        if (throwOnError) throw e;
        // Ошибку не кэшируем: иначе карточка коллеги останется пустой
        // до перезагрузки. Если раньше был успешный ответ — показываем его.
        return teacherSchedulesCache[slug] || [];
    }
}

async function showAddTeacherModal() {
    const inp = document.getElementById('teacherAddInput');
    const hint = document.getElementById('teacherAddHint');
    const sugg = document.getElementById('teacherAddSuggestions');
    if (inp) inp.value = '';
    if (hint) hint.textContent = 'Загрузка списка…';
    if (sugg) sugg.innerHTML = '';

    const modalEl = document.getElementById('addTeacherModal');
    const modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);
    modal.show();

    await ensureAllTeachersLoaded();
    renderTeacherSuggestions('');

    setTimeout(() => { if (inp) inp.focus(); }, 200);
}

function onTeacherSearchFocus() {
    if (!teachersAllList) return;
    const inp = document.getElementById('teacherAddInput');
    renderTeacherSuggestions(inp ? inp.value : '');
}

function onTeacherSearchInput(value) {
    renderTeacherSuggestions(value);
}

function getMyGroupSurnames() {
    const surnames = new Set();
    if (!Array.isArray(cachedSchedule)) return surnames;
    cachedSchedule.forEach(item => {
        const t = (item.teacher || '').trim();
        if (!t) return;
        const first = t.split(/\s+/)[0];
        if (first && first.length >= 3) surnames.add(first.toLowerCase());
    });
    return surnames;
}

function _normTeacherName(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/\s+/g, ' ')
        .trim();
}

function _teacherMatchesQuery(name, query) {
    const n = _normTeacherName(name);
    const q = _normTeacherName(query);
    if (!q) return true;
    if (n.includes(q)) return true;

    // «Иванов Иван» / «Иван Иванович» — совпадение по отдельным словам.
    const tokens = q.split(' ').filter(Boolean);
    if (tokens.length > 1 && tokens.every(t => n.includes(t))) return true;

    // «Иванов И.И.» — сравнение с инициалами.
    const parts = n.split(' ');
    if (parts.length > 1) {
        const initials = parts[0] + ' ' + parts.slice(1).map(p => p.charAt(0)).join('');
        const qCompact = q.replace(/[.\s]/g, '');
        if (qCompact && initials.replace(/[.\s]/g, '').startsWith(qCompact)) return true;
    }
    return false;
}

function renderTeacherSuggestions(query) {
    const container = document.getElementById('teacherAddSuggestions');
    const hint = document.getElementById('teacherAddHint');
    if (!container || !hint) return;

    if (!teachersAllList || teachersAllList.length === 0) {
        container.innerHTML = '<div class="text-center text-muted small py-3">Список преподавателей загружается…</div>';
        hint.textContent = '';
        return;
    }

    const q = (query || '').trim().toLowerCase();
    const trackedSlugs = new Set(trackedTeachers.map(t => t.slug));

    let filtered;
    let mode;

    if (!q) {
        const mySurnames = getMyGroupSurnames();
        if (mySurnames.size > 0) {
            filtered = teachersAllList.filter(t => {
                const first = (t.name || '').split(/\s+/)[0].toLowerCase();
                return first && mySurnames.has(first);
            });
            mode = 'mine';
            if (filtered.length === 0) {
                filtered = teachersAllList.slice(0, 30);
                mode = 'all';
            }
        } else {
            filtered = teachersAllList.slice(0, 30);
            mode = 'all';
        }
    } else if (q.length < 2) {
        filtered = [];
        mode = 'short';
    } else {
        filtered = teachersAllList.filter(t => _teacherMatchesQuery(t.name, q)).slice(0, 50);
        mode = 'search';
    }

    if (mode === 'mine') hint.textContent = `Ваши преподаватели (${filtered.length}). Начните вводить фамилию, имя или отчество — найдём среди всех.`;
    else if (mode === 'search') hint.textContent = `Найдено: ${filtered.length}`;
    else if (mode === 'short') hint.textContent = 'Введите минимум 2 символа';
    else hint.textContent = `Всего: ${teachersAllList.length}. Показаны первые ${filtered.length}. Начните вводить фамилию, имя или отчество для поиска.`;

    if (filtered.length === 0) {
        container.innerHTML = mode === 'short'
            ? '<div class="text-center text-muted small py-3">—</div>'
            : '<div class="text-center text-muted small py-3">Ничего не найдено</div>';
        return;
    }

    const parts = [];
    filtered.forEach(t => {
        const isTracked = trackedSlugs.has(t.slug);
        const cls = isTracked ? ' teacher-suggestion-disabled' : '';
        const clickAttr = isTracked ? '' : `onclick="addTrackedTeacher('${escapeJsString(t.slug)}', '${escapeJsString(t.name)}')"`;
        const badge = isTracked ? '<span class="teacher-suggestion-badge">добавлен</span>' : '<span class="teacher-suggestion-arrow">+</span>';
        parts.push(`<div class="teacher-suggestion${cls}" ${clickAttr}><span class="teacher-suggestion-name">${escapeHtml(t.name)}</span>${badge}</div>`);
    });
    container.innerHTML = parts.join('');
}

let _addingTrackedTeacher = false;

async function addTrackedTeacher(slug, name) {
    if (_addingTrackedTeacher) return;
    _addingTrackedTeacher = true;
    let newId = null;
    try {
        try {
            const resp = await apiFetch('/api/tracked_teachers', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({name, slug})
            });
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            const data = await resp.json();
            if (data && data.id) {
                newId = data.id;
                visibleTeachers.add(data.id);
                saveVisibleTeachers();
            }
        } catch (e) {
            console.error('[teachers] add failed', e);
            alert('Не удалось добавить преподавателя');
            return;
        }

        const modalEl = document.getElementById('addTeacherModal');
        const modal = bootstrap.Modal.getInstance(modalEl);
        if (modal) modal.hide();

        await fetchTrackedTeachers();

        if (newId !== null) {
            const order = loadTeachersOrder() || [];
            if (Array.isArray(order) && !order.includes(newId)) {
                order.push(newId);
                _teachersOrderOverride = order.slice();
                try { localStorage.setItem('teachersOrder', JSON.stringify(order)); } catch (e) {}
            }
        }

        renderTeacherDropdown();
        renderTeachersCalendars();

        loadTeacherSchedule(slug).then(() => {
            renderTeachersCalendars();
            // Обновляем предложения после добавления препода
            if (typeof renderSuggestions === 'function') renderSuggestions(true);
        });

        if (typeof showUpdateNotification === 'function') showUpdateNotification(`Добавлен: ${name}`);
    } finally {
        _addingTrackedTeacher = false;
    }
}

async function deleteTrackedTeacher(id) {
    const teacher = trackedTeachers.find(t => t.id === id);
    if (!teacher) return;
    if (!confirm(`Убрать преподавателя «${teacher.name}» из списка?`)) return;

    try {
        const resp = await apiFetch('/api/tracked_teachers/' + id, {method: 'DELETE'});
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
    } catch (e) {
        console.error('[teachers] delete failed', e);
        alert('Не удалось удалить');
        return;
    }

    visibleTeachers.delete(id);
    saveVisibleTeachers();
    _verticalTeacherIndex = 0;

    const order = loadTeachersOrder();
    if (Array.isArray(order)) {
        const idx = order.indexOf(id);
        if (idx !== -1) {
            order.splice(idx, 1);
            _teachersOrderOverride = order.slice();
            try { localStorage.setItem('teachersOrder', JSON.stringify(order)); } catch (e) {}
        }
    }

    await fetchTrackedTeachers();
    renderTeacherDropdown();
    renderTeachersCalendars();
    
    // Обновляем предложения после удаления препода
    if (typeof renderSuggestions === 'function') renderSuggestions(true);
}

// ============================================================
//  ПОДСЧЁТ ОБЩИХ ПАР (для преподавателей)
// ============================================================

// ============================================================
//  СРАВНЕНИЕ РАСПИСАНИЙ (для режима преподавателя)
// ============================================================

const TEACHER_CAMPUS_NAMES = { galosha: 'Галоша', gogol: 'Гоголя', univer: 'Университетская' };

function _teacherPairKey(p) {
    return [p.time_range || '', p.lesson || '', (p.location || '').trim().toLowerCase()].join('|');
}

function _teacherCampusLabel(item) {
    const campus = getCampus(item);
    return TEACHER_CAMPUS_NAMES[campus] || '';
}

function _teacherCompareHtml(theirDay, myDay) {
    // В студенческом режиме не сравниваем своё расписание с преподавателем:
    // теги «начинаем одновременно», «общая пара» и т.п. здесь не нужны.
    if (typeof isTeacherRole === 'function' && !isTeacherRole()) return '';
    if (!theirDay || !theirDay.length) return '';
    if (!myDay || !myDay.length) {
        return '<div class="shared-class shared-info fw-bold">🕘 У вас в этот день пар нет</div>';
    }

    theirDay = [...theirDay].sort((a, b) => (a.n || 0) - (b.n || 0));
    myDay = [...myDay].sort((a, b) => (a.n || 0) - (b.n || 0));

    const myKeys = new Set(myDay.map(_teacherPairKey));
    const common = theirDay.filter(p => myKeys.has(_teacherPairKey(p)));

    if (common.length === theirDay.length && theirDay.length === myDay.length) {
        return '<div class="shared-class shared-common fw-bold">🤝 Все пары совпадают</div>';
    }

    let html = '';
    common.slice(0, 3).forEach(p => {
        html += `<div class="shared-class shared-common fw-bold">🤝 ${escapeHtml(p.time_range || '')} · ${escapeHtml(p.lesson || '')}</div>`;
    });

    const theirStart = _splitTimeRange(theirDay[0].time_range).start;
    const theirEnd = _splitTimeRange(theirDay[theirDay.length - 1].time_range).end;
    const myStart = _splitTimeRange(myDay[0].time_range).start;
    const myEnd = _splitTimeRange(myDay[myDay.length - 1].time_range).end;

    if (theirStart && myStart && theirStart === myStart) {
        const theirCampus = _teacherCampusLabel(theirDay[0]);
        const myCampus = _teacherCampusLabel(myDay[0]);
        const safeStart = escapeHtml(theirStart);
        if (theirCampus && myCampus && theirCampus !== myCampus) {
            html += `<div class="shared-class shared-warning fw-bold">🚨 Начинаем одновременно в ${safeStart}, но в разных корпусах</div>`;
        } else if (theirCampus && myCampus) {
            html += `<div class="shared-class shared-same-campus fw-bold">🏃 Начинаем одновременно в корпусе «${escapeHtml(theirCampus)}» в ${safeStart}</div>`;
        } else {
            html += `<div class="shared-class shared-info fw-bold">🕒 Начинаем в одно время: ${safeStart}</div>`;
        }
    }

    if (theirEnd && myEnd && theirEnd === myEnd) {
        const theirCampus = _teacherCampusLabel(theirDay[theirDay.length - 1]);
        const myCampus = _teacherCampusLabel(myDay[myDay.length - 1]);
        const safeEnd = escapeHtml(theirEnd);
        if (theirCampus && myCampus && theirCampus !== myCampus) {
            html += `<div class="shared-class shared-warning fw-bold">🚨 Заканчиваем одновременно в ${safeEnd}, но в разных корпусах</div>`;
        } else if (theirCampus && myCampus) {
            html += `<div class="shared-class shared-same-campus fw-bold">🏡 Заканчиваем одновременно в корпусе «${escapeHtml(theirCampus)}» в ${safeEnd}</div>`;
        } else {
            html += `<div class="shared-class shared-info fw-bold">🕒 Заканчиваем в одно время: ${safeEnd}</div>`;
        }
    }

    return html;
}

// ============================================================
//  ВЕРТИКАЛЬНЫЙ РЕЖИМ: НАВИГАЦИЯ
// ============================================================

function _isTeachersSectionVertical() {
    const s = document.getElementById('teachersSection');
    if (!s) return false;
    return !_isWideZone(s.parentElement);
}

function _getVerticalTeachersList() {
    if (!Array.isArray(trackedTeachers)) return [];
    return trackedTeachers;
}

function verticalTeacherPrev() {
    const list = _getVerticalTeachersList();
    if (list.length === 0) return;
    _verticalTeacherIndex = (_verticalTeacherIndex - 1 + list.length) % list.length;
    renderTeachersCalendars();
}

function verticalTeacherNext() {
    const list = _getVerticalTeachersList();
    if (list.length === 0) return;
    _verticalTeacherIndex = (_verticalTeacherIndex + 1) % list.length;
    renderTeachersCalendars();
}

// ============================================================
//  ВЕРТИКАЛЬНЫЙ РЕЖИМ: РЕНДЕР
// ============================================================

async function _renderTeachersVertical() {
    const container = document.getElementById('teachersCalendarsContainer');
    if (!container) return;

    container.innerHTML = '';
    container.classList.add('is-vertical');

    const list = _getVerticalTeachersList();

    if (list.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">🎓</div>
                <div class="empty-state-title">Пока никого нет</div>
                <div class="empty-state-text">Добавьте преподавателя в горизонтальном режиме.</div>
            </div>`;
        return;
    }

    if (_verticalTeacherIndex >= list.length) _verticalTeacherIndex = 0;
    const teacher = list[_verticalTeacherIndex];

    const showSwitchBtn = (typeof separateFriendsTeachers !== 'undefined')
        && !separateFriendsTeachers
        && (typeof showFriendsSection !== 'undefined') && showFriendsSection;

    const switchHtml = showSwitchBtn
        ? `<div class="fv-switch-row">
               <button type="button" class="fv-switch-btn"
                       onclick="switchFriendsTeachersTab('friends')"
                       title="Показать друзей">👥 Друзья</button>
           </div>`
        : '';

    if (!(teacher.slug in teacherSchedulesCache) && !_teacherScheduleFailed.has(teacher.slug)) {
        container.innerHTML = `
            <div class="teacher-vertical-card">
                <div class="fv-nav-row">
                    <button type="button" class="fv-arrow" onclick="verticalTeacherPrev()" title="Предыдущий">‹</button>
                    <div class="fv-name-wrap">
                        <div class="fv-name">🎓 ${escapeHtml(teacher.name)}</div>
                    </div>
                    <button type="button" class="fv-arrow" onclick="verticalTeacherNext()" title="Следующий">›</button>
                </div>
                <div class="fv-counter">${_verticalTeacherIndex + 1} / ${list.length}</div>
                <div class="fv-empty">Загрузка расписания…</div>
                ${switchHtml}
            </div>`;
        await loadTeacherSchedule(teacher.slug);
        if (!_isTeachersSectionVertical()) return;
        if (list[_verticalTeacherIndex] !== teacher) return;
        renderTeachersCalendars();
        return;
    }

    if (!(teacher.slug in teacherSchedulesCache) && _teacherScheduleFailed.has(teacher.slug)) {
        container.innerHTML = `
            <div class="teacher-vertical-card">
                <div class="fv-nav-row">
                    <button type="button" class="fv-arrow" onclick="verticalTeacherPrev()" title="Предыдущий">‹</button>
                    <div class="fv-name-wrap">
                        <div class="fv-name">🎓 ${escapeHtml(teacher.name)}</div>
                    </div>
                    <button type="button" class="fv-arrow" onclick="verticalTeacherNext()" title="Следующий">›</button>
                </div>
                <div class="fv-counter">${_verticalTeacherIndex + 1} / ${list.length}</div>
                <div class="fv-empty">Не удалось загрузить расписание.</div>
                <div class="text-center mt-2">
                    <button type="button" class="btn btn-sm btn-outline-primary"
                            onclick="loadTeacherSchedule('${escapeJsString(teacher.slug)}', true).then(renderTeachersCalendars)">Повторить</button>
                </div>
                ${switchHtml}
            </div>`;
        return;
    }

    const pairs = teacherSchedulesCache[teacher.slug] || [];

    const date = _getVerticalDate();
    const dateStr = getLocalDateStr(date);
    const todayStr = getLocalDateStr(new Date());
    const isToday = dateStr === todayStr;

    const dayPairs = pairs
        .filter(p => p.date === dateStr)
        .sort((a, b) => (a.n || 0) - (b.n || 0));

    const myDaySched = cachedSchedule.filter(p => p.date === dateStr);

    let summaryHtml = '';
    if (dayPairs.length === 0) {
        summaryHtml = `<div class="fv-empty">Выходной</div>`;
    } else {
        const fStart = _splitTimeRange(dayPairs[0].time_range).start;
        const fEnd   = _splitTimeRange(dayPairs[dayPairs.length - 1].time_range).end;
        const timeRangeLabel = (fStart && fEnd)
            ? `${escapeHtml(fStart)} — ${escapeHtml(fEnd)}`
            : escapeHtml(fStart || fEnd || '—');

        const locations = new Set();
        dayPairs.forEach(p => {
            if (p.location) locations.add(p.location);
        });
        const locStr = [...locations].slice(0, 3).join(', ');

        const compareHtml = _teacherCompareHtml(dayPairs, myDaySched);

        summaryHtml = `
            <div class="fv-time">🕒 ${timeRangeLabel}</div>
            ${locStr ? `<div class="fv-campus">📍 ${escapeHtml(locStr)}</div>` : ''}
            <div class="fv-pairs-count">${dayPairs.length} ${plural(dayPairs.length, 'пара', 'пары', 'пар')}</div>
            ${compareHtml}
        `;
    }

    const dateLabel = date.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });

    container.innerHTML = `
        <div class="teacher-vertical-card">
            <div class="fv-nav-row">
                <button type="button" class="fv-arrow" onclick="verticalTeacherPrev()" title="Предыдущий">‹</button>
                <div class="fv-name-wrap">
                    <div class="fv-name">🎓 ${escapeHtml(teacher.name)}</div>
                </div>
                <button type="button" class="fv-arrow" onclick="verticalTeacherNext()" title="Следующий">›</button>
            </div>
            <div class="fv-counter">${_verticalTeacherIndex + 1} / ${list.length}</div>

            <div class="fv-day-row">
                <button type="button" class="fv-day-arrow" onclick="verticalDayPrev()" title="Предыдущий день">‹</button>
                <div class="fv-date">${dateLabel}${isToday ? ' · сегодня' : ''}</div>
                <button type="button" class="fv-day-arrow" onclick="verticalDayNext()" title="Следующий день">›</button>
            </div>

            <div class="fv-summary">${summaryHtml}</div>
            ${switchHtml}
        </div>
    `;
}

// ============================================================
//  ОСНОВНОЙ РЕНДЕР
// ============================================================

function addTeacherPairNote(date, lesson, timeRange, location, teacherName) {
    if (typeof createTask !== 'function') return;
    let text = `Посетить: ${lesson || 'пара'}`;
    if (timeRange) text += ` · ${timeRange}`;
    if (location) text += ` · ${location}`;
    if (teacherName) text += ` (${teacherName})`;
    createTask(date, text, 'green');
}

function renderTeachersCalendars() {
    if (_isTeachersSectionVertical()) {
        _renderTeachersVertical();
        return;
    }

    const container = document.getElementById('teachersCalendarsContainer');
    if (!container) return;
    container.innerHTML = '';
    container.classList.remove('is-vertical');

    if (!trackedTeachers || trackedTeachers.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">🎓</div>
                <div class="empty-state-title">Пока никого нет</div>
                <div class="empty-state-text">Нажмите «+ Добавить преподавателя», чтобы видеть его расписание рядом со своим.</div>
            </div>`;
        return;
    }

    const visible = trackedTeachers.filter(t => visibleTeachers.has(t.id));

    if (visible.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">🔍</div>
                <div class="empty-state-title">Все преподаватели скрыты</div>
                <div class="empty-state-text">Выберите, кого показывать, в меню «Кого показывать?».</div>
            </div>`;
        return;
    }

    const realTodayStr = getLocalDateStr(new Date());
    const myByDate = (typeof buildScheduleByDateMap === 'function')
        ? buildScheduleByDateMap(cachedSchedule)
        : null;
    const frag = document.createDocumentFragment();

    visible.forEach(t => {
        const pairs = teacherSchedulesCache[t.slug] || [];
        const pairsByDate = (typeof buildScheduleByDateMap === 'function')
            ? buildScheduleByDateMap(pairs)
            : null;
        const isLoading = !(t.slug in teacherSchedulesCache);

        const wrapper = document.createElement('div');
        wrapper.className = 'teacher-wrapper bg-white rounded shadow-sm px-2 pb-2 pt-1';
        wrapper.dataset.teacherId = t.id;
        wrapper.draggable = true;

        wrapper.addEventListener('dragstart', (e) => {
            draggingTeacherId = t.id;
            wrapper.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', 'teacher:' + t.id); } catch (err) {}
        });
        wrapper.addEventListener('dragend', () => {
            wrapper.classList.remove('dragging');
            document.querySelectorAll('.teacher-wrapper').forEach(w => w.classList.remove('drag-over'));
            draggingTeacherId = null;
        });
        wrapper.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (draggingTeacherId !== null && draggingTeacherId !== t.id) {
                wrapper.classList.add('drag-over');
            }
        });
        wrapper.addEventListener('dragleave', () => wrapper.classList.remove('drag-over'));
        wrapper.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            wrapper.classList.remove('drag-over');
            if (draggingTeacherId === null || draggingTeacherId === t.id) return;
            const fromIdx = trackedTeachers.findIndex(x => x.id === draggingTeacherId);
            const toIdx = trackedTeachers.findIndex(x => x.id === t.id);
            if (fromIdx === -1 || toIdx === -1) return;
            const [moved] = trackedTeachers.splice(fromIdx, 1);
            trackedTeachers.splice(toIdx, 0, moved);
            saveTeachersOrder();
            draggingTeacherId = null;
            renderTeachersCalendars();
        });

        const header = document.createElement('div');
        header.className = 'fw-bold text-primary mb-2 ps-1 pt-1 teacher-header-row d-flex align-items-center';
        header.innerHTML = `
            <span class="teacher-drag-handle" title="Перетащите, чтобы изменить порядок">⋮⋮</span>
            <span class="flex-grow-1">🎓 ${escapeHtml(t.name)}</span>
            <button class="btn btn-sm btn-link text-primary p-0 me-2 text-decoration-none"
                    onclick="teacherRefresh('${escapeJsString(t.slug)}')"
                    title="Обновить расписание">🔄</button>
            <button class="btn btn-sm btn-link text-danger p-0 text-decoration-none"
                    onclick="deleteTrackedTeacher(${t.id})"
                    title="Убрать из списка">🗑️</button>
        `;
        wrapper.appendChild(header);

        if (isLoading) {
            const loadDiv = document.createElement('div');
            loadDiv.className = 'text-center text-muted small py-3';
            if (_teacherScheduleFailed.has(t.slug)) {
                loadDiv.innerHTML = '<div>Не удалось загрузить расписание</div>' +
                    `<button type="button" class="btn btn-sm btn-outline-primary mt-2 fw-bold" onclick="teacherRefresh('${escapeJsString(t.slug)}')">Повторить</button>`;
            } else {
                loadDiv.textContent = 'Загрузка расписания…';
            }
            wrapper.appendChild(loadDiv);
            frag.appendChild(wrapper);
            return;
        }

        const grid = document.createElement('div');
        grid.className = 'calendar-grid w-100 six-day-grid';

        const dayParts = [];
        for (let i = 0; i < 6; i++) {
            const d = new Date(currentBaseDate);
            d.setDate(d.getDate() + i);
            const dateStr = getLocalDateStr(d);
            const displayDate = d.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });

            const dayPairs = (pairsByDate ? (pairsByDate.get(dateStr) || []).slice() : pairs.filter(p => p.date === dateStr))
                .sort((a, b) => (a.n || 0) - (b.n || 0));
            const isToday = dateStr === realTodayStr ? ' day-today' : '';

            let html = `<div class="teacher-col${isToday}">`;
            html += `<div class="teacher-day-header">${displayDate}</div>`;

            const myDaySched = myByDate ? (myByDate.get(dateStr) || []) : cachedSchedule.filter(p => p.date === dateStr);
            html += _teacherCompareHtml(dayPairs, myDaySched);

            if (dayPairs.length === 0) {
                html += '<div class="text-muted text-center mt-2" style="font-size:0.8em;">—</div>';
            } else {
                dayPairs.forEach(p => {
                    const badge = p.type_name
                        ? `<span class="badge bg-secondary ms-1" style="font-size:0.6em;">${escapeHtml(p.type_name)}</span>`
                        : '';
                    const locHtml = p.location ? `<div class="teacher-pair-location">🚪 ${escapeHtml(p.location)}</div>` : '';
                    const groupsHtml = (p.groups && p.groups.length)
                        ? `<div class="text-muted" style="font-size:0.85em;">${p.groups.map(g => escapeHtml(g)).join(', ')}</div>`
                        : '';

                    html += `
                        <div class="teacher-pair-card" onclick="toggleTeacherPairDetails(this)" title="Показать/скрыть подробности">
                            <div class="teacher-pair-head">
                                ${p.n ? `<span class="pair-num-badge" title="Номер пары">${Number(p.n)}</span>` : ''}
                                <strong class="text-primary">${escapeHtml(p.time_range)}</strong>${badge}
                                <span class="teacher-pair-toggle">▼</span>
                            </div>
                            ${locHtml}
                            <div class="teacher-pair-details" hidden>
                                <div>${escapeHtml(p.lesson)}</div>
                                ${groupsHtml}
                            </div>
                            <button class="teacher-pair-note" title="Создать заметку о посещении этой пары"
                                    onclick="event.stopPropagation(); addTeacherPairNote('${escapeJsString(p.date)}','${escapeJsString(p.lesson)}','${escapeJsString(p.time_range)}','${escapeJsString(p.location || '')}','${escapeJsString(t.name)}')">+ Заметка</button>
                        </div>`;
                });
            }
            html += `</div>`;
            dayParts.push(html);
        }
        grid.innerHTML = dayParts.join('');
        wrapper.appendChild(grid);
        frag.appendChild(wrapper);
    });
    container.appendChild(frag);
}

async function teacherRefresh(slug) {
    try {
        await loadTeacherSchedule(slug, true, true);
    } catch (e) {
        if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('⚠️ Не удалось обновить расписание преподавателя');
        }
        return;
    }
    renderTeachersCalendars();
    if (typeof showUpdateNotification === 'function') showUpdateNotification('Расписание преподавателя обновлено');
    if (typeof renderSuggestions === 'function') renderSuggestions(true);
}