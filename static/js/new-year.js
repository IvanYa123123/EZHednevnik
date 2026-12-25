// ============================================================
//  НОВОГОДНЯЯ АТМОСФЕРА
//  - Переключатель в Настройки → Оформление (localStorage: ezhNewYearMode)
//  - Плавный падающий снег на фоне (canvas)
//  - Новогодние колпаки на всех ёжиках (CSS через html[data-new-year="1"])
//  - Сугробы на верхних гранях всех карточек/панелей (CSS)
//  - Живой счётчик «До Нового года ...» рядом со статусом пар
// ============================================================

(function () {
    const STORAGE_KEY = 'ezhNewYearMode';
    const CANVAS_ID = 'newYearSnowCanvas';
    const COUNTDOWN_ID = 'newYearCountdown';

    let _snowCanvas = null;
    let _snowCtx = null;
    let _flakeSprite = null;
    let _flakeSpriteDark = null;
    let _flakes = [];
    let _rafId = null;
    let _lastTs = 0;
    let _lastDrawTs = 0;
    const SNOW_MIN_FRAME_MS = 33; // ~30 FPS: плавный снегопад с минимальной нагрузкой на GPU/CPU
    let _countdownTimer = null;
    let _resizeBound = false;
    let _visBound = false;

    function _getFlakeSprite(isDark) {
        if (_flakeSprite && _flakeSpriteDark === isDark) return _flakeSprite;
        if (typeof document === 'undefined' || !document.createElement) return null;
        const size = 24;
        const c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        const gctx = c.getContext ? c.getContext('2d') : null;
        if (!gctx || !gctx.createRadialGradient) return null;
        const half = size / 2;
        const grad = gctx.createRadialGradient(half, half, 0.5, half, half, half);
        if (isDark) {
            grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
            grad.addColorStop(0.45, 'rgba(241, 245, 249, 0.85)');
            grad.addColorStop(0.75, 'rgba(224, 242, 254, 0.25)');
            grad.addColorStop(1, 'rgba(224, 242, 254, 0)');
        } else {
            grad.addColorStop(0, 'rgba(125, 211, 252, 0.95)');
            grad.addColorStop(0.5, 'rgba(147, 197, 253, 0.55)');
            grad.addColorStop(1, 'rgba(147, 197, 253, 0)');
        }
        gctx.fillStyle = grad;
        gctx.fillRect(0, 0, size, size);
        _flakeSprite = c;
        _flakeSpriteDark = isDark;
        return _flakeSprite;
    }

    function isNewYearModeEnabled() {
        try {
            return localStorage.getItem(STORAGE_KEY) !== '0';
        } catch (e) {
            return true;
        }
    }

    function _isDarkSurface() {
        const bs = document.documentElement.getAttribute('data-bs-theme');
        if (bs === 'dark') return true;
        const t = (document.documentElement.getAttribute('data-theme') || '').toLowerCase();
        return t === 'dark' || t.startsWith('oled') || t.endsWith('-dark');
    }

    function _formatRuUnit(n, one, few, many) {
        const abs = Math.abs(n) % 100;
        const rem = abs % 10;
        if (abs > 10 && abs < 20) return many;
        if (rem > 1 && rem < 5) return few;
        if (rem === 1) return one;
        return many;
    }

    function formatNewYearCountdown(now) {
        const d = now || new Date();
        // С 1 по 7 января показываем праздничное поздравление
        if (d.getMonth() === 0 && d.getDate() <= 7) {
            return '🎉 С Новым годом!';
        }
        const target = new Date(d.getFullYear() + 1, 0, 1, 0, 0, 0, 0);
        const diffSec = Math.max(0, Math.floor((target.getTime() - d.getTime()) / 1000));
        if (diffSec <= 0) {
            return '🎉 С Новым годом!';
        }
        const days = Math.floor(diffSec / 86400);
        const hours = Math.floor((diffSec % 86400) / 3600);
        const mins = Math.floor((diffSec % 3600) / 60);
        const secs = diffSec % 60;
        const pad = (x) => String(x).padStart(2, '0');
        if (days > 0) {
            const dWord = _formatRuUnit(days, 'день', 'дня', 'дней');
            return `🎄 До Нового года: ${days} ${dWord} ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
        }
        return `🎄 До Нового года: ${pad(hours)}:${pad(mins)}:${pad(secs)}`;
    }

    function updateNewYearCountdown() {
        const el = document.getElementById(COUNTDOWN_ID);
        if (!el) return;
        if (!isNewYearModeEnabled()) {
            el.textContent = '';
            return;
        }
        const nextText = formatNewYearCountdown(new Date());
        if (el.textContent !== nextText) {
            el.textContent = nextText;
        }
    }

    function _startCountdown() {
        updateNewYearCountdown();
        if (_countdownTimer !== null) return;
        _countdownTimer = setInterval(updateNewYearCountdown, 1000);
    }

    function _stopCountdown() {
        if (_countdownTimer !== null) {
            clearInterval(_countdownTimer);
            _countdownTimer = null;
        }
        const el = document.getElementById(COUNTDOWN_ID);
        if (el) el.textContent = '';
    }

    function _createFlake(w, h, randomY) {
        const depth = 0.35 + Math.random() * 0.65;
        return {
            x: Math.random() * w,
            y: randomY ? Math.random() * h : -10 - Math.random() * 40,
            r: 1.1 + depth * 2.8,
            vy: 18 + depth * 42,
            vx: -6 + Math.random() * 12,
            swayAmp: 8 + depth * 18,
            swayFreq: 0.45 + Math.random() * 0.75,
            phase: Math.random() * Math.PI * 2,
            alpha: 0.32 + depth * 0.52,
        };
    }

    function _resizeSnowCanvas() {
        if (!_snowCanvas || !_snowCtx) return;
        const w = window.innerWidth || 1280;
        const h = window.innerHeight || 720;
        // DPR=1: мягкие круглые снежинки визуально идентичны, но fill-rate на GPU в 4× ниже
        _snowCanvas.width = Math.round(w);
        _snowCanvas.height = Math.round(h);
        _snowCanvas.style.width = `${w}px`;
        _snowCanvas.style.height = `${h}px`;
        if (_snowCtx.setTransform) _snowCtx.setTransform(1, 0, 0, 1, 0, 0);

        const targetCount = Math.min(70, Math.max(30, Math.round((w * h) / 26000)));
        if (_flakes.length < targetCount) {
            while (_flakes.length < targetCount) _flakes.push(_createFlake(w, h, true));
        } else if (_flakes.length > targetCount) {
            _flakes.length = targetCount;
        }
    }

    function _snowTick(ts) {
        _rafId = null;
        if (!isNewYearModeEnabled() || !_snowCanvas || !_snowCtx) return;
        if (document.hidden) {
            _lastTs = 0;
            _lastDrawTs = 0;
            return;
        }
        if (_lastDrawTs && ts - _lastDrawTs < SNOW_MIN_FRAME_MS) {
            _rafId = requestAnimationFrame(_snowTick);
            return;
        }
        _lastDrawTs = ts;
        const dt = _lastTs ? Math.min(0.08, Math.max(0.001, (ts - _lastTs) / 1000)) : 0.033;
        _lastTs = ts;

        const w = window.innerWidth || 1280;
        const h = window.innerHeight || 720;
        const dark = _isDarkSurface();
        const sprite = _getFlakeSprite(dark);
        const t = ts / 1000;

        _snowCtx.clearRect(0, 0, w, h);
        if (!sprite) _snowCtx.fillStyle = dark ? '#f8fafc' : '#7dd3fc';

        for (let i = 0; i < _flakes.length; i++) {
            const f = _flakes[i];
            f.y += f.vy * dt;
            f.x += (f.vx + Math.sin(t * f.swayFreq + f.phase) * f.swayAmp) * dt;
            if (f.y > h + 12) {
                f.y = -10;
                f.x = Math.random() * w;
            }
            if (f.x > w + 12) f.x = -12;
            else if (f.x < -12) f.x = w + 12;

            _snowCtx.globalAlpha = dark ? f.alpha : Math.min(0.75, f.alpha * 0.9);
            if (sprite && _snowCtx.drawImage) {
                const d = f.r * 3.4;
                _snowCtx.drawImage(sprite, f.x - d / 2, f.y - d / 2, d, d);
            } else {
                _snowCtx.beginPath();
                _snowCtx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
                _snowCtx.fill();
            }
        }
        _snowCtx.globalAlpha = 1;
        _rafId = requestAnimationFrame(_snowTick);
    }

    function _startSnow() {
        if (typeof document === 'undefined' || !document.body) return;
        if (!_snowCanvas) {
            let existing = document.getElementById(CANVAS_ID);
            if (!existing) {
                existing = document.createElement('canvas');
                existing.id = CANVAS_ID;
                existing.className = 'new-year-snow-canvas';
                existing.setAttribute('aria-hidden', 'true');
                document.body.appendChild(existing);
            }
            _snowCanvas = existing;
            _snowCtx = _snowCanvas.getContext ? _snowCanvas.getContext('2d') : null;
        }
        if (!_snowCtx) return;
        _resizeSnowCanvas();
        if (!_resizeBound) {
            _resizeBound = true;
            window.addEventListener('resize', _resizeSnowCanvas);
        }
        if (!_visBound) {
            _visBound = true;
            document.addEventListener('visibilitychange', () => {
                if (!document.hidden && isNewYearModeEnabled() && _rafId === null) {
                    _lastTs = 0;
                    _rafId = requestAnimationFrame(_snowTick);
                }
            });
        }
        if (_rafId === null) {
            _lastTs = 0;
            _rafId = requestAnimationFrame(_snowTick);
        }
    }

    function _stopSnow() {
        if (_rafId !== null) {
            cancelAnimationFrame(_rafId);
            _rafId = null;
        }
        _lastTs = 0;
        _lastDrawTs = 0;
        if (_snowCanvas && _snowCanvas.parentNode) {
            _snowCanvas.parentNode.removeChild(_snowCanvas);
        }
        _snowCanvas = null;
        _snowCtx = null;
        _flakeSprite = null;
        _flakeSpriteDark = null;
        _flakes = [];
    }

    function syncNewYearToggleUI() {
        const cb = document.getElementById('settingsToggleNewYearMode');
        if (cb) cb.checked = isNewYearModeEnabled();
    }

    const SNOWMAN_VARIANTS = [
        'ny-snowman-tophat-red',
        'ny-snowman-tophat-blue',
        'ny-snowman-beanie-red',
        'ny-snowman-beanie-blue',
    ];
    let _snowmanRefreshTimer = null;
    let _snowmanLayout = [];
    let _lastLayoutW = 0;
    let _lastLayoutH = 0;

    function _clearSnowmen(includeModal = true) {
        if (typeof document === 'undefined' || !document.querySelectorAll) return;
        const selector = includeModal ? '.new-year-snowman' : '.new-year-snowman:not(.ny-snowman-modal)';
        document.querySelectorAll(selector).forEach((el) => {
            if (el.parentNode) el.parentNode.removeChild(el);
        });
    }

    function _removeModalSnowman() {
        if (typeof document === 'undefined' || !document.querySelectorAll) return;
        document.querySelectorAll('.new-year-snowman.ny-snowman-modal').forEach((el) => {
            if (el.parentNode) el.parentNode.removeChild(el);
        });
    }

    function _isVisibleEl(el) {
        if (!el || !el.getBoundingClientRect) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 60 && r.height >= 24;
    }

    function _rectsOverlap(a, b, gap) {
        return !(
            a.right + gap <= b.left ||
            a.left - gap >= b.right ||
            a.bottom + gap <= b.top ||
            a.top - gap >= b.bottom
        );
    }

    function _getTopVisibleWidget() {
        if (typeof document === 'undefined' || !document.querySelectorAll) return null;
        const widgets = Array.from(document.querySelectorAll('.widget-card')).filter(_isVisibleEl);
        if (!widgets.length) return null;
        widgets.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        return widgets[0];
    }

    function _getBackgroundSnowmanHosts() {
        if (typeof document === 'undefined' || !document.querySelectorAll) return [];
        const hosts = [];
        // Никогда не ставим снеговиков на .controls-header (верхняя передняя панель) — они не помещаются.
        document.querySelectorAll('.day-col').forEach((el, idx) => {
            if (_isVisibleEl(el)) hosts.push({ key: `day-idx:${idx}`, el });
        });
        // Только самый верхний видимый виджет в правой колонке (свободное пространство сверху)
        const topWidget = _getTopVisibleWidget();
        if (topWidget) {
            hosts.push({ key: 'top-widget', el: topWidget });
        }
        ['friendsControlsPanel', 'teachersControlsPanel', 'roomControlsPanel'].forEach((id) => {
            const el = document.getElementById(id);
            if (!el || !_isVisibleEl(el)) return;
            if (el.closest && el.closest('[data-draggable-section].is-vertical')) return;
            hosts.push({ key: `panel:${id}`, el });
        });
        document.querySelectorAll('.friend-vertical-card, .teacher-vertical-card').forEach((el, idx) => {
            if (_isVisibleEl(el)) hosts.push({ key: `vcard:${idx}`, el });
        });
        return hosts;
    }

    function _resolveHostByKey(key) {
        if (typeof document === 'undefined') return null;
        if (key.startsWith('day-idx:')) {
            const idx = parseInt(key.slice(8), 10);
            const cols = document.querySelectorAll('.day-col');
            return Number.isInteger(idx) && idx >= 0 && idx < cols.length ? cols[idx] : null;
        }
        if (key === 'top-widget') {
            return _getTopVisibleWidget();
        }
        if (key.startsWith('panel:')) {
            return document.getElementById(key.slice(6));
        }
        if (key.startsWith('vcard:')) {
            const idx = parseInt(key.slice(6), 10);
            const cards = document.querySelectorAll('.friend-vertical-card, .teacher-vertical-card');
            return Number.isInteger(idx) && idx >= 0 && idx < cards.length ? cards[idx] : null;
        }
        return null;
    }

    function _mountSnowmanEl(el, variant, localX, large, isModal) {
        const span = document.createElement('span');
        span.className = `new-year-snowman ${variant}${large ? ' ny-snowman-lg' : ''}${isModal ? ' ny-snowman-modal' : ''}`;
        span.setAttribute('aria-hidden', 'true');
        span.style.left = `${localX}px`;
        el.appendChild(span);
        return span;
    }

    function _ensureModalSnowman() {
        if (!isNewYearModeEnabled() || typeof document === 'undefined') return;
        const settingsContent = document.querySelector('#settingsModal .modal-content');
        if (!_isVisibleEl(settingsContent)) return;
        if (settingsContent.querySelector('.new-year-snowman.ny-snowman-modal')) return;
        const rect = settingsContent.getBoundingClientRect();
        const w = 30;
        const minX = 12;
        const maxX = Math.floor(rect.width - w - 12);
        if (maxX <= minX) return;
        const localX = minX + Math.floor(Math.random() * (maxX - minX + 1));
        const variant = SNOWMAN_VARIANTS[Math.floor(Math.random() * SNOWMAN_VARIANTS.length)];
        _mountSnowmanEl(settingsContent, variant, localX, true, true);
    }

    function placeRandomSnowmen() {
        _clearSnowmen(false);
        _snowmanLayout = [];
        if (!isNewYearModeEnabled()) {
            _removeModalSnowman();
            return;
        }
        const hosts = _getBackgroundSnowmanHosts();
        if (!hosts.length) return;

        // Перемешиваем кандидатов (Fisher–Yates) и выбираем часть элементов случайно
        const pool = hosts.slice();
        for (let i = pool.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const tmp = pool[i];
            pool[i] = pool[j];
            pool[j] = tmp;
        }
        const minCount = Math.min(pool.length, 3);
        const maxCount = Math.min(pool.length, Math.max(minCount, 6));
        const targetCount = minCount + Math.floor(Math.random() * (maxCount - minCount + 1));
        const placedRects = [];
        const GAP = 18;
        let placed = 0;

        for (let h = 0; h < pool.length && placed < targetCount; h++) {
            const { key, el } = pool[h];
            if (el.closest && el.closest('.controls-header')) continue;
            const rect = el.getBoundingClientRect();
            const w = 26;
            const hh = 30;
            const topOffset = -27;
            const minX = 10;
            const maxX = Math.floor(rect.width - w - 10);
            if (maxX <= minX) continue;

            let chosenX = null;
            for (let attempt = 0; attempt < 24; attempt++) {
                const localX = minX + Math.floor(Math.random() * (maxX - minX + 1));
                const cand = {
                    left: rect.left + localX,
                    right: rect.left + localX + w,
                    top: rect.top + topOffset,
                    bottom: rect.top + topOffset + hh,
                };
                if (!placedRects.some((p) => _rectsOverlap(cand, p, GAP))) {
                    chosenX = localX;
                    placedRects.push(cand);
                    break;
                }
            }
            if (chosenX === null) continue;

            const variant = SNOWMAN_VARIANTS[Math.floor(Math.random() * SNOWMAN_VARIANTS.length)];
            _mountSnowmanEl(el, variant, chosenX, false, false);
            _snowmanLayout.push({ key, variant, localX: chosenX });
            placed += 1;
        }
        _lastLayoutW = (typeof window !== 'undefined' && window.innerWidth) || 0;
        _lastLayoutH = (typeof window !== 'undefined' && window.innerHeight) || 0;
    }

    function ensureNewYearSnowmen() {
        if (!isNewYearModeEnabled()) {
            _clearSnowmen(true);
            _snowmanLayout = [];
            return;
        }
        if (!_snowmanLayout.length) {
            placeRandomSnowmen();
            return;
        }
        let mountedCount = 0;
        const w = 26;
        const minX = 10;
        for (let i = 0; i < _snowmanLayout.length; i++) {
            const item = _snowmanLayout[i];
            const el = _resolveHostByKey(item.key);
            if (!_isVisibleEl(el)) continue;
            if (el.closest && el.closest('.controls-header')) continue;
            if (el.querySelector && el.querySelector('.new-year-snowman:not(.ny-snowman-modal)')) {
                mountedCount += 1;
                continue;
            }
            const rect = el.getBoundingClientRect();
            const maxX = Math.floor(rect.width - w - 10);
            if (maxX <= minX) continue;
            const localX = Math.min(maxX, Math.max(minX, item.localX));
            _mountSnowmanEl(el, item.variant, localX, false, false);
            mountedCount += 1;
        }
        // Если сохранённые хосты больше не видны (например, скрыли все виджеты), пересобираем раскладку.
        if (mountedCount === 0 && _getBackgroundSnowmanHosts().length > 0) {
            placeRandomSnowmen();
        }
    }

    function _scheduleSnowmanRefresh() {
        if (_snowmanRefreshTimer !== null) clearTimeout(_snowmanRefreshTimer);
        _snowmanRefreshTimer = setTimeout(() => {
            _snowmanRefreshTimer = null;
            placeRandomSnowmen();
        }, 250);
    }

    function applyNewYearMode(enabled) {
        const on = Boolean(enabled);
        if (typeof document !== 'undefined' && document.documentElement) {
            if (on) {
                document.documentElement.setAttribute('data-new-year', '1');
                if (document.body) document.body.classList.add('new-year-mode');
            } else {
                document.documentElement.removeAttribute('data-new-year');
                if (document.body) document.body.classList.remove('new-year-mode');
            }
        }
        if (on) {
            _startSnow();
            _startCountdown();
            _scheduleSnowmanRefresh();
        } else {
            if (_snowmanRefreshTimer !== null) {
                clearTimeout(_snowmanRefreshTimer);
                _snowmanRefreshTimer = null;
            }
            _stopSnow();
            _stopCountdown();
            _clearSnowmen(true);
            _snowmanLayout = [];
        }
        syncNewYearToggleUI();
    }

    function setNewYearMode(enabled) {
        const on = Boolean(enabled);
        try {
            localStorage.setItem(STORAGE_KEY, on ? '1' : '0');
        } catch (e) { /* ignore */ }
        applyNewYearMode(on);
    }

    if (typeof document !== 'undefined') {
        document.addEventListener('DOMContentLoaded', () => {
            applyNewYearMode(isNewYearModeEnabled());
        });
        document.addEventListener('shown.bs.modal', (ev) => {
            if (ev && ev.target && ev.target.id === 'settingsModal' && isNewYearModeEnabled()) {
                _ensureModalSnowman();
            }
        });
        document.addEventListener('hidden.bs.modal', (ev) => {
            if (ev && ev.target && ev.target.id === 'settingsModal') {
                _removeModalSnowman();
            }
        });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => {
            if (!isNewYearModeEnabled()) return;
            const w = window.innerWidth || 0;
            const h = window.innerHeight || 0;
            if (!_snowmanLayout.length || Math.abs(w - _lastLayoutW) > 40 || Math.abs(h - _lastLayoutH) > 40) {
                _scheduleSnowmanRefresh();
            }
        });
    }

    if (typeof window !== 'undefined') {
        window.isNewYearModeEnabled = isNewYearModeEnabled;
        window.setNewYearMode = setNewYearMode;
        window.applyNewYearMode = applyNewYearMode;
        window.syncNewYearToggleUI = syncNewYearToggleUI;
        window.formatNewYearCountdown = formatNewYearCountdown;
        window.updateNewYearCountdown = updateNewYearCountdown;
        window.placeRandomSnowmen = placeRandomSnowmen;
        window.ensureNewYearSnowmen = ensureNewYearSnowmen;
    }
})();
