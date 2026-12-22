/**
 * Tells the owner when planning stops: a Home Assistant notification and, when
 * a notify service is set, one phone message, both once per incident and again
 * on recovery.
 *
 * It runs on its own timer and only reads the status record (plan-status.ts),
 * so it also works when the planning run hangs or throws, and nothing it does
 * can hold up planning or writing.
 */
import type { Settings } from '../types.ts';
import { getAutoCalculateHealth } from './auto-calculate.ts';
import { callHaService } from './ha-client.ts';
import {
  loadPlanStatus, planStatusRecord, reportPlanFailed, savePlanStatus,
  type PlanAlarmReason, type PlanStatusRecord,
} from './plan-status.ts';
import { loadSettings } from './settings-store.ts';

const MINUTE_MS = 60_000;
export const CHECK_INTERVAL_MS = MINUTE_MS;
/** No plan for this long raises the alarm (longer when planning runs less often, see noPlanLimitMs). */
export const NO_PLAN_LIMIT_MS = 30 * MINUTE_MS;
/**
 * Less schedule than this on the inverter raises the alarm. The written
 * schedule is at most 12 h long and ends at midnight until tomorrow's prices
 * arrive, so this fires at 18:00 when they don't: normally they arrive between
 * 13:00 (11 h left) and 15:00 (9 h left), and at 17:00 there are still 7 h left.
 */
export const MIN_SCHEDULE_LEFT_MS = 6 * 60 * MINUTE_MS;
/** No alarm is raised this soon after a start (longer when planning runs less often). */
export const START_GRACE_MS = 15 * MINUTE_MS;
/** Not checked for this long: the add-on was stopped, or the clock jumped. Shorter breaks don't reset the grace time. */
export const CHECK_GAP_MS = 10 * MINUTE_MS;
/** A planning run normally takes seconds; one this old is reported as hanging. */
const HANGING_RUN_MS = 5 * MINUTE_MS;

/** Fixed, so there is never more than one and any later process can remove it. */
export const NOTIFICATION_ID = 'optivolt_plan_alarm';

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let checking = false;
/** The last settings that could be read: the alarm must keep working when the file is damaged. */
let settings: Settings | null = null;
/** Home Assistant calls that failed last time, to log a long outage once. */
const failingCalls = new Set<string>();

/** Start watching. Checks at once, so an add-on that keeps restarting still gets to raise the alarm. */
export function startPlanAlarm(): void {
  stopPlanAlarm();
  void checkPlanAlarm();
  intervalHandle = setInterval(() => { void checkPlanAlarm(); }, CHECK_INTERVAL_MS);
}

export function stopPlanAlarm(): void {
  if (intervalHandle === null) return;
  clearInterval(intervalHandle);
  intervalHandle = null;
}

/** One check. Never rejects; skipped while the previous one is still talking to Home Assistant. */
export async function checkPlanAlarm(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    await loadPlanStatus();
    const status = planStatusRecord();
    const nowMs = Date.now();
    await readSettings(nowMs);
    updateAlarm(status, nowMs);
    status.lastCheckAtMs = nowMs;
    void savePlanStatus();
    await updateNotifications(status, nowMs);
    void savePlanStatus();
  } catch (err) {
    console.error('[plan-alarm] check failed:', (err as Error).message);
  } finally {
    checking = false;
  }
}

async function readSettings(nowMs: number): Promise<void> {
  try {
    settings = await loadSettings();
  } catch (err) {
    console.warn('[plan-alarm] settings cannot be read:', (err as Error).message);
    reportPlanFailed('settings', err, nowMs);
  }
}

// ----------------------------- Is there an alarm? -----------------------------

