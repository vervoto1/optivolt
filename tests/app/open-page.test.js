// @vitest-environment jsdom
// The real page (index.html + main.js) left open while the server makes new
// plans. Only fetch, the canvas and Chart.js are faked.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HTML = readFileSync('app/index.html', 'utf8');
const NOW = Date.parse('2026-12-24T09:00:00Z');
const MINUTE = 60_000;
const SLOT = 15 * MINUTE;

class FakeChart {
  static open = new Set();
  constructor(ctx, config) {
    this.canvas = ctx.canvas;
    this.config = config;
    FakeChart.open.add(this);
  }
  update() {}
  destroy() { FakeChart.open.delete(this); }
}

/** A plan the server finished at `computedAtMs`; `soc` tells plans apart. */
function makePlan({ soc = 40, computedAtMs = NOW, slots = 8, ...rest } = {}) {
  const startMs = Math.floor(computedAtMs / SLOT) * SLOT;
  return {
    solverStatus: 'Optimal',
    initialSoc_percent: soc,
    tsStart: new Date(startMs).toISOString(),
    computedAtMs,
    rows: Array.from({ length: slots }, (_, i) => ({
      tIdx: i, timestampMs: startMs + i * SLOT, load: 400 + soc, pv: 0, ic: 20, ec: 5,
      g2l: 400 + soc, imp: 400 + soc, soc_percent: soc + i, dess: { strategy: 1, restrictions: 0, feedin: 1, socTarget_percent: soc },
    })),
    summary: { loadTotal_kWh: soc, netGridCost_cents: soc, rebalanceStatus: 'disabled', horizonWarnings: [`warning ${soc}`] },
    rebalanceWindow: null,
    rebalanceNudge: null,
    evPreview: null,
    evReadyBy: null,
    ...rest,
  };
}

const json = (body, status = 200, headers = {}) =>
  new Response(status === 304 ? null : JSON.stringify(body), { status, headers: { Date: new Date(serverNow()).toUTCString(), ...headers } });

let server;
let listeners;
/** The clock of the server; that of the browser is Date.now(). */
const serverNow = () => Date.now() + server.clockAheadMs;

function handleRequest(url, { method = 'GET', headers = {}, body } = {}) {
  const path = url.replace(/^\./, '');
  server.requests.push(`${method} ${path}`);
  if (server.away) return Promise.reject(new TypeError('Failed to fetch'));
  if (path === '/settings' && method === 'POST') {
    if (server.refuseSettings) return Promise.resolve(json({ error: server.refuseSettings }, 400));
    Object.assign(server.settings, JSON.parse(body));
    if (server.answersGetLost) return Promise.reject(new TypeError('Failed to fetch'));
    const saved = json({ settings: server.settings });
    return new Promise((resolve) => { setTimeout(resolve, server.saveTakes_ms ?? 0, saved); });
  }
  if (path === '/settings') return Promise.resolve(json(server.settings));
  if (path === '/timezone') return Promise.resolve(json({ timeZone: 'Europe/Amsterdam' }));
  if (path === '/calculate') return server.solve();
  if (path === '/vrm/refresh-settings') return server.vrm();
  if (path === '/status') return Promise.resolve(server.status());
  if (path === '/calculate/last') {
    if (server.answer) return Promise.resolve(server.answer());
    const etag = `W/"${server.plan.computedAtMs}-${server.plan.evPreview?.computedAtMs}"`;
    return Promise.resolve(headers['If-None-Match'] === etag ? json(null, 304) : json(server.plan, 200, { ETag: etag }));
  }
  return Promise.resolve(json({}));
}

const $ = (selector) => document.querySelector(selector);
const asked = (request) => server.requests.filter((r) => r === request).length;
const plansAsked = () => asked('GET /calculate/last');
const posts = () => server.requests.filter((r) => !r.startsWith('GET '));
const pass = (ms) => vi.advanceTimersByTimeAsync(ms);
const statusColor = () => /emerald|amber|red/.exec($('#status').className)?.[0];

