// Глобальный поиск: инлайн-поле в шапке + модалка (fallback для Ctrl+K).
// v3.18.0: поле #globalSearchInput вместо кнопки. Результаты —
// выпадашкой под полем, как у автокомплита группы.
// v3.19.0: Защита от автозаполнения браузера при фоновых процессах.

let _searchDebounceTimer = null;
let _searchResults = { tasks: [], events: [], lessons: [], teachers: [], rooms: [] };
let _searchLastQuery = '';

const _searchMeta = { count: 0, query: '' };

const SEARCHABLE_WIDGETS = [
    { id: 'widgetMiniCalCard', name: 'Мини-календарь', group: 'Виджеты' },
    { id: 'widgetGlobalCard', name: 'Глобальный виджет', group: 'Виджеты' },
    { id: 'widgetLabsCard', name: 'Лабораторные', group: 'Виджеты' },
    { id: 'widgetSuggestionsCard', name: 'Подсказки', group: 'Виджеты' },
    { id: 'widgetPacingCard', name: 'Темп семестра', group: 'Виджеты' },
    { id: 'widgetNotesCard1', name: 'Заметки', group: 'Виджеты' },
    { id: 'widgetMoodleAvgGradeCard', name: 'Средний балл', group: 'Pro-виджеты' },
    { id: 'widgetMoodleSubjectGradesCard', name: 'Баллы по предмету', group: 'Pro-виджеты' },
    { id: 'widgetLabsProCard', name: 'Статистика сдач', group: 'Pro-виджеты' },
];

function _searchWidgets(query) {
    const q = (query || '').toLowerCase();
    return SEARCHABLE_WIDGETS.filter(w => w.name.toLowerCase().includes(q));
}

