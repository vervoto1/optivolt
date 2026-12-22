import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../api/services/settings-store.ts', () => ({
  loadSettings: vi.fn(),
}));

vi.mock('../../../api/services/data-store.ts', () => ({
  loadData: vi.fn(),
  saveData: vi.fn(),
  updateData: vi.fn(),
}));

vi.mock('../../../api/services/efficiency-calibrator.ts', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    loadCalibration: vi.fn(),
    loadEvCalibration: vi.fn(),
  };
});

// Mock ha-client for fetchHaEntityState — needed because config-builder imports it directly
vi.mock('../../../api/services/ha-client.ts', () => ({
  fetchHaEntityState: vi.fn(),
}));

import { buildSolverConfigFromSettings, buildPlannerConfig, applyCalibration, applyEvCalibration, getSolverInputs, REBALANCE_PENDING_GIVE_UP_MS, REBALANCE_START_TOLERANCE_PERCENT } from '../../../api/services/config-builder.ts';
import { buildLP } from '../../../lib/build-lp.ts';
import { loadSettings } from '../../../api/services/settings-store.ts';
import { loadData, saveData, updateData } from '../../../api/services/data-store.ts';
import { wireUpdateData } from '../helpers/data-store-mock.js';
import { loadCalibration, loadEvCalibration } from '../../../api/services/efficiency-calibrator.ts';
import { fetchHaEntityState } from '../../../api/services/ha-client.ts';

const NOW_STRING = '2024-01-01T12:00:00Z';
const MID_SLOT_NOW_STRING = '2024-01-01T14:22:00Z';
const NOW_MS = new Date(NOW_STRING).getTime();

const mockSettings = {
  stepSize_m: 15,
  batteryCapacity_Wh: 10000,
  minSoc_percent: 20,
  maxSoc_percent: 100,
  maxChargePower_W: 1000,
  maxDischargePower_W: 1000,
  maxGridImport_W: 2000,
  maxGridExport_W: 2000,
  chargeEfficiency_percent: 95,
  dischargeEfficiency_percent: 95,
  batteryCost_cent_per_kWh: 0,
  idleDrain_W: 0,
  terminalSocValuation: 'zero',
  terminalSocCustomPrice_cents_per_kWh: 0,
  dataSources: { load: 'vrm', pv: 'vrm', prices: 'vrm', soc: 'mqtt' },
  dessAlgorithm: 'v1',
  rebalanceEnabled: false,
  rebalanceHoldHours: 3,
};

// 96 slots of data starting at NOW so there's always sufficient future data
const makeData = (rebalanceState = undefined) => ({
  load: { start: NOW_STRING, step: 15, values: Array(96).fill(100) },
  pv: { start: NOW_STRING, step: 15, values: Array(96).fill(0) },
  importPrice: { start: NOW_STRING, step: 15, values: Array(96).fill(10) },
  exportPrice: { start: NOW_STRING, step: 15, values: Array(96).fill(5) },
  soc: { timestamp: NOW_STRING, value: 50 },
  rebalanceState,
});

// updateData keeps the real load → mutate → save contract (clearAllMocks keeps it).
beforeEach(() => {
  wireUpdateData({ loadData, saveData, updateData });
});

describe('buildSolverConfigFromSettings — rebalancing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not include rebalance fields when rebalanceEnabled is false', () => {
    const cfg = buildSolverConfigFromSettings(mockSettings, makeData(), NOW_MS);
    expect(cfg.rebalanceHoldSlots).toBeUndefined();
    expect(cfg.rebalanceRemainingSlots).toBeUndefined();
    expect(cfg.rebalanceTargetSoc_percent).toBeUndefined();
    expect(cfg.rebalanceMaxStartSlot).toBeUndefined();
  });

  it('sets rebalanceRemainingSlots = holdSlots when startMs is null (not started)', () => {
    const settings = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 3 };
    // 3h / (15min / 60) = 3 / 0.25 = 12 slots
    const cfg = buildSolverConfigFromSettings(settings, makeData({ startMs: null }), NOW_MS);
    expect(cfg.rebalanceHoldSlots).toBe(12);
    expect(cfg.rebalanceRemainingSlots).toBe(12);
    expect(cfg.rebalanceTargetSoc_percent).toBe(100);
    // Not started yet: the solver is free to place the window
    expect(cfg.rebalanceMaxStartSlot).toBeUndefined();
  });

  it('counts down correctly when startMs is set (mid-cycle)', () => {
    const settings = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 3 };
    // 2 slots elapsed (30 min ago): remaining = 12 - 2 = 10
    const startMs = NOW_MS - 2 * 15 * 60_000;
    const cfg = buildSolverConfigFromSettings(settings, makeData({ startMs }), NOW_MS);
    expect(cfg.rebalanceHoldSlots).toBe(12);
    expect(cfg.rebalanceRemainingSlots).toBe(10);
  });

  it('pins a started hold to slot 0 (rebalanceMaxStartSlot = 0)', () => {
    const settings = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 3 };
    const startMs = NOW_MS - 2 * 15 * 60_000;
    const cfg = buildSolverConfigFromSettings(settings, makeData({ startMs }), NOW_MS);
    expect(cfg.rebalanceMaxStartSlot).toBe(0);
  });

  it('returns rebalanceRemainingSlots = 0 when cycle is complete', () => {
    const settings = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 3 };
    // Started 12 slots (3h) ago — cycle is done
    const startMs = NOW_MS - 12 * 15 * 60_000;
    const cfg = buildSolverConfigFromSettings(settings, makeData({ startMs }), NOW_MS);
    expect(cfg.rebalanceRemainingSlots).toBe(0);
    // Nothing left to hold: no start cap either
    expect(cfg.rebalanceMaxStartSlot).toBeUndefined();
  });

  it('gives up on a hold pending for REBALANCE_PENDING_GIVE_UP_MS (solves like a completed cycle)', () => {
    const settings = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 3 };
    const pending = (ageMs) => buildSolverConfigFromSettings(
      settings, makeData({ startMs: null, pendingSinceMs: NOW_MS - ageMs }), NOW_MS,
    );
    expect(pending(REBALANCE_PENDING_GIVE_UP_MS - 1).rebalanceRemainingSlots).toBe(12);
    expect(pending(REBALANCE_PENDING_GIVE_UP_MS).rebalanceRemainingSlots).toBe(0);
    expect(pending(REBALANCE_PENDING_GIVE_UP_MS).rebalanceMaxStartSlot).toBeUndefined();
    // A started hold ignores a stale pending marker.
    const started = buildSolverConfigFromSettings(
      settings, makeData({ startMs: NOW_MS - 15 * 60_000, pendingSinceMs: NOW_MS - 10 * REBALANCE_PENDING_GIVE_UP_MS }), NOW_MS,
    );
    expect(started.rebalanceRemainingSlots).toBe(11);
  });

  it('uses Math.ceil so the hold is never shorter than requested (fractional hours)', () => {
    // 1.1h / 0.25h = 4.4 → ceil → 5 slots (not round-down 4)
    const settings = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 1.1 };
    const cfg = buildSolverConfigFromSettings(settings, makeData({ startMs: null }), NOW_MS);
    expect(cfg.rebalanceHoldSlots).toBe(5); // ceil(4.4) = 5
    expect(cfg.rebalanceRemainingSlots).toBe(5);
  });

  describe('LP hold level within the start tolerance', () => {
    const atSoc = (value, rebalanceState = { startMs: null }) => ({ ...makeData(rebalanceState), soc: { timestamp: NOW_STRING, value } });
    const on = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 3 };

    it('holds at target − tolerance once the live SoC is within the tolerance (DESS target stays full)', () => {
      expect(REBALANCE_START_TOLERANCE_PERCENT).toBe(1);
      for (const value of [99, 99.5, 100]) {
        const cfg = buildSolverConfigFromSettings(on, atSoc(value), NOW_MS);
        expect(cfg.rebalanceHoldSoc_percent).toBe(99);
        expect(cfg.rebalanceTargetSoc_percent).toBe(100);
      }
      // Also for a started (pinned) hold.
      const started = buildSolverConfigFromSettings(on, atSoc(99, { startMs: NOW_MS - 15 * 60_000 }), NOW_MS);
      expect(started.rebalanceMaxStartSlot).toBe(0);
      expect(started.rebalanceHoldSoc_percent).toBe(99);
    });

    it('a started hold keeps the relaxed level when the live SoC dips below the tolerance', () => {
      // Pinned to slot 0: restoring the full target at 98.9 % would make the pin
      // infeasible and push the window later while the countdown runs.
      for (const value of [98.9, 95]) {
        const started = buildSolverConfigFromSettings(on, atSoc(value, { startMs: NOW_MS - 15 * 60_000 }), NOW_MS);
        expect(started.rebalanceMaxStartSlot).toBe(0);
        expect(started.rebalanceHoldSoc_percent).toBe(99);
        expect(started.rebalanceTargetSoc_percent).toBe(100);
      }
    });

    it('caps a not-yet-started hold at slot 0 within the tolerance, like a started one', () => {
      // Left free, the start is decided by a tie-break far below the MIP gap,
      // so the window could land at any near-equal-cost k > 0 every cycle and
      // the hold clock (stamped only from a slot-0 plan) would never start.
      for (const value of [99, 99.5, 100]) {
        expect(buildSolverConfigFromSettings(on, atSoc(value), NOW_MS).rebalanceMaxStartSlot).toBe(0);
        const pending = atSoc(value, { startMs: null, pendingSinceMs: NOW_MS - 3_600_000 });
        expect(buildSolverConfigFromSettings(on, pending, NOW_MS).rebalanceMaxStartSlot).toBe(0);
      }
      // Outside the tolerance the window stays free (it may need to charge first).
      for (const value of [98.9, 50]) {
        expect(buildSolverConfigFromSettings(on, atSoc(value), NOW_MS).rebalanceMaxStartSlot).toBeUndefined();
      }
      // A given-up hold has nothing left to hold: no cap.
      const givenUp = buildSolverConfigFromSettings(
        on, atSoc(100, { startMs: null, pendingSinceMs: NOW_MS - REBALANCE_PENDING_GIVE_UP_MS }), NOW_MS,
      );
      expect(givenUp.rebalanceRemainingSlots).toBe(0);
      expect(givenUp.rebalanceMaxStartSlot).toBeUndefined();
    });

    it('keeps the full target below the tolerance and with nothing left to hold', () => {
      expect(buildSolverConfigFromSettings(on, atSoc(98.9), NOW_MS).rebalanceHoldSoc_percent).toBeUndefined();
      const completed = buildSolverConfigFromSettings(on, atSoc(100, { startMs: NOW_MS - 12 * 15 * 60_000 }), NOW_MS);
      expect(completed.rebalanceRemainingSlots).toBe(0);
      expect(completed.rebalanceHoldSoc_percent).toBeUndefined();
    });

    it('rebalancing off at 99 %: no hold level, and the LP is byte-identical', () => {
      const cfg = buildSolverConfigFromSettings(mockSettings, atSoc(99), NOW_MS);
      expect(Object.keys(cfg).filter(k => k.startsWith('rebalance'))).toEqual([]);
      const { rebalanceHoldSoc_percent: _unused, ...withoutField } = cfg;
      expect(buildLP(cfg)).toBe(buildLP(withoutField));
    });

    it('rebalancing off within the tolerance: no start cap, whatever rebalance state is left over', () => {
      const noState = { ...makeData(), soc: { timestamp: NOW_STRING, value: 100 } };
      expect(noState.rebalanceState).toBeUndefined();
      const plain = buildLP(buildSolverConfigFromSettings(mockSettings, noState, NOW_MS));
      for (const state of [{ startMs: null }, { startMs: null, pendingSinceMs: NOW_MS - 3_600_000 }]) {
        const cfg = buildSolverConfigFromSettings(mockSettings, atSoc(100, state), NOW_MS);
        expect(Object.keys(cfg).filter(k => k.startsWith('rebalance'))).toEqual([]);
        expect(buildLP(cfg)).toBe(plain);
      }
    });
  });

  it('clamps holdSlots to at least 1 when rebalanceHoldHours is 0', () => {
    const settings = { ...mockSettings, rebalanceEnabled: true, rebalanceHoldHours: 0 };
    const cfg = buildSolverConfigFromSettings(settings, makeData({ startMs: null }), NOW_MS);
    expect(cfg.rebalanceHoldSlots).toBeGreaterThanOrEqual(1);
    expect(cfg.rebalanceRemainingSlots).toBeGreaterThanOrEqual(1);
  });
});

