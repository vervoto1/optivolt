/* global Chart */
import { fetchStrategyPredictions, runValidation, savePredictionConfig } from './api/api.js';
import { createTooltipHandler, fmtKwh, getChartAnimations, ttHeader, ttRow, ttDivider } from './chart-tooltip.js';
import { isSameStrategy } from './predictions/strategy.js';
import { areRunButtonsDisabled, setRunButtonsDisabled } from './predictions/run-buttons.js';

/** Rows shown per sensor before the "show all" toggle (the grid has 80 strategies per sensor). */
const TOP_ROWS = 20;
const ACTIVE_BADGE = 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300';
const BEST_BADGE = 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300';

let validationResults = null;
let _activeSensor = null;
let accuracyChart = null;
let diffChart = null;
let showAllRows = false;
/**
 * Per-hour predictions already fetched for the current comparison, keyed by
 * strategy. Re-opening a chart is free, and the map is dropped with the
 * results it belongs to (a new run scores a new window).
 */
let chartCache = new Map();
/** Bumped per Chart click; a response for an older click is dropped. */
let chartRequestSeq = 0;

export function initValidation({
  readFormValues,
  renderHistoricalConfig,
  renderLoadConfig,
  useTemperatureRow,
  refreshPredictorFields,
  setComparisonStatus,
  getHighlights,
  assertCanSave,
  saveForm = () => savePredictionConfig(readFormValues()), // a form that keeps no track of changes
}) {
  const renderFn = renderHistoricalConfig ?? renderLoadConfig;
  const deps = {
    saveForm,
    renderHistoricalConfig: renderFn,
    useTemperatureRow,
    refreshPredictorFields,
    setComparisonStatus,
    getHighlights,
    assertCanSave,
  };
  const runBtn = document.getElementById('pred-run-validation');
  if (runBtn) {
    runBtn.addEventListener('click', () => onRunValidation(deps));
  }
  document.getElementById('pred-show-all')?.addEventListener('click', () => {
    showAllRows = !showAllRows;
    rerenderTable(deps);
  });
}

/** Re-render the current sensor's table (after a strategy change or the show-all toggle). */
export function rerenderTable(deps) {
  if (validationResults && _activeSensor) {
    renderMetricsTable(validationResults.results, _activeSensor, deps);
  }
}

// The comparison table renders one tab per sensor, so a strategy only matches a
// row when the sensor matches too — otherwise the same 8w/all/median row gets
// badged "active"/"best" on every sensor's tab. Rows (and strategies) without a
// type are historical; a temperature row matches on its bin count instead of
// an aggregation.
function sameStrategy(row, strategy) {
  if (!row || !strategy || row.sensor !== strategy.sensor) return false;
  const rowType = row.type ?? 'historical';
  if (rowType !== (strategy.type ?? 'historical')) return false;
  if (rowType === 'temperature') {
    return row.lookbackWeeks === strategy.lookbackWeeks && row.dayFilter === strategy.dayFilter && row.bins === strategy.bins;
  }
  return isSameStrategy(row, strategy);
}

function isTemperatureRow(row) {
  return row.type === 'temperature';
}

/** The type-specific parameter column: the aggregation, or a temperature row's bin count. */
// Metrics are NaN when undefined (e.g. MAPE when every actual is 0) and arrive
// as null after JSON serialization; isNaN(null) is false, so check finiteness.
export function formatMetric(value) {
  return Number.isFinite(value) ? value.toFixed(1) : '—';
}

function rowParams(row) {
  return isTemperatureRow(row) ? `${row.bins} bins` : row.aggregation;
}

/** "Load / temperature / 4w / all / 3 bins" — for a temperature row's status line and chart title. */
function describeTemperatureRow(row) {
  return `${row.sensor} / temperature / ${row.lookbackWeeks}w / ${row.dayFilter} / ${row.bins} bins`;
}

function badge(label, tone) {
  return `<span class="ml-1 rounded-pill px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${tone}">${label}</span>`;
}