function updateAlarm(status: PlanStatusRecord, nowMs: number): void {
  const auto = settings?.autoCalculate;
  // Settings that were never readable since the start: go by what the previous process saw.
  const watching = settings ? Boolean(auto?.enabled && auto.writeToVictron) : status.watchSinceMs !== null;
  if (!watching) {
    status.watchSinceMs = null;
    endAlarm(status, { recovered: false });
    return;
  }

  // Stored together with watchSinceMs, so it is there when the settings are not.
  const intervalMinutes = (auto?.intervalMinutes ?? status.intervalMinutes)!;
  const graceMs = Math.max(START_GRACE_MS, (intervalMinutes + 5) * MINUTE_MS);
  const watchSinceMs = updateWatch(status, intervalMinutes, nowMs);
  // A clock that was ahead must not keep the alarm quiet until the time it showed.
  if (status.lastPlanAtMs !== null) status.lastPlanAtMs = Math.min(status.lastPlanAtMs, nowMs);

  const reason = alarmReason(status, watchSinceMs, intervalMinutes, nowMs);
  if (reason === null) {
    endAlarm(status, { recovered: true });
  } else if (status.alarm) {
    if (status.alarm.reason === reason) return;
    // Same incident, but the notification no longer says what is wrong: replace its text.
    status.alarm.reason = reason;
    status.alarm.notified = false;
  } else if (nowMs - watchSinceMs >= graceMs) {
    status.alarm = { sinceMs: nowMs, reason, notified: false, phoned: false };
    const { title, message } = alarmText(status, reason, nowMs);
    console.error(`[plan-alarm] ${title}. ${message}`);
  }
}

/**
 * The start of the grace time: planning was switched on, its interval changed
 * (the next run is up to one new interval away), or nobody looked for a while
 * because the add-on was stopped. A quick restart keeps the old start, so an
 * add-on that restarts every few minutes doesn't stay in its grace time.
 */
function updateWatch(status: PlanStatusRecord, intervalMinutes: number, nowMs: number): number {
  const intervalChanged = status.intervalMinutes !== null && status.intervalMinutes !== intervalMinutes;
  status.intervalMinutes = intervalMinutes;
  const unwatched = status.lastCheckAtMs === null || Math.abs(nowMs - status.lastCheckAtMs) > CHECK_GAP_MS;
  if (status.watchSinceMs === null || unwatched || intervalChanged) status.watchSinceMs = nowMs;
  return status.watchSinceMs;
}

/** 30 minutes, or two planning intervals plus time for the second run to finish if that is longer. */
function noPlanLimitMs(intervalMinutes: number): number {
  return Math.max(NO_PLAN_LIMIT_MS, (2 * intervalMinutes + 2) * MINUTE_MS);
}

function alarmReason(
  status: PlanStatusRecord, watchSinceMs: number, intervalMinutes: number, nowMs: number,
): PlanAlarmReason | null {
  if (nowMs - (status.lastPlanAtMs ?? watchSinceMs) >= noPlanLimitMs(intervalMinutes)) return 'noPlan';
  if (status.scheduleEndMs !== null && status.scheduleEndMs - nowMs < MIN_SCHEDULE_LEFT_MS) return 'shortSchedule';
  return null;
}

/** `recovered` false: the owner switched planning off, so the phone must not say that it works again. */
function endAlarm(status: PlanStatusRecord, { recovered }: { recovered: boolean }): void {
  const alarm = status.alarm;
  if (!alarm) return;
  status.alarm = null;
  // Also when Home Assistant never confirmed the notification: it may have it all the
  // same (a lost answer, a crash during the call), and removing nothing is harmless.
  status.dismissDue = true;
  status.phoneRecoveryDue = recovered && (status.phoneRecoveryDue || alarm.phoned);
  console.log(`[plan-alarm] alarm over: ${recovered ? 'planning works again' : 'automatic planning was switched off'}`);
}

// ----------------------------- What it says -----------------------------