describe('buildSolverConfigFromSettings — step fallback and evLoad in error details', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses step=15 when series step is undefined (line 10: step ?? 15)', () => {
    // Line 10: const step = source.step ?? 15
    const data = {
      ...makeData(),
      // omit step in load — should default to 15
      load: { start: NOW_STRING, values: Array(96).fill(100) }, // no step field
      pv: { start: NOW_STRING, step: 15, values: Array(96).fill(0) },
      importPrice: { start: NOW_STRING, step: 15, values: Array(96).fill(10) },
      exportPrice: { start: NOW_STRING, step: 15, values: Array(96).fill(5) },
    };
    // Should not throw — step defaults to 15
    const cfg = buildSolverConfigFromSettings(mockSettings, data, NOW_MS);
    expect(Array.isArray(cfg.load_W)).toBe(true);
  });

  it('includes evLoadEnd in error details when data.evLoad is present', () => {
    // Line 44: ...(data.evLoad ? { evLoadEnd: ... } : {})
    const pastStart = '2024-01-01T10:00:00Z';
    const data = {
      load: { start: pastStart, step: 15, values: [100] },
      pv: { start: pastStart, step: 15, values: [0] },
      importPrice: { start: pastStart, step: 15, values: [10] },
      exportPrice: { start: pastStart, step: 15, values: [5] },
      soc: { timestamp: NOW_STRING, value: 50 },
      evLoad: { start: pastStart, step: 15, values: [0] }, // evLoad present
    };

    let caught;
    try {
      buildSolverConfigFromSettings(mockSettings, data, NOW_MS);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught.message).toBe('Insufficient future data');
    // Error details should include evLoadEnd since data.evLoad is set
    expect(caught.details?.evLoadEnd).toBeDefined();
  });
});

describe('buildSolverConfigFromSettings — insufficient data', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('throws 422 when all series end before now', () => {
    // Series that ended 1 hour before NOW_STRING
    const pastStart = '2024-01-01T10:00:00Z'; // 2h before NOW (12:00)
    const pastData = {
      load: { start: pastStart, step: 15, values: [100] },          // ends 10:15
      pv: { start: pastStart, step: 15, values: [0] },
      importPrice: { start: pastStart, step: 15, values: [10] },
      exportPrice: { start: pastStart, step: 15, values: [5] },
      soc: { timestamp: NOW_STRING, value: 50 },
    };

    expect(() => buildSolverConfigFromSettings(mockSettings, pastData, NOW_MS))
      .toThrow('Insufficient future data');
  });
});

describe('buildSolverConfigFromSettings — initial SoC clamping', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes the measured SoC through when it is at or below maxSoc', () => {
    const settings = { ...mockSettings, maxSoc_percent: 90 };
    const data = { ...makeData(), soc: { timestamp: NOW_STRING, value: 72 } };

    expect(buildSolverConfigFromSettings(settings, data, NOW_MS).initialSoc_percent).toBe(72);
  });

  it('clamps a measured SoC above maxSoc down to maxSoc', () => {
    // Battery sitting at 95% after maxSoc was lowered to 80%: without the clamp the LP
    // would have to shed 15% within slot 0 to satisfy soc_t <= maxSoc_Wh, which can be
    // infeasible at the configured discharge power.
    const settings = { ...mockSettings, maxSoc_percent: 80 };
    const data = { ...makeData(), soc: { timestamp: NOW_STRING, value: 95 } };

    expect(buildSolverConfigFromSettings(settings, data, NOW_MS).initialSoc_percent).toBe(80);
  });
});

describe('buildSolverConfigFromSettings — cvPhase thresholds', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes cvPhase thresholds through filtered and sorted when cvPhase is enabled', () => {
    const settings = {
      ...mockSettings,
      cvPhase: {
        enabled: true,
        thresholds: [
          { soc_percent: 90, maxChargePower_W: 1000 },
          { soc_percent: 80, maxChargePower_W: 2000 },
          { soc_percent: 0, maxChargePower_W: 500 },
          { soc_percent: 70, maxChargePower_W: 0 },
        ],
      },
    };

    const cfg = buildSolverConfigFromSettings(settings, makeData(), NOW_MS);

    expect(cfg.cvPhaseThresholds).toBeDefined();
    expect(cfg.cvPhaseThresholds).toHaveLength(2);
    expect(cfg.cvPhaseThresholds[0].soc_percent).toBe(80);
    expect(cfg.cvPhaseThresholds[1].soc_percent).toBe(90);
  });
});


