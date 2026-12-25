// Друзья: список, папки, drag-n-drop, синхронизация расписаний.

const campusNames = { 'galosha': 'Галоша', 'gogol': 'Гоголя', 'univer': 'Университетская' };

let _verticalFriendIndex = 0;

let _friendsOrderOverride = null;
let _friendsGeneration = 0;

function loadFriendsOrder() {
    if (Array.isArray(_friendsOrderOverride)) return _friendsOrderOverride.slice();
    try {
        const raw = localStorage.getItem('friendsOrder');
        return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
}

function saveFriendsOrder() {
    const ids = friendsList.map(f => f.id);
    _friendsOrderOverride = ids.slice();
    try {
        localStorage.setItem('friendsOrder', JSON.stringify(ids));
    } catch (e) {
        console.warn('[friends] не удалось записать порядок в localStorage:', e);
    }
}

function applyFriendsOrder() {
    let order = loadFriendsOrder();
    if (!Array.isArray(order) || order.length === 0) return;
    friendsList.sort((a, b) => {
        let ai = order.indexOf(a.id); if (ai === -1) ai = Number.MAX_SAFE_INTEGER;
        let bi = order.indexOf(b.id); if (bi === -1) bi = Number.MAX_SAFE_INTEGER;
        return ai - bi;
    });
}

// ============================================================
//  ПРОКРУТКА ПО КРУГУ
// ============================================================

let _rotateFriendsBusy = false;

function rotateFriendsRight() {
    if (_rotateFriendsBusy) return;
    if (!Array.isArray(friendsList) || friendsList.length < 2) return;

    _rotateFriendsBusy = true;
    _friendsGeneration++;

    const before = friendsList.map(f => f.id);

    const last = friendsList.pop();
    friendsList.unshift(last);
    saveFriendsOrder();
    _verticalFriendIndex = 0;
    renderFriendsCalendar();

    const after = friendsList.map(f => f.id);

    if (before.length > 1 && before[0] === after[0] && before.join(',') === after.join(',')) {
        console.warn('[friends] ротация не дала изменений', { before, after });
    }

    if (typeof _syncFriendsTeachersZone === 'function') {
        try { _syncFriendsTeachersZone(); } catch (e) {}
    }

    setTimeout(() => { _rotateFriendsBusy = false; }, 250);
}

async function fetchFriends() {
    const myGen = ++_friendsGeneration;

    const loader = document.getElementById('friendsLoader');
    if (loader) loader.style.display = 'block';

    let list = [];
    let loadFailed = false;
    try {
        list = await apiLoadFriends();
    } catch (e) {
        console.error('[friends] load list failed', e);
        loadFailed = true;
    }
    if (!loadFailed && !Array.isArray(list)) loadFailed = true;

    if (myGen !== _friendsGeneration) {
        if (loader) loader.style.display = 'none';
        return;
    }

    // При сетевом сбое не трогаем текущий список и сохранённую видимость:
    // иначе все друзья оказались бы скрытыми до следующей успешной загрузки.
    if (loadFailed) {
        if (loader) loader.style.display = 'none';
        if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('Не удалось загрузить список друзей');
        }
        return;
    }

    friendsList = list;

    applyFriendsOrder();
    let ids = new Set(friendsList.map(f => f.id));
    visibleFriends.forEach(id => { if (!ids.has(id)) visibleFriends.delete(id); });
    try { saveVisibleFriends(); } catch (e) { console.warn('[friends] saveVisibleFriends failed', e); }

    _verticalFriendIndex = 0;

    renderFriendDropdown();
    await fetchAllFriendsSchedules();

    if (myGen !== _friendsGeneration) {
        if (loader) loader.style.display = 'none';
        return;
    }

    renderFriendsCalendar();
    if (loader) loader.style.display = 'none';
}

