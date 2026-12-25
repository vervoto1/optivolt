import { getJson, postJson } from "./client.js";
import { isBlock } from "../form-save.js";
import { isPageLeft } from "../page-left.js";
import { syncServerClock } from "../server-clock.js";

// --- Settings ---
// Anything but an object counts as no settings: {} for showing them, an error with `strict`.
export async function fetchStoredSettings({ strict = false } = {}) {
  const settings = await getJson("/settings");
  if (strict && !isBlock(settings)) throw new Error("the server did not answer with its settings");
  /* v8 ignore start — settings returned as primitive/string is already a v8-ignore next */
  if (settings && typeof settings === "object") {
    return settings;
  }
  return {};
  /* v8 ignore end */
}

export function saveStoredSettings(config) {
  return postJson("/settings", config, { keepalive: isPageLeft() });
}

// --- Solver ---
export function requestRemoteSolve(body = {}) {
  return postJson("/calculate", body);
}

// The server's cached last plan (kept fresh by auto-calculate) — no solve is
// triggered. 404s (throws) when no plan has been computed since server start.
// `onEtag` gets the ETag of the answer. With `etag`, that of the plan the page
// has, the server answers an empty 304 (throws) while there is no other plan.
// Also syncs the server clock, by which the age of the plan is told.
export const fetchLastPlan = ({ etag, onEtag, signal } = {}) => getJson("/calculate/last", {
  signal,
  // Next to If-None-Match a browser adds "Cache-Control: no-cache" by itself,
  // unless there is one, and the server then always sends the whole plan.
  headers: etag ? { "If-None-Match": etag, "Cache-Control": "max-age=0" } : undefined,
  onResponse: ({ headers }) => {
    syncServerClock(headers.get("Date"));
    onEtag?.(headers.get("ETag"));
  },
});

// How planning is doing: `lastPlanAtMs` is when a plan last reached the inverter.
export const fetchPlanStatus = ({ signal } = {}) => getJson("/status", { signal });

// Also syncs the server clock from the response's Date header.
export const fetchServerTimeZone = () =>
  getJson("/timezone", { onResponse: (response) => syncServerClock(response.headers.get("Date")) });

// --- Data ---
export function fetchStoredData() {
  return getJson("/data");
}

// --- VRM ---
export function refreshVrmSettings() {
  return postJson("/vrm/refresh-settings", {});
}

// --- Home Assistant ---
export function fetchHaEntityState(entityId) {
  return getJson(`/ha/entity/${encodeURIComponent(entityId)}`);
}

// --- EV ---
export const fetchEvSchedule = () => getJson('/ev/schedule');
export const fetchEvCurrent = () => getJson('/ev/current');
export const fetchEvStatus = () => getJson('/ev/status');
export const fetchEvActuation = () => getJson('/ev/actuation');
export const fetchEvOverride = () => getJson('/ev/override');
export const setEvOverride = (mode) => postJson('/ev/override', { mode });

// --- ESS dashboard ---
export const getEssState = () => getJson('/ess/state');
export const sendEssSocCalibration = (batteryIndex, socPercent) =>
  postJson(`/ess/battery/${encodeURIComponent(batteryIndex)}/soc-calibration`, { socPercent });
export function getEssHistory({ hours, period } = {}) {
  const params = new URLSearchParams();
  if (hours != null) params.set('hours', String(hours));
  if (period) params.set('period', period);
  const qs = params.toString();
  return getJson(`/ess/history${qs ? `?${qs}` : ''}`);
}

// --- Shore Current Optimizer ---
export const fetchShoreOptimizerStatus = () => getJson('/shore-optimizer/status');

// --- Battery controllers (charge-current limiter + balance tuner) ---
export const fetchBatteryStatus = () => getJson('/battery');

// --- Predictions ---
// An answer that is no config (a login page) must not pass for an empty one: the form and a save would go on with defaults.
export async function fetchPredictionConfig() {
  const config = await getJson('/predictions/config');
  if (!isBlock(config)) throw new Error('the server did not answer with its prediction settings');
  return config;
}
export const savePredictionConfig = (c) => postJson('/predictions/config', c);
export const runValidation = () => postJson('/predictions/validate', {});
export const fetchStrategyPredictions = (strategy) => postJson('/predictions/validate/strategy', strategy);
export const checkPredictionSensors = (body = {}) => postJson('/predictions/sensors/check', body);
export const fetchAutoSelect = () => getJson('/predictions/auto-select');
export const runAutoSelect = (apply = true) => postJson('/predictions/auto-select/run', { apply });
export const runLoadForecast = () => postJson('/predictions/load/forecast', {});
export const runPvForecast = () => postJson('/predictions/pv/forecast', {});
// persist: false runs a read-only preview: nothing is written to data.json.
export const runCombinedForecast = ({ persist = true } = {}) =>
  postJson(persist ? '/predictions/forecast' : '/predictions/forecast?persist=false', {});
export const fetchForecast = runCombinedForecast;
export const fetchPredictionAdjustments = () => getJson('/predictions/adjustments');
export const createPredictionAdjustment = (adjustment) => postJson('/predictions/adjustments', adjustment);
export const updatePredictionAdjustment = (id, adjustment) => postJson(`/predictions/adjustments/${encodeURIComponent(id)}`, adjustment, { method: 'PATCH' });
export const deletePredictionAdjustment = (id) => postJson(`/predictions/adjustments/${encodeURIComponent(id)}`, {}, { method: 'DELETE' });

// --- Plan Accuracy (Adaptive Learning) ---
export const fetchPlanAccuracy = () => getJson('/plan-accuracy');
export const fetchPlanAccuracyHistory = (days = 7) => getJson(`/plan-accuracy/history?days=${days}`);
export const fetchCalibration = () => getJson('/plan-accuracy/calibration');
export const resetCalibrationData = () => postJson('/plan-accuracy/calibration/reset', {});
export const triggerCalibration = (minDataDays = 1) => postJson(`/plan-accuracy/calibrate?minDataDays=${minDataDays}`, {});
