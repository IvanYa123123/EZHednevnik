// Точка входа.
//
// v3.18.0:
//   • Первый заход: если savedGroup нет — показываем #groupSetupModal
//     (закрыть нельзя). После выбора группа хранится в localStorage.
//   • Изменить группу — только в настройках (там кнопка «Изменить»).
//   • В шапке — #groupDisplay (текст). Скрытые #groupSelect/#subgroupSelect
//     остаются для состояния, их value пишет confirmGroupSetup().
//   • initInlineSearch() — поиск теперь поле в шапке, не кнопка.
//   • startWeekLabelRotation() — кнопка недели чередует дату и номер.
//   • _errorText заменён на apiErrorText из api.js.

document.addEventListener("DOMContentLoaded", async () => {
    if (typeof isAppLocked === 'function' && isAppLocked()) return;
    try {
        showGlobalLoader();

        if (typeof initSettings === 'function') initSettings();
        initSearch();
        initInlineSearch();
        initRipple();

        await ensureGroupsLoaded();
        initGroupAutocomplete(document.getElementById('setupGroupInput'));
        // Поле «Группа» в модалке друга тоже должно подсказывать группы,
        // иначе приходилось вводить номер по памяти.
        initGroupAutocomplete(document.getElementById('friendGroup'));

        await refreshTaskDates();

        initNotifications();
        startWeekLabelRotation();

        updateScheduleStatus();
        restartStatusTimer();
        if (typeof initDayRolloverWatcher === 'function') initDayRolloverWatcher();

        const savedGroup = localStorage.getItem('savedGroup');

        if (typeof getEzhRole === 'function' && !getEzhRole()) {
            // Роль ещё не выбрана — ждём модалку «Кто вы?».
            updateWeekDropdown();
            renderCalendar();
            renderMiniCalendar();
            hideGlobalLoader();
        } else if (typeof isTeacherRole === 'function' && isTeacherRole()) {
            updateWeekDropdown();
            renderCalendar();
            renderMiniCalendar();
            hideGlobalLoader();
            await fetchSemesterData();
        } else if (savedGroup) {
            document.getElementById('groupSelect').value = savedGroup;
            const savedSubgroup = localStorage.getItem('savedSubgroup');
            if (savedSubgroup) {
                document.getElementById('subgroupSelect').value = savedSubgroup;
            }
            updateGroupDisplay();
            await fetchSemesterData();
        } else {
            // Первый заход — показываем модалку выбора группы.
            // Календарь и виджеты рисуем сразу, чтобы фон не был пустым.
            updateWeekDropdown();
            renderCalendar();
            renderCharts();
            renderMiniCalendar();
            hideGlobalLoader();
            fetchFriends();

            setTimeout(() => openGroupSetup(true), 400);
        }
        if (typeof syncCurrentAccountMeta === 'function') {
            syncCurrentAccountMeta();
        }
    } catch (e) {
        console.error(e);
        hideGlobalLoader();
    }
});

// ============================================================
//  ФОНОВАЯ СИНХРОНИЗАЦИЯ ПРИ ВОЗВРАТЕ НА ВКЛАДКУ
// ------------------------------------------------------------
//  Пока вкладка была в фоне, расписание могло устареть. Проверки
//  дешёвые: сервер сам решает по своему троттлингу (6 ч для группы)
//  и 30-минутному окну для друзей, поэтому «вхолостую» это почти
//  ничего не стоит, а пользователь сразу видит свежие пары.
// ============================================================

document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (typeof isAppLocked === 'function' && isAppLocked()) return;
    if (typeof checkDayRollover === 'function') checkDayRollover();
    if (typeof isTeacherRole === 'function' && isTeacherRole()) return;

    const groupEl = document.getElementById('groupSelect');
    if (!groupEl) return;
    const group = (groupEl.value || '').trim();
    if (!group) return;

    const subgroup = document.getElementById('subgroupSelect')?.value || '0';

    if (typeof syncSemesterData === 'function') {
        try { syncSemesterData(group, subgroup); } catch (e) { console.error('[sync] tick failed', e); }
    }
    if (typeof syncFriendsSchedules === 'function') {
        try { syncFriendsSchedules().catch(() => {}); } catch (e) { /* ignore */ }
    }
});