function renderFriendDropdown() {
    let dropdownMenu = document.getElementById('friendTogglesDropdown');
    const parts = [];
    parts.push(`<li><a class="dropdown-item text-danger fw-bold" href="#" onclick="hideAllFriends(event)">🚫 Скрыть всех</a></li><li><hr class="dropdown-divider m-0"></li>`);

    // null-prototype: имя папки вроде "__proto__" не должно попадать
    // в Object.prototype и ломать группировку.
    let groupsMap = Object.create(null);
    groupsMap[""] = [];
    customCategories.forEach(c => { if (c) groupsMap[c] = []; });

    friendsList.forEach(f => {
        let cat = f.category || "";
        if (!groupsMap[cat]) {
            groupsMap[cat] = [];
            if (cat) {
                customCategories.push(cat);
                localStorage.setItem('customCategories', JSON.stringify(customCategories));
            }
        }
        groupsMap[cat].push(f);
    });

    let hasAnyGroup = false;
    for (let cat in groupsMap) {
        if (cat === "" && groupsMap[cat].length === 0) continue;
        hasAnyGroup = true;
        let isUnassigned = cat === "";
        let catName = isUnassigned ? "Без папки" : cat;
        let catIcon = isUnassigned ? "👤" : "📁";
        let allVisible = groupsMap[cat].length > 0 && groupsMap[cat].every(f => visibleFriends.has(f.id));
        let catChecked = allVisible ? 'checked' : '';

        let editBtnHtml = !isUnassigned
            ? `<button class="btn btn-sm btn-link text-secondary p-0 ms-2 text-decoration-none" onclick="editCustomCategory('${escapeJsString(cat)}', event)" title="Переименовать папку">✏️</button>
               <button class="btn btn-sm btn-link text-danger p-0 ms-1 text-decoration-none" onclick="deleteCustomCategory('${escapeJsString(cat)}', event)" title="Удалить папку">✕</button>`
            : '';

        parts.push(`
            <li ondragover="allowDrop(event)" ondrop="handleCategoryDrop(event, '${escapeJsString(cat)}')">
                <div class="dropdown-item bg-light d-flex justify-content-between align-items-center border-bottom pb-1 pt-1" onclick="toggleFriendGroup('${escapeJsString(cat)}'); event.stopPropagation();">
                    <div class="form-check m-0 flex-grow-1 d-flex align-items-center" style="cursor: pointer;">
                        <input class="form-check-input me-2" type="checkbox" ${catChecked} style="pointer-events: none;">
                        <label class="form-check-label fw-bold text-primary flex-grow-1 d-flex justify-content-between align-items-center" style="cursor: pointer; font-size: 0.85em;">
                            <span>${catIcon} ${escapeHtml(catName)}</span>
                            ${editBtnHtml}
                        </label>
                    </div>
                </div>
            </li>
        `);

        groupsMap[cat].forEach(f => {
            let isChecked = visibleFriends.has(f.id) ? 'checked' : '';
            parts.push(`
                <li draggable="true" ondragstart="handleDropdownDragStart(event, ${f.id})">
                    <div class="dropdown-item d-flex justify-content-between align-items-center py-1" onclick="toggleFriendVisibility(${f.id}); event.stopPropagation();" style="cursor: grab;">
                        <div class="form-check m-0 flex-grow-1 ms-3" style="cursor: pointer;">
                            <input class="form-check-input" type="checkbox" ${isChecked} style="pointer-events: none;">
                            <label class="form-check-label fw-bold" style="cursor: pointer; font-size: 0.9em;">
                                ⋮ ${escapeHtml(f.name)} <span class="text-muted small fw-normal">(${escapeHtml(f.group)})</span>
                            </label>
                        </div>
                    </div>
                </li>
            `);
        });
    }

    if (!hasAnyGroup) {
        parts.push('<li><span class="dropdown-item text-muted small text-center d-block py-2">Папок и друзей пока нет</span></li>');
    }

    parts.push(`
        <li><hr class="dropdown-divider m-0 mt-2"></li>
        <li class="p-2 pb-1">
            <div class="input-group input-group-sm">
                <input type="text" id="newCategoryInput" class="form-control" placeholder="Создать папку..." onclick="event.stopPropagation();" onkeypress="if(event.key === 'Enter') createNewCategory(event);">
                <button class="btn btn-outline-primary fw-bold" type="button" onclick="createNewCategory(event)">+</button>
            </div>
        </li>
    `);

    dropdownMenu.innerHTML = parts.join('');
}

async function editCustomCategory(oldName, e) {
    e.stopPropagation();
    let newName = prompt("Введите новое название для папки:", oldName);
    if (!newName) return;
    newName = newName.trim();
    if (!newName || newName === oldName) return;

    let friendsToUpdate = friendsList.filter(f => (f.category || '') === oldName);
    const updatedCats = [];
    for (let f of friendsToUpdate) {
        const prevCat = f.category;
        f.category = newName;
        try {
            await apiUpdateFriend(f.id, {name: f.name, group: f.group, subgroup: f.subgroup, category: newName});
            updatedCats.push(f);
        } catch (e) {
            f.category = prevCat;
            console.error('[friends] editCustomCategory failed', e);
        }
    }
    if (friendsToUpdate.length === 0 || updatedCats.length > 0) {
        let idx = customCategories.indexOf(oldName);
        if (customCategories.includes(newName)) {
            if (idx !== -1 && updatedCats.length === friendsToUpdate.length) customCategories.splice(idx, 1);
        } else if (idx !== -1 && updatedCats.length === friendsToUpdate.length) {
            customCategories[idx] = newName;
        } else if (!customCategories.includes(newName)) {
            customCategories.push(newName);
        }
        try { localStorage.setItem('customCategories', JSON.stringify(customCategories)); } catch (e) {}
    }
    renderFriendDropdown();
    renderFriendsCalendar();
}

async function deleteCustomCategory(catName, e) {
    e.stopPropagation();
    if (!catName) return;

    const friendsInCat = friendsList.filter(f => (f.category || '') === catName);
    const confirmMsg = friendsInCat.length > 0
        ? `Удалить папку «${catName}»?\n\nДрузья (${friendsInCat.length} шт.) останутся, но переедут в «Без папки».`
        : `Удалить пустую папку «${catName}»?`;
    if (!confirm(confirmMsg)) return;

    let failedCount = 0;
    for (let f of friendsInCat) {
        const prevCat = f.category;
        f.category = '';
        try {
            await apiUpdateFriend(f.id, {name: f.name, group: f.group, subgroup: f.subgroup, category: ''});
        } catch (err) {
            f.category = prevCat;
            failedCount++;
            console.error('deleteCustomCategory: update friend failed', err);
        }
    }

    if (failedCount === 0) {
        const idx = customCategories.indexOf(catName);
        if (idx !== -1) customCategories.splice(idx, 1);
        try { localStorage.setItem('customCategories', JSON.stringify(customCategories)); } catch (err) {}
    }

    renderFriendDropdown();
    renderFriendsCalendar();
}

function toggleFriendGroup(cat) {
    let groupFriends = friendsList.filter(f => (f.category || '') === cat);
    let allVisible = groupFriends.length > 0 && groupFriends.every(f => visibleFriends.has(f.id));
    groupFriends.forEach(f => { allVisible ? visibleFriends.delete(f.id) : visibleFriends.add(f.id); });
    saveVisibleFriends();
    renderFriendDropdown();
    renderFriendsCalendar();
}

