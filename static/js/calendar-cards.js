// Карточки внутри дня: события и пары, плюс раскладка «+ Заметка».
// Работает в паре с calendar.js (оркестратор) и calendar-day.js (взаимодействие).

// ============================================================
//  РАСКЛАДКА «+ ЗАМЕТКА»
// ------------------------------------------------------------
//  Изначально кнопка стоит в .schedule-item-top рядом со временем.
//  Если при верстке она «уехала» на вторую строку (перенос из-за
//  нехватки ширины) — переносим её в .schedule-item-footer.
// ============================================================

function _layoutScheduleNotes(rootEl) {
    const scope = rootEl || document;
    const items = [];
    // Фаза 1: собираем элементы и сбрасываем перенесённые кнопки в top за один проход.
    scope.querySelectorAll('.schedule-item').forEach(card => {
        const top    = card.querySelector('.schedule-item-top');
        const footer = card.querySelector('.schedule-item-footer');
        if (!top || !footer) return;
        const note = top.querySelector('.add-task-btn') || footer.querySelector('.add-task-btn');
        if (!note) return;
        const timeEl = top.querySelector('.schedule-item-time');
        if (!timeEl) return;
        if (note.parentElement !== top) top.appendChild(note);
        items.push({ note, footer, timeEl });
    });
    if (items.length === 0) return;

    // Фаза 2: все чтения layout подряд (один общий reflow вместо N).
    const toMove = [];
    for (let i = 0; i < items.length; i++) {
        const { note, footer, timeEl } = items[i];
        if (note.getBoundingClientRect().top > timeEl.getBoundingClientRect().top + 4) {
            toMove.push({ note, footer });
        }
    }

    // Фаза 3: все записи DOM подряд.
    for (let i = 0; i < toMove.length; i++) {
        const { note, footer } = toMove[i];
        footer.insertBefore(note, footer.firstChild);
    }
}

// ============================================================
//  КАРТОЧКА СОБЫТИЯ
// ============================================================

function _renderEventCard(ev) {
    const safeSubject = escapeJsString(ev.lesson || '');

    const teacherHtml = (ev.teacher && showTeacher)
        ? `<div class="schedule-item-teacher">${escapeHtml(ev.teacher)}</div>` : '';
    const locationHtml = (ev.location && showLocation)
        ? `<div class="schedule-item-location">${escapeHtml(ev.location)}</div>` : '';

    return `
        <div class="schedule-item event-card shadow-sm"
             style="border-left: 3px solid var(--event-color);">
            <div class="schedule-item-top">
                <span class="schedule-item-time">
                    <strong class="text-primary">${escapeHtml(ev.time_range || '')}</strong>
                    <span class="schedule-item-edit"
                          onclick="openCustomScheduleModal('${ev.date}', ${ev.custom_id})"
                          title="Редактировать">✏️</span>
                </span>
                <span class="add-task-btn"
                      onclick="createTaskFromSchedule('${ev.date}', '${safeSubject}')">+ Заметка</span>
            </div>
            <div class="schedule-item-badge">
                <span class="badge bg-success" style="font-size: 0.7em;">Событие</span>
            </div>
            <div class="schedule-item-title">${escapeHtml(ev.lesson)}</div>
            ${teacherHtml}
            ${locationHtml}
            <div class="schedule-item-footer"></div>
        </div>
    `;
}

// ============================================================
//  КАРТОЧКА ПАРЫ
// ------------------------------------------------------------
//  Учитывает настройки предмета: кастомное имя, ссылку,
//  переопределённого преподавателя и аудиторию.
// ============================================================

