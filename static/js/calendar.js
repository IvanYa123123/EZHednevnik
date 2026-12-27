// Оркестратор календаря: строит сетку из карточек, разложенных
// в calendar-cards.js, и делегирует взаимодействие в calendar-day.js.

// ============================================================
//  КАСТОМНЫЕ ЭЛЕМЕНТЫ (события и пары, добавленные вручную)
// ============================================================

const _CUSTOM_PAIR_STARTS = {
    '08:30': 1, '10:10': 2, '11:50': 3, '14:00': 4,
    '15:40': 5, '17:20': 6, '19:00': 7, '20:40': 8,
};

const _exceptionsCache = new Map();

function _parseItemExceptions(raw) {
    const key = raw || '[]';
    if (Array.isArray(key)) return key;
    if (_exceptionsCache.has(key)) return _exceptionsCache.get(key);
    let parsed = [];
    try {
        const res = JSON.parse(key);
        if (Array.isArray(res)) parsed = res;
    } catch (e) {}
    if (_exceptionsCache.size > 500) _exceptionsCache.clear();
    _exceptionsCache.set(key, parsed);
    return parsed;
}

function getCustomItemsForDate(dateStr) {
    let items = [];
    let [ty, tm, td] = dateStr.split('-');
    let tDate = new Date(ty, tm - 1, td);

    customScheduleItems.forEach(item => {
        let [by, bm, bd] = item.base_date.split('-');
        let bDate = new Date(by, bm - 1, bd);
        if (tDate < bDate) return;

        const exceptions = _parseItemExceptions(item.exceptions);
        if (exceptions.includes(dateStr)) return;

        let diffDays = Math.round(Math.abs(tDate - bDate) / (1000 * 60 * 60 * 24));
        let match = false;
        if (item.recurrence === 'none' && diffDays === 0) match = true;
        else if (item.recurrence === 'weekly' && diffDays % 7 === 0) match = true;
        else if (item.recurrence === 'biweekly' && diffDays % 14 === 0) match = true;

        if (match) {
            const isEvent = item.is_event === 1;
            const startPart = String(item.time_range || '').split(/\s*[-–—]\s*/)[0].trim();
            const inferredN = (!isEvent && _CUSTOM_PAIR_STARTS[startPart]) ? _CUSTOM_PAIR_STARTS[startPart] : null;
            items.push({
                is_custom: true,
                custom_id: item.id,
                base_date: item.base_date,
                recurrence: item.recurrence,
                exceptions: item.exceptions,
                is_event: isEvent,
                n: inferredN,
                date: dateStr,
                time_range: item.time_range,
                lesson: item.lesson,
                type_name: item.type_name,
                teacher: item.teacher,
                location: item.location
            });
        }
    });
    return items;
}

function _sortItemsByTime(a, b) {
    let aTime = a.time_range ? a.time_range.split(' - ')[0] : "99:99";
    let bTime = b.time_range ? b.time_range.split(' - ')[0] : "99:99";
    return aTime.localeCompare(bTime);
}

// ============================================================
//  ИНДЕКС РАСПИСАНИЯ ПО ДАТАМ
// ============================================================

function _buildScheduleByDate() {
    const map = new Map();
    if (!Array.isArray(cachedSchedule)) return map;
    for (let i = 0; i < cachedSchedule.length; i++) {
        const it = cachedSchedule[i];
        let bucket = map.get(it.date);
        if (!bucket) { bucket = []; map.set(it.date, bucket); }
        bucket.push(it);
    }
    return map;
}

// ============================================================
//  КОЛОНКА ДНЯ
// ============================================================