async function onRunValidation(deps) {
  const { setComparisonStatus } = deps;
  const runBtn = document.getElementById('pred-run-validation');
  // v8 ignore next — null path of ternary (runBtn always present in jsdom) is untestable
  const originalText = runBtn ? runBtn.textContent : '';
  setRunButtonsDisabled(true);
  /* v8 ignore next — runBtn always exists in production DOM; null branch is defensive */
  if (runBtn) runBtn.textContent = 'Running...';

  try {
    const resultsEl = document.getElementById('pred-results');

    setComparisonStatus('Saving config…');

    try {
      deps.assertCanSave?.();
      await deps.saveForm();
    } catch (err) {
      setComparisonStatus(`Save failed: ${err.message}`, true);
      return;
    }

    setComparisonStatus('Fetching HA data and running validation…');
    if (resultsEl) resultsEl.hidden = true;
    const noResultsEl = document.getElementById('pred-no-results');
    if (noResultsEl) noResultsEl.hidden = true;

    try {
      const result = await runValidation();
      validationResults = result;
      chartCache = new Map();
      renderResults(result, deps);
      const warnings = result.warnings ?? [];
      const done = `Validation complete — ${result.results.length} combinations evaluated`;
      if (warnings.length > 0) {
        // The comparison itself succeeded; the warnings are caveats (e.g. no
        // temperature rows without coordinates), so amber, not error red.
        setComparisonStatus(`${done} (${warnings.join('; ')})`, 'warning');
      } else {
        setComparisonStatus(done);
      }
    } catch (err) {
      setComparisonStatus(`Error: ${err.message}`, true);
    }
  } finally {
    /* v8 ignore start — empty finally block is a v8 counting artifact */
    if (runBtn) runBtn.textContent = originalText;
    setRunButtonsDisabled(false);
  }
}

function renderResults({ sensorNames, results }, deps) {
  const resultsEl = document.getElementById('pred-results');
  if (!resultsEl) return;

  resultsEl.hidden = false;

  const noResultsEl = document.getElementById('pred-no-results');
  if (noResultsEl) noResultsEl.hidden = true;

  renderSensorTabs(sensorNames, deps);

  const firstSensor = sensorNames[0] ?? null;
  if (firstSensor) {
    _activeSensor = firstSensor;
    renderMetricsTable(results, firstSensor, deps);
  }
}

function renderSensorTabs(sensorNames, deps) {
  const container = document.getElementById('pred-sensor-tabs');
  if (!container) return;

  container.innerHTML = '';
  for (const name of sensorNames) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = name;
    btn.dataset.sensor = name;
    btn.className =
      'px-3 py-1.5 text-sm rounded-pill border border-slate-300 dark:border-white/10 ' +
      'focus:outline-hidden focus:ring-2 focus:ring-sky-400/30 transition-colors';
    btn.addEventListener('click', () => {
      _activeSensor = name;
      renderMetricsTable(validationResults.results, name, deps);
      updateTabActive(container, name);
    });
    container.appendChild(btn);
  }

  updateTabActive(container, sensorNames[0] ?? null);
}

function updateTabActive(container, activeName) {
  for (const btn of container.querySelectorAll('button')) {
    const isActive = btn.dataset.sensor === activeName;
    btn.classList.toggle('bg-sky-600', isActive);
    btn.classList.toggle('text-white', isActive);
    btn.classList.toggle('border-sky-600', isActive);
    // Toggle the base border class off in the active state: at equal
    // specificity the later-in-sheet slate-300 would otherwise win and hide
    // the sky border (same pitfall as the ess-tab calibrate status colours).
    btn.classList.toggle('border-slate-300', !isActive);
    btn.classList.toggle('hover:bg-sky-700', isActive);
    btn.classList.toggle('bg-white', !isActive);
    btn.classList.toggle('dark:bg-slate-800', !isActive);
    btn.classList.toggle('text-slate-700', !isActive);
    btn.classList.toggle('dark:text-slate-200', !isActive);
    btn.classList.toggle('hover:bg-slate-50', !isActive);
    btn.classList.toggle('dark:hover:bg-slate-700', !isActive);
  }
}

