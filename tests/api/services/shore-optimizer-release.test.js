// The shore optimizer lowers the grid input limit of the whole house, so it has
// to give it back: after the slot, on stop, after a crash. Run against a fake GX.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createFakeGx, shoreSettings, LIMIT_PATH, MPPT_PATH, POWER_PATH,
} from '../helpers/fake-gx.js';

const ctx = vi.hoisted(() => ({ gx: null, slotMode: 'grid_charge', pv: { enabled: false, dryRun: true, ownsDisable: false } }));

vi.mock('../../../api/services/mqtt-service.ts', () => ({
  getVictronSerial: (...a) => ctx.gx.mqtt.getVictronSerial(...a),
  subscribeVictronJson: (...a) => ctx.gx.mqtt.subscribeVictronJson(...a),
  requestVictronSetting: (...a) => ctx.gx.mqtt.requestVictronSetting(...a),
  readVictronSetting: (...a) => ctx.gx.mqtt.readVictronSetting(...a),
  writeVictronSetting: (...a) => ctx.gx.mqtt.writeVictronSetting(...a),
}));
vi.mock('../../../api/services/planner-service.ts', () => ({ getCurrentSlotMode: () => ctx.slotMode }));
vi.mock('../../../api/services/pv-curtailment.ts', () => ({ getPvCurtailmentStatus: () => ctx.pv }));

const MPPT_OFF = 0;
const MPPT_LIMITED = 1;
const MPPT_ACTIVE = 2;

let shore;
let gx;

const seconds = (s) => vi.advanceTimersByTimeAsync(s * 1000);
/** What POST /settings does with this controller. */
const save = (overrides) => { shore.stopShoreOptimizer(); shore.startShoreOptimizer(shoreSettings(overrides)); };

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-04-28T10:00:00.000Z'));
  for (const level of ['debug', 'info', 'log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  ctx.gx = gx = createFakeGx();
  ctx.slotMode = 'grid_charge';
  ctx.pv = { enabled: false, dryRun: true, ownsDisable: false };
  // A new process: no module state left from the previous test.
  vi.resetModules();
  shore = await import('../../../api/services/shore-optimizer.ts');
});

