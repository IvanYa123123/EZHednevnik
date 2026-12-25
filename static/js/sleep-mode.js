// sleep-mode.js
// Через 30 секунд бездействия ёжики выползают со всех сторон экрана.
// Блуждают по всему документу, периодически прыгают по календарю,
// грызут виджеты, катаются по диаграммам, висят на виджетах или шалят.
//
// v3.18.0 — накопленные правки:
//   • doStealCursor: курсор привязан к РТУ ежа с учётом flip. При
//     развороте ёжика курсор перескакивает на другую сторону
//     вместе с ртом.
//   • doHangOnWidget: держимся за рот (73, 60 в viewBox), а не за
//     нос (84.5, 54.5). transform-origin в CSS тоже поправлен.
//   • doSlideDiagram: радиус качения 0.25 от меньшей стороны
//     canvas (было 0.35) — ёжик ближе к центру графика.
//   • doGnawWidget: не отбираем виджеты у других ёжиков.
//   • doRunOnChart: rotation сохраняется после ухода ежа и
//     восстанавливается только через stopSleepMode (при
//     активности пользователя).
//   • 100 стихов для doMischiefNotes — в hedgehog-poems.js,
//     fallback на 3 коротких, если файла нет.
//   • Курсор — классическая стрелка, а не треугольник.
//   • Заметок до десяти (notesWidgetText1..10). doMischiefNotes ищет
//     первое свободное.
//   • doMischiefGroup пишет в #groupDisplay (в шапке), а не в
//     input. Восстановление — через restoreGlobalState.
//   • onVisibilityChange: при скрытии вкладки освобождаем
//     heldWidget и чистим busyWidgets/busyElements, чтобы при
//     возврате ежи не отбирали виджеты у самих себя.
//   • Предметы на спине сдвинуты ближе к иголкам (35, 38).
//   • v3.19.0: doCalendarJump навешивает .calendar-jumping на
//     .hh-sleep прямо перед каждым hopTo(). CSS (sleep-mode.css,
//     секция 13) проигрывает keyframe calendarHop — squash-stretch
//     при отрыве от колонки и приземлении. Внешний контейнер всё
//     это время двигается через translate3d, анимации не конфликтуют.

