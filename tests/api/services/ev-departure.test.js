import { describe, expect, it } from 'vitest';
import {
  EV_FINISH_GRACE_MS, overdueEvDeadlineMs, resolveDepartureMs, resolveEvDeadlineMs,
} from '../../../api/services/ev-departure.ts';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// A fixed "now" at a whole minute so setHours(...,0,0) round-trips exactly.
const NOW = new Date('2024-06-01T10:00:00Z').getTime();

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

describe('resolveDepartureMs', () => {
  it('returns null for empty/whitespace/unset input', () => {
    expect(resolveDepartureMs('', 'today', NOW)).toBeNull();
    expect(resolveDepartureMs('   ', 'tomorrow', NOW)).toBeNull();
    expect(resolveDepartureMs(null, 'today', NOW)).toBeNull();
    expect(resolveDepartureMs(undefined, 'today', NOW)).toBeNull();
  });

  it('returns null for an out-of-range or unparseable time', () => {
    expect(resolveDepartureMs('99:99', 'today', NOW)).toBeNull();
    expect(resolveDepartureMs('24:00', 'today', NOW)).toBeNull();
    expect(resolveDepartureMs('not-a-time', 'today', NOW)).toBeNull();
  });

  it('resolves a future time-of-day today to that instant', () => {
    const target = NOW + 2 * HOUR; // still "today" in any plausible TZ
    expect(resolveDepartureMs(hhmm(target), 'today', NOW)).toBe(target);
  });

  it('resolves an already-past time-of-day to its next occurrence, for either day selector', () => {
    const past = NOW - 2 * HOUR;
    expect(resolveDepartureMs(hhmm(past), 'today', NOW)).toBe(past + DAY);
    expect(resolveDepartureMs(hhmm(past), 'tomorrow', NOW)).toBe(past + DAY);
  });

  it('defaults a missing day selector to "today"', () => {
    const target = NOW + 2 * HOUR;
    expect(resolveDepartureMs(hhmm(target), undefined, NOW)).toBe(target);
  });

  it('still parses a legacy absolute datetime (day selector ignored)', () => {
    const legacy = '2024-06-01T14:00:00Z';
    const expected = new Date(legacy).getTime();
    expect(resolveDepartureMs(legacy, 'tomorrow', NOW)).toBe(expected);
    expect(resolveDepartureMs(legacy, 'today', NOW)).toBe(expected);
  });
});

// Wall-clock instants in the server's zone (vitest runs in Europe/Amsterdam).
// December 2026: the 21st is a Monday.
const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const MON = 21, TUE = 22, WED = 23;
const dec = (d, h, mi) => at(2026, 12, d, h, mi);

