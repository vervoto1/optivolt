/** The load and PV forecast when a sensor of their formula has no data, on the real postprocessing and predictors. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../api/services/ha-client.ts');
vi.mock('../../../api/services/open-meteo-client.ts');

import { fetchHaStats } from '../../../api/services/ha-client.ts';
import {
  fetchArchiveIrradiance, fetchExtendedForecastIrradiance, fetchForecastIrradiance, fetchTemperatureSeries,
} from '../../../api/services/open-meteo-client.ts';
import { runForecast, runValidation, scoreStrategies } from '../../../api/services/load-prediction-service.ts';
import { runPvForecast } from '../../../api/services/pv-prediction-service.ts';
import { MissingSensorError } from '../../../api/services/sensor-alarm.ts';
import { DAY, HOUR, derived, energyStats, sensors } from '../helpers/energy-house.js';

const NOW = Date.parse('2026-12-10T14:20:00.000Z');
const THIS_HOUR = Math.floor(NOW / HOUR) * HOUR;
const config = {
  haUrl: 'ws://ha:8123/api/websocket',
  haToken: 'token',
  sensors,
  derived,
  activeType: 'historical',
  historicalPredictor: { sensor: 'Load without car', lookbackWeeks: 4, dayFilter: 'all', aggregation: 'median' },
  temperaturePredictor: { sensor: 'Load without car', lookbackWeeks: 4, dayFilter: 'all', bins: 2 },
  pvConfig: { latitude: 52, longitude: 5, historyDays: 30, pvSensor: 'Solar', pvMode: 'hourly' },
};
const predictor = (over) => ({ ...config, historicalPredictor: { ...config.historicalPredictor, ...over } });

let lost;
const silentFor = (days, ...ids) => (id, ms) => ids.includes(id) && ms >= THIS_HOUR - days * DAY;
const never = (...ids) => (id) => ids.includes(id);
const missing = (id, sinceMs) => ({ id, name: sensors.find(s => s.id === id).name, sinceMs });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  vi.resetAllMocks();
  lost = () => false;
  fetchHaStats.mockImplementation(async ({ entityIds, startTime }) => energyStats(entityIds, Date.parse(startTime), NOW, lost));
  for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The house uses 500 W, and 1000 W between 16:00 and 20:00 UTC: is that what is forecast? */
function expectTheHouse({ start, values }) {
  expect(values.length).toBeGreaterThan(96);
  values.forEach((value, i) => {
    const hour = new Date(Date.parse(start) + i * 15 * 60_000).getUTCHours();
    expect(value).toBeCloseTo(hour >= 16 && hour < 20 ? 1000 : 500, 6);
  });
}

