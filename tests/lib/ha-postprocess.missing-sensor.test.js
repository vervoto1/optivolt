/** What a formula over several sensors makes of hours in which one of them has no row. */
import { describe, expect, it, vi } from 'vitest';
import { findSensorGaps, postprocess } from '../../lib/ha-postprocess.ts';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 0);
const DAYS = 3;

const sensors = [
  { id: 'sensor.import_t1', name: 'Grid Import', unit: 'kWh' },
  { id: 'sensor.import_t2', name: 'Grid Import', unit: 'kWh' },
  { id: 'sensor.solar', name: 'Solar', unit: 'kWh' },
  { id: 'sensor.car', name: 'Car', unit: 'kWh' },
];
const derived = [
  { name: 'Total', formula: ['+Solar', '+Grid Import'] },
  { name: 'House', formula: ['+Total', '-Car'] },
];

/** An hourly row as Home Assistant sends it: `state` is the meter, `sum` what Home Assistant counted since it knows the sensor. */
const row = (hour, change, { state = 5000 + hour * change, sum = 700 + hour * change } = {}) => ({ start: T0 + hour * HOUR, change, state, sum });
const rows = (change, keep = () => true) => Array.from({ length: DAYS * 24 }, (_, h) => row(h, change)).filter((_, h) => keep(h));
const complete = () => ({
  'sensor.import_t1': rows(1),
  'sensor.import_t2': rows(0.5),
  'sensor.solar': rows(2),
  'sensor.car': rows(0.25),
});
/** The complete history, but with other rows for one sensor. */
const withRows = (id, readings) => ({ ...complete(), [id]: readings });

const valuesOf = (raw, name, formulas = derived) => new Map(postprocess(raw, sensors, formulas)
  .filter(d => d.sensor === name)
  .map(d => [(d.time - T0) / HOUR, d.value]));
const hoursOf = (raw, name) => [...valuesOf(raw, name).keys()];
const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);
const ALL = range(0, DAYS * 24);

describe('an hour in which a sensor has no row while others have', () => {
  it('has no result for any formula that needs the sensor, also through another formula', () => {
    const raw = withRows('sensor.solar', rows(2, h => h < 30));
    expect(hoursOf(raw, 'Total')).toEqual(range(0, 30));
    expect(hoursOf(raw, 'House')).toEqual(range(0, 30));
    expect(valuesOf(raw, 'House').get(10)).toBe(3250);
  });

  it('leaves formulas without that sensor alone', () => {
    const raw = withRows('sensor.car', rows(0.25, h => h < 30));
    expect(hoursOf(raw, 'Total')).toEqual(ALL);
    expect(hoursOf(raw, 'House')).toEqual(range(0, 30));
  });

  it('makes the sum of two sensors with one name unknown when either of them is missing', () => {
    for (const id of ['sensor.import_t1', 'sensor.import_t2']) {
      const raw = withRows(id, rows(1, h => h < 30));
      expect(hoursOf(raw, 'Grid Import')).toEqual(range(0, 30));
      expect(hoursOf(raw, 'House')).toEqual(range(0, 30));
    }
  });

  it('has no result at all when the sensor has no rows at all, as after a rename', () => {
    for (const raw of [withRows('sensor.solar', []), (({ 'sensor.solar': _gone, ...rest }) => rest)(complete())]) {
      expect(hoursOf(raw, 'House')).toEqual([]);
      expect(hoursOf(raw, 'Grid Import')).toEqual(ALL);
    }
  });

  it('is nothing special when no sensor has a row: Home Assistant was away', () => {
    const raw = Object.fromEntries(Object.entries(complete()).map(([id, all]) => [id, all.filter((_, h) => h < 20 || h >= 40)]));
    expect(hoursOf(raw, 'House')).toEqual([...range(0, 20), ...range(40, 72)]);
    expect(valuesOf(raw, 'House').get(40)).toBe(3250);
  });

  it('takes the first hour after it along: that row holds the energy of the whole gap', () => {
    const back = rows(2, h => h < 20 || h >= 25);
    back[20].change = 12;
    expect(hoursOf(withRows('sensor.solar', back), 'House')).toEqual([...range(0, 20), ...range(26, 72)]);
  });

  it('is unknown as a whole when only five minutes of it are missing', () => {
    const fiveMinutes = (keep = () => true) => Array.from({ length: 48 }, (_, i) => i).filter(keep)
      .map(i => ({ start: T0 + i * 5 * 60_000, change: 0.1, state: 5000, sum: 700 }));
    const raw = Object.fromEntries(sensors.map(({ id }) => [id, fiveMinutes()]));
    raw['sensor.solar'] = fiveMinutes(i => i !== 14);
    const times = [...valuesOf(raw, 'House').keys()];
    expect(times.length).toBe(36);
    expect(times.some(h => h >= 1 && h < 2)).toBe(false);
  });
});

