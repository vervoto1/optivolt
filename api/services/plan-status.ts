/**
 * The one record of how planning is doing: the last plan that reached the
 * inverter, the last schedule write, how long that schedule lasts and the last
 * error. The planner and the MQTT writer report here; plan-alarm.ts watches it
 * and GET /status shows it.
 *
 * It is persisted, so a restart does not reset the alarm's clock. Reporting is
 * synchronous and never throws, and the file is written in the background, so
 * it can neither break nor delay planning or writing.
 */
import path from 'node:path';
import { readJson, resolveDataDir, writeJson } from './json-store.ts';
import { describePlanError, type PlanStage } from './plan-error-text.ts';

/** `noPlan`: no plan has reached the inverter for too long. `shortSchedule`: its schedule runs out soon. */
export type PlanAlarmReason = 'noPlan' | 'shortSchedule';

export interface PlanAlarm {
  sinceMs: number;
  reason: PlanAlarmReason;
  /** Home Assistant confirmed the notification. */
  notified: boolean;
  /** The phone message was sent. */
  phoned: boolean;
}

export interface PlanStatusRecord {
  /** When a plan last reached the inverter. One that solved but could not be written does not count. */
  lastPlanAtMs: number | null;
  /** When the inverter's MQTT broker last accepted a whole schedule. */
  lastWriteAtMs: number | null;
  /** End of the last slot of that schedule. */
  scheduleEndMs: number | null;
  lastError: { atMs: number; stage: PlanStage; message: string } | null;
  /** Since when automatic planning has been watched without a break; null while it is switched off. */
  watchSinceMs: number | null;
  /** The planning interval being watched. */
  intervalMinutes: number | null;
  /** The alarm's last look, to tell a quick restart from a start after a longer stop. */
  lastCheckAtMs: number | null;
  alarm: PlanAlarm | null;
  /** The alarm is over, but Home Assistant still has to remove the notification. */
  dismissDue: boolean;
  /** The alarm is over, but the phone still has to be told. */
  phoneRecoveryDue: boolean;
}

let record: PlanStatusRecord = {
  lastPlanAtMs: null,
  lastWriteAtMs: null,
  scheduleEndMs: null,
  lastError: null,
  watchSinceMs: null,
  intervalMinutes: null,
  lastCheckAtMs: null,
  alarm: null,
  dismissDue: false,
  phoneRecoveryDue: false,
};
let loading: Promise<void> | null = null;
let loaded = false;
let writing: Promise<void> | null = null;
let changed = false;

function filePath(): string {
  return path.join(resolveDataDir(), 'plan-status.json');
}

async function readStored(): Promise<Partial<PlanStatusRecord>> {
  try {
    return await readJson<Partial<PlanStatusRecord> | null>(filePath()) ?? {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[plan-status] stored status cannot be read, starting a new one:', (err as Error).message);
    }
    return {};
  }
}

/** Read the stored record, once per process. Never rejects. */
export function loadPlanStatus(): Promise<void> {
  loading ??= readStored().then((stored) => {
    // Whatever was reported while the file was being read is newer.
    const reported = Object.fromEntries(Object.entries(record).filter(([, value]) => value));
    record = { ...record, ...stored, ...reported };
    loaded = true;
  });
  return loading;
}

/**
 * Write the record in the background; resolves once it is on disk. Never
 * rejects. Nothing is written before the stored record was read, so a report
 * during startup cannot wipe it (and scripts that only plan leave no file).
 */
export function savePlanStatus(): Promise<void> {
  if (!loaded) return Promise.resolve();
  changed = true;
  writing ??= writeWhileChanged();
  return writing;
}

async function writeWhileChanged(): Promise<void> {
  while (changed) {
    changed = false;
    try {
      await writeJson(filePath(), record);
    } catch (err) {
      console.warn('[plan-status] could not save the status:', (err as Error).message);
    }
  }
  writing = null;
}

/** The live record, for the alarm to read and update. */
export function planStatusRecord(): PlanStatusRecord {
  return record;
}

/** A whole schedule was accepted by the inverter's MQTT broker; its last slot ends at `scheduleEndMs`. */
export function reportScheduleWritten(scheduleEndMs: number, nowMs: number = Date.now()): void {
  record.lastWriteAtMs = nowMs;
  record.scheduleEndMs = scheduleEndMs;
  void savePlanStatus();
}

/** A plan was solved and the inverter has it. */
export function reportPlanDelivered(nowMs: number = Date.now()): void {
  record.lastPlanAtMs = nowMs;
  void savePlanStatus();
}

export function reportPlanFailed(stage: PlanStage, err: unknown, nowMs: number = Date.now()): void {
  record.lastError = { atMs: nowMs, stage, message: describePlanError(stage, err) };
  void savePlanStatus();
}

/** GET /status. */
export function getPlanStatus() {
  const { lastPlanAtMs, lastWriteAtMs, scheduleEndMs, lastError, watchSinceMs, alarm } = record;
  return {
    /** Automatic planning with writing to the inverter is on, so the alarm watches it. */
    watching: watchSinceMs !== null,
    lastPlanAtMs,
    lastWriteAtMs,
    scheduleEndMs,
    lastError,
    alarm: alarm && { sinceMs: alarm.sinceMs, reason: alarm.reason },
  };
}
