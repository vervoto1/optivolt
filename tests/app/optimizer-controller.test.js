// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOptimizerController } from '../../app/src/optimizer-controller.js';
import { syncServerClock } from '../../app/src/server-clock.js';

function checkbox(checked = false) {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  return input;
}

function input(value = '') {
  const element = document.createElement('input');
  element.value = value;
  return element;
}

function immediateDebounce(fn) {
  const debounced = vi.fn((...args) => fn(...args));
  debounced.cancel = vi.fn();
  return debounced;
}

function setupController() {
  const rows = [{ tIdx: 0, timestampMs: 1714586400000, soc_percent: 55 }];
  const rebalanceWindow = { startIdx: 0, endIdx: 0 };
  const summary = { netGridCost_cents: 12.5 };
  const els = {
    cap: input('9000'),
    evDepartureTime: input('07:00'),
    evEnabled: checkbox(true),
    evTargetSoc: input('80'),
    flows: document.createElement('canvas'),
    flows15m: checkbox(false),
    loadpv: document.createElement('canvas'),
    prices: document.createElement('canvas'),
    pushToVictron: checkbox(false),
    run: document.createElement('button'),
    soc: document.createElement('canvas'),
    status: document.createElement('div'),
    step: input('30'),
    table: document.createElement('table'),
    tableDess: checkbox(false),
    tableKwh: checkbox(true),
    tableUnit: document.createElement('span'),
    updateDataBeforeRun: checkbox(true),
  };
  const services = {
    debounce: vi.fn((fn) => immediateDebounce(fn)),
    drawFlowsBarStackSigned: vi.fn(),
    drawLoadPvGrouped: vi.fn(),
    drawPricesStepLines: vi.fn(),
    drawSocChart: vi.fn(),
    fetchLastPlan: vi.fn(),
    fetchPlanStatus: vi.fn().mockResolvedValue({ lastPlanAtMs: null }),
    renderTable: vi.fn(),
    requestRemoteSolve: vi.fn().mockResolvedValue({
      evReadyBy: '2026-05-02T07:00:00.000Z',
      initialSoc_percent: 42,
      rebalanceWindow,
      rows,
      solverStatus: 'optimal',
      summary,
      tsStart: '2026-05-01T12:00:00.000Z',
    }),
    saveConfig: vi.fn().mockResolvedValue(undefined),
    snapshotUI: vi.fn(() => ({ tableShowKwh: els.tableKwh.checked })),
    updateEvPanel: vi.fn(),
    updatePlanMeta: vi.fn(),
    updateRebalanceNudgeUI: vi.fn(),
    updateSummaryUI: vi.fn(),
  };

  const controller = createOptimizerController({ els, services });
  // As if the user had just toggled the kWh column: one edited settings key.
  controller.markSettingsDirty('tableShowKwh');
  return {
    controller,
    els,
    rebalanceWindow,
    rows,
    services,
    summary,
  };
}

