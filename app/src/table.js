import { SOLUTION_COLORS } from "./charts.js";
import { escapeHtml, findEvTargetRow } from "./utils.js";
import { fmtZonedDDMM, fmtZonedHHMM, fmtZonedWeekday, isZonedMidnight, spansMultipleDays } from "./time-zone.js";

/**
 * Run `draw`, which fills `tables` anew, without moving what the reader is
 * looking at: the row at the top of the screen goes back to where it was, also
 * when rows above it are gone because their time has passed. Returns what
 * `draw` returns.
 */
export function keepRowInPlace(tables, draw) {
  const topOf = (row) => row.getBoundingClientRect().top;
  const kept = tables
    .map((table) => [...(table?.rows ?? [])].find((row) => row.getBoundingClientRect().bottom > 0))
    .find((row) => row?.dataset.slot && topOf(row) <= 0);
  const table = kept?.closest("table");
  const top = kept && topOf(kept);
  const result = draw();
  const row = table?.querySelector(`tr[data-slot="${kept.dataset.slot}"]`);
  const moved_px = row ? topOf(row) - top : 0;
  if (moved_px !== 0) window.scrollBy(0, moved_px);
  return result;
}

/**
 * Render the results table and unit label.
 * Pure function: no global DOM lookups; only uses args.
 *
 * @param {Object} opts
 * @param {Array<Object>} opts.rows               - parsed rows from parseSolution()
 * @param {Object}       opts.cfg                 - UI config (needs batteryCapacity_Wh, stepSize_m)
 * @param {number[]}     opts.timestampsMs        - canonical per-slot timestamps (ms)
 * @param {Object}       opts.targets
 * @param {HTMLElement}  opts.targets.table       - <table> element to write into
 * @param {HTMLElement}  [opts.targets.tableUnit] - element for the "Units: ..." label
 * @param {boolean}      opts.showKwh             - whether to display kWh instead of W
 * @param {boolean}      opts.showDess            - whether to display DESS metadata columns
 */
