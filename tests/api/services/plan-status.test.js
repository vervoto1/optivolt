import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let dir;
let file;
const freshModule = async () => {
  vi.resetModules();
  return import('../../../api/services/plan-status.ts');
};

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'optivolt-status-'));
  file = path.join(dir, 'plan-status.json');
  vi.stubEnv('DATA_DIR', dir);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('plan status record', () => {
  it('starts empty and shows what was reported', async () => {
    const status = await freshModule();
    expect(status.getPlanStatus()).toEqual({
      watching: false, lastPlanAtMs: null, lastWriteAtMs: null, scheduleEndMs: null, lastError: null, alarm: null,
    });
    status.reportScheduleWritten(9000, 1000);
    status.reportPlanDelivered(1001);
    status.reportPlanFailed('plan', new Error('boom'), 1002);
    expect(status.getPlanStatus()).toMatchObject({
      lastPlanAtMs: 1001, lastWriteAtMs: 1000, scheduleEndMs: 9000, lastError: { atMs: 1002, stage: 'plan' },
    });
  });

  it('writes nothing before the stored record was read', async () => {
    await fs.writeFile(file, JSON.stringify({ lastPlanAtMs: 500, scheduleEndMs: 700 }));
    const status = await freshModule();
    status.reportPlanDelivered(1000);
    await status.savePlanStatus();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).lastPlanAtMs).toBe(500);
    // Reported before the file was read: newer than the file.
    await status.loadPlanStatus();
    expect(status.getPlanStatus()).toMatchObject({ lastPlanAtMs: 1000, scheduleEndMs: 700 });
  });

  it('survives a restart, including reports made while a save was running', async () => {
    const first = await freshModule();
    await first.loadPlanStatus();
    first.reportPlanDelivered(1000);
    first.reportScheduleWritten(9000, 1001);
    first.reportPlanDelivered(2000);
    await first.savePlanStatus();
    const second = await freshModule();
    await second.loadPlanStatus();
    expect(second.getPlanStatus()).toMatchObject({ lastPlanAtMs: 2000, lastWriteAtMs: 1001, scheduleEndMs: 9000 });
  });

  it.each([['damaged', '{"lastPlanAtMs": 5'], ['empty', 'null']])('starts a new record when the file is %s', async (_, content) => {
    await fs.writeFile(file, content);
    const status = await freshModule();
    await status.loadPlanStatus();
    expect(status.getPlanStatus().lastPlanAtMs).toBeNull();
    status.reportPlanDelivered(1000);
    await status.savePlanStatus();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).lastPlanAtMs).toBe(1000);
  });

  it('goes on in memory when the record cannot be saved', async () => {
    vi.stubEnv('DATA_DIR', path.join(file, 'below-a-file'));
    await fs.writeFile(file, '');
    const status = await freshModule();
    await status.loadPlanStatus();
    status.reportPlanDelivered(1000);
    await status.savePlanStatus();
    expect(status.getPlanStatus().lastPlanAtMs).toBe(1000);
    expect(console.warn).toHaveBeenCalledWith('[plan-status] could not save the status:', expect.any(String));
  });
});
