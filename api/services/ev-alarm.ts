/**
 * Tells the owner that the car stopped charging by itself and that starting it
 * again did not help: a Home Assistant notification and, when a notify service
 * is set, one phone message, both once per incident.
 *
 * ev-actuator-service.ts says at every tick what there is to tell. It does not
 * wait for this, so a Home Assistant that hangs cannot hold up a stop.
 */
import path from 'node:path';
import type { Settings } from '../types.ts';
import { callHa, sendToPhone, type OwnerMessage } from './ha-notify.ts';
import { readJson, resolveDataDir, writeJson } from './json-store.ts';

/** Its own, so it never replaces or removes the planning alarm. */
const NOTIFICATION_ID = 'optivolt_ev_alarm';
const TAG = 'ev-alarm';

let alarm: (OwnerMessage & { notified: boolean; phoned: boolean }) | null = null;
/** Home Assistant may show the notification. Stored, so that it is also taken away after a restart; null: not read yet. */
let isShown: boolean | null = null;
let isBusy = false;

/** `news`: a message while there is something to tell, 'over' while there is certainly nothing, null for no news. Never rejects. */
export async function updateEvAlarm(settings: Settings, news: OwnerMessage | 'over' | null): Promise<void> {
  if (news === 'over') {
    alarm = null;
  } else if (news && !alarm) {
    alarm = { ...news, notified: false, phoned: false };
    console.error(`[${TAG}] ${news.title}. ${news.message}`);
  }
  if (isBusy) return;
  isBusy = true;
  try {
    isShown ??= await readShown();
    if (alarm) await tell(settings, alarm);
    else if (news === 'over' && isShown) await takeAway(settings);
  } finally {
    isBusy = false;
  }
}

/** What fails stays due and is tried again at the next tick. */
async function tell(settings: Settings, due: NonNullable<typeof alarm>): Promise<void> {
  const { title, message } = due;
  if (!due.notified) {
    // First, because Home Assistant can have it although its answer got lost.
    await storeShown(true);
    due.notified = await callHa(settings, TAG, 'notification', 'persistent_notification.create', { title, message, notification_id: NOTIFICATION_ID });
  }
  // Not when it was over before Home Assistant answered.
  if (due.notified && !due.phoned && alarm === due && settings.planAlarmNotifyService) {
    due.phoned = await sendToPhone(settings, TAG, settings.planAlarmNotifyService, { title, message });
  }
}

async function takeAway(settings: Settings): Promise<void> {
  if (await callHa(settings, TAG, 'removal of the notification', 'persistent_notification.dismiss', { notification_id: NOTIFICATION_ID })) {
    await storeShown(false);
  }
}

function filePath(): string {
  return path.join(resolveDataDir(), 'ev-alarm.json');
}

async function readShown(): Promise<boolean> {
  try {
    return (await readJson<{ isShown?: boolean } | null>(filePath()))?.isShown === true;
  } catch (err) {
    // A damaged file: removing a notification that isn't there is harmless.
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

async function storeShown(shown: boolean): Promise<void> {
  isShown = shown;
  try {
    await writeJson(filePath(), { isShown });
  } catch (err) {
    console.warn(`[${TAG}] could not save the state:`, (err as Error).message);
  }
}
