// Навигация по неделям + сброс вертикального дня при смене недели.
//
// v3.18.0:
//   • Кнопка недели теперь чередует две подписи: диапазон дат
//     и номер академической недели. Период — 7.5 секунды.
//   • Плавный переход между подписями: при смене текста вешается
//     CSS-класс .week-label-swap, который проигрывает
//     keyframe weekLabelSwap (см. animations.css, секция 20).

const _WEEK_PARITY_ANCHOR_MS = Date.UTC(2020, 0, 6);

let _weekDropdownListenerAdded = false;
let _weekLabelInterval = null;
let _weekLabelPhase = 0;

function _weekParityLabel(weekDate) {
    const d = new Date(Date.UTC(weekDate.getFullYear(), weekDate.getMonth(), weekDate.getDate()));
    const days = Math.floor((d - _WEEK_PARITY_ANCHOR_MS) / 86400000);
    const weeks = Math.floor(days / 7);

    return (weeks % 2 === 0)
        ? { label: 'Ч',  cls: 'week-even', title: 'Чётная неделя' }
        : { label: 'НЧ', cls: 'week-odd',  title: 'Нечётная неделя' };
}

function _getAcademicWeekNumber(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    const dDow = d.getDay() || 7;
    const dMonday = new Date(d);
    dMonday.setDate(dMonday.getDate() - (dDow - 1));

    const y = dMonday.getFullYear();
    const m = dMonday.getMonth();

    const mondayOf = (year, month, day) => {
        const ref = new Date(year, month, day);
        ref.setHours(0, 0, 0, 0);
        const dow = ref.getDay() || 7;
        ref.setDate(ref.getDate() - (dow - 1));
        return ref;
    };

    let start;
    const sepThisYearMonday = mondayOf(y, 8, 1);
    if (dMonday >= sepThisYearMonday) {
        start = sepThisYearMonday;
    } else if (m >= 1 && m <= 5) { // февраль–июнь
        start = mondayOf(y, 1, 7);
    } else {
        start = mondayOf(y - 1, 8, 1);
    }

    const weeks = Math.round((dMonday - start) / (7 * 24 * 60 * 60 * 1000));
    return Math.max(1, weeks + 1);
}

// Плавная смена подписи: если текст не изменился — не перерисовываем
// (иначе анимация играла бы на каждый вызов updateWeekDropdown());
// если изменился — сбрасываем и заново навешиваем .week-label-swap,
// чтобы keyframe отработал с нуля.
function _renderWeekLabel() {
    const btn = document.getElementById('weekDropdownBtn');
    if (!btn) return;

    const dBtn = new Date(currentBaseDate);
    dBtn.setHours(0, 0, 0, 0);
    const endDBtn = new Date(dBtn);
    endDBtn.setDate(endDBtn.getDate() + 6);

    const parity = _weekParityLabel(dBtn);

    let mainText;
    if (_weekLabelPhase === 1) {
        const weekNum = _getAcademicWeekNumber(dBtn);
        mainText = `${weekNum} неделя`;
    } else {
        mainText = `${dBtn.toLocaleDateString('ru-RU', {day:'numeric', month:'short'})} - ${endDBtn.toLocaleDateString('ru-RU', {day:'numeric', month:'short'})}`;
    }

    const newHtml = `${mainText} <span class="week-badge ${parity.cls}" title="${parity.title}">${parity.label}</span>`;

    let inner = btn.querySelector('.week-label-content');
    if (!inner) {
        btn.innerHTML = '<span class="week-label-content"></span>';
        inner = btn.querySelector('.week-label-content');
    }

    if (btn._lastLabelHtml === newHtml) return;
    btn._lastLabelHtml = newHtml;

    // Анимируем только внутренний текст — рамка и стрелка кнопки остаются на месте.
    btn.classList.remove('week-label-swap');
    inner.classList.remove('week-label-swap');
    void inner.offsetWidth;
    inner.innerHTML = newHtml;
    inner.classList.add('week-label-swap');
}

function startWeekLabelRotation() {
    if (_weekLabelInterval) clearInterval(_weekLabelInterval);
    _weekLabelPhase = 0;
    _renderWeekLabel();
    _weekLabelInterval = setInterval(() => {
        _weekLabelPhase = (_weekLabelPhase + 1) % 2;
        _renderWeekLabel();
    }, 7500);
}

let _weekDropdownAnchorMs = null;