const SEARCHABLE_SETTINGS = [
    // === Основное (tab-general) ===
    { name: 'Моя группа и подгруппа', tab: 'tab-general', target: 'groupSettingsGroup', keywords: 'группа подгруппа изменить фио преподаватель' },
    { name: 'Город погоды', tab: 'tab-general', target: 'settingsWeatherCityValue', keywords: 'погода город севастополь москва петербург сменить' },
    { name: 'ФИО преподавателей', tab: 'tab-general', target: 'settingsToggleTeacher', keywords: 'преподаватель фио показывать отображение пар' },
    { name: 'Номера аудиторий', tab: 'tab-general', target: 'settingsToggleLocation', keywords: 'аудитория кабинет номер показывать отображение пар' },
    { name: 'Табличный режим пар', tab: 'tab-general', target: 'settingsToggleExpandPairs', keywords: 'пары табличный таблица развёрнутый развернуть свернуть' },
    { name: 'Скрыть воскресенье', tab: 'tab-general', target: 'settingsToggleHideSunday', keywords: 'воскресенье скрыть выходной день' },
    { name: 'Как писать общие пары', tab: 'tab-general', target: 'settingsSharedPairFormat', keywords: 'общие пары формат написания' },
    { name: 'Показывать статус-строку', tab: 'tab-general', target: 'settingsToggleStatus', keywords: 'статус строка шапка показывать' },
    { name: 'Формат статус-строки', tab: 'tab-general', target: 'settingsStatusFormat', keywords: 'статус строка формат интервал обратный отсчёт' },
    { name: 'Точность статус-строки', tab: 'tab-general', target: 'settingsStatusPrecision', keywords: 'статус строка точность минуты секунды' },
    { name: 'Уведомления', tab: 'tab-general', target: 'settingsNotifEnabled', keywords: 'уведомления напоминания включить выключить' },
    { name: 'Уведомление до пары', tab: 'tab-general', target: 'settingsNotifBefore', keywords: 'уведомление до пары за заранее минут часов' },
    { name: 'Уведомление во время пары', tab: 'tab-general', target: 'settingsNotifAtStart', keywords: 'уведомление начало пары во время отметиться' },
    { name: 'Уведомление до конца пары', tab: 'tab-general', target: 'settingsNotifBeforeEnd', keywords: 'уведомление до конца пары завершение' },
    { name: 'Запускать при включении', tab: 'tab-general', target: 'settingsToggleAutostart', keywords: 'автозапуск запуск включение windows система приложение' },
    { name: 'Открывать на полный экран (F11)', tab: 'tab-general', target: 'settingsToggleStartFullscreen', keywords: 'полный экран fullscreen f11 окно развернуть приложение' },
    { name: 'Спящий режим', tab: 'tab-general', target: 'settingsToggleSleepMode', keywords: 'ежик ёжики спящий режим светлячки анимация' },

    // === Виджеты (tab-widgets) ===
    { name: 'Раздельные друзья и преподаватели', tab: 'tab-widgets', target: 'settingsToggleSeparateFriendsTeachers', keywords: 'друзья преподаватели вкладки раздельно показ разделов' },
    { name: 'Раздел друзей', tab: 'tab-widgets', target: 'settingsToggleFriendsSection', keywords: 'друзья коллеги раздел показать скрыть' },
    { name: 'Раздел преподавателей', tab: 'tab-widgets', target: 'settingsToggleTeachersSection', keywords: 'преподаватели раздел показать скрыть' },
    { name: 'Раздел аудиторий', tab: 'tab-widgets', target: 'settingsToggleWidgetRoom', keywords: 'аудитории раздел расписание кабинетов показать скрыть' },
    { name: 'Виджет: мини-календарь', tab: 'tab-widgets', target: 'settingsToggleWidgetMiniCal', keywords: 'виджет мини календарь месяц' },
    { name: 'Виджет: остаток пар', tab: 'tab-widgets', target: 'settingsToggleWidgetGlobal', keywords: 'виджет глобальная статистика остаток пар диаграмма' },
    { name: 'Виджет: лабораторные', tab: 'tab-widgets', target: 'settingsToggleWidgetLabs', keywords: 'виджет лабы лабораторные' },
    { name: 'Виджет: предложения', tab: 'tab-widgets', target: 'settingsToggleWidgetSuggestions', keywords: 'виджет предложения подсказки' },
    { name: 'Виджет: темп сдачи лаб', tab: 'tab-widgets', target: 'settingsToggleWidgetPacing', keywords: 'виджет темп семестр сдача лаб' },
    { name: 'Виджет: погода', tab: 'tab-widgets', target: 'settingsToggleWidgetWeather', keywords: 'виджет погода прогноз' },
    { name: 'Виджет: свободные аудитории', tab: 'tab-widgets', target: 'settingsToggleWidgetRoomOccupancy', keywords: 'виджет свободные аудитории занятость комнаты' },
    { name: 'Виджет: нагрузка преподавателя', tab: 'tab-widgets', target: 'settingsToggleWidgetTeachingLoad', keywords: 'виджет нагрузка преподаватель' },
    { name: 'Виджет: статистика сдач (Pro)', tab: 'tab-widgets', target: 'settingsToggleWidgetLabsPro', keywords: 'виджет статистика сдач диаграмма pro moodle лабы' },
    { name: 'Виджет: средний балл (Pro)', tab: 'tab-widgets', target: 'settingsToggleWidgetMoodleAvg', keywords: 'виджет средний балл pro moodle' },
    { name: 'Виджет: баллы по предмету (Pro)', tab: 'tab-widgets', target: 'settingsToggleWidgetMoodleSubj', keywords: 'виджет баллы по предмету диаграмма pro moodle' },
    { name: 'Виджет: посещаемость (Pro)', tab: 'tab-widgets', target: 'settingsToggleWidgetAttendance', keywords: 'виджет посещаемость pro moodle' },

    // === Оформление / Темы (tab-appearance) ===
    { name: 'Новогодняя атмосфера', tab: 'tab-appearance', target: 'settingsToggleNewYearMode', keywords: 'новый год новогодняя атмосфера снег колпаки сугробы ёлка елка счётчик счетчик зима праздник' },
    { name: 'Тема: Светлая', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="light"]', keywords: 'оформление тема светлая базовые' },
    { name: 'Тема: Тёмная', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="dark"]', keywords: 'оформление тема тёмная темная базовые' },
    { name: 'Особые темы: светлый / тёмный режим', tab: 'tab-appearance', target: 'specialThemesModeBtn', keywords: 'особые темы кружок режим светлый тёмный темный переключатель' },
    { name: 'Тема: Лесная (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="forest"]', themeMode: 'light', keywords: 'оформление тема лесная зелёная зеленая особые' },
    { name: 'Тема: Лимон (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="lemon"]', themeMode: 'light', keywords: 'оформление тема лимон жёлтая желтая особые' },
    { name: 'Тема: Океан (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="ocean"]', themeMode: 'light', keywords: 'оформление тема океан синяя голубая особые' },
    { name: 'Тема: Ежики (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="hedgehog"]', themeMode: 'light', keywords: 'оформление тема ежики ёжики особые' },
    { name: 'Тема: Южный (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="southpark"]', themeMode: 'light', keywords: 'оформление тема южный парк south park особые' },
    { name: 'Тема: Сакура (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="anime"]', themeMode: 'light', keywords: 'оформление тема сакура аниме розовая особые' },
    { name: 'Тема: Лаванда (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="lavender"]', themeMode: 'light', keywords: 'оформление тема лаванда фиолетовая особые' },
    { name: 'Тема: Осень (светлая)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="autumn"]', themeMode: 'light', keywords: 'оформление тема осень оранжевая тёплая особые' },
    { name: 'Тема: Лесная (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="forest-dark"]', themeMode: 'dark', keywords: 'оформление тема лесная тёмная темная зелёная особые' },
    { name: 'Тема: Лимон (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="lemon-dark"]', themeMode: 'dark', keywords: 'оформление тема лимон тёмная темная жёлтая особые' },
    { name: 'Тема: Океан (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="ocean-dark"]', themeMode: 'dark', keywords: 'оформление тема океан тёмная темная синяя особые' },
    { name: 'Тема: Ежики (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="hedgehog-dark"]', themeMode: 'dark', keywords: 'оформление тема ежики ёжики тёмная темная особые' },
    { name: 'Тема: Южный (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="southpark-dark"]', themeMode: 'dark', keywords: 'оформление тема южный парк тёмная темная особые' },
    { name: 'Тема: Сакура (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="anime-dark"]', themeMode: 'dark', keywords: 'оформление тема сакура аниме тёмная темная особые' },
    { name: 'Тема: Лаванда (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="lavender-dark"]', themeMode: 'dark', keywords: 'оформление тема лаванда тёмная темная фиолетовая особые' },
    { name: 'Тема: Осень (тёмная)', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="autumn-dark"]', themeMode: 'dark', keywords: 'оформление тема осень тёмная темная оранжевая особые' },
    { name: 'Тема: OLED Deep', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="oled"]', keywords: 'оформление тема oled deep чёрная черная' },
    { name: 'Тема: OLED Warm', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="oled-warm"]', keywords: 'оформление тема oled warm тёплая теплая чёрная' },
    { name: 'Тема: OLED Emerald', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="oled-matrix"]', keywords: 'оформление тема oled emerald зелёная матрица' },
    { name: 'Тема: OLED Rose', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="oled-rose"]', keywords: 'оформление тема oled rose розовая' },
    { name: 'Своя тема', tab: 'tab-appearance', targetSelector: 'button[data-theme-id="custom"]', keywords: 'оформление своя тема кастом конструктор создать' },
    { name: 'Своя тема: основа (готовая тема)', tab: 'tab-appearance', target: 'customThemeBaseSelect', needsCustomPanel: true, keywords: 'своя тема основа база выбрать готовую' },
    { name: 'Своя тема: сохранить пресет', tab: 'tab-appearance', target: 'customThemePresetName', needsCustomPanel: true, keywords: 'своя тема сохранить пресет название' },
    { name: 'Своя тема: цвета', tab: 'tab-appearance', target: 'customThemeAdvancedToggle', needsCustomPanel: true, keywords: 'своя тема цвета палитра показать все цвета сбросить' },
    { name: 'Своя тема: фото фона', tab: 'tab-appearance', target: 'customThemePhotoFile', needsCustomPanel: true, keywords: 'своя тема фото фон картинка обои прозрачность цвета с фото' },
    { name: 'Своя тема: стикеры (эмодзи)', tab: 'tab-appearance', target: 'customThemeStickers', needsCustomPanel: true, keywords: 'своя тема стикеры эмодзи прозрачность' },

    // === Данные / Система (tab-system) ===
    { name: 'Режим работы (Студент / Преподаватель)', tab: 'tab-system', target: 'roleSettingsGroup', keywords: 'режим работы роль студент преподаватель сменить' },
    { name: 'Экспорт расписания и заметок (.ics)', tab: 'tab-system', target: 'exportSettingsGroup', keywords: 'экспорт скачать расписание заметки ics календарь' },
    { name: 'Резервная копия и восстановление', tab: 'tab-system', target: 'backupSettingsGroup', keywords: 'резервная копия бэкап backup скачать восстановить json' },
    { name: 'Еж Про (Moodle): вход и настройки', tab: 'tab-system', target: 'proSettingsGroup', keywords: 'еж про moodle мудл войти настройки' },
    { name: 'Синхронизация Moodle при запуске', tab: 'tab-system', target: 'settingsToggleMoodleSyncOnStart', keywords: 'moodle синхронизация запуск про режим' },
    { name: 'Безопасность: пароль при входе', tab: 'tab-system', target: 'appLockSettingsGroup', keywords: 'безопасность пароль вход задать сменить отключить заблокировать блокировка' },
    { name: 'Обновления приложения', tab: 'tab-system', target: 'updaterSettingsGroup', keywords: 'обновления версия проверить скачать установить автопроверка github' },
    { name: 'Автопроверка обновлений при запуске', tab: 'tab-system', target: 'updaterAutoCheck', keywords: 'обновления автопроверка запуск' },
    { name: 'Проверить обновления', tab: 'tab-system', target: 'updaterCheckBtn', keywords: 'проверить обновления скачать' },
    { name: 'Синхронизация пар с СевГУ', tab: 'tab-system', target: 'syncSettingsGroup', keywords: 'синхронизация обновить пары сервер севгу' },

    // === Разработчик (tab-dev) ===
    { name: 'Режим разработчика и логи', tab: 'tab-dev', target: 'devLogsList', devOnly: true, keywords: 'разработчик логи ошибки сервер действия api выключить' },
    { name: 'Поиск по логам', tab: 'tab-dev', target: 'devLogSearchInput', devOnly: true, keywords: 'разработчик поиск логи фильтр ошибки' },
    { name: 'Фильтр логов', tab: 'tab-dev', target: 'devLogFilterGroup', devOnly: true, keywords: 'разработчик фильтр логи ошибки пред действия api сервер' },
];