describe('what stays as it was', () => {
  it('a term that names no configured sensor counts as 0', () => {
    const formulas = [{ name: 'House', formula: ['+Solar', '+Grid Import', '-Heat Pump'] }];
    expect(valuesOf(complete(), 'House', formulas).get(5)).toBe(3500);
  });

  it('a formula used before it is defined counts as 0', () => {
    expect(valuesOf(complete(), 'House', [derived[1], derived[0]]).get(5)).toBe(-250);
  });

  it('a row that is dropped as impossible is a row: that term counts as 0', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const raw = complete();
    raw['sensor.car'][7] = row(7, 4000);
    expect(valuesOf(raw, 'House').get(7)).toBe(3500);
    expect(hoursOf(raw, 'House')).toEqual(ALL);
    warn.mockRestore();
  });

  it('records keep their order', () => {
    const names = postprocess(complete(), sensors, derived).slice(0, 5).map(d => d.sensor);
    expect(names).toEqual(['Grid Import', 'Solar', 'Car', 'Total', 'House']);
  });
});

describe('a sensor whose first row is inside the window', () => {
  const from48 = (over) => rows(0.25, h => h >= 48).map((r, i) => (i === 0 ? { ...r, ...over } : r));

  it('counts as 0 before that row when its meter started there: it did not exist', () => {
    const raw = withRows('sensor.car', from48({ state: 0.3, sum: 0.25 }));
    expect(hoursOf(raw, 'House')).toEqual(ALL);
    expect(valuesOf(raw, 'House').get(10)).toBe(3500);
    expect(valuesOf(raw, 'House').get(50)).toBe(3250);
  });

  it('is unknown after a later gap all the same', () => {
    const raw = withRows('sensor.car', from48({ state: 0.3, sum: 0.25 }).filter(r => r.start < T0 + 60 * HOUR));
    expect(hoursOf(raw, 'House')).toEqual(range(0, 60));
  });

  it.each([
    ['its meter had been counting before: an existing device behind a new entity', { state: 5321, sum: 0.25 }],
    ['Home Assistant had counted it before: back after a silence longer than the window', { state: 0.3, sum: 812 }],
    ['Home Assistant sends no meter reading', { state: null, sum: 0.25 }],
    ['Home Assistant sends no sum', { state: 0.3, sum: undefined }],
  ])('is unknown before that row when %s', (_why, over) => {
    // Its first row can hold the energy of the hours before, so that hour is unknown too.
    expect(hoursOf(withRows('sensor.car', from48(over)), 'House')).toEqual(range(49, 72));
  });

  it('judges the meter in the unit of the sensor', () => {
    const inMwh = sensors.map(s => (s.id === 'sensor.car' ? { ...s, unit: 'MWh' } : s));
    const hours = (state) => postprocess(withRows('sensor.car', from48({ change: 0, state, sum: 0 })), inMwh, derived)
      .filter(d => d.sensor === 'House').length;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(hours(0.005)).toBe(72); // 5 kWh
    expect(hours(5)).toBeLessThan(24); // 5000 kWh
    warn.mockRestore();
  });
});