describe('buildSolverConfigFromSettings — export tariff', () => {
  const STEP_MS = 15 * 60_000;
  // 2027-01-01 00:00 CET; the plan starts 4 slots (1 h) before it.
  const SWITCH = '2027-01-01T00:00:00+01:00';
  const SWITCH_MS = Date.parse('2026-12-31T23:00:00Z');
  const START_MS = SWITCH_MS - 4 * STEP_MS;
  const START = new Date(START_MS).toISOString();

  const tariff = (overrides = {}) => ({
    mode: 'auto',
    effectiveFrom: SWITCH,
    fee_cents_per_kWh: 0,
    negativePrice: 'floorZero',
    terminalSocValuation: 'tailMin',
    terminalTail_h: 6,
    ...overrides,
  });

  // 96 slots of 2026/2027 data; import ramps 20..115 c so the tail minimum is easy to read.
  const makeTariffData = (overrides = {}) => ({
    load: { start: START, step: 15, values: Array(96).fill(100) },
    pv: { start: START, step: 15, values: Array(96).fill(0) },
    importPrice: { start: START, step: 15, values: Array.from({ length: 96 }, (_, t) => 20 + t) },
    exportPrice: { start: START, step: 15, values: Array(96).fill(30) },
    soc: { timestamp: START, value: 50 },
    ...overrides,
  });
  const marketSeries = (values, start = START) => ({ start, step: 15, values });
  // Market prices posted to /data count only under API prices.
  const apiSettings = { ...mockSettings, dataSources: { ...mockSettings.dataSources, prices: 'api' } };

  it('leaves the config and LP untouched without the block, in netMetering, and in auto before the switch', () => {
    const plainCfg = buildSolverConfigFromSettings(mockSettings, makeData(), NOW_MS);
    const plain = buildLP(plainCfg);
    expect(plainCfg.exportTariffInfo).toBeUndefined();

    for (const exportTariff of [tariff({ mode: 'netMetering' }), tariff()]) {
      const data = { ...makeData(), marketPrice: marketSeries(Array(96).fill(1), NOW_STRING) };
      const cfg = buildSolverConfigFromSettings({ ...mockSettings, exportTariff }, data, NOW_MS);
      // buildLP ignores the diagnostics field, so the string is byte-identical.
      expect(buildLP(cfg)).toBe(plain);
      expect(cfg.exportPrice).toEqual(plainCfg.exportPrice);
      expect(cfg.terminalSocValuation).toBe('zero');
      expect(cfg.exportTariffInfo).toEqual({
        marketPricedSlots: 0,
        fallbackSlots: 0,
        missingMarketSource: false,
        effectiveFrom: SWITCH,
        terminalOverride: null,
      });
    }
  });

  it('switches per slot across the 2027-01-01 boundary and values the terminal SoC at the tail minimum', () => {
    const settings = { ...apiSettings, exportTariff: tariff() };
    const data = makeTariffData({ marketPrice: marketSeries(Array(96).fill(10)) });

    const cfg = buildSolverConfigFromSettings(settings, data, START_MS);

    expect(cfg.exportPrice).toEqual([30, 30, 30, 30, ...Array(92).fill(10)]);
    // Last 6 h = last 24 slots (72..95) → import 92..115 → min 92.
    expect(cfg.terminalSocValuation).toBe('custom');
    expect(cfg.terminalSocCustomPrice_cents_per_kWh).toBe(92);
    expect(cfg.exportTariffInfo).toEqual({
      marketPricedSlots: 92,
      fallbackSlots: 0,
      missingMarketSource: false,
      effectiveFrom: SWITCH,
      terminalOverride: { terminalSocValuation: 'custom', terminalSocCustomPrice_cents_per_kWh: 92 },
    });
  });

  it('uses a non-tailMin terminal valuation as is when the last slot is market-priced', () => {
    const settings = {
      ...apiSettings,
      terminalSocCustomPrice_cents_per_kWh: 7,
      exportTariff: tariff({ mode: 'marketPrice', terminalSocValuation: 'avg' }),
    };
    const data = makeTariffData({ marketPrice: marketSeries(Array(96).fill(10)) });

    const cfg = buildSolverConfigFromSettings(settings, data, START_MS);

    expect(cfg.exportPrice).toEqual(Array(96).fill(10));
    expect(cfg.terminalSocValuation).toBe('avg');
    expect(cfg.terminalSocCustomPrice_cents_per_kWh).toBe(7);
    expect(cfg.exportTariffInfo.terminalOverride).toEqual({ terminalSocValuation: 'avg', terminalSocCustomPrice_cents_per_kWh: 7 });
  });

  it('a market series ending early falls back to 0 per slot without shortening the horizon, and still overrides the terminal value', () => {
    const settings = { ...apiSettings, exportTariff: tariff() };
    // Market covers only the first 40 slots; the last 56 fall back.
    const data = makeTariffData({ marketPrice: marketSeries(Array(40).fill(10)) });

    const cfg = buildSolverConfigFromSettings(settings, data, START_MS);

    expect(cfg.load_W).toHaveLength(96);
    expect(cfg.exportPrice).toEqual([30, 30, 30, 30, ...Array(36).fill(10), ...Array(56).fill(0)]);
    expect(cfg.exportTariffInfo.marketPricedSlots).toBe(36);
    expect(cfg.exportTariffInfo.fallbackSlots).toBe(56);
    expect(cfg.terminalSocValuation).toBe('custom');
    expect(cfg.terminalSocCustomPrice_cents_per_kWh).toBe(92);
  });

  it('an hourly market series is matched to the 15-minute slots by timestamp', () => {
    const settings = { ...apiSettings, exportTariff: tariff({ mode: 'marketPrice' }) };
    const data = makeTariffData({ marketPrice: { start: START, step: 60, values: Array.from({ length: 24 }, (_, h) => h) } });

    const cfg = buildSolverConfigFromSettings(settings, data, START_MS);

    expect(cfg.exportPrice).toEqual(Array.from({ length: 96 }, (_, t) => Math.floor(t / 4)));
    expect(cfg.exportTariffInfo.fallbackSlots).toBe(0);
  });

  it('a market series starting after the plan does not reject the plan: its leading slots fall back', () => {
    const settings = { ...apiSettings, exportTariff: tariff({ mode: 'marketPrice' }) };
    const data = makeTariffData({ marketPrice: marketSeries(Array(94).fill(10), new Date(START_MS + 2 * STEP_MS).toISOString()) });

    const cfg = buildSolverConfigFromSettings(settings, data, START_MS);

    expect(cfg.exportPrice.slice(0, 3)).toEqual([0, 0, 10]);
    expect(cfg.exportTariffInfo.fallbackSlots).toBe(2);
  });

  it('auto without a market series (VRM prices) keeps the source export and flags the missing source', () => {
    const settings = { ...mockSettings, exportTariff: tariff() };

    const cfg = buildSolverConfigFromSettings(settings, makeTariffData(), START_MS);

    expect(cfg.exportPrice).toEqual(Array(96).fill(30));
    expect(cfg.terminalSocValuation).toBe('zero');
    expect(cfg.exportTariffInfo).toMatchObject({ marketPricedSlots: 0, missingMarketSource: true, terminalOverride: null });
  });

  it('a market series left in data.json under VRM prices is ignored: net metering stays, never a 0 c fallback', () => {
    // E.g. stored while prices came from HA with an exportSensor, then switched to VRM.
    const data = makeTariffData({ marketPrice: marketSeries(Array(8).fill(10), new Date(START_MS - 96 * STEP_MS).toISOString()) });

    const auto = buildSolverConfigFromSettings({ ...mockSettings, exportTariff: tariff() }, data, START_MS);
    expect(auto.exportPrice).toEqual(Array(96).fill(30));
    expect(auto.terminalSocValuation).toBe('zero');
    expect(auto.exportTariffInfo).toMatchObject({ fallbackSlots: 0, missingMarketSource: true, terminalOverride: null });

    // marketPrice mode under VRM has no source: every slot falls back, the leftover series is not read.
    const fresh = makeTariffData({ marketPrice: marketSeries(Array(96).fill(10)) });
    const market = buildSolverConfigFromSettings({ ...mockSettings, exportTariff: tariff({ mode: 'marketPrice' }) }, fresh, START_MS);
    expect(market.exportPrice).toEqual(Array(96).fill(0));
    expect(market.exportTariffInfo.fallbackSlots).toBe(96);
  });

  it('API prices without a posted marketPrice keep net metering and flag the missing source', () => {
    const cfg = buildSolverConfigFromSettings({ ...apiSettings, exportTariff: tariff() }, makeTariffData(), START_MS);

    expect(cfg.exportPrice).toEqual(Array(96).fill(30));
    expect(cfg.exportTariffInfo.missingMarketSource).toBe(true);
  });

  it("prices: 'ha' with an empty or missing exportSensor in 2027 keeps the source export and sets missingMarketSource", () => {
    const haSources = { ...mockSettings.dataSources, prices: 'ha' };
    // A stale market series is ignored: with HA prices only the sensor setting counts.
    const data = makeTariffData({ marketPrice: marketSeries(Array(96).fill(10)) });
    const haPriceConfig = { sensor: 'sensor.price', exportSensor: '  ' };

    for (const extra of [{ haPriceConfig }, {}, { haPriceConfig: { sensor: 'sensor.price' } }]) {
      const settings = { ...mockSettings, ...extra, dataSources: haSources, exportTariff: tariff() };
      const cfg = buildSolverConfigFromSettings(settings, data, START_MS);
      expect(cfg.exportPrice).toEqual(Array(96).fill(30));
      expect(cfg.exportTariffInfo.missingMarketSource).toBe(true);
    }
  });

  it("prices: 'ha' with an exportSensor set uses the market series", () => {
    const settings = {
      ...mockSettings,
      dataSources: { ...mockSettings.dataSources, prices: 'ha' },
      haPriceConfig: { sensor: 'sensor.price', exportSensor: 'sensor.market' },
      exportTariff: tariff(),
    };
    const data = makeTariffData({ marketPrice: marketSeries(Array(96).fill(10)) });

    const cfg = buildSolverConfigFromSettings(settings, data, START_MS);

    expect(cfg.exportPrice.slice(3, 5)).toEqual([30, 10]);
    expect(cfg.exportTariffInfo.missingMarketSource).toBe(false);
  });
});

