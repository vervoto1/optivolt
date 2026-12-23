/* v8 ignore start — vendor wasm import, not a runtime statement */
// @ts-ignore — no .d.ts alongside the vendor build artifact; type is asserted via HighsInstance below
import highsFactory from '../../vendor/highs-build/highs.js';
/* v8 ignore end */
import { mapRowsToDessV2, countFirmRows } from '../../lib/dess-mapper.ts';
import { annotatePvCurtailmentSlots } from '../../lib/pv-curtailment.ts';
import { buildLP, isRebalanceHoldDeferred } from '../../lib/build-lp.ts';
import { evSlotsWithoutFreePlan, followedEvSlots } from '../../lib/ev-follow-plan.ts';
import { solveOptionsFor, extendedSolveOptions, SOLVE_TIME_LIMIT_S, EXTENDED_SOLVE_TIME_LIMIT_S } from '../../lib/solve-options.ts';
import { parseSolution, assertUsableSolution, type HighsSolution } from '../../lib/parse-solution.ts';
import { buildPlanSummary } from '../../lib/plan-summary.ts';
import type { SolverConfig, PlanSummary, PlanRow, TimeSeries, ExportTariffInfo, ExtendedHorizonSummary } from '../../lib/types.ts';
import {
  getSolverInputs, buildPlannerConfig, isMarketSourceConfigured, buildExtendedSolverConfig, persistPriceForecastFit,
  REBALANCE_PENDING_GIVE_UP_MS, REBALANCE_START_TOLERANCE_PERCENT,
  type ExtendedHorizonInfo, type LastEvPlan,
} from './config-builder.ts';
import { resolveEvMode } from './ev-mode.ts';
import { updateSettings, loadSettings } from './settings-store.ts';
// Aliased: computePlan's `updateData` option means "refresh the series first".
import { updateData as updateStoredData } from './data-store.ts';
import { refreshSeriesFromVrmAndPersist } from './vrm-refresh.ts';
import { readVictronSocPercent, setDynamicEssSchedule } from './mqtt-service.ts';
import { getRebalanceNudge, recordCompletedRebalanceHold, type RebalanceNudge } from './rebalance-nudge.ts';
import { HttpError } from '../http-errors.ts';
import { extendedWindowEndMs, getNextQuarterStart, getForecastTimeRange, getSeriesEndMs } from '../../lib/time-series-utils.ts';
import { isAutoForecastUrl } from '../../lib/price-forecast.ts';
import { savePlanSnapshot } from './plan-history-store.ts';
import { reportPlanDelivered, reportPlanFailed } from './plan-status.ts';
import type { PlanStage } from './plan-error-text.ts';
import { updatePvCurtailmentPlan } from './pv-curtailment.ts';
import type { PlanRowWithDess, PlanSnapshot, Data, Settings } from '../types.ts';
import type { ShoreOptimizerSlotMode } from '../../lib/shore-optimizer.ts';

function computeHorizonWarnings(data: Data, nowMs: number, settings: Settings): string[] {
  /* v8 ignore start — line 22 is a statement counter artifact inside a function body */
  // v8 ignore next — trivial one-liner function
  const warnings: string[] = [];
  const expectedEndMs = new Date(getForecastTimeRange(nowMs).endIso).getTime();
  /* v8 ignore next — empty line / statement counter artifact */
  const toleranceMs = 2 * 60 * 60 * 1000;
  /* v8 ignore end */

  const check = (label: string, s: TimeSeries | undefined) => {
    if (!s) return;
    const gapMs = expectedEndMs - getSeriesEndMs(s);
    if (gapMs > toleranceMs) {
      const hours = Math.round(gapMs / (60 * 60 * 1000));
      warnings.push(`${label} ends ${hours}h short of expected horizon — refresh may have failed`);
    }
  };

  check('Load forecast', data.load);
  check('PV forecast', data.pv);
  check('Import prices', data.importPrice);
  check('Export prices', data.exportPrice);
  // Only a configured market source is expected to cover the horizon; a series
  // the price source cannot produce (left from an earlier one) is ignored, as
  // in the config.
  if (isMarketSourceConfigured(settings, data)) check('Market prices', data.marketPrice);
  return warnings;
}

const HORIZON_TOLERANCE_MS = 2 * 60 * 60 * 1000;

/**
 * Multi-day horizon (mode `on`): load and PV series the planner's own
 * predictors produce (`api` sources) are expected to reach the end the
 * extended solve uses (`extendedWindowEndMs` of this plan's firm end), which
 * the STALE DATA check above (the old window) does not look at. VRM and HA
 * series are not extended (the extension is then cut short at their end,
 * reported with the extended-solve warnings). `firmEndMs` is undefined when
 * the mode is not `on`.
 */
function computeExtendedSeriesWarnings(data: Data, settings: Settings, firmEndMs: number | undefined): string[] {
  if (firmEndMs === undefined) return [];
  const expectedEndMs = extendedWindowEndMs(settings, firmEndMs);
  const warnings: string[] = [];
  const check = (label: string, source: string, s: TimeSeries) => {
    if (source !== 'api') return;
    const gapMs = expectedEndMs - getSeriesEndMs(s);
    if (gapMs > HORIZON_TOLERANCE_MS) {
      const hours = Math.round(gapMs / (60 * 60 * 1000));
      warnings.push(`${label} ends ${hours}h short of the multi-day horizon — the extension is cut short there`);
    }
  };
  check('Load forecast', settings.dataSources.load, data.load);
  check('PV forecast', settings.dataSources.pv, data.pv);
  return warnings;
}

/**
 * Multi-day horizon (`collect`/`on`) with `forecastUrl` `auto`: the stored
 * forecast came from the public server because the local EpexPredictor
 * add-on could not be used (the reason was stored with the forecast).
 */
function computeForecastSourceWarnings(data: Data, settings: Settings): string[] {
  const cfg = settings.extendedHorizon;
  if (!cfg || cfg.mode === 'off' || !isAutoForecastUrl(cfg.forecastUrl)) return [];
  const pf = data.priceForecast;
  if (pf?.source !== 'public') return [];
  return [`Local EpexPredictor add-on not used (${pf.sourceReason ?? 'reason unknown'}): forecast from the public server`];
}

/** Where the stored forecast came from, for summary.extendedHorizon (absent when not recorded). */
function forecastSourceOf(data: Data): Pick<ExtendedHorizonSummary, 'forecastSource'> {
  const pf = data.priceForecast;
  return pf?.source && pf.url ? { forecastSource: { source: pf.source, url: pf.url } } : {};
}

/**
 * Warnings about the export tariff the config builder resolved: market-rule
 * slots that fell back to 0 for lack of a market price, and an `auto` switch
 * coming up (or past) with no market source configured.
 */
function computeExportTariffWarnings(info: ExportTariffInfo | undefined): string[] {
  if (!info) return [];
  const warnings: string[] = [];
  if (info.fallbackSlots > 0) {
    warnings.push(`Market price missing for ${info.fallbackSlots} slots after net metering ends — export valued at 0 for those slots`);
  }
  if (info.missingMarketSource) {
    warnings.push(`Net metering ends at ${info.effectiveFrom} but no market-price source is configured — export still valued at the import price`);
  }
  return warnings;
}

// How many slots we push into Dynamic ESS.
// Venus OS supports 48 schedule slots (indices 0–47).
// Filling all 48 ensures no gaps when slots expire between writes.
const DESS_SLOTS = 48;