// ============================================================
//  АВТОПЕРЕХОД НА НОВЫЙ ДЕНЬ (если приложение открыто > 1 суток)
// ============================================================

let _activeDayKey = (typeof getLocalDateStr === 'function') ? getLocalDateStr(new Date()) : '';
let _dayRolloverInterval = null;
let _midnightRolloverTimer = null;
let _dayRolloverBound = false;

function _mondayOfDateStr(dateStr) {
    const parts = String(dateStr || '').split('-').map(Number);
    if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return null;
    const d = new Date(parts[0], parts[1] - 1, parts[2]);
    d.setHours(0, 0, 0, 0);
    const dow = d.getDay() === 0 ? 7 : d.getDay();
    d.setDate(d.getDate() - (dow - 1));
    return d;
}

function checkDayRollover(force = false) {
    if (typeof getLocalDateStr !== 'function') return false;
    const now = new Date();
    const todayKey = getLocalDateStr(now);
    const prevKey = _activeDayKey;
    if (!force && prevKey && todayKey === prevKey) return false;
    _activeDayKey = todayKey;

    if (!force && prevKey) {
        // Если календарь был открыт на предыдущей «сегодняшней» неделе,
        // переносим его на новую текущую неделю (актуально в ночь с ВС на ПН).
        const prevMonday = _mondayOfDateStr(prevKey);
        const newMonday = _mondayOfDateStr(todayKey);
        if (prevMonday && newMonday && typeof currentBaseDate !== 'undefined' && currentBaseDate) {
            const curKey = getLocalDateStr(currentBaseDate);
            if (curKey === getLocalDateStr(prevMonday)) {
                currentBaseDate = newMonday;
            }
        }
        if (typeof expandedDayDateStr !== 'undefined' && expandedDayDateStr === prevKey) {
            expandedDayDateStr = todayKey;
        }
        if (typeof window.ezhDevLog === 'function') {
            window.ezhDevLog('info', 'rollover', `Смена дня: ${prevKey} → ${todayKey}`);
        }
    }

    try { if (typeof updateWeekDropdown === 'function') updateWeekDropdown(); } catch (e) { console.error(e); }
    try { if (typeof _renderWeekLabel === 'function') _renderWeekLabel(); } catch (e) { console.error(e); }
    try { if (typeof renderCalendar === 'function') renderCalendar(); } catch (e) { console.error(e); }
    try { if (typeof renderMiniCalendar === 'function') renderMiniCalendar(); } catch (e) { console.error(e); }
    try { if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents(); } catch (e) { console.error(e); }
    try { if (typeof renderCharts === 'function') renderCharts(); } catch (e) { console.error(e); }
    try { if (typeof updateScheduleStatus === 'function') updateScheduleStatus(); } catch (e) { console.error(e); }
    try { if (typeof renderLabPacing === 'function') renderLabPacing(); } catch (e) { console.error(e); }
    try { if (typeof renderSuggestions === 'function') renderSuggestions(true); } catch (e) { console.error(e); }
    try { if (typeof onWeatherDayRollover === 'function') onWeatherDayRollover(); } catch (e) { console.error(e); }
    try { if (typeof renderSyncFreshness === 'function') renderSyncFreshness(); } catch (e) { console.error(e); }
    try {
        if (window.hasLoadedMoodleStats && typeof renderProAttendance === 'function') {
            renderProAttendance();
        }
    } catch (e) { console.error(e); }
    try { if (typeof refreshNotifications === 'function') refreshNotifications(); } catch (e) { console.error(e); }

    _scheduleNextMidnightRollover();
    return true;
}

function _scheduleNextMidnightRollover() {
    if (_midnightRolloverTimer) clearTimeout(_midnightRolloverTimer);
    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 2);
    const delay = Math.max(1000, Math.min(nextMidnight.getTime() - now.getTime(), 24 * 3600 * 1000 + 60000));
    _midnightRolloverTimer = setTimeout(() => {
        checkDayRollover();
        _scheduleNextMidnightRollover();
    }, delay);
}

function initDayRolloverWatcher() {
    _activeDayKey = (typeof getLocalDateStr === 'function') ? getLocalDateStr(new Date()) : '';
    if (_dayRolloverInterval) clearInterval(_dayRolloverInterval);
    _dayRolloverInterval = setInterval(() => checkDayRollover(), 30000);
    _scheduleNextMidnightRollover();
    if (!_dayRolloverBound) {
        _dayRolloverBound = true;
        window.addEventListener('focus', () => checkDayRollover());
    }
}

