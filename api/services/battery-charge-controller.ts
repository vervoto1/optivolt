import type { Settings, BatteryChargeControlConfig } from '../types.ts';
import { fetchHaEntityState, callHaService } from './ha-client.ts';
import {
  clearChargeRelease,
  loadChargeRelease,
  saveChargeRelease,
  type ChargeReleaseRecord,
} from './battery-charge-release-store.ts';
import {
  checkRaise,
  decideBatteryChargeLevel,
  isSameA,
  nearestLevel,
  repeatAfterMs,
  stillOwn,
  type BatteryChargeDecision,
  type OpenRaise,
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
 *  - a raise that did not arrive is sent again, under the same rules and with a growing
 *    wait. A register that did follow and is lowered later belongs to somebody else.
 *  - the register reads up to a minute late (see COMMAND_SETTLE_MS), so an old value in it
 *    proves nothing: what was sent can still come. ownReadings keeps track of that.
 *  - switched off or to dry run while it holds the current down, it gives the current back:
 *    see ChargeRelease. A limiter that was not live in this process, and finds no record of
 *    an earlier one, never writes.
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

/** The current is still limited by a limiter that no longer runs live, and why. */
export interface ChargeReleaseView {
  /** What the register reads (A); null when it cannot be read. */
  registerA: number | null;
  topLevel: number | null;
  reason: string;
  since: string;
}

export interface ChargeControlStatusView extends ChargeControlRecord {
  enabled: boolean;
  intervalSeconds: number | null;
  lastWriteAt: string | null;
  release: ChargeReleaseView | null;
}

const CONTENTION_THRESHOLD = 3;

// Physically plausible LiFePO4 cell-voltage band (V). A read outside this range is
// a sensor fault (e.g. a glitched `0` would otherwise push the controller to RESTORE
// charge current). Such a pack counts as missing on this tick.
const MIN_PLAUSIBLE_CELL_V = 1.5;
const MAX_PLAUSIBLE_CELL_V = 4.5;

/** A pending release looks at the register and the packs this often, or at the control interval if that is shorter. */
const RELEASE_CHECK_MS = 30_000;
/**
 * The Victron integration holds a new value back for up to a minute when it passed one on in the
 * 10 s before (its own refresh every three minutes counts too). `last_changed` is when it showed it.
 */
const SHOWN_LATE_MS = 60_000;
/** After this long a command has been shown or is lost: well beyond that minute. */
const COMMAND_SETTLE_MS = 10 * SHOWN_LATE_MS;
/** The record of a pending release is saved again this often: it shows that a process is still working on it. */
const RECORD_REFRESH_MS = 3_600_000;
const NOT_CHECKED_YET = 'not checked yet';

/**
 * The register of a limiter that no longer writes live (off, or dry run), until it is back
 * on the top level. It runs without the control loop, survives settings saves and, through
 * its record, restarts. It writes nothing but the top level, and only while the register
 * reads a value that the limiter left and every pack is below restoreVoltage. It ends when
 * the register is at the top level, when somebody else set another value, or when the
 * limiter goes live again.
 */
interface ChargeRelease extends ChargeReleaseRecord {
  /** The last tick of the live loop, which may still be writing. */
  lastTick: Promise<void> | null;
  sent: number;
  /** `last_changed` of the reading our last write went over; null when nothing can be concluded from it. */
  wroteOverChange: string | undefined | null;
  /** The register left that reading and came back to it: somebody else set it. */
  isSetBack: boolean;
  nextSendAtMs: number;
  nextCheckAtMs: number;
  registerA: number | null;
  reason: string;
}

let release: ChargeRelease | null = null;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
// Changes with every stop: a check that was waiting for Home Assistant then ends without a write.
let releaseRun = 0;
// The last change of the record on disk.
let recordWritten: Promise<void> = Promise.resolve();
// Only the first start of a process looks for the record of an earlier one.
let firstStart = true;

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
// Our last command, while it is a raise the register was not seen to follow.
let openRaise: OpenRaise | null = null;
// What the register can show because of us: its last reading, then every level the live loop
// sent since (see stillOwn). Decides what a release may raise, and what it still has to wait for.
let ownReadings: number[] = [];
// When a level was last sent, arrived or not.
let lastSentAtMs: number | null = null;
// Right after a live start: an earlier process may have sent any level that does not show yet.
let earlierLevelMayShow = false;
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

interface PackReadings {
  /** The highest plausible cell voltage over all packs; null without any. */
  maxCellVoltage: number | null;
  packs: { source: VoltageSource; volts: number }[];
  /** Packs without a plausible reading. */
  missing: VoltageSource[];
}

/**
 * Read every pack. Per-pack tolerant: a dead sensor or an impossible reading (0 V, 9 V)
 * must not blind the controller to the other packs.
 */
async function readPacks(settings: Settings, sources: VoltageSource[]): Promise<PackReadings> {
  const readings: PackReadings = { maxCellVoltage: null, packs: [], missing: [] };
  const states = await Promise.allSettled(
    sources.map(({ entity }) => fetchHaEntityState({ haUrl: settings.haUrl, haToken: settings.haToken, entityId: entity })),
  );
  for (const [i, s] of states.entries()) {
    const v = s.status === 'fulfilled' ? parseNum(s.value.state) : null;
    if (v === null || v < MIN_PLAUSIBLE_CELL_V || v > MAX_PLAUSIBLE_CELL_V) {
      readings.missing.push(sources[i]);
      continue;
    }
    lastPlausibleV.set(sources[i].entity, v);
    readings.packs.push({ source: sources[i], volts: v });
    if (readings.maxCellVoltage === null || v > readings.maxCellVoltage) readings.maxCellVoltage = v;
  }
  return readings;
}

/** The missing packs that block a raise: last seen at or above restoreVoltage, or never. */
function blockingPacks(missing: VoltageSource[], restoreVoltage: number): VoltageSource[] {
  return missing.filter(({ entity }) => (lastPlausibleV.get(entity) ?? Infinity) >= restoreVoltage);
}

interface RegisterReading {
  /** Null = not readable: a failed request, or an unavailable entity. */
  level: number | null;
  changedAt: string | undefined;
  error: string | null;
}

/** Read the charge-current register. Never rejects. */
async function readRegister(settings: Settings, entityId: string): Promise<RegisterReading> {
  try {
    const s = await fetchHaEntityState({ haUrl: settings.haUrl, haToken: settings.haToken, entityId });
    return { level: parseNum(s.state), changedAt: s.last_changed, error: null };
  } catch (err) {
    return { level: null, changedAt: undefined, error: msg(err) };
  }
}

function writeRegister(settings: Settings, entityId: string, level: number): Promise<void> {
  return callHaService({
    haUrl: settings.haUrl, haToken: settings.haToken,
    domain: 'number', service: 'set_value',
    target: { entity_id: entityId }, data: { value: level },
  });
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
    release: release && {
      registerA: release.registerA,
      topLevel: topLevel(cfg),
      reason: release.reason,
      since: new Date(release.sinceMs).toISOString(),
    },
  };
}

