// Уведомления о событиях и парах.
// Работают, пока вкладка с приложением открыта.
//
// Логика: раз в минуту проверяем все предстоящие пары и события.
// Для каждого вычисляем момент «пора уведомить» = start − advance.
// Если сейчас >= этот момент и ещё не наступило start — уведомляем.
//
// Такой подход (проверка по таймеру вместо setTimeout на N дней)
// устойчив к длинным интервалам (день/неделя) — setTimeout в браузерах
// плохо переносит задержки больше ~24 дней, а также сбрасывается при
// перезагрузке страницы.

let _notificationCheckInterval = null;

// key → timestamp (когда уведомили). Нужно, чтобы не дублировать.
//
// v3.7.0: набор «уже уведомили» переживает перезагрузку страницы.
// Раньше Map жил только в памяти: после F5 браузер повторно
// показывал «Пара через 15 минут» по всем парам, до которых
// оставалось меньше интервала оповещения.
const _NOTIFIED_STORAGE_KEY = 'notifiedMap_v1';
const _NOTIFIED_MAX_ENTRIES = 300;

function _loadNotifiedMap() {
    const map = new Map();
    try {
        const raw = localStorage.getItem(_NOTIFIED_STORAGE_KEY);
        if (!raw) return map;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return map;
        for (const key of Object.keys(parsed)) {
            const ts = Number(parsed[key]);
            if (key && isFinite(ts)) map.set(key, ts);
        }
    } catch (e) { /* повреждённое хранилище — начинаем с пустого */ }
    return map;
}

function _persistNotifiedMap() {
    try {
        // Держим только самые свежие записи, чтобы не раздувать localStorage.
        if (_notifiedMap.size > _NOTIFIED_MAX_ENTRIES) {
            const entries = [..._notifiedMap.entries()].sort((a, b) => b[1] - a[1]);
            _notifiedMap = new Map(entries.slice(0, _NOTIFIED_MAX_ENTRIES));
        }
        const obj = {};
        for (const [k, ts] of _notifiedMap) obj[k] = ts;
        localStorage.setItem(_NOTIFIED_STORAGE_KEY, JSON.stringify(obj));
    } catch (e) { /* приватный режим / нет места — не критично */ }
}

let _notifiedMap = _loadNotifiedMap();

// Как часто опрашивать (в миллисекундах). Минута даёт точность «до минуты»
// и почти не нагружает систему.
const NOTIFICATION_CHECK_MS = 60 * 1000;

// Максимальный горизонт, вперёд которого сканируем события.
// 60 недель (максимум настройки) + неделя запаса.
const NOTIFICATION_MAX_LOOKAHEAD_DAYS = 60 * 7 + 7;
const PAIR_START_WINDOW_MS = 15 * 60 * 1000;

function initNotifications() {
    if (desktopMode) {
        // В desktop-режиме уведомления отправляет фоновый поток Python:
        // окно может быть свёрнуто в трей, поэтому браузерный таймер не нужен.
        loadServerNotificationSettings();
        return;
    }
    if (_notificationCheckInterval) clearInterval(_notificationCheckInterval);
    _notificationCheckInterval = setInterval(refreshNotifications, NOTIFICATION_CHECK_MS);
    refreshNotifications();

    if (!_notifVisibilityBound) {
        _notifVisibilityBound = true;
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) refreshNotifications();
        });
    }
}

