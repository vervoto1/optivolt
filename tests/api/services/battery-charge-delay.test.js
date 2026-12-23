// The charge limiter against a Home Assistant that shows the register up to a minute late, as
// the Victron integration does (see createDelayedView). What the register reads is then old
// news: a value that was sent can still come, long after the limiter was switched off.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDelayedView, createLimiterHa, limiterSettings, LIMITER } from '../helpers/fake-limiter-ha.js';

const ctx = vi.hoisted(() => ({ ha: null }));
vi.mock('../../../api/services/ha-client.ts', () => ({
  fetchHaEntityState: (...args) => ctx.ha.fetchHaEntityState(...args),
  callHaService: (...args) => ctx.ha.callHaService(...args),
}));

const OFF = { enabled: false };
const DRY = { dryRun: true };
const HOUR_S = 3600;
const LEVELS = LIMITER.currentLevels;

let ha;
let limiter;
let withJsonLock;
let dir;
let previousDataDir;

const seconds = (n) => vi.advanceTimersByTimeAsync(n * 1000);
const record = () => path.join(dir, 'battery-charge-release.json');
const status = () => limiter.getBatteryChargeStatus();

async function save(config = {}) {
  limiter.stopBatteryChargeController();
  await limiter.startBatteryChargeController(limiterSettings(config));
  await seconds(0);
}

/** The process ends, whatever it was doing; a new one starts with these settings. */
async function restart(config = {}) {
  limiter?.stopBatteryChargeController();
  await withJsonLock?.(record(), async () => {});
  vi.resetModules();
  limiter = await import('../../../api/services/battery-charge-controller.ts');
  ({ withJsonLock } = await import('../../../api/services/json-store.ts'));
  await limiter.startBatteryChargeController(limiterSettings(config));
  await seconds(0);
}

/** A new house, `phaseS` seconds into the 180 s round of the integration. */
function house(options, phaseS) {
  ha = ctx.ha = createLimiterHa({ ...options, delay: { phaseS } });
}

const shownWithin = async (value, maxS = 70) => {
  let s = 0;
  while (ha.shown !== String(value) && s < maxS) { await seconds(1); s += 1; }
  expect(ha.shown).toBe(String(value));
  return s;
};

/** No raise that a pack forbids. */
const expectSafeRaises = () => {
  for (const w of ha.writes) if (w.value > w.fromA) expect(w, 'raised with a high pack').toMatchObject({ high: false });
};
/** Notes with every write whether a pack was too high for a raise. */
const watchPacks = () => {
  const call = ha.callHaService;
  ha.callHaService = async (args) => {
    const high = Math.max(ha.a, ha.b) >= LIMITER.restoreVoltage;
    await call(args);
    ha.writes.at(-1).high = high;
  };
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) vi.spyOn(console, level).mockImplementation(() => {});
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'charge-delay-'));
  previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  limiter = null;
  withJsonLock = null;
});

