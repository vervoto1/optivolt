// @ts-nocheck
import { describe, it, expect } from 'vitest';
import { chargesEvAt, evSlotsWithoutFreePlan, followedEvSlots, plannedEvSoc } from '../../lib/ev-follow-plan.ts';

const Q = 15 * 60_000;
const T0 = Date.parse('2026-12-21T23:00:00Z');

/** Rows from `start` (in quarters after T0); `on` are the quarters after T0 in which the car charges. */
const rowsOf = (on, { start = 0, length = 24, forecast = [], from = 50, perSlot = 3 } = {}) => {
  let soc = from;
  return Array.from({ length }, (_, i) => {
    const q = start + i;
    const charges = on.includes(q) || forecast.includes(q);
    if (charges) soc += perSlot;
    return {
      timestampMs: T0 + q * Q, ev_charge: charges ? 11040 : 0, ev_soc_percent: soc,
      ...(forecast.length && q >= Math.min(...forecast) ? { priceForecast: true } : {}),
    };
  });
};
const planOf = (on, opts = {}) => ({ cfg: { stepSize_m: 15, ev: { evInitialSoc_percent: opts.from ?? 50 } }, rows: rowsOf(on, opts) });
const cfgOf = (importPrice, ev = {}) => ({
  stepSize_m: 15, importPrice, ev: { evMaxChargePower_W: 11040, evDepartureSlot: importPrice.length, ...ev },
});
const FLAT = Array(24).fill(20);
const follow = (last, wanted, { price = FLAT, ev, start = 0, lastOpts, forecast } = {}) =>
  followedEvSlots(planOf(last, lastOpts), rowsOf(wanted, { start, forecast }), cfgOf(price, ev));

describe('plannedEvSoc', () => {
  it('reads the level along the plan, in between its quarters too', () => {
    const plan = planOf([1, 2]);
    expect(plannedEvSoc(plan, T0 - Q)).toBe(50);
    expect(plannedEvSoc(plan, T0 + Q)).toBe(50);
    expect(plannedEvSoc(plan, T0 + 1.5 * Q)).toBeCloseTo(51.5);
    expect(plannedEvSoc(plan, T0 + 2 * Q)).toBeCloseTo(53);
    expect(plannedEvSoc(plan, T0 + 10 * Q)).toBeCloseTo(56);
  });

  it('stops where the plan no longer knows the level', () => {
    const plan = planOf([1]);
    plan.rows[3].ev_soc_percent = null;
    expect(plannedEvSoc(plan, T0 + 10 * Q)).toBe(53);
  });

  it('knows nothing without a car in the plan', () => {
    expect(plannedEvSoc({ cfg: { stepSize_m: 15 }, rows: [] }, T0)).toBeNaN();
  });
});

describe('chargesEvAt', () => {
  it('looks at published-price quarters only', () => {
    const plan = planOf([1], { forecast: [5] });
    expect([0, 1, 2, 5, 99].map(q => chargesEvAt(plan, T0 + q * Q))).toEqual([false, true, false, false, false]);
  });
});

describe('followedEvSlots', () => {
  it('puts the car back in the quarters of the last plan', () => {
    expect(follow([4, 5, 6], [8, 9, 10])).toEqual([4, 5, 6]);
  });

  it('lines the plans up by time, and forgets the quarters that have passed', () => {
    expect(follow([0, 1, 2, 3], [5, 6], { start: 2 })).toEqual([0, 1]);
  });

  it('has nothing to say when the plans agree, or when either has no quarter for the car', () => {
    expect(follow([4, 5], [4, 5])).toBeNull();
    expect(follow([], [4, 5])).toBeNull();
    expect(follow([4, 5], [])).toBeNull();
  });

  it('drops a quarter at the end of a block, the dearest first and else the last', () => {
    expect(follow([4, 5, 6, 10, 11, 12], [4, 5, 10, 11, 12])).toEqual([4, 5, 6, 10, 11]);
    const price = [...FLAT];
    price[4] = price[5] = price[6] = 25;
    expect(follow([4, 5, 6, 10, 11, 12], [4, 5, 10, 11, 12], { price })).toEqual([4, 5, 10, 11, 12]);
  });

  it('makes no hole in a block, not even at its dearest quarter', () => {
    const price = [...FLAT];
    price[5] = 22;
    expect(follow([4, 5, 6, 10, 11, 12], [4, 6, 10, 11, 12], { price })).toEqual([4, 5, 6, 10, 11]);
  });

  it('never drops the running quarter', () => {
    const price = [...FLAT];
    price[0] = 60;
    expect(follow([0, 1, 2], [1, 2], { price })).toEqual([0, 1]);
  });

  it('adds a quarter beside a block, the cheapest one', () => {
    const price = [...FLAT];
    price[7] = 19;
    expect(follow([4, 5, 6], [4, 5, 6, 12])).toEqual([3, 4, 5, 6]);
    expect(follow([4, 5, 6], [4, 5, 6, 12], { price })).toEqual([4, 5, 6, 7]);
  });

  it('does not begin the running quarter for a block that has just ended', () => {
    expect(follow([1, 2], [0, 1, 2])).toEqual([1, 2, 3]);
  });

  it('adds nothing outside the window, above the price limit or on a forecast day', () => {
    const ev = { evStartSlot: 4, evDepartureSlot: 7 };
    expect(follow([4, 5, 6], [2, 4, 5, 6], { ev })).toBeNull();
    const price = [...FLAT];
    price[3] = 41;
    price[7] = 40;
    expect(follow([4, 5, 6], [4, 5, 6, 12], { price, ev: { evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: 40 } })).toEqual([4, 5, 6, 7]);
    price[7] = 41;
    expect(follow([4, 5, 6], [4, 5, 6, 12], { price, ev: { evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: 40 } })).toBeNull();
    expect(follow([1, 2], [1, 2, 0], { forecast: [3, 4] })).toBeNull();
  });

  it('keeps tonight\'s quarters when the new plan would rather wait for a forecast day', () => {
    expect(follow([4, 5, 6], [], { forecast: [20, 21, 22] })).toEqual([4, 5, 6]);
    // Less is needed than before: only that much is kept.
    expect(follow([4, 5, 6], [], { forecast: [20, 21] })).toEqual([4, 5]);
  });
});