describe('buildSolverConfigFromSettings — EV', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('includes evLoad_W from data.evLoad when present', () => {
    const evValues = Array(96).fill(0);
    evValues[2] = 11000;
    evValues[3] = 11000;
    const data = {
      ...makeData(),
      evLoad: { start: NOW_STRING, step: 15, values: evValues },
    };
    const cfg = buildSolverConfigFromSettings(mockSettings, data, NOW_MS);
    expect(Array.isArray(cfg.evLoad_W)).toBe(true);
    expect(cfg.evLoad_W[2]).toBe(11000);
    expect(cfg.evLoad_W[3]).toBe(11000);
    expect(cfg.evLoad_W[0]).toBe(0);
  });

  it('defaults evLoad_W to zeros when data.evLoad is absent', () => {
    const cfg = buildSolverConfigFromSettings(mockSettings, makeData(), NOW_MS);
    expect(Array.isArray(cfg.evLoad_W)).toBe(true);
    expect(cfg.evLoad_W.length).toBe(cfg.load_W.length);
    expect(cfg.evLoad_W.every(v => v === 0)).toBe(true);
  });

  it('SUPPRESSES data.evLoad injection in native mode (no double-count)', () => {
    // Native mode plans EV charge in the LP, so the uncontrollable data.evLoad
    // must NOT also be folded into the house load — else the EV is counted twice.
    const evValues = Array(96).fill(0);
    evValues[2] = 11000;
    const data = { ...makeData(), evLoad: { start: NOW_STRING, step: 15, values: evValues } };
    const nativeSettings = { ...mockSettings, evEnabled: true };
    const cfg = buildSolverConfigFromSettings(nativeSettings, data, NOW_MS);
    expect(cfg.evLoad_W.every(v => v === 0)).toBe(true);
  });

  it('keeps data.evLoad injection in off mode (manual/API uncontrollable load)', () => {
    const evValues = Array(96).fill(0);
    evValues[2] = 11000;
    const data = { ...makeData(), evLoad: { start: NOW_STRING, step: 15, values: evValues } };
    const offSettings = { ...mockSettings, evEnabled: false };
    const cfg = buildSolverConfigFromSettings(offSettings, data, NOW_MS);
    expect(cfg.evLoad_W[2]).toBe(11000);
  });
});

describe('applyCalibration', () => {
  const baseCfg = buildSolverConfigFromSettings(mockSettings, makeData(), NOW_MS);

  function makeCal(overrides = {}) {
    return {
      chargeCurve: new Array(100).fill(1.0),
      dischargeCurve: new Array(100).fill(1.0),
      chargeSamples: new Array(100).fill(10),
      dischargeSamples: new Array(100).fill(10),
      effectiveChargeRate: 1.0,
      effectiveDischargeRate: 1.0,
      sampleCount: 100,
      confidence: 0.8,
      lastCalibratedMs: Date.now(),
      ...overrides,
    };
  }

  it('does not modify config when confidence is below threshold', () => {
    const cal = makeCal({ confidence: 0.3 });
    // Even with low curve values, low confidence should skip calibration
    cal.chargeCurve.fill(0.5);
    const result = applyCalibration(baseCfg, cal);
    expect(result.chargeEfficiency_percent).toBe(baseCfg.chargeEfficiency_percent);
    expect(result.dischargeEfficiency_percent).toBe(baseCfg.dischargeEfficiency_percent);
    expect(result.cvPhaseThresholds).toBeUndefined();
    expect(result.dischargePhaseThresholds).toBeUndefined();
  });

  it('does NOT modify chargeEfficiency_percent or dischargeEfficiency_percent', () => {
    const cal = makeCal();
    // Set low curve values that would have changed efficiency in the old code
    cal.chargeCurve.fill(0.7);
    cal.dischargeCurve.fill(0.7);
    const result = applyCalibration(baseCfg, cal);
    expect(result.chargeEfficiency_percent).toBe(baseCfg.chargeEfficiency_percent);
    expect(result.dischargeEfficiency_percent).toBe(baseCfg.dischargeEfficiency_percent);
  });

  it('populates cvPhaseThresholds when charge curve has reductions', () => {
    const cal = makeCal();
    // Set a segment of the charge curve to show significant reduction
    // Segment width = ceil(100/8) = 13, so bands 78-90 are segment 6
    for (let i = 78; i < 91; i++) cal.chargeCurve[i] = 0.7;
    const result = applyCalibration(baseCfg, cal);
    expect(result.cvPhaseThresholds).toBeDefined();
    expect(result.cvPhaseThresholds.length).toBeGreaterThan(0);
    // Each threshold should have soc_percent and maxChargePower_W
    for (const t of result.cvPhaseThresholds) {
      expect(t).toHaveProperty('soc_percent');
      expect(t).toHaveProperty('maxChargePower_W');
      expect(t.maxChargePower_W).toBeLessThan(baseCfg.maxChargePower_W);
    }
  });

  it('does NOT derive a discharge taper from the calibration curve', () => {
    // Even with a strong low-SoC reduction in the discharge curve, we no longer
    // feed it into the LP: the battery has no real low-SoC discharge limit, and
    // the curve mostly reflects DESS throttling near a reached target SoC.
    // Constraining the optimizer with it makes it defer export from a high-price
    // hour into a cheaper one (a self-reinforcing loop). The charge taper is
    // unaffected.
    const cal = makeCal();
    for (let i = 0; i < 13; i++) cal.dischargeCurve[i] = 0.6;  // bands 0-12 = discharge segment 0
    for (let i = 78; i < 91; i++) cal.chargeCurve[i] = 0.7;    // bands 78-90 = charge segment 6
    const result = applyCalibration(baseCfg, cal);
    expect(result.dischargePhaseThresholds).toBeUndefined();
    expect(result.cvPhaseThresholds).toBeDefined();
    expect(result.cvPhaseThresholds.length).toBeGreaterThan(0);
  });

  it('does not set thresholds when all curve values are >= 0.95', () => {
    // All values at 1.0 (default) — no meaningful reduction
    const cal = makeCal();
    const result = applyCalibration(baseCfg, cal);
    expect(result.cvPhaseThresholds).toBeUndefined();
    expect(result.dischargePhaseThresholds).toBeUndefined();
  });

  it('does not mutate the original config', () => {
    const original = { ...baseCfg };
    const cal = makeCal();
    for (let i = 78; i < 91; i++) cal.chargeCurve[i] = 0.7;
    applyCalibration(baseCfg, cal);
    expect(baseCfg.chargeEfficiency_percent).toBe(original.chargeEfficiency_percent);
    expect(baseCfg.cvPhaseThresholds).toBeUndefined();
  });
});

describe('applyEvCalibration', () => {
  function makeEvCfg() {
    return {
      ...buildSolverConfigFromSettings(mockSettings, makeData(), NOW_MS),
      ev: {
        evMinChargePower_W: 11040,
        evMaxChargePower_W: 11040,
        evBatteryCapacity_Wh: 60000,
        evInitialSoc_percent: 70,
        evTargetSoc_percent: 95,
        evDepartureSlot: 16,
        evChargeEfficiency_percent: 90,
      },
    };
  }

  function makeEvCal(overrides = {}) {
    return {
      evChargeCurve: new Array(100).fill(1.0),
      evChargeSamples: new Array(100).fill(10),
      effectiveChargeRate: 1.0,
      sampleCount: 100,
      confidence: 0.8,
      lastCalibratedMs: Date.now(),
      ...overrides,
    };
  }

  it('is a no-op when there is no EV in the plan', () => {
    const cfg = buildSolverConfigFromSettings(mockSettings, makeData(), NOW_MS); // no .ev
    const cal = makeEvCal();
    for (let i = 80; i < 100; i++) cal.evChargeCurve[i] = 0.3;
    const result = applyEvCalibration(cfg, cal);
    expect(result).toBe(cfg); // unchanged reference
  });

  it('does not modify the config when confidence is below threshold', () => {
    const cfg = makeEvCfg();
    const cal = makeEvCal({ confidence: 0.3 });
    for (let i = 80; i < 100; i++) cal.evChargeCurve[i] = 0.3;
    const result = applyEvCalibration(cfg, cal);
    expect(result.ev.evChargeThresholds).toBeUndefined();
  });

  it('populates ev.evChargeThresholds when the acceptance curve tapers near full', () => {
    const cfg = makeEvCfg();
    const cal = makeEvCal();
    for (let i = 80; i < 100; i++) cal.evChargeCurve[i] = 0.3;
    const result = applyEvCalibration(cfg, cal);
    expect(result.ev.evChargeThresholds).toBeDefined();
    expect(result.ev.evChargeThresholds.length).toBeGreaterThan(0);
    for (const t of result.ev.evChargeThresholds) {
      expect(t).toHaveProperty('soc_percent');
      expect(t).toHaveProperty('maxChargePower_W');
      expect(t.maxChargePower_W).toBeLessThan(cfg.ev.evMaxChargePower_W);
    }
  });

  it('does not set thresholds when acceptance stays high (>= 0.95)', () => {
    const cfg = makeEvCfg();
    const result = applyEvCalibration(cfg, makeEvCal());
    expect(result.ev.evChargeThresholds).toBeUndefined();
  });

  it('does not mutate the original config.ev', () => {
    const cfg = makeEvCfg();
    const cal = makeEvCal();
    for (let i = 80; i < 100; i++) cal.evChargeCurve[i] = 0.3;
    applyEvCalibration(cfg, cal);
    expect(cfg.ev.evChargeThresholds).toBeUndefined();
  });

  it('forces a monotonic-decreasing taper from a non-monotonic learned curve', () => {
    const cfg = makeEvCfg();
    const cal = makeEvCal();
    // Physically-impossible curve: deep taper mid-pack, SHALLOWER taper near full
    // (acceptance rising with SoC). Raw thresholds would have power rising with SoC.
    for (let i = 50; i < 75; i++) cal.evChargeCurve[i] = 0.25;
    for (let i = 75; i < 100; i++) cal.evChargeCurve[i] = 0.65;
    const result = applyEvCalibration(cfg, cal);
    const th = result.ev.evChargeThresholds;
    expect(th.length).toBeGreaterThanOrEqual(2);
    // Ascending SoC → power must never increase (running-min projection).
    for (let i = 1; i < th.length; i++) {
      expect(th[i].soc_percent).toBeGreaterThan(th[i - 1].soc_percent);
      expect(th[i].maxChargePower_W).toBeLessThanOrEqual(th[i - 1].maxChargePower_W);
    }
  });
});

