// A fake GX for the shore optimizer: one CurrentLimit register behind the
// functions of mqtt-service.ts. Like the real one without a keepalive, it only
// tells a value when asked (subscribe, request, read), never on its own.
import { vi } from 'vitest';

export const LIMIT_PATH = 'multi/6/Ac/In/1/CurrentLimit';
export const POWER_PATH = 'battery/512/Dc/0/Power';
export const MPPT_PATH = 'multi/6/Pv/0/MppOperationMode';
export const PORTAL = 'c0619ab00000';

export function shoreSettings(overrides = {}) {
  return {
    shoreOptimizer: {
      enabled: true, dryRun: false, tickMs: 3000, stepA: 0.5, minShoreA: 0, maxShoreA: 25,
      minChargingPowerW: 200, gateOnDessSchedule: true, portalId: PORTAL,
      multiInstance: 6, acInputIndex: 1, mpptInstance: 0, batteryInstance: 512,
      ...overrides,
    },
  };
}

export function createFakeGx(values = {}) {
  const handlers = new Map();
  // What the broker sends us: one UNSUBSCRIBE ends a topic for every reader of it.
  const brokerTopics = new Set();
  const gx = {
    online: true,
    /** relative path -> value */
    values: { [LIMIT_PATH]: 25, [POWER_PATH]: 5000, [MPPT_PATH]: 1, ...values },
    /** every accepted write: { atMs, path, value } */
    writes: [],
    /** The highest value the register accepts (a device capped below maxShoreA). */
    capA: Infinity,
    writeDelayMs: 0,
    subscribeDelayMs: 0,
    get limitA() { return gx.values[LIMIT_PATH]; },
    set limitA(value) { gx.values[LIMIT_PATH] = value; },
    limitWrites: () => gx.writes.filter(w => w.path === LIMIT_PATH).map(w => w.value),
    deliver(path) {
      if (!brokerTopics.has(`N/${PORTAL}/${path}`)) return;
      for (const handler of handlers.get(`N/${PORTAL}/${path}`) ?? []) handler('', { value: gx.values[path] });
    },
    subscriptionCount: () => [...handlers.values()].reduce((n, set) => n + set.size, 0),
  };

  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  gx.mqtt = {
    getVictronSerial: vi.fn(async () => {
      if (!gx.online) throw new Error('Timeout waiting for the serial');
      return PORTAL;
    }),
    subscribeVictronJson: vi.fn(async (topic, handler) => {
      if (!gx.online) throw new Error('connect ECONNREFUSED');
      if (!handlers.has(topic)) handlers.set(topic, new Set());
      handlers.get(topic).add(handler);
      brokerTopics.add(topic);
      if (gx.subscribeDelayMs > 0) await wait(gx.subscribeDelayMs);
      const path = topic.slice(`N/${PORTAL}/`.length);
      if (path in gx.values) gx.deliver(path);
      return async () => {
        handlers.get(topic).delete(handler);
        brokerTopics.delete(topic);
      };
    }),
    requestVictronSetting: vi.fn(async (path) => { if (gx.online) gx.deliver(path); }),
    readVictronSetting: vi.fn(async (path, { timeoutMs = 2000 } = {}) => {
      if (!gx.online || !(path in gx.values)) {
        await wait(timeoutMs);
        throw new Error(`Timeout after ${timeoutMs}ms waiting for ${path}`);
      }
      return { value: gx.values[path] };
    }),
    writeVictronSetting: vi.fn(async (path, value) => {
      if (!gx.online) {
        await wait(10_000);
        throw new Error(`Timeout after 10000ms waiting for publish ${path}`);
      }
      if (gx.writeDelayMs > 0) await wait(gx.writeDelayMs);
      gx.values[path] = path === LIMIT_PATH ? Math.min(value, gx.capA) : value;
      gx.writes.push({ atMs: Date.now(), path, value });
    }),
  };
  return gx;
}
