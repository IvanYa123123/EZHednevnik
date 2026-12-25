// Заметки: создание, редактирование, цвета, drag-n-drop, undo.

const _taskBlurTimers = {};

function toggleTaskInput(dateStr) {
    let wrap = document.getElementById(`task-input-wrap-${dateStr}`);
    let input = document.getElementById(`task-input-${dateStr}`);
    if (wrap.style.display === "none") {
        wrap.style.display = "block"; input.focus();
    } else { wrap.style.display = "none"; }
}

function handleNewTask(e, dateStr) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.target.blur(); }
}

function handleTaskBlur(dateStr) {
    const input = document.getElementById(`task-input-${dateStr}`);
    const wrap  = document.getElementById(`task-input-wrap-${dateStr}`);
    if (!input) return;
    const text = input.value.trim();
    if (text === '') {
        if (!_taskBlurTimers[dateStr] && wrap) wrap.style.display = "none";
        return;
    }
    if (_taskBlurTimers[dateStr]) {
        clearTimeout(_taskBlurTimers[dateStr]);
        delete _taskBlurTimers[dateStr];
    }
    input.value = '';
    _taskBlurTimers[dateStr] = setTimeout(() => {
        delete _taskBlurTimers[dateStr];
        createTask(dateStr, text, 'green');
        if (wrap) wrap.style.display = "none";
    }, 100);
}

function askTaskKind() {
    return new Promise((resolve) => {
        const modalEl = document.getElementById('taskKindModal');

        if (!modalEl || typeof bootstrap === 'undefined') {
            if (confirm('Создать заметку «Сделать»?\n\nOK — Сделать, Отмена — «Сдать».')) return resolve('do');
            if (confirm('Создать заметку «Сдать»?')) return resolve('submit');
            return resolve(null);
        }

        const modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);

        const btnDoOld     = document.getElementById('btnTaskKindDo');
        const btnSubmitOld = document.getElementById('btnTaskKindSubmit');

        const btnDo     = btnDoOld.cloneNode(true);
        const btnSubmit = btnSubmitOld.cloneNode(true);
        btnDoOld.parentNode.replaceChild(btnDo, btnDoOld);
        btnSubmitOld.parentNode.replaceChild(btnSubmit, btnSubmitOld);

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

        btnDo.onclick     = () => finish('do');
        btnSubmit.onclick = () => finish('submit');

        modalEl.addEventListener('hidden.bs.modal', () => {
            resolve(resolved ? resultValue : null);
        }, { once: true });

        modal.show();
    });
}

async function createTaskFromSchedule(date, subject) {
    const kind = await askTaskKind();
    if (!kind) return;
    const prefix = kind === 'do' ? 'Сделать: ' : 'Сдать: ';
    await createTask(date, prefix + subject, 'orange');
}

// Счётчики и цвета заметок на мини-календаре приходят с сервера.
async function _refreshTaskMeta() {
    if (typeof refreshTaskDates === 'function') {
        await refreshTaskDates();
        return;
    }
    if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
    if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents();
}

async function createTask(date, text, status) {
    try {
        let data = await apiCreateTask({date, text, status});
        taskDatesSet.add(date);
        renderTask({id: data.id, date, text, status}, { animate: true });
        await _refreshTaskMeta();

        const taskId = data.id;
        scheduleUndo('Заметка добавлена', async () => {
            try {
                await apiDeleteTask(taskId);
                const el = document.getElementById(`task-${taskId}`);
                if (el) { el.remove(); rebalanceDayText(date); }
                await _refreshTaskMeta();
            } catch (e) { console.error(e); }
        });
    } catch (e) { console.error("createTask failed", e); }
}

function renderTask(task, options = {}) {
    const { animate = false, stagger = -1, skipRebalance = false } = options;
    const container = document.getElementById(`tasks-${task.date}`);
    if (!container) return;

    let div = document.getElementById(`task-${task.id}`);

    if (div) {
        if (div.parentElement !== container) {
            container.appendChild(div);
        }
        _updateTaskCard(div, task);
        if (!skipRebalance) rebalanceDayText(task.date);
        return;
    }

    div = _buildTaskCard(task);
    if (animate) div.classList.add('task-pop-in');
    if (stagger >= 0) div.style.animationDelay = `${Math.min(stagger * 45, 450)}ms`;
    container.appendChild(div);
    if (!skipRebalance) rebalanceDayText(task.date);
}

