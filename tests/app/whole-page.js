// The real page (index.html + main.js, all tabs) on a server that validates and stores as the real one,
// for tests of what happens after an edit. Only fetch, the canvas and Chart.js are faked, and the clock.
import { afterEach, beforeEach, vi } from 'vitest';
import { fakeServer, pageHtml } from './settings-pages.js';

const PREDICTION = {
  activeType: 'historical',
  sensors: [{ id: 'sensor.load', name: 'Load' }, { id: 'sensor.pv', name: 'PV' }],
  derived: [],
  historicalPredictor: { sensor: 'Load', lookbackWeeks: 6, dayFilter: 'all', aggregation: 'median' },
  fixedPredictor: { load_W: 200 },
  temperaturePredictor: { sensor: 'Load', lookbackWeeks: 5, dayFilter: 'all', bins: 4 },
  pvConfig: { latitude: 51, longitude: 4, historyDays: 30, pvSensor: 'PV', pvMode: 'hourly', pvModel: 'clearSkyRatio' },
};

export const $ = (id) => document.getElementById(id);
export const pass = (ms) => vi.advanceTimersByTimeAsync(ms);

/**
 * Sets such a page up for each test of a file. `server` is the one of the test that runs, `answers`
 * maps paths to what else the server says: a body, or a function that gives one. `outliving` lists what
 * was sent so that it goes on when the page is gone.
 */
export function useWholePage(settings) {
  const page = { server: null, answers: {}, outliving: [] };
  let listeners; // on the document and the window, which outlive a page here

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-24T09:00:00Z') });
    for (const method of ['error', 'warn']) vi.spyOn(console, method).mockImplementation(() => {});
    vi.stubGlobal('Chart', class { update() {} destroy() {} });
    HTMLCanvasElement.prototype.getContext = function getContext() { return { canvas: this }; };
    listeners = [];
    for (const target of [document, window]) {
      const add = target.addEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((...args) => { listeners.push([target, args]); add(...args); });
    }
    page.server = fakeServer(settings, structuredClone(PREDICTION));
    page.outliving = [];
    page.answers = { '/calculate': { solverStatus: 'Optimal', rows: [], summary: {} } };
    vi.stubGlobal('fetch', async (url, init) => {
      const path = url.replace(/^\./, '');
      if (init.keepalive) page.outliving.push(JSON.parse(init.body));
      if (path === '/settings' || path === '/predictions/config') return page.server.fetch(url, init);
      page.server.requests.push({ method: init.method, path });
      const answer = page.answers[path];
      return new Response(JSON.stringify((typeof answer === 'function' ? await answer() : answer) ?? {}));
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    for (const [target, args] of listeners) target.removeEventListener(...args);
    document.documentElement.innerHTML = '<head></head><body></body>';
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** Opens it with every tab showing. `loading`: what somebody does before the page has its settings. */
  page.open = async (loading = () => {}) => {
    document.documentElement.innerHTML = pageHtml.replace(/<script\b[^]*?<\/script>/g, '');
    vi.resetModules();
    await import('../../app/main.js');
    loading();
    await pass(1000);
    $('tab-predictions').click();
    await pass(2000);
    // jsdom gives no focus to a field that is not shown.
    for (const name of ['panel-hidden', 'hidden']) for (const el of document.querySelectorAll(`.${name}`)) el.classList.remove(name);
    page.server.requests.length = 0;
  };
  /** The requests that save something or make a plan, in order. */
  page.sent = () => page.server.requests.filter(({ method, path }) => method === 'POST' && /^\/(settings|predictions\/config|calculate)$/.test(path)).map(({ path }) => path);
  page.stored = () => structuredClone({ settings: page.server.settings, prediction: page.server.prediction });
  return page;
}

/** Every number field of the page that holds a number, and "Current levels". Not the dialog of a forecast adjustment. */
export const numberFields = () => [...document.querySelectorAll('input[type="number"], [data-number-list]')]
  .filter((el) => el.id && el.id !== 'forecast-adjustment-watts' && el.value !== '' && !el.disabled);
