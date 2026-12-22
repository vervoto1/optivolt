// Whole situations instead of single ticks: the real shore optimizer and charge limiter
// against a simple model of the house. Set SIM_REPORT=1 to print the numbers.
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeGx, shoreSettings, LIMIT_PATH, MPPT_PATH, POWER_PATH } from '../helpers/fake-gx.js';

const ctx = vi.hoisted(() => ({ gx: null, ha: null, slotMode: 'unknown' }));

vi.mock('../../../api/services/mqtt-service.ts', () => ({
  getVictronSerial: (...a) => ctx.gx.mqtt.getVictronSerial(...a),
  subscribeVictronJson: (...a) => ctx.gx.mqtt.subscribeVictronJson(...a),
  requestVictronSetting: (...a) => ctx.gx.mqtt.requestVictronSetting(...a),
  readVictronSetting: (...a) => ctx.gx.mqtt.readVictronSetting(...a),
  writeVictronSetting: (...a) => ctx.gx.mqtt.writeVictronSetting(...a),
}));
vi.mock('../../../api/services/planner-service.ts', () => ({ getCurrentSlotMode: () => ctx.slotMode }));
vi.mock('../../../api/services/pv-curtailment.ts', () => ({
  getPvCurtailmentStatus: () => ({ enabled: false, dryRun: true, ownsDisable: false }),
}));
vi.mock('../../../api/services/ha-client.ts', () => ({
  fetchHaEntityState: (...a) => ctx.ha.fetchHaEntityState(...a),
  callHaService: (...a) => ctx.ha.callHaService(...a),
}));

const report = (...line) => { if (process.env.SIM_REPORT) process.stdout.write(`${line.join(' ')}\n`); };

