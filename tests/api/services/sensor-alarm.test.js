/** The message about a sensor without data, on a real data directory and the real Home Assistant client. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ID = { notification_id: 'optivolt_sensor_alarm' };
const settings = (over = {}) => ({
  haUrl: 'ws://ha:8123/api/websocket', haToken: 'token', planAlarmNotifyService: 'notify.phone', dataSources: { load: 'api', pv: 'api' }, ...over,
});
const SINCE = new Date(2026, 11, 21, 14).getTime();
const battery = { id: 'sensor.battery_out', name: 'Battery Discharge', sinceMs: SINCE, isMissing: true };
const roof = { id: 'sensor.roof', name: 'Solar Roof', sinceMs: null, isMissing: true };
const t1 = { id: 'sensor.t1', name: 'Grid Import', sinceMs: SINCE, isMissing: true };
const t2 = { id: 'sensor.t2', name: 'Grid Import', sinceMs: SINCE, isMissing: true };

let dir;
let calls;  // [service, body]
let alarm;  // the module under test

/** A new process on the same data directory. */
async function boot() {
  vi.resetModules();
  alarm = await import('../../../api/services/sensor-alarm.ts');
}
const services = () => calls.map(([service]) => service);
const made = (...missingSensors) => ({ status: 'fulfilled', value: { missingSensors } });
const complete = { status: 'fulfilled', value: {} };
const refused = (...gaps) => ({ status: 'rejected', reason: new alarm.MissingSensorError('load', gaps) });
const tell = (load, pv = complete, over) => alarm.updateSensorAlarm(settings(over), load, pv);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sensor-alarm-'));
  vi.stubEnv('DATA_DIR', dir);
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, { body }) => {
    calls.push([String(url).replace('http://ha:8123/api/services/', ''), JSON.parse(body)]);
    return { ok: true };
  }));
  for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  await boot();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('the sensor alarm', () => {
  it('names the sensor once in the log, in Home Assistant and on the phone, and goes away when it is back', async () => {
    for (let i = 0; i < 5; i++) await tell(made(battery));
    const [[, { title, message }]] = calls;
    expect(title).toBe('OptiVolt: no data from Battery Discharge');
    expect(message).toContain('Battery Discharge (sensor.battery_out) since 21 Dec, 14:00.');
    expect(calls).toEqual([
      ['persistent_notification/create', { title, message, ...ID }],
      ['notify/phone', { title, message }],
    ]);
    expect(console.error.mock.calls).toEqual([[`[sensor-alarm] ${title}. ${message}`]]);
    for (let i = 0; i < 3; i++) await tell(complete);
    expect(calls.slice(2)).toEqual([['persistent_notification/dismiss', ID]]);
  });

  it('says it the same way when there is no forecast because of it', async () => {
    await tell(refused(roof));
    expect(calls[0][1].message).toContain('no data at all from Solar Roof (sensor.roof)');
    expect(services()).toEqual(['persistent_notification/create', 'notify/phone']);
  });

  it('is one message for several sensors, and for a sensor that both forecasts use', async () => {
    await tell(made(battery, roof), made(roof));
    expect(services()).toEqual(['persistent_notification/create', 'notify/phone']);
    expect(calls[0][1].title).toBe('OptiVolt: no data from Battery Discharge, Solar Roof');
    expect(calls[0][1].message.match(/sensor\.roof/g)).toHaveLength(1);
  });

  it('names another sensor in the same notification without a second message to the phone, also one with the same name', async () => {
    await tell(made(t1));
    await tell(made(t1, t2));
    expect(services()).toEqual(['persistent_notification/create', 'notify/phone', 'persistent_notification/create']);
    expect(calls[2][1].title).toBe('OptiVolt: no data from Grid Import');
    expect(calls[2][1].message).toContain('sensor.t2');
  });

  it('is no news when only the moment is not known any more', async () => {
    await tell(made(battery));
    await tell(made({ ...battery, sinceMs: null }));
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['failed because Home Assistant is away', { status: 'rejected', reason: new Error('HA WebSocket timed out') }],
    ['got no rows for any sensor', { status: 'fulfilled', value: { missingSensors: null } }],
  ])('neither starts nor ends with a forecast that %s', async (_what, unknown) => {
    await tell(unknown, unknown);
    expect(calls).toEqual([]);
    await tell(made(battery));
    await tell(unknown, complete);
    await tell(complete, unknown);
    await tell(made(battery));
    expect(services()).toEqual(['persistent_notification/create', 'notify/phone']);
  });

  it('is not about a short gap that costs the forecast', async () => {
    await tell(refused({ ...battery, isMissing: false }));
    expect(calls).toEqual([]);
  });

  it('is only about the forecasts that OptiVolt plans with', async () => {
    await tell(made(battery), made(roof), { dataSources: { load: 'vrm', pv: 'api' } });
    expect(calls[0][1].title).toBe('OptiVolt: no data from Solar Roof');
    await tell(made(battery), made(roof), { dataSources: { load: 'vrm', pv: 'vrm' } });
    expect(services().at(-1)).toBe('persistent_notification/dismiss');
  });

  it('goes away when neither forecast is made here any more', async () => {
    await tell(made(battery));
    await alarm.updateSensorAlarm(settings({ dataSources: { load: 'vrm', pv: 'vrm' } }));
    expect(services().at(-1)).toBe('persistent_notification/dismiss');
  });

  it('is taken away after a restart too, and does not buzz the phone again', async () => {
    await tell(made(battery));
    await boot();
    await tell(made(battery));
    await boot();
    await tell(complete);
    expect(services()).toEqual([
      'persistent_notification/create', 'notify/phone', 'persistent_notification/create', 'persistent_notification/dismiss',
    ]);
  });

  it('has its own notification next to that of the car', async () => {
    const { updateEvAlarm } = await import('../../../api/services/ev-alarm.ts');
    await updateEvAlarm(settings(), { title: 'car', message: 'car' });
    await tell(made(battery));
    await tell(complete);
    expect(calls.filter(([service]) => service.startsWith('persistent')).map(([, body]) => body.notification_id))
      .toEqual(['optivolt_ev_alarm', 'optivolt_sensor_alarm', 'optivolt_sensor_alarm']);
    expect((await fs.readdir(dir)).sort()).toEqual(['ev-alarm.json', 'sensor-alarm.json']);
  });
});
