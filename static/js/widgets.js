// Оркестратор виджетов: сводка лаб, графики Chart.js, тема.

// ============================================================
//  СВОДКА ЛАБ
// ============================================================

async function updateLabsCache() {
    const group = document.getElementById("groupSelect").value.trim();
    if (!group) return;
    try { cachedLabs = await apiLoadLabs(group); }
    catch (e) {
        // Сетевой сбой не должен обнулять уже показанный прогресс.
        console.error('[widgets] labs load failed', e);
    }
}

// ============================================================
//  ГРАФИКИ
// ============================================================

function _setCanvasInitialSize(canvasEl) {
    if (!canvasEl) return;
    const parent = canvasEl.parentElement;
    if (!parent) return;
    const w = parent.clientWidth;
    const h = parent.clientHeight;
    if (w > 0 && h > 0) {
        canvasEl.width  = w;
        canvasEl.height = h;
        canvasEl.style.width  = w + 'px';
        canvasEl.style.height = h + 'px';
    }
}

function resizeDashboardCharts() {
    const items = [
        { chart: (typeof globalChart !== 'undefined') ? globalChart : null, canvasId: 'globalStatsChart' },
        { chart: (typeof globalLabChart !== 'undefined') ? globalLabChart : null, canvasId: 'labStatsChart' },
    ];
    items.forEach(({ chart, canvasId }) => {
        if (!chart) return;
        const canvas = document.getElementById(canvasId);
        if (!canvas || !canvas.parentElement) return;
        if (canvas.parentElement.clientWidth <= 0 || canvas.parentElement.clientHeight <= 0) return;
        if (canvas.width === 0 || canvas.height === 0) {
            _setCanvasInitialSize(canvas);
        }
        try {
            chart.resize();
            chart.update('none');
        } catch (e) { /* ignore */ }
    });
}

const _CHART_ANIM = {
    duration: 900,
    easing: 'easeOutQuart',
    animateRotate: true,
    animateScale: true,
};

function _chartAnimationConfig() {
    return Object.assign({}, _CHART_ANIM);
}

function _buildTooltipOpts() {
    return {
        backgroundColor: getThemeColor('--chart-tooltip-bg',   'rgba(15, 23, 42, 0.92)'),
        titleColor:      getThemeColor('--chart-tooltip-text', '#f8fafc'),
        bodyColor:       getThemeColor('--chart-tooltip-text', '#f8fafc'),
        borderColor:     getThemeColor('--border-color',       '#e2e8f0'),
        borderWidth:     1,
        padding:         8,
        cornerRadius:    6,
        displayColors:   false,
    };
}

function _chartDataChanged(chart, newData) {
    if (!chart || !chart.data || !chart.data.datasets || !chart.data.datasets[0]) {
        return true;
    }
    const old = chart.data.datasets[0].data || [];
    if (old.length !== newData.length) return true;
    for (let i = 0; i < newData.length; i++) {
        if (old[i] !== newData[i]) return true;
    }
    return false;
}

function _ensureChartCanvas(chart, canvasId, chartName) {
    if (!chart) return false;
    const canvas = document.getElementById(canvasId);
    if (!canvas) {
        chart.destroy();
        if (chartName === 'globalChart') globalChart = null;
        if (chartName === 'globalLabChart') globalLabChart = null;
        return false;
    }
    return true;
}