function _collectDynamicSettings() {
    if (typeof document === 'undefined' || !document.getElementById) return [];
    const modal = document.getElementById('settingsModal');
    if (!modal || !modal.querySelectorAll) return [];
    const devEnabled = (typeof isDevModeEnabled === 'function' && isDevModeEnabled());
    const knownTargets = new Set(SEARCHABLE_SETTINGS.map(s => s.target || s.targetSelector).filter(Boolean));
    const knownNames = new Set(SEARCHABLE_SETTINGS.map(s => s.name.toLowerCase()));
    const dynamic = [];
    const panes = modal.querySelectorAll('.tab-pane[id]');
    panes.forEach(pane => {
        const tabId = pane.id;
        if (tabId === 'tab-dev' && !devEnabled) return;
        const nodes = pane.querySelectorAll('label.settings-row, label.form-check-label, .settings-group-title, button[id], .theme-btn');
        nodes.forEach(el => {
            const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length < 2) return;
            const low = text.toLowerCase();
            if (knownNames.has(low)) return;
            const targetId = el.id || el.htmlFor || '';
            const themeAttr = el.getAttribute && el.getAttribute('data-theme-id');
            const targetSelector = themeAttr ? `button[data-theme-id="${themeAttr}"]` : '';
            const key = targetId || targetSelector;
            if (key && knownTargets.has(key)) return;
            if (key) knownTargets.add(key);
            knownNames.add(low);
            dynamic.push({
                name: text.slice(0, 70),
                tab: tabId,
                target: targetId || tabId,
                targetSelector: targetSelector || '',
                keywords: low,
                themeMode: themeAttr && themeAttr.endsWith('-dark') ? 'dark' : '',
            });
        });
    });
    return dynamic;
}