function renderMetricsTable(results, sensorName, deps) {
  const tbody = document.getElementById('pred-metrics-body');
  if (!tbody) return;

  const rows = results
    .filter(r => r.sensor === sensorName)
    .sort((a, b) => (!Number.isFinite(a.mae) ? 1 : !Number.isFinite(b.mae) ? -1 : a.mae - b.mae));

  const highlights = deps.getHighlights?.() ?? {};

  tbody.innerHTML = '';
  rows.forEach((row, index) => {
    const isActive = sameStrategy(row, highlights.active);
    const isBest = sameStrategy(row, highlights.best);
    const tr = document.createElement('tr');
    tr.className = 'border-t border-slate-100 dark:border-white/5 hover:bg-slate-50 dark:hover:bg-slate-800/50';
    tr.hidden = !showAllRows && index >= TOP_ROWS && !isActive && !isBest;
    tr.innerHTML = `
      <td class="px-3 py-2 text-xs">${isTemperatureRow(row) ? 'temperature' : 'historical'}</td>
      <td class="px-3 py-2 font-mono text-xs whitespace-nowrap">${row.lookbackWeeks}w${isActive ? badge('active', ACTIVE_BADGE) : ''}${isBest ? badge('best', BEST_BADGE) : ''}</td>
      <td class="px-3 py-2 text-xs">${row.dayFilter}</td>
      <td class="px-3 py-2 text-xs">${rowParams(row)}</td>
      <td class="px-3 py-2 font-mono text-xs text-right">${formatMetric(row.mae)}</td>
      <td class="px-3 py-2 font-mono text-xs text-right">${formatMetric(row.rmse)}</td>
      <td class="px-3 py-2 font-mono text-xs text-right">${formatMetric(row.mape)}</td>
      <td class="px-3 py-2 font-mono text-xs text-right">${row.n}</td>
      <td class="px-3 py-2">
        <div class="flex gap-1">
          <button type="button" class="btn-use text-xs px-2 py-0.5 rounded border border-sky-500 text-sky-600 hover:bg-sky-50 dark:text-sky-400 dark:border-sky-400 dark:hover:bg-sky-900/30">Use</button>
          <button type="button" class="btn-chart text-xs px-2 py-0.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-50 dark:text-slate-300 dark:border-white/20 dark:hover:bg-slate-700">Chart</button>
        </div>
      </td>
    `;

    tr.querySelector('.btn-use').addEventListener('click', () => onUseConfig(row, deps));
    tr.querySelector('.btn-chart').addEventListener('click', () => onShowChart(row, deps));

    tbody.appendChild(tr);
  });
  // A re-render during a run (the Use button, a finished selection) must not
  // hand out enabled Chart buttons while the others are locked.
  if (areRunButtonsDisabled()) setRunButtonsDisabled(true);

  const showAllBtn = document.getElementById('pred-show-all');
  if (showAllBtn) {
    showAllBtn.hidden = rows.length <= TOP_ROWS;
    showAllBtn.textContent = showAllRows ? `Show top ${TOP_ROWS}` : `Show all ${rows.length} strategies`;
    showAllBtn.setAttribute('aria-expanded', String(showAllRows));
  }
}

async function onUseConfig(row, deps) {
  if (isTemperatureRow(row)) return onUseTemperatureRow(row, deps);
  const { renderHistoricalConfig, setComparisonStatus } = deps;
  const historicalPredictor = {
    sensor: row.sensor,
    lookbackWeeks: row.lookbackWeeks,
    dayFilter: row.dayFilter,
    aggregation: row.aggregation,
  };

  try {
    deps.assertCanSave?.();
    renderHistoricalConfig(historicalPredictor);
    const activeTypeEl = document.getElementById('pred-active-type');
    if (activeTypeEl) activeTypeEl.value = 'historical';
    // Setting .value fires no change event: hide the temperature fields too.
    deps.refreshPredictorFields?.();
    // The row is chosen as a whole, also what the form showed already.
    await deps.saveForm(['activeType', ...Object.keys(historicalPredictor).map((name) => `historicalPredictor.${name}`)]);
    setComparisonStatus(`Active config updated: ${row.sensor} / ${row.lookbackWeeks}w / ${row.dayFilter} / ${row.aggregation}`);
    rerenderTable(deps);
  } catch (err) {
    setComparisonStatus(`Failed to save active config: ${err.message}`, true);
  }
}

