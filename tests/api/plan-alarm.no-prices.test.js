/** The planning alarm when tomorrow's prices never come. Simulated house: helpers/alarm-house.js. */
import { expect, it } from 'vitest';
import {
  HOUR, MIN, ha, hhmm, local, midnight, notification, publishPrices, run, seen, startHouse, useAlarmHouse,
} from './helpers/alarm-house.js';

useAlarmHouse();

const PHONE = { planAlarmNotifyService: 'notify.mobile_app_phone' };

it.each([
  ['an ordinary day', local(2026, 12, 22, 10, 2)],
  ['the autumn clock-change day', local(2026, 10, 25, 1, 2)],
  ['the spring clock-change day', local(2027, 3, 28, 1, 2)],
])('warns at 18:00 when the prices stop arriving on %s, and updates the text when planning stops too', async (_, start) => {
  const end = midnight(start, 1);
  await startHouse(start, { settings: PHONE, intervalMinutes: 15, pricesUntilMs: end });
  await run(end - MIN);
  expect(seen.up.map(hhmm)).toEqual(['18:01']);
  const [day, next] = [start, end].map(ms => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }));
  expect(notification()).toMatchObject({
    title: "OptiVolt: the inverter's schedule is running out",
    message: `Since ${day}, 18:00 the inverter has less than 6 hours of schedule left. `
      + "OptiVolt still makes plans, but they don't reach further. Most likely tomorrow's electricity prices have not arrived. "
      + `The inverter has a schedule until ${next}, 00:00.`,
  });
  expect(ha.calls).toHaveLength(2);

  await run(end + 2 * HOUR);
  expect(notification()).toMatchObject({ title: 'OptiVolt has stopped planning' });
  expect(notification().message).toContain('There are no electricity prices or forecasts for the coming hours.');
  expect(notification().message).toContain(`The inverter's schedule ended at ${next}, 00:00, so it now runs without a plan.`);
  expect(ha.phone).toHaveLength(1); // still the same incident

  await publishPrices(end, midnight(end, 1));
  await run(end + 3 * HOUR);
  expect(ha.notifications.size).toBe(0);
  expect(ha.phone).toHaveLength(2);
});