function _alignExpandedPairRows(cal) {
    if (typeof expandPairsMode === 'undefined' || !expandPairsMode) return;
    // В полноэкранном дне остальные колонки скрыты: их высота равна 0,
    // поэтому замерять строки таблицы здесь нельзя — получим «сжатые»
    // карточки после выхода из полноэкранного режима.
    if (cal.classList && cal.classList.contains('has-fullscreen')) return;
    const byPair = new Map();
    // Проход 1 (write): сбрасываем minHeight у всех карточек за один раз.
    cal.querySelectorAll('.day-col .schedule-details-inner .schedule-item').forEach(card => {
        card.style.minHeight = '';
        const n = card.dataset.pairN;
        if (!n) return;
        let bucket = byPair.get(n);
        if (!bucket) { bucket = []; byPair.set(n, bucket); }
        bucket.push(card);
    });
    // Проход 2 (read): замеряем высоты одним reflow вместо N по строкам.
    const maxHeights = new Map();
    byPair.forEach((cards, n) => {
        let max = 0;
        for (let i = 0; i < cards.length; i++) {
            const h = cards[i].offsetHeight;
            if (h > max) max = h;
        }
        maxHeights.set(n, max);
    });
    // Проход 3 (write): применяем вычисленные minHeight пакетом.
    byPair.forEach((cards, n) => {
        const px = maxHeights.get(n) + 'px';
        for (let i = 0; i < cards.length; i++) {
            cards[i].style.minHeight = px;
        }
    });
}

let _pairRowsResizeTimer = null;
if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
        if (typeof expandPairsMode === 'undefined' || !expandPairsMode) return;
        clearTimeout(_pairRowsResizeTimer);
        _pairRowsResizeTimer = setTimeout(() => {
            const cal = document.getElementById('calendar');
            if (cal) _alignExpandedPairRows(cal);
        }, 120);
    });
}

