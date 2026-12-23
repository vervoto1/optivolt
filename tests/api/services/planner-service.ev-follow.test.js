// @ts-nocheck
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';

// A new plan every five minutes must not make the car stop and start: it finishes the
// quarter it began, and it stays with the quarters of the last plan unless moving saves
// real money or is needed. Real solver and real config builder; persistence, the inverter
// and Home Assistant are fakes. The solver is wrapped to see every LP and its options.
const solver = vi.hoisted(() => ({ solves: [], hook: null, created: 0 }));

vi.mock('../../../vendor/highs-build/highs.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    default: async (opts) => {
      const instance = await actual.default(opts);
      solver.created++;
      return {
        solve(lp, options) {
          solver.solves.push({ lp, options });
          return solver.hook?.({ instance, lp, options }) ?? instance.solve(lp, options);
        },
      };
    },
  };
});
vi.mock('../../../api/services/settings-store.ts');
vi.mock('../../../api/services/data-store.ts');
vi.mock('../../../api/services/vrm-refresh.ts');
vi.mock('../../../api/services/mqtt-service.ts');
vi.mock('../../../api/services/plan-history-store.ts');
vi.mock('../../../api/services/ha-client.ts');
vi.mock('../../../api/services/pv-curtailment.ts');

import { wireUpdateSettings } from '../helpers/settings-store-mock.js';
import { wireUpdateData } from '../helpers/data-store-mock.js';

const Q = 15 * 60_000;
const MIN = 60_000;
const MIDNIGHT = Date.parse('2026-12-21T23:00:00Z'); // 00:00 CET, 22 December
const at = (h, m = 0) => MIDNIGHT + (h * 60 + m) * MIN;
const iso = ms => new Date(ms).toISOString();
const PER_SLOT = 11040 * 0.25 * 0.94 / 75000 * 100; // % of the car per quarter

let settings, prices, load, house, computePlan, getLastPlan, planAndMaybeWrite, setDynamicEssSchedule;

const series = (f, hours = 24) => ({ start: iso(MIDNIGHT), step: 15, values: Array.from({ length: hours * 4 }, (_, i) => f(i / 4)) });
const data = () => ({
  load: series(() => load, 72), pv: series(() => 0, 72),
  importPrice: series(h => prices(Math.floor(h))), exportPrice: series(h => prices(Math.floor(h))),
  soc: { value: house.battery, timestamp: iso(Date.now()) },
  ...(settings.extendedHorizon ? {
    priceForecast: { fetchedAt: iso(at(0)), publishedEnd: iso(at(24)), region: 'NL', series: series(h => house.forecast(h), 72) },
  } : {}),
});