describe('getSolverInputs — EV state fetching from HA', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeEvSettings() {
    return {
      ...mockSettings,
      evEnabled: true,
      evSocSensor: 'sensor.ev_soc',
      evPlugSensor: 'sensor.ev_plug',
      haUrl: 'http://ha.local:8123',
      haToken: 'my-token',
    };
  }

  it('fetches EV state from HA and passes to buildSolverConfigFromSettings', async () => {
    loadSettings.mockResolvedValue(makeEvSettings());
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg } = await getSolverInputs();

    // EV state should be undefined because fetchHaEntityState returns undefined by default
    // in the vi.mock. We test the error path below.
    expect(cfg.ev).toBeUndefined();
  });

  it('resolves EV state when fetchHaEntityState returns valid entity states (line 208-214)', async () => {
    loadSettings.mockResolvedValue({
      ...makeEvSettings(),
      evMinChargeCurrent_A: 6,
      evMaxChargeCurrent_A: 16,
      evBatteryCapacity_kWh: 60,
      evDepartureTime: '2024-01-01T14:00:00Z',
      evTargetSoc_percent: 80,
      evChargeEfficiency_percent: 100,
    });
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    // Mock fetchHaEntityState to return valid entity states
    fetchHaEntityState.mockImplementation(({ entityId }) => {
      if (entityId === 'sensor.ev_soc') {
        return Promise.resolve({
          entity_id: 'sensor.ev_soc', state: '75',
          attributes: {}, last_changed: '', last_updated: '',
        });
      }
      if (entityId === 'sensor.ev_plug') {
        return Promise.resolve({
          entity_id: 'sensor.ev_plug', state: 'connected',
          attributes: {}, last_changed: '', last_updated: '',
        });
      }
      return Promise.resolve({
        entity_id: '', state: 'unknown',
        attributes: {}, last_changed: '', last_updated: '',
      });
    });

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg } = await getSolverInputs();

    // EV state was read successfully: parseFloat('75') = 75, pluggedIn = true
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evInitialSoc_percent).toBe(75);
    expect(cfg.ev.evDepartureSlot).toBe(8);
  });

  it('plans to the live target-SoC entity instead of the static setting', async () => {
    loadSettings.mockResolvedValue({
      ...makeEvSettings(),
      evMinChargeCurrent_A: 6,
      evMaxChargeCurrent_A: 16,
      evBatteryCapacity_kWh: 60,
      evDepartureTime: '2024-01-01T14:00:00Z',
      evTargetSoc_percent: 80,
      evTargetSocEntity: 'number.tesla_charge_limit',
      evChargeEfficiency_percent: 100,
    });
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    fetchHaEntityState.mockImplementation(({ entityId }) => {
      const state = entityId === 'sensor.ev_soc' ? '75'
        : entityId === 'number.tesla_charge_limit' ? '60'
          : 'connected';
      return Promise.resolve({ entity_id: entityId, state, attributes: {}, last_changed: '', last_updated: '' });
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg, evState } = await getSolverInputs();

    expect(cfg.ev.evTargetSoc_percent).toBe(60);
    expect(evState.targetSoc_percent).toBe(60);
    // Every failure path is silent by design, so the override has to announce
    // itself — otherwise a plan built to 60% looks identical in the log to one
    // built to the 80% the user actually typed.
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('target SoC 60% read from number.tesla_charge_limit'));
    logSpy.mockRestore();
  });

  it('stays quiet when the live target agrees with the setting', async () => {
    loadSettings.mockResolvedValue({
      ...makeEvSettings(),
      evMinChargeCurrent_A: 6,
      evMaxChargeCurrent_A: 16,
      evBatteryCapacity_kWh: 60,
      evDepartureTime: '2024-01-01T14:00:00Z',
      evTargetSoc_percent: 80,
      evTargetSocEntity: 'number.tesla_charge_limit',
      evChargeEfficiency_percent: 100,
    });
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    fetchHaEntityState.mockImplementation(({ entityId }) => {
      const state = entityId === 'sensor.ev_soc' ? '75'
        : entityId === 'number.tesla_charge_limit' ? '80'
          : 'connected';
      return Promise.resolve({ entity_id: entityId, state, attributes: {}, last_changed: '', last_updated: '' });
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg, evState } = await getSolverInputs();

    expect(cfg.ev.evTargetSoc_percent).toBe(80);
    expect(evState.targetSoc_percent).toBe(80);
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('target SoC'));
    logSpy.mockRestore();
  });

  it('falls back to the static target when the target-SoC entity is unreadable', async () => {
    loadSettings.mockResolvedValue({
      ...makeEvSettings(),
      evMinChargeCurrent_A: 6,
      evMaxChargeCurrent_A: 16,
      evBatteryCapacity_kWh: 60,
      evDepartureTime: '2024-01-01T14:00:00Z',
      evTargetSoc_percent: 80,
      evTargetSocEntity: 'number.tesla_charge_limit',
      evChargeEfficiency_percent: 100,
    });
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    fetchHaEntityState.mockImplementation(({ entityId }) => {
      if (entityId === 'number.tesla_charge_limit') return Promise.reject(new Error('entity gone'));
      const state = entityId === 'sensor.ev_soc' ? '75' : 'connected';
      return Promise.resolve({ entity_id: entityId, state, attributes: {}, last_changed: '', last_updated: '' });
    });

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg, evState } = await getSolverInputs();

    expect(cfg.ev.evTargetSoc_percent).toBe(80);
    expect(evState.targetSoc_percent).toBeUndefined();
  });

  it('falls back to end-of-horizon (keeps EV planning) when the ready-by deadline has elapsed', async () => {
    loadSettings.mockResolvedValue({
      ...makeEvSettings(),
      evMinChargeCurrent_A: 6,
      evMaxChargeCurrent_A: 16,
      evBatteryCapacity_kWh: 60,
      // Absolute deadline an hour BEFORE "now" → departureTimeToSlot returns 0.
      // Previously this disabled EV planning entirely (cfg.ev undefined). It must
      // now be treated as "no deadline" — charge to target by end of horizon — so a
      // stale absolute deadline doesn't silently stop daily charging.
      evDepartureTime: '2024-01-01T11:00:00Z',
      evTargetSoc_percent: 80,
      evChargeEfficiency_percent: 100,
    });
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    fetchHaEntityState.mockImplementation(({ entityId }) => {
      if (entityId === 'sensor.ev_soc') {
        return Promise.resolve({
          entity_id: 'sensor.ev_soc', state: '75',
          attributes: {}, last_changed: '', last_updated: '',
        });
      }
      return Promise.resolve({
        entity_id: 'sensor.ev_plug', state: 'connected',
        attributes: {}, last_changed: '', last_updated: '',
      });
    });

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg } = await getSolverInputs();

    expect(cfg.ev).toBeDefined();
    // No deadline → reach target by the last slot we have prices for.
    expect(cfg.ev.evDepartureSlot).toBe(cfg.load_W.length);
  });

  it('marks EV as not plugged when plug sensor returns "disconnected" (line 209)', async () => {
    loadSettings.mockResolvedValue({
      ...makeEvSettings(),
      evMinChargeCurrent_A: 6,
      evMaxChargeCurrent_A: 16,
      evBatteryCapacity_kWh: 60,
      evDepartureTime: '2024-01-01T14:00:00Z',
      evTargetSoc_percent: 80,
      evChargeEfficiency_percent: 100,
    });
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    fetchHaEntityState.mockImplementation(({ entityId }) => {
      if (entityId === 'sensor.ev_soc') {
        return Promise.resolve({
          entity_id: 'sensor.ev_soc', state: '60',
          attributes: {}, last_changed: '', last_updated: '',
        });
      }
      return Promise.resolve({
        entity_id: 'sensor.ev_plug', state: 'disconnected',
        attributes: {}, last_changed: '', last_updated: '',
      });
    });

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg } = await getSolverInputs();

    // pluggedIn = false, so cfg.ev should not be included
    // (the pluggedIn check on line 114 prevents ev from being set)
    expect(cfg.ev).toBeUndefined();
  });

  it('catches HA error and still returns config without EV state', async () => {
    loadSettings.mockResolvedValue(makeEvSettings());
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    fetchHaEntityState.mockRejectedValue(new Error('HA unreachable'));

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg } = await getSolverInputs();

    // EV state should be undefined because fetchHaEntityState rejects
    expect(cfg.ev).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      'Could not read EV state from HA:',
      expect.any(String),
    );
    warnSpy.mockRestore();
  });

  it('handles non-Error throwable from fetchHaEntityState (String(err) branch)', async () => {
    loadSettings.mockResolvedValue(makeEvSettings());
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    // Reject with a string, not an Error instance
    fetchHaEntityState.mockRejectedValue('connection refused');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg } = await getSolverInputs();

    // EV state should be undefined because fetchHaEntityState rejects
    expect(cfg.ev).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      'Could not read EV state from HA:',
      'connection refused',
    );
    warnSpy.mockRestore();
  });

  it('skips EV state when parseFloat returns NaN (line 213)', async () => {
    loadSettings.mockResolvedValue(makeEvSettings());
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    fetchHaEntityState.mockImplementation(({ entityId }) => {
      if (entityId === 'sensor.ev_soc') {
        return Promise.resolve({
          entity_id: 'sensor.ev_soc', state: 'not-a-number',
          attributes: {}, last_changed: '', last_updated: '',
        });
      }
      return Promise.resolve({
        entity_id: 'sensor.ev_plug', state: 'connected',
        attributes: {}, last_changed: '', last_updated: '',
      });
    });

    const { getSolverInputs } = await import('../../../api/services/config-builder.ts');

    const { cfg } = await getSolverInputs();

    // soc_percent is NaN, so Number.isFinite fails (line 213), evState stays undefined
    expect(cfg.ev).toBeUndefined();
  });
});

