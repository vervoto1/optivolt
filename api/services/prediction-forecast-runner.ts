import { assertCondition, toHttpError } from '../http-errors.ts';
import type { Data, PredictionAdjustmentSeries, PredictionRunConfig, TimeSeries } from '../types.ts';
import { loadPredictionConfig } from './prediction-config-store.ts';
import {
  runValidation,
  runForecast as runLoadForecast,
  scoreStrategyPredictions,
  scoreTemperatureStrategyPredictions,
  TEMPERATURE_MISSING_COORDINATES_MESSAGE,
} from './load-prediction-service.ts';
import type { TemperaturePredictConfig } from '../../lib/load-predictor-temperature.ts';
import type { PredictConfig } from '../../lib/load-predictor-historical.ts';
import { formatStrategy } from '../../lib/strategy-selector.ts';
import type { ForecastRunResult, LoadForecastRunConfig } from './load-prediction-service.ts';
import { extendedHorizonOf, firstNonFiniteIndex } from '../../lib/time-series-utils.ts';
import { runPvForecast } from './pv-prediction-service.ts';
import { hasPvCoordinates } from './pv-coordinates.ts';
import type { PvForecastRunResult } from './pv-prediction-service.ts';
import { loadData, updateData } from './data-store.ts';
import { loadSettings } from './settings-store.ts';
import { applyPredictionAdjustmentsToSeries, pruneExpiredPredictionAdjustments } from './prediction-adjustments.ts';
import { loadActiveAdjustmentsAndPrune } from './prediction-adjustment-store.ts';
import { updateSensorAlarm } from './sensor-alarm.ts';

/**
 * The stored prediction config plus the HA connection and, when set, the
 * settings' `extendedHorizon` block, which sets the window the load and PV
 * forecasts cover (`resolvePlanningWindow`).
 */
export async function buildPredictionRunConfig(): Promise<LoadForecastRunConfig> {
  const [config, settings] = await Promise.all([loadPredictionConfig(), loadSettings()]);
  const extendedHorizon = extendedHorizonOf(settings);
  return { ...config, haUrl: settings.haUrl, haToken: settings.haToken, ...(extendedHorizon ? { extendedHorizon } : {}) };
}

/**
 * The guards every HA-backed prediction call shares: an HA connection and at
 * least one sensor (400), a log line, and one error mapping — HA connection
 * failures become a 502 so the UI can tell "HA is down" from a bug. The
 * mapping lives in `mapPredictionError` only; the validation and chart paths
 * used to carry their own copies that had already drifted from it.
 */
async function runWithHaGuards<T>(
  config: PredictionRunConfig,
  type: string,
  meta: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  assertHaConnection(config);
  assertCondition(config.sensors.length > 0, 400, 'At least one sensor must be configured');

  logPredictionCall(type, meta);

  try {
    return await fn();
  } catch (err) {
    throw mapPredictionError(err);
  }
}

export function executePredictionValidation(config: PredictionRunConfig) {
  return runWithHaGuards(config, 'validate', { sensors: config.sensors.length }, () => runValidation(config));
}

/** Per-hour predictions for one strategy (the comparison table's Chart button); same guards and HA error mapping as validation. */
export function executeStrategyPredictions(config: PredictionRunConfig, strategy: PredictConfig) {
  return runWithHaGuards(
    config,
    'validate/strategy',
    { strategy: `${strategy.sensor}/${formatStrategy(strategy)}` },
    () => scoreStrategyPredictions(config, strategy),
  );
}

/** Per-hour predictions for one temperature strategy (a temperature row's Chart button). */
export async function executeTemperatureStrategyPredictions(config: PredictionRunConfig, strategy: TemperaturePredictConfig) {
  assertCondition(hasPvCoordinates(config.pvConfig), 400, `Cannot chart a temperature strategy: ${TEMPERATURE_MISSING_COORDINATES_MESSAGE}`);
  return runWithHaGuards(
    config,
    'validate/strategy',
    { strategy: `${strategy.sensor}/temperature/${strategy.lookbackWeeks}w/${strategy.dayFilter}/${strategy.bins} bins` },
    () => scoreTemperatureStrategyPredictions(config, strategy),
  );
}

