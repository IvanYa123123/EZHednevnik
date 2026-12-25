// Модальное окно настроек.
//
// v3.18.0:
//   • Блок «Моя группа» с кнопкой «Изменить» (открывает #groupSetupModal).
//   • updateSettingsGroupValue() обновляет текст в этом блоке.

const SPECIAL_THEME_BASES = ['forest', 'lemon', 'ocean', 'hedgehog', 'southpark', 'anime', 'lavender', 'autumn'];

function isDarkThemeId(id) {
    if (!id) return false;
    return ['dark', 'oled', 'oled-warm', 'oled-matrix', 'oled-rose'].includes(id)
        || (typeof id === 'string' && id.endsWith('-dark'));
}

let specialThemesDarkMode = (() => {
    try {
        const cur = localStorage.getItem('theme') || '';
        if (SPECIAL_THEME_BASES.some(b => cur === `${b}-dark`)) return true;
        return localStorage.getItem('specialThemesDarkMode') === '1';
    } catch (e) {
        return false;
    }
})();

const THEME_NAMES = {
    light: 'Светлая', dark: 'Тёмная', forest: 'Лесная', lemon: 'Лимон', ocean: 'Океан',
    hedgehog: 'Ежики', southpark: 'Южный', anime: 'Сакура', lavender: 'Лаванда', autumn: 'Осень',
    'forest-dark': 'Лесная (тёмная)', 'lemon-dark': 'Лимон (тёмная)', 'ocean-dark': 'Океан (тёмная)',
    'hedgehog-dark': 'Ежики (тёмная)', 'southpark-dark': 'Южный (тёмная)', 'anime-dark': 'Сакура (тёмная)',
    'lavender-dark': 'Лаванда (тёмная)', 'autumn-dark': 'Осень (тёмная)',
    oled: 'OLED Deep', 'oled-warm': 'OLED Warm', 'oled-matrix': 'OLED Emerald', 'oled-rose': 'OLED Rose', custom: 'Своя тема'
};

function syncSpecialThemesModeUI() {
    const btn = document.getElementById('specialThemesModeBtn');
    const lightGrid = document.getElementById('specialThemesLightGrid');
    const darkGrid = document.getElementById('specialThemesDarkGrid');
    if (btn) {
        btn.classList.toggle('is-dark', specialThemesDarkMode);
        btn.title = specialThemesDarkMode
            ? 'Тёмные особые темы — нажмите для светлых'
            : 'Светлые особые темы — нажмите для тёмных';
    }
    if (lightGrid) lightGrid.style.display = specialThemesDarkMode ? 'none' : '';
    if (darkGrid) darkGrid.style.display = specialThemesDarkMode ? '' : 'none';
}

function toggleSpecialThemesMode() {
    specialThemesDarkMode = !specialThemesDarkMode;
    try { localStorage.setItem('specialThemesDarkMode', specialThemesDarkMode ? '1' : '0'); } catch (e) {}
    syncSpecialThemesModeUI();
    if (typeof theme === 'string') {
        const base = theme.endsWith('-dark') ? theme.slice(0, -5) : theme;
        if (SPECIAL_THEME_BASES.includes(base)) {
            setThemeFromSettings(specialThemesDarkMode ? `${base}-dark` : base);
        }
    }
}

function applyDesktopUi() {
    const notifLabel = document.getElementById('settingsNotifEnabledLabel');
    if (notifLabel) {
        notifLabel.textContent = 'Включить уведомления';
    }
}

let _widgetTooltipInitialized = false;
function initWidgetHoverTooltips() {
    if (_widgetTooltipInitialized || typeof document === 'undefined' || !document.body) return;
    const modal = document.getElementById('settingsModal');
    if (!modal || typeof modal.addEventListener !== 'function') return;
    _widgetTooltipInitialized = true;

    let tip = document.getElementById('settingsWidgetTooltip');
    if (!tip) {
        tip = document.createElement('div');
        tip.id = 'settingsWidgetTooltip';
        tip.className = 'settings-widget-tooltip';
        tip.setAttribute('role', 'tooltip');
        tip.hidden = true;
        document.body.appendChild(tip);
    }

    let activeEl = null;
    const hideTip = () => {
        activeEl = null;
        tip.hidden = true;
        tip.classList.remove('is-visible');
    };

    const showTipFor = (targetEl) => {
        const text = targetEl && targetEl.getAttribute('data-widget-hint');
        if (!text) {
            hideTip();
            return;
        }
        activeEl = targetEl;
        tip.textContent = text;
        tip.hidden = false;
        tip.classList.add('is-visible');
        const rect = targetEl.getBoundingClientRect();
        const tipRect = tip.getBoundingClientRect();
        const margin = 8;
        let left = rect.left + Math.max(0, (rect.width - tipRect.width) / 2);
        left = Math.max(margin, Math.min(window.innerWidth - tipRect.width - margin, left));
        let top = rect.top - tipRect.height - margin;
        if (top < margin) {
            top = rect.bottom + margin;
        }
        tip.style.left = `${Math.round(left)}px`;
        tip.style.top = `${Math.round(top)}px`;
    };

    modal.addEventListener('mouseover', (e) => {
        const label = e.target && e.target.closest
            ? e.target.closest('.settings-row-label[data-widget-hint]')
            : null;
        if (!label) return;
        if (label !== activeEl) showTipFor(label);
    });
    modal.addEventListener('mouseout', (e) => {
        if (!activeEl) return;
        const related = e.relatedTarget;
        if (related && activeEl.contains && activeEl.contains(related)) return;
        const nextLabel = related && related.closest
            ? related.closest('.settings-row-label[data-widget-hint]')
            : null;
        if (nextLabel) showTipFor(nextLabel);
        else hideTip();
    });
    modal.addEventListener('scroll', hideTip, true);
    modal.addEventListener('hidden.bs.modal', hideTip);
}

function initSettings() {
    if (typeof migrateLegacyStorageIfNeeded === 'function') {
        migrateLegacyStorageIfNeeded()
            .then(() => {
                if (theme === 'custom' && typeof applyCustomTheme === 'function') {
                    applyCustomTheme();
                }
            })
            .catch(e => console.warn('[settings] migrate failed', e));
    }

    applyDesktopUi();
    applyTheme();
    if (typeof applyFriendsTeachersVisibility === 'function') applyFriendsTeachersVisibility();
    applyWidgetVisibility();
    if (typeof initNotesWidget === 'function') initNotesWidget();
    if (typeof restoreNotesWidgetZone === 'function') restoreNotesWidgetZone();
    if (typeof initWidgetDragAndDrop === 'function') initWidgetDragAndDrop();
    initWidgetHoverTooltips();
    initNotesHoverPopover();
}

function updateCurrentThemeLabel() {
    const el = document.getElementById('currentThemeNameDisplay');
    if (el) {
        let displayName = THEME_NAMES[theme] || theme;
        if (theme === 'custom') {
            const activePresetName = localStorage.getItem('activeCustomPresetName');
            if (activePresetName) {
                displayName = activePresetName;
            }
        }
        el.textContent = displayName;
    }

    document.querySelectorAll('.theme-btn').forEach(btn => {
        const tid = btn.dataset.themeId;
        if (tid === theme) {
            if (theme === 'custom') {
                const activeName = localStorage.getItem('activeCustomPresetName');
                if (activeName) {
                    btn.classList.toggle('active', btn.dataset.presetName === activeName);
                } else {
                    btn.classList.toggle('active', btn.dataset.presetName === undefined);
                }
            } else {
                btn.classList.add('active');
            }
        } else {
            btn.classList.remove('active');
        }
    });
}

function setThemeFromSettings(id) {
    theme = id;
    localStorage.setItem('theme', id);

    if (id === 'custom') {
        // Явный выбор «Активировать свою» снимает подсветку пресета.
        localStorage.removeItem('activeCustomPresetName');
    }

    applyTheme();
    updateCurrentThemeLabel();
    if (typeof theme === 'string' && SPECIAL_THEME_BASES.some(b => theme === `${b}-dark`)) {
        specialThemesDarkMode = true;
    } else if (typeof theme === 'string' && SPECIAL_THEME_BASES.includes(theme)) {
        specialThemesDarkMode = false;
    }
    syncSpecialThemesModeUI();

    if (typeof updateCustomThemePanelVisibility === 'function') updateCustomThemePanelVisibility();

    renderCalendar();
    updateScheduleStatus();
    if (typeof refreshChartsTheme === 'function') refreshChartsTheme();
}

