import { describe, it, expect } from 'vitest';
import {
  checkRaise,
  decideBatteryChargeLevel,
  nearestLevelIndex,
  nearestLevel,
  repeatAfterMs,
  stillOwn,
} from '../../lib/battery-charge-controller.ts';

const policy = {
  emergencyVoltage: 3.65,
  reduceVoltage: 3.5,
  restoreVoltage: 3.4,
  currentLevels: [400, 180, 50, 0],
};

const decide = (maxCellVoltage, currentLevel, dwellElapsed = true) =>
  decideBatteryChargeLevel({ maxCellVoltage, currentLevel, dwellElapsed }, policy);

describe('nearestLevelIndex', () => {
  it('maps a measured current to the closest rung', () => {
    expect(nearestLevelIndex([400, 180, 50, 0], 360)).toBe(0);
    expect(nearestLevelIndex([400, 180, 50, 0], 120)).toBe(1);
    expect(nearestLevelIndex([400, 180, 50, 0], 30)).toBe(2);
    expect(nearestLevelIndex([400, 180, 50, 0], 10)).toBe(3);
  });
});

describe('nearestLevel', () => {
  it('returns the closest rung VALUE, even when the ladder is unsorted', () => {
    expect(nearestLevel([0, 50, 180, 400], 360)).toBe(400);
    expect(nearestLevel([0, 50, 180, 400], 30)).toBe(50);
    expect(nearestLevel([0, 50, 180, 400], Infinity)).toBe(400); // "no limit"
    // Indexing the raw (unsorted) array with nearestLevelIndex would mis-pick here.
    expect(nearestLevel([50, 400, 180, 0], 400)).toBe(400);
  });
});

describe('decideBatteryChargeLevel — emergency', () => {
  it('drops to the lowest level immediately, bypassing dwell', () => {
    const d = decide(3.7, 400, false);
    expect(d.level).toBe(0);
    expect(d.reason).toBe('emergency');
    expect(d.forced).toBe(true);
    expect(d.changed).toBe(true);
  });

  it('fires at exactly the emergency voltage (>=, not >)', () => {
    const d = decide(3.65, 400, false); // == emergencyVoltage
    expect(d.reason).toBe('emergency');
    expect(d.level).toBe(0);
  });
});

describe('decideBatteryChargeLevel — reduce (immediate, ungated)', () => {
  it('steps down one rung from the top', () => {
    const d = decide(3.55, 400, false);
    expect(d.level).toBe(180);
    expect(d.reason).toBe('reduce');
    expect(d.forced).toBe(true);
  });

  it('steps down from a mid rung even when seeded from a measured current', () => {
    const d = decide(3.55, 360, false); // 360 ~ rung 400
    expect(d.level).toBe(180);
  });

  it('holds at the minimum rung when already there', () => {
    const d = decide(3.55, 0, false);
    expect(d.level).toBe(0);
    expect(d.reason).toBe('reduce_at_min');
    expect(d.changed).toBe(false);
  });
});

describe('decideBatteryChargeLevel — restore (dwell-gated)', () => {
  it('steps up one rung once dwell has elapsed', () => {
    expect(decide(3.3, 0, true).level).toBe(50);
    expect(decide(3.3, 50, true).level).toBe(180);
    expect(decide(3.3, 180, true).level).toBe(400);
  });

  it('waits for the dwell before stepping up', () => {
    const d = decide(3.3, 50, false);
    expect(d.level).toBe(50);
    expect(d.reason).toBe('restore_wait_dwell');
    expect(d.changed).toBe(false);
  });

  it('stays at the max rung', () => {
    const d = decide(3.3, 400, true);
    expect(d.level).toBe(400);
    expect(d.reason).toBe('at_max');
    expect(d.changed).toBe(false);
  });
});

describe('decideBatteryChargeLevel — hysteresis band', () => {
  it('holds inside [restore, reduce]', () => {
    const d = decide(3.45, 180, true);
    expect(d.level).toBe(180);
    expect(d.reason).toBe('hold');
    expect(d.changed).toBe(false);
  });
});

describe('decideBatteryChargeLevel — defensive', () => {
  it('falls back to [0] when no levels are configured', () => {
    const d = decideBatteryChargeLevel(
      { maxCellVoltage: 3.7, currentLevel: 0, dwellElapsed: true },
      { ...policy, currentLevels: [] },
    );
    expect(d.level).toBe(0);
  });
});

describe('repeatAfterMs', () => {
  it('doubles from 5 seconds to an hour, and stays there', () => {
    expect([1, 2, 3, 4].map(repeatAfterMs)).toEqual([5000, 10_000, 20_000, 40_000]);
    expect([10, 11, 100, 5000].map(repeatAfterMs)).toEqual([2_560_000, 3_600_000, 3_600_000, 3_600_000]);
  });
});

describe('stillOwn', () => {
  // 400 A shown; 180, 50, 0 and 50 A sent since.
  const own = [400, 180, 50, 0, 50];

  it.each([
    ['nothing sent has shown yet', 400, false, own],
    ['one of them shows: the ones before it are gone', 180, false, [180, 50, 0, 50]],
    ['some were never shown', 0, false, [0, 50]],
    ['the first of two equal ones is assumed', 50, false, [50, 0, 50]],
    ['a fraction off is the same current', 180.4, false, [180, 50, 0, 50]],
    ['somebody else\'s value rules out nothing', 100, false, own],
    ['nothing can come any more', 180, true, [180]],
    ['nothing can come any more, somebody else\'s value', 100, true, own],
  ])('%s', (_name, registerA, isSettled, expected) => {
    expect(stillOwn(own, registerA, isSettled)).toEqual(expected);
  });
});

describe('checkRaise', () => {
  const raise = (over = {}) => ({ fromLevel: 180, registerA: 180, changedAt: 't0', sent: 1, stood: false, lost: false, ...over });

  it.each([
    ['the register followed', raise(), 400, 't1', null],
    ['somebody set another value', raise(), 100, 't1', null],
    ['somebody set another value after it was lost', raise({ lost: true }), 100, 't1', null],
    ['it changed and came back unseen', raise(), 180, 't1', null],
    ['it has not moved so far', raise(), 180, 't0', raise({ stood: true })],
    ['an outage after it stood still: taken for lost', raise({ stood: true }), null, undefined, raise({ stood: true, lost: true })],
    ['an outage before anybody looked', raise(), null, undefined, raise()],
    ['it is back from an outage after it was lost', raise({ lost: true }), 180, 't1', raise({ stood: true, lost: true })],
    ['Home Assistant does not say when it changed', raise({ changedAt: undefined }), 180, undefined, raise({ changedAt: undefined, stood: true })],
  ])('%s', (_name, open, registerA, changedAt, expected) => {
    expect(checkRaise(open, registerA, changedAt, false)).toEqual(expected);
  });

  it.each([
    ['it stood still for more than a minute: lost', raise({ stood: true }), 180, 't0', true, raise({ stood: true, lost: true })],
    ['only last_changed moved, after it stood still: open', raise({ stood: true }), 180, 't1', false, raise({ stood: true })],
    ['the same more than a minute after the call: lost', raise({ stood: true }), 180, 't1', true, raise({ stood: true, lost: true })],
    ['it followed late', raise({ stood: true }), 400, 't1', true, null],
    ['nobody looked before it moved', raise(), 180, 't1', true, null],
  ])('%s', (_name, open, registerA, changedAt, isMinuteOver, expected) => {
    expect(checkRaise(open, registerA, changedAt, isMinuteOver)).toEqual(expected);
  });
});
