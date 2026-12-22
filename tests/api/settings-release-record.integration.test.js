// POST /settings and the record of a charge current that is still limited: the real route, limiter
// and data directory, with a disk that can be made to hang for that one file.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { post } from './helpers/express-test-client.js';
import { createLimiterHa, limiterSettings } from './helpers/fake-limiter-ha.js';

const ctx = vi.hoisted(() => ({ ha: null, hanging: null, hungAtMs: null }));
vi.mock('../../api/services/ha-client.ts', () => ({
  fetchHaEntityState: (...args) => ctx.ha.fetchHaEntityState(...args),
  callHaService: (...args) => ctx.ha.callHaService(...args),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = (await importOriginal()).default;
  const open = async (file, ...args) => {
    if (ctx.hanging && String(file).includes('battery-charge-release')) {
      ctx.hungAtMs ??= Date.now();
      await ctx.hanging;
    }
    return real.open(file, ...args);
  };
  return { ...real, open, default: { ...real, open } };
});
vi.mock('../../api/services/auto-calculate.ts');
vi.mock('../../api/services/dess-price-refresh.ts');
vi.mock('../../api/services/shore-optimizer.ts');
vi.mock('../../api/services/balance-tuner.ts');
vi.mock('../../api/services/prediction-auto-select.ts');

const OFF = { batteryChargeControl: { enabled: false } };
const SETTINGS = limiterSettings({ maxCellVoltageEntities: ['sensor.a', 'sensor.b'], maxChargeCurrentEntity: 'number.limit' });
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

let dir;
let router;
let limiter;
let balance;
let predictions;
let letGo;
const isOnDisk = () => fs.stat(path.join(dir, 'battery-charge-release.json')).then(() => true, () => false);

/** The disk stops answering for the record, until `letGo`. */
function hangRecord() {
  ctx.hungAtMs = null;
  ctx.hanging = new Promise(resolve => { letGo = () => { ctx.hanging = null; resolve(); }; });
}

beforeEach(async () => {
  for (const level of ['log', 'info', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'optivolt-settings-record-'));
  process.env.DATA_DIR = dir;
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify(SETTINGS));
  letGo = () => {};
  vi.resetModules();
  router = (await import('../../api/routes/settings.ts')).default;
  limiter = await import('../../api/services/battery-charge-controller.ts');
  balance = await import('../../api/services/balance-tuner.ts');
  predictions = await import('../../api/services/prediction-auto-select.ts');

  // Live, holding 0 A with a high cell.
  ctx.ha = createLimiterHa({ a: 3.66 });
  expect((await post(router, '/', {})).status).toBe(200);
  await vi.waitUntil(() => ctx.ha.registerA === 0);
  vi.mocked(balance.startBalanceTuner).mockClear();
  vi.mocked(predictions.startPredictionAutoSelect).mockClear();
});

afterEach(async () => {
  letGo();
  limiter.stopBatteryChargeController();
  await limiter.startBatteryChargeController(limiterSettings(OFF.batteryChargeControl)); // the last file work is done
  limiter.stopBatteryChargeController();
  vi.restoreAllMocks();
  delete process.env.DATA_DIR;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe('POST /settings that switches the charge limiter off', () => {
  it('answers only once the record is on disk', async () => {
    hangRecord();
    let answer = null;
    const answered = post(router, '/', OFF).then(async (res) => { answer = { status: res.status, isOnDisk: await isOnDisk() }; });
    await vi.waitUntil(() => ctx.hungAtMs !== null, { timeout: 10_000 });
    await sleep(100);
    expect(answer).toBeNull();
    expect(await isOnDisk()).toBe(false);
    letGo();
    await answered;
    expect(answer).toEqual({ status: 200, isOnDisk: true });
  });

  it('starts the other controllers at once and answers within two seconds when the disk hangs', async () => {
    hangRecord();
    let isAnswered = false;
    const answered = post(router, '/', OFF).then((res) => { isAnswered = true; return res; });
    await vi.waitUntil(() => ctx.hungAtMs !== null, { timeout: 10_000 });
    expect(predictions.startPredictionAutoSelect).toHaveBeenCalledTimes(1);
    expect(isAnswered).toBe(false);
    expect(balance.startBalanceTuner).toHaveBeenCalledWith(expect.objectContaining({ batteryChargeControl: expect.objectContaining({ enabled: false }) }));
    expect((await answered).status).toBe(200);
    expect(Date.now() - ctx.hungAtMs).toBeLessThan(2000); // the limit itself is 1 s
    expect((await post(router, '/', { batteryChargeControl: { stabilizationSeconds: 60 } })).status).toBe(200);
    expect(await isOnDisk()).toBe(false);
    // The give-back does not depend on the record.
    expect(limiter.getBatteryChargeStatus().release).toMatchObject({ registerA: 0 });
  });
});