function _renderDayColumn(dateStr, displayDate, isToday, eventItems, pairItems, isExpanded, weekPairNumbers = null) {
    let eventsHtml = "";
    if (eventItems.length > 0) {
        eventsHtml = '<div class="day-events-block mt-2">';
        eventItems.forEach(ev => { eventsHtml += _renderEventCard(ev); });
        eventsHtml += '</div>';
    }

    let scheduleHtml = "";
    const tableMode = typeof expandPairsMode !== 'undefined' && !!expandPairsMode
        && Array.isArray(weekPairNumbers);
    if (pairItems.length > 0 || (tableMode && weekPairNumbers.length > 0)) {
        // Время берём через _safePairTime (status.js): у кастомных пар
        // time_range может быть пустым — раньше это давало «🕒 Пары:  - ».
        const startTime = pairItems.length ? _safePairTime(pairItems[0], 'start') : '';
        const endTime   = pairItems.length ? _safePairTime(pairItems[pairItems.length - 1], 'end') : '';
        const timeLabel = (startTime || endTime)
            ? `: ${startTime}${startTime && endTime ? ' - ' : ''}${endTime}`
            : '';
        const forceExpanded = isExpanded || (typeof expandPairsMode !== 'undefined' && expandPairsMode);
        const expandedClass = forceExpanded ? ' class="expanded"' : '';
        // Помечаем только те дни, которые раскрыл сам режим, — ручное
        // раскрытие/полноэкранный день должны пережить выключение режима.
        const forcedAttr = (forceExpanded && !isExpanded) ? ' data-forced-expand="1"' : '';
        const arrowIcon = forceExpanded ? '▲' : '▼';
        const safeTimeLabel = typeof escapeHtml === 'function'
            ? escapeHtml(timeLabel)
            : String(timeLabel || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        const hideSummary = typeof expandPairsMode !== 'undefined' && !!expandPairsMode;
        const summaryHtml = hideSummary ? '' : `
            <div class="schedule-summary shadow-sm" onclick="toggleSchedule('${dateStr}')">
                🕒 Пары${safeTimeLabel} <span id="arrow-${dateStr}">${arrowIcon}</span>
            </div>`;

        scheduleHtml += `${summaryHtml}
            <div id="schedule-details-${dateStr}"${expandedClass}${forcedAttr}>
                <div class="schedule-details-inner">
        `;
        if (tableMode) {
            // Режим «всё раскрыто» = таблица: строка на номер пары, пустая
            // ячейка там, где в этот день пары с таким номером нет.
            const byNumber = new Map();
            const unnumbered = [];
            pairItems.forEach(item => {
                if (item.n == null || item.n === '') { unnumbered.push(item); return; }
                const n = Number(item.n);
                if (!byNumber.has(n)) byNumber.set(n, []);
                byNumber.get(n).push(item);
            });
            weekPairNumbers.forEach(n => {
                const items = byNumber.get(n) || [];
                if (items.length) {
                    items.forEach(item => { scheduleHtml += _renderPairCard(item); });
                } else {
                    scheduleHtml += `<div class="schedule-item pair-row-spacer pair-add-slot"
                        data-date="${dateStr}" data-pair-n="${n}" role="button" tabindex="0"
                        title="Добавить пару или событие"
                        onclick="openCustomScheduleModal('${dateStr}', null, ${n})"
                        onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openCustomScheduleModal('${dateStr}', null, ${n}); }">
                        <span class="pair-num-badge pair-add-num" aria-hidden="true">${n}</span>
                        <span class="pair-add-plus" aria-hidden="true">+</span>
                    </div>`;
                }
            });
            unnumbered.forEach(item => { scheduleHtml += _renderPairCard(item); });
        } else {
            pairItems.forEach(item => { scheduleHtml += _renderPairCard(item); });
        }
        scheduleHtml += `</div></div>`;
    } else if (eventItems.length === 0) {
        scheduleHtml = `<div class="empty-state-inline">
            <span class="empty-state-inline-icon">☕</span>
            <span>Свободный день</span>
        </div>`;
    }

    return `
        <div class="day-col ${isToday ? 'day-today' : ''}" id="day-col-${dateStr}" ondragover="allowDrop(event)" ondrop="drop(event, '${dateStr}')">
            <div class="day-header">
                <div class="day-nav-buttons day-nav-buttons-left">
                    <button type="button" class="btn btn-outline-secondary fw-bold"
                            onclick="event.stopPropagation(); navigateNoteFromHere(-1)"
                            title="Предыдущая заметка (клавиша [)">📝‹</button>
                    <button type="button" class="btn btn-outline-secondary fw-bold"
                            onclick="event.stopPropagation(); navigateNoteFromHere(1)"
                            title="Следующая заметка (клавиша ])">📝›</button>
                </div>
                <span class="day-nav-center">${displayDate}</span>
                <div class="day-nav-buttons day-nav-buttons-right">
                    <button type="button" class="btn btn-outline-secondary fw-bold"
                            onclick="event.stopPropagation(); navigateEventFromHere(-1)"
                            title="Предыдущее событие (клавиша {)">🎯‹</button>
                    <button type="button" class="btn btn-outline-secondary fw-bold"
                            onclick="event.stopPropagation(); navigateEventFromHere(1)"
                            title="Следующее событие (клавиша })">🎯›</button>
                </div>
            </div>

            <div class="day-schedule-wrap">
                <div class="mb-2">${scheduleHtml}</div>
                ${eventsHtml}
            </div>

            <div class="day-tasks-wrap d-flex flex-column" style="flex-grow: 1;">
                <div id="tasks-${dateStr}" style="flex-grow: 1; min-height: 50px;"></div>

                <div id="expand-btn-wrap-${dateStr}" style="display: none; text-align: center; margin-top: 6px;">
                    <button type="button" class="day-expand-btn" onclick="toggleExpandDay('${dateStr}')">
                        <span class="day-expand-icon">▼</span>
                        <span class="day-expand-label">Развернуть</span>
                    </button>
                </div>

                <div class="text-center mt-2 d-flex justify-content-center gap-2">
                    <button class="btn btn-outline-primary btn-sm rounded-circle fw-bold shadow-sm"
                            style="width: 28px; height: 28px; line-height: 12px; padding: 0;"
                            onclick="toggleTaskInput('${dateStr}')" title="Добавить заметку">+</button>
                    <button class="btn btn-outline-success btn-sm rounded-circle fw-bold shadow-sm"
                            style="width: 28px; height: 28px; line-height: 12px; padding: 0;"
                            onclick="openCustomScheduleModal('${dateStr}')" title="Добавить в расписание">+</button>
                </div>

                <div id="task-input-wrap-${dateStr}" style="display: none;" class="mt-2">
                    <textarea id="task-input-${dateStr}" class="form-control form-control-sm"
                           placeholder="Текст заметки" rows="2" style="resize: none;"
                           onkeydown="handleNewTask(event, '${dateStr}')"
                           onblur="handleTaskBlur('${dateStr}')"></textarea>
                </div>
            </div>
        </div>
    `;
}

// ============================================================
//  ГЛАВНЫЙ РЕНДЕР
// ============================================================

function _calendarVisibleDays() {
    // Если пользователь перешёл на воскресенье (поиск, мини-календарь,
    // стрелка с субботы), показываем колонку, иначе день «не существует».
    if (typeof expandedDayDateStr !== 'undefined' && expandedDayDateStr) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expandedDayDateStr);
        if (m) {
            const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
            if (d.getDay() === 0) return 7;
        }
    }
    return (typeof hideSunday !== 'undefined' && hideSunday) ? 6 : 7;
}

