// The charge limiter must not leave the battery limited: a raise that got lost is sent
// again, and a limiter that is switched off gives the current back, safely and for certain.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLimiterHa, limiterSettings } from '../helpers/fake-limiter-ha.js';

const ctx = vi.hoisted(() => ({ ha: null }));
vi.mock('../../../api/services/ha-client.ts', () => ({
  fetchHaEntityState: (...args) => ctx.ha.fetchHaEntityState(...args),
  callHaService: (...args) => ctx.ha.callHaService(...args),
}));

const OFF = { enabled: false };
const DRY = { dryRun: true };
const HOUR_S = 3600;

let ha;
let limiter;
let withJsonLock;
let dir;
let previousDataDir;

const seconds = (n) => vi.advanceTimersByTimeAsync(n * 1000);
const record = () => path.join(dir, 'battery-charge-release.json');
const status = () => limiter.getBatteryChargeStatus();
/** The files are real, so wait for them in real time. A slow disk needs a while for every fsync. */
const DISK = { timeout: 20_000, interval: 5 };
const onDisk = (present) => vi.waitUntil(async () => (await fs.stat(record()).then(() => true, () => false)) === present, DISK);
const readRecord = async () => JSON.parse(await fs.readFile(record(), 'utf8'));

async function save(limiterConfig = {}, over = {}) {
  limiter.stopBatteryChargeController();
  await limiter.startBatteryChargeController(limiterSettings(limiterConfig, over));
  await seconds(0);
}

/** The process ends, whatever it was doing; a new one starts with these settings. */
async function restart(limiterConfig = {}, over = {}) {
  limiter?.stopBatteryChargeController();
  // A process that is gone changes no files any more: let the old one finish first.
  await withJsonLock?.(record(), async () => {});
  vi.resetModules();
  limiter = await import('../../../api/services/battery-charge-controller.ts');
  ({ withJsonLock } = await import('../../../api/services/json-store.ts'));
  await limiter.startBatteryChargeController(limiterSettings(limiterConfig, over));
  await seconds(0);
}

/** Live and holding 0 A with pack A at 3.66 V. */
async function holdZero() {
  Object.assign(ha, { a: 3.66 });
  await restart();
  expect(ha.registerA).toBe(0);
  ha.writes.length = 0;
}

beforeEach(async () => {
  // setImmediate stays real: the record is written to a real directory.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-22T12:00:00Z'));
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) vi.spyOn(console, level).mockImplementation(() => {});
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'charge-release-'));
  previousDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  ha = ctx.ha = createLimiterHa();
  limiter = null;
  withJsonLock = null;
});

