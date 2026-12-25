// ============================================================
//  БЛОКИРОВКА ВХОДА ПАРОЛЕМ (APP LOCK)
// ============================================================

(function () {
    let _promptModalHandled = false;
    let _promptSaved = false;
    let _retryTimer = null;

    function isAppLocked() {
        const meta = document.querySelector('meta[name="ezh-app-locked"]');
        return Boolean(meta && meta.getAttribute('content') === '1');
    }

    // apiPost() из api.js уже парсит JSON и бросает Error при !r.ok.
    // Для форм пароля нужен единый результат { ok, status, data } без падения
    // на отсутствующих response.ok / response.json().
    async function _lockPost(url, payload) {
        try {
            const res = await apiPost(url, payload);
            if (res && typeof res.json === 'function' && 'ok' in res) {
                const data = await res.json().catch(() => ({}));
                return { ok: Boolean(res.ok), status: res.status || (res.ok ? 200 : 400), data };
            }
            return { ok: true, status: 200, data: res || {} };
        } catch (err) {
            let data = {};
            if (err && err.response && typeof err.response.json === 'function') {
                data = await err.response.clone().json().catch(() => ({}));
            }
            if (!data.error && err && err.message) {
                data.error = String(err.message).replace(/\s*\(HTTP \d+\)$/, '');
            }
            return {
                ok: false,
                status: (err && err.status) || 0,
                data,
            };
        }
    }

    function _setError(el, msg) {
        if (!el) return;
        if (!msg) {
            el.textContent = '';
            el.classList.add('d-none');
            return;
        }
        el.textContent = msg;
        el.classList.remove('d-none');
    }

    function _setSuccess(el, msg) {
        if (!el) return;
        if (!msg) {
            el.textContent = '';
            el.classList.add('d-none');
            return;
        }
        el.classList.remove('d-none', 'text-danger');
        el.classList.add('text-success');
        el.textContent = msg;
    }

    function _setFeedbackError(el, msg) {
        if (!el) return;
        if (!msg) {
            el.textContent = '';
            el.classList.add('d-none');
            return;
        }
        el.classList.remove('d-none', 'text-success');
        el.classList.add('text-danger');
        el.textContent = msg;
    }

    function _startRetryCountdown(errEl, btnEl, seconds) {
        if (_retryTimer) {
            clearInterval(_retryTimer);
            _retryTimer = null;
        }
        let left = Math.max(1, parseInt(seconds, 10) || 0);
        if (!left) return;
        if (btnEl) btnEl.disabled = true;
        const render = () => {
            _setError(errEl, `Слишком много неверных попыток. Подождите ${left} сек.`);
        };
        render();
        _retryTimer = setInterval(() => {
            left -= 1;
            if (left <= 0) {
                clearInterval(_retryTimer);
                _retryTimer = null;
                if (btnEl) btnEl.disabled = false;
                _setError(errEl, '');
                return;
            }
            render();
        }, 1000);
    }

    async function handleUnlockSubmit(event) {
        if (event) event.preventDefault();
        const input = document.getElementById('appLockUnlockInput');
        const errEl = document.getElementById('appLockUnlockError');
        const btn = document.getElementById('appLockUnlockBtn');
        if (!input || !btn) return;

        const password = input.value || '';
        if (!password) {
            _setError(errEl, 'Введите пароль');
            input.focus();
            return;
        }

        _setError(errEl, '');
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Проверка...';

        try {
            const { ok, status, data } = await _lockPost('/api/lock/unlock', { password });
            if (ok && data.success) {
                input.value = '';
                location.reload();
                return;
            }
            if (status === 429 && data.retry_after) {
                _startRetryCountdown(errEl, btn, data.retry_after);
                return;
            }
            _setError(errEl, data.error || 'Неверный пароль');
            input.select();
        } catch (e) {
            _setError(errEl, 'Не удалось проверить пароль. Повторите попытку.');
        } finally {
            btn.textContent = origText;
            if (!_retryTimer) {
                btn.disabled = false;
            }
        }
    }

    function _isOnboardingComplete() {
        const role = (typeof getEzhRole === 'function')
            ? getEzhRole()
            : (localStorage.getItem('ezhUserRole') || '');
        if (!role) return false;
        if (role === 'teacher') {
            const slug = (typeof getEzhTeacher === 'function')
                ? (getEzhTeacher().slug || '')
                : (localStorage.getItem('ezhTeacherSlug') || '');
            return Boolean(slug);
        }
        return Boolean((localStorage.getItem('savedGroup') || '').trim());
    }

    function _waitForOtherModalsThenShow(showFn) {
        if (!_isOnboardingComplete()) return;
        const openEl = document.querySelector('.modal.show:not(#appLockPromptModal)');
        if (!openEl) {
            if (!_isOnboardingComplete()) return;
            showFn();
            return;
        }
        openEl.addEventListener('hidden.bs.modal', function onHidden() {
            openEl.removeEventListener('hidden.bs.modal', onHidden);
            setTimeout(() => _waitForOtherModalsThenShow(showFn), 250);
        });
    }

    async function maybePromptAppLockSetup() {
        if (isAppLocked() || _promptModalHandled) return;
        // Строгий порядок онбординга:
        //   1) Выбор роли (студент/преподаватель)
        //   2) Выбор группы (студент) или ФИО (преподаватель)
        //   3) Предложение задать пароль
        if (!_isOnboardingComplete()) return;
        try {
            if (window.sessionStorage && sessionStorage.getItem('ezhLockPromptDismissed') === '1') {
                return;
            }
        } catch (e) { /* ignore storage errors */ }
        const modalEl = document.getElementById('appLockPromptModal');
        if (!modalEl || typeof bootstrap === 'undefined' || !bootstrap.Modal) return;

        try {
            const status = await apiGet('/api/lock/status');
            if (!status || status.enabled || status.never_ask) {
                return;
            }
        } catch (e) {
            return;
        }

        if (!_isOnboardingComplete()) return;
        _promptModalHandled = true;
        const showModal = () => {
            if (isAppLocked() || !_isOnboardingComplete()) {
                _promptModalHandled = false;
                return;
            }
            const checkbox = document.getElementById('appLockNeverAskCheckbox');
            const pwInput = document.getElementById('appLockPromptPassword');
            const confirmInput = document.getElementById('appLockPromptPasswordConfirm');
            const errEl = document.getElementById('appLockPromptError');
            if (checkbox) checkbox.checked = false;
            if (pwInput) pwInput.value = '';
            if (confirmInput) confirmInput.value = '';
            _setError(errEl, '');
            _promptSaved = false;

            const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
            modal.show();
        };

        setTimeout(() => _waitForOtherModalsThenShow(showModal), 350);
    }

    async function submitPromptLockSetup(event) {
        if (event) event.preventDefault();
        const pwInput = document.getElementById('appLockPromptPassword');
        const confirmInput = document.getElementById('appLockPromptPasswordConfirm');
        const errEl = document.getElementById('appLockPromptError');
        const btn = document.getElementById('appLockPromptSaveBtn');
        if (!pwInput || !confirmInput) return;

        const password = pwInput.value || '';
        const confirmPw = confirmInput.value || '';

        if (password.length < 4) {
            _setError(errEl, 'Пароль должен содержать минимум 4 символа');
            pwInput.focus();
            return;
        }
        if (password !== confirmPw) {
            _setError(errEl, 'Пароли не совпадают');
            confirmInput.focus();
            return;
        }

        _setError(errEl, '');
        if (btn) btn.disabled = true;
        try {
            const { ok, data } = await _lockPost('/api/lock/setup', { password });
            if (!ok || !data.success) {
                _setError(errEl, data.error || 'Не удалось сохранить пароль');
                return;
            }
            _promptSaved = true;
            pwInput.value = '';
            confirmInput.value = '';
            const modalEl = document.getElementById('appLockPromptModal');
            if (modalEl && typeof bootstrap !== 'undefined') {
                bootstrap.Modal.getOrCreateInstance(modalEl).hide();
            }
            await loadAppLockSettingsUI();
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Пароль при входе включён');
            }
        } catch (e) {
            _setError(errEl, 'Ошибка сохранения пароля');
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function dismissLockPrompt() {
        if (_promptSaved) return;
        try {
            if (window.sessionStorage) {
                sessionStorage.setItem('ezhLockPromptDismissed', '1');
            }
        } catch (e) { /* ignore */ }
        const checkbox = document.getElementById('appLockNeverAskCheckbox');
        const neverAsk = Boolean(checkbox && checkbox.checked);
        try {
            await _lockPost('/api/lock/dismiss', { never_ask: neverAsk });
        } catch (e) { /* не критично */ }
    }

    async function skipPromptLockSetup() {
        const modalEl = document.getElementById('appLockPromptModal');
        if (modalEl && typeof bootstrap !== 'undefined') {
            bootstrap.Modal.getOrCreateInstance(modalEl).hide();
        } else {
            await dismissLockPrompt();
        }
    }

    async function loadAppLockSettingsUI() {
        const statusBadge = document.getElementById('appLockSettingsStatus');
        const setupPanel = document.getElementById('appLockSetupPanel');
        const managePanel = document.getElementById('appLockManagePanel');
        const feedback = document.getElementById('appLockSettingsFeedback');
        const neverAskNote = document.getElementById('appLockNeverAskNote');
        if (!statusBadge || !setupPanel || !managePanel) return;

        _setFeedbackError(feedback, '');

        try {
            const status = await apiGet('/api/lock/status');
            if (status && status.enabled) {
                statusBadge.textContent = 'Включён';
                statusBadge.className = 'badge bg-success-subtle text-success border border-success-subtle';
                setupPanel.classList.add('d-none');
                managePanel.classList.remove('d-none');
                if (neverAskNote) neverAskNote.classList.add('d-none');
            } else {
                statusBadge.textContent = 'Не задан';
                statusBadge.className = 'badge bg-secondary-subtle text-secondary border border-secondary-subtle';
                setupPanel.classList.remove('d-none');
                managePanel.classList.add('d-none');
                if (neverAskNote) {
                    neverAskNote.classList.toggle('d-none', !(status && status.never_ask));
                }
            }
        } catch (e) {
            statusBadge.textContent = 'Недоступно';
        }
    }

    async function submitAppLockSetupFromSettings() {
        const pwEl = document.getElementById('appLockSettingsNewPassword');
        const confirmEl = document.getElementById('appLockSettingsConfirmPassword');
        const feedback = document.getElementById('appLockSettingsFeedback');
        if (!pwEl || !confirmEl) return;

        const password = pwEl.value || '';
        const confirmPw = confirmEl.value || '';
        if (password.length < 4) {
            _setFeedbackError(feedback, 'Пароль должен содержать минимум 4 символа');
            pwEl.focus();
            return;
        }
        if (password !== confirmPw) {
            _setFeedbackError(feedback, 'Пароли не совпадают');
            confirmEl.focus();
            return;
        }

        try {
            const { ok, data } = await _lockPost('/api/lock/setup', { password });
            if (!ok || !data.success) {
                _setFeedbackError(feedback, data.error || 'Не удалось установить пароль');
                return;
            }
            pwEl.value = '';
            confirmEl.value = '';
            await loadAppLockSettingsUI();
            _setSuccess(feedback, 'Пароль установлен. При следующем запуске потребуется ввод.');
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Пароль при входе включён');
            }
        } catch (e) {
            _setFeedbackError(feedback, 'Ошибка при установке пароля');
        }
    }

    async function submitAppLockChange() {
        const curEl = document.getElementById('appLockCurrentPassword');
        const newEl = document.getElementById('appLockChangePassword');
        const confirmEl = document.getElementById('appLockChangePasswordConfirm');
        const feedback = document.getElementById('appLockSettingsFeedback');
        if (!curEl || !newEl || !confirmEl) return;

        const currentPassword = curEl.value || '';
        const newPassword = newEl.value || '';
        const confirmPw = confirmEl.value || '';

        if (!currentPassword) {
            _setFeedbackError(feedback, 'Введите текущий пароль');
            curEl.focus();
            return;
        }
        if (newPassword.length < 4) {
            _setFeedbackError(feedback, 'Новый пароль должен содержать минимум 4 символа');
            newEl.focus();
            return;
        }
        if (newPassword !== confirmPw) {
            _setFeedbackError(feedback, 'Новые пароли не совпадают');
            confirmEl.focus();
            return;
        }

        try {
            const { ok, data } = await _lockPost('/api/lock/change', {
                current_password: currentPassword,
                new_password: newPassword,
            });
            if (!ok || !data.success) {
                _setFeedbackError(feedback, data.error || 'Не удалось изменить пароль');
                return;
            }
            curEl.value = '';
            newEl.value = '';
            confirmEl.value = '';
            _setSuccess(feedback, 'Пароль успешно изменён');
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Пароль изменён');
            }
        } catch (e) {
            _setFeedbackError(feedback, 'Ошибка при смене пароля');
        }
    }

    async function submitAppLockDisable() {
        const curEl = document.getElementById('appLockCurrentPassword');
        const feedback = document.getElementById('appLockSettingsFeedback');
        if (!curEl) return;

        const currentPassword = curEl.value || '';
        if (!currentPassword) {
            _setFeedbackError(feedback, 'Для отключения введите текущий пароль');
            curEl.focus();
            return;
        }

        try {
            const { ok, data } = await _lockPost('/api/lock/disable', {
                current_password: currentPassword,
            });
            if (!ok || !data.success) {
                _setFeedbackError(feedback, data.error || 'Неверный пароль');
                return;
            }
            curEl.value = '';
            const newEl = document.getElementById('appLockChangePassword');
            const confirmEl = document.getElementById('appLockChangePasswordConfirm');
            if (newEl) newEl.value = '';
            if (confirmEl) confirmEl.value = '';
            await loadAppLockSettingsUI();
            _setSuccess(feedback, 'Пароль отключён');
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Пароль при входе отключён');
            }
        } catch (e) {
            _setFeedbackError(feedback, 'Ошибка при отключении пароля');
        }
    }

    async function lockAppNow() {
        try {
            await _lockPost('/api/lock/lock', {});
        } catch (e) { /* ignore */ }
        location.reload();
    }

    document.addEventListener('DOMContentLoaded', async () => {
        const unlockForm = document.getElementById('appLockUnlockForm');
        if (unlockForm) {
            unlockForm.addEventListener('submit', handleUnlockSubmit);
        }

        const promptForm = document.getElementById('appLockPromptForm');
        if (promptForm) {
            promptForm.addEventListener('submit', submitPromptLockSetup);
        }

        const promptModalEl = document.getElementById('appLockPromptModal');
        if (promptModalEl) {
            promptModalEl.addEventListener('hidden.bs.modal', () => {
                if (!_promptSaved) {
                    dismissLockPrompt();
                }
            });
        }

        if (isAppLocked()) {
            const unlockInput = document.getElementById('appLockUnlockInput');
            const errEl = document.getElementById('appLockUnlockError');
            const btn = document.getElementById('appLockUnlockBtn');
            if (unlockInput) {
                setTimeout(() => unlockInput.focus(), 50);
            }
            try {
                const st = await apiGet('/api/lock/status');
                if (st && st.retry_after > 0) {
                    _startRetryCountdown(errEl, btn, st.retry_after);
                }
            } catch (e) { /* ignore */ }
        } else {
            maybePromptAppLockSetup();
        }
    });

    window.isAppLocked = isAppLocked;
    window.loadAppLockSettingsUI = loadAppLockSettingsUI;
    window.submitAppLockSetupFromSettings = submitAppLockSetupFromSettings;
    window.submitAppLockChange = submitAppLockChange;
    window.submitAppLockDisable = submitAppLockDisable;
    window.lockAppNow = lockAppNow;
    window.skipPromptLockSetup = skipPromptLockSetup;
    window.maybePromptAppLockSetup = maybePromptAppLockSetup;
    window.handleUnlockSubmit = handleUnlockSubmit;
    window.submitPromptLockSetup = submitPromptLockSetup;
})();
