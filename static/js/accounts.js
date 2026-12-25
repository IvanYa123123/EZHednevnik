// ============================================================
//  РЕЖИМ НЕСКОЛЬКИХ АККАУНТОВ (студент / преподаватель)
//  Полная изоляция файлов и localStorage + защита администратора.
// ============================================================

(function () {
    let _accountsState = {
        active_id: '',
        admin_id: '',
        admin_has_password: false,
        admin_ops_password_set: false,
        needs_admin_protection: false,
        accounts: [],
    };
    let _addRole = 'student';
    let _addTeachers = null;
    let _addTeacherSelected = null;
    let _switchBusy = false;

    let _pendingDeleteId = null;
    let _pendingTransferId = null;
    let _pendingCreatePayload = null;
    let _protectMode = 'admin_account';
    let _draggingAdminBadge = false;
    let _adminCooldownTimer = null;

    function _startAdminCooldown(errId, btnId, seconds) {
        if (_adminCooldownTimer) {
            clearInterval(_adminCooldownTimer);
            _adminCooldownTimer = null;
        }
        let left = Math.max(1, parseInt(seconds, 10) || 0);
        const btn = document.getElementById(btnId);
        if (btn) btn.disabled = true;
        const tick = () => {
            _setErr(errId, `Слишком много неверных попыток. Подождите ${left} сек.`);
        };
        tick();
        _adminCooldownTimer = setInterval(() => {
            left -= 1;
            if (left <= 0) {
                clearInterval(_adminCooldownTimer);
                _adminCooldownTimer = null;
                if (btn) btn.disabled = false;
                _setErr(errId, '');
                return;
            }
            tick();
        }, 1000);
    }

    function _esc(s) {
        if (typeof escapeHtml === 'function') return escapeHtml(String(s == null ? '' : s));
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function _setErr(id, msg) {
        const el = document.getElementById(id);
        if (!el) return;
        if (!msg) {
            el.textContent = '';
            el.classList.add('d-none');
            return;
        }
        el.textContent = msg;
        el.classList.remove('d-none');
    }

    function _collectLocalPrefs() {
        const prefs = {};
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k) continue;
                const v = localStorage.getItem(k);
                if (v !== null) prefs[k] = v;
            }
        } catch (e) { /* ignore */ }
        return prefs;
    }

    function _applyLocalPrefs(prefs) {
        try {
            localStorage.clear();
            if (prefs && typeof prefs === 'object') {
                Object.keys(prefs).forEach(k => {
                    const v = prefs[k];
                    if (v !== null && v !== undefined) {
                        localStorage.setItem(k, String(v));
                    }
                });
            }
            if (window.sessionStorage) {
                sessionStorage.removeItem('ezhLockPromptDismissed');
                sessionStorage.removeItem('ezhDevLogs');
            }
        } catch (e) { /* ignore */ }
    }

    function _accountRoleBadge(role) {
        if (role === 'teacher') {
            return '<span class="acc-role-badge acc-role-teacher">Преподаватель</span>';
        }
        return '<span class="acc-role-badge acc-role-student">Студент</span>';
    }

    function _accountSubtitle(acc) {
        if (acc.role === 'teacher') {
            return acc.teacher_name ? '' : 'ФИО не выбрано';
        }
        if (!acc.group) return 'Группа не выбрана';
        const sub = String(acc.subgroup || '0');
        if (sub === '1' || sub === '2') return `${sub} подгруппа`;
        return 'Все подгруппы';
    }

    function _accountTitle(acc) {
        if (acc.role === 'teacher') {
            return acc.teacher_name || acc.label || 'Преподаватель';
        }
        return acc.group || acc.label || 'Студент';
    }

    function _applyRegistryData(data) {
        if (!data || !Array.isArray(data.accounts)) return;
        _accountsState = {
            active_id: data.active_id || '',
            admin_id: data.admin_id || '',
            admin_has_password: Boolean(data.admin_has_password),
            admin_ops_password_set: Boolean(data.admin_ops_password_set),
            needs_admin_protection: Boolean(data.needs_admin_protection),
            accounts: data.accounts,
        };
    }

    function _renderAccountsList() {
        const listEl = document.getElementById('accountsListContainer');
        const opsNote = document.getElementById('accountsAdminOpsNote');
        if (opsNote) {
            opsNote.classList.toggle('d-none', !_accountsState.admin_ops_password_set);
        }
        if (!listEl) return;

        const accounts = Array.isArray(_accountsState.accounts) ? _accountsState.accounts : [];
        const activeId = _accountsState.active_id || '';
        const adminId = _accountsState.admin_id || '';
        const canDelete = accounts.length > 1;

        if (accounts.length === 0) {
            listEl.innerHTML = '<div class="text-muted small text-center py-3">Аккаунты не найдены</div>';
            return;
        }

        listEl.innerHTML = accounts.map(acc => {
            const isActive = acc.id === activeId;
            const isAdmin = Boolean(acc.is_admin || acc.id === adminId);
            const title = _esc(_accountTitle(acc));
            const sub = _esc(_accountSubtitle(acc));
            const adminBadge = isAdmin
                ? `<span class="acc-admin-badge${canDelete ? ' is-draggable' : ''}" draggable="${canDelete ? 'true' : 'false'}" title="${canDelete ? 'Перетащите на другой аккаунт, чтобы передать права администратора' : 'Аккаунт-администратор'}">Администратор</span>`
                : '';
            const lockIcon = acc.has_password
                ? '<span class="acc-lock-icon" title="Защищён паролем">🔒</span>'
                : '';
            const activePill = isActive
                ? '<span class="acc-active-pill">Активный</span>'
                : '<span class="acc-switch-hint">Перейти →</span>';
            const delBtn = canDelete
                ? `<button type="button" class="btn btn-sm btn-link text-danger acc-delete-btn" data-acc-del="${_esc(acc.id)}" title="Удалить аккаунт и все его файлы">🗑️</button>`
                : '';
            return `
                <div class="acc-card${isActive ? ' is-active' : ''}" data-acc-id="${_esc(acc.id)}" data-acc-admin="${isAdmin ? '1' : '0'}" role="button" tabindex="0">
                    <div class="acc-card-main">
                        <div class="acc-card-top">
                            ${_accountRoleBadge(acc.role)}
                            ${adminBadge}
                            ${lockIcon}
                            ${activePill}
                        </div>
                        <div class="acc-card-title">${title}</div>
                        ${sub ? `<div class="acc-card-sub">${sub}</div>` : ''}
                    </div>
                    <div class="acc-card-actions">
                        ${delBtn}
                    </div>
                </div>
            `;
        }).join('');

        listEl.querySelectorAll('.acc-admin-badge.is-draggable').forEach(badge => {
            badge.addEventListener('dragstart', (e) => {
                _draggingAdminBadge = true;
                badge.classList.add('is-dragging');
                if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = 'move';
                    try { e.dataTransfer.setData('text/plain', 'ezh-admin-transfer'); } catch (_) {}
                }
                listEl.querySelectorAll('.acc-card[data-acc-admin="0"]').forEach(c => {
                    c.classList.add('acc-drop-target');
                });
            });
            badge.addEventListener('dragend', () => {
                _draggingAdminBadge = false;
                badge.classList.remove('is-dragging');
                listEl.querySelectorAll('.acc-card').forEach(c => {
                    c.classList.remove('acc-drop-target', 'acc-drop-over');
                });
            });
            badge.addEventListener('click', (e) => {
                e.stopPropagation();
            });
        });

        listEl.querySelectorAll('.acc-card').forEach(card => {
            const id = card.getAttribute('data-acc-id');
            const isAdminCard = card.getAttribute('data-acc-admin') === '1';

            if (!isAdminCard) {
                card.addEventListener('dragover', (e) => {
                    if (!_draggingAdminBadge) return;
                    e.preventDefault();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                    card.classList.add('acc-drop-over');
                });
                card.addEventListener('dragleave', () => {
                    card.classList.remove('acc-drop-over');
                });
                card.addEventListener('drop', (e) => {
                    if (!_draggingAdminBadge) return;
                    e.preventDefault();
                    e.stopPropagation();
                    _draggingAdminBadge = false;
                    listEl.querySelectorAll('.acc-card').forEach(c => {
                        c.classList.remove('acc-drop-target', 'acc-drop-over');
                    });
                    if (id) openTransferAdminPanel(id);
                });
            }

            card.addEventListener('click', (e) => {
                if (e.target && e.target.closest && e.target.closest('.acc-card-actions, .acc-admin-badge.is-draggable')) return;
                if (!id || id === _accountsState.active_id) {
                    const modalEl = document.getElementById('accountSwitcherModal');
                    if (modalEl && typeof bootstrap !== 'undefined') {
                        bootstrap.Modal.getOrCreateInstance(modalEl).hide();
                    }
                    return;
                }
                switchToAccount(id);
            });
            card.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    card.click();
                }
            });
        });

        listEl.querySelectorAll('[data-acc-del]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const id = btn.getAttribute('data-acc-del');
                if (id) openDeleteAccountPanel(id);
            });
        });
    }

    function closeAccountActionPanels() {
        _pendingDeleteId = null;
        _pendingTransferId = null;
        ['accountDeletePanel', 'accountTransferPanel', 'accountAdminProtectPanel'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.classList.add('d-none');
        });
        _setErr('accountDeleteError', '');
        _setErr('accountTransferError', '');
        _setErr('accProtectError', '');
        const delPw = document.getElementById('accountDeletePasswordInput');
        if (delPw) delPw.value = '';
        const trAdminPw = document.getElementById('accountTransferAdminPwInput');
        if (trAdminPw) trAdminPw.value = '';
        const trTargetPw = document.getElementById('accountTransferTargetPwInput');
        if (trTargetPw) trTargetPw.value = '';
        const toggleBtn = document.getElementById('accountAddToggleBtn');
        const addPanel = document.getElementById('accountAddPanel');
        if (toggleBtn && (!addPanel || addPanel.classList.contains('d-none'))) {
            toggleBtn.classList.remove('d-none');
        }
    }

    async function fetchAccountsList() {
        try {
            const data = await apiGet('/api/accounts');
            _applyRegistryData(data);
        } catch (e) {
            console.error('[accounts] fetch failed', e);
        }
        _renderAccountsList();
        return _accountsState;
    }

    async function syncCurrentAccountMeta() {
        if (typeof isAppLocked === 'function' && isAppLocked()) return;
        const role = (typeof getEzhRole === 'function')
            ? getEzhRole()
            : (localStorage.getItem('ezhUserRole') || '');
        if (!role) return;
        const group = (localStorage.getItem('savedGroup') || '').trim();
        const subgroup = localStorage.getItem('savedSubgroup') || '0';
        const teacherSlug = (localStorage.getItem('ezhTeacherSlug') || '').trim();
        const teacherName = (localStorage.getItem('ezhTeacherName') || '').trim();

        try {
            await apiPost('/api/accounts/current/meta', {
                role,
                group,
                subgroup,
                teacher_slug: teacherSlug,
                teacher_name: teacherName,
                prefs: _collectLocalPrefs(),
            });
        } catch (e) {
            /* ignore transient offline/lock error */
        }
    }

    // ---- Удаление аккаунта (с проверкой пароля) ----

    function openDeleteAccountPanel(accountId) {
        const acc = (_accountsState.accounts || []).find(a => a.id === accountId);
        if (!acc) return;
        toggleAddAccountPanel(false);
        closeAccountActionPanels();
        _pendingDeleteId = accountId;

        const panel = document.getElementById('accountDeletePanel');
        const textEl = document.getElementById('accountDeleteText');
        const pwWrap = document.getElementById('accountDeletePasswordWrap');
        const pwLabel = document.getElementById('accountDeletePasswordLabel');
        const pwInput = document.getElementById('accountDeletePasswordInput');
        const toggleBtn = document.getElementById('accountAddToggleBtn');
        if (!panel) return;

        const name = _accountTitle(acc);
        const isAdmin = Boolean(acc.is_admin || acc.id === _accountsState.admin_id);
        const adminHasPw = _accountsState.admin_has_password;
        const opsHasPw = _accountsState.admin_ops_password_set;
        const targetHasPw = Boolean(acc.has_password);

        if (textEl) {
            textEl.textContent = isAdmin
                ? `Удалить аккаунт-администратор «${name}» и все его файлы? Права администратора перейдут следующему аккаунту.`
                : `Удалить аккаунт «${name}» и все его файлы (заметки, пары, настройки, сессию Moodle)?`;
        }

        const needPw = isAdmin ? (adminHasPw || opsHasPw) : (targetHasPw || adminHasPw || opsHasPw);
        if (pwWrap) pwWrap.classList.toggle('d-none', !needPw);
        if (pwLabel) {
            if (isAdmin) {
                pwLabel.textContent = adminHasPw
                    ? 'Пароль аккаунта-администратора'
                    : 'Пароль администрирования аккаунтами';
            } else if (adminHasPw) {
                pwLabel.textContent = targetHasPw
                    ? 'Пароль удаляемого аккаунта или администратора'
                    : 'Пароль аккаунта-администратора';
            } else if (opsHasPw) {
                pwLabel.textContent = targetHasPw
                    ? 'Пароль удаляемого аккаунта или администрирования'
                    : 'Пароль администрирования аккаунтами';
            } else {
                pwLabel.textContent = 'Пароль удаляемого аккаунта';
            }
        }
        if (pwInput) pwInput.value = '';
        if (toggleBtn) toggleBtn.classList.add('d-none');
        panel.classList.remove('d-none');
        if (needPw && pwInput) setTimeout(() => pwInput.focus(), 60);
    }

    async function confirmDeleteAccount() {
        if (_switchBusy || !_pendingDeleteId) return;
        const accountId = _pendingDeleteId;
        const pwInput = document.getElementById('accountDeletePasswordInput');
        const pwWrap = document.getElementById('accountDeletePasswordWrap');
        const needPw = pwWrap && !pwWrap.classList.contains('d-none');
        const password = pwInput ? pwInput.value : '';

        if (needPw && !password) {
            _setErr('accountDeleteError', 'Введите пароль для подтверждения удаления');
            if (pwInput) pwInput.focus();
            return;
        }

        _setErr('accountDeleteError', '');
        _switchBusy = true;
        const btn = document.getElementById('accountDeleteConfirmBtn');
        if (btn) btn.disabled = true;
        try {
            const headers = { 'Content-Type': 'application/json' };
            if (password) headers['X-Account-Password'] = password;
            const resp = await apiFetch(`/api/accounts/${encodeURIComponent(accountId)}`, {
                method: 'DELETE',
                headers,
                body: JSON.stringify({ password }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.ok) {
                if (resp.status === 429 && data.retry_after) {
                    _startAdminCooldown('accountDeleteError', 'accountDeleteConfirmBtn', data.retry_after);
                    return;
                }
                _setErr('accountDeleteError', data.error || 'Не удалось удалить аккаунт');
                if (pwInput) pwInput.select();
                return;
            }
            if (data.switched) {
                _applyLocalPrefs(data.prefs || {});
                location.reload();
                return;
            }
            _applyRegistryData(data);
            closeAccountActionPanels();
            _renderAccountsList();
        } catch (e) {
            _setErr('accountDeleteError', 'Не удалось удалить аккаунт');
        } finally {
            _switchBusy = false;
            if (btn && !_adminCooldownTimer) btn.disabled = false;
        }
    }

    // ---- Передача звания «Администратор» ----

    function openTransferAdminPanel(targetId) {
        const target = (_accountsState.accounts || []).find(a => a.id === targetId);
        const admin = (_accountsState.accounts || []).find(a => a.id === _accountsState.admin_id);
        if (!target) return;
        toggleAddAccountPanel(false);
        closeAccountActionPanels();
        _pendingTransferId = targetId;

        const panel = document.getElementById('accountTransferPanel');
        const textEl = document.getElementById('accountTransferText');
        const adminWrap = document.getElementById('accountTransferAdminPwWrap');
        const adminLabel = document.getElementById('accountTransferAdminPwLabel');
        const targetWrap = document.getElementById('accountTransferTargetPwWrap');
        const adminInput = document.getElementById('accountTransferAdminPwInput');
        const targetInput = document.getElementById('accountTransferTargetPwInput');
        const toggleBtn = document.getElementById('accountAddToggleBtn');
        if (!panel) return;

        const adminName = admin ? _accountTitle(admin) : 'Администратор';
        const targetName = _accountTitle(target);
        if (textEl) {
            textEl.textContent = `Перенести звание «Администратор» с «${adminName}» на «${targetName}».`;
        }

        const needAdminPw = _accountsState.admin_has_password || _accountsState.admin_ops_password_set;
        const needTargetPw = Boolean(target.has_password);

        if (adminWrap) adminWrap.classList.toggle('d-none', !needAdminPw);
        if (adminLabel) {
            adminLabel.textContent = _accountsState.admin_has_password
                ? `Пароль текущего администратора (${adminName})`
                : 'Пароль администрирования аккаунтами';
        }
        if (targetWrap) targetWrap.classList.toggle('d-none', !needTargetPw);
        if (adminInput) adminInput.value = '';
        if (targetInput) targetInput.value = '';
        if (toggleBtn) toggleBtn.classList.add('d-none');
        panel.classList.remove('d-none');
        if (needAdminPw && adminInput) setTimeout(() => adminInput.focus(), 60);
        else if (needTargetPw && targetInput) setTimeout(() => targetInput.focus(), 60);
    }

    async function confirmTransferAdmin() {
        if (_switchBusy || !_pendingTransferId) return;
        const adminWrap = document.getElementById('accountTransferAdminPwWrap');
        const targetWrap = document.getElementById('accountTransferTargetPwWrap');
        const adminInput = document.getElementById('accountTransferAdminPwInput');
        const targetInput = document.getElementById('accountTransferTargetPwInput');

        const needAdminPw = adminWrap && !adminWrap.classList.contains('d-none');
        const needTargetPw = targetWrap && !targetWrap.classList.contains('d-none');
        const adminPassword = adminInput ? adminInput.value : '';
        const targetPassword = targetInput ? targetInput.value : '';

        if (needAdminPw && !adminPassword) {
            _setErr('accountTransferError', 'Введите пароль текущего администратора');
            if (adminInput) adminInput.focus();
            return;
        }
        if (needTargetPw && !targetPassword) {
            _setErr('accountTransferError', 'Введите пароль нового администратора');
            if (targetInput) targetInput.focus();
            return;
        }

        _setErr('accountTransferError', '');
        _switchBusy = true;
        const btn = document.getElementById('accountTransferConfirmBtn');
        if (btn) btn.disabled = true;
        try {
            const resp = await apiFetch('/api/accounts/admin/transfer', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    target_id: _pendingTransferId,
                    admin_password: adminPassword,
                    target_password: targetPassword,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.ok) {
                if (resp.status === 429 && data.retry_after) {
                    _startAdminCooldown('accountTransferError', 'accountTransferConfirmBtn', data.retry_after);
                    return;
                }
                _setErr('accountTransferError', data.error || 'Не удалось передать права');
                return;
            }
            _applyRegistryData(data);
            closeAccountActionPanels();
            _renderAccountsList();
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Права администратора переданы');
            }
        } catch (e) {
            _setErr('accountTransferError', 'Не удалось передать права');
        } finally {
            _switchBusy = false;
            if (btn && !_adminCooldownTimer) btn.disabled = false;
        }
    }

    // ---- Добавление аккаунта + защита администратора ----

    function setAddAccountRole(role) {
        _addRole = role === 'teacher' ? 'teacher' : 'student';
        const btnStudent = document.getElementById('accAddRoleStudentBtn');
        const btnTeacher = document.getElementById('accAddRoleTeacherBtn');
        const studentFields = document.getElementById('accAddStudentFields');
        const teacherFields = document.getElementById('accAddTeacherFields');

        if (btnStudent) btnStudent.classList.toggle('active', _addRole === 'student');
        if (btnTeacher) btnTeacher.classList.toggle('active', _addRole === 'teacher');
        if (studentFields) studentFields.classList.toggle('d-none', _addRole !== 'student');
        if (teacherFields) teacherFields.classList.toggle('d-none', _addRole !== 'teacher');
        _setErr('accountAddError', '');

        if (_addRole === 'teacher') {
            _ensureAddTeachersLoaded();
        }
    }

    function toggleAddAccountPanel(show) {
        const panel = document.getElementById('accountAddPanel');
        const toggleBtn = document.getElementById('accountAddToggleBtn');
        if (!panel) return;
        const willShow = (typeof show === 'boolean') ? show : panel.classList.contains('d-none');
        if (willShow) closeAccountActionPanels();
        panel.classList.toggle('d-none', !willShow);
        if (toggleBtn) toggleBtn.classList.toggle('d-none', willShow);
        if (willShow) {
            _setErr('accountAddError', '');
            const grpInput = document.getElementById('accAddGroupInput');
            if (grpInput && typeof initGroupAutocomplete === 'function' && !grpInput.dataset.acReady) {
                grpInput.dataset.acReady = '1';
                initGroupAutocomplete(grpInput);
            }
            if (typeof ensureGroupsLoaded === 'function') {
                ensureGroupsLoaded().catch(() => {});
            }
            setAddAccountRole(_addRole);
            setTimeout(() => {
                const target = document.getElementById(_addRole === 'teacher' ? 'accAddTeacherInput' : 'accAddGroupInput');
                if (target) target.focus();
            }, 80);
        }
    }

    function setAdminProtectMode(mode) {
        _protectMode = mode === 'admin_ops' ? 'admin_ops' : 'admin_account';
        const btnAcc = document.getElementById('accProtectModeAdminBtn');
        const btnOps = document.getElementById('accProtectModeOpsBtn');
        const hintEl = document.getElementById('accProtectModeHint');
        if (btnAcc) btnAcc.classList.toggle('active', _protectMode === 'admin_account');
        if (btnOps) btnOps.classList.toggle('active', _protectMode === 'admin_ops');
        if (hintEl) {
            hintEl.textContent = _protectMode === 'admin_account'
                ? 'Этот пароль будет запрашиваться при входе в аккаунт-администратор и при удалении/передаче прав.'
                : 'Этот пароль не блокирует обычный вход, а запрашивается только при удалении аккаунтов и передаче прав администратора.';
        }
        _setErr('accProtectError', '');
    }

    function cancelAdminProtectStep() {
        const protectPanel = document.getElementById('accountAdminProtectPanel');
        const addPanel = document.getElementById('accountAddPanel');
        if (protectPanel) protectPanel.classList.add('d-none');
        if (addPanel) addPanel.classList.remove('d-none');
        _pendingCreatePayload = null;
        _setErr('accProtectError', '');
    }

    async function _executeCreateAccount(payload) {
        _switchBusy = true;
        const submitBtn = document.getElementById('accountAddSubmitBtn');
        const saveBtn = document.getElementById('accProtectSaveBtn');
        if (submitBtn) submitBtn.disabled = true;
        if (saveBtn) saveBtn.disabled = true;
        try {
            const resp = await apiFetch('/api/accounts', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const res = await resp.json().catch(() => ({}));
            if (!resp.ok || !res || !res.ok) {
                const msg = (res && res.error) || 'Не удалось создать аккаунт';
                _setErr('accountAddError', msg);
                _setErr('accProtectError', msg);
                return false;
            }
            _pendingCreatePayload = null;
            _applyLocalPrefs(res.prefs || {});
            location.reload();
            return true;
        } catch (e) {
            const msg = (e && e.message) ? String(e.message) : 'Не удалось создать аккаунт';
            _setErr('accountAddError', msg);
            _setErr('accProtectError', msg);
            return false;
        } finally {
            _switchBusy = false;
            if (submitBtn) submitBtn.disabled = false;
            if (saveBtn) saveBtn.disabled = false;
        }
    }

    async function submitAdminProtectAndCreate() {
        if (_switchBusy || !_pendingCreatePayload) return;
        const pwInput = document.getElementById('accProtectPasswordInput');
        const pwConfirm = document.getElementById('accProtectPasswordConfirm');
        const password = pwInput ? pwInput.value : '';
        const confirmPw = pwConfirm ? pwConfirm.value : '';

        if (password.length < 4) {
            _setErr('accProtectError', 'Пароль должен содержать минимум 4 символа');
            if (pwInput) pwInput.focus();
            return;
        }
        if (password !== confirmPw) {
            _setErr('accProtectError', 'Пароли не совпадают');
            if (pwConfirm) pwConfirm.focus();
            return;
        }

        _setErr('accProtectError', '');
        const saveBtn = document.getElementById('accProtectSaveBtn');
        if (saveBtn) saveBtn.disabled = true;
        try {
            const resp = await apiFetch('/api/accounts/admin/set-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mode: _protectMode,
                    password,
                }),
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data.ok) {
                _setErr('accProtectError', data.error || 'Не удалось сохранить пароль');
                return;
            }
            _applyRegistryData(data);
            if (pwInput) pwInput.value = '';
            if (pwConfirm) pwConfirm.value = '';
        } catch (e) {
            _setErr('accProtectError', 'Ошибка при сохранении пароля');
            return;
        } finally {
            if (saveBtn) saveBtn.disabled = false;
        }

        await _executeCreateAccount(_pendingCreatePayload);
    }

    async function _ensureAddTeachersLoaded() {
        const listEl = document.getElementById('accAddTeacherList');
        const hintEl = document.getElementById('accAddTeacherHint');
        if (Array.isArray(_addTeachers) && _addTeachers.length > 0) {
            _renderAddTeachers(document.getElementById('accAddTeacherInput')?.value || '');
            return;
        }
        if (hintEl) hintEl.textContent = 'Загрузка списка преподавателей…';
        try {
            const raw = await apiGet('/api/teachers');
            _addTeachers = (Array.isArray(raw) ? raw : [])
                .filter(t => t && t.slug && t.name)
                .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ru'));
            _renderAddTeachers(document.getElementById('accAddTeacherInput')?.value || '');
        } catch (e) {
            if (hintEl) hintEl.textContent = 'Не удалось загрузить список. Проверьте соединение.';
            if (listEl) listEl.innerHTML = '';
        }
    }

    function _renderAddTeachers(query) {
        const listEl = document.getElementById('accAddTeacherList');
        const hintEl = document.getElementById('accAddTeacherHint');
        if (!listEl || !Array.isArray(_addTeachers)) return;
        const q = String(query || '').toLowerCase().replace(/ё/g, 'е').trim();
        const parts = q ? q.split(/\s+/).filter(Boolean) : [];
        const matches = _addTeachers.filter(t => {
            if (!parts.length) return true;
            const n = String(t.name || '').toLowerCase().replace(/ё/g, 'е');
            return parts.every(p => n.includes(p));
        }).slice(0, 40);

        if (!matches.length) {
            listEl.innerHTML = '';
            if (hintEl) hintEl.textContent = q ? 'Никого не найдено' : 'Список пуст';
            return;
        }
        if (hintEl) {
            hintEl.textContent = _addTeacherSelected
                ? `Выбрано: ${_addTeacherSelected.name}`
                : (q ? `Найдено: ${matches.length}` : 'Выберите преподавателя из списка');
        }
        listEl.innerHTML = matches.map(t => {
            const selected = _addTeacherSelected && _addTeacherSelected.slug === t.slug;
            return `<button type="button" class="role-teacher-item${selected ? ' selected' : ''}" data-slug="${_esc(t.slug)}" data-name="${_esc(t.name)}">${_esc(t.name)}</button>`;
        }).join('');
        listEl.querySelectorAll('.role-teacher-item').forEach(btn => {
            btn.addEventListener('click', () => {
                const slug = btn.getAttribute('data-slug') || '';
                const name = btn.getAttribute('data-name') || '';
                _addTeacherSelected = { slug, name };
                listEl.querySelectorAll('.role-teacher-item').forEach(b => b.classList.toggle('selected', b === btn));
                if (hintEl) hintEl.textContent = `Выбрано: ${name}`;
                _setErr('accountAddError', '');
            });
        });
    }

    async function createNewAccountSubmit() {
        if (_switchBusy) return;
        _setErr('accountAddError', '');

        const payload = {
            role: _addRole,
            switch: true,
            current_prefs: _collectLocalPrefs(),
        };

        if (_addRole === 'student') {
            const grpEl = document.getElementById('accAddGroupInput');
            const subEl = document.getElementById('accAddSubgroupInput');
            const group = (grpEl ? grpEl.value : '').trim();
            const subgroup = subEl ? subEl.value : '0';
            if (!group) {
                _setErr('accountAddError', 'Введите номер группы');
                if (grpEl) grpEl.focus();
                return;
            }
            payload.group = group;
            payload.subgroup = subgroup;
            payload.label = group;
        } else {
            if (!_addTeacherSelected || !_addTeacherSelected.slug) {
                _setErr('accountAddError', 'Выберите преподавателя из списка');
                return;
            }
            payload.teacher_slug = _addTeacherSelected.slug;
            payload.teacher_name = _addTeacherSelected.name;
            payload.label = _addTeacherSelected.name;
        }

        // Если первый/админ-аккаунт не защищён паролем (и нет отдельного пароля администрирования) —
        // предупреждаем и предлагаем задать защиту перед добавлением второго аккаунта.
        if (_accountsState.needs_admin_protection) {
            _pendingCreatePayload = payload;
            const addPanel = document.getElementById('accountAddPanel');
            const protectPanel = document.getElementById('accountAdminProtectPanel');
            const pwInput = document.getElementById('accProtectPasswordInput');
            const pwConfirm = document.getElementById('accProtectPasswordConfirm');
            if (pwInput) pwInput.value = '';
            if (pwConfirm) pwConfirm.value = '';
            setAdminProtectMode('admin_account');
            if (addPanel) addPanel.classList.add('d-none');
            if (protectPanel) protectPanel.classList.remove('d-none');
            if (pwInput) setTimeout(() => pwInput.focus(), 60);
            return;
        }

        await _executeCreateAccount(payload);
    }

    async function switchToAccount(accountId) {
        if (_switchBusy || !accountId) return;
        _switchBusy = true;
        try {
            const res = await apiPost('/api/accounts/switch', {
                account_id: accountId,
                current_prefs: _collectLocalPrefs(),
            });
            if (!res || !res.ok) {
                alert((res && res.error) || 'Не удалось переключить аккаунт');
                return;
            }
            _applyLocalPrefs(res.prefs || {});
            location.reload();
        } catch (e) {
            alert((e && e.message) ? String(e.message) : 'Не удалось переключить аккаунт');
        } finally {
            _switchBusy = false;
        }
    }

    async function openAccountSwitcherModal() {
        const modalEl = document.getElementById('accountSwitcherModal');
        if (!modalEl || typeof bootstrap === 'undefined') return;
        _addTeacherSelected = null;
        _pendingCreatePayload = null;
        const grpEl = document.getElementById('accAddGroupInput');
        if (grpEl) grpEl.value = '';
        const tInp = document.getElementById('accAddTeacherInput');
        if (tInp) tInp.value = '';
        closeAccountActionPanels();
        toggleAddAccountPanel(false);
        _setErr('accountAddError', '');

        bootstrap.Modal.getOrCreateInstance(modalEl).show();
        await fetchAccountsList();
    }

    document.addEventListener('DOMContentLoaded', () => {
        const tInp = document.getElementById('accAddTeacherInput');
        if (tInp) {
            tInp.addEventListener('input', () => {
                _addTeacherSelected = null;
                _renderAddTeachers(tInp.value);
            });
        }
        const grpInp = document.getElementById('accAddGroupInput');
        if (grpInp) {
            grpInp.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    createNewAccountSubmit();
                }
            });
        }
        const delPw = document.getElementById('accountDeletePasswordInput');
        if (delPw) {
            delPw.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    confirmDeleteAccount();
                }
            });
        }
        const trTargetPw = document.getElementById('accountTransferTargetPwInput');
        if (trTargetPw) {
            trTargetPw.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    confirmTransferAdmin();
                }
            });
        }
        const protectConfirm = document.getElementById('accProtectPasswordConfirm');
        if (protectConfirm) {
            protectConfirm.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    submitAdminProtectAndCreate();
                }
            });
        }
    });

    window.openAccountSwitcherModal = openAccountSwitcherModal;
    window.syncCurrentAccountMeta = syncCurrentAccountMeta;
    window.toggleAddAccountPanel = toggleAddAccountPanel;
    window.setAddAccountRole = setAddAccountRole;
    window.createNewAccountSubmit = createNewAccountSubmit;
    window.closeAccountActionPanels = closeAccountActionPanels;
    window.confirmDeleteAccount = confirmDeleteAccount;
    window.confirmTransferAdmin = confirmTransferAdmin;
    window.setAdminProtectMode = setAdminProtectMode;
    window.cancelAdminProtectStep = cancelAdminProtectStep;
    window.submitAdminProtectAndCreate = submitAdminProtectAndCreate;
})();