function handleDropdownDragStart(e, friendId) {
    draggingDropdownFriendId = friendId;
    e.dataTransfer.effectAllowed = 'move';
    setTimeout(() => { document.getElementById('friendTogglesDropdown')?.classList.add('show'); }, 10);
}

async function handleCategoryDrop(e, newCategory) {
    e.preventDefault();
    e.stopPropagation();
    if (!draggingDropdownFriendId) return;
    let friend = friendsList.find(f => f.id === draggingDropdownFriendId);
    if (friend && (friend.category || "") !== newCategory) {
        const oldCategory = friend.category || "";
        friend.category = newCategory;
        apiUpdateFriend(friend.id, {name: friend.name, group: friend.group, subgroup: friend.subgroup, category: newCategory})
            .catch((e) => {
                console.error('[friends] category update failed', e);
                friend.category = oldCategory;
                renderFriendDropdown();
            });
        renderFriendDropdown();
    }
    draggingDropdownFriendId = null;
}

function createNewCategory(e) {
    e.stopPropagation();
    e.preventDefault();
    let input = document.getElementById('newCategoryInput');
    if (!input) return;
    let val = input.value.trim();
    if (val && !customCategories.includes(val)) {
        customCategories.push(val);
        try { localStorage.setItem('customCategories', JSON.stringify(customCategories)); } catch (err) {}
        renderFriendDropdown();
    }
}

function toggleFriendVisibility(id) {
    visibleFriends.has(id) ? visibleFriends.delete(id) : visibleFriends.add(id);
    saveVisibleFriends();
    renderFriendDropdown();
    renderFriendsCalendar();
}

function hideAllFriends(e) {
    if (e) e.preventDefault();
    visibleFriends.clear();
    saveVisibleFriends();
    renderFriendDropdown();
    renderFriendsCalendar();
}

// ============================================================
//  ФОРМАТ ОБЩИХ ПАР
// ============================================================

function _labelCommonPair(item) {
    const startPart = String(item?.time_range || '').split(/\s*[-–]\s*/)[0] || '';
    const timeStr = fixTime(startPart, item?.n);
    const useNum = (typeof sharedPairFormat !== 'undefined')
        && sharedPairFormat === 'pair_num'
        && item.n;
    if (useNum) return `🤝 Общая ${escapeHtml(String(item.n))} пара`;
    return `🤝 Общая пара в ${escapeHtml(String(timeStr || ''))}`;
}

function _labelWhen(timeStr, pairNum) {
    const useNum = (typeof sharedPairFormat !== 'undefined')
        && sharedPairFormat === 'pair_num'
        && pairNum;
    if (useNum) return `на ${escapeHtml(String(pairNum))} паре`;
    return `в ${escapeHtml(String(timeStr || ''))}`;
}

// ============================================================
//  ЗАГРУЗКА РАСПИСАНИЙ ДРУЗЕЙ
// ============================================================

function _friendScheduleKey(friend) {
    return `${friend.group}__${friend.subgroup || '0'}`;
}

let _friendsRenderQueued = false;

