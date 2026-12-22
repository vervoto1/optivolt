import type { Settings } from '../types.ts';
import type { PlanRow } from '../../lib/types.ts';

export type EvDepartureDay = 'today' | 'tomorrow';

/** The settings the "ready by" deadline is made of. */
export type EvDepartureSettings = Pick<Settings, 'evDepartureTime' | 'evDepartureDay' | 'evDepartureSetAtMs'>;

/**
 * Resolve the "ready by" setting to an absolute epoch-ms instant.
 *
 * `"HH:MM"` is a standing daily deadline: the first occurrence of that
 * wall-clock time (server local TZ, which the add-on inherits from Home
 * Assistant) that is after `nowMs` and not before what the setting meant when
 * it was saved at `setAtMs`. `tomorrow` then meant the day after that save, so
 * "tomorrow 09:00" saved at 07:00 skips the 09:00 two hours later; `today`
 * meant the next occurrence, which adds nothing to "after now". The deadline
 * therefore stays where it is at midnight and moves on only once it has
 * passed. Without a usable `setAtMs` (saved by an older version) it is the
 * next occurrence for either day.
 *
 * - Empty/unset → `null` (no deadline; callers charge to target by end of horizon).
 * - Legacy absolute datetime (e.g. `"2026-06-15T23:45"`, pre-0.7.38) is parsed
 *   as is; once elapsed it returns a past instant and callers treat that as
 *   "no deadline" (see config-builder's fallback).
 *
 * Returns `null` for empty or unparseable input.
 */
export function resolveDepartureMs(
  timeStr: string | undefined | null,
  day: EvDepartureDay | undefined,
  nowMs: number,
  setAtMs?: number,
): number | null {
  const s = (timeStr ?? '').trim();
  if (!s) return null;

  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    // Built from the calendar day each time, not by adding a day to an
    // instant: a time moved by the spring clock change must not stay moved.
    const occurrence = (fromMs: number, addDays: number): number => {
      const d = new Date(fromMs);
      return new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays, h, min).getTime();
    };
    const today = occurrence(nowMs, 0);
    const tomorrow = occurrence(nowMs, 1);
    const next = today > nowMs ? today : tomorrow;
    if (day !== 'tomorrow' || setAtMs === undefined) return next;
    // What "tomorrow" meant at the save. Later than tomorrow as seen from now
    // means the clock was wrong at that save: ignored, like a NaN.
    const meant = occurrence(setAtMs, 1);
    return meant <= tomorrow ? Math.max(next, meant) : next;
  }

  // Legacy absolute datetime.
  const ms = new Date(s).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** The "ready by" deadline the settings mean at `nowMs` (null: none). The one resolver every caller uses. */
export function resolveEvDeadlineMs(settings: EvDepartureSettings, nowMs: number): number | null {
  return resolveDepartureMs(settings.evDepartureTime, settings.evDepartureDay, nowMs, settings.evDepartureSetAtMs);
}

/** How long after its deadline an unfinished charge is still finished at once, whatever the price. */
export const EV_FINISH_GRACE_MS = 60 * 60_000;

/** What a computed plan says about its EV deadline. */
export interface EvDeadlinePlan {
  rows: PlanRow[];
  /** The deadline the plan was made for (null: none set). */
  evDeadlineMs?: number | null;
  /** Set while the plan finishes the charge for this deadline, which has already passed. */
  evOverdueDeadlineMs?: number;
}

/**
 * The deadline that has just passed while the car was still charging for it,
 * or null. `plan` is the plan in hand: it was charging in the last slot before
 * the deadline (the row its target is pinned on), or was already finishing
 * that charge. Without this the deadline's move to the next day would stop a
 * charge that is minutes short and restart it at that day's cheapest hours,
 * after the car has left. Whether the car is below its target is for the
 * caller to check.
 *
 * Null again after EV_FINISH_GRACE_MS (a car that never reports its target
 * must not charge on all day), and as soon as the setting no longer means that
 * deadline.
 */
export function overdueEvDeadlineMs(
  plan: EvDeadlinePlan | undefined,
  settings: EvDepartureSettings,
  nowMs: number,
): number | null {
  const passedMs = plan?.evOverdueDeadlineMs ?? plan?.evDeadlineMs;
  if (plan === undefined || passedMs == null) return null;
  if (nowMs < passedMs || nowMs >= passedMs + EV_FINISH_GRACE_MS) return null;
  if (resolveEvDeadlineMs(settings, passedMs - 1) !== passedMs) return null;
  const targetRow = plan.rows.find(r => r.ev_target_met != null);
  // A forecast-priced row is never acted on, so nothing was charging there.
  return targetRow && !targetRow.priceForecast && targetRow.ev_charge > 0 ? passedMs : null;
}