async function ensureGroupsLoaded() {
    if (groupsLoaded) return;
    try {
        let groups = await apiLoadGroups();
        if (groups && Array.isArray(groups)) {
            groups.forEach(g => {
                let name = typeof g === 'string' ? g : (g.name || g.title || JSON.stringify(g));
                name = String(name).trim();
                if (name && !validGroups.has(name.toUpperCase())) {
                    validGroups.add(name.toUpperCase());
                    allGroups.push(name);
                }
            });
        }
        groupsLoaded = true;
    } catch (e) { console.log("Справочник групп недоступен."); }
}

let _scheduleLoadSeq = 0;

async function fetchSemesterData() {
    if (typeof isTeacherRole === 'function' && isTeacherRole()) {
        await fetchTeacherSemesterData();
        return;
    }
    const group = document.getElementById("groupSelect").value.trim();
    const subgroup = document.getElementById("subgroupSelect").value;
    if (!group) return;

    const loadSeq = ++_scheduleLoadSeq;
    showGlobalLoader();
    await ensureGroupsLoaded();
    if (loadSeq !== _scheduleLoadSeq) return;

    if (validGroups.size > 0 && !validGroups.has(group.toUpperCase())) {
        hideGlobalLoader();
        let add = confirm(`Группа «${group}» не найдена в справочнике.\n\nДобавить её в вашу базу и попробовать загрузить расписание?`);
        if (!add || loadSeq !== _scheduleLoadSeq) return;
        try {
            await apiAddCustomGroup(group);
            validGroups.add(group.toUpperCase());
            allGroups.push(group);
        } catch (e) { console.error(e); }
        if (loadSeq !== _scheduleLoadSeq) return;
        showGlobalLoader();
    }

    localStorage.setItem('savedGroup', group);
    localStorage.setItem('savedSubgroup', subgroup);
    if (typeof syncServerNotificationGroup === 'function') {
        syncServerNotificationGroup(group, subgroup);
    }
    if (typeof syncCurrentAccountMeta === 'function') {
        syncCurrentAccountMeta();
    }

    document.getElementById("calendar").innerHTML = "<h6 class='text-center w-100 mt-5'>Загрузка семестра...</h6>";

    // Загружаем расписание, кастомные пары, лабы и настройки предметов
    // параллельно за один проход (глобальное состояние обновляем только
    // после проверки loadSeq, чтобы не перетереть новую группу устаревшим ответом).
    const [schedRes, customRes, labsRes, subjRes] = await Promise.allSettled([
        apiLoadSchedule(group, subgroup),
        apiLoadCustomSchedule(group),
        apiLoadLabs(group),
        apiLoadSubjects(),
    ]);

    if (schedRes.status === 'rejected' || customRes.status === 'rejected') {
        const err = schedRes.status === 'rejected' ? schedRes.reason : customRes.reason;
        console.error("fetchSemesterData failed:", err);
        if (loadSeq === _scheduleLoadSeq) hideGlobalLoader();
        if (loadSeq !== _scheduleLoadSeq || !_stillSameSelection(group, subgroup)) {
            console.log('[fetchSemesterData] selection changed — error discarded');
            return;
        }
        const msg = escapeHtml(apiErrorText(err, { subject: 'расписание' }));
        const extra = err && err.status ? `<div class="text-muted small mt-2">HTTP ${err.status}</div>` : '';
        document.getElementById("calendar").innerHTML = `
            <div class="empty-state empty-state-wide">
                <div class="empty-state-icon">⚠️</div>
                <div class="empty-state-title">Не удалось загрузить расписание</div>
                <div class="empty-state-text">${msg}</div>
                ${extra}
            </div>`;
        return;
    }

    // Группу могли сменить, пока шёл запрос.
    if (loadSeq !== _scheduleLoadSeq || !_stillSameSelection(group, subgroup)) {
        console.log('[fetchSemesterData] selection changed — result discarded');
        if (loadSeq === _scheduleLoadSeq) hideGlobalLoader();
        return;
    }

    if (labsRes.status === 'fulfilled') {
        cachedLabs = labsRes.value;
    } else {
        console.error("labs load failed (schedule kept):", labsRes.reason);
    }
    if (subjRes.status === 'fulfilled') {
        cachedSubjectSettings = subjRes.value;
    } else {
        console.error("subjects load failed (schedule kept):", subjRes.reason);
        cachedSubjectSettings = {};
    }

    customScheduleItems = customRes.value;
    cachedSchedule = applyTimeFix(schedRes.value);
    renderCalendar();

    if (window.hasLoadedMoodleStats && typeof renderProAttendance === 'function') {
        try { renderProAttendance(); } catch (e) { console.error("renderProAttendance failed:", e); }
    }
    try { renderCharts(); } catch (e) { console.error("renderCharts failed:", e); }
    if (window.isProActive && typeof syncMoodleCourseLinksToSchedule === 'function') {
        syncMoodleCourseLinksToSchedule();
    }

    hideGlobalLoader();
    fetchFriends();
    updateScheduleStatus();
    refreshNotifications();
    syncSemesterData(group, subgroup);
}