afterEach(async () => {
  limiter?.stopBatteryChargeController();
  await withJsonLock?.(record(), async () => {});
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe('the delay itself', () => {
  it('shows three quick steps as seen in the house: at once, after 4 s, and a minute later', async () => {
    const view = createDelayedView(400, { phaseS: 106 }); // a sweep in 14 s
    const seen = [];
    const at = Date.now();
    for (let s = 0; s <= 80; s++) {
      if (s === 0) view.set(180);
      if (s === 9) view.set(50);
      if (s === 19) view.set(0);
      await seconds(1);
      if (view.shown !== seen.at(-1)?.value) seen.push({ value: view.shown, s: (Date.now() - at) / 1000 });
    }
    expect(seen).toEqual([{ value: 180, s: 1 }, { value: 50, s: 14 }, { value: 0, s: 74 }]);
  });

  it('holds a value back in the 10 s after every 180 s round, also after hours without a change', async () => {
    const view = createDelayedView(400, { phaseS: 0 });
    await seconds(5 * HOUR_S + 5);
    view.set(180);
    await seconds(54);
    expect(view.shown).toBe(400);
    await seconds(1);
    expect(view.shown).toBe(180);
    await seconds(20);
    view.set(50);
    await seconds(1);
    expect(view.shown).toBe(50);
  });
});

describe('switched off after a step down', () => {
  // DELAY_FULL=1 takes every second and more moments of the round; the whole suite takes a sample.
  // In the first 10 s of the round a step is shown almost a minute late, at 175 s the 400 A can be.
  const FULL = Boolean(process.env.DELAY_FULL);
  const MOMENTS = process.env.DELAY_MOMENT ? [Number(process.env.DELAY_MOMENT)] : [1, 9, 58, 175];
  const OFFSETS = Array.from({ length: 131 }, (_, s) => s).filter(s => FULL || s % 13 === 0 || s < 3);
  const STEPS = [
    ['from the top level to 180 A', { registerA: 400 }, 3.55, 180],
    ['from the top level to 0 A', { registerA: 400 }, 3.66, 0],
    ['from 180 A to 50 A', { registerA: 180 }, 3.55, 50],
    ['from 50 A to 0 A', { registerA: 50 }, 3.66, 0],
  ];

  for (const momentS of MOMENTS) {
    it.each(STEPS)(`${momentS} s into the round, %s: the current comes back at whatever second that is`, async (_name, from, volts, to) => {
      for (const [config, afterS] of OFFSETS.map((s, i) => [i % 2 ? OFF : DRY, s])) {
        for (const lowAfterS of [0, 200]) {
          const at = `off after ${afterS} s, voltage low ${lowAfterS} s later`;
          house({ ...from, a: 3.45 }, (momentS + 180 * 4 - 710) % 180);
          watchPacks();
          await restart();
          await seconds(700); // everything from before the start has settled; the next tick is at 710 s
          expect(ha.writes, at).toEqual([]);
          ha.a = volts;
          while (ha.writes.length === 0) await seconds(1);
          expect(ha.values(), at).toEqual([to]);
          if (volts < LIMITER.emergencyVoltage) ha.a = 3.45; // one step only
          await seconds(afterS);
          expect(ha.registerA, at).toBe(to);
          await save(config);
          await seconds(lowAfterS);
          expect(ha.registerA, at).toBe(to); // nothing is raised only to be certain
          ha.a = 3.3;
          await seconds(200);
          expect({ registerA: ha.registerA, shown: ha.shown, release: status().release }, at).toEqual({ registerA: 400, shown: '400', release: null });
          expectSafeRaises();
          const n = ha.writes.length;
          await seconds(900);
          expect(ha.writes.length, at).toBe(n);
        }
      }
    }, 120_000);
  }

  it.each([[90], [180], [400], [590]])('also when Home Assistant needs %s s, and across a restart', async (networkS) => {
    for (const isRestarted of [false, true]) {
      ha = ctx.ha = createLimiterHa({ delay: { networkS } });
      await restart();
      await seconds(700);
      ha.a = 3.66;
      await seconds(10);
      expect(ha.registerA).toBe(0);
      await save(OFF);
      if (isRestarted) await restart(OFF);
      ha.a = 3.3;
      await seconds(networkS - 20);
      expect(ha.shown).toBe('400');
      expect(status().release).toMatchObject({ registerA: 400, reason: 'the last command may still be on its way to the register' });
      await seconds(networkS + 700);
      expect(ha.registerA).toBe(400);
      expect(status().release).toBeNull();
    }
  });

  it('a step down that got lost ends the release after ten minutes, without a write', async () => {
    house({}, 0);
    await restart();
    await seconds(700);
    Object.assign(ha, { a: 3.66, loseNext: 1 });
    await seconds(10);
    expect(ha.values()).toEqual([0]);
    await save(OFF);
    ha.a = 3.3;
    await seconds(570);
    expect(status().release).not.toBeNull();
    await seconds(40);
    expect(status().release).toBeNull();
    expect(ha.values()).toEqual([0]);
    expect(ha.registerA).toBe(400);
  });

  it('and not much later when the clock ran ahead at the switch-off', async () => {
    house({}, 0);
    const aheadMs = Date.parse('2027-06-01T00:00:00Z');
    await fs.writeFile(record(), JSON.stringify({ register: 'number.limit', leftA: [400, 0], sinceMs: aheadMs, savedAtMs: aheadMs }));
    await restart(OFF);
    await seconds(570);
    expect(status().release).not.toBeNull();
    await seconds(40);
    expect(status().release).toBeNull();
    expect(ha.writes).toEqual([]);
  });

  it('several steps right before it: every one of them is ours', async () => {
    // 400, 180, 50, 0 A within 20 s; Home Assistant shows 180, then 0.
    for (const offAfterS of [0, 5, 11, 19, 21, 40]) {
      house({}, 100);
      await restart();
      await seconds(700);
      ha.a = 3.55;
      while (ha.registerA === 400) await seconds(1);
      await seconds(offAfterS);
      await save(OFF);
      ha.a = 3.45;
      await seconds(120);
      expect(ha.registerA).toBeLessThan(400);
      expect(status().release).toMatchObject({ registerA: ha.registerA });
      ha.a = 3.3;
      await seconds(130);
      expect(ha.registerA).toBe(400);
      expect(status().release).toBeNull();
    }
  });

  it('the process restarted live before the step was shown: switching off gives it back', async () => {
    for (const offAfterS of [2, 30, 100, HOUR_S]) {
      house({}, 170);
      await restart();
      await seconds(700 - 700 % 180 + 15); // held back for almost a minute from here
      ha.a = 3.66;
      while (ha.registerA === 400) await seconds(1);
      await restart();
      ha.a = 3.45;
      await seconds(offAfterS);
      await save(OFF);
      await seconds(120);
      expect(ha.registerA).toBe(0);
      ha.a = 3.3;
      await seconds(130);
      expect(ha.registerA, `off ${offAfterS} s after the restart`).toBe(400);
      expect(status().release).toBeNull();
    }
  });
});

describe('switched off and on again before the step down is shown', () => {
  /** 0 A sent and held back for almost a minute. */
  async function heldBackZero() {
    house({}, 0);
    watchPacks();
    await restart();
    await seconds(715);
    ha.a = 3.66;
    while (ha.registerA === 400) await seconds(1);
    expect(ha.shown).toBe('400');
  }

  it('the limiter goes on from the 0 A, not from the old value: no raise with a high pack', async () => {
    await heldBackZero();
    await save(OFF);
    ha.a = 3.55;
    await save();
    await seconds(120);
    expect(ha.registerA).toBe(0);
    expectSafeRaises();
  });

  it('and raises it step by step once the voltage is low', async () => {
    await heldBackZero();
    await save(OFF);
    ha.a = 3.45;
    await save();
    await seconds(20);
    ha.a = 3.3;
    ha.writes.length = 0;
    await seconds(400);
    expect(ha.registerA).toBe(400);
    expect(ha.writes.map(w => LEVELS.indexOf(w.fromA) - LEVELS.indexOf(w.value)).filter(steps => steps > 1)).toEqual([]);
  });

  it('the same for a dry run that went live with 0 A in mind already', async () => {
    house({}, 0);
    await restart(DRY);
    ha.a = 3.66;
    await seconds(714);
    expect(status()).toMatchObject({ commandedLevel: 0, observedLevel: 400 });
    await seconds(7); // in the ten seconds after the refresh
    await save();
    expect(ha.values()).toEqual([0]);
    expect(ha.shown).toBe('400');
    await save(OFF);
    ha.a = 3.3;
    await seconds(130);
    expect(ha.registerA).toBe(400);
  });

  it('a dry run that goes live at a limited level takes that level over', async () => {
    house({ registerA: 180, a: 3.45 }, 30);
    await restart(DRY);
    await seconds(60);
    await save();
    await seconds(20);
    await save(OFF);
    ha.a = 3.3;
    await seconds(20);
    expect(ha.values()).toEqual([400]);
  });

  it('switched off once more, it still comes back', async () => {
    await heldBackZero();
    await save(OFF);
    ha.a = 3.45;
    await save();
    await seconds(12); // the loop has read the old 400 A twice
    await save(OFF);
    await seconds(120);
    expect(ha.registerA).toBe(0);
    ha.a = 3.3;
    await seconds(130);
    expect(ha.registerA).toBe(400);
  });
});

describe('the live limiter', () => {
  it('a raise that shows late is not taken for somebody else\'s value, and no step is skipped', async () => {
    for (let phaseS = 0; phaseS < 180; phaseS += 20) {
      house({ registerA: 0, a: 3.45 }, phaseS);
      watchPacks();
      await restart();
      await seconds(700);
      ha.a = 3.3;
      await seconds(400);
      expect(ha.registerA).toBe(400);
      expect(status()).toMatchObject({ status: 'ok', reason: 'at_max' });
      for (const w of ha.writes) expect(LEVELS.indexOf(w.fromA) - LEVELS.indexOf(w.value)).toBeLessThanOrEqual(1);
      const n = ha.writes.length;
      await seconds(HOUR_S);
      expect(ha.writes.length).toBe(n);
    }
  });

  it('a value held back until after the repeat, and then lowered by somebody else, is left alone', async () => {
    house({ registerA: 180, a: 3.45 }, 0);
    await restart();
    await seconds(695);
    ha.a = 3.3;
    while (ha.registerA === 180) await seconds(1);
    expect(ha.shown).toBe('180');
    await shownWithin(400);
    const n = ha.writes.length;
    await seconds(11);
    ha.registerA = 180;
    await seconds(4 * HOUR_S);
    expect(ha.writes.length).toBe(n);
    expect(status()).toMatchObject({ status: 'contention', observedLevel: 180 });
  });

  it.each([[180], [0]])('a step down to %s A that an earlier process sent, and that shows only now, is taken over', async (to) => {
    house({}, 0);
    await restart();
    await seconds(715);
    ha.a = to === 0 ? 3.66 : 3.55;
    while (ha.registerA === 400) await seconds(1);
    ha.a = 3.45;
    await restart();
    expect(status()).toMatchObject({ status: 'seeded', commandedLevel: 400 });
    await shownWithin(to);
    await seconds(20);
    expect(status()).toMatchObject({ status: 'ok', commandedLevel: to });
    ha.a = 3.3;
    await seconds(400);
    expect(ha.registerA).toBe(400);
  });
});

describe('the first minute after a live start, when an earlier process may have sent something', () => {
  it('off and on again does not lower a current that nobody limited', async () => {
    for (const config of [OFF, DRY]) {
      house({}, 30);
      await restart();
      await seconds(5);
      await save(config);
      expect(status().release).toMatchObject({ registerA: 400 });
      await seconds(5);
      await save();
      await seconds(HOUR_S);
      expect(ha.writes).toEqual([]);
      expect(status()).toMatchObject({ status: 'ok', commandedLevel: 400 });
    }
  });

  it('a dry run in between goes live from its own level, as at any other time', async () => {
    house({}, 30);
    await restart();
    await seconds(5);
    await save(DRY);
    ha.a = 3.55;
    await seconds(10);
    expect(status().commandedLevel).toBe(180);
    await save();
    expect(ha.values()).toEqual([50]);
  });

  it('that minute does not start again when a dry run goes live later', async () => {
    house({}, 30);
    await restart();
    await seconds(5);
    await save(DRY);
    await seconds(600);
    ha.registerA = 180; // by hand
    await seconds(120);
    await save();
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status()).toMatchObject({ status: 'contention', observedLevel: 180 });
  });

  it('a value that is no level of the limiter is somebody else\'s, also then', async () => {
    house({}, 30);
    await restart();
    await seconds(5);
    ha.registerA = 100;
    await seconds(HOUR_S);
    expect(status()).toMatchObject({ status: 'contention', observedLevel: 100, commandedLevel: 400 });
    await save(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
  });
});

describe('a 400 A of the release that gets lost', () => {
  it('while a lower level of our own still has to show', async () => {
    // As seen in the house: a sweep shows the 50 A, and the 0 A right after it is held back. It is
    // not somebody's answer to the 400 A.
    house({}, 56);
    await restart();
    await seconds(700);
    ha.a = 3.55;
    while (ha.registerA !== 0) await seconds(1);
    expect(ha.shown).toBe('50');
    ha.loseNext = 4;
    ha.a = 3.3;
    await save(OFF);
    expect(await shownWithin(0)).toBeGreaterThan(40);
    expect(ha.loseNext).toBe(0);
    await seconds(200);
    expect(ha.registerA).toBe(400);
    expect(status().release).toBeNull();
  });

  it('and long after that the entity drops out for a moment', async () => {
    house({}, 30);
    await restart();
    await seconds(700);
    ha.a = 3.66;
    await seconds(10);
    await seconds(70);
    Object.assign(ha, { a: 3.3, loseNext: Infinity });
    ha.writes.length = 0;
    await save(OFF);
    while (ha.writes.length < 8) await seconds(1);
    await seconds(615); // the repeats are more than ten minutes apart by now
    expect(ha.writes.length).toBe(8);
    ha.available = false;
    await seconds(1);
    ha.available = true;
    ha.loseNext = 0;
    await seconds(HOUR_S);
    expect(ha.registerA).toBe(400);
    expect(status().release).toBeNull();
  });
});

describe('the link to the inverter drops for a moment just as the current is raised', () => {
  // Calls get a 200 and are lost. Home Assistant notices `noticedS` after the first that the link is gone;
  // the entity is away for `awayS` and comes back at the old value, with a new last_changed.
  const blip = async (noticedS, awayS) => {
    ha.loseNext = Infinity;
    const n = ha.writes.length;
    while (ha.writes.length === n) await seconds(1);
    expect(ha.writes.at(-1)).toMatchObject({ value: 400, applied: false });
    await seconds(noticedS);
    ha.available = false;
    await seconds(awayS);
    Object.assign(ha, { available: true, loseNext: 0 });
  };
  const BLIPS = [12, 17, 23, 26, 38, 45, 59, 75].flatMap(noticedS => [1, 3, 12].map(awayS => [noticedS, awayS]));

  it.each(BLIPS)('switched off: the current comes back (noticed after %s s, away for %s s)', async (noticedS, awayS) => {
    house({}, 20);
    await restart();
    await seconds(700);
    ha.a = 3.66;
    while (ha.registerA !== 0) await seconds(1);
    await shownWithin(0);
    await save(OFF);
    await seconds(30);
    ha.a = 3.3;
    await blip(noticedS, awayS);
    await seconds(180);
    expect(ha.registerA).toBe(400);
    expect(status().release).toBeNull();
  });

  it.each(BLIPS)('live: the last step up is sent again (noticed after %s s, away for %s s)', async (noticedS, awayS) => {
    house({ registerA: 180, a: 3.45 }, 20);
    await restart();
    await seconds(700);
    ha.a = 3.3;
    await blip(noticedS, awayS);
    await seconds(180);
    expect(ha.registerA).toBe(400);
    expect(status()).toMatchObject({ status: 'ok', reason: 'at_max' });
  });

  it('live: not before a minute is over, and not while a pack is high', async () => {
    house({ registerA: 180, a: 3.45 }, 20);
    await restart();
    await seconds(700);
    ha.a = 3.3;
    ha.loseNext = 1;
    while (ha.writes.length === 0) await seconds(1);
    await seconds(12);
    ha.available = false;
    await seconds(1);
    ha.available = true;
    await seconds(47);
    expect(ha.values()).toEqual([400]);
    ha.b = 3.4;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
    ha.b = 3.39;
    await seconds(10);
    expect(ha.values()).toEqual([400, 400]);
    expect(ha.registerA).toBe(400);
  });

  it('live: also long after the call, while a pack held the repeat back', async () => {
    house({ registerA: 180, a: 3.45 }, 20);
    await restart();
    await seconds(700);
    ha.a = 3.3;
    ha.loseNext = 1;
    while (ha.writes.length === 0) await seconds(1);
    ha.a = 3.45;
    await seconds(HOUR_S);
    ha.available = false;
    await seconds(1);
    ha.available = true;
    await seconds(20);
    ha.a = 3.3;
    await seconds(20);
    expect(ha.values()).toEqual([400, 400]);
    expect(ha.registerA).toBe(400);
  });
});

describe('a settings save at the end of the first minute', () => {
  it('does not lose what an earlier process sent', async () => {
    house({}, 0);
    await restart();
    await seconds(715);
    ha.a = 3.66;
    while (ha.registerA === 400) await seconds(1);
    ha.a = 3.45;
    await restart();
    await seconds(55);
    await save();
    expect(ha.shown).toBe('400');
    await seconds(7); // the 0 A shows, and no tick has seen it
    expect(ha.shown).toBe('0');
    await save();
    expect(status()).toMatchObject({ status: 'ok', commandedLevel: 0 });
  });
});

describe('somebody else\'s value', () => {
  /** Off after 400, 180 and 50 A, with 50 A shown. */
  async function leftAt50() {
    house({}, 100);
    await restart();
    await seconds(700);
    ha.a = 3.55;
    while (ha.registerA !== 50) await seconds(1);
    ha.a = 3.45;
    await save(OFF);
    await shownWithin(50);
    await seconds(10);
    ha.writes.length = 0;
  }

  it('a level the limiter passed on its way down is somebody else\'s once the last one was seen', async () => {
    await leftAt50();
    ha.registerA = 180;
    await seconds(120);
    expect(status().release).toBeNull();
    ha.a = 3.3;
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(ha.registerA).toBe(180);
  });

  it('also when it is set while the add-on is down', async () => {
    await leftAt50();
    limiter.stopBatteryChargeController();
    ha.registerA = 180;
    ha.a = 3.3;
    await seconds(120);
    await restart(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
  });

  it('a level that got lost on the way is ours for ten minutes, not longer', async () => {
    house({}, 100);
    await restart();
    await seconds(700);
    ha.a = 3.55;
    while (ha.registerA !== 180) await seconds(1);
    ha.loseNext = 1;
    await seconds(10);
    expect(ha.values()).toEqual([180, 50]);
    ha.a = 3.45;
    await save(OFF);
    await seconds(660);
    expect(status().release).toMatchObject({ registerA: 180 });
    ha.registerA = 50; // by hand
    await seconds(120);
    expect(status().release).toBeNull();
    ha.a = 3.3;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([180, 50]);
  });

  it('the old value, put back right after the 400 A was shown, looks like the limiter\'s own and is raised again', async () => {
    await leftAt50();
    await seconds(HOUR_S);
    ha.a = 3.3;
    while (ha.registerA !== 400) await seconds(1);
    await shownWithin(400);
    // Back before the next look: a link to the inverter that dropped for a moment looks the same.
    limiter.stopBatteryChargeController();
    ha.registerA = 50;
    await shownWithin(50);
    limiter.startBatteryChargeController(limiterSettings(OFF));
    await seconds(120);
    expect(ha.registerA).toBe(400);
    expect(status().release).toBeNull();
  });

  it('another value, put there right after the 400 A was shown, is left alone', async () => {
    await leftAt50();
    ha.a = 3.3;
    while (ha.registerA !== 400) await seconds(1);
    ha.registerA = 100;
    ha.writes.length = 0;
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status().release).toBeNull();
  });

  it('after an outage that hides what happened to the 400 A, giving the current back comes first', async () => {
    for (const awayS of [15, 200]) {
      await leftAt50();
      Object.assign(ha, { a: 3.3, loseNext: 1 });
      while (ha.writes.length === 0) await seconds(1);
      await seconds(2);
      ha.available = false;
      await seconds(awayS);
      ha.available = true;
      await seconds(120);
      expect(ha.registerA).toBe(400);
      expect(status().release).toBeNull();
    }
  });

  it('the same when the register was unavailable only at the moment of the call', async () => {
    await leftAt50();
    ha.a = 3.3;
    ha.onCall = () => { ha.available = false; ha.onCall = null; };
    while (ha.writes.length === 0) await seconds(1);
    await seconds(2);
    ha.available = true;
    await seconds(60);
    expect(ha.registerA).toBe(400);
  });
});