/**
 * Run the load and PV forecasts from the stored prediction config.
 *
 * With `persist: false` nothing is written: the forecasts are not stored in
 * data.json and expired adjustments are filtered out of the response without
 * being pruned from the file. The Predictions tab uses this when it opens, so
 * merely viewing the tab never changes what the planner reads.
 */
export async function runCombinedPredictionForecast(
  config: LoadForecastRunConfig,
  endpoint: string,
  { persist = true }: { persist?: boolean } = {},
) {
  const outcomes = await Promise.allSettled([
    executeLoadForecast(config, endpoint),
    executePvForecast(config, endpoint),
  ]);
  const loadResult = forecastOrNull(outcomes[0], 'load', endpoint);
  const pvResult = forecastOrNull(outcomes[1], 'pv', endpoint);
  let adjustments: ReturnType<typeof pruneExpiredPredictionAdjustments>['adjustments'] = [];
  try {
    adjustments = persist
      ? await persistForecastAndPrune({ load: loadResult?.forecast, pv: pvResult?.forecast })
      : pruneExpiredPredictionAdjustments(await loadData()).adjustments;
    // A preview (persist: false) tells nobody anything.
    if (persist) void updateSensorAlarm(await loadSettings(), ...outcomes);
  } catch (err) {
    console.warn(
      `[predict] forecast ${persist ? 'persistence' : 'adjustment read'} failed:`,
      err instanceof Error ? err.message : err,
    );
  }
  return {
    load: applyForecastAdjustments(loadResult, 'load', adjustments),
    pv: applyForecastAdjustments(pvResult, 'pv', adjustments),
  };
}

export async function executeLoadForecast(config: LoadForecastRunConfig, logLabel: string): Promise<ForecastRunResult> {
  assertCondition(config.activeType != null, 400, 'activeType is required');
  if (config.activeType === 'historical') {
    assertHaConnection(config);
    assertCondition(config.sensors.length > 0, 400, 'At least one sensor must be configured');
    assertCondition(config.historicalPredictor != null, 400, 'historicalPredictor is required for historical activeType');
  }
  if (config.activeType === 'temperature') {
    // The historical predictor is the temperature predictor's fallback
    // (Open-Meteo down, no anchors yet), so it is required here too.
    assertHaConnection(config);
    assertCondition(config.sensors.length > 0, 400, 'At least one sensor must be configured');
    assertCondition(config.temperaturePredictor != null, 400, 'temperaturePredictor is required for temperature activeType');
    assertCondition(
      config.historicalPredictor != null,
      400,
      'historicalPredictor is required for temperature activeType (it is the fallback when Open-Meteo is unavailable)',
    );
  }
  if (config.activeType === 'fixed') {
    assertCondition(config.fixedPredictor != null, 400, 'fixedPredictor is required for fixed activeType');
    assertCondition(
      Number.isFinite(config.fixedPredictor!.load_W) && config.fixedPredictor!.load_W >= 0,
      400,
      'fixedPredictor.load_W must be a non-negative finite number'
    );
  }

  logPredictionCall(logLabel + ' (load)', { activeType: config.activeType });

  try {
    return await runLoadForecast(config);
  } catch (err) {
    throw mapPredictionError(err);
  }
}

export async function executePvForecast(config: LoadForecastRunConfig, logLabel: string): Promise<PvForecastRunResult | null> {
  // No usable site location (blank, non-finite or the 0,0 sentinel): skip
  // rather than forecast for the wrong place.
  if (!hasPvCoordinates(config.pvConfig)) {
    return null;
  }

  return runWithHaGuards(config, logLabel + ' (pv)', { pvConfig: config.pvConfig }, () => runPvForecast(config));
}

type ForecastUpdates = { load?: TimeSeries; pv?: TimeSeries };

/**
 * The updates without a series that holds a non-finite value: the data store
 * rejects such a series on write, which would also drop the other series (and
 * an adjustment prune) with it. The stored series is kept, with a warning.
 */
