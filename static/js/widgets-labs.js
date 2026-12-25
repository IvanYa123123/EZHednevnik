// Сводка лабораторных: модалка управления, панель деталей
// для горизонтального режима, «Темп сдачи лаб».

// ============================================================
//  МОДАЛКА «ЛАБОРАТОРНЫЕ»
// ============================================================

function showLabs() {
    const group = (document.getElementById("groupSelect")?.value || '').trim();
    if (!group || cachedSchedule.length === 0) return alert("Сначала загрузите расписание!");
    renderLabsContent();
    const modalEl = document.getElementById('labsModal');
    if (modalEl) bootstrap.Modal.getOrCreateInstance(modalEl).show();
}

function renderLabsContent() {
    let labItems = cachedSchedule.filter(item => item.type_name === 'ЛЗ' || item.type_name === 'ПЗ');
    let uniqueSubjects = [...new Set(labItems.map(item => `${item.lesson} (${item.type_name})`))].sort();
    currentSubjectsList = uniqueSubjects;

    let html = `
        <div class="d-flex justify-content-between align-items-center mb-3">
            <span class="text-muted small">Внесите изменения и нажмите "Сохранить все"</span>
            <button class="btn btn-sm btn-primary px-4 shadow-sm" onclick="saveAllLabs()">Сохранить все</button>
        </div>
        <div class="list-group mb-3">
    `;

    uniqueSubjects.forEach((subjKey, idx) => {
        let comp = cachedLabs[subjKey] ? cachedLabs[subjKey].completed : 0;
        let tot = cachedLabs[subjKey] ? cachedLabs[subjKey].total : 0;
        let percent = tot > 0 ? Math.round((comp / tot) * 100) : 0;
        let displaySubj = getDisplaySubjectKey(subjKey);
        const displaySubjShort = (typeof truncateSubjectWords === 'function')
            ? truncateSubjectWords(displaySubj, 4)
            : displaySubj;
        html += `
            <div class="list-group-item border-0 shadow-sm mb-2 rounded">
                <h6 class="mb-2 fw-bold" style="font-size:0.9em" title="${escapeHtml(displaySubj)}">${escapeHtml(displaySubjShort)}</h6>
                <div class="d-flex align-items-center gap-2 mb-2">
                    <span style="font-size: 0.85em;">Сдано:</span>
                    <input type="number" id="lab-comp-${idx}" class="form-control form-control-sm" style="width: 70px" value="${comp}" min="0">
                    <span style="font-size: 0.85em;">из</span>
                    <input type="number" id="lab-tot-${idx}" class="form-control form-control-sm" style="width: 70px" value="${tot}" min="0">
                </div>
                <div class="progress" style="height: 10px;">
                    <div class="progress-bar ${percent === 100 ? 'bg-success' : 'bg-info'}" role="progressbar" style="width: ${percent}%"></div>
                </div>
            </div>
        `;
    });
    html += `</div><div class="d-flex justify-content-end mb-2"><button class="btn btn-sm btn-primary px-4 shadow-sm" onclick="saveAllLabs()">Сохранить все</button></div>`;

    if (uniqueSubjects.length === 0) html = "<p class='text-center'>Нет данных.</p>";
    document.getElementById('labsContent').innerHTML = html;
}

let _savingAllLabs = false;

async function saveAllLabs() {
    if (_savingAllLabs) return;
    const groupEl = document.getElementById("groupSelect");
    const group = (groupEl?.value || '').trim();
    if (!group) return;
    let payload = [];
    currentSubjectsList.forEach((subject, idx) => {
        const compEl = document.getElementById(`lab-comp-${idx}`);
        const totEl = document.getElementById(`lab-tot-${idx}`);
        if (!compEl || !totEl) return;
        let comp = Math.max(0, parseInt(compEl.value, 10) || 0);
        let tot = Math.max(0, parseInt(totEl.value, 10) || 0);
        if (comp > tot) comp = tot;
        payload.push({ group, subject, completed: comp, total: tot });
    });
    _savingAllLabs = true;
    const btns = Array.from(document.querySelectorAll('#labsContent button[onclick*="saveAllLabs"]'));
    btns.forEach(b => { b.disabled = true; });
    try {
        try { await apiSaveLabs(payload); } catch (e) { return alert("Не удалось сохранить лабы"); }
        await updateLabsCache();
        renderCharts();
        if (typeof renderSuggestions === 'function') renderSuggestions(true);
        const modalEl = document.getElementById('labsModal');
        const modal = modalEl ? bootstrap.Modal.getInstance(modalEl) : null;
        if (modal) modal.hide();
    } finally {
        _savingAllLabs = false;
        btns.forEach(b => { b.disabled = false; });
    }
}

// ============================================================
//  КОМПАКТНАЯ ПАНЕЛЬ ДЕТАЛЕЙ (горизонтальный режим)
// ============================================================

