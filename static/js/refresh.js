// Принудительное обновление расписания с сервера СевГУ.
//
// Порядок работы (важно!):
//   1. showGlobalLoader() вызывается ПЕРВЫМ, до любых await.
//   2. Каждый шаг пишет в лоадер свой текст через setLoaderText().
//   3. Любая ошибка — console.error + понятный тост.
//   4. В finally лоадер скрывается, кнопка разблокируется.
//
// Защита от нажатий. Флаг _refreshInFlight предотвращает
// параллельный запуск: если предыдущий refresh ещё в работе,
// повторное нажатие игнорируется. Без этого бэкенд на лимите
// 10/min возвращал HTTP 429.

let _refreshInFlight = false;

// Пока шёл сетевой запрос, пользователь мог сменить группу. В этом
// случае ответ по старой группе применять нельзя — иначе он перезапишет
// cachedSchedule и перерисует календарь новой группы старыми парами.
function _stillSameSelection(group, subgroup) {
    const g = (document.getElementById('groupSelect')?.value || '').trim();
    const s = document.getElementById('subgroupSelect')?.value;
    return g === group && (subgroup === undefined || s === subgroup);
}

// Пока шёл запрос, могли выбрать другого преподавателя или сменить роль.
function _teacherSelectionChanged(slug) {
    const teacher = (typeof getEzhTeacher === 'function') ? getEzhTeacher() : null;
    const currentSlug = teacher ? (teacher.slug || '') : (localStorage.getItem('ezhTeacherSlug') || '');
    if (currentSlug !== slug) return true;
    return typeof isTeacherRole === 'function' && !isTeacherRole();
}

async function manualRefreshTeacher() {
    const teacher = (typeof getEzhTeacher === 'function')
        ? getEzhTeacher()
        : { slug: localStorage.getItem('ezhTeacherSlug') || '', name: '' };

    if (!teacher.slug) {
        if (typeof openTeacherRolePicker === 'function') openTeacherRolePicker();
        return;
    }

    const btn  = document.getElementById('refreshBtn');
    const icon = document.getElementById('refreshIcon');

    _refreshInFlight = true;
    showGlobalLoader('🔄 Обновляем расписание преподавателя...');
    if (btn)  btn.disabled = true;
    if (icon) icon.classList.add('refresh-spinning');

    // Погода обновляется параллельно с расписанием.
    if (typeof refreshWeather === 'function') refreshWeather();

    try {
        setLoaderText('🌐 Проверяем сайт расписания...');
        let health = null;
        try { health = await apiScheduleHealth(); } catch (e) { health = null; }
        if (_teacherSelectionChanged(teacher.slug)) return;
        // См. комментарий в manualRefresh: health не блокирует обновление.
        if (health && health.ok === false) {
            console.warn('[refresh] health says site is down, trying sync anyway');
        }

        const scopeKey = `teacher/${teacher.slug}`;
        const [raw, customData] = await Promise.all([
            apiGet('/api/teacher_schedule?slug=' + encodeURIComponent(teacher.slug) + '&force=1'),
            typeof apiLoadCustomSchedule === 'function'
                ? apiLoadCustomSchedule(scopeKey).catch(() => customScheduleItems)
                : Promise.resolve(customScheduleItems)
        ]);
        if (_teacherSelectionChanged(teacher.slug)) return;

        cachedSchedule = applyTimeFix(
            typeof teacherScheduleItems === 'function' ? teacherScheduleItems(raw) : (Array.isArray(raw) ? raw : [])
        );
        customScheduleItems = Array.isArray(customData) ? customData : [];
        if (typeof fetchSubjectSettings === 'function') {
            try { await fetchSubjectSettings(); } catch (e) {}
            if (_teacherSelectionChanged(teacher.slug)) return;
        }
        renderCalendar();
        if (typeof renderCharts === 'function') {
            try { renderCharts(); } catch (e) {}
        }
        updateScheduleStatus();
        refreshNotifications();
        const count = Array.isArray(cachedSchedule) ? cachedSchedule.length : 0;
        showUpdateNotification(`✅ Расписание преподавателя обновлено (${count} пар)`);
    } catch (e) {
        if (_teacherSelectionChanged(teacher.slug)) return;
        console.error('[refresh] teacher ERROR:', e);
        showUpdateNotification(`❌ ${apiErrorText(e, {
            subject: 'расписание преподавателя',
            fallback: 'Не удалось обновить расписание'
        })}`);
    } finally {
        hideGlobalLoader();
        if (btn)  btn.disabled = false;
        if (icon) icon.classList.remove('refresh-spinning');
        _refreshInFlight = false;
    }
}

