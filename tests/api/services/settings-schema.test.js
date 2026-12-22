import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import {
  AUTO_SELECT_LIMITS,
  mergeSettings,
  normalizeSettings,
  validateSettingsPatch,
  REBALANCE_HOLD_HOURS_LIMITS,
  EXPORT_TARIFF_DEFAULTS,
  EXPORT_TARIFF_TAIL_HOURS_LIMITS,
  EXTENDED_HORIZON_DEFAULTS,
  EXTENDED_HORIZON_LIMITS,
  sanitizeSettingsResponse, DESS_PRICE_REFRESH_LIMITS } from '../../../api/services/settings-schema.ts';

const defaultSettings = JSON.parse(fs.readFileSync(new URL('../../../api/defaults/default-settings.json', import.meta.url), 'utf8'));

function validSettings() {
  return {
    stepSize_m: 15,
    batteryCapacity_Wh: 10000,
    minSoc_percent: 20,
    maxSoc_percent: 100,
    maxChargePower_W: 3000,
    maxDischargePower_W: 3000,
    maxGridImport_W: 5000,
    maxGridExport_W: 5000,
    chargeEfficiency_percent: 95,
    dischargeEfficiency_percent: 95,
    batteryCost_cent_per_kWh: 2,
    idleDrain_W: 40,
    terminalSocValuation: 'zero',
    terminalSocCustomPrice_cents_per_kWh: 0,
    rebalanceHoldHours: 0,
    rebalanceEnabled: false,
    haUrl: 'ws://ha:8123/api/websocket',
    haToken: 'secret',
    dataSources: { load: 'vrm', pv: 'vrm', prices: 'vrm', soc: 'mqtt', evLoad: 'api' },
    autoCalculate: { enabled: false, intervalMinutes: 15, updateData: true, writeToVictron: true },
    haPriceConfig: {
      sensor: '', todayAttribute: 'today', tomorrowAttribute: 'tomorrow',
      timeKey: 'time', valueKey: 'value', valueMultiplier: 1,
      importEqualsExport: false, priceInterval: 60,
    },
    dessPriceRefresh: { enabled: false, time: '23:00', durationMinutes: 15 },
    shoreOptimizer: {
      enabled: false,
      dryRun: true,
      tickMs: 3000,
      stepA: 0.5,
      minShoreA: 0,
      maxShoreA: 25,
      minChargingPowerW: 200,
      gateOnDessSchedule: true,
      portalId: 'c0619ab6bd28',
      multiInstance: 6,
      acInputIndex: 1,
      mpptInstance: 0,
      batteryInstance: 512,
    },
    pvCurtailment: {
      enabled: false,
      dryRun: true,
      tickMs: 30000,
      minPvPowerW: 100,
      minGridHeadroomW: 100,
      negativePriceThreshold_cents_per_kWh: 0,
      portalId: 'c0619ab6bd28',
      acsystemInstance: 0,
    },
    cvPhase: { enabled: false, thresholds: [{ soc_percent: 95, maxChargePower_W: 1200 }] },
    adaptiveLearning: { enabled: false, mode: 'suggest', minDataDays: 3 },
  };
}

