import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../../../api/http-errors.ts';
import { withRetry } from '../../../api/services/retry.ts';

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('withRetry', () => {
  it.each([
    ['a failure that can pass', new Error('fetch failed'), 3],
    ['a server that is in trouble', new HttpError(502, 'bad gateway'), 3],
    ['a failure that asking again does not change', new HttpError(422, 'no data from a sensor'), 1],
  ])('%s: %#', async (_what, error, tries) => {
    const fn = vi.fn().mockRejectedValue(error);
    await expect(withRetry(fn, { baseDelayMs: 1 })).rejects.toBe(error);
    expect(fn).toHaveBeenCalledTimes(tries);
  });
});