function renderQuickPresets() {
    const grid = document.getElementById('customThemesGrid');
    if (!grid) return;

    const presets = typeof loadCustomThemePresets === 'function' ? loadCustomThemePresets() : [];

    const parts = [
        `<button type="button" class="theme-btn" data-theme-id="custom" onclick="setThemeFromSettings('custom')">🎨 Активировать свою</button>`
    ];
    presets.forEach((p, i) => {
        parts.push(`<button type="button" class="theme-btn" data-theme-id="custom" data-preset-index="${i}" data-preset-name="${escapeHtml(p.name)}" onclick="loadPresetFromSettings(${i})">🖌️ ${escapeHtml(p.name)}</button>`);
    });
    grid.innerHTML = parts.join('');
}

function loadPresetFromSettings(index) {
    const presets = loadCustomThemePresets();
    if (presets[index]) {
        localStorage.setItem('activeCustomPresetName', presets[index].name);
    }
    if (typeof loadPreset === 'function') loadPreset(index);
    updateCurrentThemeLabel();
    if (typeof theme === 'string' && SPECIAL_THEME_BASES.some(b => theme === `${b}-dark`)) {
        specialThemesDarkMode = true;
    } else if (typeof theme === 'string' && SPECIAL_THEME_BASES.includes(theme)) {
        specialThemesDarkMode = false;
    }
    syncSpecialThemesModeUI();
}

function updateSettingsGroupValue() {
    const el = document.getElementById('settingsGroupValue');
    if (!el) return;

    if (typeof isTeacherRole === 'function' && isTeacherRole()) {
        el.textContent = localStorage.getItem('ezhTeacherName') || 'Не выбран';
        return;
    }

    const group = (document.getElementById('groupSelect').value || '').trim();
    const sub = document.getElementById('subgroupSelect').value || '0';

    if (!group) {
        el.textContent = 'Не выбрана';
        return;
    }
    let text = group;
    if (sub === '1') text += ' · 1 подгр.';
    else if (sub === '2') text += ' · 2 подгр.';
    else text += ' · все';
    el.textContent = text;
}

let _autostartBusy = false;
let _fullscreenPrefBusy = false;
let _autostartSupported = false;
let _desktopWindowSupported = false;

function _syncAppSettingsGroupVisibility() {
    const group = document.getElementById('autostartSettingsRow');
    if (group) group.style.display = (_autostartSupported || _desktopWindowSupported) ? '' : 'none';
}

async function refreshAutostartSetting() {
    const row = document.getElementById('autostartToggleRow') || document.getElementById('autostartSettingsRow');
    const toggle = document.getElementById('settingsToggleAutostart');
    const hint = document.getElementById('autostartHint');
    if (!row || !toggle) return;
    try {
        const data = await apiGet('/api/autostart');
        _autostartSupported = !!data.supported;
        row.style.display = _autostartSupported ? '' : 'none';
        if (_autostartSupported) {
            toggle.checked = !!data.enabled;
            if (hint) hint.style.display = 'none';
        }
    } catch (e) {
        _autostartSupported = false;
        row.style.display = 'none';
    }
    _syncAppSettingsGroupVisibility();
}

async function refreshWindowPrefs() {
    const fsRow = document.getElementById('fullscreenToggleRow');
    const fsToggle = document.getElementById('settingsToggleStartFullscreen');
    const meta = document.querySelector('meta[name="ezh-desktop"]');
    const isDesktop = Boolean(meta && meta.getAttribute('content') === '1');
    _desktopWindowSupported = isDesktop;
    if (fsRow) fsRow.style.display = isDesktop ? '' : 'none';
    if (fsToggle && isDesktop) {
        try {
            const data = await apiGet('/api/window_prefs');
            fsToggle.checked = Boolean(data && data.start_fullscreen);
        } catch (e) { /* ignore */ }
    }
    _syncAppSettingsGroupVisibility();
}

async function toggleStartFullscreen(input) {
    if (_fullscreenPrefBusy || !input) return;
    _fullscreenPrefBusy = true;
    input.disabled = true;
    try {
        const data = await apiPost('/api/window_prefs', { start_fullscreen: !!input.checked });
        if (!data || !data.success) throw new Error('window_prefs failed');
        input.checked = !!data.start_fullscreen;
    } catch (e) {
        input.checked = !input.checked;
    } finally {
        input.disabled = false;
        _fullscreenPrefBusy = false;
    }
}

async function toggleDesktopFullscreen() {
    try {
        if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.toggle_fullscreen === 'function') {
            await window.pywebview.api.toggle_fullscreen();
            return true;
        }
    } catch (e) { /* fallback to browser fullscreen */ }
    try {
        if (!document.fullscreenElement && document.documentElement && document.documentElement.requestFullscreen) {
            await document.documentElement.requestFullscreen();
            return true;
        }
        if (document.fullscreenElement && document.exitFullscreen) {
            await document.exitFullscreen();
            return true;
        }
    } catch (e) { /* ignore */ }
    return false;
}



async function toggleAutostart(input) {
    if (_autostartBusy) return;
    const hint = document.getElementById('autostartHint');
    _autostartBusy = true;
    input.disabled = true;
    try {
        const data = await apiPost('/api/autostart', {enabled: !!input.checked});
        if (!data.success) throw new Error('autostart failed');
        input.checked = !!data.enabled;
        if (hint) hint.style.display = 'none';
    } catch (e) {
        input.checked = !input.checked;
        if (hint) {
            hint.textContent = 'Не удалось изменить автозапуск Windows.';
            hint.style.display = '';
        }
    } finally {
        input.disabled = false;
        _autostartBusy = false;
    }
}

let _settingsAppearanceTabListener = null;

function _bindSettingsAppearanceTab(modalEl) {
    if (_settingsAppearanceTabListener) {
        modalEl.removeEventListener('shown.bs.modal', _settingsAppearanceTabListener);
        _settingsAppearanceTabListener = null;
    }
    _settingsAppearanceTabListener = () => {
        _settingsAppearanceTabListener = null;
        const appearanceTab = document.getElementById('tab-appearance-tab');
        if (appearanceTab) {
            bootstrap.Tab.getOrCreateInstance(appearanceTab).show();
        }
    };
    modalEl.addEventListener('shown.bs.modal', _settingsAppearanceTabListener, { once: true });
}