describe('getSolverInputs — adaptive learning calibration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeSettingsWithAdaptive(mode) {
    return {
      ...mockSettings,
      adaptiveLearning: { enabled: true, mode },
    };
  }

  function makeCalibration(chargeRate = 0.8, dischargeRate = 0.9) {
    const chargeCurve = new Array(100).fill(chargeRate);
    const dischargeCurve = new Array(100).fill(dischargeRate);
    return {
      chargeCurve,
      dischargeCurve,
      chargeSamples: new Array(100).fill(10),
      dischargeSamples: new Array(100).fill(10),
      effectiveChargeRate: chargeRate,
      effectiveDischargeRate: dischargeRate,
      sampleCount: 100,
      confidence: 0.8,
      lastCalibratedMs: Date.now(),
    };
  }

  it('applies calibration to solver config when mode is auto and calibration exists', async () => {
    loadSettings.mockResolvedValue(makeSettingsWithAdaptive('auto'));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(makeCalibration(0.7, 0.6));

    const { cfg } = await getSolverInputs();

    // Efficiencies should NOT be modified
    expect(cfg.chargeEfficiency_percent).toBe(mockSettings.chargeEfficiency_percent);
    expect(cfg.dischargeEfficiency_percent).toBe(mockSettings.dischargeEfficiency_percent);
    // With curve values < 0.95, the charge taper is generated; the discharge
    // taper is intentionally NOT fed into the optimizer.
    expect(cfg.cvPhaseThresholds).toBeDefined();
    expect(cfg.cvPhaseThresholds.length).toBeGreaterThan(0);
    expect(cfg.dischargePhaseThresholds).toBeUndefined();
  });

  it('skips calibration when mode is suggest', async () => {
    loadSettings.mockResolvedValue(makeSettingsWithAdaptive('suggest'));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(makeCalibration(0.7, 0.6));

    const { cfg } = await getSolverInputs();

    // No calibration applied — efficiencies should match settings values
    expect(cfg.chargeEfficiency_percent).toBe(mockSettings.chargeEfficiency_percent);
    expect(cfg.dischargeEfficiency_percent).toBe(mockSettings.dischargeEfficiency_percent);
    expect(cfg.cvPhaseThresholds).toBeUndefined();
    expect(loadCalibration).not.toHaveBeenCalled();
  });

  it('skips calibration when adaptiveLearning is absent', async () => {
    loadSettings.mockResolvedValue({ ...mockSettings });
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(makeCalibration(0.8, 0.9));

    const { cfg } = await getSolverInputs();

    expect(cfg.chargeEfficiency_percent).toBe(mockSettings.chargeEfficiency_percent);
    expect(loadCalibration).not.toHaveBeenCalled();
  });

  it('skips calibration when loadCalibration returns null', async () => {
    loadSettings.mockResolvedValue(makeSettingsWithAdaptive('auto'));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    const { cfg } = await getSolverInputs();

    expect(cfg.chargeEfficiency_percent).toBe(mockSettings.chargeEfficiency_percent);
  });

  it('logs warning but still returns config when loadCalibration throws', async () => {
    loadSettings.mockResolvedValue(makeSettingsWithAdaptive('auto'));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockRejectedValueOnce(new Error('disk I/O error'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await getSolverInputs();

    // Config still returned with original efficiency (calibration skipped on error)
    expect(result.cfg).toBeDefined();
    expect(result.cfg.chargeEfficiency_percent).toBe(mockSettings.chargeEfficiency_percent);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[config-builder]'),
      expect.any(String),
    );
    warnSpy.mockRestore();
  });

  it('returns settings and data alongside cfg', async () => {
    loadSettings.mockResolvedValue(makeSettingsWithAdaptive('auto'));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);

    const result = await getSolverInputs();

    expect(result.cfg).toBeDefined();
    expect(result.settings).toBeDefined();
    expect(result.data).toBeDefined();
    expect(result.timing.stepMin).toBe(mockSettings.stepSize_m);
  });

  it('records a full-SoC observation and persists data when SoC reaches 100%', async () => {
    loadSettings.mockResolvedValue({ ...mockSettings });
    const fullSocData = {
      ...makeData(),
      soc: { timestamp: NOW_STRING, value: 100 },
    };
    loadData.mockResolvedValue(fullSocData);
    loadCalibration.mockResolvedValue(null);

    const { data } = await getSolverInputs();

    // recordFullSocObservation returned new data → saveData was called with it,
    // and the returned data carries the recorded lastFullSocAt timestamp.
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(data.lastFullSocAt).toBe(new Date(NOW_STRING).toISOString());
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({ lastFullSocAt: data.lastFullSocAt }));
  });

  it('does not persist data when SoC is below 100% (no full-SoC observation)', async () => {
    loadSettings.mockResolvedValue({ ...mockSettings });
    loadData.mockResolvedValue(makeData()); // soc 50
    loadCalibration.mockResolvedValue(null);

    await getSolverInputs();

    expect(saveData).not.toHaveBeenCalled();
  });

  it('starts live planning at the current slot boundary when called mid-slot', async () => {
    vi.setSystemTime(new Date(MID_SLOT_NOW_STRING));
    loadSettings.mockResolvedValue(makeSettingsWithAdaptive('auto'));
    loadData.mockResolvedValue({
      load: { start: '2024-01-01T14:00:00.000Z', step: 15, values: [10, 20, 30, 40, 50, 60] },
      pv: { start: '2024-01-01T14:00:00.000Z', step: 15, values: [0, 0, 0, 0, 0, 0] },
      importPrice: { start: '2024-01-01T14:00:00.000Z', step: 15, values: [1, 2, 3, 4, 5, 6] },
      exportPrice: { start: '2024-01-01T14:00:00.000Z', step: 15, values: [0, 0, 0, 0, 0, 0] },
      soc: { timestamp: '2024-01-01T14:22:00.000Z', value: 50 },
    });
    loadCalibration.mockResolvedValue(null);

    const result = await getSolverInputs();

    expect(new Date(result.timing.startMs).toISOString()).toBe('2024-01-01T14:15:00.000Z');
    expect(result.cfg.load_W.slice(0, 3)).toEqual([20, 30, 40]);
    expect(result.cfg.importPrice.slice(0, 3)).toEqual([2, 3, 4]);
  });
});

describe('getSolverInputs — live SoC (readLiveSoc)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
    vi.clearAllMocks();
    loadCalibration.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the live SoC for soc=mqtt, patches only soc, and builds cfg from it', async () => {
    const settings = { ...mockSettings };
    loadSettings.mockResolvedValue(settings);
    loadData.mockResolvedValue(makeData());
    const readLiveSoc = vi.fn().mockResolvedValue(33);

    const { cfg, data } = await getSolverInputs({ readLiveSoc });

    expect(readLiveSoc).toHaveBeenCalledWith(settings);
    expect(cfg.initialSoc_percent).toBe(33);
    expect(data.soc).toEqual({ timestamp: new Date(NOW_STRING).toISOString(), value: 33 });
    expect(saveData).toHaveBeenCalledTimes(1);
    expect(saveData).toHaveBeenCalledWith({ ...makeData(), soc: { timestamp: new Date(NOW_STRING).toISOString(), value: 33 } });
  });

  it('records a full-SoC observation from the live reading', async () => {
    loadSettings.mockResolvedValue({ ...mockSettings });
    loadData.mockResolvedValue(makeData());

    const { data } = await getSolverInputs({ readLiveSoc: async () => 100 });

    expect(data.lastFullSocAt).toBe(new Date(NOW_STRING).toISOString());
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({ lastFullSocAt: data.lastFullSocAt }));
  });

  it('does not read the live SoC when the soc source is not mqtt', async () => {
    loadSettings.mockResolvedValue({ ...mockSettings, dataSources: { ...mockSettings.dataSources, soc: 'api' } });
    loadData.mockResolvedValue(makeData());
    const readLiveSoc = vi.fn().mockResolvedValue(33);

    const { cfg } = await getSolverInputs({ readLiveSoc });

    expect(readLiveSoc).not.toHaveBeenCalled();
    expect(cfg.initialSoc_percent).toBe(50);
    expect(saveData).not.toHaveBeenCalled();
  });

  it('propagates a failed read without touching data.json', async () => {
    loadSettings.mockResolvedValue({ ...mockSettings });
    loadData.mockResolvedValue(makeData());

    await expect(getSolverInputs({ readLiveSoc: async () => { throw new Error('no soc'); } })).rejects.toThrow('no soc');
    expect(updateData).not.toHaveBeenCalled();
    expect(saveData).not.toHaveBeenCalled();
  });
});