function _pairIsNow(item) {
    if (!item || item.is_event) return false;
    if (item.date !== getLocalDateStr(new Date())) return false;
    const m = /^(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/.exec(item.time_range || '');
    if (!m) return false;
    const now = new Date();
    const cur = now.getHours() * 60 + now.getMinutes();
    const start = Number(m[1]) * 60 + Number(m[2]);
    const end = Number(m[3]) * 60 + Number(m[4]);
    return cur >= start && cur < end;
}

function _renderPairCard(item) {
    const origLesson = item.lesson;
    const subjectKey = item.is_custom ? origLesson : `${item.lesson} (${item.type_name})`;
    const safeSubjectKey = escapeJsString(subjectKey);

    let displayLesson = origLesson;
    let lessonLink = "";
    let displayTeacher = item.teacher || "";
    let displayLocation = item.location || "";
    let customName = '';

    if (!item.is_custom && cachedSubjectSettings[subjectKey]) {
        const s = cachedSubjectSettings[subjectKey];
        if (s.custom_name) { customName = s.custom_name; displayLesson = customName; }
        if (s.link)        lessonLink = s.link;
        if (s.teacher)     displayTeacher = s.teacher;
        if (s.location)    displayLocation = s.location;
    }

    // В режиме преподавателя на паре показываем учебные группы.
    if (typeof isTeacherRole === 'function' && isTeacherRole()) {
        displayTeacher = Array.isArray(item.groups) ? item.groups.join(', ') : '';
    }

    let taskSubjectLabel;
    if (item.is_custom) taskSubjectLabel = item.lesson;
    else if (customName) taskSubjectLabel = `${customName} (${item.type_name})`;
    else taskSubjectLabel = subjectKey;
    const safeTaskSubject = escapeJsString(taskSubjectLabel);

    // Ссылка приходит из настроек предмета. Разрешаем только http(s)/
    // mailto и обязательно экранируем: кавычка в href ломала атрибут
    // и позволяла инжектить обработчики в innerHTML.
    let safeHref = '';
    if (lessonLink) {
        try {
            const u = new URL(lessonLink, window.location.origin);
            if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') {
                safeHref = u.href;
            }
        } catch (e) { /* некорректная ссылка — оставляем текстом */ }
    }

    const displayLessonShort = (typeof truncateSubjectWords === 'function')
        ? truncateSubjectWords(displayLesson, 4)
        : displayLesson;
    const lessonTooltip = (customName && customName !== origLesson)
        ? `${displayLesson} (${origLesson})`
        : displayLesson;
    let lessonHtml = safeHref
        ? `<a href="${escapeAttr(safeHref)}" target="_blank" rel="noopener noreferrer" class="text-decoration-none fw-bold" style="color: var(--accent);" title="${escapeHtml(lessonTooltip)}">${escapeHtml(displayLessonShort)}</a>`
        : `<span title="${escapeHtml(lessonTooltip)}">${escapeHtml(displayLessonShort)}</span>`;

    const settingsBtnHtml = !item.is_custom
        ? `<button type="button" class="schedule-subject-settings-btn" onclick="openSubjectSettings('${safeSubjectKey}')" title="Настроить предмет" aria-label="Настроить предмет">⚙️</button>`
        : '';

    let typeBadge = '';
    if (item.is_custom && item.is_event) {
        typeBadge = `<span class="badge bg-success" style="font-size: 0.7em;">Событие</span>`;
    } else if (item.type_name) {
        typeBadge = `<span class="badge bg-secondary" style="font-size: 0.7em;">${escapeHtml(item.type_name)}</span>`;
    }

    let editIconHtml = item.is_custom
        ? `<span class="schedule-item-edit"
                onclick="openCustomScheduleModal('${item.date}', ${item.custom_id})"
                title="Редактировать">✏️</span>`
        : '';

    const teacherHtml = (displayTeacher && showTeacher)
        ? `<div class="schedule-item-teacher">${escapeHtml(displayTeacher)}</div>` : '';
    const locationHtml = (displayLocation && showLocation)
        ? `<div class="schedule-item-location">${escapeHtml(displayLocation)}</div>` : '';

    const customStyle = item.is_custom
        ? (item.is_event ? 'border-left: 3px solid var(--event-color);' : 'border-left: 3px solid var(--custom-pair-color);')
        : 'border-left: 3px solid var(--accent);';

    const isNow = _pairIsNow(item);
    return `
        <div class="schedule-item shadow-sm${isNow ? ' pair-current' : ''}"${item.n ? ` data-pair-n="${Number(item.n)}"` : ''} style="${customStyle}">
            <div class="schedule-item-top">
                <span class="schedule-item-time">
                    ${item.n ? `<span class="pair-num-badge" title="Номер пары">${Number(item.n)}</span>` : ''}
                    <strong class="text-primary">${escapeHtml(item.time_range || '')}</strong>
                    ${isNow ? '<span class="pair-now-badge">сейчас</span>' : ''}
                    ${editIconHtml}
                </span>
                <span class="add-task-btn" onclick="createTaskFromSchedule('${item.date}', '${safeTaskSubject}')">+ Заметка</span>
            </div>
            ${typeBadge ? `<div class="schedule-item-badge">${typeBadge}</div>` : ''}
            <div class="schedule-item-title">${lessonHtml}</div>
            ${teacherHtml}
            ${locationHtml}
            <div class="schedule-item-footer">${settingsBtnHtml}</div>
        </div>
    `;
}