/** Forget what the control loop knows, for a clean start from the register. */
function resetLoopState(): void {
  lastCommandLevel = null;
  lastChangeMs = 0;
  contentionCount = 0;
  lastWriteAtMs = null;
  unconfirmedWrite = false;
  openRaise = null;
  ownReadings = [];
  lastPlausibleV.clear();
  lastRecord = NEVER_RUN;
}

/** Reset all in-memory state, as in a new process (tests). The record on disk stays. */
export function resetBatteryChargeState(): void {
  stopBatteryChargeController();
  resetLoopState();
  release = null;
  lastSentAtMs = null;
  earlierLevelMayShow = false;
  activeSettings = null;
  wasEnabled = false;
  firstStart = true;
}

/**
 * One look right after a raise, for what can be over before the next tick: an entity that is
 * unavailable, whose calls Home Assistant ignores, or a register that followed at once. Not
 * awaited by the tick: a slow answer must not hold up the loop. Never rejects.
 */
async function lookAfterRaise(raise: OpenRaise, settings: Settings, entityId: string): Promise<void> {
  const { level, error } = await readRegister(settings, entityId);
  if (level === null) {
    raise.lost ||= error === null;
  } else if (level !== raise.registerA && openRaise === raise) {
    openRaise = null;
    noteReading(level);
  }
}

/** Nothing that was sent can still be on its way to the register. */
function isSettled(): boolean {
  return lastSentAtMs === null || Date.now() - lastSentAtMs >= COMMAND_SETTLE_MS;
}

function noteSent(): void {
  lastSentAtMs = Date.now();
  earlierLevelMayShow = false;
}