async function manualRefresh() {
    if (_refreshInFlight) return;

    if (typeof isTeacherRole === 'function' && isTeacherRole()) {
        return manualRefreshTeacher();
    }

    const group    = (document.getElementById('groupSelect')?.value || '').trim();
    const subgroup = document.getElementById('subgroupSelect')?.value || '0';

    if (!group) {
        alert('Сначала выберите группу');
        return;
    }

    const btn  = document.getElementById('refreshBtn');
    const icon = document.getElementById('refreshIcon');

    console.log('[refresh] START group=%s subgroup=%s', group, subgroup);

    _refreshInFlight = true;
    showGlobalLoader(`🔄 Обновляем «${group}» с СевГУ...`);
    if (btn)  btn.disabled = true;
    if (icon) icon.classList.add('refresh-spinning');

    // Погода обновляется параллельно с расписанием.
    if (typeof refreshWeather === 'function') refreshWeather();

    try {
        // --- 0. Проверяем, жив ли сайт расписания ---
        setLoaderText('🌐 Проверяем сайт расписания...');
        let health = null;
        try { health = await apiScheduleHealth(group); } catch (e) { health = null; }
        if (!_stillSameSelection(group, subgroup)) return;
        // health — только подсказка. Даже если health-эндпоинт не ответил
        // или соврал, пробуем sync: иначе обновление блокируется зря.
        if (health && health.ok === false) {
            console.warn('[refresh] health says site is down, trying sync anyway');
        }

        // --- 1. Форсим sync с сервера ---
        setLoaderText('📡 Запрашиваем расписание (может занять 5–15 сек)...');
        const fresh = await apiSyncScheduleForce(group, subgroup);
        console.log('[refresh] sync response:',
                    Array.isArray(fresh) ? `${fresh.length} items` : typeof fresh);

        if (!_stillSameSelection(group, subgroup)) {
            console.log('[refresh] selection changed during sync — result discarded');
            return;
        }

        if (Array.isArray(fresh) && fresh.length > 0) {
            cachedSchedule = applyTimeFix(fresh);
            if (typeof saveSyncTime === 'function') {
                saveSyncTime(group, subgroup);
            }
        } else {
            // Пустой ответ может значить: сработала защита от затирания
            // (сервер вернул старый кэш), либо у группы реально нет пар.
            setLoaderText('📦 Загружаем из локального кэша...');
            const fallback = await apiLoadSchedule(group, subgroup);
            if (!_stillSameSelection(group, subgroup)) return;
            cachedSchedule = applyTimeFix(fallback);
        }

        // --- 2. Кастомное расписание + настройки предметов ---
        setLoaderText('📚 Подтягиваем события и настройки предметов...');
        const [csResult, subjectsResult] = await Promise.allSettled([
            apiLoadCustomSchedule(group),
            apiLoadSubjects()
        ]);
        if (!_stillSameSelection(group, subgroup)) {
            console.log('[refresh] selection changed before render — result discarded');
            return;
        }
        // Не затираем рабочие данные, если один из запросов упал.
        if (csResult.status === 'fulfilled') {
            customScheduleItems = csResult.value;
        } else {
            console.warn('[refresh] custom schedule load failed, keeping current', csResult.reason);
        }
        if (subjectsResult.status === 'fulfilled') {
            cachedSubjectSettings = subjectsResult.value;
        } else {
            console.warn('[refresh] subjects load failed, keeping current', subjectsResult.reason);
        }

        // --- 3. Лабы + даты заметок ---
        setLoaderText('📊 Пересчитываем статистику...');
        await Promise.all([updateLabsCache(), refreshTaskDates()]);

        if (!_stillSameSelection(group, subgroup)) {
            console.log('[refresh] selection changed during labs load — render skipped');
            return;
        }

        // --- 4. Друзья в фоне (не блокируем UI) ---
        if (typeof syncFriendsSchedules === 'function') {
            syncFriendsSchedules(true).catch(e => console.error('[refresh] friends sync failed', e));
        }

        // --- 5. Перерисовка ---
        setLoaderText('🎨 Рисуем календарь...');
        renderCalendar();
        try { renderCharts(); } catch (e) { console.error('[refresh] renderCharts failed', e); }
        if (typeof renderSuggestions === 'function') {
            try { renderSuggestions(true); } catch (e) { console.error('[refresh] renderSuggestions failed', e); }
        }
        updateScheduleStatus();
        refreshNotifications();
        if (typeof renderSyncFreshness === 'function') renderSyncFreshness();

        const count = Array.isArray(cachedSchedule) ? cachedSchedule.length : 0;
        showUpdateNotification(`✅ Расписание обновлено (${count} пар)`);
        console.log('[refresh] OK, %d pairs', count);

    } catch (e) {
        console.error('[refresh] ERROR:', e);

        // Общий маппинг ошибок — в api.js (apiErrorText).
        // Специфика СевГУ уходит через overrides, чтобы не держать
        // здесь ещё один inline-парсер /HTTP (\d+)/ по err.message.
        const msg = apiErrorText(e, {
            subject: 'расписание',
            fallback: 'Не удалось обновить расписание',
            overrides: {
                429: '⏳ Слишком часто. Расписание можно обновлять не чаще 10 раз в минуту — подождите немного и попробуйте снова',
                502: '🌐 Сервер СевГУ недоступен. Попробуйте позже',
                503: '🌐 Сервер СевГУ недоступен. Попробуйте позже',
                504: '🌐 Сервер СевГУ недоступен. Попробуйте позже',
            }
        });
        showUpdateNotification(`❌ ${msg}`);

    } finally {
        hideGlobalLoader();
        if (btn)  btn.disabled = false;
        if (icon) icon.classList.remove('refresh-spinning');
        _refreshInFlight = false;
        console.log('[refresh] DONE');
    }
}