// Lazy, shared HiGHS instance
type HighsInstance = Awaited<ReturnType<typeof highsFactory>>;
let highsPromise: Promise<HighsInstance> | undefined;

async function getHighsInstance(): Promise<HighsInstance> {
  if (!highsPromise) {
    highsPromise = highsFactory({}).catch((error: unknown) => {
      /* v8 ignore start */
      highsPromise = undefined;
      throw error;
      /* v8 ignore stop */
    });
  }
  return highsPromise;
}

export interface RebalanceWindow {
  startIdx: number;
  endIdx: number;
}

export interface ComputePlanResult {
  /** The config the plan's rows were solved from (the extended config on a multi-day plan). */
  cfg: SolverConfig;
  data: Data;
  timing: { startMs: number; stepMin: number };
  result: HighsSolution;
  rows: PlanRowWithDess[];
  summary: PlanSummary;
  rebalanceWindow?: RebalanceWindow;
  rebalanceNudge: RebalanceNudge;
  /** Wall-clock time the plan was computed — the actuator's plan-freshness check. */
  computedAtMs: number;
  /** The EV "ready by" deadline the plan was made for (null: none set). The web page draws this one. */
  evDeadlineMs: number | null;
  /** Set while the plan first finishes the charge for this deadline, which has already passed. */
  evOverdueDeadlineMs?: number;
  /** The settings the plan was made for: the next plan follows this one only while they are the same. */
  settings: Settings;
  /** When both the car's level and its plug were last really read. */
  evReadAtMs?: number;
}

/**
 * Find which contiguous slot range the MILP solver selected for rebalancing.
 * Scans solution columns for the `start_balance_k` binary that equals 1.
 */
function extractRebalanceWindow(
  columns: Record<string, { Primal?: number }>,
  remainingSlots: number,
): RebalanceWindow | undefined {
  if (remainingSlots <= 0) return undefined;
  for (const [name, col] of Object.entries(columns)) {
    if (name.startsWith('start_balance_') && Math.round(col.Primal ?? 0) === 1) {
      const m = /_(\d+)$/.exec(name);
      if (!m) continue;
      const k = Number(m[1]);
      return { startIdx: k, endIdx: k + remainingSlots - 1 };
    }
  }
  return undefined;
}

function roundPower(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function valueAtTimestampPrecomputed(series: TimeSeries, timestampMs: number, startMs: number, stepMs: number): number | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(stepMs) || stepMs <= 0) return null;
  const index = Math.floor((timestampMs - startMs) / stepMs);
  if (index < 0 || index >= series.values.length) return null;
  const value = Number(series.values[index]);
  return Number.isFinite(value) ? roundPower(value) : null;
}

function attachOriginalPredictionValues(rows: PlanRow[], data: Data): PlanRow[] {
  const loadStartMs = new Date(data.load.start).getTime();
  const loadStepMs = (data.load.step ?? 15) * 60_000;
  const pvStartMs = new Date(data.pv.start).getTime();
  const pvStepMs = (data.pv.step ?? 15) * 60_000;

  return rows.map(row => {
    const originalLoad = valueAtTimestampPrecomputed(data.load, row.timestampMs, loadStartMs, loadStepMs);
    const originalPv = valueAtTimestampPrecomputed(data.pv, row.timestampMs, pvStartMs, pvStepMs);
    const hasLoad = originalLoad != null && Math.abs(originalLoad - row.load) > 0.001;
    const hasPv = originalPv != null && Math.abs(originalPv - row.pv) > 0.001;
    if (!hasLoad && !hasPv) return row;
    return {
      ...row,
      ...(hasLoad ? { originalLoad } : {}),
      ...(hasPv ? { originalPv } : {}),
    };
  });
}

// Cache of the last computed plan, used by /ev/* endpoints
let lastPlan: ComputePlanResult | undefined;

export function getLastPlan(): ComputePlanResult | undefined {
  // v8 ignore next — defensive return when no plan was computed yet
  return lastPlan;
}

/**
 * Advisory EV preview: what the EV charge schedule WOULD look like if the car
 * were plugged in right now (seeded from the live SoC), computed only when the
 * real plan excludes the EV because the car is disconnected. Purely for display
 * — it is never written to Victron and never drives actuation. `rows` is the
 * solved EV schedule; when there is no valid charge window it falls back to a
 * flat live-SoC track so the chart still shows the actual battery percentage.
 */
export interface EvPreviewSummary {
  evChargeTotal_kWh: number;
  evChargeFromGrid_kWh: number;
  evChargeFromPv_kWh: number;
  evChargeFromBattery_kWh: number;
}

export interface EvPreview {
  rows: PlanRow[];
  timing: { startMs: number; stepMin: number };
  liveSoc_percent: number;
  hasSchedule: boolean;
  summary: EvPreviewSummary;
  computedAtMs: number;
}

/** Sum per-slot EV power columns (W) into kWh totals for a preview row set. */
function summarizeEvPreview(rows: PlanRow[], stepMin: number): EvPreviewSummary {
  const stepH = stepMin / 60;
  let ev = 0, grid = 0, pv = 0, bat = 0;
  for (const r of rows) {
    ev += r.ev_charge ?? 0;
    grid += r.g2ev ?? 0;
    pv += r.pv2ev ?? 0;
    bat += r.b2ev ?? 0;
  }
  return {
    evChargeTotal_kWh: ev * stepH / 1000,
    evChargeFromGrid_kWh: grid * stepH / 1000,
    evChargeFromPv_kWh: pv * stepH / 1000,
    evChargeFromBattery_kWh: bat * stepH / 1000,
  };
}

let lastEvPreview: EvPreview | null = null;

export function getLastEvPreview(): EvPreview | null {
  return lastEvPreview;
}

export function getCurrentSlotMode(nowMs = Date.now()): ShoreOptimizerSlotMode {
  const plan = lastPlan;
  if (!plan) return 'unknown';

  const stepMs = Math.max(1, plan.cfg.stepSize_m) * 60_000;
  const row = plan.rows.find(r => nowMs >= r.timestampMs && nowMs < r.timestampMs + stepMs);
  // A forecast-priced row (multi-day horizon) is never acted on.
  if (!row || row.priceForecast) return 'unknown';

  if (row.g2b > 0) return 'grid_charge';
  if (row.b2l + row.b2g + (row.b2ev ?? 0) > 0) return 'discharge';
  return 'idle';
}

/**
 * Live battery SoC for a soc=mqtt plan, handed to getSolverInputs so the
 * config is built once from it. Throws a 503 rather than planning from a
 * stale SoC.
 */
