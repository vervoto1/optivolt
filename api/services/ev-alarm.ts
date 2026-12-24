/**
 * Tells the owner that the car doesn't charge although the plan wants it to: it
 * refuses to start, or it stopped by itself and starting it again did not help.
 * A Home Assistant notification and, when a notify service is set, one phone
 * message, both once per incident. When the one turns into the other during an
 * incident, only the text of the notification changes.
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

let alarm: (OwnerMessage & { notified: boolean }) | null = null;
/**
 * What the owner has of this incident: Home Assistant may show the notification, the phone got its message.
 * Stored, so that a restart takes the notification away as well and doesn't buzz the phone again; null: not read yet.
 */
let told: { isShown: boolean; isPhoned: boolean } | null = null;
let isBusy = false;

/**
 * `news`: a message while there is something to tell, 'over' while there is certainly nothing, null for no news.
 * The title says which case it is: a message with the same title is no news. Never rejects.
 */
export async function updateEvAlarm(settings: Settings, news: OwnerMessage | 'over' | null): Promise<void> {
  if (news === 'over') {
    alarm = null;
  } else if (news && news.title !== alarm?.title) {
    alarm = { ...news, notified: false };
    console.error(`[${TAG}] ${news.title}. ${news.message}`);
  }
  if (isBusy) return;
  isBusy = true;
  try {
    told ??= await readTold();
    if (alarm) await tell(settings, alarm, told);
    else if (news === 'over' && told.isShown) await takeAway(settings);
  } finally {
    isBusy = false;
  }
}

/** What fails stays due and is tried again at the next tick. */
async function tell(settings: Settings, due: NonNullable<typeof alarm>, { isPhoned }: NonNullable<typeof told>): Promise<void> {
  const { title, message } = due;
  if (!due.notified) {
    // First, because Home Assistant can have it although its answer got lost.
    await storeTold({ isShown: true, isPhoned });
    due.notified = await callHa(settings, TAG, 'notification', 'persistent_notification.create', { title, message, notification_id: NOTIFICATION_ID });
  }
  // Not when it was over, or the other case, before Home Assistant answered.
  if (due.notified && !isPhoned && alarm === due && settings.planAlarmNotifyService
      && await sendToPhone(settings, TAG, settings.planAlarmNotifyService, { title, message })) {
    await storeTold({ isShown: true, isPhoned: true });
  }
}

async function takeAway(settings: Settings): Promise<void> {
  const isGone = await callHa(settings, TAG, 'removal of the notification', 'persistent_notification.dismiss', { notification_id: NOTIFICATION_ID });
  // Gone or not, the incident is over: the phone gets a message about the next one.
  await storeTold({ isShown: !isGone, isPhoned: false });
}

function filePath(): string {
  return path.join(resolveDataDir(), 'ev-alarm.json');
}

async function readTold(): Promise<NonNullable<typeof told>> {
  try {
    const stored = await readJson<{ isShown?: boolean; isPhoned?: boolean } | null>(filePath());
    return { isShown: stored?.isShown === true, isPhoned: stored?.isPhoned === true };
  } catch (err) {
    // A damaged file: removing a notification that isn't there is harmless.
    return { isShown: (err as NodeJS.ErrnoException).code !== 'ENOENT', isPhoned: false };
  }
}

async function storeTold(now: NonNullable<typeof told>): Promise<void> {
  told = now;
  try {
    await writeJson(filePath(), told);
  } catch (err) {
    console.warn(`[${TAG}] could not save the state:`, (err as Error).message);
  }
}
