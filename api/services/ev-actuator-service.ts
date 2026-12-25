import type { Settings } from '../types.ts';
import { loadSettings } from './settings-store.ts';
import { fetchHaEntityState, callHaService } from './ha-client.ts';
import { computeEvDecision, type EvDecision, type EvDecisionMode } from './ev-decision-service.ts';
import { updateEvAlarm } from './ev-alarm.ts';
import { at, type OwnerMessage } from './ha-notify.ts';
import { getLastPlan, planAndMaybeWrite, type ComputePlanResult } from './planner-service.ts';
import { resolveEvMode } from './ev-mode.ts';

/**
 * EV charger actuator — a lightweight control loop that drives the physical
 * charger via HA service calls so OptiVolt can own EV charging end-to-end (and
 * the EV Smart Charging integration can be retired).
 *
 * Safety properties (see the EV native-charging plan):
 *  - idempotent: only writes when the desired state differs from the last command
 *  - a command that failed or timed out may still have worked: the switch tells at the
 *    next tick, and a repeat goes out after a growing wait (see OpenCommand)
 *  - fail-safe: NO charger write on any uncertainty (HA error, no/stale plan,
 *    uncertain plug). The charger holds its last physical state.
 *  - a charge of ours that stops by itself is started again once per planned block; when
 *    that does not help, the owner is told (see checkOwnCharge)
 *  - a car that refuses the first start of a block is tried for as long as the plan wants
 *    it; after REFUSED_TRIES in REFUSED_FOR_MS the owner is told (see refusedStarts)
 *  - the Stop button stops a charge whoever started it; in Auto somebody else's charge is
 *    left alone, as contention (see isStopDue)
 *  - clean startup: tick 1 seeds lastCommand from the observed state and writes
 *    nothing (no blip); tick 2+ apply normal idempotent writes.
 *  - single owner: contention is detected (observed diverges from commanded) and
 *    surfaced; idempotency stops OptiVolt from spamming.
 */

export type ActuationStatus =
  | 'ok'
  | 'seeded'
  | 'disabled'
  | 'paused'
  | 'no_plan_source'
  | 'stale_plan'
  | 'plug_uncertain'
  | 'contention'
  | 'error'
  | 'never_run';

/** The new start of a charge of ours that had stopped by itself. */
export interface NewStart {
  /** Since when the switch showed "off". The car can have stopped ten minutes earlier. */
  stoppedAtMs: number;
  /** The last try. */
  sentAtMs: number;
  tries: number;
  outcome: 'charging' | 'refused' | 'stopped_again';
}

export interface ActuationRecord {
  status: ActuationStatus;
  mode: EvDecisionMode | null;
  desired: { on: boolean; amps: number | null } | null;
  commanded: { on: boolean; amps: number | null } | null;
  observed: { on: boolean } | null;
  wrote: boolean;
  reason: string;
  error: string | null;
  contentionCount: number;
  /** The last one; it stays after the planned block. */
  newStart: NewStart | null;
  timestampMs: number;
}

const CONTENTION_THRESHOLD = 3;
const ERROR_STOP_THRESHOLD = 3;
const REPLAN_MIN_INTERVAL_MS = 5 * 60_000;
/** Home Assistant first wakes a sleeping car, which takes about 30 s at worst, and then sends the command. */
const COMMAND_TIMEOUT_MS = 60_000;
/** A change that the car made shows in Home Assistant within ten minutes, plus the call itself. */
const CHANGE_SHOWN_MS = 12 * 60_000;
/**
 * How long the switch must show "off" before a charge of ours has stopped by itself: five minutes, half
 * a minute short so that the tick it falls on is not missed. By then a new plan, made every five minutes,
 * has seen the level that came with that "off" and still wants to charge.
 */
