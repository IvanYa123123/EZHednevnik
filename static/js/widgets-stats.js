// Виджет «Остаток пар»: модалка со статистикой + компактная
// панель деталей для горизонтального режима.

// ============================================================
//  МОДАЛКА «ОСТАТОК ПАР»
// ============================================================

// Пара считается прошедшей, если её дата раньше сегодняшней,
// либо это сегодняшняя пара и время её окончания уже прошло.
function _isPairInPast(item, todayStr) {
    if (!item || !item.date) return false;
    if (item.date < todayStr) return true;
    if (item.date > todayStr) return false;
    if (typeof item.time_range !== 'string' || !item.time_range) return false;
    const [startMins, endMins] = parseTimeRangeToMins(item.time_range);
    if (!startMins && !endMins) return false;
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
    return nowMins >= endMins;
}

const _NON_PAIR_TYPES = new Set([
    'занятие',
    'экзамен/зачет',
    'экзамен/зачёт',
    'экзамен',
    'зачет',
    'зачёт',
    'диф. зачет',
    'диф. зачёт',
    'консультация',
]);

function _isCountablePair(item) {
    if (!item) return false;
    if (item.type !== undefined && item.type !== null && item.type !== '') {
        const code = Number(item.type);
        if (code === 3 || code === 4 || code === 5 || code === 6) return false;
    }
    const t = String(item.type_name || '').trim().toLowerCase();
    return !_NON_PAIR_TYPES.has(t);
}

function showStats() {
    const groupEl = document.getElementById("groupSelect");
    const group = (groupEl?.value || '').trim();
    const teacher = typeof isTeacherRole === 'function' && isTeacherRole();
    const semesterSchedule = cachedSchedule.filter(item => isInCurrentSemester(item.date) && _isCountablePair(item));
    if ((!group && !teacher) || semesterSchedule.length === 0) {
        return alert("Сначала загрузите расписание!");
    }

    const statsModalEl = document.getElementById('statsModal');
    if (statsModalEl) bootstrap.Modal.getOrCreateInstance(statsModalEl).show();

    let stats = {};
    let todayStr = getLocalDateStr(new Date());
    let totalPast = 0, totalFuture = 0;

    semesterSchedule.forEach(item => {
        let subject = item.lesson;
        let type = item.type_name;
        if (!stats[subject]) stats[subject] = { display: subject, types: {} };
        if (!stats[subject].types[type]) stats[subject].types[type] = { past: 0, future: 0 };
        if (_isPairInPast(item, todayStr)) {
            stats[subject].types[type].past++;
            totalPast++;
        } else {
            stats[subject].types[type].future++;
            totalFuture++;
        }
    });

    let html = `
        <div class="stats-summary">
            <div class="stats-summary-item">
                <div class="stats-summary-num stats-summary-past">${totalPast}</div>
                <div class="stats-summary-label">Прошло</div>
            </div>
            <div class="stats-summary-item">
                <div class="stats-summary-num stats-summary-future">${totalFuture}</div>
                <div class="stats-summary-label">Осталось</div>
            </div>
        </div>
        <div class="stats-grid">
    `;

    for (let subject in stats) {
        let subj = stats[subject];
        html += `
            <div class="stats-card">
                <div class="stats-card-header" title="${escapeHtml(subj.display)}">${escapeHtml(subj.display)}</div>
                <div class="stats-card-body">
        `;
        for (let type in subj.types) {
            let past = subj.types[type].past;
            let future = subj.types[type].future;
            let total = past + future;
            let pct = total > 0 ? Math.round((past / total) * 100) : 0;
            html += `
                <div class="stats-row">
                    <div class="stats-row-head">
                        <span class="stats-row-label">${escapeHtml(type)}</span>
                        <span class="stats-row-counts">
                            <span class="stats-row-past">${past}</span>
                            <span class="stats-row-sep">/</span>
                            <span class="stats-row-total">${total}</span>
                        </span>
                    </div>
                    <div class="stats-row-bar">
                        <div class="stats-row-bar-fill" style="width: ${pct}%"></div>
                    </div>
                </div>
            `;
        }
        html += `</div></div>`;
    }
    html += '</div>';

    if (Object.keys(stats).length === 0) {
        html = "<p class='text-center'>Нет данных за текущий семестр.</p>";
    }
    document.getElementById('statsContent').innerHTML = html;
}

// ============================================================
//  КОМПАКТНАЯ ПАНЕЛЬ ДЕТАЛЕЙ (горизонтальный режим)
// ============================================================

function _renderGlobalStatsDetails() {
    const el = document.getElementById('globalStatsDetails');
    if (!el) return;

    const todayStr = getLocalDateStr(new Date());
    const stats = {};

    cachedSchedule.filter(item => isInCurrentSemester(item.date) && _isCountablePair(item)).forEach(item => {
        const key = item.type_name ? `${item.lesson} (${item.type_name})` : item.lesson;
        if (!stats[key]) stats[key] = { past: 0, total: 0, lesson: item.lesson };
        stats[key].total++;
        if (_isPairInPast(item, todayStr)) stats[key].past++;
    });

    const subjects = Object.keys(stats).sort((a, b) =>
        getDisplaySubjectKey(a).localeCompare(getDisplaySubjectKey(b), 'ru')
    );

    if (subjects.length === 0) {
        el.innerHTML = '<div class="text-muted small">Нет данных</div>';
        return;
    }

    let html = '';
    subjects.forEach(subj => {
        const s = stats[subj];
        const displaySubjFull = getDisplaySubjectKey(subj);
        const displaySubjShort = (typeof truncateSubjectWords === 'function')
            ? truncateSubjectWords(displaySubjFull, 4)
            : displaySubjFull;
        html += `
            <div class="widget-details-row" title="${escapeHtml(displaySubjFull)}">
                <span class="widget-details-title">${escapeHtml(displaySubjShort)}</span>
                <span class="widget-details-nums">${s.past} / ${s.total}</span>
            </div>
        `;
    });
    el.innerHTML = html;
}