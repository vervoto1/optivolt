/**
 * When a sensor behind the load or PV forecast has no data: the forecast that
 * cannot be made without it is refused (MissingSensorError), so that the caller
 * keeps the last good one, and the owner is told which sensor it is.
 */
import type { SensorGap } from '../../lib/ha-postprocess.ts';
import { HttpError } from '../http-errors.ts';
import type { Settings } from '../types.ts';
import { at } from './ha-notify.ts';
import { createOwnerAlarm } from './owner-alarm.ts';

export type MissingSensor = Omit<SensorGap, 'isMissing'>;

/** The gaps to tell the owner about; null when nothing is known. */
export function missingSensorsOf(gaps: SensorGap[] | null): MissingSensor[] | null {
  return gaps && gaps.filter(gap => gap.isMissing).map(({ id, name, sinceMs }) => ({ id, name, sinceMs }));
}

/** For a forecast result: only there when there is something to say, so that a forecast from complete data looks as it always did. */
export function missingSensorsField(gaps: SensorGap[] | null): { missingSensors?: MissingSensor[] | null } {
  const missingSensors = missingSensorsOf(gaps);
  return missingSensors?.length === 0 ? {} : { missingSensors };
}

/** No forecast: there are hours of which nothing is known, because of these sensors. */
export class MissingSensorError extends HttpError {
  readonly missingSensors: MissingSensor[];

  constructor(what: 'load' | 'PV', gaps: SensorGap[]) {
    const sensors = gaps.map(({ id, name }) => `${name} (${id})`).join(', ');
    super(422, `No ${what} forecast: Home Assistant has too little data from ${sensors}`);
    this.missingSensors = missingSensorsOf(gaps)!;
  }
}

/** How a forecast ended. */
export type ForecastOutcome = PromiseSettledResult<{ missingSensors?: MissingSensor[] | null } | null>;

/** Null when nothing is known: the forecast failed for another reason, or Home Assistant had no rows for any sensor. */
function missingIn(outcome: ForecastOutcome): MissingSensor[] | null {
  if (outcome.status === 'rejected') return outcome.reason instanceof MissingSensorError ? outcome.reason.missingSensors : null;
  return outcome.value?.missingSensors === undefined ? [] : outcome.value.missingSensors;
}

const NOT_MADE: ForecastOutcome = { status: 'fulfilled', value: null };
const updateAlarm = createOwnerAlarm('sensor-alarm', 'optivolt_sensor_alarm');

/** After every forecast run. Only a forecast that OptiVolt plans with counts. Never rejects. */
export function updateSensorAlarm(settings: Settings, load = NOT_MADE, pv = NOT_MADE): Promise<void> {
  const { dataSources } = settings;
  const perForecast = [
    dataSources.load === 'api' ? missingIn(load) : [],
    dataSources.pv === 'api' ? missingIn(pv) : [],
  ];
  const missing = [...new Map(perForecast.flatMap(sensors => sensors ?? []).map(sensor => [sensor.id, sensor])).values()];
  if (missing.length > 0) return updateAlarm(settings, newsAbout(missing));
  return updateAlarm(settings, perForecast.includes(null) ? null : 'over');
}

function newsAbout(missing: MissingSensor[]) {
  return {
    about: missing.map(({ id }) => id).sort().join(),
    title: `OptiVolt: no data from ${[...new Set(missing.map(({ name }) => name))].join(', ')}`,
    message: [
      ...missing.map(({ id, name, sinceMs }) => (sinceMs === null
        ? `Home Assistant has no data at all from ${name} (${id}): it was renamed or removed, or added less than an hour ago.`
        : `Home Assistant has no data from ${name} (${id}) since ${at(sinceMs)}.`)),
      'The forecast leaves out the hours without it. When too few are left, OptiVolt goes on with the last good forecast, and has no plan once that ends.',
      'Check the sensor in Home Assistant. If it has a new entity id, enter that in Settings, Power settings, Sensors.',
    ].join(' '),
  };
}