/** Plan at `ms`, with the car showing `soc` since `readAt`. */
async function plan(ms, soc, readAt = ms) {
  vi.setSystemTime(ms);
  Object.assign(house, { soc: String(soc), readAt });
  solver.solves.length = 0;
  return computePlan();
}
const quarters = p => p.rows.filter(r => r.ev_charge > 0 && !r.priceForecast)
  .map(r => new Date(r.timestampMs).toLocaleTimeString('nl-NL', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit' }));
const between = (h1, m1, h2, m2) => Array.from({ length: (at(h2, m2) - at(h1, m1)) / Q }, (_, i) => iso(at(h1, m1) + i * Q + 3600_000).slice(11, 16));
const lpWasFixed = () => solver.solves.some(s => s.lp.includes('c_ev_fixed_'));

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.clearAllMocks();
  solver.hook = null;
  settings = {
    stepSize_m: 15, batteryCapacity_Wh: 20000, minSoc_percent: 10, maxSoc_percent: 100,
    maxChargePower_W: 4000, maxDischargePower_W: 4000, maxGridImport_W: 18000, maxGridExport_W: 5000,
    chargeEfficiency_percent: 95, dischargeEfficiency_percent: 95, batteryCost_cent_per_kWh: 1, idleDrain_W: 0,
    terminalSocValuation: 'zero', terminalSocCustomPrice_cents_per_kWh: 0,
    dataSources: { load: 'vrm', pv: 'vrm', prices: 'api', soc: 'api' }, rebalanceEnabled: false, rebalanceHoldHours: 1,
    haUrl: 'http://ha.local:8123', haToken: 't',
    evEnabled: true, evSocSensor: 'car.level', evPlugSensor: 'car.plug', evTargetSocEntity: 'car.limit',
    evMinChargeCurrent_A: 16, evMaxChargeCurrent_A: 16, evChargePhases: 3, evBatteryCapacity_kWh: 75,
    evTargetSoc_percent: 80, evChargeEfficiency_percent: 94, evDepartureTime: '09:00', evDepartureDay: 'today', evMaxPlanAgeSeconds: 1800,
  };
  house = { battery: 10, plug: 'on', soc: '50', limit: '80', readAt: 0, forecast: () => 8 };
  prices = h => (h >= 1 && h < 6 ? 20 : 30);
  load = 500;
  // Every test starts with a planner that has no last plan, so the fakes are loaded anew too.
  const settingsStore = await import('../../../api/services/settings-store.ts');
  settingsStore.loadSettings.mockImplementation(async () => structuredClone(settings));
  settingsStore.saveSettings.mockResolvedValue();
  wireUpdateSettings(settingsStore);
  const dataStore = await import('../../../api/services/data-store.ts');
  dataStore.loadData.mockImplementation(async () => data());
  dataStore.saveData.mockResolvedValue();
  wireUpdateData(dataStore);
  (await import('../../../api/services/plan-history-store.ts')).savePlanSnapshot.mockResolvedValue();
  ({ setDynamicEssSchedule } = await import('../../../api/services/mqtt-service.ts'));
  setDynamicEssSchedule.mockResolvedValue();
  const { fetchHaEntityState } = await import('../../../api/services/ha-client.ts');
  fetchHaEntityState.mockImplementation(async ({ entityId }) => {
    if (house.down) throw house.down === true ? new Error('502') : house.down;
    return { state: { 'car.level': house.soc, 'car.plug': house.plug, 'car.limit': house.limit }[entityId], attributes: {}, last_updated: iso(house.readAt) };
  });
  for (const method of ['log', 'warn', 'error']) vi.spyOn(console, method).mockImplementation(() => {});
  ({ computePlan, getLastPlan, planAndMaybeWrite } = await import('../../../api/services/planner-service.ts'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the plan of the home battery is that of 0.7.91', () => {
  // sha256 of every LP and its options, recorded by running this test on v0.7.91 (05a8700).
  const fingerprint = () => solver.solves.map(({ lp, options }) => createHash('sha256').update(`${lp}\n${JSON.stringify(options)}`).digest('hex').slice(0, 16));
  const horizons = {
    'published prices': undefined,
    'with forecast days': { mode: 'on', extraDays: 1, forecastUrl: 'http://x', region: 'NL', importVat_percent: 21, riskMargin_cents_per_kWh: 1, refreshMinutes: 60 },
  };

  const RECORDED = {
    'published prices': {
      'unplugged': ['adad4f99883ee241', '8fd62506590a18ae'],
      'at the target': ['f630d14a75c92b61'],
      'above the target': ['0a16d36eea2bf892'],
      'car charging switched off': ['62602f51c6769a9e'],
    },
    'with forecast days': {
      'unplugged': ['adad4f99883ee241', '321fb6dc70dc44de', '8fd62506590a18ae'],
      'at the target': ['f630d14a75c92b61', '84e25fa4ca5e5154'],
      'above the target': ['0a16d36eea2bf892', '1d1ea89af85edb85'],
      'car charging switched off': ['62602f51c6769a9e', 'e296bbefec7f8dd2'],
    },
  };

  it.each(Object.keys(horizons))('no car, or nothing to charge, right after a plan that charged the car: %s', async (name) => {
    if (horizons[name]) settings.extendedHorizon = horizons[name];
    prices = h => 14 + 1.21 * (h >= 1 && h < 6 ? 5 : 8 + (h % 7));
    house.forecast = h => (Math.floor(h) % 24 >= 1 && Math.floor(h) % 24 < 6 ? 5 : 8 + (Math.floor(h) % 24 % 7));
    const seen = {};
    const record = (what) => { seen[what] = fingerprint(); };
    expect((await plan(at(1, 1), 50)).rows[0].ev_charge).toBeGreaterThan(0);
    house.plug = 'off';
    await plan(at(1, 6), 51);
    record('unplugged');
    house.plug = 'on';
    await plan(at(1, 11), 52);
    await plan(at(1, 16), 80);
    record('at the target');
    await plan(at(1, 21), 81);
    record('above the target');
    settings.evEnabled = false;
    await plan(at(1, 26), 52);
    record('car charging switched off');
    expect(seen).toEqual(RECORDED[name]);
  });
});

describe('a quarter that was begun is finished', () => {
  // 13 quarters are needed at 01:00 and the cheap block has 12 left from 01:00 to 04:00, so the
  // running quarter is the dear one that a new plan would like to be rid of.
  beforeEach(() => { prices = h => (h === 0 ? 26 : h < 4 ? 20 : 50); });
  const begin = () => plan(at(0, 45), 80 - 12.4 * PER_SLOT);

  it('charges on when the level has risen, and counts the quarter once', async () => {
    const first = await begin();
    expect(quarters(first)).toEqual(between(0, 45, 4, 0));
    // Ten minutes later 2.3 % is in the car. That is part of this quarter, not one less to charge.
    const second = await plan(at(0, 55), 80 - 12.4 * PER_SLOT + PER_SLOT * 10 / 15);
    expect(quarters(second)).toEqual(between(0, 45, 4, 0));
  });

  it('plans whole quarters while the car charges: with a part of one the solver can need half a minute', async () => {
    await begin();
    const p = await plan(at(0, 55), 80 - 12.4 * PER_SLOT + PER_SLOT * 10 / 15);
    const { evInitialSoc_percent } = p.cfg.ev;
    expect((80 - evInitialSoc_percent) / PER_SLOT).toBeCloseTo(13, 6);
    expect(p.rows.filter(r => r.ev_charge > 0).every(r => r.ev_charge === 11040)).toBe(true);
    expect(p.rows.find(r => r.ev_target_met != null).ev_target_met).toBe(true);
  });

  it('charges on when the level jumps and the quarter is no longer needed', async () => {
    await begin();
    const jumped = await plan(at(0, 50), 80 - 10.4 * PER_SLOT);
    expect(quarters(jumped)[0]).toBe('00:45');
    // The next quarter follows from the new level.
    expect(quarters(jumped).length).toBeLessThan(13);
  });

  it('takes a reading for ten minutes old at most: the car reports that often', async () => {
    await plan(at(1, 0), 50);
    // Nine minutes of charging before 01:15 are added, not all fifteen: that leaves nine quarters, not eight.
    expect(quarters(await plan(at(1, 16), 50, at(0, 0)))).toHaveLength(9);
  });

  it('ends at the target, so that the charger still stops there', async () => {
    expect(quarters(await plan(at(1, 0), 75))).toEqual(['01:00', '01:15']);
    // 79 % was read nine minutes before 01:15, so by the plan it is past 80 % there.
    const p = await plan(at(1, 16), 79, at(1, 6));
    expect(p.rows[0].ev_charge).toBeGreaterThan(0);
    expect(p.rows[0].ev_soc_percent).toBeCloseTo(80, 3);
    expect(p.rows[0].ev_plan_mode).toBe('planned');
  });

  it('gives way when the house needs the grid connection', async () => {
    await begin();
    load = 12000;
    const p = await plan(at(0, 50), 40);
    expect(p.result.Status).toBe('Optimal');
    expect(p.rows[0].ev_charge).toBe(0);
  });

  it('copes with a car that is almost empty', async () => {
    await plan(at(0, 45), 1);
    const p = await plan(at(0, 58), 1);
    expect(p.result.Status).toBe('Optimal');
    expect(quarters(p)[0]).toBe('00:45');
  });

  it('says so in the schedule for the inverter: the home battery does not feed the car', async () => {
    vi.setSystemTime(at(0, 45));
    load = 1500;
    house.battery = 40;
    Object.assign(house, { soc: String(80 - 12.4 * PER_SLOT), readAt: at(0, 45) });
    await planAndMaybeWrite({ writeToVictron: true });
    vi.setSystemTime(at(0, 50));
    Object.assign(house, { soc: String(80 - 10.4 * PER_SLOT), readAt: at(0, 50) });
    await planAndMaybeWrite({ writeToVictron: true, forceWrite: true });
    const written = setDynamicEssSchedule.mock.calls.at(-1)[0][0];
    expect(written).toMatchObject({ timestampMs: at(0, 45), g2ev: 11040, b2ev: 0 });
    expect(written.dess).toEqual(getLastPlan().rows[0].dess);
  });

  it.each([
    ['the target is reached', () => { house.soc = '80'; }],
    ['the car is unplugged', () => { house.plug = 'off'; }],
    ['car charging is switched off', () => { settings.evEnabled = false; }],
  ])('but not when %s', async (_name, change) => {
    await begin();
    vi.setSystemTime(at(0, 50));
    change();
    expect(quarters(await computePlan())).toEqual([]);
  });

  it('but not above the price limit', async () => {
    Object.assign(settings, { evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: 27 });
    await begin();
    prices = h => (h === 0 ? 28 : h < 4 ? 20 : 50);
    expect(quarters(await plan(at(0, 50), 45))[0]).toBe('01:00');
  });
});

describe('while the car cannot be read', () => {
  beforeEach(() => { prices = h => (h >= 1 && h < 6 ? 20 : 50); });
  const unread = [
    ['its level is unknown', () => { house.soc = 'unknown'; }],
    ['the plug is unavailable', () => { house.plug = 'unavailable'; }],
    ['Home Assistant does not answer', () => { house.down = true; }],
  ];

  it.each(unread)('%s: it is taken to charge as planned', async (_name, change) => {
    await plan(at(1, 0), 50);
    const before = quarters(getLastPlan());
    change();
    for (const m of [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]) {
      vi.setSystemTime(at(1, m));
      if (house.soc !== 'unknown') Object.assign(house, { soc: String(50 + m / 15 * PER_SLOT), readAt: at(1, m) });
      expect(quarters(await computePlan())[0]).toBe(`01:${String(Math.floor(m / 15) * 15).padStart(2, '0')}`);
    }
    // At 01:45 it has had three quarters, whether that was read or not.
    expect(quarters(getLastPlan())).toHaveLength(before.length - 3);
    expect(quarters(getLastPlan()).at(-1)).toBe(before.at(-1));
  });

  it.each(unread)('%s: without a last plan there is no car, as before', async (_name, change) => {
    change();
    vi.setSystemTime(at(1, 0));
    expect(quarters(await computePlan())).toEqual([]);
  });

  it('an error that is not an Error is reported too', async () => {
    await plan(at(1, 0), 50);
    house.down = 'gone';
    vi.setSystemTime(at(1, 5));
    expect(quarters(await computePlan())[0]).toBe('01:00');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('taken to charge as planned'), 'gone');
  });

  it('it is not charged past its target', async () => {
    await plan(at(1, 0), 78);
    house.soc = 'unknown';
    for (const m of [10, 20, 30, 40]) {
      vi.setSystemTime(at(1, m));
      await computePlan();
    }
    expect(quarters(getLastPlan())).toEqual([]);
  });
});

describe('the quarters of the last plan', () => {
  const CHEAP = between(1, 0, 3, 15); // 9 quarters for 30 %
  /** At 00:10 the car is planned from 01:00; then `change` happens, and at 00:15 there is a new plan. */
  const replan = async (change = () => {}) => {
    expect(quarters(await plan(at(0, 10), 50))).toEqual(CHEAP);
    change();
    return plan(at(0, 15), house.soc);
  };

  it('stay when another hour becomes a little cheaper', async () => {
    const moved = await replan(() => { prices = h => (h === 4 || h === 5 ? 19.9 : h >= 1 && h < 6 ? 20 : 30); });
    expect(quarters(moved)).toEqual(CHEAP);
    expect(lpWasFixed()).toBe(true);
  });

  it('move when that saves real money', async () => {
    const moved = await replan(() => { prices = h => (h === 4 || h === 5 ? 15 : h >= 1 && h < 6 ? 20 : 30); });
    expect(quarters(moved)).toEqual(expect.arrayContaining(between(4, 0, 6, 0)));
  });

  it('get one beside them when the car needs more, and one less at the end when it needs less', async () => {
    expect(quarters(await replan(() => { house.soc = '46'; }))).toEqual(between(1, 0, 3, 30));
    expect(quarters(await plan(at(0, 20), 53))).toEqual(between(1, 0, 3, 0));
  });

  it('are not solved for again when the new plan has the same ones', async () => {
    expect(quarters(await replan())).toEqual(CHEAP);
    expect(lpWasFixed()).toBe(false);
  });

  it('give way when they would miss the target', async () => {
    // The ready-by time is the same, but the prices, and with them the plan, now end earlier.
    prices = h => (h >= 6 && h < 9 ? 20 : 30);
    expect(quarters(await plan(at(0, 10), 50))[0]).toBe('06:00');
    Object.assign(settings, { evDepartureTime: '09:00' });
    house.soc = '20';
    const more = await plan(at(0, 15), 20);
    expect(more.rows.find(r => r.ev_target_met != null)).toMatchObject({ ev_target_met: true });
    expect(quarters(more)).toEqual(expect.arrayContaining(between(6, 0, 9, 0)));
  });

  // 04:00 to 06:00 is a little cheaper now: too little to move for, but a plan from scratch takes it.
  const cheaper = () => { prices = h => (h === 4 || h === 5 ? 19.9 : h >= 1 && h < 6 ? 20 : 30); };

  it.each([
    ['a setting changed', () => { settings.evChargeEfficiency_percent = 93; }],
    ['the target changed', () => { house.limit = '85'; }],
    ['the ready-by time changed', () => { settings.evDepartureTime = '08:00'; }],
    ['the last plan is too old', () => { settings.evMaxPlanAgeSeconds = 1800; }, at(0, 41)],
  ])('do not count when %s: the plan is made from scratch', async (_name, change, when = at(0, 15)) => {
    await plan(at(0, 10), 50);
    cheaper();
    change();
    const followed = await plan(when, 50);
    expect(lpWasFixed()).toBe(false);
    expect(solver.solves[0].lp).toContain(` = ${50 / 100 * 75000}\n`); // the level as it was read
    expect(quarters(followed)).toEqual(expect.arrayContaining(between(4, 0, 6, 0)));
  });

  it.each([
    ['is not solved in time', () => ({ Status: 'Time limit reached', ObjectiveValue: 0, Columns: {} })],
    ['has no solution', () => ({ Status: 'Infeasible', Columns: {} })],
    ['throws', () => { throw new Error('wasm trap'); }],
  ])('are dropped when the plan with them %s', async (_name, answer) => {
    const moved = await replan(() => {
      cheaper();
      solver.hook = ({ lp }) => (lp.includes('c_ev_fixed_') ? answer() : undefined);
    });
    expect(moved.result.Status).toBe('Optimal');
    expect(getLastPlan()).toBe(moved);
    expect(quarters(moved)).toEqual(expect.arrayContaining(between(4, 0, 6, 0)));
  });
});

describe('the car\'s level in a plan that follows the last one', () => {
  const met = p => p.rows.find(r => r.ev_target_met != null).ev_target_met;

  it('is the one that was read while the car does not charge and the charge is not up to the deadline', async () => {
    await plan(at(0, 10), 50.5);
    const p = await plan(at(0, 15), 50.5);
    expect(p.cfg.ev.evInitialSoc_percent).toBe(50.5);
  });

  it('lets the car follow for every whole target, whatever the size of its battery', async () => {
    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');
    vi.setSystemTime(at(1, 1));
    const lost = [];
    for (const evBatteryCapacity_kWh of [40, 57.5, 75, 100]) {
      for (let target = 1; target <= 100; target++) {
        Object.assign(settings, { evBatteryCapacity_kWh });
        Object.assign(house, { soc: '0', limit: String(target), readAt: at(1, 1) });
        const { cfg, evDeadlineMs, evReadAtMs } = await getSolverInputs();
        const lastPlan = { cfg, rows: [], computedAtMs: at(1, 1), evDeadlineMs, evReadAtMs, settings: structuredClone(settings) };
        if ((await getSolverInputs({ lastPlan })).followedPlan !== lastPlan) lost.push([evBatteryCapacity_kWh, target]);
      }
    }
    expect(lost).toEqual([]);
  });

  // Eight quarters are left at 07:00. The real level rises by one PER_SLOT per quarter and is read as a whole percent.
  it.each([6.6, 7.5, 7.9])('does not call a charge of %s of the last 8 quarters too late', async (needed) => {
    prices = () => 30;
    const seen = [];
    for (let m = 0; m < 110; m += 5) {
      const read = m - m % 10;
      const level = Math.round(80 - (needed - read / 15) * PER_SLOT);
      if (level >= 80) break;
      seen.push(met(await plan(at(7, m), level, at(7, read))));
      expect(quarters(getLastPlan())[0]).toBe(iso(at(7, m - m % 15) + 3600_000).slice(11, 16));
    }
    expect(seen.length).toBeGreaterThan(18);
    expect(seen).toEqual(seen.map(() => true));
  });

  it('counts on whole quarters without a deadline, and with an old one that has passed', async () => {
    for (const evDepartureTime of ['', '2026-12-21T09:00']) {
      settings.evDepartureTime = evDepartureTime;
      await plan(at(1, 0), 78);
      const { evInitialSoc_percent } = (await plan(at(1, 5), 78.6)).cfg.ev;
      expect((80 - evInitialSoc_percent) / PER_SLOT).toBeCloseTo(1, 6);
    }
  });

  it('is the one that was read when the car takes more than the grid connection', async () => {
    // The battery has to help then: another whole quarter makes the solver ten times slower, or does not fit.
    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');
    vi.setSystemTime(at(1, 0));
    Object.assign(house, { soc: '60', readAt: at(1, 0) });
    const levelWith = async (maxGridImport_W) => {
      settings.maxGridImport_W = maxGridImport_W;
      const { cfg, evDeadlineMs, evReadAtMs } = await getSolverInputs();
      const rows = [{ timestampMs: at(1, 0), ev_charge: 11040, ev_soc_percent: 60 + PER_SLOT, ev_plan_mode: 'planned' }];
      const next = await getSolverInputs({ lastPlan: { cfg, rows, computedAtMs: at(1, 0), evDeadlineMs, evReadAtMs, settings: structuredClone(settings) } });
      expect(next.cfg.ev.evSlotBegun).toBe(true);
      return next.cfg.ev.evInitialSoc_percent;
    };
    expect(await levelWith(11000)).toBe(60);
    expect(await levelWith(11040)).toBeCloseTo(80 - 6 * PER_SLOT, 6);
  });

  it('still says so when the charge does not fit', async () => {
    prices = () => 30;
    await plan(at(7, 0), Math.round(80 - 9 * PER_SLOT));
    const p = await plan(at(7, 5), Math.round(80 - 9 * PER_SLOT));
    expect(met(p)).toBe(false);
    expect(quarters(p)).toEqual(between(7, 0, 9, 0));
  });
});

describe('the minimum level', () => {
  /** Charge from `soc` at 17:00, dear now and cheap in the night, until 18:00; returns the level then. */
  async function evening(soc) {
    let shown = [Math.floor(soc), at(17)];
    for (let m = 0; m < 60; m += 5) {
      const p = await plan(at(17, m), ...shown);
      if (p.rows[0].ev_charge > 0) soc += PER_SLOT / 3;
      if (m % 10 === 5) shown = [Math.floor(soc), at(17, m + 5)];
    }
    return soc;
  }

  beforeEach(() => { prices = h => (h >= 19 ? 20 : 45); });

  it.each([38.4, 36.2, 31.7])('from %s %: the dear charge ends when it reads as reached', async (soc) => {
    Object.assign(settings, { evMinSoc_percent: 40, evDepartureTime: '' });
    const reached = await evening(soc);
    expect(reached).toBeGreaterThanOrEqual(40);
    // The first reading of 40 % ends it, also halfway a quarter.
    expect(reached).toBeLessThan(40 + PER_SLOT / 3);
  });

  it('is the one for a car that waits for a forecast day too', async () => {
    settings.extendedHorizon = { mode: 'on', extraDays: 1, forecastUrl: 'http://x', region: 'NL', importVat_percent: 21, riskMargin_cents_per_kWh: 1, refreshMinutes: 60 };
    settings.evDepartureTime = '';
    const market = h => (h >= 24 ? 5 : h >= 19 ? 15 : 30 + (h % 7));
    prices = h => 14 + 1.21 * market(h);
    house.forecast = h => market(Math.floor(h));
    const reached = await evening(18.4);
    expect(reached).toBeGreaterThanOrEqual(20);
    expect(reached).toBeLessThan(20 + PER_SLOT / 3);
  });

  it('is not left for a reading that says less than the plan counted on', async () => {
    Object.assign(settings, { evMinSoc_percent: 40, evDepartureTime: '' });
    await plan(at(17, 0), 38);
    // By the plan it is past 40 % now, but it does not read so.
    expect((await plan(at(17, 16), 39, at(17, 6))).rows[0]).toMatchObject({ ev_plan_mode: 'min_soc' });
  });
});

describe('a car that can\'t be read for long', () => {
  beforeEach(() => { prices = h => (h >= 1 && h < 6 ? 20 : 50); });
  const unread = [
    ['its level is unknown', () => { house.soc = 'unknown'; }],
    ['the plug is unavailable', () => { house.plug = 'unavailable'; }],
    ['Home Assistant does not answer', () => { house.down = true; }],
  ];

  it.each(unread)('%s: it stays in the plan for twelve hours', async (_name, change) => {
    settings.evDepartureTime = '';
    await plan(at(1, 0), 50);
    change();
    for (let m = 20; m <= 12 * 60; m += 20) {
      vi.setSystemTime(at(1, m));
      expect((await computePlan()).cfg.ev, `after ${m} minutes`).toBeDefined();
    }
    console.warn.mockClear();
    vi.setSystemTime(at(13, 5));
    expect((await computePlan()).cfg.ev).toBeUndefined();
    expect(console.warn.mock.calls.map(c => c[0])).toEqual(house.down ? ['Could not read EV state from HA:'] : []);
  });

  it('a reading in between starts the twelve hours anew', async () => {
    settings.evDepartureTime = '';
    await plan(at(1, 0), 50);
    for (let m = 20; m <= 14 * 60; m += 20) {
      vi.setSystemTime(at(1, m));
      house.down = m !== 6 * 60;
      expect((await computePlan()).cfg.ev, `after ${m} minutes`).toBeDefined();
    }
  });

  it('it is gone at the ready-by time: then the last plan was for another one', async () => {
    prices = () => 30;
    await plan(at(8, 40), 50);
    house.down = true;
    vi.setSystemTime(at(8, 50));
    expect((await computePlan()).cfg.ev).toBeDefined();
    vi.setSystemTime(at(9, 1));
    expect((await computePlan()).cfg.ev).toBeUndefined();
  });
});

describe('a multi-day plan that is not made in time', () => {
  const CHEAP = between(1, 0, 3, 15);
  const isFixed = ({ lp }) => lp.includes('c_ev_fixed_');
  const isMultiDay = ({ lp }) => lp.includes('c_carry_over:');
  const TIME_LIMIT = { Status: 'Time limit reached', ObjectiveValue: 0, Columns: {} };

  beforeEach(() => {
    settings.extendedHorizon = { mode: 'on', extraDays: 1, forecastUrl: 'http://x', region: 'NL', importVat_percent: 21, riskMargin_cents_per_kWh: 1, refreshMinutes: 60 };
    prices = h => 14 + 1.21 * (h >= 1 && h < 6 ? 5 : 10 + (h % 7));
    house.forecast = h => (Math.floor(h) % 24 >= 1 && Math.floor(h) % 24 < 6 ? 5 : 10 + (Math.floor(h) % 24 % 7));
    // Only the free multi-day solve is too slow.
    solver.hook = solve => (isMultiDay(solve) && !isFixed(solve) && getLastPlan() ? TIME_LIMIT : undefined);
  });

  it('is made with the car in the quarters of the last plan', async () => {
    expect(quarters(await plan(at(0, 10), 50))).toEqual(CHEAP);
    // Now 04:00 and 05:00 are a little cheaper, so the plan on published prices has other quarters.
    prices = h => 14 + 1.21 * (h === 4 || h === 5 ? 4.9 : h >= 1 && h < 6 ? 5 : 10 + (h % 7));
    const p = await plan(at(0, 15), 50);
    expect(quarters(p)).toEqual(CHEAP);
    expect(p.summary.extendedHorizon).toMatchObject({ status: 'extended' });
    expect(p.summary.horizonWarnings).toBeUndefined();
    expect(p.rows.some(r => r.priceForecast)).toBe(true);
    expect(getLastPlan()).toBe(p);
    // One extra solve, with the gap of the multi-day one, and no second one to compare with.
    expect(solver.solves.map(s => [isMultiDay(s), isFixed(s), s.options.time_limit])).toEqual([[false, false, 30], [true, false, 15], [true, true, 5]]);
    expect(solver.solves[2].options).toEqual({ ...solver.solves[1].options, time_limit: 5 });
  });

  it('has as many quarters as the car needs now', async () => {
    await plan(at(0, 10), 50);
    expect(quarters(await plan(at(0, 15), 53))).toEqual(between(1, 0, 3, 0));
    expect(solver.solves).toHaveLength(3);
    expect(quarters(await plan(at(0, 20), 46))).toEqual(between(1, 0, 3, 30));
    expect(solver.solves).toHaveLength(3);
  });

  it('moves the car when that saves real money, like any other plan', async () => {
    await plan(at(0, 10), 50);
    prices = h => 14 + 1.21 * (h >= 3 && h < 6 ? 2 : h >= 1 && h < 6 ? 5 : 10 + (h % 7));
    const p = await plan(at(0, 15), 50);
    expect(quarters(p)).toEqual(between(3, 0, 5, 15));
    expect(p.summary.extendedHorizon.status).toBe('extended');
    expect(solver.solves).toHaveLength(3);
  });

  it('leaves to the forecast days what waited for them', async () => {
    settings.evDepartureTime = '';
    // An hour tonight is as cheap as the forecast days; the rest of the charge waits for those.
    const market = h => (h >= 24 ? 5 : h === 1 ? 3 : 25 + (h % 7));
    prices = h => 14 + 1.21 * market(h);
    house.forecast = h => market(Math.floor(h));
    const waits = p => p.rows.some(r => r.priceForecast && r.ev_charge > 0);
    const first = await plan(at(0, 10), 50);
    expect(quarters(first)).toEqual(between(1, 0, 2, 0));
    expect(waits(first)).toBe(true);
    const p = await plan(at(0, 15), 50);
    expect(p.summary.extendedHorizon.status).toBe('extended');
    expect(quarters(p)).toEqual(between(1, 0, 2, 0));
    expect(waits(p)).toBe(true);
    // Nearly full after all: no more of tonight's quarters than it takes.
    expect(quarters(await plan(at(0, 20), 74))).toEqual(between(1, 0, 1, 30));
  });

  it.each([
    ['is not solved in time either', () => TIME_LIMIT],
    ['throws', () => { throw new Error('wasm trap'); }],
    ['would miss the target', ({ instance, lp, options }) => {
      const result = instance.solve(lp, options);
      return { ...result, Columns: { ...result.Columns, ev_target_shortfall: { Primal: 3000 } } };
    }],
  ])('is on published prices only when the one with the last quarters %s', async (_name, answer) => {
    await plan(at(0, 10), 50);
    const { hook } = solver;
    solver.hook = solve => hook(solve) ?? (isMultiDay(solve) && isFixed(solve) ? answer(solve) : undefined);
    const p = await plan(at(0, 15), 50);
    expect(p.summary.extendedHorizon).toMatchObject({ status: 'firmOnly', reason: 'the extended solve ended with status "Time limit reached"' });
    expect(quarters(p)).toEqual(CHEAP);
    expect(getLastPlan()).toBe(p);
  });

  it('is on published prices only when there is no plan to follow', async () => {
    solver.hook = solve => (isMultiDay(solve) ? TIME_LIMIT : undefined);
    const p = await plan(at(0, 10), 50);
    expect(p.summary.extendedHorizon.status).toBe('firmOnly');
    expect(solver.solves).toHaveLength(2);
  });

  // The solves of one plan run without a pause: the charge limiter and the other loops wait for them.
  it.each([
    // [multi-day horizon, seconds the first solve takes, limits of all solves, seconds they may take together]
    ['on', 1, [30, 15, 5, 5], 45],
    ['on', 27, [30, 15, 3], 45],
    ['on', 29.99999, [30, 15, 0], 45],
    ['off', 1, [30, 5], 30],
    ['off', 27, [30, 3], 30],
    ['no forecast', 27, [30, 3], 30],
  ])('takes no longer than before, horizon %s, first solve %s s', async (horizon, first_s, limits, max_s) => {
    if (horizon === 'off') settings.extendedHorizon = undefined;
    await plan(at(0, 10), 50);
    prices = h => 14 + 1.21 * (h === 4 || h === 5 ? 4.9 : h >= 1 && h < 6 ? 5 : 10 + (h % 7));
    if (horizon === 'no forecast') vi.mocked(await import('../../../api/services/data-store.ts')).updateData.mockImplementation(async (f) => { const d = data(); delete d.priceForecast; return f(d) ?? d; });
    // The first solve takes `first_s`, every other one all the time it gets.
    let clock_s = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock_s * 1000);
    solver.hook = ({ options }) => {
      if (solver.solves.length === 1) { clock_s += first_s; return undefined; }
      clock_s += options.time_limit;
      return TIME_LIMIT;
    };
    const p = await plan(at(0, 15), 50);
    expect(solver.solves.map(s => Math.round(s.options.time_limit * 100) / 100)).toEqual(limits);
    expect(clock_s).toBeLessThanOrEqual(max_s);
    expect(p.result.Status).toBe('Optimal');
    expect(getLastPlan()).toBe(p);
  });

  it('is not tried again when no time is left', async () => {
    await plan(at(0, 10), 50);
    let clock_s = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock_s * 1000);
    solver.hook = () => { clock_s += 30; return solver.solves.length === 1 ? undefined : TIME_LIMIT; };
    const p = await plan(at(0, 15), 50);
    expect(solver.solves).toHaveLength(2);
    expect(p.summary.extendedHorizon.status).toBe('firmOnly');
  });
});

