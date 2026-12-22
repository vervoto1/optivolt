/** The planning alarm when something breaks, in the simulated house of helpers/alarm-house.js. */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  HOUR, MIN, app, boot, dataDir, ha, hhmm, inverter, kill, local, notification, run, seen, startHouse, useAlarmHouse,
} from './helpers/alarm-house.js';

useAlarmHouse();

const PHONE = { planAlarmNotifyService: 'notify.mobile_app_phone' };
const T0 = local(2026, 12, 22, 14, 2); // first run at 14:05

describe('a planning failure', () => {
  it('raises one alarm 30 minutes after the last plan when the inverter cannot be reached, and clears it on recovery', async () => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 20 * MIN); // plans at 14:05 .. 14:20
    const { lastPlanAtMs, scheduleEndMs, lastWriteAtMs } = app.status.getPlanStatus();
    expect(hhmm(lastPlanAtMs)).toBe('14:20');
    expect(hhmm(lastWriteAtMs)).toBe('14:15'); // 14:20 is the same slot, so nothing new to write
    expect(scheduleEndMs).toBe(local(2026, 12, 23, 2, 15));

    inverter.state = 'down';
    await run(T0 + 3 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:50']);
    expect(notification()).toEqual({
      notification_id: 'optivolt_plan_alarm',
      title: 'OptiVolt has stopped planning',
      message: 'No new plan has reached the inverter since 22 Dec, 14:20. '
        + 'Last error, at 22 Dec, 14:45: The battery level could not be read from the inverter: it cannot be reached on the network. '
        + 'The inverter has a schedule until 23 Dec, 02:15.',
    });
    expect(ha.calls.map(c => c.call)).toEqual(['persistent_notification/create', 'notify/mobile_app_phone']);
    expect(ha.calls[0]).toMatchObject({
      url: 'http://supervisor/core/api/services/persistent_notification/create', auth: 'Bearer supervisor-secret',
    });
    expect(ha.phone[0]).toMatchObject({ title: 'OptiVolt has stopped planning', message: notification().message });
    expect(app.status.getPlanStatus()).toMatchObject({
      watching: true, lastPlanAtMs, scheduleEndMs, lastError: { stage: 'plan' }, alarm: { reason: 'noPlan' },
    });

    inverter.state = 'up';
    await run(T0 + 4 * HOUR);
    expect(seen.down.map(hhmm)).toEqual(['17:06']); // planned at 17:05, noticed by the next check
    expect(ha.calls.map(c => c.call).slice(2)).toEqual(['persistent_notification/dismiss', 'notify/mobile_app_phone']);
    expect(ha.phone[1]).toMatchObject({
      title: 'OptiVolt is planning again',
      message: 'Planning works normally again. The inverter has a schedule until 23 Dec, 05:00.',
    });
    expect(app.status.getPlanStatus().alarm).toBeNull();
  });

  it('counts a plan that could not be written as not delivered', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    inverter.writes = 'fail';
    await run(T0 + 2 * HOUR);
    // 14:15 is a new slot: solved, but the write failed, so 14:10 stays the last plan.
    expect(app.planner.getLastPlan().computedAtMs).toBeGreaterThan(local(2026, 12, 22, 15, 55));
    expect(hhmm(app.status.getPlanStatus().lastPlanAtMs)).toBe('14:10');
    expect(seen.up.map(hhmm)).toEqual(['14:40']);
    expect(notification().message).toContain('A plan was made but could not be sent to the inverter: it did not answer in time.');
    expect(notification().message).toContain('The inverter has a schedule until 23 Dec, 02:00.');
  });

  it('raises it when the planning run hangs', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    inverter.state = 'hang';
    await run(T0 + 2 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:40']);
    expect(notification().message).toBe('No new plan has reached the inverter since 22 Dec, 14:10. '
      + 'The planning run of 22 Dec, 14:15 never finished: something it waits for does not answer. '
      + 'The inverter has a schedule until 23 Dec, 02:00.');
  });

  it('raises it when the solver finds no plan', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    // The house always uses more than the grid connection can deliver and the battery is unusable.
    await app.settings.updateSettings(s => ({ ...s, maxDischargePower_W: 0 }));
    await app.data.updateData(d => ({ ...d, load: { ...d.load, values: d.load.values.map(() => -5000) } }));
    await run(T0 + 2 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:40']);
    expect(notification().message).toContain('The optimizer found no usable plan (solver status "Infeasible").');
  });

  it('raises it when the settings can no longer be read, also after a restart', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    await fs.writeFile(path.join(dataDir, 'settings.json'), '{"haToken": "secret-in-file", ');
    await kill();
    await boot();
    await run(T0 + 2 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['14:40']);
    expect(notification().message).toContain('The settings file is damaged and cannot be read.');
    expect(notification().message).not.toContain('secret');
  });
});