describe('buildPlannerConfig', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const calibration = {
    chargeCurve: new Array(100).fill(0.7),
    dischargeCurve: new Array(100).fill(0.9),
    chargeSamples: new Array(100).fill(10),
    dischargeSamples: new Array(100).fill(10),
    effectiveChargeRate: 0.7,
    effectiveDischargeRate: 0.9,
    sampleCount: 100,
    confidence: 0.8,
    lastCalibratedMs: NOW_MS,
  };

  it('applies prediction adjustments and the auto-mode calibration in one place', async () => {
    loadCalibration.mockResolvedValue(calibration);
    const settings = { ...mockSettings, adaptiveLearning: { enabled: true, mode: 'auto' } };
    const data = {
      ...makeData(),
      predictionAdjustments: [{
        id: 'a', series: 'load', mode: 'set', value_W: 900,
        start: NOW_STRING, end: '2024-01-01T12:30:00.000Z',
        createdAt: NOW_STRING, updatedAt: NOW_STRING,
      }],
    };

    const cfg = await buildPlannerConfig(settings, data, NOW_MS);

    expect(cfg.load_W.slice(0, 3)).toEqual([900, 900, 100]);
    expect(cfg.cvPhaseThresholds).toEqual(
      applyCalibration(buildSolverConfigFromSettings(settings, makeData(), NOW_MS), calibration).cvPhaseThresholds,
    );
  });

  it('is the plain build (with adjustments) when adaptive learning is not in auto mode', async () => {
    loadCalibration.mockResolvedValue(calibration);
    const settings = { ...mockSettings, adaptiveLearning: { enabled: true, mode: 'suggest' } };

    const cfg = await buildPlannerConfig(settings, makeData(), NOW_MS);

    expect(cfg).toEqual(buildSolverConfigFromSettings(settings, makeData(), NOW_MS));
    expect(loadCalibration).not.toHaveBeenCalled();
  });
});

describe('getSolverInputs — EV charge-acceptance taper (adaptive learning)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW_STRING));
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeEvNativeSettings(over = {}) {
    return {
      ...mockSettings,
      evEnabled: true,
      evSocSensor: 'sensor.ev_soc',
      evPlugSensor: 'sensor.ev_plug',
      haUrl: 'http://ha.local:8123',
      haToken: 'my-token',
      evMinChargeCurrent_A: 6,
      evMaxChargeCurrent_A: 16,
      evChargePhases: 1,
      evBatteryCapacity_kWh: 60,
      evDepartureTime: '2024-01-01T14:00:00Z',
      evTargetSoc_percent: 80,
      evChargeEfficiency_percent: 100,
      adaptiveLearning: { enabled: true, mode: 'auto' },
      ...over,
    };
  }

  function mockPluggedInEv() {
    fetchHaEntityState.mockImplementation(({ entityId }) => {
      if (entityId === 'sensor.ev_soc') {
        return Promise.resolve({
          entity_id: 'sensor.ev_soc', state: '50',
          attributes: {}, last_changed: '', last_updated: '',
        });
      }
      return Promise.resolve({
        entity_id: 'sensor.ev_plug', state: 'connected',
        attributes: {}, last_changed: '', last_updated: '',
      });
    });
  }

  function makeEvCalibration() {
    const evChargeCurve = new Array(100).fill(1.0);
    for (let i = 80; i < 100; i++) evChargeCurve[i] = 0.3; // strong taper near full
    return {
      evChargeCurve,
      evChargeSamples: new Array(100).fill(10),
      effectiveChargeRate: 1.0,
      sampleCount: 100,
      confidence: 0.8,
      lastCalibratedMs: Date.now(),
    };
  }

  it('applies the EV charge taper when evChargeCurveEnabled and an EV is in the plan', async () => {
    loadSettings.mockResolvedValue(makeEvNativeSettings({ evChargeCurveEnabled: true }));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);
    loadEvCalibration.mockResolvedValue(makeEvCalibration());
    mockPluggedInEv();

    const { cfg } = await getSolverInputs();

    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evChargeThresholds).toBeDefined();
    expect(cfg.ev.evChargeThresholds.length).toBeGreaterThan(0);
    expect(loadEvCalibration).toHaveBeenCalledTimes(1);
  });

  it('skips the EV taper when evChargeCurveEnabled is off (even with an EV in the plan)', async () => {
    loadSettings.mockResolvedValue(makeEvNativeSettings({ evChargeCurveEnabled: false }));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);
    loadEvCalibration.mockResolvedValue(makeEvCalibration());
    mockPluggedInEv();

    const { cfg } = await getSolverInputs();

    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evChargeThresholds).toBeUndefined();
    expect(loadEvCalibration).not.toHaveBeenCalled();
  });

  it('does not load EV calibration when there is no EV in the plan', async () => {
    // evChargeCurveEnabled but EV not plugged in → cfg.ev is undefined → skip load.
    loadSettings.mockResolvedValue(makeEvNativeSettings({ evChargeCurveEnabled: true }));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);
    loadEvCalibration.mockResolvedValue(makeEvCalibration());
    fetchHaEntityState.mockImplementation(() => Promise.resolve({
      entity_id: 'sensor.ev_plug', state: 'disconnected',
      attributes: {}, last_changed: '', last_updated: '',
    }));

    const { cfg } = await getSolverInputs();

    expect(cfg.ev).toBeUndefined();
    expect(loadEvCalibration).not.toHaveBeenCalled();
  });

  it('leaves the flat cap when EV calibration returns null', async () => {
    loadSettings.mockResolvedValue(makeEvNativeSettings({ evChargeCurveEnabled: true }));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);
    loadEvCalibration.mockResolvedValue(null);
    mockPluggedInEv();

    const { cfg } = await getSolverInputs();

    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evChargeThresholds).toBeUndefined();
    expect(loadEvCalibration).toHaveBeenCalledTimes(1);
  });

  it('logs a warning and keeps the plan when loadEvCalibration throws', async () => {
    loadSettings.mockResolvedValue(makeEvNativeSettings({ evChargeCurveEnabled: true }));
    loadData.mockResolvedValue(makeData());
    loadCalibration.mockResolvedValue(null);
    loadEvCalibration.mockRejectedValueOnce(new Error('ev cal disk error'));
    mockPluggedInEv();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const { cfg } = await getSolverInputs();

    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evChargeThresholds).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[config-builder] Failed to load EV calibration:'),
      'ev cal disk error',
    );
    warnSpy.mockRestore();
  });
});

// EV settings: 6–16 A @ 230 V, 60 kWh battery, 80% target
const evSettings = {
  ...mockSettings,
  evEnabled: true,
  evMinChargeCurrent_A: 6,
  evMaxChargeCurrent_A: 16,
  evChargePhases: 1, // explicit single-phase so the power assertions below are unambiguous
  evBatteryCapacity_kWh: 60,
  evDepartureTime: '2024-01-01T14:00:00Z', // 2 h after NOW_MS → 8 slots @ 15 min
  evTargetSoc_percent: 80,
  evChargeEfficiency_percent: 100,
};