function noteReading(registerA: number): void {
  // Live after a dry run: the loop goes on from the register if that is where it stands itself.
  if (ownReadings.length === 0 && lastCommandLevel !== null && isSameA(registerA, lastCommandLevel)) ownReadings = [registerA];
  ownReadings = stillOwn(ownReadings, registerA, isSettled());
}

/**
 * The first reading of a live loop. Returns the rung to go on from: the one of that reading, or a
 * lower one that this process sent before and that may not be shown yet.
 */
function seedFrom(registerA: number, levels: number[]): number {
  ownReadings = [registerA, ...stillOwn(ownReadings, registerA, isSettled()).slice(1)];
  return Math.min(...ownReadings.map(a => rungOf(levels, a)));
}

/** The rung a reading stands for. A negative register is Victron's "no limit". */
function rungOf(levels: number[], registerA: number): number {
  return nearestLevel(levels, registerA < 0 ? Infinity : registerA);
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

  const { maxCellVoltage, missing } = await readPacks(settings, sources);
  const missingPacks = missing.map(({ name }) => name);
  if (maxCellVoltage === null) {
    return record({ status: 'no_voltage', reason: 'no valid cell voltage → hold', missingPacks, timestampMs: nowMs });
  }

  const { level: observedLevel, changedAt, error: readError } = await readRegister(settings, currentEntity);
  // A negative register is Victron's "no limit".
  const observedA = observedLevel !== null && observedLevel < 0 ? Infinity : observedLevel;
  const observedRung = observedLevel === null ? null : rungOf(cfg.currentLevels, observedLevel);
  const seen = { maxCellVoltage, observedLevel, missingPacks, timestampMs: nowMs };

  // Clean startup: seed the command level from the observed register. Normally we
  // write nothing on the first tick — BUT never let the seed tick ignore an active
  // over-voltage. If the pack is already above the reduce threshold, fall through to
  // the decision path so the emergency/reduce write happens now, not a full interval
  // later (matters after every boot, settings save, or re-enable).
  if (lastCommandLevel === null) {
    if (observedLevel !== null && observedRung !== null) {
      lastCommandLevel = cfg.dryRun ? observedRung : seedFrom(observedLevel, cfg.currentLevels);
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
  } else if (!cfg.dryRun && observedLevel !== null && observedRung !== null) {
    const isEarlierLevel = earlierLevelMayShow && cfg.currentLevels.includes(observedLevel);
    // Only now: what this first look after the settle time finds can have come before its end.
    if (isSettled()) earlierLevelMayShow = false;
    if (isEarlierLevel && !ownReadings.some(a => isSameA(a, observedLevel))) ownReadings = [observedLevel];
    noteReading(observedLevel);
    if ((unconfirmedWrite || isEarlierLevel) && observedRung < lastCommandLevel) {
      // A level that was not counted with did arrive: go on from there, or nothing would raise it again.
      lastCommandLevel = observedRung;
      lastChangeMs = nowMs;
    }
  }
  if (observedRung !== null) unconfirmedWrite = false;
  if (openRaise) openRaise = checkRaise(openRaise, observedLevel, changedAt);

  // A raise that the register does not follow: decide again from the rung it started from, after
  // a growing wait.
  const unfollowedRaise = openRaise && !cfg.dryRun && maxCellVoltage < cfg.restoreVoltage ? openRaise : null;
  const dwellMs = Math.max(cfg.stabilizationSeconds * 1000, unfollowedRaise ? repeatAfterMs(unfollowedRaise.sent) : 0);
  const dwellElapsed = (nowMs - lastChangeMs) >= dwellMs;
  // Not seeded here means emergency with an unreadable register: assume no limit.
  const currentLevel = unfollowedRaise?.fromLevel ?? lastCommandLevel ?? nearestLevel(cfg.currentLevels, Infinity);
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
    const blocking = blockingPacks(missing, cfg.restoreVoltage);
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

  // Live write. A call that fails (a timeout) may still have arrived.
  if (ownReadings.length === 0) ownReadings = [observedLevel ?? currentLevel];
  if (ownReadings.at(-1) !== decision.level) ownReadings.push(decision.level);
  if (unfollowedRaise) {
    unfollowedRaise.sent += 1;
    lastChangeMs = nowMs;
  }
  try {
    await writeRegister(settings, currentEntity, decision.level);
  } catch (err) {
    return record({ ...seen, status: 'error', reason: `charge-current write failed (${decision.reason})`, error: msg(err), targetLevel: decision.level });
  } finally {
    noteSent();
  }
  if (observedA === null && (readError === null || lastCommandLevel === null)) {
    // Accepted by Home Assistant, but not necessarily by the register: not a command given.
    const reason = `register not readable: ${decision.level}A (${decision.reason}) sent, not confirmed → retry`;
    if (!unconfirmedWrite) console.warn(`[battery-charge-controller] ${reason}`);
    unconfirmedWrite = true;
    return record({ ...seen, status: 'error', reason, error: readError, targetLevel: decision.level, wrote: true });
  }
  openRaise = null;
  if (observedLevel !== null && observedA !== null && observedA < decision.level) {
    const raise: OpenRaise = {
      fromLevel: currentLevel, registerA: observedLevel, changedAt, sent: unfollowedRaise?.sent ?? 1, stood: false, lost: false,
    };
    openRaise = raise;
    void lookAfterRaise(raise, settings, currentEntity);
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

/** The level a release gives back: the top of the ladder in the settings. */
function topLevel(cfg: BatteryChargeControlConfig | undefined): number | null {
  return cfg?.currentLevels?.length ? Math.max(...cfg.currentLevels) : null;
}

function isLive(cfg: BatteryChargeControlConfig | undefined): boolean {
  return cfg !== undefined && cfg.enabled && !cfg.dryRun;
}

/**
 * What a release has to look for (see ownReadings); empty when none of it is below the top rung.
 * A loop that never got to read the register, or not long enough, stands for an earlier process as
 * well, which may have left any rung.
 */
function readingsLeft(levels: number[]): number[] {
  const topA = Math.max(...levels);
  const own = lastCommandLevel === null || earlierLevelMayShow ? [...ownReadings, ...levels] : ownReadings;
  // A reading on the top rung, such as an owner's 300 A, is not a limit of ours.
  const left = own.map(a => (rungOf(levels, a) < topA ? a : topA));
  return left.some(a => a < topA) ? left : [];
}

/** Live → off or dry run: from here on nothing else raises the register again. */
function openRelease(previousSettings: Settings, previousCfg: BatteryChargeControlConfig): void {
  const levels = previousCfg.currentLevels ?? [];
  const register = chargeCurrentEntity(previousSettings, previousCfg);
  // Without a sensor the loop never ran, unless the sensors were removed while it held the current down.
  const hasRun = ownReadings.length > 0 || voltageSources(previousSettings, previousCfg).length > 0;
  if (levels.length === 0 || !register || !hasRun) return;

  const nowMs = Date.now();
  const opened = newRelease({ register, leftA: readingsLeft(levels), sinceMs: nowMs, savedAtMs: 0 });
  // A tick still running on the old settings can write one more rung.
  opened.lastTick = inFlightTick && inFlightTick.then(() => {
    opened.leftA = readingsLeft(levels);
    opened.savedAtMs = 0;
  });
  if (opened.leftA.length === 0 && !opened.lastTick) return;
  release = opened;
  saveRecordIfDue(opened);
}

function newRelease(saved: ChargeReleaseRecord): ChargeRelease {
  return {
    ...saved, lastTick: null, sent: 0, wroteOverChange: null, isSetBack: false,
    nextSendAtMs: 0, nextCheckAtMs: 0, registerA: null, reason: NOT_CHECKED_YET,
  };
}

/** Go on with a release that an earlier process did not finish. */
function resumeRelease(): void {
  const saved = loadChargeRelease(Date.now());
  if (!saved) {
    recordWritten = clearChargeRelease();
    return;
  }
  // The last command was given before the switch-off, and may still be under way.
  lastSentAtMs = Math.min(saved.sinceMs, Date.now());
  release = newRelease({ ...saved, savedAtMs: 0 });
  console.info(`[battery-charge-controller] the current was still limited at the last stop; giving ${saved.register} back`);
}

function saveRecordIfDue(r: ChargeRelease): void {
  if (r.leftA.length === 0 || Date.now() - r.savedAtMs < RECORD_REFRESH_MS) return;
  r.savedAtMs = Date.now();
  recordWritten = saveChargeRelease(r);
}

function closeRelease(why: string): void {
  release = null;
  recordWritten = clearChargeRelease();
  console.info(`[battery-charge-controller] nothing to give back any more: ${why}`);
}

/** Plan the next check of the pending release, if there is one. */
function scheduleRelease(): void {
  const r = release;
  if (!r) return;
  const run = releaseRun;
  const isStopped = () => releaseRun !== run;
  releaseTimer = setTimeout(async () => {
    try {
      await checkRelease(r, isStopped);
    } catch (err) {
      console.error('[battery-charge-controller] release error:', msg(err));
      r.nextCheckAtMs = Date.now() + RELEASE_CHECK_MS;
    }
    if (!isStopped()) scheduleRelease();
  }, Math.max(0, r.nextCheckAtMs - Date.now()));
}

/**
 * One look at the register and the packs; writes the top level when that is safe and due.
 * Closes the release, or says in `reason` what it waits for and when to look again.
 */
async function checkRelease(r: ChargeRelease, isStopped: () => boolean): Promise<void> {
  if (r.lastTick) await r.lastTick;
  if (isStopped()) return;
  if (r.leftA.length === 0) return closeRelease('the current was not limited');
  saveRecordIfDue(r);

  const settings = activeSettings!;
  const cfg = settings.batteryChargeControl;
  const waitFor = (reason: string, afterMs = Math.min(RELEASE_CHECK_MS, tickSeconds(cfg) * 1000)) => {
    if (r.reason === NOT_CHECKED_YET) console.info(`[battery-charge-controller] the current is still limited: ${reason}`);
    r.reason = reason;
    r.nextCheckAtMs = Date.now() + afterMs;
  };

  const topA = topLevel(cfg);
  if (!cfg || topA === null) return waitFor('no current levels are configured');

  // The packs on every check, also while the register is away: a pack that goes high and
  // then missing in that time still has to hold the current down.
  const packs = await readPacks(settings, voltageSources(settings, cfg));
  const { level, changedAt, error } = await readRegister(settings, r.register);
  if (isStopped()) return;
  r.registerA = level;
  if (level === null) {
    // After an outage last_changed says nothing about our write any more: giving back comes first.
    r.wroteOverChange = null;
    return waitFor(error === null
      ? 'the charge-current register is unavailable'
      : `the charge-current register cannot be read (${error})`);
  }
  // A negative register is Victron's "no limit".
  const registerA = level < 0 ? topA : level;
  const leftA = stillOwn(r.leftA, registerA, isSettled());
  if (registerA >= topA || !leftA.some(a => isSameA(a, registerA))) {
    if (!isSettled() && leftA.slice(1).some(a => a < topA)) {
      return waitFor('the last command may still be on its way to the register');
    }
    // A dry run goes on from the register as it is now.
    if (registerA >= topA) lastCommandLevel = topA;
    return closeRelease(`the register reads ${level}A${registerA >= topA ? '' : ', set by somebody else'}`);
  }
  if (leftA.length < r.leftA.length) {
    // One of our own levels arrived. A restart has to know as well that the ones before it are gone.
    Object.assign(r, { leftA, wroteOverChange: r.wroteOverChange === null ? null : changedAt, savedAtMs: 0 });
    saveRecordIfDue(r);
  } else if (r.wroteOverChange !== null && changedAt !== r.wroteOverChange && !isSettled()) {
    r.isSetBack = true;
  }
  if (r.isSetBack) return waitFor(`${level}A again after ${topA}A was sent, so somebody else set it`);

  const held = releaseHeldBy(packs, cfg.restoreVoltage);
  if (held !== null) return waitFor(held);
  if (Date.now() < r.nextSendAtMs) return waitFor(`${topA}A sent ${r.sent} times, the register does not follow`);

  // Counted before the call, so a save during it cannot send the same again.
  r.sent += 1;
  r.nextSendAtMs = Date.now() + repeatAfterMs(r.sent);
  r.wroteOverChange = changedAt;
  if (r.leftA.at(-1) !== topA) r.leftA = [...r.leftA, topA];
  noteSent();
  waitFor(`${topA}A sent, waiting for the register to follow`, repeatAfterMs(1));
  try {
    await writeRegister(settings, r.register, topA);
    lastWriteAtMs = Date.now();
    console.info(`[battery-charge-controller] ${cfg.enabled ? 'dry-run' : 'disabled'}: charge current restored ${level}A → ${topA}A (top rung), not confirmed yet`);
    // Home Assistant ignores a call to an entity that is unavailable, even for a moment.
    if ((await readRegister(settings, r.register)).level === null) r.wroteOverChange = null;
  } catch (err) {
    r.reason = `${topA}A could not be sent (${msg(err)})`;
    console.warn(`[battery-charge-controller] restoring the top rung (${topA}A) failed: ${msg(err)}; will retry`);
  }
}

/** Which pack keeps the current from coming back; null when none does. The rule of any raise. */
function releaseHeldBy({ maxCellVoltage, packs, missing }: PackReadings, restoreVoltage: number): string | null {
  if (packs.length + missing.length === 0) return 'no cell voltage sensor is configured';
  const high = packs.filter(({ volts }) => volts >= restoreVoltage);
  if (high.length > 0) {
    return `${high.map(({ source, volts }) => `${source.name} at ${volts.toFixed(3)} V`).join(', ')}, has to drop below ${restoreVoltage} V`;
  }
  const blocking = maxCellVoltage === null ? missing : blockingPacks(missing, restoreVoltage);
  return blocking.length > 0 ? `no valid cell voltage from ${blocking.map(describeMissing).join(', ')}` : null;
}

function tickSeconds(cfg: BatteryChargeControlConfig | undefined): number {
  return Math.max(5, cfg?.controlIntervalSeconds || 30);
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

/**
 * Start the control loop, or the release of a limit when the loop no longer writes live.
 * Stops any previous one first. Resolves once the record of that release is on disk, so a
 * caller that waits can be sure that it survives a restart. Never rejects.
 */
export function startBatteryChargeController(settings: Settings): Promise<void> {
  stopBatteryChargeController();
  const previousSettings = activeSettings;
  const previousCfg = previousSettings?.batteryChargeControl;
  const wasLive = wasEnabled && isLive(previousCfg);
  const isFirstStart = firstStart;
  firstStart = false;
  activeSettings = settings;
  const cfg = settings.batteryChargeControl;

  let takenOver: ChargeRelease | null = null;
  if (isLive(cfg)) {
    if (release || isFirstStart) recordWritten = clearChargeRelease();
    if (isFirstStart) {
      // For as long as a level that an earlier process sent just now can take to show.
      lastSentAtMs = Date.now() - COMMAND_SETTLE_MS + SHOWN_LATE_MS;
      earlierLevelMayShow = true;
    } else if (!wasLive && isSettled()) {
      earlierLevelMayShow = false;
    }
    // The loop raises the register itself, step by step. A release that only waits for what an
    // earlier process may have sent has nothing to hand over.
    takenOver = earlierLevelMayShow ? null : release;
    release = null;
  } else if (isFirstStart) {
    resumeRelease();
  } else if (wasLive) {
    openRelease(previousSettings!, previousCfg!);
  }
  if (!wasLive) openRaise = null;
  scheduleRelease();

  if (!cfg?.enabled) {
    wasEnabled = false;
    return recordWritten;
  }
  // Until the loop has read the register itself, these values are still ours to give back.
  const own = earlierLevelMayShow ? ownReadings : takenOver?.leftA ?? [];
  // Reset ownership/seed state only on a genuine disabled→enabled transition (or when the
  // loop takes over from a release), not on every settings save while already enabled
  // (which would re-open the seed window). Tracked via `wasEnabled` because the settings
  // route stops the loop before calling start, so `intervalHandle` is always null here and
  // can't signal "was running".
  if (!wasEnabled || takenOver) resetLoopState();
  if (isLive(cfg) && !wasLive) ownReadings = [...own];
  wasEnabled = true;
  const sec = tickSeconds(cfg);
  console.log(`[battery-charge-controller] started (every ${sec}s, dryRun=${cfg.dryRun})`);
  intervalHandle = setInterval(() => { void tickGuarded(); }, sec * 1000);
  void tickGuarded();
  return recordWritten;
}

/**
 * Stop the control loop and pause a pending release: after this nothing is written. A
 * settings save starts again at once; at shutdown the next start goes on from the record.
 */
export function stopBatteryChargeController(): void {
  releaseRun += 1;
  clearTimeout(releaseTimer);
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log('[battery-charge-controller] stopped');
  }
}

export function isBatteryChargeControllerRunning(): boolean {
  return intervalHandle !== null;
}