/** setupController with extra service overrides. */
function setupControllerWith(extraServices) {
  const { els, services } = setupController();
  const controller = createOptimizerController({ els, services: { ...services, ...extraServices } });
  return { controller, els, services };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('optimizer controller', () => {
  it('persists settings, solves remotely, and renders optimizer outputs', async () => {
    const { controller, els, rebalanceWindow, rows, services, summary } = setupController();

    await controller.onRun();

    expect(services.saveConfig).toHaveBeenCalledWith({ tableShowKwh: true });
    expect(services.requestRemoteSolve).toHaveBeenCalledWith({
      updateData: true,
      writeToVictron: false,
    });
    expect(services.updatePlanMeta).toHaveBeenCalledWith(
      els,
      42,
      '2026-05-01T12:00:00.000Z',
    );
    expect(services.updateSummaryUI).toHaveBeenCalledWith(els, summary);
    expect(services.updateRebalanceNudgeUI).toHaveBeenCalledWith(els, undefined);

    const tableArgs = services.renderTable.mock.calls[0][0];
    expect(tableArgs.rows).toBe(rows);
    expect(tableArgs.cfg).toEqual({ batteryCapacity_Wh: 9000, stepSize_m: 30 });
    expect(tableArgs.targets).toEqual({ table: els.table, tableUnit: els.tableUnit });
    expect(tableArgs.showKwh).toBe(true);
    expect(tableArgs.showDess).toBe(false);
    expect(tableArgs.rebalanceWindow).toBe(rebalanceWindow);
    expect(tableArgs.evSettings).toEqual({
      departureTime: '2026-05-02T07:00:00.000Z', // the server's deadline, as sent with the plan
      targetSoc_percent: 80,
    });

    expect(services.drawFlowsBarStackSigned).toHaveBeenCalledWith(
      els.flows,
      rows,
      30,
      rebalanceWindow,
      tableArgs.evSettings,
      60,
    );
    expect(services.drawSocChart).toHaveBeenCalledWith(els.soc, rows, 30, tableArgs.evSettings, null);
    expect(services.drawPricesStepLines).toHaveBeenCalledWith(els.prices, rows, 30);
    expect(services.drawLoadPvGrouped).toHaveBeenCalledWith(els.loadpv, rows, 30);
    expect(services.updateEvPanel).toHaveBeenCalledWith(els, rows, summary, 30, null, '2026-05-02T07:00:00.000Z');
    expect(els.status.textContent).toBe('Plan updated');
    expect(els.run.disabled).toBe(false);
    expect(els.run.classList.contains('loading')).toBe(false);
  });

  it('feeds the EV preview into the EV panel only, never the overview SoC chart', async () => {
    const { controller, els, rows, services, summary } = setupController();
    const previewRows = [{ timestampMs: 1, ev_soc_percent: 60, soc_percent: 50 }];
    const previewSummary = { evChargeTotal_kWh: 1, evChargeFromGrid_kWh: 1, evChargeFromPv_kWh: 0, evChargeFromBattery_kWh: 0 };
    const evPreview = { rows: previewRows, summary: previewSummary, liveSoc_percent: 55, hasSchedule: true };
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 42, rows, solverStatus: 'optimal', summary,
      tsStart: '2026-05-01T12:00:00.000Z', evPreview,
    });

    await controller.onRun();

    // The overview SoC chart reflects only the real plan — the preview is NOT
    // overlaid (5th arg stays null); it only goes to the EV tab.
    expect(services.drawSocChart).toHaveBeenCalledWith(els.soc, rows, 30, expect.anything(), null);
    // EV panel renders the preview schedule + summary and receives the preview object.
    expect(services.updateEvPanel).toHaveBeenCalledWith(els, previewRows, previewSummary, 30, evPreview, null);
  });

  it('draws every panel at the deadline of the plan on screen, whatever the form holds', async () => {
    const { controller, els, rows, services } = setupController();
    services.fetchLastPlan.mockResolvedValue({ rows, solverStatus: 'Optimal', evReadyBy: '2026-05-03T07:00:00.000Z' });

    await controller.hydrateFromCachedPlan();
    els.evDepartureTime.value = '18:00'; // edited, not solved yet
    controller.onTableDisplayChange({});

    const deadline = expect.objectContaining({ departureTime: '2026-05-03T07:00:00.000Z' });
    expect(services.renderTable).toHaveBeenCalledTimes(2);
    for (const [args] of services.renderTable.mock.calls) expect(args.evSettings).toEqual(deadline);
    expect(services.drawFlowsBarStackSigned.mock.calls[0][4]).toEqual(deadline);
    expect(services.drawSocChart.mock.calls[0][3]).toEqual(deadline);
    expect(services.updateEvPanel.mock.calls[0][5]).toBe('2026-05-03T07:00:00.000Z');
  });

  it('re-renders cached table rows when table display toggles change', async () => {
    const { controller, els, services } = setupController();
    await controller.onRun();
    services.renderTable.mockClear();
    services.saveConfig.mockClear();

    els.tableKwh.checked = false;
    controller.markSettingsDirty('tableShowKwh');
    controller.onTableDisplayChange({ currentTarget: els.tableKwh });

    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(services.renderTable.mock.calls[0][0].showKwh).toBe(false);
    await vi.waitFor(() => expect(services.saveConfig).toHaveBeenCalledWith({ tableShowKwh: false }));
  });

  it('passes aggregateMinutes=null when flows-15m is checked, 60 when unchecked', async () => {
    const { controller, els, rebalanceWindow, rows, services } = setupController();
    els.flows15m.checked = true;
    await controller.onRun();

    expect(services.drawFlowsBarStackSigned).toHaveBeenLastCalledWith(
      els.flows, rows, 30, rebalanceWindow, expect.any(Object), null,
    );

    services.drawFlowsBarStackSigned.mockClear();
    els.flows15m.checked = false;
    controller.onFlowsAggregationChange();

    expect(services.drawFlowsBarStackSigned).toHaveBeenCalledTimes(1);
    expect(services.drawFlowsBarStackSigned).toHaveBeenLastCalledWith(
      els.flows, rows, 30, rebalanceWindow, expect.any(Object), 60,
    );
  });

  it('onFlowsAggregationChange is a no-op before the first solve', () => {
    const { controller, services } = setupController();
    controller.onFlowsAggregationChange();
    expect(services.drawFlowsBarStackSigned).not.toHaveBeenCalled();
  });

  it('surfaces solver errors in the status line and clears the summary', async () => {
    const { controller, els, services } = setupController();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    services.requestRemoteSolve.mockRejectedValue(new Error('solver exploded'));

    await controller.onRun();

    expect(els.status.textContent).toBe('Error: solver exploded');
    expect(els.status.className).toContain('text-red-600');
    // Summary cleared on failure.
    expect(services.updateSummaryUI).toHaveBeenLastCalledWith(els, null);
    // Run button restored even on the error path.
    expect(els.run.disabled).toBe(false);
    expect(els.run.classList.contains('loading')).toBe(false);
    expect(consoleError).toHaveBeenCalled();
  });

  it('defaults rows to [] and solverStatus to "OK" when the result omits them', async () => {
    const { controller, els, services } = setupController();
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 10,
      tsStart: '2026-05-01T12:00:00.000Z',
      summary: {},
      // no rows array, no solverStatus string
      rows: undefined,
      solverStatus: 42,
    });

    await controller.onRun();

    // No rows -> the table render is skipped (returns false), charts still draw with [].
    expect(services.renderTable).not.toHaveBeenCalled();
    expect(services.drawSocChart).toHaveBeenCalledWith(els.soc, [], 30, expect.anything(), null);
    // A non-string solverStatus is coerced to the "OK" default, which is itself
    // non-"optimal" -> rendered as a (amber) plan-status notice.
    expect(els.status.textContent).toBe('Plan status: OK');
    expect(els.status.className).toContain('text-amber-600');
  });

  it('reports a non-optimal solver status with an amber label', async () => {
    const { controller, els, services } = setupController();
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 10, rows: [{ tIdx: 0 }], summary: {},
      tsStart: '2026-05-01T12:00:00.000Z', solverStatus: 'Infeasible',
    });

    await controller.onRun();

    expect(els.status.textContent).toBe('Plan status: Infeasible');
    expect(els.status.className).toContain('text-amber-600');
  });

  it('announces a Victron write on the success path', async () => {
    const { controller, els, services } = setupController();
    els.pushToVictron.checked = true;
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 10, rows: [{ tIdx: 0 }], summary: {},
      tsStart: '2026-05-01T12:00:00.000Z', solverStatus: 'optimal',
    });

    await controller.onRun();

    expect(services.requestRemoteSolve).toHaveBeenCalledWith({ updateData: true, writeToVictron: true });
    expect(els.status.textContent).toBe('Plan updated and sent to Victron');
    expect(els.status.className).toContain('text-emerald-600');
  });

  it('does nothing in updateRunStatus when there is no status element', async () => {
    const { controller, els, services } = setupController();
    els.status = null; // drop the status node
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 10, rows: [{ tIdx: 0 }], summary: {},
      tsStart: '2026-05-01T12:00:00.000Z', solverStatus: 'optimal',
    });
    // Should complete without throwing despite the missing status element.
    await expect(controller.onRun()).resolves.toBeUndefined();
  });

  it('reports a settings-persistence failure in the status line', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.saveConfig.mockRejectedValue(new Error('disk full'));

    await controller.persistConfig({ foo: 1 });

    expect(els.status.textContent).toBe('Settings error: disk full');
    expect(els.status.className).toContain('text-red-600');
  });

  it('reports a settings save that failed with a bare value, not an Error', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.saveConfig.mockRejectedValue('offline');

    await controller.persistConfig();

    expect(els.status.textContent).toBe('Settings error: offline');
  });

  it('reports a failure to read the form for a save, even a bare thrown value', async () => {
    const snapshotUI = vi.fn(() => { throw 'form unavailable'; });
    const { controller, els, services } = setupControllerWith({ snapshotUI });
    controller.markSettingsDirty('tableShowKwh');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await controller.persistConfig();

    expect(els.status.textContent).toBe('Settings error: form unavailable');
    expect(services.saveConfig).not.toHaveBeenCalled();
  });

  it('ignores server settings that are missing or not an object', () => {
    const hydrateSettingsKeys = vi.fn();
    const { controller } = setupControllerWith({ hydrateSettingsKeys });
    controller.hydrateServerSettings(null);
    controller.hydrateServerSettings('nope');
    expect(hydrateSettingsKeys).not.toHaveBeenCalled();
  });

  it('refills server settings at once while no control has focus', () => {
    const hydrateSettingsKeys = vi.fn();
    const onSettingsRehydrated = vi.fn();
    const { controller, els } = setupControllerWith({ hydrateSettingsKeys, onSettingsRehydrated });
    expect(document.activeElement).toBe(document.body);

    controller.hydrateServerSettings({ stepSize_m: 15 });

    expect(hydrateSettingsKeys).toHaveBeenCalledWith(els, { stepSize_m: 15 }, ['stepSize_m']);
    expect(onSettingsRehydrated).toHaveBeenCalledOnce();
  });

  it('leaves the rebalance checkbox alone when the plan reports no rebalance status', async () => {
    const rebalanceEnabled = checkbox(true);
    const { els, services } = setupController();
    const controller = createOptimizerController({ els: { ...els, rebalanceEnabled }, services });
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 42, rows: [], solverStatus: 'optimal', summary: {}, tsStart: '2026-05-01T12:00:00.000Z',
    });
    await controller.onRun();
    expect(rebalanceEnabled.checked).toBe(true);
  });

  it('tolerates a solve reporting rebalanceStatus on a page without the rebalance checkbox', async () => {
    const { controller, services } = setupController();
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 42, rows: [], solverStatus: 'optimal',
      summary: { rebalanceStatus: 'disabled' }, tsStart: '2026-05-01T12:00:00.000Z',
    });
    await expect(controller.onRun()).resolves.toBeUndefined();
  });

  it('keeps a rejected settings save on screen after the solve succeeds', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const msg = 'dischargeEfficiency_percent must be a number between 1 and 100';
    services.saveConfig.mockRejectedValue(new Error(msg));

    await controller.onRun();

    // The solve still ran (on the stored settings) and rendered...
    expect(services.requestRemoteSolve).toHaveBeenCalledTimes(1);
    expect(services.renderTable).toHaveBeenCalled();
    // ...but the green "Plan updated" never replaces the rejection.
    expect(els.status.textContent).toBe(
      `Settings not saved: ${msg}. Plan updated (using the previously saved settings)`,
    );
    expect(els.status.className).toContain('text-red-600');

    // The next run retries the save and reports it again while it still fails.
    els.pushToVictron.checked = true;
    await controller.onRun();
    expect(services.saveConfig).toHaveBeenCalledTimes(2);
    expect(els.status.textContent).toBe(
      `Settings not saved: ${msg}. Plan updated and sent to Victron (using the previously saved settings)`,
    );

    // Once the save goes through, the plain success label is back.
    services.saveConfig.mockResolvedValue(undefined);
    await controller.onRun();
    expect(els.status.textContent).toBe('Plan updated and sent to Victron');
    expect(els.status.className).toContain('text-emerald-600');
  });

  it('keeps a rejected settings save next to a non-optimal status and a display failure', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.saveConfig.mockRejectedValue(new Error('bad field'));
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 10, rows: [{ tIdx: 0 }], summary: {},
      tsStart: '2026-05-01T12:00:00.000Z', solverStatus: 'Time limit reached',
    });
    services.drawSocChart.mockImplementation(() => { throw new Error('bad SoC data'); });

    await controller.onRun();

    expect(els.status.textContent).toBe(
      'Settings not saved: bad field. Plan status: Time limit reached, but display failed: SoC chart: bad SoC data (using the previously saved settings)',
    );
    expect(els.status.className).toContain('text-red-600');
  });

  it('mentions a rejected settings save when the solve itself then fails', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.saveConfig.mockRejectedValue(new Error('bad field'));
    services.requestRemoteSolve.mockRejectedValue(new Error('solver exploded'));

    await controller.onRun();

    expect(els.status.textContent).toBe('Error: solver exploded (settings not saved: bad field)');
    expect(els.status.className).toContain('text-red-600');
  });

  it('reports a rejected settings save without a status element', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    els.status = null;
    services.saveConfig.mockRejectedValue('not an Error');
    await expect(controller.onRun()).resolves.toBeUndefined();
    expect(services.requestRemoteSolve).toHaveBeenCalledTimes(1);
  });

  it('swallows a settings-persistence failure when there is no status element', async () => {
    const { controller, els, services } = setupController();
    els.status = null;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.saveConfig.mockRejectedValue(new Error('disk full'));
    await expect(controller.persistConfig({ foo: 1 })).resolves.toBeUndefined();
  });

  it('triggers a full solve when a table toggle changes before any plan exists', async () => {
    const { controller, els, services } = setupController();
    // No prior onRun -> lastTableRows empty -> renderScheduleTable returns false.
    controller.onTableDisplayChange({ currentTarget: els.tableDess });
    // The fallback recompute is fire-and-forget; let its async body settle.
    // Falls back to a full recompute.
    await vi.waitFor(() => expect(services.requestRemoteSolve).toHaveBeenCalledTimes(1));
  });

  it('persists a snapshot only when the tableKwh toggle is the change source', async () => {
    const { controller, els, services } = setupController();
    await controller.onRun();
    services.saveConfig.mockClear();

    // A non-tableKwh target re-renders but does not queue a snapshot persist.
    controller.onTableDisplayChange({ currentTarget: els.tableDess });
    expect(services.saveConfig).not.toHaveBeenCalled();
  });

  it('runs without a run button and without a status element', async () => {
    const { controller, els, services } = setupController();
    els.run = null;     // no button to toggle loading / disabled
    els.status = null;  // no status line
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 10, rows: [{ tIdx: 0 }], summary: {},
      tsStart: '2026-05-01T12:00:00.000Z', solverStatus: 'optimal',
    });
    await expect(controller.onRun()).resolves.toBeUndefined();
    expect(services.requestRemoteSolve).toHaveBeenCalled();
  });

  it('handles an error with neither a status element nor a run button', async () => {
    const { controller, els, services } = setupController();
    els.run = null;
    els.status = null;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.requestRemoteSolve.mockRejectedValue(new Error('kaboom'));
    await expect(controller.onRun()).resolves.toBeUndefined();
    // Summary still cleared even with no status node.
    expect(services.updateSummaryUI).toHaveBeenLastCalledWith(els, null);
  });

  it('tolerates a debounce whose returned function has no cancel()', async () => {
    const rows = [{ tIdx: 0 }];
    const els = {
      cap: input('9000'), evEnabled: checkbox(false),
      flows: document.createElement('canvas'), flows15m: checkbox(false),
      loadpv: document.createElement('canvas'), prices: document.createElement('canvas'),
      pushToVictron: checkbox(false), run: document.createElement('button'),
      soc: document.createElement('canvas'), status: document.createElement('div'),
      step: input('30'), table: document.createElement('table'),
      tableDess: checkbox(false), tableKwh: checkbox(false),
      tableUnit: document.createElement('span'), updateDataBeforeRun: checkbox(false),
    };
    const services = {
      // Plain debounce: the returned function exposes no .cancel.
      debounce: (fn) => fn,
      drawFlowsBarStackSigned: vi.fn(), drawLoadPvGrouped: vi.fn(),
      drawPricesStepLines: vi.fn(), drawSocChart: vi.fn(), renderTable: vi.fn(),
      requestRemoteSolve: vi.fn().mockResolvedValue({
        initialSoc_percent: 10, rows, summary: {},
        tsStart: '2026-05-01T12:00:00.000Z', solverStatus: 'optimal',
      }),
      saveConfig: vi.fn().mockResolvedValue(undefined),
      snapshotUI: vi.fn(() => ({})), updateEvPanel: vi.fn(),
      updatePlanMeta: vi.fn(), updateRebalanceNudgeUI: vi.fn(), updateSummaryUI: vi.fn(),
    };
    const controller = createOptimizerController({ els, services });
    await expect(controller.onRun()).resolves.toBeUndefined();
    expect(services.requestRemoteSolve).toHaveBeenCalled();
  });

  it('coerces an empty EV target SoC to null while the EV switch is on', async () => {
    const { controller, els, services } = setupController();
    els.evEnabled.checked = true;
    els.evTargetSoc = input(''); // parseFloat('') -> NaN -> || null
    await controller.onRun();
    const tableArgs = services.renderTable.mock.calls[0][0];
    expect(tableArgs.evSettings.targetSoc_percent).toBeNull();
  });

  it('returns null EV settings when the EV master switch is off', async () => {
    const { controller, els, services } = setupController();
    els.evEnabled.checked = false;
    await controller.onRun();

    const tableArgs = services.renderTable.mock.calls[0][0];
    expect(tableArgs.evSettings).toBeNull();
    // The flows chart also receives null EV settings.
    expect(services.drawFlowsBarStackSigned).toHaveBeenLastCalledWith(
      els.flows, expect.anything(), 30, expect.anything(), null, 60,
    );
  });

  // --- cached-plan hydration (GET /calculate/last) ---

  function cachedPlan(overrides = {}) {
    return {
      initialSoc_percent: 42,
      rows: [{ tIdx: 0, timestampMs: 1714586400000, soc_percent: 55 }],
      solverStatus: 'Optimal',
      summary: { netGridCost_cents: 12.5 },
      tsStart: '2026-05-01T12:00:00.000Z',
      computedAtMs: Date.now() - 5 * 60_000,
      ...overrides,
    };
  }

  it('hydrates the UI from the cached plan without solving or persisting', async () => {
    const { controller, els, services, summary } = setupController();
    services.fetchLastPlan.mockResolvedValue(cachedPlan());

    const result = await controller.hydrateFromCachedPlan();

    expect(result.ageMs).toBeGreaterThanOrEqual(5 * 60_000);
    expect(result.ageMs).toBeLessThan(5 * 60_000 + 5_000);
    expect(services.requestRemoteSolve).not.toHaveBeenCalled();
    expect(services.saveConfig).not.toHaveBeenCalled();
    expect(services.updatePlanMeta).toHaveBeenCalledWith(els, 42, '2026-05-01T12:00:00.000Z');
    expect(services.updateSummaryUI).toHaveBeenCalledWith(els, summary);
    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(services.drawSocChart).toHaveBeenCalledTimes(1);
    expect(services.updateEvPanel).toHaveBeenCalledTimes(1);
    expect(els.status.textContent).toBe('Plan loaded (5 min ago)');
    expect(els.status.className).toContain('text-emerald-600');
  });

  it('labels a cached plan younger than a minute "just now"', async () => {
    const { controller, els, services } = setupController();
    services.fetchLastPlan.mockResolvedValue(cachedPlan({ computedAtMs: Date.now() }));

    await controller.hydrateFromCachedPlan();

    expect(els.status.textContent).toBe('Plan loaded (just now)');
  });

  it('reports Infinity age when the cached plan carries no computedAtMs', async () => {
    const { controller, els, services } = setupController();
    services.fetchLastPlan.mockResolvedValue(cachedPlan({ computedAtMs: undefined }));

    const result = await controller.hydrateFromCachedPlan();

    expect(result.ageMs).toBe(Infinity);
    expect(els.status.textContent).toBe('Plan loaded (age unknown)');
  });

  it('shows an amber plan-status notice for a non-optimal cached plan', async () => {
    const { controller, els, services } = setupController();
    services.fetchLastPlan.mockResolvedValue(cachedPlan({ solverStatus: 'Infeasible' }));

    await controller.hydrateFromCachedPlan();

    expect(els.status.textContent).toBe('Plan status: Infeasible');
    expect(els.status.className).toContain('text-amber-600');
  });

  it('coerces a non-string cached solver status to the non-optimal "OK" notice', async () => {
    const { controller, els, services } = setupController();
    services.fetchLastPlan.mockResolvedValue(cachedPlan({ solverStatus: undefined }));

    await controller.hydrateFromCachedPlan();

    expect(els.status.textContent).toBe('Plan status: OK');
    expect(els.status.className).toContain('text-amber-600');
  });

  it('returns null when the cached-plan fetch fails (404 or network)', async () => {
    const { controller, services } = setupController();
    services.fetchLastPlan.mockRejectedValue(new Error('No plan computed yet'));

    expect(await controller.hydrateFromCachedPlan()).toBeNull();
    expect(services.updatePlanMeta).not.toHaveBeenCalled();
  });

  it('returns null for a cached plan with no rows', async () => {
    const { controller, services } = setupController();

    services.fetchLastPlan.mockResolvedValue(null);
    expect(await controller.hydrateFromCachedPlan()).toBeNull();

    services.fetchLastPlan.mockResolvedValue(cachedPlan({ rows: [] }));
    expect(await controller.hydrateFromCachedPlan()).toBeNull();

    expect(services.updatePlanMeta).not.toHaveBeenCalled();
  });

  it('hydrates from the cached plan without a status element', async () => {
    const { controller, els, services } = setupController();
    els.status = null;
    services.fetchLastPlan.mockResolvedValue(cachedPlan());

    const result = await controller.hydrateFromCachedPlan();

    expect(result).not.toBeNull();
    expect(services.updatePlanMeta).toHaveBeenCalled();
  });

  // --- settings persist dirty-check ---

  it('sends nothing at the boot-time run when no setting was edited', async () => {
    const { controller, els, services } = setupController();
    await controller.persistConfig(); // the edit from setupController is saved
    services.saveConfig.mockClear();

    await controller.onRun();
    expect(services.saveConfig).not.toHaveBeenCalled();

    // A real edit persists again.
    els.tableKwh.checked = false;
    controller.markSettingsDirty('tableShowKwh');
    await controller.persistConfig();
    expect(services.saveConfig).toHaveBeenCalledWith({ tableShowKwh: false });
  });

  it('does not re-persist a saved edit twice', async () => {
    const { controller, services } = setupController();

    await controller.persistConfig();
    await controller.persistConfig();

    expect(services.saveConfig).toHaveBeenCalledTimes(1);
  });

  it('retries persisting after a failed save', async () => {
    const { controller, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.saveConfig.mockRejectedValueOnce(new Error('disk full'));

    await controller.persistConfig();
    await controller.persistConfig();

    // The failed attempt leaves the key edited, so the retry still POSTs it.
    expect(services.saveConfig).toHaveBeenCalledTimes(2);
    expect(services.saveConfig).toHaveBeenLastCalledWith({ tableShowKwh: true });
  });
});

