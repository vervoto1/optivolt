import { zonedParts, zonedWallTimeToMs } from './time-zone.js';

// Instant → "YYYY-MM-DDTHH:MM" for a datetime-local input, in the display zone.
export function toDatetimeLocal(d) {
  const pad = (n) => String(n).padStart(2, '0');
  const p = zonedParts(d);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

// Inverse of toDatetimeLocal: a datetime-local value read in the display
// zone → epoch ms. Seconds are optional (a browser may add them), so such a
// value is never left to Date, which would read it in the browser's zone.
// Any other text is parsed by Date. Invalid, empty or missing → null (not
// Date's epoch 0 for null).
export function fromDatetimeLocal(value) {
  const text = String(value ?? '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}(?:\.\d{1,3})?))?$/.exec(text);
  if (m) {
    const ms = zonedWallTimeToMs(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
    return ms + Math.round(Number(m[6] ?? 0) * 1000);
  }
  const ms = new Date(text).getTime();
  return Number.isFinite(ms) ? ms : null;
}

// Effective EV target SoC for display, mirroring the backend resolver
// (api/services/ev-target-soc.ts): the live `evTargetSocEntity` state wins over
// the static Target SoC field whenever it is usable, so the chart's target line
// and the table's departure cell show the number the plan and the charger both
// actually used. Non-numeric or non-positive states fall back to the setting,
// exactly like the server does. Both unusable → null (no target drawn).
export function effectiveTargetSoc(liveState, staticValue) {
  return carChargeLimit(liveState) ?? (parseFloat(staticValue) || null);
}

// The car's charge limit from an `evTargetSocEntity` state, or null when the
// state is unusable. Same rules as parseTargetSocState on the server: numeric
// and positive, capped at 100.
export function carChargeLimit(state) {
  const live = parseFloat(state);
  return Number.isFinite(live) && live > 0 ? Math.min(100, live) : null;
}

// The EV target as the server pinned it on the plan rows: the row index the
// LP enforces the target on and its value. null when no row carries it (an
// older server, no EV in the plan, or a deadline past the horizon), in which
// case callers fall back to the browser-side departure/target settings.
export function findEvTargetRow(rows) {
  if (!Array.isArray(rows)) return null;
  const idx = rows.findIndex(r => Number.isFinite(r?.ev_target_soc_percent));
  return idx < 0 ? null : { idx, targetSoc_percent: rows[idx].ev_target_soc_percent };
}

// EV SoC to plot for a plan row. Forecast-priced rows carry no EV state
// (null), which a chart shows as a gap rather than a drop to 0.
export function evSocPoint(row) {
  if (row?.ev_soc_percent == null) return row?.priceForecast ? null : 0;
  return row.ev_soc_percent;
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

const waiting = new Map(); // the debounced functions that wait for a pause -> what runs each

/** Don't wait for a pause: run what is waiting now, in the order it was asked for. */
export function runWaiting() {
  for (const run of waiting.values()) run(); // one that is cancelled by the one before it is skipped
}

export function debounce(fn, wait = 250) {
  let timer = null;

  const debounced = (...args) => {
    debounced.cancel();
    const run = () => {
      debounced.cancel();
      fn(...args);
    };
    waiting.set(debounced, run);
    timer = setTimeout(run, wait);
  };

  debounced.cancel = () => {
    clearTimeout(timer);
    waiting.delete(debounced);
  };

  return debounced;
}
