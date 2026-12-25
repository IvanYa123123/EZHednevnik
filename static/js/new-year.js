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
    let _flakes = [];
    let _rafId = null;
    let _lastTs = 0;
    let _countdownTimer = null;
    let _resizeBound = false;
    let _visBound = false;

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
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = window.innerWidth || 1280;
        const h = window.innerHeight || 720;
        _snowCanvas.width = Math.round(w * dpr);
        _snowCanvas.height = Math.round(h * dpr);
        _snowCanvas.style.width = `${w}px`;
        _snowCanvas.style.height = `${h}px`;
        _snowCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const targetCount = Math.min(110, Math.max(45, Math.round((w * h) / 18000)));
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
            return;
        }
        const dt = _lastTs ? Math.min(0.05, Math.max(0.001, (ts - _lastTs) / 1000)) : 0.016;
        _lastTs = ts;

        const w = window.innerWidth || 1280;
        const h = window.innerHeight || 720;
        const dark = _isDarkSurface();
        const t = ts / 1000;

        _snowCtx.clearRect(0, 0, w, h);
        _snowCtx.fillStyle = dark ? '#f8fafc' : '#7dd3fc';
        _snowCtx.shadowBlur = dark ? 4 : 2;
        _snowCtx.shadowColor = dark ? 'rgba(224,242,254,0.65)' : 'rgba(56,189,248,0.45)';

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
            _snowCtx.beginPath();
            _snowCtx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
            _snowCtx.fill();
        }
        _snowCtx.globalAlpha = 1;
        _snowCtx.shadowBlur = 0;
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
        if (_snowCanvas && _snowCanvas.parentNode) {
            _snowCanvas.parentNode.removeChild(_snowCanvas);
        }
        _snowCanvas = null;
        _snowCtx = null;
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

    function _clearSnowmen() {
        if (typeof document === 'undefined' || !document.querySelectorAll) return;
        document.querySelectorAll('.new-year-snowman').forEach((el) => {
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

    function _getSnowmanHosts() {
        if (typeof document === 'undefined' || !document.querySelectorAll) return [];
        const hosts = [];
        // Никогда не ставим снеговиков на .controls-header (верхняя передняя панель) — они не помещаются.
        document.querySelectorAll('.day-col').forEach((el) => {
            if (_isVisibleEl(el)) hosts.push({ el, large: false });
        });
        // Только самый верхний видимый виджет в правой колонке (свободное пространство сверху)
        const widgets = Array.from(document.querySelectorAll('.widget-card')).filter(_isVisibleEl);
        if (widgets.length) {
            widgets.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
            hosts.push({ el: widgets[0], large: false });
        }
        ['friendsControlsPanel', 'teachersControlsPanel', 'roomControlsPanel'].forEach((id) => {
            const el = document.getElementById(id);
            if (_isVisibleEl(el)) hosts.push({ el, large: false });
        });
        const settingsContent = document.querySelector('#settingsModal .modal-content');
        if (_isVisibleEl(settingsContent)) {
            hosts.push({ el: settingsContent, large: true });
        }
        return hosts;
    }

    function placeRandomSnowmen() {
        _clearSnowmen();
        if (!isNewYearModeEnabled()) return;
        const hosts = _getSnowmanHosts();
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
            const { el, large } = pool[h];
            if (el.closest && el.closest('.controls-header')) continue;
            const rect = el.getBoundingClientRect();
            const w = large ? 30 : 26;
            const hh = large ? 34 : 30;
            const topOffset = large ? -31 : -27;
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

            const span = document.createElement('span');
            const variant = SNOWMAN_VARIANTS[Math.floor(Math.random() * SNOWMAN_VARIANTS.length)];
            span.className = `new-year-snowman ${variant}${large ? ' ny-snowman-lg' : ''}`;
            span.setAttribute('aria-hidden', 'true');
            span.style.left = `${chosenX}px`;
            el.appendChild(span);
            placed += 1;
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
            _stopSnow();
            _stopCountdown();
            _clearSnowmen();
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
                _scheduleSnowmanRefresh();
            }
        });
        document.addEventListener('hidden.bs.modal', (ev) => {
            if (ev && ev.target && ev.target.id === 'settingsModal' && isNewYearModeEnabled()) {
                _scheduleSnowmanRefresh();
            }
        });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => {
            if (isNewYearModeEnabled()) _scheduleSnowmanRefresh();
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
    }
})();
