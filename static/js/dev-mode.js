// Режим разработчика: активация по 10 нажатиям на ёжика-логотип
// менее чем за 10 секунд + сбор runtime-логов и ошибок в настройках.

(function () {
    const DEV_MODE_KEY = 'ezhDevMode';
    const DEV_CLICK_WINDOW_MS = 10000;
    const DEV_CLICK_TARGET = 10;
    const DEV_LOGS_MAX = 300;
    const DEV_STORAGE_KEY = 'ezhDevLogs';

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

    function addDevLog(level, source, message, extra) {
        const normalizedLevel = ['error', 'warn', 'info', 'server'].includes(level) ? level : 'info';
        let text = String(message == null ? '' : message);
        if (extra !== undefined && extra !== null && extra !== '') {
            const extraStr = _formatArg(extra);
            if (extraStr && !text.includes(extraStr)) text += `\n${extraStr}`;
        }
        if (text.length > 2000) text = text.slice(0, 2000) + '…';

        _logs.push({
            ts: _nowStamp(),
            level: normalizedLevel,
            source: String(source || 'app').slice(0, 40),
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
        const errCount = _logs.filter(x => x.level === 'error').length + _serverLogs.length;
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

    function clearDevLogs() {
        _logs = [];
        _saveStoredLogs(true);
        _updateDevBadgeCount();
        renderDevLogsPanel();
    }

    function _getCombinedEntries() {
        const combined = _logs.concat(_serverLogs);
        return combined.filter(entry => {
            if (_activeFilter === 'server') {
                if (entry.level !== 'server') return false;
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
                uptimeSec: Number(data.uptime_sec || 0),
            };
            if (Array.isArray(data.entries)) {
                _serverLogs = data.entries.map(item => ({
                    ts: String(item.ts || ''),
                    level: 'server',
                    source: item.is_network ? `${item.context || 'moodle'} · сеть` : String(item.context || 'moodle_errors.log'),
                    message: String(item.message || ''),
                    isNetwork: !!item.is_network,
                }));
            } else {
                const lines = Array.isArray(data.lines) ? data.lines : [];
                const grouped = [];
                let cur = null;
                lines.forEach(line => {
                    const m = String(line || '').match(/^\[(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\]\s*(.*)$/);
                    if (m) {
                        if (cur) grouped.push(cur);
                        cur = { ts: m[1], level: 'server', source: m[2] || 'moodle_errors.log', message: '' };
                    } else if (cur) {
                        cur.message = cur.message ? `${cur.message}\n${line}` : String(line || '');
                    } else if (String(line || '').trim()) {
                        cur = { ts: '', level: 'server', source: 'moodle_errors.log', message: String(line || '') };
                    }
                });
                if (cur) grouped.push(cur);
                _serverLogs = grouped;
            }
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
        if (metaEl) {
            const serverPart = _serverMeta
                ? ` · Сервер v${_serverMeta.version || '?'} · записей: ${_serverLogs.length}`
                : '';
            metaEl.textContent = `Клиент: ${_logs.length} записей (ошибок: ${errCount}, пред.: ${warnCount})${serverPart}`;
        }

        const entries = _getCombinedEntries().slice().reverse();
        if (!entries.length) {
            listEl.innerHTML = '<div class="dev-logs-empty">Записей пока нет. Ошибки и предупреждения появятся здесь автоматически.</div>';
            return;
        }

        const badgeLabel = {
            error: 'ERR',
            warn: 'WARN',
            info: 'INFO',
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

    document.addEventListener('DOMContentLoaded', () => {
        if (typeof isAppLocked === 'function' && isAppLocked()) return;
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