describe('settings-schema', () => {
  describe('normalizeSettings', () => {
    it('normalizes valid settings without error', () => {
      const result = normalizeSettings(validSettings());
      expect(result.stepSize_m).toBe(15);
    });

    it('swaps minSoc/maxSoc when inverted', () => {
      const s = validSettings();
      s.minSoc_percent = 80;
      s.maxSoc_percent = 20;
      const result = normalizeSettings(s);
      expect(result.minSoc_percent).toBe(20);
      expect(result.maxSoc_percent).toBe(80);
    });

    it('clamps evDeferMinSoc_percent to 0–100 and leaves it unset when not a number', () => {
      expect(normalizeSettings({ ...validSettings(), evDeferMinSoc_percent: 140 }).evDeferMinSoc_percent).toBe(100);
      expect(normalizeSettings({ ...validSettings(), evDeferMinSoc_percent: -5 }).evDeferMinSoc_percent).toBe(0);
      expect(normalizeSettings({ ...validSettings(), evDeferMinSoc_percent: 25 }).evDeferMinSoc_percent).toBe(25);
      expect(normalizeSettings({ ...validSettings(), evDeferMinSoc_percent: 'x' }).evDeferMinSoc_percent).toBeUndefined();
    });

    it('swaps an inverted EV min/max current pair when loading', () => {
      const s = { ...validSettings(), evMinChargeCurrent_A: 16, evMaxChargeCurrent_A: 6 };
      const result = normalizeSettings(s);
      expect(result.evMinChargeCurrent_A).toBe(6);
      expect(result.evMaxChargeCurrent_A).toBe(16);
    });

    describe('saving a patch that inverts a min/max pair', () => {
      it('rejects a min above the stored max, naming the min key', () => {
        const s = { ...validSettings(), minSoc_percent: 95, maxSoc_percent: 90 };
        expect(() => normalizeSettings(s, { savingPatch: { minSoc_percent: 95 } }))
          .toThrow(/^minSoc_percent \(95\) must not be above maxSoc_percent \(90\)$/);
      });

      it('rejects a max below the stored min, naming the max key', () => {
        const s = { ...validSettings(), minSoc_percent: 20, maxSoc_percent: 8 };
        let error;
        try {
          normalizeSettings(s, { savingPatch: { maxSoc_percent: 8 } });
        } catch (err) {
          error = err;
        }
        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('maxSoc_percent (8) must not be below minSoc_percent (20)');
      });

      it('names the min key when the patch sets both', () => {
        const s = { ...validSettings(), minSoc_percent: 80, maxSoc_percent: 20 };
        expect(() => normalizeSettings(s, { savingPatch: { minSoc_percent: 80, maxSoc_percent: 20 } }))
          .toThrow(/^minSoc_percent /);
      });

      it('names the key the patch changes when it carries both (min retyped as stored, max half-typed)', () => {
        const previous = { ...validSettings(), minSoc_percent: 20, maxSoc_percent: 90 };
        const s = { ...previous, maxSoc_percent: 8 };
        expect(() => normalizeSettings(s, {
          savingPatch: { minSoc_percent: 20, maxSoc_percent: 8 },
          previous,
        })).toThrow(/^maxSoc_percent \(8\) must not be below minSoc_percent \(20\)$/);
      });

      it('names the min key when the patch changes both', () => {
        const previous = { ...validSettings(), minSoc_percent: 20, maxSoc_percent: 90 };
        const s = { ...previous, minSoc_percent: 50, maxSoc_percent: 40 };
        expect(() => normalizeSettings(s, {
          savingPatch: { minSoc_percent: 50, maxSoc_percent: 40 },
          previous,
        })).toThrow(/^minSoc_percent /);
      });

      it('rejects an inverted EV current pair', () => {
        const s = { ...validSettings(), evMinChargeCurrent_A: 16, evMaxChargeCurrent_A: 8 };
        expect(() => normalizeSettings(s, { savingPatch: { evMaxChargeCurrent_A: 8 } }))
          .toThrow(/^evMaxChargeCurrent_A \(8\) must not be below evMinChargeCurrent_A \(16\)$/);
      });

      it('compares the normalised values (rounded, clamped)', () => {
        const s = { ...validSettings(), minSoc_percent: 90.4, maxSoc_percent: 90.2 };
        const result = normalizeSettings(s, { savingPatch: { maxSoc_percent: 90.2 } });
        expect(result.minSoc_percent).toBe(90);
        expect(result.maxSoc_percent).toBe(90);
      });

      it('repairs a stored inverted pair the patch does not touch', () => {
        const s = { ...validSettings(), minSoc_percent: 80, maxSoc_percent: 20 };
        const result = normalizeSettings(s, { savingPatch: { idleDrain_W: 30 } });
        expect(result.minSoc_percent).toBe(20);
        expect(result.maxSoc_percent).toBe(80);
      });
    });

    it('throws on non-object dataSources', () => {
      const s = validSettings();
      s.dataSources = 'invalid';
      expect(() => normalizeSettings(s)).toThrow('dataSources must be an object');
    });

    it('throws on non-finite number', () => {
      const s = validSettings();
      s.stepSize_m = NaN;
      expect(() => normalizeSettings(s)).toThrow('stepSize_m must be a finite number');
    });

    it('throws on non-finite number Infinity', () => {
      const s = validSettings();
      s.batteryCapacity_Wh = Infinity;
      expect(() => normalizeSettings(s)).toThrow('batteryCapacity_Wh must be a finite number');
    });

    it('throws on invalid enum value', () => {
      const s = validSettings();
      s.dataSources.load = 'invalid';
      expect(() => normalizeSettings(s)).toThrow('dataSources.load must be one of');
    });

    it('throws on non-array thresholds', () => {
      const s = validSettings();
      s.cvPhase.thresholds = 'not-array';
      expect(() => normalizeSettings(s)).toThrow('cvPhase.thresholds must be an array');
    });

    it('throws on invalid threshold item', () => {
      const s = validSettings();
      s.cvPhase.thresholds = ['not-object'];
      expect(() => normalizeSettings(s)).toThrow('cvPhase.thresholds[0] must be an object');
    });

    it('throws on invalid haPriceConfig.priceInterval', () => {
      const s = validSettings();
      s.haPriceConfig.priceInterval = 30;
      expect(() => normalizeSettings(s)).toThrow('haPriceConfig.priceInterval must be 15 or 60');
    });

    it('throws on invalid dessPriceRefresh.time format', () => {
      const s = validSettings();
      s.dessPriceRefresh.time = 'noon';
      expect(() => normalizeSettings(s)).toThrow('dessPriceRefresh.time must be in HH:MM format');
    });

    it('throws on non-object autoCalculate', () => {
      const s = validSettings();
      s.autoCalculate = [];
      expect(() => normalizeSettings(s)).toThrow('autoCalculate must be an object');
    });

    it('throws on non-object haPriceConfig', () => {
      const s = validSettings();
      s.haPriceConfig = 'bad';
      expect(() => normalizeSettings(s)).toThrow('haPriceConfig must be an object');
    });

    it('throws on non-object dessPriceRefresh', () => {
      const s = validSettings();
      s.dessPriceRefresh = 42;
      expect(() => normalizeSettings(s)).toThrow('dessPriceRefresh must be an object');
    });

    it('throws on non-object shoreOptimizer', () => {
      const s = validSettings();
      s.shoreOptimizer = 'bad';
      expect(() => normalizeSettings(s)).toThrow('shoreOptimizer must be an object');
    });

    it('throws on non-object pvCurtailment', () => {
      const s = validSettings();
      s.pvCurtailment = 'bad';
      expect(() => normalizeSettings(s)).toThrow('pvCurtailment must be an object');
    });

    it('normalizes shoreOptimizer limits and instances', () => {
      const s = validSettings();
      s.shoreOptimizer.maxShoreA = 200;
      s.shoreOptimizer.minShoreA = -5;
      s.shoreOptimizer.tickMs = 500;
      s.shoreOptimizer.stepA = 0;
      s.shoreOptimizer.multiInstance = 6.4;
      const result = normalizeSettings(s);
      expect(result.shoreOptimizer.maxShoreA).toBe(25);
      expect(result.shoreOptimizer.minShoreA).toBe(0);
      expect(result.shoreOptimizer.tickMs).toBe(1000);
      expect(result.shoreOptimizer.stepA).toBe(0.1);
      expect(result.shoreOptimizer.multiInstance).toBe(6);
    });

    it('throws on invalid shoreOptimizer booleans', () => {
      const s = validSettings();
      s.shoreOptimizer.enabled = 'yes';
      expect(() => normalizeSettings(s)).toThrow('shoreOptimizer.enabled must be a boolean');
    });

    it('normalizes pvCurtailment numeric fields', () => {
      const s = validSettings();
      s.pvCurtailment.tickMs = 500;
      s.pvCurtailment.minPvPowerW = -10;
      s.pvCurtailment.minGridHeadroomW = -1;
      s.pvCurtailment.acsystemInstance = 0.7;
      const result = normalizeSettings(s);
      expect(result.pvCurtailment.tickMs).toBe(1000);
      expect(result.pvCurtailment.minPvPowerW).toBe(0);
      expect(result.pvCurtailment.minGridHeadroomW).toBe(0);
      expect(result.pvCurtailment.acsystemInstance).toBe(1);
    });

    it('throws on invalid pvCurtailment boolean', () => {
      const s = validSettings();
      s.pvCurtailment.enabled = 'yes';
      expect(() => normalizeSettings(s)).toThrow('pvCurtailment.enabled must be a boolean');
    });

    it('throws on non-object cvPhase', () => {
      const s = validSettings();
      s.cvPhase = true;
      expect(() => normalizeSettings(s)).toThrow('cvPhase must be an object');
    });

    it('throws on non-object adaptiveLearning', () => {
      const s = validSettings();
      s.adaptiveLearning = 'x';
      expect(() => normalizeSettings(s)).toThrow('adaptiveLearning must be an object');
    });

    it('throws on invalid haUrl', () => {
      const s = validSettings();
      s.haUrl = 'http://ha:8123';
      expect(() => normalizeSettings(s)).toThrow('haUrl must be a Home Assistant websocket URL');
    });

    it('allows empty haUrl', () => {
      const s = validSettings();
      s.haUrl = '';
      const result = normalizeSettings(s);
      expect(result.haUrl).toBe('');
    });

    it('normalizes undefined evLoad in dataSources', () => {
      const s = validSettings();
      delete s.dataSources.evLoad;
      const result = normalizeSettings(s);
      expect(result.dataSources.evLoad).toBeUndefined();
    });

    it('filters out zero-value thresholds', () => {
      const s = validSettings();
      s.cvPhase.thresholds = [
        { soc_percent: 95, maxChargePower_W: 1200 },
        { soc_percent: 0, maxChargePower_W: 500 },
      ];
      const result = normalizeSettings(s);
      expect(result.cvPhase.thresholds).toHaveLength(1);
    });

    it('sorts thresholds by soc_percent', () => {
      const s = validSettings();
      s.cvPhase.thresholds = [
        { soc_percent: 97, maxChargePower_W: 500 },
        { soc_percent: 95, maxChargePower_W: 1200 },
      ];
      const result = normalizeSettings(s);
      expect(result.cvPhase.thresholds[0].soc_percent).toBe(95);
    });

    it('accepts priceInterval 15', () => {
      const s = validSettings();
      s.haPriceConfig.priceInterval = 15;
      const result = normalizeSettings(s);
      expect(result.haPriceConfig.priceInterval).toBe(15);
    });

    it('throws on invalid adaptiveLearning.mode', () => {
      const s = validSettings();
      s.adaptiveLearning.mode = 'invalid';
      expect(() => normalizeSettings(s)).toThrow("adaptiveLearning.mode must be one of");
    });

    it('throws on non-boolean adaptiveLearning.enabled', () => {
      const s = validSettings();
      s.adaptiveLearning.enabled = 'yes';
      expect(() => normalizeSettings(s)).toThrow('adaptiveLearning.enabled must be a boolean');
    });

    it('throws on non-finite adaptiveLearning.minDataDays', () => {
      const s = validSettings();
      s.adaptiveLearning.minDataDays = 'x';
      expect(() => normalizeSettings(s)).toThrow('adaptiveLearning.minDataDays must be a finite number');
    });

    describe('predictionAutoSelect', () => {
      const block = () => ({ enabled: true, mode: 'auto', time: '03:30', metric: 'rmse', minImprovement_percent: 12.5, windowDays: 21 });

      it('is optional (absent block passes through)', () => {
        const result = normalizeSettings(validSettings());
        expect(result.predictionAutoSelect).toBeUndefined();
      });

      it('round-trips a valid block', () => {
        const s = validSettings();
        s.predictionAutoSelect = block();
        expect(normalizeSettings(s).predictionAutoSelect).toEqual(block());
      });

      it('trims the time and clamps the numeric fields', () => {
        const s = validSettings();
        s.predictionAutoSelect = { ...block(), time: ' 04:00 ', minImprovement_percent: 80, windowDays: 3 };
        let r = normalizeSettings(s).predictionAutoSelect;
        expect(r.time).toBe('04:00');
        expect(r.minImprovement_percent).toBe(50);
        expect(r.windowDays).toBe(14);

        s.predictionAutoSelect = { ...block(), minImprovement_percent: -5, windowDays: 100.4 };
        r = normalizeSettings(s).predictionAutoSelect;
        expect(r.minImprovement_percent).toBe(1);
        expect(r.windowDays).toBe(56);

        s.predictionAutoSelect = { ...block(), windowDays: 27.6 };
        expect(normalizeSettings(s).predictionAutoSelect.windowDays).toBe(28);
      });

      it('floors the margin at 1 % — 0 would switch on any strictly better candidate every day', () => {
        const s = validSettings();
        s.predictionAutoSelect = { ...block(), minImprovement_percent: 0 };
        expect(normalizeSettings(s).predictionAutoSelect.minImprovement_percent).toBe(AUTO_SELECT_LIMITS.minImprovement_percent.min);
        expect(AUTO_SELECT_LIMITS.minImprovement_percent.min).toBe(1);
      });

      it('clamps an out-of-range but well-formed time instead of rejecting it', () => {
        // normalizeSettings also runs on load, so a throw here would fail
        // startup for a stored "24:00"; before the clamp such a value armed a
        // timer that could never fire.
        const s = validSettings();
        s.predictionAutoSelect = { ...block(), time: '24:00' };
        expect(normalizeSettings(s).predictionAutoSelect.time).toBe('23:59');
        s.predictionAutoSelect = { ...block(), time: '99:99' };
        expect(normalizeSettings(s).predictionAutoSelect.time).toBe('23:59');
        s.predictionAutoSelect = { ...block(), time: '07:05' };
        expect(normalizeSettings(s).predictionAutoSelect.time).toBe('07:05');

        s.predictionAutoSelect = { ...block(), time: '12:75' };
        expect(normalizeSettings(s).predictionAutoSelect.time).toBe('12:59');

        s.dessPriceRefresh = { enabled: true, time: '24:30', durationMinutes: 15 };
        expect(normalizeSettings(s).dessPriceRefresh.time).toBe('23:59');
      });

      it('bounds dessPriceRefresh.durationMinutes below a day — a longer window never closes', () => {
        // The window is found through today's and yesterday's start, so a
        // duration of a day or more is open at every instant: DESS would be
        // switched to Mode 1 once and never restored.
        const s = validSettings();
        s.dessPriceRefresh = { enabled: true, time: '13:00', durationMinutes: 1500 };
        expect(normalizeSettings(s).dessPriceRefresh.durationMinutes).toBe(DESS_PRICE_REFRESH_LIMITS.durationMinutes.max);
        expect(DESS_PRICE_REFRESH_LIMITS.durationMinutes.max).toBe(1439);
        s.dessPriceRefresh = { enabled: true, time: '13:00', durationMinutes: 0.2 };
        expect(normalizeSettings(s).dessPriceRefresh.durationMinutes).toBe(1);
        s.dessPriceRefresh = { enabled: true, time: '13:00', durationMinutes: 15.4 };
        expect(normalizeSettings(s).dessPriceRefresh.durationMinutes).toBe(15);
      });

      it('rejects a non-object block', () => {
        const s = validSettings();
        s.predictionAutoSelect = 'x';
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect must be an object');
      });

      it('rejects a malformed time', () => {
        const s = validSettings();
        s.predictionAutoSelect = { ...block(), time: '3:30' };
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect.time must be in HH:MM format');
        s.predictionAutoSelect = { ...block(), time: 330 };
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect.time must be a string');
      });

      it('rejects bad enums, booleans, and numbers', () => {
        const s = validSettings();
        s.predictionAutoSelect = { ...block(), mode: 'manual' };
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect.mode must be one of');
        s.predictionAutoSelect = { ...block(), metric: 'mape' };
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect.metric must be one of');
        s.predictionAutoSelect = { ...block(), enabled: 'yes' };
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect.enabled must be a boolean');
        s.predictionAutoSelect = { ...block(), windowDays: 'x' };
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect.windowDays must be a finite number');
        s.predictionAutoSelect = { ...block(), minImprovement_percent: null };
        expect(() => normalizeSettings(s)).toThrow('predictionAutoSelect.minImprovement_percent must be a finite number');
      });
    });

    describe('autoSplitLegacyEfficiency migration', () => {
      it('back-solves a symmetric inverter+battery split for legacy 95/95 settings', () => {
        // Pre-v0.7.20 settings lack inverterEfficiency_percent. 95/95 → sqrt(0.95)≈0.9747
        // anchored inverter, and battery = 0.95/0.9747 ≈ 0.9747 each.
        const s = validSettings();
        delete s.inverterEfficiency_percent;
        const r = normalizeSettings(s);
        expect(r.inverterEfficiency_percent).toBe(97);
        expect(r.chargeEfficiency_percent).toBe(97);
        expect(r.dischargeEfficiency_percent).toBe(97);
      });

      it('anchors the inverter at sqrt(max(legacy)) for asymmetric legacy values', () => {
        // 100/80: anchor = max = 1.0 → inverter = 1.0 → battery charge=1.0(→100%),
        // discharge = 0.8/1.0 = 0.8(→80%). Neither battery efficiency exceeds 100%.
        const s = validSettings();
        delete s.inverterEfficiency_percent;
        s.chargeEfficiency_percent = 100;
        s.dischargeEfficiency_percent = 80;
        const r = normalizeSettings(s);
        expect(r.inverterEfficiency_percent).toBe(100);
        expect(r.chargeEfficiency_percent).toBe(100);
        expect(r.dischargeEfficiency_percent).toBe(80);
      });

      it('falls back to 0.95 for legacy efficiencies that are absent (non-finite)', () => {
        // Missing legacy efficiencies → defaults of 0.95/0.95 → same 97/97/97 split.
        const s = validSettings();
        delete s.inverterEfficiency_percent;
        delete s.chargeEfficiency_percent;
        delete s.dischargeEfficiency_percent;
        const r = normalizeSettings(s);
        expect(r.inverterEfficiency_percent).toBe(97);
        expect(r.chargeEfficiency_percent).toBe(97);
        expect(r.dischargeEfficiency_percent).toBe(97);
      });

      it('leaves an already-migrated settings object untouched', () => {
        // inverterEfficiency_percent present (finite) → migration is a no-op.
        const s = validSettings();
        s.inverterEfficiency_percent = 99;
        s.chargeEfficiency_percent = 94;
        s.dischargeEfficiency_percent = 93;
        const r = normalizeSettings(s);
        expect(r.inverterEfficiency_percent).toBe(99);
        expect(r.chargeEfficiency_percent).toBe(94);
        expect(r.dischargeEfficiency_percent).toBe(93);
      });
    });
  });

  describe('mergeSettings', () => {
    it('merges patch into base with shallow merge of nested objects', () => {
      const base = validSettings();
      const merged = mergeSettings(base, { autoCalculate: { enabled: true } });
      expect(merged.autoCalculate.enabled).toBe(true);
      expect(merged.autoCalculate.intervalMinutes).toBe(15);
    });

    it('merges shoreOptimizer patches without dropping defaults', () => {
      const base = validSettings();
      const merged = mergeSettings(base, { shoreOptimizer: { enabled: true } });
      expect(merged.shoreOptimizer.enabled).toBe(true);
      expect(merged.shoreOptimizer.dryRun).toBe(true);
      expect(merged.shoreOptimizer.multiInstance).toBe(6);
    });

    it('merges pvCurtailment patches without dropping defaults', () => {
      const base = validSettings();
      const merged = mergeSettings(base, { pvCurtailment: { enabled: true } });
      expect(merged.pvCurtailment.enabled).toBe(true);
      expect(merged.pvCurtailment.dryRun).toBe(true);
      expect(merged.pvCurtailment.acsystemInstance).toBe(0);
    });

    it('keeps existing haToken when patch omits it', () => {
      const base = validSettings();
      const merged = mergeSettings(base, { stepSize_m: 30 });
      expect(merged.haToken).toBe('secret');
    });

    it('deep-merges predictionAutoSelect patches and keeps the base block when absent', () => {
      const base = validSettings();
      base.predictionAutoSelect = { enabled: false, mode: 'suggest', time: '03:30', metric: 'mae', minImprovement_percent: 10, windowDays: 28 };
      const merged = mergeSettings(base, { predictionAutoSelect: { enabled: true, mode: 'auto' } });
      expect(merged.predictionAutoSelect).toEqual({ ...base.predictionAutoSelect, enabled: true, mode: 'auto' });

      const untouched = mergeSettings(base, { stepSize_m: 30 });
      expect(untouched.predictionAutoSelect).toEqual(base.predictionAutoSelect);
    });

    it('keeps existing haToken when patch sends empty string', () => {
      const base = validSettings();
      const merged = mergeSettings(base, { haToken: '' });
      expect(merged.haToken).toBe('secret');
    });

    it('overwrites haToken when patch provides value', () => {
      const base = validSettings();
      const merged = mergeSettings(base, { haToken: 'new-token' });
      expect(merged.haToken).toBe('new-token');
    });
  });

  describe('essConfig', () => {
    function withEss(essConfig) {
      const s = validSettings();
      s.essConfig = essConfig;
      return s;
    }

    const validEss = () => ({
      enabled: true,
      historyWindowHours: 24,
      historyPeriod: '5minute',
      refreshIntervalSeconds: 30,
      batteries: [
        { name: 'Basen Green', cellVoltagePrefix: 'sensor.bms0_cell_', cellCount: 16, socEntity: 'sensor.bms0_soc' },
      ],
      system: { name: 'Victron system', batteryPowerEntity: 'sensor.sys_power' },
    });

    it('normalizes a valid essConfig', () => {
      const result = normalizeSettings(withEss(validEss()));
      expect(result.essConfig.batteries).toHaveLength(1);
      expect(result.essConfig.batteries[0].cellCount).toBe(16);
      expect(result.essConfig.system.name).toBe('Victron system');
    });

    it('clamps historyWindowHours to 1..168 and refreshIntervalSeconds to >=5', () => {
      const result = normalizeSettings(withEss({ ...validEss(), historyWindowHours: 9999, refreshIntervalSeconds: 1 }));
      expect(result.essConfig.historyWindowHours).toBe(168);
      expect(result.essConfig.refreshIntervalSeconds).toBe(5);
    });

    it('rejects a battery without a name', () => {
      const ess = validEss();
      ess.batteries = [{ cellCount: 4 }];
      expect(() => normalizeSettings(withEss(ess))).toThrow('essConfig.batteries[0].name');
    });

    it('rejects a non-array batteries field', () => {
      expect(() => normalizeSettings(withEss({ ...validEss(), batteries: {} }))).toThrow('essConfig.batteries must be an array');
    });

    it('validates historyPeriod against the enum', () => {
      expect(() => normalizeSettings(withEss({ ...validEss(), historyPeriod: 'daily' }))).toThrow('essConfig.historyPeriod');
    });

    it('drops empty/blank entity ids but keeps the battery', () => {
      const ess = validEss();
      ess.batteries[0].currentEntity = '   ';
      const result = normalizeSettings(withEss(ess));
      expect(result.essConfig.batteries[0].currentEntity).toBeUndefined();
      expect(result.essConfig.batteries[0].socEntity).toBe('sensor.bms0_soc');
    });

    // The headline merge guard: a PATCH of one scalar field must not wipe batteries.
    it('PATCHing one scalar field via mergeSettings preserves batteries', () => {
      const base = withEss(validEss());
      const merged = mergeSettings(base, { essConfig: { historyWindowHours: 12 } });
      expect(merged.essConfig.historyWindowHours).toBe(12);
      expect(merged.essConfig.batteries).toHaveLength(1);
      expect(merged.essConfig.batteries[0].name).toBe('Basen Green');
      expect(merged.essConfig.system.name).toBe('Victron system');
    });
  });

  describe('sanitizeSettingsResponse', () => {
    it('removes haToken and adds hasHaToken flag', () => {
      const s = validSettings();
      const result = sanitizeSettingsResponse(s);
      expect(result.haToken).toBeUndefined();
      expect(result.hasHaToken).toBe(true);
    });

    it('sets hasHaToken false when token empty', () => {
      const s = validSettings();
      s.haToken = '';
      const result = sanitizeSettingsResponse(s);
      expect(result.hasHaToken).toBe(false);
    });
  });

  describe('EV native-charging settings', () => {
    it('coerces a stale "ha" evLoad data source to "api" (legacy reader removed)', () => {
      const s = normalizeSettings({
        ...validSettings(),
        dataSources: { load: 'vrm', pv: 'vrm', prices: 'vrm', soc: 'mqtt', evLoad: 'ha' },
      });
      expect(s.dataSources.evLoad).toBe('api');
    });

    it('throws on an invalid evLoad data source', () => {
      const s = validSettings();
      s.dataSources.evLoad = 'invalid';
      expect(() => normalizeSettings(s)).toThrow('dataSources.evLoad must be one of');
    });

    it('coerces booleans and clamps actuation numerics', () => {
      const s = normalizeSettings({
        ...validSettings(),
        evApplyPriceLimit: 'yes',          // non-boolean → false
        evLowSocChargingEnabled: true,
        evControlIntervalSeconds: 2,        // below min → 5
        evMaxPlanAgeSeconds: 10_000_000,    // above max → 86400
        evFailSafeMode: 'bogus',            // invalid → hold
      });
      expect(s.evApplyPriceLimit).toBe(false);
      expect(s.evLowSocChargingEnabled).toBe(true);
      expect(s.evControlIntervalSeconds).toBe(5);
      expect(s.evMaxPlanAgeSeconds).toBe(86_400);
      expect(s.evFailSafeMode).toBe('hold');
    });

    it('trims the target-SoC entity and defaults it to empty', () => {
      expect(normalizeSettings(validSettings()).evTargetSocEntity).toBe('');
      const s = normalizeSettings({ ...validSettings(), evTargetSocEntity: '  number.tesla_charge_limit  ' });
      expect(s.evTargetSocEntity).toBe('number.tesla_charge_limit');
    });

    it('leaves optional numeric levels undefined when absent, allows negative prices', () => {
      const s = normalizeSettings(validSettings());
      expect(s.evMaxPrice_cents_per_kWh).toBeUndefined();
      const s2 = normalizeSettings({ ...validSettings(), evMaxPrice_cents_per_kWh: -3 });
      expect(s2.evMaxPrice_cents_per_kWh).toBe(-3);
    });

    it('keeps a stored evDepartureSetAtMs and drops an unusable one', () => {
      expect(normalizeSettings({ ...validSettings(), evDepartureSetAtMs: 1776060000000 }).evDepartureSetAtMs).toBe(1776060000000);
      for (const bad of ['yesterday', '1776060000000', null, NaN]) {
        expect(normalizeSettings({ ...validSettings(), evDepartureSetAtMs: bad })).not.toHaveProperty('evDepartureSetAtMs');
      }
    });

    describe('evDepartureTime normalization', () => {
      it('keeps a valid HH:MM time and zero-pads single-digit hours', () => {
        const s = normalizeSettings({ ...validSettings(), evDepartureTime: '7:05' });
        expect(s.evDepartureTime).toBe('07:05');
      });

      it('passes through an already-padded HH:MM time unchanged', () => {
        const s = normalizeSettings({ ...validSettings(), evDepartureTime: '23:59' });
        expect(s.evDepartureTime).toBe('23:59');
      });

      it('rejects an out-of-range hour (>23) → empty string', () => {
        const s = normalizeSettings({ ...validSettings(), evDepartureTime: '24:00' });
        expect(s.evDepartureTime).toBe('');
      });

      it('rejects an out-of-range minute (>59) → empty string', () => {
        const s = normalizeSettings({ ...validSettings(), evDepartureTime: '08:75' });
        expect(s.evDepartureTime).toBe('');
      });

      it('migrates a legacy absolute datetime down to its local time-of-day', () => {
        // Pre-0.7.38 stored a full datetime. It is parsed with new Date() and the
        // *local* (Europe/Amsterdam) wall-clock time-of-day is extracted. Build the
        // expectation from the same Date so the assertion is TZ-independent.
        const iso = '2026-03-21T06:30:00.000Z';
        const d = new Date(iso);
        const expected = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const s = normalizeSettings({ ...validSettings(), evDepartureTime: iso });
        expect(s.evDepartureTime).toBe(expected);
        // In Europe/Amsterdam (UTC+1 in March, CET) 06:30 UTC is 07:30 local.
        expect(s.evDepartureTime).toBe('07:30');
      });

      it('returns empty string for an unparseable departure time', () => {
        const s = normalizeSettings({ ...validSettings(), evDepartureTime: 'not-a-time' });
        expect(s.evDepartureTime).toBe('');
      });

      it('returns empty string for an empty / whitespace departure time', () => {
        const s = normalizeSettings({ ...validSettings(), evDepartureTime: '   ' });
        expect(s.evDepartureTime).toBe('');
      });

      it('honours evDepartureDay "today" and defaults anything else to "tomorrow"', () => {
        expect(normalizeSettings({ ...validSettings(), evDepartureDay: 'today' }).evDepartureDay).toBe('today');
        expect(normalizeSettings({ ...validSettings(), evDepartureDay: 'whenever' }).evDepartureDay).toBe('tomorrow');
      });
    });

    it('PATCH of one EV field preserves the others (flat merge)', () => {
      const base = normalizeSettings({ ...validSettings(), evMaxChargeCurrent_A: 16, evChargePhases: 3 });
      const merged = mergeSettings(base, { evLowSocChargingEnabled: true });
      expect(merged.evLowSocChargingEnabled).toBe(true);
      expect(merged.evMaxChargeCurrent_A).toBe(16);
      expect(merged.evChargePhases).toBe(3);
    });
  });

  describe('battery controllers', () => {
    function chargeCfg(over = {}) {
      return {
        enabled: true, dryRun: false, controlIntervalSeconds: 30,
        emergencyVoltage: 3.65, reduceVoltage: 3.5, restoreVoltage: 3.4,
        stabilizationSeconds: 30, currentLevels: [400, 180, 50, 0], ...over,
      };
    }
    function balanceCfg(over = {}) {
      return {
        enabled: true, dryRun: true, controlIntervalSeconds: 300,
        highCurrentThreshold_A: 50, tightTrigger: 0.005, looseTrigger: 0.02, step: 0.05,
        topCap: 3.55, criticalHighVoltage: 3.549, topStart: 3.45, bottomTop: 3.4,
        bottomFloor: 2.9, maxWarnVoltage: 3.6, ...over,
      };
    }

    it('sorts currentLevels descending + dedupes and orders the voltages', () => {
      const r = normalizeSettings({
        ...validSettings(),
        batteryChargeControl: chargeCfg({
          currentLevels: [50, 400, 50, 180, 0],
          emergencyVoltage: 3.4, reduceVoltage: 3.65, restoreVoltage: 3.5, // intentionally jumbled
          controlIntervalSeconds: 2, // below the 5s floor
        }),
      });
      expect(r.batteryChargeControl.currentLevels).toEqual([400, 180, 50, 0]);
      expect(r.batteryChargeControl.restoreVoltage).toBe(3.4);
      expect(r.batteryChargeControl.reduceVoltage).toBe(3.5);
      expect(r.batteryChargeControl.emergencyVoltage).toBe(3.65);
      expect(r.batteryChargeControl.controlIntervalSeconds).toBe(5);
    });

    describe('saving limiter voltages', () => {
      // The merged settings of a save: `previous` with `patch` applied, as the route does it.
      const save = (patch, storedOver = {}) => {
        const previous = normalizeSettings({ ...validSettings(), batteryChargeControl: chargeCfg(storedOver) });
        return normalizeSettings(mergeSettings(previous, { batteryChargeControl: patch }), {
          savingPatch: { batteryChargeControl: patch },
          previous,
        }).batteryChargeControl;
      };
      const refusal = (patch, storedOver) => {
        try {
          save(patch, storedOver);
        } catch (err) {
          expect(err.statusCode).toBe(400);
          return err.message;
        }
        return null;
      };

      it.each([
        [{ reduceVoltage: 35 }, 'batteryChargeControl.reduceVoltage (35) must be between 2.5 and 3.65 V'],
        [{ emergencyVoltage: 0 }, 'batteryChargeControl.emergencyVoltage (0) must be between 2.5 and 3.65 V'],
        [{ emergencyVoltage: 3.66 }, 'batteryChargeControl.emergencyVoltage (3.66) must be between 2.5 and 3.65 V'],
        [{ restoreVoltage: 2.49 }, 'batteryChargeControl.restoreVoltage (2.49) must be between 2.5 and 3.65 V'],
        [{ restoreVoltage: 3.55 }, 'batteryChargeControl.restoreVoltage (3.55) must be below batteryChargeControl.reduceVoltage (3.5)'],
        [{ reduceVoltage: 3.3 }, 'batteryChargeControl.reduceVoltage (3.3) must be above batteryChargeControl.restoreVoltage (3.4)'],
        [{ reduceVoltage: 3.4 }, 'batteryChargeControl.reduceVoltage (3.4) must be above batteryChargeControl.restoreVoltage (3.4)'],
        [{ reduceVoltage: 3.65 }, 'batteryChargeControl.reduceVoltage (3.65) must be below batteryChargeControl.emergencyVoltage (3.64)'],
        [{ emergencyVoltage: 3.45 }, 'batteryChargeControl.emergencyVoltage (3.45) must be above batteryChargeControl.reduceVoltage (3.5)'],
      ])('refuses %j, naming the field', (patch, message) => {
        const stored = { emergencyVoltage: 3.64 };
        expect(refusal(patch, stored)).toBe(message);
        // The web page always sends the whole block: the same field is named.
        expect(refusal({ ...chargeCfg(stored), ...patch }, stored)).toBe(message);
      });

      it('refuses jumbled voltages instead of sorting them, also without the stored settings at hand', () => {
        const patch = { restoreVoltage: 3.5, reduceVoltage: 3.4, emergencyVoltage: 3.6 };
        expect(refusal(patch)).toMatch(/^batteryChargeControl\.restoreVoltage \(3\.5\) must be below /);
        expect(() => normalizeSettings(
          { ...validSettings(), batteryChargeControl: chargeCfg(patch) },
          { savingPatch: { batteryChargeControl: patch } },
        )).toThrow(/^batteryChargeControl\.restoreVoltage /);
      });

      it('stores valid voltages as typed, up to the edges of the range', () => {
        expect(save({ restoreVoltage: 2.5, reduceVoltage: 3, emergencyVoltage: 3.65 }))
          .toMatchObject({ restoreVoltage: 2.5, reduceVoltage: 3, emergencyVoltage: 3.65 });
      });

      it('never refuses a patch that leaves the voltages out (switching the limiter off)', () => {
        const previous = { ...validSettings(), batteryChargeControl: chargeCfg({ emergencyVoltage: 4.5, reduceVoltage: 3.3 }) };
        const result = normalizeSettings(mergeSettings(previous, { batteryChargeControl: { enabled: false } }), {
          savingPatch: { batteryChargeControl: { enabled: false } }, previous,
        });
        expect(result.batteryChargeControl).toMatchObject({
          enabled: false, restoreVoltage: 3.3, reduceVoltage: 3.4, emergencyVoltage: 3.65,
        });
        expect(() => normalizeSettings(previous, { savingPatch: { idleDrain_W: 30 }, previous })).not.toThrow();
      });

      it('still loads a stored file with impossible voltages, repaired to a working emergency stop', () => {
        // What the old sorting stored after typing 35 for 3.5.
        const loaded = normalizeSettings({
          ...validSettings(),
          batteryChargeControl: chargeCfg({ restoreVoltage: 3.4, reduceVoltage: 3.64, emergencyVoltage: 4.5 }),
        });
        expect(loaded.batteryChargeControl)
          .toMatchObject({ restoreVoltage: 3.4, reduceVoltage: 3.64, emergencyVoltage: 3.65 });
      });
    });

    describe('saving shore limits', () => {
      const refusal = (patch, stored = {}) => {
        const base = validSettings();
        const previous = normalizeSettings({ ...base, shoreOptimizer: { ...base.shoreOptimizer, ...stored } });
        try {
          normalizeSettings(mergeSettings(previous, { shoreOptimizer: patch }), {
            savingPatch: { shoreOptimizer: patch }, previous,
          });
        } catch (err) {
          expect(err.statusCode).toBe(400);
          return err.message;
        }
        return null;
      };

      it.each([
        [{ maxShoreA: 250 }, 'shoreOptimizer.maxShoreA (250) must be between 0 and 25 A'],
        [{ minShoreA: -1 }, 'shoreOptimizer.minShoreA (-1) must be between 0 and 25 A'],
        [{ minShoreA: 18 }, 'shoreOptimizer.minShoreA (18) must be below shoreOptimizer.maxShoreA (16)'],
        [{ maxShoreA: 5 }, 'shoreOptimizer.maxShoreA (5) must be above shoreOptimizer.minShoreA (6)'],
      ])('refuses %j, naming the field', (patch, message) => {
        expect(refusal(patch, { minShoreA: 6, maxShoreA: 16 })).toBe(message);
      });

      it('refuses a cleared maximum (0 A), which would cut the whole house off the grid', () => {
        expect(refusal({ minShoreA: 0, maxShoreA: 0 }, { minShoreA: 0, maxShoreA: 25 }))
          .toBe('shoreOptimizer.maxShoreA (0) must be above shoreOptimizer.minShoreA (0)');
      });

      it('accepts valid limits and patches without them', () => {
        expect(refusal({ minShoreA: 0, maxShoreA: 25 })).toBeNull();
        expect(refusal({ enabled: false }, { minShoreA: 10, maxShoreA: 10 })).toBeNull();
      });
    });

    it('rejects an empty currentLevels array', () => {
      expect(() => normalizeSettings({
        ...validSettings(),
        batteryChargeControl: chargeCfg({ currentLevels: [] }),
      })).toThrow();
    });

    it('always includes a 0 A rung so emergency can reach zero current', () => {
      const r = normalizeSettings({
        ...validSettings(),
        batteryChargeControl: chargeCfg({ currentLevels: [400, 180, 50] }), // no 0
      });
      expect(r.batteryChargeControl.currentLevels).toEqual([400, 180, 50, 0]);
    });

    it('enforces a monotonic ordering on the balance voltage thresholds', () => {
      const r = normalizeSettings({
        ...validSettings(),
        batteryBalanceControl: balanceCfg({
          bottomFloor: 2.9, bottomTop: 3.5, topStart: 3.45, topCap: 3.4, criticalHighVoltage: 3.3,
        }),
      });
      const b = r.batteryBalanceControl;
      expect(b.bottomFloor).toBeLessThanOrEqual(b.bottomTop);
      expect(b.bottomTop).toBeLessThanOrEqual(b.topStart);
      expect(b.topStart).toBeLessThanOrEqual(b.topCap);
      expect(b.criticalHighVoltage).toBeGreaterThanOrEqual(b.topStart);
    });

    it('clamps balance-control numerics', () => {
      const r = normalizeSettings({
        ...validSettings(),
        batteryBalanceControl: balanceCfg({ controlIntervalSeconds: 1, highCurrentThreshold_A: -5, step: 0 }),
      });
      expect(r.batteryBalanceControl.controlIntervalSeconds).toBe(5);
      expect(r.batteryBalanceControl.highCurrentThreshold_A).toBe(0);
      expect(r.batteryBalanceControl.step).toBe(0.001);
    });

    it('preserves the per-battery balance write entities through essConfig normalization', () => {
      const r = normalizeSettings({
        ...validSettings(),
        essConfig: {
          enabled: true, historyWindowHours: 24, historyPeriod: '5minute', refreshIntervalSeconds: 5,
          batteries: [{
            name: 'B0', maxCellVoltageEntity: 'sensor.v0', currentEntity: 'sensor.i0',
            balanceStartVoltageEntity: 'number.s0', balanceTriggerVoltageEntity: 'number.t0',
          }],
        },
      });
      expect(r.essConfig.batteries[0].balanceStartVoltageEntity).toBe('number.s0');
      expect(r.essConfig.batteries[0].balanceTriggerVoltageEntity).toBe('number.t0');
    });

    it('preserves the per-battery alarm and SoC calibration entities through essConfig normalization', () => {
      const r = normalizeSettings({
        ...validSettings(),
        essConfig: {
          enabled: true, historyWindowHours: 24, historyPeriod: '5minute', refreshIntervalSeconds: 5,
          batteries: [{
            name: 'B0',
            alarmEntity: 'sensor.bms0_errors',
            socCalibrationEntity: 'number.bms0_soc_calibration',
          }],
        },
      });
      expect(r.essConfig.batteries[0].alarmEntity).toBe('sensor.bms0_errors');
      expect(r.essConfig.batteries[0].socCalibrationEntity).toBe('number.bms0_soc_calibration');
    });

    it('deep-merges a partial batteryChargeControl PATCH', () => {
      const base = normalizeSettings({ ...validSettings(), batteryChargeControl: chargeCfg() });
      const merged = mergeSettings(base, { batteryChargeControl: { enabled: true } });
      expect(merged.batteryChargeControl.enabled).toBe(true);
      expect(merged.batteryChargeControl.currentLevels).toEqual([400, 180, 50, 0]);
    });
  });
});