function openSettingsModal(initialTabId) {
    document.getElementById('settingsToggleTeacher').checked  = showTeacher;
    document.getElementById('settingsToggleLocation').checked = showLocation;
    document.getElementById('settingsToggleExpandPairs').checked = expandPairsMode;
    document.getElementById('settingsToggleHideSunday').checked = hideSunday;
    document.getElementById('settingsToggleStatus').checked   = showStatus;
    document.getElementById('settingsToggleSleepMode').checked = showSleepMode;

    // Моя группа
    updateSettingsGroupValue();

    // Формат общих пар
    const sharedPairSelect = document.getElementById('settingsSharedPairFormat');
    if (sharedPairSelect) {
        sharedPairSelect.value = (['time', 'pair_num'].includes(sharedPairFormat))
            ? sharedPairFormat
            : 'time';
    }

    // Базовые виджеты
    document.getElementById('settingsToggleWidgetMiniCal').checked = showWidgetMiniCal;
    document.getElementById('settingsToggleWidgetGlobal').checked  = showWidgetGlobal;
    document.getElementById('settingsToggleWidgetLabs').checked    = showWidgetLabs;
    document.getElementById('settingsToggleWidgetSuggestions').checked = showWidgetSuggestions;
    document.getElementById('settingsToggleWidgetPacing').checked  = showWidgetPacing;
    document.getElementById('settingsToggleWidgetWeather').checked = showWidgetWeather;
    const roomToggle = document.getElementById('settingsToggleWidgetRoom');
    if (roomToggle) roomToggle.checked = showWidgetRoom;
    const teachingLoadToggle = document.getElementById('settingsToggleWidgetTeachingLoad');
    if (teachingLoadToggle) teachingLoadToggle.checked = showWidgetTeachingLoad;
    const roomOccupancyToggle = document.getElementById('settingsToggleWidgetRoomOccupancy');
    if (roomOccupancyToggle) roomOccupancyToggle.checked = showWidgetRoomOccupancy;

    // Заметки 1..10 — компактный ряд кнопок
    renderNotesToggleRow();

    // Pro виджеты
    document.getElementById('settingsToggleWidgetLabsPro').checked = showWidgetLabsPro;
    document.getElementById('settingsToggleWidgetMoodleAvg').checked = showWidgetMoodleAvg;
    document.getElementById('settingsToggleWidgetMoodleSubj').checked = showWidgetMoodleSubj;
    document.getElementById('settingsToggleWidgetAttendance').checked = showWidgetAttendance;

    document.getElementById('settingsToggleSeparateFriendsTeachers').checked = separateFriendsTeachers;
    document.getElementById('settingsToggleFriendsSection').checked  = showFriendsSection;
    document.getElementById('settingsToggleTeachersSection').checked = showTeachersSection;

    document.getElementById('settingsStatusFormat').value    = statusFormat;
    document.getElementById('settingsStatusPrecision').value = statusPrecision;

    document.getElementById('settingsNotifEnabled').checked = notificationsEnabled;
    document.getElementById('settingsNotifAdvance').value   = notificationAdvance;
    document.getElementById('settingsNotifUnit').value      = notificationUnit;

    const notifBeforeEl = document.getElementById('settingsNotifBefore');
    const notifAtStartEl = document.getElementById('settingsNotifAtStart');
    const notifBeforeEndEl = document.getElementById('settingsNotifBeforeEnd');
    const notifEndAdvEl = document.getElementById('settingsNotifEndAdvance');
    const notifEndUnitEl = document.getElementById('settingsNotifEndUnit');
    if (notifBeforeEl) notifBeforeEl.checked = (typeof notifBeforeEnabled !== 'undefined') ? notifBeforeEnabled : true;
    if (notifAtStartEl) notifAtStartEl.checked = (typeof notifAtStartEnabled !== 'undefined') ? notifAtStartEnabled : true;
    if (notifBeforeEndEl) notifBeforeEndEl.checked = (typeof notifBeforeEndEnabled !== 'undefined') ? notifBeforeEndEnabled : false;
    if (notifEndAdvEl) notifEndAdvEl.value = (typeof notifEndAdvance !== 'undefined') ? notifEndAdvance : 5;
    if (notifEndUnitEl) notifEndUnitEl.value = (typeof notifEndUnit !== 'undefined') ? notifEndUnit : 'min';

    syncNotifModesUI();
    updateNotificationsHint();

    const moodleSyncToggle = document.getElementById('settingsToggleMoodleSyncOnStart');
    if (moodleSyncToggle) {
        moodleSyncToggle.checked = (typeof isMoodleSyncOnStartEnabled === 'function')
            ? isMoodleSyncOnStartEnabled()
            : localStorage.getItem('moodleSyncOnStart') === '1';
    }
    if (typeof syncMoodleSyncOnStartWarning === 'function') syncMoodleSyncOnStartWarning();

    if (typeof renderCustomThemePanel === 'function') renderCustomThemePanel();
    if (typeof updateCustomThemePanelVisibility === 'function') updateCustomThemePanelVisibility();

    renderQuickPresets();
    updateCurrentThemeLabel();
    if (typeof theme === 'string' && SPECIAL_THEME_BASES.some(b => theme === `${b}-dark`)) {
        specialThemesDarkMode = true;
    } else if (typeof theme === 'string' && SPECIAL_THEME_BASES.includes(theme)) {
        specialThemesDarkMode = false;
    }
    syncSpecialThemesModeUI();
    if (typeof loadAppLockSettingsUI === 'function') loadAppLockSettingsUI();
    if (typeof syncDevTabVisibility === 'function') syncDevTabVisibility();
    if (typeof isDevModeEnabled === 'function' && isDevModeEnabled() && typeof renderDevLogsPanel === 'function') {
        renderDevLogsPanel();
    }

    let modalEl = document.getElementById('settingsModal');
    let modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);

    const firstTab = document.getElementById(initialTabId || 'tab-general-tab');
    if (firstTab && typeof bootstrap !== 'undefined') {
        bootstrap.Tab.getOrCreateInstance(firstTab).show();
    }

    if (_settingsAppearanceTabListener) {
        modalEl.removeEventListener('shown.bs.modal', _settingsAppearanceTabListener);
        _settingsAppearanceTabListener = null;
    }
    if (!initialTabId && theme === 'custom') {
        _bindSettingsAppearanceTab(modalEl);
    }

    modal.show();
    // Синхронизируем баннер «Войдите в Про-режим…» и видимость
    // Pro-виджетов с текущим состоянием: настройки могли открыть уже
    // после входа в Pro, когда applyWidgetVisibility ещё не вызывался.
    if (typeof applyWidgetVisibility === 'function') applyWidgetVisibility();
    refreshAutostartSetting();
    refreshWindowPrefs();
}

function openWidgetsSettings() {
    openSettingsModal('tab-widgets-tab');
}

let _hhGuideRunning = false;

function _hhGuideSvg() {
    return `<svg viewBox="0 0 100 82" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <ellipse cx="50" cy="78" rx="22" ry="2.8" fill="var(--hh-stroke, #2a1505)" opacity=".16"/>
        <g class="hh-guide-bob">
            <g>
                <g class="hh-guide-leg-1"><ellipse cx="39" cy="73.5" rx="3.2" ry="5" fill="var(--hh-body-shade, #dcb87c)" stroke="var(--hh-stroke, #2a1505)" stroke-width="2"/></g>
                <g class="hh-guide-leg-2"><ellipse cx="59" cy="73.5" rx="3.2" ry="5" fill="var(--hh-body-shade, #dcb87c)" stroke="var(--hh-stroke, #2a1505)" stroke-width="2"/></g>
                <g class="hh-guide-leg-3"><ellipse cx="33" cy="74" rx="3.4" ry="5.2" fill="var(--hh-body, #f5d9a8)" stroke="var(--hh-stroke, #2a1505)" stroke-width="2.2"/></g>
                <g class="hh-guide-leg-4"><ellipse cx="53" cy="74" rx="3.4" ry="5.2" fill="var(--hh-body, #f5d9a8)" stroke="var(--hh-stroke, #2a1505)" stroke-width="2.2"/></g>
            </g>
            <path d="M 59,39 C 51,32 41,32 34,35 L 38,39 C 30,38 22,42 17,47 L 24,50 C 18,52 14,56 12,61 L 21,62 C 17,65 16,68 15,71 C 22,72 28,70 34,68 Z" fill="var(--hh-quills, #6b3f1a)" stroke="var(--hh-stroke, #2a1505)" stroke-width="2.4" stroke-linejoin="round"/>
            <path d="M 25,66 C 31,73 54,73 66,68 C 73,65 80,60 84,55 C 80,49 70,43 58,39 C 44,39 30,52 25,66 Z" fill="var(--hh-body, #f5d9a8)"/>
            <path d="M 26,65 C 34,69 55,69 67,63 C 73,60 78,57 82,54 C 78,60 72,65 65,68 C 53,73 32,72 26,65 Z" fill="var(--hh-body-shade, #dcb87c)"/>
            <path d="M 24,67 C 31,73 54,73 66,68 C 73,65 80,60 84,55 C 80,49 70,43 58,39" fill="none" stroke="var(--hh-stroke, #2a1505)" stroke-width="2.4"/>
            <path d="M 59,39 L 52,45 L 55,49 L 45,53 L 49,58 L 38,61 L 42,66 L 24,67 C 24,52 40,38 59,39 Z" fill="var(--hh-quills, #6b3f1a)"/>
            <path d="M 59,39 L 52,45 L 55,49 L 45,53 L 49,58 L 38,61 L 42,66 L 24,67 M 44,43 C 37,44 31,47 27,51 M 39,52 C 33,53 28,56 24,60" fill="none" stroke="var(--hh-stroke, #2a1505)" stroke-width="2.2" stroke-linejoin="round"/>
            <g class="hh-guide-ear"><ellipse cx="52" cy="46" rx="5" ry="6" transform="rotate(-15 52 46)" fill="var(--hh-body, #f5d9a8)" stroke="var(--hh-stroke, #2a1505)" stroke-width="2.2"/><ellipse cx="52" cy="46.5" rx="2.5" ry="3.2" transform="rotate(-15 52 46.5)" fill="var(--hh-body-shade, #dcb87c)"/></g>
            <circle cx="67.5" cy="52" r="3.5" fill="var(--hh-dark, #1f2937)"/>
            <circle cx="68.7" cy="50.8" r="1.3" fill="#ffffff"/>
            <ellipse cx="66" cy="58" rx="3.2" ry="1.7" fill="var(--hh-blush, #f28b8b)" opacity=".68"/>
            <path d="M 70.5,58.5 Q 73.5,61 76,58" fill="none" stroke="var(--hh-stroke, #2a1505)" stroke-width="1.8"/>
            <ellipse cx="84.5" cy="54.5" rx="3.4" ry="2.6" transform="rotate(-10 84.5 54.5)" fill="var(--hh-dark, #1f2937)" stroke="var(--hh-stroke, #2a1505)" stroke-width="1.5"/>
        </g>
    </svg>`;
}

