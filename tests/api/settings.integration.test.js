import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get, post } from './helpers/express-test-client.js';

vi.mock('../../api/services/auto-calculate.ts');
vi.mock('../../api/services/dess-price-refresh.ts');
vi.mock('../../api/services/shore-optimizer.ts');

import { startAutoCalculate, stopAutoCalculate } from '../../api/services/auto-calculate.ts';
import { startDessPriceRefresh, stopDessPriceRefresh } from '../../api/services/dess-price-refresh.ts';
import { startShoreOptimizer, stopShoreOptimizer } from '../../api/services/shore-optimizer.ts';

async function importRouter() {
  vi.resetModules();
  return (await import('../../api/routes/settings.ts')).default;
}

describe('Settings route integration', () => {
  let tempDir;
  let settingsRouter;

  beforeEach(async () => {
    vi.resetAllMocks();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'optivolt-settings-route-'));
    process.env.DATA_DIR = tempDir;
    settingsRouter = await importRouter();
  });

  afterEach(async () => {
    delete process.env.DATA_DIR;
    delete process.env.SUPERVISOR_TOKEN;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function writeSettings(settings) {
    await fs.writeFile(path.join(tempDir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  }

  it('POST /settings stores a valid alarm notify service and refuses a bad one without touching the file', async () => {
    expect((await get(settingsRouter, '/')).body.planAlarmNotifyService).toBe('');
    const saved = await post(settingsRouter, '/', { planAlarmNotifyService: 'mobile_app_phone' });
    expect(saved.status).toBe(200);
    expect(saved.body.settings.planAlarmNotifyService).toBe('notify.mobile_app_phone');

    const refused = await post(settingsRouter, '/', { planAlarmNotifyService: 'light.turn_on' });
    expect(refused.status).toBe(400);
    expect(refused.body.message ?? refused.body.error).toContain('planAlarmNotifyService must be empty or a notify service');
    expect((await get(settingsRouter, '/')).body.planAlarmNotifyService).toBe('notify.mobile_app_phone');
  });

  it('GET /settings redacts haToken from persisted settings', async () => {
    await writeSettings({
      haUrl: 'ws://homeassistant.local:8123/api/websocket',
      haToken: 'secret-token',
    });

    const res = await get(settingsRouter, '/');

    expect(res.status).toBe(200);
    expect(res.body.hasHaToken).toBe(true);
    expect(res.body.haToken).toBeUndefined();
  });

  it('POST /settings structurally merges nested settings and persists write-only token updates', async () => {
    await writeSettings({
      haUrl: 'ws://homeassistant.local:8123/api/websocket',
      haToken: 'old-token',
      autoCalculate: {
        enabled: false,
        intervalMinutes: 20,
        updateData: true,
        writeToVictron: true,
      },
    });

    const res = await post(settingsRouter, '/', {
      autoCalculate: { enabled: true },
      haToken: 'new-token',
    });

    const saved = JSON.parse(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8'));
    expect(res.status).toBe(200);
    expect(saved.haToken).toBe('new-token');
    expect(saved.autoCalculate.enabled).toBe(true);
    expect(saved.autoCalculate.intervalMinutes).toBe(20);
    expect(stopAutoCalculate).toHaveBeenCalled();
    expect(startAutoCalculate).toHaveBeenCalled();
    expect(stopDessPriceRefresh).toHaveBeenCalled();
    expect(startDessPriceRefresh).toHaveBeenCalled();
    expect(stopShoreOptimizer).toHaveBeenCalled();
    expect(startShoreOptimizer).toHaveBeenCalled();
  });

  it('POST /settings rejects invalid Home Assistant URLs', async () => {
    const res = await post(settingsRouter, '/', {
      haUrl: 'http://not-a-websocket-url',
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Home Assistant websocket URL/);
  });

  it('POST /settings rejects a zero efficiency with a 400 naming the field and persists nothing', async () => {
    const stored = { dischargeEfficiency_percent: 95, chargeEfficiency_percent: 95, inverterEfficiency_percent: 95 };
    await writeSettings(stored);
    const before = await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8');

    const res = await post(settingsRouter, '/', { dischargeEfficiency_percent: 0, maxSoc_percent: 90 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/dischargeEfficiency_percent must be a number between 1 and 100/);
    expect(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8')).toBe(before);
    expect(startAutoCalculate).not.toHaveBeenCalled();
  });

  it('POST /settings rejects a patch that would invert min/max SoC, naming the patch key, and persists nothing', async () => {
    await writeSettings({ minSoc_percent: 20, maxSoc_percent: 90 });
    const before = await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8');

    // A half-typed "85": the stored min is 20.
    const res = await post(settingsRouter, '/', { maxSoc_percent: 8 });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('maxSoc_percent (8) must not be below minSoc_percent (20)');
    expect(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8')).toBe(before);
    expect(startAutoCalculate).not.toHaveBeenCalled();

    const ok = await post(settingsRouter, '/', { maxSoc_percent: 85 });
    expect(ok.status).toBe(200);
    expect(ok.body.settings.minSoc_percent).toBe(20);
    expect(ok.body.settings.maxSoc_percent).toBe(85);
  });

  it('POST /settings names the key the patch changed when it carries both of an inverted pair', async () => {
    await writeSettings({ minSoc_percent: 20, maxSoc_percent: 90 });

    const res = await post(settingsRouter, '/', { minSoc_percent: 20, maxSoc_percent: 8 });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('maxSoc_percent (8) must not be below minSoc_percent (20)');
  });

  it('POST /settings rejects a patch that would invert the EV min/max current', async () => {
    await writeSettings({ evMinChargeCurrent_A: 6, evMaxChargeCurrent_A: 16 });

    const res = await post(settingsRouter, '/', { evMinChargeCurrent_A: 20 });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('evMinChargeCurrent_A (20) must not be above evMaxChargeCurrent_A (16)');
  });

  it('POST /settings refuses a limiter voltage typo, persists nothing and restarts nothing', async () => {
    const limiter = {
      enabled: true, dryRun: false, controlIntervalSeconds: 10,
      emergencyVoltage: 3.64, reduceVoltage: 3.5, restoreVoltage: 3.4,
      stabilizationSeconds: 30, currentLevels: [400, 180, 50, 0],
    };
    await writeSettings({ batteryChargeControl: limiter });
    const before = await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8');

    const res = await post(settingsRouter, '/', { batteryChargeControl: { ...limiter, reduceVoltage: 35 } });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('batteryChargeControl.reduceVoltage (35) must be between 2.5 and 3.65 V');
    expect(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8')).toBe(before);
    expect(startAutoCalculate).not.toHaveBeenCalled();
  });

  it('GET /settings still loads stored limits that a save would refuse', async () => {
    await writeSettings({
      batteryChargeControl: {
        enabled: true, dryRun: false, controlIntervalSeconds: 10,
        emergencyVoltage: 0, reduceVoltage: 35, restoreVoltage: 3.4,
        stabilizationSeconds: 30, currentLevels: [400, 0],
      },
      shoreOptimizer: { minShoreA: 90, maxShoreA: 5 },
    });

    const res = await get(settingsRouter, '/');

    expect(res.status).toBe(200);
    expect(res.body.batteryChargeControl).toMatchObject({ restoreVoltage: 2.5, reduceVoltage: 3.4, emergencyVoltage: 3.65 });
    expect(res.body.shoreOptimizer).toMatchObject({ minShoreA: 5, maxShoreA: 25 });
  });

  it('GET /settings still loads a stored inverted pair, repaired', async () => {
    await writeSettings({ minSoc_percent: 90, maxSoc_percent: 20 });

    const res = await get(settingsRouter, '/');

    expect(res.status).toBe(200);
    expect(res.body.minSoc_percent).toBe(20);
    expect(res.body.maxSoc_percent).toBe(90);
  });

  it('POST /settings rejects string booleans and unknown enum values instead of coercing them', async () => {
    const offRes = await post(settingsRouter, '/', { rebalanceEnabled: 'off' });
    expect(offRes.status).toBe(400);
    expect(offRes.body.error).toMatch(/rebalanceEnabled must be a boolean/);

    const enumRes = await post(settingsRouter, '/', { terminalSocValuation: 'Avg' });
    expect(enumRes.status).toBe(400);
    expect(enumRes.body.error).toMatch(/terminalSocValuation must be one of/);

    await expect(fs.access(path.join(tempDir, 'settings.json'))).rejects.toThrow();
  });

  it('POST /settings still saves other fields when a bad efficiency is already stored', async () => {
    // Only the incoming patch is validated: the stored value is not clamped
    // (it keeps failing the solve loudly) and does not block unrelated saves.
    await writeSettings({ dischargeEfficiency_percent: 0, inverterEfficiency_percent: 95 });

    const res = await post(settingsRouter, '/', { maxSoc_percent: 90, rebalanceEnabled: true });

    expect(res.status).toBe(200);
    const saved = JSON.parse(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8'));
    expect(saved.maxSoc_percent).toBe(90);
    expect(saved.rebalanceEnabled).toBe(true);
    expect(saved.dischargeEfficiency_percent).toBe(0);
  });

  it('POST /settings rejects a rebalanceHoldHours above 12 h and accepts the bound', async () => {
    await writeSettings({ rebalanceHoldHours: 3 });
    const before = await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8');

    for (const bad of [12.25, 30, -1]) {
      const res = await post(settingsRouter, '/', { rebalanceHoldHours: bad });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/rebalanceHoldHours must be a number between 0 and 12/);
    }
    expect(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8')).toBe(before);

    const ok = await post(settingsRouter, '/', { rebalanceHoldHours: 12 });
    expect(ok.status).toBe(200);
    expect(JSON.parse(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8')).rebalanceHoldHours).toBe(12);
  });

  it('POST /settings stores forecastUrl " AUTO " as "auto" and rejects a word that is not auto', async () => {
    await writeSettings({});

    const ok = await post(settingsRouter, '/', { extendedHorizon: { forecastUrl: ' AUTO ' } });
    expect(ok.status).toBe(200);
    expect(ok.body.settings.extendedHorizon.forecastUrl).toBe('auto');
    expect(JSON.parse(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8')).extendedHorizon.forecastUrl).toBe('auto');

    const bad = await post(settingsRouter, '/', { extendedHorizon: { forecastUrl: 'automatic' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('extendedHorizon.forecastUrl must be "auto" or a valid http(s) URL');
  });

  describe('rebalance cycle reset on toggle', () => {
    const PENDING_SINCE_MS = Date.parse('2024-01-01T00:00:00Z');
    const dataPath = () => path.join(tempDir, 'data.json');

    async function writeDataWithRebalanceState(rebalanceState) {
      const defaults = JSON.parse(await fs.readFile(new URL('../../api/defaults/default-data.json', import.meta.url), 'utf8'));
      await fs.writeFile(dataPath(), `${JSON.stringify({ ...defaults, rebalanceState }, null, 2)}\n`, 'utf8');
    }
    const readRebalanceState = async () => JSON.parse(await fs.readFile(dataPath(), 'utf8')).rebalanceState;

    // Switching rebalancing on stamps the pending marker with the save time.
    async function postAndReadPendingStamp(patch) {
      const beforeMs = Date.now();
      const res = await post(settingsRouter, '/', patch);
      const afterMs = Date.now();
      const state = await readRebalanceState();
      expect(state.pendingSinceMs).toBeGreaterThanOrEqual(beforeMs);
      expect(state.pendingSinceMs).toBeLessThanOrEqual(afterMs);
      return { res, state };
    }

    it('POST /settings replaces a stale pendingSinceMs when rebalancing is switched on again', async () => {
      // Disabled, then re-enabled before any plan ran with rebalancing off.
      await writeSettings({ rebalanceEnabled: false });
      await writeDataWithRebalanceState({ startMs: null, pendingSinceMs: PENDING_SINCE_MS });

      const { res, state } = await postAndReadPendingStamp({ rebalanceEnabled: true });

      expect(res.status).toBe(200);
      expect(state).toEqual({ startMs: null, pendingSinceMs: expect.any(Number) });
      expect(state.pendingSinceMs).not.toBe(PENDING_SINCE_MS);
    });

    it('POST /settings starts the give-up period when rebalancing is switched on with no cycle state', async () => {
      // Stamped here rather than only from an Optimal plan, so solves that keep
      // failing cannot keep the hold pending forever.
      await writeSettings({ rebalanceEnabled: false });
      await writeDataWithRebalanceState(undefined);

      const { res, state } = await postAndReadPendingStamp({ rebalanceEnabled: true });

      expect(res.status).toBe(200);
      expect(state).toEqual({ startMs: null, pendingSinceMs: expect.any(Number) });
    });

    it('POST /settings resets a started hold when rebalancing is switched off mid-hold', async () => {
      await writeSettings({ rebalanceEnabled: true });
      await writeDataWithRebalanceState({ startMs: PENDING_SINCE_MS, pendingSinceMs: PENDING_SINCE_MS });

      await post(settingsRouter, '/', { rebalanceEnabled: false });

      expect(await readRebalanceState()).toEqual({ startMs: null });
    });

    it('POST /settings resets a started hold when rebalancing is switched on again', async () => {
      // Disabled mid-hold before this fix (or before any plan ran): the stale
      // start would otherwise read as a completed cycle on the next plan.
      await writeSettings({ rebalanceEnabled: false });
      await writeDataWithRebalanceState({ startMs: PENDING_SINCE_MS });

      const { state } = await postAndReadPendingStamp({ rebalanceEnabled: true });

      expect(state).toEqual({ startMs: null, pendingSinceMs: expect.any(Number) });
    });

    it('POST /settings keeps the rest of the data file when it resets the cycle', async () => {
      await writeSettings({ rebalanceEnabled: true });
      await writeDataWithRebalanceState({ startMs: PENDING_SINCE_MS });
      const raw = JSON.parse(await fs.readFile(dataPath(), 'utf8'));
      await fs.writeFile(dataPath(), JSON.stringify({ ...raw, lastFullSocAt: '2024-01-01T00:00:00.000Z' }), 'utf8');

      await post(settingsRouter, '/', { rebalanceEnabled: false });

      const saved = JSON.parse(await fs.readFile(dataPath(), 'utf8'));
      expect(saved.rebalanceState).toEqual({ startMs: null });
      expect(saved.lastFullSocAt).toBe('2024-01-01T00:00:00.000Z');
      expect(saved.load).toEqual(raw.load);
    });

    it('POST /settings writes nothing on a toggle when there is no cycle progress to reset', async () => {
      await writeSettings({ rebalanceEnabled: true });
      await writeDataWithRebalanceState({ startMs: null });
      const before = await fs.readFile(dataPath(), 'utf8');

      await post(settingsRouter, '/', { rebalanceEnabled: false });

      expect(await fs.readFile(dataPath(), 'utf8')).toBe(before);
    });

    it('POST /settings leaves the marker alone when rebalanceEnabled does not change', async () => {
      await writeSettings({ rebalanceEnabled: true });
      await writeDataWithRebalanceState({ startMs: null, pendingSinceMs: PENDING_SINCE_MS });
      const before = await fs.readFile(dataPath(), 'utf8');

      await post(settingsRouter, '/', { rebalanceEnabled: true, maxSoc_percent: 95 });

      expect(await fs.readFile(dataPath(), 'utf8')).toBe(before);
    });

    it('POST /settings still saves when the data file cannot be patched', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await writeSettings({ rebalanceEnabled: false });
      await fs.writeFile(dataPath(), '{ not json', 'utf8');

      const res = await post(settingsRouter, '/', { rebalanceEnabled: true });

      expect(res.status).toBe(200);
      expect(JSON.parse(await fs.readFile(path.join(tempDir, 'settings.json'), 'utf8')).rebalanceEnabled).toBe(true);
      expect(warn).toHaveBeenCalledWith('[settings] could not reset the rebalance cycle progress:', expect.any(String));
      warn.mockRestore();
    });
  });
});