function _buildTaskCard(task) {
    let div = document.createElement('div');
    div.className = `task-card status-${task.status}`;
    div.id = `task-${task.id}`;
    div.draggable = true;

    if (task.status === 'completed') div.classList.add('task-completed');
    _applyOverdueClass(div, task);

    let spanText = document.createElement('div');
    spanText.className = 'task-text';
    let safeText = String(task.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    spanText.innerHTML = `<span class="task-text-short">${safeText}</span><span class="task-text-full">${safeText}</span>`;
    spanText.onclick = () => { if (task.status !== 'completed') toggleColor(task.id, task.status); };

    let actions = document.createElement('div');
    actions.className = 'task-actions';
    _fillTaskActions(actions, task);

    div.appendChild(spanText);
    div.appendChild(actions);
    div.ondragstart = (e) => { e.dataTransfer.setData("text/plain", JSON.stringify(task)); };
    return div;
}

function _fillTaskActions(actions, task) {
    actions.innerHTML = '';

    if (task.status !== 'completed') {
        const btnEdit = document.createElement('a');
        btnEdit.className = 'task-btn task-edit';
        btnEdit.innerHTML = '✏️';
        btnEdit.onclick = (e) => {
            e.stopPropagation();
            let newText = prompt("Изменить заметку:", task.text);
            if (newText && newText.trim() !== '') {
                task.text = newText.trim();
                updateTaskRequest(task);
            }
        };
        actions.appendChild(btnEdit);
    }

    const btnDel = document.createElement('a');
    btnDel.className = 'task-btn';
    if (task.status === 'completed') { btnDel.innerHTML = '🗑️'; }
    else { btnDel.innerHTML = '×'; btnDel.style.fontSize = '1.3em'; }
    btnDel.onclick = () => handleTaskDeleteClick(task);

    // ВОТ ОНО (пункт 4): ПКМ по корзине восстанавливает заметку
    btnDel.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (task.status === 'completed') {
            task.status = 'green'; // Возвращаем стандартный цвет
            updateTaskRequest(task);
            if (typeof showUpdateNotification === 'function') showUpdateNotification('Заметка восстановлена');
        }
    };

    actions.appendChild(btnDel);
}

function _applyOverdueClass(div, task) {
    const todayStr = getLocalDateStr(new Date());
    const isOverdue = task.status !== 'completed' && task.date < todayStr;
    div.classList.toggle('task-overdue', isOverdue);
}

function _updateTaskCard(div, task) {
    div.classList.remove('status-green', 'status-orange', 'status-red', 'status-completed');
    div.classList.add(`status-${task.status}`);
    div.classList.toggle('task-completed', task.status === 'completed');
    _applyOverdueClass(div, task);

    const safeText = String(task.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const shortEl = div.querySelector('.task-text-short');
    const fullEl  = div.querySelector('.task-text-full');
    if (shortEl) shortEl.innerHTML = safeText;
    if (fullEl)  fullEl.innerHTML  = safeText;

    const actions = div.querySelector('.task-actions');
    if (actions) _fillTaskActions(actions, task);

    const spanText = div.querySelector('.task-text');
    if (spanText) {
        spanText.onclick = () => { if (task.status !== 'completed') toggleColor(task.id, task.status); };
    }

    div.ondragstart = (e) => { e.dataTransfer.setData("text/plain", JSON.stringify(task)); };
}

function updateTaskRequest(task) {
    renderTask(task);
    apiUpdateTask(task.id, {date: task.date, text: task.text, status: task.status})
        .then(() => _refreshTaskMeta())
        .catch(async e => {
            console.error("updateTask failed", e);
            // UI уже показал новое состояние — возвращаем серверную правду.
            if (typeof refreshTaskDates === 'function') {
                try { await refreshTaskDates(); } catch (e2) { console.error(e2); }
            }
            if (typeof renderCalendar === 'function') renderCalendar();
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('⚠️ Изменение заметки не сохранено');
            }
        });
}

function handleTaskDeleteClick(task) {
    if (task.status !== 'completed') {
        const prevStatus = task.status;
        task.status = 'completed';
        updateTaskRequest(task);

        scheduleUndo('Заметка завершена', () => {
            const restored = { ...task, status: prevStatus };
            updateTaskRequest(restored);
        });
    } else {
        const el = document.getElementById(`task-${task.id}`);
        if (!el) return;

        const snapshot = { id: task.id, date: task.date, text: task.text, status: task.status };
        let deleteFailed = false;
        const removal = _animateTaskRemoval(el, () => rebalanceDayText(task.date));
        const deletePromise = apiDeleteTask(task.id)
            .then(() => { _refreshTaskMeta(); return true; })
            .catch(async e => {
                deleteFailed = true;
                console.error(e);
                // Сервер не удалил заметку — возвращаем карточку обратно и скрываем Undo.
                if (typeof hideUndoBar === 'function') hideUndoBar();
                await removal;
                renderTask({ id: snapshot.id, date: snapshot.date, text: snapshot.text, status: snapshot.status }, { animate: true });
                await _refreshTaskMeta();
                if (typeof showUpdateNotification === 'function') {
                    showUpdateNotification('⚠️ Не удалось удалить заметку');
                }
                return false;
            });

        scheduleUndo('Заметка удалена', async () => {
            // Ждём завершения DELETE, чтобы Undo не создал дубликат при ошибке удаления.
            const deleted = await deletePromise;
            if (!deleted || deleteFailed) return;
            try {
                const resp = await apiCreateTask({ date: snapshot.date, text: snapshot.text, status: snapshot.status });
                taskDatesSet.add(snapshot.date);
                renderTask({id: resp.id, date: snapshot.date, text: snapshot.text, status: snapshot.status}, { animate: true });
                await _refreshTaskMeta();
            } catch (e) { console.error(e); }
        });
    }
}