describe('a sensor with an incomplete configuration', () => {
  const nameless = [{ id: 'sensor.a', unit: 'kWh' }, { id: 'sensor.b', name: 'B', unit: 'kWh' }];

  it('goes by its entity id when it has no name', () => {
    const raw = { 'sensor.a': rows(1, h => h < 10), 'sensor.b': rows(1) };
    const sum = postprocess(raw, nameless, [{ name: 'Sum', formula: ['+sensor.a', '+B'] }]).filter(d => d.sensor === 'Sum');
    expect(sum.map(d => d.value)).toEqual(Array(10).fill(2000));
    expect(findSensorGaps(raw, nameless)).toEqual([{ id: 'sensor.a', name: 'sensor.a', sinceMs: T0 + 10 * HOUR, isMissing: true }]);
  });

  it('is judged in Wh when its unit is not known, as its values are', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const odd = [{ id: 'sensor.a', name: 'A', unit: 'W' }, nameless[1]];
    const from = (state) => ({ 'sensor.a': [row(5, null, { state, sum: 0 }), ...rows(1, h => h > 5)], 'sensor.b': rows(1) });
    expect(findSensorGaps(from(9_000), odd)).toEqual([]);
    expect(findSensorGaps(from(11_000), odd)).toHaveLength(1);
    expect(postprocess(from(9_000), odd, [{ name: 'Sum', formula: ['+A', '+B'] }]).filter(d => d.sensor === 'Sum')).toHaveLength(72);
    warn.mockRestore();
  });
});

describe('findSensorGaps', () => {
  const gap = (id, sinceHour, isMissing) => ({
    id, name: sensors.find(s => s.id === id).name, sinceMs: sinceHour === null ? null : T0 + sinceHour * HOUR, isMissing,
  });

  it('finds nothing in a complete history', () => {
    expect(findSensorGaps(complete(), sensors)).toEqual([]);
  });

  it('knows nothing when Home Assistant has no rows for any sensor', () => {
    expect(findSensorGaps({}, sensors)).toBeNull();
    expect(findSensorGaps({ 'sensor.solar': [] }, sensors)).toBeNull();
  });

  it('calls a sensor missing once others had a row in 24 hours in which it had none', () => {
    expect(findSensorGaps(withRows('sensor.solar', rows(2, h => h < 49)), sensors)).toEqual([gap('sensor.solar', 49, false)]);
    expect(findSensorGaps(withRows('sensor.solar', rows(2, h => h < 48)), sensors)).toEqual([gap('sensor.solar', 48, true)]);
  });

  it('calls a sensor without any row missing at once', () => {
    const { 'sensor.solar': _gone, ...without } = complete(); // Home Assistant leaves it out of its answer
    for (const raw of [without, { ...without, 'sensor.solar': [] }]) {
      expect(findSensorGaps(raw, sensors)).toEqual([gap('sensor.solar', null, true)]);
    }
  });

  it('does not count hours in which Home Assistant itself was away', () => {
    const raw = Object.fromEntries(Object.entries(complete()).map(([id, all]) => [id, all.filter((_, h) => h < 10 || h >= 60)]));
    raw['sensor.solar'] = raw['sensor.solar'].filter(r => r.start < T0 + 10 * HOUR);
    expect(findSensorGaps(raw, sensors)).toEqual([gap('sensor.solar', 10, false)]);
  });

  it('a sensor that came back is no longer missing, but its gap is still there', () => {
    expect(findSensorGaps(withRows('sensor.solar', rows(2, h => h < 10 || h >= 71)), sensors)).toEqual([gap('sensor.solar', 72, false)]);
  });

  it('a new sensor has no gap', () => {
    const raw = withRows('sensor.car', [row(48, 0.2, { state: 0.2, sum: 0.2 }), ...rows(0.25, h => h > 48)]);
    expect(findSensorGaps(raw, sensors)).toEqual([]);
  });

  it('judges only the sensors it is asked about, against the rows of all', () => {
    const raw = withRows('sensor.solar', []);
    expect(findSensorGaps(raw, [sensors[0]])).toEqual([]);
    expect(findSensorGaps(raw, [sensors[2]])).toEqual([gap('sensor.solar', null, true)]);
  });
});
