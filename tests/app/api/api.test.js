// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../app/src/api/client.js', () => ({
  getJson: vi.fn(),
  postJson: vi.fn(),
}));

import { getJson, postJson } from '../../../app/src/api/client.js';
import { serverNowMs, syncServerClock } from '../../../app/src/server-clock.js';
import {
  fetchStoredSettings,
  saveStoredSettings,
  requestRemoteSolve,
  fetchLastPlan,
  fetchPlanStatus,
  fetchServerTimeZone,
  refreshVrmSettings,
  fetchHaEntityState,
  fetchPredictionConfig,
  savePredictionConfig,
  runValidation,
  checkPredictionSensors,
  runLoadForecast,
  runPvForecast,
  runCombinedForecast,
  fetchForecast,
  fetchPlanAccuracy,
  fetchPlanAccuracyHistory,
  fetchCalibration,
  resetCalibrationData,
  triggerCalibration,
  fetchShoreOptimizerStatus,
  getEssState,
  getEssHistory,
  sendEssSocCalibration,
} from '../../../app/src/api/api.js';

beforeEach(() => {
  vi.resetAllMocks();
});

describe('api.js wrappers', () => {
  it('fetchStoredSettings calls getJson /settings', async () => {
    getJson.mockResolvedValue({ stepSize_m: 15 });
    const res = await fetchStoredSettings();
    expect(getJson).toHaveBeenCalledWith('/settings');
    expect(res).toEqual({ stepSize_m: 15 });
  });

  it('fetchStoredSettings returns {} for non-object response', async () => {
    getJson.mockResolvedValue(null);
    const res = await fetchStoredSettings();
    expect(res).toEqual({});
  });

  it('fetchStoredSettings returns {} for string response', async () => {
    getJson.mockResolvedValue('not an object');
    const res = await fetchStoredSettings();
    expect(res).toEqual({});
  });

  it('fetchServerTimeZone calls getJson /timezone and syncs the server clock from its Date header', async () => {
    getJson.mockResolvedValue({ timeZone: 'Europe/Amsterdam' });
    const res = await fetchServerTimeZone();
    expect(res).toEqual({ timeZone: 'Europe/Amsterdam' });
    expect(getJson).toHaveBeenCalledWith('/timezone', { onResponse: expect.any(Function) });

    const { onResponse } = getJson.mock.calls[0][1];
    const ahead = new Date(Date.now() + 3_600_000).toUTCString();
    onResponse({ headers: new Headers({ Date: ahead }) });
    expect(serverNowMs() - Date.now()).toBeGreaterThan(3_590_000);
    syncServerClock(undefined);
  });

  it('saveStoredSettings calls postJson /settings', async () => {
    postJson.mockResolvedValue({});
    await saveStoredSettings({ foo: 1 });
    expect(postJson).toHaveBeenCalledWith('/settings', { foo: 1 }, { keepalive: false });
  });

  it('fetchHaEntityState calls getJson with encoded entity ID', () => {
    getJson.mockReturnValue(Promise.resolve({ state: 'on' }));
    fetchHaEntityState('sensor.my_entity').catch(() => {});
    expect(getJson).toHaveBeenCalledWith('/ha/entity/sensor.my_entity');
  });

  it('fetchHaEntityState encodes special characters in entity ID', () => {
    getJson.mockReturnValue(Promise.resolve({ state: 'on' }));
    fetchHaEntityState('sensor/my:entity').catch(() => {});
    expect(getJson).toHaveBeenCalledWith('/ha/entity/sensor%2Fmy%3Aentity');
  });

  it('requestRemoteSolve calls postJson /calculate', async () => {
    postJson.mockResolvedValue({ status: 'ok' });
    await requestRemoteSolve({ updateData: true });
    expect(postJson).toHaveBeenCalledWith('/calculate', { updateData: true });
  });

  it('requestRemoteSolve defaults to empty body', async () => {
    postJson.mockResolvedValue({});
    await requestRemoteSolve();
    expect(postJson).toHaveBeenCalledWith('/calculate', {});
  });

  it('fetchLastPlan calls getJson /calculate/last, passes the ETag on and syncs the server clock', async () => {
    getJson.mockResolvedValue({ rows: [] });
    const onEtag = vi.fn();
    const { signal } = new AbortController();
    expect(await fetchLastPlan({ onEtag, signal })).toEqual({ rows: [] });
    expect(getJson).toHaveBeenCalledWith('/calculate/last', { signal, headers: undefined, onResponse: expect.any(Function) });

    const { onResponse } = getJson.mock.calls[0][1];
    const ahead = new Date(Date.now() + 3_600_000).toUTCString();
    onResponse({ headers: new Headers({ Date: ahead, ETag: 'W/"1"' }) });
    expect(onEtag).toHaveBeenCalledWith('W/"1"');
    expect(serverNowMs() - Date.now()).toBeGreaterThan(3_590_000);
    syncServerClock(undefined);
  });

  it('fetchLastPlan asks for a 304 when the page has the plan with that ETag', async () => {
    await fetchLastPlan({ etag: 'W/"1"' });
    const [, { headers, onResponse }] = getJson.mock.calls[0];
    // Without its own Cache-Control the browser adds "no-cache", and Express then never answers 304.
    expect(headers).toEqual({ 'If-None-Match': 'W/"1"', 'Cache-Control': 'max-age=0' });
    expect(() => onResponse({ headers: new Headers() })).not.toThrow();
  });

  it('fetchPlanStatus calls getJson /status, and can be given up', async () => {
    const { signal } = new AbortController();
    getJson.mockResolvedValue({ lastPlanAtMs: 1 });
    expect(await fetchPlanStatus({ signal })).toEqual({ lastPlanAtMs: 1 });
    expect(getJson).toHaveBeenCalledWith('/status', { signal });
  });

  it('refreshVrmSettings calls postJson /vrm/refresh-settings', async () => {
    postJson.mockResolvedValue({});
    await refreshVrmSettings();
    expect(postJson).toHaveBeenCalledWith('/vrm/refresh-settings', {});
  });

  it('fetchShoreOptimizerStatus calls getJson', async () => {
    getJson.mockResolvedValue({});
    await fetchShoreOptimizerStatus();
    expect(getJson).toHaveBeenCalledWith('/shore-optimizer/status');
  });

  it('getEssState calls getJson', async () => {
    getJson.mockResolvedValue({ batteries: [] });
    await getEssState();
    expect(getJson).toHaveBeenCalledWith('/ess/state');
  });

  it('getEssHistory builds the query string from hours and period', async () => {
    getJson.mockResolvedValue({ series: {} });
    await getEssHistory({ hours: 12, period: 'hour' });
    expect(getJson).toHaveBeenCalledWith('/ess/history?hours=12&period=hour');
  });

  it('getEssHistory omits the query string when no options are given', async () => {
    getJson.mockResolvedValue({ series: {} });
    await getEssHistory();
    expect(getJson).toHaveBeenCalledWith('/ess/history');
  });

  it('sendEssSocCalibration posts the SoC to the indexed battery route', async () => {
    postJson.mockResolvedValue({ entity: 'number.bms0_soc_calibration', value: 85 });
    await sendEssSocCalibration(0, 85);
    expect(postJson).toHaveBeenCalledWith('/ess/battery/0/soc-calibration', { socPercent: 85 });
  });

  it('fetchPredictionConfig calls getJson', async () => {
    getJson.mockResolvedValue({ sensors: [] });
    await fetchPredictionConfig();
    expect(getJson).toHaveBeenCalledWith('/predictions/config');
  });

  it('savePredictionConfig calls postJson', async () => {
    postJson.mockResolvedValue({});
    await savePredictionConfig({ sensors: [] });
    expect(postJson).toHaveBeenCalledWith('/predictions/config', { sensors: [] });
  });

  it('runValidation calls postJson', async () => {
    postJson.mockResolvedValue({ results: [] });
    await runValidation();
    expect(postJson).toHaveBeenCalledWith('/predictions/validate', {});
  });

  it('checkPredictionSensors posts the editors\' lists (or nothing) to the sensor check', async () => {
    postJson.mockResolvedValue({ reachable: true, sensors: [], derived: [] });
    await checkPredictionSensors({ sensors: [] });
    expect(postJson).toHaveBeenCalledWith('/predictions/sensors/check', { sensors: [] });
    await checkPredictionSensors();
    expect(postJson).toHaveBeenLastCalledWith('/predictions/sensors/check', {});
  });

  it('runLoadForecast calls postJson', async () => {
    postJson.mockResolvedValue({});
    await runLoadForecast();
    expect(postJson).toHaveBeenCalledWith('/predictions/load/forecast', {});
  });

  it('runPvForecast calls postJson', async () => {
    postJson.mockResolvedValue({});
    await runPvForecast();
    expect(postJson).toHaveBeenCalledWith('/predictions/pv/forecast', {});
  });

  it('runCombinedForecast calls postJson', async () => {
    postJson.mockResolvedValue({});
    await runCombinedForecast();
    expect(postJson).toHaveBeenCalledWith('/predictions/forecast', {});
  });

  it('fetchForecast is alias for runCombinedForecast', () => {
    expect(fetchForecast).toBe(runCombinedForecast);
  });

  it('fetchPlanAccuracy calls getJson', async () => {
    getJson.mockResolvedValue({});
    await fetchPlanAccuracy();
    expect(getJson).toHaveBeenCalledWith('/plan-accuracy');
  });

  it('fetchPlanAccuracyHistory calls getJson with days', async () => {
    getJson.mockResolvedValue({});
    await fetchPlanAccuracyHistory(3);
    expect(getJson).toHaveBeenCalledWith('/plan-accuracy/history?days=3');
  });

  it('fetchPlanAccuracyHistory defaults to 7 days', async () => {
    getJson.mockResolvedValue({});
    await fetchPlanAccuracyHistory();
    expect(getJson).toHaveBeenCalledWith('/plan-accuracy/history?days=7');
  });

  it('fetchCalibration calls getJson', async () => {
    getJson.mockResolvedValue({});
    await fetchCalibration();
    expect(getJson).toHaveBeenCalledWith('/plan-accuracy/calibration');
  });

  it('resetCalibrationData calls postJson', async () => {
    postJson.mockResolvedValue({});
    await resetCalibrationData();
    expect(postJson).toHaveBeenCalledWith('/plan-accuracy/calibration/reset', {});
  });

  it('triggerCalibration calls postJson with minDataDays', async () => {
    postJson.mockResolvedValue({});
    await triggerCalibration(5);
    expect(postJson).toHaveBeenCalledWith('/plan-accuracy/calibrate?minDataDays=5', {});
  });

  it('triggerCalibration defaults to minDataDays=1', async () => {
    postJson.mockResolvedValue({});
    await triggerCalibration();
    expect(postJson).toHaveBeenCalledWith('/plan-accuracy/calibrate?minDataDays=1', {});
  });
});
