/** The planning alarm outside a plain failure: switched off, other intervals, no Home Assistant, a slow phone, odd clocks, in the simulated house of helpers/alarm-house.js. */
import { describe, expect, it, vi } from 'vitest';
import {
  HOUR, MIN, app, boot, changeSettings, ha, hhmm, inverter, kill, local, notification, run, seen, startHouse, useAlarmHouse,
} from './helpers/alarm-house.js';

useAlarmHouse();

const PHONE = { planAlarmNotifyService: 'notify.mobile_app_phone' };
const T0 = local(2026, 12, 22, 14, 2); // first run at 14:05

describe('only while automatic planning writes to the inverter', () => {
  it.each([
    ['automatic planning off', { enabled: false, writeToVictron: true }],
    ['writing off', { enabled: true, writeToVictron: false }],
  ])('%s: no alarm, and a running alarm is removed without a phone message', async (_, autoCalculate) => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + HOUR);
    expect(ha.notifications.size).toBe(1);
    await changeSettings({ autoCalculate: { intervalMinutes: 5, updateData: false, ...autoCalculate } });
    await run(T0 + 13 * HOUR);
    expect(seen.up).toHaveLength(1);
    expect(seen.down.map(hhmm)).toEqual(['15:03']);
    expect(ha.phone).toHaveLength(1);
    expect(app.status.getPlanStatus()).toMatchObject({ watching: false, alarm: null });

    // Switched on again the clock starts anew.
    inverter.state = 'up';
    await changeSettings({ autoCalculate: { enabled: true, intervalMinutes: 5, updateData: false, writeToVictron: true } });
    await run(T0 + 14 * HOUR);
    expect(seen.up).toHaveLength(1);
  });

  it('allows for a longer planning interval', async () => {
    await startHouse(T0, { intervalMinutes: 60 });
    await run(T0 + 5 * HOUR);
    expect(seen.up).toEqual([]);
    inverter.state = 'down'; // last plan 19:00
    await run(T0 + 9 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['21:02']);
  });

  it('is quiet when the interval becomes shorter', async () => {
    await startHouse(T0, { intervalMinutes: 60 });
    await run(T0 + 57 * MIN + HOUR); // 15:59, last plan 15:00
    await changeSettings({ autoCalculate: { enabled: true, intervalMinutes: 5, updateData: false, writeToVictron: true } });
    await run(T0 + 3 * HOUR);
    expect(seen.up).toEqual([]);
  });

  it('only logs when no Home Assistant is configured', async () => {
    delete process.env.SUPERVISOR_TOKEN;
    await startHouse(T0, { settings: { ...PHONE, haToken: '' } });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + 2 * HOUR);
    expect(ha.calls).toEqual([]);
    const logged = console.error.mock.calls.filter(([m]) => String(m).startsWith('[plan-alarm]'));
    expect(logged).toEqual([[expect.stringContaining('OptiVolt has stopped planning. No new plan has reached the inverter since 22 Dec, 14:10.')]]);
  });

  it('uses the configured Home Assistant outside the add-on', async () => {
    delete process.env.SUPERVISOR_TOKEN;
    await startHouse(T0, { settings: { haUrl: 'ws://ha.test:8123/api/websocket', haToken: 'long-lived' } });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + HOUR);
    expect(ha.calls).toEqual([expect.objectContaining({
      url: 'http://ha.test:8123/api/services/persistent_notification/create', auth: 'Bearer long-lived',
    })]);
  });
});

describe('the phone message', () => {
  it('is sent once when the push service answers too late', async () => {
    ha.phoneState = 'slow';
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + HOUR);
    expect(ha.phone).toHaveLength(1);
    inverter.state = 'up';
    await run(T0 + 90 * MIN);
    expect(ha.phone.map(p => p.title)).toEqual(['OptiVolt has stopped planning', 'OptiVolt is planning again']);
  });

  it('does not hold up the notification when the service does not exist, and goes out once it does', async () => {
    ha.phoneState = 'unknown';
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + 50 * MIN);
    expect(seen.up.map(hhmm)).toEqual(['14:40']);
    expect(ha.phone).toEqual([]);
    ha.phoneState = 'ok';
    await run(T0 + HOUR);
    expect(ha.phone).toHaveLength(1);
  });

  it('is not sent on recovery when the service was removed meanwhile', async () => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + HOUR);
    await changeSettings({ planAlarmNotifyService: '' });
    inverter.state = 'up';
    await run(T0 + 90 * MIN);
    expect(ha.notifications.size).toBe(0);
    expect(ha.phone).toHaveLength(1);
    expect(app.status.planStatusRecord().phoneRecoveryDue).toBe(false);
  });
});