describe('optimizer controller — render failure isolation', () => {
  it('keeps a solved plan on screen when one chart throws, drawing every other panel', async () => {
    const { controller, els, services, summary } = setupController();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    services.drawSocChart.mockImplementation(() => { throw new Error('bad SoC data'); });

    await controller.onRun();

    expect(els.status.textContent).toBe('Plan calculated, but display failed: SoC chart: bad SoC data');
    expect(els.status.className).toContain('text-amber-600');
    // The summary is the one from the plan, never cleared.
    expect(services.updateSummaryUI).toHaveBeenCalledWith(els, summary);
    expect(services.updateSummaryUI).not.toHaveBeenCalledWith(els, null);
    // Panels after the failing chart still render.
    expect(services.drawPricesStepLines).toHaveBeenCalled();
    expect(services.drawLoadPvGrouped).toHaveBeenCalled();
    expect(services.updateEvPanel).toHaveBeenCalled();
    expect(services.renderTable).toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith('Failed to render SoC chart:', expect.any(Error));
    expect(els.run.disabled).toBe(false);
  });

  it('says the plan was sent to Victron and counts further failures', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    els.pushToVictron.checked = true;
    services.updatePlanMeta.mockImplementation(() => { throw new Error('meta'); });
    services.updateEvPanel.mockImplementation(() => { throw new Error('ev'); });

    await controller.onRun();

    expect(services.requestRemoteSolve).toHaveBeenCalledWith({ updateData: true, writeToVictron: true });
    expect(els.status.textContent).toBe('Plan calculated and sent to Victron, but display failed: plan info: meta (+1 more)');
    expect(els.status.className).toContain('text-amber-600');
    expect(services.drawFlowsBarStackSigned).toHaveBeenCalled();
  });

  it('a cached plan whose render fails still counts as loaded, so boot does not re-solve', async () => {
    const { controller, els, services, rows } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.fetchLastPlan.mockResolvedValue({
      rows,
      summary: {},
      solverStatus: 'Optimal',
      computedAtMs: Date.now() - 5 * 60_000,
    });
    services.renderTable.mockImplementation(() => { throw new Error('table blew up'); });

    const hydrated = await controller.hydrateFromCachedPlan();

    expect(hydrated).toEqual({ ageMs: expect.any(Number) });
    expect(els.status.textContent).toBe('Plan loaded (5 min ago), but display failed: schedule: table blew up');
    expect(els.status.className).toContain('text-amber-600');
    expect(services.drawSocChart).toHaveBeenCalled();
    expect(services.requestRemoteSolve).not.toHaveBeenCalled();
  });

  it('keeps a non-optimal solver status in front of a display failure', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.requestRemoteSolve.mockResolvedValue({
      initialSoc_percent: 10, rows: [{ tIdx: 0 }], summary: {},
      tsStart: '2026-05-01T12:00:00.000Z', solverStatus: 'Time limit reached',
    });
    services.drawSocChart.mockImplementation(() => { throw new Error('bad SoC data'); });

    await controller.onRun();

    expect(els.status.textContent).toBe('Plan status: Time limit reached, but display failed: SoC chart: bad SoC data');
    expect(els.status.className).toContain('text-amber-600');
  });

  it('keeps a cached plan\'s non-optimal status in front of a display failure', async () => {
    const { controller, els, services, rows } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    services.fetchLastPlan.mockResolvedValue({
      rows,
      summary: {},
      solverStatus: 'Time limit reached',
      computedAtMs: Date.now() - 5 * 60_000,
    });
    services.renderTable.mockImplementation(() => { throw new Error('table blew up'); });

    await controller.hydrateFromCachedPlan();

    expect(els.status.textContent).toBe('Plan status: Time limit reached, but display failed: schedule: table blew up');
    expect(els.status.className).toContain('text-amber-600');
  });

  it('tolerates a render failure without a status element', async () => {
    const { controller, els, services } = setupController();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    els.status = null;
    services.drawPricesStepLines.mockImplementation(() => { throw 'not an Error'; });

    await expect(controller.onRun()).resolves.toBeUndefined();
    expect(services.drawLoadPvGrouped).toHaveBeenCalled();
  });
});