describe('validateSettingsPatch — strict checks on POST /settings', () => {
  // The top-level scalars of the production add-on's settings (GET /settings,
  // 2026-10), i.e. the shape the UI posts back on every save.
  const productionShaped = {
    stepSize_m: 15, batteryCapacity_Wh: 35000, minSoc_percent: 5, maxSoc_percent: 100,
    maxChargePower_W: 16000, maxDischargePower_W: 16000, maxGridImport_W: 18000, maxGridExport_W: 18000,
    chargeEfficiency_percent: 95, dischargeEfficiency_percent: 95, inverterEfficiency_percent: 95,
    batteryCost_cent_per_kWh: 1, idleDrain_W: 50,
    blockFeedInOnNegativePrices: true, terminalSocValuation: 'zero', terminalSocCustomPrice_cents_per_kWh: 0,
    optimizerQuickSettings: ['dischargeEfficiency_percent'],
    dataSources: { load: 'api', pv: 'api', prices: 'ha', soc: 'mqtt', evLoad: 'api' },
    rebalanceEnabled: false, rebalanceHoldHours: 3,
    haUrl: 'ws://homeassistant.local:8123/api/websocket',
    evEnabled: true, evMinChargeCurrent_A: 16, evMaxChargeCurrent_A: 16, evChargePhases: 3,
    evBatteryCapacity_kWh: 75, evDepartureTime: '', evDepartureDay: 'tomorrow', evTargetSoc_percent: 90,
    evChargeEfficiency_percent: 94, evStartTime: '', evApplyPriceLimit: false, evMinSoc_percent: 0,
    evOpportunisticEnabled: false, evOpportunisticLevel_percent: 90,
    evOpportunisticType2Enabled: false, evOpportunisticType2Level_percent: 100,
    evLowPriceChargingEnabled: true, evLowSocChargingEnabled: true, evContinuous: false, evKeepOn: false,
    evChargeCurveEnabled: true, evActuationEnabled: true, evControlIntervalSeconds: 60,
    evMaxPlanAgeSeconds: 1800, evFailSafeMode: 'hold', evActuationPaused: false, evOverrideMode: 'auto',
    // Legacy / UI-only keys the stored file still carries: not validated.
    evSource: 'native', victronControlMode: 'dess', tableShowKwh: false,
  };

  it('accepts the shipped defaults and production-shaped settings', () => {
    expect(() => validateSettingsPatch(defaultSettings)).not.toThrow();
    expect(() => validateSettingsPatch(productionShaped)).not.toThrow();
    expect(() => validateSettingsPatch(validSettings())).not.toThrow();
  });

  it('accepts an empty or partial patch: only the fields present are checked', () => {
    expect(() => validateSettingsPatch({})).not.toThrow();
    expect(() => validateSettingsPatch({ maxSoc_percent: 90 })).not.toThrow();
    expect(() => validateSettingsPatch({ dischargeEfficiency_percent: undefined })).not.toThrow();
  });

  it.each([
    'chargeEfficiency_percent',
    'dischargeEfficiency_percent',
    'inverterEfficiency_percent',
    'evChargeEfficiency_percent',
  ])('rejects a non-positive, sub-1%%, above-100%% or non-numeric %s and names the field', (field) => {
    for (const bad of [0, -5, 0.4, 100.5, 250, Number.NaN, Number.POSITIVE_INFINITY, '95', true]) {
      expect(() => validateSettingsPatch({ [field]: bad })).toThrow(`${field} must be a number between 1 and 100`);
    }
    for (const good of [1, 50, 94.5, 100]) {
      expect(() => validateSettingsPatch({ [field]: good })).not.toThrow();
    }
  });

  it('bounds rebalanceHoldHours to 0-12 h on save and clamps a stored value on load', () => {
    expect(REBALANCE_HOLD_HOURS_LIMITS).toEqual({ min: 0, max: 12 });
    for (const bad of [12.01, 24, 30, -0.25]) {
      expect(() => validateSettingsPatch({ rebalanceHoldHours: bad })).toThrow('rebalanceHoldHours must be a number between 0 and 12');
    }
    for (const good of [0, 0.25, 3, 12]) {
      expect(() => validateSettingsPatch({ rebalanceHoldHours: good })).not.toThrow();
    }
    // The shipped default and the production value (3 h) are in range.
    expect(defaultSettings.rebalanceHoldHours).toBeLessThanOrEqual(REBALANCE_HOLD_HOURS_LIMITS.max);
    expect(productionShaped.rebalanceHoldHours).toBe(3);
    expect(normalizeSettings({ ...validSettings(), rebalanceHoldHours: 48 }).rebalanceHoldHours).toBe(12);
    expect(normalizeSettings({ ...validSettings(), rebalanceHoldHours: 3 }).rebalanceHoldHours).toBe(3);
  });

  it('rejects with a 400 status so the route reports a validation error', () => {
    let caught;
    try { validateSettingsPatch({ dischargeEfficiency_percent: 0 }); } catch (err) { caught = err; }
    expect(caught?.statusCode).toBe(400);
  });

  it('keeps a null EV efficiency falling back to its default, but rejects null battery efficiencies', () => {
    expect(() => validateSettingsPatch({ evChargeEfficiency_percent: null })).not.toThrow();
    expect(() => validateSettingsPatch({ dischargeEfficiency_percent: null }))
      .toThrow('dischargeEfficiency_percent must be a number between 1 and 100');
  });

  it.each([
    'blockFeedInOnNegativePrices', 'rebalanceEnabled', 'evEnabled', 'evApplyPriceLimit',
    'evOpportunisticEnabled', 'evOpportunisticType2Enabled', 'evLowPriceChargingEnabled',
    'evLowSocChargingEnabled', 'evContinuous', 'evKeepOn', 'evChargeCurveEnabled',
    'evActuationEnabled', 'evActuationPaused',
  ])('rejects a non-boolean %s instead of coercing it', (field) => {
    for (const bad of ['off', 'false', 'true', 'no', 0, 1, null]) {
      expect(() => validateSettingsPatch({ [field]: bad })).toThrow(`${field} must be a boolean`);
    }
    expect(() => validateSettingsPatch({ [field]: true })).not.toThrow();
    expect(() => validateSettingsPatch({ [field]: false })).not.toThrow();
  });

  it('rejects unknown enum values (including case typos) and accepts every valid one', () => {
    const enums = {
      terminalSocValuation: ['zero', 'min', 'avg', 'max', 'custom'],
      evDepartureDay: ['today', 'tomorrow'],
      evFailSafeMode: ['hold', 'stop'],
      evOverrideMode: ['auto', 'charge', 'stop'],
    };
    for (const [field, allowed] of Object.entries(enums)) {
      for (const ok of allowed) expect(() => validateSettingsPatch({ [field]: ok })).not.toThrow();
      for (const bad of ['bogus', allowed[1].toUpperCase(), '', 42, null]) {
        expect(() => validateSettingsPatch({ [field]: bad })).toThrow(`${field} must be one of: ${allowed.join(', ')}`);
      }
    }
  });

  it('leaves the load path alone: normalizeSettings does not clamp a stored zero efficiency', () => {
    // A value already on disk must keep failing loudly at solve time; a silent
    // clamp to 1 % would make every auto-calc write a nonsense schedule.
    const stored = normalizeSettings({ ...validSettings(), inverterEfficiency_percent: 95, dischargeEfficiency_percent: 0 });
    expect(stored.dischargeEfficiency_percent).toBe(0);
  });
});