async function loadServerNotificationSettings() {
    if (!desktopMode) return;
    try {
        const settings = await apiGet('/api/notifications');
        if (!settings || typeof settings !== 'object') return;
        notificationsEnabled = !!settings.enabled;
        notificationAdvance = parseInt(settings.advance, 10) || 10;
        notificationUnit = ['min', 'hour', 'day', 'week'].includes(settings.unit)
            ? settings.unit : 'min';
        notifBeforeEnabled = settings.notify_before !== undefined ? !!settings.notify_before : true;
        notifAtStartEnabled = settings.notify_at_start !== undefined ? !!settings.notify_at_start : true;
        notifBeforeEndEnabled = settings.notify_before_end !== undefined ? !!settings.notify_before_end : false;
        notifEndAdvance = parseInt(settings.end_advance, 10) || 5;
        if (notifEndAdvance < 1) notifEndAdvance = 1;
        if (notifEndAdvance > 60) notifEndAdvance = 60;
        notifEndUnit = ['min', 'hour'].includes(settings.end_unit) ? settings.end_unit : 'min';

        localStorage.setItem('notificationsEnabled', notificationsEnabled ? 'true' : 'false');
        localStorage.setItem('notificationAdvance', String(notificationAdvance));
        localStorage.setItem('notificationUnit', notificationUnit);
        localStorage.setItem('notifBeforeEnabled', notifBeforeEnabled ? 'true' : 'false');
        localStorage.setItem('notifAtStartEnabled', notifAtStartEnabled ? 'true' : 'false');
        localStorage.setItem('notifBeforeEndEnabled', notifBeforeEndEnabled ? 'true' : 'false');
        localStorage.setItem('notifEndAdvance', String(notifEndAdvance));
        localStorage.setItem('notifEndUnit', notifEndUnit);

        const enabledEl = document.getElementById('settingsNotifEnabled');
        const advanceEl = document.getElementById('settingsNotifAdvance');
        const unitEl = document.getElementById('settingsNotifUnit');
        const beforeEl = document.getElementById('settingsNotifBefore');
        const atStartEl = document.getElementById('settingsNotifAtStart');
        const beforeEndEl = document.getElementById('settingsNotifBeforeEnd');
        const endAdvanceEl = document.getElementById('settingsNotifEndAdvance');
        const endUnitEl = document.getElementById('settingsNotifEndUnit');
        if (enabledEl) enabledEl.checked = notificationsEnabled;
        if (advanceEl) advanceEl.value = String(notificationAdvance);
        if (unitEl) unitEl.value = notificationUnit;
        if (beforeEl) beforeEl.checked = notifBeforeEnabled;
        if (atStartEl) atStartEl.checked = notifAtStartEnabled;
        if (beforeEndEl) beforeEndEl.checked = notifBeforeEndEnabled;
        if (endAdvanceEl) endAdvanceEl.value = String(notifEndAdvance);
        if (endUnitEl) endUnitEl.value = notifEndUnit;
        if (typeof syncNotifModesUI === 'function') syncNotifModesUI();
        if (typeof updateNotificationsHint === 'function') updateNotificationsHint();
    } catch (e) {
        console.error('[notifications] не удалось загрузить настройки:', e);
    }
}

async function saveServerNotificationSettings(patch) {
    if (!desktopMode) return;
    await apiPost('/api/notifications', patch);
}

function syncServerNotificationGroup(group, subgroup) {
    if (!desktopMode) return;
    saveServerNotificationSettings({
        group: group || '',
        subgroup: String(subgroup || '0'),
    }).catch(e => console.error('[notifications] не удалось сохранить группу:', e));
}

function requestNotificationPermission() {
    if (desktopMode) return Promise.resolve('granted');
    if (!('Notification' in window)) return Promise.resolve('unsupported');
    if (Notification.permission === 'granted') return Promise.resolve('granted');
    if (Notification.permission === 'denied')  return Promise.resolve('denied');
    return Notification.requestPermission();
}

