import type { Settings, BatteryChargeControlConfig } from '../types.ts';
import { fetchHaEntityState, callHaService } from './ha-client.ts';
import {
  decideBatteryChargeLevel,
  nearestLevel,
  type BatteryChargeDecision,
} from '../../lib/battery-charge-controller.ts';

/**
 * Real-time charge-current limiter — a port of the HA "Battery Charge Current
 * State Machine" automation. Each tick it reads the live max cell voltage across
 * the pack, runs the pure state machine (see lib/battery-charge-controller.ts),
 * and writes the Victron ESS max-charge-current register via an HA service call.
 *
 * Safety properties:
 *  - lowering trusts the register, not our last command: reduce and emergency write on
 *    every tick while the register reads above the target. Home Assistant answers 200
 *    and does nothing for an entity that is unavailable, so a command given in that
 *    state is not recorded as given.
 *  - lowering works on partial data; raising needs a readable register and a plausible
 *    voltage from every pack, except from a missing pack that was last seen low (so a
 *    renamed sensor cannot hold the limit down for good).
 *  - fail-safe: without any plausible voltage nothing is written.
 *  - clean startup: tick 1 seeds the command level from the observed register and
 *    writes nothing unless the voltage already asks for less current. Without a
 *    readable register it waits, except at the emergency level: 0 A is sent anyway.
 *  - single owner: contention (observed register ≠ commanded) is detected and
 *    surfaced — catches the HA automation still running on the same register.
 *  - dry-run: logs the intended write without actuating.
 */

export type ChargeControlStatus =
  | 'never_run'
  | 'disabled'
  | 'misconfigured'
  | 'no_voltage'
  | 'seeded'
  | 'ok'
  | 'dry_run'
  | 'restore_blocked'
  | 'contention'
  | 'error';

export interface ChargeControlRecord {
  status: ChargeControlStatus;
  reason: string;
  maxCellVoltage: number | null;
  observedLevel: number | null;
  commandedLevel: number | null;
  targetLevel: number | null;
  /** Packs without a plausible cell voltage on this tick, by name. */
  missingPacks: string[];
  wrote: boolean;
  dryRun: boolean;
  contentionCount: number;
  error: string | null;
  timestampMs: number;
}

export interface ChargeControlStatusView extends ChargeControlRecord {
  enabled: boolean;
  intervalSeconds: number | null;
  lastWriteAt: string | null;
}

const CONTENTION_THRESHOLD = 3;

// Physically plausible LiFePO4 cell-voltage band (V). A read outside this range is
// a sensor fault (e.g. a glitched `0` would otherwise push the controller to RESTORE
// charge current). Such a pack counts as missing on this tick.
const MIN_PLAUSIBLE_CELL_V = 1.5;
const MAX_PLAUSIBLE_CELL_V = 4.5;

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let ticking = false;
// The tick in progress, so a disable can wait for its write before releasing the limit.
let inFlightTick: Promise<void> | null = null;
// Tracks the last enabled state across stop/start so a settings save while already
// enabled does NOT wipe seed/dwell/contention state (only a real disabled→enabled
// edge resets). `intervalHandle` can't carry this: the settings route stops first.
let wasEnabled = false;
let activeSettings: Settings | null = null;
// null = not yet boot-seeded.
let lastCommandLevel: number | null = null;
let lastChangeMs = 0;
let contentionCount = 0;
let lastWriteAtMs: number | null = null;
// A level was sent while the register could not be read: it may or may not have arrived.
let unconfirmedWrite = false;
// Last plausible cell voltage per voltage entity; decides whether a missing pack blocks a raise.
const lastPlausibleV = new Map<string, number>();

