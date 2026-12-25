/**
 * ha-postprocess.ts
 *
 * Pure functions for normalising raw HA statistics data into flat records.
 * Extracted from fetch-ha-stats.js so it can be used server-side.
 */

export interface HaSensor {
  id: string;
  name: string;
  unit: string;
}

export interface HaDerivedSensor {
  name: string;
  formula: string[];
}

export interface StatRecord {
  date: string;
  time: number;
  hour: number;
  dayOfWeek: number;
  sensor: string;
  value: number;
}

export interface HaReading {
  start: number;
  end?: number;
  /** Energy delta over the period — used by the load/PV predictors (total/measurement-as-total sensors). */
  change?: number;
  /** Period mean — present for `measurement` sensors (e.g. cell voltage, temperature). */
  mean?: number;
  min?: number;
  max?: number;
  /** Last reported state in the period — fallback when `mean` is absent. */
  state?: number;
  sum?: number;
}

/**
 * Default ceiling for a single statistics period's energy (Wh).
 *
 * Any per-period value above this is treated as a sensor artifact (an
 * energy-counter reset or jump, e.g. after a firmware/MQTT update) rather than
 * real consumption, and dropped. The cap is well above any plausible slot on a
 * domestic system but far below a counter-reset spike (which can be megawatt-
 * hours). A single such spike would otherwise poison the historical mean and
 * can make the LP infeasible by demanding more load than the grid can supply.
 */
export const MAX_PLAUSIBLE_SLOT_ENERGY_WH = 25_000;

/**
 * Wh per declared sensor unit. HA's recorder returns statistics `change` in the
 * entity's display unit (we request no `units` conversion), so the configured
 * unit must match that display unit; an Enphase Envoy lifetime counter, for
 * one, reports in MWh.
 */
export const WH_PER_UNIT: Readonly<Record<string, number>> = Object.freeze({
  Wh: 1,
  kWh: 1000,
  MWh: 1_000_000,
});

const HOUR_MS = 3_600_000;
const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS);

/** A sensor without a row in this many hours in which others had one is missing, not just late. */
const MISSING_AFTER_HOURS = 24;

/**
 * A sensor is new when no more than this was on its meter before its first row
 * (Wh): what a device can have counted in the factory or before it was added.
 */
const NEW_METER_MAX_WH = 10_000;

/** A sensor of which rows are missing that others do have. */
export interface SensorGap {
  id: string;
  name: string;
  /** The end of the hour of its last row; null when it has no rows at all. */
  sinceMs: number | null;
  /** It has no rows at all, or none for a day (MISSING_AFTER_HOURS). False: a short gap, or one that is over. */
  isMissing: boolean;
}

/**
 * Multiplier from a declared unit to Wh, or null when the unit is not an energy
 * unit we know (callers then fall back to treating the value as Wh, with a warning).
 */
export function whPerUnit(unit: string | undefined): number | null {
  if (typeof unit !== 'string') return null;
  return Object.hasOwn(WH_PER_UNIT, unit.trim()) ? WH_PER_UNIT[unit.trim()] : null;
}

/**
 * Get all unique sensor names present in processed data.
 */
export function getSensorNames(data: StatRecord[]): string[] {
  return [...new Set(data.map(d => d.sensor))];
}

/**
 * Normalise raw HA stats result into flat records.
 */
/**
 * Aggregate 5-minute StatRecords into 15-minute StatRecords.
 * Groups 3 consecutive 5-min readings by flooring each timestamp to
 * the nearest 15-min boundary (UTC). Values (Wh) are summed within
 * each bucket per sensor. Use after postprocess() when HA was fetched
 * with period='5minute'.
 */
export function aggregateTo15Min(records: StatRecord[]): StatRecord[] {
  const buckets = new Map<string, StatRecord>();

  for (const rec of records) {
    const bucketMs = Math.floor(rec.time / (15 * 60 * 1000)) * (15 * 60 * 1000);
    const key = `${bucketMs}|${rec.sensor}`;

    const existing = buckets.get(key);
    if (existing) {
      existing.value += rec.value;
    } else {
      const d = new Date(bucketMs);
      buckets.set(key, {
        date: d.toISOString(),
        time: bucketMs,
        hour: d.getUTCHours(),
        dayOfWeek: d.getUTCDay(),
        sensor: rec.sensor,
        value: rec.value,
      });
    }
  }

  return [...buckets.values()].sort((a, b) => a.time - b.time || a.sensor.localeCompare(b.sensor));
}

/** Every moment for which at least one sensor has a row, in order. */
function rowTimes(rawData: Record<string, HaReading[]>): number[] {
  return [...new Set(Object.values(rawData).flatMap(readings => readings.map(d => d.start)))].sort((a, b) => a - b);
}

/**
 * Did the sensor start to exist with this row, its first? Then neither its own
 * meter (`state`) nor Home Assistant (`sum`) had counted anything before it. The
 * meter of a device that got a new entity, and the sum of a sensor that was
 * silent for longer than the window, say otherwise. No reading: not new.
 */
function isNewMeter({ change, state, sum }: HaReading, multiplier: number): boolean {
  return [state, sum].every(total => typeof total === 'number' && Math.abs(total - (change ?? 0)) * multiplier <= NEW_METER_MAX_WH);
}

/**
 * The hours in which it is unknown what a sensor counted: it has no row although
 * others have. The first row after a gap holds the energy of the whole gap, so
 * that hour is unknown too. Before the first row of a new sensor there was
 * nothing to count, which is 0 and not unknown.
 */
