import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDataDir, withJsonLock, writeJson } from './json-store.ts';

/**
 * Record of a charge current that the switched-off limiter still has to give back. It is
 * written when the limiter is switched off (or to dry run) and removed when the current is
 * back, so a wait of hours for a full battery survives a restart.
 *
 * It only says what to look for. What is written, and whether, comes from the current
 * settings, the register and the cell voltages at that moment.
 */
export interface ChargeReleaseRecord {
  /** Charge-current entity the limiter wrote. */
  register: string;
  /**
   * Readings (A) that are the limiter's doing: what the register showed last, then what was sent
   * since and may still come. Any other value is somebody else's.
   */
  leftA: number[];
  sinceMs: number;
  /** Last time a running process still worked on this release. */
  savedAtMs: number;
}

const FILE_NAME = 'battery-charge-release.json';
/** Nobody watched the register for this long: the value in it says nothing about us any more. */
export const MAX_RECORD_AGE_MS = 7 * 24 * 3_600_000;

function recordPath(): string {
  return path.join(resolveDataDir(), FILE_NAME);
}

function isTime(ms: unknown): boolean {
  return typeof ms === 'number' && !Number.isNaN(new Date(ms).getTime());
}

function isRecord(raw: unknown): raw is ChargeReleaseRecord {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return typeof r.register === 'string' && r.register !== ''
    && Array.isArray(r.leftA) && r.leftA.length > 0 && r.leftA.every(a => Number.isFinite(a) && a >= 0)
    && isTime(r.sinceMs) && isTime(r.savedAtMs);
}

/**
 * The record of an earlier process, or null: none, damaged or outdated. Never throws.
 * Synchronous (one small file, read once at start), so no settings save can come between.
 */
export function loadChargeRelease(nowMs: number): ChargeReleaseRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(recordPath(), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[battery-charge-controller] ${FILE_NAME} is not readable, ignored:`, (err as Error).message);
    }
    return null;
  }
  if (!isRecord(raw)) {
    console.warn(`[battery-charge-controller] ${FILE_NAME} is damaged, ignored`);
    return null;
  }
  if (nowMs - raw.savedAtMs > MAX_RECORD_AGE_MS) {
    console.warn(`[battery-charge-controller] ${FILE_NAME} is older than a week, ignored: check the charge current on the GX`);
    return null;
  }
  const { register, leftA, sinceMs, savedAtMs } = raw;
  return { register, leftA, sinceMs, savedAtMs };
}

/** Save the record. Never rejects: without it only a restart loses the release. */
export function saveChargeRelease({ register, leftA, sinceMs, savedAtMs }: ChargeReleaseRecord): Promise<void> {
  const file = recordPath();
  return withJsonLock(file, () => writeJson(file, { register, leftA, sinceMs, savedAtMs }))
    .catch(err => console.warn(`[battery-charge-controller] could not save ${FILE_NAME}:`, (err as Error).message));
}

/** Remove the record, if there is one. Never rejects. */
export function clearChargeRelease(): Promise<void> {
  const file = recordPath();
  return withJsonLock(file, () => fs.rm(file, { force: true }))
    .catch(err => console.warn(`[battery-charge-controller] could not remove ${FILE_NAME}:`, (err as Error).message));
}