describe('evSlotsWithoutFreePlan', () => {
  // One quarter puts 3 % in the car, as in the rows.
  const ev = { evInitialSoc_percent: 71, evTargetSoc_percent: 80, evBatteryCapacity_Wh: 11040 / 4 / 0.03, evChargeEfficiency_percent: 100 };
  const slots = (last, firm, extra = {}, price = FLAT) => evSlotsWithoutFreePlan(planOf(last), rowsOf(firm), cfgOf(price, { ...ev, ...extra }), 3);

  it('takes the number from the plan on published prices and the quarters from the last plan', () => {
    expect(slots([4, 5, 6], [8, 9, 10])).toEqual([4, 5, 6]);
    expect(slots([4, 5, 6], [8, 9])).toEqual([4, 5]);
    expect(slots([4, 5, 6], [8, 9, 10, 11])).toEqual([3, 4, 5, 6]);
  });

  it('takes those of the plan on published prices when they are more than the limit cheaper', () => {
    // Two quarters of 2.76 kWh: 0.5 ct/kWh saves 2.76 cents, 0.6 saves 3.3.
    const cheaper = (by) => FLAT.map((p, t) => (t === 8 || t === 9 ? p - by : p));
    expect(slots([4, 5], [8, 9], {}, cheaper(0.5))).toEqual([4, 5]);
    expect(slots([4, 5], [8, 9], {}, cheaper(0.6))).toEqual([8, 9]);
  });

  it('takes those of the plan on published prices when they are the same or the last plan has none', () => {
    expect(slots([4, 5], [4, 5])).toEqual([4, 5]);
    expect(slots([], [4, 5])).toEqual([4, 5]);
  });

  it('keeps what the last plan chose, as far as needed, when the charge may wait for a forecast day', () => {
    // The plan on published prices charges it all, or nothing at all: it knows no later day.
    for (const firm of [[8, 9, 10], []]) {
      expect(slots([5], firm, { evDeferToForecast: true })).toEqual([5]);
      expect(slots([], firm, { evDeferToForecast: true })).toEqual([]);
      expect(slots([4, 5, 6, 7], firm, { evDeferToForecast: true })).toEqual([4, 5, 6]);
    }
  });
});

describe('buildLP: a begun quarter and fixed quarters', async () => {
  const { buildLP } = await import('../../lib/build-lp.ts');
  const lp = (ev, extra = {}) => buildLP({
    load_W: Array(4).fill(500), pv_W: Array(4).fill(0), importPrice: [30, 20, 20, 20], exportPrice: Array(4).fill(5),
    ...extra,
    ev: {
      evMinChargePower_W: 11040, evMaxChargePower_W: 11040, evBatteryCapacity_Wh: 75000, evInitialSoc_percent: 70,
      evTargetSoc_percent: 80, evDepartureSlot: 4, evChargeEfficiency_percent: 94, ...ev,
    },
  });

  it('asks for the begun quarter, but softly', () => {
    const text = lp({ evSlotBegun: true });
    expect(text).toContain(' c_ev_begun: ev_on_0 + ev_begun_shortfall >= 1');
    expect(text).toContain(' ev_begun_shortfall >= 0');
    expect(text).toMatch(/ \+ \d+\S* ev_begun_shortfall/);
  });

  it('leaves it out above the price limit', () => {
    expect(lp({ evSlotBegun: true, evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: 25 })).not.toContain('begun');
    expect(lp({ evSlotBegun: true, evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: 30 })).toContain('c_ev_begun');
  });

  it('fixes the published-price quarters, and leaves the forecast ones free', () => {
    const fixed = text => text.split('\n').filter(l => l.includes('c_ev_fixed'));
    expect(fixed(lp({ evFixedSlots: [1, 3] }))).toEqual([
      ' c_ev_fixed_0: ev_on_0 = 0', ' c_ev_fixed_1: ev_on_1 = 1', ' c_ev_fixed_2: ev_on_2 = 0', ' c_ev_fixed_3: ev_on_3 = 1',
    ]);
    expect(fixed(lp({ evFixedSlots: [1], evDeferToForecast: true }, { firmSlots: 2 }))).toHaveLength(2);
    expect(lp({})).toBe(lp({ evSlotBegun: false, evFixedSlots: undefined }));
  });
});
