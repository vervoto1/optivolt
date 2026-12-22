import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get, post } from './helpers/express-test-client.js';

// The "ready by" deadline from the saved setting to the plan, the live decision
// and the payload the web page draws: real routes, real JSON stores and real
// HiGHS solves. Only the clock, the timers and external I/O are faked.
vi.mock('../../api/services/auto-calculate.ts');
vi.mock('../../api/services/dess-price-refresh.ts');
vi.mock('../../api/services/shore-optimizer.ts');
vi.mock('../../api/services/vrm-refresh.ts');
vi.mock('../../api/services/mqtt-service.ts');
vi.mock('../../api/services/plan-history-store.ts');
vi.mock('../../api/services/ha-client.ts');

const Q = 15 * 60_000;
// Tuesday 14 April 2026 and the days around it, wall clock in the server's zone.
const [MON, TUE, WED] = [13, 14, 15];
const at = (day, h = 0, mi = 0) => new Date(2026, 3, day, h, mi).getTime();
const iso = (ms) => new Date(ms).toISOString();

// A spring day: the afternoon is by far the cheapest, then the night.
const priceAt = (ms) => {
  const h = new Date(ms).getHours();
  if (h >= 12 && h < 16) return 5;
  return h >= 2 && h < 6 ? 20 : 30;
};

const evSettings = {
  dataSources: { prices: 'api', load: 'api', pv: 'api', soc: 'api', evLoad: 'api' },
  maxGridImport_W: 18000,
  evEnabled: true,
  evSocSensor: 'sensor.ev_soc',
  evPlugSensor: 'binary_sensor.ev_plug',
  evChargePhases: 3,
  evMinChargeCurrent_A: 16,
  evMaxChargeCurrent_A: 16,
  evBatteryCapacity_kWh: 75,
  evTargetSoc_percent: 80,
  evChargeEfficiency_percent: 94,
};