function _searchSettings(query) {
    const q = (query || '').toLowerCase().trim();
    if (!q) return [];
    const devEnabled = (typeof isDevModeEnabled === 'function' && isDevModeEnabled());
    const base = SEARCHABLE_SETTINGS.filter(s => !s.devOnly || devEnabled);
    const all = base.concat(_collectDynamicSettings());
    const tokens = q.split(/\s+/).filter(Boolean);
    return all.filter(s => {
        const hay = `${s.name} ${s.keywords || ''}`.toLowerCase();
        return tokens.every(tok => hay.includes(tok));
    });
}

function _flashSearchTarget(target) {
    if (!target) return;
    const selector = 'input:not([type="hidden"]), select, textarea, button';
    const control = target.matches(selector)
        ? target
        : (target.querySelector(selector) || target.closest('button'));
    // Подсвечиваем строку настройки целиком, а не крошечный чекбокс:
    // иначе визуально «ничего не нашлось».
    const highlight = target.closest('label.settings-row')
        || target.closest('label')
        || target.closest('.settings-group')
        || target;
    highlight.scrollIntoView({ block: 'center', behavior: 'smooth' });
    highlight.classList.add('search-target-flash');
    if (control && typeof control.focus === 'function') {
        try { control.focus({ preventScroll: true }); } catch (e) { control.focus(); }
    }
    setTimeout(() => highlight.classList.remove('search-target-flash'), 1600);
}

function openSearchSetting(tabId, targetId, targetSelector, themeMode, needsCustomPanel) {
    let applied = false;
    const apply = () => {
        if (applied) return;
        applied = true;
        setTimeout(() => {
            const tabBtn = document.querySelector(`#settingsModal .nav-link[data-bs-target="#${tabId}"]`);
            if (tabBtn && typeof bootstrap !== 'undefined') {
                try { bootstrap.Tab.getOrCreateInstance(tabBtn).show(); } catch (e) { tabBtn.click(); }
            }
            if (themeMode && (themeMode === 'dark' || themeMode === 'light')
                    && typeof specialThemesDarkMode !== 'undefined'
                    && typeof syncSpecialThemesModeUI === 'function') {
                specialThemesDarkMode = (themeMode === 'dark');
                try { localStorage.setItem('specialThemesDarkMode', specialThemesDarkMode ? '1' : '0'); } catch (e) { /* ignore */ }
                syncSpecialThemesModeUI();
            }
            if (needsCustomPanel) {
                const panel = document.getElementById('customThemePanel');
                if (panel && panel.style.display === 'none') {
                    panel.style.display = 'block';
                }
            }
            let target = targetSelector ? document.querySelector(`#settingsModal ${targetSelector}`) : null;
            if (!target && targetId) target = document.getElementById(targetId);
            if (!target) target = document.getElementById(tabId);
            _flashSearchTarget(target);
            // «Город погоды» — это кнопка, которая раскрывает отдельную
            // модалку; без клика поиск только подсвечивал бы закрытую строку.
            if (targetId === 'settingsWeatherCityValue'
                    && typeof openWeatherCityPickerFromSettings === 'function') {
                openWeatherCityPickerFromSettings();
            }
        }, 30);
    };

    const modalEl = document.getElementById('settingsModal');
    if (modalEl && modalEl.classList.contains('show')) {
        apply();
        return;
    }
    if (modalEl && typeof bootstrap !== 'undefined') {
        // Ждём окончания анимации: openSettingsModal выставляет вкладку
        // «Общие», и переключение до shown.bs.modal могло быть перебито.
        modalEl.addEventListener('shown.bs.modal', apply, { once: true });
    }
    if (typeof openSettingsModal === 'function') openSettingsModal();
    setTimeout(apply, 500);
}

function openSearchSettingFromResults(tabId, targetId, targetSelector, themeMode, needsCustomPanel) {
    if (typeof closeSearchModal === 'function') closeSearchModal();
    openSearchSetting(tabId, targetId, targetSelector, themeMode, needsCustomPanel);
}

// === Инлайн-поиск в шапке ===
let _inlineSearchDebounce = null;
let _inlineSearchQuery = '';
let _inlineSearchDropdown = null;