function unknownHours(readings: HaReading[], times: number[], unit: string): Set<number> {
  const own = new Set(readings.map(d => d.start));
  const first = readings[0];
  const fromMs = first && isNewMeter(first, whPerUnit(unit) ?? 1) ? first.start : -Infinity;
  const unknown = new Set<number>();
  let isGap = false;
  for (const time of times) {
    if (time < fromMs) continue;
    if (!own.has(time) || isGap) unknown.add(hourOf(time));
    isGap = !own.has(time);
  }
  return unknown;
}

/**
 * Which of these sensors lack rows that others in `rawData` have. Null when
 * there are no rows at all: then it is Home Assistant that has nothing to say,
 * and nothing is known about the sensors.
 */
export function findSensorGaps(rawData: Record<string, HaReading[]>, sensors: HaSensor[]): SensorGap[] | null {
  const times = rowTimes(rawData);
  if (times.length === 0) return null;
  const hours = [...new Set(times.map(hourOf))];
  return sensors.flatMap(({ id, name, unit }) => {
    const readings = rawData[id] ?? [];
    if (unknownHours(readings, times, unit).size === 0) return [];
    const last = readings.at(-1);
    const missed = last ? hours.filter(hour => hour > hourOf(last.start)).length : Infinity;
    return [{
      id,
      name: name ?? id,
      sinceMs: last ? (hourOf(last.start) + 1) * HOUR_MS : null,
      isMissing: missed >= MISSING_AFTER_HOURS,
    }];
  });
}

export function postprocess(
  rawData: Record<string, HaReading[]>,
  sensors: HaSensor[],
  derived: HaDerivedSensor[],
  { maxSlotEnergyWh = MAX_PLAUSIBLE_SLOT_ENERGY_WH }: { maxSlotEnergyWh?: number } = {},
): StatRecord[] {
  const nameOf = Object.fromEntries(sensors.map(s => [s.id, s.name]));
  const unitOf = Object.fromEntries(sensors.map(s => [s.id, s.unit]));

  const flat = Object.entries(rawData).flatMap(([id, readings]) => {
    const name = nameOf[id] ?? id;
    let multiplier = whPerUnit(unitOf[id]);
    if (multiplier === null) {
      console.warn(
        `[ha-postprocess] ${name} (${id}) has unit ${JSON.stringify(unitOf[id] ?? null)}, not one of `
        + `${Object.keys(WH_PER_UNIT).join('/')}; treating its values as Wh`,
      );
      multiplier = 1;
    }
    return readings.flatMap(d => {
      const value = (d.change ?? 0) * multiplier;
      // Drop implausible spikes (counter resets/jumps) before they reach the
      // merge, derived series, predictor, and validation metrics.
      if (Math.abs(value) > maxSlotEnergyWh) {
        console.warn(
          `[ha-postprocess] dropping implausible ${name} sample at ${new Date(d.start).toISOString()}: ` +
          `${(value / 1000).toFixed(1)} kWh exceeds ${(maxSlotEnergyWh / 1000).toFixed(0)} kWh cap`,
        );
        return [];
      }
      return [{ time: d.start, sensor: name, value }];
    });
  });

  // Merge sensors with the same name (e.g. DSMR tariff 1+2)
  const byTimeAndSensor = new Map<string, number>();
  for (const d of flat) {
    const key = `${d.time}|${d.sensor}`;
    byTimeAndSensor.set(key, (byTimeAndSensor.get(key) ?? 0) + d.value);
  }

  const timestamps = [...new Set(flat.map(d => d.time))].sort((a, b) => a - b);

  // null: unknown, because a sensor has no row (see unknownHours)
  const sensorsByTime = new Map<number, Map<string, number | null>>();
  for (const [key, value] of byTimeAndSensor) {
    const [timeStr, sensor] = key.split('|');
    const time = Number(timeStr);
    if (!sensorsByTime.has(time)) sensorsByTime.set(time, new Map());
    sensorsByTime.get(time)!.set(sensor, value);
  }

  const times = rowTimes(rawData);
  for (const [id, name] of Object.entries(nameOf)) {
    const unknown = unknownHours(rawData[id] ?? [], times, unitOf[id]);
    for (const time of timestamps) {
      if (unknown.has(hourOf(time))) sensorsByTime.get(time)!.set(name ?? id, null);
    }
  }

  // Compute derived series. A term that names no configured sensor, and a sensor
  // that did not exist yet, have no entry and count as 0.
  if (derived.length > 0) {
    for (const time of timestamps) {
      const sensorsMap = sensorsByTime.get(time)!;
      for (const { name, formula } of derived) {
        let value: number | null = 0;
        for (const term of formula) {
          const sign = term[0] === '-' ? -1 : 1;
          const ref = term.slice(1);
          const part = sensorsMap.get(ref);
          if (part === null) {
            value = null;
            break;
          }
          value += sign * (part ?? 0);
        }
        sensorsMap.set(name, value);
      }
    }
  }

  const result: StatRecord[] = [];
  for (const time of timestamps) {
    const date = new Date(time);
    for (const [sensor, value] of sensorsByTime.get(time)!) {
      if (value === null) continue;
      result.push({
        date: date.toISOString(),
        time,
        hour: date.getUTCHours(),
        dayOfWeek: date.getUTCDay(),
        sensor,
        value,
      });
    }
  }

  return result;
}