afterEach(() => {
  shore.stopShoreOptimizer();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Let the running optimizer step the limit down in a sunny grid-charge slot. */
async function lowerLimit(forSeconds = 30) {
  gx.values[MPPT_PATH] = MPPT_LIMITED;
  save();
  await seconds(forSeconds);
  expect(gx.limitA).toBeLessThan(25);
}

describe('giving the grid limit back while running', () => {
  it('goes back to the maximum in one write when the grid-charge slot ends', async () => {
    await lowerLimit();
    const before = gx.limitWrites().length;
    ctx.slotMode = 'idle';
    await seconds(60);
    expect(gx.limitA).toBe(25);
    expect(gx.limitWrites().slice(before)).toEqual([25]);
    expect(shore.getShoreOptimizerStatus().recentWrites.at(-1)).toMatchObject({ newA: 25, release: 'not_grid_charge_slot' });
  });

  it('goes back when the solar charger switches off inside the slot', async () => {
    await lowerLimit();
    gx.values[MPPT_PATH] = MPPT_OFF;
    await seconds(30);
    expect(gx.limitA).toBe(25);
  });

  it('goes back while PV curtailment owns the panels, inside the slot', async () => {
    await lowerLimit();
    ctx.pv = { enabled: true, dryRun: false, ownsDisable: true };
    await seconds(6);
    expect(gx.limitA).toBe(25);
    const writes = gx.limitWrites().length;
    await seconds(120);
    expect(gx.limitWrites()).toHaveLength(writes);
  });

  it('a simulated curtailment (dry run) leaves the panels on, so the optimizer keeps regulating', async () => {
    await lowerLimit();
    ctx.pv = { enabled: true, dryRun: true, ownsDisable: true };
    const before = gx.limitA;
    await seconds(9);
    expect(gx.limitA).toBeLessThan(before);
  });

  it('never writes outside a slot while the register already has the maximum', async () => {
    ctx.slotMode = 'idle';
    save();
    await seconds(3600);
    expect(gx.limitWrites()).toEqual([]);
  });

  it('gives back although battery power and solar charger readings are missing', async () => {
    await lowerLimit();
    delete gx.values[POWER_PATH];
    delete gx.values[MPPT_PATH];
    ctx.slotMode = 'idle';
    await seconds(60);
    expect(gx.limitA).toBe(25);
  });

  it('does not write on a register reading that went stale, and gives back once it answers again', async () => {
    await lowerLimit();
    gx.online = false;
    await seconds(40); // longer than a reading stays fresh
    gx.mqtt.writeVictronSetting.mockClear();
    ctx.slotMode = 'idle';
    await seconds(60);
    expect(gx.mqtt.writeVictronSetting).not.toHaveBeenCalled();
    gx.online = true;
    await seconds(6);
    expect(gx.limitA).toBe(25);
  });

  it('ignores null readings instead of reading them as 0 A', async () => {
    gx.values[LIMIT_PATH] = null;
    ctx.slotMode = 'idle';
    save();
    await seconds(60);
    expect(gx.limitWrites()).toEqual([]);
    expect(shore.getShoreOptimizerStatus().currentShoreA).toBeNull();
  });

  it('repeats a release the register did not follow, ever more slowly', async () => {
    gx.capA = 20; // a device that never accepts 25 A
    gx.limitA = 12;
    ctx.slotMode = 'idle';
    save();
    await seconds(60);
    expect(gx.limitA).toBe(20);
    expect(gx.limitWrites().length).toBeGreaterThan(1);
    expect(gx.limitWrites().length).toBeLessThan(8);
    await seconds(24 * 3600);
    expect(gx.limitWrites().length).toBeLessThan(45);
  });
});

describe('dead band', () => {
  it('waits 60 s after a step down before it steps up again', async () => {
    await lowerLimit(3); // steps at 0 s and 3 s
    gx.values[MPPT_PATH] = MPPT_ACTIVE;
    await seconds(15);   // let the new state be read
    const low = gx.limitA;
    const lastDownMs = gx.writes.at(-1).atMs;
    await seconds(120);
    const firstUp = gx.writes.find(w => w.atMs > lastDownMs);
    expect(firstUp.value).toBeGreaterThan(low);
    expect(firstUp.atMs - lastDownMs).toBeGreaterThanOrEqual(60_000);
    expect(firstUp.atMs - lastDownMs).toBeLessThan(66_000);
  });

  it('a settings save does not cut the wait short', async () => {
    await lowerLimit(3);
    gx.values[MPPT_PATH] = MPPT_ACTIVE;
    await seconds(15);
    const low = gx.limitA;
    save({ stepA: 1 });
    await seconds(20);
    expect(gx.limitA).toBe(low);
  });
});

describe('settings saves', () => {
  it('a save that leaves the optimizer on does not make the limit jump', async () => {
    await lowerLimit();
    const before = gx.limitWrites().length;
    for (let i = 0; i < 5; i++) {
      save({ minChargingPowerW: 200 + i });
      await seconds(5);
    }
    const steps = gx.limitWrites().slice(before);
    expect(steps.every((value, i) => i === 0 || value < steps[i - 1])).toBe(true);
    expect(Math.max(...steps)).toBeLessThan(25);
  });

  it('gives the limit back when the optimizer is switched off', async () => {
    await lowerLimit();
    save({ enabled: false });
    await seconds(1);
    expect(gx.limitA).toBe(25);
    expect(shore.getShoreOptimizerStatus()).toMatchObject({ enabled: false, releasing: true });
    await seconds(60); // confirmed by reading the register back
    expect(shore.getShoreOptimizerStatus().releasing).toBe(false);
    expect(gx.limitWrites().filter(v => v === 25)).toHaveLength(1);
  });

  it('gives the limit back when it is switched to dry run', async () => {
    await lowerLimit();
    save({ dryRun: true });
    await seconds(1);
    expect(gx.limitA).toBe(25);
    const writes = gx.limitWrites().length;
    await seconds(300); // the dry run then only pretends
    expect(gx.limitWrites()).toHaveLength(writes);
  });

  it('gives it back when the switch-off follows another save, before any new reading arrived', async () => {
    await lowerLimit();
    gx.mqtt.subscribeVictronJson.mockImplementation(() => new Promise(() => {}));
    save();
    save({ enabled: false });
    await seconds(1);
    expect(gx.limitA).toBe(25);
  });

  it('gives the old register back when the optimizer is pointed at another input', async () => {
    await lowerLimit();
    gx.values['multi/6/Ac/In/0/CurrentLimit'] = 25;
    save({ acInputIndex: 0 });
    await seconds(1);
    expect(gx.limitA).toBe(25);
  });

  it('a step still being written at the switch-off does not land after the release', async () => {
    await lowerLimit();
    gx.writeDelayMs = 500;
    while (gx.mqtt.writeVictronSetting.mock.settledResults.at(-1)?.type !== 'incomplete') await seconds(0.1);
    save({ enabled: false });
    await seconds(5);
    expect(gx.limitA).toBe(25);
  });

  it('keeps trying while the GX is unreachable at the switch-off', async () => {
    await lowerLimit();
    gx.online = false;
    save({ enabled: false });
    await seconds(180);
    expect(shore.getShoreOptimizerStatus().releasing).toBe(true);
    gx.online = true;
    await seconds(40);
    expect(gx.limitA).toBe(25);
    expect(shore.getShoreOptimizerStatus().releasing).toBe(false);
  });

  it('two saves while the first is still subscribing keep the optimizer reading', async () => {
    await lowerLimit();
    gx.subscribeDelayMs = 300;
    save();
    await seconds(0.1);
    save();
    await seconds(2);
    ctx.slotMode = 'idle';
    await seconds(60);
    expect(gx.limitA).toBe(25);
    expect(gx.subscriptionCount()).toBe(3);
  });

  it('a null register reading does not count as given back', async () => {
    await lowerLimit();
    gx.values[MPPT_PATH] = 99; // no more steps, so nothing overwrites the null below
    await seconds(20);
    const low = gx.limitA;
    gx.limitA = null;
    await seconds(40);
    save({ enabled: false });
    await seconds(2);
    expect(shore.getShoreOptimizerStatus().releasing).toBe(true);
    gx.limitA = low;
    await seconds(60);
    expect(gx.limitA).toBe(25);
  });

  it('switching it on again takes the register back from a pending release', async () => {
    await lowerLimit();
    gx.online = false;
    save({ enabled: false });
    await seconds(20);
    save();
    gx.online = true;
    const before = gx.limitWrites().length;
    await seconds(60);
    expect(shore.getShoreOptimizerStatus().releasing).toBe(false);
    expect(Math.max(...gx.limitWrites().slice(before))).toBeLessThan(25);
  });

  it('switching it on again stops a release that was just reading the register', async () => {
    await lowerLimit();
    await seconds(0);
    let answer;
    gx.values[LIMIT_PATH] = 12;
    gx.mqtt.subscribeVictronJson.mockImplementationOnce(() => new Promise(() => {}));
    save();                      // no reading yet, so the release has to ask
    gx.mqtt.readVictronSetting.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    save({ enabled: false });
    await seconds(0);
    save();
    const before = gx.limitWrites().length;
    answer({ value: 12 });
    await seconds(0);
    expect(gx.limitWrites().slice(before)).not.toContain(25);
  });

  it('a reset (tests only) forgets a pending release', async () => {
    await lowerLimit();
    gx.online = false;
    save({ enabled: false });
    await seconds(20);
    shore.resetShoreOptimizerState();
    gx.online = true;
    const before = gx.limitWrites().length;
    await seconds(120);
    expect(gx.limitWrites()).toHaveLength(before);
  });

  it('writes nothing when it was never on: switched off, or only ever a dry run', async () => {
    gx.limitA = 12;
    ctx.slotMode = 'idle';
    for (const overrides of [{ enabled: false }, { enabled: true, dryRun: true }, { enabled: false }]) {
      save(overrides);
      await seconds(600);
    }
    await shore.releaseShoreLimitOnShutdown({ timeoutMs: 2000 });
    expect(gx.mqtt.writeVictronSetting).not.toHaveBeenCalled();
  });

  it('writes nothing at the switch-off when the register has the maximum', async () => {
    ctx.slotMode = 'idle';
    save();
    await seconds(10);
    save({ enabled: false });
    await seconds(60);
    expect(gx.mqtt.writeVictronSetting).not.toHaveBeenCalled();
  });
});

describe('nothing here may stop the optimizer or the save', () => {
  it('survives settings without a shoreOptimizer block', async () => {
    await lowerLimit();
    shore.stopShoreOptimizer();
    shore.startShoreOptimizer({});
    await seconds(1);
    expect(gx.limitA).toBe(25); // it was on, so its limit is given back
    expect(shore.getShoreOptimizerStatus()).toMatchObject({ enabled: false, dryRun: true });
  });

  it('a failed write, refresh or unsubscribe is logged and tried again', async () => {
    await lowerLimit(3);
    const fail = async () => { throw new Error('connection lost'); };
    gx.mqtt.requestVictronSetting.mockImplementationOnce(fail);
    gx.mqtt.writeVictronSetting.mockImplementationOnce(fail);
    ctx.slotMode = 'idle';
    await seconds(60);
    expect(gx.limitA).toBe(25);
    expect(console.error).toHaveBeenCalledWith('[shore-optimizer] tick failed:', 'connection lost');
    expect(console.warn).toHaveBeenCalledWith(
      '[shore-optimizer] telemetry refresh request failed:', expect.objectContaining({ error: 'connection lost' }),
    );

    gx.mqtt.subscribeVictronJson.mockImplementation(async () => fail);
    save();
    await seconds(1);
    shore.stopShoreOptimizer();
    await seconds(0);
    expect(console.warn).toHaveBeenCalledWith('[shore-optimizer] unsubscribe failed:', 'connection lost');
  });

  it('says so when the release at shutdown is refused at once', async () => {
    await lowerLimit();
    gx.mqtt.writeVictronSetting.mockImplementation(async () => { throw new Error('connection lost'); });
    shore.stopShoreOptimizer();
    await shore.releaseShoreLimitOnShutdown({ timeoutMs: 2000 });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('the next start does it'));
  });
});

describe('after a crash or power cut', () => {
  it('the first ticks give back a limit that was left low, before any plan exists', async () => {
    gx.limitA = 7.5;
    ctx.slotMode = 'unknown';
    save();
    await seconds(6);
    expect(gx.limitA).toBe(25);
  });

  it('also when the GX is only reachable later than the add-on', async () => {
    gx.limitA = 7.5;
    gx.online = false;
    ctx.slotMode = 'unknown';
    save();
    await seconds(300);
    expect(gx.limitA).toBe(7.5);
    gx.online = true;
    await seconds(36);
    expect(gx.limitA).toBe(25);
  });

  it('a failed subscription leaves no half set of readers behind', async () => {
    let calls = 0;
    const subscribe = gx.mqtt.subscribeVictronJson.getMockImplementation();
    gx.mqtt.subscribeVictronJson.mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error('connection lost');
      return subscribe(...args);
    });
    save();
    await seconds(1);
    expect(gx.subscriptionCount()).toBe(0);
    await seconds(60);
    expect(gx.subscriptionCount()).toBe(3);
  });
});

