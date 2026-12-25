// Кастомное расписание (события и пары) + настройки предметов.

const classTimes = {
    "1": {start: "08:30", end: "10:00"},
    "2": {start: "10:10", end: "11:40"},
    "3": {start: "11:50", end: "13:20"},
    "4": {start: "14:00", end: "15:30"},
    "5": {start: "15:40", end: "17:10"},
    "6": {start: "17:20", end: "18:50"},
    "7": {start: "19:00", end: "20:30"},
    "8": {start: "20:40", end: "22:10"}
};

function updateTimeFromClassNum() {
    let num = document.getElementById('csClassNum').value;
    if (classTimes[num]) {
        document.getElementById('csTimeStart').value = classTimes[num].start;
        document.getElementById('csTimeEnd').value   = classTimes[num].end;
    }
}

let _currentTableSlotSuggestions = [];
const _tableTeacherPreloadStarted = new Set();

function _tableTeacherNameKey(name) {
    return String(name || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

function _tableLessonNorm(name) {
    return String(name || '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

function _tableLessonsSimilar(a, b) {
    const x = _tableLessonNorm(a);
    const y = _tableLessonNorm(b);
    if (!x || !y) return false;
    if (x === y || x.includes(y) || y.includes(x)) return true;
    let i = 0;
    while (i < x.length && i < y.length && x[i] === y[i]) i++;
    return i >= 12;
}

function _inferPairNumberFromTimeRange(timeRange) {
    const start = String(timeRange || '').split(' - ')[0].trim();
    if (!start) return null;
    for (const num in classTimes) {
        if (classTimes[num].start === start) return Number(num);
    }
    return null;
}

function _collectStudentTeachersMap() {
    const bySlug = new Map();
    const pendingSlugs = [];
    const seenNames = new Map();

    const addTeacherEntry = (name, slug, lesson) => {
        const nameKey = _tableTeacherNameKey(name);
        if (!nameKey && !slug) return;
        let resolvedSlug = slug || '';
        if (!resolvedSlug && nameKey && typeof trackedTeachers !== 'undefined' && Array.isArray(trackedTeachers)) {
            const tr = trackedTeachers.find(t => _tableTeacherNameKey(t.name) === nameKey);
            if (tr && tr.slug) resolvedSlug = tr.slug;
        }
        if (!resolvedSlug && nameKey && typeof teachersAllList !== 'undefined' && Array.isArray(teachersAllList)) {
            const found = teachersAllList.find(t => _tableTeacherNameKey(t.name) === nameKey);
            if (found && found.slug) resolvedSlug = found.slug;
        }
        if (resolvedSlug) {
            let entry = bySlug.get(resolvedSlug);
            if (!entry) {
                entry = { slug: resolvedSlug, name: String(name || '').trim(), lessons: new Set() };
                bySlug.set(resolvedSlug, entry);
            }
            if (!entry.name && name) entry.name = String(name).trim();
            if (lesson) entry.lessons.add(lesson);
        } else if (nameKey && name) {
            if (!seenNames.has(nameKey)) seenNames.set(nameKey, new Set());
            if (lesson) seenNames.get(nameKey).add(lesson);
        }
    };

    if (typeof cachedSchedule !== 'undefined' && Array.isArray(cachedSchedule)) {
        cachedSchedule.forEach(item => {
            if (!item || !item.teacher) return;
            addTeacherEntry(item.teacher, item.teacher_slug || '', item.lesson || '');
        });
    }
    if (typeof cachedSubjectSettings !== 'undefined' && cachedSubjectSettings) {
        for (const subjKey in cachedSubjectSettings) {
            const cfg = cachedSubjectSettings[subjKey];
            if (cfg && cfg.teacher) {
                addTeacherEntry(cfg.teacher, '', subjKey.split(' (')[0]);
            }
        }
    }
    return { bySlug, missingNames: seenNames, pendingSlugs };
}

function getTableSlotSuggestions(dateStr, pairNum) {
    if (!dateStr || pairNum == null) return [];
    if (typeof isTeacherRole === 'function' && isTeacherRole()) return [];
    if (typeof teacherSchedulesCache === 'undefined' || !teacherSchedulesCache) return [];

    const num = Number(pairNum);
    const { bySlug } = _collectStudentTeachersMap();
    const results = [];
    const seen = new Set();

    bySlug.forEach((info, slug) => {
        const schedule = teacherSchedulesCache[slug];
        if (!Array.isArray(schedule) || schedule.length === 0) return;
        schedule.forEach(pair => {
            if (!pair || pair.date !== dateStr) return;
            const pairN = (pair.n != null && pair.n !== '')
                ? Number(pair.n)
                : _inferPairNumberFromTimeRange(pair.time_range);
            if (pairN !== num) return;

            const typeName = String(pair.type_name || '').trim();
            const typeNorm = typeName.toUpperCase();
            if (typeNorm !== 'ПЗ' && typeNorm !== 'ЛЗ') return;

            const timeRange = pair.time_range || (classTimes[String(num)] ? `${classTimes[String(num)].start} - ${classTimes[String(num)].end}` : '');
            const lesson = pair.lesson || 'Пара';
            const dedupKey = `${slug}|${timeRange}|${lesson}|${typeName}`;
            if (seen.has(dedupKey)) return;
            seen.add(dedupKey);

            let matchesUserSubject = false;
            info.lessons.forEach(uLesson => {
                if (_tableLessonsSimilar(uLesson, lesson)) matchesUserSubject = true;
            });

            const groupsStr = Array.isArray(pair.groups)
                ? pair.groups.join(', ')
                : String(pair.groups || '');

            results.push({
                date: dateStr,
                n: num,
                time_range: timeRange,
                lesson,
                type_name: typeName,
                teacher: pair.teacher || info.name || slug,
                teacher_slug: slug,
                location: pair.location || '',
                groups: groupsStr,
                matchesUserSubject,
            });
        });
    });

    results.sort((a, b) =>
        (b.matchesUserSubject ? 1 : 0) - (a.matchesUserSubject ? 1 : 0) ||
        a.lesson.localeCompare(b.lesson, 'ru') ||
        a.teacher.localeCompare(b.teacher, 'ru')
    );
    return results;
}

async function preloadStudentTeachersForTable() {
    if (typeof isTeacherRole === 'function' && isTeacherRole()) return;
    if (typeof loadTeacherSchedule !== 'function') return;

    let { bySlug, missingNames } = _collectStudentTeachersMap();
    if (missingNames.size > 0 && typeof ensureAllTeachersLoaded === 'function') {
        try {
            await ensureAllTeachersLoaded();
            ({ bySlug } = _collectStudentTeachersMap());
        } catch (e) { /* не критично */ }
    }

    const toFetch = [];
    bySlug.forEach((_info, slug) => {
        const cached = (typeof teacherSchedulesCache !== 'undefined') ? teacherSchedulesCache[slug] : null;
        if (Array.isArray(cached) && cached.length > 0) return;
        if (_tableTeacherPreloadStarted.has(slug)) return;
        _tableTeacherPreloadStarted.add(slug);
        toFetch.push(
            loadTeacherSchedule(slug).catch(() => {})
        );
    });
    if (toFetch.length > 0) {
        await Promise.all(toFetch);
    }
}

function _renderCsSuggestionList(suggestions) {
    const listEl = document.getElementById('csSuggestionList');
    if (!listEl) return;
    _currentTableSlotSuggestions = Array.isArray(suggestions) ? suggestions : [];
    const esc = (typeof escapeHtml === 'function')
        ? escapeHtml
        : (v => String(v || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])));

    if (_currentTableSlotSuggestions.length === 0) {
        listEl.innerHTML = '<div class="text-muted small py-2">Подходящих пар у ваших преподавателей на это время не найдено.</div>';
        return;
    }

    listEl.innerHTML = _currentTableSlotSuggestions.map((opt, idx) => {
        const meta = [];
        if (opt.location) meta.push(esc(opt.location));
        if (opt.groups) meta.push(esc(opt.groups));
        const typeBadge = opt.type_name
            ? `<span class="badge bg-primary-subtle text-primary border border-primary-subtle">${esc(opt.type_name)}</span>`
            : '';
        return `
            <div class="cs-suggestion-card">
                <div class="cs-suggestion-card-head">
                    <div class="fw-bold small">${esc(opt.lesson)} ${typeBadge}</div>
                    <button type="button" class="btn btn-sm btn-primary fw-bold text-nowrap"
                            onclick="applyTableSlotSuggestion(${idx})">Выбрать</button>
                </div>
                <div class="small">${esc(opt.teacher)}</div>
                ${meta.length ? `<div class="small text-muted">${meta.join(' · ')}</div>` : ''}
            </div>
        `;
    }).join('');
}

let _applyingSuggestion = false;

async function applyTableSlotSuggestion(idx) {
    if (_applyingSuggestion) return;
    const opt = _currentTableSlotSuggestions[idx];
    if (!opt) return;
    const group = _getCustomScheduleGroupKey();
    if (!group) return alert("Сначала выберите группу!");

    const payload = {
        group,
        base_date: opt.date,
        is_event: 0,
        time_range: opt.time_range,
        lesson: opt.lesson,
        type_name: opt.type_name || '',
        teacher: opt.teacher || '',
        location: opt.location || '',
        recurrence: 'none',
        exceptions: '[]',
    };

    _applyingSuggestion = true;
    try {
        try {
            await apiCreateCustomSchedule(payload);
        } catch (e) {
            return alert("Не удалось сохранить: " + (e && e.message ? e.message : e));
        }

        const modalEl = document.getElementById('customScheduleModal');
        const modal = (modalEl && typeof bootstrap !== 'undefined') ? bootstrap.Modal.getInstance(modalEl) : null;
        if (modal) modal.hide();
        await refreshCustomSchedule();
        if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('Пара преподавателя добавлена в расписание');
        }
    } finally {
        _applyingSuggestion = false;
    }
}

function toggleCsFields(syncTime = true) {
    const sugRadio = document.getElementById('csTypeSuggestion');
    const isSuggestion = !!(sugRadio && sugRadio.checked);
    const sugPanel = document.getElementById('csSuggestionPanel');
    const stdWrap = document.getElementById('csStandardFieldsWrap');
    const saveBtn = document.getElementById('csSaveBtn');

    if (sugPanel) sugPanel.style.display = isSuggestion ? 'block' : 'none';
    if (stdWrap) stdWrap.style.display = isSuggestion ? 'none' : 'block';
    if (saveBtn) saveBtn.style.display = isSuggestion ? 'none' : 'inline-block';
    if (isSuggestion) return;

    let isEvent = document.getElementById('csTypeEvent').checked;
    document.getElementById('csClassFields').style.display = isEvent ? 'none' : 'block';
    document.getElementById('csLessonLabel').textContent = isEvent ? 'Текст события' : 'Название предмета';

    let selectNum   = document.getElementById('csClassNum');
    let timeWrapper = document.getElementById('csTimeWrapper');

    if (isEvent) {
        selectNum.style.display = 'none';
        timeWrapper.style.display = 'flex';
    } else {
        selectNum.style.display = 'block';
        timeWrapper.style.display = 'flex';
        if (syncTime) updateTimeFromClassNum();
    }
}

function _defaultEventEndTime(hour) {
    return hour === 23 ? '23:59' : String(hour + 1).padStart(2, '0') + ':00';
}

function checkScheduleConflict(baseDateStr, timeRange, recurrence, ignoreCustomId = null) {
    let datesToCheck = [];
    let [y, m, d] = baseDateStr.split('-');
    let currD = new Date(y, m - 1, d);

    if (recurrence === 'none') {
        datesToCheck.push(baseDateStr);
    } else {
        let limit = recurrence === 'weekly' ? 25 : 12;
        for (let i = 0; i < limit; i++) {
            datesToCheck.push(getLocalDateStr(new Date(currD)));
            currD.setDate(currD.getDate() + (recurrence === 'weekly' ? 7 : 14));
        }
    }

    for (let checkDate of datesToCheck) {
        let dayConflicts = [];
        let daySched = cachedSchedule.filter(x => x.date === checkDate);
        for (let item of daySched) if (isTimeOverlap(timeRange, item.time_range)) dayConflicts.push(`парой "${item.lesson}"`);

        let customSched = getCustomItemsForDate(checkDate);
        for (let item of customSched) {
            if (item.custom_id == ignoreCustomId) continue;
            if (isTimeOverlap(timeRange, item.time_range)) {
                let kind = item.is_event ? 'событием' : 'кастомной парой';
                dayConflicts.push(`${kind} "${item.lesson}"`);
            }
        }

        if (dayConflicts.length === 1) return { conflict: true, msg: `Внимание! На ${checkDate} обнаружено пересечение с ${dayConflicts[0]}.` };
        if (dayConflicts.length > 1) return { conflict: true, msg: `Внимание! На ${checkDate} присутствуют многочисленные пересечения.` };
    }
    return null;
}

function askRecurrenceMode(actionTitle, targetDate) {
    return new Promise((resolve) => {
        document.getElementById('recurrenceActionTitle').textContent = actionTitle;
        let btnSingle = document.getElementById('btnRecurrenceSingle');
        let btnAll = document.getElementById('btnRecurrenceAll');
        btnSingle.textContent = `Только на этой неделе (${targetDate})`;

        let modalEl = document.getElementById('recurrenceActionModal');
        let modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);

        let newBtnSingle = btnSingle.cloneNode(true);
        btnSingle.parentNode.replaceChild(newBtnSingle, btnSingle);
        let newBtnAll = btnAll.cloneNode(true);
        btnAll.parentNode.replaceChild(newBtnAll, btnAll);

        let resolved = false;
        let resultValue = null;
        const finish = (value) => {
            if (resolved) return;
            resolved = true;
            resultValue = value;
            if (modal._isTransitioning) {
                modalEl.addEventListener('shown.bs.modal', () => modal.hide(), { once: true });
            } else {
                modal.hide();
            }
        };
        newBtnSingle.onclick = () => finish("1");
        newBtnAll.onclick = () => finish("2");
        modalEl.addEventListener('hidden.bs.modal', () => { resolve(resolved ? resultValue : null); }, { once: true });
        modal.show();
    });
}