function setHidden(hidden) {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

/** Everything on the page that shows the plan. */
const shownPlan = () => ({
  table: $('#table').innerHTML,
  summary: $('.summary-panel').textContent,
  warnings: $('#horizon-warnings-list').innerHTML,
  nudge: [$('#rebalance-nudge').className, $('#rebalance-nudge').textContent],
  rebalance: $('#rebalance-enabled').checked,
  ev: $('#panel-ev').textContent,
  charts: [...FakeChart.open].map(({ canvas, config }) => `${canvas.id} ${JSON.stringify(config.data)}`).sort(),
});

async function openPage() {
  document.documentElement.innerHTML = HTML.replace(/<script\b[^]*?<\/script>/g, '');
  FakeChart.open.clear();
  vi.resetModules();
  await import('../../app/main.js');
  await pass(1000);
}

function closePage() {
  const now = Date.now();
  vi.clearAllTimers(); // sets the clock back too
  vi.setSystemTime(now);
  for (const [target, args] of listeners.splice(0)) target.removeEventListener(...args);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal('Chart', FakeChart);
  vi.stubGlobal('fetch', vi.fn(handleRequest));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  HTMLCanvasElement.prototype.getContext = function getContext() { return { canvas: this }; };
  listeners = [];
  for (const target of [document, window]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((...args) => { listeners.push([target, args]); add(...args); });
  }
  server = {
    requests: [],
    clockAheadMs: 0,
    status: () => json({ watching: true, lastPlanAtMs: null, lastError: null }),
    settings: { stepSize_m: 15, batteryCapacity_Wh: 35000, autoCalculate: { enabled: true, intervalMinutes: 5 } },
    plan: makePlan(),
    solve: () => Promise.resolve(json(server.plan)),
  };
});