function _hhGuideSparks(cx, cy, count = 6) {
    for (let i = 0; i < count; i++) {
        const s = document.createElement('div');
        s.className = 'hh-guide-spark';
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
        const dist = 20 + Math.random() * 18;
        s.style.left = cx + 'px';
        s.style.top = cy + 'px';
        s.style.setProperty('--dx', (Math.cos(angle) * dist).toFixed(1) + 'px');
        s.style.setProperty('--dy', (Math.sin(angle) * dist).toFixed(1) + 'px');
        document.body.appendChild(s);
        setTimeout(() => { if (s.parentElement) s.parentElement.removeChild(s); }, 520);
    }
}

function _hhGuideDelay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function _hhGuideRunArc(actor, inner, fromX, fromY, toX, toY, duration, arcHeight, isCancelled) {
    const dx = toX - fromX;
    if (Math.abs(dx) > 4) inner.classList.toggle('flip', dx < 0);
    actor.classList.remove('is-pressing', 'is-celebrating');
    actor.classList.add('is-running');

    return new Promise(resolve => {
        const t0 = performance.now();
        function step(now) {
            if (isCancelled()) { resolve(false); return; }
            const p = Math.min(1, Math.max(0, (now - t0) / duration));
            const ease = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
            const x = fromX + (toX - fromX) * ease;
            const y = fromY + (toY - fromY) * ease - Math.sin(p * Math.PI) * arcHeight;
            actor.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
            if (p < 1) requestAnimationFrame(step);
            else resolve(true);
        }
        requestAnimationFrame(step);
    });
}

async function openWidgetsSettingsWithHedgehog(triggerEl) {
    if (_hhGuideRunning) return;

    const reduceMotion = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const gearBtn = document.querySelector('.controls-header button[onclick="openSettingsModal()"]');
    const modalEl = document.getElementById('settingsModal');
    const widgetsTab = document.getElementById('tab-widgets-tab');
    const startEl = triggerEl || document.getElementById('widgetsEmptyState');

    if (reduceMotion || !gearBtn || !modalEl || !widgetsTab || !startEl
        || typeof bootstrap === 'undefined' || typeof requestAnimationFrame !== 'function') {
        openWidgetsSettings();
        return;
    }

    _hhGuideRunning = true;
    let cancelled = false;

    const HH_W = 68;
    const HH_H = 56;
    const actor = document.createElement('div');
    actor.className = 'hh-guide-actor';
    actor.style.opacity = '0';
    actor.style.transition = 'opacity 0.16s ease';
    const inner = document.createElement('div');
    inner.className = 'hh-guide-inner';
    inner.innerHTML = _hhGuideSvg();
    actor.appendChild(inner);

    const sr = startEl.getBoundingClientRect();
    let curX = sr.left + sr.width / 2 - HH_W / 2;
    let curY = sr.top + sr.height / 2 - HH_H + 10;
    actor.style.transform = `translate3d(${curX.toFixed(1)}px, ${curY.toFixed(1)}px, 0)`;
    document.body.appendChild(actor);

    const onModalHide = () => { cancelled = true; };
    modalEl.addEventListener('hide.bs.modal', onModalHide, { once: true });

    const cleanup = () => {
        modalEl.removeEventListener('hide.bs.modal', onModalHide);
        gearBtn.classList.remove('hh-guide-press-gear');
        widgetsTab.classList.remove('hh-guide-press');
        if (actor.parentElement) actor.parentElement.removeChild(actor);
        _hhGuideRunning = false;
    };

    try {
        // 1) Появление ёжика на кнопке «Добавить виджеты»
        requestAnimationFrame(() => { actor.style.opacity = '1'; });
        await _hhGuideDelay(120);
        if (cancelled) return;

        // 2) Бежим к кнопке настроек (шестерёнка в шапке)
        const gr = gearBtn.getBoundingClientRect();
        const gearX = gr.left + gr.width / 2 - HH_W / 2;
        const gearY = gr.top + gr.height - HH_H + 10;
        const gearDist = Math.hypot(gearX - curX, gearY - curY);
        const gearDur = Math.max(460, Math.min(820, gearDist * 1.45));
        const reachedGear = await _hhGuideRunArc(
            actor, inner, curX, curY, gearX, gearY, gearDur,
            Math.min(48, Math.max(18, gearDist * 0.14)),
            () => cancelled
        );
        if (!reachedGear) return;
        curX = gearX;
        curY = gearY;

        // 3) Нажимаем кнопку настроек и открываем модалку
        actor.classList.remove('is-running');
        actor.classList.add('is-pressing');
        gearBtn.classList.remove('hh-guide-press-gear');
        void gearBtn.offsetWidth;
        gearBtn.classList.add('hh-guide-press-gear');
        _hhGuideSparks(gr.left + gr.width / 2, gr.top + gr.height / 2, 7);

        const shownPromise = new Promise(resolve => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                modalEl.removeEventListener('shown.bs.modal', finish);
                resolve();
            };
            modalEl.addEventListener('shown.bs.modal', finish, { once: true });
            setTimeout(finish, 650);
        });

        await _hhGuideDelay(170);
        if (cancelled) return;
        openSettingsModal('tab-general-tab');

        // Ждём появления окна настроек, затем даём короткую паузу на взгляд
        await shownPromise;
        await _hhGuideDelay(120);
        if (cancelled) return;

        // 4) Бежим к вкладке «Виджеты» внутри окна настроек
        const tr = widgetsTab.getBoundingClientRect();
        if (tr.width > 0 && tr.height > 0) {
            const tabX = tr.left + tr.width / 2 - HH_W / 2;
            const tabY = tr.top + tr.height / 2 - HH_H + 14;
            const tabDist = Math.hypot(tabX - curX, tabY - curY);
            const tabDur = Math.max(420, Math.min(760, tabDist * 1.5));
            const reachedTab = await _hhGuideRunArc(
                actor, inner, curX, curY, tabX, tabY, tabDur,
                Math.min(40, Math.max(16, tabDist * 0.12)),
                () => cancelled
            );
            if (!reachedTab) return;
        }

        // 5) Нажимаем на вкладку «Виджеты»
        actor.classList.remove('is-running', 'is-pressing');
        void actor.offsetWidth;
        actor.classList.add('is-pressing');
        widgetsTab.classList.remove('hh-guide-press');
        void widgetsTab.offsetWidth;
        widgetsTab.classList.add('hh-guide-press');
        if (tr.width > 0 && tr.height > 0) {
            _hhGuideSparks(tr.left + tr.width / 2, tr.top + tr.height / 2, 6);
        }

        await _hhGuideDelay(150);
        if (cancelled) return;
        bootstrap.Tab.getOrCreateInstance(widgetsTab).show();

        // 6) Радостный прыжок и исчезновение
        actor.classList.remove('is-pressing');
        void actor.offsetWidth;
        actor.classList.add('is-celebrating');
        await _hhGuideDelay(340);
        actor.style.opacity = '0';
        await _hhGuideDelay(180);
    } finally {
        cleanup();
    }
}

