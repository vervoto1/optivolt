/**
 * Pure decision logic for the real-time charge-current limiter — a port of the
 * Home Assistant "Battery Charge Current State Machine (Improved)" automation.
 *
 * The controller walks a discrete ladder of charge-current levels (e.g.
 * [400, 180, 50, 0] A) driven by the live max cell voltage across the pack:
 *
 *  - **Emergency** (maxV > emergencyVoltage): drop straight to the lowest level
 *    (0 A), bypassing the stabilization dwell.
 *  - **Reduce** (maxV > reduceVoltage): step DOWN one rung immediately
 *    (reductions are a safety action and are never dwell-gated).
 *  - **Restore** (maxV < restoreVoltage): step UP one rung, but only once the
 *    stabilization dwell has elapsed (cautious recovery).
 *  - Otherwise hold (inside the hysteresis band reduce..restore).
 *
 * This module is pure: the service computes `dwellElapsed` from timestamps and
 * seeds `currentLevel` from the observed register, then this decides the target.
 */

export type BatteryChargeReason =
  | 'emergency'
  | 'reduce'
  | 'reduce_at_min'
  | 'restore'
  | 'restore_wait_dwell'
  | 'at_max'
  | 'hold';

/** The subset of BatteryChargeControlConfig the pure decider needs. */
export interface BatteryChargePolicy {
  emergencyVoltage: number;
  reduceVoltage: number;
  restoreVoltage: number;
  /** Discrete current levels (A); the decider sorts a defensive copy descending. */
  currentLevels: number[];
}

export interface BatteryChargeInput {
  /** Live max cell voltage across the pack (V). */
  maxCellVoltage: number;
  /** Last commanded charge-current level (A). */
  currentLevel: number;
  /** Whether `stabilizationSeconds` has elapsed since the last level change. */
  dwellElapsed: boolean;
}

export interface BatteryChargeDecision {
  /** Target charge-current level to command (A). */
  level: number;
  /** Index of the target level within the (descending) ladder. */
  levelIndex: number;
  reason: BatteryChargeReason;
  /** True when the change bypasses the dwell (emergency or reduction). */
  forced: boolean;
  /** True when `level` differs from the input `currentLevel`. */
  changed: boolean;
}

/** Descending, deduped ladder. Falls back to [0] if empty so callers never crash. */
function ladder(levels: number[]): number[] {
  const sorted = [...new Set(levels.filter(v => Number.isFinite(v)))].sort((a, b) => b - a);
  return sorted.length > 0 ? sorted : [0];
}

/**
 * Map a measured/commanded current (A) to the nearest rung on the ladder.
 * Used by the service to seed the state from the observed register value.
 */
export function nearestLevelIndex(levels: number[], measuredA: number): number {
  const rungs = ladder(levels);
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < rungs.length; i++) {
    const dist = Math.abs(rungs[i] - measuredA);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  return best;
}

/**
 * Map a measured/commanded current (A) to the nearest rung VALUE on the ladder.
 * Prefer this over indexing a raw `currentLevels` array with `nearestLevelIndex`:
 * the index is into the internally-sorted ladder, so indexing an unsorted config
 * array with it can pick the wrong rung. This always returns a valid rung value.
 */
export function nearestLevel(levels: number[], measuredA: number): number {
  const rungs = ladder(levels);
  return rungs[nearestLevelIndex(rungs, measuredA)];
}

export function decideBatteryChargeLevel(
  input: BatteryChargeInput,
  policy: BatteryChargePolicy,
): BatteryChargeDecision {
  const rungs = ladder(policy.currentLevels);
  const lastIdx = rungs.length - 1;
  const idx = nearestLevelIndex(rungs, input.currentLevel);
  const v = input.maxCellVoltage;

  const make = (levelIndex: number, reason: BatteryChargeReason, forced: boolean): BatteryChargeDecision => ({
    level: rungs[levelIndex],
    levelIndex,
    reason,
    forced,
    changed: rungs[levelIndex] !== input.currentLevel,
  });

  // Emergency: straight to the lowest level (0 A), ignoring dwell. Uses `>=` so a
  // cell pinned exactly at the configured limit still triggers the emergency stop.
  if (v >= policy.emergencyVoltage) {
    return make(lastIdx, 'emergency', true);
  }

  // Reduce: step down one rung immediately (safety — never dwell-gated).
  if (v > policy.reduceVoltage) {
    return idx < lastIdx ? make(idx + 1, 'reduce', true) : make(idx, 'reduce_at_min', true);
  }

  // Restore: step up one rung, gated by the stabilization dwell.
  if (v < policy.restoreVoltage) {
    if (idx <= 0) return make(0, 'at_max', false);
    return input.dwellElapsed ? make(idx - 1, 'restore', false) : make(idx, 'restore_wait_dwell', false);
  }

  // Inside the hysteresis band: hold.
  return make(idx, 'hold', false);
}

/** Wait before a command that the register did not follow is sent again: 5 s, 10 s, 20 s ... 1 h. */
export function repeatAfterMs(sent: number): number {
  return Math.min(5000 * 2 ** (sent - 1), 3_600_000);
}

/** Two readings of the same current; registers hold whole amps. */
export function isSameA(a: number, b: number): boolean {
  return Math.abs(a - b) < 1;
}

/**
 * What the register can still show because of us. `ownA` is what it showed last, then every level
 * sent since. Home Assistant shows them in that order, up to a minute late and not all of them, so
 * a reading rules out only what came before it. Once the last command has settled, the reading is
 * all that is left. A reading that is not in the list is somebody else's and rules out nothing.
 */
export function stillOwn(ownA: number[], registerA: number, isSettled: boolean): number[] {
  const at = ownA.findIndex(a => isSameA(a, registerA));
  if (at < 0) return ownA;
  return isSettled ? [ownA[at]] : ownA.slice(at);
}

/** Our last command, while it is a raise that the register has not been seen to follow. */
export interface OpenRaise {
  /** Rung the raise started from (A). */
  fromLevel: number;
  /** What the register read just before the raise (A). */
  registerA: number;
  /** When Home Assistant saw the register change last, as of that reading. */
  changedAt: string | undefined;
  /** How many times this raise was sent. */
  sent: number;
  /** A tick after the raise, or after an earlier try of it, still read the old value. */
  stood: boolean;
  /** Taken for lost, whatever `last_changed` says. */
  lost: boolean;
}

/**
 * Judge an open raise by a later reading of the register. Returns null once it is not ours to
 * repeat: the register followed, somebody set another value, or it changed and came back to
 * the old value before anybody looked. In that last case the raise may have arrived and been
 * lowered by another owner, which must not be undone. As long as the register stands still that
 * can still happen, so only the reading at the moment the repeat is due decides.
 *
 * An outage resets `last_changed`, also one that no tick has seen. So a raise that was seen not
 * to be followed is taken for lost when the register is away (null), or when it still reads the
 * old value once `isMinuteOver`: more than the minute that a raise can take to show.
 */
export function checkRaise(
  raise: OpenRaise, registerA: number | null, changedAt: string | undefined, isMinuteOver: boolean,
): OpenRaise | null {
  if (registerA === null) {
    raise.lost ||= raise.stood;
    return raise;
  }
  if (registerA !== raise.registerA) return null;
  if (raise.stood && isMinuteOver) raise.lost = true;
  if (changedAt !== raise.changedAt && !raise.stood && !raise.lost) return null;
  raise.stood = true;
  return raise;
}
