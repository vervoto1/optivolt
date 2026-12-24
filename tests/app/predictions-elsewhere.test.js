// @vitest-environment jsdom
// The forms on the Predictions tab save by themselves: two cards with a block of the settings each,
// and the prediction settings. Like the rest of the page they must not undo a change from elsewhere,
// here also one of the auto-selector, which switches the strategy on the server by itself.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { edit, fakeServer, pageHtml } from './settings-pages.js';

const STORED = {
  activeType: 'historical',
  sensors: [{ id: 'sensor.load', name: 'Load' }, { id: 'sensor.ev', name: 'EV' }, { id: 'sensor.pv', name: 'PV' }],
  derived: [{ name: 'Net', formula: ['+Load', '-EV'] }],
  historicalPredictor: { sensor: 'Load', lookbackWeeks: 4, dayFilter: 'all', aggregation: 'median' },
  fixedPredictor: { load_W: 200 },
  temperaturePredictor: { sensor: 'Load', lookbackWeeks: 4, dayFilter: 'all', bins: 3 },
  pvConfig: { latitude: 51, longitude: 4, historyDays: 14, pvSensor: 'PV', pvMode: 'hourly', pvModel: 'clearSkyRatio' },
};

let server;
let listeners; // on the document, which outlives a page here
const $ = (id) => document.getElementById(id);
const bar = () => $('save-status').textContent;
const type = (id, value) => edit($(id), value);
const saved = () => vi.advanceTimersByTimeAsync(700);
function focus(id) {
  $(id).focus();
  expect(document.activeElement).toBe($(id));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  document.documentElement.innerHTML = pageHtml;
  for (const panel of document.querySelectorAll('.panel-hidden')) panel.classList.remove('panel-hidden');
  server = fakeServer({
    adaptiveLearning: { enabled: true, mode: 'auto', minDataDays: 7 },
    predictionAutoSelect: { enabled: true, mode: 'auto', time: '03:30', metric: 'mae', minImprovement_percent: 5, windowDays: 28 },
  }, STORED);
  vi.stubGlobal('fetch', (...args) => server.fetch(...args));
  vi.resetModules();
  listeners = [];
  const add = document.addEventListener.bind(document);
  vi.spyOn(document, 'addEventListener').mockImplementation((...args) => { listeners.push(args); add(...args); });
});