function _applyExpandedDayState() {
    const grid = document.querySelector('.calendar-grid');
    if (!expandedDayDateStr) {
        if (grid) grid.classList.remove('has-fullscreen');
        return;
    }
    const col = document.getElementById(`day-col-${expandedDayDateStr}`);
    if (!col || !grid) {
        expandedDayDateStr = null;
        if (grid) grid.classList.remove('has-fullscreen');
        return;
    }
    col.classList.add('fullscreen-day');
    grid.classList.add('has-fullscreen');

    let btn = document.querySelector(`#expand-btn-wrap-${expandedDayDateStr} .day-expand-btn`);
    if (btn) {
        btn.classList.add('is-expanded');
        let lbl = btn.querySelector('.day-expand-label');
        if (lbl) lbl.textContent = 'Свернуть';
    }

    let details = document.getElementById(`schedule-details-${expandedDayDateStr}`);
    let arrow   = document.getElementById(`arrow-${expandedDayDateStr}`);
    if (details) details.classList.add('expanded');
    if (arrow) arrow.textContent = "▲";
}

let _calendarRenderToken = 0;

async function renderCalendar() {
    // Рендер может быть запущен повторно, пока предыдущий ждёт задачи.
    // Устаревший вызов не должен дорисовывать карточки в новый DOM.
    const renderToken = ++_calendarRenderToken;
    const calDir = window._calDir;
    window._calDir = null;

    // Запоминаем, какие дни были развёрнуты
    let openDays = new Set();
    document.querySelectorAll('div[id^="schedule-details-"]').forEach(el => {
        // Принудительно раскрытые режимом «Развёрнутый» дни не считаем
        // ручным состоянием: иначе после выключения режима они остаются
        // раскрытыми до перезагрузки страницы.
        if (el.dataset.forcedExpand === '1') return;
        if (el.classList.contains('expanded')) {
            openDays.add(el.id.replace('schedule-details-', ''));
        }
    });

    updateWeekDropdown();

    const cal = document.getElementById("calendar");
    if (!cal) return;

    cal.classList.remove('slide-left', 'slide-right', 'fade-in');
    void cal.offsetWidth;
    if (calDir === 'right')      cal.classList.add('slide-right');
    else if (calDir === 'left')  cal.classList.add('slide-left');
    else                         cal.classList.add('fade-in');

    cal.innerHTML = "";

    const startStr = getLocalDateStr(currentBaseDate);
    const endD = new Date(currentBaseDate);
    endD.setDate(endD.getDate() + 6);
    const endStr = getLocalDateStr(endD);
    const realTodayStr = getLocalDateStr(new Date());

    const isTeacher = (typeof isTeacherRole === 'function' && isTeacherRole());
    const currentGroup = isTeacher
        ? ((typeof getEzhTeacher === 'function' ? getEzhTeacher().slug : localStorage.getItem('ezhTeacherSlug')) || '')
        : (document.getElementById('groupSelect')?.value || '').trim();
    if (!currentGroup) {
        cal.classList.remove('has-fullscreen');
        cal.innerHTML = `
            <div class="empty-state empty-state-wide">
                <div class="empty-state-icon">${isTeacher ? '🎓' : '📚'}</div>
                <div class="empty-state-title">${isTeacher ? 'Выберите преподавателя' : 'Выберите группу'}</div>
                <div class="empty-state-text">${isTeacher
                    ? 'Выберите преподавателя в настройках роли, чтобы открыть расписание.'
                    : 'Введите номер группы в настройках и сохраните выбор.'}</div>
            </div>`;
        if (typeof renderSyncFreshness === 'function') renderSyncFreshness();
        if (typeof renderMiniCalendar === 'function') renderMiniCalendar();
        return;
    }

    const scheduleByDate = _buildScheduleByDate();
    const htmlParts = [];
    const tableMode = typeof expandPairsMode !== 'undefined' && !!expandPairsMode;

    // Строки таблицы — только те номера пар, которые реально есть на неделе.
    let weekPairNumbers = null;
    if (tableMode) {
        const numbers = new Set();
        const dayCount = _calendarVisibleDays();
        for (let i = 0; i < dayCount; i++) {
            const d = new Date(currentBaseDate);
            d.setDate(d.getDate() + i);
            const dateStr = getLocalDateStr(d);
            const all = (scheduleByDate.get(dateStr) || []).concat(getCustomItemsForDate(dateStr));
            all.forEach(item => {
                if (item.is_custom && item.is_event) return;
                if (item.n != null && item.n !== '') numbers.add(Number(item.n));
            });
        }
        weekPairNumbers = Array.from(numbers).sort((a, b) => a - b);
    }

    const dayCount = _calendarVisibleDays();
    for (let i = 0; i < dayCount; i++) {
        const d = new Date(currentBaseDate);
        d.setDate(d.getDate() + i);
        const dateStr = getLocalDateStr(d);
        const displayDate = d.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' }).toUpperCase();
        const isToday = (dateStr === realTodayStr);

        const daySchedule = scheduleByDate.get(dateStr) || [];
        const customItems = getCustomItemsForDate(dateStr);
        const allItems = daySchedule.concat(customItems);

        const eventItems = allItems.filter(x => x.is_custom && x.is_event);
        const pairItems  = allItems.filter(x => !(x.is_custom && x.is_event));

        eventItems.sort(_sortItemsByTime);
        pairItems.sort(_sortItemsByTime);

        const isExpanded = openDays.has(dateStr);
        htmlParts.push(_renderDayColumn(dateStr, displayDate, isToday, eventItems, pairItems, isExpanded, weekPairNumbers));
    }

    cal.innerHTML = htmlParts.join('');
    cal.classList.toggle('expand-pairs-mode', typeof expandPairsMode !== 'undefined' && !!expandPairsMode);
    cal.classList.toggle('hide-sunday', _calendarVisibleDays() === 6);

    // Развёрнутый день применяем сразу: иначе .has-fullscreen скрывает
    // все колонки, пока класс полного экрана ещё не выставлен.
    _applyExpandedDayState();

    // Раскладываем «+ Заметка»: где поместилась — в топе, где нет — в футере
    _layoutScheduleNotes(cal);
    _alignExpandedPairRows(cal);
    if (tableMode && typeof preloadStudentTeachersForTable === 'function') {
        preloadStudentTeachersForTable();
    }

    try {
        let tasks = await apiLoadTasks(startStr, endStr);
        if (renderToken !== _calendarRenderToken) return;
        if (typeof renderTasksStaggered === 'function') {
            renderTasksStaggered(tasks);
        } else {
            tasks.forEach(t => renderTask(t));
        }
    } catch (e) { console.error("Tasks load error", e); }
    if (renderToken !== _calendarRenderToken) return;

    renderFriendsCalendar(calDir);
    if (typeof renderTeachersCalendars === 'function') renderTeachersCalendars();
    if (typeof renderTeachingLoad === 'function') renderTeachingLoad();
    if (typeof refreshRoomsForCurrentWeek === 'function') refreshRoomsForCurrentWeek();
    if (typeof refreshRoomOccupancy === 'function') refreshRoomOccupancy(false);

    if (typeof renderSyncFreshness === 'function') renderSyncFreshness();
    if (typeof renderMiniCalendar === 'function') renderMiniCalendar();
    
    // ВЫЗОВ ВИДЖЕТА "ПРЕДЛОЖЕНИЯ"
    if (typeof renderSuggestions === 'function') {
        try { renderSuggestions(); } catch (e) { console.error(e); }
    }

    if (expandedDayDateStr) rebalanceDayText(expandedDayDateStr);
    if (typeof window.ensureNewYearSnowmen === 'function') {
        window.ensureNewYearSnowmen();
    }
}

