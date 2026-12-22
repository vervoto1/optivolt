import type { Settings, ShoreOptimizerConfig } from '../types.ts';
import {
  decideShoreCurrent,
  isBelowLimit,
  normalizeMppOperationMode,
  normalizeShoreLimits,
  type MppOperationModeState,
  type ShoreOptimizerSlotMode,
  type ShoreReleaseReason,
} from '../../lib/shore-optimizer.ts';
import { getCurrentSlotMode } from './planner-service.ts';
import { getPvCurtailmentStatus } from './pv-curtailment.ts';
import {
  getVictronSerial,
  readVictronSetting,
  requestVictronSetting,
  subscribeVictronJson,
  writeVictronSetting,
} from './mqtt-service.ts';

/**
 * Real-time control of the grid input limit during a sunny grid-charge slot: it is
 * stepped down while the solar charger is throttled, so the grid makes room for PV.
 *
 * One write limits every inverter in the system, so the limit is always given back:
 *  - by the loop, as soon as there is no PV to make room for (see decideShoreCurrent);
 *    at boot no plan exists yet, so the first ticks also release a limit that a crashed
 *    or killed process left low;
 *  - when the optimizer stops writing live (switched off, dry run, another register),
 *    by a release that is retried until the GX reports the limit back;
 *  - at shutdown, once and bounded in time; the next start covers a failure.
 * An optimizer that was never live in this process writes nothing.
 */

interface Reading<T> {
  value: T | null;
  raw: unknown;
  updatedAtMs: number | null;
}

export interface ShoreOptimizerWriteRecord {
  ts: string;
  oldA: number;
  newA: number;
  mpptState: string;
  batteryPowerW: number | null;
  slotMode: ShoreOptimizerSlotMode;
  dryRun: boolean;
  /** Why the whole limit was given back; null for a single step. */
  release: ShoreReleaseReason | 'stopped' | null;
}

export interface ShoreOptimizerStatus {
  enabled: boolean;
  dryRun: boolean;
  lastTickAt: string | null;
  lastWriteAt: string | null;
  currentShoreA: number | null;
  mpptState: string | null;
  mpptStateDisplay: string | null;
  mpptStateRaw: unknown;
  batteryPowerW: number | null;
  slotMode: ShoreOptimizerSlotMode;
  /** The optimizer stopped and its last limit is not confirmed to be given back yet. */
  releasing: boolean;
  stale: {
    currentShoreA: boolean;
    mpptState: boolean;
    batteryPowerW: boolean;
  };
  recentWrites: ShoreOptimizerWriteRecord[];
}

const STALE_AFTER_MS = 30_000;
const REFRESH_AFTER_MS = 15_000;
const RECENT_WRITE_LIMIT = 50;
const GATE_BLOCK_LOG_INTERVAL_MS = 60_000;
/** Dead band: no step up this long after a step down. */
const HOLD_UP_AFTER_STEP_DOWN_MS = 60_000;
const SUBSCRIBE_RETRY_MS = 30_000;
const RELEASE_READ_TIMEOUT_MS = 2000;
/** Next try of a release while the GX does not answer. */
const RELEASE_RETRY_MS = 30_000;
/** A release that was sent is checked, and if need be repeated, after 5 s, 10 s, 20 s ... 1 h. */
const releaseRepeatMs = (sent: number): number => Math.min(5000 * 2 ** (sent - 1), 3_600_000);

/** A stopped optimizer's register that is still being given back. */
interface PendingRelease {
  cfg: ShoreOptimizerConfig;
  timer?: ReturnType<typeof setTimeout>;
}

type ReleaseOutcome = 'at_max' | 'sent' | 'no_reading' | 'cancelled';

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let unsubscribeFns: (() => Promise<void>)[] = [];
let startToken = 0;
let subscribing = false;
let lastSubscribeAtMs = 0;
// Subscriptions are set up one after the other: the clean-up of an outdated one would
// otherwise unsubscribe the topics its successor just subscribed.
let subscribeQueue: Promise<void> = Promise.resolve();
// The tick in progress, so ticks never overlap and a release can wait for its write.
let inFlightTick: Promise<void> | null = null;