function _animateTaskRemoval(el, onDone) {
    el.style.pointerEvents = 'none';
    el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
    void el.offsetWidth;
    el.style.opacity = '0';
    el.style.transform = 'scale(0.85)';
    return new Promise(resolve => {
        setTimeout(() => {
            el.remove();
            if (typeof onDone === 'function') onDone();
            resolve();
        }, 200);
    });
}

function toggleColor(id, currentStatus) {
    let taskElement = document.getElementById(`task-${id}`);
    if (!taskElement) return;
    let newStatus = currentStatus === 'green' ? 'orange' : (currentStatus === 'orange' ? 'red' : 'green');
    let fullEl = taskElement.querySelector('.task-text-full');
    let text = fullEl ? fullEl.textContent : '';
    let dateId = taskElement.parentElement.id.replace('tasks-', '');
    updateTaskRequest({id, date: dateId, text, status: newStatus});
}

function allowDrop(e) { e.preventDefault(); }

// Читает задачу из dataTransfer. Возвращает null для «чужого» перетаскивания.
// Раньше здесь стоял безусловный JSON.parse: если на колонку дня попадал
// друг (friends.js кладёт в dataTransfer строку "friend:ID"), парсер бросал
// SyntaxError и вся страница получала uncaught-ошибку.
function _readDraggedTask(e) {
    let raw = '';
    try { raw = e.dataTransfer.getData('text/plain') || ''; } catch (err) { return null; }
    if (!raw || raw.indexOf('friend:') === 0 || raw.indexOf('teacher:') === 0) return null;
    let data;
    try { data = JSON.parse(raw); } catch (err) { return null; }
    if (!data || typeof data !== 'object' || !data.id || !data.date) return null;
    return data;
}

function drop(e, newDate) {
    e.preventDefault();
    const taskData = _readDraggedTask(e);
    if (!taskData) return;
    if (taskData.date === newDate) return;
    let oldDate = taskData.date;

    const snapshot = { ...taskData };

    taskData.date = newDate;
    updateTaskRequest(taskData);

    // Точка на мини-календаре должна переехать вместе с заметкой.
    if (typeof taskDatesSet !== 'undefined' && taskDatesSet) {
        const oldContainer = document.getElementById(`tasks-${oldDate}`);
        const stillHasTasks = oldContainer && oldContainer.querySelectorAll('.task-card').length > 0;
        if (!stillHasTasks) taskDatesSet.delete(oldDate);
        taskDatesSet.add(newDate);
    }
    setTimeout(() => rebalanceDayText(oldDate), 50);
    if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
    if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents();
    setTimeout(() => {
        if (typeof refreshTaskDates === 'function') refreshTaskDates();
    }, 400);

    scheduleUndo('Заметка перенесена', () => {
        const back = { ...snapshot, date: oldDate };
        updateTaskRequest(back);
        if (typeof taskDatesSet !== 'undefined' && taskDatesSet) {
            taskDatesSet.delete(newDate);
            taskDatesSet.add(oldDate);
        }
        setTimeout(() => rebalanceDayText(newDate), 50);
        if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
        if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents();
        setTimeout(() => {
            if (typeof refreshTaskDates === 'function') refreshTaskDates();
        }, 400);
    });
}

async function refreshTaskDates() {
    try {
        // Один запрос вместо двух: counts уже содержит все даты с заметками.
        let counts = {};
        try {
            const data = await apiLoadTaskDateCounts() || {};
            if (data && data.counts && typeof data.counts === 'object') {
                counts = data.counts;
                taskSeverityByDate = data.severity || {};
            } else {
                counts = data;
                taskSeverityByDate = {};
            }
        } catch (e) {
            // Старый сервер/ошибка — откатываемся на отдельный список дат.
            counts = {};
            taskSeverityByDate = {};
            const dates = await apiLoadTaskDates();
            taskDatesSet = new Set(dates);
            taskCountsByDate = {};
            if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
            if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents();
            return;
        }

        taskCountsByDate = counts;
        taskDatesSet = new Set(Object.keys(counts));
        if (typeof refreshMiniCalendar === 'function') refreshMiniCalendar();
        if (typeof refreshMiniCalEvents === 'function') refreshMiniCalEvents();
    } catch (e) { console.error("refreshTaskDates", e); }
}

function renderTasksStaggered(tasks) {
    if (!Array.isArray(tasks)) return;

    const byDate = {};
    tasks.forEach(t => {
        if (!byDate[t.date]) byDate[t.date] = [];
        byDate[t.date].push(t);
    });

    for (const date in byDate) {
        byDate[date].forEach((t, idx) => {
            renderTask(t, { stagger: idx, skipRebalance: true });
        });
        rebalanceDayText(date);
    }
}