async function fetchTeacherSemesterData() {
    const teacher = (typeof getEzhTeacher === 'function')
        ? getEzhTeacher()
        : { slug: localStorage.getItem('ezhTeacherSlug') || '', name: '' };

    if (!teacher.slug) {
        hideGlobalLoader();
        if (typeof openTeacherRolePicker === 'function') openTeacherRolePicker();
        return;
    }

    const loadSeq = ++_scheduleLoadSeq;
    const scopeKey = `teacher/${teacher.slug}`;
    showGlobalLoader('Загружаем расписание преподавателя...');
    const cal = document.getElementById('calendar');
    if (cal) cal.innerHTML = "<h6 class='text-center w-100 mt-5'>Загрузка расписания...</h6>";

    try {
        const [raw, customData] = await Promise.all([
            apiGet('/api/teacher_schedule?slug=' + encodeURIComponent(teacher.slug)),
            typeof apiLoadCustomSchedule === 'function'
                ? apiLoadCustomSchedule(scopeKey).catch(() => [])
                : Promise.resolve([])
        ]);
        if (loadSeq !== _scheduleLoadSeq || _teacherSelectionChanged(teacher.slug)) return;
        cachedSchedule = applyTimeFix(
            typeof teacherScheduleItems === 'function' ? teacherScheduleItems(raw) : (Array.isArray(raw) ? raw : [])
        );
        customScheduleItems = Array.isArray(customData) ? customData : [];
        let scheduleLoaded = true;
        renderCalendar();

        if (typeof fetchSubjectSettings === 'function') {
            try { await fetchSubjectSettings(); } catch (e) { console.error('subject settings load failed:', e); }
        }
        if (loadSeq !== _scheduleLoadSeq || _teacherSelectionChanged(teacher.slug)) return;

        if (scheduleLoaded) {
            renderCalendar();
            if (typeof renderCharts === 'function') {
                try { renderCharts(); } catch (e) { console.error('renderCharts failed:', e); }
            }
        }
        updateScheduleStatus();
        refreshNotifications();
    } catch (e) {
        console.error('teacher schedule load failed:', e);
        if (loadSeq !== _scheduleLoadSeq || _teacherSelectionChanged(teacher.slug)) return;
        if (cal) {
            cal.innerHTML = `
                <div class="empty-state empty-state-wide">
                    <div class="empty-state-icon">⚠️</div>
                    <div class="empty-state-title">Не удалось загрузить расписание</div>
                    <div class="empty-state-text">${escapeHtml(apiErrorText(e, { subject: 'расписание преподавателя' }))}</div>
                </div>`;
        }
    } finally {
        if (loadSeq === _scheduleLoadSeq) hideGlobalLoader();
    }
}