describe('the load forecast', () => {
  it('says nothing about sensors when all have their data', async () => {
    const result = await runForecast(config);
    expectTheHouse(result.forecast);
    expect(result).not.toHaveProperty('missingSensors');
  });

  it.each(sensors.map(s => s.id))('is made from the hours that are there while %s is silent, and names it', async (id) => {
    for (const aggregation of ['median', 'mean']) {
      for (const days of [1, 3, 7, 14, 20]) {
        lost = silentFor(days, id);
        const result = await runForecast(predictor({ aggregation }));
        expectTheHouse(result.forecast);
        expect(result.missingSensors).toEqual([missing(id, THIS_HOUR - days * DAY)]);
      }
    }
  });

  it.each(sensors.map(s => s.id))('is refused, naming the sensor, when %s has no data at all', async (id) => {
    lost = never(id);
    const error = await runForecast(config).catch(err => err);
    expect(error).toBeInstanceOf(MissingSensorError);
    expect(error.message).toContain(id);
    expect(error.message).toContain(missing(id).name);
    expect(error.missingSensors).toEqual([missing(id, null)]);
  });

  it('is refused when the sensor was silent for the whole lookback', async () => {
    lost = silentFor(28, 'sensor.battery_discharged');
    const error = await runForecast(config).catch(err => err);
    expect(error.missingSensors).toEqual([missing('sensor.battery_discharged', THIS_HOUR - 28 * DAY)]);
  });

  it('a short gap is no missing sensor', async () => {
    lost = silentFor(23 / 24, 'sensor.battery_discharged');
    const result = await runForecast(config);
    expectTheHouse(result.forecast);
    expect(result).not.toHaveProperty('missingSensors');
  });

  it.each(['mean', 'median'])('is right after the sensor came back, also with a %s over a week', async (aggregation) => {
    lost = (id, ms) => id === 'sensor.battery_discharged' && ms >= THIS_HOUR - 6 * DAY && ms < THIS_HOUR - 4 * DAY;
    const result = await runForecast(predictor({ lookbackWeeks: 1, aggregation }));
    expectTheHouse(result.forecast);
    expect(result).not.toHaveProperty('missingSensors');
  });

  it('takes the other days for an hour that its own days do not know, never 0 W', async () => {
    // Thursday; the only day of 1w/same for tomorrow is last Friday.
    lost = (id, ms) => id === 'sensor.battery_discharged' && Math.floor(ms / DAY) === Math.floor(NOW / DAY) - 6;
    expectTheHouse((await runForecast(predictor({ lookbackWeeks: 1, dayFilter: 'same' }))).forecast);
  });

  it('an entity that has replaced another one a few hours ago gives no forecast yet, and is no missing sensor', async () => {
    lost = (id, ms) => id === 'sensor.battery_discharged' && ms < THIS_HOUR - 5 * HOUR;
    const error = await runForecast(config).catch(err => err);
    expect(error).toBeInstanceOf(MissingSensorError);
    expect(error.message).toContain('Battery Discharge (sensor.battery_discharged)');
    expect(error.missingSensors).toEqual([]);
  });

  it('is what it was when Home Assistant has nothing for any sensor', async () => {
    lost = () => true;
    const result = await runForecast(config);
    expect(result.forecast.values.every(v => v === 0)).toBe(true);
    expect(result.missingSensors).toBeNull();
  });

  it('past the published prices ends where nothing is known, as for any gap', async () => {
    lost = silentFor(26, 'sensor.battery_discharged');
    const { forecast, truncatedAt } = await runForecast({ ...config, extendedHorizon: { mode: 'on', extraDays: 3 } });
    expect(truncatedAt).toBeDefined();
    expectTheHouse(forecast);
  });

  it('a fixed load does not need the sensors', async () => {
    lost = never('sensor.battery_discharged');
    const result = await runForecast({ ...config, activeType: 'fixed', fixedPredictor: { load_W: 300 } });
    expect(new Set(result.forecast.values)).toEqual(new Set([300]));
    expect(result).not.toHaveProperty('missingSensors');
  });
});

describe('the load forecast by temperature', () => {
  const byTemperature = (over) => ({ ...config, activeType: 'temperature', ...over });
  /** Hourly temperatures for 60 days back and 4 ahead; `known(ms)` leaves days out. */
  const temperatures = (known = () => true) => Array.from({ length: 64 * 24 }, (_, i) => NOW - 60 * DAY + i * HOUR)
    .filter(known).map(time => ({ time, temp_C: 5 + 5 * Math.sin(time / DAY) }));

  it('is made from the days that are there, and names the sensor', async () => {
    fetchTemperatureSeries.mockResolvedValue(temperatures());
    lost = silentFor(3, 'sensor.solar_roof');
    const result = await runForecast(byTemperature());
    expectTheHouse(result.forecast);
    expect(result.missingSensors).toEqual([missing('sensor.solar_roof', THIS_HOUR - 3 * DAY)]);
  });

  it('is refused when the sensor has no data at all', async () => {
    fetchTemperatureSeries.mockResolvedValue(temperatures());
    lost = never('sensor.solar_roof');
    await expect(runForecast(byTemperature())).rejects.toBeInstanceOf(MissingSensorError);
  });

  it('is refused when the historical predictor has to fill hours that nobody knows', async () => {
    // No temperature for tomorrow, and the historical predictor uses a series that is not there.
    fetchTemperatureSeries.mockResolvedValue(temperatures(ms => ms < NOW + 6 * HOUR));
    lost = never('sensor.car_charger');
    const byOther = byTemperature({ temperaturePredictor: { ...config.temperaturePredictor, sensor: 'Total Load' } });
    const error = await runForecast(byOther).catch(err => err);
    expect(error).toBeInstanceOf(MissingSensorError);
    expect(error.missingSensors).toEqual([missing('sensor.car_charger', null)]);
  });
});

