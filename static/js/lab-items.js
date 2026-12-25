let _labItemsCurrentSubject = null;
let _labItemsCurrentGroup = null;
let _labItemsCache = {};
let _labItemsLoadFailed = false;
let _labItemsMutationBusy = false;

function _datesForSubject(subject) {
    const dates = [];
    cachedSchedule.forEach(item => {
        const key = `${item.lesson} (${item.type_name})`;
        if (key === subject && item.date) dates.push(item.date);
    });
    dates.sort();
    return dates;
}

function _computeDueDate(dates, k, total) {
    if (!dates.length || total <= 0) return null;
    const M = dates.length;
    let idx = Math.ceil(k * M / total) - 1;
    if (idx < 0) idx = 0;
    if (idx >= M) idx = M - 1;
    return dates[idx];
}

async function openLabItemsModal(subjectKey) {
    const group = (document.getElementById('groupSelect')?.value || '').trim();
    if (!group) return;
    const hasSavedLabs = Boolean(cachedLabs && cachedLabs[subjectKey] && cachedLabs[subjectKey].total > 0);
    if (!hasSavedLabs && _datesForSubject(subjectKey).length === 0) {
        alert('У этого предмета нет пар ЛЗ/ПЗ в расписании.');
        return;
    }

    _labItemsCurrentSubject = subjectKey;
    _labItemsCurrentGroup = group;

    const modalEl = document.getElementById('labItemsModal');
    if (!modalEl) return;
    const modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);

    const titleEl = document.getElementById('labItemsModalTitle');
    if (titleEl) titleEl.textContent = getDisplaySubjectKey(subjectKey);
    const contentEl = document.getElementById('labItemsContent');
    if (contentEl) {
        contentEl.innerHTML =
            '<div class="text-center text-muted small py-4">Загрузка…</div>';
    }
    modal.show();

    await _reloadLabItems();
}

let _labItemsReloadSeq = 0;

async function _reloadLabItems() {
    if (!_labItemsCurrentSubject || !_labItemsCurrentGroup) return;

    const seq = ++_labItemsReloadSeq;
    const subjectKey = _labItemsCurrentSubject;
    const group = _labItemsCurrentGroup;

    const totalCount = (cachedLabs[subjectKey] && cachedLabs[subjectKey].total) || 0;
    if (totalCount > 0) {
        try {
            await apiSyncLabItems(group, [{ subject: subjectKey, count: totalCount }]);
        } catch (e) {
            console.error('[lab_items] sync failed', e);
        }
    }
    if (seq !== _labItemsReloadSeq || subjectKey !== _labItemsCurrentSubject) return;

    let grouped = {};
    try {
        grouped = await apiLoadLabItems(group);
        if (seq !== _labItemsReloadSeq || subjectKey !== _labItemsCurrentSubject) return;
        _labItemsLoadFailed = false;
    } catch (e) {
        if (seq !== _labItemsReloadSeq || subjectKey !== _labItemsCurrentSubject) return;
        // Раньше ошибка превращалась в {} и модалка писала «Записей нет»,
        // хотя записи есть — выглядело как потеря прогресса.
        console.error('[lab_items] load failed', e);
        _labItemsLoadFailed = true;
        if (_labItemsCache[subjectKey]) {
            renderLabItemsList();
            return;
        }
        renderLabItemsList();
        return;
    }

    const items = Array.isArray(grouped[subjectKey]) ? grouped[subjectKey] : [];

    const dates = _datesForSubject(subjectKey);
    const enriched = items.map(it => ({
        ...it,
        due_date: _computeDueDate(dates, it.idx, items.length || totalCount),
    }));

    _labItemsCache[subjectKey] = enriched;
    renderLabItemsList();
}

function renderLabItemsList() {
    const container = document.getElementById('labItemsContent');
    if (!container) return;

    const subjectKey = _labItemsCurrentSubject;
    if (!subjectKey) return;

    const items = _labItemsCache[subjectKey] || [];
    const todayStr = getLocalDateStr(new Date());

    let html = `
        <div class="lab-items-toolbar">
            <div class="small text-muted">
                Всего: <b>${items.length}</b> · Сдано: <b>${items.filter(x => x.completed).length}</b>
            </div>
            <div class="d-flex gap-2">
                <button type="button" class="btn btn-sm btn-outline-primary fw-bold"
                        onclick="onAddLabItem()" title="Добавить ещё одну лабу/ПЗ">+ Добавить</button>
                <button type="button" class="btn btn-sm btn-outline-danger fw-bold"
                        onclick="onRemoveLastLabItem()"
                        ${items.length === 0 ? 'disabled' : ''}
                        title="Удалить последнюю запись">🗑 Удалить последнюю</button>
            </div>
        </div>
    `;

    if (items.length === 0) {
        if (_labItemsLoadFailed) {
            html += `<div class="text-center text-muted small py-4">
                Не удалось загрузить список. <a href="#" onclick="event.preventDefault(); _reloadLabItems();">Повторить</a>
            </div>`;
        } else {
            html += "<div class='text-center text-muted small py-4'>Записей нет. Нажмите «+ Добавить».</div>";
        }
        container.innerHTML = html;
        return;
    }

    html += '<div class="lab-items-list">';

    items.forEach(it => {
        const overdue = !it.completed && it.due_date && it.due_date < todayStr;
        const dueLabel = it.due_date ? formatDateRu(it.due_date) : '—';
        const dueYear  = it.due_date ? it.due_date.slice(0, 4) : '';

        let rowCls = 'lab-item-row';
        if (it.completed) rowCls += ' lab-item-done';
        else if (overdue) rowCls += ' lab-item-overdue';

        html += `
            <div class="${rowCls}" data-id="${it.id}">
                <input type="checkbox" class="lab-item-check"
                       ${it.completed ? 'checked' : ''}
                       onchange="onLabItemToggle(${it.id}, this.checked)">
                <span class="lab-item-title"
                      onclick="onLabItemRename(${it.id}, this)"
                      title="Клик — переименовать">${escapeHtml(it.title)}</span>
                <span class="lab-item-due ${overdue ? 'is-overdue' : ''}"
                      title="${it.due_date ? 'Примерная дата сдачи' : 'Нет даты'}">
                    ${dueLabel}${dueYear ? ' ' + dueYear : ''}
                </span>
            </div>
        `;
    });

    html += '</div>';
    container.innerHTML = html;
}

