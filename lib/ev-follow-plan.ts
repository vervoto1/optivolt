/**
 * ev-follow-plan.ts
 *
 * A new plan is made every few minutes, and quarters that cost the same are
 * interchangeable to the solver. These helpers let a new plan stay with the
 * quarters the last one chose for the car. They only read the last plan; whether
 * following it is worth it is decided by the planner, on cost.
 */

import type { EvConfig, PlanRow, SolverConfig } from './types.ts';

/** The part of a computed plan that is needed to follow it. */
export interface FollowedPlan {
  cfg: Pick<SolverConfig, 'stepSize_m' | 'ev'>;
  rows: PlanRow[];
}

/** Whether `row` charges the car on published prices: only those quarters are ever carried out. */
const isCharging = (row: PlanRow): boolean => row.ev_charge > 0 && !row.priceForecast;

/** The car's level (%) at `ms` if it charges as planned, read along the plan's rows. */
export function plannedEvSoc(plan: FollowedPlan, ms: number): number {
  const stepMs = plan.cfg.stepSize_m * 60_000;
  let soc_percent = plan.cfg.ev?.evInitialSoc_percent ?? NaN;
  for (const row of plan.rows) {
    if (row.timestampMs >= ms || row.ev_soc_percent == null) break;
    soc_percent += (row.ev_soc_percent - soc_percent) * Math.min(1, (ms - row.timestampMs) / stepMs);
  }
  return soc_percent;
}

/** Whether the plan charges the car in the quarter that starts at `startMs`. */
export function chargesEvAt(plan: FollowedPlan, startMs: number): boolean {
  return plan.rows.some(row => row.timestampMs === startMs && isCharging(row));
}

/** The slots of the new plan (`rows`) in which the plan `of` charges the car, in order. */
const evSlots = (of: PlanRow[], rows: PlanRow[]): number[] => of.filter(isCharging)
  .map(row => rows.findIndex(r => r.timestampMs === row.timestampMs)).filter(t => t >= 0);

/**
 * The slots the car charges in when the new plan (`rows`, solved from `cfg`)
 * stays with the quarters of the `last` one, or null when it already does or
 * there is nothing to stay with.
 *
 * The new plan decides how many quarters are needed, the last one which. One
 * too many goes from the end of a block and a missing one is added next to a
 * block, so neither makes an extra start. The running quarter is never changed:
 * it goes on if it was begun, and it is not begun halfway for a block that has
 * just ended.
 */
export function followedEvSlots(last: FollowedPlan, rows: PlanRow[], cfg: SolverConfig): number[] | null {
  const ev: EvConfig = cfg.ev!;
  const kept = new Set(evSlots(last.rows, rows));
  const wanted = new Set(evSlots(rows, rows));
  if (kept.size === 0 || (kept.size === wanted.size && [...kept].every(t => wanted.has(t)))) return null;

  // What waits for a forecast day is still to be charged: moving a quarter there is a move like any other.
  const deferred = rows.filter(row => row.priceForecast).reduce((sum, row) => sum + row.ev_charge / ev.evMaxChargePower_W, 0);
  const count = Math.max(wanted.size, Math.min(kept.size, wanted.size + Math.ceil(deferred - 1e-6)));
  if (count === 0) return null;

  const isAllowed = (t: number) => t > 0 && !kept.has(t)
    && t >= (ev.evStartSlot ?? 0) && t < Math.min(ev.evDepartureSlot, rows.length) && !rows[t].priceForecast
    && !(ev.evApplyPriceLimit && cfg.importPrice[t] > ev.evMaxPrice_cents_per_kWh!);
  const byPrice = (a: number, b: number) => cfg.importPrice[a] - cfg.importPrice[b] || a - b;
  while (kept.size > count) {
    const ends = [...kept].filter(t => t > 0 && !(kept.has(t - 1) && kept.has(t + 1)));
    kept.delete(ends.sort(byPrice).at(-1)!);
  }
  while (kept.size < count) {
    const beside = [...kept].flatMap(t => [t - 1, t + 1]).filter(isAllowed);
    if (beside.length === 0) return null;
    kept.add(beside.sort(byPrice)[0]);
  }
  return [...kept].sort((a, b) => a - b);
}

/**
 * The slots for the car when the multi-day plan could not be made in time with
 * the car free. `rows` is the plan on published prices only: it still says how
 * many quarters are needed, so the last plan's are followed as above, unless its
 * own are more than `maxCost_cents` cheaper. But a charge that may wait for a
 * forecast day waits in none of its rows. Then the car keeps the quarters the last
 * plan chose, as far as it still needs them, and the rest of the charge stays with
 * the forecast days.
 */
export function evSlotsWithoutFreePlan(last: FollowedPlan, rows: PlanRow[], cfg: SolverConfig, maxCost_cents: number): number[] {
  const ev: EvConfig = cfg.ev!;
  if (!ev.evDeferToForecast) {
    const kept = followedEvSlots(last, rows, cfg);
    const wanted = evSlots(rows, rows);
    const cost_cents = (slots: number[]) => slots.reduce((sum, t) => sum + cfg.importPrice[t], 0) * ev.evMaxChargePower_W / 1000 * cfg.stepSize_m / 60;
    return kept && cost_cents(kept) - cost_cents(wanted) <= maxCost_cents ? kept : wanted;
  }
  const needed_Wh = (ev.evTargetSoc_percent - ev.evInitialSoc_percent) / 100 * ev.evBatteryCapacity_Wh;
  const perSlot_Wh = ev.evMaxChargePower_W * cfg.stepSize_m / 60 * ev.evChargeEfficiency_percent / 100;
  return evSlots(last.rows, rows).slice(0, Math.ceil(needed_Wh / perSlot_Wh - 1e-6));
}