/** Local time, e.g. `22 Dec, 14:05`. */
function at(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function alarmText(status: PlanStatusRecord, reason: PlanAlarmReason, nowMs: number): { title: string; message: string } {
  if (reason === 'shortSchedule') {
    return {
      title: "OptiVolt: the inverter's schedule is running out",
      message: [
        `Since ${at(status.scheduleEndMs! - MIN_SCHEDULE_LEFT_MS)} the inverter has less than 6 hours of schedule left.`,
        "OptiVolt still makes plans, but they don't reach further. Most likely tomorrow's electricity prices have not arrived.",
        scheduleText(status, nowMs),
      ].join(' '),
    };
  }
  return {
    title: 'OptiVolt has stopped planning',
    message: [
      status.lastPlanAtMs === null
        ? `No plan has reached the inverter since automatic planning started at ${at(status.watchSinceMs!)}.`
        : `No new plan has reached the inverter since ${at(status.lastPlanAtMs)}.`,
      causeText(status, nowMs),
      scheduleText(status, nowMs),
    ].join(' '),
  };
}

function causeText(status: PlanStatusRecord, nowMs: number): string {
  const runningForMs = getAutoCalculateHealth(nowMs).calculatingForMs;
  if (runningForMs !== null && runningForMs >= HANGING_RUN_MS) {
    return `The planning run of ${at(nowMs - runningForMs)} never finished: something it waits for does not answer.`;
  }
  const { lastError, lastPlanAtMs } = status;
  if (lastError && lastError.atMs >= (lastPlanAtMs ?? 0)) return `Last error, at ${at(lastError.atMs)}: ${lastError.message}`;
  // No run at all since the last plan: just restarted, or the planning timer is not running.
  return 'No error was reported. If this message stays, restart the add-on.';
}

function scheduleText({ scheduleEndMs }: PlanStatusRecord, nowMs: number): string {
  if (scheduleEndMs === null) return 'It is not known until when the inverter has a schedule.';
  if (scheduleEndMs <= nowMs) return `The inverter's schedule ended at ${at(scheduleEndMs)}, so it now runs without a plan.`;
  return `The inverter has a schedule until ${at(scheduleEndMs)}.`;
}

// ----------------------------- Telling the owner -----------------------------

/** Bring Home Assistant and the phone in line with the record. Whatever fails stays due and is retried by the next check. */
async function updateNotifications(status: PlanStatusRecord, nowMs: number): Promise<void> {
  // Outside the add-on without a token there is no Home Assistant: the log is all there is.
  if (!process.env.SUPERVISOR_TOKEN && !settings?.haToken) return;
  const phoneService = settings?.planAlarmNotifyService;
  const { alarm } = status;

  if (alarm) {
    const text = alarmText(status, alarm.reason, nowMs);
    if (!alarm.notified) {
      alarm.notified = await callHa('alarm notification', 'persistent_notification.create', { ...text, notification_id: NOTIFICATION_ID });
    }
    if (alarm.notified && !alarm.phoned && phoneService) {
      alarm.phoned = await sendToPhone(phoneService, text);
      if (alarm.phoned) status.phoneRecoveryDue = false;
    }
    return;
  }

  if (status.dismissDue) {
    status.dismissDue = !await callHa('removal of the alarm', 'persistent_notification.dismiss', { notification_id: NOTIFICATION_ID });
  }
  if (status.phoneRecoveryDue && !status.dismissDue) {
    status.phoneRecoveryDue = Boolean(phoneService) && !await sendToPhone(phoneService!, {
      title: 'OptiVolt is planning again',
      message: `Planning works normally again. ${scheduleText(status, nowMs)}`,
    });
  }
}

/**
 * Only used right after Home Assistant confirmed the notification or its
 * removal. A timeout then means a slow push service, not a lost message, so it
 * counts as sent: retrying would buzz the phone every minute.
 */
function sendToPhone(service: string, text: { title: string; message: string }): Promise<boolean> {
  return callHa('phone message', service, text, { timeoutIsSent: true });
}

async function callHa(
  what: string, service: string, data: Record<string, unknown>, { timeoutIsSent = false } = {},
): Promise<boolean> {
  const [domain, name] = service.split('.');
  try {
    await callHaService({ haUrl: settings?.haUrl ?? '', haToken: settings?.haToken ?? '', domain, service: name, data });
  } catch (err) {
    const { name: errorName, message } = err as Error;
    if (!(timeoutIsSent && errorName === 'TimeoutError')) {
      if (!failingCalls.has(what)) {
        failingCalls.add(what);
        // A fetch error can quote the URL, which may hold credentials.
        console.warn(`[plan-alarm] ${what} not delivered, retrying every minute: ${message.replace(/\w+:\/\/\S+/g, '<url>')}`);
      }
      return false;
    }
  }
  if (failingCalls.delete(what)) console.log(`[plan-alarm] ${what} delivered after all`);
  return true;
}