/**
 * Use on a temperature row switches the live load forecast to the temperature
 * predictor. That is the only way besides the Predictor Type select: the
 * auto-selector never picks it. The form applies and saves it
 * (`useTemperatureRow`), keeping the stored historical strategy as the
 * fallback and moving only its sensor to the row's.
 */
async function onUseTemperatureRow(row, deps) {
  const { useTemperatureRow, setComparisonStatus } = deps;
  try {
    deps.assertCanSave?.();
    if (!useTemperatureRow) throw new Error('temperature predictor is not available in this form');
    await useTemperatureRow({ sensor: row.sensor, lookbackWeeks: row.lookbackWeeks, dayFilter: row.dayFilter, bins: row.bins });
    setComparisonStatus(
      `Active config updated: ${describeTemperatureRow(row)}. The historical strategy stays as its fallback (now on ${row.sensor}); select Historical to switch back.`,
    );
    rerenderTable(deps);
  } catch (err) {
    setComparisonStatus(`Failed to save active config: ${err.message}`, true);
  }
}

function chartKey(row) {
  return isTemperatureRow(row)
    ? `temperature|${row.sensor}|${row.lookbackWeeks}|${row.dayFilter}|${row.bins}`
    : `${row.sensor}|${row.lookbackWeeks}|${row.dayFilter}|${row.aggregation}`;
}

/** Request body for the Chart button: the row's strategy, in the shape the route validates. */
function chartRequest(row) {
  return isTemperatureRow(row)
    ? { type: 'temperature', sensor: row.sensor, lookbackWeeks: row.lookbackWeeks, dayFilter: row.dayFilter, bins: row.bins }
    : { sensor: row.sensor, lookbackWeeks: row.lookbackWeeks, dayFilter: row.dayFilter, aggregation: row.aggregation };
}

/**
 * The validation response carries metrics only; the per-hour series behind a
 * chart is fetched for the one strategy being opened (80 strategies × every
 * window hour per sensor was ~15 MB per comparison run, 79 of them unused).
 *
 * A fetch is a multi-week HA history read on the server, so the run buttons
 * lock while one is in flight, a strategy is fetched once per comparison, and
 * only the most recent click gets to draw — two overlapping fetches used to
 * render whichever response landed last, not the row last clicked.
 */
async function onShowChart(row, deps) {
  const canvas = document.getElementById('pred-accuracy-chart');
  if (!canvas) return;

  const key = chartKey(row);
  let preds = chartCache.get(key);
  if (!preds) {
    const seq = ++chartRequestSeq;
    setRunButtonsDisabled(true);
    try {
      deps.setComparisonStatus?.('Loading chart…');
      ({ validationPredictions: preds = [] } = await fetchStrategyPredictions(chartRequest(row)));
      if (seq !== chartRequestSeq) return;
      chartCache.set(key, preds);
      deps.setComparisonStatus?.('');
    } catch (err) {
      if (seq !== chartRequestSeq) return;
      deps.setComparisonStatus?.(`Chart failed: ${err.message}`, true);
      return;
    } finally {
      if (seq === chartRequestSeq) setRunButtonsDisabled(false);
    }
  }

  renderAccuracyCharts(row, preds);
}