describe('resolveDepartureMs — a standing daily deadline', () => {
  it.each([
    ['saved days ago, Monday evening', dec(18, 12, 0), dec(MON, 18, 0), dec(TUE, 9, 0)],
    ['saved days ago, just before midnight', dec(18, 12, 0), dec(TUE, 0, 0) - 1, dec(TUE, 9, 0)],
    ['saved days ago, exactly midnight', dec(18, 12, 0), dec(TUE, 0, 0), dec(TUE, 9, 0)],
    ['saved days ago, half past midnight', dec(18, 12, 0), dec(TUE, 0, 30), dec(TUE, 9, 0)],
    ['a millisecond before the deadline', dec(18, 12, 0), dec(TUE, 9, 0) - 1, dec(TUE, 9, 0)],
    ['exactly at the deadline', dec(18, 12, 0), dec(TUE, 9, 0), dec(WED, 9, 0)],
    ['a minute past the deadline', dec(18, 12, 0), dec(TUE, 9, 1), dec(WED, 9, 0)],
    ['saved this morning before 09:00, minutes later', dec(TUE, 7, 0), dec(TUE, 7, 5), dec(WED, 9, 0)],
    ['saved this morning, after the 09:00 it skipped', dec(TUE, 7, 0), dec(TUE, 9, 1), dec(WED, 9, 0)],
    ['saved yesterday morning, after midnight', dec(TUE, 7, 0), dec(WED, 0, 30), dec(WED, 9, 0)],
    ['saved just before midnight, just after it', dec(MON, 23, 59), dec(TUE, 0, 1), dec(TUE, 9, 0)],
    ['no stored moment (upgrade), evening', undefined, dec(MON, 18, 0), dec(TUE, 9, 0)],
    ['no stored moment (upgrade), early morning', undefined, dec(TUE, 0, 30), dec(TUE, 9, 0)],
  ])('"tomorrow 09:00": %s', (_name, setAtMs, nowMs, expected) => {
    expect(resolveDepartureMs('09:00', 'tomorrow', nowMs, setAtMs)).toBe(expected);
  });

  it.each([
    ['saved in the evening', dec(MON, 20, 0), dec(MON, 20, 5), dec(TUE, 9, 0)],
    ['saved in the evening, after midnight', dec(MON, 20, 0), dec(TUE, 0, 30), dec(TUE, 9, 0)],
    ['saved this morning before 09:00', dec(TUE, 7, 0), dec(TUE, 7, 5), dec(TUE, 9, 0)],
    ['a minute past the deadline', dec(TUE, 7, 0), dec(TUE, 9, 1), dec(WED, 9, 0)],
    ['no stored moment (upgrade)', undefined, dec(MON, 18, 0), dec(TUE, 9, 0)],
  ])('"today 09:00": %s', (_name, setAtMs, nowMs, expected) => {
    expect(resolveDepartureMs('09:00', 'today', nowMs, setAtMs)).toBe(expected);
  });

  it('ignores a stored moment that a save up to now cannot have produced', () => {
    // A clock that was once wrong must not push the deadline out for years.
    expect(resolveDepartureMs('09:00', 'tomorrow', dec(MON, 18, 0), at(2031, 1, 1))).toBe(dec(TUE, 9, 0));
    expect(resolveDepartureMs('09:00', 'tomorrow', dec(MON, 18, 0), NaN)).toBe(dec(TUE, 9, 0));
    // A plan is built for the start of its slot, minutes before a save in that slot.
    expect(resolveDepartureMs('09:00', 'tomorrow', dec(TUE, 7, 0), dec(TUE, 7, 5))).toBe(dec(WED, 9, 0));
  });

  it('leaves an absolute date-time alone, whatever the stored moment', () => {
    expect(resolveDepartureMs('2026-12-22T08:00', 'tomorrow', dec(WED, 9, 0), dec(WED, 7, 0))).toBe(dec(TUE, 8, 0));
  });

  it('keeps the wall-clock time across the spring clock change (29 March 2026)', () => {
    const NINE_CEST = Date.parse('2026-03-29T07:00:00Z');
    expect(resolveDepartureMs('09:00', 'tomorrow', at(2026, 3, 28, 18, 0), at(2026, 3, 1))).toBe(NINE_CEST);
    expect(resolveDepartureMs('09:00', 'tomorrow', at(2026, 3, 29, 0, 30), at(2026, 3, 1))).toBe(NINE_CEST);
    expect(resolveDepartureMs('09:00', 'tomorrow', at(2026, 3, 28, 7, 5), at(2026, 3, 28, 7, 0))).toBe(NINE_CEST);
    // 02:30 does not exist that night: 03:30 CEST. The day after it is 02:30 again.
    const MOVED = Date.parse('2026-03-29T01:30:00Z');
    expect(resolveDepartureMs('02:30', 'today', at(2026, 3, 28, 23, 0))).toBe(MOVED);
    expect(resolveDepartureMs('02:30', 'today', MOVED)).toBe(Date.parse('2026-03-30T00:30:00Z'));
  });

  it('keeps the wall-clock time across the autumn clock change (25 October 2026)', () => {
    const NINE_CET = Date.parse('2026-10-25T08:00:00Z');
    expect(resolveDepartureMs('09:00', 'tomorrow', at(2026, 10, 24, 18, 0), at(2026, 10, 1))).toBe(NINE_CET);
    expect(resolveDepartureMs('09:00', 'tomorrow', at(2026, 10, 25, 0, 30), at(2026, 10, 1))).toBe(NINE_CET);
    expect(resolveDepartureMs('09:00', 'tomorrow', at(2026, 10, 24, 7, 5), at(2026, 10, 24, 7, 0))).toBe(NINE_CET);
    // 02:30 comes twice: the first one counts, the second is not another deadline.
    const FIRST = Date.parse('2026-10-25T00:30:00Z');
    expect(resolveDepartureMs('02:30', 'today', at(2026, 10, 24, 23, 0))).toBe(FIRST);
    expect(resolveDepartureMs('02:30', 'today', FIRST + 30 * 60_000)).toBe(Date.parse('2026-10-26T01:30:00Z'));
  });
});

