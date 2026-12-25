// Нагрузка преподавателя за отображаемую неделю: часы, пары, окна между парами.

function _teachingLoadWeekDates() {
    const base = new Date(currentBaseDate);
    const dates = [];
    for (let i = 0; i < 7; i++) {
        const d = new Date(base);
        d.setDate(d.getDate() + i);
        dates.push(getLocalDateStr(d));
    }
    return dates;
}

function _formatTeachingMins(mins) {
    const total = Math.max(0, Math.round(mins));
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (h && m) return `${h} ч ${m} м`;
    if (h) return `${h} ч`;
    return `${m} м`;
}

function _teachingSemesterRange(now = new Date()) {
    const year = now.getFullYear();
    const month = now.getMonth(); // 0 = январь
    if (month >= 7) {
        return { start: `${year}-09-01`, end: `${year + 1}-01-31` };
    }
    if (month === 0) {
        // Январь относится к осеннему семестру, начавшемуся в прошлом году.
        return { start: `${year - 1}-09-01`, end: `${year}-01-31` };
    }
    // Февраль-июль — весенний семестр.
    return { start: `${year}-02-01`, end: `${year}-06-30` };
}

function _teachingSemesterItems(items, now = new Date()) {
    const range = _teachingSemesterRange(now);
    return (items || []).filter(item =>
        item && item.date >= range.start && item.date <= range.end
    );
}

function _teachingSubjectCount(items) {
    const subjects = new Set();
    (items || []).forEach(item => {
        if (!item || item.is_event) return;
        const lesson = String(item.lesson || '').trim().toLowerCase().replace(/\s+/g, ' ');
        if (lesson) subjects.add(lesson);
    });
    return subjects.size;
}

function renderTeachingLoad() {
    const card = document.getElementById('widgetTeachingLoadCard');
    if (!card) return;
    if (typeof isTeacherRole !== 'function' || !isTeacherRole() || !showWidgetTeachingLoad) {
        card.style.display = 'none';
        return;
    }

    const dates = _teachingLoadWeekDates();
    const dateSet = new Set(dates);
    const weekItems = cachedSchedule.filter(item => dateSet.has(item.date));

    // Дисциплины считаем за текущий семестр, а не за неделю: в кэше
    // преподавателя лежат пары за несколько лет.
    const semesterItems = _teachingSemesterItems(cachedSchedule);

    const dayNames = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
    let totalMins = 0;
    let totalPairs = 0;
    let totalGaps = 0;
    let gapMins = 0;
    const dayRows = [];

    dates.forEach((date, index) => {
        const dayPairs = weekItems
            .filter(item => item.date === date)
            .sort((a, b) => parseTimeRangeToMins(a.time_range)[0] - parseTimeRangeToMins(b.time_range)[0]);

        let dayMins = 0;
        let dayGaps = 0;
        let prevEnd = null;

        dayPairs.forEach(pair => {
            const [start, end] = parseTimeRangeToMins(pair.time_range);
            if (end > start) {
                dayMins += end - start;
                // Стандартный обеденный перерыв 40 мин между 3 и 4 парой не считаем окном.
                if (prevEnd !== null && start - prevEnd > 45) {
                    dayGaps += 1;
                    gapMins += start - prevEnd;
                }
                if (prevEnd === null || end > prevEnd) prevEnd = end;
            }
        });

        totalMins += dayMins;
        totalPairs += dayPairs.length;
        totalGaps += dayGaps;

        if (dayPairs.length > 0) {
            dayRows.push(`
                <div class="teaching-load-day">
                    <span>${dayNames[index]}</span>
                    <span>${dayPairs.length} ${plural(dayPairs.length, 'пара', 'пары', 'пар')}${dayGaps ? ` · ${dayGaps} ${plural(dayGaps, 'окно', 'окна', 'окон')}` : ''}</span>
                </div>`);
        }
    });

    const hoursEl = document.getElementById('teachingLoadHours');
    const pairsEl = document.getElementById('teachingLoadPairs');
    const gapsEl = document.getElementById('teachingLoadGaps');
    const subjectsEl = document.getElementById('teachingLoadSubjects');
    const detailEl = document.getElementById('teachingLoadDetail');

    if (hoursEl) hoursEl.textContent = (totalMins / 60).toFixed(1).replace('.', ',');
    if (pairsEl) pairsEl.textContent = String(totalPairs);
    if (gapsEl) gapsEl.textContent = String(totalGaps);
    if (subjectsEl) subjectsEl.textContent = String(_teachingSubjectCount(semesterItems));
    if (detailEl) {
        if (!totalPairs) {
            detailEl.innerHTML = '<div class="teaching-load-empty">На этой неделе пар нет</div>';
        } else {
            const gapLine = totalGaps
                ? `<div class="teaching-load-gap">Окна: ${_formatTeachingMins(gapMins)}</div>`
                : '<div class="teaching-load-gap">Без окон</div>';
            detailEl.innerHTML = dayRows.join('') + gapLine;
        }
    }
}