function saveSettingsFromUI() {
    showTeacher  = document.getElementById('settingsToggleTeacher').checked;
    showLocation = document.getElementById('settingsToggleLocation').checked;
    showStatus   = document.getElementById('settingsToggleStatus').checked;
    expandPairsMode = document.getElementById('settingsToggleExpandPairs').checked;
    hideSunday = document.getElementById('settingsToggleHideSunday').checked;

    localStorage.setItem('showTeacher',  showTeacher);
    localStorage.setItem('showLocation', showLocation);
    localStorage.setItem('showStatus',   showStatus);
    localStorage.setItem('expandPairsMode', expandPairsMode ? 'true' : 'false');
    localStorage.setItem('hideSunday', hideSunday ? 'true' : 'false');

    const sharedPairSelect = document.getElementById('settingsSharedPairFormat');
    if (sharedPairSelect) {
        let sp = sharedPairSelect.value;
        if (!['time', 'pair_num'].includes(sp)) sp = 'time';
        sharedPairFormat = sp;
        localStorage.setItem('sharedPairFormat', sharedPairFormat);
    }

    showSleepMode = document.getElementById('settingsToggleSleepMode').checked;
    localStorage.setItem('showSleepMode', showSleepMode ? 'true' : 'false');

    if (showSleepMode) {
        if (typeof window.startSleepMode === 'function') {
            try { window.startSleepMode(); } catch (e) { console.error('[sleep] start failed', e); }
        }
    } else {
        if (typeof window.stopSleepMode === 'function') {
            try { window.stopSleepMode(); } catch (e) { console.error('[sleep] stop failed', e); }
        }
    }

    showWidgetMiniCal = document.getElementById('settingsToggleWidgetMiniCal').checked;
    showWidgetGlobal  = document.getElementById('settingsToggleWidgetGlobal').checked;
    showWidgetLabs    = document.getElementById('settingsToggleWidgetLabs').checked;
    showWidgetSuggestions = document.getElementById('settingsToggleWidgetSuggestions').checked;
    showWidgetPacing  = document.getElementById('settingsToggleWidgetPacing').checked;
    showWidgetWeather = document.getElementById('settingsToggleWidgetWeather').checked;
    const roomToggleSave = document.getElementById('settingsToggleWidgetRoom');
    if (roomToggleSave) {
        showWidgetRoom = roomToggleSave.checked;
        localStorage.setItem('showWidgetRoom', showWidgetRoom ? 'true' : 'false');
    }
    const teachingLoadSave = document.getElementById('settingsToggleWidgetTeachingLoad');
    if (teachingLoadSave) {
        showWidgetTeachingLoad = teachingLoadSave.checked;
        localStorage.setItem('showWidgetTeachingLoad', showWidgetTeachingLoad ? 'true' : 'false');
    }
    const roomOccupancySave = document.getElementById('settingsToggleWidgetRoomOccupancy');
    if (roomOccupancySave) {
        showWidgetRoomOccupancy = roomOccupancySave.checked;
        localStorage.setItem('showWidgetRoomOccupancy', showWidgetRoomOccupancy ? 'true' : 'false');
    }

    localStorage.setItem('showWidgetMiniCal', showWidgetMiniCal);
    localStorage.setItem('showWidgetGlobal',  showWidgetGlobal);
    localStorage.setItem('showWidgetLabs',    showWidgetLabs);
    localStorage.setItem('showWidgetSuggestions', showWidgetSuggestions);
    localStorage.setItem('showWidgetPacing',  showWidgetPacing);
    localStorage.setItem('showWidgetWeather', showWidgetWeather ? 'true' : 'false');

    showWidgetLabsPro    = document.getElementById('settingsToggleWidgetLabsPro').checked;
    showWidgetMoodleAvg  = document.getElementById('settingsToggleWidgetMoodleAvg').checked;
    showWidgetMoodleSubj = document.getElementById('settingsToggleWidgetMoodleSubj').checked;
    showWidgetAttendance = document.getElementById('settingsToggleWidgetAttendance').checked;

    localStorage.setItem('showWidgetLabsPro', showWidgetLabsPro);
    localStorage.setItem('showWidgetMoodleAvg', showWidgetMoodleAvg);
    localStorage.setItem('showWidgetMoodleSubj', showWidgetMoodleSubj);
    localStorage.setItem('showWidgetAttendance', showWidgetAttendance);

    const teacherModeSave = (typeof isTeacherRole === 'function' && isTeacherRole());
    if (!teacherModeSave) {
        separateFriendsTeachers = document.getElementById('settingsToggleSeparateFriendsTeachers').checked;
        showFriendsSection  = document.getElementById('settingsToggleFriendsSection').checked;
        localStorage.setItem('separateFriendsTeachers', separateFriendsTeachers);
        localStorage.setItem('showFriendsSection',  showFriendsSection);
    }
    showTeachersSection = document.getElementById('settingsToggleTeachersSection').checked;
    localStorage.setItem('showTeachersSection', showTeachersSection);

    if (typeof applyFriendsTeachersVisibility === 'function') applyFriendsTeachersVisibility();
    applyWidgetVisibility();

    if (typeof _syncFriendsTeachersZone === 'function') {
        try { _syncFriendsTeachersZone(); } catch (e) {}
    }

    statusFormat = document.getElementById('settingsStatusFormat').value;
    if (!['interval', 'both', 'time'].includes(statusFormat)) statusFormat = 'interval';
    localStorage.setItem('statusFormat', statusFormat);

    let p = document.getElementById('settingsStatusPrecision').value;
    if (!['min', 'sec', 'cs'].includes(p)) p = 'min';
    statusPrecision = p;
    localStorage.setItem('statusPrecision', statusPrecision);

    notificationsEnabled = document.getElementById('settingsNotifEnabled').checked;

    const notifBeforeEl = document.getElementById('settingsNotifBefore');
    const notifAtStartEl = document.getElementById('settingsNotifAtStart');
    const notifBeforeEndEl = document.getElementById('settingsNotifBeforeEnd');
    const notifEndAdvEl = document.getElementById('settingsNotifEndAdvance');
    const notifEndUnitEl = document.getElementById('settingsNotifEndUnit');

    notifBeforeEnabled = notifBeforeEl ? notifBeforeEl.checked : true;
    notifAtStartEnabled = notifAtStartEl ? notifAtStartEl.checked : true;
    notifBeforeEndEnabled = notifBeforeEndEl ? notifBeforeEndEl.checked : false;

    let adv = parseInt(document.getElementById('settingsNotifAdvance').value, 10);
    if (isNaN(adv) || adv < 1) adv = 1;
    if (adv > 60) adv = 60;
    notificationAdvance = adv;
    document.getElementById('settingsNotifAdvance').value = adv;

    let unit = document.getElementById('settingsNotifUnit').value;
    if (!['min', 'hour', 'day', 'week'].includes(unit)) unit = 'min';
    notificationUnit = unit;

    let endAdv = notifEndAdvEl ? parseInt(notifEndAdvEl.value, 10) : 5;
    if (isNaN(endAdv) || endAdv < 1) endAdv = 1;
    if (endAdv > 60) endAdv = 60;
    notifEndAdvance = endAdv;
    if (notifEndAdvEl) notifEndAdvEl.value = endAdv;

    let endUnit = notifEndUnitEl ? notifEndUnitEl.value : 'min';
    if (!['min', 'hour'].includes(endUnit)) endUnit = 'min';
    notifEndUnit = endUnit;

    localStorage.setItem('notificationsEnabled', notificationsEnabled ? 'true' : 'false');
    localStorage.setItem('notifBeforeEnabled', notifBeforeEnabled ? 'true' : 'false');
    localStorage.setItem('notifAtStartEnabled', notifAtStartEnabled ? 'true' : 'false');
    localStorage.setItem('notifBeforeEndEnabled', notifBeforeEndEnabled ? 'true' : 'false');
    localStorage.setItem('notificationAdvance', String(notificationAdvance));
    localStorage.setItem('notificationUnit', notificationUnit);
    localStorage.setItem('notifEndAdvance', String(notifEndAdvance));
    localStorage.setItem('notifEndUnit', notifEndUnit);

    syncNotifModesUI();
    if (desktopMode) {
        saveServerNotificationSettings({
            enabled: notificationsEnabled,
            advance: notificationAdvance,
            unit: notificationUnit,
            notify_before: notifBeforeEnabled,
            notify_at_start: notifAtStartEnabled,
            notify_before_end: notifBeforeEndEnabled,
            end_advance: notifEndAdvance,
            end_unit: notifEndUnit,
            group: localStorage.getItem('savedGroup') || '',
            subgroup: localStorage.getItem('savedSubgroup') || '0',
        }).catch(e => {
            console.error('[notifications] не удалось сохранить настройки:', e);
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification('⚠️ Не удалось сохранить настройки уведомлений');
            }
        });
    }

    const moodleSyncToggle = document.getElementById('settingsToggleMoodleSyncOnStart');
    if (moodleSyncToggle) {
        localStorage.setItem('moodleSyncOnStart', moodleSyncToggle.checked ? '1' : '0');
    }

    renderCalendar();
    updateScheduleStatus();
    restartStatusTimer();
    refreshNotifications();
    updateNotificationsHint();
}