describe('the extra solve with the quarters of the last plan', () => {
  const cheaper = () => { prices = h => (h === 4 || h === 5 ? 19.9 : h >= 1 && h < 6 ? 20 : 30); };
  const fixed = () => solver.solves.filter(s => s.lp.includes('c_ev_fixed_'));

  it('is as exact as the solve it is compared with', async () => {
    await plan(at(0, 10), 50);
    cheaper();
    await plan(at(0, 15), 50);
    expect(fixed().map(s => s.options)).toEqual([{ ...solver.solves[0].options, time_limit: 5 }]);
  });

  it('is as exact as the multi-day solve it is compared with', async () => {
    settings.extendedHorizon = { mode: 'on', extraDays: 1, forecastUrl: 'http://x', region: 'NL', importVat_percent: 21, riskMargin_cents_per_kWh: 1, refreshMinutes: 60 };
    const price = h => (h >= 1 && h < 6 ? 5 : 10 + (h % 7));
    prices = h => 14 + 1.21 * price(h);
    house.forecast = h => price(Math.floor(h) % 24);
    await plan(at(0, 10), 50);
    prices = h => 14 + 1.21 * (h === 4 || h === 5 ? 4.9 : price(h));
    await plan(at(0, 15), 50);
    const multiDay = solver.solves[1].options;
    expect(multiDay).toMatchObject({ mip_rel_gap: 0, time_limit: 15 });
    expect(fixed().map(s => s.options)).toEqual([{ ...multiDay, time_limit: 5 }]);
  });

  it('says where the rebalance hold is', async () => {
    Object.assign(settings, { rebalanceEnabled: true });
    await plan(at(0, 10), 50);
    cheaper();
    // The same plan, but with the hold at slot 40.
    solver.hook = ({ instance, lp, options }) => {
      if (!lp.includes('c_ev_fixed_')) return undefined;
      const result = instance.solve(lp, options);
      const holds = Object.keys(result.Columns).filter(name => name.startsWith('start_balance_'));
      return { ...result, Columns: { ...result.Columns, ...Object.fromEntries(holds.map(name => [name, { Primal: name === 'start_balance_40' ? 1 : 0 }])) } };
    };
    const p = await plan(at(0, 15), 50);
    expect(quarters(p)).toEqual(between(1, 0, 3, 15));
    expect(p.rebalanceWindow).toEqual({ startIdx: 40, endIdx: 43 });
  });

  it('is followed by a new solver when it throws', async () => {
    await plan(at(0, 10), 50);
    cheaper();
    solver.hook = ({ lp }) => { if (lp.includes('c_ev_fixed_')) throw new Error('wasm trap'); };
    const { created } = solver;
    await plan(at(0, 15), 50);
    expect(solver.created).toBe(created);
    await plan(at(0, 20), 50);
    expect(solver.created).toBe(created + 1);
  });

  it('is not made after a plan that was not finished in time', async () => {
    await plan(at(0, 10), 50);
    cheaper();
    solver.hook = ({ instance, lp, options }) => ({ ...instance.solve(lp, options), Status: 'Time limit reached' });
    const p = await plan(at(0, 15), 50);
    expect(p.result.Status).toBe('Time limit reached');
    expect(solver.solves).toHaveLength(1);
  });
});

