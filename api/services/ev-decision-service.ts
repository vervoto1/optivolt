import type { Settings } from '../types.ts';
import type { PlanRow } from '../../lib/types.ts';
import { evChargeWattsPerAmp } from '../../lib/build-lp.ts';
import { fetchHaEntityState } from './ha-client.ts';
import { resolveEvMode } from './ev-mode.ts';
import { overdueEvDeadlineMs, resolveEvDeadlineMs, type EvDeadlinePlan } from './ev-departure.ts';
import { resolveEvTargetSoc } from './ev-target-soc.ts';

/**
 * Effective live EV mode. Reactive overrides (low_soc/low_price/min_soc/keep_on)
 * take priority over the day-ahead plan; otherwise the planned label flows
 * through. Separate from the LP's EvPlanMode and the hardware EvChargeMode.
 */
export type EvDecisionMode =
  | 'manual_charge'
  | 'manual_stop'
  | 'low_soc'
  | 'low_price'
  | 'min_soc'
  | 'opportunistic'
  | 'planned'
  | 'keep_on'
  | 'idle';

export interface EvDecision {
  mode: EvDecisionMode;
  is_charging: boolean;
  ev_charge_W: number;
  ev_charge_A: number;
  reason: string;
  liveSoc_percent: number | null;
  currentPrice_cents_per_kWh: number | null;
  plugConnected: boolean | null; // null = uncertain (sensor unavailable/unknown)
  targetSoc_percent: number;
  targetMet: boolean | null;
  /**
   * The plan's EV target is due in a forecast-priced row (multi-day horizon:
   * the charge is waiting for forecast days); `targetMet` is then null.
   */
  targetDeferred: boolean;
  readyBy: string | null;
  planSlotTimestampMs: number | null;
}

/** Minimal shape of the cached plan used by the decision layer. */
export interface LastPlanLike extends EvDeadlinePlan {
  timing: { startMs: number; stepMin: number };
}

/**
 * Find the plan row covering `nowMs` (last row whose timestamp is ≤ now; the
 * first row when every row is later). A forecast-priced row (multi-day
 * horizon, reached by a stale plan) is never acted on: it reads as no current
 * slot (null), as does an empty plan. Also used by `GET /ev/current`.
 */
export function currentRow(rows: PlanRow[], nowMs: number): PlanRow | null {
  if (rows.length === 0) return null;
  let row = rows[0];
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].timestampMs <= nowMs) { row = rows[i]; break; }
  }
  return row.priceForecast ? null : row;
}

/**
 * Interpret a plug/connection sensor state.
 *   true  — definitely connected
 *   false — definitely not connected
 *   null  — uncertain (unavailable/unknown) → callers must not assume "off"
 */
function interpretPlug(state: string | undefined): boolean | null {
  if (state == null) return null;
  const s = state.trim().toLowerCase();
  if (s === 'unavailable' || s === 'unknown' || s === '') return null;
  if (s === 'disconnected' || s === 'off' || s === 'false' || s === 'not_connected' || s === 'no') {
    return false;
  }
  return true;
}

/**
 * Compute the effective current EV charging decision, overlaying live reactive
 * overrides on the day-ahead plan. Priority:
 *   low_soc > low_price > min_soc floor > planned/opportunistic
 *   > finishing the charge of a deadline that just passed > keep_on > idle
 *
 * Reads live EV SoC + plug status from HA (best-effort: HA failures fall back to
 * the plan). The current buy price is taken from the plan row covering now.
 * Overrides apply only in native EV mode.
 */
