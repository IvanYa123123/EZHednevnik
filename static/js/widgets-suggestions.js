// Виджет «Предложения» — ищет долги по лабам и предлагает,
// на какую будущую пару их можно сдать.

let _suggestionsCache = null;
let _suggestionsCacheTime = 0;
let _suggestionsCacheGroup = '';
let _suggestionsCacheKey = '';
let _suggestionVerticalIndex = 0;
let _suggestionsEmptyReason = 'done';

function _parseSuggestionSubjectKey(subjKey) {
    const raw = String(subjKey || '').trim();
    const m = raw.match(/^(.*)\s*\(([^()]+)\)\s*$/);
    if (m) {
        return { short: m[1].trim(), type: m[2].trim() };
    }
    return { short: raw, type: '' };
}

function _suggestionTypesMatch(itemType, subjType) {
    if (!subjType) return true;
    const a = String(itemType || '').trim().toUpperCase();
    const b = String(subjType || '').trim().toUpperCase();
    if (!a) return true;
    return a === b;
}

function _formatLabNums(labs) {
    if (labs.length === 0) return '';
    if (labs.length === 1) return `${labs[0]}`;
    if (labs.length === 2) return `${labs[0]} и ${labs[1]}`;
    return labs.slice(0, -1).join(', ') + ' и ' + labs[labs.length - 1];
}

function _getSuggestionSubjectName(subjKey) {
    let name;
    if (cachedSubjectSettings && cachedSubjectSettings[subjKey] && cachedSubjectSettings[subjKey].custom_name) {
        name = cachedSubjectSettings[subjKey].custom_name;
    } else {
        name = _parseSuggestionSubjectKey(subjKey).short;
    }
    return (typeof truncateSubjectWords === 'function') ? truncateSubjectWords(name, 4) : name;
}