describe('the comparison and the automatic selection', () => {
  const window = { start: new Date(THIS_HOUR - 7 * DAY).toISOString(), end: new Date(THIS_HOUR).toISOString() };

  it('score only the hours in which every sensor of the formula had data', async () => {
    lost = silentFor(2, 'sensor.battery_discharged');
    const strategies = [{ sensor: 'Load without car', lookbackWeeks: 2, dayFilter: 'all', aggregation: 'mean' }];
    const [score] = await scoreStrategies(config, strategies, window);
    expect(score.n).toBe(5 * 24);
    expect(score.mae).toBeCloseTo(0, 6);
  });

  it('compare the series that can be worked out, and leave the others out', async () => {
    lost = never('sensor.car_charger');
    const { sensorNames } = await runValidation({ ...config, pvConfig: undefined, validationWindow: window });
    expect(sensorNames).toContain('Total Load');
    expect(sensorNames).not.toContain('Load without car');
    expect(sensorNames).not.toContain('Car');
  });
});

describe('the PV forecast', () => {
  const sun = (ms) => (new Date(ms).getUTCHours() >= 8 && new Date(ms).getUTCHours() < 16 ? 400 : 0);
  const irradiance = (fromMs, hours) => Array.from({ length: hours }, (_, i) => fromMs + i * HOUR)
    .map(time => ({ time, hour: new Date(time).getUTCHours(), ghi_W_per_m2: sun(time), intervalMinutes: 60 }));

  beforeEach(() => {
    fetchArchiveIrradiance.mockResolvedValue(irradiance(THIS_HOUR - 30 * DAY, 30 * 24));
    fetchForecastIrradiance.mockResolvedValue(irradiance(THIS_HOUR, 48));
  });

  it('is made from the days that are there, and names the sensor', async () => {
    const complete = await runPvForecast(config);
    expect(complete).not.toHaveProperty('missingSensors');
    expect(Math.max(...complete.forecast.values)).toBeGreaterThan(0);
    lost = silentFor(10, 'sensor.solar_roof');
    const result = await runPvForecast(config);
    expect(result.forecast).toEqual(complete.forecast);
    expect(result.missingSensors).toEqual([missing('sensor.solar_roof', THIS_HOUR - 10 * DAY)]);
  });

  it.each([
    ['has no data at all', never('sensor.solar_roof'), [missing('sensor.solar_roof', null)]],
    ['has data of a part of the day only', (id, ms) => id === 'sensor.solar_roof' && ms < THIS_HOUR - 6 * HOUR, []],
  ])('is refused when a sensor of it %s', async (_what, gone, expected) => {
    lost = gone;
    const error = await runPvForecast(config).catch(err => err);
    expect(error).toBeInstanceOf(MissingSensorError);
    expect(error.message).toContain('Solar Roof (sensor.solar_roof)');
    expect(error.missingSensors).toEqual(expected);
  });

  it('asks Open-Meteo no second time when it is refused', async () => {
    const retryExtension = vi.fn();
    fetchExtendedForecastIrradiance.mockResolvedValue({ records: irradiance(THIS_HOUR, 48), nullTimes: [], extensionError: 'busy', retryExtension });
    lost = never('sensor.solar_roof');
    await expect(runPvForecast({ ...config, extendedHorizon: { mode: 'on' } })).rejects.toBeInstanceOf(MissingSensorError);
    expect(retryExtension).not.toHaveBeenCalled();
  });

  it('does not care about a sensor it does not use', async () => {
    lost = never('sensor.battery_discharged', 'sensor.car_charger');
    await expect(runPvForecast(config)).resolves.not.toHaveProperty('missingSensors');
  });

  it('is what it was when Home Assistant has nothing for any sensor', async () => {
    lost = () => true;
    const result = await runPvForecast(config);
    expect(result.forecast.values.every(v => v === 0)).toBe(true);
    expect(result.missingSensors).toBeNull();
  });
});
