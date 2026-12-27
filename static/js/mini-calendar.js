// Мини-календарь в сайдбаре.
// Месяц всегда синхронизирован с текущей неделей основной сетки.
// Кнопки ‹ › по бокам сетки листают основную сетку на ±месяц, клик по заголовку возвращает к текущему дню.

const MINI_CAL_WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const MINI_CAL_MONTHS = [
    'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
    'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'
];

let _miniCalLastHtml = null;
let _miniCalLastMonthKey = null;
let _miniCalPendingDir = null;

function renderMiniCalendar() {
    const container = document.getElementById('miniCalendarBody');
    if (!container) return;

    // Месяц = месяц понедельника текущей недели
    const base = new Date(currentBaseDate);
    const year  = base.getFullYear();
    const month = base.getMonth();
    const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;

    const titleEl = document.getElementById('miniCalendarTitle');
    const titleText = `${MINI_CAL_MONTHS[month]} ${year}`;
    const monthChanged = _miniCalLastMonthKey !== null && _miniCalLastMonthKey !== monthKey;
    if (titleEl && titleEl.textContent !== titleText) {
        titleEl.textContent = titleText;
        if (monthChanged && titleEl.classList) {
            titleEl.classList.remove('mini-cal-title-fade');
            void titleEl.offsetWidth;
            titleEl.classList.add('mini-cal-title-fade');
        }
    }

    const datesWithTasks = (typeof taskDatesSet !== 'undefined') ? taskDatesSet : new Set();
    const taskCounts = (typeof taskCountsByDate !== 'undefined' && taskCountsByDate) ? taskCountsByDate : {};

    const pairCounts = new Map();
    const eventCounts = new Map();
    const addCount = (map, key) => map.set(key, (map.get(key) || 0) + 1);

    if (Array.isArray(cachedSchedule)) {
        cachedSchedule.forEach(item => {
            if (item.date) addCount(pairCounts, item.date);
        });
    }

    if (typeof customScheduleItems !== 'undefined' && Array.isArray(customScheduleItems) && customScheduleItems.length > 0) {
        const firstOfMonth = new Date(year, month, 1);
        const lastOfMonth  = new Date(year, month + 1, 0);
        for (let d = new Date(firstOfMonth); d <= lastOfMonth; d.setDate(d.getDate() + 1)) {
            const ds = getLocalDateStr(d);
            try {
                const items = getCustomItemsForDate(ds);
                (items || []).forEach(ev => addCount(ev.is_event ? eventCounts : pairCounts, ds));
            } catch (e) { /* ignore */ }
        }
    }

    const firstDay = new Date(year, month, 1);
    let firstDow = firstDay.getDay();
    if (firstDow === 0) firstDow = 7;
    firstDow -= 1;

    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const todayStr = getLocalDateStr(new Date());

    const currentWeekStart = new Date(currentBaseDate);
    currentWeekStart.setHours(0, 0, 0, 0);
    const currentWeekEnd = new Date(currentWeekStart);
    currentWeekEnd.setDate(currentWeekEnd.getDate() + 6);

    let innerHtml = '';
    MINI_CAL_WEEKDAYS.forEach(w => {
        innerHtml += `<div class="mini-cal-weekday">${w}</div>`;
    });

    for (let i = 0; i < firstDow; i++) {
        innerHtml += '<div class="mini-cal-day mini-cal-empty"></div>';
    }

    for (let d = 1; d <= daysInMonth; d++) {
        const date = new Date(year, month, d);
        const dateStr = getLocalDateStr(date);

        const classes = ['mini-cal-day'];
        if (dateStr === todayStr) classes.push('mini-cal-today');
        if (date >= currentWeekStart && date <= currentWeekEnd) classes.push('mini-cal-current-week');

        let dots = '';
        const pairN = pairCounts.get(dateStr) || 0;
        const eventN = eventCounts.get(dateStr) || 0;
        const noteN = Number(taskCounts[dateStr] || (datesWithTasks.has(dateStr) ? 1 : 0));

        for (let i = 0; i < pairN; i++) {
            dots += `<span class="mini-cal-dot mini-cal-dot-class" title="Пары: ${pairN}"></span>`;
        }
        for (let i = 0; i < eventN; i++) {
            dots += `<span class="mini-cal-dot mini-cal-dot-event" title="События: ${eventN}"></span>`;
        }
        const sev = (typeof taskSeverityByDate !== 'undefined' && taskSeverityByDate)
            ? taskSeverityByDate[dateStr] : '';
        const noteTone = sev === 'red' ? 'note-hard'
            : sev === 'orange' ? 'note-mid'
            : sev === 'green' ? 'note-easy'
            : sev === 'completed' ? 'note-done'
            : noteN >= 3 ? 'note-hard' : noteN === 2 ? 'note-mid' : 'note-easy';
        for (let i = 0; i < noteN; i++) {
            dots += `<span class="mini-cal-dot mini-cal-dot-task ${noteTone}" title="Заметки: ${noteN}"></span>`;
        }

        innerHtml += `<div class="${classes.join(' ')}" onclick="miniCalPickDate('${dateStr}')" title="${dateStr}">
            <span class="mini-cal-num">${d}</span>
            <span class="mini-cal-dots">${dots}</span>
        </div>`;
    }

    const contentSig = `${monthKey}|${innerHtml}`;
    const pendingDir = _miniCalPendingDir;
    _miniCalPendingDir = null;

    if (contentSig === _miniCalLastHtml) {
        return;
    }

    const isFirstRender = _miniCalLastHtml === null;
    const tetrisActive = container.querySelector && container.querySelector('.hh-tetris-active');
    let animClass = '';
    if (!isFirstRender && !tetrisActive) {
        if (pendingDir === 'next' || (monthChanged && _miniCalLastMonthKey && monthKey > _miniCalLastMonthKey)) {
            animClass = ' mini-cal-enter-next';
        } else if (pendingDir === 'prev' || (monthChanged && _miniCalLastMonthKey && monthKey < _miniCalLastMonthKey)) {
            animClass = ' mini-cal-enter-prev';
        } else {
            animClass = ' mini-cal-enter-fade';
        }
    }

    _miniCalLastHtml = contentSig;
    _miniCalLastMonthKey = monthKey;
    container.innerHTML = `<div class="mini-cal-grid${animClass}">${innerHtml}</div>`;
}