async function syncSemesterData(group, subgroup) {
    try {
        let newData = applyTimeFix(await apiSyncSchedule(group, subgroup));

        if (!Array.isArray(newData) || newData.length === 0) return;

        // Ответ по группе, которую уже сменили, не применяем.
        if (!_stillSameSelection(group, subgroup)) {
            console.log('[sync] selection changed — result discarded');
            return;
        }

        // Согласовано с серверной защитой (<50%). Раньше здесь был
        // порог 90%, который отвергал легитимное сокращение расписания.
        if (cachedSchedule && cachedSchedule.length > 0
            && newData.length < cachedSchedule.length * 0.5) {
            console.error("Критический сбой СевГУ: попытка затереть расписание.");
            return;
        }

        if (typeof saveSyncTime === 'function') {
            saveSyncTime(group, subgroup);
        }

        if (isScheduleDifferent(newData, cachedSchedule)) {
            cachedSchedule = newData;
            renderCalendar();
            try { renderCharts(); } catch (e) { console.error(e); }
            updateScheduleStatus();
            refreshNotifications();
            showUpdateNotification("Ваше расписание обновлено в фоне");
            if (window.isProActive && typeof syncMoodleCourseLinksToSchedule === 'function') {
                syncMoodleCourseLinksToSchedule();
            }
        }

        if (typeof renderSyncFreshness === 'function') renderSyncFreshness();

    } catch (e) {
        if (e.status === 429) {
            console.warn("[sync] rate-limited, попробуем позже");
            return;
        }
        console.error("Ошибка синхронизации расписания", e);
    }
}

// ============================================================
//  ВЫБОР ГРУППЫ
// ============================================================

function openGroupSetup(force = false) {
    const modalEl = document.getElementById('groupSetupModal');
    if (!modalEl) return;

    const input    = document.getElementById('setupGroupInput');
    const select   = document.getElementById('setupSubgroupInput');
    const closeBtn = document.getElementById('groupSetupCloseBtn');

    const currentGroup = (document.getElementById('groupSelect').value || '').trim();
    const currentSub   = document.getElementById('subgroupSelect').value || '0';

    if (currentGroup) {
        input.value = currentGroup;
        select.value = currentSub;
    } else {
        input.value = '';
        select.value = '0';
    }

    // Закрыть крестиком можно только если группа уже выбрана.
    // Первый заход (force && нет группы) — модалка без крестика.
    if (force && !currentGroup) {
        closeBtn.style.display = 'none';
        modalEl.dataset.locked = '1';
    } else {
        closeBtn.style.display = '';
        delete modalEl.dataset.locked;
    }

    const modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl, {
        backdrop: 'static',
        keyboard: false,
    });
    modal.show();

    setTimeout(() => { if (input) input.focus(); }, 300);
}

function openGroupSetupFromSettings() {
    const settingsModalEl = document.getElementById('settingsModal');
    const settingsModal = bootstrap.Modal.getInstance(settingsModalEl);
    if (settingsModal) settingsModal.hide();

    // После скрытия настроек открываем модалку группы.
    setTimeout(() => openGroupSetup(false), 250);
}

async function confirmGroupSetup() {
    const groupInput    = document.getElementById('setupGroupInput');
    const subgroupInput = document.getElementById('setupSubgroupInput');
    const group = (groupInput.value || '').trim();
    const subgroup = subgroupInput.value || '0';

    if (!group) {
        alert('Введите группу');
        return;
    }

    await ensureGroupsLoaded();
    if (validGroups.size > 0 && !validGroups.has(group.toUpperCase())) {
        let add = confirm(`Группа «${group}» не найдена в справочнике.\n\nДобавить её?`);
        if (!add) return;
        try {
            await apiAddCustomGroup(group);
            validGroups.add(group.toUpperCase());
            allGroups.push(group);
        } catch (e) { console.error(e); }
    }

    document.getElementById('groupSelect').value = group;
    document.getElementById('subgroupSelect').value = subgroup;
    updateGroupDisplay();

    localStorage.setItem('savedGroup', group);
    localStorage.setItem('savedSubgroup', subgroup);
    if (typeof syncServerNotificationGroup === 'function') {
        syncServerNotificationGroup(group, subgroup);
    }
    if (typeof syncCurrentAccountMeta === 'function') {
        syncCurrentAccountMeta();
    }

    const modalEl = document.getElementById('groupSetupModal');
    const modal = modalEl ? bootstrap.Modal.getInstance(modalEl) : null;
    if (modal && modalEl.classList.contains('show')) {
        modalEl.addEventListener('hidden.bs.modal', () => {
            if (typeof maybePromptAppLockSetup === 'function') {
                maybePromptAppLockSetup();
            }
        }, { once: true });
        modal.hide();
    } else {
        if (modal) modal.hide();
        if (typeof maybePromptAppLockSetup === 'function') {
            maybePromptAppLockSetup();
        }
    }

    await fetchSemesterData();
}