function initInlineSearch() {
    const input = document.getElementById('globalSearchInput');
    if (!input) return;

    if (!_inlineSearchDropdown) {
        _inlineSearchDropdown = document.createElement('div');
        _inlineSearchDropdown.id = 'globalSearchResults';
        _inlineSearchDropdown.className = 'autocomplete-list';
        document.body.appendChild(_inlineSearchDropdown);
    }
    const dropdown = _inlineSearchDropdown;

    function position() {
        const rect = input.getBoundingClientRect();
        dropdown.style.left = rect.left + 'px';
        dropdown.style.top = (rect.bottom + 2) + 'px';
        dropdown.style.width = Math.max(rect.width, 400) + 'px';
    }
    function hide() { dropdown.style.display = 'none'; }
    function show() { position(); dropdown.style.display = 'block'; }

    async function fetchAndRender(query) {
        try {
            const data = await apiSearch(query);
            if (_inlineSearchQuery !== query || document.activeElement !== input) return;
            _renderInlineResults(data, query);
            show();
        } catch (e) {
            console.error('[inline-search] failed', e);
            // Настройки ищутся локально — показываем их даже без ответа API.
            if (_inlineSearchQuery === query && document.activeElement === input) {
                _renderInlineResults({ tasks: [], events: [], lessons: [], teachers: [], rooms: [] }, query);
                show();
            }
        }
    }

    function _renderInlineResults(data, q) {
        const tasks    = Array.isArray(data.tasks)    ? data.tasks    : [];
        const events   = Array.isArray(data.events)   ? data.events   : [];
        const lessons  = Array.isArray(data.lessons)  ? data.lessons  : [];
        const teachers = Array.isArray(data.teachers) ? data.teachers : [];
        const rooms    = Array.isArray(data.rooms)    ? data.rooms    : [];
        const widgets  = _searchWidgets(q);
        const settings = _searchSettings(q);

        if (tasks.length + events.length + lessons.length + teachers.length + rooms.length + widgets.length + settings.length === 0) {
            dropdown.innerHTML = `<div class="autocomplete-item autocomplete-empty">Ничего не найдено по «${escapeHtml(q)}»</div>`;
            return;
        }

        let html = '';
        if (tasks.length > 0) {
            html += `<div class="search-section-title" style="padding: 6px 14px 2px; margin: 0;">📝 Заметки</div>`;
            tasks.slice(0, 4).forEach(t => {
                const dateRu = t.date ? formatDateRu(t.date) : '';
                html += `<div class="autocomplete-item" data-action="date" data-date="${escapeAttr(t.date || '')}" style="display: flex; align-items: baseline; gap: 8px; white-space: normal;">
                    <span style="color: var(--text-muted); font-size: 0.8em; flex-shrink: 0; min-width: 68px;">${escapeHtml(dateRu)}</span>
                    <span style="flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${highlightText(t.text || '', q)}</span>
                </div>`;
            });
        }
        if (lessons.length > 0) {
            html += `<div class="search-section-title" style="padding: 6px 14px 2px; margin: 0;">📚 Пары</div>`;
            lessons.slice(0, 4).forEach(p => {
                const dateRu = p.date ? formatDateRu(p.date) : '';
                const label = p.custom_name ? `${p.custom_name} (${p.lesson || ''})` : (p.lesson || '');
                const meta = [p.time_range, p.type_name, p.location].filter(Boolean).map(escapeHtml).join(' · ');
                html += `<div class="autocomplete-item" data-action="date" data-date="${escapeAttr(p.date || '')}" style="display: flex; align-items: baseline; gap: 8px; white-space: normal;">
                    <span style="color: var(--text-muted); font-size: 0.8em; flex-shrink: 0; min-width: 68px;">${escapeHtml(dateRu)}</span>
                    <span style="flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${highlightText(label, q)}${meta ? ' <span class="text-muted small">' + meta + '</span>' : ''}</span>
                </div>`;
            });
        }
        if (events.length > 0) {
            html += `<div class="search-section-title" style="padding: 6px 14px 2px; margin: 0;">🎯 События</div>`;
            events.slice(0, 4).forEach(ev => {
                const dateRu = ev.base_date ? formatDateRu(ev.base_date) : '';
                const label = ev.custom_name ? `${ev.custom_name} (${ev.lesson || ''})` : (ev.lesson || '');
                html += `<div class="autocomplete-item" data-action="date" data-date="${escapeAttr(ev.base_date || '')}" style="display: flex; align-items: baseline; gap: 8px; white-space: normal;">
                    <span style="color: var(--text-muted); font-size: 0.8em; flex-shrink: 0; min-width: 68px;">${escapeHtml(dateRu)}</span>
                    <span style="flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${highlightText(label, q)}</span>
                </div>`;
            });
        }
        if (teachers.length > 0) {
            html += `<div class="search-section-title" style="padding: 6px 14px 2px; margin: 0;">🎓 Преподаватели</div>`;
            teachers.slice(0, 4).forEach(t => {
                html += `<div class="autocomplete-item" data-action="teacher" data-slug="${escapeAttr(t.slug)}" data-name="${escapeAttr(t.name)}">🎓 ${highlightText(t.name, q)}</div>`;
            });
        }
        if (rooms.length > 0) {
            html += `<div class="search-section-title" style="padding: 6px 14px 2px; margin: 0;">🚪 Аудитории</div>`;
            rooms.slice(0, 4).forEach(r => {
                html += `<div class="autocomplete-item" data-action="room" data-room="${escapeAttr(r)}">🚪 ${highlightText(r, q)}</div>`;
            });
        }
        if (widgets.length > 0) {
            html += `<div class="search-section-title" style="padding: 6px 14px 2px; margin: 0;">🧩 Виджеты</div>`;
            widgets.slice(0, 4).forEach(w => {
                html += `<div class="autocomplete-item" data-action="widget" data-widget="${escapeAttr(w.id)}">🧩 ${highlightText(w.name, q)}</div>`;
            });
        }
        if (settings.length > 0) {
            html += `<div class="search-section-title" style="padding: 6px 14px 2px; margin: 0;">⚙️ Настройки</div>`;
            settings.slice(0, 10).forEach(s => {
                html += `<div class="autocomplete-item" data-action="setting" data-tab="${escapeAttr(s.tab)}" data-target="${escapeAttr(s.target || '')}" data-selector="${escapeAttr(s.targetSelector || '')}" data-theme-mode="${escapeAttr(s.themeMode || '')}" data-custom-panel="${s.needsCustomPanel ? '1' : ''}">⚙️ ${highlightText(s.name, q)}</div>`;
            });
        }
        dropdown.innerHTML = html;
    }

    input.addEventListener('input', () => {
        // ЗАЩИТА ОТ АВТОЗАПОЛНЕНИЯ: если браузер вставил текст, пока мы не в поле —
        // немедленно очищаем его и скрываем выпадашку.
        if (document.activeElement !== input) {
            input.value = '';
            _inlineSearchQuery = '';
            hide();
            return;
        }

        _inlineSearchQuery = input.value.trim();
        if (_inlineSearchDebounce) clearTimeout(_inlineSearchDebounce);
        if (_inlineSearchQuery.length < 2) { hide(); return; }
        _inlineSearchDebounce = setTimeout(() => fetchAndRender(_inlineSearchQuery), 220);
    });

    input.addEventListener('focus', () => {
        const q = input.value.trim();
        if (q.length >= 2) {
            _inlineSearchQuery = q;
            fetchAndRender(q);
        }
    });

    input.addEventListener('blur', () => {
        setTimeout(hide, 180);
    });

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { hide(); input.blur(); }
        if (e.key === 'Enter') {
            e.preventDefault();
            // Enter запускает первый результат любого типа, а не только дату.
            const first = dropdown.querySelector('.autocomplete-item[data-action]');
            if (first) first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        }
    });

    dropdown.addEventListener('mousedown', (e) => {
        const item = e.target.closest('.autocomplete-item[data-action]');
        if (!item) return;
        e.preventDefault();
        const action = item.dataset.action;
        if (action === 'teacher') {
            hide();
            onSearchTeacherClick(item.dataset.name || '');
        } else if (action === 'widget') {
            hide();
            if (typeof openWidgetsSettings === 'function') openWidgetsSettings();
            else if (typeof openSettingsModal === 'function') openSettingsModal();
        } else if (action === 'setting') {
            hide();
            openSearchSetting(
                item.dataset.tab,
                item.dataset.target,
                item.dataset.selector || '',
                item.dataset.themeMode || '',
                item.dataset.customPanel === '1'
            );
        } else if (action === 'room') {
            hide();
            const room = item.dataset.room || '';
            if (room && navigator.clipboard) navigator.clipboard.writeText(room).catch(() => {});
            if (typeof showUpdateNotification === 'function') {
                showUpdateNotification(`🚪 ${room} — скопировано`);
            }
        } else {
            onInlineSearchClick(item.dataset.date);
        }
    });

    window.addEventListener('scroll', () => { if (dropdown.style.display === 'block') position(); }, true);
    window.addEventListener('resize', () => { if (dropdown.style.display === 'block') position(); });
}