function _suggestionMinutes(value) {
    const m = String(value || '').match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

function _suggestionRange(timeRange) {
    if (typeof parseTimeRangeMinutesObj === 'function') {
        return parseTimeRangeMinutesObj(timeRange);
    }
    const parts = String(timeRange || '').trim().split(/\s*[-–—]\s*/);
    if (parts.length !== 2) return null;
    const start = _suggestionMinutes(parts[0].trim());
    const end = _suggestionMinutes(parts[1].trim());
    if (start == null || end == null || end <= start) return null;
    return { start, end };
}

// Пара ещё не закончилась. Для сегодняшнего дня сравниваем время окончания.
function _suggestionIsFuture(dateStr, timeRange, now = new Date()) {
    if (!dateStr) return false;
    const today = getLocalDateStr(now);
    if (dateStr > today) return true;
    if (dateStr < today) return false;
    const range = _suggestionRange(timeRange);
    if (!range) return false;
    return range.end > (now.getHours() * 60 + now.getMinutes());
}

function _suggestionSameTime(a, b) {
    const ra = _suggestionRange(a);
    const rb = _suggestionRange(b);
    if (!ra || !rb) return false;
    return ra.start === rb.start && ra.end === rb.end;
}

// В ICS преподавателя название предмета иногда обрезано
// («Системное программное обеспечен» вместо «Системное программирование»).
// Сравниваем по вхождению или по общему началу.
function _suggestionLessonsMatch(a, b) {
    const x = String(a || '').trim().toLowerCase();
    const y = String(b || '').trim().toLowerCase();
    if (!x || !y) return false;
    if (x === y || x.includes(y) || y.includes(x)) return true;
    let i = 0;
    while (i < x.length && i < y.length && x[i] === y[i]) i++;
    return i >= 12;
}

let _suggSchedByDateRef = null;
let _suggSchedByDateLen = -1;
let _suggSchedByDateMap = new Map();

function _getSuggestionScheduleByDate() {
    if (typeof cachedSchedule === 'undefined' || !Array.isArray(cachedSchedule)) {
        return new Map();
    }
    if (_suggSchedByDateRef === cachedSchedule && _suggSchedByDateLen === cachedSchedule.length) {
        return _suggSchedByDateMap;
    }
    _suggSchedByDateMap = (typeof buildScheduleByDateMap === 'function')
        ? buildScheduleByDateMap(cachedSchedule)
        : (() => {
            const m = new Map();
            for (let i = 0; i < cachedSchedule.length; i++) {
                const it = cachedSchedule[i];
                if (!it || !it.date) continue;
                let bucket = m.get(it.date);
                if (!bucket) { bucket = []; m.set(it.date, bucket); }
                bucket.push(it);
            }
            return m;
        })();
    _suggSchedByDateRef = cachedSchedule;
    _suggSchedByDateLen = cachedSchedule.length;
    return _suggSchedByDateMap;
}

function _suggestionIsOwnPair(dateStr, timeRange, subjShort, subjType) {
    const dayItems = _getSuggestionScheduleByDate().get(dateStr);
    if (!dayItems || dayItems.length === 0) return false;
    return dayItems.some(item =>
        _suggestionSameTime(item.time_range, timeRange) &&
        _suggestionLessonsMatch(item.lesson, subjShort) &&
        (!subjType || _suggestionTypesMatch(item.type_name, subjType))
    );
}

// Пара другой группы не должна пересекаться с любой парой пользователя
// (включая вручную добавленные пары, но не события).
function _suggestionConflictsWithOwnPair(dateStr, timeRange) {
    const target = _suggestionRange(timeRange);
    if (!target) return false;
    const overlaps = (itemTime) => {
        const own = _suggestionRange(itemTime);
        return own && target.start < own.end && own.start < target.end;
    };
    const dayItems = _getSuggestionScheduleByDate().get(dateStr);
    if (dayItems && dayItems.some(item => item && overlaps(item.time_range))) {
        return true;
    }
    if (typeof customScheduleItems !== 'undefined' && Array.isArray(customScheduleItems) && typeof getCustomItemsForDate === 'function') {
        try {
            const custom = getCustomItemsForDate(dateStr) || [];
            if (custom.some(item => item && !item.is_event && overlaps(item.time_range))) {
                return true;
            }
        } catch (e) { /* ignore */ }
    }
    return false;
}

function _suggestionTimeKey(date, time) {
    const r = _suggestionRange(time);
    return r ? `${date}|${r.start}|${r.end}` : `${date}|${String(time || '').trim()}`;
}

function _suggestionTimeStart(time) {
    const r = _suggestionRange(time);
    return r ? r.start : 99999;
}

function _suggestionsLabsSig() {
    if (!cachedLabs || typeof cachedLabs !== 'object') return '0';
    return Object.keys(cachedLabs).sort().map(k => {
        const v = cachedLabs[k];
        return v ? `${k}:${v.completed || 0}/${v.total || 0}` : `${k}:0/0`;
    }).join(',');
}

function _suggestionsSettingsSig() {
    if (typeof cachedSubjectSettings === 'undefined' || !cachedSubjectSettings || typeof cachedSubjectSettings !== 'object') return '';
    return Object.keys(cachedSubjectSettings).sort().map(k => {
        const v = cachedSubjectSettings[k];
        return v ? `${k}:${v.custom_name || ''}|${v.teacher || ''}` : '';
    }).join(';');
}

const _suggestionTeacherLoads = new Map();

function _suggestionNameKey(name) {
    return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// Преподаватель из расписания не обязан быть в «отслеживаемых» — ищем его
// в общем списке и подгружаем расписание сами.
async function _suggestionTeacherSlug(name) {
    const key = _suggestionNameKey(name);
    if (!key) return null;
    if (typeof trackedTeachers !== 'undefined' && Array.isArray(trackedTeachers)) {
        const tracked = trackedTeachers.find(t => _suggestionNameKey(t.name) === key);
        if (tracked && tracked.slug) return tracked.slug;
    }
    if (typeof ensureAllTeachersLoaded === 'function') {
        try {
            const all = await ensureAllTeachersLoaded();
            const found = (all || []).find(t => _suggestionNameKey(t.name) === key);
            if (found && found.slug) return found.slug;
        } catch (e) { console.error('[suggestions] teachers list failed', e); }
    }
    return null;
}

async function _suggestionTeacherSchedule(slug) {
    let ts = (typeof teacherSchedulesCache !== 'undefined' && teacherSchedulesCache[slug]) || null;
    if ((!ts || ts.length === 0) && typeof loadTeacherSchedule === 'function') {
        // Параллельные вызовы для одного преподавателя не дублируем.
        if (!_suggestionTeacherLoads.has(slug)) {
            const promise = loadTeacherSchedule(slug)
                .catch(e => { console.error('[suggestions] teacher schedule failed', slug, e); return []; })
                .finally(() => _suggestionTeacherLoads.delete(slug));
            _suggestionTeacherLoads.set(slug, promise);
        }
        ts = await _suggestionTeacherLoads.get(slug);
    }
    return ts || [];
}

let _suggestionsRenderSeq = 0;

async function renderSuggestions(force = false, now = new Date()) {
    const container = document.getElementById('suggestionsContent');
    if (!container) return;

    const group = (document.getElementById('groupSelect')?.value || '').trim();
    if (!group || !cachedSchedule || cachedSchedule.length === 0) {
        container.innerHTML = '<div class="text-muted small text-center py-3">Нет данных о расписании.</div>';
        return;
    }

    const subgroup = (document.getElementById('subgroupSelect')?.value || '0').trim();
    const allowOtherGroups = !document.getElementById('suggestOnlyOwnGroups')?.checked;
    const todayStr = getLocalDateStr(now);
    const customCount = (typeof customScheduleItems !== 'undefined' && Array.isArray(customScheduleItems))
        ? customScheduleItems.length : 0;
    const cacheKey = `${group}|${subgroup}|${allowOtherGroups ? 1 : 0}|${cachedSchedule.length}|${customCount}|${todayStr}|${_suggestionsLabsSig()}|${_suggestionsSettingsSig()}`;
    const nowMs = Date.now();
    if (!force && _suggestionsCache && _suggestionsCacheGroup === group && _suggestionsCacheKey === cacheKey && (nowMs - _suggestionsCacheTime < 5 * 60 * 1000)) {
        renderSuggestionsHtml(_suggestionsCache);
        return;
    }

    const seq = ++_suggestionsRenderSeq;
    container.innerHTML = '<div class="text-center py-3"><span class="spinner-border spinner-border-sm text-primary"></span></div>';
    const navRow = document.getElementById('suggestionsNavRow');
    if (navRow) navRow.style.display = 'none';

    let labItems = {};
    try {
        labItems = await apiLoadLabItems(group);
    } catch (e) {
        if (seq !== _suggestionsRenderSeq) return;
        container.innerHTML = '<div class="text-danger small text-center py-2">Ошибка загрузки лаб.</div>';
        return;
    }
    if (seq !== _suggestionsRenderSeq) return;

    const futureLimit = new Date(now);
    futureLimit.setDate(futureLimit.getDate() + 14);
    const futureLimitStr = getLocalDateStr(futureLimit);

    const suggestions = [];
    let hasOverdueDebts = false;

    const activeScheduleSubjects = new Set(
        cachedSchedule
            .filter(item => item && (item.type_name === 'ЛЗ' || item.type_name === 'ПЗ'))
            .map(item => `${item.lesson} (${item.type_name})`)
    );

    for (const subjKey in (cachedLabs || {})) {
        if (!activeScheduleSubjects.has(subjKey)) continue;
        const labEntry = cachedLabs[subjKey];
        const totalLabs = labEntry ? labEntry.total : 0;
        if (!totalLabs) continue;
        // Если лабы ещё ни разу не открывали, список пуст или расходится
        // со сводкой после сохранения в модалке «Лабораторные», считаем
        // первые completed сданными, остальные — несданными.
        let items = labItems[subjKey];
        const doneCount = Math.max(0, Math.min(totalLabs, labEntry.completed || 0));
        const itemsDone = Array.isArray(items) ? items.filter(it => it && it.completed).length : -1;
        if (!Array.isArray(items) || items.length !== totalLabs || itemsDone !== doneCount) {
            items = Array.from({ length: totalLabs }, (_, i) => ({
                idx: i + 1,
                completed: i < doneCount ? 1 : 0,
            }));
        }
        const { short: subjShort, type: subjType } = _parseSuggestionSubjectKey(subjKey);

        // Преподаватель именно этой пары (предмет + тип), а не любой
        // преподаватель предмета: иначе ПЗ предлагалось на паре другого типа.
        const ownTypeClasses = cachedSchedule.filter(s =>
            _suggestionLessonsMatch(s.lesson, subjShort) &&
            (!subjType || _suggestionTypesMatch(s.type_name, subjType))
        );
        const nextOwnClass = ownTypeClasses.find(s =>
            _suggestionIsFuture(s.date, s.time_range, now)
        );
        let teacher = nextOwnClass ? nextOwnClass.teacher : '';
        let teacherSlug = nextOwnClass ? (nextOwnClass.teacher_slug || '') : '';
        if (!teacher && cachedSubjectSettings[subjKey]) {
            teacher = cachedSubjectSettings[subjKey].teacher;
        }
        if (!teacher) {
            const anyClass = ownTypeClasses.find(s => s.teacher);
            teacher = anyClass ? anyClass.teacher : '';
        }
        if (!teacherSlug) {
            // В расписании уже есть готовый slug преподавателя — не нужно
            // искать его в общем списке.
            const slugClass = ownTypeClasses.find(s => s.teacher_slug);
            teacherSlug = slugClass ? slugClass.teacher_slug : '';
        }

        const pendingLabs = [];
        items.forEach(lab => {
            if (!lab.completed) pendingLabs.push(lab.idx);
        });

        if (pendingLabs.length === 0) continue;
        hasOverdueDebts = true;

        // Одна карточка на конкретную дату и время; своя пара важнее чужой.
        const byTime = new Map();
        const farByTime = new Map();
        const addTo = (map, date, time, n, location, isOwn, classTeacher) => {
            if (!date || !time) return;
            if (!_suggestionIsFuture(date, time, now)) return;
            const key = _suggestionTimeKey(date, time);
            const prev = map.get(key);
            if (!prev || (isOwn && !prev.isOwn)) {
                map.set(key, { date, time, n, location, isOwn, teacher: classTeacher || '' });
            }
        };
        const add = (date, time, n, location, isOwn, classTeacher) => {
            if (!date || !time) return;
            if (!_suggestionIsFuture(date, time, now)) return;
            if (date <= futureLimitStr) {
                addTo(byTime, date, time, n, location, isOwn, classTeacher);
            } else {
                addTo(farByTime, date, time, n, location, isOwn, classTeacher);
            }
        };

        // 1) Пары только этого преподавателя: свои и чужие группы.
        // Другой преподаватель того же предмета сюда попадать не должен.
        if (allowOtherGroups) {
            const slugs = new Set();
            const slugToName = new Map();
            ownTypeClasses.forEach(s => {
                if (s.teacher_slug) {
                    slugs.add(s.teacher_slug);
                    if (s.teacher && !slugToName.has(s.teacher_slug)) {
                        slugToName.set(s.teacher_slug, s.teacher);
                    }
                }
            });
            if (slugs.size === 0 && teacherSlug) {
                slugs.add(teacherSlug);
                if (teacher) slugToName.set(teacherSlug, teacher);
            }
            if (slugs.size === 0 && teacher) {
                const slug = await _suggestionTeacherSlug(teacher);
                if (slug) {
                    slugs.add(slug);
                    slugToName.set(slug, teacher);
                }
            }
            for (const slug of slugs) {
                const ts = await _suggestionTeacherSchedule(slug);
                const fallbackTeacher = slugToName.get(slug) || '';
                ts.forEach(s => {
                    if (!_suggestionLessonsMatch(s.lesson, subjShort)) return;
                    if (subjType && !_suggestionTypesMatch(s.type_name, subjType)) return;
                    if (!s.date || !_suggestionIsFuture(s.date, s.time_range, now)) return;
                    const pairTeacher = s.teacher || fallbackTeacher;
                    if (_suggestionIsOwnPair(s.date, s.time_range, subjShort, subjType)) {
                        add(s.date, s.time_range, s.n, s.location, true, pairTeacher);
                    } else if (!_suggestionConflictsWithOwnPair(s.date, s.time_range)) {
                        add(s.date, s.time_range, s.n, s.location, false, pairTeacher);
                    }
                });
            }
        }

        // 2) Свои будущие пары — даже если расписание преподавателя не загружено.
        cachedSchedule.forEach(s => {
            if (!_suggestionLessonsMatch(s.lesson, subjShort)) return;
            if (subjType && !_suggestionTypesMatch(s.type_name, subjType)) return;
            if (!s.date || !_suggestionIsFuture(s.date, s.time_range, now)) return;
            add(s.date, s.time_range, s.n, s.location, true, s.teacher);
        });

        // Если в ближайшие 14 дней пар нет, но они есть позже в семестре —
        // показываем ближайшие из них вместо «будущих пар больше нет».
        const pickedMap = byTime.size > 0 ? byTime : farByTime;

        if (pickedMap.size === 0) {
            // Долг есть, но подходящих будущих пар уже нет. Показываем
            // отдельную страницу предмета, чтобы он не терялся молча.
            suggestions.push({
                noPairs: true,
                date: '9999-12-31',
                time: '',
                n: null,
                subj: subjKey,
                labs: pendingLabs,
                teacher: teacher || nextOwnClass?.teacher || '',
                location: '',
                isOwn: false
            });
            continue;
        }

        const teacherName = teacher || nextOwnClass?.teacher || '';
        pickedMap.forEach(c => {
            suggestions.push({
                date: c.date,
                time: c.time,
                n: c.n,
                subj: subjKey,
                labs: pendingLabs,
                teacher: c.teacher || teacherName,
                location: c.location,
                isOwn: c.isOwn
            });
        });
    }

    if (seq !== _suggestionsRenderSeq) return;

    suggestions.sort((a, b) =>
        (a.noPairs ? 1 : 0) - (b.noPairs ? 1 : 0) ||
        a.date.localeCompare(b.date) ||
        (_suggestionTimeStart(a.time) - _suggestionTimeStart(b.time))
    );

    _suggestionsCache = suggestions;
    _suggestionsCacheTime = nowMs;
    _suggestionsCacheGroup = group;
    _suggestionsCacheKey = cacheKey;
    _suggestionsEmptyReason = suggestions.length ? '' : (hasOverdueDebts ? 'no_slots' : 'done');
    
    // Сбрасываем индекс, если он вышел за пределы числа предметов
    const groupCount = _suggestionSubjectGroups(suggestions).length;
    if (_suggestionVerticalIndex >= groupCount) _suggestionVerticalIndex = 0;

    renderSuggestionsHtml(suggestions);
}

// Одна «страница» виджета — один предмет. Внутри страницы могут быть
// несколько дат этого предмета.
function _suggestionSubjectGroups(suggestions) {
    const order = [];
    const bySubject = new Map();
    suggestions.forEach(s => {
        if (!bySubject.has(s.subj)) {
            bySubject.set(s.subj, []);
            order.push(s.subj);
        }
        bySubject.get(s.subj).push(s);
    });
    return order.map(subj => ({ subj, cards: bySubject.get(subj) }));
}

function renderSuggestionsHtml(suggestions) {
    const container = document.getElementById('suggestionsContent');
    const navRow = document.getElementById('suggestionsNavRow');
    const counter = document.getElementById('suggestionsCounter');
    if (!container) return;

    if (suggestions.length === 0) {
        container.innerHTML = _suggestionsEmptyReason === 'no_slots'
            ? '<div class="text-muted small text-center py-3">Долги есть, но подходящих будущих пар не найдено.</div>'
            : '<div class="text-success small text-center py-3">✅ Все долги сданы. Так держать!</div>';
        if (navRow) navRow.style.display = 'none';
        return;
    }

    const suggestionsCard = document.getElementById('widgetSuggestionsCard');
    const isHorizontal = !!(suggestionsCard && suggestionsCard.classList.contains('is-horizontal'));
    const groups = _suggestionSubjectGroups(suggestions);

    if (_suggestionVerticalIndex >= groups.length) _suggestionVerticalIndex = 0;
    if (_suggestionVerticalIndex < 0) _suggestionVerticalIndex = groups.length - 1;

    const group = groups[_suggestionVerticalIndex];
    const cards = group.cards.slice(0, 3);
    const subjectName = _getSuggestionSubjectName(group.subj);
    container.innerHTML =
        `<div class="suggestion-subject-header">${escapeHtml(subjectName)}</div>` +
        cards.map(s => _renderSuggestionCard(s, suggestions.indexOf(s))).join('');
    if (isHorizontal) container.classList.add('is-grid');
    else container.classList.remove('is-grid');

    if (navRow) navRow.style.display = groups.length > 1 ? 'flex' : 'none';
    if (counter) counter.textContent = `${_suggestionVerticalIndex + 1} / ${groups.length}`;
}

function _isSuggestionAlreadyAdded(s) {
    if (!s || s.noPairs) return false;
    if (typeof customScheduleItems !== 'undefined' && Array.isArray(customScheduleItems)) {
        const subjName = _getSuggestionSubjectName(s.subj);
        const labsStr = _formatLabNums(s.labs);
        const lessonText = `Сдать ЛР ${labsStr} по ${subjName}`;
        const exists = customScheduleItems.some(it => it
            && it.is_event
            && it.base_date === s.date
            && (_suggestionSameTime(it.time_range, s.time) || it.time_range === s.time)
            && String(it.lesson || '') === lessonText);
        s._added = exists;
        return exists;
    }
    return !!s._added;
}

function _renderSuggestionCard(s, idx) {
    const labsStr = _formatLabNums(s.labs);

    if (s.noPairs) {
        return `
            <div class="suggestion-card">
                <div class="suggestion-info">
                    <div class="suggestion-meta">
                        <span class="badge bg-secondary text-light">Сдать: ЛР ${labsStr}</span>
                    </div>
                    <div class="suggestion-details">
                        <span>Будущих пар по этому предмету больше нет</span>
                    </div>
                </div>
            </div>
        `;
    }

    const dateRu = formatDateRu(s.date);
    const timeShort = escapeHtml(String(s.time || '').split(/\s*[-–—]\s*/)[0].trim());
    const classNumStr = s.n ? ` (${Number(s.n)} пара)` : '';
    const added = _isSuggestionAlreadyAdded(s);
    
    const whereLabel = s.isOwn 
        ? '<span class="badge bg-secondary">Своя пара</span>' 
        : '<span class="badge bg-primary">У преподавателя</span>';

    return `
        <div class="suggestion-card">
            <div class="suggestion-info">
                <div class="suggestion-meta">
                    <span class="badge bg-secondary text-light">Сдать: ЛР ${labsStr}</span>
                    ${whereLabel}
                </div>
                <div class="suggestion-details">
                    <span>📅 ${escapeHtml(dateRu)} в ${timeShort}${classNumStr}</span>
                    <span>${escapeHtml(s.teacher || 'Неизвестен')}</span>
                    <span>${escapeHtml(s.location || '—')}</span>
                </div>
            </div>
            <div class="suggestion-actions">
                <button type="button" class="btn btn-sm ${added ? 'btn-success' : 'btn-outline-primary'} py-1 px-2 fw-bold"
                        ${added ? 'disabled' : `onclick="addSuggestionToCalendar(${idx})"`}
                        title="${added ? 'Уже добавлено в календарь' : 'Добавить в календарь'}">
                    ${added ? '✓ Добавлено' : '+ Календарь'}
                </button>
            </div>
        </div>
    `;
}

function suggestionsPrev() {
    if (!_suggestionsCache || _suggestionsCache.length === 0) return;
    const count = _suggestionSubjectGroups(_suggestionsCache).length;
    _suggestionVerticalIndex--;
    if (_suggestionVerticalIndex < 0) _suggestionVerticalIndex = count - 1;
    renderSuggestionsHtml(_suggestionsCache);
}

function suggestionsNext() {
    if (!_suggestionsCache || _suggestionsCache.length === 0) return;
    const count = _suggestionSubjectGroups(_suggestionsCache).length;
    _suggestionVerticalIndex++;
    if (_suggestionVerticalIndex >= count) _suggestionVerticalIndex = 0;
    renderSuggestionsHtml(_suggestionsCache);
}

async function addSuggestionToCalendar(idx) {
    if (!Array.isArray(_suggestionsCache)) return;
    const s = _suggestionsCache[idx];
    if (!s) return;
    if (s.noPairs) return;
    if (s._added || s._adding) {
        showUpdateNotification('Это напоминание уже добавлено');
        return;
    }

    const group = (document.getElementById('groupSelect')?.value || '').trim();
    const subjName = _getSuggestionSubjectName(s.subj);
    const labsStr = _formatLabNums(s.labs);
    const lessonText = `Сдать ЛР ${labsStr} по ${subjName}`;

    // Повторный клик после перерисовки не должен создавать ещё одно событие.
    // Сравниваем точный текст: includes() путал ЛР 1 и ЛР 10.
    const alreadyAdded = (typeof customScheduleItems !== 'undefined' && Array.isArray(customScheduleItems))
        ? customScheduleItems.some(it => it
            && it.is_event
            && it.base_date === s.date
            && (_suggestionSameTime(it.time_range, s.time) || it.time_range === s.time)
            && String(it.lesson || '') === lessonText)
        : false;
    if (alreadyAdded) {
        s._added = true;
        showUpdateNotification('Это напоминание уже добавлено');
        return;
    }

    const payload = {
        group: group,
        base_date: s.date,
        time_range: s.time,
        lesson: lessonText,
        type_name: 'Долг',
        teacher: s.teacher,
        location: s.location,
        is_event: 1, 
        recurrence: 'none',
        exceptions: '[]'
    };

    try {
        s._adding = true;
        await apiCreateCustomSchedule(payload);
        s._added = true;
        showUpdateNotification('✅ Добавлено в календарь');
        if (typeof refreshCustomSchedule === 'function') await refreshCustomSchedule();
        if (_suggestionsCache) renderSuggestionsHtml(_suggestionsCache);
    } catch (e) {
        console.error(e);
        alert('Не удалось добавить в календарь');
    } finally {
        s._adding = false;
    }
}