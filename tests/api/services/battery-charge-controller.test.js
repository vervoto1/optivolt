// @ts-nocheck
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../../api/services/ha-client.ts', () => ({
  fetchHaEntityState: vi.fn(),
  callHaService: vi.fn(),
}));

import { fetchHaEntityState, callHaService } from '../../../api/services/ha-client.ts';
import {
  runBatteryChargeTick,
  resetBatteryChargeState,
  getBatteryChargeStatus,
  startBatteryChargeController,
  stopBatteryChargeController,
  isBatteryChargeControllerRunning,
} from '../../../api/services/battery-charge-controller.ts';

const NOW = 1_700_000_000_000;

function settings(over = {}, ctrlOver = {}) {
  return {
    haUrl: 'ws://h:8123/api/websocket', haToken: 'tok',
    essConfig: {
      batteries: [
        { name: 'B0', maxCellVoltageEntity: 'sensor.v0' },
        { name: 'B1', maxCellVoltageEntity: 'sensor.v1' },
      ],
      system: { maxChargeCurrentEntity: 'number.cc' },
    },
    batteryChargeControl: {
      enabled: true, dryRun: false, controlIntervalSeconds: 30,
      emergencyVoltage: 3.65, reduceVoltage: 3.5, restoreVoltage: 3.4,
      stabilizationSeconds: 30, currentLevels: [400, 180, 50, 0],
      ...ctrlOver,
    },
    ...over,
  };
}

// Respond to fetchHaEntityState by entity id.
function mockStates(map) {
  fetchHaEntityState.mockImplementation(async ({ entityId }) => ({ state: map[entityId] ?? 'unavailable' }));
}

const calledValues = () => callHaService.mock.calls.map(c => c[0].data?.value);

// The record of a pending release goes to a directory of its own.
let dataDir;
const previousDataDir = process.env.DATA_DIR;
beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'charge-controller-'));
  process.env.DATA_DIR = dataDir;
});
afterAll(async () => {
  resetBatteryChargeState();
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

beforeEach(() => {
  vi.clearAllMocks();
  resetBatteryChargeState();
  mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '400' });
});