afterEach(async () => {
  limiter?.stopBatteryChargeController();
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe('a raise that gets lost', () => {
  /** Live at 180 A after a reduction; the next raise is due in 30 s. */
  async function reducedTo180() {
    ha.a = 3.55;
    await restart();
    expect(ha.registerA).toBe(180);
    ha.a = 3.3;
    ha.writes.length = 0;
  }

  it('is sent again after the dwell time when the register did not move', async () => {
    await reducedTo180();
    ha.loseNext = 1;
    await seconds(30);
    expect(ha.values()).toEqual([400]);
    await seconds(20);
    expect(ha.values()).toEqual([400]); // not before the dwell time is over
    await seconds(10);
    expect(ha.values()).toEqual([400, 400]);
    expect(ha.registerA).toBe(400);
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400, 400]);
    expect(status()).toMatchObject({ status: 'ok', reason: 'at_max' });
  });

  it.each([
    ['for a moment, back before the next tick', 3],
    ['for some minutes', 200],
  ])('is sent again when the entity drops out just as the raise arrives, %s', async (_name, awayS) => {
    await reducedTo180();
    ha.onCall = () => { ha.available = false; ha.onCall = null; };
    await seconds(30);
    expect(ha.writes).toMatchObject([{ value: 400, applied: false }]);
    await seconds(awayS);
    expect(ha.values()).toEqual([400]);
    ha.available = true;
    await seconds(60);
    expect(ha.values()).toEqual([400, 400]);
    expect(ha.registerA).toBe(400);
  });

  it('is sent again when the entity drops out later, after it was seen not to follow', async () => {
    await reducedTo180();
    ha.loseNext = 1;
    await seconds(40);
    ha.available = false;
    await seconds(60);
    ha.available = true;
    await seconds(20);
    expect(ha.registerA).toBe(400);
  });

  it('repeats the same step, not the next one', async () => {
    ha.a = 3.55;
    await restart();
    await seconds(10);
    expect(ha.registerA).toBe(50);
    ha.a = 3.3;
    ha.writes.length = 0;
    ha.loseNext = 1;
    await seconds(120);
    expect(ha.values()).toEqual([180, 180, 400]);
  });

  it.each([
    ['already has', 50, [50, 180, 400]],
    ['is already above', 180, [50, 180, 400]],
  ])('a step up to a level that the register %s is not a lost one', async (_name, registerA, expected) => {
    // 0 A was given while reading failed, and did not arrive.
    ha.registerA = registerA;
    ha.b = 3.45;
    await restart();
    Object.assign(ha, { a: 3.66, readFails: true, loseNext: 1 });
    await seconds(10);
    expect(ha.values()).toEqual([0]);
    expect(ha.registerA).toBe(registerA);
    Object.assign(ha, { a: 3.3, b: 3.3, readFails: false });
    ha.writes.length = 0;
    await seconds(120);
    expect(ha.values()).toEqual(expected);
  });

  it('waits longer every time when the register never follows', async () => {
    await reducedTo180();
    ha.loseNext = Infinity;
    await seconds(24 * HOUR_S);
    const gapsS = ha.writes.slice(1).map((w, i) => (w.atMs - ha.writes[i].atMs) / 1000);
    expect(new Set(ha.values())).toEqual(new Set([400]));
    expect(gapsS.slice(0, 9)).toEqual([30, 30, 30, 40, 80, 160, 320, 640, 1280]);
    expect(Math.max(...gapsS)).toBe(HOUR_S);
    expect(ha.writes.length).toBeLessThan(36);

    ha.loseNext = 0;
    await seconds(HOUR_S);
    expect(ha.registerA).toBe(400);
  });

  it('waits longer too when Home Assistant refuses the repeated call', async () => {
    await reducedTo180();
    ha.loseNext = 1;
    await seconds(30);
    let calls = 0;
    ha.callFails = true;
    ha.onCall = () => { calls += 1; };
    await seconds(HOUR_S);
    expect(calls).toBeGreaterThan(3);
    expect(calls).toBeLessThan(12);
  });

  it('keeps that wait over a settings save', async () => {
    await reducedTo180();
    ha.loseNext = Infinity;
    for (let t = 0; t < 600; t += 5) {
      await save();
      await seconds(5);
    }
    expect(ha.writes.length).toBeLessThan(9);
  });

  it('is not repeated once the register followed: a lower value after that is another owner', async () => {
    await reducedTo180();
    await seconds(40);
    expect(ha.registerA).toBe(400);
    ha.registerA = 180;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
    expect(status()).toMatchObject({ status: 'contention', observedLevel: 180 });
  });

  it.each([
    ['at once', 0],
    ['after two seconds', 2],
  ])('is not repeated when an automation lowers the register again between two ticks (it follows %s)', async (_name, lagS) => {
    await reducedTo180();
    ha.lagS = lagS;
    await seconds(30 + lagS);
    expect(ha.registerA).toBe(400);
    ha.registerA = 180; // no tick has seen the 400 A
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
    expect(status()).toMatchObject({ status: 'contention', observedLevel: 180 });
  });

  it('is not repeated either when the look right after it fails', async () => {
    await reducedTo180();
    ha.lagS = 2;
    await seconds(29);
    ha.onCall = () => { ha.readFails = true; };
    await seconds(1);
    expect(ha.values()).toEqual([400]);
    ha.readFails = false;
    await seconds(3);
    ha.registerA = 180;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
  });

  it('is not repeated when an outage right after it hides what happened', async () => {
    // Accepted, and gone before the next tick: it may have followed and been lowered since.
    await reducedTo180();
    ha.loseNext = 1;
    await seconds(35);
    ha.available = false;
    await seconds(60);
    ha.available = true;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
    expect(status()).toMatchObject({ status: 'contention', observedLevel: 180 });
    // Switching off still gives it back: 180 A is what the limiter left.
    await save(OFF);
    expect(ha.registerA).toBe(400);
  });

  it('is not repeated when somebody else sets another value first', async () => {
    await reducedTo180();
    ha.loseNext = 1;
    await seconds(40);
    ha.registerA = 100;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
    expect(status().status).toBe('contention');
  });

  it.each([
    ['a pack at the restore voltage', { b: 3.4 }, {}],
    ['a missing pack that was last seen there', { b: 3.4 }, { b: null }],
  ])('is not repeated with %s', async (_name, first, then) => {
    await reducedTo180();
    ha.loseNext = 1;
    await seconds(30);
    Object.assign(ha, first);
    await seconds(10);
    Object.assign(ha, then);
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
    ha.b = 3.39;
    await seconds(10);
    expect(ha.values()).toEqual([400, 400]);
    expect(ha.registerA).toBe(400);
  });

  it('does not change how the current is lowered', async () => {
    await reducedTo180();
    ha.loseNext = 1;
    await seconds(50);
    ha.a = 3.55;
    await seconds(10); // the register is at the reduced level already: taken over, not written
    expect(ha.values()).toEqual([400]);
    expect(status()).toMatchObject({ reason: 'reduce', commandedLevel: 180 });
    await seconds(10);
    expect(ha.values()).toEqual([400, 50]);
    ha.a = 3.64;
    await seconds(10);
    expect(ha.values()).toEqual([400, 50, 0]);
  });
});