function onInlineSearchClick(dateStr) {
    const input = document.getElementById('globalSearchInput');
    if (input) input.value = '';
    if (_inlineSearchDropdown) _inlineSearchDropdown.style.display = 'none';
    if (typeof jumpToDate === 'function') jumpToDate(dateStr);
}

async function onSearchTeacherClick(name) {
    if (!name) return;
    if (typeof showAddTeacherModal === 'function') {
        await showAddTeacherModal();
        const input = document.getElementById('teacherAddInput');
        if (input) {
            input.value = name;
            input.focus();
            if (typeof renderTeacherSuggestions === 'function') {
                renderTeacherSuggestions(name);
            }
        }
    }
}

// === Модалка поиска (Ctrl+K fallback) ===

function openSearchModal() {
    const modalEl = document.getElementById('searchModal');
    if (!modalEl) {
        console.warn('[search] modal #searchModal не найден в DOM');
        return;
    }
    const modal = bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl);
    modal.show();
}

function closeSearchModal() {
    const modalEl = document.getElementById('searchModal');
    const modal = bootstrap.Modal.getInstance(modalEl);
    if (modal) modal.hide();
}

function initSearch() {
    const input = document.getElementById('searchInput');
    const modalEl = document.getElementById('searchModal');

    if (!input) return;
    if (!modalEl) return;

    input.addEventListener('input', () => {
        // Аналогичная защита для поля в модалке
        if (document.activeElement !== input) {
            input.value = '';
            return;
        }
        if (_searchDebounceTimer) clearTimeout(_searchDebounceTimer);
        _searchDebounceTimer = setTimeout(() => runSearch(input.value), 220);
    });

    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            jumpToFirstResult();
        }
    });

    modalEl.addEventListener('shown.bs.modal', () => {
        input.focus();
        input.select();
    });
    modalEl.addEventListener('hidden.bs.modal', () => {
        input.value = '';
        _searchResults = { tasks: [], events: [], lessons: [], teachers: [], rooms: [] };
        _searchLastQuery = '';
        _searchMeta.count = 0;
        _searchMeta.query = '';
        renderSearchResults();
    });
}

