/** The planning alarm on days when nothing is wrong: it must stay silent. Simulated house: helpers/alarm-house.js. */
import { expect, it } from 'vitest';
import { HOUR, ha, local, runDays, useAlarmHouse } from './helpers/alarm-house.js';

useAlarmHouse();

it.each([
  [13, 11, 10],
  [15, 9, 10],
  [17, 7, 16],
])('is silent on a normal day with prices at %i:00 (shortest schedule %i h)', async (hour, shortest_h, runFor_h) => {
  const start = local(2026, 12, 22, 10, 2);
  const got_h = await runDays(start, start + runFor_h * HOUR, hour);
  expect(ha.calls).toEqual([]);
  expect(got_h).toBeGreaterThan(shortest_h - 0.3);
  expect(got_h).toBeLessThanOrEqual(shortest_h);
});