describe('resolveEvDeadlineMs', () => {
  it('reads the time, the day and the stored moment from the settings', () => {
    const settings = { evDepartureTime: '09:00', evDepartureDay: 'tomorrow', evDepartureSetAtMs: dec(TUE, 7, 0) };
    expect(resolveEvDeadlineMs(settings, dec(TUE, 7, 5))).toBe(dec(WED, 9, 0));
    expect(resolveEvDeadlineMs({ ...settings, evDepartureSetAtMs: undefined }, dec(TUE, 7, 5))).toBe(dec(TUE, 9, 0));
    expect(resolveEvDeadlineMs({ ...settings, evDepartureTime: '' }, dec(TUE, 7, 5))).toBeNull();
  });
});

describe('overdueEvDeadlineMs — a charge still running when its deadline passes', () => {
  const NINE = dec(TUE, 9, 0);
  const settings = { evDepartureTime: '09:00', evDepartureDay: 'today' };
  // The last plan before 09:00: the target is due at the end of the 08:45 row.
  const plan = (target = {}, extra = {}) => ({
    rows: [
      { timestampMs: dec(TUE, 8, 30), ev_charge: 11000 },
      { timestampMs: dec(TUE, 8, 45), ev_charge: 11000, ev_target_met: true, ...target },
      { timestampMs: NINE, ev_charge: 0 },
    ],
    evDeadlineMs: NINE,
    ...extra,
  });

  it('names the deadline from the moment it passes until the grace period is over', () => {
    expect(overdueEvDeadlineMs(plan(), settings, NINE - 1)).toBeNull();
    expect(overdueEvDeadlineMs(plan(), settings, NINE)).toBe(NINE);
    expect(overdueEvDeadlineMs(plan(), settings, NINE + EV_FINISH_GRACE_MS - 1)).toBe(NINE);
    expect(overdueEvDeadlineMs(plan(), settings, NINE + EV_FINISH_GRACE_MS)).toBeNull();
  });

  it('keeps it on a plan that is already finishing the charge', () => {
    const finishing = plan({}, { evDeadlineMs: dec(WED, 9, 0), evOverdueDeadlineMs: NINE });
    expect(overdueEvDeadlineMs(finishing, settings, dec(TUE, 9, 20))).toBe(NINE);
  });

  it('is null when nothing was charging up to the deadline', () => {
    expect(overdueEvDeadlineMs(undefined, settings, NINE)).toBeNull();
    expect(overdueEvDeadlineMs(plan({ ev_charge: 0 }), settings, NINE)).toBeNull();
    expect(overdueEvDeadlineMs(plan({ priceForecast: true }), settings, NINE)).toBeNull(); // never acted on
    expect(overdueEvDeadlineMs({ ...plan(), rows: [] }, settings, NINE)).toBeNull(); // no EV in the plan
    expect(overdueEvDeadlineMs(plan({}, { evDeadlineMs: null }), settings, NINE)).toBeNull(); // no deadline set
  });

  it('is null once the setting no longer means that deadline', () => {
    expect(overdueEvDeadlineMs(plan(), { ...settings, evDepartureTime: '12:00' }, NINE)).toBeNull();
    expect(overdueEvDeadlineMs(plan(), { ...settings, evDepartureTime: '' }, NINE)).toBeNull();
    // Moved to "tomorrow" at 08:55: this morning's deadline was called off.
    expect(overdueEvDeadlineMs(plan(), { ...settings, evDepartureDay: 'tomorrow', evDepartureSetAtMs: dec(TUE, 8, 55) }, NINE)).toBeNull();
  });
});