function refreshNotifications() {
    if (desktopMode) return;
    if (!notificationsEnabled) return;
    if (!('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;

    const nowMs = Date.now();
    const notifyBefore = (typeof notifBeforeEnabled !== 'undefined') ? !!notifBeforeEnabled : true;
    const notifyAtStart = (typeof notifAtStartEnabled !== 'undefined') ? !!notifAtStartEnabled : true;
    const notifyBeforeEnd = (typeof notifBeforeEndEnabled !== 'undefined') ? !!notifBeforeEndEnabled : false;
    const endAdvVal = (typeof notifEndAdvance !== 'undefined') ? notifEndAdvance : 5;
    const endAdvUnit = (typeof notifEndUnit !== 'undefined') ? notifEndUnit : 'min';

    const advanceMs = advanceToMs(notificationAdvance, notificationUnit);
    const endAdvanceMs = advanceToMs(endAdvVal, endAdvUnit);
    const lookaheadMs = Math.min(advanceMs, NOTIFICATION_MAX_LOOKAHEAD_DAYS * 24 * 60 * 60 * 1000);

    // Чистим старые записи (старше 30 дней), чтобы Map не разрастался.
    const CUTOFF = 30 * 24 * 60 * 60 * 1000;
    for (const [k, ts] of _notifiedMap) {
        if (nowMs - ts > CUTOFF) _notifiedMap.delete(k);
    }

    // --- 1) Пары из основного расписания ---
    if (typeof cachedSchedule !== 'undefined' && Array.isArray(cachedSchedule)) {
        cachedSchedule.forEach(pair => {
            const startMs = _itemStartMs(pair.date, pair.time_range);
            if (!startMs) return;
            if (notifyAtStart) {
                _tryNotifyPairStart(pair, pair.date, startMs, nowMs);
            }
            if (notifyBeforeEnd) {
                const endMs = _itemEndMs(pair.date, pair.time_range);
                _tryNotifyPairEnd(pair, pair.date, startMs, endMs, endAdvanceMs, nowMs, endAdvVal, endAdvUnit);
            }

            if (!notifyBefore) return;
            const notifyMs = startMs - advanceMs;
            if (nowMs < notifyMs) return;   // ещё рано
            if (nowMs >= startMs) return;   // уже началось — не уведомляем

            const key = `pair|${pair.date}|${pair.n}|${pair.lesson}|${pair.time_range}`;
            if (_notifiedMap.has(key)) return;
            _notifiedMap.set(key, nowMs);
            _showPairNotification(pair);
        });
    }

    // --- 2) Кастомные события (is_event === 1) и пары ---
    if (typeof getCustomItemsForDate === 'function' && typeof customScheduleItems !== 'undefined') {
        const daysAhead = Math.min(
            NOTIFICATION_MAX_LOOKAHEAD_DAYS,
            Math.ceil(lookaheadMs / (24 * 60 * 60 * 1000)) + 1
        );
        const today = new Date();
        for (let i = 0; i <= daysAhead; i++) {
            const d = new Date(today);
            d.setDate(d.getDate() + i);
            const dateStr = getLocalDateStr(d);

            let items = [];
            try { items = getCustomItemsForDate(dateStr) || []; } catch (e) { continue; }

            items.forEach(ev => {
                const startMs = _itemStartMs(dateStr, ev.time_range);
                if (!startMs) return;
                if (!ev.is_event && i === 0) {
                    if (notifyAtStart) {
                        _tryNotifyPairStart(ev, dateStr, startMs, nowMs);
                    }
                    if (notifyBeforeEnd) {
                        const endMs = _itemEndMs(dateStr, ev.time_range);
                        _tryNotifyPairEnd(ev, dateStr, startMs, endMs, endAdvanceMs, nowMs, endAdvVal, endAdvUnit);
                    }
                }

                if (!notifyBefore) return;
                const notifyMs = startMs - advanceMs;
                if (nowMs < notifyMs) return;
                if (nowMs >= startMs) return;

                const kind = ev.is_event ? 'event' : 'custom_pair';
                const key = `${kind}|${dateStr}|${ev.lesson}|${ev.time_range}`;
                if (_notifiedMap.has(key)) return;
                _notifiedMap.set(key, nowMs);
                if (ev.is_event) {
                    _showEventNotification(ev, dateStr);
                } else {
                    _showPairNotification(ev);
                }
            });
        }
    }

    // Сохраняем «уже уведомили» до следующей перезагрузки страницы.
    _persistNotifiedMap();
}

let _notifVisibilityBound = false;
// Дата (YYYY-MM-DD) + время начала («HH:MM») → timestamp (ms).
function _itemStartMs(dateStr, timeRange) {
    if (!dateStr || !timeRange) return null;
    const parts = String(timeRange).split(/\s*[-–—]\s*/);
    if (parts.length < 2) return null;
    const [h, m] = parts[0].trim().split(':').map(Number);
    if (isNaN(h) || isNaN(m)) return null;
    const [y, mo, d] = dateStr.split('-').map(Number);
    if (isNaN(y) || isNaN(mo) || isNaN(d)) return null;
    return new Date(y, mo - 1, d, h, m, 0, 0).getTime();
}

function _itemEndMs(dateStr, timeRange) {
    if (!dateStr || !timeRange) return null;
    const parts = String(timeRange).split(/\s*[-–—]\s*/);
    if (parts.length < 2) return null;
    const [h1, m1] = parts[0].trim().split(':').map(Number);
    const [h2, m2] = parts[1].trim().split(':').map(Number);
    if (isNaN(h1) || isNaN(m1) || isNaN(h2) || isNaN(m2)) return null;
    const [y, mo, d] = dateStr.split('-').map(Number);
    if (isNaN(y) || isNaN(mo) || isNaN(d)) return null;
    const startMs = new Date(y, mo - 1, d, h1, m1, 0, 0).getTime();
    const endMs = new Date(y, mo - 1, d, h2, m2, 0, 0).getTime();
    return endMs > startMs ? endMs : null;
}

function _tryNotifyPairEnd(item, dateStr, startMs, endMs, endAdvanceMs, nowMs, endAdvVal, endAdvUnit) {
    if (!item || !dateStr || !startMs || !endMs || !endAdvanceMs) return;
    const notifyFrom = Math.max(startMs, endMs - endAdvanceMs);
    if (nowMs < notifyFrom || nowMs >= endMs) return;
    const key = `pair_end|${dateStr}|${item.lesson || ''}|${item.time_range || ''}`;
    if (_notifiedMap.has(key)) return;
    _notifiedMap.set(key, nowMs);
    const advText = formatAdvanceText(endAdvVal, endAdvUnit);
    const title = `До конца пары ${advText}`;
    let body = item.lesson || 'Пара';
    if (item.location) body += ` — ${item.location}`;
    if (item.teacher) body += `\n${item.teacher}`;
    const dEnd = new Date(endMs);
    const hhmm = `${String(dEnd.getHours()).padStart(2, '0')}:${String(dEnd.getMinutes()).padStart(2, '0')}`;
    body += `\n🏁 Конец в ${hhmm}`;
    _fireNotification(title, body, `pair-end-${dateStr}-${item.n || ''}-${item.lesson || ''}`);
}

function _normMoodleSubjKey(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/[^a-zа-я0-9]+/g, '');
}

function _moodleCourseMatchesSubj(courseName, subjKey) {
    const ck = _normMoodleSubjKey(courseName);
    if (!ck || !subjKey) return false;
    if (subjKey.includes(ck) || ck.includes(subjKey)) return true;
    if (subjKey.length >= 12 && ck.length >= 12) return subjKey.slice(0, 12) === ck.slice(0, 12);
    return false;
}

function _isValidAttendanceUrl(url) {
    return /^https:\/\/do\.sevsu\.ru\/mod\/attendance\/view\.php\?id=\d+$/.test(String(url || '').trim());
}

function _findMoodleAttendanceUrl(subject) {
    const proActive = Boolean(
        (typeof window !== 'undefined' && window.isProActive) ||
        (typeof isMoodleProPersisted === 'function' && isMoodleProPersisted())
    );
    if (!proActive) return '';
    if (typeof moodleStats === 'undefined' || !Array.isArray(moodleStats) || moodleStats.length === 0) {
        return '';
    }
    const subjKey = _normMoodleSubjKey(subject);
    if (!subjKey) return '';

    const pickFromList = (list) => {
        for (const course of list) {
            if (!course || typeof course !== 'object') continue;
            if (!_moodleCourseMatchesSubj(course.name || course.shortname || '', subjKey)) continue;
            const atts = Array.isArray(course.attendance) ? course.attendance : [];
            for (const att of atts) {
                if (att && _isValidAttendanceUrl(att.url)) {
                    return String(att.url).trim();
                }
            }
        }
        return '';
    };

    if (typeof isCourseInCurrentSchedule === 'function') {
        const currentOnly = moodleStats.filter(c => c && isCourseInCurrentSchedule(c.name, c.id));
        const url = pickFromList(currentOnly);
        if (url) return url;
    }
    return pickFromList(moodleStats);
}

function _tryNotifyPairStart(item, dateStr, startMs, nowMs) {
    if (!item || !dateStr || !startMs) return;
    if (nowMs < startMs || nowMs >= startMs + PAIR_START_WINDOW_MS) return;
    const key = `pair_start|${dateStr}|${item.lesson || ''}|${item.time_range || ''}`;
    if (_notifiedMap.has(key)) return;
    _notifiedMap.set(key, nowMs);
    _showPairStartNotification(item, dateStr);
}

function _showPairStartNotification(pair, dateStr) {
    const title = 'Началась пара, не забудь отметиться';
    let body = pair.lesson || 'Пара';
    if (pair.location) body += ` — ${pair.location}`;
    if (pair.teacher)  body += `\n${pair.teacher}`;

    const attUrl = _findMoodleAttendanceUrl(pair.lesson);
    if (attUrl) {
        body += `\n🔗 Отметиться в Moodle: ${attUrl}`;
    }

    _fireNotification(
        title,
        body,
        `pair-start-${dateStr}-${pair.n || ''}-${pair.lesson || ''}`,
        attUrl
    );
}

function _showPairNotification(pair) {
    const advanceText = formatAdvanceText(notificationAdvance, notificationUnit);
    const title = `Пара через ${advanceText}`;
    let body = pair.lesson || 'Пара';
    if (pair.location) body += ` — ${pair.location}`;
    if (pair.teacher)  body += `\n${pair.teacher}`;

    _fireNotification(title, body, `pair-${pair.date}-${pair.n}-${pair.lesson}`);
}

function _showEventNotification(ev, dateStr) {
    const advanceText = formatAdvanceText(notificationAdvance, notificationUnit);
    const title = `Событие через ${advanceText}`;
    let body = ev.lesson || 'Событие';
    if (ev.location) body += ` — ${ev.location}`;
    if (ev.teacher)  body += `\n${ev.teacher}`;

    const dateRu = formatDateRu(dateStr);
    body += `\n📅 ${dateRu}, ${ev.time_range}`;

    _fireNotification(title, body, `event-${dateStr}-${ev.lesson}`);
}

function _fireNotification(title, body, tag, actionUrl) {
    try {
        const n = new Notification(title, {
            body: body,
            tag: tag,
            requireInteraction: Boolean(actionUrl),
        });
        if (actionUrl && typeof actionUrl === 'string' && /^https?:\/\//i.test(actionUrl)) {
            n.onclick = () => {
                try {
                    if (typeof window !== 'undefined') {
                        if (typeof window.focus === 'function') window.focus();
                        if (typeof window.open === 'function') {
                            window.open(actionUrl, '_blank', 'noopener,noreferrer');
                        }
                    }
                    if (typeof n.close === 'function') n.close();
                } catch (err) { /* ignore */ }
            };
        }
    } catch (e) {
        console.error('Notification failed:', e);
    }
}