describe('battery-charge-controller — gating', () => {
  it('disabled → no write', async () => {
    const r = await runBatteryChargeTick(NOW, settings({}, { enabled: false }));
    expect(r.status).toBe('disabled');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('misconfigured when no voltage source and no charge entity', async () => {
    const r = await runBatteryChargeTick(NOW, settings({ essConfig: { batteries: [], system: {} } }));
    expect(r.status).toBe('misconfigured');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('no_voltage when cell voltages are unavailable', async () => {
    mockStates({ 'sensor.v0': 'unavailable', 'sensor.v1': 'unknown', 'number.cc': '400' });
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('no_voltage');
    expect(callHaService).not.toHaveBeenCalled();
  });
});

describe('battery-charge-controller — seeding + writes', () => {
  it('seeds from the observed register on the first tick (no write)', async () => {
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('seeded');
    expect(r.commandedLevel).toBe(400);
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('emergency → writes 0 A', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed at 400
    mockStates({ 'sensor.v0': '3.70', 'sensor.v1': '3.40', 'number.cc': '400' });
    const r = await runBatteryChargeTick(NOW + 1000, settings());
    expect(r.reason).toBe('emergency');
    expect(callHaService).toHaveBeenCalledOnce();
    expect(calledValues()).toEqual([0]);
    expect(callHaService.mock.calls[0][0]).toMatchObject({ domain: 'number', service: 'set_value', target: { entity_id: 'number.cc' } });
  });

  it('reduce → steps the register down one rung', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed 400
    mockStates({ 'sensor.v0': '3.55', 'sensor.v1': '3.40', 'number.cc': '400' });
    await runBatteryChargeTick(NOW + 1000, settings());
    expect(calledValues()).toEqual([180]);
  });

  it('restore is dwell-gated, then steps up', async () => {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '0' });
    await runBatteryChargeTick(NOW, settings()); // seed 0
    // Within the dwell window → no write.
    const wait = await runBatteryChargeTick(NOW + 29_000, settings());
    expect(wait.reason).toBe('restore_wait_dwell');
    expect(callHaService).not.toHaveBeenCalled();
    // After the 30s dwell → step up to 50.
    await runBatteryChargeTick(NOW + 31_000, settings());
    expect(calledValues()).toEqual([50]);
  });
});

describe('battery-charge-controller — dry-run + fail-safe + contention', () => {
  it('dry-run advances virtual state but never writes', async () => {
    const s = settings({}, { dryRun: true });
    await runBatteryChargeTick(NOW, s); // seed 400
    mockStates({ 'sensor.v0': '3.70', 'sensor.v1': '3.40', 'number.cc': '400' });
    const r = await runBatteryChargeTick(NOW + 1000, s);
    expect(r.status).toBe('dry_run');
    expect(r.commandedLevel).toBe(0);
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('holds (no write) when the write call fails', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed 400
    mockStates({ 'sensor.v0': '3.55', 'sensor.v1': '3.40', 'number.cc': '400' });
    callHaService.mockRejectedValueOnce(new Error('HA down'));
    const r = await runBatteryChargeTick(NOW + 1000, settings());
    expect(r.status).toBe('error');
    // lastCommandLevel stayed at 400 (the failed write did not commit).
    expect(getBatteryChargeStatus().commandedLevel).toBe(400);
  });

  it('flags contention when the register diverges from the last command', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed 400 (cc=400)
    // Register now reads 180 (another controller), voltage in the hold band → no change.
    mockStates({ 'sensor.v0': '3.45', 'sensor.v1': '3.45', 'number.cc': '180' });
    let r;
    for (let i = 1; i <= 3; i++) r = await runBatteryChargeTick(NOW + i * 1000, settings());
    expect(r.status).toBe('contention');
    expect(callHaService).not.toHaveBeenCalled();
  });
});

describe('battery-charge-controller — seed-tick safety + robustness', () => {
  it('emergency-stops on the very first tick when already over-voltage (no blind seed window)', async () => {
    mockStates({ 'sensor.v0': '3.70', 'sensor.v1': '3.40', 'number.cc': '400' });
    const r = await runBatteryChargeTick(NOW, settings()); // first tick, no prior seed
    expect(r.reason).toBe('emergency');
    expect(calledValues()).toEqual([0]);
  });

  it('holds (no write, no restore) on an implausible voltage read', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed 400
    // A glitched 0 V read would push the state machine to RESTORE (raise current).
    mockStates({ 'sensor.v0': '0', 'sensor.v1': '0', 'number.cc': '400' });
    const r = await runBatteryChargeTick(NOW + 60_000, settings());
    expect(r.status).toBe('no_voltage');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('still protects when one voltage entity errors (allSettled, not all-or-nothing)', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed 400
    fetchHaEntityState.mockImplementation(async ({ entityId }) => {
      if (entityId === 'sensor.v0') throw new Error('404');
      if (entityId === 'sensor.v1') return { state: '3.55' }; // above reduce
      return { state: '400' }; // number.cc
    });
    await runBatteryChargeTick(NOW + 1000, settings());
    expect(calledValues()).toEqual([180]); // reduced despite v0 failing
  });
});

describe('battery-charge-controller — entity resolution + parsing', () => {
  it('prefers the explicit maxCellVoltageEntities override over essConfig batteries', async () => {
    // Explicit override entities read from a different sensor + register. Seed in the
    // hold band (no write), then drive a reduce off the EXPLICIT voltage sensor.
    const s = settings({}, {
      maxCellVoltageEntities: ['sensor.explicit_v', ''],
      maxChargeCurrentEntity: 'number.explicit_cc',
    });
    mockStates({ 'sensor.explicit_v': '3.45', 'number.explicit_cc': '400' }); // hold band
    await runBatteryChargeTick(NOW, s);              // seed at 400 from explicit cc, no write
    expect(callHaService).not.toHaveBeenCalled();
    mockStates({ 'sensor.explicit_v': '3.55', 'number.explicit_cc': '400' }); // > reduce
    await runBatteryChargeTick(NOW + 1000, s);       // step down via explicit sensor
    expect(calledValues()).toEqual([180]);
    expect(callHaService.mock.calls[0][0].target.entity_id).toBe('number.explicit_cc');
  });

  it('treats empty/none/unknown register reads as no-seed null and holds with no voltage', async () => {
    // 'none' register read → parseNum returns null; voltages also unavailable → hold.
    mockStates({ 'sensor.v0': 'none', 'sensor.v1': '', 'number.cc': 'none' });
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('no_voltage');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('does not start from an unavailable register', async () => {
    mockStates({ 'sensor.v0': '3.45', 'sensor.v1': '3.45', 'number.cc': 'unavailable' });
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('error');
    expect(r.reason).toMatch(/register unavailable/);
    expect(r.commandedLevel).toBeNull();
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('tolerates a charge-current read failure on a later tick once already seeded', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed 400 from cc=400
    // Later tick: voltage triggers reduce, but the register read throws. Already
    // seeded (lastCommandLevel != null) → the read failure is tolerated, the
    // reduce write still happens.
    fetchHaEntityState.mockImplementation(async ({ entityId }) => {
      if (entityId === 'number.cc') throw new Error('register read timeout');
      return { state: '3.55' }; // both voltage sensors above reduce
    });
    const r = await runBatteryChargeTick(NOW + 1000, settings());
    expect(r.status).toBe('ok');
    expect(r.observedLevel).toBeNull(); // read failed, but tolerated
    expect(calledValues()).toEqual([180]);
  });

  it('errors (cannot seed) when the register read fails on the very first tick', async () => {
    // Voltage valid (hold band) but the register read throws while never-seeded
    // (lastCommandLevel === null) → cannot seed → hold with status error.
    fetchHaEntityState.mockImplementation(async ({ entityId }) => {
      if (entityId === 'number.cc') throw new Error('register unreachable');
      return { state: '3.45' }; // hold band
    });
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('error');
    expect(r.reason).toBe('charge-current read failed (cannot seed)');
    expect(r.error).toBe('register unreachable');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('treats an undefined voltage state as no reading (parseNum null branch)', async () => {
    // fetchHaEntityState resolves with an object that has no `state` field at all.
    fetchHaEntityState.mockImplementation(async ({ entityId }) => {
      if (entityId === 'number.cc') return { state: '400' };
      return {}; // voltage entities: state === undefined
    });
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('no_voltage');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('treats an empty-string voltage state as no reading (parseNum empty branch)', async () => {
    mockStates({ 'sensor.v0': '', 'sensor.v1': '', 'number.cc': '400' });
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('no_voltage');
  });

  it('treats a non-numeric voltage state as no reading (parseNum NaN → null)', async () => {
    // Passes the sentinel filters but Number('3.5V') is NaN → parseNum returns null.
    mockStates({ 'sensor.v0': '3.5V', 'sensor.v1': 'garbage', 'number.cc': '400' });
    const r = await runBatteryChargeTick(NOW, settings());
    expect(r.status).toBe('no_voltage');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('falls back to an empty voltage list when essConfig has no batteries array', async () => {
    // essConfig present but without `batteries` → `?? []` → no voltage sources →
    // misconfigured (also no explicit override).
    const r = await runBatteryChargeTick(NOW, settings({
      essConfig: { system: { maxChargeCurrentEntity: 'number.cc' } },
    }));
    expect(r.status).toBe('misconfigured');
  });

  it('defaults dryRun to true in the record when the config omits it (?? true branch)', async () => {
    // A disabled controller whose cfg has no dryRun → record()'s `?? true` default.
    const r = await runBatteryChargeTick(NOW, {
      haUrl: 'h', haToken: 't',
      batteryChargeControl: { enabled: false }, // no dryRun field
    });
    expect(r.status).toBe('disabled');
    expect(r.dryRun).toBe(true);
  });
});

describe('battery-charge-controller — status view + write metadata', () => {
  it('reports null interval + false enabled when the controller config omits those fields', async () => {
    resetBatteryChargeState();
    // A disabled controller whose cfg lacks enabled/controlIntervalSeconds exercises
    // the `?? false` / `?? null` defaults in the status view.
    stopBatteryChargeController();
    startBatteryChargeController({
      haUrl: 'h', haToken: 't',
      batteryChargeControl: { dryRun: true }, // no enabled, no controlIntervalSeconds
    });
    const view = getBatteryChargeStatus();
    expect(view.status).toBe('never_run');
    expect(view.enabled).toBe(false);
    expect(view.intervalSeconds).toBeNull();
    expect(view.lastWriteAt).toBeNull();
  });

  it('surfaces enabled/interval/lastWriteAt after a live write', async () => {
    const s = settings({}, { controlIntervalSeconds: 45 });
    await runBatteryChargeTick(NOW, s); // seed 400
    mockStates({ 'sensor.v0': '3.55', 'sensor.v1': '3.40', 'number.cc': '400' });
    await runBatteryChargeTick(NOW + 1000, s); // live write → records lastWriteAt
    const view = getBatteryChargeStatus();
    expect(view.enabled).toBe(true);
    expect(view.intervalSeconds).toBe(45);
    expect(view.lastWriteAt).toBe(new Date(NOW + 1000).toISOString());
    expect(view.wrote).toBe(true);
  });

  it('stringifies a non-Error write failure into the error field', async () => {
    await runBatteryChargeTick(NOW, settings()); // seed 400
    mockStates({ 'sensor.v0': '3.55', 'sensor.v1': '3.40', 'number.cc': '400' });
    callHaService.mockRejectedValueOnce('string write failure');
    const r = await runBatteryChargeTick(NOW + 1000, settings());
    expect(r.status).toBe('error');
    expect(r.error).toBe('string write failure');
  });

  it('reports contention status on a write while the register is owned by another controller', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Wide ladder so successive reduces keep WRITING long enough for contention to
    // reach the threshold on a tick that also commands a (writing) change.
    const ctrl = { currentLevels: [400, 300, 200, 100, 50, 0] };
    await runBatteryChargeTick(NOW, settings({}, ctrl)); // seed 400 (cc=400)
    // Register pinned high (~400) by another controller while OptiVolt reduces; the
    // observed rung diverges from each shrinking command.
    mockStates({ 'sensor.v0': '3.55', 'sensor.v1': '3.55', 'number.cc': '400' });
    let r;
    for (let i = 1; i <= 4; i++) r = await runBatteryChargeTick(NOW + i * 1000, settings({}, ctrl));
    expect(r.status).toBe('contention');
    expect(r.wrote).toBe(true);
    warnSpy.mockRestore();
  });
});

describe('battery-charge-controller — control loop lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    stopBatteryChargeController();
    vi.useRealTimers();
  });

  it('does not start the loop when the controller is disabled', () => {
    startBatteryChargeController(settings({}, { enabled: false }));
    expect(isBatteryChargeControllerRunning()).toBe(false);
  });

  it('starts the loop and ticks immediately on start (seeds on the first tick)', async () => {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '400' });
    startBatteryChargeController(settings());
    expect(isBatteryChargeControllerRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(0); // flush the immediate void tickGuarded()
    expect(getBatteryChargeStatus().status).toBe('seeded');
    expect(getBatteryChargeStatus().commandedLevel).toBe(400);
  });

  it('clamps the interval to a 5s floor and keeps ticking', async () => {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '400' });
    startBatteryChargeController(settings({}, { controlIntervalSeconds: 1 }));
    await vi.advanceTimersByTimeAsync(0); // immediate seed tick
    expect(getBatteryChargeStatus().status).toBe('seeded');
    // Next scheduled tick happens at the 5s floor, not 1s.
    mockStates({ 'sensor.v0': '3.55', 'sensor.v1': '3.40', 'number.cc': '400' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calledValues()).toEqual([180]);
  });

  it('uses the default 30s interval when none is configured', async () => {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '400' });
    startBatteryChargeController(settings({}, { controlIntervalSeconds: 0 }));
    await vi.advanceTimersByTimeAsync(0); // immediate seed
    mockStates({ 'sensor.v0': '3.55', 'sensor.v1': '3.40', 'number.cc': '400' });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(callHaService).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calledValues()).toEqual([180]);
  });

  it('preserves seed/ownership state across a re-start while already enabled', async () => {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '180' });
    startBatteryChargeController(settings()); // seed 180
    await vi.advanceTimersByTimeAsync(0);
    expect(getBatteryChargeStatus().commandedLevel).toBe(180);
    // Re-start while already enabled (a settings save) must NOT re-seed: the
    // observed register is irrelevant; lastCommandLevel stays 180.
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '400' });
    startBatteryChargeController(settings());
    await vi.advanceTimersByTimeAsync(0);
    expect(getBatteryChargeStatus().commandedLevel).toBe(180);
  });

  it('resets state on a genuine disabled→enabled transition', async () => {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '50' });
    startBatteryChargeController(settings()); // enabled → seed 50
    await vi.advanceTimersByTimeAsync(0);
    expect(getBatteryChargeStatus().commandedLevel).toBe(50);
    // Disable, then re-enable → reset → re-seed from the now-observed register.
    startBatteryChargeController(settings({}, { enabled: false }));
    expect(isBatteryChargeControllerRunning()).toBe(false);
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '400' });
    startBatteryChargeController(settings());
    await vi.advanceTimersByTimeAsync(0);
    expect(getBatteryChargeStatus().commandedLevel).toBe(400);
  });

  it('skips overlapping ticks via the ticking guard', async () => {
    let release;
    fetchHaEntityState.mockReturnValue(new Promise((res) => { release = () => res({ state: '3.30' }); }));
    startBatteryChargeController(settings({}, { controlIntervalSeconds: 5 }));
    await vi.advanceTimersByTimeAsync(0);     // immediate tick starts, hangs in fetch
    await vi.advanceTimersByTimeAsync(5_000); // scheduled tick fires but guard skips it
    // Only the first (hung) tick's voltage fetches were issued (2 voltage sensors).
    expect(fetchHaEntityState).toHaveBeenCalledTimes(2);
    release();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('logs and survives a thrown tick in the guarded timer callback', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Promise.allSettled never rejects, and runBatteryChargeTick catches internally,
    // so the guard rarely sees a throw — but the catch must still be wired. Force a
    // synchronous throw out of the tick by making Promise.allSettled unavailable.
    const orig = Promise.allSettled;
    Promise.allSettled = () => { throw new Error('allSettled boom'); };
    try {
      startBatteryChargeController(settings());
      await vi.advanceTimersByTimeAsync(0);
      expect(errSpy).toHaveBeenCalledWith(
        '[battery-charge-controller] tick error:',
        'allSettled boom',
      );
    } finally {
      Promise.allSettled = orig;
      errSpy.mockRestore();
    }
  });

  it('stop is idempotent — stopping a stopped loop is a no-op', () => {
    startBatteryChargeController(settings());
    stopBatteryChargeController();
    expect(isBatteryChargeControllerRunning()).toBe(false);
    stopBatteryChargeController();
    expect(isBatteryChargeControllerRunning()).toBe(false);
  });
});