let activeConfig: ShoreOptimizerConfig | null = null;
// The config that writes live, i.e. whose register may be low because of us. Kept across
// stopShoreOptimizer(): a settings save stops and starts, and only the start knows whether
// the optimizer stays on.
let liveConfig: ShoreOptimizerConfig | null = null;
const pendingReleases = new Map<string, PendingRelease>();
// When the last step down was made; also kept across a settings save.
let lastStepDownAtMs: number | null = null;
// Releases sent by the loop that the register has not been seen to follow yet.
let loopReleases = 0;
let lastLoopReleaseAtMs = 0;
// Set once the topics are subscribed.
let activeSerial: string | null = null;

let currentShoreA: Reading<number> = emptyReading();
let batteryPowerW: Reading<number> = emptyReading();
let mppOperationMode: Reading<unknown> = emptyReading();

let lastTickAtMs: number | null = null;
let lastWriteAtMs: number | null = null;
let latestSlotMode: ShoreOptimizerSlotMode = 'unknown';
let lastGateBlockSignature: string | null = null;
let lastGateBlockLogAtMs: number | null = null;
const recentWrites: ShoreOptimizerWriteRecord[] = [];

interface OptimizerRelativePaths {
  currentLimit: string;
  batteryPower: string;
  mppOperationMode: string;
}

export function startShoreOptimizer(settings: Settings): void {
  stopShoreOptimizer();

  const cfg = settings.shoreOptimizer ?? null;
  const previousLive = liveConfig;
  const previousReading = currentShoreA;
  activeConfig = cfg;
  liveConfig = cfg?.enabled && !cfg.dryRun ? cfg : null;
  activeSerial = null;
  resetReadings();

  if (previousLive && (!liveConfig || registerKey(liveConfig) !== registerKey(previousLive))) {
    // Nothing raises that register any more from here on.
    lastStepDownAtMs = null;
    startRelease(previousLive, previousReading);
  }

  if (!cfg?.enabled) return;
  if (liveConfig) cancelRelease(registerKey(liveConfig));

  const tickMs = Math.max(1000, cfg.tickMs);
  subscribe(cfg);
  intervalHandle = setInterval(() => runTick(cfg), tickMs);
  runTick(cfg);
  console.log(`[shore-optimizer] started (tick=${tickMs}ms, dryRun=${cfg.dryRun})`);
}

/**
 * Stop the loop. Writes nothing: a settings save stops and starts, and a limit that went
 * up and down again on every save would switch the whole house. startShoreOptimizer()
 * gives the limit back when the optimizer does not stay on, releaseShoreLimitOnShutdown()
 * when the process ends.
 */
export function stopShoreOptimizer(): void {
  startToken += 1;
  subscribing = false;

  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log('[shore-optimizer] stopped');
  }

  const unsubs = unsubscribeFns;
  unsubscribeFns = [];
  unsubscribeAll(unsubs);
}

/**
 * Process shutdown (after stopShoreOptimizer): give back every limit this optimizer may
 * have left low. Resolves within `timeoutMs` and never rejects. A release that did not
 * make it is repeated by the first ticks of the next start.
 */
