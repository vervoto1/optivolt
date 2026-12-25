// @ts-nocheck
// From the Stop button to the charger: the real route, decision, actuator and Home Assistant client; Home Assistant itself is a fake.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../api/services/settings-store.ts', () => ({ loadSettings: vi.fn(), updateSettings: vi.fn() }));
vi.mock('../../api/services/planner-service.ts', () => ({
  getLastPlan: vi.fn(),
  getLastEvPreview: vi.fn(() => null),
  planAndMaybeWrite: vi.fn(),
}));
vi.mock('../../api/services/ev-alarm.ts', () => ({ updateEvAlarm: vi.fn() }));

import evRouter from '../../api/routes/ev.ts';
import { getLastActuation, resetEvActuatorState, runActuatorTick } from '../../api/services/ev-actuator-service.ts';
import { getLastPlan } from '../../api/services/planner-service.ts';
import { loadSettings, updateSettings } from '../../api/services/settings-store.ts';
import { post } from './helpers/express-test-client.js';

let settings;
let ha;    // entity → what Home Assistant shows
let calls; // [service, entity]

beforeEach(async () => {
  settings = {
    evEnabled: true, evActuationEnabled: true, evOverrideMode: 'auto',
    evSocSensor: 'sensor.level', evPlugSensor: 'binary_sensor.plug', evTargetSoc_percent: 80,
    evChargerSwitchEntity: 'switch.charge', evChargerCurrentEntity: 'number.current',
    evMinChargeCurrent_A: 6, evMaxChargeCurrent_A: 16, evChargePhases: 3,
    haUrl: 'ws://ha.test:8123/api/websocket', haToken: 'token',
  };
  ha = { 'sensor.level': '50', 'binary_sensor.plug': 'on', 'switch.charge': 'off' };
  calls = [];
  loadSettings.mockImplementation(async () => ({ ...settings }));
  updateSettings.mockImplementation(async (change) => { settings = change(settings); });
  // The plan does not want to charge now.
  getLastPlan.mockImplementation(() => ({ computedAtMs: Date.now(), timing: { startMs: 0, stepMin: 15 }, rows: [{ timestampMs: 0, ic: 30, ev_charge: 0, ev_charge_A: 0 }] }));
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const path = new URL(url).pathname;
    if (!init.method) return Response.json({ state: ha[path.split('/').at(-1)] });
    const { entity_id } = JSON.parse(init.body);
    calls.push([path.split('/').at(-1), entity_id]);
    ha[entity_id] = path.endsWith('turn_on') ? 'on' : 'off';
    return Response.json([]);
  }));
  resetEvActuatorState();
  await runActuatorTick(); // the first look
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('POST /ev/override stop, for a car that began to charge by itself when it was plugged in', () => {
  const press = async (mode) => {
    const before = getLastActuation();
    expect((await post(evRouter, '/override', { mode })).status).toBe(200);
    await vi.waitFor(() => expect(getLastActuation()).not.toBe(before));
  };

  it('stops the car at once', async () => {
    ha['switch.charge'] = 'on';
    await runActuatorTick();
    expect(calls).toEqual([]); // in Auto it is left alone
    await press('stop');
    expect(calls).toEqual([['turn_off', 'switch.charge']]);
    expect(getLastActuation()).toMatchObject({ mode: 'manual_stop', wrote: true, commanded: { on: false } });
  });

  it.each(['off', 'unknown', 'unavailable'])('but not while the plug is %s: it can be charging somewhere else', async (plug) => {
    Object.assign(ha, { 'switch.charge': 'on', 'binary_sensor.plug': plug });
    await press('stop');
    expect(calls).toEqual([]);
  });

  it('and nothing more once Stop is released', async () => {
    await press('stop');
    await press('auto');
    ha['switch.charge'] = 'on';
    await runActuatorTick();
    expect(calls).toEqual([]);
  });
});