describe('shutdown', () => {
  it('gives the limit back at once', async () => {
    await lowerLimit();
    shore.stopShoreOptimizer();
    const started = Date.now();
    const done = shore.releaseShoreLimitOnShutdown({ timeoutMs: 2000 }).then(() => Date.now() - started);
    await seconds(3);
    expect(gx.limitA).toBe(25);
    expect(await done).toBeLessThan(100);
  });

  it('writes nothing when the register has the maximum', async () => {
    ctx.slotMode = 'idle';
    save();
    await seconds(10);
    shore.stopShoreOptimizer();
    await shore.releaseShoreLimitOnShutdown({ timeoutMs: 2000 });
    expect(gx.mqtt.writeVictronSetting).not.toHaveBeenCalled();
  });

  it('a plain stop writes nothing (a save stops and starts)', async () => {
    await lowerLimit();
    const writes = gx.limitWrites().length;
    shore.stopShoreOptimizer();
    await seconds(120);
    expect(gx.limitWrites()).toHaveLength(writes);
  });

  it('is bounded when the GX does not answer', async () => {
    await lowerLimit();
    gx.online = false;
    shore.stopShoreOptimizer();
    const started = Date.now();
    const done = shore.releaseShoreLimitOnShutdown({ timeoutMs: 2000 }).then(() => Date.now() - started);
    await seconds(20);
    expect(await done).toBe(2000);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('grid limit'));
  });

  it('takes over a release that was still pending after a switch-off', async () => {
    await lowerLimit();
    gx.online = false;
    save({ enabled: false });
    await seconds(12);
    gx.online = true;
    shore.stopShoreOptimizer();
    const done = shore.releaseShoreLimitOnShutdown({ timeoutMs: 2000 });
    await seconds(2);
    await done;
    expect(gx.limitA).toBe(25);
    expect(shore.getShoreOptimizerStatus().releasing).toBe(false);
  });

  it('without a configured portal id it uses the detected one', async () => {
    gx.values[MPPT_PATH] = MPPT_LIMITED;
    save({ portalId: '' });
    await seconds(30);
    expect(gx.limitA).toBeLessThan(25);
    save({ portalId: '', enabled: false });
    await seconds(1);
    expect(gx.limitA).toBe(25);
  });
});