function openCustomScheduleModal(dateStr, itemId = null, presetClassNum = null) {
    document.getElementById('csTargetDate').value = dateStr;
    let modalTitle = document.getElementById('customScheduleModalTitle');
    let delBtn = document.getElementById('csDeleteBtn');

    const sugWrap = document.getElementById('csTypeSuggestionWrap');
    const sugRadio = document.getElementById('csTypeSuggestion');
    if (sugWrap) sugWrap.style.display = 'none';
    if (sugRadio) sugRadio.checked = false;
    _renderCsSuggestionList([]);

    if (itemId) {
        let item = customScheduleItems.find(i => i.id === itemId);
        if (!item) return;
        document.getElementById('csId').value = item.id;
        document.getElementById('csBaseDate').value = item.base_date;
        modalTitle.textContent = 'Редактировать';
        delBtn.style.display = 'block';

        const timeParts = String(item.time_range || '').split(/[-–]/);
        const tStart = (timeParts[0] || '').trim();
        const tEnd = (timeParts[1] || '').trim();
        const csTimeStartEl = document.getElementById('csTimeStart');
        const csTimeEndEl = document.getElementById('csTimeEnd');
        if (csTimeStartEl) csTimeStartEl.value = tStart;
        if (csTimeEndEl) csTimeEndEl.value = tEnd;

        if (item.is_event) {
            document.getElementById('csTypeEvent').checked = true;
        } else {
            document.getElementById('csTypeClass').checked = true;
            for (let num in classTimes) {
                if (classTimes[num].start === tStart && classTimes[num].end === tEnd) {
                    document.getElementById('csClassNum').value = num;
                    break;
                }
            }
        }

        document.getElementById('csLesson').value = item.lesson;
        document.getElementById('csTypeName').value = item.type_name || '';
        document.getElementById('csTeacher').value = item.teacher || '';
        document.getElementById('csLocation').value = item.location || '';
        document.getElementById('csRecurrence').value = item.recurrence || 'none';
    } else {
        document.getElementById('csId').value = '';
        document.getElementById('csBaseDate').value = dateStr;
        modalTitle.textContent = 'Добавить в расписание';
        delBtn.style.display = 'none';

        const presetNum = presetClassNum != null ? String(presetClassNum) : null;
        if (presetNum && classTimes[presetNum]) {
            // Плюсик в пустой ячейке таблицы открывает пару с нужным номером.
            document.getElementById('csTypeClass').checked = true;
            document.getElementById('csClassNum').value = presetNum;
            document.getElementById('csTimeStart').value = classTimes[presetNum].start;
            document.getElementById('csTimeEnd').value   = classTimes[presetNum].end;
            const slotSuggestions = getTableSlotSuggestions(dateStr, presetNum);
            if (slotSuggestions.length > 0 && sugWrap) {
                _renderCsSuggestionList(slotSuggestions);
                sugWrap.style.display = '';
            }
        } else {
            document.getElementById('csTypeEvent').checked = true;
            let now = new Date();
            let h = now.getHours();
            document.getElementById('csTimeStart').value = String(h).padStart(2, '0') + ':00';
            document.getElementById('csTimeEnd').value   = _defaultEventEndTime(h);
        }

        document.getElementById('csLesson').value = '';
        document.getElementById('csTypeName').value = '';
        document.getElementById('csTeacher').value = '';
        document.getElementById('csLocation').value = '';
        document.getElementById('csRecurrence').value = 'none';
    }
    // При открытии на редактирование не перетираем сохранённое время
    // стандартной парой из селекта.
    toggleCsFields(false);

    let modalEl = document.getElementById('customScheduleModal');
    let modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);
    modal.show();
}