afterEach(() => {
  closePage();
  delete document.hidden;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('an open page', () => {
  it('shows every new plan within a minute, just like a page opened then, and sends nothing', async () => {
    await openPage();
    for (let i = 1; i <= 24; i++) {
      await pass(4 * MINUTE);
      server.plan = makePlan({ soc: 40 + i, computedAtMs: Date.now() });
      await pass(MINUTE);
      expect($('#plan-soc-now').textContent).toBe(String(40 + i));
      expect($('#horizon-warnings-list').textContent).toBe(`warning ${40 + i}`);
    }
    expect($('#status').textContent).toMatch(/^Plan loaded \((just now|1 min ago)\)$/);
    expect(posts()).toEqual([]);

    const updated = shownPlan();
    closePage();
    await openPage();
    expect(shownPlan()).toEqual(updated);
  });

  it('asks once a minute and draws nothing while the plan is the same', async () => {
    await openPage();
    const row = $('#table tbody tr');
    const charts = [...FakeChart.open];
    server.requests = [];

    await pass(10 * MINUTE);

    expect(plansAsked()).toBe(10);
    expect(fetch.mock.lastCall[1].headers).toMatchObject({ 'If-None-Match': expect.any(String), 'Cache-Control': 'max-age=0' });
    expect($('#table tbody tr')).toBe(row);
    expect([...FakeChart.open]).toEqual(charts);
    expect($('#status').textContent).toBe('Plan loaded (10 min ago)');
  });

  it('asks nothing while hidden, and at once when it is shown again', async () => {
    await openPage();
    setHidden(true);
    server.requests = [];
    server.plan = makePlan({ soc: 77, computedAtMs: NOW + 2 * MINUTE });
    await pass(60 * MINUTE);
    expect(plansAsked()).toBe(0);

    setHidden(false);
    await pass(0);
    expect(plansAsked()).toBe(1);
    expect($('#plan-soc-now').textContent).toBe('77');
    expect($('#status').textContent).toBe('Plan loaded (58 min ago)');
  });

  it('keeps counting without a server, turns amber after two intervals, and recovers', async () => {
    await openPage();
    server.away = true;
    await pass(9 * MINUTE);
    expect([$('#status').textContent, statusColor()]).toEqual(['Plan loaded (9 min ago)', 'emerald']);
    await pass(23 * MINUTE);
    expect([$('#status').textContent, statusColor()]).toEqual(['Plan loaded (32 min ago)', 'amber']);

    server.away = false;
    server.plan = makePlan({ soc: 51, computedAtMs: Date.now() });
    await pass(MINUTE);
    expect($('#plan-soc-now').textContent).toBe('51');
    expect(statusColor()).toBe('emerald');
    expect(posts()).toEqual([]);
  });

  it.each([
    ['no plan yet after a restart', () => json({ error: 'No plan computed yet' }, 404)],
    ['no access', () => json({ error: 'Unauthorized' }, 401)],
    ['the login page of Home Assistant', () => new Response('<!doctype html><title>Home Assistant</title>', { status: 200 })],
    ['a plan without computedAtMs', () => json({ ...makePlan({ soc: 99, computedAtMs: NOW + MINUTE }), computedAtMs: undefined })],
    ['a plan without rows', () => json({ ...makePlan({ soc: 99, computedAtMs: NOW + MINUTE }), rows: [] })],
    ['an older plan', () => json(makePlan({ soc: 99, computedAtMs: NOW - MINUTE }))],
  ])('only shows: %s changes nothing and sends nothing', async (_name, answer) => {
    await openPage();
    const before = shownPlan().table;
    server.answer = answer;
    await pass(3 * MINUTE);
    expect(shownPlan().table).toBe(before);
    expect($('#plan-soc-now').textContent).toBe('40');
    expect($('#status').textContent).toBe('Plan loaded (3 min ago)');
    expect(posts()).toEqual([]);
  });

  it('leaves a half-typed number, an open select and the scroll position alone', async () => {
    await openPage();
    server.refuseSettings = 'stepSize_m must be a positive number';
    $('#tab-settings').click();
    await pass(1000);
    const step = $('#step');
    step.focus();
    step.value = '1';
    step.dispatchEvent(new Event('input', { bubbles: true }));
    await pass(1000);
    const scroller = $('#table').parentElement;
    scroller.scrollLeft = 120;

    server.plan = makePlan({ soc: 63, computedAtMs: Date.now() + 30_000 });
    await pass(MINUTE);

    expect($('#plan-soc-now').textContent).toBe('63');
    expect(document.activeElement).toBe(step);
    expect(step.value).toBe('1');
    expect($('#table').parentElement).toBe(scroller);
    expect(scroller.scrollLeft).toBe(120);
    // The refusal is still true, so it stays.
    expect($('#status').textContent).toContain('Settings not saved: stepSize_m must be a positive number');
    expect(statusColor()).toBe('red');

    $('#tab-optimizer').click();
    await pass(1000);
    const select = $('#terminal');
    select.focus();
    server.plan = makePlan({ soc: 64, computedAtMs: Date.now() + 30_000 });
    await pass(MINUTE);
    expect($('#plan-soc-now').textContent).toBe('64');
    expect(document.activeElement).toBe(select);
    expect(document.contains(select)).toBe(true);
  });

  it.each(['#table', '#ev-schedule-table'])('keeps the row somebody is reading in %s in place when earlier rows are gone', async (selector) => {
    const ROW_px = 20;
    const withCar = (plan) => ({ ...plan, rows: plan.rows.map((r) => ({ ...r, ev_soc_percent: 50 })) });
    server.plan = withCar(makePlan({ slots: 40 }));
    await openPage();
    let top = -300; // of the table, from the top of the screen
    vi.spyOn(window, 'scrollBy').mockImplementation((_x, y) => { top -= y; });
    vi.spyOn(HTMLTableRowElement.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
      const table = this.closest('table');
      const y = table.matches(selector) ? top + [...table.rows].indexOf(this) * ROW_px : 5000;
      return { top: y, bottom: y + ROW_px };
    });
    const reading = () => [...$(selector).rows].find((r) => r.getBoundingClientRect().bottom > 0).dataset.slot;
    const before = reading();

    server.plan = withCar(makePlan({ soc: 52, slots: 40, computedAtMs: NOW + 2 * SLOT }));
    await pass(MINUTE);

    expect($('#plan-soc-now').textContent).toBe('52');
    expect(reading()).toBe(before);
    expect(window.scrollBy).toHaveBeenCalledExactlyOnceWith(0, -2 * ROW_px);
  });

  it('keeps a VRM error until a refresh from VRM works, also when a solve ends during the refresh', async () => {
    await openPage();
    let fail;
    server.vrm = () => new Promise((resolve) => { fail = () => resolve(json({ error: 'VRM is down' }, 502)); });
    $('#vrm-fetch-settings').click();
    await pass(2 * MINUTE);
    expect($('#status').textContent).toBe('Refreshing system settings from VRM…');
    $('#run').click();
    await pass(1000);
    expect($('#status').textContent).toBe('Plan updated');
    fail();
    server.plan = makePlan({ soc: 58, computedAtMs: Date.now() + 1000 });
    await pass(2 * MINUTE);
    expect($('#plan-soc-now').textContent).toBe('58');
    expect($('#status').textContent).toBe('VRM error: VRM is down');

    server.vrm = () => Promise.resolve(json({ settings: server.settings }));
    $('#vrm-fetch-settings').click();
    await pass(1000);
    expect($('#status').textContent).toBe('System settings saved from VRM.');
    await pass(MINUTE);
    expect($('#status').textContent).toBe('Plan loaded (3 min ago)');
  });

  describe('after a calculation that had to send its plan to the inverter and failed', () => {
    const FAILED = ['Error: Failed to calculate plan', 'red'];
    const shown = () => [$('#status').textContent, statusColor()];
    let failedAtMs;

    /** The server plans by itself; `lastPlanAtMs`: when a plan last reached the inverter. */
    const serverPlans = (soc, lastPlanAtMs) => {
      server.plan = makePlan({ soc, computedAtMs: serverNow() });
      server.status = () => json({
        watching: true, lastPlanAtMs, lastError: { atMs: serverNow(), stage: 'write', message: 'it cannot be reached on the network' },
      });
    };

    async function failToSend() {
      await openPage();
      $('#push-to-victron').checked = true;
      server.solve = () => Promise.resolve(json({ error: 'Failed to calculate plan' }, 500));
      $('#run').click();
      await pass(1000);
      failedAtMs = serverNow();
      expect(shown()).toEqual(FAILED);
      server.requests = [];
    }

    it('keeps the error while the plans of the server can not be sent either, until one has reached the inverter', async () => {
      await failToSend();
      for (let i = 1; i <= 3; i++) {
        serverPlans(50 + i, i === 1 ? null : NOW - 5 * MINUTE); // never, or before the failure
        await pass(5 * MINUTE);
        expect($('#plan-soc-now').textContent).toBe(String(50 + i));
        expect(shown()).toEqual(FAILED);
      }
      // Asked with the check for a plan, and not by a hidden page.
      expect([asked('GET /status'), plansAsked()]).toEqual([15, 15]);
      setHidden(true);
      await pass(10 * MINUTE);
      expect(asked('GET /status')).toBe(15);

      serverPlans(60, serverNow());
      setHidden(false);
      await pass(1000);
      expect(shown()).toEqual(['Plan loaded (just now)', 'emerald']);
      await pass(5 * MINUTE);
      expect([asked('GET /status'), plansAsked()]).toEqual([16, 21]);
      expect(posts()).toEqual([]);
    });

    it('lets go when the plan it already shows has reached the inverter a moment later', async () => {
      await failToSend();
      serverPlans(50, null);
      await pass(MINUTE);
      expect(shown()).toEqual(FAILED);
      server.status = () => json({ lastPlanAtMs: failedAtMs + 1 });
      await pass(MINUTE); // no new plan: an empty 304
      expect(shown()).toEqual(['Plan loaded (2 min ago)', 'emerald']);
    });

    it.each([
      ['fails', () => json({ error: 'Internal error' }, 500)],
      ['is not there', () => json({ error: 'Not found' }, 404)],
      ['is the login page of Home Assistant', () => new Response('<!doctype html><title>Home Assistant</title>', { status: 200 })],
      ['is empty', () => new Response('', { status: 200 })],
      ['says nothing', () => json({})],
    ])('keeps the error when GET /status %s', async (_name, answer) => {
      await failToSend();
      serverPlans(50, null);
      server.status = answer;
      await pass(3 * MINUTE);
      expect($('#plan-soc-now').textContent).toBe('50');
      expect(asked('GET /status')).toBe(3);
      expect(shown()).toEqual(FAILED);
    });

    it('lets go when a calculation of this page succeeds', async () => {
      await failToSend();
      server.solve = () => { serverPlans(55, null); return Promise.resolve(json(server.plan)); };
      $('#push-to-victron').checked = false;
      $('#run').click();
      await pass(1000);
      expect(shown()).toEqual(['Plan updated', 'emerald']);
      await pass(2 * MINUTE);
      expect(shown()).toEqual(['Plan updated (2 min ago)', 'emerald']);
      expect(asked('GET /status')).toBe(0);
    });

    it('comes back when another message had taken its place', async () => {
      await failToSend();
      server.vrm = () => Promise.resolve(json({ settings: server.settings }));
      $('#vrm-fetch-settings').click();
      await pass(1000);
      expect($('#status').textContent).toBe('System settings saved from VRM.');
      serverPlans(50, null);
      await pass(2 * MINUTE);
      expect(shown()).toEqual(FAILED);
    });
  });

  it('does not ask GET /status for the error of a calculation that had nothing to send', async () => {
    await openPage();
    server.solve = () => Promise.resolve(json({ error: 'Solver returned Infeasible' }, 502));
    $('#run').click();
    await pass(MINUTE);
    expect(statusColor()).toBe('red');
    server.plan = makePlan({ soc: 50, computedAtMs: Date.now() });
    await pass(MINUTE);
    expect([$('#status').textContent, statusColor()]).toEqual(['Plan loaded (1 min ago)', 'emerald']);
    expect(asked('GET /status')).toBe(0);
  });

  it('goes on showing new plans when the clock of the server is set back', async () => {
    await openPage();
    server.clockAheadMs = -60 * MINUTE;
    for (let i = 1; i <= 4; i++) {
      await pass(4 * MINUTE);
      server.plan = makePlan({ soc: 40 + i, computedAtMs: serverNow() });
      await pass(MINUTE);
      expect($('#plan-soc-now').textContent).toBe(String(40 + i));
    }
    await pass(4 * MINUTE); // and the age is right again
    expect([$('#status').textContent, statusColor()]).toEqual(['Plan loaded (5 min ago)', 'emerald']);
  });

  it.each([['behind', 7], ['ahead', -7]])('tells the age by the clock of the server, and never shows an older plan, on a tablet that is hours %s', async (_name, hours) => {
    server.clockAheadMs = hours * 60 * MINUTE;
    server.plan = makePlan({ soc: 45, computedAtMs: serverNow() - 3 * MINUTE });
    await openPage();
    expect($('#status').textContent).toBe('Plan loaded (3 min ago)');
    server.plan = makePlan({ soc: 99, computedAtMs: serverNow() - 10 * MINUTE });
    await pass(6 * MINUTE);
    expect($('#plan-soc-now').textContent).toBe('45');
    expect([$('#status').textContent, statusColor()]).toEqual(['Plan loaded (9 min ago)', 'emerald']);
    await pass(2 * MINUTE);
    expect([$('#status').textContent, statusColor()]).toEqual(['Plan loaded (11 min ago)', 'amber']);
  });

  it('does not pile up timers, listeners or charts over a day of new plans', async () => {
    await openPage();
    const count = () => ({ timers: vi.getTimerCount(), listeners: listeners.length, charts: FakeChart.open.size, nodes: document.querySelectorAll('*').length });
    const before = count();
    for (let i = 0; i < 300; i++) {
      server.plan = makePlan({ soc: i % 90, computedAtMs: Date.now() + 1 });
      await pass(MINUTE);
    }
    expect($('#plan-soc-now').textContent).toBe(String(299 % 90));
    expect(count()).toEqual(before);
  });
});

describe('an emptied number field on an open page', () => {
  const type = (value) => {
    $('#cap').value = value;
    $('#cap').dispatchEvent(new Event('input', { bubbles: true }));
  };
  async function openSettings() {
    await openPage();
    for (const panel of document.querySelectorAll('.panel-hidden')) panel.classList.remove('panel-hidden');
    $('#cap').focus();
    expect(document.activeElement).toBe($('#cap'));
    server.requests = [];
  }
  async function leave() {
    $('#cap').dispatchEvent(new Event('change', { bubbles: true }));
    $('#cap').blur();
    await pass(1);
  }

  it('saves nothing, starts no calculation, and shows the stored number again when it is left', async () => {
    await openSettings();
    type('3'); // the last digit goes quickly after the one before
    await pass(100);
    type('');
    await pass(5000);
    expect($('#cap').value).toBe('');
    await leave();
    expect($('#cap').value).toBe('35000');
    await pass(5000);
    expect(server.requests).toEqual([]);
    expect(server.settings.batteryCapacity_Wh).toBe(35000);
  });

  it('leaves the calculation for another edit alone', async () => {
    await openSettings();
    $('#step').value = '30';
    $('#step').dispatchEvent(new Event('input', { bubbles: true }));
    await pass(100);
    type('');
    await pass(1000);
    expect(posts()).toEqual(['POST /settings', 'POST /calculate']);
    expect(server.settings).toMatchObject({ stepSize_m: 30, batteryCapacity_Wh: 35000 });
  });

  describe('and a change that waited for a new try', () => {
    const change = (id, value) => {
      const el = $(`#${id}`);
      if (el.type === 'checkbox') el.checked = !el.checked;
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    it.each([
      ['had no connection', () => { server.away = true; }, () => { server.away = false; }],
      ['was refused, and fits by now', () => { server.refuseSettings = 'stepSize_m must fit'; }, () => { server.refuseSettings = null; }],
    ])('that %s: is saved with it, and gets one new plan', async (_why, fail, recover) => {
      await openSettings();
      fail();
      change('step', '30');
      await pass(5000);
      expect($('#save-status').textContent).toMatch(/^Settings not saved: /);
      recover();
      server.requests = [];
      type('');
      await pass(5000);
      expect(posts()).toEqual(['POST /settings', 'POST /calculate']);
      expect(server.settings).toMatchObject({ stepSize_m: 30, batteryCapacity_Wh: 35000 });
      expect($('#save-status').hidden).toBe(true);
    });

    it('that is still refused: gets no plan', async () => {
      await openSettings();
      server.refuseSettings = 'stepSize_m must fit';
      change('step', '30');
      await pass(5000);
      server.requests = [];
      type('');
      await pass(5000);
      expect(posts()).toEqual(['POST /settings']);
    });

    it('that is stored, but the answer gets lost: gets a plan too', async () => {
      await openSettings();
      server.away = true;
      change('step', '30');
      await pass(5000);
      server.away = false;
      server.answersGetLost = true;
      server.requests = [];
      type('');
      await pass(5000);
      expect(server.settings.stepSize_m).toBe(30);
      expect(posts().at(-1)).toBe('POST /calculate');
      expect(asked('POST /calculate')).toBe(1);
    });

    it.each([['emptied before its own calculation starts', true], ['left as it is', false]])(
      'that went along with a save before its own, %s: gets one plan after it', async (_what, emptied) => {
        await openSettings();
        server.saveTakes_ms = 700;
        change('bcc-dry-run');
        await pass(260); // calculates, and saves first
        change('shore-opt-dry-run'); // asks for no plan
        await pass(610); // its save waits for that one
        type('30000');
        await pass(100); // and has taken this number along
        expect(asked('POST /settings')).toBe(2);
        server.requests = [];
        if (emptied) type('');
        await pass(5000);
        expect(server.settings.batteryCapacity_Wh).toBe(30000);
        expect($('#cap').value).toBe(emptied ? '' : '30000');
        expect(asked('POST /calculate')).toBe(1);
        expect(posts().at(-1)).toBe('POST /calculate');
      },
    );
  });

  it('Recompute goes on with the stored number', async () => {
    await openSettings();
    type('');
    await leave();
    $('#run').click();
    await pass(1000);
    expect(posts()).toEqual(['POST /calculate']);
    expect($('#cap').value).toBe('35000');
  });

  it('a change that asks for no plan gets none, also after one that did', async () => {
    await openSettings();
    type('30000');
    await pass(1000);
    server.requests = [];
    $('#shore-opt-dry-run').click();
    await pass(5000);
    expect(posts()).toEqual(['POST /settings']);
  });

  it('another number is saved and calculated with, as before', async () => {
    await openSettings();
    type('');
    await pass(1000);
    type('30000');
    await pass(1000);
    expect(posts()).toEqual(['POST /settings', 'POST /calculate']);
    expect(server.settings.batteryCapacity_Wh).toBe(30000);
  });
});
