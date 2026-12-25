import { SOLUTION_COLORS, toRGBA, drawEvPowerChart, drawEvSocChartTab } from "./charts.js";
import { formatKWh, updateStackedBarContainer } from "./state.js";
import { fetchEvStatus, fetchEvOverride, setEvOverride } from "./api/api.js";
import { textOf } from "./form-save.js";
import { effectiveTargetSoc, findEvTargetRow } from "./utils.js";
import { fmtZonedDDMM, fmtZonedHHMM, fmtZonedWeekday, isZonedMidnight } from "./time-zone.js";

// Live decision badge styling per effective mode (overrides + plan).
const DECISION_BADGE = {
  manual_charge: { label: 'Force charge', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400' },
  manual_stop:   { label: 'Stopped',      cls: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-400' },
  low_soc:       { label: 'Low SoC',       cls: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-400' },
  low_price:     { label: 'Low price',     cls: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-400' },
  min_soc:       { label: 'Min SoC',       cls: 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-400' },
  opportunistic: { label: 'Opportunistic', cls: 'bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-400' },
  planned:       { label: 'Planned',       cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400' },
  keep_on:       { label: 'Keep on',       cls: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-400' },
  idle:          { label: 'Idle',          cls: 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400' },
};

// ---- Manual charging override (Auto / Charge / Stop) ----------------------
// The #ev-override-* buttons in index.html repeat these classes for the first
// paint only; wireEvOverrideControls reapplies them from here at boot, so the
// markup copies are non-authoritative and self-heal if they drift.
const OVERRIDE_BASE_CLS = 'rounded-md px-2 py-1.5 text-xs font-medium transition-colors focus:outline-hidden focus:ring-2 focus:ring-sky-400/50';
const OVERRIDE_ACTIVE_CLS = {
  auto:   'bg-white text-ink shadow-xs dark:bg-slate-600 dark:text-slate-100',
  charge: 'bg-emerald-500 text-white shadow-xs',
  stop:   'bg-rose-500 text-white shadow-xs',
};
const OVERRIDE_INACTIVE_CLS = 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200';
const OVERRIDE_HINT = { auto: '', charge: 'forcing charge', stop: 'charging blocked' };

function applyOverrideHighlight(els, mode) {
  const active = (mode === 'charge' || mode === 'stop') ? mode : 'auto';
  const buttons = { auto: els.evOverrideAuto, charge: els.evOverrideCharge, stop: els.evOverrideStop };
  for (const [m, btn] of Object.entries(buttons)) {
    if (!btn) continue;
    const on = m === active;
    btn.className = `${OVERRIDE_BASE_CLS} ${on ? OVERRIDE_ACTIVE_CLS[m] : OVERRIDE_INACTIVE_CLS}`;
    btn.setAttribute('aria-pressed', String(on));
  }
  if (els.evOverrideHint) els.evOverrideHint.textContent = OVERRIDE_HINT[active];
}

// Fetch the persisted override and highlight the active segment. Tolerant of a
// missing endpoint / element (older backends or before boot wiring).
export async function refreshEvOverrideState(els) {
  if (!els || !els.evOverrideControls) return;
  try {
    const res = await fetchEvOverride();
    applyOverrideHighlight(els, res?.mode ?? 'auto');
  } catch { /* leave current highlight as-is */ }
}

// Wire the Auto/Charge/Stop buttons (once, at boot) and seed the active state.
export function wireEvOverrideControls(els) {
  if (!els || !els.evOverrideControls) return;
  for (const btn of [els.evOverrideAuto, els.evOverrideCharge, els.evOverrideStop]) {
    if (!btn) continue;
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.override;
      applyOverrideHighlight(els, mode); // optimistic
      try {
        const res = await setEvOverride(mode);
        applyOverrideHighlight(els, res?.mode ?? mode);
      } catch {
        void refreshEvOverrideState(els); // revert to server truth on failure
      }
      void updateEvModeBadge(els); // reflect the override in the live mode badge
    });
  }
  // Make the JS constants authoritative from boot (markup only covers the
  // pre-boot flash); the async refresh below corrects to server truth.
  applyOverrideHighlight(els, 'auto');
  void refreshEvOverrideState(els);
}

// Fetch the effective live decision and update the EV-tab mode badge +
// target-met indicator. Tolerant of missing plan / HA (hides the row).
export async function updateEvModeBadge(els) {
  if (!els || !els.evTabModeBadge) return;
  try {
    // Compact, purpose-built status endpoint (mode + targetMet) rather than the
    // heavier /ev/current (which also computes the full plan-derived flow split).
    const cur = await fetchEvStatus();
    const cfg = DECISION_BADGE[cur.mode] ?? DECISION_BADGE.idle;
    els.evTabModeBadge.textContent = cfg.label;
    els.evTabModeBadge.className = `inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${cfg.cls}`;
    if (els.evTabModeRow) els.evTabModeRow.classList.remove('hidden');
    if (els.evTabTargetMet) {
      if (cur.targetMet === true) {
        els.evTabTargetMet.textContent = '✓ met';
        els.evTabTargetMet.className = 'text-xs font-medium text-emerald-600 dark:text-emerald-400';
      } else if (cur.targetMet === false) {
        els.evTabTargetMet.textContent = 'below target';
        els.evTabTargetMet.className = 'text-xs font-medium text-amber-600 dark:text-amber-400';
      } else if (cur.targetDeferred === true) {
        els.evTabTargetMet.textContent = 'waiting for forecast days';
        els.evTabTargetMet.className = 'text-xs font-medium text-slate-400 dark:text-slate-500';
      } else {
        els.evTabTargetMet.textContent = '—';
        els.evTabTargetMet.className = 'text-xs font-medium text-slate-400 dark:text-slate-500';
      }
    }
  } catch {
    if (els.evTabModeRow) els.evTabModeRow.classList.add('hidden');
  }
}

// readyBy: the "ready by" deadline the server made this plan for (ISO), or null.
export function updateEvPanel(els, rows, summary, stepSize_m = 15, preview = null, readyBy = null) {
  // Live effective decision badge (fire-and-forget; tolerant of no plan / no HA).
  void updateEvModeBadge(els);

  // Preview banner: the schedule is the "if connected now" projection, not the
  // active plan. Shown only when the backend returned an evPreview.
  if (els.evPreviewBanner) els.evPreviewBanner.classList.toggle('hidden', !preview);
  if (preview && els.evPreviewSoc && preview.liveSoc_percent != null) {
    els.evPreviewSoc.textContent = `${Math.round(preview.liveSoc_percent)}%`;
  }

  const evTotal = summary?.evChargeTotal_kWh ?? 0;
  const hasEv = evTotal > 0;

  if (els.evNoCharging) els.evNoCharging.classList.toggle('hidden', hasEv);
  if (els.evNoChargingText) els.evNoChargingText.textContent = noChargingText(rows, stepSize_m);
  if (els.evChargingSummary) els.evChargingSummary.classList.toggle('hidden', !hasEv);

  // v8 ignore next — null path of optional chaining on DOM element is untestable in jsdom
  const currentSocDisplay = els.evSocValue?.dataset.haState ?? null;
  if (els.evTabCurrentSocRow) els.evTabCurrentSocRow.classList.toggle('hidden', !currentSocDisplay);
  if (els.evTabCurrentSoc && currentSocDisplay) els.evTabCurrentSoc.textContent = `${currentSocDisplay}%`;

  // v8 ignore next — null path of optional chaining on DOM element is untestable in jsdom
  const plugDisplay = els.evPlugValue?.dataset.haState ?? null;
  if (els.evTabPlugRow) els.evTabPlugRow.classList.toggle('hidden', !plugDisplay);
  if (els.evTabPlugStatus && plugDisplay) {
    const isPlugged = plugDisplay === 'on' || plugDisplay === 'true';
    els.evTabPlugStatus.textContent = isPlugged ? 'Connected' : 'Disconnected';
    els.evTabPlugStatus.className = `stat-value ${isPlugged ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400 dark:text-slate-500'}`;
  }

  const evSettings = {
    targetSoc_percent: effectiveTargetSoc(els.evTargetSocEntityValue?.dataset.haState, textOf(els.evTargetSoc)),
    departureTime: readyBy,
  };

  const h = Math.max(0.000001, stepSize_m / 60);
  const evRows = rows.filter(r => (r.ev_soc_percent ?? 0) > 0);

  if (hasEv) {
    const grid = summary.evChargeFromGrid_kWh ?? 0;
    const pv = summary.evChargeFromPv_kWh ?? 0;
    const batt = summary.evChargeFromBattery_kWh ?? 0;

    if (els.evTabGridKwh) els.evTabGridKwh.textContent = formatKWh(grid);
    if (els.evTabPvKwh) els.evTabPvKwh.textContent = formatKWh(pv);
    if (els.evTabBattKwh) els.evTabBattKwh.textContent = formatKWh(batt);
    if (els.evTabTotalKwh) els.evTabTotalKwh.textContent = formatKWh(evTotal);
    updateStackedBarContainer(els.evTabSplitBar, grid + pv + batt, [
      { value: grid, color: SOLUTION_COLORS.g2ev },
      { value: batt, color: SOLUTION_COLORS.b2ev },
      { value: pv,   color: SOLUTION_COLORS.pv2ev },
    ]);

    // Same rows as the summary's kWh totals: the published-price part only.
    const firmEvRows = evRows.filter(r => !r.priceForecast);
    const totalCost_cents = firmEvRows.reduce((s, r) => s + (r.g2ev || 0) * h / 1000 * (r.ic || 0), 0);
    /* v8 ignore next — evTotal > 0 is guaranteed inside this `if (hasEv)` block; ternary fallback is defensive */
    const effectiveRate = evTotal > 0 ? totalCost_cents / evTotal : 0;

    if (els.evTabTotalCost) els.evTabTotalCost.textContent = `${totalCost_cents.toFixed(1)}¢`;
    if (els.evTabEffectiveRate) els.evTabEffectiveRate.textContent = `${effectiveRate.toFixed(1)}¢/kWh`;
    if (els.evTabFreeSolar) {
      els.evTabFreeSolar.textContent = `${formatKWh(pv)} free`;
      els.evTabFreeSolar.className = `stat-value ${pv > 0.001 ? 'text-emerald-600 dark:text-emerald-400' : ''}`;
    }

    renderModeRows(els.evTabModeRows, firmEvRows);
  }

  if (els.evPowerChart) drawEvPowerChart(els.evPowerChart, rows, stepSize_m, evSettings);
  if (els.evSocChartTab) drawEvSocChartTab(els.evSocChartTab, rows, evSettings);
  /* v8 ignore start — DOM/Canvas2D rendering code inside charts block */
  renderEvTable(evRows, els.evScheduleTable, stepSize_m, evSettings);
  /* v8 ignore end */
}

const MODE_CONFIG = [
  { key: 'solar_only', label: 'solar only',  color: '#10b981', badge: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400' },
  { key: 'solar_grid', label: 'solar+grid', color: '#f59e0b', badge: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-400' },
  { key: 'max',        label: 'max',     color: '#ef4444', badge: 'bg-red-100 text-red-600 dark:bg-red-900/40 dark:text-red-400' },
  { key: 'fixed',      label: 'fixed',   color: '#94a3b8', badge: 'bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400' },
];

// Empty-state text: a charge that only appears in forecast-priced rows (it is
// waiting for cheaper forecast days) is named with its span, not hidden.
export function noChargingText(rows, stepSize_m = 15) {
  const waiting = (rows ?? []).filter(r => r.priceForecast && (r.ev_charge ?? 0) > 0);
  if (waiting.length === 0) return 'No EV charging in current plan';
  const first = waiting[0].timestampMs;
  const end = waiting[waiting.length - 1].timestampMs + stepSize_m * 60_000;
  return `Charging planned on forecast days (${fmtZonedWeekday(first)} ${fmtZonedHHMM(first)}–${fmtZonedHHMM(end)})`;
}

function renderModeRows(el, evRows) {
  if (!el) return;

  const counts = {};
  for (const r of evRows) {
    if ((r.ev_charge ?? 0) > 0 && r.ev_charge_mode) {
      counts[r.ev_charge_mode] = (counts[r.ev_charge_mode] ?? 0) + 1;
    }
  }

  const present = MODE_CONFIG.filter(m => (counts[m.key] ?? 0) > 0);
  if (present.length === 0) { el.innerHTML = ''; return; }

  const maxCount = Math.max(...present.map(m => counts[m.key]));

  const trackBg = document.documentElement.classList.contains('dark') ? '#334155' : '#e2e8f0';

  el.innerHTML = present.map(m => {
    const count = counts[m.key];
    const pct = Math.round((count / maxCount) * 100);
    return `<div style="display:grid;grid-template-columns:4.5rem 1fr 2.5rem;align-items:center;gap:6px;margin-bottom:5px">
      <span class="inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${m.badge}">${m.label}</span>
      <div style="height:4px;border-radius:2px;background:${trackBg}">
        <div style="height:4px;border-radius:2px;width:${pct}%;background:${m.color}"></div>
      </div>
      <span class="text-right font-mono text-[10px] text-slate-400 dark:text-slate-500">${count}</span>
    </div>`;
  }).join('');
}

function renderEvTable(evRows, tableEl, stepSize_m = 15, evSettings = {}) {
  if (!tableEl) return;

  if (evRows.length === 0) {
    tableEl.innerHTML = `<tbody><tr><td class="px-2 py-4 text-center text-slate-400 dark:text-slate-500 text-xs" colspan="9">No EV charging in current plan.</td></tr></tbody>`;
    return;
  }

  const h = Math.max(0.000001, stepSize_m / 60);

  const fmtRowTime = (ts) => (isZonedMidnight(ts) ? fmtZonedDDMM(ts) : fmtZonedHHMM(ts));

  const fmtKwh = (w) => {
    const v = (w || 0) * h / 1000;
    return v < 0.001 ? '–' : v.toFixed(2);
  };

  const flowCellStyle = (w, colorKey) => {
    const v = (w || 0) * h / 1000;
    if (v < 0.001) return '';
    return `style="background:${toRGBA(SOLUTION_COLORS[colorKey], 0.80)}; border-radius:4px"`;
  };

  // Target value and row: as pinned on the plan rows by the server when
  // present, else the browser-side target setting at the departure row.
  const pinnedTarget = findEvTargetRow(evRows);
  const departureMs = evSettings.departureTime ? new Date(evSettings.departureTime).getTime() : null;
  let departureIdx = departureMs != null
    ? (evRows.findIndex(r => r.timestampMs >= departureMs))
    : -1;
  // The "ready" badge marks the user's departure row. The server floors the
  // deadline to a slot boundary and pins the target on the slot ending there,
  // so a deadline it honoured lies within one step after the pinned row's
  // end (on or off a boundary), or inside that row when it is the running
  // slot. Any other deadline (the next one, while a charge for the last one
  // is still being finished) is not where the plan is ready, so its badge is
  // dropped.
  if (pinnedTarget && departureIdx >= 0) {
    const step_ms = stepSize_m * 60_000;
    const pinnedStartMs = evRows[pinnedTarget.idx].timestampMs;
    if (!(departureMs > pinnedStartMs && departureMs < pinnedStartMs + 2 * step_ms)) {
      departureIdx = -1;
    }
  }
  const targetIdx = pinnedTarget ? pinnedTarget.idx : departureIdx;
  const targetSoc_percent = pinnedTarget ? pinnedTarget.targetSoc_percent : evSettings.targetSoc_percent;
  const hasTarget = targetSoc_percent != null && !isNaN(targetSoc_percent);

  // Totals cover the published-price rows, like the summary; forecast rows
  // (a charge waiting for forecast days) are listed but marked, not summed.
  const firmRows = evRows.filter(r => !r.priceForecast);
  const hasForecastRows = firmRows.length < evRows.length;
  const totGrid  = firmRows.reduce((s, r) => s + (r.g2ev  || 0) * h / 1000, 0);
  const totBatt  = firmRows.reduce((s, r) => s + (r.b2ev  || 0) * h / 1000, 0);
  const totSolar = firmRows.reduce((s, r) => s + (r.pv2ev || 0) * h / 1000, 0);
  const totGridCost_cents = firmRows.reduce((s, r) => s + (r.g2ev || 0) * h / 1000 * (r.ic || 0), 0);

  const fmtTotalChip = (val, colorKey) => {
    const bg = toRGBA(SOLUTION_COLORS[colorKey], val > 0.001 ? 0.55 : 0.22);
    return `<span class="inline-block font-mono tabular-nums text-[11px] font-semibold px-1.5 py-0.5 rounded" style="background:${bg}">${val.toFixed(2)}</span>`;
  };

  const baseTh = "px-2 py-1.5 border-b border-slate-200/80 dark:border-slate-700/60 bg-slate-50 dark:bg-slate-900";

  const totalsRow = `<tr>
    <th class="${baseTh} text-left" scope="row"><span class="inline-flex items-center justify-center w-5 h-5 rounded-full bg-slate-200/80 dark:bg-slate-700/60 text-[9px] font-bold text-slate-400 dark:text-slate-500" title="${hasForecastRows ? 'Column totals (kWh), published-price slots only' : 'Column totals (kWh)'}">Σ</span></th>
    <th class="${baseTh} text-right font-mono tabular-nums text-[11px] font-semibold text-slate-500 dark:text-slate-400">${totGridCost_cents.toFixed(1)}¢</th>
    <th class="${baseTh}"></th>
    <th class="${baseTh}"></th>
    <th class="${baseTh} text-right">${fmtTotalChip(totGrid,  'g2ev')}</th>
    <th class="${baseTh} text-right">${fmtTotalChip(totBatt,  'b2ev')}</th>
    <th class="${baseTh} text-right">${fmtTotalChip(totSolar, 'pv2ev')}</th>
    <th class="${baseTh}"></th>
    ${hasTarget ? `<th class="${baseTh}"></th>` : ''}
  </tr>`;

  const MODE_BADGE = {
    fixed:      `<span class="rounded px-1 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400">fixed</span>`,
    solar_only: `<span class="rounded px-1 py-0.5 text-[10px] font-medium bg-yellow-100 text-yellow-700 dark:bg-yellow-900/40 dark:text-yellow-400">solar only</span>`,
    solar_grid: `<span class="rounded px-1 py-0.5 text-[10px] font-medium bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-400">solar+grid</span>`,
    max:        `<span class="rounded px-1 py-0.5 text-[10px] font-medium bg-red-100 text-red-600 dark:bg-red-900/40 dark:text-red-400">max</span>`,
  };

  const thead = `<thead>
    <tr class="align-bottom text-right text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500 border-b border-slate-200/80 dark:border-slate-700/60 bg-slate-50 dark:bg-slate-900">
      <th class="px-2 py-2 text-left">Time</th>
      <th class="px-2 py-2" title="Grid cost for EV charging (¢)">Cost</th>
      <th class="px-2 py-2">Mode</th>
      <th class="px-2 py-2" title="Charge current (Amps)">A</th>
      <th class="px-2 py-2" title="Grid → EV (kWh)">Grid</th>
      <th class="px-2 py-2" title="Battery → EV (kWh)">Batt</th>
      <th class="px-2 py-2" title="Solar → EV (kWh)">Solar</th>
      <th class="px-2 py-2" title="EV battery state of charge">EV SoC</th>
      ${hasTarget ? `<th class="px-2 py-2" title="Target SoC when ready">Target</th>` : ''}
    </tr>
    ${totalsRow}
  </thead>`;

  const tbody = evRows.map((r, i) => {
    const timeLabel = fmtRowTime(r.timestampMs);
    const isMidnight = /^\d{2}\/\d{2}$/.test(timeLabel);
    const isDeparture = i === departureIdx;
    const isCharging = (r.ev_charge ?? 0) > 0;
    const ampStr = isCharging ? (r.ev_charge_A ?? 0).toFixed(1) : '–';
    const modeHtml = isCharging ? (MODE_BADGE[r.ev_charge_mode] ?? '') : '';
    const soc = (r.ev_soc_percent ?? 0).toFixed(1);
    const gridCost_cents = (r.g2ev || 0) * h / 1000 * (r.ic || 0);
    const costStr = gridCost_cents < 0.05 ? '–' : `${gridCost_cents.toFixed(1)}¢`;

    const forecastTag = r.priceForecast
      ? `<span class="ml-1.5 inline-block rounded px-1 py-0 text-[9px] font-medium bg-slate-100 text-slate-500 dark:bg-slate-700 dark:text-slate-400" title="Forecast price: provisional, never acted on">forecast</span>`
      : '';
    const timeCell = (isDeparture
      ? `${timeLabel}<span class="ml-1.5 inline-block rounded px-1 py-0 text-[9px] font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400" title="Ready by">ready</span>`
      : timeLabel) + forecastTag;

    const isTargetRow = i === targetIdx;
    const targetCell = hasTarget
      ? `<td class="px-2 py-1 text-right font-mono tabular-nums text-[11px] ${isTargetRow ? 'font-semibold text-emerald-600 dark:text-emerald-400' : 'text-slate-400 dark:text-slate-600'}">${isTargetRow ? `${targetSoc_percent}%` : '—'}</td>`
      : '';

    const rowBg = isMidnight ? 'bg-slate-50/50 dark:bg-slate-800/30' : '';

    return `
    <tr data-slot="${r.timestampMs}" class="border-b border-slate-100/70 dark:border-slate-800/60 hover:bg-slate-50/60 dark:hover:bg-slate-800/60 font-mono text-xs ${rowBg}${isDeparture ? ' ring-1 ring-inset ring-emerald-200 dark:ring-emerald-800/50' : ''}"${r.priceForecast ? ' style="opacity:0.6"' : ''}>
      <td class="px-2 py-1 text-left tabular-nums${isMidnight ? ' font-semibold text-slate-600 dark:text-slate-300' : ''}">${timeCell}</td>
      <td class="px-2 py-1 text-right">${costStr}</td>
      <td class="px-2 py-1 text-right">${modeHtml}</td>
      <td class="px-2 py-1 text-right">${ampStr}</td>
      <td class="px-2 py-1 text-right" ${flowCellStyle(r.g2ev, 'g2ev')}>${fmtKwh(r.g2ev)}</td>
      <td class="px-2 py-1 text-right" ${flowCellStyle(r.b2ev, 'b2ev')}>${fmtKwh(r.b2ev)}</td>
      <td class="px-2 py-1 text-right" ${flowCellStyle(r.pv2ev, 'pv2ev')}>${fmtKwh(r.pv2ev)}</td>
      <td class="px-2 py-1 text-right">${soc}%</td>
      ${targetCell}
    </tr>`;
  }).join('');

  tableEl.innerHTML = thead + `<tbody>${tbody}</tbody>`;
}