const NEVER_RUN: ChargeControlRecord = {
  status: 'never_run', reason: 'controller has not run', maxCellVoltage: null,
  observedLevel: null, commandedLevel: null, targetLevel: null, missingPacks: [], wrote: false,
  dryRun: true, contentionCount: 0, error: null, timestampMs: 0,
};
let lastRecord: ChargeControlRecord = NEVER_RUN;

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseNum(state: string | undefined): number | null {
  if (state == null) return null;
  const s = state.trim().toLowerCase();
  if (s === '' || s === 'unavailable' || s === 'unknown' || s === 'none') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function record(rec: Partial<ChargeControlRecord> & { status: ChargeControlStatus; reason: string; timestampMs: number }): ChargeControlRecord {
  lastRecord = {
    maxCellVoltage: null, observedLevel: null, commandedLevel: lastCommandLevel,
    targetLevel: null, missingPacks: [], wrote: false, dryRun: activeSettings?.batteryChargeControl?.dryRun ?? true,
    contentionCount, error: null, ...rec,
  };
  return lastRecord;
}

interface VoltageSource {
  entity: string;
  /** What the status calls this pack. */
  name: string;
}

/** Resolve the max-cell-voltage sources: explicit override, else essConfig batteries. */
function voltageSources(settings: Settings, cfg: BatteryChargeControlConfig): VoltageSource[] {
  const explicit = (cfg.maxCellVoltageEntities ?? []).filter(e => e);
  if (explicit.length > 0) return explicit.map(entity => ({ entity, name: entity }));
  return (settings.essConfig?.batteries ?? [])
    .flatMap(b => (b.maxCellVoltageEntity ? [{ entity: b.maxCellVoltageEntity, name: b.name }] : []));
}

/** Why a missing pack blocks a raise, e.g. "B0 (last 3.550 V)". */
function describeMissing({ entity, name }: VoltageSource): string {
  const last = lastPlausibleV.get(entity);
  return `${name} (${last === undefined ? 'never seen' : `last ${last.toFixed(3)} V`})`;
}

/** Resolve the charge-current write target: explicit override, else essConfig.system. */
function chargeCurrentEntity(settings: Settings, cfg: BatteryChargeControlConfig): string | undefined {
  return cfg.maxChargeCurrentEntity || settings.essConfig?.system?.maxChargeCurrentEntity || undefined;
}

export function getBatteryChargeStatus(): ChargeControlStatusView {
  const cfg = activeSettings?.batteryChargeControl;
  return {
    ...lastRecord,
    enabled: cfg?.enabled ?? false,
    intervalSeconds: cfg?.controlIntervalSeconds ?? null,
    lastWriteAt: lastWriteAtMs ? new Date(lastWriteAtMs).toISOString() : null,
  };
}

/** Reset in-memory state (tests + clean restarts). */
export function resetBatteryChargeState(): void {
  lastCommandLevel = null;
  lastChangeMs = 0;
  contentionCount = 0;
  lastWriteAtMs = null;
  unconfirmedWrite = false;
  lastPlausibleV.clear();
  lastRecord = NEVER_RUN;
}

/** Run one control tick. Never throws. `settingsOverride` is for tests; production uses activeSettings. */
export async function runBatteryChargeTick(nowMs: number = Date.now(), settingsOverride?: Settings): Promise<ChargeControlRecord> {
  const settings = settingsOverride ?? activeSettings;
  if (settingsOverride) activeSettings = settingsOverride;
  const cfg = settings?.batteryChargeControl;
  if (!settings || !cfg?.enabled) {
    return record({ status: 'disabled', reason: 'controller disabled', timestampMs: nowMs });
  }

  const sources = voltageSources(settings, cfg);
  const currentEntity = chargeCurrentEntity(settings, cfg);
  if (sources.length === 0 || !currentEntity) {
    return record({ status: 'misconfigured', reason: 'no voltage source and/or charge-current entity configured', timestampMs: nowMs });
  }

  // The highest plausible cell voltage over all packs. Per-pack tolerant: a dead sensor or
  // an impossible reading (0 V, 9 V) must not blind the controller to the other packs.
  let maxCellVoltage: number | null = null;
  const missing: VoltageSource[] = [];
  const states = await Promise.allSettled(
    sources.map(({ entity }) => fetchHaEntityState({ haUrl: settings.haUrl, haToken: settings.haToken, entityId: entity })),
  );
  for (const [i, s] of states.entries()) {
    const v = s.status === 'fulfilled' ? parseNum(s.value.state) : null;
    if (v === null || v < MIN_PLAUSIBLE_CELL_V || v > MAX_PLAUSIBLE_CELL_V) {
      missing.push(sources[i]);
      continue;
    }
    lastPlausibleV.set(sources[i].entity, v);
    if (maxCellVoltage === null || v > maxCellVoltage) maxCellVoltage = v;
  }
  const missingPacks = missing.map(({ name }) => name);
  if (maxCellVoltage === null) {
    return record({ status: 'no_voltage', reason: 'no valid cell voltage → hold', missingPacks, timestampMs: nowMs });
  }

  // Read the register. Null = not readable: a failed request, or an unavailable entity.
  let observedLevel: number | null = null;
  let readError: string | null = null;
  try {
    const s = await fetchHaEntityState({ haUrl: settings.haUrl, haToken: settings.haToken, entityId: currentEntity });
    observedLevel = parseNum(s.state);
  } catch (err) {
    readError = msg(err);
  }
  // A negative register is Victron's "no limit".
  const observedA = observedLevel !== null && observedLevel < 0 ? Infinity : observedLevel;
  const observedRung = observedA === null ? null : nearestLevel(cfg.currentLevels, observedA);
  const seen = { maxCellVoltage, observedLevel, missingPacks, timestampMs: nowMs };

  // Clean startup: seed the command level from the observed register. Normally we
  // write nothing on the first tick — BUT never let the seed tick ignore an active
  // over-voltage. If the pack is already above the reduce threshold, fall through to
  // the decision path so the emergency/reduce write happens now, not a full interval
  // later (matters after every boot, settings save, or re-enable).
  if (lastCommandLevel === null) {
    if (observedRung !== null) {
      lastCommandLevel = observedRung;
      lastChangeMs = nowMs;
      if (maxCellVoltage <= cfg.reduceVoltage) {
        return record({
          ...seen, status: 'seeded', reason: 'boot seed — no write on first tick',
          commandedLevel: lastCommandLevel, targetLevel: lastCommandLevel,
        });
      }
    } else if (maxCellVoltage < cfg.emergencyVoltage) {
      return record({
        ...seen, status: 'error', error: readError,
        reason: readError === null ? 'charge-current register unavailable (cannot seed) → hold' : 'charge-current read failed (cannot seed)',
      });
    }
  } else if (unconfirmedWrite && observedRung !== null && observedRung < lastCommandLevel) {
    // The unconfirmed level did arrive: go on from there, or nothing would raise it again.
    lastCommandLevel = observedRung;
    lastChangeMs = nowMs;
  }
  if (observedRung !== null) unconfirmedWrite = false;

  const dwellElapsed = (nowMs - lastChangeMs) >= cfg.stabilizationSeconds * 1000;
  // Not seeded here means emergency with an unreadable register: assume no limit.
  const currentLevel = lastCommandLevel ?? nearestLevel(cfg.currentLevels, Infinity);
  const decision: BatteryChargeDecision = decideBatteryChargeLevel(
    { maxCellVoltage, currentLevel, dwellElapsed },
    cfg,
  );

  // Single-owner contention (live writes only — in dry-run the register never moves).
  if (!cfg.dryRun && observedRung !== null) {
    if (observedRung !== lastCommandLevel) {
      contentionCount++;
      if (contentionCount >= CONTENTION_THRESHOLD) {
        console.warn(`[battery-charge-controller] contention: register observed ${observedLevel}A (~${observedRung}A) but last command was ${lastCommandLevel}A for ${contentionCount} ticks (another controller?)`);
      }
    } else {
      contentionCount = 0;
    }
  }

  // Raising: only on a complete picture.
  if (decision.level > currentLevel || decision.reason === 'restore_wait_dwell') {
    const blocking = missing.filter(({ entity }) => (lastPlausibleV.get(entity) ?? Infinity) >= cfg.restoreVoltage);
    if (blocking.length > 0) {
      return record({
        ...seen, status: 'restore_blocked', targetLevel: currentLevel,
        reason: `restore held: no valid cell voltage from ${blocking.map(describeMissing).join(', ')}`,
      });
    }
    if (observedA === null) {
      return record({
        ...seen, status: 'error', error: readError, targetLevel: currentLevel,
        reason: 'restore held: charge-current register not readable',
      });
    }
  }

  // Lowering: the register decides, whatever was commanded before.
  const write = decision.forced && !cfg.dryRun && observedA !== null
    ? observedA > decision.level
    : decision.changed || lastCommandLevel === null;

  if (!write) {
    if (decision.changed) {
      // The register is already at or below the reduced level: go on from there.
      lastCommandLevel = observedRung;
      lastChangeMs = nowMs;
    }
    return record({
      ...seen, status: contentionCount >= CONTENTION_THRESHOLD ? 'contention' : 'ok',
      reason: decision.reason, commandedLevel: lastCommandLevel, targetLevel: decision.level,
    });
  }

  // Dry-run: advance the virtual state so dwell/hysteresis still progress, but don't write.
  if (cfg.dryRun) {
    console.info(`[battery-charge-controller] dry-run: ${currentLevel}A → ${decision.level}A (${decision.reason}, maxV=${maxCellVoltage})`);
    lastCommandLevel = decision.level;
    lastChangeMs = nowMs;
    return record({
      ...seen, status: 'dry_run', reason: decision.reason,
      commandedLevel: decision.level, targetLevel: decision.level,
    });
  }

  // Live write.
  try {
    await callHaService({
      haUrl: settings.haUrl, haToken: settings.haToken,
      domain: 'number', service: 'set_value',
      target: { entity_id: currentEntity }, data: { value: decision.level },
    });
  } catch (err) {
    return record({ ...seen, status: 'error', reason: `charge-current write failed (${decision.reason})`, error: msg(err), targetLevel: decision.level });
  }
  if (observedA === null && (readError === null || lastCommandLevel === null)) {
    // Accepted by Home Assistant, but not necessarily by the register: not a command given.
    const reason = `register not readable: ${decision.level}A (${decision.reason}) sent, not confirmed → retry`;
    if (!unconfirmedWrite) console.warn(`[battery-charge-controller] ${reason}`);
    unconfirmedWrite = true;
    return record({ ...seen, status: 'error', reason, error: readError, targetLevel: decision.level, wrote: true });
  }
  lastCommandLevel = decision.level;
  lastChangeMs = nowMs;
  lastWriteAtMs = nowMs;
  console.info(`[battery-charge-controller] set charge current → ${decision.level}A (${decision.reason}, maxV=${maxCellVoltage})`);
  return record({
    ...seen, status: contentionCount >= CONTENTION_THRESHOLD ? 'contention' : 'ok',
    reason: decision.reason, commandedLevel: decision.level, targetLevel: decision.level, wrote: true,
  });
}

/**
 * Live → not-live edge (disabled, or switched to dry-run): put the register back on the
 * top rung once, so a reduced (or 0 A) limit is not left in place with nobody stepping it
 * back up. Only for a controller that was writing live (dry-run never touched the
 * register) and that knows the register's rung — commanded, or seeded from the register
 * while it owned it (a seed may be a limit an earlier OptiVolt process wrote before a
 * restart) — when that rung is below the top. A controller that never got a reading
 * (lastCommandLevel null) writes nothing blind, unless it sent a level it could not
 * confirm. Never throws.
 */
async function releaseChargeLimit(previousSettings: Settings | null, edge: 'disabled' | 'dry-run'): Promise<void> {
  const prevCfg = previousSettings?.batteryChargeControl;
  if (!previousSettings || !prevCfg?.enabled || prevCfg.dryRun) return;
  const levels = (prevCfg.currentLevels ?? []).filter(l => Number.isFinite(l));
  const entity = chargeCurrentEntity(previousSettings, prevCfg);
  if (levels.length === 0 || !entity) return;
  const topLevel = Math.max(...levels);
  // A tick still running on the old settings could otherwise write a reduced rung after us.
  if (inFlightTick) await inFlightTick;
  if (!unconfirmedWrite && (lastCommandLevel === null || lastCommandLevel >= topLevel)) return;

  const fromLevel = unconfirmedWrite ? 'unconfirmed ' : `${lastCommandLevel}A `;
  try {
    await callHaService({
      haUrl: previousSettings.haUrl, haToken: previousSettings.haToken,
      domain: 'number', service: 'set_value',
      target: { entity_id: entity }, data: { value: topLevel },
    });
  } catch (err) {
    console.warn(`[battery-charge-controller] ${edge}, but restoring the top rung (${topLevel}A) failed: ${msg(err)}`);
    return;
  }
  const nowMs = Date.now();
  lastCommandLevel = topLevel;
  unconfirmedWrite = false;
  lastWriteAtMs = nowMs;
  console.info(`[battery-charge-controller] ${edge}: charge current restored ${fromLevel}→ ${topLevel}A (top rung)`);
}

async function tickGuarded(): Promise<void> {
  if (ticking) return;
  ticking = true;
  const run = (async () => {
    try {
      await runBatteryChargeTick();
    } catch (err) {
      console.error('[battery-charge-controller] tick error:', msg(err));
    } finally {
      ticking = false;
    }
  })();
  inFlightTick = run;
  await run;
  // Ticks never overlap (the `ticking` guard), so this is still our run.
  inFlightTick = null;
}

/** Start the control loop. Stops any previous loop first. */
export function startBatteryChargeController(settings: Settings): void {
  stopBatteryChargeController();
  const previousSettings = activeSettings;
  activeSettings = settings;
  const cfg = settings.batteryChargeControl;
  // Leaving live actuation — disabled, or still enabled but now dry-run — must not leave
  // a reduced limit behind: from here on nothing writes the register to step it back up.
  if (wasEnabled && (!cfg?.enabled || cfg.dryRun)) {
    void releaseChargeLimit(previousSettings, cfg?.enabled ? 'dry-run' : 'disabled');
  }
  if (!cfg?.enabled) {
    wasEnabled = false;
    return;
  }
  // Reset ownership/seed state only on a genuine disabled→enabled transition, not on
  // every settings save while already enabled (which would re-open the seed window).
  // Tracked via `wasEnabled` because the settings route stops the loop before calling
  // start, so `intervalHandle` is always null here and can't signal "was running".
  if (!wasEnabled) resetBatteryChargeState();
  wasEnabled = true;
  const sec = Math.max(5, cfg.controlIntervalSeconds || 30);
  console.log(`[battery-charge-controller] started (every ${sec}s, dryRun=${cfg.dryRun})`);
  intervalHandle = setInterval(() => { void tickGuarded(); }, sec * 1000);
  void tickGuarded();
}

export function stopBatteryChargeController(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log('[battery-charge-controller] stopped');
  }
}

export function isBatteryChargeControllerRunning(): boolean {
  return intervalHandle !== null;
}