describe('the alarm stays out of the way', () => {
  it('does not hold up planning while Home Assistant hangs', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + 37 * MIN);
    ha.state = 'hang';
    await run(T0 + 38 * MIN); // the check that raises the alarm now waits for Home Assistant
    expect(ha.calls).toHaveLength(1);
    inverter.state = 'up';
    await app.planner.planAndMaybeWrite({ writeToVictron: true });
    expect(hhmm(app.status.getPlanStatus().lastPlanAtMs)).toBe('14:40');
    await app.alarm.checkPlanAlarm(); // the next check returns at once instead of piling up
    expect(ha.calls).toHaveLength(1);
  });

  it('survives an error in its own check and works again at the next one', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    const record = app.status.planStatusRecord();
    Object.defineProperty(record, 'lastPlanAtMs', { configurable: true, get() { throw new Error('broken record'); } });
    await app.alarm.checkPlanAlarm();
    expect(console.error).toHaveBeenCalledWith('[plan-alarm] check failed:', 'broken record');
    Object.defineProperty(record, 'lastPlanAtMs', { configurable: true, enumerable: true, writable: true, value: T0 + 8 * MIN });
    await run(T0 + HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:40']);
  });

  it('never logs the address of Home Assistant, which may hold credentials', async () => {
    delete process.env.SUPERVISOR_TOKEN;
    await startHouse(T0, { settings: { haUrl: 'ws://me:hunter2@ha.test:8123/api/websocket', haToken: 'long-lived' } });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    ha.state = 'down';
    await run(T0 + HOUR);
    const logged = [console.log, console.warn, console.error].flatMap(f => f.mock.calls).flat().join('\n');
    expect(logged).toContain('[plan-alarm] alarm notification not delivered, retrying every minute: fetch failed: <url>');
    expect(logged).not.toMatch(/hunter2|long-lived/);
  });
});

describe('unusual moments', () => {
  it('raises it 30 minutes after the very first start when no plan ever succeeds', async () => {
    inverter.state = 'down';
    await startHouse(T0);
    await run(T0 + HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:32']);
    expect(notification().message).toBe('No plan has reached the inverter since automatic planning started at 22 Dec, 14:02. '
      + 'Last error, at 22 Dec, 14:30: The battery level could not be read from the inverter: it cannot be reached on the network. '
      + 'It is not known until when the inverter has a schedule.');
  });

  it('counts a plan held back by the price refresh window as a plan, but not as a schedule write', async () => {
    await startHouse(T0);
    const { startDessPriceRefresh, stopDessPriceRefresh } = await import('../../api/services/dess-price-refresh.ts');
    await run(T0 + 10 * MIN);
    startDessPriceRefresh({ dessPriceRefresh: { enabled: true, time: '14:13', durationMinutes: 60 } });
    await run(T0 + 65 * MIN); // 15:07, still inside the window
    expect(app.status.getPlanStatus()).toMatchObject({ alarm: null, scheduleEndMs: local(2026, 12, 23, 2, 0) });
    expect(hhmm(app.status.getPlanStatus().lastPlanAtMs)).toBe('15:05');
    expect(hhmm(app.status.getPlanStatus().lastWriteAtMs)).toBe('14:05');
    stopDessPriceRefresh();
  });

  it('says that planning does not run when there is neither a plan nor an error', async () => {
    await startHouse(T0);
    app.auto.stopAutoCalculate();
    await run(T0 + 2 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:32']);
    expect(notification().message).toBe('No plan has reached the inverter since automatic planning started at 22 Dec, 14:02. '
      + 'No error was reported. If this message stays, restart the add-on. '
      + 'It is not known until when the inverter has a schedule.');
  });

  it('is not kept quiet by a clock that was ahead for a while', async () => {
    await startHouse(T0 + 48 * HOUR);
    await run(T0 + 48 * HOUR + 10 * MIN);
    await kill();
    inverter.state = 'down';
    vi.setSystemTime(T0);
    await boot();
    await run(T0 + 2 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:32']);
  });
});