describe('battery-charge-controller — releasing the limit when disabled', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    // Start from a disabled controller so no earlier test's enabled state leaks in.
    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    vi.clearAllMocks();
    resetBatteryChargeState();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    stopBatteryChargeController();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function enableAtReducedRung(ctrlOver = {}) {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '50' });
    startBatteryChargeController(settings({}, ctrlOver)); // seeds 50
    await vi.advanceTimersByTimeAsync(0);
    expect(getBatteryChargeStatus().commandedLevel).toBe(50);
    callHaService.mockClear();
  }

  it('writes the top rung once on an enabled → disabled edge', async () => {
    await enableAtReducedRung();
    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);

    expect(callHaService).toHaveBeenCalledTimes(1);
    expect(callHaService).toHaveBeenCalledWith(expect.objectContaining({
      domain: 'number', service: 'set_value',
      target: { entity_id: 'number.cc' }, data: { value: 400 },
    }));

    // A further save while still disabled does not write again.
    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callHaService).toHaveBeenCalledTimes(1);
  });

  it('writes the top rung once when a live controller is switched to dry-run (still enabled)', async () => {
    await enableAtReducedRung();
    startBatteryChargeController(settings({}, { dryRun: true }));
    await vi.advanceTimersByTimeAsync(0);

    expect(calledValues()).toEqual([400]);
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('dry-run: charge current restored 50A → 400A'));

    // The dry-run loop keeps running but never writes; a further dry-run save does not release again.
    mockStates({ 'sensor.v0': '3.70', 'sensor.v1': '3.70', 'number.cc': '400' });
    await vi.advanceTimersByTimeAsync(60_000);
    startBatteryChargeController(settings({}, { dryRun: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calledValues()).toEqual([400]);
  });

  it('does not write blind when the controller never got a reading (no seed, no command)', async () => {
    mockStates({ 'sensor.v0': 'unavailable', 'sensor.v1': 'unavailable', 'number.cc': '50' });
    startBatteryChargeController(settings());
    await vi.advanceTimersByTimeAsync(0);
    expect(getBatteryChargeStatus().status).toBe('no_voltage');
    expect(getBatteryChargeStatus().commandedLevel).toBeNull();

    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('does not write when the controller was in dry-run', async () => {
    await enableAtReducedRung({ dryRun: true });
    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('does not write when the last command already is the top rung', async () => {
    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '400' });
    startBatteryChargeController(settings());
    await vi.advanceTimersByTimeAsync(0);
    callHaService.mockClear();

    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('does not write when the previous config has no rungs', async () => {
    await enableAtReducedRung();
    // A settings save that loses the ladder, then the disable: nothing to restore to.
    const noLevels = settings();
    delete noLevels.batteryChargeControl.currentLevels;
    startBatteryChargeController(noLevels);
    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('does not write on a plain stop (shutdown or settings save keeps the register)', async () => {
    await enableAtReducedRung();
    stopBatteryChargeController();
    await vi.advanceTimersByTimeAsync(0);
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('warns without throwing when the release write fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await enableAtReducedRung();
    callHaService.mockRejectedValueOnce(new Error('HA 500'));
    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('restoring the top rung (400A) failed: HA 500'));
  });

  it('waits for a tick still running on the old settings before releasing', async () => {
    await enableAtReducedRung({ controlIntervalSeconds: 5 });
    const pending = [];
    fetchHaEntityState.mockImplementation(({ entityId }) => new Promise((res) => {
      pending.push(() => res({ state: entityId === 'number.cc' ? '50' : '3.30' }));
    }));
    await vi.advanceTimersByTimeAsync(5_000); // a tick starts and hangs in its voltage reads
    startBatteryChargeController(settings({}, { enabled: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callHaService).not.toHaveBeenCalled();

    mockStates({ 'sensor.v0': '3.30', 'sensor.v1': '3.30', 'number.cc': '50' });
    for (const release of pending) release();
    await vi.advanceTimersByTimeAsync(0);
    expect(calledValues().at(-1)).toBe(400);
  });
});

// Home Assistant as it is: a service call on an unavailable entity gets a 200 and does nothing.
function fakeHa({ v0 = '3.30', v1 = '3.30', registerA = 400 } = {}) {
  const ha = { v0, v1, registerA, available: true, readFails: false, ignoreWrites: false };
  fetchHaEntityState.mockImplementation(async ({ entityId }) => {
    if (entityId === 'sensor.v0') return { state: ha.v0 };
    if (entityId === 'sensor.v1') return { state: ha.v1 };
    if (ha.readFails) throw new Error('timeout');
    return { state: ha.available ? String(ha.registerA) : 'unavailable' };
  });
  callHaService.mockImplementation(async ({ data }) => {
    if (ha.available && !ha.ignoreWrites) ha.registerA = data.value;
  });
  return ha;
}

/** Run `n` ticks 10 s apart; returns the last record. */
function ticker(cfg = {}) {
  let nowMs = NOW;
  return async (n = 1) => {
    let r;
    for (let i = 0; i < n; i++) {
      r = await runBatteryChargeTick(nowMs, settings({}, cfg));
      nowMs += 10_000;
    }
    return r;
  };
}

describe('battery-charge-controller — lowering until the register follows', () => {
  let warnSpy;
  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('emergency while the register is unavailable: 0 A is written as soon as it is back', async () => {
    const ha = fakeHa();
    const tick = ticker();
    await tick();
    ha.v0 = '3.66';
    ha.available = false;
    const lost = await tick(3);
    expect(lost).toMatchObject({ status: 'error', wrote: true, targetLevel: 0, commandedLevel: 400 });
    expect(lost.reason).toMatch(/not confirmed/);
    expect(ha.registerA).toBe(400);

    ha.available = true;
    const back = await tick();
    expect(ha.registerA).toBe(0);
    expect(back).toMatchObject({ status: 'ok', reason: 'emergency', commandedLevel: 0 });
    // Said once, not on every tick.
    expect(warnSpy.mock.calls.filter(([m]) => m.includes('not confirmed'))).toHaveLength(1);
  });

  it.each([
    ['emergency', '3.66', 0],
    ['reduce at the lowest rung', '3.55', 0],
  ])('%s: writes on every tick while the register is above the target, whatever was commanded', async (_name, volts, target) => {
    const ha = fakeHa({ registerA: 0, v0: '3.45' });
    const tick = ticker();
    await tick(); // seeded at 0 A, so 0 A counts as commanded
    ha.v0 = volts;
    ha.registerA = 400; // e.g. a GX restart put it back
    ha.ignoreWrites = true;
    await tick(3);
    expect(calledValues()).toEqual([target, target, target]);
    ha.ignoreWrites = false;
    await tick(3);
    expect(ha.registerA).toBe(target);
    expect(callHaService).toHaveBeenCalledTimes(4);
  });

  it('compares the register itself, not the nearest rung: 20 A is not 0 A', async () => {
    const ha = fakeHa({ registerA: 20, v0: '3.66' });
    await ticker()(1);
    expect(ha.registerA).toBe(0);
  });

  it.each([['3.66', 0], ['3.55', 180]])('a negative register means no limit: at %s V it is lowered to %i A', async (volts, expected) => {
    const ha = fakeHa({ registerA: -1 });
    const tick = ticker();
    expect(await tick()).toMatchObject({ status: 'seeded', commandedLevel: 400, observedLevel: -1 });
    ha.v0 = volts;
    await tick();
    expect(ha.registerA).toBe(expected);
  });

  it('a negative register is lowered on a ladder that has only 0 A too', async () => {
    const ha = fakeHa({ registerA: -1, v0: '3.66' });
    await ticker({ currentLevels: [0] })();
    expect(ha.registerA).toBe(0);
  });

  it('a reduction never raises a register that is already lower', async () => {
    const ha = fakeHa();
    const tick = ticker();
    await tick(); // commanded 400 A
    ha.registerA = 0;
    ha.v0 = '3.55'; // one rung below 400 A would be 180 A
    const r = await tick();
    expect(callHaService).not.toHaveBeenCalled();
    expect(r).toMatchObject({ reason: 'reduce', wrote: false, commandedLevel: 0 });
  });

  it('dry run does not repeat the simulated write', async () => {
    const ha = fakeHa();
    const tick = ticker({ dryRun: true });
    await tick();
    ha.v0 = '3.66';
    expect(await tick()).toMatchObject({ status: 'dry_run' });
    expect(await tick()).toMatchObject({ status: 'ok', reason: 'emergency' });
    expect(callHaService).not.toHaveBeenCalled();
  });
});

describe('battery-charge-controller — a register that cannot be read', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([['unavailable', 'available', false], ['failing reads', 'readFails', true]])(
    'at start with %s: waits below the emergency level, writes 0 A at it',
    async (_name, key, value) => {
      const ha = fakeHa({ v0: '3.55' });
      ha[key] = value;
      const tick = ticker();
      expect(await tick()).toMatchObject({ status: 'error', wrote: false, commandedLevel: null });
      expect(callHaService).not.toHaveBeenCalled();

      ha.v0 = '3.65'; // exactly the emergency level
      expect(await tick(2)).toMatchObject({ status: 'error', wrote: true, targetLevel: 0, commandedLevel: null });
      expect(calledValues()).toEqual([0, 0]);

      ha[key] = !value;
      await tick();
      expect(ha.registerA).toBe(0);
      expect(getBatteryChargeStatus().commandedLevel).toBe(0);
    },
  );

  it('does not raise the current blind, and raises it once the register is back', async () => {
    const ha = fakeHa({ registerA: 50 });
    const tick = ticker();
    await tick();
    ha.available = false;
    const r = await tick(6);
    expect(r).toMatchObject({ status: 'error', wrote: false, commandedLevel: 50 });
    expect(callHaService).not.toHaveBeenCalled();
    ha.available = true;
    await tick();
    expect(ha.registerA).toBe(180);
  });

  it('an unconfirmed 0 A that did arrive is picked up, so charging comes back', async () => {
    const ha = fakeHa();
    const tick = ticker();
    await tick();
    ha.v0 = '3.66';
    ha.available = false;
    await tick();
    ha.available = true;
    ha.registerA = 0;   // the entity came back between the read and the write
    ha.v0 = '3.30';     // and without current the voltage dropped at once
    await tick();
    expect(getBatteryChargeStatus().commandedLevel).toBe(0);
    await tick(12);
    expect(ha.registerA).toBe(400);
  });
});

describe('battery-charge-controller — raising needs every pack', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['unavailable', '0', '0.0', '9.99', '-3.4', 'garbage'])('holds and names a pack that was last high and now reads %s', async (reading) => {
    const ha = fakeHa({ v0: '3.55', v1: '3.38' });
    const tick = ticker();
    await tick(4);
    expect(ha.registerA).toBe(0);
    ha.v0 = reading;
    const r = await tick(30);
    expect(ha.registerA).toBe(0);
    expect(r).toMatchObject({ status: 'restore_blocked', missingPacks: ['B0'], maxCellVoltage: 3.38, wrote: false });
    expect(r.reason).toBe('restore held: no valid cell voltage from B0 (last 3.550 V)');

    ha.v0 = '3.35'; // it is back and low
    expect(await tick(12)).toMatchObject({ missingPacks: [] });
    expect(ha.registerA).toBe(400);
  });

  it('a pack last seen exactly at the restore voltage still holds', async () => {
    const ha = fakeHa({ v0: '3.40', v1: '3.38', registerA: 50 });
    const tick = ticker();
    await tick();
    ha.v0 = 'unavailable';
    expect(await tick(12)).toMatchObject({ status: 'restore_blocked' });
    expect(ha.registerA).toBe(50);
  });

  it('a pack that was last low does not hold the limit down (a renamed sensor)', async () => {
    const ha = fakeHa({ v0: '3.35', v1: '3.38', registerA: 50 });
    const tick = ticker();
    await tick();
    ha.v0 = 'unavailable';
    expect(await tick(12)).toMatchObject({ status: 'ok', reason: 'at_max', missingPacks: ['B0'] });
    expect(ha.registerA).toBe(400);
  });

  it('holds for a pack that was never seen, also after a dropped reading of the other one', async () => {
    const ha = fakeHa({ v0: 'unknown', registerA: 50 });
    const r = await ticker()(12);
    expect(ha.registerA).toBe(50);
    expect(r).toMatchObject({ status: 'restore_blocked' });
    expect(r.reason).toBe('restore held: no valid cell voltage from B0 (never seen)');
  });

  it('a battery without a cell-voltage sensor is not a pack to wait for', async () => {
    const ha = fakeHa({ registerA: 50 });
    const over = { essConfig: {
      batteries: [{ name: 'B0', maxCellVoltageEntity: 'sensor.v0' }, { name: 'B1' }],
      system: { maxChargeCurrentEntity: 'number.cc' },
    } };
    for (let i = 0; i < 12; i++) await runBatteryChargeTick(NOW + i * 10_000, settings(over));
    expect(ha.registerA).toBe(400);
    expect(getBatteryChargeStatus().missingPacks).toEqual([]);
  });

  it('names an explicitly configured source by its entity', async () => {
    const ha = fakeHa({ v0: 'unknown', registerA: 50 });
    const r = await ticker({ maxCellVoltageEntities: ['sensor.v0', 'sensor.v1'] })(12);
    expect(ha.registerA).toBe(50);
    expect(r.missingPacks).toEqual(['sensor.v0']);
  });

  it('still lowers on partial data, and an impossible reading cannot hide a high pack', async () => {
    const ha = fakeHa();
    const tick = ticker();
    await tick();
    ha.v0 = '9.99';
    ha.v1 = '3.55';
    await tick();
    expect(ha.registerA).toBe(180);
    ha.v1 = '3.66';
    await tick();
    expect(ha.registerA).toBe(0);
  });

  it('a ladder edit does not raise the current while a high pack is missing', async () => {
    const ha = fakeHa({ v0: '3.45', v1: '3.45', registerA: 50 });
    await runBatteryChargeTick(NOW, settings());
    ha.v0 = 'unavailable';
    const r = await runBatteryChargeTick(NOW + 60_000, settings({}, { currentLevels: [400, 100, 0] }));
    expect(r.status).toBe('restore_blocked');
    expect(callHaService).not.toHaveBeenCalled();
  });

  it('remembers the last reading across a settings save, not across a switch-off', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ha = fakeHa({ v0: '3.35', v1: '3.35', registerA: 50 });
      startBatteryChargeController(settings({}, { enabled: false }));
      startBatteryChargeController(settings());
      await vi.advanceTimersByTimeAsync(0);
      ha.v0 = 'unavailable';
      startBatteryChargeController(settings());
      await vi.advanceTimersByTimeAsync(300_000);
      expect(ha.registerA).toBe(400);

      startBatteryChargeController(settings({}, { enabled: false }));
      await vi.advanceTimersByTimeAsync(0);
      ha.registerA = 50;
      startBatteryChargeController(settings());
      await vi.advanceTimersByTimeAsync(300_000);
      expect(ha.registerA).toBe(50);
      expect(getBatteryChargeStatus().reason).toMatch(/never seen/);
    } finally {
      startBatteryChargeController(settings({}, { enabled: false }));
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
    }
  });

  it('a switch-off right after an unconfirmed 0 A still puts the top rung back', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const ha = fakeHa({ v0: '3.66' });
      ha.available = false;
      startBatteryChargeController(settings());
      await vi.advanceTimersByTimeAsync(0);
      expect(calledValues()).toEqual([0]);
      ha.available = true;
      ha.registerA = 0; // it did arrive
      startBatteryChargeController(settings({}, { enabled: false }));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ha.registerA).toBe(0); // not with a cell at 3.66 V
      ha.v0 = '3.30';
      await vi.advanceTimersByTimeAsync(30_000);
      expect(ha.registerA).toBe(400);
    } finally {
      stopBatteryChargeController();
      vi.useRealTimers();
    }
  });
});