function scrollToCustomThemePanel() {
    const panel = document.getElementById('customThemePanel');
    if (!panel) return;
    requestAnimationFrame(() => {
        setTimeout(() => {
            try { panel.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
            catch (e) { panel.scrollIntoView(true); }
        }, 80);
    });
}

function restartStatusTimer() {
    if (_statusIntervalId) { clearInterval(_statusIntervalId); _statusIntervalId = null; }
    _statusIntervalId = setInterval(updateScheduleStatus, getStatusTickMs());
}

async function handleNotificationsToggle(checkbox) {
    if (checkbox.checked && !desktopMode) {
        let result = await requestNotificationPermission();
        if (result !== 'granted') {
            checkbox.checked = false;
            notificationsEnabled = false;
            localStorage.setItem('notificationsEnabled', 'false');
            updateNotificationsHint();
            return;
        }
    }
    saveSettingsFromUI();
}

function syncNotifModesUI() {
    const group = document.getElementById('settingsNotifModesGroup');
    if (group) {
        group.classList.toggle('is-disabled', !notificationsEnabled);
    }
    const advEl = document.getElementById('settingsNotifAdvance');
    const unitEl = document.getElementById('settingsNotifUnit');
    const beforeOn = (typeof notifBeforeEnabled === 'undefined' || notifBeforeEnabled);
    if (advEl) advEl.disabled = !notificationsEnabled || !beforeOn;
    if (unitEl) unitEl.disabled = !notificationsEnabled || !beforeOn;

    const endAdvEl = document.getElementById('settingsNotifEndAdvance');
    const endUnitEl = document.getElementById('settingsNotifEndUnit');
    const beforeEndOn = (typeof notifBeforeEndEnabled !== 'undefined' && notifBeforeEndEnabled);
    if (endAdvEl) endAdvEl.disabled = !notificationsEnabled || !beforeEndOn;
    if (endUnitEl) endUnitEl.disabled = !notificationsEnabled || !beforeEndOn;
}

function updateNotificationsHint() {
    let hint = document.getElementById('settingsNotifHint');
    if (!hint) return;
    if (desktopMode) {
        hint.style.display = 'none';
        hint.textContent = '';
        return;
    }
    if (!('Notification' in window)) {
        hint.style.display = 'block';
        hint.textContent = 'Ваш браузер не поддерживает уведомления.';
        return;
    }
    let perm = Notification.permission;

    if (perm === 'denied') {
        hint.style.display = 'block';
        hint.textContent = 'Уведомления запрещены в настройках браузера. Разрешите их для этого сайта вручную.';
    } else if (perm === 'default' && notificationsEnabled) {
        hint.style.display = 'block';
        hint.textContent = 'Нужно разрешить уведомления — нажмите на переключатель ещё раз.';
    } else {
        hint.style.display = 'none';
        hint.textContent = '';
    }
}

function applyTheme() {
    const prevTheme = document.documentElement.getAttribute('data-theme');
    if (prevTheme === 'custom' && theme !== 'custom') {
        if (typeof clearCustomThemeInline === 'function') clearCustomThemeInline();
    }
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-bs-theme', isDarkThemeId(theme) ? 'dark' : 'light');
    // Переменные темы могли измениться — кэш getThemeColor устарел.
    if (typeof resetThemeColorCache === 'function') resetThemeColorCache();
    if (theme === 'custom') {
        if (typeof applyCustomTheme === 'function') applyCustomTheme();
    }

    if (prevTheme !== theme && typeof refreshChartsTheme === 'function') {
        setTimeout(() => {
            refreshChartsTheme();
        }, 300);
    }
}

// ============================================================
//  СКАЧИВАНИЕ ФАЙЛОВ (расписание, заметки, резервная копия)
// ============================================================

// Сохраняет ответ как файл. Имя берём из Content-Disposition
// (filename*=UTF-8''…), иначе — fallbackName.
async function _saveResponseAsFile(resp, fallbackName) {
    const blob = await resp.blob();
    let filename = fallbackName;
    const cd = resp.headers.get('Content-Disposition') || '';

    let m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    if (m && m[1]) {
        try { filename = decodeURIComponent(m[1]); }
        catch (e) {}
    } else {
        m = /filename="?([^";]+)"?/i.exec(cd);
        if (m && m[1]) filename = m[1];
    }

    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    // Не отзываем URL сразу: в некоторых браузерах скачивание
    // не успевает начаться и файл приходит пустым.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return filename;
}

function _downloadErrorText(status, text) {
    if (status === 409) return text || 'Данные ещё не готовы.';
    if (status === 429) return 'Слишком часто. Подождите минуту и попробуйте снова.';
    if (status === 401) return 'Требуется авторизация.';
    return `HTTP ${status}`;
}

async function downloadICS() {
    const teacher = typeof isTeacherRole === 'function' && isTeacherRole();
    let url = '';
    let outName = '';

    if (teacher) {
        const t = (typeof getEzhTeacher === 'function')
            ? getEzhTeacher()
            : { slug: localStorage.getItem('ezhTeacherSlug') || '', name: localStorage.getItem('ezhTeacherName') || '' };
        if (!t || !t.slug) {
            alert('Сначала выберите преподавателя!');
            return;
        }
        url = `/api/teacher_schedule.ics?slug=${encodeURIComponent(t.slug)}&name=${encodeURIComponent(t.name || t.slug)}`;
        const safeSlug = String(t.slug).replace(/[\/\\:*?"<>|]/g, '_');
        outName = `schedule_${safeSlug}.ics`;
    } else {
        const group    = (document.getElementById('groupSelect').value || '').trim();
        const subgroup = document.getElementById('subgroupSelect').value || '0';

        if (!group) {
            alert('Сначала выберите группу!');
            return;
        }
        url = `/api/schedule.ics?group=${encodeURIComponent(group)}&subgroup=${encodeURIComponent(subgroup)}`;
        const safeGroup = group.replace(/[\/\\:*?"<>|]/g, '_');
        outName = `schedule_${safeGroup}_${subgroup}.ics`;
    }

    showGlobalLoader('📅 Готовим .ics-файл...');

    try {
        // fetch, а не apiFetch: для 409 нужен текст ответа, а apiFetch
        // превращает любой не-2xx в исключение без тела.
        const resp = await fetch(url, { headers: authHeaders() });

        if (!resp.ok) {
            let text = '';
            try { text = await resp.text(); } catch (e) {}
            throw new Error(_downloadErrorText(resp.status, text));
        }

        await _saveResponseAsFile(resp, outName);
        showUpdateNotification('✅ Файл .ics скачан');

    } catch (e) {
        console.error('[ics] download failed', e);
        const msg = (e && e.message) ? e.message : 'Не удалось собрать .ics';
        showUpdateNotification(`❌ ${msg}`);
    } finally {
        hideGlobalLoader();
    }
}

async function downloadTasksICS() {
    showGlobalLoader('📝 Готовим .ics с заметками...');
    try {
        const resp = await fetch('/api/tasks.ics', { headers: authHeaders() });
        if (!resp.ok) {
            let text = '';
            try { text = await resp.text(); } catch (e) {}
            throw new Error(_downloadErrorText(resp.status, text));
        }
        await _saveResponseAsFile(resp, 'ezh_notes.ics');
        showUpdateNotification('✅ Заметки сохранены в .ics');
    } catch (e) {
        console.error('[ics] tasks download failed', e);
        showUpdateNotification(`❌ ${(e && e.message) || 'Не удалось собрать .ics'}`);
    } finally {
        hideGlobalLoader();
    }
}

// ============================================================
//  РЕЗЕРВНАЯ КОПИЯ
// ============================================================

async function downloadBackup() {
    showGlobalLoader('💾 Собираем резервную копию...');
    try {
        const data = await apiLoadBackup();
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const d = new Date();
        const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
                    + `-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `ezh_backup_${stamp}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showUpdateNotification('✅ Копия сохранена');
    } catch (e) {
        console.error('[backup] export failed', e);
        alert('Не удалось собрать копию: ' + apiErrorText(e, { subject: 'копия' }));
    } finally {
        hideGlobalLoader();
    }
}

function pickBackupFile() {
    const input = document.getElementById('backupFileInput');
    if (!input) return;
    input.value = '';
    input.click();
}

async function onBackupFilePicked(input) {
    const file = input && input.files && input.files[0];
    if (!file) return;

    let payload;
    try {
        payload = JSON.parse(await file.text());
    } catch (e) {
        alert('Не удалось прочитать файл: это не JSON.');
        input.value = '';
        return;
    }
    if (!payload || typeof payload !== 'object') {
        alert('Файл копии пустой или повреждён.');
        input.value = '';
        return;
    }

    const tables = payload.tables || payload;
    const counts = Object.keys(tables)
        .filter(k => Array.isArray(tables[k]))
        .map(k => `• ${k}: ${tables[k].length}`)
        .join('\n');

    if (!confirm(
        'Восстановить данные из копии?\n\n' +
        'Текущие заметки, друзья, лабы, настройки предметов, кастомное расписание ' +
        'и преподаватели будут ЗАМЕНЕНЫ.\n\n' +
        (counts || 'В файле нет таблиц с данными.')
    )) {
        input.value = '';
        return;
    }

    showGlobalLoader('⏳ Восстанавливаем данные...');
    try {
        const res = await apiRestoreBackup(payload);
        if (!res || !res.success) throw new Error((res && res.error) || 'неизвестная ошибка');
        showUpdateNotification('✅ Данные восстановлены, перезагружаем…');
        setTimeout(() => window.location.reload(), 900);
    } catch (e) {
        console.error('[backup] restore failed', e);
        alert('Не удалось восстановить: ' + apiErrorText(e, { subject: 'копия' }));
    } finally {
        hideGlobalLoader();
        input.value = '';
    }
}

let _notesPopoverEl = null;
let _notesPopoverCloseTimer = null;

function _getNoteSlotTitle(idx) {
    if (typeof _noteTitle === 'function') return _noteTitle(idx);
    try {
        const saved = (localStorage.getItem(`noteTitle${idx}`) || '').trim();
        if (saved) return saved.slice(0, 40);
    } catch (e) {}
    return idx === 1 ? 'Заметки' : `Заметки ${idx}`;
}

function _isNoteSlotCreated(idx) {
    try {
        const flag = localStorage.getItem(`noteCreated${idx}`);
        if (flag === '1') return true;
        if (flag === '0') return false;
        if (getNoteWidgetVisibility(idx)) return true;
        if ((localStorage.getItem(`noteTitle${idx}`) || '').trim()) return true;
        if ((localStorage.getItem(`notesWidgetHtml${idx}`) || '').trim()) return true;
        if ((localStorage.getItem(`notesWidget${idx}`) || '').trim()) return true;
    } catch (e) {
        return getNoteWidgetVisibility(idx);
    }
    return false;
}

function _ensureNotesPopoverElement() {
    const modalEl = document.getElementById('settingsModal');
    const host = modalEl || document.body;
    if (_notesPopoverEl && host && host.contains(_notesPopoverEl)) return _notesPopoverEl;
    let pop = document.getElementById('notesManagerPopover');
    if (!pop && host) {
        pop = document.createElement('div');
        pop.id = 'notesManagerPopover';
        pop.className = 'notes-manager-popover';
        pop.hidden = true;
        pop.innerHTML = `
            <div class="notes-popover-header">
                <span>📝 Заметки</span>
                <span class="text-muted fw-normal" id="notesPopoverCounter">0 / 10</span>
            </div>
            <div class="notes-popover-list" id="notesPopoverList"></div>
            <div class="notes-popover-add-row">
                <input type="text" class="form-control form-control-sm" id="notesPopoverNewTitle"
                       placeholder="Название новой..." maxlength="40" autocomplete="off">
                <button type="button" class="btn btn-sm btn-primary fw-bold px-2" id="notesPopoverAddBtn"
                        title="Добавить заметку">＋</button>
            </div>
        `;
        host.appendChild(pop);

        const addBtn = pop.querySelector('#notesPopoverAddBtn');
        const titleInput = pop.querySelector('#notesPopoverNewTitle');
        if (addBtn) {
            addBtn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                const raw = titleInput ? titleInput.value : '';
                if (addNoteFromSettings(raw) && titleInput) {
                    titleInput.value = '';
                    titleInput.focus();
                }
            });
        }
        if (titleInput) {
            titleInput.addEventListener('click', (ev) => ev.stopPropagation());
            titleInput.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    ev.stopPropagation();
                    if (addNoteFromSettings(titleInput.value)) titleInput.value = '';
                }
            });
        }
        pop.addEventListener('mouseenter', () => {
            if (_notesPopoverCloseTimer) {
                clearTimeout(_notesPopoverCloseTimer);
                _notesPopoverCloseTimer = null;
            }
        });
        pop.addEventListener('focusin', () => {
            if (_notesPopoverCloseTimer) {
                clearTimeout(_notesPopoverCloseTimer);
                _notesPopoverCloseTimer = null;
            }
        });
        pop.addEventListener('mouseleave', () => {
            _scheduleNotesPopoverClose();
        });
        pop.addEventListener('focusout', () => {
            _scheduleNotesPopoverClose();
        });
    } else if (pop && host && pop.parentElement !== host) {
        host.appendChild(pop);
    }
    _notesPopoverEl = pop;
    return pop;
}