describe('buildSolverConfigFromSettings — EV config', () => {
  it('does not add ev when evEnabled is false', () => {
    const cfg = buildSolverConfigFromSettings(mockSettings, makeData(), NOW_MS);
    expect(cfg.ev).toBeUndefined();
  });

  it('does not add ev when evState is undefined', () => {
    const cfg = buildSolverConfigFromSettings(evSettings, makeData(), NOW_MS, undefined);
    expect(cfg.ev).toBeUndefined();
  });

  it('does not add ev when EV is not plugged in', () => {
    const cfg = buildSolverConfigFromSettings(
      evSettings, makeData(), NOW_MS, { pluggedIn: false, soc_percent: 50 },
    );
    expect(cfg.ev).toBeUndefined();
  });

  it('adds ev config when evEnabled and pluggedIn', () => {
    const cfg = buildSolverConfigFromSettings(
      evSettings, makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evMinChargePower_W).toBe(6 * 230);   // 1380
    expect(cfg.ev.evMaxChargePower_W).toBe(16 * 230);  // 3680
    expect(cfg.ev.evBatteryCapacity_Wh).toBe(60_000);
    expect(cfg.ev.evInitialSoc_percent).toBe(50);
    expect(cfg.ev.evDepartureSlot).toBe(8); // 2h / 15min = 8 slots
    expect(cfg.ev.evChargePhases).toBe(1);
  });

  it('uses three-phase power (3x per amp) when evChargePhases is 3', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evChargePhases: 3 }, makeData(), NOW_MS,
      { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evMinChargePower_W).toBe(6 * 230 * 3);   // 4140
    expect(cfg.ev.evMaxChargePower_W).toBe(16 * 230 * 3);  // 11040 ≈ 11 kW
    expect(cfg.ev.evChargePhases).toBe(3);
  });

  it('treats an unset/invalid evChargePhases as single-phase', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evChargePhases: undefined }, makeData(), NOW_MS,
      { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evMaxChargePower_W).toBe(16 * 230); // falls back to ×230
    expect(cfg.ev.evChargePhases).toBe(1);
  });

  it('defaults the departure deadline to the end of the horizon when "ready by" is unset', () => {
    // No evDepartureTime → charge across the full known horizon, reaching target
    // by the last slot. (Still gated on a connected EV via evState.pluggedIn.)
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evDepartureTime: '' }, makeData(), NOW_MS,
      { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evDepartureSlot).toBe(cfg.load_W.length);
  });

  it('passes the REQUESTED target through unclamped (capacity-only; soft target carries feasibility)', () => {
    // The old achievable-charge clamp silently lowered the target before the LP
    // saw it, so the (now soft) target read as "met" while the car sat below the
    // user's requested SoC. The requested 80% must pass through verbatim.
    const cfg = buildSolverConfigFromSettings(
      evSettings, makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evTargetSoc_percent).toBe(80);
  });

  it('does not lower the target by charge efficiency (no achievable clamp)', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evChargeEfficiency_percent: 90 },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evTargetSoc_percent).toBe(80);
  });

  it('passes evChargeEfficiency_percent through to EvConfig', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evChargeEfficiency_percent: 85 },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evChargeEfficiency_percent).toBe(85);
  });

  it('falls back to end-of-horizon when the departure is in the past (elapsed deadline keeps EV planning)', () => {
    // An absolute deadline that has elapsed used to collapse the window to D=0 and
    // disable EV planning. It must now be treated as "no deadline" so daily charging
    // doesn't stop the morning after each deadline.
    const pastDeparture = { ...evSettings, evDepartureTime: '2024-01-01T11:00:00Z' };
    const cfg = buildSolverConfigFromSettings(
      pastDeparture, makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evDepartureSlot).toBe(cfg.load_W.length);
  });

  it('falls back to end-of-horizon when the departure string is unparseable', () => {
    const badDeparture = { ...evSettings, evDepartureTime: 'not-a-time' };
    const cfg = buildSolverConfigFromSettings(
      badDeparture, makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evDepartureSlot).toBe(cfg.load_W.length);
  });

  it('resolves a wall-clock time-of-day + today selector to the right slot', () => {
    // Derive a local time exactly 1 h ahead of NOW_MS so the assertion is
    // timezone-independent (the resolver and the expectation share the clock).
    const t = new Date(NOW_MS);
    t.setHours(t.getHours() + 1, t.getMinutes(), 0, 0);
    const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evDepartureTime: hhmm, evDepartureDay: 'today' },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evDepartureSlot).toBe(4); // 1 h / 15 min
  });

  it('gives an unfinished charge exactly the slots it needs, so none of them can be skipped', () => {
    const finish = (settings, soc_percent) => {
      const cfg = buildSolverConfigFromSettings(
        { ...evSettings, ...settings }, makeData(), NOW_MS, { pluggedIn: true, soc_percent, deadlineMs: NOW_MS + 6 * 3_600_000, finishCharge: true },
      );
      return { slots: cfg.ev.evDepartureSlot, T: cfg.load_W.length };
    };
    // 920 Wh per slot at 16 A, one phase: 3 % of 60 kWh is 1.96 slots.
    expect(finish({}, 77).slots).toBe(2);
    expect(finish({}, 79.9).slots).toBe(1);
    // 23 % of 57.5 kWh at 25 A and 92 % is 10 slots exactly, 10.000000000000002 in floats.
    expect(finish({ evMaxChargeCurrent_A: 25, evBatteryCapacity_kWh: 57.5, evChargeEfficiency_percent: 92 }, 57).slots).toBe(10);
    // More than the horizon holds: due at its end, not past it (that would set no target at all).
    const { slots, T } = finish({ evMaxChargeCurrent_A: 6 }, 0);
    expect(slots).toBe(T);
  });

  it('sets evStartSlot when an earliest-start time falls inside the window', () => {
    // evStartTime 30 min after now → ceil(30min / 15min) = slot 2.
    const startTime = new Date(NOW_MS + 30 * 60_000).toISOString();
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evStartTime: startTime },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evStartSlot).toBe(2);
  });

  it('omits evStartSlot when the earliest-start time has already elapsed', () => {
    // A start time before now resolves to slot 0 → no earliest-start restriction.
    const startTime = new Date(NOW_MS - 60 * 60_000).toISOString();
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evStartTime: startTime },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evStartSlot).toBeUndefined();
  });

  it('omits evStartSlot when the earliest-start time is unparseable', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evStartTime: 'garbage' },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeDefined();
    expect(cfg.ev.evStartSlot).toBeUndefined();
  });

  it('disables EV planning when the earliest-start time is at/past the deadline (empty window)', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Deadline at slot 8 (14:00). Earliest start at 14:30 → startSlot (10) >= D (8):
    // empty window → EV planning disabled for this solve.
    const startTime = new Date(NOW_MS + 150 * 60_000).toISOString(); // 2.5 h ahead
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evStartTime: startTime },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev).toBeUndefined();
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('EV planning disabled: empty charge window'),
    );
    logSpy.mockRestore();
  });

  it('applies a hard price limit when evApplyPriceLimit is set and the max price is finite', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: 12 },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evApplyPriceLimit).toBe(true);
    expect(cfg.ev.evMaxPrice_cents_per_kWh).toBe(12);
  });

  it('does not apply a price limit when evMaxPrice is not finite even if the flag is on', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evApplyPriceLimit: true, evMaxPrice_cents_per_kWh: Infinity },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evApplyPriceLimit).toBeUndefined();
    expect(cfg.ev.evMaxPrice_cents_per_kWh).toBeUndefined();
  });

  it('sets evMinSocFloor clamped to the target when evMinSoc_percent > 0', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evMinSoc_percent: 40 }, // below target 80 → kept as 40
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evMinSocFloor_percent).toBe(40);
  });

  it('clamps evMinSocFloor down to the target when the floor exceeds the target', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evMinSoc_percent: 95 }, // above target 80 → clamped to 80
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evMinSocFloor_percent).toBe(80);
  });

  it('omits evMinSocFloor when evMinSoc_percent is 0', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evMinSoc_percent: 0 },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evMinSocFloor_percent).toBeUndefined();
  });

  it('sets evOpportunisticCap above the target when the type-1 band is enabled and above target', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evOpportunisticEnabled: true, evOpportunisticLevel_percent: 90 },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evOpportunisticCap_percent).toBe(90);
  });

  it('clamps the type-1 opportunistic cap to 100%', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evOpportunisticEnabled: true, evOpportunisticLevel_percent: 120 },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evOpportunisticCap_percent).toBe(100);
  });

  it('omits the type-1 opportunistic cap when its level is at/below the target', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evOpportunisticEnabled: true, evOpportunisticLevel_percent: 70 }, // < target 80
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evOpportunisticCap_percent).toBeUndefined();
  });

  it('stacks a type-2 opportunistic cap above the type-1 cap', () => {
    const cfg = buildSolverConfigFromSettings(
      {
        ...evSettings,
        evOpportunisticEnabled: true, evOpportunisticLevel_percent: 88,
        evOpportunisticType2Enabled: true, evOpportunisticType2Level_percent: 96,
      },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evOpportunisticCap_percent).toBe(88);
    expect(cfg.ev.evOpportunisticType2Cap_percent).toBe(96);
  });

  it('uses the target as the type-2 baseline when no type-1 cap was set', () => {
    // No type-1 band → base1 falls back to the target (80); type-2 at 92 > 80 → set.
    const cfg = buildSolverConfigFromSettings(
      {
        ...evSettings,
        evOpportunisticType2Enabled: true, evOpportunisticType2Level_percent: 92,
      },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evOpportunisticCap_percent).toBeUndefined();
    expect(cfg.ev.evOpportunisticType2Cap_percent).toBe(92);
  });

  it('omits the type-2 opportunistic cap when it is at/below the type-1 cap', () => {
    const cfg = buildSolverConfigFromSettings(
      {
        ...evSettings,
        evOpportunisticEnabled: true, evOpportunisticLevel_percent: 90,
        evOpportunisticType2Enabled: true, evOpportunisticType2Level_percent: 85, // <= 90
      },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evOpportunisticCap_percent).toBe(90);
    expect(cfg.ev.evOpportunisticType2Cap_percent).toBeUndefined();
  });

  it('sets evContinuous when the setting is on', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evContinuous: true },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evContinuous).toBe(true);
  });

  it('omits evContinuous when the setting is off', () => {
    const cfg = buildSolverConfigFromSettings(
      { ...evSettings, evContinuous: false },
      makeData(), NOW_MS, { pluggedIn: true, soc_percent: 50 },
    );
    expect(cfg.ev.evContinuous).toBeUndefined();
  });
});
