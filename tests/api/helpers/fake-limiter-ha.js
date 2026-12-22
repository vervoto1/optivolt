// Home Assistant as the charge limiter sees it: two packs and the charge-current register.
// A service call to an unavailable entity gets a 200 and does nothing.

export function createLimiterHa({ a = 3.3, b = 3.3, registerA = 400 } = {}) {
  let register = registerA;
  let available = true;
  let changes = 0;
  const shown = () => (available ? String(register) : 'unavailable');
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
    /** Seconds until the register shows a value that was written. */
    lagS: 0,
    /** Runs when a call arrives, before it is carried out. */
    onCall: null,
    reads: 0,
    /** Every call: `value`, whether it was `applied`, the register `fromA` and when (`atMs`). */
    writes: [],
    get registerA() { return register; },
    set registerA(value) { change(() => { register = value; }); },
    get available() { return available; },
    set available(value) { change(() => { available = value; }); },
    values: () => ha.writes.map(w => w.value),

    async fetchHaEntityState({ entityId }) {
      ha.reads += 1;
      if (entityId === 'number.limit') {
        if (ha.readFails) throw new Error('timeout');
        return { state: shown(), last_changed: `change ${changes}` };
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
      ha.writes.push({ value: data.value, applied, fromA: register, atMs: Date.now() });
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