beforeEach(() => {
  // The charge limiter removes an old record at its first start; not one in the checkout.
  vi.stubEnv('DATA_DIR', path.join(os.tmpdir(), 'limits-simulation-no-such-directory'));
  vi.useFakeTimers();
  for (const level of ['debug', 'info', 'log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a sunny grid-charge slot by day, a grid charge at night', () => {
  const TICK_S = 3;
  const PHASES_V = 3 * 230;   // one CurrentLimit write limits all three inverters
  const LOAD_W = 1200;
  const PLANNED_W = 15_200;
  const NIGHT_PLAN_KWH = PLANNED_W * 3 / 1000;

  /** 10:00 to 05:00: grid charge 11-14 h in the sun, idle, grid charge 02-05 h. */
  async function runDay({ sunW, dayBatteryMaxW = PLANNED_W, crashAt = null, push = true }) {
    vi.setSystemTime(new Date('2026-04-28T08:00:00.000Z'));
    const gx = ctx.gx = createFakeGx({ [POWER_PATH]: 0, [MPPT_PATH]: 2 });
    ctx.slotMode = 'idle';
    let shore = await import('../../../api/services/shore-optimizer.ts');
    shore.startShoreOptimizer(shoreSettings());
    await vi.advanceTimersByTimeAsync(0);

    const result = { eveningA: null, nightKwh: 0, dayKwh: 0, lowestA: 25, writes: 0, writesDaySlot: 0, afterCrashA: null, backAfterS: null };
    let bootAtS = null;
    for (let t = 0; t < 19 * 3600; t += TICK_S) {
      const h = 10 + t / 3600;
      const daySlot = h >= 11 && h < 14;
      const nightSlot = h >= 26 && h < 29;
      if (crashAt !== null && bootAtS === null && h >= crashAt) {
        // Killed without a word: a new process that has no plan for its first 60 s.
        shore.stopShoreOptimizer();
        result.crashA = gx.limitA;
        vi.resetModules();
        shore = await import('../../../api/services/shore-optimizer.ts');
        bootAtS = t;
        ctx.slotMode = 'unknown';
        shore.startShoreOptimizer(shoreSettings());
      }
      const hasPlan = bootAtS === null || t - bootAtS >= 60;
      ctx.slotMode = !hasPlan ? 'unknown' : (daySlot || nightSlot) ? 'grid_charge' : 'idle';

      const pvW = h < 18 ? sunW : 0;
      const gridMaxW = gx.limitA * PHASES_V;
      const batteryMaxW = daySlot ? dayBatteryMaxW : PLANNED_W;
      let batteryW;
      if (daySlot || nightSlot) {
        batteryW = Math.min(batteryMaxW, gridMaxW + pvW - LOAD_W);
        // The solar charger is throttled when grid and sun offer more than the battery takes.
        gx.values[MPPT_PATH] = pvW === 0 ? 0 : (gridMaxW + pvW - LOAD_W > batteryMaxW ? 1 : 2);
      } else {
        batteryW = pvW - LOAD_W;
        gx.values[MPPT_PATH] = pvW === 0 ? 0 : 2;
      }
      gx.values[POWER_PATH] = batteryW;
      if (push) for (const path of [LIMIT_PATH, POWER_PATH, MPPT_PATH]) gx.deliver(path);

      const before = gx.writes.length;
      await vi.advanceTimersByTimeAsync(TICK_S * 1000);
      result.writes += gx.writes.length - before;
      if (daySlot) result.writesDaySlot += gx.writes.length - before;

      result.lowestA = Math.min(result.lowestA, gx.limitA);
      if (daySlot) result.dayKwh += batteryW * TICK_S / 3.6e6;
      if (nightSlot) result.nightKwh += batteryW * TICK_S / 3.6e6;
      if (bootAtS !== null && result.backAfterS === null && gx.limitA === 25) result.backAfterS = t + TICK_S - bootAtS;
      if (h >= 20 && result.eveningA === null) result.eveningA = gx.limitA;
    }
    shore.stopShoreOptimizer();
    return result;
  }

  it.each([
    ['winter sun, 1.5 kW', { sunW: 1500 }],
    ['spring sun, 8 kW', { sunW: 8000 }],
    ['spring sun, readings only on request', { sunW: 8000, push: false }],
    ['spring sun, charge limiter at 50 A', { sunW: 8000, dayBatteryMaxW: 2700 }],
    ['spring sun, crash at 12:30', { sunW: 8000, crashAt: 12.5 }],
    ['spring sun, crash one minute before the slot ends', { sunW: 8000, crashAt: 14 - 1 / 60 }],
  ])('%s: the night charges everything planned', async (name, options) => {
    const r = await runDay(options);
    report(`shore | ${name} | lowest ${r.lowestA} A | 20:00 ${r.eveningA} A | night ${r.nightKwh.toFixed(1)} of ${NIGHT_PLAN_KWH.toFixed(1)} kWh`
      + ` | writes in day slot ${r.writesDaySlot}, all day ${r.writes}`
      + (r.crashA === undefined ? '' : ` | at the crash ${r.crashA} A, back at 25 A ${r.backAfterS === null ? 'never' : `after ${r.backAfterS} s`}`));

    expect(r.lowestA).toBeLessThan(25); // it did make room for the sun
    expect(r.eveningA).toBe(25);
    expect(r.nightKwh).toBeCloseTo(NIGHT_PLAN_KWH, 1);
    if (r.crashA !== undefined) {
      expect(r.crashA).toBeLessThan(25);
      expect(r.backAfterS).toBeLessThanOrEqual(6);
    }
  });
});

describe('the charge limiter near the top of charge', () => {
  const CFG = {
    enabled: true, dryRun: false, controlIntervalSeconds: 10,
    emergencyVoltage: 3.64, reduceVoltage: 3.5, restoreVoltage: 3.4,
    stabilizationSeconds: 30, currentLevels: [400, 180, 50, 0],
  };
  const SETTINGS = {
    haUrl: 'ws://ha:8123/api/websocket', haToken: 't', batteryChargeControl: CFG,
    essConfig: {
      batteries: [
        { name: 'Pack A', maxCellVoltageEntity: 'sensor.a' },
        { name: 'Pack B', maxCellVoltageEntity: 'sensor.b' },
      ],
      system: { maxChargeCurrentEntity: 'number.limit' },
    },
  };

  // Home Assistant: a call on an unavailable entity gets a 200 and does nothing.
  function createHa() {
    const ha = { a: 3.3, b: 3.3, register: 400, registerAvailable: true, writes: [] };
    ha.fetchHaEntityState = async ({ entityId }) => {
      if (entityId === 'number.limit') return { state: ha.registerAvailable ? String(ha.register) : 'unavailable' };
      const v = entityId === 'sensor.a' ? ha.a : ha.b;
      return { state: v === null ? 'unavailable' : v.toFixed(3) };
    };
    ha.callHaService = async ({ data }) => {
      ha.writes.push({ value: data.value, applied: ha.registerAvailable });
      if (ha.registerAvailable) ha.register = data.value;
    };
    return ha;
  }

  it('emergency stop while the register is unavailable: 0 A on the first tick after it returns', async () => {
    const limiter = await import('../../../api/services/battery-charge-controller.ts');
    vi.setSystemTime(new Date('2026-04-28T12:00:00.000Z'));
    const ha = ctx.ha = createHa();
    limiter.startBatteryChargeController(SETTINGS);
    await vi.advanceTimersByTimeAsync(0);

    // The cell keeps climbing with the current that really flows (400 A: 0.3 mV/s), and
    // relaxes without it. The GX restarts for 120 s and comes back at 400 A.
    let v = 3.60;
    let peakV = v;
    let aboveS = 0;
    let stoppedAfterS = null;
    for (let t = 0; t < 1200; t++) {
      ha.registerAvailable = t < 60 || t >= 180;
      v += ha.register > 0 ? 0.0003 * ha.register / 400 : -0.0002;
      ha.a = v;
      peakV = Math.max(peakV, v);
      if (v >= CFG.emergencyVoltage) aboveS += 1;
      if (t >= 180 && stoppedAfterS === null && ha.register === 0) stoppedAfterS = t - 180;
      await vi.advanceTimersByTimeAsync(1000);
      // Hold the reduce steps out of the picture: this pack jumps straight past them.
      if (t < 60) ha.register = 400;
    }
    limiter.stopBatteryChargeController();
    report(`limiter | emergency, register away 120 s | 0 A ${stoppedAfterS === null ? 'never' : `${stoppedAfterS} s after it returned`}`
      + ` | register at the end ${ha.register} A | cell peak ${peakV.toFixed(3)} V, ${aboveS} s at or above 3.64 V`);

    expect(stoppedAfterS).not.toBeNull();
    expect(stoppedAfterS).toBeLessThanOrEqual(10);
    expect(peakV).toBeLessThan(3.67);
  });

  it('one pack drops out while it is high: the limit stays at 0 A until it is seen low', async () => {
    const limiter = await import('../../../api/services/battery-charge-controller.ts');
    vi.setSystemTime(new Date('2026-04-28T12:00:00.000Z'));
    const ha = ctx.ha = createHa();
    Object.assign(ha, { a: 3.55, b: 3.45 });
    limiter.startBatteryChargeController(SETTINGS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ha.register).toBe(0);

    Object.assign(ha, { a: null, b: 3.38 });
    let highestA = 0;
    const steps = [];
    for (let t = 0; t < 1800; t += 10) {
      await vi.advanceTimersByTimeAsync(10_000);
      if (ha.register !== (steps.at(-1)?.a ?? 0)) steps.push({ t: t + 10, a: ha.register });
      highestA = Math.max(highestA, ha.register);
    }
    const status = limiter.getBatteryChargeStatus();
    ha.a = 3.35;
    await vi.advanceTimersByTimeAsync(120_000);
    limiter.stopBatteryChargeController();
    report(`limiter | pack A (3.55 V) gone for 30 min, pack B at 3.38 V | highest ${highestA} A`
      + ` ${steps.map(s => `${s.a} A at ${s.t} s`).join(', ')} | status "${status.reason}" | 2 min after pack A is back at 3.35 V: ${ha.register} A`);

    expect(highestA).toBe(0);
    expect(status.reason).toContain('Pack A');
    expect(ha.register).toBe(400);
  });
});
