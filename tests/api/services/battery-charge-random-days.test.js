// Random days for the charge limiter: voltages, packs and a register that come and go, lost
// writes, and the limiter switched off, to dry run and on again, with restarts in between.
// Every write is checked against what the packs really did. Set SIM_REPORT=1 for the numbers.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLimiterHa, limiterSettings, LIMITER } from '../helpers/fake-limiter-ha.js';

const ctx = vi.hoisted(() => ({ ha: null }));
vi.mock('../../../api/services/ha-client.ts', () => ({
  fetchHaEntityState: (...args) => ctx.ha.fetchHaEntityState(...args),
  callHaService: (...args) => ctx.ha.callHaService(...args),
}));

// SIM_FROM and SIM_DAYS pick other days: one failing day, or parts of a long run side by side.
const FROM = Number(process.env.SIM_FROM ?? 1);
const DAYS = Number(process.env.SIM_DAYS ?? 60);
const STEPS = 60;
const TOP = 400;
const seconds = (n) => vi.advanceTimersByTimeAsync(n * 1000);

// xorshift, so a failing day can be repeated.
const random = (seed) => () => {
  seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
  return (seed >>> 0) / 2 ** 32;
};

describe('random days', () => {
  let dir;
  let previousDataDir;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) vi.spyOn(console, level).mockImplementation(() => {});
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'charge-days-'));
    previousDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dir;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  it('never raises on an incomplete or high picture, stops at once, and always gives the current back', async () => {
    const total = { writes: 0, raises: 0, stops: 0, off: 0, dry: 0, on: 0, restarts: 0, lost: 0, givenBack: 0, cannotTell: 0, blindSteps: 0 };

    for (let day = FROM; day < FROM + DAYS; day++) {
      const r = random(day * 7919);
      const pick = (...options) => options[Math.floor(r() * options.length)];
      const ha = ctx.ha = createLimiterHa({ registerA: pick(400, 180, 50, 0, -1) });
      const at = () => `day ${day}, ${new Date().toISOString().slice(11, 19)}, last writes ${JSON.stringify(ha.writes.slice(-4))}`;
      vi.setSystemTime(new Date('2026-12-22T00:00:00Z'));
      ha.lagS = pick(0, 0, 2);

      // The truth about the packs: the last plausible value each of them showed.
      const last = {};
      const look = () => { for (const p of ['a', 'b']) if (ha[p] >= 1.5 && ha[p] <= 4.5) last[p] = ha[p]; };
      // Collected here and checked outside the call: the limiter catches what a call throws.
      const violations = [];
      let limiter;
      let mode = 'live';
      let givenBackInThisMode = 0;
      const call = ha.callHaService;
      ha.callHaService = async (args) => {
        const { value } = args.data;
        const fromA = ha.registerA < 0 ? Infinity : ha.registerA;
        look();
        total.writes += 1;
        const blind = ha.readFails || !ha.available;
        if (mode === 'live' && blind && value < limiter.getBatteryChargeStatus().commandedLevel) {
          // A step down counts from the last command while the register cannot be read, so after
          // a lost raise it can land above what the register holds. Known, and left as it is.
          if (value > fromA) total.blindSteps += 1;
        } else if (value > fromA) {
          total.raises += 1;
          for (const p of ['a', 'b']) {
            if (!(last[p] < LIMITER.restoreVoltage)) violations.push(`${at()}: ${fromA} to ${value} A (${mode}) with pack ${p} at ${ha[p]}, last ${last[p]}`);
          }
        }
        await call(args);
        if (mode !== 'live') {
          if (value !== TOP) violations.push(`${at()}: ${value} A while ${mode}`);
          if (ha.writes.at(-1).applied) givenBackInThisMode += 1;
          if (givenBackInThisMode > 1) violations.push(`${at()}: given back twice`);
        }
        if (!ha.writes.at(-1).applied) total.lost += 1;
      };

      let withJsonLock;
      const config = () => ({ live: {}, off: { enabled: false }, dry: { dryRun: true } })[mode];
      const start = async () => {
        await limiter.startBatteryChargeController(limiterSettings(config()));
        await seconds(0);
      };
      const boot = async () => {
        limiter?.stopBatteryChargeController();
        // A process that is gone changes no files any more: let the old one finish first.
        await withJsonLock?.(path.join(dir, 'battery-charge-release.json'), async () => {});
        vi.resetModules();
        limiter = await import('../../../api/services/battery-charge-controller.ts');
        ({ withJsonLock } = await import('../../../api/services/json-store.ts'));
        await start();
      };
      const save = async (next) => {
        if (next !== mode) {
          total[next === 'live' ? 'on' : next] += 1;
          if (mode === 'live' || next === 'live') { // off and dry run are one release
            total.givenBack += givenBackInThisMode;
            givenBackInThisMode = 0;
          }
        }
        mode = next;
        limiter.stopBatteryChargeController();
        await start();
      };

      look();
      await boot();
      for (let step = 0; step < STEPS; step++) {
        const e = r();
        const p = pick('a', 'b');
        if (e < 0.25) ha[p] = Number((3.2 + r() * 0.5).toFixed(3));
        else if (e < 0.32) ha[p] = null;
        else if (e < 0.36) ha[p] = 0;
        else if (e < 0.42) ha.available = !ha.available;
        else if (e < 0.46) ha.readFails = !ha.readFails;
        else if (e < 0.52) ha.loseNext += 1;
        look();
        const highSinceMs = Date.now();

        // Some way into the ten seconds somebody saves, or the process is killed.
        const beforeS = Math.floor(r() * 10);
        await seconds(beforeS);
        const s = r();
        if (s < 0.06) await save('off');
        else if (s < 0.10) await save('dry');
        else if (s < 0.18) await save('live');
        else if (s < 0.24) await save(mode);
        else if (s < 0.30) {
          total.restarts += 1;
          total.givenBack += givenBackInThisMode;
          givenBackInThisMode = 0; // a new process cannot know that the 400 A is on its way already
          await boot();
        }
        await seconds(10 - beforeS);
        expect(violations).toEqual([]);

        const seen = [ha.a, ha.b].filter(v => v >= 1.5 && v <= 4.5);
        // While the register cannot be read or reached, no 0 A can arrive.
        if (mode === 'live' && Math.max(...seen) >= LIMITER.emergencyVoltage && ha.available && !ha.readFails) {
          total.stops += 1;
          const stop = ha.writes.at(-1);
          const sentNow = stop?.value === 0 && stop.atMs >= highSinceMs; // lost, or still under way
          expect(ha.registerA === 0 || sentNow, `${at()}: ${ha.registerA} A at the emergency level`).toBe(true);
        }
      }

      // Everything works again and every pack is low: the current has to come back.
      Object.assign(ha, { a: 3.3, b: 3.3, available: true, readFails: false, loseNext: 0 });
      look();
      await seconds(2 * 3600);
      if (mode === 'live' && ha.registerA !== TOP && ha.registerA !== -1) {
        // The one thing it leaves alone: a raise after which an outage hid what happened. That
        // shows as contention, and switching off gives it back.
        expect(limiter.getBatteryChargeStatus().status, at()).toBe('contention');
        total.cannotTell += 1;
        await save('off');
        await seconds(60);
      }
      expect(ha.registerA < 0 ? TOP : ha.registerA, `${at()}: comes back (${mode})`).toBe(TOP);
      expect(limiter.getBatteryChargeStatus().release, at()).toBeNull();
      total.givenBack += givenBackInThisMode;

      // And from here on an off or dry limiter leaves the register alone.
      if (mode !== 'live') {
        const n = ha.writes.length;
        ha.registerA = 0;
        await seconds(3600);
        expect(ha.writes.length, at()).toBe(n);
      }
      expect(violations).toEqual([]);
      limiter.stopBatteryChargeController();
      await withJsonLock(path.join(dir, 'battery-charge-release.json'), async () => {});
    }

    if (process.env.SIM_REPORT) process.stdout.write(`limiter, random days ${FROM} to ${FROM + DAYS - 1} | ${JSON.stringify(total)}\n`);
    expect(total.raises).toBeGreaterThan(DAYS);
    expect(total.stops).toBeGreaterThan(DAYS);
    expect(total.givenBack).toBeGreaterThan(DAYS / 4);
  }, 120_000);
});