describe('exportTariff and haPriceConfig.exportSensor', () => {
  const tariff = (overrides = {}) => ({ ...EXPORT_TARIFF_DEFAULTS, ...overrides });

  describe('normalizeHaPriceConfig — exportSensor', () => {
    it('defaults a missing exportSensor to "" and trims a set one', () => {
      expect(normalizeSettings(validSettings()).haPriceConfig.exportSensor).toBe('');
      const s = validSettings();
      s.haPriceConfig.exportSensor = '  sensor.gespot_hourly_market_average_price_nl ';
      expect(normalizeSettings(s).haPriceConfig.exportSensor).toBe('sensor.gespot_hourly_market_average_price_nl');
    });

    it('treats null as unset and rejects a non-string', () => {
      const s = validSettings();
      s.haPriceConfig.exportSensor = null;
      expect(normalizeSettings(s).haPriceConfig.exportSensor).toBe('');
      s.haPriceConfig.exportSensor = 42;
      expect(() => normalizeSettings(s)).toThrow('haPriceConfig.exportSensor must be a string');
    });
  });

  describe('normalizeSettings — lenient exportTariff', () => {
    let warn;
    beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => { warn.mockRestore(); });

    it('keeps a valid block (trimming effectiveFrom) and leaves an absent block absent', () => {
      const custom = tariff({
        mode: 'marketPrice', effectiveFrom: ' 2026-12-31T23:00:00Z ', fee_cents_per_kWh: 1.25,
        negativePrice: 'passThrough', terminalSocValuation: 'avg', terminalTail_h: 24,
      });
      expect(normalizeSettings({ ...validSettings(), exportTariff: custom }).exportTariff)
        .toEqual({ ...custom, effectiveFrom: '2026-12-31T23:00:00Z' });
      expect(normalizeSettings(validSettings()).exportTariff).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    });

    it('fills missing fields with the defaults without warning', () => {
      expect(normalizeSettings({ ...validSettings(), exportTariff: { mode: 'netMetering' } }).exportTariff)
        .toEqual(tariff({ mode: 'netMetering' }));
      expect(warn).not.toHaveBeenCalled();
    });

    it('replaces each invalid stored field with its default and warns, instead of throwing', () => {
      const result = normalizeSettings({
        ...validSettings(),
        exportTariff: {
          mode: 'sometimes',
          effectiveFrom: '2027-01-01T00:00:00',
          fee_cents_per_kWh: -1,
          negativePrice: 'clamp',
          terminalSocValuation: 'tail',
          terminalTail_h: 25,
        },
      });
      expect(result.exportTariff).toEqual(EXPORT_TARIFF_DEFAULTS);
      expect(warn).toHaveBeenCalledTimes(6);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid exportTariff.effectiveFrom'));
    });

    it('falls back to the whole default block when the stored value is not an object', () => {
      expect(normalizeSettings({ ...validSettings(), exportTariff: 'auto' }).exportTariff).toEqual(EXPORT_TARIFF_DEFAULTS);
      expect(warn).toHaveBeenCalledWith('[settings] exportTariff is not an object; using the defaults');
    });
  });

  describe('mergeSettings — exportTariff', () => {
    it('merges a partial patch field by field, keeping the other fields', () => {
      const base = { ...validSettings(), exportTariff: tariff() };
      const merged = mergeSettings(base, { exportTariff: { fee_cents_per_kWh: 2 } });
      expect(merged.exportTariff).toEqual(tariff({ fee_cents_per_kWh: 2 }));
      expect(normalizeSettings(merged).exportTariff).toEqual(tariff({ fee_cents_per_kWh: 2 }));
    });
  });

  describe('validateSettingsPatch — exportTariff', () => {
    it('accepts the defaults, a partial block and every valid enum value', () => {
      expect(() => validateSettingsPatch({ exportTariff: tariff() })).not.toThrow();
      expect(() => validateSettingsPatch({ exportTariff: { mode: 'netMetering' } })).not.toThrow();
      expect(() => validateSettingsPatch({ exportTariff: {} })).not.toThrow();
      for (const mode of ['auto', 'netMetering', 'marketPrice']) {
        expect(() => validateSettingsPatch({ exportTariff: { mode } })).not.toThrow();
      }
      for (const negativePrice of ['floorZero', 'passThrough']) {
        expect(() => validateSettingsPatch({ exportTariff: { negativePrice } })).not.toThrow();
      }
      for (const terminalSocValuation of ['tailMin', 'zero', 'min', 'avg', 'max', 'custom']) {
        expect(() => validateSettingsPatch({ exportTariff: { terminalSocValuation } })).not.toThrow();
      }
    });

    it('rejects a non-object block', () => {
      for (const bad of [null, 'auto', [], 1]) {
        expect(() => validateSettingsPatch({ exportTariff: bad })).toThrow('exportTariff must be an object');
      }
    });

    it('rejects bad enums', () => {
      expect(() => validateSettingsPatch({ exportTariff: { mode: 'Auto' } }))
        .toThrow('exportTariff.mode must be one of: auto, netMetering, marketPrice');
      expect(() => validateSettingsPatch({ exportTariff: { negativePrice: 'zero' } }))
        .toThrow('exportTariff.negativePrice must be one of: floorZero, passThrough');
      expect(() => validateSettingsPatch({ exportTariff: { terminalSocValuation: 'tailmin' } }))
        .toThrow('exportTariff.terminalSocValuation must be one of: tailMin, zero, min, avg, max, custom');
    });

    it('accepts effectiveFrom with Z or a ±hh:mm offset on a 15-minute UTC boundary', () => {
      for (const ok of [
        '2027-01-01T00:00:00+01:00', '2026-12-31T23:00:00Z', '2026-12-31T23:00Z',
        '2026-12-31T23:00:00.000Z', '2027-01-01T05:45:00+05:45', '2026-12-31T19:00:00-05:00',
      ]) {
        expect(() => validateSettingsPatch({ exportTariff: { effectiveFrom: ok } })).not.toThrow();
      }
    });

    it('rejects effectiveFrom without an offset, unparseable or off the 15-minute grid', () => {
      const cases = [
        ['2027-01-01T00:00:00', 'must be an ISO date-time with an explicit offset'],
        ['2027-01-01', 'must be an ISO date-time with an explicit offset'],
        ['', 'must be an ISO date-time with an explicit offset'],
        ['2027-13-01T00:00:00Z', 'is not a valid date-time'],
        ['2027-02-30T00:00:00Z', 'is not a valid date-time'],
        ['2027-01-01T24:00:00Z', 'is not a valid date-time'],
        ['2027-01-01T00:10:00Z', 'must fall on a 15-minute boundary in UTC'],
        ['2027-01-01T00:00:30+01:00', 'must fall on a 15-minute boundary in UTC'],
        [1798758000000, 'must be a string'],
      ];
      for (const [bad, message] of cases) {
        expect(() => validateSettingsPatch({ exportTariff: { effectiveFrom: bad } }))
          .toThrow(`exportTariff.effectiveFrom ${message}`);
      }
    });

    it('rejects a negative or non-finite fee', () => {
      for (const bad of [-0.01, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
        expect(() => validateSettingsPatch({ exportTariff: { fee_cents_per_kWh: bad } }))
          .toThrow('exportTariff.fee_cents_per_kWh must be a finite number ≥ 0');
      }
      expect(() => validateSettingsPatch({ exportTariff: { fee_cents_per_kWh: 0 } })).not.toThrow();
      expect(() => validateSettingsPatch({ exportTariff: { fee_cents_per_kWh: 1.5 } })).not.toThrow();
    });

    it('bounds terminalTail_h to 1–24', () => {
      expect(EXPORT_TARIFF_TAIL_HOURS_LIMITS).toEqual({ min: 1, max: 24 });
      for (const bad of [0, 0.5, 24.5, -1, Number.NaN, '6']) {
        expect(() => validateSettingsPatch({ exportTariff: { terminalTail_h: bad } }))
          .toThrow('exportTariff.terminalTail_h must be a number between 1 and 24');
      }
      for (const good of [1, 6, 12.5, 24]) {
        expect(() => validateSettingsPatch({ exportTariff: { terminalTail_h: good } })).not.toThrow();
      }
    });
  });
});