describe('lowering, unchanged', () => {
  it('a 0 A that got lost while reading fails is corrected by the first read that works', async () => {
    // Known and left as it is: until then it counts as given.
    await restart();
    Object.assign(ha, { a: 3.66, readFails: true, loseNext: 1 });
    await seconds(120);
    expect(ha.values()).toEqual([0]);
    expect(ha.registerA).toBe(400);
    ha.readFails = false;
    await seconds(10);
    expect(ha.values()).toEqual([0, 0]);
    expect(ha.registerA).toBe(0);
  });
});

describe.each([['off', OFF, 'disabled'], ['to dry run', DRY, 'dry-run']])('switching the limiter %s while it holds the current down', (_name, config) => {
  it('writes the top level only once every pack is below the restore voltage, and once', async () => {
    await holdZero();
    await save(config);
    await seconds(2 * HOUR_S);
    ha.a = 3.4; // at the restore voltage is not below it
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(ha.registerA).toBe(0);

    ha.a = 3.399;
    await seconds(10);
    expect(ha.values()).toEqual([400]);
    expect(ha.registerA).toBe(400);
    await seconds(10);
    expect(status().release).toBeNull();
    await onDisk(false);

    // From here on nobody owns the register.
    ha.a = 3.66;
    await seconds(HOUR_S);
    ha.registerA = 0;
    ha.a = 3.3;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
  });

  it('gives the current back when the register was unavailable at that moment', async () => {
    await holdZero();
    ha.available = false;
    ha.a = 3.3;
    await save(config);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    ha.available = true;
    await seconds(10);
    expect(ha.values()).toEqual([400]);
    expect(ha.registerA).toBe(400);
  });

  it('sends it again until the register follows, waiting longer every time', async () => {
    await holdZero();
    ha.a = 3.3;
    ha.loseNext = Infinity;
    await save(config);
    await seconds(24 * HOUR_S);
    const gapsS = ha.writes.slice(1).map((w, i) => (w.atMs - ha.writes[i].atMs) / 1000);
    expect(gapsS[0]).toBeLessThanOrEqual(15);
    expect(Math.max(...gapsS)).toBeGreaterThanOrEqual(HOUR_S);
    expect(ha.writes.length).toBeLessThan(40);
    expect(new Set(ha.values())).toEqual(new Set([400]));

    ha.loseNext = 0;
    await seconds(HOUR_S + 20);
    expect(ha.registerA).toBe(400);
    expect(status().release).toBeNull();
  });

  it('checks the voltages again before it repeats a lost write', async () => {
    await holdZero();
    ha.a = 3.3;
    ha.loseNext = 1;
    await save(config);
    expect(ha.values()).toEqual([400]);
    ha.b = 3.45;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
    ha.b = 3.3;
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it('survives an unexpected error in a check', async () => {
    await holdZero();
    ha.a = 3.3;
    const allSettled = vi.spyOn(Promise, 'allSettled').mockImplementation(() => { throw new Error('boom'); });
    await save(config);
    expect(console.error).toHaveBeenCalledWith('[battery-charge-controller] release error:', 'boom');
    allSettled.mockRestore();
    await seconds(30);
    expect(ha.registerA).toBe(400);
  });

  it('a save during the write does not send it twice', async () => {
    await holdZero();
    ha.a = 3.3;
    const call = ha.callHaService;
    let deliver;
    ha.callHaService = (args) => new Promise((resolve) => { deliver = () => resolve(call(args)); });
    await save(config);
    expect(deliver).toBeTypeOf('function');
    ha.callHaService = call;
    await save(config);
    expect(ha.writes).toEqual([]);
    deliver();
    await seconds(60);
    expect(ha.values()).toEqual([400]);
  });

  it('a record from a clock that ran ahead does not hold the release up', async () => {
    ha.registerA = 100;
    const ahead = Date.parse('2027-06-01T00:00:00Z');
    await fs.writeFile(record(), JSON.stringify({ register: 'number.limit', leftA: [0], sinceMs: ahead, savedAtMs: ahead }));
    await restart(config);
    await seconds(40);
    expect(status().release).toBeNull();
    expect(ha.writes).toEqual([]);
  });

  it('survives a call that fails', async () => {
    await holdZero();
    ha.a = 3.3;
    ha.callFails = true;
    await save(config);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('restoring the top rung (400A) failed: HA returned 500'));
    expect(status().release).toMatchObject({ registerA: 0, reason: '400A could not be sent (HA returned 500)' });
    await seconds(20);
    expect(ha.registerA).toBe(0);
    ha.callFails = false;
    await seconds(60);
    expect(ha.registerA).toBe(400);
  });

  it.each([
    ['another value', 100],
    ['a level of the limiter that it did not leave', 180],
    ['the top level', 400],
    ['no limit', -1],
  ])('stops when somebody else sets %s', async (_what, value) => {
    await holdZero();
    await save(config);
    await seconds(60);
    ha.registerA = value;
    await seconds(20);
    expect(status().release).toBeNull();
    await onDisk(false);
    ha.a = 3.3;
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(ha.registerA).toBe(value);
  });

  it('is not lost, doubled or restarted by further saves', async () => {
    await holdZero();
    await save(config);
    for (let i = 0; i < 60; i++) { await save(config); await seconds(1); }
    expect(ha.writes).toEqual([]);

    // Register does not follow: saving every second must not send more often either.
    ha.a = 3.3;
    ha.loseNext = Infinity;
    for (let i = 0; i < 300; i++) { await save(i % 2 ? OFF : DRY); await seconds(1); }
    const n = ha.writes.length;
    expect(n).toBeGreaterThan(3);
    expect(n).toBeLessThan(9);

    ha.loseNext = 0;
    for (let i = 0; i < 400; i++) { await save(config); await seconds(1); }
    expect(ha.writes.length).toBe(n + 1);
    expect(ha.registerA).toBe(400);
  });

  it('ends when the limiter goes live again, which takes over from the register', async () => {
    await holdZero();
    await save(config);
    ha.a = 3.3;
    ha.available = false; // the release cannot finish first
    await seconds(60);
    ha.available = true;
    await save();
    expect(ha.writes).toEqual([]);
    expect(status()).toMatchObject({ status: 'seeded', commandedLevel: 0, release: null });
    await onDisk(false);
    await seconds(100);
    expect(ha.values()).toEqual([50, 180, 400]); // step by step again, not at once
  });

  it('protects at once when the limiter goes live again with a high cell', async () => {
    ha.a = 3.55;
    await restart();
    expect(ha.registerA).toBe(180);
    await save(config);
    ha.writes.length = 0;
    ha.a = 3.66;
    await save();
    expect(ha.values()).toEqual([0]);
    ha.a = 3.45;
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([0]);
  });
});

describe('after the current came back in dry run', () => {
  it('going live does not lower it again', async () => {
    await holdZero();
    await save(DRY);
    ha.a = 3.3;
    await seconds(15);
    expect(ha.values()).toEqual([400]);
    expect(status().release).toBeNull();
    await save();
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
  });
});

describe('what the release waits for', () => {
  it.each([
    ['last seen high', async () => { ha.a = null; }, 'no valid cell voltage from Pack A (last 3.660 V)'],
    ['showing 0 V', async () => { ha.a = 0; }, 'no valid cell voltage from Pack A (last 3.660 V)'],
    ['gone, and the other one too', async () => { Object.assign(ha, { a: null, b: null }); }, 'no valid cell voltage from Pack A (last 3.660 V), Pack B (last 3.300 V)'],
    ['high, by name', async () => { ha.a = 3.45; }, 'Pack A at 3.450 V, has to drop below 3.4 V'],
    ['never seen since a restart', async () => { ha.a = null; await restart(OFF); }, 'no valid cell voltage from Pack A (never seen)'],
  ])('a pack %s', async (_name, change, reason) => {
    await holdZero();
    await save(OFF);
    await change();
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status().release).toEqual({
      registerA: 0, topLevel: 400, since: '2026-12-22T12:00:00.000Z', reason,
    });
    Object.assign(ha, { a: 3.3, b: 3.3 });
    await seconds(10);
    expect(ha.values()).toEqual([400]);
  });

  it('a pack that went high and then missing while the register was away', async () => {
    await holdZero();
    await save(OFF);
    ha.available = false;
    await seconds(60);
    ha.b = 3.45;
    await seconds(20);
    ha.b = null;
    ha.a = 3.3;
    await seconds(20);
    ha.available = true;
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status().release.reason).toBe('no valid cell voltage from Pack B (last 3.450 V)');
  });

  it('not for a missing pack that was last seen low, as for any raise', async () => {
    await holdZero();
    await save(OFF);
    ha.b = null;
    await seconds(60);
    ha.a = 3.3;
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it.each([
    ['unavailable', () => { ha.available = false; }, 'the charge-current register is unavailable'],
    ['not answering', () => { ha.readFails = true; }, 'the charge-current register cannot be read (timeout)'],
  ])('a register that is %s', async (_name, change, reason) => {
    await holdZero();
    change();
    await save(OFF);
    expect(status()).toMatchObject({ enabled: false, release: { registerA: null, reason } });
  });

  it('says that the register does not follow', async () => {
    await holdZero();
    Object.assign(ha, { a: 3.3, loseNext: Infinity });
    await save(OFF);
    expect(status().release.reason).toBe('400A sent, waiting for the register to follow');
    await seconds(70);
    expect(status().release).toMatchObject({ registerA: 0, reason: '400A sent 4 times, the register does not follow' });
  });

  it('follows a renamed sensor in the settings', async () => {
    await holdZero();
    await save(OFF);
    ha.a = null;
    await seconds(60);
    const { essConfig } = limiterSettings();
    const batteries = [{ name: 'Pack A', maxCellVoltageEntity: 'sensor.b' }];
    await save(OFF, { essConfig: { ...essConfig, batteries } });
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it('writes the register it limited, also when the settings name another one now', async () => {
    await holdZero();
    ha.a = 3.3;
    const { essConfig } = limiterSettings();
    await save(OFF, { essConfig: { ...essConfig, system: { maxChargeCurrentEntity: 'number.other' } } });
    expect(ha.registerA).toBe(400);
  });

  it.each([
    ['cell voltage sensors', {}, { essConfig: { batteries: [] } }, 'no cell voltage sensor is configured'],
    ['current levels', { currentLevels: undefined }, {}, 'no current levels are configured'],
    ['limiter settings', {}, { batteryChargeControl: undefined }, 'no current levels are configured'],
  ])('never writes without %s in the settings', async (_name, config, over, reason) => {
    await holdZero();
    ha.a = 3.3;
    await save({ ...OFF, ...config }, over);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status().release.reason).toBe(reason);
  });
});

describe('what the limiter left in the register', () => {
  it('a raise that got lost right before the switch-off is made good', async () => {
    ha.a = 3.55;
    await restart();
    ha.a = 3.3;
    ha.loseNext = 1;
    await seconds(35);
    expect(ha.registerA).toBe(180);
    await save(OFF);
    expect(ha.registerA).toBe(400);
  });

  it('a last 0 A that the register still has to show does not end the release early', async () => {
    // Home Assistant shows the new value of a real register seconds after the call.
    await restart();
    ha.a = 3.66;
    ha.loseNext = 1;
    await seconds(10);
    expect(ha.values()).toEqual([0]);
    await save(OFF); // the register reads 400 A
    await seconds(5);
    ha.registerA = 0; // now it arrives
    await seconds(HOUR_S);
    expect(status().release).toMatchObject({ registerA: 0 });
    ha.a = 3.3;
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it('a 0 A call that failed may have arrived too', async () => {
    await restart();
    Object.assign(ha, { a: 3.66, callFails: true });
    await seconds(10);
    ha.registerA = 0;
    ha.callFails = false;
    await save(OFF);
    ha.a = 3.3;
    await seconds(20);
    expect(ha.registerA).toBe(400);
  });

  it('waits for a tick that is still writing', async () => {
    await restart();
    let deliver;
    const realCall = ha.callHaService;
    ha.callHaService = (args) => new Promise((resolve) => { deliver = () => resolve(realCall(args)); });
    ha.a = 3.66;
    await seconds(10);
    ha.a = 3.3;
    await save(OFF);
    ha.callHaService = realCall;
    await seconds(20);
    expect(ha.writes).toEqual([]);
    deliver(); // the old 0 A lands after the switch-off
    await seconds(1);
    expect(ha.values()).toEqual([0, 400]);
    expect(ha.registerA).toBe(400);
  });

  it('a tick that was still reading at the switch-off can lower the current once more', async () => {
    await restart();
    await seconds(60); // from here on nothing of an earlier process can show up
    const read = ha.fetchHaEntityState;
    let answer;
    ha.fetchHaEntityState = (args) => (args.entityId === 'sensor.b'
      ? new Promise((resolve) => { answer = () => resolve(read(args)); })
      : read(args));
    ha.a = 3.66;
    await seconds(10);
    await save(OFF);
    ha.fetchHaEntityState = read;
    answer();
    await seconds(1);
    expect(ha.values()).toEqual([0]);
    await onDisk(true);
    expect((await readRecord()).leftA).toContain(0);
    ha.a = 3.3;
    await seconds(10);
    expect(ha.values()).toEqual([0, 400]);
  });

  describe('a tick that is still reading at the switch-off', () => {
    /** At 400 A, with a tick that waits for pack B. Returns the late answer. */
    async function hangingTick() {
      await restart();
      await seconds(60); // from here on nothing of an earlier process can show up
      const read = ha.fetchHaEntityState;
      let answer;
      ha.fetchHaEntityState = (args) => (args.entityId === 'sensor.b'
        ? new Promise((resolve) => { answer = () => resolve(read(args)); })
        : read(args));
      await seconds(10);
      ha.fetchHaEntityState = read;
      return () => answer();
    }

    it('and changes nothing leaves nothing to give back', async () => {
      const answer = await hangingTick();
      await save(OFF);
      const { reads } = ha;
      answer();
      await seconds(HOUR_S);
      expect(ha.writes).toEqual([]);
      expect(ha.reads).toBeLessThanOrEqual(reads + 2); // only the tick itself
      expect(status().release).toBeNull();
      await onDisk(false);
    });

    it('does not bring the release back when the limiter is live again', async () => {
      const answer = await hangingTick();
      ha.a = 3.66;
      await save(OFF);
      await save();
      answer();
      await seconds(20);
      expect(ha.registerA).toBe(0);
      expect(status().release).toBeNull();
      await onDisk(false);
    });
  });

  it('the sensors are gone from the settings before the switch-off', async () => {
    await holdZero();
    const noSensors = { essConfig: { ...limiterSettings().essConfig, batteries: [] } };
    await save({}, noSensors);
    expect(status().status).toBe('misconfigured');
    await save(OFF, noSensors);
    ha.a = 3.3;
    await seconds(60);
    expect(ha.writes).toEqual([]);
    expect(status().release).toMatchObject({ reason: 'no cell voltage sensor is configured' });
    await save(OFF);
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it('a limiter that never had a sensor or a register gives nothing back', async () => {
    ha.registerA = 0;
    for (const essConfig of [{ batteries: [], system: { maxChargeCurrentEntity: 'number.limit' } }, { ...limiterSettings().essConfig, system: {} }]) {
      await restart({}, { essConfig });
      await save(OFF);
      await seconds(60);
      expect(status().release).toBeNull();
    }
    expect(ha.writes).toEqual([]);
  });

  it('a value the limiter only took over is given back too', async () => {
    ha.registerA = 120;
    await restart();
    expect(status().commandedLevel).toBe(180);
    await save(OFF);
    expect(ha.values()).toEqual([400]);
  });

  it('a limiter that never got a reading gives back what an earlier process left', async () => {
    Object.assign(ha, { registerA: 0, a: null, b: null });
    await restart();
    expect(status().status).toBe('no_voltage');
    await save(OFF);
    await seconds(60);
    expect(ha.writes).toEqual([]);
    Object.assign(ha, { a: 3.3, b: 3.3 });
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it('off, live and off again without one reading in between keeps the release', async () => {
    ha.registerA = 120;
    ha.b = 3.45;
    await restart();
    await save(OFF);
    Object.assign(ha, { a: null, b: null });
    await save();
    await save(OFF);
    Object.assign(ha, { a: 3.3, b: 3.3 });
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it.each([
    ['a lower limit of the owner', 300],
    ['the top level', 400],
    ['no limit', -1],
  ])('%s is not touched', async (_name, value) => {
    ha.registerA = value;
    await restart();
    await seconds(60);
    await save(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status().release).toBeNull();
    await onDisk(false);
  });

  it('a level that an automation put back right after the last raise is not touched', async () => {
    ha.a = 3.55;
    await restart();
    ha.a = 3.3;
    await seconds(30);
    expect(ha.registerA).toBe(400);
    ha.registerA = 180;
    ha.writes.length = 0;
    await save(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(ha.registerA).toBe(180);
  });

  it('a value that somebody else set while the limiter was live is not touched', async () => {
    ha.a = 3.55;
    await restart();
    expect(ha.registerA).toBe(180);
    ha.a = 3.45;
    ha.registerA = 100;
    await seconds(60);
    ha.a = 3.3;
    ha.writes.length = 0;
    await save(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(ha.registerA).toBe(100);
  });
});

describe('a restart during the wait', () => {
  it.each([['off', OFF], ['in dry run', DRY]])('goes on with the release when the limiter is %s', async (_name, config) => {
    await holdZero();
    await save(OFF);
    // What the register read before counts until the 0 A was seen; then only the 0 A is left.
    const nowMs = Date.now();
    await vi.waitUntil(async () => (await readRecord()).leftA.length === 1, DISK);
    expect(await readRecord()).toEqual({
      register: 'number.limit', leftA: [0], sinceMs: nowMs, savedAtMs: nowMs,
    });
    await seconds(600);
    await restart(config);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status().release).toMatchObject({ registerA: 0, since: '2026-12-22T12:00:00.000Z' });
    ha.a = 3.3;
    await seconds(20);
    expect(ha.values()).toEqual([400]);
    await onDisk(false);
    await restart(config);
    await seconds(HOUR_S);
    expect(ha.values()).toEqual([400]);
  });

  it('the record is on disk when the save returns, also with a high cell at that moment', async () => {
    await holdZero();
    limiter.stopBatteryChargeController();
    await limiter.startBatteryChargeController(limiterSettings(OFF));
    expect(await readRecord()).toMatchObject({ register: 'number.limit', leftA: [400, 0] });
  });

  it('drops the record when the limiter is live', async () => {
    await holdZero();
    await save(OFF);
    await restart();
    await onDisk(false);
    expect(status()).toMatchObject({ enabled: true, release: null });
    ha.a = 3.3;
    await seconds(130);
    expect(ha.values()).toEqual([50, 180, 400]);
  });

  it('ends without a write when somebody else set the register meanwhile', async () => {
    await holdZero();
    await save(OFF);
    limiter.stopBatteryChargeController();
    ha.registerA = 100;
    ha.a = 3.3;
    await seconds(600);
    await restart(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    await onDisk(false);
  });

  it('right after a last 0 A that is still on its way does not end the release', async () => {
    await restart();
    Object.assign(ha, { a: 3.66, loseNext: 1 });
    await seconds(10);
    await save(OFF);
    await restart(OFF); // the register still reads 400 A
    await seconds(5);
    ha.registerA = 0;
    ha.a = 3.3;
    await seconds(30);
    expect(ha.registerA).toBe(400);
  });

  it('keeps the record fresh, so that a wait of more than a week survives it too', async () => {
    await holdZero();
    await save(OFF);
    for (let day = 4; day <= 12; day += 4) {
      vi.setSystemTime(Date.parse('2026-12-22T12:00:00Z') + day * 24 * HOUR_S * 1000);
      await seconds(30);
      await vi.waitUntil(async () => Date.now() - (await readRecord()).savedAtMs < HOUR_S * 1000, DISK);
    }
    await restart(OFF);
    ha.a = 3.3;
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it.each([
    ['empty', ''],
    ['cut off', '{"register":"number.lim'],
    ['null', 'null'],
    ['a list', '[]'],
    ['without a register', JSON.stringify({ leftA: [0], sinceMs: 1, savedAtMs: Date.parse('2026-12-22T11:00:00Z') })],
    ['with an empty register', JSON.stringify({ register: '', leftA: [0], sinceMs: 1, savedAtMs: Date.parse('2026-12-22T11:00:00Z') })],
    ['without values', JSON.stringify({ register: 'number.limit', leftA: [], sinceMs: 1, savedAtMs: Date.parse('2026-12-22T11:00:00Z') })],
    ['with text as a value', JSON.stringify({ register: 'number.limit', leftA: ['0'], sinceMs: 1, savedAtMs: Date.parse('2026-12-22T11:00:00Z') })],
    ['with a negative value', JSON.stringify({ register: 'number.limit', leftA: [-1], sinceMs: 1, savedAtMs: Date.parse('2026-12-22T11:00:00Z') })],
    ['without a start', JSON.stringify({ register: 'number.limit', leftA: [0], savedAtMs: Date.parse('2026-12-22T11:00:00Z') })],
    ['without a time', JSON.stringify({ register: 'number.limit', leftA: [0], sinceMs: 1 })],
    ['with an impossible time', JSON.stringify({ register: 'number.limit', leftA: [0], sinceMs: 1e20, savedAtMs: Date.parse('2026-12-22T11:00:00Z') })],
    ['more than a week old', JSON.stringify({ register: 'number.limit', leftA: [0], sinceMs: 1, savedAtMs: Date.parse('2026-12-15T11:59:59Z') })],
  ])('a record that is %s starts normally, writes nothing and is removed', async (_name, content) => {
    ha.registerA = 0;
    await fs.writeFile(record(), content);
    await restart(OFF);
    await seconds(HOUR_S);
    expect(ha.reads).toBe(0);
    expect(ha.writes).toEqual([]);
    expect(status().release).toBeNull();
    expect(console.warn.mock.calls.flat().join(' ')).toContain('battery-charge-release.json');
    await onDisk(false);
  });

  it('a record of less than a week old is used', async () => {
    ha.registerA = 0;
    await fs.writeFile(record(), JSON.stringify({ register: 'number.limit', leftA: [0], sinceMs: 1, savedAtMs: Date.parse('2026-12-15T12:00:00Z') }));
    await restart(OFF);
    expect(ha.values()).toEqual([400]);
  });

  it('a record that can be neither read nor removed does not stop the start', async () => {
    ha.registerA = 0;
    await fs.mkdir(record());
    await restart(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not remove'), expect.any(String));
  });

  it('gives the current back also when the record cannot be saved', async () => {
    await holdZero();
    await fs.rm(dir, { recursive: true });
    await fs.writeFile(dir, 'not a directory');
    await save(OFF);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not save'), expect.any(String));
    ha.a = 3.3;
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });
});

describe('a limiter that is off', () => {
  it.each([['off', OFF], ['in dry run', DRY]])('never writes when it is %s from the start without a record', async (_name, config) => {
    ha.registerA = 0;
    await restart(config);
    await seconds(HOUR_S);
    for (const volts of [3.55, 3.66, 3.3]) { ha.a = volts; await save(config); await seconds(600); }
    await save(OFF);
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(status().release).toBeNull();
    await onDisk(false);
  });

  it('does not even read anything without a release', async () => {
    ha.registerA = 0;
    await restart(OFF);
    await seconds(HOUR_S);
    expect(ha.reads).toBe(0);
  });

  it('writes nothing any more once the process is stopping', async () => {
    await holdZero();
    await save(OFF);
    ha.a = 3.3;
    limiter.stopBatteryChargeController();
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect((await readRecord()).leftA).toContain(0);
  });

  it('an answer that comes too late does not end the next release', async () => {
    await holdZero();
    await save(OFF);
    const read = ha.fetchHaEntityState;
    let answer;
    ha.fetchHaEntityState = (args) => (args.entityId === 'number.limit'
      ? new Promise((resolve) => { answer = () => resolve({ state: '400', last_changed: 'long ago' }); })
      : read(args));
    await seconds(40);
    ha.fetchHaEntityState = read;
    await save();
    await save(OFF);
    answer();
    await seconds(60);
    expect(status().release).toMatchObject({ registerA: 0 });
    ha.a = 3.3;
    await seconds(10);
    expect(ha.registerA).toBe(400);
  });

  it.each([
    ['the register', 'number.limit'],
    ['a pack', 'sensor.b'],
  ])('drops a check that is waiting for %s when the limiter goes live', async (_name, slowEntity) => {
    await holdZero();
    await save(OFF);
    const read = ha.fetchHaEntityState;
    let answer;
    ha.fetchHaEntityState = (args) => (args.entityId === slowEntity
      ? new Promise((resolve) => { answer = () => resolve(read(args)); })
      : read(args));
    ha.a = 3.3;
    await seconds(10);
    ha.fetchHaEntityState = read;
    await save();
    ha.a = 3.45; // the live limiter holds here
    answer();
    await seconds(HOUR_S);
    expect(ha.writes).toEqual([]);
    expect(ha.registerA).toBe(0);
  });
});
