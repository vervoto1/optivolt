/** The planning alarm around both clock changes: silent when nothing is wrong. Simulated house: helpers/alarm-house.js. */
import { expect, it } from 'vitest';
import { app, ha, local, runDays, useAlarmHouse } from './helpers/alarm-house.js';

useAlarmHouse();

it.each([
  ['autumn (25 h)', local(2026, 10, 24, 23, 32), local(2026, 10, 25, 18, 10)],
  ['spring (23 h)', local(2027, 3, 27, 23, 32), local(2027, 3, 28, 18, 10)],
])('is silent on the %s clock-change day with prices at 17:00', async (_, start, end) => {
  const shortest_h = await runDays(start, end, 17);
  expect(app.status.getPlanStatus()).toMatchObject({ watching: true, alarm: null });
  expect(ha.calls).toEqual([]);
  expect(shortest_h).toBeGreaterThan(6.7);
});