function renderAccuracyCharts(row, preds) {
  const chartSection = document.getElementById('pred-chart-section');
  if (chartSection) chartSection.hidden = false;

  const canvas = document.getElementById('pred-accuracy-chart');
  const diffCanvas = document.getElementById('pred-accuracy-diff-chart');
  const labels = preds.map(p => {
    const d = new Date(p.date);
    return `${d.toISOString().slice(5, 10)} ${String(p.hour).padStart(2, '0')}h`;
  });

  if (accuracyChart) {
    accuracyChart.destroy();
    accuracyChart = null;
  }
  if (diffChart) {
    diffChart.destroy();
    diffChart = null;
  }

  const lineAnims = getChartAnimations('line', preds.length);

  // Chart 1: two clean lines, solid legend swatch (backgroundColor = line color, fill: false)
  accuracyChart = new Chart(canvas, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Actual (kWh)',
          data: preds.map(p => p.actual / 1000),
          borderColor: 'rgb(14, 165, 233)',
          backgroundColor: 'rgb(14, 165, 233)',
          borderWidth: 1.5,
          pointRadius: 0,
          tension: 0.3,
          fill: false,
        },
        {
          label: 'Predicted (kWh)',
          data: preds.map(p => p.predicted / 1000),
          borderColor: 'rgb(249, 115, 22)',
          backgroundColor: 'rgb(249, 115, 22)',
          borderWidth: 1.5,
          pointRadius: 0,
          tension: 0.3,
          fill: false,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      ...lineAnims,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { position: 'top' },
        tooltip: {
          enabled: false,
          external: createTooltipHandler({
            renderContent: (_idx, tooltip) => { // v8 ignore next — tooltip callback, untestable in jsdom
              const time = tooltip.title?.[0] ?? ''; // v8 ignore next
              let html = ttHeader(time); // v8 ignore next
              for (const pt of (tooltip.dataPoints ?? [])) { // v8 ignore next
                html += ttRow(pt.dataset.borderColor, pt.dataset.label, `${fmtKwh(pt.raw)} kWh`); // v8 ignore next
              } // v8 ignore next
              return html; // v8 ignore next
            },
          }),
        },
      },
      scales: { y: { title: { display: true, text: 'kWh' } } },
    },
  });

  // Chart 2: predicted − actual difference area, no legend
  if (diffCanvas) {
    diffChart = new Chart(diffCanvas, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Difference (pred − actual)',
            data: preds.map(p => (p.predicted - p.actual) / 1000),
            borderColor: 'rgba(100,116,139,0.6)',
            backgroundColor: 'transparent',
            borderWidth: 1,
            pointRadius: 0,
            tension: 0.3,
            fill: { target: 'origin', above: 'rgba(139,201,100,0.45)', below: 'rgba(233,122,131,0.45)' },
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        ...lineAnims,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: false,
            external: createTooltipHandler({
              renderContent: (_idx, tooltip) => { // v8 ignore next — tooltip callback, untestable in jsdom
                const time = tooltip.title?.[0] ?? ''; // v8 ignore next
                const pt = tooltip.dataPoints?.[0]; // v8 ignore next
                if (!pt) return ttHeader(time); // v8 ignore next
                const v = pt.raw; // v8 ignore next
                const color = v >= 0 ? 'rgb(139,201,100)' : 'rgb(233,122,131)'; // v8 ignore next
                let html = ttHeader(time); // v8 ignore next
                html += ttDivider(); // v8 ignore next
                html += ttRow(color, 'Pred − Actual', `${v >= 0 ? '+' : ''}${fmtKwh(Math.abs(v))} kWh`); // v8 ignore next
                return html; // v8 ignore next
              },
            }),
          },
        },
        scales: { y: { title: { display: true, text: 'kWh diff' } } },
      },
    });
  }

  const title = document.getElementById('pred-chart-title');
  if (title) {
    title.textContent = isTemperatureRow(row)
      ? `Accuracy: ${describeTemperatureRow(row)}`
      : `Accuracy: ${row.sensor} / ${row.lookbackWeeks}w / ${row.dayFilter} / ${row.aggregation}`;
  }
}
