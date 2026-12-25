/**
 * Tells the owner about a problem: a Home Assistant notification and, when a
 * notify service is set, one phone message, both once per incident. When one
 * problem turns into another during an incident, only the text of the
 * notification changes.
 */
import path from 'node:path';
import type { Settings } from '../types.ts';
import { callHa, sendToPhone, type OwnerMessage } from './ha-notify.ts';
import { readJson, resolveDataDir, writeJson } from './json-store.ts';

/** `about`: which problem it is, when the title does not say. */
type News = OwnerMessage & { about?: string };
const problemOf = (news: News | null) => news?.about ?? news?.title;

/**
 * An alarm of its own: `<tag>.json` in the data directory, and a notification that never replaces or removes another one.
 *
 * To call at every look with `news`: a message while there is something to tell, 'over' while there is certainly nothing,
 * null for no news. A message about the same problem is no news. Never rejects.
 */
export function createOwnerAlarm(tag: string, notificationId: string): (settings: Settings, news: News | 'over' | null) => Promise<void> {
  let alarm: (News & { notified: boolean }) | null = null;
  /**
   * What the owner has of this incident: Home Assistant may show the notification, the phone got its message.
   * Stored, so that a restart takes the notification away as well and doesn't buzz the phone again; null: not read yet.
   */
  let told: { isShown: boolean; isPhoned: boolean } | null = null;
  let isBusy = false;

  async function update(settings: Settings, news: News | 'over' | null): Promise<void> {
    if (news === 'over') {
      alarm = null;
    } else if (news && problemOf(news) !== problemOf(alarm)) {
      alarm = { ...news, notified: false };
      console.error(`[${tag}] ${news.title}. ${news.message}`);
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
      due.notified = await callHa(settings, tag, 'notification', 'persistent_notification.create', { title, message, notification_id: notificationId });
    }
    // Not when it was over, or the other case, before Home Assistant answered.
    if (due.notified && !isPhoned && alarm === due && settings.planAlarmNotifyService
        && await sendToPhone(settings, tag, settings.planAlarmNotifyService, { title, message })) {
      await storeTold({ isShown: true, isPhoned: true });
    }
  }

  async function takeAway(settings: Settings): Promise<void> {
    const isGone = await callHa(settings, tag, 'removal of the notification', 'persistent_notification.dismiss', { notification_id: notificationId });
    // Gone or not, the incident is over: the phone gets a message about the next one.
    await storeTold({ isShown: !isGone, isPhoned: false });
  }

  function filePath(): string {
    return path.join(resolveDataDir(), `${tag}.json`);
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
      console.warn(`[${tag}] could not save the state:`, (err as Error).message);
    }
  }

  return update;
}