const STOPPED_AFTER_MS = 4.5 * 60_000;
/** The tries take seven minutes. With the wait after the last one Home Assistant has looked at the car once more. */
const NEW_START_TRIES = 4;
/**
 * So many starts in a row came to nothing: the car refuses. A car that fell asleep after Home Assistant's
 * last look refuses every start until the next look, up to ten minutes later. The fifth try, 12 minutes after
 * the first, is the first one that surely comes after that look. It can fail once more, because the car is
 * slow to wake, and it then has until the sixth to show after all.
 */
const REFUSED_TRIES = 6;
/**
 * And one of them must come so long after the first: the 17 minutes that the six normally take, half a minute
 * short so that the tick it falls on is not missed. After Stop and Auto the tries begin again without the growing
 * wait, and six can then fail before that next look.
 */
const REFUSED_FOR_MS = 16.5 * 60_000;
/** Older ones no longer count: a car that had just fallen asleep on two nights does not refuse. */
const REFUSED_COUNTS_MS = 12 * 3600_000;

/** Our last command, while its outcome is unknown: the call timed out or failed, or a stop of the Stop button does not show yet. */
interface OpenCommand {
  /** On, off, or the charge current (A). */
  value: boolean | number;
  error: string;
  sent: number;
  sentAtMs: number;
  nextSendAtMs: number;
  /** From when on a switch that shows `value` proves it, see provenFrom(). Infinity: never. */
  provenFromMs: number;
}

// In-memory single-owner state. lastCommand === null means "not yet boot-seeded".
let lastCommand: { on: boolean; amps: number | null } | null = null;
let openCommand: OpenCommand | null = null;
/**
 * With Stop on: when a stop of ours showed, and the level at that moment. Home Assistant shows "off" as soon as the car
 * has accepted a stop, but puts back what it last saw when the car sleeps again at its next look: an "on" from before the
 * stop. Null once it must have looked at the car since.
 */
let stopShown: { atMs: number; soc_percent: number | null } | null = null;
// A command can take a minute, and POST /ev/override runs a tick of its own meanwhile.
let isSending = false;
// A boot seed is a guess when the switch showed nothing. Up to this time a charge of our own can still turn up.
let seedUnsureUntilMs = 0;
/** The planned block that is going on: every tick without a break on which the car should charge. */
const newBlock = () => ({ offSinceMs: null as number | null, isStoppedByHand: false, newStart: null as NewStart | null, hasGivenUp: false });
let block = newBlock();
let lastNewStart: NewStart | null = null;
/**
 * The starts in a row that came to nothing, new starts aside, for as long as they count. Only a car that charges, is
 * unplugged or is full ends the row, not the end of a planned block: a block in short pieces would begin to count again
 * each time. A start without an answer is no refusal for as long as it can still show.
 */
let refusedStarts: { atMs: number; canShowUntilMs: number }[] = [];
let contentionCount = 0;
let errorCount = 0;
let lastReplanAtMs = 0;
let lastDecisionMode: EvDecisionMode | null = null;
let lastActuation: ActuationRecord = {
  status: 'never_run', mode: null, desired: null, commanded: null, observed: null,
  wrote: false, reason: 'actuator has not run', error: null, contentionCount: 0, newStart: null, timestampMs: 0,
};

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let ticking = false;

export function getLastActuation(): ActuationRecord {
  return lastActuation;
}