function _getCustomScheduleGroupKey() {
    if (typeof isTeacherRole === 'function' && isTeacherRole()) {
        const t = (typeof getEzhTeacher === 'function')
            ? getEzhTeacher()
            : { slug: localStorage.getItem('ezhTeacherSlug') || '' };
        return (t && t.slug) ? `teacher/${t.slug}` : '';
    }
    const sel = document.getElementById('groupSelect');
    return sel ? sel.value.trim() : '';
}

let _savingCustomSchedule = false;

async function saveCustomSchedule() {
    if (_savingCustomSchedule) return;
    let group = _getCustomScheduleGroupKey();
    if (!group) return alert("Сначала выберите группу или преподавателя!");
    const idEl = document.getElementById('csId');
    const targetDateEl = document.getElementById('csTargetDate');
    const startEl = document.getElementById('csTimeStart');
    const endEl = document.getElementById('csTimeEnd');
    const lessonEl = document.getElementById('csLesson');
    const baseDateEl = document.getElementById('csBaseDate');
    const typeEventEl = document.getElementById('csTypeEvent');
    const typeNameEl = document.getElementById('csTypeName');
    const teacherEl = document.getElementById('csTeacher');
    const locationEl = document.getElementById('csLocation');
    const recurrenceEl = document.getElementById('csRecurrence');
    if (!startEl || !endEl || !lessonEl || !baseDateEl) return;

    let id = idEl ? idEl.value : '';
    let targetDate = targetDateEl ? targetDateEl.value : '';
    let start = startEl.value;
    let end = endEl.value;
    let lessonText = lessonEl.value.trim();

    if (!start || !end || !lessonText) return alert("Заполните время и название!");
    if (start >= end) return alert("Ошибка: Начальное время должно быть строго раньше времени окончания!");
    let time_range = `${start} - ${end}`;

    let payload = {
        group: group,
        base_date: baseDateEl.value,
        is_event: typeEventEl?.checked ? 1 : 0,
        time_range: time_range,
        lesson: lessonText,
        type_name: (typeNameEl?.value || '').trim(),
        teacher: (teacherEl?.value || '').trim(),
        location: (locationEl?.value || '').trim(),
        recurrence: recurrenceEl?.value || 'none',
        exceptions: '[]'
    };

    let originalItem = id ? customScheduleItems.find(i => i.id == id) : null;
    let recurrenceMode = null;
    if (originalItem && originalItem.recurrence !== 'none') {
        recurrenceMode = await askRecurrenceMode("Изменить событие", targetDate);
        if (recurrenceMode !== "1" && recurrenceMode !== "2") return;
    }

    // Для «только это событие» проверяем единственную дату и не учитываем
    // будущие повторы старой серии — иначе появляются ложные конфликты.
    const effectiveRecurrence = recurrenceMode === "1" ? 'none' : payload.recurrence;
    let conflictBaseDate = payload.base_date;
    if (recurrenceMode === "1") {
        conflictBaseDate = targetDate;
    } else if (originalItem && originalItem.recurrence !== 'none' && targetDate) {
        conflictBaseDate = targetDate;
    }
    let conflict = checkScheduleConflict(conflictBaseDate, payload.time_range, effectiveRecurrence, id);
    if (!conflict && recurrenceMode !== "1" && conflictBaseDate !== payload.base_date) {
        conflict = checkScheduleConflict(payload.base_date, payload.time_range, effectiveRecurrence, id);
    }
    if (conflict && !confirm(conflict.msg + "\n\nВсё равно сохранить?")) return;

    _savingCustomSchedule = true;
    const saveBtn = document.querySelector('#customScheduleModal button[onclick*="saveCustomSchedule"]');
    if (saveBtn) saveBtn.disabled = true;
    try {
        try {
            if (id) {
                if (recurrenceMode === "1") {
                    let ex = [];
                    try { ex = JSON.parse(originalItem.exceptions || '[]'); } catch (e) { ex = []; }
                    if (!Array.isArray(ex)) ex = [];
                    if (!ex.includes(targetDate)) ex.push(targetDate);
                    payload.base_date = targetDate;
                    payload.recurrence = 'none';
                    // Сначала создаём отдельное событие, затем исключаем дату из серии.
                    // Если второй запрос не удался, откатываем созданное событие.
                    const created = await apiCreateCustomSchedule(payload);
                    try {
                        await apiUpdateCustomSchedule(id, {...originalItem, exceptions: JSON.stringify(ex)});
                    } catch (e) {
                        if (created && created.id != null) {
                            try { await apiDeleteCustomSchedule(created.id); } catch (e2) { console.error(e2); }
                        }
                        throw e;
                    }
                    const modalEl = document.getElementById('customScheduleModal');
                    let mainModal = modalEl ? bootstrap.Modal.getInstance(modalEl) : null;
                    if (mainModal) mainModal.hide();
                    await refreshCustomSchedule();
                    return;
                }
                payload.exceptions = originalItem ? originalItem.exceptions : '[]';
                await apiUpdateCustomSchedule(id, payload);
            } else {
                await apiCreateCustomSchedule(payload);
            }
        } catch (e) { return alert("Не удалось сохранить: " + e.message); }

        const modalEl = document.getElementById('customScheduleModal');
        let mainModal = modalEl ? bootstrap.Modal.getInstance(modalEl) : null;
        if (mainModal) mainModal.hide();
        await refreshCustomSchedule();
    } finally {
        _savingCustomSchedule = false;
        if (saveBtn) saveBtn.disabled = false;
    }
}

