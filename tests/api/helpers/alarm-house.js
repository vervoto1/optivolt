/**
 * A simulated house for the planning alarm: the real settings and data files,
 * auto-calculate timer, planner, solver, MQTT writer and alarm, on a fake clock,
 * with a fake inverter and a fake Home Assistant. Call `useAlarmHouse()` in a
 * test file; everything else is exported live.
 */
import { afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
const SLOT = 15 * MIN;

/** state: up | down | hang; writes: ok | fail */
export const inverter = { state: 'up', writes: 'ok', slots: new Map() };

async function reachInverter() {
  if (inverter.state === 'hang') await new Promise(() => {});
  if (inverter.state === 'down') {
    throw Object.assign(new Error('connect ECONNREFUSED 192.0.2.10:1883'), { code: 'ECONNREFUSED' });
  }
}

class FakeVictronMqttClient {
  async getSerial() { await reachInverter(); return 'test'; }
  async readSocPercent() { await reachInverter(); return { soc_percent: 50 }; }
  async readSetting() { await reachInverter(); return { value: 4 }; }
  async writeSetting() { await reachInverter(); }
  async writeScheduleSlot(index, slot) {
    await reachInverter();
    if (inverter.writes === 'fail') throw new Error(`Timeout after 10000ms waiting for publish W/test/${index}/Start`);
    inverter.slots.set(index, slot);
  }
}

/**
 * Home Assistant's REST API: notifications by id, and the messages the phone got.
 * state: up | down | hang; phoneState: ok | slow (delivered, but answers too late) | unknown (no such service)
 */
export const ha = { state: 'up', phoneState: 'ok', notifications: new Map(), phone: [], calls: [] };
export const notification = () => ha.notifications.get('optivolt_plan_alarm');
/** The moments the notification appeared and disappeared. */
export const seen = { up: [], down: [] };

async function fakeFetch(url, { body, headers }) {
  const call = String(url).replace(/^.*\/api\/services\//, '');
  if (!/^(persistent_notification|notify)\//.test(call)) throw new Error(`unexpected request: ${url}`);
  ha.calls.push({ url: String(url), call, auth: headers.Authorization });
  if (ha.state === 'down') throw new TypeError(`fetch failed: ${url}`);
  if (ha.state === 'hang') await new Promise(() => {});
  const data = JSON.parse(body);
  if (call === 'persistent_notification/create') ha.notifications.set(data.notification_id, data);
  else if (call === 'persistent_notification/dismiss') ha.notifications.delete(data.notification_id);
  else if (ha.phoneState === 'unknown') return { ok: false, status: 400 };
  else ha.phone.push({ service: call, ...data });
  if (call.startsWith('notify/') && ha.phoneState === 'slow') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  return { ok: true, status: 200 };
}

export let dataDir;
/** The modules of the running "process". */
export let app;
let bootedAtMs;

/** Start the add-on: fresh modules, same data directory. */
export async function boot() {
  vi.resetModules();
  vi.doMock('../../../lib/victron-mqtt.ts', () => ({ VictronMqttClient: FakeVictronMqttClient }));
  // Written in the background after every plan and of no interest here.
  vi.doMock('../../../api/services/plan-history-store.ts', () => ({ savePlanSnapshot: async () => {}, loadPlanHistory: async () => [] }));
  const [auto, planner, alarm, status, settings, data] = await Promise.all([
    import('../../../api/services/auto-calculate.ts'),
    import('../../../api/services/planner-service.ts'),
    import('../../../api/services/plan-alarm.ts'),
    import('../../../api/services/plan-status.ts'),
    import('../../../api/services/settings-store.ts'),
    import('../../../api/services/data-store.ts'),
  ]);
  app = { auto, planner, alarm, status, settings, data };
  bootedAtMs = Date.now();
  alarm.startPlanAlarm();
  await settings.loadSettings().then(auto.startAutoCalculate, () => {});
  await settle();
}

/** Stop the add-on; what it had on disk stays. */
export async function kill() {
  app.auto.stopAutoCalculate();
  app.alarm.stopPlanAlarm();
  await app.status.savePlanStatus();
}

/** Let the real file writes and solves finish while the fake clock stands still. */
async function settle() {
  const lastCheckDueMs = Date.now() - ((Date.now() - bootedAtMs) % MIN);
  const busy = () => app.planner.getPlanWriteChainHealth().pending > 0
    || app.auto.getAutoCalculateHealth().calculatingForMs !== null
    || app.status.planStatusRecord().lastCheckAtMs !== lastCheckDueMs;
  const hanging = inverter.state === 'hang';
  const giveUpAt = performance.now() + (hanging ? 5 : 5000);
  while (busy() && performance.now() < giveUpAt) await new Promise(setImmediate);
  if (busy() && !hanging) throw new Error(`the house did not settle at ${new Date().toISOString()}`);
  await new Promise(setImmediate);
  await app.status.savePlanStatus();
}

/** Let time pass, minute by minute, until `untilMs`, noting when the notification appears and disappears. */
export async function run(untilMs, onMinute) {
  while (Date.now() < untilMs) {
    await vi.advanceTimersByTimeAsync(MIN);
    await settle();
    const shown = ha.notifications.size > 0;
    if (shown && seen.up.length === seen.down.length) seen.up.push(Date.now());
    if (!shown && seen.up.length > seen.down.length) seen.down.push(Date.now());
    await onMinute?.(Date.now());
  }
}

export const local = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
export const hhmm = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
export const midnight = (ms, days = 0) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime();
};

function series(fromMs, toMs, value) {
  return { start: new Date(fromMs).toISOString(), step: 15, values: Array.from({ length: (toMs - fromMs) / SLOT }, value) };
}

/** Prices from `fromMs` to `toMs`, varying over the day. */
export async function publishPrices(fromMs, toMs) {
  const prices = series(fromMs, toMs, (_, i) => 20 + 10 * Math.sin(i / 12));
  await app.data.updateData(d => ({ ...d, importPrice: prices, exportPrice: prices }));
}

/** Set the clock, write the settings and data files and start the add-on. */
export async function startHouse(nowMs, { settings = {}, intervalMinutes = 5, pricesUntilMs = midnight(nowMs, 2) } = {}) {
  vi.setSystemTime(nowMs);
  const defaults = JSON.parse(await fs.readFile(new URL('../../../api/defaults/default-settings.json', import.meta.url), 'utf8'));
  await fs.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({
    ...defaults,
    dataSources: { load: 'api', pv: 'api', prices: 'api', soc: 'mqtt', evLoad: 'api' },
    autoCalculate: { enabled: true, intervalMinutes, updateData: false, writeToVictron: true },
    ...settings,
  }));
  const prices = series(midnight(nowMs), pricesUntilMs, () => 25);
  await fs.writeFile(path.join(dataDir, 'data.json'), JSON.stringify({
    load: series(midnight(nowMs), midnight(nowMs, 5), () => 500),
    pv: series(midnight(nowMs), midnight(nowMs, 5), () => 0),
    importPrice: prices, exportPrice: prices,
    soc: { timestamp: new Date(nowMs).toISOString(), value: 50 }, lastFullSocAt: null, rebalanceState: { startMs: null },
  }));
  await boot();
}

/** What POST /settings does with a change: store it and restart the planning timer. */
export async function changeSettings(patch) {
  await app.settings.updateSettings(s => ({ ...s, ...patch }));
  app.auto.startAutoCalculate(await app.settings.loadSettings());
}

/** From `fromMs` on, publish each next day's prices at `hour`; returns the shortest schedule (h) the inverter had. */
export async function runDays(fromMs, untilMs, hour) {
  await startHouse(fromMs, { intervalMinutes: 15, pricesUntilMs: midnight(fromMs, 1) });
  let shortestMs = Infinity;
  let publishedFor = midnight(fromMs, 0);
  await run(untilMs, async (nowMs) => {
    const { scheduleEndMs } = app.status.getPlanStatus();
    if (scheduleEndMs !== null) shortestMs = Math.min(shortestMs, scheduleEndMs - nowMs);
    if (new Date(nowMs).getHours() >= hour && publishedFor !== midnight(nowMs, 1)) {
      publishedFor = midnight(nowMs, 1);
      await publishPrices(midnight(nowMs), midnight(nowMs, 2));
    }
  });
  return shortestMs / HOUR;
}

export function useAlarmHouse() {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    for (const method of ['log', 'warn', 'error']) vi.spyOn(console, method).mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(fakeFetch));
    process.env.SUPERVISOR_TOKEN = 'supervisor-secret';
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'optivolt-alarm-'));
    vi.stubEnv('DATA_DIR', dataDir);
    Object.assign(inverter, { state: 'up', writes: 'ok', slots: new Map() });
    Object.assign(ha, { state: 'up', phoneState: 'ok', notifications: new Map(), phone: [], calls: [] });
    Object.assign(seen, { up: [], down: [] });
  });

  afterEach(async () => {
    await kill();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
}
