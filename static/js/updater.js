// Проверка и установка обновлений через GitHub Releases.

(function () {
    let _pollTimer = null;
    let _bgTimer = null;
    let _startupPollTimer = null;
    let _startupPollAttempts = 0;
    let _startupCheckTriggered = false;
    let _lastStatus = null;

    function _isLocked() {
        const meta = document.querySelector('meta[name="ezh-app-locked"]');
        return Boolean(meta && meta.getAttribute('content') === '1');
    }

    function _safeHttpsUrl(url) {
        const s = String(url || '').trim();
        return s.startsWith('https://') ? s : '';
    }

    function _setElText(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function _cleanMarkdownInline(text) {
        return String(text || '')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/`([^`]*)`/g, '$1')
            .replace(/[*#_~]+/g, '')
            .replace(/^>\s*/, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function _trimClause(text, maxLen = 78) {
        const s = _cleanMarkdownInline(text);
        if (s.length <= maxLen) return s;
        const cut = s.slice(0, maxLen);
        const sp = cut.lastIndexOf(' ');
        return (sp > 24 ? cut.slice(0, sp) : cut).replace(/[.,;:—–-]+$/, '').trim() + '…';
    }

    function _isMetaReleaseLine(cleaned) {
        const s = String(cleaned || '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
        return /^(?:что нового|изменения|релиз|release notes|assets|файлы|хэши|хеши|sha-?256|checksums?|установка|скачать|full changelog)\b/i.test(s)
            || /^https?:\/\//i.test(cleaned)
            || /^[0-9a-f]{32,}$/i.test(s);
    }

    function formatChangelogSummary(raw, maxItems = 3) {
        const lines = String(raw || '').split(/\r?\n/);
        const headings = [];
        const bullets = [];
        const plain = [];
        let inCode = false;

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            if (line.startsWith('```')) { inCode = !inCode; continue; }
            if (inCode || /^[-*_]{3,}$/.test(line) || line.startsWith('|')) continue;

            const hMatch = line.match(/^(#{1,6})\s+(.*)$/);
            if (hMatch) {
                const level = hMatch[1].length;
                const txt = _cleanMarkdownInline(hMatch[2]);
                if (txt && !_isMetaReleaseLine(txt) && level >= 3) {
                    headings.push(txt);
                }
                continue;
            }

            const bMatch = line.match(/^(?:[-*•+]|\d+[.)])\s+(.*)$/);
            if (bMatch) {
                const txt = _cleanMarkdownInline(bMatch[1]);
                if (txt && !_isMetaReleaseLine(txt)) {
                    bullets.push(txt);
                }
                continue;
            }

            const txt = _cleanMarkdownInline(line);
            if (txt && !_isMetaReleaseLine(txt)) {
                plain.push(txt);
            }
        }

        const picked = (headings.length >= 2 ? headings : (bullets.length ? bullets : plain))
            .slice(0, maxItems)
            .map(item => _trimClause(item, 78))
            .filter(Boolean);

        return picked.map(item => `• ${item}`).join('\n');
    }

    function _stopFastPoll() {
        if (_pollTimer) {
            clearInterval(_pollTimer);
            _pollTimer = null;
        }
    }

    function _stopStartupPoll() {
        if (_startupPollTimer) {
            clearTimeout(_startupPollTimer);
            _startupPollTimer = null;
        }
    }

    function _maybeScheduleStartupPoll(st) {
        if (!st || _isLocked()) {
            _stopStartupPoll();
            return;
        }
        const needsWait = Boolean(
            st.configured
            && st.auto_check !== false
            && (!st.checked_at || st.state === 'checking')
        );
        if (!needsWait || _startupPollAttempts >= 8) {
            _stopStartupPoll();
            return;
        }
        _stopStartupPoll();
        _startupPollAttempts += 1;
        _startupPollTimer = setTimeout(async () => {
            _startupPollTimer = null;
            if (_isLocked()) return;
            if (!_startupCheckTriggered && _startupPollAttempts >= 3 && !st.checked_at && st.state === 'idle') {
                _startupCheckTriggered = true;
                try {
                    const data = await apiPost('/api/update/check', { force: false });
                    _renderStatus(data);
                    return;
                } catch (e) {
                    /* fall through to normal status refresh */
                }
            }
            refreshUpdateStatus(true);
        }, 2000);
    }

    function _startFastPoll() {
        if (_pollTimer) return;
        _pollTimer = setInterval(() => {
            refreshUpdateStatus(true);
        }, 750);
    }

    function _renderStatus(st) {
        if (!st || typeof st !== 'object') return;
        _lastStatus = st;

        const badge = document.getElementById('updaterStatusBadge');
        const info = document.getElementById('updaterStatusInfo');
        const autoToggle = document.getElementById('updaterAutoCheck');
        const progressWrap = document.getElementById('updaterProgressWrap');
        const progressBar = document.getElementById('updaterProgressBar');
        const actionBtn = document.getElementById('updaterActionBtn');
        const releaseLink = document.getElementById('updaterReleaseLink');
        const banner = document.getElementById('appUpdateBanner');
        const bannerTitle = document.getElementById('appUpdateBannerTitle');
        const bannerBody = document.getElementById('appUpdateBannerBody');
        const bannerAction = document.getElementById('appUpdateBannerAction');

        _setElText('updaterCurrentVersion', st.current_version ? `v${st.current_version}` : '—');
        if (autoToggle) {
            autoToggle.checked = st.auto_check !== false;
        }

        if (badge) {
            badge.className = 'badge border';
            if (!st.configured) {
                badge.textContent = 'Не настроен';
                badge.classList.add('bg-secondary-subtle', 'text-secondary', 'border-secondary-subtle');
            } else if (st.state === 'checking') {
                badge.textContent = 'Проверка...';
                badge.classList.add('bg-info-subtle', 'text-info-emphasis', 'border-info-subtle');
            } else if (st.state === 'downloading') {
                badge.textContent = `Загрузка ${st.percent || 0}%`;
                badge.classList.add('bg-primary-subtle', 'text-primary', 'border-primary-subtle');
            } else if (st.state === 'ready') {
                badge.textContent = 'Готово к установке';
                badge.classList.add('bg-success-subtle', 'text-success', 'border-success-subtle');
            } else if (st.state === 'installing') {
                badge.textContent = 'Установка...';
                badge.classList.add('bg-success-subtle', 'text-success', 'border-success-subtle');
            } else if (st.state === 'error') {
                badge.textContent = 'Ошибка';
                badge.classList.add('bg-danger-subtle', 'text-danger', 'border-danger-subtle');
            } else if (st.update_available) {
                badge.textContent = `Доступно v${st.latest_version}`;
                badge.classList.add('bg-success-subtle', 'text-success', 'border-success-subtle');
            } else {
                badge.textContent = 'Актуально';
                badge.classList.add('bg-secondary-subtle', 'text-secondary', 'border-secondary-subtle');
            }
        }

        if (info) {
            let infoText = '';
            if (!st.configured) {
                infoText = 'Источник обновлений не настроен.';
            } else if (st.state === 'error' && st.error) {
                infoText = st.error;
            } else if (st.state === 'downloading') {
                const mbDone = ((st.downloaded_bytes || 0) / (1024 * 1024)).toFixed(1);
                const mbTotal = st.total_bytes ? ` / ${(st.total_bytes / (1024 * 1024)).toFixed(1)} МБ` : '';
                infoText = `Скачивание ${st.asset_name || 'обновления'}: ${mbDone}${mbTotal}`;
            } else if (st.state === 'ready') {
                infoText = `Версия v${st.latest_version} скачана и проверена. Приложение перезапустится, все данные в data/ сохранятся.`;
            } else if (st.state === 'installing') {
                infoText = 'Запуск установщика и перезапуск приложения...';
            } else if (st.update_available) {
                const extra = st.can_self_install
                    ? 'Можно скачать и установить прямо из приложения.'
                    : 'Автозамена работает в .exe-сборке; сейчас можно открыть страницу релиза.';
                infoText = `Доступна новая версия v${st.latest_version}. ${extra}`;
            } else if (st.checked_at) {
                infoText = `Установлена последняя версия (v${st.current_version}).`;
            }
            info.textContent = infoText;
            info.classList.toggle('d-none', !infoText);
        }

        if (progressWrap && progressBar) {
            const showBar = st.state === 'downloading' || st.state === 'ready' || st.state === 'installing';
            progressWrap.classList.toggle('d-none', !showBar);
            progressBar.style.width = `${Math.max(0, Math.min(100, st.percent || (st.state === 'ready' ? 100 : 0)))}%`;
        }

        if (actionBtn) {
            if (st.update_available && st.can_self_install) {
                actionBtn.classList.remove('d-none');
                if (st.state === 'downloading') {
                    actionBtn.disabled = true;
                    actionBtn.textContent = `Загрузка... ${st.percent || 0}%`;
                } else if (st.state === 'ready') {
                    actionBtn.disabled = false;
                    actionBtn.textContent = `Установить v${st.latest_version} и перезапустить`;
                } else if (st.state === 'installing') {
                    actionBtn.disabled = true;
                    actionBtn.textContent = 'Перезапуск...';
                } else {
                    actionBtn.disabled = false;
                    actionBtn.textContent = `Скачать и обновить до v${st.latest_version}`;
                }
            } else {
                actionBtn.classList.add('d-none');
            }
        }

        const safeUrl = _safeHttpsUrl(st.release_url);
        if (releaseLink) {
            if (safeUrl && st.update_available) {
                releaseLink.href = safeUrl;
                releaseLink.classList.remove('d-none');
            } else {
                releaseLink.classList.add('d-none');
            }
        }

        if (banner && bannerTitle && bannerBody && bannerAction) {
            const dismissed = st.dismissed_version && st.dismissed_version === st.latest_version;
            const showBanner = Boolean(st.update_available && !dismissed && !_isLocked());
            banner.classList.toggle('d-none', !showBanner);
            if (showBanner) {
                bannerTitle.textContent = `Доступно обновление v${st.latest_version}`;
                const summary = formatChangelogSummary(st.changelog, 3);
                if (st.state === 'downloading') {
                    bannerBody.textContent = `Загрузка обновления: ${st.percent || 0}%`;
                    bannerAction.disabled = true;
                    bannerAction.textContent = 'Загрузка...';
                } else if (st.state === 'ready') {
                    bannerBody.textContent = 'Файл проверен. Нажмите для установки и перезапуска.';
                    bannerAction.disabled = false;
                    bannerAction.textContent = 'Установить';
                } else if (st.state === 'installing') {
                    bannerBody.textContent = 'Применение обновления...';
                    bannerAction.disabled = true;
                    bannerAction.textContent = 'Перезапуск...';
                } else {
                    bannerBody.textContent = summary || 'Нажмите «Обновить», чтобы установить новую версию.';
                    bannerAction.disabled = false;
                    bannerAction.textContent = st.can_self_install ? 'Обновить' : 'Открыть релиз';
                }
            }
        }

        if (st.state === 'downloading' || st.state === 'installing' || st.state === 'checking') {
            _startFastPoll();
        } else {
            _stopFastPoll();
        }
        _maybeScheduleStartupPoll(st);
    }

    async function refreshUpdateStatus(silent = false) {
        if (_isLocked()) return null;
        try {
            const data = await apiGet('/api/update/status');
            _renderStatus(data);
            return data;
        } catch (e) {
            if (!silent) console.warn('[updater] status failed', e);
            return null;
        }
    }

    async function checkUpdatesNow() {
        const btn = document.getElementById('updaterCheckBtn');
        if (btn) btn.disabled = true;
        try {
            const data = await apiPost('/api/update/check', { force: true });
            _renderStatus(data);
        } catch (e) {
            console.error('[updater] check failed', e);
            alert('Не удалось проверить обновления: ' + (e.message || e));
        } finally {
            if (btn) btn.disabled = false;
        }
    }

    async function saveUpdaterAutoCheck() {
        const autoToggle = document.getElementById('updaterAutoCheck');
        const prev = !autoToggle?.checked;
        try {
            await apiPost('/api/update/config', {
                auto_check: autoToggle ? Boolean(autoToggle.checked) : true,
            });
            await refreshUpdateStatus(false);
        } catch (e) {
            if (autoToggle) autoToggle.checked = prev;
            alert('Не удалось сохранить настройку автопроверки: ' + (e.message || e));
        }
    }

    async function saveUpdaterSettings() {
        const autoToggle = document.getElementById('updaterAutoCheck');
        const payload = {
            auto_check: autoToggle ? Boolean(autoToggle.checked) : true,
        };
        try {
            await apiPost('/api/update/config', payload);
            await refreshUpdateStatus(true);
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('Настройки обновлений сохранены');
            }
        } catch (e) {
            alert('Не удалось сохранить настройки обновлений: ' + (e.message || e));
        }
    }

    async function startOrInstallUpdate() {
        const st = _lastStatus || await refreshUpdateStatus(true);
        if (!st || !st.update_available) return;

        if (!st.can_self_install) {
            const url = _safeHttpsUrl(st.release_url);
            if (url) window.open(url, '_blank', 'noopener,noreferrer');
            return;
        }

        try {
            if (st.state === 'ready') {
                const res = await apiPost('/api/update/install', {});
                _renderStatus(res);
            } else {
                const res = await apiPost('/api/update/download', {});
                _renderStatus(res);
            }
        } catch (e) {
            console.error('[updater] action failed', e);
            alert('Ошибка обновления: ' + (e.message || e));
            await refreshUpdateStatus(true);
        }
    }

    async function dismissUpdateBanner() {
        const st = _lastStatus;
        const banner = document.getElementById('appUpdateBanner');
        if (banner) banner.classList.add('d-none');
        if (!st || !st.latest_version) return;
        try {
            await apiPost('/api/update/config', { dismissed_version: st.latest_version });
            st.dismissed_version = st.latest_version;
        } catch (e) {
            console.warn('[updater] dismiss failed', e);
        }
    }

    window.refreshUpdateStatus = refreshUpdateStatus;
    window.checkUpdatesNow = checkUpdatesNow;
    window.saveUpdaterAutoCheck = saveUpdaterAutoCheck;
    window.saveUpdaterSettings = saveUpdaterSettings;
    window.startOrInstallUpdate = startOrInstallUpdate;
    window.dismissUpdateBanner = dismissUpdateBanner;
    window.formatChangelogSummary = formatChangelogSummary;

    document.addEventListener('DOMContentLoaded', () => {
        if (!_isLocked()) {
            setTimeout(() => refreshUpdateStatus(true), 2500);
            _bgTimer = setInterval(() => refreshUpdateStatus(true), 10 * 60 * 1000);
        }
    });
})();