describe('optimizer controller — an open page follows the server', () => {
  const MINUTE = 60_000;
  const NOW = Date.parse('2026-12-24T09:00:00Z');
  const row = (timestampMs, soc_percent = 50) => ({ tIdx: 0, timestampMs, soc_percent });
  const plan = (computedAtMs, overrides = {}) => ({
    initialSoc_percent: 42, rows: [row(NOW), row(NOW + 15 * MINUTE)], solverStatus: 'Optimal', summary: {}, computedAtMs, ...overrides,
  });
  const status = (els) => [els.status.textContent, /emerald|amber|red/.exec(els.status.className)?.[0]];
  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** A page that shows a plan of NOW and follows the server, which has `next`. */
  async function openPage(services = {}, els = {}) {
    const page = setupControllerWith(services);
    Object.assign(page.els, els);
    page.services.fetchLastPlan.mockResolvedValue(plan(NOW));
    await page.controller.hydrateFromCachedPlan();
    page.controller.followServerPlans();
    page.services.renderTable.mockClear();
    page.services.fetchLastPlan.mockClear();
    return page;
  }

  let removeListeners;
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const added = [];
    const add = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation((...args) => { added.push(args); add(...args); });
    removeListeners = () => { for (const args of added) document.removeEventListener(...args); };
  });
  afterEach(() => {
    removeListeners();
    getSelection().removeAllRanges();
    syncServerClock(undefined);
    vi.useRealTimers();
  });

  it('draws nothing while its own solve runs, and drops the answer that solve has overtaken', async () => {
    const { controller, els, services } = await openPage();
    let answerCheck;
    services.fetchLastPlan.mockReturnValue(new Promise((resolve) => { answerCheck = resolve; }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    const { signal } = services.fetchLastPlan.mock.lastCall[0];
    expect(signal.aborted).toBe(false);

    let answerSolve;
    services.requestRemoteSolve.mockReturnValue(new Promise((resolve) => { answerSolve = resolve; }));
    const run = controller.onRun();
    expect(signal.aborted).toBe(true);
    answerCheck(plan(NOW + 2 * MINUTE));
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(services.fetchLastPlan).toHaveBeenCalledTimes(1);
    expect(services.renderTable).not.toHaveBeenCalled();
    expect(els.status.textContent).toBe('Calculating…');

    answerSolve(plan(NOW + 4 * MINUTE));
    await run;
    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(status(els)).toEqual(['Plan updated', 'emerald']);

    // The server still has an older plan: never over the newer one.
    services.fetchLastPlan.mockResolvedValue(plan(NOW + 2 * MINUTE));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(status(els)).toEqual(['Plan updated (1 min ago)', 'emerald']);
  });

  it('waits for the last of two overlapping solves', async () => {
    const { controller, services } = await openPage();
    const answers = [];
    services.requestRemoteSolve.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    const runs = [controller.onRun(), controller.onRun()];
    await settle();
    answers[0](plan(NOW + MINUTE));
    await runs[0];
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(services.fetchLastPlan).not.toHaveBeenCalled();
    answers[1](plan(NOW + 2 * MINUTE));
    await runs[1];
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.fetchLastPlan).toHaveBeenCalledTimes(1);
  });

  it('gives up on a request that hangs when the next one is due', async () => {
    const { services } = await openPage();
    services.fetchLastPlan.mockReturnValueOnce(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(MINUTE);
    services.fetchLastPlan.mockResolvedValue(plan(NOW + MINUTE));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.fetchLastPlan.mock.calls[0][0].signal.aborted).toBe(true);
    expect(services.renderTable).toHaveBeenCalledTimes(1);
  });

  it('sends the ETag of the last plan it got, not that of an answer it could not use', async () => {
    const answer = (etag, body) => ({ onEtag }) => { onEtag(etag); return Promise.resolve(body); };
    const { controller, services } = setupController();
    services.fetchLastPlan.mockImplementation(answer('"load"', plan(NOW)));
    await controller.hydrateFromCachedPlan();
    controller.followServerPlans();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.fetchLastPlan.mock.lastCall[0].etag).toBe('"load"');
    services.fetchLastPlan.mockImplementation(answer('"a"', plan(NOW + 1)));
    await vi.advanceTimersByTimeAsync(MINUTE);
    services.fetchLastPlan.mockImplementation(answer('"login"', '<html>'));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.fetchLastPlan.mock.lastCall[0].etag).toBe('"a"');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.fetchLastPlan.mock.lastCall[0].etag).toBe('"a"');
  });

  it('draws the car preview that the server finished after the plan itself', async () => {
    const { services } = await openPage();
    const evPreview = { rows: [row(NOW, 60)], summary: {}, computedAtMs: NOW + 5 };
    services.fetchLastPlan.mockResolvedValue(plan(NOW, { evPreview }));
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(services.updateEvPanel).toHaveBeenCalledTimes(2);
    expect(services.updateEvPanel.mock.lastCall[4]).toBe(evPreview);
  });

  it('waits with drawing while text of the plan is selected', async () => {
    const panel = document.createElement('main');
    panel.id = 'panel-optimizer';
    panel.textContent = '12.34';
    const other = document.createElement('p');
    other.textContent = 'elsewhere';
    document.body.append(panel, other);
    const { services } = await openPage();
    services.fetchLastPlan.mockResolvedValue(plan(NOW + MINUTE));

    getSelection().selectAllChildren(panel);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(services.fetchLastPlan).not.toHaveBeenCalled();
    expect(getSelection().toString()).toBe('12.34');

    // Selected while the answer was on its way.
    getSelection().removeAllRanges();
    services.fetchLastPlan.mockImplementationOnce(() => {
      getSelection().selectAllChildren(panel);
      return Promise.resolve(plan(NOW + MINUTE));
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.renderTable).not.toHaveBeenCalled();

    // A selection that the plan is no part of does not hold it up.
    getSelection().selectAllChildren(other);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(getSelection().toString()).toBe('elsewhere');
  });

  it('keeps "Settings not saved" until the settings are saved, then goes on counting', async () => {
    const { controller, els, services } = await openPage();
    services.saveConfig.mockRejectedValue(new Error('maxSoc_percent (5) is too low'));
    controller.markSettingsDirty('tableShowKwh');
    await controller.persistConfig();
    services.fetchLastPlan.mockResolvedValue(plan(NOW + MINUTE));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(status(els)).toEqual(['Settings error: maxSoc_percent (5) is too low', 'red']);

    services.requestRemoteSolve.mockResolvedValue(plan(NOW + 2 * MINUTE));
    await controller.onRun();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(els.status.textContent).toMatch(/^Settings not saved: .* Plan updated \(using/);

    services.saveConfig.mockResolvedValue(undefined);
    await controller.persistConfig();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(status(els)).toEqual(['Plan updated (2 min ago)', 'emerald']);
  });

  it('keeps the error of a failed solve until a plan made after it', async () => {
    const { controller, els, services } = await openPage();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    services.requestRemoteSolve.mockRejectedValue(new Error('infeasible'));
    await controller.onRun();
    services.fetchLastPlan.mockResolvedValue(plan(NOW + MINUTE)); // made before the failure
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(status(els)).toEqual(['Error: infeasible', 'red']);

    services.fetchLastPlan.mockResolvedValue(plan(NOW + 3 * MINUTE + 1));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(status(els)).toEqual(['Plan loaded (1 min ago)', 'emerald']);
  });

  it('drops an answer about sending that its own solve has overtaken', async () => {
    const { controller, els, services } = await openPage({}, { pushToVictron: checkbox(true) });
    services.fetchLastPlan.mockRejectedValue(new Error('304'));
    services.requestRemoteSolve.mockRejectedValue(new Error('not sent'));
    await controller.onRun();
    let answer;
    services.fetchPlanStatus.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.fetchPlanStatus).toHaveBeenCalledExactlyOnceWith({ signal: expect.any(AbortSignal) });
    expect(status(els)).toEqual(['Error: not sent', 'red']);

    const run = controller.onRun();
    expect(services.fetchPlanStatus.mock.lastCall[0].signal.aborted).toBe(true);
    await run; // failed again
    answer({ lastPlanAtMs: Date.now() + 1 });
    await settle();
    expect(status(els)).toEqual(['Error: not sent', 'red']);
  });

  it('keeps naming settings that are not saved after the plan of a failed solve was sent', async () => {
    const { controller, els, services } = await openPage({}, { pushToVictron: checkbox(true) });
    services.fetchLastPlan.mockRejectedValue(new Error('304'));
    services.saveConfig.mockRejectedValue(new Error('disk full'));
    services.requestRemoteSolve.mockRejectedValue(new Error('not sent'));
    controller.markSettingsDirty('tableShowKwh');
    await controller.onRun();
    services.fetchPlanStatus.mockResolvedValue({ lastPlanAtMs: NOW + 1 });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(services.fetchPlanStatus).toHaveBeenCalledTimes(1);
    expect(status(els)).toEqual(['Error: not sent (settings not saved: disk full)', 'red']);

    services.saveConfig.mockResolvedValue(undefined);
    await controller.persistConfig();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(status(els)).toEqual(['Plan loaded (3 min ago)', 'emerald']);
  });

  it('no longer names the settings once they are saved, while the plan of the failed solve is still not sent', async () => {
    const { controller, els, services } = await openPage({}, { pushToVictron: checkbox(true) });
    services.saveConfig.mockRejectedValueOnce(new Error('disk full'));
    services.requestRemoteSolve.mockRejectedValue(new Error('not sent'));
    controller.markSettingsDirty('tableShowKwh');
    await controller.onRun();
    expect(status(els)).toEqual(['Error: not sent (settings not saved: disk full)', 'red']);
    await controller.persistConfig();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(status(els)).toEqual(['Error: not sent', 'red']);
  });

  it('lets a plan on screen hold back others until it lies more than a minute in the future of the server', async () => {
    const { services } = await openPage();
    const setServerBack = (ms) => syncServerClock(new Date(Date.now() - ms).toUTCString()); // reads half a second later
    const nextCheck = async (answer) => {
      services.fetchLastPlan.mockResolvedValue(answer);
      await vi.advanceTimersByTimeAsync(MINUTE);
      return services.renderTable.mock.calls.length;
    };
    setServerBack(2 * MINUTE);
    expect(await nextCheck(plan(NOW - 1))).toBe(0); // the plan on screen lies 59.5 s ahead

    setServerBack(60 * MINUTE);
    expect(await nextCheck(plan(NOW))).toBe(0); // the same plan again
    expect(await nextCheck(plan(undefined))).toBe(0);
    expect(await nextCheck(plan(NOW - 56 * MINUTE))).toBe(1);
    expect(await nextCheck(plan(NOW - 57 * MINUTE))).toBe(1); // older than the one now on screen
  });

  it('leaves the message of another part of the page alone until that part lets go', async () => {
    const { controller, els, services } = await openPage();
    let held = true;
    els.status.textContent = 'VRM error: 502';
    controller.holdStatus(() => held);
    services.fetchLastPlan.mockResolvedValue(plan(NOW + MINUTE));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(services.renderTable).toHaveBeenCalledTimes(1);
    expect(els.status.textContent).toBe('VRM error: 502');
    held = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(els.status.textContent).toBe('Plan loaded (2 min ago)');
  });

  it('says nothing about a plan it does not have', async () => {
    const { controller, els, services } = setupController();
    els.status.textContent = 'Error: no plan';
    services.fetchLastPlan.mockRejectedValue(new Error('No plan computed yet'));
    controller.followServerPlans();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(els.status.textContent).toBe('Error: no plan');
  });

  it('measures two planning intervals by the stored setting, not by a number being typed', async () => {
    const autoCalcInterval = input('20');
    const { controller, els } = await openPage({}, { autoCalcInterval });
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    autoCalcInterval.value = '1';
    controller.markSettingsDirty('autoCalculate');
    await vi.advanceTimersByTimeAsync(37 * MINUTE);
    expect(status(els)).toEqual(['Plan loaded (40 min ago)', 'emerald']);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(status(els)).toEqual(['Plan loaded (41 min ago)', 'amber']);
  });

  it('keeps naming a display failure, with the age of the plan', async () => {
    const { els } = await openPage({ drawSocChart: vi.fn(() => { throw new Error('bad'); }) });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(status(els)).toEqual(['Plan loaded (2 min ago), but display failed: SoC chart: bad', 'amber']);
  });

  it('draws with the step of the plan, not with a step size being typed', async () => {
    const { els, services } = await openPage();
    els.step.value = '1';
    services.fetchLastPlan.mockResolvedValue(plan(NOW + MINUTE));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(services.renderTable.mock.lastCall[0].cfg.stepSize_m).toBe(15);
    expect(services.drawSocChart.mock.lastCall[2]).toBe(15);
  });

  it('follows a rebalance the server ended, unless the switch was just used here', async () => {
    const rebalanceEnabled = checkbox(true);
    const { controller, services } = await openPage({}, { rebalanceEnabled });
    controller.markSettingsDirty('rebalanceEnabled');
    services.snapshotUI.mockReturnValue({ rebalanceEnabled: true });
    await controller.persistConfig();
    // May have been made before that save.
    services.fetchLastPlan.mockResolvedValue(plan(NOW + MINUTE, { summary: { rebalanceStatus: 'disabled' } }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(rebalanceEnabled.checked).toBe(true);
    services.fetchLastPlan.mockResolvedValue(plan(NOW + 2 * MINUTE, { summary: { rebalanceStatus: 'disabled' } }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(rebalanceEnabled.checked).toBe(false);
    expect(services.saveConfig).toHaveBeenCalledTimes(1);
  });
});
