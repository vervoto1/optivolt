/**
 * Tells the owner that the car doesn't charge although the plan wants it to: it
 * refuses to start, or it stopped by itself and starting it again did not help.
 *
 * ev-actuator-service.ts says at every tick what there is to tell. It does not
 * wait for this, so a Home Assistant that hangs cannot hold up a stop.
 */
import { createOwnerAlarm } from './owner-alarm.ts';

/** Never rejects. */
export const updateEvAlarm = createOwnerAlarm('ev-alarm', 'optivolt_ev_alarm');