/** Reset all in-memory actuator state (for tests and clean restarts). */
export function resetEvActuatorState(): void {
  lastCommand = null;
  openCommand = null;
  stopShown = null;
  block = newBlock();
  lastNewStart = null;
  refusedStarts = [];
  contentionCount = 0;
  errorCount = 0;
  lastReplanAtMs = 0;
  lastDecisionMode = null;
  lastActuation = {
    status: 'never_run', mode: null, desired: null, commanded: null, observed: null,
    wrote: false, reason: 'actuator has not run', error: null, contentionCount: 0, newStart: null, timestampMs: 0,
  };
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function record(rec: Partial<ActuationRecord> & { status: ActuationStatus; reason: string; timestampMs: number }): ActuationRecord {
  lastActuation = {
    mode: null, desired: null, commanded: lastCommand, observed: null, wrote: false,
    error: null, contentionCount, newStart: lastNewStart, ...rec,
  };
  return lastActuation;
}

function interpretSwitch(state: string | undefined): boolean {
  const s = (state ?? '').trim().toLowerCase();
  return s === 'on' || s === 'true' || s === 'charging' || s === 'home';
}

/** What the switch shows; null for a state that says nothing about the charger. */
function shownState(state: string | undefined): boolean | null {
  return ['unknown', 'unavailable'].includes((state ?? '').trim().toLowerCase()) ? null : interpretSwitch(state);
}

/** 1, 2, 4 and then 5 minutes, each half a minute short so that the tick it falls on is not missed. */
function repeatAfterMs(sent: number): number {
  return Math.min(2 ** (sent - 1), 5) * 60_000 - 30_000;
}

function commandName(value: boolean | number): string {
  if (typeof value === 'number') return `set_value ${value}A`;
  return value ? 'turn_on' : 'turn_off';
}

/**
 * From when on a switch that shows `value` proves that our command came through; `shownOn` is what
 * it showed before the first try. An "on" from before is not ours, ever: somebody started that
 * charge by hand, or the car fell asleep with it. Only just after a seed that was a guess it may be.
 */
function provenFrom(value: boolean | number, shownOn: boolean | null, nowMs: number): number {
  if (shownOn !== value) return 0;
  return value && nowMs >= seedUnsureUntilMs ? Infinity : nowMs + CHANGE_SHOWN_MS;
}

/** The command that was just sent, as an open one: each time in a row it waits longer for its repeat. */
function opened(value: boolean | number, error: string, provenFromMs: number, nowMs: number): OpenCommand {
  const sent = (openCommand?.value === value ? openCommand.sent : 0) + 1;
  return { value, error, sent, sentAtMs: nowMs, nextSendAtMs: nowMs + repeatAfterMs(sent), provenFromMs };
}

/**
 * Send on, off or the charge current. `shownOn` is what the switch showed just before. `isButtonStop`: the Stop button
 * is on, and a stop that was accepted counts only once the switch shows it. Throws when the call fails.
 */
async function sendCommand(settings: Settings, value: boolean | number, shownOn: boolean | null, nowMs: number, isButtonStop = false): Promise<void> {
  const call = typeof value === 'number'
    ? { domain: 'number', service: 'set_value', target: { entity_id: settings.evChargerCurrentEntity }, data: { value } }
    : { domain: 'switch', service: value ? 'turn_on' : 'turn_off', target: { entity_id: settings.evChargerSwitchEntity } };
  // The new start of a charge of ours has a message of its own.
  const isFirstStart = value === true && !lastCommand?.on;
  isSending = true;
  try {
    await callHaService({ haUrl: settings.haUrl, haToken: settings.haToken, ...call, timeoutMs: COMMAND_TIMEOUT_MS });
  } catch (err) {
    openCommand = opened(value, msg(err), openCommand?.value === value ? openCommand.provenFromMs : provenFrom(value, shownOn, nowMs), nowMs);
    if (isFirstStart) refusedStarts.push({ atMs: nowMs, canShowUntilMs: (err as Error).name === 'TimeoutError' ? nowMs + CHANGE_SHOWN_MS : 0 });
    console.warn(`[ev-actuator] ${commandName(value)} failed (${openCommand.sent}x), outcome unknown: ${msg(err)}`);
    throw err;
  } finally {
    isSending = false;
  }
  // A new start that was not answered can still take effect after this stop: it stays watched.
  if (value || openCommand?.value !== true) {
    openCommand = isButtonStop ? opened(value, 'accepted, but the switch still shows "on"', 0, nowMs) : null;
  }
  // A switch command leaves the current to be set again.
  lastCommand = typeof value === 'number' ? { on: true, amps: value } : { on: value, amps: null };
}

/**
 * Look whether an on or off whose outcome is unknown came through after all. If so it counts as
 * given, and the rest of the tick goes on from there. A command that the plan no longer wants is
 * not repeated, but watched for as long as it can still show.
 */
function settleOpenCommand(shownOn: boolean | null, decision: EvDecision, nowMs: number): void {
  if (openCommand === null || typeof openCommand.value === 'number') return;
  const isWanted = openCommand.value === decision.is_charging;
  const isProven = isWanted ? nowMs >= openCommand.provenFromMs : openCommand.provenFromMs < Infinity;
  if (shownOn === openCommand.value && isProven) {
    lastCommand = { on: shownOn, amps: null };
    openCommand = null;
    if (!shownOn) stopShown = { atMs: nowMs, soc_percent: decision.liveSoc_percent };
  } else if (!isWanted && nowMs - openCommand.sentAtMs >= CHANGE_SHOWN_MS) {
    openCommand = null;
  } else {
    // Once it has shown the opposite, `value` is news. A switch that shows nothing for a while is not that.
    if (shownOn === !openCommand.value) openCommand.provenFromMs = 0;
    // Wanted again later, it is a new command: that must not wait for the repeat of this one.
    if (!isWanted) Object.assign(openCommand, { sent: 0, nextSendAtMs: 0 });
  }
}

/**
 * Whether the Stop button asks for a stop: the switch shows "on", whoever started the charge. In that mode the car is
 * plugged in at home. After a stop that showed, an "on" can be the one from before it, and a stop for that would wake
 * the car for nothing, every ten minutes. It is another one when the level has changed: Home Assistant reads both in
 * the same look. Or when the switch has shown "off" for longer than it takes until the next look.
 */
function isStopDue(decision: EvDecision, shownOn: boolean | null, nowMs: number): boolean {
  const isButtonStop = decision.mode === 'manual_stop';
  const hasLooked = stopShown !== null && shownOn === false && nowMs - stopShown.atMs >= CHANGE_SHOWN_MS;
  if (!isButtonStop || hasLooked) stopShown = null;
  if (!isButtonStop || shownOn !== true) return false;
  const level = decision.liveSoc_percent;
  return stopShown === null || (level !== null && level !== stopShown.soc_percent);
}

/**
 * Look whether a charge of ours has stopped by itself, or was stopped outside Home Assistant, which looks
 * the same. 'start': the one new start of this block is due, or its repeat. 'failed': it did not help.
 * lastCommand stays "on" all the while, so a stop that the plan wants goes out at once.
 */
function checkOwnCharge(decision: EvDecision, shownOn: boolean | null, isByHand: boolean, offSinceMs: number | null, nowMs: number): 'start' | 'failed' | null {
  if (!decision.is_charging) {
    block = newBlock();
    return null;
  }
  if (shownOn === true) {
    block.isStoppedByHand = false;
    if (block.newStart) block.newStart.outcome = 'charging';
  }
  if (shownOn !== false || !lastCommand?.on) return null;

  block.offSinceMs = offSinceMs ?? nowMs;
  block.isStoppedByHand ||= isByHand;
  // At its own limit the car stops by itself, and the level can read one below that.
  if (block.isStoppedByHand || !isBelowTarget(decision, 1) || nowMs - block.offSinceMs < STOPPED_AFTER_MS) return null;

  const { newStart } = block;
  if (!newStart || isSending) return 'start'; // heldBack() keeps it back while a command is on its way
  if (openCommand?.value === true) {
    if (newStart.tries < NEW_START_TRIES) return 'start'; // and until its next try is due
    return nowMs < openCommand.nextSendAtMs ? null : 'failed'; // the last try can still show
  }
  newStart.outcome = 'stopped_again';
  return 'failed';
}

/** More than `margin_percent` below the target. False when the level is unknown. */
function isBelowTarget({ liveSoc_percent, targetSoc_percent }: EvDecision, margin_percent: number): boolean {
  return liveSoc_percent != null && liveSoc_percent < targetSoc_percent - margin_percent;
}

async function startAgain(settings: Settings, nowMs: number): Promise<void> {
  const own = block;
  const { stoppedAtMs, tries } = own.newStart ?? { stoppedAtMs: own.offSinceMs!, tries: 0 };
  const newStart: NewStart = { stoppedAtMs, sentAtMs: nowMs, tries: tries + 1, outcome: 'refused' };
  own.newStart = lastNewStart = newStart;
  console.warn(`[ev-actuator] the car stopped charging, not told by OptiVolt; seen at ${at(stoppedAtMs)} → starting it again (try ${newStart.tries})`);
  await sendCommand(settings, true, false, nowMs);
  newStart.outcome = 'charging';
  own.offSinceMs = null;
  contentionCount = 0;
}

function stoppedMessage({ stoppedAtMs, sentAtMs, tries, outcome }: NewStart, decision: EvDecision): OwnerMessage {
  return {
    title: 'OptiVolt: the car has stopped charging',
    message: [
      `The car stopped charging at about ${at(stoppedAtMs)}, and OptiVolt had not asked for that.`,
      outcome === 'refused'
        ? `OptiVolt tried ${tries} times to start it again, but the start was refused.`
        : `OptiVolt started it again at ${at(sentAtMs)}, but it stopped again.`,
      `It is at ${decision.liveSoc_percent} % and should get to ${decision.targetSoc_percent} %.`,
      'OptiVolt does not try again before the next planned block.',
      "You can start the charge in the car's app, or on OptiVolt's EV tab: press Stop and then Auto.",
      'If that does not help, check the plug, the wall charger and the charge limit in the car.',
    ].join(' '),
  };
}

function refusedMessage(decision: EvDecision): OwnerMessage {
  return {
    title: 'OptiVolt: the car does not start charging',
    message: [
      `OptiVolt has tried to start the car since ${at(refusedStarts[0].atMs)}, ${refusedStarts.length} times so far, but it does not charge.`,
      `It is at ${decision.liveSoc_percent} % and should get to ${decision.targetSoc_percent} %.`,
      'OptiVolt goes on trying every 5 minutes for as long as the plan wants to charge.',
      "Check the plug, the wall charger and the charge limit in the car, or start the charge in the car's app.",
    ].join(' '),
  };
}

/** Whether the car refuses: so many starts, over so long a time, came to nothing. */
function isRefusing(nowMs: number): boolean {
  const enough = refusedStarts.findIndex(({ atMs }, i) => i + 1 >= REFUSED_TRIES && atMs - refusedStarts[0].atMs >= REFUSED_FOR_MS);
  // Later tries are not waited for: a Home Assistant that never answers would keep the message away.
  return enough >= 0 && refusedStarts.slice(0, enough + 1).every(({ canShowUntilMs }) => nowMs >= canShowUntilMs);
}

/** What there is to tell the owner about the car, if anything. */
function trouble(decision: EvDecision, ownCharge: ReturnType<typeof checkOwnCharge>, nowMs: number): OwnerMessage | null {
  if (ownCharge === 'failed') {
    block.hasGivenUp = true;
    return stoppedMessage(block.newStart!, decision);
  }
  // It has given up, also while the switch shows nothing for a moment: "goes on trying" would not be true.
  if (block.hasGivenUp && lastCommand?.on) return null;
  return decision.is_charging && isBelowTarget(decision, 2) && isRefusing(nowMs) ? refusedMessage(decision) : null;
}

function clampAmps(settings: Settings, amps: number): number {
  const lo = settings.evMinChargeCurrent_A;
  const hi = settings.evMaxChargeCurrent_A;
  return Math.max(lo, Math.min(hi, Math.round(amps)));
}

function currentRowOf(plan: ComputePlanResult, nowMs: number) {
  const rows = plan.rows;
  if (rows.length === 0) return null;
  let row = rows[0];
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].timestampMs <= nowMs) { row = rows[i]; break; }
  }
  return row;
}