function _renderLabStatsDetails() {
    const el = document.getElementById('labStatsDetails');
    if (!el) return;

    const validSubjects = new Set(
        cachedSchedule
            .filter(item => item.type_name === 'ЛЗ' || item.type_name === 'ПЗ')
            .map(item => `${item.lesson} (${item.type_name})`)
    );

    const items = Object.keys(cachedLabs || {})
        .filter(subj => validSubjects.has(subj) && cachedLabs[subj].total > 0)
        .sort((a, b) => a.localeCompare(b, 'ru'));

    if (items.length === 0) {
        el.innerHTML = '<div class="text-muted small">Нет данных</div>';
        return;
    }

    let html = '';
    items.forEach(subj => {
        const data = cachedLabs[subj];
        const displaySubj = getDisplaySubjectKey(subj);
        const displaySubjShort = (typeof truncateSubjectWords === 'function')
            ? truncateSubjectWords(displaySubj, 4)
            : displaySubj;
        html += `
            <div class="widget-details-row" title="${escapeHtml(displaySubj)}">
                <span class="widget-details-title">${escapeHtml(displaySubjShort)}</span>
                <span class="widget-details-nums">${data.completed} / ${data.total}</span>
            </div>
        `;
    });
    el.innerHTML = html;
}

// ============================================================
//  ТЕМП СДАЧИ ЛАБ
// ------------------------------------------------------------
//  Сравнивает фактические сдачи с «планом»: сколько пар предмета
//  уже прошло — столько лаб и должно быть сдано (пропорционально).
//  Клик по строке открывает поштучный список (lab-items.js).
// ============================================================

let labPacingMode = (typeof _safeStorageGet === 'function' ? _safeStorageGet('labPacingMode') : (() => { try { return localStorage.getItem('labPacingMode'); } catch (e) { return null; } })()) === 'total' ? 'total' : 'actual';

function toggleLabPacingMode(useTotal, persist = true) {
    labPacingMode = useTotal ? 'total' : 'actual';
    if (persist) {
        try { localStorage.setItem('labPacingMode', labPacingMode); } catch (e) {}
    }
    renderLabPacing();
}

function renderLabPacing() {
    const container = document.getElementById('labPacingContent');
    if (!container) return;
    const modeToggle = document.getElementById('pacingModeToggle');
    if (modeToggle) modeToggle.checked = labPacingMode === 'total';

    let todayStr = getLocalDateStr(new Date());
    let scheduleStats = {};
    (cachedSchedule || []).forEach(item => {
        if (item && (item.type_name === 'ЛЗ' || item.type_name === 'ПЗ')) {
            let subjKey = `${item.lesson} (${item.type_name})`;
            if (!scheduleStats[subjKey]) scheduleStats[subjKey] = { passed: 0, total: 0 };
            scheduleStats[subjKey].total++;
            if (_isPairInPast(item, todayStr)) scheduleStats[subjKey].passed++;
        }
    });

    const subjects = Object.keys(scheduleStats).sort((a, b) =>
        getDisplaySubjectKey(a).localeCompare(getDisplaySubjectKey(b), 'ru')
    );

    if (subjects.length === 0) {
        container.innerHTML = '<div class="text-center text-muted small mt-2">Нет данных</div>';
        return;
    }

    let html = '';
    subjects.forEach(subj => {
        const rawData = (cachedLabs && cachedLabs[subj]) ? cachedLabs[subj] : null;
        const totalLabs = rawData ? Math.max(0, Number(rawData.total) || 0) : 0;
        const actualCount = rawData ? Math.max(0, Number(rawData.completed) || 0) : 0;

        let stats = scheduleStats[subj];
        let expectedCount = 0;
        if (totalLabs > 0 && stats.total > 0) {
            if (stats.passed >= stats.total) {
                expectedCount = totalLabs;
            } else {
                expectedCount = Math.floor(totalLabs * stats.passed / stats.total);
            }
        }
        if (expectedCount > totalLabs) expectedCount = totalLabs;
        if (expectedCount < 0) expectedCount = 0;

        const planCount = labPacingMode === 'total' ? totalLabs : expectedCount;

        let level = 'is-empty';
        if (planCount > 0) {
            if (actualCount >= planCount) level = 'is-ok';
            else if (actualCount * 2 >= planCount) level = 'is-warn';
            else level = 'is-danger';
        } else if (actualCount > 0) {
            level = 'is-ok';
        }

        const displaySubj = getDisplaySubjectKey(subj);
        const displaySubjShort = (typeof truncateSubjectWords === 'function')
            ? truncateSubjectWords(displaySubj, 4)
            : displaySubj;
        const safeSubj = escapeJsString(subj);

        html += `
            <div class="pacing-row" title="${escapeHtml(displaySubj)}" onclick="openLabItemsModal('${safeSubj}')">
                <span class="pacing-row-title">${escapeHtml(displaySubjShort)}</span>
                <span class="pacing-row-counts ${level}">
                    <span class="pacing-num-actual">${actualCount}</span><span class="pacing-num-sep">/</span><span class="pacing-num-plan">${planCount}</span>
                </span>
            </div>
        `;
    });

    container.innerHTML = html;
}