// Режим разработчика: активация по 10 нажатиям на ёжика-логотип
// менее чем за 10 секунд + сбор runtime-логов и ошибок в настройках.

(function () {
    const DEV_MODE_KEY = 'ezhDevMode';
    const DEV_CLICK_WINDOW_MS = 10000;
    const DEV_CLICK_TARGET = 10;
    const DEV_LOGS_MAX = 1200;
    const DEV_STORAGE_KEY = 'ezhDevLogs';
    const VALID_LEVELS = ['error', 'warn', 'info', 'action', 'api', 'debug', 'server'];
    const SENSITIVE_QUERY_RE = /([?&](?:password|pass|pwd|token|cookie|secret|auth)=)[^&#]*/gi;

    const _clickTimes = [];
    let _logs = [];
    let _serverLogs = [];
    let _serverMeta = null;
    let _activeFilter = 'all';
    let _searchQuery = '';
    let _inHook = false;
    let _renderScheduled = false;
    let _serverLoading = false;
    let _saveLogsTimer = null;

    function _loadStoredLogs() {
        try {
            const raw = sessionStorage.getItem(DEV_STORAGE_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                _logs = parsed.slice(-DEV_LOGS_MAX);
            }
        } catch (e) { /* ignore */ }
    }

    function _flushStoredLogs() {
        if (_saveLogsTimer !== null) {
            clearTimeout(_saveLogsTimer);
            _saveLogsTimer = null;
        }
        try {
            sessionStorage.setItem(DEV_STORAGE_KEY, JSON.stringify(_logs.slice(-DEV_LOGS_MAX)));
        } catch (e) { /* ignore */ }
    }

    function _saveStoredLogs(immediate = false) {
        if (immediate) {
            _flushStoredLogs();
            return;
        }
        if (_saveLogsTimer !== null) return;
        _saveLogsTimer = setTimeout(_flushStoredLogs, 400);
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('beforeunload', _flushStoredLogs);
    }

    function _formatArg(arg) {
        if (arg == null) return String(arg);
        if (arg instanceof Error) {
            return arg.stack ? `${arg.name}: ${arg.message}\n${arg.stack}` : `${arg.name}: ${arg.message}`;
        }
        if (typeof arg === 'string') return arg;
        try {
            return JSON.stringify(arg, null, 0);
        } catch (e) {
            try { return String(arg); } catch (_) { return '[unserializable]'; }
        }
    }

    function _nowStamp() {
        const d = new Date();
        const pad = (n, l = 2) => String(n).padStart(l, '0');
        return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    }

    function _escape(s) {
        if (typeof escapeHtml === 'function') return escapeHtml(String(s == null ? '' : s));
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function isDevModeEnabled() {
        try {
            return localStorage.getItem(DEV_MODE_KEY) === '1';
        } catch (e) {
            return false;
        }
    }

    function _setDevModeEnabled(enabled) {
        try {
            if (enabled) localStorage.setItem(DEV_MODE_KEY, '1');
            else localStorage.removeItem(DEV_MODE_KEY);
        } catch (e) { /* ignore */ }
        syncDevTabVisibility();
    }

    function _scheduleRender() {
        if (_renderScheduled) return;
        const pane = document.getElementById('tab-dev');
        if (!pane || !pane.classList.contains('active')) return;
        _renderScheduled = true;
        setTimeout(() => {
            _renderScheduled = false;
            renderDevLogsPanel();
        }, 120);
    }

    function _sanitizeUrl(rawUrl) {
        return String(rawUrl || '').replace(SENSITIVE_QUERY_RE, '$1***');
    }

    function _describeElement(el) {
        if (!el || !el.tagName) return 'unknown';
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : '';
        const themeId = el.getAttribute && el.getAttribute('data-theme-id');
        const tabTarget = el.getAttribute && el.getAttribute('data-bs-target');
        const modalTarget = el.getAttribute && el.getAttribute('data-bs-toggle');
        let label = '';
        if (el.getAttribute) {
            label = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
        }
        if (!label && el.textContent && tag !== 'input' && tag !== 'select' && tag !== 'textarea') {
            label = el.textContent.replace(/\s+/g, ' ').trim().slice(0, 60);
        }
        if (tag === 'label' && el.htmlFor) {
            label = label || el.htmlFor;
        }
        const parts = [`${tag}${id}`];
        if (themeId) parts.push(`[theme=${themeId}]`);
        if (tabTarget) parts.push(`[target=${tabTarget}]`);
        if (modalTarget && !tabTarget) parts.push(`[toggle=${modalTarget}]`);
        if (label) parts.push(`«${label}»`);
        return parts.join(' ');
    }

    function addDevLog(level, source, message, extra) {
        const normalizedLevel = VALID_LEVELS.includes(level) ? level : 'info';
        let text = String(message == null ? '' : message);
        if (extra !== undefined && extra !== null && extra !== '') {
            const extraStr = _formatArg(extra);
            if (extraStr && !text.includes(extraStr)) text += `\n${extraStr}`;
        }
        if (text.length > 6000) text = text.slice(0, 6000) + '…';

        _logs.push({
            ts: _nowStamp(),
            level: normalizedLevel,
            source: String(source || 'app').slice(0, 48),
            message: text,
        });
        if (_logs.length > DEV_LOGS_MAX) {
            _logs.splice(0, _logs.length - DEV_LOGS_MAX);
        }
        _saveStoredLogs();
        _updateDevBadgeCount();
        _scheduleRender();
    }

    function _updateDevBadgeCount() {
        const badge = document.getElementById('devErrorsCountBadge');
        if (!badge) return;
        const errCount = _logs.filter(x => x.level === 'error').length
            + _serverLogs.filter(x => x.level === 'server' || x.level === 'error').length;
        badge.textContent = String(errCount);
        badge.classList.toggle('d-none', errCount === 0);
    }

    function syncDevTabVisibility() {
        const tabItem = document.getElementById('tab-dev-tab-item');
        const enabled = isDevModeEnabled();
        if (tabItem) tabItem.classList.toggle('d-none', !enabled);
        _updateDevBadgeCount();
    }

    function registerEzhLogoClick() {
        const now = Date.now();
        _clickTimes.push(now);
        while (_clickTimes.length && now - _clickTimes[0] >= DEV_CLICK_WINDOW_MS) {
            _clickTimes.shift();
        }
        if (_clickTimes.length < DEV_CLICK_TARGET) return;
        _clickTimes.length = 0;

        if (!isDevModeEnabled()) {
            _setDevModeEnabled(true);
            addDevLog('info', 'dev', 'Режим разработчика активирован (10 нажатий на логотип).');
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('🛠️ Режим разработчика активирован — откройте Настройки → Разработчик');
            }
            if (typeof fetchServerDevLogs === 'function') fetchServerDevLogs();
        } else if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('🛠️ Режим разработчика уже активен');
        }
    }

    function disableDevMode() {
        _setDevModeEnabled(false);
        const tabGeneral = document.getElementById('tab-general-tab');
        if (tabGeneral && typeof bootstrap !== 'undefined') {
            bootstrap.Tab.getOrCreateInstance(tabGeneral).show();
        }
        if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('Режим разработчика выключен');
        }
    }

    function setDevLogFilter(filter) {
        _activeFilter = filter || 'all';
        document.querySelectorAll('#devLogFilterGroup [data-dev-filter]').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.devFilter === _activeFilter);
        });
        renderDevLogsPanel();
    }

    function setDevLogSearch(value) {
        _searchQuery = String(value || '').trim().toLowerCase();
        renderDevLogsPanel();
    }

    async function clearDevLogs() {
        _logs = [];
        _serverLogs = [];
        _serverMeta = null;
        _saveStoredLogs(true);
        _updateDevBadgeCount();
        renderDevLogsPanel();
        if (!isDevModeEnabled()) return;
        if (typeof isAppLocked === 'function' && isAppLocked()) return;
        try {
            const headers = Object.assign(
                { 'Content-Type': 'application/json' },
                (typeof authHeaders === 'function') ? authHeaders() : {}
            );
            const resp = await fetch('/api/dev/logs/clear', { method: 'POST', headers });
            if (!resp.ok) {
                if (typeof showUpdateNotification === 'function') {
                    showUpdateNotification('Не удалось очистить логи сервера');
                }
                fetchServerDevLogs();
                return;
            }
            const data = await resp.json().catch(() => ({}));
            _serverMeta = {
                version: data.version || '',
                logExists: false,
                totalLines: 0,
                totalEntries: 0,
                totalActions: 0,
                uptimeSec: 0,
            };
            renderDevLogsPanel();
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('🗑 Клиентские и серверные логи очищены');
            }
        } catch (e) {
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Не удалось очистить логи сервера');
            }
        }
    }

    function _getCombinedEntries() {
        const combined = _logs.concat(_serverLogs);
        return combined.filter(entry => {
            if (_activeFilter === 'server') {
                if (entry.level !== 'server' && !String(entry.source || '').startsWith('server')) return false;
            } else if (_activeFilter === 'info') {
                if (entry.level !== 'info' && entry.level !== 'debug') return false;
            } else if (_activeFilter !== 'all' && entry.level !== _activeFilter) {
                return false;
            }
            if (_searchQuery) {
                const hay = `${entry.ts} ${entry.level} ${entry.source} ${entry.message}`.toLowerCase();
                if (!hay.includes(_searchQuery)) return false;
            }
            return true;
        }).sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
    }

    async function fetchServerDevLogs() {
        if (_serverLoading || !isDevModeEnabled()) return;
        if (typeof isAppLocked === 'function' && isAppLocked()) return;
        _serverLoading = true;
        try {
            const headers = (typeof authHeaders === 'function') ? authHeaders() : {};
            const resp = await fetch('/api/dev/logs', { headers });
            if (!resp.ok) return;
            const data = await resp.json();
            _serverMeta = {
                version: data.version || '',
                logExists: !!data.log_exists,
                totalLines: Number(data.total_lines || 0),
                totalEntries: Number(data.total_entries || 0),
                totalActions: Number(data.total_actions || 0),
                uptimeSec: Number(data.uptime_sec || 0),
            };
            const merged = [];
            if (Array.isArray(data.entries)) {
                data.entries.forEach(item => {
                    merged.push({
                        ts: String(item.ts || ''),
                        level: 'server',
                        source: item.is_network ? `${item.context || 'moodle'} · сеть` : String(item.context || 'moodle_errors.log'),
                        message: String(item.message || ''),
                        isNetwork: !!item.is_network,
                    });
                });
            } else {
                const lines = Array.isArray(data.lines) ? data.lines : [];
                let cur = null;
                lines.forEach(line => {
                    const m = String(line || '').match(/^\[(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\]\s*(.*)$/);
                    if (m) {
                        if (cur) merged.push(cur);
                        cur = { ts: m[1], level: 'server', source: m[2] || 'moodle_errors.log', message: '' };
                    } else if (cur) {
                        cur.message = cur.message ? `${cur.message}\n${line}` : String(line || '');
                    } else if (String(line || '').trim()) {
                        cur = { ts: '', level: 'server', source: 'moodle_errors.log', message: String(line || '') };
                    }
                });
                if (cur) merged.push(cur);
            }
            if (Array.isArray(data.action_entries)) {
                data.action_entries.forEach(item => {
                    const lvl = VALID_LEVELS.includes(item.level) ? item.level : 'api';
                    merged.push({
                        ts: String(item.ts || ''),
                        level: lvl,
                        source: String(item.source || 'server-api'),
                        message: String(item.message || ''),
                    });
                });
            }
            _serverLogs = merged;
        } catch (e) {
            /* ignore network error while polling logs */
        } finally {
            _serverLoading = false;
            _updateDevBadgeCount();
            renderDevLogsPanel();
        }
    }

    function renderDevLogsPanel() {
        const listEl = document.getElementById('devLogsList');
        const metaEl = document.getElementById('devLogsMeta');
        if (!listEl) return;

        const errCount = _logs.filter(x => x.level === 'error').length;
        const warnCount = _logs.filter(x => x.level === 'warn').length;
        const actCount = _logs.filter(x => x.level === 'action').length;
        const apiCount = _logs.filter(x => x.level === 'api').length;
        if (metaEl) {
            const serverPart = _serverMeta
                ? ` · Сервер v${_serverMeta.version || '?'}: ${_serverLogs.length} (ош.файл: ${_serverMeta.totalEntries}, запросы: ${_serverMeta.totalActions || 0})`
                : '';
            metaEl.textContent = `Клиент: ${_logs.length} (ош.: ${errCount}, пред.: ${warnCount}, действ.: ${actCount}, api: ${apiCount})${serverPart}`;
        }

        const entries = _getCombinedEntries().slice().reverse();
        if (!entries.length) {
            listEl.innerHTML = '<div class="dev-logs-empty">Записей пока нет. Все действия, API-запросы, ошибки и события появятся здесь автоматически.</div>';
            return;
        }

        const badgeLabel = {
            error: 'ERR',
            warn: 'WARN',
            info: 'INFO',
            action: 'ACT',
            api: 'API',
            debug: 'DBG',
            server: 'SRV',
        };

        listEl.innerHTML = entries.map(entry => {
            const tsHtml = entry.ts ? `<span class="dev-log-ts">${_escape(entry.ts)}</span>` : '';
            return `<div class="dev-log-row dev-log-${_escape(entry.level)}">
                <div class="dev-log-head">
                    <span class="dev-log-badge">${badgeLabel[entry.level] || 'LOG'}</span>
                    ${tsHtml}
                    <span class="dev-log-src">${_escape(entry.source)}</span>
                </div>
                <pre class="dev-log-msg">${_escape(entry.message)}</pre>
            </div>`;
        }).join('');
    }

    async function copyDevLogs() {
        const entries = _getCombinedEntries();
        const text = entries.map(e => {
            const prefix = e.ts ? `[${e.ts}] ` : '';
            return `${prefix}[${e.level.toUpperCase()}] [${e.source}] ${e.message}`;
        }).join('\n');
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(text || 'Нет логов');
            } else {
                const ta = document.createElement('textarea');
                ta.value = text || 'Нет логов';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                document.body.removeChild(ta);
            }
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('📋 Логи скопированы в буфер обмена');
            }
        } catch (e) {
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Не удалось скопировать логи');
            }
        }
    }

    // Перехват глобальных ошибок и предупреждений JS.
    _loadStoredLogs();

    window.addEventListener('error', (event) => {
        if (!event) return;
        const msg = event.message || (event.target && event.target.tagName
            ? `Ошибка загрузки ресурса <${event.target.tagName.toLowerCase()}>: ${event.target.src || event.target.href || ''}`
            : 'Неизвестная ошибка');
        const loc = event.filename ? `${event.filename}:${event.lineno || 0}:${event.colno || 0}` : 'window';
        addDevLog('error', loc.split('/').pop() || 'window', msg, event.error || '');
    }, true);

    window.addEventListener('unhandledrejection', (event) => {
        const reason = event ? event.reason : 'Unknown rejection';
        addDevLog('error', 'promise', 'Необработанное отклонение Promise', reason);
    });

    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    const origInfo = console.info ? console.info.bind(console) : console.log.bind(console);
    const origLog = console.log.bind(console);

    console.error = function (...args) {
        if (!_inHook) {
            _inHook = true;
            try {
                addDevLog('error', 'console', args.map(_formatArg).join(' '));
            } catch (_) { /* ignore */ }
            _inHook = false;
        }
        return origError(...args);
    };

    console.warn = function (...args) {
        if (!_inHook) {
            _inHook = true;
            try {
                addDevLog('warn', 'console', args.map(_formatArg).join(' '));
            } catch (_) { /* ignore */ }
            _inHook = false;
        }
        return origWarn(...args);
    };

    console.info = function (...args) {
        if (!_inHook) {
            _inHook = true;
            try {
                const msg = args.map(_formatArg).join(' ').trim();
                if (msg) addDevLog('info', 'console', msg);
            } catch (_) { /* ignore */ }
            _inHook = false;
        }
        return origInfo(...args);
    };

    console.log = function (...args) {
        if (!_inHook) {
            _inHook = true;
            try {
                const msg = args.map(_formatArg).join(' ').trim();
                if (msg) addDevLog('debug', 'console', msg);
            } catch (_) { /* ignore */ }
            _inHook = false;
        }
        return origLog(...args);
    };

    // Перехват всех fetch-запросов (включая прямые вызовы мимо apiFetch).
    if (typeof window.fetch === 'function' && !window.fetch.__ezhWrapped) {
        const origFetch = window.fetch.bind(window);
        const wrappedFetch = async function (input, init) {
            const rawUrl = (typeof input === 'string') ? input : ((input && input.url) || String(input || ''));
            const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
            const isDevLogsCall = rawUrl.includes('/api/dev/logs');
            if (isDevLogsCall) return origFetch(input, init);
            const cleanUrl = _sanitizeUrl(rawUrl);
            const t0 = Date.now();
            try {
                const resp = await origFetch(input, init);
                const ms = Date.now() - t0;
                const status = resp ? resp.status : 0;
                if (status !== 423) {
                    const lvl = status >= 500 ? 'error' : (status >= 400 ? 'warn' : 'api');
                    addDevLog(lvl, 'fetch', `${method} ${cleanUrl} → HTTP ${status} (${ms}ms)`);
                }
                return resp;
            } catch (err) {
                const ms = Date.now() - t0;
                addDevLog('error', 'fetch', `${method} ${cleanUrl} → ОШИБКА СЕТИ (${ms}ms)`, err);
                throw err;
            }
        };
        wrappedFetch.__ezhWrapped = true;
        window.fetch = wrappedFetch;
    }

    // Полное логирование пользовательских действий (клики, изменения, формы, клавиши, модалки, вкладки).
    document.addEventListener('click', (event) => {
        if (!event || !event.target || !event.target.closest) return;
        const el = event.target.closest('button, a, [role="button"], [role="tab"], .theme-btn, .autocomplete-item, .search-result-card, .dropdown-item, .nav-link, .settings-row, .pair-card, .mini-cal-day, .calendar-day-header, #app-logo, #app-mode-badge, #groupBadge, .badge-group');
        if (!el) return;
        if (el.id === 'devLogSearchInput' || el.closest('#devLogFilterGroup')) {
            if (el.closest('#devLogFilterGroup')) {
                addDevLog('action', 'ui.click', `Фильтр логов: ${el.dataset.devFilter || el.textContent.trim()}`);
            }
            return;
        }
        addDevLog('action', 'ui.click', _describeElement(el));
    }, true);

    document.addEventListener('change', (event) => {
        const el = event && event.target;
        if (!el || !el.tagName) return;
        const tag = el.tagName.toLowerCase();
        const type = String(el.type || '').toLowerCase();
        const desc = _describeElement(el);
        let val = '';
        if (type === 'password' || /password|pass|token|secret/i.test(String(el.id || el.name || ''))) {
            val = '***';
        } else if (type === 'checkbox' || type === 'radio') {
            val = String(Boolean(el.checked));
        } else if (type === 'file') {
            const count = (el.files && el.files.length) || 0;
            val = count ? `${count} файл(ов)` : 'пусто';
        } else if (tag === 'select') {
            const opt = el.options && el.options[el.selectedIndex];
            val = opt ? `${el.value} (${opt.text.trim().slice(0, 40)})` : String(el.value || '');
        } else {
            val = String(el.value || '').replace(/\s+/g, ' ').trim().slice(0, 100);
        }
        addDevLog('action', 'ui.change', `${desc} = ${val}`);
    }, true);

    document.addEventListener('submit', (event) => {
        const form = event && event.target;
        if (!form) return;
        addDevLog('action', 'ui.submit', _describeElement(form));
    }, true);

    document.addEventListener('keydown', (event) => {
        if (!event || !event.key) return;
        const isCombo = event.ctrlKey || event.altKey || event.metaKey;
        const isSpecial = event.key === 'Escape' || event.key === 'Enter';
        if (!isCombo && !isSpecial) return;
        const mods = [
            event.ctrlKey ? 'Ctrl' : '',
            event.altKey ? 'Alt' : '',
            event.metaKey ? 'Meta' : '',
            event.shiftKey ? 'Shift' : '',
        ].filter(Boolean).join('+');
        const combo = mods ? `${mods}+${event.key}` : event.key;
        const target = _describeElement(event.target);
        addDevLog('action', 'ui.key', `${combo} @ ${target}`);
    }, true);

    document.addEventListener('shown.bs.modal', (event) => {
        if (event && event.target) {
            addDevLog('action', 'modal.open', _describeElement(event.target));
        }
    });

    document.addEventListener('hidden.bs.modal', (event) => {
        if (event && event.target) {
            addDevLog('action', 'modal.close', _describeElement(event.target));
        }
    });

    document.addEventListener('shown.bs.tab', (event) => {
        if (event && event.target) {
            addDevLog('action', 'tab.switch', _describeElement(event.target));
        }
    });

    if (typeof window.addEventListener === 'function') {
        window.addEventListener('online', () => addDevLog('info', 'network', 'Соединение восстановлено (online)'));
        window.addEventListener('offline', () => addDevLog('warn', 'network', 'Соединение потеряно (offline)'));
    }
    if (typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
            addDevLog('info', 'lifecycle', `Видимость окна: ${document.visibilityState}`);
        });
    }

    document.addEventListener('DOMContentLoaded', () => {
        try {
            const role = (typeof localStorage !== 'undefined' && localStorage.getItem('ezhUserRole')) || 'student';
            const grp = (typeof localStorage !== 'undefined' && localStorage.getItem('savedGroup')) || '';
            const theme = document.documentElement.getAttribute('data-theme') || '';
            const verMeta = document.querySelector('script[src*="dev-mode.js"]');
            const verMatch = verMeta && verMeta.src ? verMeta.src.match(/[?&]v=([^&]+)/) : null;
            addDevLog('info', 'lifecycle', `Запуск UI v${verMatch ? verMatch[1] : '?'} · роль=${role}${grp ? ' · группа=' + grp : ''} · тема=${theme || 'default'}`);
        } catch (e) { /* ignore */ }
        if (typeof isAppLocked === 'function' && isAppLocked()) {
            addDevLog('info', 'lock', 'Экран заблокирован паролем при загрузке');
            return;
        }
        syncDevTabVisibility();
        const devTabBtn = document.getElementById('tab-dev-tab');
        if (devTabBtn) {
            devTabBtn.addEventListener('shown.bs.tab', () => {
                renderDevLogsPanel();
                fetchServerDevLogs();
            });
        }
        if (isDevModeEnabled()) {
            fetchServerDevLogs();
        }
    });

    // Публичный API.
    window.ezhDevLog = addDevLog;
    window.isDevModeEnabled = isDevModeEnabled;
    window.registerEzhLogoClick = registerEzhLogoClick;
    window.syncDevTabVisibility = syncDevTabVisibility;
    window.renderDevLogsPanel = renderDevLogsPanel;
    window.fetchServerDevLogs = fetchServerDevLogs;
    window.setDevLogFilter = setDevLogFilter;
    window.setDevLogSearch = setDevLogSearch;
    window.clearDevLogs = clearDevLogs;
    window.copyDevLogs = copyDevLogs;
    window.disableDevMode = disableDevMode;
})();