// Override modes that re-planning can actually reconcile: low_soc and min_soc
// drop the live EV SoC, which config-builder feeds into the next solve, so the
// re-plan genuinely re-syncs the Victron schedule with the new charge need.
// low_price and keep_on are NOT here: the LP has no knowledge of those live
// triggers, so re-planning would yield an identical schedule — a wasted solve.
const RECONCILE_MODES: EvDecisionMode[] = ['low_soc', 'min_soc'];

/**
 * 0c — override↔DESS reconciliation. A low-SoC/min-SoC override that charges
 * off-plan makes the Victron DESS schedule (built from the PLANNED ev_charge)
 * inconsistent. Trigger a fast re-plan + re-write so the battery/grid plan stays
 * consistent. Edge-triggered (once per episode), debounced, and only when DESS
 * writes are actually enabled.
 */
function maybeReconcile(settings: Settings, decision: EvDecision, plan: ComputePlanResult, nowMs: number): void {
  const prevMode = lastDecisionMode;
  lastDecisionMode = decision.mode;
  // Reconcile only on the TRANSITION into a reconcilable override, not every tick
  // of a sustained one (which would re-fire the re-plan forever).
  const isReconcile = RECONCILE_MODES.includes(decision.mode);
  const wasReconcile = prevMode != null && RECONCILE_MODES.includes(prevMode);
  if (!isReconcile || wasReconcile) return;
  if (!settings.autoCalculate?.writeToVictron) return;
  const row = currentRowOf(plan, nowMs);
  if ((row?.ev_charge ?? 0) > 1) return; // plan already charges this slot → consistent
  if (nowMs - lastReplanAtMs < REPLAN_MIN_INTERVAL_MS) return; // debounce backstop
  lastReplanAtMs = nowMs;
  console.log(`[ev-actuator] override ${decision.mode} onset deviates from plan → re-plan + re-write Victron`);
  // No forceWrite: let writePlanToVictron's fingerprint dedup decide whether the
  // DESS schedule actually changed, so we never spam Victron with unchanged writes.
  planAndMaybeWrite({ writeToVictron: true })
    .catch(err => console.warn('[ev-actuator] reconcile re-plan failed:', msg(err)));
}