afterEach(() => {
  for (const args of listeners) document.removeEventListener(...args);
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const CARDS = [
  {
    key: 'adaptiveLearning',
    open: async () => (await import('../../app/src/predictions/adaptive-learning.js')).initAdaptiveLearning(),
    fields: { enabled: ['adaptive-enabled', false], mode: ['adaptive-mode', 'suggest'], minDataDays: ['adaptive-min-days', 9] },
  },
  {
    key: 'predictionAutoSelect',
    open: async () => (await import('../../app/src/predictions/auto-select.js')).initAutoSelect(),
    fields: {
      enabled: ['autosel-enabled', false], mode: ['autosel-mode', 'suggest'], time: ['autosel-time', '04:15'],
      metric: ['autosel-metric', 'rmse'], minImprovement_percent: ['autosel-min-improvement', 12.5], windowDays: ['autosel-window-days', 21],
    },
  },
];

describe.each(CARDS)('the card for $key', ({ key, open, fields }) => {
  it('knows every field of the block', () => {
    expect(Object.keys(fields).sort()).toEqual(Object.keys(server.settings[key]).sort());
  });

  const pairs = Object.keys(fields).flatMap((other) => Object.keys(fields).filter((mine) => mine !== other).map((mine) => [other, mine]));
  it.each(pairs)('%s changed elsewhere, %s here: both are stored and shown', async (other, mine) => {
    await open();
    server.elsewhere(key, { [other]: fields[other][1] });
    const expected = { ...server.settings, [key]: { ...server.settings[key], [mine]: fields[mine][1] } };
    type(...fields[mine]);
    await saved();
    expect(server.settings).toEqual(expected);
    const el = $(fields[other][0]);
    expect(el.type === 'checkbox' ? el.checked : el.value).toBe(el.type === 'checkbox' ? fields[other][1] : String(fields[other][1]));
    expect(bar()).toBe('');
  });

  it('stores nothing when the read fails or is refused, and says so', async () => {
    await open();
    const before = structuredClone(server.settings);
    const [[id, value], [id2, value2]] = Object.values(fields);
    server.on = ({ method }) => (method === 'GET' ? 'lost' : undefined);
    type(id, value);
    await saved();
    expect(server.settings).toEqual(before);
    expect(server.posts()).toEqual([]);
    expect(bar()).toBe('Settings not saved: Failed to fetch');
    server.on = () => undefined;
    type(id2, value2);
    await saved();
    expect(Object.values(server.settings[key]).slice(0, 2)).toEqual([value, value2]);
    expect(bar()).toBe('');
  });

  it('sends a field again after an answer that got lost, also when it was set back', async () => {
    await open();
    server.on = ({ method }) => (method === 'POST' ? 'unheard' : undefined);
    type(fields.enabled[0], false);
    await saved();
    expect(server.settings[key].enabled).toBe(false);
    server.on = () => undefined;
    type(fields.enabled[0], true);
    await saved();
    expect(server.settings[key].enabled).toBe(true);
  });

  it('keeps edits made while a save is running, in order', async () => {
    await open();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    server.on = ({ method }) => (method === 'GET' ? gate : undefined);
    type(fields.enabled[0], false);
    await saved();
    type(...fields.mode);
    await saved();
    type(fields.enabled[0], true);
    await saved();
    server.on = () => undefined;
    release();
    await vi.runAllTimersAsync();
    expect(server.settings[key]).toMatchObject({ enabled: true, mode: 'suggest' });
    expect($(fields.enabled[0]).checked).toBe(true);
  });
});

// Answers the first read with what is stored now, but only when released.
function holdFirstRead() {
  let release;
  const late = new Promise((resolve) => { release = resolve; });
  let first = true;
  server.on = ({ method }) => {
    if (method !== 'GET' || !first) return undefined;
    first = false;
    return { late };
  };
  return async () => { release(); await vi.runAllTimersAsync(); };
}

it.each(CARDS)('a save of $key with a slow read does not undo the one after it', async ({ key, open, fields }) => {
  await open();
  const release = holdFirstRead();
  type(fields.enabled[0], false);
  await saved();
  type(...fields.mode);
  await saved();
  await release();
  expect(server.settings[key]).toMatchObject({ enabled: false, mode: 'suggest' });
});

it('a card that could not read its settings stores the default that somebody chooses', async () => {
  server.on = () => 'lost';
  await CARDS[1].open();
  server.on = () => undefined;
  expect($('autosel-window-days').value).toBe('28');
  server.elsewhere('predictionAutoSelect', { windowDays: 21 });
  const expected = { ...server.settings.predictionAutoSelect, windowDays: 28 };
  type('autosel-window-days', '28');
  await saved();
  expect(server.settings.predictionAutoSelect).toEqual(expected);
});

it('a card shows what the server made of a number once the cursor leaves it', async () => {
  await CARDS[1].open();
  focus('autosel-window-days');
  type('autosel-window-days', '5'); // on the way to 50
  await saved();
  expect(server.settings.predictionAutoSelect.windowDays).toBe(14);
  expect($('autosel-window-days').value).toBe('5');
  $('autosel-window-days').blur();
  expect($('autosel-window-days').value).toBe('14');
});

describe('the prediction settings', () => {
  let form;

  // Every field somebody can change, with another value. The sensor belongs to both predictors.
  const FIELDS = {
    sensors: ['pred-sensors', [...STORED.sensors, { id: 'sensor.new', name: 'New' }]],
    derived: ['pred-derived', [{ name: 'Net', formula: ['+Load'] }]],
    activeType: ['pred-active-type', 'fixed'],
    'historicalPredictor.sensor': ['pred-active-sensor', 'EV'],
    'historicalPredictor.lookbackWeeks': ['pred-active-lookback', 6],
    'historicalPredictor.dayFilter': ['pred-active-filter', 'same'],
    'historicalPredictor.aggregation': ['pred-active-agg', 'mean'],
    'fixedPredictor.load_W': ['pred-fixed-load-w', 350],
    'temperaturePredictor.lookbackWeeks': ['pred-temp-lookback', 5],
    'temperaturePredictor.dayFilter': ['pred-temp-filter', 'same'],
    'temperaturePredictor.bins': ['pred-temp-bins', 4],
    'pvConfig.latitude': ['pred-pv-lat', 52.5],
    'pvConfig.longitude': ['pred-pv-lon', 5.5],
    'pvConfig.historyDays': ['pred-pv-history', 30],
    'pvConfig.pvSensor': ['pred-pv-sensor', 'EV'],
    'pvConfig.pvMode': ['pred-pv-mode', 'hybrid'],
    'pvConfig.pvModel': ['pred-pv-model', 'robustLinear'],
  };

  function change(config, field, value) {
    const [key, name] = field.split('.');
    const next = { ...config, [key]: name ? { ...config[key], [name]: value } : value };
    return next;
  }
  const elsewhere = (field, value) => { server.prediction = change(server.prediction, field, value); };
  const text = (value) => (typeof value === 'object' ? JSON.stringify(value) : String(value));

  async function open() {
    form = await import('../../app/src/predictions/config-form.js');
    await form.hydratePredictionForm();
    form.wirePredictionForm({ onForecastAll: () => form.savePredictionFormToServer(), onPvForecast: vi.fn(), onForecastResolutionChange: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
  }

  it('are all in the list above', () => {
    const { isAddon: _a, validationWindow: _v, ...config } = server.prediction;
    const all = Object.entries(config).flatMap(([key, value]) => (Array.isArray(value) || typeof value !== 'object'
      ? [key] : Object.keys(value).map((name) => `${key}.${name}`)));
    expect(all.filter((field) => !(field in FIELDS))).toEqual(['temperaturePredictor.sensor']);
  });

  it.each(Object.keys(FIELDS))('%s changed elsewhere survives a change of each other field, and shows', async (other) => {
    await open();
    const wrong = [];
    for (const [mine, [id, value]] of Object.entries(FIELDS)) {
      if (mine === other) continue;
      server.prediction = structuredClone({ ...server.prediction, ...STORED });
      await form.hydratePredictionForm();
      elsewhere(other, FIELDS[other][1]);
      let expected = change(server.prediction, mine, value);
      if (mine === 'historicalPredictor.sensor') expected = change(expected, 'temperaturePredictor.sensor', value);
      type(id, text(value));
      await saved();
      if (JSON.stringify(server.prediction) !== JSON.stringify(expected)) wrong.push(mine);
      const [shownId, shownValue] = FIELDS[other];
      const shown = $(shownId).value;
      expect(Array.isArray(shownValue) ? JSON.parse(shown) : shown, `${other} after ${mine}`).toEqual(Array.isArray(shownValue) ? shownValue : String(shownValue));
    }
    expect(wrong).toEqual([]);
  });

  it('Run saves without undoing anything', async () => {
    await open();
    elsewhere('pvConfig.latitude', 52.5);
    elsewhere('historicalPredictor.lookbackWeeks', 6);
    const expected = structuredClone(server.prediction);
    $('pred-load-forecast').click();
    await saved();
    expect(server.posts()).toHaveLength(1);
    expect(server.prediction).toEqual(expected);
  });

  it('stores nothing when what is stored cannot be read, and keeps the change for the next save', async () => {
    await open();
    server.on = ({ method }) => (method === 'GET' ? 'lost' : undefined);
    type('pred-pv-lat', '52.5');
    await saved();
    expect(server.posts()).toEqual([]);
    expect($('pred-status').textContent).toBe('Save failed: Failed to fetch');
    server.on = () => undefined;
    elsewhere('pvConfig.longitude', 5.5);
    type('pred-pv-history', '30');
    await saved();
    expect(server.prediction.pvConfig).toEqual({ ...STORED.pvConfig, latitude: 52.5, longitude: 5.5, historyDays: 30 });
  });

  it('a field set back after a read that failed is no change: nothing was sent', async () => {
    await open();
    server.on = ({ method }) => (method === 'GET' ? 'lost' : undefined);
    type('pred-pv-lat', '52.5');
    await saved();
    server.on = () => undefined;
    elsewhere('pvConfig.latitude', 48);
    type('pred-pv-lat', '51');
    type('pred-pv-history', '30');
    await saved();
    expect(server.prediction.pvConfig).toEqual({ ...STORED.pvConfig, latitude: 48, historyDays: 30 });
  });

  it('choosing the sensor that the form falls back to stores it, when the stored one is not in the list', async () => {
    const sensors = [...STORED.sensors, { id: 'sensor.solar', name: 'Solar Generation' }];
    const pvConfig = { ...STORED.pvConfig, pvSensor: 'Gone' };
    server.prediction = { ...server.prediction, sensors, pvConfig };
    await open();
    expect($('pred-pv-sensor').value).toBe('');
    type('pred-pv-history', '30');
    await saved();
    expect(server.prediction.pvConfig).toEqual({ ...pvConfig, historyDays: 30 }); // a neighbour leaves it alone
    type('pred-pv-sensor', 'Solar Generation');
    await saved();
    expect(server.prediction.pvConfig).toEqual({ ...pvConfig, historyDays: 30, pvSensor: 'Solar Generation' });
  });

  it('that sensor can also be the very first thing somebody chooses', async () => {
    const sensors = [...STORED.sensors, { id: 'sensor.solar', name: 'Solar Generation' }];
    const pvConfig = { ...STORED.pvConfig, pvSensor: 'Gone' };
    server.prediction = { ...server.prediction, sensors, pvConfig };
    await open();
    type('pred-pv-sensor', 'Solar Generation');
    await saved();
    expect(server.prediction.pvConfig).toEqual({ ...pvConfig, pvSensor: 'Solar Generation' });
  });

  it('stores nothing when a login page answers the read', async () => {
    await open();
    server.on = ({ method }) => (method === 'GET' ? { ok: true, status: 200, headers: new Headers(), text: async () => '<html>Log in</html>' } : undefined);
    type('pred-pv-lat', '52.5');
    await saved();
    expect(server.posts()).toEqual([]);
    expect($('pred-status').textContent).toMatch(/^Save failed: /);
  });

  it('a strategy edited while a save is running goes with the next one', async () => {
    await open();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    server.on = ({ method }) => (method === 'POST' ? gate : undefined);
    type('pred-active-lookback', '6');
    await saved();
    type('pred-active-agg', 'mean');
    await saved();
    server.on = () => undefined;
    release();
    await vi.runAllTimersAsync();
    expect(server.prediction.historicalPredictor).toEqual({ ...STORED.historicalPredictor, lookbackWeeks: 6, aggregation: 'mean' });
  });

  it('a save with a slow read does not undo the one after it', async () => {
    await open();
    const release = holdFirstRead();
    type('pred-pv-lat', '52.5');
    await saved();
    type('pred-pv-lon', '5.5');
    await saved();
    await release();
    expect(server.prediction.pvConfig).toEqual({ ...STORED.pvConfig, latitude: 52.5, longitude: 5.5 });
  });

  it('a strategy whose save got lost goes with the next save of another field', async () => {
    await open();
    server.on = ({ method }) => (method === 'POST' ? 'lost' : undefined);
    type('pred-active-lookback', '6');
    await saved();
    server.on = () => undefined;
    type('pred-pv-history', '30');
    await saved();
    expect(server.prediction).toMatchObject({ historicalPredictor: { lookbackWeeks: 6 }, pvConfig: { historyDays: 30 } });
  });

  it('a strategy whose save was refused stays marked', async () => {
    await open();
    type('pred-active-lookback', '60');
    await saved();
    expect($('pred-status').textContent).toMatch(/^Save failed: historicalPredictor.lookbackWeeks/);
    type('pred-active-lookback', '6');
    await saved();
    expect(server.prediction.historicalPredictor.lookbackWeeks).toBe(6);
  });

  it('text that is no list yet stays in the field while another one is saved', async () => {
    await open();
    type('pred-sensors', '[{"id": "sensor.lo');
    type('pred-pv-history', '30');
    await saved();
    expect($('pred-sensors').value).toBe('[{"id": "sensor.lo');
    expect(server.prediction).toMatchObject({ sensors: STORED.sensors, pvConfig: { historyDays: 30 } });
  });

  it('the field with the cursor in it is left alone until the cursor leaves it', async () => {
    await open();
    focus('pred-pv-lat');
    elsewhere('pvConfig.latitude', 52.5);
    type('pred-pv-history', '30');
    await saved();
    expect($('pred-pv-lat').value).toBe('51');
    $('pred-pv-lat').blur();
    expect($('pred-pv-lat').value).toBe('52.5');
  });

  it('a field that is left after two answers shows the last one', async () => {
    await open();
    focus('pred-pv-lat');
    for (const [latitude, days] of [[52.5, '30'], [53, '40']]) {
      elsewhere('pvConfig.latitude', latitude);
      type('pred-pv-history', days);
      await saved();
    }
    expect($('pred-pv-lat').value).toBe('51');
    $('pred-pv-lat').blur();
    expect($('pred-pv-lat').value).toBe('53');
  });

  it('a sensor added elsewhere can be chosen, and the chosen ones stay', async () => {
    await open();
    elsewhere('sensors', FIELDS.sensors[1]);
    type('pred-pv-history', '30');
    await saved();
    expect([...$('pred-active-sensor').options].map((option) => option.value)).toContain('New');
    expect([$('pred-active-sensor').value, $('pred-pv-sensor').value]).toEqual(['Load', 'PV']);
  });

  describe('a strategy chosen as a whole', () => {
    const row = { sensor: 'Load', lookbackWeeks: 4, dayFilter: 'all', aggregation: 'median', mae: 1, rmse: 1, mape: 1, n: 9 };

    async function compare(rows) {
      server.on = ({ method, path }) => (method === 'POST' && path === '/predictions/validate'
        ? { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ sensorNames: ['Load'], results: rows }) } : undefined);
      $('pred-run-validation').click();
      await saved();
      expect(document.querySelectorAll('.btn-use')).toHaveLength(rows.length);
    }

    it('Run Comparison does not bring back the strategy the auto-selector replaced', async () => {
      await open();
      const switched = { ...STORED.historicalPredictor, lookbackWeeks: 8, aggregation: 'mean' };
      server.prediction = { ...server.prediction, historicalPredictor: switched };
      elsewhere('pvConfig.latitude', 52.5);
      await compare([row]);
      expect(server.prediction).toMatchObject({ historicalPredictor: switched, pvConfig: { latitude: 52.5 } });
    });

    it('Use stores the whole strategy of the row, also where the form already showed it', async () => {
      await open();
      await compare([row]);
      server.prediction = { ...server.prediction, activeType: 'fixed', historicalPredictor: { sensor: 'EV', lookbackWeeks: 8, dayFilter: 'same', aggregation: 'mean' } };
      elsewhere('pvConfig.latitude', 52.5);
      document.querySelector('.btn-use').click();
      await saved();
      expect(server.prediction).toMatchObject({ activeType: 'historical', historicalPredictor: STORED.historicalPredictor, pvConfig: { latitude: 52.5 } });
    });

    it('Use on a temperature row stores that strategy and leaves the rest', async () => {
      await open();
      await compare([{ type: 'temperature', sensor: 'Load', lookbackWeeks: 4, dayFilter: 'all', bins: 3, mae: 1, rmse: 1, mape: 1, n: 9 }]);
      server.prediction = { ...server.prediction, temperaturePredictor: { sensor: 'EV', lookbackWeeks: 8, dayFilter: 'same', bins: 5 } };
      const fallback = { ...STORED.historicalPredictor, lookbackWeeks: 8 };
      server.prediction = { ...server.prediction, historicalPredictor: fallback };
      elsewhere('pvConfig.latitude', 52.5);
      document.querySelector('.btn-use').click();
      await saved();
      expect(server.prediction).toMatchObject({
        activeType: 'temperature', temperaturePredictor: STORED.temperaturePredictor, historicalPredictor: fallback, pvConfig: { latitude: 52.5 },
      });
      // The fallback it read counts as shown, not as a change on this page.
      elsewhere('historicalPredictor.lookbackWeeks', 12);
      type('pred-active-agg', 'mean');
      await saved();
      expect(server.prediction.historicalPredictor).toEqual({ ...fallback, lookbackWeeks: 12, aggregation: 'mean' });
    });

    it('Apply suggestion stores its three fields, also where the form already showed them, and keeps the sensor', async () => {
      await open();
      server.prediction = { ...server.prediction, activeType: 'fixed', historicalPredictor: { sensor: 'EV', lookbackWeeks: 8, dayFilter: 'same', aggregation: 'mean' } };
      await form.applyStrategyToForm(row);
      expect(server.prediction).toMatchObject({ activeType: 'historical', historicalPredictor: { ...STORED.historicalPredictor, sensor: 'EV' } });
    });

    it('a switch the server reports counts as shown, not as a change on this page', async () => {
      await open();
      const autoSelect = { lookbackWeeks: 8, dayFilter: 'same', aggregation: 'mean' };
      server.prediction = { ...server.prediction, historicalPredictor: { sensor: 'Load', ...autoSelect } };
      server.on = ({ path }) => (path === '/predictions/auto-select/run'
        ? { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ action: 'applied', at: new Date().toISOString(), best: autoSelect }) } : undefined);
      $('autosel-run').click();
      await saved();
      expect($('pred-active-lookback').value).toBe('8');
      elsewhere('historicalPredictor.lookbackWeeks', 12);
      type('pred-active-agg', 'median');
      await saved();
      expect(server.prediction.historicalPredictor).toEqual({ sensor: 'Load', lookbackWeeks: 12, dayFilter: 'same', aggregation: 'median' });
    });
  });

});