function updateWeekDropdown() {
    let menu = document.getElementById("weekDropdownMenu");
    let btn = document.getElementById("weekDropdownBtn");
    if (!menu || !btn) return;

    let realBase = new Date();
    realBase.setDate(realBase.getDate() - (realBase.getDay() === 0 ? 6 : realBase.getDay() - 1));
    realBase.setHours(0, 0, 0, 0);
    const anchorMs = realBase.getTime();

    let currBase = new Date(currentBaseDate);
    currBase.setHours(0, 0, 0, 0);
    let currentOffset = Math.round((currBase - realBase) / (7 * 24 * 60 * 60 * 1000));

    // Перестраиваем 41 пункт меню только при первом вызове или смене текущей недели;
    // при обычной навигации просто перевешиваем класс .active.
    if (_weekDropdownAnchorMs !== anchorMs || menu.children.length === 0) {
        _weekDropdownAnchorMs = anchorMs;
        menu.innerHTML = "";
        const frag = document.createDocumentFragment();
        for (let i = -20; i <= 20; i++) {
            let d = new Date(realBase);
            d.setDate(d.getDate() + (i * 7));
            let endD = new Date(d);
            endD.setDate(endD.getDate() + 6);
            let label = `${d.toLocaleDateString('ru-RU', {day:'numeric', month:'short'})} - ${endD.toLocaleDateString('ru-RU', {day:'numeric', month:'short'})}`;
            if (i === 0) label = `Текущая: ${label}`;

            const parity = _weekParityLabel(d);

            let li = document.createElement('li');
            let a = document.createElement('a');
            a.className = 'dropdown-item week-item' + (i === currentOffset ? ' active' : '');
            a.dataset.weekOffset = String(i);
            a.href = '#';
            a.title = parity.title;
            a.innerHTML = `<span class="week-item-label">${label}</span>
                           <span class="week-badge ${parity.cls}">${parity.label}</span>`;
            a.onclick = (e) => { e.preventDefault(); jumpToWeek(i); };
            li.appendChild(a);
            frag.appendChild(li);
        }
        menu.appendChild(frag);
    } else {
        const prevActive = menu.querySelector('.dropdown-item.active');
        if (prevActive) prevActive.classList.remove('active');
        const nextActive = menu.querySelector(`.dropdown-item[data-week-offset="${currentOffset}"]`);
        if (nextActive) nextActive.classList.add('active');
    }

    // Кнопку рисуем через общий рендерер, чтобы не терять фазу чередования.
    // Если разметка не изменилась — анимация не играет (см. _lastLabelHtml).
    _renderWeekLabel();

    if (!_weekDropdownListenerAdded) {
        _weekDropdownListenerAdded = true;
        btn.addEventListener('shown.bs.dropdown', () => {
            setTimeout(() => {
                let active = menu.querySelector('.dropdown-item.active');
                if (active) active.scrollIntoView({ block: 'center' });
            }, 30);
        });
    }
}

function _expandedDayIndex() {
    if (expandedDayDateStr === null) return null;
    const d = new Date(expandedDayDateStr + 'T00:00:00');
    if (isNaN(d.getTime())) return null;
    return (d.getDay() === 0 ? 6 : d.getDay() - 1);
}

function _restoreExpandedDay(weekdayIndex) {
    if (weekdayIndex === null) return;
    const d = new Date(currentBaseDate);
    d.setDate(d.getDate() + weekdayIndex);
    expandedDayDateStr = getLocalDateStr(d);
}

function jumpToWeek(offsetVal) {
    const expandedIdx = _expandedDayIndex();
    let realBase = new Date();
    realBase.setDate(realBase.getDate() - (realBase.getDay() === 0 ? 6 : realBase.getDay() - 1));
    currentBaseDate = new Date(realBase);
    currentBaseDate.setDate(currentBaseDate.getDate() + (parseInt(offsetVal) * 7));
    // Раньше раскрытый день «схлопывался» на понедельник.
    _restoreExpandedDay(expandedIdx);
    if (typeof _verticalDayOffset !== 'undefined') _verticalDayOffset = null;
    renderCalendar();
    if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
}

function goToToday() {
    let realTodayStr = getLocalDateStr(new Date());
    currentBaseDate = new Date();
    currentBaseDate.setDate(currentBaseDate.getDate() - (currentBaseDate.getDay() === 0 ? 6 : currentBaseDate.getDay() - 1));
    if (expandedDayDateStr !== null) expandedDayDateStr = realTodayStr;
    if (typeof _verticalDayOffset !== 'undefined') _verticalDayOffset = null;
    renderCalendar();
    if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
    if (typeof weatherToday === 'function') weatherToday();
}

function changeWeek(offset) {
    const expandedIdx = _expandedDayIndex();
    window._calDir = offset > 0 ? 'right' : 'left';
    currentBaseDate.setDate(currentBaseDate.getDate() + (offset * 7));
    _restoreExpandedDay(expandedIdx);
    if (typeof _verticalDayOffset !== 'undefined') _verticalDayOffset = null;
    renderCalendar();
    if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
}