function _queueFriendsRender() {
    if (_friendsRenderQueued) return;
    _friendsRenderQueued = true;
    const run = () => {
        _friendsRenderQueued = false;
        if (typeof renderFriendsCalendar === 'function') renderFriendsCalendar();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
}

async function fetchAllFriendsSchedules() {
    const gen = _friendsGeneration;
    const pending = new Map();  // key → Promise<schedule>
    let loadedAny = false;
    let anyLoadFailed = false;

    const tasks = friendsList.map(async (friend) => {
        if (friendsSchedules[friend.id]) return;

        const key = _friendScheduleKey(friend);
        let p = pending.get(key);
        if (!p) {
            p = apiLoadSchedule(friend.group, friend.subgroup)
                .then(data => applyTimeFix(data))
                .catch(e => {
                    console.error('[friends] load failed', key, e);
                    anyLoadFailed = true;
                    return null;
                });
            pending.set(key, p);
        }

        const data = await p;

        if (gen !== _friendsGeneration) return;
        // null — сетевой сбой: не кэшируем пустую неделю на всю сессию.
        if (data === null) return;

        friendsSchedules[friend.id] = data;
        if (visibleFriends.has(friend.id)) loadedAny = true;
    });

    await Promise.all(tasks);
    if (anyLoadFailed && gen === _friendsGeneration && typeof showUpdateNotification === 'function') {
        showUpdateNotification('Не удалось загрузить расписание друга');
    }
    if (loadedAny && gen === _friendsGeneration) _queueFriendsRender();
}

async function syncFriendsSchedules(force = false) {
    if (!force) {
        const now = Date.now();
        if (window._lastFriendsSync && now - window._lastFriendsSync < 30 * 60 * 1000) return;
    }
    if (!friendsList || friendsList.length === 0) return;
    window._lastFriendsSync = Date.now();

    const gen = _friendsGeneration;
    const pending = new Map();  // key → Promise<schedule|null>

    for (let friend of friendsList) {
        if (gen !== _friendsGeneration) return;

        const key = _friendScheduleKey(friend);

        let p = pending.get(key);
        if (!p) {
            p = apiSyncSchedule(friend.group, friend.subgroup)
                .then(data => applyTimeFix(data))
                .catch(e => {
                    console.error('[friends] sync failed', key, e);
                    return null;
                });
            pending.set(key, p);
        }

        let newData;
        try { newData = await p; }
        catch (e) { continue; }

        if (gen !== _friendsGeneration) return;

        if (!Array.isArray(newData) || newData.length === 0) continue;

        // Согласовано с серверной защитой (<50%): порог 90% отвергал
        // и легитимное сокращение расписания в конце семестра.
        if (friendsSchedules[friend.id] && friendsSchedules[friend.id].length > 0
            && newData.length < friendsSchedules[friend.id].length * 0.5) {
            continue;
        }

        if (isScheduleDifferent(newData, friendsSchedules[friend.id])) {
            friendsSchedules[friend.id] = newData;
            if (visibleFriends.has(friend.id)) {
                renderFriendsCalendar();
                showUpdateNotification(`Расписание друга обновилось: ${friend.name}`);
            }
        }
    }
}

function populateCategorySelect(selectedCategory) {
    let select = document.getElementById('friendCategory');
    select.innerHTML = '<option value="">Без папки</option>';
    customCategories.forEach(cat => {
        select.innerHTML += `<option value="${escapeAttr(cat)}">${escapeHtml(cat)}</option>`;
    });
    select.innerHTML += '<option value="_new" class="fw-bold text-primary">➕ Создать новую...</option>';
    select.value = (selectedCategory && customCategories.includes(selectedCategory)) ? selectedCategory : "";
}

function handleCategorySelect(select) {
    if (select.value === '_new') {
        let newCat = prompt("Введите название новой папки:");
        if (newCat && newCat.trim() !== '') {
            newCat = newCat.trim();
            if (!customCategories.includes(newCat)) {
                customCategories.push(newCat);
                localStorage.setItem('customCategories', JSON.stringify(customCategories));
                renderFriendDropdown();
            }
            populateCategorySelect(newCat);
        } else {
            select.value = "";
        }
    }
}

function showAddFriendModal() {
    editingFriendId = null;
    const modalEl = document.getElementById('addFriendModal');
    if (!modalEl) return;
    const titleEl = modalEl.querySelector('.modal-title');
    if (titleEl) titleEl.textContent = 'Добавить друга';
    const nameEl = document.getElementById('friendName');
    const groupEl = document.getElementById('friendGroup');
    const subEl = document.getElementById('friendSubgroup');
    if (nameEl) nameEl.value = '';
    if (groupEl) groupEl.value = '';
    if (subEl) subEl.value = '0';
    populateCategorySelect('');
    bootstrap.Modal.getOrCreateInstance(modalEl).show();
}

function editFriend(id, name, group, subgroup, category) {
    editingFriendId = id;
    document.querySelector('#addFriendModal .modal-title').textContent = 'Редактировать друга';
    document.getElementById('friendName').value = name;
    document.getElementById('friendGroup').value = group;
    document.getElementById('friendSubgroup').value = subgroup;
    populateCategorySelect(category);
    bootstrap.Modal.getOrCreateInstance(document.getElementById('addFriendModal')).show();
}

function _normalizeFriendGroupInput(raw) {
    return String(raw || '')
        .replace(/[\u2010-\u2015\u2212]/g, '-')
        .replace(/\u00a0/g, ' ')
        .replace(/[\u200b\ufeff]/g, '')
        .trim();
}

function _formatSaveFriendError(err) {
    if (!err) return 'Не удалось сохранить друга';
    if (err.status === 423) {
        return 'Приложение заблокировано. Введите пароль и попробуйте снова.';
    }
    const msg = String(err.message || '');
    if (/invalid group format/i.test(msg)) {
        return 'Некорректный формат группы. Используйте буквы, цифры, /, -, ., _ без пробелов.';
    }
    if (/group too long/i.test(msg)) {
        return 'Название группы слишком длинное (максимум 96 символов).';
    }
    if (/field too long/i.test(msg)) {
        return 'Слишком длинное имя или название папки (максимум 100 символов).';
    }
    if (/not found/i.test(msg) || err.status === 404) {
        return 'Запись друга не найдена. Обновите список и попробуйте снова.';
    }
    return msg ? `Не удалось сохранить друга: ${msg}` : 'Не удалось сохранить друга';
}

document.addEventListener('DOMContentLoaded', () => {
    const modalEl = document.getElementById('addFriendModal');
    if (modalEl && typeof modalEl.addEventListener === 'function') {
        modalEl.addEventListener('hidden.bs.modal', () => {
            editingFriendId = null;
        });
    }
});

let _savingFriend = false;

async function saveFriend() {
    if (_savingFriend) return;
    let nameInput = document.getElementById('friendName');
    let groupInput = document.getElementById('friendGroup');
    let subgroupInput = document.getElementById('friendSubgroup');
    let categoryInput = document.getElementById('friendCategory');
    if (!nameInput || !groupInput || !subgroupInput || !categoryInput) {
        return alert('Форма добавления друга недоступна');
    }

    let name = (nameInput.value || '').trim();
    let group = _normalizeFriendGroupInput(groupInput.value);
    groupInput.value = group;
    let subgroup = String(subgroupInput.value || '0');
    let category = categoryInput.value === '_new' ? '' : (categoryInput.value || '');

    if (!name || !group) return alert("Введите имя и группу");

    let myGroupEl = document.getElementById('groupSelect');
    let mySubgroupEl = document.getElementById('subgroupSelect');
    let myGroup    = myGroupEl ? (myGroupEl.value || '').trim() : '';
    let mySubgroup = mySubgroupEl ? String(mySubgroupEl.value || '0') : '0';
    if (myGroup && group.toLowerCase() === myGroup.toLowerCase() && String(subgroup) === mySubgroup) {
        return alert("Друг в той же группе, что и вы");
    }

    _savingFriend = true;
    try {
        await ensureGroupsLoaded();
        if (validGroups.size > 0 && !validGroups.has(group.toUpperCase())) {
            let add = confirm(`Группа «${group}» не найдена в справочнике.\n\nДобавить её в вашу базу?`);
            if (!add) return;
            try {
                await apiAddCustomGroup(group);
                validGroups.add(group.toUpperCase());
                allGroups.push(group);
            } catch (e) {
                if (e && (e.status === 423 || e.status === 400)) {
                    console.error('[friends] add custom group failed', e);
                    return alert(_formatSaveFriendError(e));
                }
                console.warn('[friends] add custom group failed, continuing', e);
            }
        }

        if (editingFriendId && Array.isArray(friendsList) && !friendsList.some(f => f && f.id === editingFriendId)) {
            editingFriendId = null;
        }

        let createdId = null;
        try {
            if (editingFriendId) {
                const updatedId = editingFriendId;
                await apiUpdateFriend(updatedId, {name, group, subgroup, category});
                // Группа/подгруппа могли измениться — сбрасываем кэш расписания,
                // иначе пары друга останутся от старой группы до перезагрузки.
                delete friendsSchedules[updatedId];
            } else {
                let data = await apiCreateFriend({name, group, subgroup, category});
                if (data && data.id) createdId = data.id;
            }
        } catch (e) {
            console.error('[friends] saveFriend failed', e);
            return alert(_formatSaveFriendError(e));
        }

        if (createdId) {
            try {
                visibleFriends.add(createdId);
                saveVisibleFriends();
            } catch (lsErr) {
                console.warn('[friends] saveVisibleFriends failed', lsErr);
            }
        }

        editingFriendId = null;
        nameInput.value = '';
        groupInput.value = '';
        subgroupInput.value = '0';
        populateCategorySelect('');

        const modalEl = document.getElementById('addFriendModal');
        const modal = (modalEl && typeof bootstrap !== 'undefined' && bootstrap.Modal)
            ? bootstrap.Modal.getInstance(modalEl)
            : null;
        if (modal) modal.hide();
        await fetchFriends();
    } finally {
        _savingFriend = false;
    }
}

async function deleteFriend(id) {
    if (!confirm("Вы уверены, что хотите удалить этого друга?")) return;
    try {
        await apiDeleteFriend(id);
        delete friendsSchedules[id];
        visibleFriends.delete(id);
        saveVisibleFriends();
        await fetchFriends();
    } catch (e) { console.error("Ошибка при удалении друга", e); }
}

function _allPairsMatch(myDaySchedule, friendDaySchedule) {
    if (myDaySchedule.length === 0) return false;
    if (myDaySchedule.length !== friendDaySchedule.length) return false;
    return myDaySchedule.every(myItem =>
        friendDaySchedule.some(fItem =>
            myItem.time_range === fItem.time_range &&
            myItem.lesson === fItem.lesson &&
            (myItem.location || '').trim().toLowerCase() === (fItem.location || '').trim().toLowerCase()
        )
    );
}

function _countCommonPairsForFriend(friendDaySchedule, myDaySchedule) {
    if (!friendDaySchedule.length || !myDaySchedule.length) return 0;
    let count = 0;
    friendDaySchedule.forEach(fItem => {
        let match = myDaySchedule.find(myItem =>
            myItem.time_range === fItem.time_range &&
            myItem.lesson === fItem.lesson &&
            (myItem.location || '').trim().toLowerCase() === (fItem.location || '').trim().toLowerCase()
        );
        if (match) count++;
    });
    return count;
}

function _isFriendsSectionVertical() {
    const s = document.getElementById('friendsSection');
    if (!s) return false;
    return !_isWideZone(s.parentElement);
}

function _getVerticalFriendsList() {
    if (!Array.isArray(friendsList)) return [];
    return friendsList;
}

function verticalFriendPrev() {
    const list = _getVerticalFriendsList();
    if (list.length === 0) return;
    _verticalFriendIndex = (_verticalFriendIndex - 1 + list.length) % list.length;
    renderFriendsCalendar();
}

function verticalFriendNext() {
    const list = _getVerticalFriendsList();
    if (list.length === 0) return;
    _verticalFriendIndex = (_verticalFriendIndex + 1) % list.length;
    renderFriendsCalendar();
}

function _renderFriendsVertical() {
    const container = document.getElementById('friendsCalendarsContainer');
    if (!container) return;

    container.innerHTML = '';
    container.classList.add('is-vertical');

    const list = _getVerticalFriendsList();

    if (list.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">👥</div>
                <div class="empty-state-title">Пока никого нет</div>
                <div class="empty-state-text">Добавьте друга в горизонтальном режиме.</div>
            </div>`;
        return;
    }

    if (_verticalFriendIndex >= list.length) _verticalFriendIndex = 0;
    const friend = list[_verticalFriendIndex];

    const date = _getVerticalDate();
    const dateStr = getLocalDateStr(date);
    const todayStr = getLocalDateStr(new Date());
    const isToday = dateStr === todayStr;

    const friendSched = friendsSchedules[friend.id] || [];
    const dayPairs = friendSched
        .filter(p => p.date === dateStr)
        .sort((a, b) => (a.n || 0) - (b.n || 0));

    const myDaySched = cachedSchedule.filter(p => p.date === dateStr);

    let summaryHtml = '';
    if (dayPairs.length === 0) {
        summaryHtml = `<div class="fv-empty">Выходной</div>`;
    } else {
        const _fParts0 = String(dayPairs[0].time_range || '').split(/\s*[-–—]\s*/);
        const _fParts1 = String(dayPairs[dayPairs.length - 1].time_range || '').split(/\s*[-–—]\s*/);
        const fStart = fixTime((_fParts0[0] || '').trim());
        const fEnd   = fixTime((_fParts1[1] || '').trim());
        const timeRangeLabel = (fStart && fEnd)
            ? `${escapeHtml(fStart)} — ${escapeHtml(fEnd)}`
            : escapeHtml(fStart || fEnd || '—');

        const campuses = new Set();
        dayPairs.forEach(p => {
            const c = getCampus(p);
            if (c && c !== 'unknown') campuses.add(campusNames[c] || c);
        });
        const campusStr = [...campuses].join(', ');

        const commonCount = _countCommonPairsForFriend(dayPairs, myDaySched);
        const commonHtml = commonCount > 0
            ? `<div class="fv-common">🤝 ${commonCount} ${plural(commonCount, 'общая пара', 'общие пары', 'общих пар')}</div>`
            : '';

        summaryHtml = `
            <div class="fv-time">🕒 ${timeRangeLabel}</div>
            ${campusStr ? `<div class="fv-campus">📍 ${escapeHtml(campusStr)}</div>` : ''}
            <div class="fv-pairs-count">${dayPairs.length} ${plural(dayPairs.length, 'пара', 'пары', 'пар')}</div>
            ${commonHtml}
        `;
    }

    const dateLabel = date.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });

    const showSwitchBtn = (typeof separateFriendsTeachers !== 'undefined')
        && !separateFriendsTeachers
        && (typeof showTeachersSection !== 'undefined') && showTeachersSection;

    const switchHtml = showSwitchBtn
        ? `<div class="fv-switch-row">
               <button type="button" class="fv-switch-btn"
                       onclick="switchFriendsTeachersTab('teachers')"
                       title="Показать преподавателей">🎓 Преподаватели</button>
           </div>`
        : '';

    container.innerHTML = `
        <div class="friend-vertical-card">
            <div class="fv-nav-row">
                <button type="button" class="fv-arrow" onclick="verticalFriendPrev()" title="Предыдущий">‹</button>
                <div class="fv-name-wrap">
                    <div class="fv-name">👤 ${escapeHtml(friend.name)}</div>
                    <div class="fv-group">${escapeHtml(friend.group)}</div>
                </div>
                <button type="button" class="fv-arrow" onclick="verticalFriendNext()" title="Следующий">›</button>
            </div>
            <div class="fv-counter">${_verticalFriendIndex + 1} / ${list.length}</div>

            <div class="fv-day-row">
                <button type="button" class="fv-day-arrow" onclick="verticalDayPrev()" title="Предыдущий день">‹</button>
                <div class="fv-date">${dateLabel}${isToday ? ' · сегодня' : ''}</div>
                <button type="button" class="fv-day-arrow" onclick="verticalDayNext()" title="Следующий день">›</button>
            </div>

            <div class="fv-summary">${summaryHtml}</div>
            ${switchHtml}
        </div>
    `;
}

function renderFriendsCalendar(dir = null) {
    if (_isFriendsSectionVertical()) {
        _renderFriendsVertical();
        return;
    }

    let container = document.getElementById("friendsCalendarsContainer");
    if (!container) return;
    container.innerHTML = '';
    container.classList.remove('is-vertical');

    let btnPrev = document.getElementById("friendsNavPrev");
    let btnNext = document.getElementById("friendsNavNext");
    if (visibleFriends.size >= 2) {
        if (btnPrev) btnPrev.classList.add('show-friends-nav');
        if (btnNext) btnNext.classList.add('show-friends-nav');
    } else {
        if (btnPrev) btnPrev.classList.remove('show-friends-nav');
        if (btnNext) btnNext.classList.remove('show-friends-nav');
    }

    if (!friendsList || friendsList.length === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">👥</div>
                <div class="empty-state-title">Пока никого нет</div>
                <div class="empty-state-text">Нажмите «+ Добавить друга», чтобы видеть расписание друзей рядом со своим.</div>
            </div>`;
        return;
    }
    if (visibleFriends.size === 0) {
        container.innerHTML = `
            <div class="empty-state">
                <div class="empty-state-icon">🔍</div>
                <div class="empty-state-title">Все друзья скрыты</div>
                <div class="empty-state-text">Выберите, кого показывать, в меню «Кого показывать?».</div>
            </div>`;
        return;
    }

    let realTodayStr = getLocalDateStr(new Date());
    const myByDate = (typeof buildScheduleByDateMap === 'function')
        ? buildScheduleByDateMap(cachedSchedule)
        : null;
    const frag = document.createDocumentFragment();

    friendsList.forEach(friend => {
        if (!visibleFriends.has(friend.id)) return;

        let friendSched = friendsSchedules[friend.id] || [];
        const friendByDate = (typeof buildScheduleByDateMap === 'function')
            ? buildScheduleByDateMap(friendSched)
            : null;
        let wrapper = document.createElement('div');
        wrapper.className = "friend-wrapper bg-white rounded shadow-sm px-2 pb-2 pt-1";
        wrapper.dataset.friendId = friend.id;
        wrapper.draggable = true;

        wrapper.addEventListener('dragstart', (e) => {
            draggingFriendId = friend.id;
            wrapper.classList.add('dragging');
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', 'friend:' + friend.id); } catch (err) {}
        });
        wrapper.addEventListener('dragend', () => {
            wrapper.classList.remove('dragging');
            document.querySelectorAll('.friend-wrapper').forEach(w => w.classList.remove('drag-over'));
            draggingFriendId = null;
        });
        wrapper.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (draggingFriendId !== null && draggingFriendId !== friend.id) wrapper.classList.add('drag-over');
        });
        wrapper.addEventListener('dragleave', () => wrapper.classList.remove('drag-over'));
        wrapper.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            wrapper.classList.remove('drag-over');
            if (draggingFriendId === null || draggingFriendId === friend.id) return;
            let fromIdx = friendsList.findIndex(f => f.id === draggingFriendId);
            let toIdx = friendsList.findIndex(f => f.id === friend.id);
            if (fromIdx === -1 || toIdx === -1) return;
            let [moved] = friendsList.splice(fromIdx, 1);
            friendsList.splice(toIdx, 0, moved);
            saveFriendsOrder();
            renderFriendsCalendar();
        });

        let header = document.createElement('div');
        header.className = "fw-bold text-primary mb-2 ps-1 pt-1 friend-header-row d-flex align-items-center";
        header.innerHTML = `
            <span class="friend-drag-handle" title="Перетащите, чтобы изменить порядок">⋮⋮</span>
            <span class="flex-grow-1">👤 ${escapeHtml(friend.name)} <span class="text-muted small fw-normal ms-1">(${escapeHtml(friend.group)})</span></span>
            <button class="btn btn-sm btn-link text-primary p-0 me-2 text-decoration-none" onclick="editFriend(${friend.id}, '${escapeJsString(friend.name)}', '${escapeJsString(friend.group)}', '${escapeJsString(friend.subgroup)}', '${escapeJsString(friend.category || '')}')" title="Редактировать">✏️</button>
            <button class="btn btn-sm btn-link text-danger p-0 text-decoration-none" onclick="deleteFriend(${friend.id})" title="Удалить">🗑️</button>
        `;
        wrapper.appendChild(header);

        let grid = document.createElement('div');
        grid.className = "calendar-grid w-100 six-day-grid";
        if (dir === 'right')      grid.classList.add('slide-right');
        else if (dir === 'left')  grid.classList.add('slide-left');
        else                      grid.classList.add('fade-in');

        const dayParts = [];

        for (let i = 0; i < 6; i++) {
            let d = new Date(currentBaseDate); d.setDate(d.getDate() + i);
            let dateStr = getLocalDateStr(d);
            let displayDate = d.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' });

            let daySchedule = friendByDate
                ? (friendByDate.get(dateStr) || []).slice()
                : friendSched.filter(item => item.date === dateStr);
            daySchedule.sort((a, b) => a.n - b.n);
            let myDaySchedule = myByDate
                ? (myByDate.get(dateStr) || []).slice()
                : cachedSchedule.filter(item => item.date === dateStr);
            myDaySchedule.sort((a, b) => a.n - b.n);

            let isTodayClass = (dateStr === realTodayStr) ? " day-today" : "";
            let html = `<div class="friend-col${isTodayClass}"><div class="friend-day-header">${displayDate}</div>`;

            if (daySchedule.length > 0) {
                const _dParts0 = String(daySchedule[0].time_range || '').split(/\s*[-–—]\s*/);
                const _dParts1 = String(daySchedule[daySchedule.length - 1].time_range || '').split(/\s*[-–—]\s*/);
                let fStart = fixTime((_dParts0[0] || '').trim());
                let fEnd = fixTime((_dParts1[1] || '').trim());
                const fRangeHtml = (fStart && fEnd)
                    ? `${escapeHtml(fStart)} - ${escapeHtml(fEnd)}`
                    : escapeHtml(fStart || fEnd || '—');
                let fCampStart = getCampus(daySchedule[0]);
                let fCampEnd = getCampus(daySchedule[daySchedule.length - 1]);
                let fFirstNum = daySchedule[0].n;
                let fLastNum  = daySchedule[daySchedule.length - 1].n;
                const detailId = `friend-details-${friend.id}-${dateStr}`;

                // Треугольник и убранный стикер часов
                html += `<div class="fw-bold text-primary mb-2 text-center border-bottom pb-1" style="font-size: 0.8em; cursor: pointer; user-select: none;" onclick="toggleFriendSchedule('${detailId}', this)">
                    ${fRangeHtml} <span class="toggle-arrow">▼</span>
                </div>`;

                const allMatch = _allPairsMatch(myDaySchedule, daySchedule);

                if (allMatch) {
                    html += `<div class="shared-class shared-common fw-bold">🤝 Все пары совпадают</div>`;
                } else {
                    daySchedule.forEach(fItem => {
                        let match = myDaySchedule.find(myItem =>
                            myItem.time_range === fItem.time_range &&
                            myItem.lesson === fItem.lesson &&
                            (myItem.location || '').trim().toLowerCase() === (fItem.location || '').trim().toLowerCase()
                        );
                        if (match) html += `<div class="shared-class shared-common fw-bold">${_labelCommonPair(fItem)}</div>`;
                    });

                    const _mParts0 = myDaySchedule.length > 0 ? String(myDaySchedule[0].time_range || '').split(/\s*[-–—]\s*/) : [];
                    const _mParts1 = myDaySchedule.length > 0 ? String(myDaySchedule[myDaySchedule.length - 1].time_range || '').split(/\s*[-–—]\s*/) : [];
                    let myStart = myDaySchedule.length > 0 ? fixTime((_mParts0[0] || '').trim()) : null;
                    let myEnd   = myDaySchedule.length > 0 ? fixTime((_mParts1[1] || '').trim()) : null;
                    let myCampStart = myDaySchedule.length > 0 ? getCampus(myDaySchedule[0]) : 'unknown';
                    let myCampEnd   = myDaySchedule.length > 0 ? getCampus(myDaySchedule[myDaySchedule.length - 1]) : 'unknown';

                    if (myStart && fStart === myStart) {
                        if (fCampStart !== 'unknown' && myCampStart !== 'unknown') {
                            if (fCampStart !== myCampStart) {
                                html += `<div class="shared-class shared-warning fw-bold">🚨 Начинаем одновременно ${_labelWhen(fStart, fFirstNum)}, но в разных корпусах</div>`;
                            } else {
                                let campRu = campusNames[fCampStart] || fCampStart;
                                html += `<div class="shared-class shared-same-campus fw-bold">🏃 Начинаем одновременно в корпусе «${campRu}» ${_labelWhen(fStart, fFirstNum)}</div>`;
                            }
                        } else {
                            html += `<div class="shared-class shared-info fw-bold">🕒 Начинаем в одно время: ${_labelWhen(fStart, fFirstNum)}</div>`;
                        }
                    }
                    if (myEnd && fEnd === myEnd) {
                        if (fCampEnd !== 'unknown' && myCampEnd !== 'unknown') {
                            if (fCampEnd !== myCampEnd) {
                                html += `<div class="shared-class shared-warning fw-bold">🚨 Заканчиваем одновременно ${_labelWhen(fEnd, fLastNum)}, но в разных корпусах</div>`;
                            } else {
                                let campRu = campusNames[fCampEnd] || fCampEnd;
                                html += `<div class="shared-class shared-same-campus fw-bold">🏡 Заканчиваем одновременно в корпусе «${campRu}» ${_labelWhen(fEnd, fLastNum)}</div>`;
                            }
                        } else {
                            html += `<div class="shared-class shared-info fw-bold">🕒 Заканчиваем в одно время: ${_labelWhen(fEnd, fLastNum)}</div>`;
                        }
                    }
                }

                // Обертка для плавного раскрытия пар
                html += `<div id="${detailId}" class="friend-schedule-details mt-2 border-top pt-2">`;
                html += `<div class="friend-schedule-inner">`;

                daySchedule.forEach(fItem => {
                    const subjectKey = `${fItem.lesson} (${fItem.type_name})`;

                    let displayLesson   = fItem.lesson;
                    let lessonLink      = '';
                    let displayTeacher  = fItem.teacher  || '';
                    let displayLocation = fItem.location || '';

                    if (cachedSubjectSettings && cachedSubjectSettings[subjectKey]) {
                        const s = cachedSubjectSettings[subjectKey];
                        if (s.custom_name) displayLesson   = s.custom_name;
                        if (s.link)        lessonLink      = s.link;
                        if (s.teacher)     displayTeacher  = s.teacher;
                        if (s.location)    displayLocation = s.location;
                    }

                    let typeBadge = fItem.type_name
                        ? `<span class="badge bg-secondary" style="font-size: 0.7em;">${escapeHtml(fItem.type_name)}</span>`
                        : '';

                    let lessonHtml;
                    const safeLink = String(lessonLink || '').trim();
                    let validHttpLink = false;
                    if (safeLink) {
                        try {
                            const parsed = new URL(safeLink);
                            validHttpLink = parsed.protocol === 'http:' || parsed.protocol === 'https:';
                        } catch (e) { validHttpLink = false; }
                    }
                    const displayLessonShort = (typeof truncateSubjectWords === 'function')
                        ? truncateSubjectWords(displayLesson, 4)
                        : displayLesson;
                    if (validHttpLink) {
                        lessonHtml = `<a href="${escapeAttr(safeLink)}" target="_blank" rel="noopener noreferrer" class="text-decoration-none fw-bold"
                              style="color: var(--accent);"
                              title="${escapeHtml(fItem.lesson)}">${escapeHtml(displayLessonShort)}</a>`;
                    } else {
                        lessonHtml = `<span title="${escapeHtml(fItem.lesson)}">${escapeHtml(displayLessonShort)}</span>`;
                    }

                    let teacherHtml = (showTeacher && displayTeacher)
                        ? `<div class="schedule-item-teacher">${escapeHtml(displayTeacher)}</div>`
                        : '';
                    let locationHtml = (showLocation && displayLocation)
                        ? `<div class="schedule-item-location">${escapeHtml(displayLocation)}</div>`
                        : '';

                    html += `
                        <div class="schedule-item shadow-sm" style="border-left: 3px solid var(--border-color);">
                            <div class="schedule-item-top">
                                <span class="schedule-item-time">
                                    ${fItem.n ? `<span class="pair-num-badge" title="Номер пары">${Number(fItem.n)}</span>` : ''}
                                    <strong class="text-primary">${escapeHtml(fixTime(fItem.time_range))}</strong>
                                </span>
                            </div>
                            ${typeBadge ? `<div class="schedule-item-badge">${typeBadge}</div>` : ''}
                            <div class="schedule-item-title">${lessonHtml}</div>
                            ${teacherHtml}
                            ${locationHtml}
                        </div>`;
                });
                
                html += `</div></div>`; // закрываем friend-schedule-inner и friend-schedule-details
            } else {
                html += `<div class="text-muted text-center mt-2" style="font-size: 0.8em;">Выходной</div>`;
            }
            html += `</div>`;
            dayParts.push(html);
        }

        grid.innerHTML = dayParts.join('');
        wrapper.appendChild(grid);
        frag.appendChild(wrapper);
    });
    container.appendChild(frag);
}

function toggleFriendSchedule(id, headerEl) {
    const el = document.getElementById(id);
    if (!el) return;
    const isExpanded = el.classList.toggle('expanded');
    const arrow = headerEl.querySelector('.toggle-arrow');
    if (arrow) {
        arrow.classList.toggle('expanded', isExpanded);
    }
}