// An emptied number field is somebody who is about to type another number (see settings-emptied.test.js).
describe('an emptied number field', () => {
  const NEIGHBOURS = { pred: ['pred-pv-mode', 'hybrid'], adaptive: ['adaptive-mode', 'suggest'], autosel: ['autosel-metric', 'rmse'] };
  let form;
  const before = () => structuredClone({ settings: server.settings, prediction: server.prediction });
  const saves = () => server.requests.filter(({ path }) => path === '/settings' || path === '/predictions/config').map(({ method }) => method);

  async function open(prediction) {
    if (prediction) server.prediction = prediction;
    form = await import('../../app/src/predictions/config-form.js');
    await form.hydratePredictionForm();
    form.wirePredictionForm({ onForecastAll: () => form.savePredictionFormToServer(), onPvForecast: vi.fn(), onForecastResolutionChange: vi.fn() });
    await (await import('../../app/src/predictions/adaptive-learning.js')).initAdaptiveLearning();
    await vi.runAllTimersAsync();
    server.requests.length = 0;
  }
  /** As a browser does it: a changed field fires `change` when it is left. */
  async function leave(id) {
    $(id).dispatchEvent(new Event('change', { bubbles: true }));
    $(id).blur();
    await vi.advanceTimersByTimeAsync(0);
  }

  const numbers = [...pageHtml.matchAll(/<input[^>]*id="((?:pred|adaptive|autosel)-[^"]+)"[^>]*type="number"/g)].map(([, id]) => id);
  it('are all in the list below', () => {
    expect(numbers.sort()).toEqual([
      'adaptive-min-days', 'autosel-min-improvement', 'autosel-window-days', 'pred-active-lookback', 'pred-fixed-load-w',
      'pred-pv-history', 'pred-pv-lat', 'pred-pv-lon', 'pred-temp-bins', 'pred-temp-lookback',
    ]);
  });

  it.each(numbers)('%s: is not saved, and shows the stored number again when it is left', async (id) => {
    server.elsewhere('predictionAutoSelect', { windowDays: 21 }); // not one of the defaults
    await open({ ...server.prediction, historicalPredictor: { ...STORED.historicalPredictor, lookbackWeeks: 6 }, temperaturePredictor: { ...STORED.temperaturePredictor, lookbackWeeks: 5, bins: 4 }, pvConfig: { ...STORED.pvConfig, historyDays: 30 } });
    const [shows, stored, values] = [$(id).value, before(), form.readPredictionFormValues()];
    focus(id);
    type(id, '');
    await saved();
    expect($(id).value).toBe(''); // he is still in it
    expect(form.readPredictionFormValues()).toEqual(values);
    await leave(id);
    expect($(id).value).toBe(shows);
    await saved();
    expect(saves()).toEqual([]);
    expect(before()).toEqual(stored);
    expect([bar(), $('pred-status').textContent]).toEqual(['', '']);

    // Emptied, and then another number, slowly.
    focus(id);
    type(id, '');
    await saved();
    type(id, String(Number(shows) + 1));
    await saved();
    await leave(id);
    await saved();
    expect(JSON.stringify(before())).not.toBe(JSON.stringify(stored));
    expect($(id).value).toBe(String(Number(shows) + 1));

    // Emptied, and then a neighbour.
    const [neighbour, value] = NEIGHBOURS[id.split('-')[0]];
    const next = before();
    type(id, '');
    type(neighbour, value);
    await saved();
    if (id.startsWith('pred')) next.prediction.pvConfig.pvMode = value;
    else if (id.startsWith('adaptive')) next.settings.adaptiveLearning.mode = value;
    else next.settings.predictionAutoSelect.metric = value;
    expect(before()).toEqual(next);
    expect($(id).value).toBe(String(Number(shows) + 1));
  });

  it('comes back with the save when nobody is in it', async () => {
    await open();
    type('pred-pv-history', '');
    type('adaptive-min-days', '');
    await saved();
    expect([$('pred-pv-history').value, $('adaptive-min-days').value]).toEqual(['14', '7']);
    expect(saves()).toEqual([]);
  });

  it('0 is still a number', async () => {
    await open();
    type('pred-fixed-load-w', '0');
    type('pred-pv-lat', '0');
    await saved();
    expect(server.prediction).toMatchObject({ fixedPredictor: { load_W: 0 }, pvConfig: { latitude: 0 } });
  });

  it('digits that were deleted at once are not saved either, also when the field is left before the save', async () => {
    await open();
    focus('pred-pv-history');
    type('pred-pv-history', '1');
    type('pred-pv-history', '');
    await leave('pred-pv-history');
    expect($('pred-pv-history').value).toBe('14');
    await saved();
    expect(saves()).toEqual([]);
  });

  it('chooses no temperature predictor where none is stored', async () => {
    const { temperaturePredictor: _none, ...prediction } = server.prediction;
    await open(prediction);
    type('pred-temp-bins', '');
    type('pred-pv-mode', 'hybrid');
    await saved();
    expect(server.prediction).toEqual({ ...prediction, pvConfig: { ...STORED.pvConfig, pvMode: 'hybrid' } });
    expect($('pred-temp-bins').value).toBe('3');
  });

  it.each([['Run', 'pred-load-forecast'], ['Run Comparison', 'pred-run-validation']])('%s goes on with the stored number, and saves nothing', async (_name, button) => {
    await open();
    const stored = before();
    focus('pred-pv-history');
    type('pred-pv-history', '');
    await leave('pred-pv-history');
    $(button).click();
    await saved();
    expect(saves()).toEqual([]);
    expect(before()).toEqual(stored);
  });

  it('Calibrate uses the stored number of days', async () => {
    await open();
    focus('adaptive-min-days');
    type('adaptive-min-days', '');
    $('adaptive-calibrate').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(server.requests.map(({ path }) => path)).toContain('/plan-accuracy/calibrate?minDataDays=7');
  });

  it.each([
    ['adaptive-min-days', '9', 'lost', '7'], ['adaptive-min-days', '9', 'unheard', '9'], ['pred-pv-history', '30', 'lost', '14'], ['pred-pv-history', '30', 'unheard', '30'],
  ])('%s = %s that got %s: emptied then, it shows the %s that is stored', async (id, value, what, shows) => {
    await open();
    server.on = ({ method, path }) => (method === 'POST' && /settings|config/.test(path) ? what : undefined);
    focus(id);
    type(id, value);
    await saved();
    const stored = before();
    server.on = () => undefined;
    type(id, '');
    await leave(id);
    expect($(id).value).toBe(''); // it can't tell yet
    await saved();
    expect($(id).value).toBe(shows);
    expect(before()).toEqual(stored);
    expect(bar()).toBe('');
  });

  describe.each([
    ['pred-pv-history', '30', '14', () => server.prediction.pvConfig.historyDays],
    ['pred-active-lookback', '8', '4', () => server.prediction.historicalPredictor.lookbackWeeks], // sent only when it was chosen here
    ['adaptive-min-days', '9', '7', () => server.settings.adaptiveLearning.minDataDays],
    ['autosel-window-days', '21', '28', () => server.settings.predictionAutoSelect.windowDays],
  ])('%s emptied and left while its save is under way', (id, value, old, number) => {
    it.each([['is late', value], ['is lost', value], ['never came because the save got lost', old]])('and the answer %s: shows %s, which is stored', async (what, shows) => {
      await open();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const answer = { 'is lost': 'unheard', 'never came because the save got lost': 'lost' }[what] ?? { late: gate };
      server.on = ({ method }) => (method === 'POST' ? gate.then(() => answer) : undefined);
      focus(id);
      type(id, value);
      await saved();
      type(id, '');
      await leave(id);
      expect($(id).value).toBe(''); // it can't tell yet
      await saved();
      server.on = () => undefined;
      release();
      await vi.runAllTimersAsync();
      expect([$(id).value, String(number())]).toEqual([shows, shows]);
      // And an older number does not go along with a later change.
      const [neighbour, other] = NEIGHBOURS[id.split('-')[0]];
      type(neighbour, other);
      await saved();
      expect([$(id).value, String(number())]).toEqual([shows, shows]);
    });
  });

  it('ends a number that was refused', async () => {
    await open();
    focus('pred-temp-bins');
    type('pred-temp-bins', '99');
    await saved();
    expect($('pred-status').textContent).toMatch(/^Save failed: temperaturePredictor.bins/);
    type('pred-temp-bins', '');
    await leave('pred-temp-bins');
    expect($('pred-temp-bins').value).toBe('3');
    server.requests.length = 0;
    await saved();
    expect(saves()).toEqual([]);
  });
});