async function deleteCustomSchedule() {
    let id = document.getElementById('csId').value;
    let targetDate = document.getElementById('csTargetDate').value;
    let originalItem = customScheduleItems.find(i => i.id == id);
    let deleteWhole = true;

    if (originalItem && originalItem.recurrence !== 'none') {
        let mode = await askRecurrenceMode("Удалить событие", targetDate);
        if (mode === "1") deleteWhole = false;
        else if (mode !== "2") return;
    } else {
        if (!confirm('Удалить этот элемент?')) return;
    }

    try {
        if (!deleteWhole) {
            let ex = [];
            try { ex = JSON.parse(originalItem.exceptions || '[]'); } catch (e) { ex = []; }
            if (!Array.isArray(ex)) ex = [];
            if (!ex.includes(targetDate)) ex.push(targetDate);
            await apiUpdateCustomSchedule(id, {...originalItem, exceptions: JSON.stringify(ex)});
        } else {
            await apiDeleteCustomSchedule(id);
        }
    } catch (e) {
        console.error('[custom-schedule] delete failed', e);
        return alert("Не удалось удалить: " + (e.message || e));
    }

    let mainModal = bootstrap.Modal.getInstance(document.getElementById('customScheduleModal'));
    if (mainModal) mainModal.hide();
    await refreshCustomSchedule();
}