async function onLabItemToggle(id, isCompleted) {
    const subjectKey = _labItemsCurrentSubject;
    const list = (subjectKey && _labItemsCache[subjectKey]) ? _labItemsCache[subjectKey] : [];
    const wasAllDone = list.length > 0 && list.every(x => x.completed);
    const targetItem = list.find(x => x.id === id);
    const prevCompleted = targetItem ? targetItem.completed : (isCompleted ? 0 : 1);

    // Оптимистично обновляем кэш, чтобы параллельные клики по разным чекбоксам не перетирали друг друга.
    if (targetItem) targetItem.completed = isCompleted ? 1 : 0;

    try {
        await apiUpdateLabItem(id, { completed: isCompleted ? 1 : 0 });
    } catch (e) {
        console.error('[lab_items] update failed', e);
        if (targetItem) targetItem.completed = prevCompleted;
        alert('Не удалось сохранить');
        if (subjectKey === _labItemsCurrentSubject) renderLabItemsList();
        return;
    }

    if (subjectKey === _labItemsCurrentSubject) {
        renderLabItemsList();
    }
    await updateLabsCache();
    renderCharts();

    // Последняя работа по предмету — маленький праздник.
    const after = (subjectKey && _labItemsCache[subjectKey]) ? _labItemsCache[subjectKey] : [];
    const nowAllDone = after.length > 0 && after.every(x => x.completed);
    if (subjectKey === _labItemsCurrentSubject && !wasAllDone && nowAllDone) {
        if (typeof celebrate === 'function') celebrate();
        if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('🎉 Все работы по предмету сданы!');
        }
    }

    // ДИНАМИЧЕСКОЕ ОБНОВЛЕНИЕ ВИДЖЕТА
    if (typeof renderSuggestions === 'function') renderSuggestions(true);
}

async function onLabItemRename(id, el) {
    const subjectKey = _labItemsCurrentSubject;
    if (!subjectKey) return;
    const it = (_labItemsCache[subjectKey] || []).find(x => x.id === id);
    if (!it) return;

    const newTitle = prompt('Новое название:', it.title);
    if (newTitle === null) return;
    const trimmed = newTitle.trim();
    if (!trimmed || trimmed === it.title) return;

    try {
        await apiUpdateLabItem(id, { title: trimmed });
    } catch (e) {
        console.error('[lab_items] rename failed', e);
        alert('Не удалось переименовать');
        return;
    }
    it.title = trimmed;
    renderLabItemsList();
}

async function onAddLabItem() {
    if (_labItemsMutationBusy) return;
    if (!_labItemsCurrentSubject || !_labItemsCurrentGroup) return;
    _labItemsMutationBusy = true;
    try {
        try {
            await apiAddLabItem(_labItemsCurrentGroup, _labItemsCurrentSubject);
        } catch (e) {
            console.error('[lab_items] add failed', e);
            alert('Не удалось добавить');
            return;
        }
        await updateLabsCache();
        await _reloadLabItems();
        renderCharts();

        if (typeof renderSuggestions === 'function') renderSuggestions(true);
    } finally {
        _labItemsMutationBusy = false;
    }
}

async function onRemoveLastLabItem() {
    if (_labItemsMutationBusy) return;
    if (!_labItemsCurrentSubject || !_labItemsCurrentGroup) return;
    const items = _labItemsCache[_labItemsCurrentSubject] || [];
    if (items.length === 0) return;

    const last = items[items.length - 1];
    if (!confirm(`Удалить последнюю запись — «${last.title}»?`)) return;

    _labItemsMutationBusy = true;
    try {
        try {
            await apiRemoveLastLabItem(_labItemsCurrentGroup, _labItemsCurrentSubject);
        } catch (e) {
            console.error('[lab_items] remove_last failed', e);
            alert('Не удалось удалить');
            return;
        }
        await updateLabsCache();
        await _reloadLabItems();
        renderCharts();

        if (typeof renderSuggestions === 'function') renderSuggestions(true);
    } finally {
        _labItemsMutationBusy = false;
    }
}