describe('a whole night with a new plan every five minutes', () => {
  /**
   * A car that charges at `pace` times the planned power, shows its level in whole percents every
   * ten minutes, and does what the plan says with a minute's delay. The consumption changes a little
   * from plan to plan.
   */
  async function night({ from, to, soc, pace }) {
    let isOn = false;
    let shown = [Math.round(soc), from];
    const seen = { starts: 0, blocks: 0, pauses: [] };
    let stoppedAt = -Infinity;
    for (let ms = from; ms < to; ms += MIN) {
      const m = (ms - from) / MIN;
      if (m % 10 === 7) shown = [Math.round(soc), ms];
      if (m % 5 === 2) {
        load = 500 + 40 * ((m * 7) % 5);
        await plan(ms, ...shown);
      }
      const row = getLastPlan()?.rows.findLast(r => r.timestampMs <= ms - MIN);
      const wants = row?.ev_charge > 0 && shown[0] < 80 && soc < 80;
      if (wants && !isOn) {
        if (seen.starts++ === 0) {
          seen.blocks = getLastPlan().rows.filter((r, i, rows) => r.ev_charge > 0 && !(rows[i - 1]?.ev_charge > 0)).length;
        }
        seen.pauses.push((ms - stoppedAt) / MIN);
      }
      if (!wants && isOn) stoppedAt = ms;
      isOn = wants;
      if (isOn) soc += PER_SLOT / 15 * pace;
    }
    return { ...seen, soc };
  }

  it('starts the car as often as the plan has blocks, and reaches the target', async () => {
    prices = h => (h === 1 ? 20 : h === 2 ? 26 : h === 3 || h === 4 ? 19 : 32);
    const { starts, blocks, pauses, soc } = await night({ from: at(0, 40), to: at(5, 0), soc: 44.3, pace: 0.97 });
    expect(starts).toBeLessThanOrEqual(blocks);
    expect(Math.min(...pauses)).toBeGreaterThan(10);
    expect(Math.round(soc)).toBe(80);
  }, 30_000);

  it.each(['09:00', '09:10'])('keeps a quarter in hand when the charge runs up to the ready-by time %s', async (readyBy) => {
    settings.evDepartureTime = readyBy;
    // Twelve quarters at full power would just do; this car is 4 % slower.
    prices = h => (h >= 6 && h < 9 ? 20 : h === 5 ? 24 : 40);
    const { starts, blocks, soc } = await night({ from: at(5, 10), to: at(9, 0), soc: 38.9, pace: 0.96 });
    expect(starts).toBeLessThanOrEqual(blocks);
    expect(Math.round(soc)).toBe(80);
  }, 30_000);
});