export async function releaseShoreLimitOnShutdown({ timeoutMs }: { timeoutMs: number }): Promise<void> {
  const releases = [...pendingReleases.values()].map(({ cfg }) => giveBack(cfg, null));
  for (const key of pendingReleases.keys()) cancelRelease(key);
  if (liveConfig) releases.push(giveBack(liveConfig, currentShoreA));
  liveConfig = null;
  if (releases.length === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const outcome = await Promise.race([Promise.allSettled(releases), timedOut]);
  clearTimeout(timer);
  if (outcome === 'timeout' || outcome.some(r => r.status === 'rejected')) {
    console.warn('[shore-optimizer] could not give the grid limit back at shutdown; the next start does it');
  }
}

/** Identifies one CurrentLimit register. */
function registerKey(cfg: ShoreOptimizerConfig): string {
  return `${cfg.portalId}/${relativePaths(cfg).currentLimit}`;
}

function startRelease(cfg: ShoreOptimizerConfig, reading: Reading<number>): void {
  const key = registerKey(cfg);
  const release: PendingRelease = { cfg };
  pendingReleases.set(key, release);
  const isWanted = () => pendingReleases.get(key) === release;
  let sent = 0;

  const attempt = async (known: Reading<number> | null): Promise<void> => {
    let outcome: ReleaseOutcome = 'no_reading';
    try {
      outcome = await giveBack(cfg, known, isWanted);
    } catch (err) {
      console.warn('[shore-optimizer] could not give the grid limit back yet; will retry:', (err as Error).message);
    }
    if (!isWanted()) return;
    if (outcome === 'at_max') {
      pendingReleases.delete(key);
      return;
    }
    if (outcome === 'sent') sent += 1;
    release.timer = setTimeout(
      () => { void attempt(null); },
      outcome === 'sent' ? releaseRepeatMs(sent) : RELEASE_RETRY_MS,
    );
  };
  void attempt(reading);
}

function cancelRelease(key: string): void {
  clearTimeout(pendingReleases.get(key)?.timer);
  pendingReleases.delete(key);
}

/**
 * Put one register back on its maximum, unless it is there already ('at_max'). Uses the
 * reading in `known` when that is fresh, else asks the GX; rejects when it does not answer.
 */
async function giveBack(
  cfg: ShoreOptimizerConfig,
  known: Reading<number> | null,
  isWanted: () => boolean = () => true,
): Promise<ReleaseOutcome> {
  // A step that is still being written must not land after the release.
  if (inFlightTick) await inFlightTick;

  const serial = await resolveSerial(cfg);
  const path = relativePaths(cfg).currentLimit;
  const oldA = known !== null && !isStale(known, Date.now())
    ? known.value
    : numericValue(payloadValue(await readVictronSetting(path, { serial, timeoutMs: RELEASE_READ_TIMEOUT_MS })));
  if (!isWanted()) return 'cancelled';
  if (oldA === null) return 'no_reading';

  const { maxShoreA } = normalizeShoreLimits(cfg);
  if (!isBelowLimit(oldA, maxShoreA)) return 'at_max';

  await writeVictronSetting(path, maxShoreA, { serial });
  const nowMs = Date.now();
  lastWriteAtMs = nowMs;
  const record: ShoreOptimizerWriteRecord = {
    ts: new Date(nowMs).toISOString(),
    oldA,
    newA: maxShoreA,
    mpptState: normalizeMppOperationMode(mppOperationMode.value).id,
    batteryPowerW: batteryPowerW.value,
    slotMode: latestSlotMode,
    dryRun: false,
    release: 'stopped',
  };
  pushWriteRecord(record);
  console.info('[shore-optimizer] stopped: grid limit given back', record);
  return 'sent';
}

/** Forget every register this process ever wrote (tests only; a save must keep that). */
export function resetShoreOptimizerState(): void {
  stopShoreOptimizer();
  for (const key of pendingReleases.keys()) cancelRelease(key);
  activeConfig = null;
  liveConfig = null;
  lastStepDownAtMs = null;
  loopReleases = 0;
}

export function getShoreOptimizerStatus(configFallback?: ShoreOptimizerConfig): ShoreOptimizerStatus {
  const cfg = activeConfig ?? configFallback;
  const nowMs = Date.now();
  const mppt = normalizeMppOperationMode(mppOperationMode.value);
  const slotMode = getCurrentSlotMode(nowMs);

  latestSlotMode = slotMode;

  return {
    enabled: cfg?.enabled ?? false,
    dryRun: cfg?.dryRun ?? true,
    lastTickAt: isoOrNull(lastTickAtMs),
    lastWriteAt: isoOrNull(lastWriteAtMs),
    currentShoreA: currentShoreA.value,
    mpptState: mppt.id === 'unknown' ? null : mppt.id,
    mpptStateDisplay: mppt.id === 'unknown' ? null : mppt.display,
    mpptStateRaw: mppOperationMode.raw,
    batteryPowerW: batteryPowerW.value,
    slotMode,
    releasing: pendingReleases.size > 0,
    stale: {
      currentShoreA: isStale(currentShoreA, nowMs),
      mpptState: isStale(mppOperationMode, nowMs),
      batteryPowerW: isStale(batteryPowerW, nowMs),
    },
    recentWrites: [...recentWrites],
  };
}

/**
 * Subscribe in the background. A failure is retried from the tick: after a power cut the
 * add-on can be up before the GX, and a limit left low must still be given back.
 */
function subscribe(cfg: ShoreOptimizerConfig): void {
  const token = startToken;
  subscribing = true;
  lastSubscribeAtMs = Date.now();
  subscribeQueue = subscribeQueue
    .then(() => initializeSubscriptions(token, cfg))
    .catch(err => {
      console.error('[shore-optimizer] subscription setup failed; will retry:', (err as Error).message);
    })
    .finally(() => {
      if (token === startToken) subscribing = false;
    });
}

async function initializeSubscriptions(token: number, cfg: ShoreOptimizerConfig): Promise<void> {
  if (token !== startToken) return;
  const readings = { currentShoreA, batteryPowerW, mppOperationMode };
  const serial = await resolveSerial(cfg);
  const paths = relativePaths(cfg);

  const results = await Promise.allSettled([
    subscribeNumber(serial, paths.currentLimit, readings.currentShoreA),
    subscribeNumber(serial, paths.batteryPower, readings.batteryPowerW),
    subscribeValue(serial, paths.mppOperationMode, readings.mppOperationMode),
  ]);
  const subscriptions = results.flatMap(r => (r.status === 'fulfilled' ? [r.value] : []));
  const failure = results.find(r => r.status === 'rejected');

  // Only partly subscribed, or stopped or restarted meanwhile: leave no readers behind.
  if (failure || token !== startToken) unsubscribeAll(subscriptions);
  if (failure) throw failure.reason;
  if (token !== startToken) return;

  activeSerial = serial;
  unsubscribeFns = subscriptions;
}

/** The configured portal id, else the detected one (cached by the MQTT client). */
async function resolveSerial(cfg: ShoreOptimizerConfig): Promise<string> {
  return cfg.portalId || getVictronSerial();
}

function unsubscribeAll(unsubscribes: (() => Promise<void>)[]): void {
  for (const unsubscribe of unsubscribes) {
    unsubscribe().catch(err => console.warn('[shore-optimizer] unsubscribe failed:', (err as Error).message));
  }
}

/** Run one tick unless the previous one is still busy. */
function runTick(cfg: ShoreOptimizerConfig): void {
  if (inFlightTick) return;
  inFlightTick = tick(cfg)
    .catch(err => console.error('[shore-optimizer] tick failed:', (err as Error).message))
    .finally(() => { inFlightTick = null; });
}

/** PV curtailment really holds the panels off; its dry run only pretends to. */
function isPvCurtailed(): boolean {
  const { enabled, dryRun, ownsDisable } = getPvCurtailmentStatus();
  return enabled && ownsDisable && !dryRun;
}

async function tick(cfg: ShoreOptimizerConfig): Promise<void> {
  const nowMs = Date.now();
  lastTickAtMs = nowMs;
  latestSlotMode = getCurrentSlotMode(nowMs);
  if (activeSerial === null && !subscribing && nowMs - lastSubscribeAtMs >= SUBSCRIBE_RETRY_MS) subscribe(cfg);
  requestReadingsIfDue(cfg, nowMs);

  // The reading of this register: a restart during the write below replaces the variable.
  const limitReading = currentShoreA;
  const fresh = <T>(reading: Reading<T>): T | null => (isStale(reading, nowMs) ? null : reading.value);
  const batteryW = fresh(batteryPowerW);

  const decision = decideShoreCurrent({
    enabled: cfg.enabled,
    stateFresh: ![limitReading, mppOperationMode, batteryPowerW].some(reading => isStale(reading, nowMs)),
    gateOnDessSchedule: cfg.gateOnDessSchedule,
    slotMode: latestSlotMode,
    currentShoreA: fresh(limitReading),
    batteryPowerW: batteryW,
    mppOperationMode: fresh(mppOperationMode),
    pvCurtailed: isPvCurtailed(),
    holdUp: lastStepDownAtMs !== null && nowMs - lastStepDownAtMs < HOLD_UP_AFTER_STEP_DOWN_MS,
    config: cfg,
  });

  if (!decision.shouldWrite) {
    if (decision.oldA !== null) loopReleases = 0; // the register was read and needs no release
    logGateBlock(decision.reason, decision.mpptState);
    return;
  }
  const { oldA, newA, release } = decision;
  // A register that does not follow (a lost write, a device capped lower) is not hammered.
  if (release && loopReleases > 0 && nowMs - lastLoopReleaseAtMs < releaseRepeatMs(loopReleases)) return;

  const record: ShoreOptimizerWriteRecord = {
    ts: new Date(nowMs).toISOString(),
    oldA,
    newA,
    mpptState: decision.mpptState.id,
    batteryPowerW: batteryW,
    slotMode: latestSlotMode,
    dryRun: cfg.dryRun,
    release,
  };

  if (!cfg.dryRun) {
    await writeVictronSetting(relativePaths(cfg).currentLimit, newA, { serial: await resolveSerial(cfg) });
    const writeAtMs = Date.now();
    lastWriteAtMs = writeAtMs;
    if (release) {
      // Only the GX can confirm it: ask again before anything else is decided.
      limitReading.updatedAtMs = null;
    } else {
      updateReading(limitReading, newA, { value: newA, source: 'shore-optimizer-write' }, writeAtMs);
    }
  }
  if (release) {
    loopReleases += 1;
    lastLoopReleaseAtMs = nowMs;
  } else {
    loopReleases = 0;
    if (newA < oldA) lastStepDownAtMs = nowMs;
  }
  pushWriteRecord(record);
  console.info(`[shore-optimizer] ${cfg.dryRun ? 'dry-run ' : ''}setpoint write`, record);
}

function relativePaths(cfg: ShoreOptimizerConfig): OptimizerRelativePaths {
  return {
    currentLimit: `multi/${cfg.multiInstance}/Ac/In/${cfg.acInputIndex}/CurrentLimit`,
    batteryPower: `battery/${cfg.batteryInstance}/Dc/0/Power`,
    mppOperationMode: `multi/${cfg.multiInstance}/Pv/${cfg.mpptInstance}/MppOperationMode`,
  };
}

async function subscribeNumber(
  serial: string,
  relativePath: string,
  reading: Reading<number>,
): Promise<() => Promise<void>> {
  return subscribeVictronJson(`N/${serial}/${relativePath}`, (topic, payload) => {
    const n = numericValue(payloadValue(payload));
    if (n === null) {
      console.debug('[shore-optimizer] ignored non-numeric MQTT payload', { topic, payload });
      return;
    }
    updateReading(reading, n, payload);
  }, { requestTopic: `R/${serial}/${relativePath}` });
}

async function subscribeValue(
  serial: string,
  relativePath: string,
  reading: Reading<unknown>,
): Promise<() => Promise<void>> {
  return subscribeVictronJson(`N/${serial}/${relativePath}`, (_topic, payload) => {
    updateReading(reading, payloadValue(payload), payload);
  }, { requestTopic: `R/${serial}/${relativePath}` });
}

function payloadValue(payload: unknown): unknown {
  if (payload && typeof payload === 'object' && 'value' in payload) {
    return (payload as { value?: unknown }).value;
  }
  return undefined;
}

/** A real number, or null: Number(null) and Number('') would read as 0 A. */
function numericValue(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function updateReading<T>(reading: Reading<T>, value: T, raw: unknown, updatedAtMs = Date.now()): void {
  reading.value = value;
  reading.raw = raw;
  reading.updatedAtMs = updatedAtMs;
}

function emptyReading<T>(): Reading<T> {
  return { value: null, raw: null, updatedAtMs: null };
}

function resetReadings(): void {
  currentShoreA = emptyReading();
  batteryPowerW = emptyReading();
  mppOperationMode = emptyReading();
  latestSlotMode = 'unknown';
  lastGateBlockSignature = null;
  lastGateBlockLogAtMs = null;
}

function isStale(reading: Reading<unknown>, nowMs: number): boolean {
  return reading.updatedAtMs == null || nowMs - reading.updatedAtMs > STALE_AFTER_MS;
}

function requestReadingsIfDue(cfg: ShoreOptimizerConfig, nowMs: number): void {
  if (activeSerial === null) return;

  const paths = relativePaths(cfg);
  requestIfDue('currentShoreA', currentShoreA, paths.currentLimit, activeSerial, nowMs);
  requestIfDue('batteryPowerW', batteryPowerW, paths.batteryPower, activeSerial, nowMs);
  requestIfDue('mpptState', mppOperationMode, paths.mppOperationMode, activeSerial, nowMs);
}

function requestIfDue(
  label: string,
  reading: Reading<unknown>,
  relativePath: string,
  serial: string,
  nowMs: number,
): void {
  if (reading.updatedAtMs != null && nowMs - reading.updatedAtMs <= REFRESH_AFTER_MS) return;

  requestVictronSetting(relativePath, { serial }).catch(err => {
    console.warn('[shore-optimizer] telemetry refresh request failed:', {
      label,
      path: relativePath,
      error: (err as Error).message,
    });
  });
}

function logGateBlock(reason: string, mpptState: MppOperationModeState): void {
  const nowMs = Date.now();
  const stale = staleSnapshot(nowMs);
  const signature = JSON.stringify({
    reason,
    currentShoreA: currentShoreA.value,
    mpptState: mpptState.id,
    slotMode: latestSlotMode,
    stale: staleStateOnly(stale),
  });
  const shouldLog =
    signature !== lastGateBlockSignature
    || lastGateBlockLogAtMs == null
    || nowMs - lastGateBlockLogAtMs >= GATE_BLOCK_LOG_INTERVAL_MS;

  if (!shouldLog) return;

  lastGateBlockSignature = signature;
  lastGateBlockLogAtMs = nowMs;

  const entry: {
    reason: string;
    currentShoreA: number | null;
    mpptState: string;
    batteryPowerW: number | null;
    slotMode: ShoreOptimizerSlotMode;
    stale?: ReturnType<typeof staleSnapshot>;
  } = {
    reason,
    currentShoreA: currentShoreA.value,
    mpptState: mpptState.id,
    batteryPowerW: batteryPowerW.value,
    slotMode: latestSlotMode,
  };

  if (reason === 'stale_state') entry.stale = stale;
  console.debug('[shore-optimizer] gate blocked', entry);
}

function staleSnapshot(nowMs: number): Record<string, { stale: boolean; ageMs: number | null }> {
  return {
    currentShoreA: staleDetail(currentShoreA, nowMs),
    mpptState: staleDetail(mppOperationMode, nowMs),
    batteryPowerW: staleDetail(batteryPowerW, nowMs),
  };
}

function staleDetail(reading: Reading<unknown>, nowMs: number): { stale: boolean; ageMs: number | null } {
  return {
    stale: isStale(reading, nowMs),
    ageMs: reading.updatedAtMs == null ? null : nowMs - reading.updatedAtMs,
  };
}

function staleStateOnly(stale: ReturnType<typeof staleSnapshot>): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(stale).map(([key, value]) => [key, value.stale]),
  );
}

function pushWriteRecord(record: ShoreOptimizerWriteRecord): void {
  recentWrites.push(record);
  if (recentWrites.length > RECENT_WRITE_LIMIT) {
    recentWrites.splice(0, recentWrites.length - RECENT_WRITE_LIMIT);
  }
}

function isoOrNull(ms: number | null): string | null {
  return ms == null ? null : new Date(ms).toISOString();
}
