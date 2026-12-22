import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from './helpers/express-test-client.js';
import app from '../../api/app.ts';
import { planStatusRecord, reportPlanDelivered, reportPlanFailed, reportScheduleWritten } from '../../api/services/plan-status.ts';

describe('GET /status', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-22T13:00:00Z') }); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns the record, and /health says the same with and without an alarm', async () => {
    const healthBefore = await get(app, '/health');
    expect((await get(app, '/status')).body).toEqual({
      watching: false, lastPlanAtMs: null, lastWriteAtMs: null, scheduleEndMs: null, lastError: null, alarm: null,
    });

    const nowMs = Date.now();
    reportScheduleWritten(nowMs + 3_600_000);
    reportPlanDelivered();
    reportPlanFailed('write', new Error('Timeout after 10000ms waiting for publish mqtts://user:hunter2@192.0.2.10'));
    Object.assign(planStatusRecord(), {
      watchSinceMs: nowMs - 1000,
      alarm: { sinceMs: nowMs, reason: 'shortSchedule', notified: true, phoned: false },
    });

    const res = await get(app, '/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      watching: true,
      lastPlanAtMs: nowMs,
      lastWriteAtMs: nowMs,
      scheduleEndMs: nowMs + 3_600_000,
      lastError: { atMs: nowMs, stage: 'write', message: 'A plan was made but could not be sent to the inverter: it did not answer in time.' },
      alarm: { sinceMs: nowMs, reason: 'shortSchedule' },
    });

    const health = await get(app, '/health');
    expect([health.status, health.body]).toEqual([200, { message: 'Optivolt API is running.' }]);
    expect([health.status, health.body]).toEqual([healthBefore.status, healthBefore.body]);
  });
});