async function runSearch(rawQuery) {
    const q = (rawQuery || '').trim();
    _searchLastQuery = q;
    _searchMeta.query = q;

    const container = document.getElementById('searchResults');

    if (q.length < 2) {
        _searchResults = { tasks: [], events: [], lessons: [], teachers: [], rooms: [] };
        _searchMeta.count = 0;
        renderSearchResults();
        return;
    }

    if (container) {
        container.innerHTML = '<div class="text-center text-muted small py-4">⏳ Ищем…</div>';
    }

    try {
        const data = await apiSearch(q);
        if (q !== _searchLastQuery) return;

        _searchResults = {
            tasks:    Array.isArray(data.tasks)    ? data.tasks    : [],
            events:   Array.isArray(data.events)   ? data.events   : [],
            lessons:  Array.isArray(data.lessons)  ? data.lessons  : [],
            teachers: Array.isArray(data.teachers) ? data.teachers : [],
            rooms:    Array.isArray(data.rooms)    ? data.rooms    : [],
            widgets:  typeof _searchWidgets === 'function' ? _searchWidgets(q) : [],
            settings: typeof _searchSettings === 'function' ? _searchSettings(q) : [],
        };
        _searchMeta.count = (typeof data.count === 'number')
            ? data.count
            : (_searchResults.tasks.length + _searchResults.events.length);
        renderSearchResults();

    } catch (e) {
        console.error('[search] request failed:', e);
        if (q !== _searchLastQuery) return;
        _searchResults = { tasks: [], events: [], lessons: [], teachers: [], rooms: [], widgets: [], settings: [] };
        _searchMeta.count = 0;
        if (container) {
            const status = e && e.status ? ` (HTTP ${e.status})` : '';
            container.innerHTML = `
                <div class="text-center text-danger small py-4">
                    ❌ Ошибка поиска${status}<br>
                    <span class="text-muted">${escapeHtml(e.message || String(e))}</span>
                </div>`;
        }
    }
}

function renderSearchResults() {
    const container = document.getElementById('searchResults');
    if (!container) return;

    const q = _searchLastQuery;

    if (q.length < 2) {
        container.innerHTML = '<div class="text-center text-muted small py-4">Начните вводить запрос (минимум 2 символа)</div>';
        return;
    }

    const tasks    = _searchResults.tasks    || [];
    const events   = _searchResults.events   || [];
    const lessons  = _searchResults.lessons  || [];
    const teachers = _searchResults.teachers || [];
    const rooms    = _searchResults.rooms    || [];
    const widgets  = _searchWidgets(q);
    const settings = _searchSettings(q);

    const total = tasks.length + events.length + lessons.length
        + teachers.length + rooms.length + widgets.length + settings.length;

    if (total === 0) {
        container.innerHTML = `
            <div class="text-center text-muted small py-4">
                Ничего не найдено по запросу «${escapeHtml(q)}»
            </div>
            <div class="search-meta">Запрос: «${escapeHtml(q)}» · Найдено: 0</div>`;
        return;
    }

    let html = '';

    if (tasks.length > 0) {
        html += `<div class="search-section-title">📝 Заметки · ${tasks.length}</div>`;
        tasks.forEach(t => {
            const label = statusLabel(t.status);
            const color = statusColor(t.status);
            const dateStr = t.date ? formatDateRu(t.date) : '';
            html += `
                <div class="search-result-card" onclick="onSearchResultClick('${escapeJsString(t.date || '')}')">
                    <div class="d-flex justify-content-between align-items-start mb-1">
                        <span class="text-muted small">📅 ${escapeHtml(dateStr)}</span>
                        <span class="badge" style="background:${escapeAttr(color)}; font-size:0.65em;">${escapeHtml(label)}</span>
                    </div>
                    <div class="search-result-text">${highlightText(t.text || '', q)}</div>
                </div>`;
        });
    }

    if (lessons.length > 0) {
        html += `<div class="search-section-title mt-3">📚 Пары · ${lessons.length}</div>`;
        lessons.forEach(p => {
            const dateStr = p.date ? formatDateRu(p.date) : '';
            const titleHtml = p.custom_name
                ? `${highlightText(p.custom_name, q)} <span class="text-muted small fw-normal">(${highlightText(p.lesson || '', q)})</span>`
                : highlightText(p.lesson || '', q);
            const extra = [p.time_range, p.type_name, p.location, p.teacher]
                .filter(Boolean).map(escapeHtml).join(' · ');
            html += `
                <div class="search-result-card" onclick="onSearchResultClick('${escapeJsString(p.date || '')}')">
                    <div class="d-flex justify-content-between align-items-start mb-1">
                        <span class="text-muted small">📅 ${escapeHtml(dateStr)}</span>
                    </div>
                    <div class="search-result-text">${titleHtml}</div>
                    ${extra ? `<div class="text-muted small mt-1">${extra}</div>` : ''}
                </div>`;
        });
    }

    if (events.length > 0) {
        html += `<div class="search-section-title mt-3">🎯 События · ${events.length}</div>`;
        events.forEach(ev => {
            const kindLabel = ev.is_event ? 'Событие' : 'Пара';
            const kindColor = ev.is_event ? '#10b981' : '#8b5cf6';
            const dateStr = ev.base_date ? formatDateRu(ev.base_date) : '';
            const titleHtml = ev.custom_name
                ? `${highlightText(ev.custom_name, q)} <span class="text-muted small fw-normal">(${highlightText(ev.lesson || '', q)})</span>`
                : highlightText(ev.lesson || '', q);
            const time = ev.time_range ? ` · ${escapeHtml(ev.time_range)}` : '';
            const extra = [];
            if (ev.type_name) extra.push(escapeHtml(ev.type_name));
            if (ev.location)  extra.push(escapeHtml(ev.location));
            if (ev.teacher)   extra.push(escapeHtml(ev.teacher));
            html += `
                <div class="search-result-card" onclick="onSearchResultClick('${escapeJsString(ev.base_date)}')">
                    <div class="d-flex justify-content-between align-items-start mb-1">
                        <span class="text-muted small">📅 ${escapeHtml(dateStr)}${time}</span>
                        <span class="badge" style="background:${kindColor}; font-size:0.65em;">${kindLabel}</span>
                    </div>
                    <div class="search-result-text">${titleHtml}</div>
                    ${extra.length ? `<div class="text-muted small mt-1">${extra.join(' · ')}</div>` : ''}
                </div>`;
        });
    }

    if (teachers.length > 0) {
        html += `<div class="search-section-title mt-3">🎓 Преподаватели · ${teachers.length}</div>`;
        teachers.forEach(t => {
            html += `
                <div class="search-result-card" onclick="closeSearchModal(); onSearchTeacherClick('${escapeJsString(t.name)}')">
                    <div class="search-result-text">🎓 ${highlightText(t.name, q)}</div>
                    <div class="text-muted small mt-1">Добавить в «Мои преподаватели»</div>
                </div>`;
        });
    }

    if (rooms.length > 0) {
        html += `<div class="search-section-title mt-3">🚪 Аудитории · ${rooms.length}</div>`;
        rooms.forEach(r => {
            html += `
                <div class="search-result-card" onclick="onSearchRoomClick('${escapeJsString(r)}')">
                    <div class="search-result-text">🚪 ${highlightText(r, q)}</div>
                </div>`;
        });
    }

    if (widgets.length > 0) {
        html += `<div class="search-section-title mt-3">🧩 Виджеты · ${widgets.length}</div>`;
        widgets.forEach(w => {
            html += `
                <div class="search-result-card" onclick="closeSearchModal(); if (typeof openWidgetsSettings === 'function') openWidgetsSettings(); else if (typeof openSettingsModal === 'function') openSettingsModal();">
                    <div class="search-result-text">🧩 ${highlightText(w.name, q)}</div>
                </div>`;
        });
    }

    if (settings.length > 0) {
        html += `<div class="search-section-title mt-3">⚙️ Настройки · ${settings.length}</div>`;
        settings.forEach(s => {
            html += `
                <div class="search-result-card" onclick="openSearchSettingFromResults('${escapeJsString(s.tab)}','${escapeJsString(s.target || '')}','${escapeJsString(s.targetSelector || '')}','${escapeJsString(s.themeMode || '')}',${s.needsCustomPanel ? 'true' : 'false'})">
                    <div class="search-result-text">⚙️ ${highlightText(s.name, q)}</div>
                    <div class="text-muted small mt-1">Открыть настройку</div>
                </div>`;
        });
    }

    html += `<div class="search-meta">Запрос: «${escapeHtml(q)}» · Найдено: ${total}</div>`;

    container.innerHTML = html;
}

