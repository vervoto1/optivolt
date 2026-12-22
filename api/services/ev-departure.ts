import type { Settings } from '../types.ts';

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