describe('extendedHorizon', () => {
  const eh = (overrides = {}) => ({ ...EXTENDED_HORIZON_DEFAULTS, ...overrides });

  it('defaults to off with 3 extra days on the auto-chosen NL feed, mirrored in default-settings.json', () => {
    expect(EXTENDED_HORIZON_DEFAULTS).toEqual({
      mode: 'off',
      extraDays: 3,
      forecastUrl: 'auto',
      region: 'NL',
      importVat_percent: 21,
      riskMargin_cents_per_kWh: 1,
      refreshMinutes: 60,
    });
    expect(defaultSettings.extendedHorizon).toEqual(EXTENDED_HORIZON_DEFAULTS);
    expect(EXTENDED_HORIZON_LIMITS).toEqual({
      extraDays: { min: 1, max: 4 },
      importVat_percent: { min: 0, max: 100 },
      refreshMinutes: { min: 30, max: 600 },
    });
  });

  describe('normalizeSettings — lenient extendedHorizon', () => {
    let warn;
    beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => { warn.mockRestore(); });

    it('keeps a valid block (trimming the URL) and leaves an absent block absent', () => {
      const custom = eh({
        mode: 'on', extraDays: 4, forecastUrl: ' http://192.0.2.10:8000/epex ', region: 'BE',
        importVat_percent: 6, riskMargin_cents_per_kWh: 0, refreshMinutes: 600,
      });
      expect(normalizeSettings({ ...validSettings(), extendedHorizon: custom }).extendedHorizon)
        .toEqual({ ...custom, forecastUrl: 'http://192.0.2.10:8000/epex' });
      expect(normalizeSettings(validSettings()).extendedHorizon).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    });

    it('stores auto lower-case, whatever case and spacing it was written in', () => {
      for (const auto of ['auto', ' AUTO ', 'Auto']) {
        expect(normalizeSettings({ ...validSettings(), extendedHorizon: eh({ forecastUrl: auto }) }).extendedHorizon.forecastUrl).toBe('auto');
      }
      // A stored public URL (an install that saved settings on 0.7.72) is kept as it is.
      expect(normalizeSettings({ ...validSettings(), extendedHorizon: eh({ forecastUrl: 'https://epexpredictor.batzill.com' }) })
        .extendedHorizon.forecastUrl).toBe('https://epexpredictor.batzill.com');
      expect(warn).not.toHaveBeenCalled();
    });

    it('stores auto lower-case, whatever case and spacing it was written in', () => {
      for (const auto of ['auto', ' AUTO ', 'Auto']) {
        expect(normalizeSettings({ ...validSettings(), extendedHorizon: eh({ forecastUrl: auto }) }).extendedHorizon.forecastUrl).toBe('auto');
      }
      // A stored public URL (an install that saved settings on 0.7.72) is kept as it is.
      expect(normalizeSettings({ ...validSettings(), extendedHorizon: eh({ forecastUrl: 'https://epexpredictor.batzill.com' }) })
        .extendedHorizon.forecastUrl).toBe('https://epexpredictor.batzill.com');
      expect(warn).not.toHaveBeenCalled();
    });

    it('fills missing fields with the defaults without warning', () => {
      expect(normalizeSettings({ ...validSettings(), extendedHorizon: { mode: 'collect' } }).extendedHorizon)
        .toEqual(eh({ mode: 'collect' }));
      expect(warn).not.toHaveBeenCalled();
    });

    it('replaces each invalid stored field with its default and warns, instead of throwing', () => {
      const result = normalizeSettings({
        ...validSettings(),
        extendedHorizon: {
          mode: 'yes',
          extraDays: 2.5,
          forecastUrl: ['https://u', 'p@host'].join(':'),
          region: 'nl',
          importVat_percent: 101,
          riskMargin_cents_per_kWh: -1,
          refreshMinutes: 29,
        },
      });
      expect(result.extendedHorizon).toEqual(EXTENDED_HORIZON_DEFAULTS);
      expect(warn).toHaveBeenCalledTimes(7);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid extendedHorizon.forecastUrl'));
    });

    it('replaces a stored refreshMinutes over the 600 limit (e.g. 720) with the default', () => {
      const result = normalizeSettings({ ...validSettings(), extendedHorizon: eh({ refreshMinutes: 720 }) });
      expect(result.extendedHorizon.refreshMinutes).toBe(EXTENDED_HORIZON_DEFAULTS.refreshMinutes);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid extendedHorizon.refreshMinutes'));
    });

    it('falls back to the whole default block when the stored value is not an object', () => {
      expect(normalizeSettings({ ...validSettings(), extendedHorizon: 'on' }).extendedHorizon).toEqual(EXTENDED_HORIZON_DEFAULTS);
      expect(warn).toHaveBeenCalledWith('[settings] extendedHorizon is not an object; using the defaults');
    });
  });

  describe('mergeSettings — extendedHorizon', () => {
    it('merges a partial patch field by field, keeping the other fields', () => {
      const base = { ...validSettings(), extendedHorizon: eh() };
      const merged = mergeSettings(base, { extendedHorizon: { mode: 'collect' } });
      expect(merged.extendedHorizon).toEqual(eh({ mode: 'collect' }));
      expect(normalizeSettings(merged).extendedHorizon).toEqual(eh({ mode: 'collect' }));
      expect(mergeSettings(base, {}).extendedHorizon).toBe(base.extendedHorizon);
    });
  });

  describe('validateSettingsPatch — extendedHorizon', () => {
    const check = (value) => () => validateSettingsPatch({ extendedHorizon: value });

    it('accepts the defaults, a partial block and every mode and region', () => {
      expect(check(eh())).not.toThrow();
      expect(check({})).not.toThrow();
      for (const mode of ['off', 'collect', 'on']) expect(check({ mode })).not.toThrow();
      for (const region of ['DE', 'AT', 'BE', 'FR', 'NL', 'SE1', 'SE2', 'SE3', 'SE4', 'DK1', 'DK2', 'ES', 'PT']) {
        expect(check({ region })).not.toThrow();
      }
    });

    it('rejects a non-object block', () => {
      for (const bad of [null, 'on', [], 1]) {
        expect(check(bad)).toThrow('extendedHorizon must be an object');
      }
    });

    it('rejects a bad mode or region', () => {
      expect(check({ mode: 'On' })).toThrow('extendedHorizon.mode must be one of: off, collect, on');
      expect(check({ region: 'nl' })).toThrow('extendedHorizon.region must be one of: DE, AT, BE, FR, NL');
    });

    it('bounds extraDays to whole numbers 1–4', () => {
      for (const good of [1, 2, 3, 4]) expect(check({ extraDays: good })).not.toThrow();
      for (const bad of [0, 5, 2.5, '3', Number.NaN, null]) {
        expect(check({ extraDays: bad })).toThrow('extendedHorizon.extraDays must be a whole number between 1 and 4');
      }
    });

    it('requires auto or an http(s) forecastUrl without credentials', () => {
      expect(check({ forecastUrl: 'http://192.0.2.10:8000' })).not.toThrow();
      for (const auto of ['auto', ' AUTO ', 'Auto']) expect(check({ forecastUrl: auto })).not.toThrow();
      expect(check({ forecastUrl: 'automatic' })).toThrow('extendedHorizon.forecastUrl must be "auto" or a valid http(s) URL');
      expect(check({ forecastUrl: 'ftp://host' })).toThrow('extendedHorizon.forecastUrl must use http or https');
      expect(check({ forecastUrl: ['https://user', 'secret@host'].join(':') })).toThrow('extendedHorizon.forecastUrl must not contain credentials');
      expect(check({ forecastUrl: 'host' })).toThrow('extendedHorizon.forecastUrl must be "auto" or a valid http(s) URL');
      expect(check({ forecastUrl: '' })).toThrow('extendedHorizon.forecastUrl must be a non-empty string');
    });

    it('bounds importVat_percent to 0–100', () => {
      for (const good of [0, 21, 100]) expect(check({ importVat_percent: good })).not.toThrow();
      for (const bad of [-1, 100.5, '21', Number.POSITIVE_INFINITY]) {
        expect(check({ importVat_percent: bad })).toThrow('extendedHorizon.importVat_percent must be a number between 0 and 100');
      }
    });

    it('requires a finite riskMargin ≥ 0', () => {
      for (const good of [0, 1, 2.5]) expect(check({ riskMargin_cents_per_kWh: good })).not.toThrow();
      for (const bad of [-0.1, Number.NaN, '1']) {
        expect(check({ riskMargin_cents_per_kWh: bad })).toThrow('extendedHorizon.riskMargin_cents_per_kWh must be a finite number ≥ 0');
      }
    });

    it('requires refreshMinutes between 30 and 600 (a refresh is due before the 12 h staleness)', () => {
      for (const good of [30, 60, 600]) expect(check({ refreshMinutes: good })).not.toThrow();
      for (const bad of [29, 601, 720, 0, '60']) {
        expect(check({ refreshMinutes: bad })).toThrow('extendedHorizon.refreshMinutes must be a number between 30 and 600');
      }
    });
  });
});

describe('planAlarmNotifyService', () => {
  const save = (value) => {
    validateSettingsPatch({ planAlarmNotifyService: value });
    return normalizeSettings({ ...validSettings(), planAlarmNotifyService: value }).planAlarmNotifyService;
  };

  it.each([
    ['', ''], ['   ', ''],
    ['notify.mobile_app_phone', 'notify.mobile_app_phone'],
    ['  notify.notify ', 'notify.notify'],
    ['mobile_app_phone_2', 'notify.mobile_app_phone_2'],
  ])('stores %j as %j', (typed, stored) => {
    expect(save(typed)).toBe(stored);
  });

  it.each([
    'notify.', 'notify.Mobile_App', 'notify.my phone', 'notify.a.b', 'light.turn_on', 'notify/../../config', 'notify.send_message',
    'https://ntfy.example/topic', 42, null, ['notify.x'],
  ])('refuses %j on save, naming the field, but only empties it on load', (bad) => {
    expect(() => save(bad)).toThrow(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/^planAlarmNotifyService must be empty or a notify service/) }));
    expect(normalizeSettings({ ...validSettings(), planAlarmNotifyService: bad }).planAlarmNotifyService).toBe('');
  });
});