(function () {
    'use strict';

    const IDLE_MS = 20000;
    const SPAWN_STEP_MS = 5000;
    const CONGA_AFTER_SLEEP_MS = 160000;
    const CONGA_COOLDOWN_MS = 75000;

    const WAKE_EVENTS = [
        'pointermove', 'pointerdown', 'pointerup', 'keydown', 'wheel',
        'scroll', 'touchstart', 'touchmove', 'focusin', 'click'
    ];

    const PALETTES = {
        classic:  { body: '#f5d9a8', bodyShade: '#dcb87c', quills: '#6b3f1a', dark: '#1f2937', stroke: '#2a1505', blush: '#f0a8a0' },
        moon:     { body: '#c8c3dc', bodyShade: '#a09ab8', quills: '#3a3a6a', dark: '#0a0e1a', stroke: '#8b9bd4', blush: '#c97a8a' },
        forest:   { body: '#d4b88a', bodyShade: '#b89b6a', quills: '#3f5a2a', dark: '#1a2a0a', stroke: '#24380f', blush: '#e8a08a' },
        sunset:   { body: '#f6c89a', bodyShade: '#d99d6e', quills: '#c14a1a', dark: '#4a1a08', stroke: '#8a2e08', blush: '#f08888' },
        ocean:    { body: '#e0dcd0', bodyShade: '#b9c0c4', quills: '#4a5e6e', dark: '#2a3a48', stroke: '#2f3e4b', blush: '#e8b0a8' },
        mono:     { body: '#e8e8e8', bodyShade: '#b8b8b8', quills: '#4a4a4a', dark: '#1a1a1a', stroke: '#2a2a2a', blush: '#d0a0a0' },
        lavender: { body: '#eadcf8', bodyShade: '#c6aee0', quills: '#5b3f82', dark: '#1e1630', stroke: '#2c1e44', blush: '#e89ab8' }
    };

    const PROPS = {
        mushroom: `<path d="M-7 0 Q0 -11 7 0 Z" fill="#c0392b" stroke="#2a1505" stroke-width="1.4" stroke-linejoin="round"/><path d="M-3.5 -3 L-1.5 -5.5 M2.5 -2 L4.5 -4.5" stroke="#fff" stroke-width="1.2" opacity=".9" stroke-linecap="round"/><rect x="-2.2" y="0" width="4.4" height="7" rx="1.2" fill="#f5e6c8" stroke="#2a1505" stroke-width="1.2"/>`,
        apple: `<circle r="5.5" fill="#e74c3c" stroke="#2a1505" stroke-width="1.3"/><path d="M0 -5 Q1.5 -9 4.5 -10" fill="none" stroke="#3f5a2a" stroke-width="1.5" stroke-linecap="round"/><ellipse cx="-2" cy="-1.5" rx="1.5" ry="2.2" fill="#fff" opacity=".35"/>`,
        leaf: `<path d="M-5 3 Q-7 -7 5 -8 Q6 2 -5 3 Z" fill="#7bab46" stroke="#2a1505" stroke-width="1.3" stroke-linejoin="round"/><path d="M-5 3 L3 -6" stroke="#2a1505" stroke-width="1" opacity=".45"/>`,
        acorn: `<path d="M-4 -1 Q0 -6 4 -1 Z" fill="#6b3f1a" stroke="#2a1505" stroke-width="1.2"/><ellipse cx="0" cy="3" rx="3.5" ry="4.5" fill="#d4a373" stroke="#2a1505" stroke-width="1.2"/><path d="M0 -5 L0 -7" stroke="#3f5a2a" stroke-width="1.4" stroke-linecap="round"/>`,
        snowflake: `<g stroke="#4d6bfe" stroke-width="1.4" stroke-linecap="round" fill="none"><path d="M0 -6 L0 6 M-5 -3 L5 3 M-5 3 L5 -3"/><circle r="1.5" fill="#4d6bfe" stroke="none"/></g>`,
        leaf2: `<path d="M-4 3 Q-6 -6 4 -7 Q5 2 -4 3 Z" fill="#c0743e" stroke="#2a1505" stroke-width="1.3" stroke-linejoin="round"/><path d="M-4 3 L2 -5" stroke="#2a1505" stroke-width="1" opacity=".45"/>`,
        berry: `<circle cx="-2.5" cy="1" r="3.4" fill="#6c5ce7" stroke="#2c1e44" stroke-width="1.2"/><circle cx="2.5" cy="1.5" r="3.2" fill="#a55eea" stroke="#2c1e44" stroke-width="1.2"/><circle cx="0" cy="-2.2" r="3.5" fill="#8854d0" stroke="#2c1e44" stroke-width="1.2"/><path d="M-3 -5 Q0 -8 3 -5" fill="none" stroke="#3f5a2a" stroke-width="1.5" stroke-linecap="round"/>`
    };

    const UMBRELLA_SVG = `<svg viewBox="0 0 60 56" xmlns="http://www.w3.org/2000/svg">
        <path d="M30 8 L30 46 Q30 52 24 52 Q21 52 21 48" fill="none" stroke="#4b3621" stroke-width="2.6" stroke-linecap="round"/>
        <path d="M6 26 Q30 -2 54 26 Q47 21 41 26 Q35 21 30 26 Q25 21 19 26 Q13 21 6 26 Z" fill="#ef4444" stroke="#7f1d1d" stroke-width="2" stroke-linejoin="round"/>
        <path d="M21 25 Q24 10 30 8 Q36 10 39 25" fill="rgba(255,255,255,0.22)"/>
    </svg>`;

    const PILLOW_SVG = `<svg viewBox="0 0 48 26" xmlns="http://www.w3.org/2000/svg">
        <path d="M6 8 Q24 3 42 8 Q45 14 42 20 Q24 24 6 20 Q3 14 6 8 Z" fill="#e0e7ff" stroke="#6366f1" stroke-width="2" stroke-linejoin="round"/>
        <path d="M12 11 Q24 9 36 11" fill="none" stroke="#a5b4fc" stroke-width="1.4" stroke-linecap="round"/>
    </svg>`;

    const SUNGLASSES_SVG = `<svg viewBox="0 0 28 14" xmlns="http://www.w3.org/2000/svg">
        <path d="M1 4 L5 4" stroke="#111827" stroke-width="1.8" stroke-linecap="round"/>
        <rect x="4" y="2" width="9" height="8" rx="2.5" fill="#111827" stroke="#0f172a" stroke-width="1"/>
        <path d="M13 4.5 Q14 3.5 15 4.5" stroke="#111827" stroke-width="1.6" fill="none"/>
        <rect x="15" y="2" width="9" height="8" rx="2.5" fill="#111827" stroke="#0f172a" stroke-width="1"/>
        <path d="M6 4 L9 4 M17 4 L20 4" stroke="rgba(255,255,255,0.45)" stroke-width="1.2" stroke-linecap="round"/>
    </svg>`;

    function hedgehogNormalSVG(p, prop) {
        return `<svg viewBox="0 0 100 82" xmlns="http://www.w3.org/2000/svg">
            <ellipse cx="50" cy="78" rx="22" ry="2.6" fill="${p.stroke}" opacity=".13"/>
            <g class="whole">
                <g class="legs">
                  <g class="leg leg-back1"><ellipse cx="39" cy="73.5" rx="3.2" ry="5" fill="${p.bodyShade}" stroke="${p.stroke}" stroke-width="2"/></g>
                  <g class="leg leg-back2"><ellipse cx="59" cy="73.5" rx="3.2" ry="5" fill="${p.bodyShade}" stroke="${p.stroke}" stroke-width="2"/></g>
                  <g class="leg leg-front1"><ellipse cx="33" cy="74" rx="3.4" ry="5.2" fill="${p.body}" stroke="${p.stroke}" stroke-width="2.2"/></g>
                  <g class="leg leg-front2"><ellipse cx="53" cy="74" rx="3.4" ry="5.2" fill="${p.body}" stroke="${p.stroke}" stroke-width="2.2"/></g>
                </g>
                <g class="bob">
                  <path d="M 59,39 C 51,32 41,32 34,35 L 38,39 C 30,38 22,42 17,47 L 24,50 C 18,52 14,56 12,61 L 21,62 C 17,65 16,68 15,71 C 22,72 28,70 34,68 Z" fill="${p.quills}" stroke="${p.stroke}" stroke-width="2.4" stroke-linejoin="round"/>
                  <path d="M 25,66 C 31,73 54,73 66,68 C 73,65 80,60 84,55 C 80,49 70,43 58,39 C 44,39 30,52 25,66 Z" fill="${p.body}"/>
                  <path d="M 26,65 C 34,69 55,69 67,63 C 73,60 78,57 82,54 C 78,60 72,65 65,68 C 53,73 32,72 26,65 Z" fill="${p.bodyShade}"/>
                  <path d="M 24,67 C 31,73 54,73 66,68 C 73,65 80,60 84,55 C 80,49 70,43 58,39" fill="none" stroke="${p.stroke}" stroke-width="2.4"/>
                  <path d="M 59,39 L 52,45 L 55,49 L 45,53 L 49,58 L 38,61 L 42,66 L 24,67 C 24,52 40,38 59,39 Z" fill="${p.quills}"/>
                  <path d="M 59,39 L 52,45 L 55,49 L 45,53 L 49,58 L 38,61 L 42,66 L 24,67 M 44,43 C 37,44 31,47 27,51 M 39,52 C 33,53 28,56 24,60" fill="none" stroke="${p.stroke}" stroke-width="2.2" stroke-linejoin="round"/>
                  <g class="ear"><ellipse cx="52" cy="46" rx="5" ry="6" transform="rotate(-15 52 46)" fill="${p.body}" stroke="${p.stroke}" stroke-width="2.2"/><ellipse cx="52" cy="46.5" rx="2.5" ry="3.2" transform="rotate(-15 52 46.5)" fill="${p.bodyShade}"/></g>
                  <g class="eye-open"><circle cx="67.5" cy="52" r="3.5" fill="${p.dark}"/><circle cx="68.7" cy="50.8" r="1.3" fill="${p.body}"/></g>
                  <path class="eye-closed" d="M 64,52.5 Q 67.5,55.2 71,52.5" fill="none" stroke="${p.stroke}" stroke-width="2" stroke-linecap="round"/>
                  <ellipse cx="66" cy="58" rx="3.2" ry="1.7" fill="${p.blush}" opacity=".65"/>
                  <path d="M 70.5,58.5 Q 73.5,61 76,58" fill="none" stroke="${p.stroke}" stroke-width="1.8"/>
                  <ellipse cx="84.5" cy="54.5" rx="3.4" ry="2.6" transform="rotate(-10 84.5 54.5)" fill="${p.dark}" stroke="${p.stroke}" stroke-width="1.5"/>
                  ${prop ? `<g transform="translate(35,38)"><g class="prop">${prop}</g></g>` : ''}
                  <g class="hh-santa-hat" transform="translate(12, 6) scale(0.9)">
                    <path d="M 62,43 L 40,21 C 34,17.5 29,18 27,21.5 C 33,23 37,29 40,38 Z" fill="#dc2626" stroke="#7f1d1d" stroke-width="1.5" stroke-linejoin="round"/>
                    <path d="M 55.5,40.5 L 39,23.5 C 35,21 31.5,21 29.5,22" fill="none" stroke="#ef4444" stroke-width="1.8" stroke-linecap="round"/>
                    <ellipse cx="51" cy="41.2" rx="12" ry="4" transform="rotate(14 51 41.2)" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.3"/>
                    <ellipse cx="51" cy="42.1" rx="9" ry="1.4" transform="rotate(14 51 42.1)" fill="#e2e8f0" opacity="0.65"/>
                    <circle cx="27" cy="21.5" r="4.5" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.3"/>
                  </g>
                </g>
            </g>
        </svg>`;
    }

    function hedgehogBallSVG(p) {
        return `<svg viewBox="0 0 100 82" xmlns="http://www.w3.org/2000/svg">
            <g class="hh-ball-body">
                <path d="M50,14 L56,20 L65,16 L67,24 L77,25 L75,33 L83,38 L78,46 L82,55 L74,58 L73,68 L64,66 L59,74 L50,69 L41,74 L36,66 L27,68 L26,58 L18,55 L22,46 L17,38 L25,33 L23,25 L33,24 L35,16 L44,20 Z"
                    fill="${p.quills}" stroke="${p.stroke}" stroke-width="2.4" stroke-linejoin="round"/>
                <circle cx="50" cy="45" r="19" fill="${p.quills}" stroke="${p.stroke}" stroke-width="1.8"/>
                <ellipse cx="55" cy="48" rx="11.5" ry="9.5" transform="rotate(-18 55 48)" fill="${p.body}" stroke="${p.stroke}" stroke-width="1.8"/>
                <path d="M 46,53 C 51,57 60,56 65,50 C 61,55 53,57 46,53 Z" fill="${p.bodyShade}"/>
                <path d="M 52,45 Q 55,47.5 58,45" fill="none" stroke="${p.stroke}" stroke-width="1.8" stroke-linecap="round"/>
                <ellipse cx="56" cy="50.5" rx="2.6" ry="1.4" fill="${p.blush}" opacity=".7"/>
                <ellipse cx="64.5" cy="47.5" rx="2.6" ry="2.1" fill="${p.dark}" stroke="${p.stroke}" stroke-width="1.2"/>
            </g>
        </svg>`;
    }

    const PACK = [
        { palette: 'classic',  prop: 'mushroom',  size: 96, speed: 1.0 },
        { palette: 'moon',     prop: 'apple',     size: 82, speed: 1.3 },
        { palette: 'forest',   prop: 'leaf',      size: 88, speed: 0.9 },
        { palette: 'sunset',   prop: 'acorn',     size: 76, speed: 1.4 },
        { palette: 'ocean',    prop: 'snowflake', size: 90, speed: 1.1 },
        { palette: 'mono',     prop: 'leaf2',     size: 78, speed: 1.2 },
        { palette: 'lavender', prop: 'berry',     size: 84, speed: 1.15 }
    ];

    // Координаты рта в SVG-viewBox 100×82 (улыбка под носом).
    // Нос (для справки) — (84.5, 54.5).
    const MOUTH_X_RATIO = 73 / 100;
    const MOUTH_Y_RATIO = 60 / 82;

    // Классическая стрелка-курсор с чёрным контуром.
    const CURSOR_SVG = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" style="filter: drop-shadow(2px 2px 2px rgba(0,0,0,0.4));">
        <path d="M5.5 3.5L19 14L12.5 15.5L9 22L5.5 3.5Z" fill="white" stroke="black" stroke-width="1.5" stroke-linejoin="round"/>
    </svg>`;

    let stage = null;
    let sparksContainer = null;
    let glowCanvas = null;
    let glowCtx = null;
    let headerGlowCanvas = null;
    let headerGlowCtx = null;
    let modalGlowCanvas = null;
    let modalGlowCtx = null;
    let glowHeaderRect = null;
    let glowRects = [];
    let glowRectsAt = 0;
    let glowCacheDirty = true;
    let glowCanvasW = 0;
    let glowCanvasH = 0;
    let glowCanvasDpr = 1;
    let lastGlowRenderAt = 0;
    let lastGlowSig = '';
    let lastGlowBlocked = false;
    const GLOW_MIN_FRAME_MS = 42;
    let hhs = [];
    let running = false;
    let idleTimer = null;
    let collisionTimer = null;
    let fireflyRafId = null;
    let lastFireflyTs = 0;
    let fakeCursorEl = null;
    let spawnTimers = [];
    let sleepStartedAt = 0;
    let lastCongaAt = 0;
    let congaState = null;
    const activePoems = new Map();
    const activePacingRestores = new Map();
    const activeTetrisStates = new Set();
    let lastTetrisScenarioIdx = -1;
    const FIREFLY_GLOW_RADIUS = 125;
    const GLOW_CACHE_TTL_MS = 1200;

    const busyWidgets = new Map();
    const busyElements = new Set();

    // Повёрнутые диаграммы: chartInst → исходный rotation.
    // Восстанавливаются только в stopSleepMode (активность пользователя).
    const rotatedCharts = new Map();

    let realMouseX = window.innerWidth / 2;
    let realMouseY = window.innerHeight / 2;
    document.addEventListener('mousemove', e => {
        realMouseX = e.clientX;
        realMouseY = e.clientY;
    }, { passive: true });

    const originalValues = {
        groupSelect: null,
        notesWidgetText: null,
        friendState: null,
        teacherState: null
    };

    const _pendingSleeps = new Set();
    const sleep = (ms, h) => {
        if (!running || (h && h.cancelled)) return Promise.resolve();
        return new Promise(resolve => {
            const entry = { timer: null, resolve };
            entry.timer = setTimeout(() => {
                _pendingSleeps.delete(entry);
                resolve();
            }, ms);
            _pendingSleeps.add(entry);
        });
    };
    function _cancelAllSleeps() {
        _pendingSleeps.forEach(entry => {
            clearTimeout(entry.timer);
            try { entry.resolve(); } catch (e) {}
        });
        _pendingSleeps.clear();
    }
    function _clearSleepVisualEffects() {
        if (typeof document.querySelectorAll === 'function') {
            document.querySelectorAll('.day-col.sleep-active').forEach(el => el.classList.remove('sleep-active'));
        }
        const weatherCard = document.getElementById('widgetWeatherCard');
        if (weatherCard) {
            weatherCard.classList.remove('hh-weather-card-react', 'hh-weather-sun-glow', 'hh-weather-frost', 'hh-weather-rain-tint');
        }
    }

    function rafTween(dur, fn, h) {
        return new Promise(resolve => {
            let t0 = performance.now();
            let pauseStart = 0;
            function step(t) {
                if (h && h.cancelled) { resolve(); return; }
                if (h && h.bumpPause && h.bumpPromise) {
                    if (!pauseStart) pauseStart = performance.now();
                    h.bumpPromise.then(() => {
                        if (h.cancelled) { resolve(); return; }
                        t0 += performance.now() - pauseStart;
                        pauseStart = 0;
                        requestAnimationFrame(step);
                    });
                    return;
                }
                const p = Math.min(1, Math.max(0, (t - t0) / dur));
                fn(p);
                if (p < 1) requestAnimationFrame(step);
                else resolve();
            }
            requestAnimationFrame(step);
        });
    }

    function ensureStage() {
        if (stage) return stage;
        stage = document.createElement('div');
        stage.id = 'sleep-stage';
        stage.className = 'sleep-stage';

        sparksContainer = document.createElement('div');
        sparksContainer.className = 'sleep-sparks';
        stage.appendChild(sparksContainer);

        document.body.appendChild(stage);
        return stage;
    }

    function markGlowCacheDirty() {
        glowCacheDirty = true;
    }

    function ensureGlowCanvas() {
        if (glowCanvas && headerGlowCanvas && modalGlowCanvas) return glowCanvas;
        if (!stage) return null;
        // Монтируем канвасы прямо в document.body (вне .sleep-stage),
        // чтобы подсветка карточек и шапки оставалась под затемнением,
        // а отдельный слой modalGlowCanvas (z-index: 2020) подсвечивал грани открытого переднего окна.
        if (!glowCanvas) {
            const c = document.createElement('canvas');
            c.className = 'hh-firefly-glow-canvas';
            glowCtx = typeof c.getContext === 'function' ? c.getContext('2d') : null;
            document.body.appendChild(c);
            glowCanvas = c;
        }
        if (!headerGlowCanvas) {
            const hc = document.createElement('canvas');
            hc.className = 'hh-firefly-glow-canvas-header';
            headerGlowCtx = typeof hc.getContext === 'function' ? hc.getContext('2d') : null;
            document.body.appendChild(hc);
            headerGlowCanvas = hc;
        }
        if (!modalGlowCanvas) {
            const mc = document.createElement('canvas');
            mc.className = 'hh-firefly-glow-canvas-modal';
            modalGlowCtx = typeof mc.getContext === 'function' ? mc.getContext('2d') : null;
            document.body.appendChild(mc);
            modalGlowCanvas = mc;
        }
        glowCanvasW = 0;
        glowCanvasH = 0;
        if (typeof window.addEventListener === 'function') {
            window.addEventListener('resize', markGlowCacheDirty, { passive: true });
            window.addEventListener('scroll', markGlowCacheDirty, { passive: true });
        }
        return glowCanvas;
    }

    function destroyStage() {
        if (typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', markGlowCacheDirty);
            window.removeEventListener('scroll', markGlowCacheDirty);
        }
        if (glowCanvas && glowCanvas.parentElement) glowCanvas.parentElement.removeChild(glowCanvas);
        if (headerGlowCanvas && headerGlowCanvas.parentElement) headerGlowCanvas.parentElement.removeChild(headerGlowCanvas);
        if (modalGlowCanvas && modalGlowCanvas.parentElement) modalGlowCanvas.parentElement.removeChild(modalGlowCanvas);
        glowCanvas = null;
        glowCtx = null;
        headerGlowCanvas = null;
        headerGlowCtx = null;
        modalGlowCanvas = null;
        modalGlowCtx = null;
        glowHeaderRect = null;
        glowRects = [];
        glowRectsAt = 0;
        glowCacheDirty = true;
        glowCanvasW = 0;
        glowCanvasH = 0;
        lastGlowRenderAt = 0;
        lastGlowSig = '';
        lastGlowBlocked = false;
        if (stage && stage.parentElement) stage.parentElement.removeChild(stage);
        stage = null;
        sparksContainer = null;
    }

    function spawnHedgehog(cfg, startX, startY) {
        const el = document.createElement('div');
        el.className = 'hh hh-sleep';
        el.style.width = cfg.size + 'px';
        el.style.height = Math.round(cfg.size * 0.82) + 'px';

        const inner = document.createElement('div');
        inner.className = 'hh-inner';

        const body = document.createElement('div');
        body.className = 'hh-body';

        const pal = PALETTES[cfg.palette];
        body.innerHTML = `
            <div class="hh-normal-wrap">${hedgehogNormalSVG(pal, PROPS[cfg.prop])}</div>
            <div class="hh-ball-wrap" aria-hidden="true">${hedgehogBallSVG(pal)}</div>
        `;

        inner.appendChild(body);
        el.appendChild(inner);
        stage.appendChild(el);

        const h = {
            el, inner, body, cfg,
            x: startX,
            y: startY,
            cancelled: false,
            heldWidget: null,
            isRolling: false,
            inConga: false,
            peeking: false,
            bumpPause: false,
            bumpCooldownUntil: 0,
            bumpSeq: 0,
            bumpResolve: null,
            bumpPromise: null,
            fireflyEl: null,
            firefly: null,
            umbrellaEl: null,
            pillowEl: null,
            lastGlowAt: 0
        };
        if (isDarkOrNightMode()) attachFirefly(h);
        setPos(h, h.x, h.y);
        return h;
    }

    function setPos(h, x, y) {
        h.x = x;
        h.y = y;
        h.el.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }

    function isDarkOrNightMode() {
        const theme = (document.documentElement.getAttribute('data-theme') || '').toLowerCase();
        return theme === 'dark' || theme === 'oled' || theme === 'oled-warm' || theme === 'oled-matrix' || theme === 'oled-rose'
            || (typeof theme === 'string' && theme.endsWith('-dark'));
    }

    function attachFirefly(h) {
        if (!h || h.fireflyEl) return;
        const ff = document.createElement('div');
        ff.className = 'hh-firefly';
        const dur = (1.5 + Math.random() * 0.85).toFixed(2) + 's';
        const delay = (-Math.random() * 1.8).toFixed(2) + 's';
        ff.innerHTML = `<span class="hh-firefly-halo" style="animation-duration:${dur};animation-delay:${delay}"></span>`
            + `<span class="hh-firefly-wing w-l"></span>`
            + `<span class="hh-firefly-wing w-r"></span>`
            + `<span class="hh-firefly-core" style="animation-duration:${dur};animation-delay:${delay}"></span>`;
        const initX = h.cfg.size * 0.95;
        const initY = h.cfg.size * 0.22;
        ff.style.transform = `translate3d(${initX.toFixed(1)}px, ${initY.toFixed(1)}px, 0)`;
        h.el.appendChild(ff);
        h.fireflyEl = ff;
        h.firefly = {
            x: initX,
            y: initY,
            phase: Math.random() * Math.PI * 2,
            freqX: 1.55 + Math.random() * 0.75,
            freqY: 2.35 + Math.random() * 0.85,
            rx: 17 + Math.random() * 9,
            ry: 12 + Math.random() * 6,
            lastDustAt: 0,
            wasPeeking: false
        };
        startFireflyLoop();
    }

    function detachFirefly(h) {
        if (!h || !h.fireflyEl) return;
        if (h.fireflyEl.parentElement) h.fireflyEl.parentElement.removeChild(h.fireflyEl);
        h.fireflyEl = null;
        h.firefly = null;
    }

    function spawnFireflyDust(docX, docY) {
        if (!sparksContainer || sparksContainer.children.length > 48) return;
        const d = document.createElement('div');
        d.className = 'hh-firefly-dust';
        d.style.left = docX.toFixed(1) + 'px';
        d.style.top = docY.toFixed(1) + 'px';
        d.style.setProperty('--dx', ((Math.random() - 0.5) * 16).toFixed(1) + 'px');
        d.style.setProperty('--dy', (6 + Math.random() * 12).toFixed(1) + 'px');
        sparksContainer.appendChild(d);
        setTimeout(() => { if (d.parentElement) d.parentElement.removeChild(d); }, 650);
    }

    function stepFireflies(ts) {
        fireflyRafId = null;
        if (!running) { lastFireflyTs = 0; return; }

        const dt = lastFireflyTs ? Math.min(0.05, Math.max(0.008, (ts - lastFireflyTs) / 1000)) : 0.016;
        lastFireflyTs = ts;
        const t = ts / 1000;
        let anyActive = false;
        const activeLights = [];

        for (const h of hhs) {
            if (!h.fireflyEl || !h.firefly || h.cancelled) continue;
            anyActive = true;

            const f = h.firefly;
            if (h.peeking) {
                if (!f.wasPeeking) {
                    h.fireflyEl.style.opacity = '0';
                    f.wasPeeking = true;
                }
                continue;
            }
            if (f.wasPeeking) {
                h.fireflyEl.style.opacity = '';
                f.wasPeeking = false;
            }
            const s = h.cfg.size;
            const dir = h.inner.classList.contains('flip') ? -1 : 1;
            const isCalm = h.el.classList.contains('curled-sleeping') || h.el.classList.contains('resting');

            const anchorX = isCalm
                ? s * (0.5 + 0.2 * dir)
                : s * (dir > 0 ? 1.02 : -0.02);
            const anchorY = isCalm ? s * 0.08 : s * 0.2;

            // Восьмёрка Лиссажу: светлячок летает петлями, а при развороте/прыжке
            // ёжика плавно перелетает по дуге за счёт пружинного сглаживания.
            const orbitX = Math.sin(t * f.freqX + f.phase) * f.rx;
            const orbitY = Math.sin(t * f.freqY + f.phase * 1.3) * (isCalm ? f.ry * 0.75 : f.ry)
                + Math.cos(t * 0.9 + f.phase) * 4;

            const tx = anchorX + orbitX;
            const ty = anchorY + orbitY;
            const lerp = 1 - Math.exp(-dt * (isCalm ? 3.8 : 5.4));
            const dx = (tx - f.x) * lerp;
            const dy = (ty - f.y) * lerp;
            f.x += dx;
            f.y += dy;

            const tilt = Math.max(-24, Math.min(24, (dx / Math.max(dt, 0.01)) * 0.12));
            h.fireflyEl.style.transform = `translate3d(${f.x.toFixed(1)}px, ${f.y.toFixed(1)}px, 0) rotate(${tilt.toFixed(1)}deg)`;

            activeLights.push({ fx: h.x + f.x, fy: h.y + f.y });

            if (ts - f.lastDustAt > (isCalm ? 480 : 300)) {
                f.lastDustAt = ts;
                spawnFireflyDust(h.x + f.x, h.y + f.y);
            }
        }

        renderFireflyBorderGlow(activeLights, ts);

        if (anyActive && running) {
            fireflyRafId = requestAnimationFrame(stepFireflies);
        } else {
            lastFireflyTs = 0;
        }
    }

    function startFireflyLoop() {
        if (fireflyRafId !== null || typeof requestAnimationFrame !== 'function') return;
        lastFireflyTs = 0;
        fireflyRafId = requestAnimationFrame(stepFireflies);
    }

    function stopFireflyLoop() {
        if (fireflyRafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(fireflyRafId);
        }
        fireflyRafId = null;
        lastFireflyTs = 0;
        clearAllFireflyGlows();
    }

    function rebuildGlowRects(ts) {
        glowCacheDirty = false;
        glowRectsAt = ts || Date.now();
        glowRects = [];
        glowHeaderRect = _readHeaderRect();
        if (typeof document.querySelectorAll !== 'function') return;

        const nodes = document.querySelectorAll(
            '.schedule-item, .widget-card, .day-col, ' +
            '.friend-wrapper, .teacher-wrapper, .room-wrapper, ' +
            '.friend-col, .teacher-col, .room-col, ' +
            '.teacher-pair-card, #friendsControlsPanel, #teachersControlsPanel, #roomControlsPanel'
        );
        const sx = window.scrollX || 0;
        const sy = window.scrollY || 0;
        for (let i = 0; i < nodes.length; i++) {
            const el = nodes[i];
            if (!el || (el.classList && el.classList.contains('pair-row-spacer'))) continue;
            if (el.offsetParent === null) continue;
            if (typeof el.getBoundingClientRect !== 'function') continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            let rad = 10;
            if (el.classList && (el.classList.contains('schedule-item') || el.classList.contains('teacher-pair-card'))) {
                rad = 6;
            } else if (el.classList && (el.classList.contains('friend-col') || el.classList.contains('teacher-col') || el.classList.contains('room-col'))) {
                rad = 8;
            } else if (el.classList && (
                el.classList.contains('day-col') || el.classList.contains('widget-card') ||
                el.classList.contains('friend-wrapper') || el.classList.contains('teacher-wrapper') ||
                el.classList.contains('room-wrapper')
            )) {
                rad = 12;
            }
            glowRects.push({
                l: r.left + sx,
                t: r.top + sy,
                r: r.right + sx,
                b: r.bottom + sy,
                w: r.width,
                h: r.height,
                rad
            });
        }
    }

    function _readHeaderRect() {
        const headerEl = typeof document.querySelector === 'function'
            ? document.querySelector('.controls-header')
            : null;
        if (!headerEl || headerEl.offsetParent === null || typeof headerEl.getBoundingClientRect !== 'function') {
            return null;
        }
        const hr = headerEl.getBoundingClientRect();
        if (hr.width <= 0 || hr.height <= 0) return null;
        let rad = 8;
        try {
            const br = parseFloat(window.getComputedStyle(headerEl).borderRadius);
            if (!isNaN(br) && br >= 0) rad = br;
        } catch (e) {}
        return { l: hr.left, t: hr.top, r: hr.right, b: hr.bottom, w: hr.width, h: hr.height, rad };
    }

    function _readTopModalRect() {
        if (typeof document.querySelectorAll !== 'function') return null;
        const modals = document.querySelectorAll('.modal.show');
        if (!modals || !modals.length) return null;
        let topEl = null;
        let topZ = -1;
        for (let i = 0; i < modals.length; i++) {
            const m = modals[i];
            if (!m || m.offsetParent === null) continue;
            let z = 0;
            try {
                const parsed = parseInt(window.getComputedStyle(m).zIndex, 10);
                if (!isNaN(parsed)) z = parsed;
            } catch (e) {}
            if (!topEl || z >= topZ) {
                topEl = m;
                topZ = z;
            }
        }
        if (!topEl) return null;
        const content = topEl.querySelector('.modal-content') || topEl.querySelector('.modal-dialog') || topEl;
        if (!content || typeof content.getBoundingClientRect !== 'function') return null;
        const mr = content.getBoundingClientRect();
        if (mr.width <= 0 || mr.height <= 0) return null;
        let rad = 12;
        try {
            const br = parseFloat(window.getComputedStyle(content).borderRadius);
            if (!isNaN(br) && br >= 0) rad = br;
        } catch (e) {}
        return { l: mr.left, t: mr.top, r: mr.right, b: mr.bottom, w: mr.width, h: mr.height, rad };
    }

    function renderFireflyBorderGlow(lights, ts) {
        const lockBlocked = typeof document.querySelector === 'function'
            && !!document.querySelector('#appLockOverlay');
        if (!lights.length || lockBlocked) {
            if (!lastGlowBlocked) {
                clearAllFireflyGlows();
                lastGlowBlocked = true;
                lastGlowSig = '';
            }
            return;
        }
        const nowTs = ts || (typeof performance !== 'undefined' ? performance.now() : Date.now());
        if (!glowCacheDirty && !lastGlowBlocked && (nowTs - lastGlowRenderAt) < GLOW_MIN_FRAME_MS) {
            return;
        }
        const canvas = ensureGlowCanvas();
        if (!canvas || !glowCtx) return;

        const vw = window.innerWidth || 0;
        const vh = window.innerHeight || 0;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const sx = window.scrollX || 0;
        const sy = window.scrollY || 0;
        const modalRect = _readTopModalRect();

        // Квантуем координаты с шагом 0.5px: если светлячки не сдвинулись и
        // геометрия/прокрутка не менялись, пропускаем перерисовку canvas.
        let sig = `${vw}|${vh}|${dpr}|${Math.round(sx)}|${Math.round(sy)}`;
        if (modalRect) {
            sig += `|M${Math.round(modalRect.l)},${Math.round(modalRect.t)},${Math.round(modalRect.w)},${Math.round(modalRect.h)}`;
        }
        for (let i = 0; i < lights.length; i++) {
            sig += `|${Math.round(lights[i].fx * 2)},${Math.round(lights[i].fy * 2)}`;
        }
        const cacheExpired = glowCacheDirty || (nowTs - glowRectsAt) > GLOW_CACHE_TTL_MS;
        if (!cacheExpired && !lastGlowBlocked && sig === lastGlowSig) {
            lastGlowRenderAt = nowTs;
            return;
        }
        lastGlowBlocked = false;
        lastGlowRenderAt = nowTs;
        lastGlowSig = sig;

        if (vw !== glowCanvasW || vh !== glowCanvasH || dpr !== glowCanvasDpr) {
            glowCanvasW = vw;
            glowCanvasH = vh;
            glowCanvasDpr = dpr;
            canvas.width = Math.max(1, Math.round(vw * dpr));
            canvas.height = Math.max(1, Math.round(vh * dpr));
            canvas.style.width = vw + 'px';
            canvas.style.height = vh + 'px';
            if (headerGlowCanvas) {
                headerGlowCanvas.width = canvas.width;
                headerGlowCanvas.height = canvas.height;
                headerGlowCanvas.style.width = vw + 'px';
                headerGlowCanvas.style.height = vh + 'px';
            }
            if (modalGlowCanvas) {
                modalGlowCanvas.width = canvas.width;
                modalGlowCanvas.height = canvas.height;
                modalGlowCanvas.style.width = vw + 'px';
                modalGlowCanvas.style.height = vh + 'px';
            }
            glowCacheDirty = true;
        }

        if (glowCacheDirty || (nowTs - glowRectsAt) > GLOW_CACHE_TTL_MS) {
            rebuildGlowRects(nowTs);
        }

        const ctx = glowCtx;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, vw, vh);

        const hctx = headerGlowCtx;
        if (hctx) {
            hctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            hctx.clearRect(0, 0, vw, vh);
        }

        const mctx = modalGlowCtx;
        if (mctx) {
            mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            mctx.clearRect(0, 0, vw, vh);
        }

        const R = FIREFLY_GLOW_RADIUS;
        ctx.lineWidth = 2.2;

        // Вырезаем область верхней панели из нижнего слоя, чтобы свечение
        // карточек под sticky-шапкой не просвечивало сквозь неё.
        const hdr = glowHeaderRect;
        let clipped = false;
        if (hdr && typeof ctx.save === 'function' && typeof ctx.clip === 'function') {
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, vw, vh);
            if (typeof ctx.roundRect === 'function') {
                ctx.roundRect(hdr.l, hdr.t, hdr.w, hdr.h, hdr.rad);
            } else {
                ctx.rect(hdr.l, hdr.t, hdr.w, hdr.h);
            }
            ctx.clip('evenodd');
            clipped = true;
        }

        if (glowRects.length) {
            for (let i = 0; i < lights.length; i++) {
                const { fx, fy } = lights[i];
                const vx = fx - sx;
                const vy = fy - sy;
                if (vx + R < 0 || vy + R < 0 || vx - R > vw || vy - R > vh) continue;

                let grad = null;
                for (let j = 0; j < glowRects.length; j++) {
                    const rc = glowRects[j];
                    if (fx + R < rc.l || fx - R > rc.r || fy + R < rc.t || fy - R > rc.b) continue;
                    const rl = rc.l - sx;
                    const rt = rc.t - sy;
                    if (rl + rc.w < 0 || rt + rc.h < 0 || rl > vw || rt > vh) continue;

                    if (!grad) {
                        grad = ctx.createRadialGradient(vx, vy, 0, vx, vy, R);
                        grad.addColorStop(0, 'rgba(254, 240, 138, 0.95)');
                        grad.addColorStop(0.45, 'rgba(253, 224, 71, 0.56)');
                        grad.addColorStop(0.76, 'rgba(250, 204, 21, 0)');
                        grad.addColorStop(1, 'rgba(250, 204, 21, 0)');
                        ctx.strokeStyle = grad;
                    }

                    ctx.beginPath();
                    if (typeof ctx.roundRect === 'function') {
                        ctx.roundRect(rl, rt, rc.w, rc.h, rc.rad);
                    } else {
                        ctx.rect(rl, rt, rc.w, rc.h);
                    }
                    ctx.stroke();
                }
            }
        }
        if (clipped) ctx.restore();

        // Отдельно подсвечиваем окантовку верхней панели.
        if (hctx && hdr) {
            hctx.lineWidth = 2.4;
            for (let i = 0; i < lights.length; i++) {
                const { fx, fy } = lights[i];
                const vx = fx - sx;
                const vy = fy - sy;
                if (vx + R < hdr.l || vx - R > hdr.r || vy + R < hdr.t || vy - R > hdr.b) continue;
                const hgrad = hctx.createRadialGradient(vx, vy, 0, vx, vy, R);
                hgrad.addColorStop(0, 'rgba(254, 240, 138, 0.96)');
                hgrad.addColorStop(0.45, 'rgba(253, 224, 71, 0.58)');
                hgrad.addColorStop(0.76, 'rgba(250, 204, 21, 0)');
                hgrad.addColorStop(1, 'rgba(250, 204, 21, 0)');
                hctx.strokeStyle = hgrad;
                hctx.beginPath();
                if (typeof hctx.roundRect === 'function') {
                    hctx.roundRect(hdr.l, hdr.t, hdr.w, hdr.h, hdr.rad);
                } else {
                    hctx.rect(hdr.l, hdr.t, hdr.w, hdr.h);
                }
                hctx.stroke();
            }
        }

        // Подсвечиваем грани открытого переднего окна (поверх затемнения backdrop).
        if (mctx && modalRect) {
            mctx.lineWidth = 2.4;
            for (let i = 0; i < lights.length; i++) {
                const { fx, fy } = lights[i];
                const vx = fx - sx;
                const vy = fy - sy;
                if (vx + R < modalRect.l || vx - R > modalRect.r || vy + R < modalRect.t || vy - R > modalRect.b) continue;
                const mgrad = mctx.createRadialGradient(vx, vy, 0, vx, vy, R);
                mgrad.addColorStop(0, 'rgba(254, 240, 138, 0.96)');
                mgrad.addColorStop(0.45, 'rgba(253, 224, 71, 0.58)');
                mgrad.addColorStop(0.76, 'rgba(250, 204, 21, 0)');
                mgrad.addColorStop(1, 'rgba(250, 204, 21, 0)');
                mctx.strokeStyle = mgrad;
                mctx.beginPath();
                if (typeof mctx.roundRect === 'function') {
                    mctx.roundRect(modalRect.l, modalRect.t, modalRect.w, modalRect.h, modalRect.rad);
                } else {
                    mctx.rect(modalRect.l, modalRect.t, modalRect.w, modalRect.h);
                }
                mctx.stroke();
            }
        }
    }

    function clearAllFireflyGlows() {
        if (glowCtx && glowCanvasW > 0 && glowCanvasH > 0) {
            glowCtx.setTransform(1, 0, 0, 1, 0, 0);
            glowCtx.clearRect(0, 0, glowCanvas.width, glowCanvas.height);
        }
        if (headerGlowCtx && glowCanvasW > 0 && glowCanvasH > 0 && headerGlowCanvas) {
            headerGlowCtx.setTransform(1, 0, 0, 1, 0, 0);
            headerGlowCtx.clearRect(0, 0, headerGlowCanvas.width, headerGlowCanvas.height);
        }
        if (modalGlowCtx && glowCanvasW > 0 && glowCanvasH > 0 && modalGlowCanvas) {
            modalGlowCtx.setTransform(1, 0, 0, 1, 0, 0);
            modalGlowCtx.clearRect(0, 0, modalGlowCanvas.width, modalGlowCanvas.height);
        }
    }

    function attachUmbrella(h) {
        if (!h || h.umbrellaEl) return;
        const u = document.createElement('div');
        u.className = 'hh-umbrella';
        u.innerHTML = UMBRELLA_SVG;
        h.inner.appendChild(u);
        h.umbrellaEl = u;
    }

    function detachUmbrella(h) {
        if (!h || !h.umbrellaEl) return;
        if (h.umbrellaEl.parentElement) h.umbrellaEl.parentElement.removeChild(h.umbrellaEl);
        h.umbrellaEl = null;
    }

    function attachPillow(h) {
        if (!h || h.pillowEl) return;
        const p = document.createElement('div');
        p.className = 'hh-pillow';
        p.innerHTML = PILLOW_SVG;
        h.inner.appendChild(p);
        h.pillowEl = p;
    }

    function detachPillow(h) {
        if (!h || !h.pillowEl) return;
        if (h.pillowEl.parentElement) h.pillowEl.parentElement.removeChild(h.pillowEl);
        h.pillowEl = null;
    }

    function faceDir(h, dir) {
        h.inner.classList.toggle('flip', dir < 0);
    }

    function setResting(h, resting) {
        h.el.classList.toggle('resting', !!resting);
    }

    // Координаты рта ёжика в пикселях документа с учётом flip.
    function _mouthPos(h) {
        const flipped = h.inner.classList.contains('flip');
        const mx = flipped ? (1 - MOUTH_X_RATIO) : MOUTH_X_RATIO;
        const my = MOUTH_Y_RATIO;
        return {
            x: h.x + mx * h.cfg.size,
            y: h.y + my * h.cfg.size * 0.82
        };
    }

    // ============================================================
    //  КОЛЛИЗИИ
    // ============================================================

    function spawnBumpSpark(docX, docY) {
        if (!sparksContainer) return;
        const s = document.createElement('div');
        s.className = 'sleep-spark';
        s.textContent = '✦';
        s.style.left = docX.toFixed(1) + 'px';
        s.style.top = docY.toFixed(1) + 'px';
        s.style.setProperty('--dx', ((Math.random() - 0.5) * 26).toFixed(1) + 'px');
        s.style.setProperty('--dy', (-16 - Math.random() * 14).toFixed(1) + 'px');
        sparksContainer.appendChild(s);
        setTimeout(() => { if (s.parentElement) s.parentElement.removeChild(s); }, 700);
    }

    function clearBumpState(h) {
        if (!h) return;
        h.bumpPause = false;
        h.el.classList.remove('bumping', 'catching-breath');
        if (h.bumpResolve) {
            const res = h.bumpResolve;
            h.bumpResolve = null;
            h.bumpPromise = null;
            res();
        }
    }

    function isEligibleForBump(h) {
        if (!h || h.cancelled || h.inConga || h.peeking || h.bumpPause || h.heldWidget) return false;
        if (Date.now() < (h.bumpCooldownUntil || 0)) return false;
        const cl = h.el.classList;
        return !cl.contains('curled-sleeping')
            && !cl.contains('hanging')
            && !cl.contains('rolling')
            && !cl.contains('rolling-down')
            && !cl.contains('calendar-jumping')
            && !cl.contains('gnawing');
    }

    async function handleBumpPair(h1, h2) {
        const now = Date.now();
        [h1, h2].forEach(h => {
            h.bumpPause = true;
            h.bumpCooldownUntil = now + 7500;
            h.bumpSeq = (h.bumpSeq || 0) + 1;
            h.bumpPromise = new Promise(resolve => { h.bumpResolve = resolve; });
        });

        try {
            const dx = h2.x - h1.x;
            const dy = h2.y - h1.y;
            const angle = (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) ? 0 : Math.atan2(dy, dx);

            faceDir(h1, dx >= 0 ? 1 : -1);
            faceDir(h2, dx >= 0 ? -1 : 1);
            setResting(h1, true);
            setResting(h2, true);
            h1.el.classList.add('bumping');
            h2.el.classList.add('bumping');

            const midX = (h1.x + h1.cfg.size / 2 + h2.x + h2.cfg.size / 2) / 2;
            const midY = (h1.y + h2.y) / 2 + 24;
            spawnBumpSpark(midX, midY);

            const x1Start = h1.x, y1Start = h1.y;
            const x2Start = h2.x, y2Start = h2.y;
            const recoil = 30;
            const margin = 24;
            const clampX = (x, sz) => Math.max(margin, Math.min(document.body.scrollWidth - sz - margin, x));
            const clampY = (y, sz) => Math.max(margin, Math.min(document.body.scrollHeight - sz - margin, y));
            const x1End = clampX(x1Start - Math.cos(angle) * recoil, h1.cfg.size);
            const y1End = clampY(y1Start - Math.sin(angle) * recoil, h1.cfg.size);
            const x2End = clampX(x2Start + Math.cos(angle) * recoil, h2.cfg.size);
            const y2End = clampY(y2Start + Math.sin(angle) * recoil, h2.cfg.size);

            await rafTween(260, p => {
                if (!running) return;
                const ease = 1 - Math.pow(1 - p, 2);
                setPos(h1, x1Start + (x1End - x1Start) * ease, y1Start + (y1End - y1Start) * ease);
                setPos(h2, x2Start + (x2End - x2Start) * ease, y2Start + (y2End - y2Start) * ease);
            }, null);

            if (!running || h1.cancelled || h2.cancelled) return;

            h1.el.classList.remove('bumping');
            h2.el.classList.remove('bumping');
            h1.el.classList.add('sitting', 'catching-breath');
            h2.el.classList.add('sitting', 'catching-breath');

            await sleep(1450);
        } finally {
            const doneAt = Date.now() + 5500;
            [h1, h2].forEach(h => {
                h.bumpCooldownUntil = doneAt;
                h.el.classList.remove('bumping', 'sitting', 'catching-breath');
                setResting(h, false);
                clearBumpState(h);
            });
        }
    }

    function startCollisionLoop() {
        if (collisionTimer) clearInterval(collisionTimer);
        collisionTimer = setInterval(() => {
            if (!running) return;
            const now = Date.now();
            for (let i = 0; i < hhs.length; i++) {
                for (let j = i + 1; j < hhs.length; j++) {
                    const h1 = hhs[i], h2 = hhs[j];
                    if (h1.cancelled || h2.cancelled) continue;
                    if ((h1.inConga && h2.inConga) || h1.peeking || h2.peeking) continue;
                    if (h1.bumpPause || h2.bumpPause) continue;

                    const dx = h2.x - h1.x;
                    const dy = h2.y - h1.y;
                    const dist = Math.hypot(dx, dy);
                    const bumpDist = (h1.cfg.size + h2.cfg.size) * 0.34;
                    const minDist = (h1.cfg.size + h2.cfg.size) * 0.14;

                    if (dist < bumpDist &&
                        now >= (h1.bumpCooldownUntil || 0) &&
                        now >= (h2.bumpCooldownUntil || 0) &&
                        isEligibleForBump(h1) &&
                        isEligibleForBump(h2) &&
                        (!h1.el.classList.contains('resting') || !h2.el.classList.contains('resting'))) {
                        handleBumpPair(h1, h2);
                        continue;
                    }

                    if (dist > 0.1 && dist < minDist) {
                        const push = (minDist - dist) / 2;
                        const angle = Math.atan2(dy, dx);

                        h1.x -= Math.cos(angle) * push;
                        h1.y -= Math.sin(angle) * push;
                        h2.x += Math.cos(angle) * push;
                        h2.y += Math.sin(angle) * push;

                        h1.el.style.transform = `translate3d(${h1.x}px, ${h1.y}px, 0)`;
                        h2.el.style.transform = `translate3d(${h2.x}px, ${h2.y}px, 0)`;
                    }
                }
            }
        }, 50);
    }

    function getSafeTarget(h, tx, ty, opts) {
        let safeX = tx;
        let safeY = ty;
        const minDist = h.cfg.size * 0.3;
        const ignoreConga = !!(opts && opts.ignoreCongaPeers);

        for (const other of hhs) {
            if (other === h || other.cancelled || other.peeking) continue;
            if (ignoreConga && other.inConga) continue;
            const dist = Math.hypot(other.x - safeX, other.y - safeY);
            if (dist < minDist) {
                const angle = Math.atan2(safeY - other.y, safeX - other.x);
                safeX = other.x + Math.cos(angle) * minDist;
                safeY = other.y + Math.sin(angle) * minDist;
            }
        }

        const margin = 30;
        safeX = Math.max(margin, Math.min(document.body.scrollWidth - h.cfg.size - margin, safeX));
        safeY = Math.max(margin, Math.min(document.body.scrollHeight - h.cfg.size - margin, safeY));

        return { x: safeX, y: safeY };
    }

    // ============================================================
    //  ВИДЖЕТЫ
    // ============================================================

    const GNAWABLE_WIDGETS = [
        'widgetGlobalCard',
        'widgetLabsCard',
        'widgetNotesCard1',
        'widgetNotesCard2',
        'widgetNotesCard3',
        'widgetPacingCard'
    ];

    function findGnawableWidget(includeBusy = false) {
        for (const id of GNAWABLE_WIDGETS) {
            const el = document.getElementById(id);
            if (!el || el.style.display === 'none') continue;
            if (!includeBusy && busyWidgets.has(id)) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0 && r.top < window.innerHeight && r.bottom > 0) {
                return el;
            }
        }
        return null;
    }

    function findCanvas() {
        const canvases = Array.from(document.querySelectorAll('.widget-canvas-wrap canvas'));
        for (const c of canvases) {
            if (c.offsetParent === null || busyWidgets.has(c.id)) continue;
            const parentCard = c.closest('.widget-card');
            if (parentCard && busyWidgets.has(parentCard.id)) continue;
            const r = c.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return c;
        }
        return null;
    }

    function findFriendsButton() {
        return Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('onclick') === 'rotateFriendsRight()');
    }

    function findTeachersButton() {
        return Array.from(document.querySelectorAll('button')).find(b => b.getAttribute('onclick') === 'rotateTeachersRight()');
    }

    function grabWidget(w) {
        w.style.transition = 'none';
        w.classList.add('is-gnawed');
    }

    function releaseWidget(w) {
        if (!w) return;
        w.style.transition = 'transform .45s cubic-bezier(.2,.9,.3,1), opacity .45s, box-shadow .45s';
        w.style.transform = '';
        w.style.opacity = '';
        w.style.boxShadow = '';
        w.classList.remove('is-gnawed');
    }

    function gnawWidget(w, durMs, h) {
        w.style.transition = 'none';
        return rafTween(durMs, p => {
            const ramp = Math.min(1, p * 5) * Math.min(1, (1 - p) * 5);
            const wv = Math.sin(p * durMs / 1000 * Math.PI * 2 * 3.4);
            const pull = 8 + 6 * Math.abs(wv);
            w.style.transform = `translateX(${-pull * ramp + wv * 3 * ramp}px) rotate(${wv * 2 * ramp}deg)`;
            w.style.opacity = String(1 - 0.5 * ramp);
            if (Math.random() < 0.15) spawnSparkNear(w);
        }, h);
    }

    // ============================================================
    //  ИСКРЫ
    // ============================================================

    function spawnSparkNear(w) {
        if (!sparksContainer) return;
        const r = w.getBoundingClientRect();
        const s = document.createElement('div');
        s.className = 'sleep-spark';
        s.textContent = Math.random() < 0.5 ? '✦' : '✧';
        s.style.left = (r.left + window.scrollX + 10 + Math.random() * 20) + 'px';
        s.style.top = (r.top + window.scrollY + 10 + Math.random() * 16) + 'px';
        s.style.setProperty('--dx', (Math.random() * 30 - 15) + 'px');
        s.style.setProperty('--dy', (-20 - Math.random() * 15) + 'px');
        sparksContainer.appendChild(s);
        setTimeout(() => { if (s.parentElement) s.parentElement.removeChild(s); }, 700);
    }

    // ============================================================
    //  ДВИЖЕНИЕ
    // ============================================================

    function calcDuration(dist) {
        return Math.max(600, dist / 0.15 + 200);
    }

    async function moveTo(h, tx, ty, dur, opts) {
        const target = getSafeTarget(h, tx, ty, opts);
        let segStartX = h.x;
        let segStartY = h.y;
        let segStartP = 0;
        let lastBumpSeq = h.bumpSeq || 0;

        const dx = target.x - segStartX;
        const dy = target.y - segStartY;
        const rollDown = !(opts && opts.noBallRoll)
            && !h.heldWidget && !h.inConga && !h.peeking
            && dy > 55 && dy > Math.abs(dx) * 0.4
            && Math.random() < 0.1;

        faceDir(h, dx < 0 ? -1 : 1);
        setResting(h, false);
        if (rollDown) h.el.classList.add('rolling-down');

        try {
            await rafTween(rollDown ? Math.max(520, dur * 0.85) : dur, p => {
                if ((h.bumpSeq || 0) !== lastBumpSeq) {
                    lastBumpSeq = h.bumpSeq;
                    segStartX = h.x;
                    segStartY = h.y;
                    segStartP = Math.min(p, 0.95);
                    faceDir(h, target.x < segStartX ? -1 : 1);
                    setResting(h, false);
                }
                const span = 1 - segStartP;
                const localP = span > 0.001 ? Math.max(0, Math.min(1, (p - segStartP) / span)) : 1;
                setPos(h, segStartX + (target.x - segStartX) * localP, segStartY + (target.y - segStartY) * localP);
            }, h);
        } finally {
            if (rollDown) h.el.classList.remove('rolling-down');
        }
    }

    async function hopTo(h, tx, ty, dur, height) {
        const target = getSafeTarget(h, tx, ty);
        const x0 = h.x, y0 = h.y;
        faceDir(h, target.x < x0 ? -1 : 1);
        setResting(h, true);
        await rafTween(dur, p => {
            setPos(h, x0 + (target.x - x0) * p, y0 + (target.y - y0) * p - Math.sin(p * Math.PI) * height);
        }, h);
    }

    // ============================================================
    //  ВОССТАНОВЛЕНИЕ СОСТОЯНИЙ
    // ============================================================

    function restoreActivePoems() {
        activePoems.forEach((html, ta) => {
            if (!ta) return;
            ta.innerHTML = html;
            if (typeof onNotesWidgetInput === 'function') onNotesWidgetInput(ta);
        });
        activePoems.clear();
    }

    function restoreGlobalState() {
        if (originalValues.groupSelect !== null) {
            const displayEl = document.getElementById('groupDisplay');
            if (displayEl) {
                displayEl.textContent = originalValues.groupSelect;
                if (!originalValues.groupSelect || originalValues.groupSelect === 'Группа не выбрана') {
                    displayEl.classList.add('group-display-empty');
                } else {
                    displayEl.classList.remove('group-display-empty');
                }
            }
            originalValues.groupSelect = null;
        }
        if (originalValues.notesWidgetText !== null) {
            for (let i = 1; i <= 10; i++) {
                const ed = document.getElementById(`notesWidgetText${i}`);
                if (ed && ed.innerHTML !== originalValues.notesWidgetText[i - 1]) {
                    ed.innerHTML = originalValues.notesWidgetText[i - 1];
                    if (typeof onNotesWidgetInput === 'function') onNotesWidgetInput(ed);
                }
            }
            originalValues.notesWidgetText = null;
        }
        if (originalValues.friendState !== null && typeof friendsList !== 'undefined') {
            friendsList.length = 0;
            originalValues.friendState.forEach(f => friendsList.push(f));
            originalValues.friendState = null;
            if (typeof saveFriendsOrder === 'function') saveFriendsOrder();
            if (typeof renderFriendDropdown === 'function') renderFriendDropdown();
            if (typeof renderFriendsCalendar === 'function') renderFriendsCalendar();
        }
        if (originalValues.teacherState !== null && typeof trackedTeachers !== 'undefined') {
            trackedTeachers.length = 0;
            originalValues.teacherState.forEach(t => trackedTeachers.push(t));
            originalValues.teacherState = null;
            if (typeof saveTeachersOrder === 'function') saveTeachersOrder();
            if (typeof renderTeacherDropdown === 'function') renderTeacherDropdown();
            if (typeof renderTeachersCalendars === 'function') renderTeachersCalendars();
        }
    }

    function restoreRotatedCharts() {
        rotatedCharts.forEach((originalRotation, chart) => {
            try {
                chart.options.rotation = originalRotation;
                chart.update('none');
            } catch (e) { /* график мог быть уничтожен — игнорируем */ }
        });
        rotatedCharts.clear();
    }

    // ============================================================
    //  ДЕЙСТВИЯ
    // ============================================================

    async function enterFromEdge(h, edge) {
        let tx, ty;
        const margin = 50;

        if (edge === 'left') {
            tx = margin + Math.random() * 100;
            ty = window.scrollY + margin + Math.random() * (window.innerHeight - margin * 2);
        } else if (edge === 'right') {
            tx = window.innerWidth - h.cfg.size - margin - Math.random() * 100;
            ty = window.scrollY + margin + Math.random() * (window.innerHeight - margin * 2);
        } else if (edge === 'top') {
            tx = margin + Math.random() * (window.innerWidth - margin * 2);
            ty = window.scrollY + margin + Math.random() * 100;
        } else {
            tx = margin + Math.random() * (window.innerWidth - margin * 2);
            ty = window.scrollY + window.innerHeight - h.cfg.size - margin - Math.random() * 100;
        }

        const dist = Math.hypot(tx - h.x, ty - h.y);
        await moveTo(h, tx, ty, calcDuration(dist));
        setResting(h, true);
    }

    async function doCalendarJump(h) {
        let cells = Array.from(document.querySelectorAll('.calendar-grid .day-col')).filter(c => {
            const r = c.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && c.offsetParent !== null;
        });
        if (cells.length < 2) return;

        cells.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

        const isForward = Math.random() < 0.5;
        if (!isForward) cells.reverse();

        const firstRect = cells[0].getBoundingClientRect();
        const startX = firstRect.left + window.scrollX + (isForward ? -20 : firstRect.width + 20);
        const startY = firstRect.bottom + window.scrollY + 10;

        const dist = Math.hypot(startX - h.x, startY - h.y);
        await moveTo(h, startX, startY, calcDuration(dist));
        if (h.cancelled) return;
        setResting(h, true);

        // На каждом прыжке вешаем .calendar-jumping — CSS проигрывает
        // squash-stretch на .hh-normal-wrap. Внешний .hh-sleep при этом
        // продолжает двигаться через translate3d (см. setPos/hopTo),
        // поэтому анимации не конфликтуют.
        for (let i = 0; i < cells.length; i++) {
            if (h.cancelled) return;
            const r = cells[i].getBoundingClientRect();
            if (r.width === 0) continue;

            cells[i].classList.add('sleep-active');

            const tx = r.left + window.scrollX + r.width / 2 - h.cfg.size / 2;
            const ty = r.top + window.scrollY + r.height / 2 - h.cfg.size * 0.35;

            h.el.classList.remove('calendar-jumping');
            void h.el.offsetWidth;
            h.el.classList.add('calendar-jumping');
            await hopTo(h, tx, ty, 650, 90);
            h.el.classList.remove('calendar-jumping');

            if (h.cancelled) {
                cells[i].classList.remove('sleep-active');
                return;
            }

            await sleep(400, h);
            cells[i].classList.remove('sleep-active');
            if (h.cancelled) return;
        }
        if (h.cancelled) return;

        const lastRect = cells[cells.length - 1].getBoundingClientRect();
        const endX = lastRect.right + window.scrollX + 20;
        const endY = lastRect.bottom + window.scrollY + 10;
        h.el.classList.remove('calendar-jumping', 'is-final-hop');
        void h.el.offsetWidth;
        h.el.classList.add('calendar-jumping', 'is-final-hop');
        await hopTo(h, endX, endY, 500, 40);
        h.el.classList.remove('calendar-jumping', 'is-final-hop');
        setResting(h, true);
    }

    async function doGnawWidget(h) {
        const widget = findGnawableWidget(false);
        if (!widget) return;

        busyWidgets.set(widget.id, h);

        try {
            const r = widget.getBoundingClientRect();
            const targetX = r.left + window.scrollX - h.cfg.size + 15;
            const targetY = r.top + window.scrollY + r.height / 2 - h.cfg.size / 2 + 10;

            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            faceDir(h, 1);
            setResting(h, true);
            grabWidget(widget);
            h.heldWidget = widget;
            h.el.classList.add('gnawing');

            await gnawWidget(widget, 2000, h);
            if (h.cancelled) return;

            h.el.classList.remove('gnawing');
            await sleep(300);
        } finally {
            h.el.classList.remove('gnawing');
            if (h.heldWidget) {
                releaseWidget(h.heldWidget);
                h.heldWidget = null;
            }
            setResting(h, true);
            if (busyWidgets.get(widget.id) === h) busyWidgets.delete(widget.id);
        }
    }

    async function doHangOnWidget(h) {
        const widget = findGnawableWidget();
        if (!widget) return;

        if (busyWidgets.has(widget.id)) return;
        busyWidgets.set(widget.id, h);

        try {
            const r = widget.getBoundingClientRect();
            const isLeft = Math.random() < 0.5;

            let targetX, targetY;
            if (isLeft) {
                // Ёжик слева, рот смотрит вправо (не flipped):
                // mouth.x = h.x + 0.73 * size должно совпасть с r.left
                targetX = r.left + window.scrollX - h.cfg.size * MOUTH_X_RATIO;
                targetY = r.bottom + window.scrollY - (h.cfg.size * 0.82) * MOUTH_Y_RATIO;
            } else {
                // Ёжик справа, рот смотрит влево (flipped):
                // mouth.x = h.x + 0.27 * size должно совпасть с r.right
                targetX = r.right + window.scrollX - h.cfg.size * (1 - MOUTH_X_RATIO);
                targetY = r.bottom + window.scrollY - (h.cfg.size * 0.82) * MOUTH_Y_RATIO;
            }

            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            // moveTo мог развернуть ежа «по направлению движения» —
            // принудительно ставим правильное направление для висения.
            faceDir(h, isLeft ? 1 : -1);

            h.el.classList.add('hanging');
            setResting(h, true);

            await sleep(4000 + Math.random() * 2000, h);
            if (h.cancelled) return;

            h.el.classList.remove('hanging');
            await sleep(500, h);
        } finally {
            h.el.classList.remove('hanging');
            setResting(h, true);
            if (busyWidgets.get(widget.id) === h) busyWidgets.delete(widget.id);
        }
    }

    async function doSlideDiagram(h) {
        const canvas = findCanvas();
        if (!canvas) return;

        const parentCard = canvas.closest('.widget-card');
        if (!parentCard) return;
        if (busyWidgets.has(parentCard.id)) return;

        busyWidgets.set(canvas.id, h);
        busyWidgets.set(parentCard.id, h);

        try {
            const r = canvas.getBoundingClientRect();
            // Радиус качения: 0.25 от меньшей стороны (было 0.35).
            const R = Math.min(r.width, r.height) * 0.25;
            const cx = r.left + window.scrollX + r.width / 2;
            const cy = r.top + window.scrollY + r.height / 2;

            const isLeft = Math.random() < 0.5;
            const startAngle = -Math.PI / 2;
            const endAngle = isLeft ? -Math.PI * 1.5 : Math.PI / 2;

            const startX = cx - h.cfg.size / 2;
            const startY = cy - R - h.cfg.size / 2;

            const dist = Math.hypot(startX - h.x, startY - h.y);
            await moveTo(h, startX, startY, calcDuration(dist));
            if (h.cancelled) return;
            setResting(h, true);
            faceDir(h, isLeft ? -1 : 1);

            h.el.classList.add('rolling');
            setResting(h, false);

            await rafTween(1500, p => {
                const angle = startAngle + (endAngle - startAngle) * p;
                const hx = cx + R * Math.cos(angle) - h.cfg.size / 2;
                const hy = cy + R * Math.sin(angle) - h.cfg.size / 2;
                setPos(h, hx, hy);
            }, h);
            if (h.cancelled) return;

            setResting(h, true);
            h.el.classList.remove('rolling');

            const dropX = cx + R * Math.cos(endAngle) - h.cfg.size / 2;
            const dropY = cy + R + 50;
            await hopTo(h, dropX, dropY, 500, 30);
        } finally {
            h.el.classList.remove('rolling');
            setResting(h, true);
            if (busyWidgets.get(canvas.id) === h) busyWidgets.delete(canvas.id);
            if (busyWidgets.get(parentCard.id) === h) busyWidgets.delete(parentCard.id);
        }
    }

    async function doRunOnChart(h) {
        const canvas = findCanvas();
        if (!canvas) return;

        const parentCard = canvas.closest('.widget-card');
        if (!parentCard) return;
        if (busyWidgets.has(parentCard.id)) return;

        let chartInst = null;
        // id canvas в разметке: labStatsChartPro, а не labStatsProChart —
        // из-за опечатки Pro-график никогда не участвовал в покатушках.
        if (canvas.id === 'globalStatsChart') chartInst = globalChart;
        else if (canvas.id === 'labStatsChart') chartInst = globalLabChart;
        else if (canvas.id === 'labStatsChartPro') chartInst = globalLabChartPro;

        if (!chartInst) return;

        busyWidgets.set(canvas.id, h);
        busyWidgets.set(parentCard.id, h);

        // Запоминаем исходный rotation только при первом заезде (Chart.js v4 использует градусы).
        if (!rotatedCharts.has(chartInst)) {
            const origRot = Number.isFinite(chartInst.options.rotation) ? chartInst.options.rotation : 0;
            rotatedCharts.set(chartInst, origRot);
        }

        try {
            const r = canvas.getBoundingClientRect();
            const cx = r.left + window.scrollX + r.width / 2;
            const cy = r.top + window.scrollY + r.height / 2;
            const R = Math.min(r.width, r.height) * 0.35;

            const targetX = cx - h.cfg.size / 2;
            const targetY = cy - R - (h.cfg.size * 0.82);

            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            faceDir(h, 1);
            setResting(h, false);

            const startRotation = Number.isFinite(chartInst.options.rotation) ? chartInst.options.rotation : 0;
            const duration = 2000;
            const loops = 4;

            await rafTween(duration, p => {
                chartInst.options.rotation = startRotation - (360 * loops) * p;
                chartInst.update('none');
            }, h);

            setResting(h, true);
        } finally {
            // rotation НЕ сбрасываем — пусть диаграмма остаётся повёрнутой,
            // пока пользователь «спит». Восстановление — в stopSleepMode.
            setResting(h, true);
            if (busyWidgets.get(canvas.id) === h) busyWidgets.delete(canvas.id);
            if (busyWidgets.get(parentCard.id) === h) busyWidgets.delete(parentCard.id);
        }
    }

    function getOrCreateFakeCursor() {
        if (!fakeCursorEl) {
            fakeCursorEl = document.createElement('div');
            fakeCursorEl.className = 'fake-cursor';
            fakeCursorEl.innerHTML = CURSOR_SVG;
            stage.appendChild(fakeCursorEl);
            document.body.classList.add('cursor-hidden');
        }
        return fakeCursorEl;
    }

    async function doStealCursor(h) {
        const cursor = getOrCreateFakeCursor();

        let targetX, targetY;
        if (cursor.style.transform) {
            const match = cursor.style.transform.match(/translate\(([^p]+)px,\s*([^p]+)px\)/);
            if (match) {
                // transform уже хранится в координатах документа.
                targetX = parseFloat(match[1]) - h.cfg.size / 2;
                targetY = parseFloat(match[2]) - h.cfg.size / 2;
            }
        }

        if (targetX === undefined) {
            targetX = realMouseX + window.scrollX - h.cfg.size / 2;
            targetY = realMouseY + window.scrollY - h.cfg.size / 2;
            cursor.style.transform = `translate(${realMouseX + window.scrollX}px, ${realMouseY + window.scrollY}px)`;
        }

        const dist = Math.hypot(targetX - h.x, targetY - h.y);
        await moveTo(h, targetX, targetY, calcDuration(dist));
        if (h.cancelled) return;

        setResting(h, true);
        faceDir(h, 1);
        await sleep(300, h);
        if (h.cancelled) return;

        // Привязка к рту (в этот момент ёж смотрит вправо).
        const m0 = _mouthPos(h);
        cursor.style.transform = `translate(${m0.x - 8}px, ${m0.y - 4}px)`;

        const escapeX = window.scrollX + Math.random() * (window.innerWidth - h.cfg.size);
        const escapeY = window.scrollY + Math.random() * (window.innerHeight - h.cfg.size);

        const x0 = h.x, y0 = h.y;
        const isFlipped = escapeX < x0;
        faceDir(h, isFlipped ? -1 : 1);
        setResting(h, false);

        // После разворота фиксируем x-долю рта — она не меняется во время бега.
        const mx = isFlipped ? (1 - MOUTH_X_RATIO) : MOUTH_X_RATIO;
        const my = MOUTH_Y_RATIO;

        await rafTween(calcDuration(Math.hypot(escapeX - x0, escapeY - y0)), p => {
            const curX = x0 + (escapeX - x0) * p;
            const curY = y0 + (escapeY - y0) * p;
            setPos(h, curX, curY);

            const curMouthX = curX + mx * h.cfg.size;
            const curMouthY = curY + my * h.cfg.size * 0.82;
            cursor.style.transform = `translate(${curMouthX - 8}px, ${curMouthY - 4}px)`;
        }, h);
        if (h.cancelled) return;

        setResting(h, true);
        await sleep(500, h);
    }

    function _restoreFriendStateOnly() {
        if (originalValues.friendState !== null && typeof friendsList !== 'undefined') {
            friendsList.length = 0;
            originalValues.friendState.forEach(f => friendsList.push(f));
            originalValues.friendState = null;
            if (typeof saveFriendsOrder === 'function') saveFriendsOrder();
            if (typeof renderFriendDropdown === 'function') renderFriendDropdown();
            if (typeof renderFriendsCalendar === 'function') renderFriendsCalendar();
        }
    }

    function _restoreTeacherStateOnly() {
        if (originalValues.teacherState !== null && typeof trackedTeachers !== 'undefined') {
            trackedTeachers.length = 0;
            originalValues.teacherState.forEach(t => trackedTeachers.push(t));
            originalValues.teacherState = null;
            if (typeof saveTeachersOrder === 'function') saveTeachersOrder();
            if (typeof renderTeacherDropdown === 'function') renderTeacherDropdown();
            if (typeof renderTeachersCalendars === 'function') renderTeachersCalendars();
        }
    }

    async function doMischiefFriends(h) {
        const btn = findFriendsButton();
        if (!btn || busyElements.has('mischiefFriends')) return;
        busyElements.add('mischiefFriends');

        if (!originalValues.friendState && typeof friendsList !== 'undefined') {
            originalValues.friendState = JSON.parse(JSON.stringify(friendsList));
        }

        try {
            const r = btn.getBoundingClientRect();
            const targetX = r.left + window.scrollX + r.width / 2 - h.cfg.size / 2;
            const targetY = r.top + window.scrollY + r.height / 2 - h.cfg.size / 2;

            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            setResting(h, true);
            faceDir(h, 1);

            const presses = 3 + Math.floor(Math.random() * 2);
            for (let i = 0; i < presses; i++) {
                if (h.cancelled) break;
                await hopTo(h, targetX, targetY, 300, 30);
                if (h.cancelled) break;

                if (typeof rotateFriendsRight === 'function') {
                    rotateFriendsRight();
                } else {
                    btn.click();
                }
                await sleep(2000);
            }
        } finally {
            if (!h.cancelled) _restoreFriendStateOnly();
            busyElements.delete('mischiefFriends');
            setResting(h, true);
        }
    }

    async function doMischiefTeachers(h) {
        const btn = findTeachersButton();
        if (!btn || busyElements.has('mischiefTeachers')) return;
        busyElements.add('mischiefTeachers');

        if (!originalValues.teacherState && typeof trackedTeachers !== 'undefined') {
            originalValues.teacherState = JSON.parse(JSON.stringify(trackedTeachers));
        }

        try {
            const r = btn.getBoundingClientRect();
            const targetX = r.left + window.scrollX + r.width / 2 - h.cfg.size / 2;
            const targetY = r.top + window.scrollY + r.height / 2 - h.cfg.size / 2;

            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            setResting(h, true);
            faceDir(h, 1);

            const presses = 3 + Math.floor(Math.random() * 2);
            for (let i = 0; i < presses; i++) {
                if (h.cancelled) break;
                await hopTo(h, targetX, targetY, 300, 30);
                if (h.cancelled) break;

                if (typeof rotateTeachersRight === 'function') {
                    rotateTeachersRight();
                } else {
                    btn.click();
                }
                await sleep(2000);
            }
        } finally {
            if (!h.cancelled) _restoreTeacherStateOnly();
            busyElements.delete('mischiefTeachers');
            setResting(h, true);
        }
    }

    async function doMischiefGroup(h) {
        if (busyElements.has('groupDisplay')) return;
        busyElements.add('groupDisplay');

        const displayEl = document.getElementById('groupDisplay');
        if (!displayEl) { busyElements.delete('groupDisplay'); return; }

        const oldText = displayEl.textContent;
        const oldClass = displayEl.classList.contains('group-display-empty');
        if (originalValues.groupSelect === null) {
            originalValues.groupSelect = oldText;
        }

        try {
            const r = displayEl.getBoundingClientRect();
            const isLeft = Math.random() < 0.5;
            const targetX = isLeft ? r.left + window.scrollX - h.cfg.size + 10 : r.right + window.scrollX - 10;
            const targetY = r.top + window.scrollY + r.height / 2 - h.cfg.size / 2;

            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            setResting(h, true);
            faceDir(h, isLeft ? 1 : -1);

            let str = "";
            const isTeacher = typeof isTeacherRole === 'function' && isTeacherRole();
            if (isTeacher) {
                // В режиме преподавателя шапка показывает ФИО, а не группу —
                // значит и шалость должна подменять ФИО на другого препода.
                let names = [];
                if (typeof ensureAllTeachersLoaded === 'function') {
                    const list = await ensureAllTeachersLoaded();
                    if (h.cancelled) return;
                    names = (Array.isArray(list) ? list : [])
                        .map(t => (t && t.name) || '')
                        .filter(Boolean);
                }
                const current = (typeof getEzhTeacher === 'function' && getEzhTeacher().name) || oldText;
                const pool = names.filter(n => n !== current);
                str = pool.length
                    ? pool[Math.floor(Math.random() * pool.length)]
                    : (current || 'Преподаватель');
            } else if (typeof allGroups !== 'undefined' && allGroups.length > 0) {
                str = allGroups[Math.floor(Math.random() * allGroups.length)];
            } else {
                str = "ПИН/б-24-1-о"; // fallback
            }

            if (h.cancelled) return;
            displayEl.textContent = '';
            displayEl.classList.remove('group-display-empty');
            for (let i = 0; i < str.length; i++) {
                if (h.cancelled) return;
                displayEl.textContent = str.slice(0, i + 1);
                await sleep(100 + Math.random() * 100, h);
            }
            if (!h.cancelled) await sleep(1500, h);

        } finally {
            if (!h.cancelled) {
                displayEl.textContent = oldText;
                if (oldClass) {
                    displayEl.classList.add('group-display-empty');
                } else {
                    displayEl.classList.remove('group-display-empty');
                }
                originalValues.groupSelect = null;
            }
            busyElements.delete('groupDisplay');
            setResting(h, true);
        }
    }

    async function doMischiefNotes(h) {
        const ta = Array.from(document.querySelectorAll('[id^="notesWidgetText"]')).find(el => {
            const card = el.closest('.widget-card');
            return card && card.style.display !== 'none' && !busyElements.has(el.id);
        });
        if (!ta) return;

        busyElements.add(ta.id);

        const oldHtml = ta.innerHTML;
        if (originalValues.notesWidgetText === null) {
            originalValues.notesWidgetText = [];
            for (let i = 1; i <= 10; i++) {
                const el = document.getElementById(`notesWidgetText${i}`);
                originalValues.notesWidgetText.push(el ? el.innerHTML : '');
            }
        }

        try {
            const r = ta.getBoundingClientRect();
            const targetX = r.right + window.scrollX - h.cfg.size - 10;
            const targetY = r.bottom + window.scrollY - h.cfg.size - 10;

            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;
            setResting(h, true);
            faceDir(h, -1);

            const poems = (typeof HEDGEHOG_POEMS !== 'undefined' && Array.isArray(HEDGEHOG_POEMS) && HEDGEHOG_POEMS.length > 0)
                ? HEDGEHOG_POEMS
                : [
                    "Ёжик по лесу бежал,\nГриб на спинке он держал.\nВдруг споткнулся, кувырком,\nПокатился колобком!",
                    "Под сосной сидит ежик,\nОн на солнышке лежит.\nНожки греет, уши греет,\nПотихонечку сопит.",
                    "Я колючий серый ёж,\nНа клубок я похож.\nЯблоко несу домой,\nДеткам, милым и родным."
                ];
            const poem = poems[Math.floor(Math.random() * poems.length)];

            // Пишем стих после текста пользователя, не стирая его.
            const oldText = ta.innerText || '';
            const prefix = oldText.trim()
                ? oldText.replace(/\s+$/, '') + '\n\n'
                : '';
            activePoems.set(ta, oldHtml);
            ta.textContent = prefix;
            for (let i = 0; i < poem.length; i++) {
                if (h.cancelled) return;
                ta.textContent = prefix + poem.slice(0, i + 1);
                ta.scrollTop = ta.scrollHeight;
                await sleep(50 + Math.random() * 50, h);
            }
            if (!h.cancelled) await sleep(2000, h);

        } finally {
            if (activePoems.has(ta)) {
                activePoems.delete(ta);
                ta.innerHTML = oldHtml;
                if (typeof onNotesWidgetInput === 'function') onNotesWidgetInput(ta);
            }
            busyElements.delete(ta.id);
            setResting(h, true);
        }
    }

    function getCurrentWeatherInfo() {
        if (typeof weatherData === 'undefined' || !weatherData ||
            !Array.isArray(weatherData.days) || weatherData.days.length === 0) return null;

        const days = weatherData.days;
        const offset = (typeof weatherDayOffset === 'number' && weatherDayOffset > 0)
            ? Math.min(weatherDayOffset, days.length - 1)
            : 0;
        const today = days[offset] || days[0];
        const emoji = (today && today.icon) ? today.icon : '🌡️';
        const source = `${(today && today.condition) || ''} ${emoji}`.toLowerCase();

        let kind = 'cloud';
        if (/снег|снеж|❄|🌨/.test(source)) kind = 'snow';
        else if (/дожд|морос|лив|гроз|🌧|🌦|⛈/.test(source)) kind = 'rain';
        else if (/☀|🌞|ясно|солнеч/.test(source)) kind = 'sun';
        else if (/☁|🌥|🌤|⛅|облач|пасмур|проясн|переменн/.test(source)) kind = 'cloud';

        const tempVal = today && typeof today.temp_max === 'number' ? today.temp_max : null;
        const tempText = tempVal !== null ? `${tempVal >= 0 ? '+' : ''}${tempVal}°` : '';
        return { emoji, kind, tempText };
    }

    // Ёжик прибегает к виджету погоды, осматривает карточку, показывает
    // эмодзи + температуру и отыгрывает реакцию (солнце/очки, дождь/зонтик,
    // снег/иней, облачно/ветер).
    async function doWeatherEmoji(h) {
        const card = document.getElementById('widgetWeatherCard');
        if (!card || card.style.display === 'none') return;
        const info = getCurrentWeatherInfo();
        if (!info) return;
        if (busyWidgets.has(card.id)) return;

        const r = card.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return;

        const { emoji, kind, tempText } = info;
        busyWidgets.set(card.id, h);
        let bubble = null;
        let glasses = null;
        const cardClass = kind === 'sun'
            ? 'hh-weather-sun-glow'
            : (kind === 'snow' ? 'hh-weather-frost' : (kind === 'rain' ? 'hh-weather-rain-tint' : ''));
        try {
            const targetX = r.left + window.scrollX + r.width / 2 - h.cfg.size / 2;
            const targetY = r.top + window.scrollY + r.height * 0.58 - h.cfg.size * 0.4;
            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            faceDir(h, 1);
            setResting(h, true);
            h.el.classList.add('idle-sniff');
            card.classList.add('hh-weather-card-react');
            if (cardClass) card.classList.add(cardClass);
            await sleep(420);
            h.el.classList.remove('idle-sniff');
            if (h.cancelled) return;

            if (kind === 'rain') {
                attachUmbrella(h);
                if (h.umbrellaEl) h.umbrellaEl.classList.add('hh-umbrella-sway');
            } else if (kind === 'sun') {
                glasses = document.createElement('div');
                glasses.className = 'hh-sunglasses';
                glasses.innerHTML = SUNGLASSES_SVG;
                h.inner.appendChild(glasses);
            } else if (kind === 'cloud') {
                h.el.classList.add('hh-wind-sway');
            }

            bubble = document.createElement('div');
            bubble.className = `hh-weather-fx hh-weather-${kind}`;

            const safeEmoji = typeof escapeHtml === 'function'
                ? escapeHtml(emoji)
                : String(emoji || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
            let fx = `<span class="hh-weather-emoji">${safeEmoji}</span>`;
            if (tempText) {
                fx += `<span class="hh-weather-temp">${tempText}</span>`;
            }
            if (kind === 'sun') {
                fx += '<span class="hh-sun-rays"></span><span class="hh-sun-core"></span>';
            } else if (kind === 'cloud') {
                fx += '<span class="hh-cloud c1"></span><span class="hh-cloud c2"></span><span class="hh-cloud c3"></span>'
                    + '<span class="hh-cloud c4"></span><span class="hh-cloud c5"></span>'
                    + '<span class="hh-wind-line" style="top:34px;width:44px;animation-delay:0s"></span>'
                    + '<span class="hh-wind-line" style="top:46px;width:36px;animation-delay:0.45s"></span>'
                    + '<span class="hh-wind-line" style="top:58px;width:50px;animation-delay:0.85s"></span>';
            } else if (kind === 'rain') {
                fx += '<span class="hh-cloud c1"></span><span class="hh-cloud c2"></span>'
                    + '<span class="hh-cloud c3"></span><span class="hh-cloud c4"></span><span class="hh-cloud c5"></span>';
                for (let i = 0; i < 7; i++) {
                    fx += `<span class="hh-rain-drop" style="left:${12 + i * 12}%;animation-delay:${(i * 0.13).toFixed(2)}s"></span>`;
                }
                fx += '<span class="hh-rain-splash" style="left:28%;animation-delay:0.2s"></span>'
                    + '<span class="hh-rain-splash" style="left:60%;animation-delay:0.55s"></span>';
            } else if (kind === 'snow') {
                for (let i = 0; i < 7; i++) {
                    fx += `<span class="hh-snowflake" style="left:${8 + i * 13}%;animation-delay:${(i * 0.22).toFixed(2)}s">❄</span>`;
                }
            }
            bubble.innerHTML = fx;
            h.el.appendChild(bubble);

            if (kind === 'snow') {
                h.el.classList.add('idle-look_around');
                await sleep(750, h);
                if (!h.cancelled) { await hopTo(h, h.x, h.y, 420, 32); if (!h.cancelled) spawnSparkNear(card); }
                if (!h.cancelled) await sleep(750, h);
                if (!h.cancelled) { await hopTo(h, h.x, h.y, 420, 28); if (!h.cancelled) spawnSparkNear(card); }
                if (!h.cancelled) await sleep(650, h);
            } else if (kind === 'sun') {
                await sleep(900, h);
                if (!h.cancelled) { await hopTo(h, h.x, h.y, 420, 24); if (!h.cancelled) spawnSparkNear(card); }
                if (!h.cancelled) await sleep(1900, h);
            } else if (kind === 'rain') {
                await sleep(2700, h);
                if (!h.cancelled) {
                    detachUmbrella(h);
                    h.el.classList.add('bumping');
                    await sleep(340, h);
                    h.el.classList.remove('bumping');
                }
                if (!h.cancelled) await sleep(300, h);
            } else {
                h.el.classList.add('idle-look_around');
                await sleep(3000, h);
            }
        } finally {
            if (bubble) bubble.remove();
            if (glasses && glasses.parentElement) glasses.parentElement.removeChild(glasses);
            h.el.classList.remove('idle-sniff', 'idle-look_around', 'hh-wind-sway', 'bumping');
            card.classList.remove('hh-weather-card-react', 'hh-weather-sun-glow', 'hh-weather-frost', 'hh-weather-rain-tint');
            detachUmbrella(h);
            if (busyWidgets.get(card.id) === h) busyWidgets.delete(card.id);
            setResting(h, true);
        }
    }

    // Реакция на текущую погоду даже вне карточки погоды:
    // под дождём — гуляем под мини-зонтиком, в снег — ловим снежинки.
    async function doWeatherReaction(h) {
        const info = getCurrentWeatherInfo();
        if (!info || (info.kind !== 'rain' && info.kind !== 'snow')) return;

        let snowOverlay = null;
        try {
            if (info.kind === 'rain') {
                attachUmbrella(h);
                await wander(h);
            } else {
                setResting(h, true);
                h.el.classList.add('idle-look_around');
                snowOverlay = document.createElement('div');
                snowOverlay.className = 'hh-weather-fx hh-weather-snow';
                let flakes = '';
                for (let i = 0; i < 7; i++) {
                    flakes += `<span class="hh-snowflake" style="left:${8 + i * 13}%;animation-delay:${(i * 0.2).toFixed(2)}s">❄</span>`;
                }
                snowOverlay.innerHTML = flakes;
                h.el.appendChild(snowOverlay);
                await sleep(700, h);
                for (let i = 0; i < 2; i++) {
                    if (h.cancelled) break;
                    await hopTo(h, h.x + (i === 0 ? 18 : -18), h.y, 420, 34);
                    if (h.cancelled) break;
                    spawnSparkNear(h.el);
                    await sleep(600, h);
                }
            }
        } finally {
            if (snowOverlay) snowOverlay.remove();
            h.el.classList.remove('idle-look_around');
            detachUmbrella(h);
            setResting(h, true);
        }
    }

    // Тихий сон клубком с Zzz на текущей паре, виджете или выходном с подушкой.
    function findCurlSleepSpot() {
        const isVisible = el => {
            if (!el || el.offsetParent === null) return false;
            const r = el.getBoundingClientRect();
            return r.width > 20 && r.height > 20 && r.bottom > 0 && r.top < window.innerHeight;
        };

        const activePair = document.querySelector('.day-col .schedule-item.pair-current');
        if (isVisible(activePair)) return { el: activePair, key: 'curl-now', pillow: false };

        const todayCol = document.querySelector('.calendar-grid .day-col.day-today');
        if (isVisible(todayCol)) {
            const todayItems = Array.from(todayCol.querySelectorAll('.schedule-item:not(.pair-row-spacer)'))
                .filter(isVisible);
            if (todayItems.length > 0) {
                return { el: todayItems[0], key: 'curl-today-pair', pillow: false };
            }
            return { el: todayCol, key: 'curl-today-off', pillow: true };
        }

        const dayCols = Array.from(document.querySelectorAll('.calendar-grid .day-col')).filter(isVisible);
        for (let i = 0; i < dayCols.length; i++) {
            const col = dayCols[i];
            const colId = col.id || `day-${i}`;
            if (busyElements.has(`curl:${colId}`)) continue;
            const hasLessons = col.querySelectorAll('.schedule-item:not(.pair-row-spacer)').length > 0;
            const isWeekendText = /выходн|сб|вс|воскрес/i.test((col.querySelector('.day-header')?.textContent || col.textContent || ''));
            if (!hasLessons || isWeekendText) {
                return { el: col, key: `curl:${colId}`, pillow: true };
            }
        }

        const emptyWidgets = document.getElementById('widgetsEmptyState');
        if (isVisible(emptyWidgets) && !busyElements.has('curl:emptyState')) {
            return { el: emptyWidgets, key: 'curl:emptyState', pillow: false };
        }

        const widget = findGnawableWidget(false);
        if (widget && !busyElements.has(`curl:${widget.id}`)) {
            return { el: widget, key: `curl:${widget.id}`, pillow: false };
        }

        return null;
    }

    async function doCurlSleep(h) {
        const spot = findCurlSleepSpot();
        if (!spot || busyElements.has(spot.key)) return;
        busyElements.add(spot.key);

        let zzz = null;
        try {
            const r = spot.el.getBoundingClientRect();
            const targetX = r.left + window.scrollX + r.width / 2 - h.cfg.size / 2;
            const targetY = r.top + window.scrollY + Math.min(r.height * 0.65, r.height - h.cfg.size * 0.45) - h.cfg.size * 0.35;
            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            faceDir(h, Math.random() < 0.5 ? 1 : -1);
            setResting(h, true);
            h.el.classList.add('curled-sleeping');
            if (spot.pillow) attachPillow(h);

            zzz = document.createElement('div');
            zzz.className = 'hh-zzz-wrap';
            zzz.innerHTML = '<span class="hh-zzz z1">Z</span><span class="hh-zzz z2">z</span><span class="hh-zzz z3">z</span>';
            h.el.appendChild(zzz);

            await sleep(4500 + Math.random() * 2000);
        } finally {
            if (zzz && zzz.parentElement) zzz.parentElement.removeChild(zzz);
            h.el.classList.remove('curled-sleeping');
            detachPillow(h);
            busyElements.delete(spot.key);
            setResting(h, true);
        }
    }

    function getPeekableModal() {
        const modal = document.querySelector('#settingsModal.modal.show, #moodleModal.modal.show');
        if (!modal) return null;
        return modal.querySelector('.modal-content') || modal.querySelector('.modal-dialog') || modal;
    }

    async function doEdgePeek(h) {
        const modalEl = getPeekableModal();
        if (modalEl && busyElements.has('modalPeek')) return;

        const targetModal = modalEl;
        if (targetModal) busyElements.add('modalPeek');

        const w = h.cfg.size;
        const hhPx = w * 0.82;

        try {
            let side, hiddenX, hiddenY, peekX, peekY, edgeLine, face;
            if (targetModal) {
                const r = targetModal.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return;
                side = (r.top > hhPx * 0.7 && Math.random() < 0.5) ? 'top' : 'right';
                if (side === 'top') {
                    edgeLine = r.top + window.scrollY;
                    hiddenX = r.left + window.scrollX + r.width * (0.25 + Math.random() * 0.5) - w / 2;
                    hiddenY = edgeLine + 4;
                    peekX = hiddenX;
                    peekY = edgeLine - hhPx * 0.72;
                    face = Math.random() < 0.5 ? 1 : -1;
                } else {
                    edgeLine = r.right + window.scrollX;
                    hiddenY = r.top + window.scrollY + r.height * (0.2 + Math.random() * 0.55) - hhPx / 2;
                    hiddenX = edgeLine - w + 4;
                    peekY = hiddenY;
                    peekX = edgeLine - w * 0.42;
                    face = 1;
                }

                h.el.style.transition = 'opacity 0.2s ease';
                h.el.style.opacity = '0';
                await sleep(220);
                if (h.cancelled) return;

                h.peeking = true;
                setResting(h, true);
                faceDir(h, face);
                setPos(h, hiddenX, hiddenY);
                h.el.style.transition = '';
                h.el.style.opacity = '1';
            } else {
                const nearLeft = (h.x + w / 2) < (window.scrollX + window.innerWidth / 2);
                side = nearLeft ? 'viewport-left' : 'viewport-right';
                const vy = window.scrollY + 90 + Math.random() * Math.max(120, window.innerHeight - 220);
                if (side === 'viewport-left') {
                    edgeLine = window.scrollX;
                    hiddenX = edgeLine - w - 4;
                    peekX = edgeLine - w * 0.46;
                    hiddenY = vy;
                    peekY = vy;
                    face = 1;
                } else {
                    edgeLine = window.scrollX + window.innerWidth;
                    hiddenX = edgeLine + 4;
                    peekX = edgeLine - w * 0.54;
                    hiddenY = vy;
                    peekY = vy;
                    face = -1;
                }

                // Сначала ёжик честно доходит и скрывается за краем экрана,
                // и только потом осторожно выглядывает обратно.
                h.peeking = true;
                const exitStartX = h.x;
                const exitStartY = h.y;
                const exitDist = Math.hypot(hiddenX - exitStartX, hiddenY - exitStartY);
                faceDir(h, hiddenX < exitStartX ? -1 : 1);
                setResting(h, false);
                await rafTween(calcDuration(exitDist), p => {
                    setPos(h, exitStartX + (hiddenX - exitStartX) * p, exitStartY + (hiddenY - exitStartY) * p);
                }, h);
                if (h.cancelled) return;

                setResting(h, true);
                faceDir(h, face);
                await sleep(220);
                if (h.cancelled) return;
            }

            const applyPeekClip = () => {
                if (side === 'top') {
                    const bottomInset = Math.max(0, (h.y + hhPx) - edgeLine);
                    h.el.style.clipPath = `inset(0px 0px ${bottomInset.toFixed(1)}px 0px)`;
                } else if (side === 'right') {
                    const leftInset = Math.max(0, edgeLine - h.x);
                    h.el.style.clipPath = `inset(0px 0px 0px ${leftInset.toFixed(1)}px)`;
                } else if (side === 'viewport-left') {
                    const leftInset = Math.max(0, edgeLine - h.x);
                    h.el.style.clipPath = `inset(0px 0px 0px ${leftInset.toFixed(1)}px)`;
                } else {
                    const rightInset = Math.max(0, (h.x + w) - edgeLine);
                    h.el.style.clipPath = `inset(0px ${rightInset.toFixed(1)}px 0px 0px)`;
                }
            };

            await rafTween(480, p => {
                const ease = 1 - Math.pow(1 - p, 3);
                setPos(h, hiddenX + (peekX - hiddenX) * ease, hiddenY + (peekY - hiddenY) * ease);
                applyPeekClip();
            }, h);
            if (h.cancelled) return;

            h.el.classList.add('idle-look_around');
            for (let b = 0; b < 2; b++) {
                if (h.cancelled) break;
                await sleep(450, h);
                if (h.cancelled) break;
                h.el.classList.add('blinking');
                await sleep(150, h);
                h.el.classList.remove('blinking');
                if (h.cancelled) break;
                await sleep(320, h);
            }
            h.el.classList.remove('idle-look_around');
            if (h.cancelled) return;

            await rafTween(420, p => {
                const ease = p * p;
                setPos(h, peekX + (hiddenX - peekX) * ease, peekY + (hiddenY - peekY) * ease);
                applyPeekClip();
            }, h);

            if (!targetModal && !h.cancelled) {
                await sleep(180, h);
                if (h.cancelled) return;
                h.el.style.clipPath = '';
                const backX = side === 'viewport-left' ? edgeLine + 36 : edgeLine - w - 36;
                setResting(h, false);
                faceDir(h, backX < h.x ? -1 : 1);
                await rafTween(calcDuration(Math.abs(backX - h.x)), p => {
                    setPos(h, hiddenX + (backX - hiddenX) * p, hiddenY);
                }, h);
            }
        } finally {
            h.peeking = false;
            h.el.classList.remove('blinking', 'idle-look_around');
            h.el.style.clipPath = '';
            if (!h.cancelled) {
                h.el.style.transition = '';
                h.el.style.opacity = '';
            }
            if (targetModal) busyElements.delete('modalPeek');
            setResting(h, true);
        }
    }

    // Приветствие главному ёжику в логотипе (.ezh-logo-wrap).
    async function doGreetLogo(h) {
        const logoWrap = document.querySelector('.ezh-logo-wrap');
        if (!logoWrap || logoWrap.offsetParent === null || busyElements.has('ezhLogo')) return;
        const r = logoWrap.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.top > window.innerHeight) return;

        busyElements.add('ezhLogo');
        let bubble = null;
        try {
            const targetX = r.right + window.scrollX + 6;
            const targetY = r.top + window.scrollY + r.height / 2 - h.cfg.size * 0.48;
            const dist = Math.hypot(targetX - h.x, targetY - h.y);
            await moveTo(h, targetX, targetY, calcDuration(dist));
            if (h.cancelled) return;

            faceDir(h, -1);
            setResting(h, true);
            h.el.classList.add('idle-sniff');
            await sleep(350);
            h.el.classList.remove('idle-sniff');
            if (h.cancelled) return;

            bubble = document.createElement('div');
            bubble.className = 'hh-greet-bubble';
            bubble.textContent = Math.random() < 0.5 ? '❤' : '👋';
            h.el.appendChild(bubble);

            logoWrap.classList.remove('ezh-jumping');
            void logoWrap.offsetWidth;
            logoWrap.classList.add('ezh-jumping');
            setTimeout(() => logoWrap.classList.remove('ezh-jumping'), 720);

            await hopTo(h, targetX, targetY, 400, 26);
            if (!h.cancelled) await sleep(1100, h);
        } finally {
            if (bubble && bubble.parentElement) bubble.parentElement.removeChild(bubble);
            h.el.classList.remove('idle-sniff');
            busyElements.delete('ezhLogo');
            setResting(h, true);
        }
    }

    // ============================================================
    //  КОНГА-ТАНЕЦ ПО ПУСТЫМ ЯЧЕЙКАМ ТАБЛИЧНОГО РАСПИСАНИЯ
    // ============================================================

    function findCongaRoute() {
        const isVis = el => {
            if (!el || el.offsetParent === null) return false;
            const r = el.getBoundingClientRect();
            return r.width > 12 && r.height > 12 && r.bottom > 0 && r.top < window.innerHeight;
        };

        const emptySlots = Array.from(document.querySelectorAll('.calendar-grid .pair-add-slot')).filter(isVis);
        let targets = emptySlots;
        if (targets.length < 3) {
            const cols = Array.from(document.querySelectorAll('.calendar-grid .day-col')).filter(isVis);
            if (cols.length >= 3) targets = cols;
        }
        if (targets.length < 3) return null;

        targets.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            if (Math.abs(ra.left - rb.left) > 24) return ra.left - rb.left;
            return ra.top - rb.top;
        });

        const selected = targets.slice(0, 10);
        return selected.map(el => {
            const r = el.getBoundingClientRect();
            return {
                el: el.closest('.table-slot-cell') || el,
                x: r.left + window.scrollX + r.width / 2,
                y: r.top + window.scrollY + r.height / 2
            };
        });
    }

    function samplePolyline(pts, dist) {
        if (!pts || pts.length === 0) return { x: 0, y: 0, dir: 1, slotEl: null };
        if (dist <= 0) return { x: pts[0].x, y: pts[0].y, dir: 1, slotEl: pts[0].el };

        let acc = 0;
        for (let i = 0; i < pts.length - 1; i++) {
            const a = pts[i], b = pts[i + 1];
            const seg = Math.hypot(b.x - a.x, b.y - a.y);
            if (seg > 0.1 && acc + seg >= dist) {
                const t = (dist - acc) / seg;
                return {
                    x: a.x + (b.x - a.x) * t,
                    y: a.y + (b.y - a.y) * t,
                    dir: b.x < a.x ? -1 : 1,
                    slotEl: t < 0.5 ? a.el : b.el
                };
            }
            acc += seg;
        }
        const last = pts[pts.length - 1];
        const prev = pts[Math.max(0, pts.length - 2)];
        return { x: last.x, y: last.y, dir: last.x < prev.x ? -1 : 1, slotEl: last.el };
    }

    function abortConga() {
        if (!congaState) return;
        const st = congaState;
        congaState = null;
        if (st.activeSlotEl && st.activeSlotEl.classList) {
            st.activeSlotEl.classList.remove('sleep-conga-slot');
        }
        st.participants.forEach(p => {
            p.inConga = false;
            p.el.classList.remove('conga-dancing');
        });
        st.waiters.forEach(resolve => resolve());
    }

    function canStartConga() {
        if (!running || congaState || getPeekableModal()) return false;
        if (hhs.length < 3) return false;
        const now = Date.now();
        if (now - sleepStartedAt < CONGA_AFTER_SLEEP_MS) return false;
        if (now - lastCongaAt < CONGA_COOLDOWN_MS) return false;
        return !!findCongaRoute();
    }

    async function joinCongaIfGathering(h) {
        if (!congaState || congaState.phase !== 'gathering') return false;
        if (congaState.participants.length >= 5 || congaState.participants.includes(h)) return false;

        congaState.participants.push(h);
        h.inConga = true;
        await new Promise(resolve => {
            if (!congaState) { resolve(); return; }
            congaState.waiters.push(resolve);
        });
        return true;
    }

    async function maybeRunCongaDance(leader) {
        if (!canStartConga()) return false;
        const route = findCongaRoute();
        if (!route || route.length < 3) return false;

        const st = {
            phase: 'gathering',
            leader,
            participants: [leader],
            waiters: [],
            activeSlotEl: null
        };
        congaState = st;
        leader.inConga = true;

        try {
            const gatherEnd = Date.now() + 2000;
            while (Date.now() < gatherEnd && !leader.cancelled && running && congaState === st) {
                if (st.participants.length >= 5) break;
                await sleep(150);
            }
            if (leader.cancelled || !running || congaState !== st || st.participants.length < 2) {
                return false;
            }

            st.phase = 'dancing';
            const line = st.participants.slice();
            const stepSpacing = 54;

            await Promise.all(line.map((p, idx) => {
                const startPt = route[0];
                const tx = startPt.x - p.cfg.size / 2 - idx * stepSpacing * 0.45;
                const ty = startPt.y - p.cfg.size * 0.42;
                return moveTo(p, tx, ty, calcDuration(Math.hypot(tx - p.x, ty - p.y)));
            }));
            if (leader.cancelled || !running || congaState !== st) return false;

            let totalLen = 0;
            for (let i = 0; i < route.length - 1; i++) {
                totalLen += Math.hypot(route[i + 1].x - route[i].x, route[i + 1].y - route[i].y);
            }
            const tailOffset = (line.length - 1) * stepSpacing;
            const marchDist = totalLen + tailOffset;
            const marchDur = Math.max(3600, marchDist / 0.14);

            line.forEach(p => {
                p.el.classList.add('conga-dancing');
                setResting(p, false);
            });

            const docW = document.body.scrollWidth;
            const docH = document.body.scrollHeight;
            await rafTween(marchDur, progress => {
                const headDist = marchDist * progress;
                line.forEach((p, idx) => {
                    const d = Math.max(0, Math.min(totalLen, headDist - idx * stepSpacing));
                    const pt = samplePolyline(route, d);
                    const px = Math.max(16, Math.min(docW - p.cfg.size - 16, pt.x - p.cfg.size / 2));
                    const py = Math.max(16, Math.min(docH - p.cfg.size - 16, pt.y - p.cfg.size * 0.42));
                    faceDir(p, pt.dir);
                    setPos(p, px, py);

                    if (idx === 0 && pt.slotEl !== st.activeSlotEl) {
                        if (st.activeSlotEl && st.activeSlotEl.classList) {
                            st.activeSlotEl.classList.remove('sleep-conga-slot');
                        }
                        st.activeSlotEl = pt.slotEl;
                        if (st.activeSlotEl && st.activeSlotEl.classList) {
                            st.activeSlotEl.classList.add('sleep-conga-slot');
                        }
                    }
                });
            }, leader);

            lastCongaAt = Date.now();
            return true;
        } finally {
            abortConga();
            lastCongaAt = Date.now();
        }
    }

    function restoreActivePacing() {
        activePacingRestores.forEach((origChecked, toggle) => {
            try {
                if (toggle && toggle.checked !== origChecked) {
                    toggle.checked = origChecked;
                    if (typeof toggleLabPacingMode === 'function') {
                        toggleLabPacingMode(origChecked, false);
                    }
                }
            } catch (e) {}
            const card = toggle && toggle.closest ? toggle.closest('#widgetPacingCard') : null;
            if (card) card.classList.remove('hh-pacing-pulse');
        });
        activePacingRestores.clear();
    }

    function _cleanupTetrisState(st) {
        if (!st) return;
        try {
            if (st.overlay && st.overlay.parentElement) st.overlay.parentElement.removeChild(st.overlay);
            if (st.grid) st.grid.classList.remove('hh-tetris-active');
            if (st.bubble && st.bubble.parentElement) st.bubble.parentElement.removeChild(st.bubble);
        } catch (e) {}
        activeTetrisStates.delete(st);
    }

    function restoreActiveTetris() {
        Array.from(activeTetrisStates).forEach(_cleanupTetrisState);
        activeTetrisStates.clear();
    }

    // Ёжик подходит к «Темпу сдачи лаб» и переключает ползунок «Нужно сейчас» ↔ «Всего сдать».
    async function doToggleLabPacing(h) {
        const card = document.getElementById('widgetPacingCard');
        const toggle = document.getElementById('pacingModeToggle');
        if (!card || !toggle || card.offsetParent === null || busyWidgets.has(card.id)) return;
        const tr = toggle.getBoundingClientRect();
        if (tr.width <= 0 || tr.height <= 0) return;

        busyWidgets.set(card.id, h);
        const origChecked = !!toggle.checked;
        activePacingRestores.set(toggle, origChecked);

        try {
            const targetX = tr.left + window.scrollX - h.cfg.size * 0.72;
            const targetY = tr.top + window.scrollY + tr.height / 2 - h.cfg.size * 0.55;
            const clampedX = Math.max(8, Math.min(window.scrollX + window.innerWidth - h.cfg.size - 8, targetX));
            await moveTo(h, clampedX, targetY, calcDuration(Math.hypot(clampedX - h.x, targetY - h.y)));
            if (h.cancelled) return;

            setResting(h, true);
            faceDir(h, tr.left + window.scrollX > h.x ? 1 : -1);
            await sleep(280);
            if (h.cancelled) return;

            const flip = (val) => {
                toggle.checked = val;
                if (typeof toggleLabPacingMode === 'function') {
                    toggleLabPacingMode(val, false);
                } else {
                    toggle.dispatchEvent(new Event('change', { bubbles: true }));
                }
                card.classList.remove('hh-pacing-pulse');
                void card.offsetWidth;
                card.classList.add('hh-pacing-pulse');
            };

            // Переключаем ползунок в противоположный режим с прыжком.
            h.el.classList.remove('hh-pacing-boop');
            void h.el.offsetWidth;
            h.el.classList.add('hh-pacing-boop');
            flip(!origChecked);
            spawnSparkNear(card);
            await sleep(1700);
            if (h.cancelled) return;

            // Возвращаем ползунок обратно в исходный режим.
            h.el.classList.remove('hh-pacing-boop');
            void h.el.offsetWidth;
            h.el.classList.add('hh-pacing-boop');
            flip(origChecked);
            await sleep(450);
        } finally {
            h.el.classList.remove('hh-pacing-boop');
            card.classList.remove('hh-pacing-pulse');
            if (activePacingRestores.has(toggle)) {
                try {
                    if (toggle.checked !== origChecked) {
                        toggle.checked = origChecked;
                        if (typeof toggleLabPacingMode === 'function') toggleLabPacingMode(origChecked, false);
                    }
                } catch (e) {}
                activePacingRestores.delete(toggle);
            }
            if (busyWidgets.get(card.id) === h) busyWidgets.delete(card.id);
            setResting(h, true);
        }
    }

    // Ёжик подходит к «Мини-календарю» и играет в тетрис днями календаря.
    async function doMiniCalTetris(h) {
        const card = document.getElementById('widgetMiniCalCard');
        const grid = card ? card.querySelector('.mini-cal-grid') : null;
        if (!card || !grid || card.offsetParent === null || busyWidgets.has(card.id)) return;
        const initialGr = grid.getBoundingClientRect();
        if (initialGr.width < 120 || initialGr.height < 100) return;

        const dayCells = Array.from(grid.querySelectorAll('.mini-cal-day:not(.mini-cal-empty)'));
        if (dayCells.length < 14) return;

        busyWidgets.set(card.id, h);
        const st = { grid, overlay: null, bubble: null };
        activeTetrisStates.add(st);

        try {
            const targetX = initialGr.left + window.scrollX - h.cfg.size - 4;
            const targetY = initialGr.bottom + window.scrollY - h.cfg.size;
            const clampedX = Math.max(8, Math.min(window.scrollX + window.innerWidth - h.cfg.size - 8, targetX));
            await moveTo(h, clampedX, targetY, calcDuration(Math.hypot(clampedX - h.x, targetY - h.y)));
            if (h.cancelled) return;

            const gr = grid.getBoundingClientRect();
            if (gr.width < 120 || gr.height < 100) return;

            setResting(h, true);
            h.el.classList.add('sitting');
            faceDir(h, gr.left + window.scrollX > h.x ? 1 : -1);

            const cols = 7;
            const gap = 2;

            // Строим реальную карту ячеек месяца (без пустых клеток до 1 числа
            // и без пустого пространства после последнего дня месяца).
            const cellRects = dayCells.map(el => {
                const r = el.getBoundingClientRect();
                const num = (el.textContent || '').trim().replace(/\D+/g, '') || '1';
                return {
                    left: r.left - gr.left,
                    top: r.top - gr.top,
                    w: r.width,
                    h: r.height,
                    cx: r.left - gr.left + r.width / 2,
                    num,
                };
            });

            // Группируем реальные дни по строкам календаря.
            const rowBuckets = [];
            cellRects.forEach(c => {
                let bucket = rowBuckets.find(b => Math.abs(b.top - c.top) < 8);
                if (!bucket) {
                    bucket = { top: c.top, cells: [] };
                    rowBuckets.push(bucket);
                }
                bucket.cells.push(c);
            });
            rowBuckets.sort((a, b) => a.top - b.top);
            if (rowBuckets.length < 2) return;

            const colWidth = gr.width / cols;
            const slotMap = new Map(); // "r:c" -> { left, top, w, h, num }
            rowBuckets.forEach((b, rIdx) => {
                b.cells.forEach(c => {
                    const col = Math.max(0, Math.min(cols - 1, Math.floor(c.cx / colWidth)));
                    slotMap.set(`${rIdx}:${col}`, c);
                });
            });

            // Самая нижняя допустимая строка для каждой колонки:
            // на ПН-ЧТ это ряд с 28-31, на ПТ-ВС — ряд выше (25-27), без пустоты.
            const floorRowByCol = new Array(cols).fill(-1);
            for (let c = 0; c < cols; c++) {
                let floor = -1;
                for (let rIdx = 0; rIdx < rowBuckets.length; rIdx++) {
                    if (slotMap.has(`${rIdx}:${c}`)) floor = rIdx;
                }
                floorRowByCol[c] = floor;
            }

            // Список существующих колонок в каждой строке (для честной очистки линии).
            const rowValidCols = rowBuckets.map((_, rIdx) => {
                const list = [];
                for (let c = 0; c < cols; c++) {
                    if (slotMap.has(`${rIdx}:${c}`)) list.push(c);
                }
                return list;
            });

            const overlay = document.createElement('div');
            overlay.className = 'hh-tetris-overlay';
            grid.classList.add('hh-tetris-active');
            grid.appendChild(overlay);
            st.overlay = overlay;

            const dayNums = cellRects.map(c => c.num);
            const pickDay = (idx) => dayNums[idx % dayNums.length];
            const lastFullRow = (() => {
                for (let rIdx = rowBuckets.length - 1; rIdx >= 0; rIdx--) {
                    if (rowValidCols[rIdx].length === cols) return rIdx;
                }
                return rowBuckets.length - 1;
            })();
            const cellH = (rowBuckets[lastFullRow].cells[0] && rowBuckets[lastFullRow].cells[0].h) || 28;

            const occupied = new Set(); // "r:c" уже занятых блоков
            const canPlaceAt = (cells, col, row) => cells.every(([cx, cy]) => {
                const rr = row + cy;
                const cc = col + cx;
                return (
                    cc >= 0 && cc < cols
                    && rr <= floorRowByCol[cc]
                    && slotMap.has(`${rr}:${cc}`)
                    && !occupied.has(`${rr}:${cc}`)
                );
            });

            // Находит самую верхнюю валидную строку старта фигуры.
            const firstValidRow = (cells, col) => {
                for (let rIdx = 0; rIdx < rowBuckets.length; rIdx++) {
                    if (canPlaceAt(cells, col, rIdx)) return rIdx;
                }
                return -1;
            };

            // Считает реальную строку приземления с учётом пола каждой колонки
            // и уже упавших блоков (фигура падает до упора, включая 28-31).
            const computeDropRow = (cells, col, startRow) => {
                let r = startRow;
                while (canPlaceAt(cells, col, r + 1)) r++;
                return r;
            };

            // Сценарии игры в тетрис: каждый раз выбирается другой (без повтора подряд),
            // все учитывают реальную форму месяца (floorRowByCol) и не заходят в пустоту.
            const lastRowIdx = rowBuckets.length - 1;
            const bottomCols = rowValidCols[lastRowIdx] || [];
            const higherCols = [];
            for (let c = 0; c < cols; c++) {
                if (floorRowByCol[c] >= 0 && floorRowByCol[c] < lastRowIdx) higherCols.push(c);
            }
            const rightStart = higherCols.length >= 2
                ? higherCols[0]
                : (cols >= 6 ? 4 : Math.max(0, cols - 2));
            const rightSpan = higherCols.length >= 3 ? 3 : 2;
            const makeHoriz = (len) => Array.from({ length: len }, (_, i) => [i, 0]);
            const splitBottomChunks = (colList, maxLen = 3) => {
                const chunks = [];
                for (let i = 0; i < colList.length; i++) {
                    const start = colList[i];
                    let end = start;
                    while (
                        i + 1 < colList.length
                        && colList[i + 1] === end + 1
                        && (end - start + 1) < maxLen
                    ) {
                        end = colList[++i];
                    }
                    chunks.push({ start, len: end - start + 1 });
                }
                return chunks;
            };
            const bottomChunks = splitBottomChunks(bottomCols, 3);
            const makeFillPieces = (chunks, tones, addVerticalTail) => chunks.map((ch, idx) => {
                const cells = makeHoriz(ch.len);
                if (addVerticalTail && ch.len === 1) cells.push([0, -1]);
                return {
                    tone: tones[idx % tones.length],
                    cells,
                    startCol: Math.min(cols - ch.len, ch.start + (ch.start === 0 ? 1 : 0)),
                    targetCol: ch.start,
                };
            });

            const scenarioDefs = [
                {
                    name: 'classic',
                    startBubble: '🎮 Тетрис!',
                    clearBubble: '✨ Линия!',
                    stepMs: 155,
                    pieces: [
                        ...makeFillPieces(bottomChunks, ['tone-1', 'tone-2', 'tone-3'], true),
                        {
                            tone: 'tone-3',
                            cells: [[0, 0], [1, 0], [1, -1]], // L: садится на ПТ-СБ выше пустоты
                            startCol: Math.min(cols - 2, rightStart),
                            targetCol: Math.min(cols - 2, rightStart),
                        },
                        {
                            tone: 'tone-4',
                            cells: [[0, 0], [1, 0], [2, 0], [1, -1]], // T: приземляется сверху
                            startCol: 1,
                            targetCol: 0,
                        },
                    ],
                },
                {
                    name: 'combo',
                    startBubble: '⚡ Комбо!',
                    clearBubble: '🔥 Двойная!',
                    stepMs: 130,
                    pieces: [
                        // Быстро собираем самую нижнюю неполную строку (например, 28-31).
                        ...makeFillPieces(bottomChunks, ['tone-1', 'tone-3', 'tone-2'], false),
                        // Если справа есть ступенька выше пустоты, кладём туда планку; иначе не мешаем 2-й линии.
                        ...(higherCols.length > 0
                            ? [{
                                tone: 'tone-4',
                                cells: makeHoriz(rightSpan),
                                startCol: Math.min(cols - rightSpan, rightStart),
                                targetCol: Math.min(cols - rightSpan, rightStart),
                            }]
                            : []),
                        ...(bottomCols.length >= 4
                            ? [{
                                tone: 'tone-2',
                                cells: makeHoriz(Math.min(4, bottomCols.length)),
                                startCol: Math.min(cols - Math.min(4, bottomCols.length), bottomCols[0] + 1),
                                targetCol: bottomCols[0],
                            }]
                            : makeFillPieces(bottomChunks, ['tone-2', 'tone-4', 'tone-1'], false)),
                        ...(bottomCols.length > 4
                            ? [{
                                tone: 'tone-1',
                                cells: makeHoriz(bottomCols.length - 4),
                                startCol: bottomCols[4],
                                targetCol: bottomCols[4],
                            }]
                            : []),
                    ],
                },
                {
                    name: 'spin',
                    startBubble: '🔄 Кручу!',
                    clearBubble: '💫 Красота!',
                    stepMs: 145,
                    pieces: [
                        {
                            tone: 'tone-1',
                            cells: [[0, 0], [0, -1], [0, -2]], // вертикальная I-3
                            rotateTo: [[0, 0], [1, 0], [2, 0]], // поворачивается в горизонталь
                            rotateAtStep: 1,
                            startCol: 1,
                            targetCol: bottomCols.length >= 3 ? bottomCols[0] : 0,
                        },
                        {
                            tone: 'tone-2',
                            cells: [[0, 0], [1, 0], [0, -1], [1, -1]], // квадрат 2×2 выше пустоты
                            startCol: Math.min(cols - 2, rightStart),
                            targetCol: Math.min(cols - 2, rightStart),
                        },
                        {
                            tone: 'tone-3',
                            cells: [[0, 0], [0, -1], [0, -2], [1, 0]], // вертикальная L
                            rotateTo: [[0, 0], [1, 0], [2, 0], [2, -1]], // раскладывается в плоскую L
                            rotateAtStep: 1,
                            startCol: 0,
                            targetCol: 0,
                        },
                        {
                            tone: 'tone-4',
                            cells: [[0, 0], [1, 0], [1, -1], [2, -1]], // S-фигура
                            rotateTo: [[0, 0], [0, -1], [1, -1], [1, -2]], // поворот в вертикаль
                            rotateAtStep: 1,
                            startCol: Math.min(cols - 3, 2),
                            targetCol: Math.min(cols - 2, 3),
                        },
                    ],
                },
                {
                    name: 'speedrun',
                    startBubble: '⏱ Спидран!',
                    clearBubble: '🚀 Рекорд!',
                    stepMs: 92,
                    pieces: [
                        ...makeFillPieces(splitBottomChunks(bottomCols, 2), ['tone-1', 'tone-4', 'tone-2', 'tone-3'], false),
                        {
                            tone: 'tone-3',
                            cells: [[0, 0], [1, 0], [0, -1], [1, -1]], // 2×2 на ПТ-СБ
                            startCol: Math.min(cols - 2, rightStart),
                            targetCol: Math.min(cols - 2, rightStart),
                        },
                        {
                            tone: 'tone-2',
                            cells: [[0, 0], [1, 0], [2, 0], [0, -1]], // J
                            startCol: 1,
                            targetCol: 0,
                        },
                        {
                            tone: 'tone-1',
                            cells: [[0, 0], [1, 0], [2, 0], [1, -1]], // T
                            startCol: Math.min(cols - 3, 3),
                            targetCol: Math.min(cols - 3, 3),
                        },
                    ],
                },
                {
                    name: 'zen',
                    startBubble: '🧩 Дзен...',
                    clearBubble: '😌 Идеально',
                    stepMs: 205,
                    pieces: [
                        {
                            tone: 'tone-3',
                            cells: [[0, 0], [1, 0], [0, -1]], // маленькая L слева
                            startCol: 0,
                            targetCol: 0,
                        },
                        {
                            tone: 'tone-4',
                            cells: [[0, 0], [1, 0], [1, -1]], // зеркальная J рядом
                            startCol: Math.min(cols - 2, 2),
                            targetCol: Math.min(cols - 2, 2),
                        },
                        {
                            tone: 'tone-1',
                            cells: makeHoriz(rightSpan), // аккуратно над пустотой
                            startCol: Math.min(cols - rightSpan, rightStart),
                            targetCol: Math.min(cols - rightSpan, rightStart),
                        },
                        {
                            tone: 'tone-2',
                            cells: [[0, 0], [1, 0], [0, -1], [1, -1]], // 2×2 в центр
                            startCol: 1,
                            targetCol: 1,
                        },
                    ],
                },
            ];

            let scenarioIdx = Math.floor(Math.random() * scenarioDefs.length);
            if (scenarioDefs.length > 1 && scenarioIdx === lastTetrisScenarioIdx) {
                scenarioIdx = (scenarioIdx + 1 + Math.floor(Math.random() * (scenarioDefs.length - 1))) % scenarioDefs.length;
            }
            lastTetrisScenarioIdx = scenarioIdx;
            const scenario = scenarioDefs[scenarioIdx];
            const pieces = scenario.pieces;
            const stepMs = scenario.stepMs;
            let clearedCount = 0;

            let dayCursor = 0;
            const placedByRow = new Map();

            const clearFullRows = async () => {
                const fullRows = [];
                for (let rIdx = rowBuckets.length - 1; rIdx >= 0; rIdx--) {
                    const vCols = rowValidCols[rIdx];
                    if (vCols.length === 0) continue;
                    const items = placedByRow.get(rIdx) || [];
                    if (items.length >= vCols.length) fullRows.push(rIdx);
                }
                if (!fullRows.length) return;

                await sleep(180);
                if (h.cancelled) return;
                fullRows.forEach(rIdx => {
                    (placedByRow.get(rIdx) || []).forEach(item => item.el.classList.add('hh-tetris-flash'));
                });
                h.el.classList.remove('hh-pacing-boop');
                void h.el.offsetWidth;
                h.el.classList.add('hh-pacing-boop');
                clearedCount += fullRows.length;
                for (let k = 0; k < 4; k++) spawnSparkNear(card);
                await sleep(460);

                // Удаляем очищенные строки и пересобираем карту занятых клеток.
                fullRows.forEach(rIdx => {
                    (placedByRow.get(rIdx) || []).forEach(item => {
                        if (item.el.parentElement) item.el.parentElement.removeChild(item.el);
                        occupied.delete(`${rIdx}:${item.col}`);
                    });
                    placedByRow.set(rIdx, []);
                });

                // Гравитация сверху вниз: блоки падают только в существующие свободные клетки.
                const sortedRows = Array.from(placedByRow.keys()).sort((a, b) => b - a);
                sortedRows.forEach(rIdx => {
                    const items = placedByRow.get(rIdx) || [];
                    if (!items.length) return;
                    const stay = [];
                    items.forEach(item => {
                        let dst = rIdx;
                        while (
                            dst + 1 <= floorRowByCol[item.col]
                            && slotMap.has(`${dst + 1}:${item.col}`)
                            && !occupied.has(`${dst + 1}:${item.col}`)
                        ) {
                            dst++;
                        }
                        if (dst !== rIdx) {
                            occupied.delete(`${rIdx}:${item.col}`);
                            occupied.add(`${dst}:${item.col}`);
                            const dstSlot = slotMap.get(`${dst}:${item.col}`);
                            if (dstSlot) {
                                item.el.style.top = (dstSlot.top + gap / 2).toFixed(1) + 'px';
                            } else {
                                const topPx = parseFloat(item.el.style.top || '0');
                                item.el.style.top = (topPx + cellH * (dst - rIdx)).toFixed(1) + 'px';
                            }
                            if (!placedByRow.has(dst)) placedByRow.set(dst, []);
                            placedByRow.get(dst).push(item);
                        } else {
                            stay.push(item);
                        }
                    });
                    placedByRow.set(rIdx, stay);
                });
            };

            for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
                if (h.cancelled) return;
                const pc = pieces[pIdx];
                let activeCells = pc.cells;
                let rotated = false;
                let startCol = pc.startCol;
                let curRow = firstValidRow(activeCells, startCol);
                if (curRow < 0) {
                    startCol = pc.targetCol;
                    curRow = firstValidRow(activeCells, startCol);
                    if (curRow < 0) continue;
                }

                const blocks = activeCells.map(([cx, cy]) => {
                    const b = document.createElement('div');
                    b.className = `hh-tetris-block ${pc.tone}`;
                    b.textContent = pickDay(dayCursor++);
                    overlay.appendChild(b);
                    return { el: b, cx, cy };
                });

                const placeAt = (col, row) => {
                    blocks.forEach(bl => {
                        const slot = slotMap.get(`${row + bl.cy}:${col + bl.cx}`);
                        if (!slot) return;
                        bl.el.style.width = Math.max(12, slot.w - gap) + 'px';
                        bl.el.style.height = Math.max(12, slot.h - gap) + 'px';
                        bl.el.style.left = (slot.left + gap / 2).toFixed(1) + 'px';
                        bl.el.style.top = (slot.top + gap / 2).toFixed(1) + 'px';
                    });
                };

                const tryRotate = (col, row) => {
                    if (rotated || !pc.rotateTo || pc.rotateTo.length !== blocks.length) return false;
                    if (!canPlaceAt(pc.rotateTo, col, row)) return false;
                    activeCells = pc.rotateTo;
                    blocks.forEach((bl, idx) => {
                        bl.cx = activeCells[idx][0];
                        bl.cy = activeCells[idx][1];
                    });
                    rotated = true;
                    return true;
                };

                let curCol = startCol;
                placeAt(curCol, curRow);
                await sleep(Math.max(110, stepMs + 15));

                // Спускаем фигуру по шагам до настоящего упора (включая 28-31).
                let stepNum = 0;
                const dropTarget = computeDropRow(activeCells, pc.targetCol, curRow);
                while (curRow < Math.max(dropTarget, computeDropRow(activeCells, curCol, curRow))) {
                    if (h.cancelled) return;
                    stepNum++;
                    const nextRow = curRow + 1;
                    if (!rotated && pc.rotateTo && stepNum >= (pc.rotateAtStep || 1)) {
                        const rotCol = canPlaceAt(pc.rotateTo, pc.targetCol, curRow) ? pc.targetCol : curCol;
                        if (tryRotate(rotCol, curRow)) {
                            curCol = rotCol;
                            placeAt(curCol, curRow);
                            await sleep(Math.max(100, stepMs));
                            continue;
                        }
                    }
                    const wantShift = curCol !== pc.targetCol && nextRow >= 1;
                    if (wantShift && canPlaceAt(activeCells, pc.targetCol, nextRow)) {
                        curCol = pc.targetCol;
                        curRow = nextRow;
                    } else if (curCol === pc.targetCol && canPlaceAt(activeCells, curCol, nextRow)) {
                        curRow = nextRow;
                    } else if (canPlaceAt(activeCells, curCol, nextRow)) {
                        curRow = nextRow;
                    } else if (canPlaceAt(activeCells, pc.targetCol, nextRow)) {
                        curCol = pc.targetCol;
                        curRow = nextRow;
                    } else {
                        break;
                    }
                    placeAt(curCol, curRow);
                    await sleep(stepMs, h);
                    if (h.cancelled) return;
                }
                if (h.cancelled) return;

                // Финальный сдвиг и допадение до упора.
                if (curCol !== pc.targetCol && canPlaceAt(activeCells, pc.targetCol, curRow)) {
                    curCol = pc.targetCol;
                    placeAt(curCol, curRow);
                    await sleep(Math.max(85, Math.round(stepMs * 0.7)), h);
                    if (h.cancelled) return;
                }
                while (canPlaceAt(activeCells, curCol, curRow + 1)) {
                    if (h.cancelled) return;
                    curRow++;
                    placeAt(curCol, curRow);
                    await sleep(Math.max(85, Math.round(stepMs * 0.85)), h);
                    if (h.cancelled) return;
                }

                blocks.forEach(bl => {
                    const rr = curRow + bl.cy;
                    const cc = curCol + bl.cx;
                    occupied.add(`${rr}:${cc}`);
                    if (!placedByRow.has(rr)) placedByRow.set(rr, []);
                    placedByRow.get(rr).push({ el: bl.el, col: cc });
                });

                await clearFullRows();
                if (h.cancelled) return;
                await sleep(Math.max(120, Math.round(stepMs * 1.2)), h);
            }

            if (!h.cancelled) await sleep(700, h);
        } finally {
            h.el.classList.remove('sitting', 'hh-pacing-boop');
            _cleanupTetrisState(st);
            if (busyWidgets.get(card.id) === h) busyWidgets.delete(card.id);
            setResting(h, true);
        }
    }

    async function doIdle(h) {
        const sit = Math.random() < 0.5;

        if (sit) {
            setResting(h, true);
            h.el.classList.add('sitting');
            try {
                await sleep(800, h);
                if (h.cancelled) return;

                const sitTime = 4000 + Math.random() * 3000;
                const scratchChance = Math.random() < 0.6;

                if (scratchChance) {
                    await sleep(1000, h);
                    if (h.cancelled) return;
                    h.el.classList.add('scratching');
                    await sleep(1500, h);
                    h.el.classList.remove('scratching');
                    if (h.cancelled) return;
                    await sleep(sitTime - 2500, h);
                } else {
                    await sleep(sitTime, h);
                }
                if (h.cancelled) return;

                h.el.classList.remove('sitting');
                await sleep(800, h);
            } finally {
                h.el.classList.remove('sitting', 'scratching');
                if (!h.cancelled) setResting(h, false);
            }
        } else {
            const actions = ['sniff', 'look_around'];
            const action = actions[Math.floor(Math.random() * actions.length)];
            h.el.classList.add('idle-' + action);
            setResting(h, true);
            try {
                await sleep(2000 + Math.random() * 2000, h);
            } finally {
                h.el.classList.remove('idle-' + action);
                if (!h.cancelled) setResting(h, false);
            }
        }
    }

    async function wander(h) {
        const points = [];
        let curX = h.x;
        let curY = h.y;

        for (let i = 0; i < 3; i++) {
            const angle = Math.random() * Math.PI * 2;
            const dist = 80 + Math.random() * 200;
            let nextX = curX + Math.cos(angle) * dist;
            let nextY = curY + Math.sin(angle) * dist;

            const margin = 30;
            nextX = Math.max(margin, Math.min(document.body.scrollWidth - h.cfg.size - margin, nextX));
            nextY = Math.max(margin, Math.min(document.body.scrollHeight - h.cfg.size - margin, nextY));

            points.push({x: nextX, y: nextY});
            curX = nextX;
            curY = nextY;
        }

        for (const pt of points) {
            if (h.cancelled) return;
            const dist = Math.hypot(pt.x - h.x, pt.y - h.y);
            await moveTo(h, pt.x, pt.y, calcDuration(dist));
            if (h.cancelled) return;

            if (Math.random() < 0.3) {
                setResting(h, true);
                await sleep(300 + Math.random() * 700, h);
                if (h.cancelled) return;
            }
        }
        setResting(h, true);
        if (!h.cancelled) await sleep(200 + Math.random() * 500, h);
    }

    // ============================================================
    //  ЦИКЛ ЖИЗНИ
    // ============================================================

    async function liveLoop(h, edge) {
        // Номер поколения: старый цикл, проснувшийся после await,
        // не должен продолжать работу, если уже запущен новый.
        const gen = h.loopGeneration = (h.loopGeneration || 0) + 1;
        setResting(h, false);
        await enterFromEdge(h, edge);
        if (h.cancelled || h.loopGeneration !== gen) return;

        while (!h.cancelled && running) {
            if (isDarkOrNightMode()) attachFirefly(h);
            else detachFirefly(h);

            if (congaState && congaState.phase === 'gathering') {
                const joined = await joinCongaIfGathering(h);
                if (joined) {
                    if (h.cancelled || h.loopGeneration !== gen || !running) return;
                    await sleep(300 + Math.random() * 500);
                    continue;
                }
            }

            if (getPeekableModal()) {
                if (Math.random() < 0.72) {
                    await doEdgePeek(h);
                } else {
                    await doIdle(h);
                }
                if (h.cancelled || h.loopGeneration !== gen || !running) return;
                await sleep(500 + Math.random() * 900);
                continue;
            }

            if (canStartConga() && Math.random() < 0.4) {
                await maybeRunCongaDance(h);
                if (h.cancelled || h.loopGeneration !== gen || !running) return;
                await sleep(400 + Math.random() * 700);
                continue;
            }

            const rnd = Math.random();

            if (rnd < 0.05) {
                await doCalendarJump(h);
            } else if (rnd < 0.10) {
                await doGnawWidget(h);
            } else if (rnd < 0.15) {
                await doHangOnWidget(h);
            } else if (rnd < 0.20) {
                await doSlideDiagram(h);
            } else if (rnd < 0.25) {
                await doStealCursor(h);
            } else if (rnd < 0.30) {
                await doMischiefFriends(h);
            } else if (rnd < 0.35) {
                await doMischiefTeachers(h);
            } else if (rnd < 0.39) {
                await doMischiefGroup(h);
            } else if (rnd < 0.43) {
                await doMischiefNotes(h);
            } else if (rnd < 0.48) {
                await doWeatherEmoji(h);
            } else if (rnd < 0.53) {
                await doWeatherReaction(h);
            } else if (rnd < 0.58) {
                await doRunOnChart(h);
            } else if (rnd < 0.67) {
                await doCurlSleep(h);
            } else if (rnd < 0.73) {
                await doEdgePeek(h);
            } else if (rnd < 0.78) {
                await doGreetLogo(h);
            } else if (rnd < 0.84) {
                await doToggleLabPacing(h);
            } else if (rnd < 0.90) {
                await doMiniCalTetris(h);
            } else if (rnd < 0.95) {
                await doIdle(h);
            } else {
                await wander(h);
            }

            if (h.cancelled || h.loopGeneration !== gen || !running) return;
            await sleep(300 + Math.random() * 800);
            if (h.cancelled || h.loopGeneration !== gen || !running) return;
        }
    }

    // ============================================================
    //  СТАРТ / СТОП
    // ============================================================

    function clearSpawnTimers() {
        spawnTimers.forEach(t => clearTimeout(t));
        spawnTimers = [];
    }

    function getActivePack() {
        return window.innerWidth < 700 ? PACK.slice(0, 3) : PACK;
    }

    function computeEdgeStart(cfg, edge) {
        if (edge === 'left') {
            return { x: -cfg.size, y: window.scrollY + Math.random() * window.innerHeight };
        }
        if (edge === 'right') {
            return { x: window.innerWidth, y: window.scrollY + Math.random() * window.innerHeight };
        }
        if (edge === 'top') {
            return { x: Math.random() * window.innerWidth, y: window.scrollY - cfg.size };
        }
        return { x: Math.random() * window.innerWidth, y: window.scrollY + window.innerHeight };
    }

    function schedulePackFrom(startIdx, initialDelayMs) {
        clearSpawnTimers();
        const activePack = getActivePack();
        const edges = ['left', 'right', 'top', 'bottom'];

        for (let i = startIdx; i < activePack.length; i++) {
            const cfg = activePack[i];
            const delay = initialDelayMs + (i - startIdx) * SPAWN_STEP_MS;
            const tid = setTimeout(() => {
                if (!running) return;
                const edge = edges[Math.floor(Math.random() * edges.length)];
                const pos = computeEdgeStart(cfg, edge);
                const hh = spawnHedgehog(cfg, pos.x, pos.y);
                hhs.push(hh);
                liveLoop(hh, edge);
            }, delay);
            spawnTimers.push(tid);
        }
    }

    let _stopCleanupTimer = null;
    let _destroyStageTimer = null;
    let _dyingHedgehogs = [];

    function _flushDyingHedgehogs() {
        if (_stopCleanupTimer) { clearTimeout(_stopCleanupTimer); _stopCleanupTimer = null; }
        if (_dyingHedgehogs.length) {
            const batch = _dyingHedgehogs.slice();
            _dyingHedgehogs = [];
            batch.forEach(h => {
                if (h.el && h.el.parentElement) h.el.parentElement.removeChild(h.el);
            });
        }
    }

    function startSleepMode() {
        if (running) return;
        _flushDyingHedgehogs();
        if (_destroyStageTimer) { clearTimeout(_destroyStageTimer); _destroyStageTimer = null; }
        running = true;
        sleepStartedAt = Date.now();
        lastCongaAt = 0;
        congaState = null;
        busyWidgets.clear();
        busyElements.clear();
        rotatedCharts.clear();
        clearAllFireflyGlows();
        originalValues.groupSelect = null;
        originalValues.notesWidgetText = null;
        originalValues.friendState = null;
        originalValues.teacherState = null;
        fakeCursorEl = null;

        try {
            ensureStage();
            hhs = [];
            startCollisionLoop();
            schedulePackFrom(0, 0);
            document.addEventListener('visibilitychange', onVisibilityChange);
        } catch (e) {
            console.error('[sleep] start failed', e);
            // stopSleepMode сам сбросит running и уберёт сцену/обработчики;
            // если сбросить running заранее, он выйдет по guard и всё утечёт.
            try { stopSleepMode(); } catch (e2) {}
        }
    }

    function stopSleepMode() {
        if (!running) return;
        running = false;
        clearSpawnTimers();
        _cancelAllSleeps();
        abortConga();
        stopFireflyLoop();
        clearAllFireflyGlows();
        _clearSleepVisualEffects();
        busyWidgets.clear();
        busyElements.clear();

        if (collisionTimer) { clearInterval(collisionTimer); collisionTimer = null; }

        document.body.classList.remove('cursor-hidden');
        if (fakeCursorEl && fakeCursorEl.parentElement) fakeCursorEl.remove();
        fakeCursorEl = null;

        restoreActivePoems();
        restoreActivePacing();
        restoreActiveTetris();
        restoreGlobalState();

        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }

        hhs.forEach(h => {
            h.cancelled = true;
            h.peeking = false;
            h.inConga = false;
            clearBumpState(h);
            if (h.heldWidget) { releaseWidget(h.heldWidget); h.heldWidget = null; }
            detachUmbrella(h);
            detachPillow(h);
            h.el.style.clipPath = '';
            h.el.classList.remove('sitting', 'scratching', 'sleeping', 'curled-sleeping', 'blinking', 'conga-dancing', 'bumping', 'catching-breath', 'rolling-down', 'calendar-jumping');
            h.el.style.transition = 'transform .7s cubic-bezier(.3, 0, .7, 1), opacity .7s ease-in';
            const size = h.cfg.size;
            const runLeft = h.x < (window.innerWidth / 2);
            const runToX = runLeft ? -size * 3 : window.innerWidth + size * 3;
            h.el.style.transform = `translate3d(${runToX}px, ${h.y}px, 0)`;
            h.el.style.opacity = '0';
        });

        // Повёрнутые диаграммы возвращаем только здесь — то есть
        // когда пользователь реально проявил активность.
        restoreRotatedCharts();

        if (_stopCleanupTimer) clearTimeout(_stopCleanupTimer);
        _dyingHedgehogs = _dyingHedgehogs.concat(hhs.slice());
        hhs = [];
        _stopCleanupTimer = setTimeout(_flushDyingHedgehogs, 720);

        document.removeEventListener('visibilitychange', onVisibilityChange);
        if (_destroyStageTimer) clearTimeout(_destroyStageTimer);
        _destroyStageTimer = setTimeout(() => {
            _destroyStageTimer = null;
            if (!running) destroyStage();
        }, 800);
    }

    // ============================================================
    //  ВИДИМОСТЬ ВКЛАДКИ
    // ------------------------------------------------------------
    //  Когда вкладка скрывается, браузер замораживает анимации
    //  и setTimeout-ы. Функции doXxx держат записи в busyWidgets /
    //  busyElements и отпускают их в finally. Но если вкладка
    //  скрылась посреди await, finally не выполнится до возврата,
    //  и при возврате новый liveLoop увидит «занято» и пойдёт
    //  отбирать у самого себя. Отсюда «залипшие» виджеты и паузы.
    //  Здесь освобождаем всё вручную.
    // ============================================================

    function onVisibilityChange() {
        if (document.hidden) {
            clearSpawnTimers();
            _cancelAllSleeps();
            abortConga();
            stopFireflyLoop();
            if (collisionTimer) { clearInterval(collisionTimer); collisionTimer = null; }
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
            clearAllFireflyGlows();
            _clearSleepVisualEffects();
            restoreActivePoems();
            restoreActivePacing();
            restoreActiveTetris();
            const old = hhs.slice();
            hhs = [];
            old.forEach(h => {
                h.cancelled = true;
                h.peeking = false;
                h.inConga = false;
                clearBumpState(h);
                if (h.heldWidget) {
                    releaseWidget(h.heldWidget);
                    h.heldWidget = null;
                }
                detachUmbrella(h);
                detachPillow(h);
                h.el.style.clipPath = '';
                h.el.classList.remove('curled-sleeping', 'blinking', 'conga-dancing', 'bumping', 'catching-breath', 'rolling-down', 'calendar-jumping');
                if (h.el.parentElement) h.el.parentElement.removeChild(h.el);
            });

            busyWidgets.clear();
            busyElements.clear();

            // rotation диаграмм НЕ трогаем: пользователь ещё не
            // шевелился, просто вкладку переключил.

            restoreGlobalState();
            document.body.classList.remove('cursor-hidden');
            if (fakeCursorEl && fakeCursorEl.parentElement) fakeCursorEl.remove();
            fakeCursorEl = null;

        } else if (running) {
            // Создаём свежие экземпляры, чтобы старые приостановленные
            // await-корутины никогда не просыпались с h.cancelled === false.
            if (!collisionTimer) startCollisionLoop();
            if (hhs.length < getActivePack().length) {
                schedulePackFrom(hhs.length, SPAWN_STEP_MS);
            }
            if (isDarkOrNightMode()) startFireflyLoop();
        } else if (isSleepModeEnabled()) {
            resetIdleTimer();
        }
    }

    // ============================================================
    //  ДЕТЕКТОР БЕЗДЕЙСТВИЯ
    // ============================================================

    let _sleepEnabledCached = null;
    let _lastIdleResetAt = 0;

    function isSleepModeEnabled() {
        if (typeof showSleepMode === 'boolean') return showSleepMode;
        if (_sleepEnabledCached === null) {
            try {
                _sleepEnabledCached = localStorage.getItem('showSleepMode') !== 'false';
            } catch (e) {
                _sleepEnabledCached = true;
            }
        }
        return _sleepEnabledCached;
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('storage', (e) => {
            if (!e || e.key === 'showSleepMode') _sleepEnabledCached = null;
        });
    }

    function shouldIgnoreWake() {
        if (document.hidden) return true;
        if (document.body.classList.contains('app-locked')) return true;
        const openModals = Array.from(document.querySelectorAll('.modal.show'));
        if (openModals.some(m => m.id !== 'settingsModal' && m.id !== 'moodleModal')) return true;
        const loader = document.getElementById('globalLoader');
        if (loader && loader.style.display === 'flex') return true;
        if (document.body.classList.contains('widget-dragging')) return true;
        return false;
    }

    function resetIdleTimer() {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
        if (!isSleepModeEnabled() || document.hidden) return;
        idleTimer = setTimeout(() => {
            if (shouldIgnoreWake()) { resetIdleTimer(); return; }
            startSleepMode();
        }, IDLE_MS);
    }

    function onUserActivity(ev) {
        if (running) {
            stopSleepMode();
            _lastIdleResetAt = Date.now();
            resetIdleTimer();
            return;
        }
        const now = Date.now();
        if (ev && (ev.type === 'pointermove' || ev.type === 'mousemove' || ev.type === 'scroll')
            && (now - _lastIdleResetAt) < 250) {
            return;
        }
        _lastIdleResetAt = now;
        resetIdleTimer();
    }

    // ============================================================
    //  API
    // ============================================================

    window.startSleepMode = function () { resetIdleTimer(); };
    window.stopSleepMode = function () {
        stopSleepMode();
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    window.isSleepModeEnabled = isSleepModeEnabled;
    window._sleepModeMeta = {
        IDLE_MS,
        SPAWN_STEP_MS,
        CONGA_AFTER_SLEEP_MS,
        getPack: () => PACK.slice(),
        shouldIgnoreWake,
        isDarkOrNightMode,
        getCurrentWeatherInfo
    };

    document.addEventListener('DOMContentLoaded', function () {
        WAKE_EVENTS.forEach(ev => document.addEventListener(ev, onUserActivity, { passive: true }));
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                if (!running && idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
            } else if (!running && isSleepModeEnabled()) {
                resetIdleTimer();
            }
        });
        resetIdleTimer();
    });

})();