// ============================================================
//  ИНДИКАТОР СВЕЖЕСТИ
// ============================================================

function _formatAgo(ms) {
    const diff = Date.now() - ms;
    if (diff < 60 * 1000) return 'только что';
    const min = Math.floor(diff / 60000);
    if (min < 60) return `${min} ${plural(min, 'минуту', 'минуты', 'минут')} назад`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h} ${plural(h, 'час', 'часа', 'часов')} назад`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d} ${plural(d, 'день', 'дня', 'дней')} назад`;
    return 'давно';
}

function renderSyncFreshness() {
    const el = document.getElementById('syncFreshness');
    if (!el) return;

    const bindRefreshClick = (titleText) => {
        el.style.cursor = '';
        el.title = '';
        el.onclick = null;
        const badge = el.querySelector('.sync-fresh');
        if (!badge) return;
        badge.style.cursor = 'pointer';
        badge.title = titleText;
        badge.onclick = (e) => {
            if (e && e.stopPropagation) e.stopPropagation();
            if (typeof manualRefresh === 'function') manualRefresh();
        };
    };

    const group    = (document.getElementById('groupSelect')?.value || '').trim();
    const subgroup = document.getElementById('subgroupSelect')?.value || '0';
    if (typeof isTeacherRole === 'function' && isTeacherRole()) {
        el.innerHTML = '<button type="button" class="sync-fresh sync-fresh-ok">🔄 расписание</button>';
        bindRefreshClick('Обновить расписание преподавателя');
        return;
    }
    if (!group) {
        el.style.cursor = '';
        el.title = '';
        el.onclick = null;
        el.textContent = '';
        return;
    }

    const ts = (typeof getSyncTime === 'function') ? getSyncTime(group, subgroup) : null;
    if (!ts) {
        el.innerHTML = '<button type="button" class="sync-fresh sync-fresh-cache">📦 из кэша</button>';
        bindRefreshClick('Расписание загружено из локального кэша. Нажмите, чтобы синхронизировать');
        return;
    }

    const age = Date.now() - ts;
    const isFresh = age < 6 * 60 * 60 * 1000;
    const cls = isFresh ? 'sync-fresh-ok' : 'sync-fresh-cache';
    const icon = isFresh ? '🔄' : '📦';
    const hint = isFresh
        ? 'Синхронизировано недавно. Нажмите, чтобы синхронизировать расписание'
        : 'Давно не синхронизировано. Нажмите, чтобы синхронизировать расписание';

    el.innerHTML = `<button type="button" class="sync-fresh ${cls}">${icon} ${_formatAgo(ts)}</button>`;
    bindRefreshClick(hint);
}