describe('EV "ready by" deadline, end to end', () => {
  let tempDir;
  let routes;
  let car;

  const readSettings = async () => JSON.parse(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8'));
  const writeSettings = (settings) => fs.writeFile(path.join(tempDir, 'settings.json'), JSON.stringify({ ...evSettings, ...settings }), 'utf8');

  /** Prices and forecasts from Monday to `priceEndMs` (default: the end of Wednesday). */
  const writeData = async (priceEndMs = at(WED + 1), load_W = 500) => {
    const start = at(MON);
    const series = (endMs, f) => ({ start: iso(start), step: 15, values: Array.from({ length: (endMs - start) / Q }, (_, i) => f(start + i * Q)) });
    await fs.writeFile(path.join(tempDir, 'data.json'), JSON.stringify({
      load: series(at(WED + 1), () => load_W),
      pv: series(at(WED + 1), () => 0),
      importPrice: series(priceEndMs, priceAt),
      exportPrice: series(priceEndMs, () => 1),
      soc: { timestamp: iso(start), value: 20 },
    }), 'utf8');
  };

  const save = async (patch) => {
    const res = await post(routes.settings, '/', patch);
    expect(res.status).toBe(200);
    return res.body.settings;
  };
  const calculate = async (ms) => {
    vi.setSystemTime(ms);
    const res = await post(routes.calculate, '/', {});
    expect(res.status).toBe(200);
    return res.body;
  };
  const status = async (ms) => {
    vi.setSystemTime(ms);
    return (await get(routes.ev, '/status')).body;
  };
  /** Local clock times of the plan's charging slots, "day hh:mm". */
  const charging = (plan) => plan.rows.filter(r => r.ev_charge > 0).map(r => {
    const d = new Date(r.timestampMs);
    return `${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  });
  /** End of the slot the plan pins the target on: the deadline the solver used. */
  const plannedDeadline = (plan) => plan.rows.find(r => r.ev_target_met != null).timestampMs + Q;

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at(MON, 12));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'optivolt-ev-ready-by-'));
    process.env.DATA_DIR = tempDir;
    vi.resetModules();
    await writeSettings({});
    await writeData();

    car = { soc: 40, plugged: true };
    const { fetchHaEntityState } = await import('../../api/services/ha-client.ts');
    fetchHaEntityState.mockImplementation(async ({ entityId }) =>
      ({ state: entityId === 'sensor.ev_soc' ? String(car.soc) : car.plugged ? 'on' : 'off' }));
    const { savePlanSnapshot } = await import('../../api/services/plan-history-store.ts');
    savePlanSnapshot.mockResolvedValue();
    routes = {
      settings: (await import('../../api/routes/settings.ts')).default,
      calculate: (await import('../../api/routes/calculate.ts')).default,
      ev: (await import('../../api/routes/ev.ts')).default,
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete process.env.DATA_DIR;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('the stored moment (evDepartureSetAtMs)', () => {
    it('is set when the time or the day changes, and by nothing else', async () => {
      expect((await save({ evTargetSoc_percent: 70 })).evDepartureSetAtMs).toBeUndefined();

      vi.setSystemTime(at(MON, 13));
      expect((await save({ evDepartureTime: '09:00' })).evDepartureSetAtMs).toBe(at(MON, 13));

      // Saved again unchanged (in another spelling), and an unrelated save: left alone.
      vi.setSystemTime(at(MON, 14));
      await save({ evDepartureTime: '9:00', evDepartureDay: 'tomorrow' });
      await save({ evTargetSoc_percent: 80 });
      expect((await post(routes.ev, '/override', { mode: 'auto' })).status).toBe(200);
      expect((await readSettings()).evDepartureSetAtMs).toBe(at(MON, 13));

      vi.setSystemTime(at(MON, 15));
      await save({ evDepartureDay: 'today' });
      expect((await readSettings()).evDepartureSetAtMs).toBe(at(MON, 15));
    });

    it('cannot be set by a client', async () => {
      await save({ evDepartureSetAtMs: 123 });
      expect((await readSettings()).evDepartureSetAtMs).toBeUndefined();

      await save({ evDepartureTime: '09:00', evDepartureSetAtMs: 123 });
      expect((await readSettings()).evDepartureSetAtMs).toBe(at(MON, 12));

      // GET /settings posted back as a whole, hours later and tampered with.
      vi.setSystemTime(at(MON, 20));
      const { hasHaToken: _h, isAddon: _a, ...all } = (await get(routes.settings, '/')).body;
      await save({ ...all, evDepartureSetAtMs: at(WED) });
      await save({ evDepartureSetAtMs: null });
      expect((await readSettings()).evDepartureSetAtMs).toBe(at(MON, 12));
    });
  });

  describe('one deadline for the plan, the live decision and the page', () => {
    it.each([
      ['tomorrow', 'saved days ago, Monday 18:00', at(MON, 8), at(MON, 18), at(TUE, 9)],
      ['tomorrow', 'saved days ago, Tuesday 00:30', at(MON, 8), at(TUE, 0, 30), at(TUE, 9)],
      ['tomorrow', 'saved days ago, Tuesday 09:01', at(MON, 8), at(TUE, 9, 1), at(WED, 9)],
      ['tomorrow', 'saved Tuesday 07:00, Tuesday 07:05', at(TUE, 7), at(TUE, 7, 5), at(WED, 9)],
      ['tomorrow', 'saved Tuesday 07:00, Wednesday 00:30', at(TUE, 7), at(WED, 0, 30), at(WED, 9)],
      ['tomorrow', 'upgraded, Tuesday 00:30', null, at(TUE, 0, 30), at(TUE, 9)],
      ['today', 'saved Monday 20:00, Monday 20:05', at(MON, 20), at(MON, 20, 5), at(TUE, 9)],
      ['today', 'saved Monday 20:00, Tuesday 00:30', at(MON, 20), at(TUE, 0, 30), at(TUE, 9)],
      ['today', 'upgraded, Monday 18:00', null, at(MON, 18), at(TUE, 9)],
    ])('"%s 09:00" %s', async (day, _name, savedAt, now, deadline) => {
      if (savedAt == null) {
        await writeSettings({ evDepartureTime: '09:00', evDepartureDay: day }); // written by an older version
      } else {
        vi.setSystemTime(savedAt);
        await save({ evDepartureTime: '09:00', evDepartureDay: day === 'today' ? 'tomorrow' : 'today' });
        await save({ evDepartureDay: day });
      }

      const plan = await calculate(now);

      expect(plannedDeadline(plan)).toBe(deadline);
      expect(plan.evReadyBy).toBe(iso(deadline));
      expect((await status(now)).readyBy).toBe(iso(deadline));
      expect((await get(routes.calculate, '/last')).body.evReadyBy).toBe(iso(deadline));
    });

    it.each(['today', 'tomorrow'])('"%s 09:00": after midnight the car still charges tonight, not in the cheaper afternoon', async (day) => {
      await writeSettings({ evDepartureTime: '09:00', evDepartureDay: day });
      const plan = await calculate(at(TUE, 0, 30));

      const slots = charging(plan);
      expect(slots.length).toBeGreaterThanOrEqual(12); // 30 kWh into the battery at 11 kW
      expect(slots.every(s => s >= '14 02:00' && s < '14 09:00')).toBe(true);
      expect(plan.rows.find(r => r.ev_target_met != null).ev_target_met).toBe(true);
    });

    it('has the same deadline when the car is away: the "if connected" preview and the page', async () => {
      await writeSettings({ evDepartureTime: '09:00', evDepartureDay: 'tomorrow' });
      car.plugged = false;
      const plan = await calculate(at(TUE, 0, 30));

      expect(plan.evReadyBy).toBe(iso(at(TUE, 9)));
      expect(plannedDeadline(plan.evPreview)).toBe(at(TUE, 9));
    });

    it('reports no deadline when none is set', async () => {
      const plan = await calculate(at(MON, 18));
      expect(plan.evReadyBy).toBeNull();
      expect((await status(at(MON, 18))).readyBy).toBeNull();
      expect(plannedDeadline(plan)).toBe(at(WED + 1)); // the end of the published prices
    });

    it('agrees within the slot of a deadline that is not on a slot boundary', async () => {
      await writeSettings({ evDepartureTime: '09:10', evDepartureDay: 'today' });
      // 09:05: ten minutes left. The running slot still counts towards it.
      const before = await calculate(at(TUE, 9, 5));
      expect(before.evReadyBy).toBe(iso(at(TUE, 9, 10)));
      expect(charging(before)).toEqual(['14 09:00']);
      // 09:12, in the same slot: it has passed, for the plan as for the decision.
      car.soc = 80;
      const after = await calculate(at(TUE, 9, 12));
      expect(after.evReadyBy).toBe(iso(at(WED, 9, 10)));
      expect((await status(at(TUE, 9, 12))).readyBy).toBe(iso(at(WED, 9, 10)));
      // And for the preview of a car that is away (the slot its target is due in ends at 09:00).
      car = { soc: 60, plugged: false };
      expect(plannedDeadline((await calculate(at(TUE, 9, 13))).evPreview)).toBe(at(WED, 9));
    });
  });

  describe('a charge still running when the deadline passes', () => {
    beforeEach(() => writeSettings({ evDepartureTime: '09:00', evDepartureDay: 'tomorrow' }));

    it('keeps charging without a gap until the target is reached, then plans for the next deadline', async () => {
      car.soc = 70; // plugged in late: 08:00 is too late for 80 % by 09:00 at the pace below
      const last = await calculate(at(TUE, 8, 47));
      expect(charging(last)).toEqual(['14 08:45']);

      // 09:00:30, before the next plan: the plan in hand is idle here, the charger stays on.
      car.soc = 74;
      expect(await status(at(TUE, 9) + 30_000)).toMatchObject({
        mode: 'planned', is_charging: true, ev_charge_A: 16, readyBy: iso(at(WED, 9)),
      });

      // The next plans charge from their first slot on, although the afternoon is cheaper.
      const next = await calculate(at(TUE, 9, 2));
      expect(charging(next)).toEqual(['14 09:00', '14 09:15']); // 6 % of 75 kWh
      expect(next.evReadyBy).toBe(iso(at(WED, 9)));
      expect(await status(at(TUE, 9, 3))).toMatchObject({ mode: 'planned', is_charging: true });
      car.soc = 79;
      expect(charging(await calculate(at(TUE, 9, 31)))).toEqual(['14 09:30']);

      // Target reached: off at once, and the next plan is an ordinary one for Wednesday.
      car.soc = 80;
      expect(await status(at(TUE, 9, 40))).toMatchObject({ mode: 'idle', is_charging: false });
      const done = await calculate(at(TUE, 9, 46));
      expect(charging(done)).toEqual([]);
      expect(plannedDeadline(done)).toBe(at(WED, 9));

      // A later drop below the target is not an unfinished charge.
      car.soc = 78;
      expect(charging(await calculate(at(TUE, 9, 50)))[0]).toMatch(/^14 1[2-5]:/);
    });

    it('stops insisting after an hour, so a car that never reports its target does not charge on all day', async () => {
      car.soc = 50;
      await calculate(at(TUE, 8, 47));
      expect(charging(await calculate(at(TUE, 9, 2)))[0]).toBe('14 09:00');
      car.soc = 63;
      expect(charging(await calculate(at(TUE, 9, 57)))[0]).toBe('14 09:45');
      expect(await status(at(TUE, 9, 59))).toMatchObject({ is_charging: true });

      const later = await calculate(at(TUE, 10, 1));
      expect(charging(later)[0]).toMatch(/^14 1[2-5]:/);
      expect(plannedDeadline(later)).toBe(at(WED, 9));
      expect(await status(at(TUE, 10, 2))).toMatchObject({ mode: 'idle' });
    });

    it('does not start for a car plugged in after the deadline', async () => {
      car.plugged = false;
      await calculate(at(TUE, 8, 47));
      car.plugged = true;
      expect(await status(at(TUE, 9, 1))).toMatchObject({ mode: 'idle' });
      expect(charging(await calculate(at(TUE, 9, 2)))[0]).toMatch(/^14 1[2-5]:/);
    });

    it('does not start when the charge was not running at the deadline', async () => {
      car.soc = 80;
      await calculate(at(TUE, 8, 47));
      car.soc = 75;
      expect(await status(at(TUE, 9, 1))).toMatchObject({ mode: 'idle' });
      expect(charging(await calculate(at(TUE, 9, 2)))[0]).toMatch(/^14 1[2-5]:/);
    });

    it('ends when the setting is changed or the car leaves', async () => {
      car.soc = 60;
      await calculate(at(TUE, 8, 47));
      expect(charging(await calculate(at(TUE, 9, 2)))[0]).toBe('14 09:00');
      vi.setSystemTime(at(TUE, 9, 5));
      await save({ evDepartureTime: '18:00', evDepartureDay: 'today' });
      const moved = await calculate(at(TUE, 9, 6));
      expect(moved.evReadyBy).toBe(iso(at(TUE, 18)));
      expect(charging(moved)[0]).toMatch(/^14 1[2-5]:/);

      vi.setSystemTime(at(WED, 8));
      await save({ evDepartureTime: '09:00' });
      await calculate(at(WED, 8, 47));
      car.plugged = false;
      const away = await calculate(at(WED, 9, 2));
      expect(away.evPreview.rows.some(r => r.ev_charge > 0)).toBe(false); // not "would charge at once"
      car.plugged = true;
      car.soc = 30;
      // Back at 09:20: an ordinary plan for Thursday, whose prices are not out yet.
      expect(charging(await calculate(at(WED, 9, 20)))).toEqual([]);
    });

    it('respects the price limit and a manual stop', async () => {
      await save({ evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: 25 });
      // 30 c in the morning is over the limit: nothing was charging, nothing is finished.
      car.soc = 60;
      expect(charging(await calculate(at(TUE, 8, 47)))).toEqual([]);
      expect(await status(at(TUE, 9, 1))).toMatchObject({ mode: 'idle' });

      await save({ evApplyPriceLimit: false });
      await calculate(at(TUE, 8, 48));
      await save({ evApplyPriceLimit: true });
      expect(await status(at(TUE, 9, 1))).toMatchObject({ mode: 'idle' }); // the limit holds mid-plan too
      await save({ evApplyPriceLimit: false });
      expect(await status(at(TUE, 9, 1))).toMatchObject({ is_charging: true });
      await post(routes.ev, '/override', { mode: 'stop' });
      expect(await status(at(TUE, 9, 1))).toMatchObject({ mode: 'manual_stop', is_charging: false });
    });
  });

  describe('a deadline past the published prices', () => {
    it('without forecast days, waits for the prices instead of charging at the ones known', async () => {
      await writeSettings({ evDepartureTime: '09:00', evDepartureDay: 'today' });
      await writeData(at(WED)); // Tuesday's prices only
      const morning = await calculate(at(TUE, 10));
      expect(morning.evReadyBy).toBe(iso(at(WED, 9)));
      expect(charging(morning)).toEqual([]);

      await writeData(); // Wednesday's prices are out
      const afternoon = await calculate(at(TUE, 13, 10));
      expect(plannedDeadline(afternoon)).toBe(at(WED, 9));
      expect(charging(afternoon)[0]).toMatch(/^14 1[3-5]:/);
    });
  });
});