async function failSafe(settings: Settings, reason: string, err: unknown, nowMs: number): Promise<ActuationRecord> {
  errorCount++;
  // Default 'hold' = no write (charger holds its last physical state). 'stop' is
  // an opt-in stricter mode: a single turn_off on sustained error — but ONLY for
  // a charger we have actually seeded/commanded ON. If lastCommand is null (never
  // seeded, e.g. HA down since boot), the charger's real state was never observed,
  // so issuing turn_off would be a write-on-uncertainty + boot blip — exactly the
  // safety property we promise never to violate. Hold instead.
  if (settings.evFailSafeMode === 'stop'
      && errorCount >= ERROR_STOP_THRESHOLD
      && settings.evChargerSwitchEntity
      && lastCommand != null
      && lastCommand.on === true
      && !(openCommand?.value === false && nowMs < openCommand.nextSendAtMs)) {
    try {
      await sendCommand(settings, false, null, nowMs);
      return record({ status: 'error', reason: `${reason} → fail-safe stop`, error: msg(err), wrote: true, timestampMs: nowMs });
    } catch { /* swallow — never throw out of the tick */ }
  }
  return record({ status: 'error', reason, error: msg(err), wrote: false, timestampMs: nowMs });
}

/** Run one actuator control tick. Never throws. */
export async function runActuatorTick(nowMs: number = Date.now()): Promise<ActuationRecord> {
  // A tick that does not get to see the switch breaks the time that it has shown "off" in a row.
  const { offSinceMs } = block;
  block.offSinceMs = null;
  let settings: Settings;
  try {
    settings = await loadSettings();
  } catch (err) {
    return record({ status: 'error', reason: 'settings load failed', error: msg(err), timestampMs: nowMs });
  }

  // Actuation only runs when EV charging is enabled (native planning mode).
  if (resolveEvMode(settings) !== 'native' || !settings.evActuationEnabled) {
    void updateEvAlarm(settings, 'over');
    return record({ status: 'disabled', reason: 'actuation disabled', timestampMs: nowMs });
  }
  if (settings.evActuationPaused) {
    void updateEvAlarm(settings, 'over');
    return record({ status: 'paused', reason: 'actuation paused by user', timestampMs: nowMs });
  }
  if (!settings.evChargerSwitchEntity) {
    return record({ status: 'disabled', reason: 'no charger switch entity configured', timestampMs: nowMs });
  }

  const plan = getLastPlan();
  if (!plan) {
    return record({ status: 'no_plan_source', reason: 'no plan computed yet — enable auto-calculate or run /calculate', timestampMs: nowMs });
  }
  const maxAgeMs = (settings.evMaxPlanAgeSeconds ?? 1800) * 1000;
  if (plan.computedAtMs != null && (nowMs - plan.computedAtMs) > maxAgeMs) {
    return record({ status: 'stale_plan', reason: `plan older than ${settings.evMaxPlanAgeSeconds}s → no write`, timestampMs: nowMs });
  }

  let decision: EvDecision;
  try {
    decision = await computeEvDecision(settings, plan, nowMs);
  } catch (err) {
    return failSafe(settings, 'decision compute failed', err, nowMs);
  }

  // Uncertain plug status (unavailable/unknown) → no write (fail-safe). A fresh,
  // definite not-connected is handled by computeEvDecision (idle).
  if (decision.plugConnected === null) {
    return record({ status: 'plug_uncertain', mode: decision.mode, reason: 'plug status unavailable → no write', timestampMs: nowMs });
  }
  // The car has left: when it charges next, that is not the start we sent here.
  if (decision.plugConnected === false && openCommand?.value === true) openCommand = null;

  // Read the charger's observed state.
  let observedOn: boolean;
  let shownOn: boolean | null;
  let isByHand: boolean;
  try {
    const s = await fetchHaEntityState({ haUrl: settings.haUrl, haToken: settings.haToken, entityId: settings.evChargerSwitchEntity });
    observedOn = interpretSwitch(s.state);
    shownOn = shownState(s.state);
    // An "off" of OptiVolt itself has this too, but after that lastCommand is no longer "on".
    isByHand = Boolean(s.context?.user_id);
  } catch (err) {
    return failSafe(settings, 'charger state read failed', err, nowMs);
  }
  errorCount = 0; // a healthy read clears the sustained-error counter

  const desired = {
    on: decision.is_charging,
    amps: decision.is_charging ? clampAmps(settings, decision.ev_charge_A) : null,
  };

  // Clean startup: seed lastCommand from the observed state, write nothing.
  if (lastCommand === null) {
    lastCommand = { on: observedOn, amps: null };
    seedUnsureUntilMs = shownOn === null ? nowMs + CHANGE_SHOWN_MS : 0;
    return record({
      status: 'seeded', mode: decision.mode, observed: { on: observedOn },
      desired, commanded: lastCommand, wrote: false,
      reason: 'boot seed — no write on first tick', timestampMs: nowMs,
    });
  }

  // Stop was pressed: then it does not matter who started the charge.
  const isButtonStop = decision.mode === 'manual_stop';
  if (isButtonStop && openCommand?.value === true) openCommand.provenFromMs = 0;
  settleOpenCommand(shownOn, decision, nowMs);
  const mustStop = isStopDue(decision, shownOn, nowMs);

  const ownCharge = checkOwnCharge(decision, shownOn, isByHand, offSinceMs, nowMs);
  const isOver = shownOn === true || decision.plugConnected === false
    || (decision.liveSoc_percent != null && !isBelowTarget(decision, 2));
  refusedStarts = isOver ? [] : refusedStarts.filter(({ atMs }) => nowMs - atMs <= REFUSED_COUNTS_MS);
  void updateEvAlarm(settings, isOver ? 'over' : trouble(decision, ownCharge, nowMs));

  // Single-owner contention: observed diverges from what we last commanded.
  if (observedOn !== lastCommand.on) {
    contentionCount++;
    if (contentionCount >= CONTENTION_THRESHOLD) {
      console.warn(`[ev-actuator] contention: charger observed ${observedOn ? 'on' : 'off'} but last command was ${lastCommand.on ? 'on' : 'off'} for ${contentionCount} ticks (another controller?)`);
    }
  } else {
    contentionCount = 0;
  }

  const seen = { mode: decision.mode, observed: { on: observedOn }, desired, timestampMs: nowMs };
  /** Why a command cannot go out on this tick; null when it can. */
  const heldBack = (value: boolean | number): ActuationRecord | null => {
    if (isSending) return record({ ...seen, status: 'ok', reason: 'another command is still on its way' });
    const open = openCommand;
    if (open?.value !== value || nowMs >= open.nextSendAtMs) return null;
    return record({
      ...seen, status: 'error', error: open.error,
      reason: `${commandName(value)} failed ${open.sent}x → next try in ${Math.ceil((open.nextSendAtMs - nowMs) / 60_000)} min`,
    });
  };

  // Idempotent write: only when the desired state differs from the last command.
  // sendCommand commits lastCommand PER LEG: if the on/off write succeeds but the
  // amps write then throws, the on/off we actually issued is still recorded.
  let wrote = false;
  try {
    if (desired.on !== lastCommand.on || ownCharge === 'start' || mustStop) {
      const held = heldBack(desired.on);
      if (held) return held;
      if (ownCharge === 'start') await startAgain(settings, nowMs);
      else await sendCommand(settings, desired.on, shownOn, nowMs, isButtonStop);
      wrote = true;
    }
    // The current waits for a stop that is still open: it would take the place of that in openCommand.
    const isSwitchOpen = typeof openCommand?.value === 'boolean';
    if (settings.evChargerCurrentEntity && !isSwitchOpen && desired.on && desired.amps != null && desired.amps !== lastCommand.amps) {
      const held = heldBack(desired.amps);
      if (held) return held;
      await sendCommand(settings, desired.amps, shownOn, nowMs);
      wrote = true;
    }
  } catch (err) {
    return failSafe(settings, 'charger write failed', err, nowMs);
  }

  maybeReconcile(settings, decision, plan, nowMs);

  return record({
    status: contentionCount >= CONTENTION_THRESHOLD ? 'contention' : 'ok',
    ...seen, wrote, reason: decision.reason,
  });
}