export async function computeEvDecision(
  settings: Settings,
  lastPlan: LastPlanLike | undefined,
  nowMs: number = Date.now(),
): Promise<EvDecision> {
  const wattsPerAmp = evChargeWattsPerAmp(settings.evChargePhases);
  const maxA = settings.evMaxChargeCurrent_A;
  const minA = settings.evMinChargeCurrent_A;
  const maxW = maxA * wattsPerAmp;
  const minW = minA * wattsPerAmp;
  // Baseline target; replaced below by the live entity value when one is
  // configured and readable (see the HA reads).
  let targetSoc = settings.evTargetSoc_percent;
  // The "ready by" deadline (null when unset), resolved like the planner does.
  const departureMs = resolveEvDeadlineMs(settings, nowMs);
  const readyBy = departureMs != null ? new Date(departureMs).toISOString() : null;
  const isNative = resolveEvMode(settings) === 'native';

  const row = lastPlan ? currentRow(lastPlan.rows, nowMs) : null;
  const currentPrice = row ? row.ic : null;
  const planSlotTimestampMs = row ? row.timestampMs : null;

  // Departure-slot target-met flag, if present in the plan. Only from a firm
  // row: a target due in a forecast row (the charge is waiting for forecast
  // days) is a plan days out, not a result, so targetMet stays null there.
  const targetRow = lastPlan?.rows.find((r): r is PlanRow & { ev_target_met: boolean } => r.ev_target_met != null);
  const targetDeferred = targetRow?.priceForecast === true;
  const targetMet = targetRow && !targetDeferred ? targetRow.ev_target_met : null;

  // Live HA reads (best-effort). Concurrent, not sequential: this runs on the
  // actuator's control tick, every REST read carries its own 10s timeout, and
  // three of them back-to-back against a stalled HA would burn half the default
  // 60s interval — long enough that the `ticking` guard drops the ticks queued
  // behind it. One round trip's worth of wall-clock instead of three.
  let liveSoc: number | null = null;
  let plugConnected: boolean | null = null;
  if (settings.haUrl || process.env.SUPERVISOR_TOKEN) {
    const [soc, plug, liveTarget] = await Promise.all([
      settings.evSocSensor
        ? fetchHaEntityState({ haUrl: settings.haUrl, haToken: settings.haToken, entityId: settings.evSocSensor })
            .then(s => { const v = parseFloat(s.state); return Number.isFinite(v) ? v : null; })
            .catch(() => null) /* HA unavailable → fall back to plan */
        : Promise.resolve(null),
      settings.evPlugSensor
        ? fetchHaEntityState({ haUrl: settings.haUrl, haToken: settings.haToken, entityId: settings.evPlugSensor })
            .then(p => interpretPlug(p.state))
            .catch(() => null)
        : Promise.resolve(null),
      // Target SoC from the car's own charge limit, when configured. Keeping this
      // in step with the planner matters for the mid-slot cutoff below: a stale
      // higher target keeps the charger running past the limit the car enforces.
      // Resolves to the static setting on every failure path.
      resolveEvTargetSoc(settings),
    ]);
    liveSoc = soc;
    plugConnected = plug;
    targetSoc = liveTarget;
  }

  const base = {
    liveSoc_percent: liveSoc,
    currentPrice_cents_per_kWh: currentPrice,
    plugConnected,
    targetSoc_percent: targetSoc,
    targetMet,
    targetDeferred,
    readyBy,
    planSlotTimestampMs,
  };

  const charge = (mode: EvDecisionMode, w: number, a: number, reason: string): EvDecision => ({
    mode, is_charging: w > 0, ev_charge_W: w, ev_charge_A: a, reason, ...base,
  });

  // A definitely-not-connected car can't charge.
  if (plugConnected === false) {
    return charge('idle', 0, 0, 'EV not connected');
  }

  if (isNative) {
    // 0. Manual override (highest priority): a user-pinned Charge/Stop held until
    // cleared back to 'auto'. Beats every reactive override and the plan. A
    // definitely-not-connected car already returned idle above, so 'charge' here
    // only fires when the plug is connected or uncertain (the actuator's own
    // plug-uncertain fail-safe then withholds the write).
    if (settings.evOverrideMode === 'stop') {
      return charge('manual_stop', 0, 0, 'Manual override: charging stopped');
    }
    if (settings.evOverrideMode === 'charge') {
      return charge('manual_charge', maxW, maxA, 'Manual override: force charge at max current');
    }
    // 1. Low-SoC override (highest priority): charge now regardless of price.
    if (settings.evLowSocChargingEnabled
        && Number.isFinite(settings.evLowSocChargingLevel_percent)
        && liveSoc != null && liveSoc < (settings.evLowSocChargingLevel_percent as number)) {
      return charge('low_soc', maxW, maxA, `Live SoC ${liveSoc}% below low-SoC level ${settings.evLowSocChargingLevel_percent}%`);
    }
    // 2. Low-price override: charge now when the live price is at/below the level.
    if (settings.evLowPriceChargingEnabled
        && Number.isFinite(settings.evLowPriceChargingLevel_cents_per_kWh)
        && currentPrice != null && currentPrice <= (settings.evLowPriceChargingLevel_cents_per_kWh as number)) {
      return charge('low_price', maxW, maxA, `Price ${currentPrice} c€/kWh at/below low-price level ${settings.evLowPriceChargingLevel_cents_per_kWh}`);
    }
    // 3. Minimum-SoC floor: bring the car up to the safety floor ASAP.
    if (Number.isFinite(settings.evMinSoc_percent) && (settings.evMinSoc_percent as number) > 0
        && liveSoc != null && liveSoc < (settings.evMinSoc_percent as number)) {
      return charge('min_soc', maxW, maxA, `Live SoC ${liveSoc}% below minimum ${settings.evMinSoc_percent}%`);
    }
  }

  // 4. Planned decision from the LP for the current slot.
  if (row && row.ev_charge > 0) {
    const planned: EvDecisionMode = row.ev_plan_mode === 'opportunistic'
      ? 'opportunistic'
      : row.ev_plan_mode === 'min_soc' ? 'min_soc' : 'planned';
    // Switch off the moment the car reaches the target, mid-slot — don't run out the
    // rest of a 15-min plan slot (a forced-rate charger would overshoot within it).
    // Only a genuinely opportunistic slot (above target, scheduled when energy is
    // cheap) may keep charging past the target.
    if (planned !== 'opportunistic' && liveSoc != null && liveSoc >= targetSoc) {
      return charge('idle', 0, 0, `Live SoC ${liveSoc}% at/above target ${targetSoc}%`);
    }
    return charge(planned, row.ev_charge, row.ev_charge_A, 'Following day-ahead plan');
  }

  // 5. The deadline passed with the car still charging for it. The plan in hand
  // is idle from that deadline on; charge on until the next plan, which first
  // finishes this charge, takes over. The price limit still holds.
  const overPriceLimit = settings.evApplyPriceLimit === true
    && currentPrice != null && currentPrice > Number(settings.evMaxPrice_cents_per_kWh);
  if (isNative && row && !overPriceLimit && liveSoc != null && liveSoc < targetSoc
      && overdueEvDeadlineMs(lastPlan, settings, nowMs) != null) {
    return charge('planned', maxW, maxA, 'Finishing the charge for the "ready by" time that just passed');
  }

  // 6. Keep-on: hold the charger energized once charging has begun within the
  // window, rather than pausing between cheap slots, until ready time / target.
  // The window is the plan's, so it ends at the deadline the plan was made for;
  // `departureMs` has already moved on to the next one by then.
  if (isNative && settings.evKeepOn && row && lastPlan) {
    const firstCharge = lastPlan.rows.find(r => r.ev_charge > 0);
    const windowEndMs = lastPlan.evDeadlineMs !== undefined ? lastPlan.evDeadlineMs : departureMs;
    const started = firstCharge != null && nowMs >= firstCharge.timestampMs;
    const beforeReady = windowEndMs == null || nowMs < windowEndMs;
    const notDone = targetMet !== true && (liveSoc == null || liveSoc < targetSoc);
    if (started && beforeReady && notDone) {
      return charge('keep_on', minW, minA, 'Keep-charger-on within charge window');
    }
  }

  return charge('idle', 0, 0, row ? 'Plan idle this slot' : 'No plan');
}