function renderCharts() {
    if (typeof Chart === 'undefined') {
        console.warn("Chart.js не загружен — графики пропущены.");
        return;
    }

    const cPassed     = getThemeColor('--chart-passed',       '#6366f1');
    const cRemaining  = getThemeColor('--chart-remaining',    '#cbd5e1');
    const cLabDone    = getThemeColor('--chart-lab-done',     '#14b8a6');
    const cLabLeft    = getThemeColor('--chart-lab-left',     '#f59e0b');
    const cText       = getThemeColor('--text-secondary',     '#64748b');

    const tooltipOpts = _buildTooltipOpts();

    // --- График 1: остаток пар ---
    let passed = 0, remaining = 0;
    let todayStr = getLocalDateStr(new Date());
    const semesterSchedule = cachedSchedule.filter(item =>
        isInCurrentSemester(item.date) && (typeof _isCountablePair !== 'function' || _isCountablePair(item))
    );
    semesterSchedule.forEach(item => { _isPairInPast(item, todayStr) ? passed++ : remaining++; });

    const canvas1 = document.getElementById('globalStatsChart');
    if (canvas1) {
        if (globalChart && globalChart.canvas !== canvas1) {
            try { globalChart.destroy(); } catch (e) {}
            globalChart = null;
        }
        if (globalChart && !_ensureChartCanvas(globalChart, 'globalStatsChart', 'globalChart')) {
            // График был удалён, globalChart сброшен
        }
        if (globalChart) {
            const newData = [passed, remaining];
            const changed = _chartDataChanged(globalChart, newData);

            globalChart.data.datasets[0].data = newData;
            globalChart.data.datasets[0].backgroundColor = [cPassed, cRemaining];
            globalChart.options.plugins.legend.labels.color = cText;
            globalChart.options.plugins.tooltip = Object.assign(
                {}, globalChart.options.plugins.tooltip, tooltipOpts
            );

            globalChart.update(changed ? undefined : 'none');
        } else {
            _setCanvasInitialSize(canvas1);
            globalChart = new Chart(canvas1.getContext('2d'), {
                type: 'doughnut',
                data: {
                    labels: ['Прошло', 'Осталось'],
                    datasets: [{
                        data: [passed, remaining],
                        backgroundColor: [cPassed, cRemaining],
                        borderWidth: 0,
                        hoverOffset: 8,
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: _chartAnimationConfig(),
                    plugins: {
                        legend: { position: 'bottom', labels: { color: cText } },
                        tooltip: tooltipOpts,
                    }
                }
            });
        }
    }

    // --- График 2: лабораторные ---
    let labItems = cachedSchedule.filter(item => item.type_name === 'ЛЗ' || item.type_name === 'ПЗ');
    let validSubjects = new Set(labItems.map(item => `${item.lesson} (${item.type_name})`));
    const filterByValid = validSubjects.size > 0;
    let totLabs = 0, compLabs = 0;
    for (let subj in cachedLabs) {
        if (filterByValid && !validSubjects.has(subj)) continue;
        totLabs += cachedLabs[subj].total;
        compLabs += cachedLabs[subj].completed;
    }
    let uncompLabs = Math.max(0, totLabs - compLabs);
    let labData    = totLabs === 0 ? [0, 1] : [compLabs, uncompLabs];
    let labColors  = totLabs === 0 ? [cRemaining, cRemaining] : [cLabDone, cLabLeft];
    let labLabels  = totLabs === 0 ? ['Нет данных', ''] : ['Сдано', 'Осталось'];

    const canvas2 = document.getElementById('labStatsChart');
    if (canvas2) {
        if (globalLabChart && (!_ensureChartCanvas(globalLabChart, 'labStatsChart', 'globalLabChart')
            || (canvas2.width === 0 && canvas2.parentElement && canvas2.parentElement.clientWidth > 0))) {
            if (globalLabChart) {
                try { globalLabChart.destroy(); } catch (e) {}
                globalLabChart = null;
            }
        }
        if (globalLabChart) {
            const changed = _chartDataChanged(globalLabChart, labData);

            globalLabChart.data.datasets[0].data = labData;
            globalLabChart.data.datasets[0].backgroundColor = labColors;
            globalLabChart.data.labels = labLabels;
            globalLabChart.options.plugins.legend.labels.color = cText;
            globalLabChart.options.plugins.tooltip = Object.assign(
                {}, globalLabChart.options.plugins.tooltip, tooltipOpts
            );

            globalLabChart.update(changed ? undefined : 'none');
        } else {
            _setCanvasInitialSize(canvas2);
            globalLabChart = new Chart(canvas2.getContext('2d'), {
                type: 'doughnut',
                data: {
                    labels: labLabels,
                    datasets: [{
                        data: labData,
                        backgroundColor: labColors,
                        borderWidth: 0,
                        hoverOffset: 8,
                    }]
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: _chartAnimationConfig(),
                    plugins: {
                        legend: { position: 'bottom', labels: { color: cText } },
                        tooltip: tooltipOpts,
                    }
                }
            });
        }
    }

    // Боковые панели в горизонтальном режиме + темп сдачи
    if (typeof _renderGlobalStatsDetails === 'function') _renderGlobalStatsDetails();
    if (typeof _renderLabStatsDetails === 'function') _renderLabStatsDetails();
    if (typeof renderLabPacing === 'function') renderLabPacing();
}

// ============================================================
//  СМЕНА ТЕМЫ
// ============================================================

function refreshChartsTheme() {
    const tooltipOpts = _buildTooltipOpts();

    if (typeof globalChart !== 'undefined' && globalChart) {
        try {
            globalChart.data.datasets[0].backgroundColor = [
                getThemeColor('--chart-passed',    '#6366f1'),
                getThemeColor('--chart-remaining', '#cbd5e1'),
            ];
            globalChart.options.plugins.legend.labels.color = getThemeColor('--text-secondary', '#64748b');
            globalChart.options.plugins.tooltip = Object.assign(
                {}, globalChart.options.plugins.tooltip, tooltipOpts
            );
            globalChart.update('none');
        } catch (e) {
            console.error('[theme] globalChart update failed', e);
        }
    }

    if (typeof globalLabChart !== 'undefined' && globalLabChart) {
        try {
            const isEmptyLab = Array.isArray(globalLabChart.data.labels)
                && globalLabChart.data.labels[0] === 'Нет данных';
            const remColor = getThemeColor('--chart-remaining', '#e2e8f0');
            globalLabChart.data.datasets[0].backgroundColor = isEmptyLab
                ? [remColor, remColor]
                : [
                    getThemeColor('--chart-lab-done', '#14b8a6'),
                    getThemeColor('--chart-lab-left', '#f59e0b'),
                ];
            globalLabChart.options.plugins.legend.labels.color = getThemeColor('--text-secondary', '#64748b');
            globalLabChart.options.plugins.tooltip = Object.assign(
                {}, globalLabChart.options.plugins.tooltip, tooltipOpts
            );
            globalLabChart.update('none');
        } catch (e) {
            console.error('[theme] globalLabChart update failed', e);
        }
    }

    // Перекрашиваем Pro-графики
    if (typeof refreshProChartsTheme === 'function') {
        try { refreshProChartsTheme(); } catch (e) { console.error('[theme] pro charts update failed', e); }
    }
}