async function tickGuarded(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await runActuatorTick();
  } catch (err) {
    // runActuatorTick never throws, but guard the timer callback regardless.
    console.error('[ev-actuator] tick error:', msg(err));
  } finally {
    ticking = false;
  }
}

/** Start the actuator control loop. Stops any previous loop first. */
export function startEvActuator(settings: Settings): void {
  const wasRunning = intervalHandle !== null;
  stopEvActuator();
  if (!settings.evActuationEnabled) {
    void updateEvAlarm(settings, 'over');
    return;
  }
  // Reset ownership state only on a genuine (re)enable — NOT on every settings
  // save. Resetting wipes lastCommand → the next tick re-seeds and skips a write,
  // and a reset racing a mid-flight tick (the ticking guard does not cover reset)
  // can mis-seed. If the loop was already running (an unrelated save), keep state
  // and continue idempotently.
  if (!wasRunning) resetEvActuatorState();
  const sec = Math.max(5, settings.evControlIntervalSeconds ?? 60);
  console.log(`[ev-actuator] started (every ${sec}s)`);
  intervalHandle = setInterval(() => { void tickGuarded(); }, sec * 1000);
}

export function stopEvActuator(): void {
  if (intervalHandle !== null) {
    clearInterval(intervalHandle);
    intervalHandle = null;
    console.log('[ev-actuator] stopped');
  }
}

export function isEvActuatorRunning(): boolean {
  return intervalHandle !== null;
}