function withFiniteSeriesOnly(updates: ForecastUpdates): ForecastUpdates {
  const out: ForecastUpdates = {};
  for (const key of ['load', 'pv'] as const) {
    const series = updates[key];
    if (!series?.values) continue;
    const bad = firstNonFiniteIndex(series.values);
    if (bad === -1) out[key] = series;
    else console.warn(`[predict] ${key} forecast has a non-finite value at slot ${bad}; keeping the stored series`);
  }
  return out;
}

export async function persistForecastData(rawUpdates: ForecastUpdates) {
  const updates = withFiniteSeriesOnly(rawUpdates);
  if (!updates.load?.values && !updates.pv?.values) return;
  const settings = await loadSettings();
  const setLoad = !!updates.load?.values && settings.dataSources.load === 'api';
  const setPv   = !!updates.pv?.values   && settings.dataSources.pv   === 'api';
  if (!setLoad && !setPv) return;
  // Patched onto the current file under the store's lock (see updateData).
  await updateData(current => ({
    ...current,
    ...(setLoad ? { load: updates.load! } : {}),
    ...(setPv ? { pv: updates.pv! } : {}),
  }));
}

async function persistForecastAndPrune(rawUpdates: ForecastUpdates) {
  const updates = withFiniteSeriesOnly(rawUpdates);
  const settings = await loadSettings();
  const setLoad = !!updates.load?.values && settings.dataSources.load === 'api';
  const setPv   = !!updates.pv?.values   && settings.dataSources.pv   === 'api';
  let adjustments: ReturnType<typeof pruneExpiredPredictionAdjustments>['adjustments'] = [];
  await updateData(current => {
    const withForecast: Data = {
      ...current,
      ...(setLoad ? { load: updates.load! } : {}),
      ...(setPv ? { pv: updates.pv! } : {}),
    };
    const pruned = pruneExpiredPredictionAdjustments(withForecast);
    adjustments = pruned.adjustments;
    return setLoad || setPv || pruned.changed ? pruned.data : null;
  });
  return adjustments;
}

export async function withAdjustedForecast<T extends { forecast?: TimeSeries } | null>(
  result: T,
  series: PredictionAdjustmentSeries,
): Promise<(T & { rawForecast?: TimeSeries }) | T> {
  const { adjustments } = await loadActiveAdjustmentsAndPrune();
  return applyForecastAdjustments(result, series, adjustments);
}

function logPredictionCall(type: string, meta: Record<string, unknown>): void {
  console.log(`[predict] ${type}`, {
    timestamp: new Date().toISOString(),
    ...meta,
  });
}

function assertHaConnection(config: PredictionRunConfig): void {
  assertCondition(
    !!process.env.SUPERVISOR_TOKEN || (config.haUrl.length > 0 && config.haToken.length > 0),
    400,
    'haUrl and haToken are required when not running as an add-on'
  );
}

function forecastOrNull<T>(outcome: PromiseSettledResult<T>, type: string, logLabel: string): T | null {
  if (outcome.status === 'fulfilled') return outcome.value;
  console.warn(`[predict] ${type} forecast failed in ${logLabel}:`, (outcome.reason as Error).message);
  return null;
}

function applyForecastAdjustments<T extends { forecast?: TimeSeries } | null>(
  result: T,
  series: PredictionAdjustmentSeries,
  adjustments: ReturnType<typeof pruneExpiredPredictionAdjustments>['adjustments'],
): (T & { rawForecast?: TimeSeries }) | T {
  if (!result?.forecast) return result;
  const rawForecast = result.forecast;
  return {
    ...result,
    rawForecast,
    forecast: applyPredictionAdjustmentsToSeries(rawForecast, adjustments, series),
  };
}

/**
 * Open-Meteo failures (PV forecast, temperature strategies) and HA connection
 * failures become 502s. Open-Meteo is checked first: its timeout message also
 * contains "timed out", which would otherwise read as an HA outage. Only the
 * PV and temperature paths call Open-Meteo, so the check needs no path flag.
 */
function mapPredictionError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('Open-Meteo')) {
    return toHttpError(err, 502, `Open-Meteo error: ${msg}`);
  }
  if (msg.includes('auth') || msg.includes('WebSocket') || msg.includes('timed out') || msg.includes('connection refused')) {
    return toHttpError(err, 502, `HA connection error: ${msg}`);
  }
  return err instanceof Error ? err : new Error(msg);
}