function onSearchRoomClick(room) {
    if (room && navigator.clipboard) navigator.clipboard.writeText(room).catch(() => {});
    if (typeof showUpdateNotification === 'function') {
        showUpdateNotification(`🚪 ${room} — скопировано`);
    }
}

function onSearchResultClick(dateStr) {
    closeSearchModal();
    if (typeof jumpToDate === 'function') jumpToDate(dateStr);
}

function jumpToFirstResult() {
    if (_searchLastQuery.length < 2) return;
    const t = _searchResults.tasks || [];
    const e = _searchResults.events || [];
    const l = _searchResults.lessons || [];
    const tr = _searchResults.teachers || [];
    const rm = _searchResults.rooms || [];
    const wg = _searchResults.widgets || [];
    const st = _searchResults.settings || [];
    if (t.length > 0) return onSearchResultClick(t[0].date);
    if (l.length > 0) return onSearchResultClick(l[0].date);
    if (e.length > 0) return onSearchResultClick(e[0].base_date);
    if (tr.length > 0) {
        closeSearchModal();
        return onSearchTeacherClick(tr[0].name);
    }
    if (rm.length > 0) return onSearchRoomClick(rm[0]);
    if (wg.length > 0) {
        closeSearchModal();
        if (typeof openWidgetsSettings === 'function') openWidgetsSettings();
        else if (typeof openSettingsModal === 'function') openSettingsModal();
        return;
    }
    if (st.length > 0) return openSearchSettingFromResults(st[0].tab, st[0].target || '', st[0].targetSelector || '', st[0].themeMode || '', !!st[0].needsCustomPanel);
}

function statusLabel(s) {
    return ({
        green: 'Обычная',
        orange: 'Важная',
        red: 'Срочная',
        completed: 'Выполнено'
    })[s] || s || '';
}

function statusColor(s) {
    return ({
        green: '#10b981',
        orange: '#f59e0b',
        red: '#ef4444',
        completed: '#94a3b8'
    })[s] || '#94a3b8';
}

function highlightText(text, query) {
    const rawText = String(text || '');
    if (!query) return escapeHtml(rawText);

    // Ищем по исходному тексту и экранируем уже найденные фрагменты:
    // раньше regex строился по escapeHtml(query) и не находил & < > ".
    const regexSafe = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!regexSafe) return escapeHtml(rawText);

    try {
        const regex = new RegExp(`(${regexSafe})`, 'gi');
        let result = '';
        let lastIndex = 0;
        let m;
        while ((m = regex.exec(rawText)) !== null) {
            result += escapeHtml(rawText.slice(lastIndex, m.index));
            result += `<mark>${escapeHtml(m[0])}</mark>`;
            lastIndex = m.index + m[0].length;
            if (m[0].length === 0) regex.lastIndex++;
        }
        return result + escapeHtml(rawText.slice(lastIndex));
    } catch (e) {
        return escapeHtml(rawText);
    }
}