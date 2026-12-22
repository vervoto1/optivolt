// Home Assistant as the charge limiter sees it: two packs and the charge-current register.
// A service call to an unavailable entity gets a 200 and does nothing.

/**
 * How late the Victron integration shows a register, as measured in a house: a new value is
 * passed on at once, but within 10 s after the last one it passed on (also an unchanged one)
 * it is held back until a sweep that runs every 60 s. At every third sweep it asks the
 * inverter for all values again, and that answer counts as passed on. So a value shows
 * within a second, or up to 60 s late, also after hours without a change.
 *
 * `phaseS` is how long ago the last of those 180 s rounds began. Computed when somebody looks,
 * so it needs no timers and works in real time too.
 */
export function createDelayedView(initial, { phaseS = 0, networkS = 0.5, holdS = 10, sweepS = 60, sweepsPerRound = 3 } = {}) {
  const startMs = Date.now() - phaseS * 1000;
  let sweeps = Math.floor(phaseS / sweepS);
  let received = initial;
  let shown = initial;
  let passedOnMs = -Infinity;
  let held = false;
  let changes = 0;
  let changedAtMs = -Infinity;
  const underway = [];

  const passOn = (atMs) => {
    if (shown !== received) { changes += 1; changedAtMs = atMs; }
    shown = received;
    passedOnMs = atMs;
    held = false;
  };
  const receive = (value, atMs) => {
    received = value;
    if (atMs - passedOnMs > holdS * 1000) passOn(atMs);
    else held = true;
  };
  const catchUp = () => {
    for (;;) {
      const sweepMs = startMs + (sweeps + 1) * sweepS * 1000;
      const arrivalMs = underway[0]?.atMs ?? Infinity;
      if (Math.min(sweepMs, arrivalMs) > Date.now()) return;
      if (arrivalMs <= sweepMs) {
        receive(underway.shift().value, arrivalMs);
        continue;
      }
      sweeps += 1;
      if (held) passOn(sweepMs);
      if (sweeps % sweepsPerRound === 0) receive(received, sweepMs);
    }
  };
  return {
    set(value) { catchUp(); underway.push({ value, atMs: Date.now() + networkS * 1000 }); },
    get shown() { catchUp(); return shown; },
    /** How often the shown value changed. */
    get changes() { catchUp(); return changes; },
    get changedAtMs() { catchUp(); return changedAtMs; },
  };
}

/** `delay`: options for createDelayedView; without it Home Assistant shows the register at once. */
export function createLimiterHa({ a = 3.3, b = 3.3, registerA = 400, delay = null } = {}) {
  const view = delay && createDelayedView(registerA, delay);
  let register = registerA;
  let available = true;
  let changes = 0;
  const shown = () => (available ? String(view ? view.shown : register) : 'unavailable');
  // last_changed moves only when the state string does. Counted, not timed: two changes in
  // the same (fake) millisecond must still differ, as they do in Home Assistant.
  const change = (apply) => {
    const before = shown();
    apply();
    if (shown() !== before) changes += 1;
  };

  const ha = {
    /** Cell voltages; null = unavailable. */
    a, b,
    readFails: false,
    callFails: false,
    /** The next n calls are answered with a 200 and not carried out. */
    loseNext: 0,
    /** Seconds until the register takes a value that was written. */
    lagS: 0,
    /** Runs when a call arrives, before it is carried out. */
    onCall: null,
    reads: 0,
    /** Every call: `value`, whether it was `applied`, the register `fromA`, what was `shown` and when (`atMs`). */
    writes: [],
    /** What the inverter holds. */
    get registerA() { return register; },
    set registerA(value) {
      if (view && value !== register) view.set(value); // the inverter reports changes only
      change(() => { register = value; });
    },
    /** What Home Assistant shows, and since when; the latter only with a delay. */
    get shown() { return shown(); },
    get shownAtMs() { return view.changedAtMs; },
    get available() { return available; },
    set available(value) { change(() => { available = value; }); },
    values: () => ha.writes.map(w => w.value),

    async fetchHaEntityState({ entityId }) {
      ha.reads += 1;
      if (entityId === 'number.limit') {
        if (ha.readFails) throw new Error('timeout');
        return { state: shown(), last_changed: `change ${changes + (view?.changes ?? 0)}` };
      }
      const volts = { 'sensor.a': ha.a, 'sensor.b': ha.b }[entityId];
      if (volts === undefined) throw new Error(`HA returned 404 for entity "${entityId}"`);
      return { state: volts === null ? 'unavailable' : String(volts) };
    },
    async callHaService({ target, data }) {
      ha.onCall?.(data.value);
      if (ha.callFails) throw new Error('HA returned 500');
      const lost = ha.loseNext > 0;
      if (lost) ha.loseNext -= 1;
      const applied = available && !lost && target.entity_id === 'number.limit';
      ha.writes.push({ value: data.value, applied, fromA: register, shown: shown(), atMs: Date.now() });
      if (applied && ha.lagS === 0) ha.registerA = data.value;
      else if (applied) setTimeout(() => { ha.registerA = data.value; }, ha.lagS * 1000);
    },
  };
  return ha;
}

export const LIMITER = {
  enabled: true, dryRun: false, controlIntervalSeconds: 10,
  emergencyVoltage: 3.64, reduceVoltage: 3.5, restoreVoltage: 3.4,
  stabilizationSeconds: 30, currentLevels: [400, 180, 50, 0],
};

export function limiterSettings(limiter = {}, over = {}) {
  return {
    haUrl: 'ws://ha:8123/api/websocket', haToken: 't',
    batteryChargeControl: { ...LIMITER, ...limiter },
    essConfig: {
      batteries: [
        { name: 'Pack A', maxCellVoltageEntity: 'sensor.a' },
        { name: 'Pack B', maxCellVoltageEntity: 'sensor.b' },
      ],
      system: { maxChargeCurrentEntity: 'number.limit' },
    },
    ...over,
  };
}