function _scheduleNotesPopoverClose() {
    if (_notesPopoverCloseTimer) clearTimeout(_notesPopoverCloseTimer);
    _notesPopoverCloseTimer = setTimeout(() => {
        const active = document.activeElement;
        if (_notesPopoverEl && active && _notesPopoverEl.contains(active)) return;
        hideNotesHoverPopover();
    }, 220);
}

function hideNotesHoverPopover() {
    if (_notesPopoverCloseTimer) {
        clearTimeout(_notesPopoverCloseTimer);
        _notesPopoverCloseTimer = null;
    }
    if (_notesPopoverEl) _notesPopoverEl.hidden = true;
}

function addNoteFromSettings(customTitle) {
    let freeIdx = -1;
    for (let i = 1; i <= 10; i++) {
        if (!_isNoteSlotCreated(i)) {
            freeIdx = i;
            break;
        }
    }
    if (freeIdx === -1) {
        if (typeof showUpdateNotification === 'function') {
            showUpdateNotification('Максимум 10 заметок');
        }
        return false;
    }
    const clean = String(customTitle || '').trim().slice(0, 40);
    try {
        localStorage.setItem(`noteCreated${freeIdx}`, '1');
        if (clean) localStorage.setItem(`noteTitle${freeIdx}`, clean);
        else localStorage.removeItem(`noteTitle${freeIdx}`);
    } catch (e) {}
    setNoteWidgetVisibility(freeIdx, true);
    if (typeof _setupNoteTitle === 'function') _setupNoteTitle(freeIdx);
    else if (typeof _applyNoteTitle === 'function') _applyNoteTitle(freeIdx);
    applyWidgetVisibility();
    renderNotesToggleRow();
    return true;
}

function deleteNoteFromSettings(idx, skipConfirm = false) {
    const i = Number(idx);
    if (!(i >= 1 && i <= 10)) return false;
    if (!skipConfirm && typeof confirm === 'function') {
        const ok = confirm('Вы действительно хотите удалить эту заметку и все ее содержимое?');
        if (!ok) return false;
    }
    try {
        localStorage.setItem(`noteCreated${i}`, '0');
        localStorage.removeItem(`noteTitle${i}`);
        localStorage.removeItem(`notesWidgetHtml${i}`);
        localStorage.removeItem(`notesWidget${i}`);
    } catch (e) {}
    const ed = document.getElementById(`notesWidgetText${i}`);
    if (ed) ed.innerHTML = '';
    setNoteWidgetVisibility(i, false);
    if (typeof _applyNoteTitle === 'function') _applyNoteTitle(i);
    applyWidgetVisibility();
    renderNotesToggleRow();
    return true;
}