export function renderTable({ rows, cfg, targets, showKwh, showDess = false, rebalanceWindow, evSettings }) {
  const { table, tableUnit } = targets || {};
  if (!table || !Array.isArray(rows) || rows.length === 0) return;

  // slot duration for W→kWh conversion
  const h = Math.max(0.000001, Number(cfg?.stepSize_m ?? 15) / 60); // hours per slot
  const W2kWh = (x) => (Number(x) || 0) * h / 1000;

  // Highlight the row the plan's EV target is pinned to; without one, the
  // first row at or after the plan's "ready by" deadline.
  const pinnedTarget = findEvTargetRow(rows);
  const departureMs = evSettings?.departureTime ? new Date(evSettings.departureTime).getTime() : null;
  const departureIdx = pinnedTarget
    ? pinnedTarget.idx
    : departureMs != null
      ? rows.findIndex(r => r.timestampMs >= departureMs)
      : -1;

  // Past 24 hours a clock time repeats: midnight rows then name the weekday
  // and every time cell says its day on hover.
  const multiDay = spansMultipleDays(rows.map(r => r.timestampMs));
  const midnightRows = rows.map(row => isZonedMidnight(row.timestampMs));
  const timesDisp = rows.map((row, ri) => {
    // If minutes and hours are 0, it's midnight -> show Date
    if (midnightRows[ri]) {
      const date = fmtZonedDDMM(row.timestampMs);
      return multiDay ? `${fmtZonedWeekday(row.timestampMs)} ${date}` : date;
    }
    return fmtZonedHHMM(row.timestampMs);
  });
  const timeTips = rows.map(row => {
    const tip = multiDay
      ? `${fmtZonedWeekday(row.timestampMs)} ${fmtZonedDDMM(row.timestampMs)} ${fmtZonedHHMM(row.timestampMs)}`
      : "";
    return row.priceForecast ? `${tip ? `${tip} · ` : ""}forecast price, not sent to Victron` : tip;
  });

  // Forecast-priced rows have no DESS decision and no PV-curtailment
  // decision: their columns show an em dash.
  const NOT_SENT = { text: "—", tip: "Forecast price: not sent to Victron" };
  const isForecast = (ri) => rows[ri]?.priceForecast === true;

  const hasEv = rows.some(r => (Number(r.ev_charge) || 0) > 0 || (Number(r.ev_soc_percent) || 0) > 0);

  const cols = [
    { key: "time", headerHtml: "Time", fmt: (_, idx) => {
      const label = timesDisp[idx];
      return label;
    }},
    { key: "load", headerHtml: "Exp.<br>load", fmt: x => fmtEnergy(x, { dash: false }), tip: "Expected Load" },
    { key: "pv", headerHtml: "Exp.<br>PV", fmt: x => fmtEnergy(x, { dash: false }), tip: "Expected PV" },
    { key: "ic", headerHtml: "Import<br>price", fmt: dec2Thin, tip: "Import price (c€/kWh)" },
    { key: "ec", headerHtml: "Export<br>price", fmt: dec2Thin, tip: "Export price (c€/kWh)" },

    { key: "g2l", headerHtml: "g2l", fmt: x => fmtEnergy(x), tip: "Grid → Load" },
    { key: "b2l", headerHtml: "b2l", fmt: x => fmtEnergy(x), tip: "Battery → Load" },

    { key: "pv2l", headerHtml: "pv2l", fmt: x => fmtEnergy(x), tip: "Solar → Load" },
    { key: "pv2b", headerHtml: "pv2b", fmt: x => fmtEnergy(x), tip: "Solar → Battery" },
    { key: "pv2g", headerHtml: "pv2g", fmt: x => fmtEnergy(x), tip: "Solar → Grid" },
    { key: "pvCurtail", headerHtml: "PV<br>curt.", fmt: x => fmtEnergy(x), tip: "Curtailed solar" },
    {
      key: "pv_control",
      headerHtml: "PV<br>ctrl",
      fmt: (_, ri) => (isForecast(ri) ? NOT_SENT : fmtPvControl(rows[ri]?.pvControl)),
      tip: "PV disable decision",
      cellTip: true,
    },

    { key: "g2b", headerHtml: "g2b", fmt: x => fmtEnergy(x), tip: "Grid → Battery" },
    { key: "b2g", headerHtml: "b2g", fmt: x => fmtEnergy(x), tip: "Battery → Grid" },

    ...(hasEv ? [
      {
        key: "ev_charge",
        headerHtml: "EV",
        fmt: (x, ri) => {
          const row = rows[ri];
          const parts = [
            row.g2ev    > 0 && `Grid→EV: ${fmtEnergy(row.g2ev)}`,
            row.b2ev    > 0 && `Battery→EV: ${fmtEnergy(row.b2ev)}`,
            row.pv2ev   > 0 && `PV→EV: ${fmtEnergy(row.pv2ev)}`,
          ].filter(Boolean);
          const tip = parts.length ? parts.join(' · ') : null;
          return { text: fmtEnergy(x), tip };
        },
        tip: "EV Charging (hover for breakdown)",
        cellTip: true,
      },
      {
        key: "ev_soc_percent",
        headerHtml: "EV<br>SoC",
        fmt: (x, ri) => {
          const n = Number(x) || 0;
          if (n === 0) return "–";
          const text = `${Math.round(n)}%`;
          if (ri === departureIdx) {
            return `<span class="text-emerald-600 dark:text-emerald-400 font-semibold">${text}</span>`;
          }
          return text;
        },
        tip: "EV Battery SoC",
      },
    ] : []),

    { key: "imp", headerHtml: "Grid<br>import", fmt: x => fmtEnergy(x), tip: "Grid Import" },
    { key: "exp", headerHtml: "Grid<br>export", fmt: x => fmtEnergy(x), tip: "Grid Export" },
    { key: "importCost_cents", headerHtml: "Import<br>cost", fmt: fmtCost, tip: "Import cost for this slot" },
    { key: "exportCost_cents", headerHtml: "Export<br>value", fmt: fmtCost, tip: "Export value for this slot" },

    ...(showDess ? [
      {
        key: "dess_strategy",
        headerHtml: "DESS<br>strategy",
        fmt: (_, ri) => (isForecast(ri) ? NOT_SENT : fmtDessStrategy(rows[ri]?.dess?.strategy)),
        tip: 'DESS strategy: TS=Target SoC, SC=Self-consumption, PB=Pro battery, PG=Pro grid',
        cellTip: true,
      },
      {
        key: "dess_restrictions",
        headerHtml: "Restr.",
        fmt: (_, ri) => (isForecast(ri) ? NOT_SENT : fmtDessRestrictions(rows[ri]?.dess?.restrictions)),
        tip: 'Grid↔battery restrictions',
        cellTip: true,
      },
      {
        key: "dess_feedin",
        headerHtml: "Feed-in",
        fmt: (_, ri) => {
          if (isForecast(ri)) return "—";
          const d = rows[ri]?.dess;
          return fmtDessFeedin(d?.feedin);
        },
        tip: '1=allowed, 0=blocked; "?" = unknown',
      },
    ] : []),
    {
      key: "dess_soc_target",
      headerHtml: "Soc→",
      fmt: (_, ri) => {
        if (isForecast(ri)) return "—";
        const targetPct = rows[ri]?.dess?.socTarget_percent;
        return intThin(targetPct) + "%";
      },
      tip: "Target SoC at end of slot",
    },
  ];

  const MONEY_SUMMABLE_KEYS = new Set(["importCost_cents", "exportCost_cents"]);
  const SUMMABLE_KEYS = new Set([
    "load", "pv", "g2l", "b2l", "pv2l", "pv2b", "pv2g", "pvCurtail",
    "g2b", "b2g", "ev_charge", "imp", "exp", "importCost_cents", "exportCost_cents",
  ]);

  // The Σ row adds up the firm (published-price) rows; forecast-priced rows
  // get their own Σ line, so plan costs are never mixed with estimates.
  const sumRows = (subset) => {
    const totals = {};
    for (const key of SUMMABLE_KEYS) {
      totals[key] = subset.reduce((sum, r) => sum + (Number(r[key]) || 0), 0);
    }
    return totals;
  };
  const forecastRows = rows.filter(r => r.priceForecast === true);
  const hasForecast = forecastRows.length > 0;
  const firmTotals = sumRows(hasForecast ? rows.filter(r => r.priceForecast !== true) : rows);

  const totalsRow = (totals, { badgeTitle, badgeCls }) => cols.map((c, ci) => {
    const baseCls = "px-2 py-1.5 border-b border-slate-200/80 dark:border-slate-700/60 bg-slate-50 dark:bg-slate-900";
    // Time column: Σ badge
    if (ci === 0) {
      return `<th class="${baseCls}" scope="row"><span class="inline-flex items-center justify-center w-5 h-5 rounded-full ${badgeCls} text-[9px] font-bold text-slate-400 dark:text-slate-500" title="${badgeTitle}">Σ</span></th>`;
    }
    if (!SUMMABLE_KEYS.has(c.key)) {
      return `<th class="${baseCls}"></th>`;
    }
    const total = totals[c.key];
    if (MONEY_SUMMABLE_KEYS.has(c.key)) {
      return `<th class="${baseCls} text-right font-mono tabular-nums text-[11px] font-semibold text-slate-500 dark:text-slate-400" scope="col">${fmtCost(total, { dash: false })}</th>`;
    }
    // Energy totals are always in kWh — summing W across slots is not meaningful energy
    const displayVal = dec2Thin(W2kWh(total));
    const color = SOLUTION_COLORS[c.key];
    if (color) {
      // Flow column: always show a colored chip regardless of whether total is 0
      // Use color as background only — text inherits from theme for guaranteed contrast
      const alpha = total > 0 ? 0.55 : 0.22;
      const bg = rgbToRgba(color, alpha);
      return `<th class="${baseCls} text-right" scope="col"><span class="inline-block font-mono tabular-nums text-[11px] font-semibold px-1.5 py-0.5 rounded" style="background:${bg}">${displayVal}</span></th>`;
    }
    // Neutral summable (load, pv, imp, exp): plain value, no background
    return `<th class="${baseCls} text-right font-mono tabular-nums text-[11px] font-semibold text-slate-500 dark:text-slate-400" scope="col">${displayVal}</th>`;
  }).join("");

  const FIRM_BADGE = "bg-slate-200/80 dark:bg-slate-700/60";
  const firmTotalsRow = totalsRow(firmTotals, {
    badgeTitle: hasForecast ? "Column totals, published prices" : "Column totals",
    badgeCls: FIRM_BADGE,
  });
  const forecastTotalsRow = hasForecast
    ? totalsRow(sumRows(forecastRows), {
      badgeTitle: "Column totals, forecast prices",
      badgeCls: "border border-dashed border-slate-400 dark:border-slate-500",
    })
    : "";

  const thead = `
    <thead>
      <tr class="align-bottom">
        ${cols.map(c =>
    `<th class="px-2 py-2 border-b text-[10px] font-semibold uppercase tracking-wider text-right align-bottom border-slate-200/80 dark:border-slate-700/60 bg-slate-50 dark:bg-slate-900 text-slate-400 dark:text-slate-500" ${c.tip ? `title="${escapeHtml(c.tip)}"` : ""}>${c.headerHtml}</th>`
  ).join("")}
      </tr>
      <tr class="border-t border-slate-100 dark:border-slate-800/60">${firmTotalsRow}</tr>
      ${hasForecast ? `<tr class="border-t border-slate-100 dark:border-slate-800/60" data-forecast-totals>${forecastTotalsRow}</tr>` : ""}
    </thead>`;

  const tbody = `
    <tbody>
      ${rows.map((r, ri) => {
    const timeLabel = cols[0].fmt(null, ri); // "time" column
    const isMidnightRow = midnightRows[ri];

    const tds = cols.map(c => {
      const raw = c.key === "time" ? null : r[c.key];
      const displayVal = c.key === "time" ? timeLabel : c.fmt(raw, ri);
      const isObj = typeof displayVal === "object";
      const cellTitle = c.cellTip && isObj
        ? ` title="${escapeHtml(displayVal.tip)}"`
        : c.key === "time" && timeTips[ri] ? ` title="${escapeHtml(timeTips[ri])}"` : "";
      const cellText = isObj ? displayVal.text : displayVal;
      // Merge flow-cell background style with per-value inline style (e.g. icon color)
      const bgStyle = styleForCell(c.key, raw);
      /* v8 ignore next — current column formatters never return an object with .style; ternary is defensive */
      const extraStyle = isObj && displayVal.style ? displayVal.style : "";
      // v8 ignore start — ternary null branches are untestable when styles are always defined
      const combinedStyle = bgStyle || extraStyle
        ? `style="${bgStyle ? bgStyle.replace(/^style="/, "").replace(/"$/, "") : ""}${bgStyle && extraStyle ? "; " : ""}${extraStyle}"`
        : "";
      // v8 ignore end
      return `<td ${combinedStyle}${cellTitle} class="px-2 py-1 text-right font-mono tabular-nums ${isMidnightRow ? "font-semibold" : ""}">${cellText}</td>`;
    }).join("");

    const isRebalancing = rebalanceWindow != null && ri >= rebalanceWindow.startIdx && ri <= rebalanceWindow.endIdx;
    const rowBg = isRebalancing ? "bg-sky-100 dark:bg-sky-900/50" : "";
    const isDeparture = ri === departureIdx;
    // Forecast rows are muted; the first one carries a dashed top edge.
    const forecastCls = !isForecast(ri)
      ? ""
      : ` text-slate-500 dark:text-slate-400${isForecast(ri - 1) ? "" : " border-t-2 border-dashed border-t-slate-400 dark:border-t-slate-500"}`;
    return `<tr data-slot="${r.timestampMs}" class="border-b border-slate-100/70 dark:border-slate-800/60 hover:bg-slate-50/60 dark:hover:bg-slate-800/60 ${rowBg}${isDeparture ? ' ring-1 ring-inset ring-emerald-200 dark:ring-emerald-800/50' : ''}${forecastCls}"${isForecast(ri) ? " data-forecast" : ""}>${tds}</tr>`;
  }).join("")}
    </tbody>`;

  table.innerHTML = thead + tbody;
  if (tableUnit) tableUnit.textContent = showKwh ? "kWh" : "W";

  // helpers (module-local)
  function fmtEnergy(x, { dash = true } = {}) {
    const raw = Number(x) || 0;
    if (showKwh) {
      const val = W2kWh(raw);
      if (dash && Math.abs(val) < 1e-12) return "–";
      return dec2Thin(val);
    } else {
      const n = Math.round(raw);
      if (dash && n === 0) return "–";
      return intThin(n);
    }
  }

  function fmtDessStrategy(v) {
    if (v === -1 || v === "-1" || v == null) return { text: "?", tip: "Unknown" };
    const map = { 0: "TS", 1: "SC", 2: "PB", 3: "PG" };
    const tips = { 0: "Target SoC", 1: "Self-consumption", 2: "Pro battery", 3: "Pro grid" };
    return { text: map[v] ?? String(v), tip: tips[v] ?? String(v) };
  }

  function fmtDessRestrictions(v) {
    if (v === -1 || v === "-1" || v == null) return { text: "?", tip: "Unknown" };
    const map = { 0: "—", 1: "⊘b→g", 2: "⊘g→b", 3: "⊘⊘" };
    const tips = {
      0: "No restrictions",
      1: "Battery → grid restricted",
      2: "Grid → battery restricted",
      3: "Both directions restricted",
    };
    return { text: map[v] ?? String(v), tip: tips[v] ?? String(v) };
  }

  function fmtDessFeedin(v) {
    if (v === -1 || v === "-1" || v == null) return "?";
    if (v === 0 || v === "0") return "no";
    if (v === 1 || v === "1") return "yes";
    return "–";
  }

  function fmtPvControl(control) {
    if (!control) return { text: "–", tip: "No PV curtailment decision" };
    const label = control.disable ? "off" : "on";
    const reason = control.reason || "unknown";
    const headroom = Math.round(Number(control.currentGridHeadroom_W) || 0);
    const remainingHeadroom = Math.round(Number(control.remainingGridHeadroom_Wh) || 0);
    const remainingPv = Math.round(Number(control.remainingPv_Wh) || 0);
    return {
      text: label,
      tip: `${reason}; headroom ${headroom} W; remaining headroom ${remainingHeadroom} Wh; remaining PV to replace ${remainingPv} Wh`,
    };
  }

  function intThin(x) {
    return groupThin(Math.round(Number(x) || 0));
  }

  function dec2Thin(x) {
    const n = Number(x);
    if (!Number.isFinite(n)) return "";
    const s = n.toFixed(2);
    const [i, f] = s.split(".");
    return `${groupThin(i)}.${f}`;
  }

  function fmtCost(x, { dash = true } = {}) {
    const n = Number(x) || 0;
    if (dash && Math.abs(n) < 0.005) return "–";
    return dec2Thin(n);
  }

  // rgb(…, …, …) → rgba(…, …, …, a)
  function rgbToRgba(rgb, alpha = 0.16) {
    const m = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(rgb || "");
    // v8 ignore next — null path of ternary (when regex doesn't match) is untestable
    return m ? `rgba(${m[1]}, ${m[2]}, ${m[3]}, ${alpha})` : rgb;
  }

  // Build a style attribute for flow cells that are > 0
  function styleForCell(key, rawValue) {
    const color = SOLUTION_COLORS[key];
    if (!color) return ""; // not a flow column
    const v = Number(rawValue) || 0;
    if (v <= 0) return ""; // only highlight positive flows
    const bg = rgbToRgba(color, 0.80);
    // subtle rounded background; keep text default for contrast
    return `style="background:${bg}; border-radius:4px"`;
  }

  function groupThin(numOrStr) {
    const s = String(numOrStr);
    const neg = s.startsWith("-") ? "-" : "";
    const body = neg ? s.slice(1) : s;
    const parts = body.split(".");
    // U+202F (narrow no-break space), not U+2009 (thin space): a thin space
    // lets a narrow column wrap "5 310" onto two lines mid-number.
    const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f");
    // v8 ignore next — null path of ternary (no decimal part) is untestable with valid numbers
    return parts.length > 1 ? `${neg}${intPart}.${parts[1]}` : `${neg}${intPart}`;
  }

}