// Кнопки мини-календаря листают основную сетку на месяц, а не на
// 28 дней: иначе «следующий месяц» мог остаться в том же месяце
// (2 марта + 4 недели = 30 марта).
function _miniCalTargetBase(baseDate, delta) {
    const base = new Date(baseDate);
    const day = Math.min(base.getDate(), 28);
    let target = new Date(base.getFullYear(), base.getMonth() + delta, day);
    // Понедельник недели, в которую попадает выбранное число месяца.
    const dow = target.getDay() === 0 ? 6 : target.getDay() - 1;
    target.setDate(target.getDate() - dow);
    // Если понедельник оказался в соседнем месяце, берём следующую неделю.
    const requested = new Date(base.getFullYear(), base.getMonth() + delta, 1);
    if (target.getMonth() !== requested.getMonth() || target.getFullYear() !== requested.getFullYear()) {
        target.setDate(target.getDate() + 7);
    }
    return target;
}

function _miniCalShiftMonth(delta) {
    const expandedIdx = (typeof _expandedDayIndex === 'function') ? _expandedDayIndex() : null;
    const target = _miniCalTargetBase(currentBaseDate, delta);
    currentBaseDate = target;
    _miniCalPendingDir = delta > 0 ? 'next' : 'prev';
    if (typeof _restoreExpandedDay === 'function') _restoreExpandedDay(expandedIdx);
    if (typeof _verticalDayOffset !== 'undefined') _verticalDayOffset = null;
    renderCalendar();
    refreshMiniCalendar();
}

function miniCalPrevMonth() { _miniCalShiftMonth(-1); }
function miniCalNextMonth() { _miniCalShiftMonth(1);  }
function miniCalToday()     { goToToday();    }

function miniCalPickDate(dateStr) {
    if (typeof jumpToDate === 'function') {
        jumpToDate(dateStr);
    }
}

function refreshMiniCalendar() {
    renderMiniCalendar();
}