describe('Home Assistant cannot be reached', () => {
  it('keeps trying and delivers one notification once it is back', async () => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    ha.state = 'down';
    await run(T0 + 90 * MIN);
    expect(app.status.getPlanStatus().alarm.sinceMs).toBe(T0 + 38 * MIN);
    expect(ha.notifications.size).toBe(0);
    ha.state = 'up';
    await run(T0 + 2 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['15:33']);
    expect(ha.phone).toHaveLength(1);
    expect(notification().message).toContain('since 22 Dec, 14:10');
    // Trying for an hour is one warning in the log, not sixty.
    expect(console.warn.mock.calls.filter(([m]) => String(m).startsWith('[plan-alarm]'))).toHaveLength(1);
  });

  it('removes the notification later when it was down at the recovery', async () => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + HOUR);
    ha.state = 'down';
    inverter.state = 'up';
    await run(T0 + 80 * MIN);
    expect(app.status.getPlanStatus().alarm).toBeNull();
    expect(ha.notifications.size).toBe(1);
    // Also when the add-on restarts in between.
    await kill();
    await boot();
    ha.state = 'up';
    await run(T0 + 2 * HOUR);
    expect(seen.down.map(hhmm)).toEqual(['15:23']);
    expect(ha.phone.map(p => p.title)).toEqual(['OptiVolt has stopped planning', 'OptiVolt is planning again']);
  });

  it('says nothing about an incident that was over before it could be reported', async () => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    ha.state = 'down';
    await run(T0 + HOUR);
    inverter.state = 'up';
    await run(T0 + 80 * MIN);
    ha.state = 'up';
    await run(T0 + 2 * HOUR);
    expect(ha.phone).toEqual([]);
    expect(seen.up).toEqual([]);
  });
});

describe('restarts', () => {
  it('removes a notification that Home Assistant got just before the add-on crashed', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + 37 * MIN);
    ha.state = 'hang'; // the answer never comes
    await run(T0 + 38 * MIN);
    ha.notifications.set('optivolt_plan_alarm', {}); // but the notification was made
    await kill();
    ha.state = 'up';
    inverter.state = 'up';
    vi.setSystemTime(T0 + 43 * MIN); // 14:45, before the first check of the new process
    await boot();
    await app.planner.planAndMaybeWrite({ writeToVictron: true });
    await run(T0 + 50 * MIN);
    expect(app.status.getPlanStatus().alarm).toBeNull();
    expect(ha.notifications.size).toBe(0);
  });

  it('raises the alarm on time when the add-on restarts every few minutes', async () => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    for (let t = T0 + 10 * MIN; t < T0 + 2 * HOUR; t += 4 * MIN) {
      await kill();
      await boot();
      await run(t + 4 * MIN);
    }
    expect(seen.up.map(hhmm)).toEqual(['14:40']);
    expect(ha.phone).toHaveLength(1);
  });

  it('keeps the incident through a restart: no second message, and the new process clears it', async () => {
    await startHouse(T0, { settings: PHONE });
    await run(T0 + 10 * MIN);
    inverter.state = 'down';
    await run(T0 + HOUR);
    const before = app.status.getPlanStatus();
    await kill();
    await boot();
    expect(app.status.getPlanStatus()).toMatchObject({ alarm: before.alarm, lastPlanAtMs: before.lastPlanAtMs });
    await run(T0 + 90 * MIN);
    expect(ha.calls).toHaveLength(2);
    inverter.state = 'up';
    await run(T0 + 2 * HOUR);
    expect(seen.down.map(hhmm)).toEqual(['15:36']);
    expect(ha.phone).toHaveLength(2);
  });

  it('is quiet after a normal start, however long the add-on was off', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    await kill();
    vi.setSystemTime(T0 + 11 * HOUR); // 01:02, an hour of schedule left
    await boot();
    await run(T0 + 12 * HOUR);
    expect(ha.calls).toEqual([]);
    expect(console.error.mock.calls.filter(([m]) => String(m).startsWith('[plan-alarm]'))).toEqual([]);
  });

  it('gives a start after a power cut 15 minutes, then says so when planning does not come back', async () => {
    await startHouse(T0);
    await run(T0 + 10 * MIN);
    await kill();
    inverter.state = 'down';
    vi.setSystemTime(T0 + 3 * HOUR); // 17:02
    await boot();
    await run(T0 + 4 * HOUR);
    expect(seen.up.map(hhmm)).toEqual(['17:17']);
  });
});