async function refreshCustomSchedule() {
    let group = _getCustomScheduleGroupKey();
    if (!group) {
        customScheduleItems = [];
        renderCalendar();
        if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents();
        return;
    }
    try { customScheduleItems = await apiLoadCustomSchedule(group); }
    catch (e) {
        // Не затираем ранее загруженные события из-за временного сбоя сети.
        console.error('[custom-schedule] load failed', e);
        if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('Не удалось загрузить дополнительные события');
        }
    }
    renderCalendar();
    if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents();
}

// --- Настройки предметов ---

async function fetchSubjectSettings() {
    try { cachedSubjectSettings = await apiLoadSubjects(); }
    catch (e) { cachedSubjectSettings = {}; }
}

function openSubjectSettings(origLesson) {
    document.getElementById('origSubjectName').value = origLesson;
    document.getElementById('subjectOrigNameDisplay').textContent = origLesson;

    let s = cachedSubjectSettings[origLesson] || {};
    document.getElementById('subjectCustomName').value = s.custom_name || "";
    document.getElementById('subjectLink').value       = s.link || "";
    document.getElementById('subjectTeacher').value    = s.teacher || "";
    document.getElementById('subjectLocation').value   = s.location || "";

    const modalEl = document.getElementById('subjectSettingsModal');
    if (modalEl) bootstrap.Modal.getOrCreateInstance(modalEl).show();
}

async function saveSubjectSettings() {
    let payload = {
        subject: document.getElementById('origSubjectName').value,
        custom_name: document.getElementById('subjectCustomName').value.trim(),
        link: document.getElementById('subjectLink').value.trim(),
        teacher: document.getElementById('subjectTeacher').value.trim(),
        location: document.getElementById('subjectLocation').value.trim()
    };

    try { await apiSaveSubject(payload); } catch (e) { return alert("Не удалось сохранить"); }

    let modalEl = document.getElementById('subjectSettingsModal');
    let modal = bootstrap.Modal.getInstance(modalEl);
    if (modal) modal.hide();

    await fetchSubjectSettings();
    renderCalendar();
    
    // ДИНАМИЧЕСКОЕ ОБНОВЛЕНИЕ ВИДЖЕТА ПРИ СМЕНЕ НАЗВАНИЯ ПРЕДМЕТА
    if (typeof renderSuggestions === 'function') renderSuggestions(true);
    if (window.hasLoadedMoodleStats && typeof renderProAttendance === 'function') {
        try { renderProAttendance(); } catch (e) { console.error("renderProAttendance failed:", e); }
    }
}