async function readMqttSocForPlan(settings: Settings): Promise<number> {
  const batteryInstance = settings.shoreOptimizer?.batteryInstance;
  let socPercent: number | null;
  try {
    const options: { timeoutMs: number; batteryInstance?: number } = { timeoutMs: 5000 };
    if (batteryInstance !== undefined) options.batteryInstance = batteryInstance;
    socPercent = await readVictronSocPercent(options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new HttpError(503, 'Failed to read battery SoC from Victron MQTT', {
      cause: err,
      details: { message },
    });
  }

  if (socPercent === null) {
    throw new HttpError(503, 'Victron MQTT returned no battery SoC');
  }

  console.log(`[calculate] MQTT SoC refreshed: ${socPercent}%`);
  return socPercent;
}

/**
 * Post-solve: a completed hold cycle switches rebalancing off and clears its
 * start marker. Deliberately not pre-solve — a failed solve (or a failure
 * mapping its result) must never mutate user settings. Both writes are locked
 * patches of the current files, never the snapshots loaded for this plan.
 *
 * A cycle that ran its hold to completion also records the hold's end as
 * `lastFullSocAt` (in the same data patch): a pack whose system SoC tops out
 * at 99 % never reads 100 %, so the 10-day rebalance nudge would otherwise
 * never reset after a successful cycle. The give-up path (a hold that never
 * started) leaves it alone.
 */
async function finishCompletedRebalanceCycle(
  settings: Settings,
  cfg: SolverConfig,
  data: Data,
): Promise<{ settings: Settings; data: Data }> {
  const holdStartMs = data.rebalanceState?.startMs;
  let completedAtMs: number | null = null;
  if (holdStartMs == null) {
    // remainingSlots is 0 without a started hold only when config-builder gave
    // up on a hold that never started (REBALANCE_PENDING_GIVE_UP_MS).
    const pendingSinceMs = data.rebalanceState?.pendingSinceMs;
    const since = pendingSinceMs != null ? ` (pending since ${new Date(pendingSinceMs).toISOString()})` : '';
    console.warn(
      `[calculate] rebalance hold did not start within ${REBALANCE_PENDING_GIVE_UP_MS / 86_400_000} days of being enabled${since}; `
      + 'switching rebalancing off so the battery is no longer held for it and export is not blocked indefinitely',
    );
  } else {
    console.log('[calculate] rebalance hold cycle complete; switching rebalancing off');
    // The hold ended once its slots had elapsed on the wall clock (never later than now).
    const holdEndMs = holdStartMs + (cfg.rebalanceHoldSlots ?? 0) * cfg.stepSize_m * 60_000;
    completedAtMs = Math.min(holdEndMs, Date.now());
  }
  const rebalanceState = { startMs: null };
  const finish = (d: Data): Data => {
    const next = { ...d, rebalanceState };
    return completedAtMs == null ? next : recordCompletedRebalanceHold(next, completedAtMs);
  };
  await Promise.all([
    updateSettings(s => ({ ...s, rebalanceEnabled: false })),
    updateStoredData(finish),
  ]);
  return { settings: { ...settings, rebalanceEnabled: false }, data: finish(data) };
}

/** How the solve treated a started hold's slot-0 pin. */
interface PinnedHoldSolve {
  /** The config actually solved (its `rebalanceMaxStartSlot` is the cap that applied). */
  cfg: SolverConfig;
  result: HighsSolution;
  /**
   * Set only when a pinned hold could not be held from slot 0: the latest
   * start slot the window was then allowed (T - D when the pin was released).
   */
  relaxedMaxStartSlot?: number;
}

// Bounds on the pin-relaxation search below. Each probe is a full solve that
// runs synchronously on the event loop, so the search stops after this many
// probes or this much wall-clock time, keeping the best cap found so far
// (or, when none is feasible yet, releasing the pin). Each probe's own solver
// time limit is cut to what is left of the budget (never below
// PIN_RELAX_MIN_PROBE_LIMIT_S), so one probe cannot overrun it by a full
// SOLVE_TIME_LIMIT_S.
const PIN_RELAX_MAX_PROBES = 8;
const PIN_RELAX_BUDGET_MS = 20_000;
const PIN_RELAX_MIN_PROBE_LIMIT_S = 1;

/**
 * A lower bound on the latest start slot a sagged hold needs: the window
 * starting at slot k needs SoC at the LP's hold level (the target, or the
 * lower `rebalanceHoldSoc_percent` within the start tolerance) by the end of
 * slot k, and no slot can store more than maxChargePower_W x charge
 * efficiency (taper, idle drain and import limits only lower that). Never
 * below `pin + 1` (the pin itself was just found infeasible).
 */
function pinnedHoldStartLowerBound(cfg: SolverConfig, pin: number): number {
  const target_percent = Math.min(cfg.rebalanceTargetSoc_percent ?? cfg.maxSoc_percent, cfg.maxSoc_percent);
  const hold_percent = Math.min(cfg.rebalanceHoldSoc_percent ?? target_percent, target_percent);
  const deficit_Wh = (hold_percent - cfg.initialSoc_percent) / 100 * cfg.batteryCapacity_Wh;
  const perSlotStored_Wh = cfg.maxChargePower_W * (cfg.chargeEfficiency_percent / 100) * (cfg.stepSize_m / 60);
  const slotsNeeded = perSlotStored_Wh > 0 ? Math.ceil(deficit_Wh / perSlotStored_Wh) : Infinity;
  return Math.max(pin + 1, Number.isFinite(slotsNeeded) ? slotsNeeded - 1 : pin + 1);
}

function hasUsableSolution(result: HighsSolution, T: number): boolean {
  try {
    assertUsableSolution(result, T);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build and solve the LP for `solveCfg`. A throwing WASM solve may leave the
 * heap corrupted, so it drops the cached instance and the next solve gets a
 * fresh one.
 *
 * A started rebalance hold is pinned to slot 0 (`rebalanceMaxStartSlot = 0`).
 * When the battery has sagged too far below the target to be back there by
 * the end of slot 0 the pin is infeasible. Releasing it outright would let the
 * solver export now and hold much later while the wall-clock countdown keeps
 * running, so the pin is relaxed only as far as needed: the smallest start cap
 * k at which the hold is feasible (feasibility only grows with k), found by a
 * galloping search from a physical lower bound plus bisection, both bounded
 * (PIN_RELAX_*). When the gallop reaches T - D (a cap that equals no cap) it
 * solves the window free to move and still bisects below it, so a feasible
 * cap under T - D is not skipped. Only a probe Status of "Optimal" counts as
 * feasible: a time-limited incumbent would make computePlan show the plan
 * without caching or writing it, so it never replaces an Optimal answer.
 *
 * The window is freed entirely (the pre-pin behaviour) rather than failing the
 * plan and leaving a stale schedule on the GX when no cap below T - D is
 * found, the budget runs out before any feasible cap, or a pinned or gallop
 * solve ends with a status other than Optimal or Infeasible (e.g. a time
 * limit, even with an incumbent). When the hold covers the whole horizon
 * (T - D = 0) an infeasible pin is returned as is: the free LP is the same LP.
 *
 * `startHint` is the main plan's relaxed cap, passed by the EV preview: the
 * pin already failed there and the preview only adds EV charging, so the
 * pinned solve is skipped and the search starts at the hint. `quiet`
 * suppresses the warnings (the preview would repeat the main plan's).
 */
function solveWithPinnedHoldFallback(
  highs: HighsInstance,
  solveCfg: SolverConfig,
  { startHint, quiet = false }: { startHint?: number; quiet?: boolean } = {},
): PinnedHoldSolve {
  const solveOnce = (c: SolverConfig, timeLimit_s?: number): HighsSolution => {
    const options = solveOptionsFor(c);
    if (timeLimit_s !== undefined) options.time_limit = Math.min(options.time_limit, timeLimit_s);
    try {
      return highs.solve(buildLP(c), options);
    } catch (err) {
      /* v8 ignore start */
      highsPromise = undefined; // force re-initialisation on next call
      throw err;
      /* v8 ignore stop */
    }
  };
  const pin = solveCfg.rebalanceMaxStartSlot;
  if (pin == null) return { cfg: solveCfg, result: solveOnce(solveCfg) };

  const T = solveCfg.load_W.length;
  const D = Math.min(T, Math.max(0, Math.trunc(solveCfg.rebalanceRemainingSlots ?? 0)));
  const maxStart = T - D; // the cap that equals no cap at all
  const { rebalanceMaxStartSlot: _pinnedStartSlot, ...unpinnedCfg } = solveCfg;
  const warn = (message: string) => {
    if (!quiet) console.warn(`[calculate] rebalance hold cannot be held from slot ${pin} (${message}`);
  };
  const release = (reason: string, timeLimit_s?: number): PinnedHoldSolve => {
    warn(`${reason}); re-solving with the hold window free to move`);
    return { cfg: unpinnedCfg, result: solveOnce(unpinnedCfg, timeLimit_s), relaxedMaxStartSlot: maxStart };
  };

  if (startHint === undefined) {
    const result = solveOnce(solveCfg);
    if (result.Status === 'Optimal' && hasUsableSolution(result, T)) return { cfg: solveCfg, result };
    // Neither Optimal nor Infeasible (e.g. a time-limited incumbent): free the
    // window. That pinned solve may already have used the full time limit, so
    // the fallback free solve gets half of it.
    if (result.Status !== 'Infeasible') {
      return release(`solver status "${result.Status}"`, solveOptionsFor(unpinnedCfg).time_limit / 2);
    }
    if (maxStart <= pin) {
      // The hold covers the whole horizon, so there is no later start to relax
      // to: the free LP is this same LP. Let the plan fail on it as it is.
      warn('infeasible; the hold covers the whole horizon, so there is no later start to relax to)');
      return { cfg: solveCfg, result };
    }
  }

  const isOptimal = (r: HighsSolution) => r.Status === 'Optimal' && hasUsableSolution(r, T);
  const capped = (k: number): SolverConfig => ({ ...solveCfg, rebalanceMaxStartSlot: k });
  const deadlineMs = performance.now() + PIN_RELAX_BUDGET_MS;
  const remainingBudget_s = () => (deadlineMs - performance.now()) / 1000;
  let probes = 0;
  const canProbe = () => probes < PIN_RELAX_MAX_PROBES && remainingBudget_s() > 0;
  const probe = (k: number): HighsSolution => {
    probes++;
    return solveOnce(capped(k), Math.max(PIN_RELAX_MIN_PROBE_LIMIT_S, remainingBudget_s()));
  };

  // Gallop: lo is the largest cap known infeasible, hi the smallest known feasible.
  // Caps below the physical lower bound are infeasible without a solve. Caps
  // below a hint are treated as infeasible too: the EV preview's hint is the
  // main plan's smallest feasible cap, and the preview only adds EV charging,
  // so it is no easier (and is display-only).
  const k0 = Math.max(pinnedHoldStartLowerBound(solveCfg, pin), startHint ?? 0);
  let lo = k0 - 1;
  let hi: number | undefined;
  let best: HighsSolution | undefined;
  let step = 1;
  let k = k0;
  while (hi === undefined) {
    if (k >= maxStart) {
      // A cap of T - D is no cap: this is the release solve (full time limit,
      // not a probe). Keep it as the fallback and bisect below it.
      const r = solveOnce(unpinnedCfg);
      if (!isOptimal(r)) {
        warn(`infeasible; free window solved with status "${r.Status}"); hold window free to move`);
        return { cfg: unpinnedCfg, result: r, relaxedMaxStartSlot: maxStart };
      }
      hi = maxStart;
      best = r;
      break;
    }
    if (!canProbe()) return release('infeasible; relaxation search budget exhausted');
    const r = probe(k);
    if (isOptimal(r)) {
      hi = k;
      best = r;
    } else if (r.Status === 'Infeasible') {
      lo = k;
      k = Math.min(maxStart, k + step);
      step *= 2;
    } else {
      return release(`infeasible; relaxed probe ended with solver status "${r.Status}"`);
    }
  }
  // Bisect (lo, hi] down to the smallest feasible cap while the budget lasts.
  let stoppedBy: string | undefined;
  while (hi - lo > 1) {
    if (!canProbe()) {
      stoppedBy = 'budget/time limit';
      break;
    }
    const mid = Math.floor((lo + hi) / 2);
    const r = probe(mid);
    if (isOptimal(r)) {
      hi = mid;
      best = r;
    } else if (r.Status === 'Infeasible') {
      lo = mid;
    } else {
      stoppedBy = `solver status "${r.Status}"`;
      break; // keep the Optimal cap already found
    }
  }
  if (hi >= maxStart) {
    const outcome = stoppedBy
      ? `search stopped (${stoppedBy}) before finding a start cap below slot ${maxStart}`
      : `no start cap below slot ${maxStart} found`;
    warn(`infeasible; ${outcome}, ${probes} relaxed solves); hold window free to move`);
    return { cfg: unpinnedCfg, result: best!, relaxedMaxStartSlot: maxStart };
  }
  warn(`infeasible); hold window allowed to start up to slot ${hi} (${probes} relaxed solves)`);
  return { cfg: capped(hi), result: best!, relaxedMaxStartSlot: hi };
}

// Defined next to the config that lowers the LP's hold level by the same
// tolerance; re-exported here for the planner's callers.
export { REBALANCE_START_TOLERANCE_PERCENT };

/**
 * Post-solve rebalance bookkeeping, run only for an Optimal plan (an early-stop
 * incumbent is display-only and must not start the countdown).
 *
 * - With rebalancing on and no hold started yet: stamp the hold start once the
 *   live SoC is within REBALANCE_START_TOLERANCE_PERCENT of the target and this
 *   plan holds from slot 0. Within that tolerance config-builder caps the
 *   window start at slot 0 and lowers the LP's hold level to target −
 *   tolerance, so the plan holds from slot 0 unless even that is infeasible.
 *   A plan whose window starts later (the cap relaxed by the search in
 *   solveWithPinnedHoldFallback) is not a hold yet; stamping it would start
 *   the wall-clock countdown while the written schedule is not holding.
 *   Otherwise record when the hold first became pending (`pendingSinceMs`), so
 *   config-builder can give up on a hold that never starts.
 * - With rebalancing off: drop a leftover `pendingSinceMs`, so re-enabling
 *   later starts a fresh give-up period. Nothing is written when there is none.
 */
async function recordRebalanceProgress(
  settings: Settings,
  cfg: SolverConfig,
  data: Data,
  startMs: number,
  rebalanceWindow: RebalanceWindow | undefined,
): Promise<Data> {
  const state = data.rebalanceState;
  if (!settings.rebalanceEnabled) {
    if (state?.pendingSinceMs == null) return data;
    const rebalanceState = { startMs: state.startMs ?? null };
    await updateStoredData(d => ({ ...d, rebalanceState }));
    return { ...data, rebalanceState };
  }
  if (state?.startMs != null) return data;
  const target_percent = Math.min(cfg.rebalanceTargetSoc_percent ?? cfg.maxSoc_percent, cfg.maxSoc_percent);
  if (data.soc.value >= target_percent - REBALANCE_START_TOLERANCE_PERCENT && rebalanceWindow?.startIdx === 0) {
    const rebalanceState = { startMs };
    await updateStoredData(d => ({ ...d, rebalanceState }));
    return { ...data, rebalanceState };
  }
  if (state?.pendingSinceMs != null) return data;
  const rebalanceState = { startMs: null, pendingSinceMs: startMs };
  await updateStoredData(d => ({ ...d, rebalanceState }));
  return { ...data, rebalanceState };
}

/**
 * What staying with the last plan's quarters for the car may cost (cents, for the
 * whole plan). Each of the two solves may stop a little from the best plan (see
 * solve-options.ts), so with quarters that cost the same they still differ by up
 * to some 2.5 cents, either way. Above this limit moving saves real money.
 */
const EV_FOLLOW_MAX_COST_CENTS = 3;

/**
 * What one extra solve, with the car's quarters fixed, may take at most (seconds).
 * It takes well under two: which quarters the car charges in is the hard part.
 */
const EXTRA_SOLVE_TIME_LIMIT_S = 5;

/**
 * Solve `cfg` with the car in `evFixedSlots` and return the solution when it is
 * Optimal. The solves of a plan run without a pause, so this one gets only what is
 * left of the time the plan's normal solves may take together: `isMultiDay` says
 * whether the multi-day one was among them, `solvesStartedAt` when the first began.
 * Null, also without any time left: the plan made before it stays.
 */
function solveWithFixedEvSlots(
  highs: HighsInstance, cfg: SolverConfig, evFixedSlots: number[], options: Record<string, number>, isMultiDay: boolean, solvesStartedAt: number,
): HighsSolution | null {
  const t0 = performance.now();
  const left_s = SOLVE_TIME_LIMIT_S + (isMultiDay ? EXTENDED_SOLVE_TIME_LIMIT_S : 0) - (t0 - solvesStartedAt) / 1000;
  if (left_s <= 0) return null;
  try {
    const result = highs.solve(
      buildLP({ ...cfg, ev: { ...cfg.ev!, evFixedSlots } }),
      { ...options, time_limit: Math.min(EXTRA_SOLVE_TIME_LIMIT_S, left_s) },
    );
    console.log('[calculate] solve with the last quarters for the car', { status: result.Status, solveMs: Math.round(performance.now() - t0) });
    return result.Status === 'Optimal' ? result : null;
  } catch (err) {
    highsPromise = undefined; // same recovery as solveWithPinnedHoldFallback
    console.error('[calculate] solve with the last quarters for the car threw:', (err as Error).message);
    return null;
  }
}

/**
 * Solve the plan once more with the car in the quarters the last plan chose, and
 * return that solution when it costs hardly more than `plan`. The home battery is
 * planned around those quarters like in any other plan. A target or floor that
 * would be missed costs far more than the limit, so then `plan` stays, as it does
 * when this solve is not Optimal.
 */
function solveFollowingLastPlan(
  highs: HighsInstance, last: LastEvPlan, plan: ExtendedPlan, options: Record<string, number>, isMultiDay: boolean, solvesStartedAt: number,
): HighsSolution | null {
  const evFixedSlots = followedEvSlots(last, plan.rows, plan.cfg);
  const result = evFixedSlots && solveWithFixedEvSlots(highs, plan.cfg, evFixedSlots, options, isMultiDay, solvesStartedAt);
  if (!result) return null;
  const extraCost_cents = result.ObjectiveValue! - plan.result.ObjectiveValue!;
  const isFollowed = extraCost_cents <= EV_FOLLOW_MAX_COST_CENTS;
  console.log(`[calculate] the car ${isFollowed ? 'stays with' : 'leaves'} the quarters of the last plan`, { extraCost_cents: roundPower(extraCost_cents) });
  return isFollowed ? result : null;
}

/** How far a solution stays below the car's target (Wh). */
const evShortfall_Wh = (result: HighsSolution): number => result.Columns?.['ev_target_shortfall']?.Primal ?? 0;

/** The extended plan that replaces the firm-only one. */
interface ExtendedPlan {
  cfg: SolverConfig;
  result: HighsSolution;
  rows: PlanRow[];
  rebalanceWindow?: RebalanceWindow;
}

interface ExtendedHorizonOutcome {
  /** Set only when the extended solve was Optimal: the plan to use. */
  plan?: ExtendedPlan;
  /** Whether the extended solve was made at all (not for a skip). */
  isSolved: boolean;
  /** Set when `plan` was made with the car's quarters fixed: there is nothing to compare it with. */
  isEvFixed?: boolean;
  summary: ExtendedHorizonSummary;
  /** Warnings for the UI (logged with an [extended-horizon] prefix). */
  warnings: string[];
}

interface ExtendedHorizonInput {
  /** The firm-only config exactly as solved (after any pin relaxation). */
  firmCfg: SolverConfig;
  firmResult: HighsSolution;
  firmRows: PlanRow[];
  firmRebalanceWindow: RebalanceWindow | undefined;
  settings: Settings;
  data: Data;
  timing: { startMs: number; stepMin: number };
  /** The last plan, when this one may follow its quarters for the car. */
  followedPlan: LastEvPlan | undefined;
  /** When the first solve of this plan began (performance.now()). */
  solvesStartedAt: number;
}

/**
 * Warning for an extension that ends before the planning window: the
 * forecast (or its pricing) or an uncontrollable evLoad ran out, or a load/PV
 * source the planner does not extend (VRM, HA) ends there. An `api` load/PV
 * series that ends early is reported by computeExtendedSeriesWarnings instead.
 */
function extensionCutShortWarning(info: ExtendedHorizonInfo, settings: Settings): string | null {
  const reason = info.endReason;
  if (reason === 'window') return null;
  if ((reason === 'load' || reason === 'pv') && settings.dataSources[reason] === 'api') return null;
  if (reason === 'fitYear') {
    return `Multi-day horizon cut short at ${info.end}: the import fit is on this year's published prices and does not price next year's slots (taxes change on 1 January)`;
  }
  const what = {
    load: `the ${settings.dataSources.load.toUpperCase()} load forecast`,
    pv: `the ${settings.dataSources.pv.toUpperCase()} PV forecast`,
    evLoad: 'the EV load series',
    forecast: 'the price forecast',
  }[reason];
  return `Multi-day horizon cut short at ${info.end}: ${what} does not reach further`;
}

/**
 * `firmObjective` for the summary: the firm-only solve's objective, when it
 * reported a finite one. With an extended plan, `result.ObjectiveValue` (and
 * `/calculate`'s `objectiveValue`) is the extended solve's objective, which
 * includes the forecast slots and the carry-over dead-band.
 */
function firmObjectiveOf(firmResult: HighsSolution): { firmObjective?: number } {
  const value = firmResult.ObjectiveValue;
  return typeof value === 'number' && Number.isFinite(value) ? { firmObjective: value } : {};
}

/**
 * Multi-day horizon, `extendedHorizon.mode` `on`: extend the Optimal
 * firm-only plan with forecast-priced slots and solve that once (fixed
 * rebalance start, extendedSolveOptions). The firm-only plan stays the plan
 * unless this solve is Optimal; every other outcome (a skip, a non-Optimal or
 * failed solve) returns a warning and the firm-only status.
 *
 * Choosing the car's quarters can take this solve to its time limit, for example
 * with a grid connection smaller than the car's power. When there is a last plan to
 * follow, it is then solved once more with the car in that plan's quarters, or in those
 * of the firm-only plan when they are really cheaper. The result is used unless the car
 * would miss more of its target than in the firm-only plan.
 */
function solveExtendedHorizon(highs: HighsInstance, input: ExtendedHorizonInput): ExtendedHorizonOutcome {
  const { firmCfg, firmResult, firmRows, firmRebalanceWindow, settings, data, timing, followedPlan, solvesStartedAt } = input;
  const firmSlots = firmCfg.load_W.length;
  const stepMs = firmCfg.stepSize_m * 60_000;
  const firmEndMs = timing.startMs + firmSlots * stepMs;
  const firmObjective = firmObjectiveOf(firmResult);
  const firmOnly = (reason: string, fit?: ExtendedHorizonSummary['fit']): ExtendedHorizonOutcome => ({
    isSolved: fit !== undefined,
    summary: { mode: 'on', firmEndMs, endMs: firmEndMs, extendedSlots: 0, ...firmObjective, ...(fit ? { fit } : {}), status: 'firmOnly', reason },
    warnings: [`Multi-day horizon not used: ${reason} — planning with published prices only`],
  });

  const built = buildExtendedSolverConfig({
    firmCfg,
    settings,
    data,
    nowMs: timing.startMs,
    firmResult: {
      objective: firmResult.ObjectiveValue,
      socAtFirmEnd_Wh: firmRows[firmSlots - 1].soc,
      ...(firmRebalanceWindow ? { rebalanceStartSlot: firmRebalanceWindow.startIdx } : {}),
    },
  });
  if ('skipped' in built) return firmOnly(built.message);

  const { cfg, info } = built;
  // The fresh accepted fit becomes the stored fallback (never throws).
  if (info.newFit) void persistPriceForecastFit(info.newFit, info.region);
  const fit = { a: info.fit.a, b: info.fit.b, source: info.fit.source };
  const rebalanceDeferred = isRebalanceHoldDeferred(cfg);

  const t0 = performance.now();
  const options = extendedSolveOptions({ firmObjective: firmResult.ObjectiveValue ?? NaN });
  let result: HighsSolution;
  try {
    result = highs.solve(buildLP(cfg), options);
  } catch (err) {
    // A throwing WASM solve: same recovery as solveWithPinnedHoldFallback
    // (drop the instance so the next lookup builds a fresh one).
    highsPromise = undefined;
    console.error('[extended-horizon] extended solve threw:', (err as Error).message);
    return firmOnly('the extended solve failed', fit);
  }
  console.log('[extended-horizon] solve', {
    status: result.Status,
    firmSlots,
    extendedSlots: info.extendedSlots,
    end: info.end,
    endReason: info.endReason,
    fit: { a: fit.a, b: fit.b, source: fit.source },
    rebalanceDeferred,
    solveMs: Math.round(performance.now() - t0),
  });
  const isEvFixed = result.Status !== 'Optimal';
  if (isEvFixed) {
    const followed = followedPlan && cfg.ev
      && solveWithFixedEvSlots(highs, cfg, evSlotsWithoutFreePlan(followedPlan, firmRows, cfg, EV_FOLLOW_MAX_COST_CENTS), options, true, solvesStartedAt);
    if (!followed || evShortfall_Wh(followed) > evShortfall_Wh(firmResult) + 1) {
      return firmOnly(`the extended solve ended with status "${result.Status}"`, fit);
    }
    result = followed;
  }
  if (rebalanceDeferred) {
    console.log('[extended-horizon] the rebalance hold does not fit in the published-price part; it stays pending');
  }

  const rows = attachOriginalPredictionValues(parseSolution(result, cfg, timing), data);
  const rebalanceWindow = extractRebalanceWindow(result.Columns ?? {}, cfg.rebalanceRemainingSlots ?? 0);
  const cutShort = extensionCutShortWarning(info, settings);
  return {
    plan: { cfg, result, rows, ...(rebalanceWindow ? { rebalanceWindow } : {}) },
    isSolved: true,
    isEvFixed,
    summary: {
      mode: 'on',
      firmEndMs,
      endMs: firmEndMs + info.extendedSlots * stepMs,
      extendedSlots: info.extendedSlots,
      ...firmObjective,
      fit,
      status: 'extended',
    },
    warnings: cutShort ? [cutShort] : [],
  };
}

export async function computePlan({ updateData = false } = {}): Promise<ComputePlanResult> {
  if (updateData) {
    try {
      await refreshSeriesFromVrmAndPersist();
    } catch (vrmError) {
      console.error(
        'Failed to refresh VRM data before calculation:',
        vrmError instanceof Error ? vrmError.message : String(vrmError),
      );
    }
  }

  // The config is built exactly once, inside getSolverInputs, from the live
  // SoC (soc=mqtt), the prediction adjustments and the adaptive-learning
  // calibration. Rebuilding it here used to drop the last two on every
  // soc=mqtt plan.
  const solverInputs = await getSolverInputs({ readLiveSoc: readMqttSocForPlan, lastPlan });
  const { timing, evState, evDeadlineMs, evOverdueDeadlineMs, followedPlan, evReadAtMs } = solverInputs;
  let { cfg, data, settings } = solverInputs;

  // A just-completed hold cycle solves like any rebalance-free plan
  // (remainingSlots = 0 builds no rebalance variables or constraints); the
  // actual switch-off happens in post-solve bookkeeping.
  const rebalanceCycleComplete = settings.rebalanceEnabled && (cfg.rebalanceRemainingSlots ?? Infinity) === 0;

  const highs = await getHighsInstance();
  const t0 = performance.now();
  let result: HighsSolution;
  let relaxedMaxStartSlot: number | undefined;
  const pinnedStartSlot = cfg.rebalanceMaxStartSlot;
  ({ cfg, result, relaxedMaxStartSlot } = solveWithPinnedHoldFallback(highs, cfg));
  if (data.rebalanceState?.startMs != null && pinnedStartSlot != null && cfg.rebalanceMaxStartSlot == null) {
    // The pinned solve fell back to the free solve (e.g. it ended without an
    // Optimal result): this plan no longer keeps the running hold at slot 0.
    console.warn(
      '[calculate] the started rebalance hold lost its slot-0 pin (fallback to the free solve, see the warning above): '
      + 'the running hold window may move later in the horizon while its countdown keeps running',
    );
  }
  const solveMs = performance.now() - t0;
  const evCfg = cfg.ev;
  const evInfo = evCfg ? {
    depSlot: evCfg.evDepartureSlot,
    deficitWh: Math.round((evCfg.evTargetSoc_percent - evCfg.evInitialSoc_percent) / 100 * evCfg.evBatteryCapacity_Wh),
    minW: evCfg.evMinChargePower_W,
    maxW: evCfg.evMaxChargePower_W,
  } : null;
  console.log('[calculate] solve', {
    status: result.Status,
    slots: cfg.load_W.length,
    ev: evInfo,
    rebalance: (cfg.rebalanceRemainingSlots ?? 0) > 0,
    solveMs: Math.round(solveMs),
  });

  const firmRows = attachOriginalPredictionValues(parseSolution(result, cfg, timing), data);

  // The hold window the solver chose; the mapper turns its slots into a DESS
  // hold (proBattery, grid charging allowed, target = rebalance target).
  const firmRebalanceWindow = extractRebalanceWindow(
    result.Columns ?? {},
    cfg.rebalanceRemainingSlots ?? 0,
  );

  // Multi-day horizon: the Optimal firm-only plan above is the fallback and
  // the reference; the extended plan replaces it only when its solve is
  // Optimal. With the mode off or collect nothing below changes.
  let rows = firmRows;
  let rebalanceWindow = firmRebalanceWindow;
  let extended: ExtendedHorizonOutcome | undefined;
  const firmCfg = cfg;
  if (settings.extendedHorizon?.mode === 'on') {
    if (result.Status === 'Optimal') {
      extended = solveExtendedHorizon(highs, { firmCfg: cfg, firmResult: result, firmRows, firmRebalanceWindow, settings, data, timing, followedPlan, solvesStartedAt: t0 });
      if (extended.plan) {
        ({ cfg, result, rows, rebalanceWindow } = extended.plan);
      }
    } else {
      const firmEndMs = timing.startMs + cfg.load_W.length * cfg.stepSize_m * 60_000;
      extended = {
        isSolved: false,
        summary: { mode: 'on', firmEndMs, endMs: firmEndMs, extendedSlots: 0, ...firmObjectiveOf(result), status: 'firmOnly', reason: 'the published-price plan is not Optimal' },
        warnings: [],
      };
    }
  }

  if (followedPlan && cfg.ev && result.Status === 'Optimal' && !extended?.isEvFixed) {
    const options = extended?.plan
      ? extendedSolveOptions({ firmObjective: extended.summary.firmObjective ?? NaN })
      : solveOptionsFor(cfg);
    const followed = solveFollowingLastPlan(await getHighsInstance(), followedPlan, { cfg, result, rows }, options, extended?.isSolved === true, t0);
    if (followed) {
      result = followed;
      rows = attachOriginalPredictionValues(parseSolution(result, cfg, timing), data);
      rebalanceWindow = extractRebalanceWindow(result.Columns ?? {}, cfg.rebalanceRemainingSlots ?? 0);
    }
  }

  const { perSlot, diagnostics } = mapRowsToDessV2(rows, cfg, {
    blockFeedInOnNegativePrices: settings.blockFeedInOnNegativePrices !== false,
    rebalanceWindow,
  });

  const pvControl = annotatePvCurtailmentSlots(rows, cfg, settings.pvCurtailment);
  const rowsWithDess: PlanRowWithDess[] = rows.map((row, i) => ({ ...row, dess: perSlot[i], pvControl: pvControl[i] }));

  // Post-solve bookkeeping — reached only when the solve, parse and DESS
  // mapping succeeded, so a failure never flips settings or rebalance state.
  // The hold start (and its pending marker) is recorded only from an Optimal
  // plan: a non-Optimal incumbent is display-only (see below).
  if (rebalanceCycleComplete) {
    ({ settings, data } = await finishCompletedRebalanceCycle(settings, cfg, data));
  } else if (result.Status === 'Optimal') {
    data = await recordRebalanceProgress(settings, cfg, data, timing.startMs, rebalanceWindow);
  }

  /* v8 ignore next 4 — rebalanceCtx undefined branch (tests cover enabled=true;
  ternary false branch not tracked by v8 statement counter) */
  const rebalanceCtx = settings.rebalanceEnabled ? {
    enabled: true,
    startMs: data.rebalanceState?.startMs ?? null,
    remainingSlots: cfg.rebalanceRemainingSlots ?? 0,
  } : undefined;

  const summary = buildPlanSummary(rowsWithDess, cfg, diagnostics, rebalanceCtx);
  if (relaxedMaxStartSlot !== undefined) summary.rebalanceHoldMaxStartSlot = relaxedMaxStartSlot;
  if (extended) summary.extendedHorizon = { ...extended.summary, ...forecastSourceOf(data) };

  const horizonWarnings = computeHorizonWarnings(data, timing.startMs, settings);
  for (const w of horizonWarnings) {
    console.error(`[calculate] STALE DATA: ${w}`);
  }
  const exportTariffWarnings = computeExportTariffWarnings(cfg.exportTariffInfo);
  for (const w of exportTariffWarnings) {
    console.warn(`[export-tariff] ${w}`);
  }
  const extendedWarnings = [
    ...computeForecastSourceWarnings(data, settings),
    ...computeExtendedSeriesWarnings(data, settings, extended?.summary.firmEndMs),
    ...(extended?.warnings ?? []),
  ];
  for (const w of extendedWarnings) {
    console.warn(`[extended-horizon] ${w}`);
  }
  if (horizonWarnings.length + exportTariffWarnings.length + extendedWarnings.length > 0) {
    summary.horizonWarnings = [...horizonWarnings, ...exportTariffWarnings, ...extendedWarnings];
  }

  const rebalanceNudge = getRebalanceNudge(data);

  const plan: ComputePlanResult = { cfg, data, timing, result, rows: rowsWithDess, summary, rebalanceWindow, rebalanceNudge, computedAtMs: Date.now(), evDeadlineMs, evOverdueDeadlineMs, settings, evReadAtMs };

  // Only an Optimal solve may become the plan the hardware loops act on.
  // parseSolution has already rejected results with no usable solution; what
  // is left here is an early-stop incumbent (e.g. "Time limit reached" with a
  // feasible but unproven plan). Return it for display only: keep the previous
  // lastPlan (and its EV preview) for the EV actuator, shore optimizer and
  // /calculate/last, skip the PV-curtailment update and the adaptive-learning
  // snapshot. planAndMaybeWrite separately refuses to write it to Victron.
  if (result.Status !== 'Optimal') {
    console.warn(`[calculate] solver status "${result.Status}": returning the incumbent for display only; the previous plan stays active`);
    return plan;
  }

  lastPlan = plan;
  updatePvCurtailmentPlan({ cfg, rows: rowsWithDess });

  // EV preview: when the real plan excludes the EV because the car is
  // disconnected, separately solve what the schedule WOULD be if it were
  // plugged in now (seeded from the live SoC). Display-only — never written to
  // Victron, never cached as lastPlan, never used for actuation.
  lastEvPreview = null;
  if (!firmCfg.ev && resolveEvMode(settings) === 'native' && evState?.soc_percent != null) {
    const liveSoc = evState.soc_percent;
    try {
      // Same assembly as the main plan (adjustments + calibration + EV taper).
      const previewCfg = await buildPlannerConfig(
        settings,
        data,
        timing.startMs,
        { ...evState, pluggedIn: true },
      );
      if (previewCfg.ev) {
        // Same solve policy as the main plan (pinned-hold fallback; a throwing
        // WASM solve drops the instance). A SolverStatusError from parsing the
        // preview below is not a solver fault and leaves the instance alone.
        // Firm-only, like the main plan's first solve (never extended).
        // A fresh lookup: a throwing extended solve drops the cached instance.
        const preview = solveWithPinnedHoldFallback(await getHighsInstance(), previewCfg, { startHint: relaxedMaxStartSlot, quiet: true });
        // Throws SolverStatusError (caught below) when the preview has no usable solution.
        const previewRows = parseSolution(preview.result, preview.cfg, timing);
        lastEvPreview = {
          rows: previewRows,
          timing,
          liveSoc_percent: liveSoc,
          hasSchedule: true,
          summary: summarizeEvPreview(previewRows, timing.stepMin),
          computedAtMs: Date.now(),
        };
      } else {
        // No valid charge window (e.g. departure already elapsed): surface the
        // live SoC as a flat track so the chart still shows the real battery %.
        lastEvPreview = {
          rows: firmRows.map(r => ({ ...r, ev_charge: 0, ev_charge_A: 0, ev_charge_mode: 'off', ev_soc_percent: liveSoc })),
          timing,
          liveSoc_percent: liveSoc,
          hasSchedule: false,
          summary: { evChargeTotal_kWh: 0, evChargeFromGrid_kWh: 0, evChargeFromPv_kWh: 0, evChargeFromBattery_kWh: 0 },
          computedAtMs: Date.now(),
        };
      }
    } catch (err) {
      console.warn('[calculate] EV preview solve failed:', (err as Error).message);
    }
  }

  // Persist plan snapshot for adaptive learning (fire-and-forget)
  const snapshotCreatedAtMs = Date.now();
  const snapshotStartMs = getNextQuarterStart(snapshotCreatedAtMs, cfg.stepSize_m);
  const snapshotSlots = rowsWithDess
    .map((row, index) => ({
      row,
      predictedSoc_percent: index === 0 ? cfg.initialSoc_percent : rowsWithDess[index - 1].soc_percent,
      // Start-of-slot EV SoC, same shift as the battery. Only meaningful on
      // EV-active solves; otherwise left undefined so the EV calibrator ignores it.
      predictedEvSoc_percent: cfg.ev
        // (null past a multi-day firm boundary: unknown, so left undefined too)
        ? (index === 0 ? cfg.ev.evInitialSoc_percent : rowsWithDess[index - 1].ev_soc_percent ?? undefined)
        : undefined,
    }))
    // Firm slots only: forecast-priced rows are never executed, so the
    // calibrator must not compare them with actuals.
    .filter(({ row }) => row.timestampMs >= snapshotStartMs && !row.priceForecast)
    .map(({ row, predictedSoc_percent, predictedEvSoc_percent }) => ({
      timestampMs: row.timestampMs,
      // soc_percent from the solver is end-of-slot (after flows); shift back
      // so predictedSoc_percent represents start-of-slot (before flows),
      // matching the actual SoC measurement taken at the slot start time.
      predictedSoc_percent,
      chargePower_W: row.g2b + row.pv2b,
      dischargePower_W: row.b2l + row.b2g,
      predictedLoad_W: row.load,
      predictedPv_W: row.pv,
      strategy: row.dess.strategy,
      predictedEvSoc_percent,
      evChargePower_W: cfg.ev ? row.ev_charge : undefined,
    }));

  const snapshot: PlanSnapshot = {
    planId: `${timing.startMs}-${snapshotCreatedAtMs}`,
    createdAtMs: snapshotCreatedAtMs,
    initialSoc_percent: cfg.initialSoc_percent,
    slots: snapshotSlots,
    config: {
      chargeEfficiency_percent: cfg.chargeEfficiency_percent,
      dischargeEfficiency_percent: cfg.dischargeEfficiency_percent,
      inverterEfficiency_percent: cfg.inverterEfficiency_percent,
      maxChargePower_W: cfg.maxChargePower_W,
      maxDischargePower_W: cfg.maxDischargePower_W,
      batteryCapacity_Wh: cfg.batteryCapacity_Wh,
      idleDrain_W: cfg.idleDrain_W,
      stepSize_m: cfg.stepSize_m,
    },
  };
  savePlanSnapshot(snapshot).catch(err =>
    console.warn('[plan-history] Failed to save snapshot:', (err as Error).message),
  );

  return plan;
}

let lastDessFingerprint: string | null = null;

function dessFingerprint(rows: PlanRowWithDess[], slotCount: number): string {
  const n = Math.min(slotCount, rows.length);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    const d = r.dess;
    // Include timestamp so shifted slots trigger a rewrite (DESS ignores expired Start times)
    parts.push(`${Math.round(r.timestampMs / 1000)}:${d.strategy}:${d.restrictions}:${d.feedin}:${Math.round(d.socTarget_percent)}`);
  }
  return parts.join('|');
}

export async function writePlanToVictron(rows: PlanRowWithDess[], { force = false } = {}): Promise<void> {
  // Firm slots only: a forecast-priced row (multi-day horizon) never reaches
  // Victron, and the fingerprint covers the same slots.
  const nSlots = Math.min(DESS_SLOTS, countFirmRows(rows));
  const fp = dessFingerprint(rows, nSlots);

  if (!force && fp === lastDessFingerprint) {
    console.log(`[mqtt] DESS schedule unchanged, skipping write (${nSlots} slots)`);
    return;
  }

  await setDynamicEssSchedule(rows, nSlots);
  lastDessFingerprint = fp;
}

// Serialization chain: all plan computation + Victron writes run one-at-a-time.
// Callers (auto-calculate, POST /calculate, DESS price refresh, the EV actuator
// reconcile) share the module-global lastPlan / lastDessFingerprint and the MQTT
// connection; without this two solves could interleave around their awaits,
// corrupt the fingerprint (skipping a needed rewrite), or issue concurrent
// schedule writes.
let planWriteChain: Promise<unknown> = Promise.resolve();
// Enqueue time of every run on planWriteChain that has not settled yet, for /health:
// a run whose await never settles blocks every later POST /calculate, price refresh
// and EV reconcile behind it.
let pendingPlanRunSeq = 0;
const pendingPlanRunsSinceMs = new Map<number, number>();

export async function planAndMaybeWrite({
  updateData = false,
  writeToVictron = false,
  forceWrite = false,
} = {}): Promise<ComputePlanResult> {
  let stage: PlanStage = 'plan';
  const run = async (): Promise<ComputePlanResult> => {
    const result = await computePlan({ updateData });
    if (writeToVictron) {
      // Never push a non-optimal solve to the hardware. Results with no usable
      // solution (infeasible, unbounded, error, early stop without an incumbent)
      // already throw SolverStatusError in parseSolution; this refuses an
      // early-stop incumbent, which computePlan returns for display only.
      if (result.result.Status !== 'Optimal') {
        throw new HttpError(503, 'Refusing to write schedule to Victron: solver did not reach an optimal solution', {
          details: { solverStatus: result.result.Status ?? 'unknown' },
        });
      }
      stage = 'write';
      await writePlanToVictron(result.rows, { force: forceWrite });
    }
    return result;
  };
  // Keep the status record (plan-status.ts) up to date. A plan counts once the
  // inverter has it, or when the price refresh window held the write back on
  // purpose. A run that was not asked to write says nothing about the schedule.
  const reportedRun = async (): Promise<ComputePlanResult> => {
    if (!writeToVictron) return run();
    try {
      const result = await run();
      reportPlanDelivered();
      return result;
    } catch (err) {
      reportPlanFailed(stage, err);
      throw err;
    }
  };
  // Chain after whatever is in flight (run regardless of its outcome), and keep
  // the chain alive past rejections so one failed solve doesn't wedge the queue.
  const seq = ++pendingPlanRunSeq;
  pendingPlanRunsSinceMs.set(seq, Date.now());
  const next = planWriteChain.then(reportedRun, reportedRun);
  planWriteChain = next.catch(() => {}).finally(() => { pendingPlanRunsSinceMs.delete(seq); });
  return next;
}

/** Runs queued or in flight on the plan/write chain, and how long the oldest has been waiting. */
export function getPlanWriteChainHealth(nowMs: number = Date.now()): { pending: number; oldestPendingMs: number | null } {
  let oldestSinceMs: number | null = null;
  for (const sinceMs of pendingPlanRunsSinceMs.values()) {
    if (oldestSinceMs === null || sinceMs < oldestSinceMs) oldestSinceMs = sinceMs;
  }
  return {
    pending: pendingPlanRunsSinceMs.size,
    oldestPendingMs: oldestSinceMs === null ? null : nowMs - oldestSinceMs,
  };
}
