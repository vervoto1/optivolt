/**
 * How the alarms (plan-alarm.ts, owner-alarm.ts) reach the owner: a Home Assistant
 * notification, and a message to the phone when a notify service is set.
 */
import type { Settings } from '../types.ts';
import { callHaService } from './ha-client.ts';

export interface OwnerMessage {
  title: string;
  message: string;
}

/** Home Assistant calls that failed last time, to log a long outage once. */
const failingCalls = new Set<string>();

/** Local time, e.g. `22 Dec, 14:05`. */
export function at(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** One call to Home Assistant. Never rejects; false when it did not come through, so that the caller tries again. */
export async function callHa(
  settings: Settings | null, tag: string, what: string, service: string, data: object, { timeoutIsSent = false } = {},
): Promise<boolean> {
  const [domain, name] = service.split('.');
  const call = `[${tag}] ${what}`;
  try {
    await callHaService({ haUrl: settings?.haUrl ?? '', haToken: settings?.haToken ?? '', domain, service: name, data: { ...data } });
  } catch (err) {
    const { name: errorName, message } = err as Error;
    if (!(timeoutIsSent && errorName === 'TimeoutError')) {
      if (!failingCalls.has(call)) {
        failingCalls.add(call);
        // A fetch error can quote the URL, which may hold credentials.
        console.warn(`${call} not delivered, retrying every minute: ${message.replace(/\w+:\/\/\S+/g, '<url>')}`);
      }
      return false;
    }
  }
  if (failingCalls.delete(call)) console.log(`${call} delivered after all`);
  return true;
}

/**
 * Only used right after Home Assistant confirmed the notification or its
 * removal. A timeout then means a slow push service, not a lost message, so it
 * counts as sent: retrying would buzz the phone every minute.
 */
export function sendToPhone(settings: Settings | null, tag: string, service: string, text: OwnerMessage): Promise<boolean> {
  return callHa(settings, tag, 'phone message', service, text, { timeoutIsSent: true });
}