function showNotesHoverPopover() {
    const trigger = document.getElementById('notesSettingsTrigger');
    const pop = _ensureNotesPopoverElement();
    if (!trigger || !pop) return;

    if (_notesPopoverCloseTimer) {
        clearTimeout(_notesPopoverCloseTimer);
        _notesPopoverCloseTimer = null;
    }
    renderNotesToggleRow();
    pop.hidden = false;

    const rect = trigger.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const margin = 8;
    let left = rect.left;
    left = Math.max(margin, Math.min(window.innerWidth - popRect.width - margin, left));
    let top = rect.bottom + 6;
    if (top + popRect.height > window.innerHeight - margin) {
        top = Math.max(margin, rect.top - popRect.height - 6);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
}

let _notesPopoverListenersBound = false;
function initNotesHoverPopover() {
    if (_notesPopoverListenersBound || typeof document === 'undefined') return;
    const trigger = document.getElementById('notesSettingsTrigger');
    if (!trigger || typeof trigger.addEventListener !== 'function') return;
    _notesPopoverListenersBound = true;

    trigger.addEventListener('mouseenter', showNotesHoverPopover);
    trigger.addEventListener('mouseleave', _scheduleNotesPopoverClose);
    trigger.addEventListener('focusin', showNotesHoverPopover);
    trigger.addEventListener('click', showNotesHoverPopover);

    const modal = document.getElementById('settingsModal');
    if (modal) {
        modal.addEventListener('hidden.bs.modal', hideNotesHoverPopover);
        modal.addEventListener('scroll', hideNotesHoverPopover, true);
    }
}

function renderNotesToggleRow() {
    let createdCount = 0;
    const createdIndices = [];
    for (let i = 1; i <= 10; i++) {
        if (_isNoteSlotCreated(i)) {
            createdCount++;
            createdIndices.push(i);
        }
    }

    const badge = document.getElementById('notesActiveCountBadge');
    if (badge) badge.textContent = `${createdCount} / 10`;

    const pop = document.getElementById('notesManagerPopover');
    if (!pop) return;
    const counter = pop.querySelector('#notesPopoverCounter');
    if (counter) counter.textContent = `${createdCount} / 10`;

    const list = pop.querySelector('#notesPopoverList');
    if (list) {
        list.innerHTML = '';
        if (createdIndices.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'text-muted small py-1';
            empty.textContent = 'Нет заметок. Нажмите +, чтобы создать.';
            list.appendChild(empty);
        } else {
            createdIndices.forEach(idx => {
                const fullTitle = _getNoteSlotTitle(idx);
                const shortTitle = fullTitle.slice(0, 10);

                const item = document.createElement('div');
                item.className = 'notes-popover-item';

                const visCb = document.createElement('input');
                visCb.type = 'checkbox';
                visCb.className = 'form-check-input m-0 flex-shrink-0';
                visCb.checked = getNoteWidgetVisibility(idx);
                visCb.title = visCb.checked ? 'Скрыть виджет заметки' : 'Показать виджет заметки';
                visCb.addEventListener('click', (ev) => ev.stopPropagation());
                visCb.addEventListener('change', () => {
                    setNoteWidgetVisibility(idx, visCb.checked);
                    visCb.title = visCb.checked ? 'Скрыть виджет заметки' : 'Показать виджет заметки';
                    applyWidgetVisibility();
                });

                const nameSpan = document.createElement('span');
                nameSpan.className = 'notes-popover-name';
                nameSpan.textContent = shortTitle;
                if (fullTitle.length > 10) nameSpan.title = fullTitle;

                const delBtn = document.createElement('button');
                delBtn.type = 'button';
                delBtn.className = 'notes-popover-del';
                delBtn.textContent = '✕';
                delBtn.title = `Удалить «${fullTitle}»`;
                delBtn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    deleteNoteFromSettings(idx);
                });

                item.appendChild(visCb);
                item.appendChild(nameSpan);
                item.appendChild(delBtn);
                list.appendChild(item);
            });
        }
    }

    const addBtn = pop.querySelector('#notesPopoverAddBtn');
    const titleInput = pop.querySelector('#notesPopoverNewTitle');
    if (addBtn) addBtn.disabled = createdCount >= 10;
    if (titleInput) titleInput.disabled = createdCount >= 10;
}

function applyWidgetVisibility() {
    const wm = document.getElementById('widgetMiniCalCard');
    const wg = document.getElementById('widgetGlobalCard');
    const wl = document.getElementById('widgetLabsCard');
    const ws = document.getElementById('widgetSuggestionsCard');
    const wp = document.getElementById('widgetPacingCard');

    if (wm) wm.style.display = showWidgetMiniCal ? '' : 'none';
    if (wg) wg.style.display = showWidgetGlobal  ? '' : 'none';
    const teacherMode = (typeof isTeacherRole === 'function' && isTeacherRole());
    if (wl) wl.style.display = (!window.isProActive && showWidgetLabs && !teacherMode) ? '' : 'none';
    if (ws) ws.style.display = (showWidgetSuggestions && !teacherMode) ? '' : 'none';
    if (wp) wp.style.display = (showWidgetPacing && !teacherMode) ? '' : 'none';
    const roomSection = document.getElementById('roomSection');
    if (roomSection) {
        const roomTab = (localStorage.getItem('teacherMainTab') || 'teachers') === 'room';
        const roomVisible = teacherMode && showWidgetRoom && (roomTab || !showTeachersSection);
        roomSection.style.display = roomVisible ? '' : 'none';
        const teachersSection = document.getElementById('teachersSection');
        if (teachersSection && teacherMode) {
            teachersSection.style.display = (roomVisible || !showTeachersSection) ? 'none' : '';
        }
        if (typeof renderRoomsSection === 'function') {
            try { renderRoomsSection(); } catch (e) { console.error(e); }
        }
    }
    const switchToRoom = document.getElementById('switchTabToRoomBtn');
    if (switchToRoom) switchToRoom.style.display = (teacherMode && showWidgetRoom) ? '' : 'none';
    const teachingLoadCard = document.getElementById('widgetTeachingLoadCard');
    if (teachingLoadCard) {
        const visible = teacherMode && showWidgetTeachingLoad;
        teachingLoadCard.style.display = visible ? '' : 'none';
        if (visible && typeof renderTeachingLoad === 'function') {
            try { renderTeachingLoad(); } catch (e) { console.error(e); }
        }
    }
    const roomOccupancyCard = document.getElementById('widgetRoomOccupancyCard');
    if (roomOccupancyCard) {
        const visible = teacherMode && showWidgetRoomOccupancy;
        roomOccupancyCard.style.display = visible ? '' : 'none';
        if (visible && typeof refreshRoomOccupancy === 'function') {
            try { refreshRoomOccupancy(false); } catch (e) { console.error(e); }
        }
    }
    const ww = document.getElementById('widgetWeatherCard');
    if (ww) ww.style.display = showWidgetWeather ? '' : 'none';
    if (ww && showWidgetWeather && typeof renderWeatherWidget === 'function') {
        try { renderWeatherWidget(); } catch (e) { console.error(e); }
    }

    // Заметки 1..10
    for (let i = 1; i <= 10; i++) {
        const card = document.getElementById('widgetNotesCard' + i);
        if (card) card.style.display = getNoteWidgetVisibility(i) ? '' : 'none';
    }

    const wlp = document.getElementById('widgetLabsProCard');
    const wma = document.getElementById('widgetMoodleAvgGradeCard');
    const wms = document.getElementById('widgetMoodleSubjectGradesCard');
    const wat = document.getElementById('widgetMoodleAttendanceCard');

    const proReady = window.isProActive && window.hasLoadedMoodleStats;
    const proSidebar = document.getElementById('moodleProSidebar');
    const inProSidebar = (el) => !!(proSidebar && el && proSidebar.contains(el));

    // Внутри полноэкранной Pro-модалки виджеты показываются всегда,
    // когда данные загружены: это отдельная колонка, а не сетка с настройками.
    if (wlp) wlp.style.display = (inProSidebar(wlp) ? proReady
        : (proReady && showWidgetLabsPro)) ? '' : 'none';
    if (wma) wma.style.display = (inProSidebar(wma) ? proReady
        : (proReady && showWidgetMoodleAvg)) ? '' : 'none';
    if (wms) wms.style.display = (inProSidebar(wms) ? proReady
        : (proReady && showWidgetMoodleSubj)) ? '' : 'none';
    if (wat) wat.style.display = (inProSidebar(wat) ? proReady
        : (proReady && showWidgetAttendance)) ? '' : 'none';

    const proGroup = document.getElementById('proWidgetSettingsGroup');
    if (proGroup) proGroup.style.display = teacherMode ? 'none' : '';
    const proLockMsg = document.getElementById('proWidgetsLockedMsg');
    const proGrid = document.getElementById('proWidgetsGrid');
    if (proLockMsg && proGrid) {
        const proOn = !teacherMode && (
            window.isProActive
            || (typeof isMoodleProPersisted === 'function' && isMoodleProPersisted())
        );
        if (teacherMode) {
            proLockMsg.style.display = 'none';
            proGrid.style.display = 'none';
        } else if (proOn) {
            proLockMsg.style.display = 'none';
            proGrid.style.display = '';
        } else {
            proLockMsg.style.display = 'flex';
            proGrid.style.display = 'none';
        }
        if (typeof syncProWidgetsLockUI === 'function') syncProWidgetsLockUI(proOn);
    }

    const emptyState = document.getElementById('widgetsEmptyState');
    if (emptyState) {
        const rightZone = document.getElementById('rightWidgetsZone');
        let anyRightVisible = false;
        if (rightZone) {
            rightZone.querySelectorAll('.widget-card[data-draggable-widget]').forEach(el => {
                if (el.style.display !== 'none') anyRightVisible = true;
            });
        }
        emptyState.style.display = anyRightVisible ? 'none' : '';
    }

    const _syncChartsAfterVisibility = () => {
        if (typeof resizeDashboardCharts === 'function') resizeDashboardCharts();
        if (!window.isProActive && showWidgetLabs && !teacherMode && typeof renderCharts === 'function') {
            const c = document.getElementById('labStatsChart');
            if (c && c.width === 0 && c.parentElement && c.parentElement.clientWidth > 0) {
                try { renderCharts(); } catch (e) {}
            }
        }
        if (proReady && typeof resizeProWidgets === 'function') {
            resizeProWidgets();
        }
    };
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(_syncChartsAfterVisibility);
    } else {
        _syncChartsAfterVisibility();
    }
}