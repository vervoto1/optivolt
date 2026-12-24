import { SOLUTION_COLORS } from "./charts.js";
import { parseQuickSettingSelection, writeQuickSettingSelection } from "./optimizer-quick-settings.js";
import { fmtZonedDDMM, fmtZonedHHMM, withDisplayTimeZone } from "./time-zone.js";
import { EXPORT_TARIFF_DEFAULT_EFFECTIVE_FROM, updateExportTariffUI } from "./export-tariff.js";
import { EXTENDED_HORIZON_DEFAULTS, updateExtendedHorizonUI } from "./extended-horizon.js";
import { createShownValues, fillControls, isTypingIn } from "./form-save.js";

// ---------- UI <-> settings snapshot ----------
/* v8 ignore start — all optional-chaining (?.) branches are untestable when els is always a complete DOM element map */
/**
 * Every persisted setting the form owns: top-level settings key -> a reader
 * that builds its value from the form controls (undefined = leave it out), or,
 * for a setting that is saved as one block, a reader for each of its fields.
 * The els entries each reader touches are also what ties a control to its
 * key and field (see fieldControls), so a field added here is tracked as an
 * edit and saved without any further wiring.
 */
const SETTINGS_FIELDS = {
  // scalars (SYSTEM)
  stepSize_m: (els) => num(els.step?.value),
  batteryCapacity_Wh: (els) => num(els.cap?.value),
  minSoc_percent: (els) => num(els.minsoc?.value),
  maxSoc_percent: (els) => num(els.maxsoc?.value),
  maxChargePower_W: (els) => num(els.pchg?.value),
  maxDischargePower_W: (els) => num(els.pdis?.value),
  maxGridImport_W: (els) => num(els.gimp?.value),
  maxGridExport_W: (els) => num(els.gexp?.value),
  chargeEfficiency_percent: (els) => num(els.etaC?.value),
  dischargeEfficiency_percent: (els) => num(els.etaD?.value),
  inverterEfficiency_percent: (els) => num(els.etaInv?.value),
  batteryCost_cent_per_kWh: (els) => num(els.bwear?.value),
  idleDrain_W: (els) => num(els.idleDrain?.value),
  blockFeedInOnNegativePrices: (els) => !!els.blockFeedInOnNegativePrices?.checked,

  // ALGORITHM
  terminalSocValuation: (els) => els.terminal?.value || "zero",
  terminalSocCustomPrice_cents_per_kWh: (els) => num(els.terminalCustom?.value),
  optimizerQuickSettings: (els) => parseQuickSettingSelection(els.optimizerQuickSettingsSelection?.value),

  // DATA. evLoad has no UI source — the legacy "Home Assistant" reader was
  // removed and manual injection (POST /data) is the only path, so it is not
  // part of the client snapshot; the server keeps its persisted default.
  dataSources: {
    prices: (els) => els.sourcePrices?.value || "vrm",
    load: (els) => els.sourceLoad?.value || "vrm",
    pv: (els) => els.sourcePv?.value || "vrm",
    soc: (els) => els.sourceSoc?.value || "mqtt",
  },

  // ALGORITHM
  rebalanceEnabled: (els) => !!els.rebalanceEnabled?.checked,
  rebalanceHoldHours: (els) => num(els.rebalanceHoldHours?.value),

  // HOME ASSISTANT
  haUrl: (els) => els.haUrl?.value ?? '',

  // CV PHASE TUNING
  cvPhase: {
    enabled: (els) => els.cvEnabled?.checked ?? false,
    thresholds: (els) => [
      { soc_percent: +els.cvThreshold1Soc?.value, maxChargePower_W: +els.cvThreshold1Power?.value },
      { soc_percent: +els.cvThreshold2Soc?.value, maxChargePower_W: +els.cvThreshold2Power?.value },
    ].filter(t => t.soc_percent > 0 && t.maxChargePower_W > 0),
  },

  // BATTERY CHARGE-CURRENT CONTROLLER — always send complete object (shallow merge safe)
  batteryChargeControl: {
    enabled: (els) => els.bccEnabled?.checked ?? false,
    dryRun: (els) => els.bccDryRun?.checked ?? true,
    controlIntervalSeconds: (els) => Math.max(5, num(els.bccInterval?.value) ?? 30),
    emergencyVoltage: (els) => num(els.bccEmergency?.value) ?? 3.65,
    reduceVoltage: (els) => num(els.bccReduce?.value) ?? 3.5,
    restoreVoltage: (els) => num(els.bccRestore?.value) ?? 3.4,
    stabilizationSeconds: (els) => Math.max(0, num(els.bccStabilization?.value) ?? 30),
    currentLevels: (els) => parseLevels(els.bccLevels?.value),
  },

  // BATTERY CELL-BALANCING TUNER — always send complete object (shallow merge safe)
  batteryBalanceControl: {
    enabled: (els) => els.bbcEnabled?.checked ?? false,
    dryRun: (els) => els.bbcDryRun?.checked ?? true,
    controlIntervalSeconds: (els) => Math.max(5, num(els.bbcInterval?.value) ?? 300),
    highCurrentThreshold_A: (els) => Math.max(0, num(els.bbcHighCurrent?.value) ?? 50),
    tightTrigger: (els) => num(els.bbcTightTrigger?.value) ?? 0.005,
    looseTrigger: (els) => num(els.bbcLooseTrigger?.value) ?? 0.02,
    step: (els) => num(els.bbcStep?.value) ?? 0.05,
    topCap: (els) => num(els.bbcTopCap?.value) ?? 3.55,
    criticalHighVoltage: (els) => num(els.bbcCriticalHigh?.value) ?? 3.549,
    topStart: (els) => num(els.bbcTopStart?.value) ?? 3.45,
    bottomTop: (els) => num(els.bbcBottomTop?.value) ?? 3.4,
    bottomFloor: (els) => num(els.bbcBottomFloor?.value) ?? 2.9,
    maxWarnVoltage: (els) => num(els.bbcMaxWarn?.value) ?? 3.6,
  },

  // Auto-Calculate — always send complete object (shallow merge safe)
  autoCalculate: {
    enabled: (els) => els.autoCalcEnabled?.checked ?? false,
    intervalMinutes: (els) => Math.max(1, Number(els.autoCalcInterval?.value) || 15),
    updateData: (els) => els.autoCalcUpdateData?.checked ?? true,
    writeToVictron: (els) => els.autoCalcWriteVictron?.checked ?? true,
  },

  planAlarmNotifyService: (els) => (els.planAlarmNotifyService?.value ?? '').trim(),

  // DESS Price Refresh — always send complete object (shallow merge safe)
  dessPriceRefresh: {
    enabled: (els) => els.dessRefreshEnabled?.checked ?? false,
    time: (els) => els.dessRefreshTime?.value ?? '23:00',
    durationMinutes: (els) => Math.max(5, Number(els.dessRefreshDuration?.value) || 15),
  },

  // Shore Current Optimizer — always send complete object (shallow merge safe)
  shoreOptimizer: {
    enabled: (els) => els.shoreOptEnabled?.checked ?? false,
    dryRun: (els) => els.shoreOptDryRun?.checked ?? true,
    tickMs: (els) => Math.max(1000, num(els.shoreOptTickMs?.value) ?? 3000),
    stepA: (els) => num(els.shoreOptStepA?.value) ?? 0.5,
    minShoreA: (els) => num(els.shoreOptMinShoreA?.value) ?? 0,
    maxShoreA: (els) => num(els.shoreOptMaxShoreA?.value) ?? 25,
    minChargingPowerW: (els) => Math.max(0, num(els.shoreOptMinChargingPowerW?.value) ?? 200),
    gateOnDessSchedule: (els) => els.shoreOptGateOnDess?.checked ?? true,
    portalId: (els) => els.shoreOptPortalId?.value ?? 'c0619ab6bd28',
    multiInstance: (els) => num(els.shoreOptMultiInstance?.value) ?? 6,
    acInputIndex: (els) => num(els.shoreOptAcInputIndex?.value) ?? 1,
    mpptInstance: (els) => num(els.shoreOptMpptInstance?.value) ?? 0,
    batteryInstance: (els) => num(els.shoreOptBatteryInstance?.value) ?? 512,
  },

  // PV Curtailment — always send complete object (shallow merge safe)
  pvCurtailment: {
    enabled: (els) => els.pvCurtailEnabled?.checked ?? false,
    dryRun: (els) => els.pvCurtailDryRun?.checked ?? true,
    tickMs: (els) => Math.max(1000, num(els.pvCurtailTickMs?.value) ?? 30000),
    minPvPowerW: (els) => Math.max(0, num(els.pvCurtailMinPvPowerW?.value) ?? 100),
    minGridHeadroomW: (els) => Math.max(0, num(els.pvCurtailMinGridHeadroomW?.value) ?? 100),
    negativePriceThreshold_cents_per_kWh: (els) => num(els.pvCurtailPriceThreshold?.value) ?? 0,
    portalId: (els) => els.pvCurtailPortalId?.value ?? 'c0619ab6bd28',
    acsystemInstance: (els) => num(els.pvCurtailAcsystemInstance?.value) ?? 0,
    enphaseSwitchEntity: (els) => els.pvCurtailEnphaseSwitch?.value ?? '',
  },

  // HA Price Config — always send complete object (shallow merge safe)
  haPriceConfig: {
    sensor: (els) => els.haPriceSensor?.value ?? '',
    todayAttribute: (els) => els.haPriceTodayAttr?.value ?? 'today_hourly_prices',
    tomorrowAttribute: (els) => els.haPriceTomorrowAttr?.value ?? 'tomorrow_hourly_prices',
    timeKey: (els) => els.haPriceTimeKey?.value ?? 'time',
    valueKey: (els) => els.haPriceValueKey?.value ?? 'value',
    valueMultiplier: (els) => Number(els.haPriceMultiplier?.value) || 100,
    importEqualsExport: (els) => els.haPriceImportEqualsExport?.checked ?? true,
    priceInterval: (els) => Number(els.haPriceInterval?.value) || 60,
    exportSensor: (els) => els.haPriceExportSensor?.value ?? '',
  },

  // Export tariff — always send complete object (shallow merge safe)
  exportTariff: {
    mode: (els) => els.exportTariffMode?.value || 'auto',
    effectiveFrom: (els) => (els.exportTariffEffectiveFrom?.value ?? EXPORT_TARIFF_DEFAULT_EFFECTIVE_FROM).trim(),
    fee_cents_per_kWh: (els) => num(els.exportTariffFee?.value) ?? 0,
    negativePrice: (els) => els.exportTariffNegativePrice?.value || 'floorZero',
    terminalSocValuation: (els) => els.exportTariffTerminal?.value || 'tailMin',
    terminalTail_h: (els) => num(els.exportTariffTail?.value) ?? 6,
  },

  // Multi-day horizon — always send complete object (shallow merge safe)
  extendedHorizon: {
    mode: (els) => els.extendedHorizonMode?.value || EXTENDED_HORIZON_DEFAULTS.mode,
    extraDays: (els) => num(els.extendedHorizonExtraDays?.value) ?? EXTENDED_HORIZON_DEFAULTS.extraDays,
    forecastUrl: (els) => (els.extendedHorizonForecastUrl?.value ?? EXTENDED_HORIZON_DEFAULTS.forecastUrl).trim(),
    region: (els) => els.extendedHorizonRegion?.value || EXTENDED_HORIZON_DEFAULTS.region,
    importVat_percent: (els) => num(els.extendedHorizonVat?.value) ?? EXTENDED_HORIZON_DEFAULTS.importVat_percent,
    riskMargin_cents_per_kWh: (els) => num(els.extendedHorizonRiskMargin?.value) ?? EXTENDED_HORIZON_DEFAULTS.riskMargin_cents_per_kWh,
    refreshMinutes: (els) => num(els.extendedHorizonRefresh?.value) ?? EXTENDED_HORIZON_DEFAULTS.refreshMinutes,
  },

  // EV CHARGING
  evEnabled: (els) => !!els.evEnabled?.checked,
  evMinChargeCurrent_A: (els) => num(els.evMinChargeCurrent?.value),
  evMaxChargeCurrent_A: (els) => num(els.evMaxChargeCurrent?.value),
  evChargePhases: (els) => num(els.evChargePhases?.value),
  evBatteryCapacity_kWh: (els) => num(els.evBatteryCapacity?.value),
  evChargeEfficiency_percent: (els) => num(els.evChargeEfficiency?.value),
  evDepartureTime: (els) => els.evDepartureTime?.value ?? '',
  evDepartureDay: (els) => els.evDepartureDay?.value ?? 'tomorrow',
  evTargetSoc_percent: (els) => num(els.evTargetSoc?.value),
  evSocSensor: (els) => els.evSocSensor?.value ?? '',
  evPlugSensor: (els) => els.evPlugSensor?.value ?? '',
  evTargetSocEntity: (els) => els.evTargetSocEntity?.value ?? '',

  // EV native-charging feature parity
  evStartTime: (els) => els.evStartTime?.value ?? '',
  evMinSoc_percent: (els) => num(els.evMinSoc?.value),
  // Left out while nothing is stored: Number('') is 0, which would mean "always wait".
  evDeferMinSoc_percent: (els) => ((els.evDeferMinSoc?.value ?? '').trim() === '' ? undefined : num(els.evDeferMinSoc.value)),
  evApplyPriceLimit: (els) => !!els.evApplyPriceLimit?.checked,
  evMaxPrice_cents_per_kWh: (els) => num(els.evMaxPrice?.value),
  evOpportunisticEnabled: (els) => !!els.evOpportunisticEnabled?.checked,
  evOpportunisticLevel_percent: (els) => num(els.evOpportunisticLevel?.value),
  evOpportunisticType2Enabled: (els) => !!els.evOpportunisticType2Enabled?.checked,
  evOpportunisticType2Level_percent: (els) => num(els.evOpportunisticType2Level?.value),
  evLowPriceChargingEnabled: (els) => !!els.evLowPriceEnabled?.checked,
  evLowPriceChargingLevel_cents_per_kWh: (els) => num(els.evLowPriceLevel?.value),
  evLowSocChargingEnabled: (els) => !!els.evLowSocEnabled?.checked,
  evLowSocChargingLevel_percent: (els) => num(els.evLowSocLevel?.value),
  evKeepOn: (els) => !!els.evKeepOn?.checked,
  evContinuous: (els) => !!els.evContinuous?.checked,
  evChargeCurveEnabled: (els) => !!els.evChargeCurveEnabled?.checked,
  evActuationEnabled: (els) => !!els.evActuationEnabled?.checked,
  evActuationPaused: (els) => !!els.evActuationPaused?.checked,
  evChargerSwitchEntity: (els) => els.evChargerSwitchEntity?.value ?? '',
  evChargerCurrentEntity: (els) => els.evChargerCurrentEntity?.value ?? '',
  evControlIntervalSeconds: (els) => num(els.evControlInterval?.value),
  evFailSafeMode: (els) => els.evFailSafeMode?.value || 'hold',

  // UI-only
  tableShowKwh: (els) => !!els.tableKwh?.checked,
  // Note: updateDataBeforeRun / pushToVictron are not part of the persisted settings
  // Write-only: sent only when the user typed one (the server never returns it).
  haToken: (els) => (els.haToken?.value ?? '') || undefined,
};

/** The form as it is now. A number field without a value counts as what is stored (see form-save.js). */
export function snapshotUI(els) {
  const nextConfig = {};
  const shown = shownValues(els);
  const valueOf = (field, read) => (shown.hasNoValue(field) ? shown.storedValue(field) : read(els));
  for (const [key, spec] of Object.entries(SETTINGS_FIELDS)) {
    const value = typeof spec === "function"
      ? valueOf(key, spec)
      : Object.fromEntries(Object.entries(spec).map(([name, read]) => [name, valueOf(`${key}.${name}`, read)]));
    if (value !== undefined) nextConfig[key] = value;
  }
  return nextConfig;
}

/** The fields of a settings key: "key.name" for each one of a block, else the key itself. */
export function settingsFields(key) {
  const spec = SETTINGS_FIELDS[key];
  return typeof spec === "object" ? Object.keys(spec).map((name) => `${key}.${name}`) : [key];
}

// What each form showed when it was last filled or saved; a save sends what differs from it.
const shownByForm = new WeakMap();
export function shownValues(els) {
  if (!shownByForm.has(els)) shownByForm.set(els, createShownValues((field) => numberControls(els, field)));
  return shownByForm.get(els);
}

// The controls of `field`, for the rule about numbers without a value. Of the CV thresholds only one
// that is being typed: empty means there that there is no such threshold, and half of one waits for its
// other number.
function numberControls(els, field) {
  const controls = [...(fieldControls(els).get(field) ?? [])].map((name) => els[name]);
  return field === "cvPhase.thresholds" ? controls.filter(isTypingIn) : controls;
}

// For each field, the names of the els entries its reader touches.
// Found by running each reader once against a proxy that records property
// reads; every reader reads all of its controls on every call (optional
// chaining still reads `els.x`), so one run is complete.
const fieldControlsCache = new WeakMap();
function fieldControls(els) {
  let controls = fieldControlsCache.get(els);
  if (controls) return controls;
  controls = new Map();
  for (const [key, spec] of Object.entries(SETTINGS_FIELDS)) {
    for (const field of settingsFields(key)) {
      const read = typeof spec === "function" ? spec : spec[field.slice(key.length + 1)];
      const names = new Set();
      const tracker = new Proxy(els, {
        get(target, prop, receiver) {
          if (typeof prop === "string") names.add(prop);
          return Reflect.get(target, prop, receiver);
        },
      });
      read(tracker);
      controls.set(field, names);
    }
  }
  fieldControlsCache.set(els, controls);
  return controls;
}

/** The fields whose value is read from `element` (empty for any other element). */
export function settingsFieldsForElement(els, element) {
  if (!element) return [];
  return [...fieldControls(els)]
    .filter(([, names]) => [...names].some((name) => els[name] === element))
    .map(([field]) => field);
}

/** The settings keys whose value is read from `element` (empty for any other element). */
export function settingsKeysForElement(els, element) {
  return [...new Set(settingsFieldsForElement(els, element).map((field) => field.split(".")[0]))];
}

/** Whether one of the two numbers of a CV threshold is typed in and the other is still empty. */
export function isCvThresholdHalfTyped(els) {
  return [[els.cvThreshold1Soc, els.cvThreshold1Power], [els.cvThreshold2Soc, els.cvThreshold2Power]]
    .some(([soc, power]) => (soc.value === "") !== (power.value === ""));
}

/**
 * Write only the controls of `keys` (settings keys, or single fields of a
 * block) from `settings` (a full settings object, e.g. the POST /settings
 * response). fillForm runs on a map holding just those controls, so nothing
 * else on the page is touched.
 */
export function hydrateSettingsKeys(els, settings, keys) {
  const controls = fieldControls(els);
  const fields = keys.flatMap(settingsFields);
  const subset = {};
  for (const field of fields) {
    for (const name of controls.get(field) ?? []) {
      if (els[name]) subset[name] = els[name];
    }
  }
  if (Object.keys(subset).length === 0) return;
  fillControls(Object.values(subset), () => fillForm(subset, settings));
  shownValues(els).remember(snapshotUI(els), fields, settings);
  // fillForm derives these from the subset, which may lack the controls
  // they read or write; recompute them against the whole form.
  updateTerminalCustomUI(els);
  updateEvChargingSpeedHint(els, settings);
  updateExportTariffUI(els);
  updateExtendedHorizonUI(els);
}

export function hydrateUI(els, obj = {}) {
  fillControls(Object.values(els), () => fillForm(els, obj));
  shownValues(els).hear(obj, Object.keys(SETTINGS_FIELDS).flatMap(settingsFields));
  shownValues(els).remember(snapshotUI(els), undefined, obj);
}

function fillForm(els, obj) {
  // SYSTEM
  setIfDef(els.step, obj.stepSize_m);
  setIfDef(els.cap, obj.batteryCapacity_Wh);
  setIfDef(els.minsoc, obj.minSoc_percent);
  setIfDef(els.maxsoc, obj.maxSoc_percent);
  setIfDef(els.pchg, obj.maxChargePower_W);
  setIfDef(els.pdis, obj.maxDischargePower_W);
  setIfDef(els.gimp, obj.maxGridImport_W);
  setIfDef(els.gexp, obj.maxGridExport_W);
  setIfDef(els.etaC, obj.chargeEfficiency_percent);
  setIfDef(els.etaD, obj.dischargeEfficiency_percent);
  setIfDef(els.etaInv, obj.inverterEfficiency_percent);
  setIfDef(els.bwear, obj.batteryCost_cent_per_kWh);
  setIfDef(els.idleDrain, obj.idleDrain_W);
  if (els.blockFeedInOnNegativePrices && obj.blockFeedInOnNegativePrices != null) {
    els.blockFeedInOnNegativePrices.checked = !!obj.blockFeedInOnNegativePrices;
  }

  // DATA (display-only metadata)
  updatePlanMeta(els, obj.initialSoc_percent, obj.tsStart);

  // ALGORITHM
  if (els.terminal && obj.terminalSocValuation != null) {
    els.terminal.value = String(obj.terminalSocValuation);
  }
  setIfDef(els.terminalCustom, obj.terminalSocCustomPrice_cents_per_kWh);
  if (obj.optimizerQuickSettings !== undefined) {
    writeQuickSettingSelection(els.optimizerQuickSettingsSelection, obj.optimizerQuickSettings);
  }

  // DATA
  if (els.sourcePrices && obj.dataSources?.prices) els.sourcePrices.value = obj.dataSources.prices;
  if (els.sourceLoad && obj.dataSources?.load) els.sourceLoad.value = obj.dataSources.load;
  if (els.sourcePv && obj.dataSources?.pv) els.sourcePv.value = obj.dataSources.pv;
  if (els.sourceSoc && obj.dataSources?.soc) els.sourceSoc.value = obj.dataSources.soc;

  // Algorithm
  if (els.rebalanceEnabled && obj.rebalanceEnabled != null) {
    els.rebalanceEnabled.checked = !!obj.rebalanceEnabled;
  }
  setIfDef(els.rebalanceHoldHours, obj.rebalanceHoldHours);

  // HOME ASSISTANT
  setIfDef(els.haUrl, obj.haUrl);
  if (els.haToken && typeof obj.haToken === 'string' && obj.haToken.length > 0) {
    els.haToken.value = obj.haToken;
  }
  if (els.haSettingsGroup) {
    els.haSettingsGroup.hidden = !!obj.isAddon;
  }

  // Flat EV fields (upstream LP-based)
  if (els.evEnabled && obj.evEnabled != null) {
    els.evEnabled.checked = !!obj.evEnabled;
  }
  setIfDef(els.evMinChargeCurrent, obj.evMinChargeCurrent_A);
  setIfDef(els.evMaxChargeCurrent, obj.evMaxChargeCurrent_A);
  setIfDef(els.evChargePhases, obj.evChargePhases);
  setIfDef(els.evBatteryCapacity, obj.evBatteryCapacity_kWh);
  setIfDef(els.evChargeEfficiency, obj.evChargeEfficiency_percent);
  setIfDef(els.evDepartureTime, obj.evDepartureTime);
  setIfDef(els.evDepartureDay, obj.evDepartureDay);
  setIfDef(els.evTargetSoc, obj.evTargetSoc_percent);
  setIfDef(els.evSocSensor, obj.evSocSensor);
  setIfDef(els.evPlugSensor, obj.evPlugSensor);
  setIfDef(els.evTargetSocEntity, obj.evTargetSocEntity);

  // EV native-charging feature parity
  setIfDef(els.evStartTime, obj.evStartTime);
  setIfDef(els.evMinSoc, obj.evMinSoc_percent);
  setIfDef(els.evDeferMinSoc, obj.evDeferMinSoc_percent);
  if (els.evApplyPriceLimit) els.evApplyPriceLimit.checked = !!obj.evApplyPriceLimit;
  setIfDef(els.evMaxPrice, obj.evMaxPrice_cents_per_kWh);
  if (els.evOpportunisticEnabled) els.evOpportunisticEnabled.checked = !!obj.evOpportunisticEnabled;
  setIfDef(els.evOpportunisticLevel, obj.evOpportunisticLevel_percent);
  if (els.evOpportunisticType2Enabled) els.evOpportunisticType2Enabled.checked = !!obj.evOpportunisticType2Enabled;
  setIfDef(els.evOpportunisticType2Level, obj.evOpportunisticType2Level_percent);
  if (els.evLowPriceEnabled) els.evLowPriceEnabled.checked = !!obj.evLowPriceChargingEnabled;
  setIfDef(els.evLowPriceLevel, obj.evLowPriceChargingLevel_cents_per_kWh);
  if (els.evLowSocEnabled) els.evLowSocEnabled.checked = !!obj.evLowSocChargingEnabled;
  setIfDef(els.evLowSocLevel, obj.evLowSocChargingLevel_percent);
  if (els.evKeepOn) els.evKeepOn.checked = !!obj.evKeepOn;
  if (els.evContinuous) els.evContinuous.checked = !!obj.evContinuous;
  if (els.evChargeCurveEnabled) els.evChargeCurveEnabled.checked = !!obj.evChargeCurveEnabled;
  if (els.evActuationEnabled) els.evActuationEnabled.checked = !!obj.evActuationEnabled;
  if (els.evActuationPaused) els.evActuationPaused.checked = !!obj.evActuationPaused;
  setIfDef(els.evChargerSwitchEntity, obj.evChargerSwitchEntity);
  setIfDef(els.evChargerCurrentEntity, obj.evChargerCurrentEntity);
  setIfDef(els.evControlInterval, obj.evControlIntervalSeconds);
  if (els.evFailSafeMode && obj.evFailSafeMode != null) els.evFailSafeMode.value = String(obj.evFailSafeMode);
  updateEvChargingSpeedHint(els, obj);

  // CV PHASE TUNING
  if (els.cvEnabled) els.cvEnabled.checked = obj.cvPhase?.enabled ?? false;
  const cvT1 = obj.cvPhase?.thresholds?.[0];
  const cvT2 = obj.cvPhase?.thresholds?.[1];
  // Empty when not stored: any number here would look like a stored one.
  if (els.cvThreshold1Soc) els.cvThreshold1Soc.value = cvT1?.soc_percent ?? "";
  if (els.cvThreshold1Power) els.cvThreshold1Power.value = cvT1?.maxChargePower_W ?? "";
  if (els.cvThreshold2Soc) els.cvThreshold2Soc.value = cvT2?.soc_percent ?? "";
  if (els.cvThreshold2Power) els.cvThreshold2Power.value = cvT2?.maxChargePower_W ?? "";

  // BATTERY CHARGE-CURRENT CONTROLLER
  const bcc = obj.batteryChargeControl ?? {};
  if (els.bccEnabled) els.bccEnabled.checked = bcc.enabled ?? false;
  if (els.bccDryRun) els.bccDryRun.checked = bcc.dryRun ?? true;
  if (els.bccInterval) els.bccInterval.value = bcc.controlIntervalSeconds ?? 30;
  if (els.bccEmergency) els.bccEmergency.value = bcc.emergencyVoltage ?? 3.65;
  if (els.bccReduce) els.bccReduce.value = bcc.reduceVoltage ?? 3.5;
  if (els.bccRestore) els.bccRestore.value = bcc.restoreVoltage ?? 3.4;
  if (els.bccStabilization) els.bccStabilization.value = bcc.stabilizationSeconds ?? 30;
  if (els.bccLevels) els.bccLevels.value = formatLevels(bcc.currentLevels ?? [400, 180, 50, 0]);

  // BATTERY CELL-BALANCING TUNER
  const bbc = obj.batteryBalanceControl ?? {};
  if (els.bbcEnabled) els.bbcEnabled.checked = bbc.enabled ?? false;
  if (els.bbcDryRun) els.bbcDryRun.checked = bbc.dryRun ?? true;
  if (els.bbcInterval) els.bbcInterval.value = bbc.controlIntervalSeconds ?? 300;
  if (els.bbcHighCurrent) els.bbcHighCurrent.value = bbc.highCurrentThreshold_A ?? 50;
  if (els.bbcTightTrigger) els.bbcTightTrigger.value = bbc.tightTrigger ?? 0.005;
  if (els.bbcLooseTrigger) els.bbcLooseTrigger.value = bbc.looseTrigger ?? 0.02;
  if (els.bbcStep) els.bbcStep.value = bbc.step ?? 0.05;
  if (els.bbcTopCap) els.bbcTopCap.value = bbc.topCap ?? 3.55;
  if (els.bbcCriticalHigh) els.bbcCriticalHigh.value = bbc.criticalHighVoltage ?? 3.549;
  if (els.bbcTopStart) els.bbcTopStart.value = bbc.topStart ?? 3.45;
  if (els.bbcBottomTop) els.bbcBottomTop.value = bbc.bottomTop ?? 3.4;
  if (els.bbcBottomFloor) els.bbcBottomFloor.value = bbc.bottomFloor ?? 2.9;
  if (els.bbcMaxWarn) els.bbcMaxWarn.value = bbc.maxWarnVoltage ?? 3.6;

  // Auto-Calculate
  if (els.autoCalcEnabled) els.autoCalcEnabled.checked = obj.autoCalculate?.enabled ?? false;
  if (els.autoCalcInterval) els.autoCalcInterval.value = obj.autoCalculate?.intervalMinutes ?? 15;
  if (els.autoCalcUpdateData) els.autoCalcUpdateData.checked = obj.autoCalculate?.updateData ?? true;
  if (els.autoCalcWriteVictron) els.autoCalcWriteVictron.checked = obj.autoCalculate?.writeToVictron ?? true;
  setIfDef(els.planAlarmNotifyService, obj.planAlarmNotifyService);
  // DESS Price Refresh
  if (els.dessRefreshEnabled) els.dessRefreshEnabled.checked = obj.dessPriceRefresh?.enabled ?? false;
  if (els.dessRefreshTime) els.dessRefreshTime.value = obj.dessPriceRefresh?.time ?? '23:00';
  if (els.dessRefreshDuration) els.dessRefreshDuration.value = obj.dessPriceRefresh?.durationMinutes ?? 15;

  // Shore Current Optimizer
  if (els.shoreOptEnabled) els.shoreOptEnabled.checked = obj.shoreOptimizer?.enabled ?? false;
  if (els.shoreOptDryRun) els.shoreOptDryRun.checked = obj.shoreOptimizer?.dryRun ?? true;
  if (els.shoreOptTickMs) els.shoreOptTickMs.value = obj.shoreOptimizer?.tickMs ?? 3000;
  if (els.shoreOptStepA) els.shoreOptStepA.value = obj.shoreOptimizer?.stepA ?? 0.5;
  if (els.shoreOptMinShoreA) els.shoreOptMinShoreA.value = obj.shoreOptimizer?.minShoreA ?? 0;
  if (els.shoreOptMaxShoreA) els.shoreOptMaxShoreA.value = obj.shoreOptimizer?.maxShoreA ?? 25;
  if (els.shoreOptMinChargingPowerW) els.shoreOptMinChargingPowerW.value = obj.shoreOptimizer?.minChargingPowerW ?? 200;
  if (els.shoreOptGateOnDess) els.shoreOptGateOnDess.checked = obj.shoreOptimizer?.gateOnDessSchedule ?? true;
  if (els.shoreOptPortalId) els.shoreOptPortalId.value = obj.shoreOptimizer?.portalId ?? 'c0619ab6bd28';
  if (els.shoreOptMultiInstance) els.shoreOptMultiInstance.value = obj.shoreOptimizer?.multiInstance ?? 6;
  if (els.shoreOptAcInputIndex) els.shoreOptAcInputIndex.value = obj.shoreOptimizer?.acInputIndex ?? 1;
  if (els.shoreOptMpptInstance) els.shoreOptMpptInstance.value = obj.shoreOptimizer?.mpptInstance ?? 0;
  if (els.shoreOptBatteryInstance) els.shoreOptBatteryInstance.value = obj.shoreOptimizer?.batteryInstance ?? 512;

  // PV Curtailment
  if (els.pvCurtailEnabled) els.pvCurtailEnabled.checked = obj.pvCurtailment?.enabled ?? false;
  if (els.pvCurtailDryRun) els.pvCurtailDryRun.checked = obj.pvCurtailment?.dryRun ?? true;
  if (els.pvCurtailTickMs) els.pvCurtailTickMs.value = obj.pvCurtailment?.tickMs ?? 30000;
  if (els.pvCurtailMinPvPowerW) els.pvCurtailMinPvPowerW.value = obj.pvCurtailment?.minPvPowerW ?? 100;
  if (els.pvCurtailMinGridHeadroomW) els.pvCurtailMinGridHeadroomW.value = obj.pvCurtailment?.minGridHeadroomW ?? 100;
  if (els.pvCurtailPriceThreshold) els.pvCurtailPriceThreshold.value = obj.pvCurtailment?.negativePriceThreshold_cents_per_kWh ?? 0;
  if (els.pvCurtailPortalId) els.pvCurtailPortalId.value = obj.pvCurtailment?.portalId ?? 'c0619ab6bd28';
  if (els.pvCurtailAcsystemInstance) els.pvCurtailAcsystemInstance.value = obj.pvCurtailment?.acsystemInstance ?? 0;
  if (els.pvCurtailEnphaseSwitch) els.pvCurtailEnphaseSwitch.value = obj.pvCurtailment?.enphaseSwitchEntity ?? '';

  // HA Price Sensor
  if (els.haPriceSensor) els.haPriceSensor.value = obj.haPriceConfig?.sensor ?? '';
  if (els.haPriceInterval) els.haPriceInterval.value = String(obj.haPriceConfig?.priceInterval ?? 60);
  if (els.haPriceTodayAttr) els.haPriceTodayAttr.value = obj.haPriceConfig?.todayAttribute ?? 'today_hourly_prices';
  if (els.haPriceTomorrowAttr) els.haPriceTomorrowAttr.value = obj.haPriceConfig?.tomorrowAttribute ?? 'tomorrow_hourly_prices';
  if (els.haPriceTimeKey) els.haPriceTimeKey.value = obj.haPriceConfig?.timeKey ?? 'time';
  if (els.haPriceValueKey) els.haPriceValueKey.value = obj.haPriceConfig?.valueKey ?? 'value';
  if (els.haPriceMultiplier) els.haPriceMultiplier.value = obj.haPriceConfig?.valueMultiplier ?? 100;
  if (els.haPriceImportEqualsExport) els.haPriceImportEqualsExport.checked = obj.haPriceConfig?.importEqualsExport ?? true;
  if (els.haPriceExportSensor) els.haPriceExportSensor.value = obj.haPriceConfig?.exportSensor ?? '';

  // Export tariff
  const tariff = obj.exportTariff ?? {};
  if (els.exportTariffMode) els.exportTariffMode.value = tariff.mode ?? 'auto';
  if (els.exportTariffEffectiveFrom) els.exportTariffEffectiveFrom.value = tariff.effectiveFrom ?? EXPORT_TARIFF_DEFAULT_EFFECTIVE_FROM;
  if (els.exportTariffFee) els.exportTariffFee.value = tariff.fee_cents_per_kWh ?? 0;
  if (els.exportTariffNegativePrice) els.exportTariffNegativePrice.value = tariff.negativePrice ?? 'floorZero';
  if (els.exportTariffTerminal) els.exportTariffTerminal.value = tariff.terminalSocValuation ?? 'tailMin';
  if (els.exportTariffTail) els.exportTariffTail.value = tariff.terminalTail_h ?? 6;

  // Multi-day horizon
  const horizon = { ...EXTENDED_HORIZON_DEFAULTS, ...(obj.extendedHorizon ?? {}) };
  if (els.extendedHorizonMode) els.extendedHorizonMode.value = horizon.mode;
  if (els.extendedHorizonExtraDays) els.extendedHorizonExtraDays.value = horizon.extraDays;
  if (els.extendedHorizonForecastUrl) els.extendedHorizonForecastUrl.value = horizon.forecastUrl;
  if (els.extendedHorizonRegion) els.extendedHorizonRegion.value = horizon.region;
  if (els.extendedHorizonVat) els.extendedHorizonVat.value = horizon.importVat_percent;
  if (els.extendedHorizonRiskMargin) els.extendedHorizonRiskMargin.value = horizon.riskMargin_cents_per_kWh;
  if (els.extendedHorizonRefresh) els.extendedHorizonRefresh.value = horizon.refreshMinutes;

  // UI-only
  if (els.tableKwh && obj.tableShowKwh != null) {
    els.tableKwh.checked = !!obj.tableShowKwh;
  }

  updateTerminalCustomUI(els);
  updateExportTariffUI(els);
  updateExtendedHorizonUI(els);
  updateRebalanceNudgeUI(els, obj.rebalanceNudge);
}

// Plan metadata helper
export function updatePlanMeta(els, initialSoc_percent, tsStart) {
  if (els.planSocNow) {
    if (initialSoc_percent == null || !Number.isFinite(Number(initialSoc_percent))) {
      els.planSocNow.textContent = "—";
    } else {
      const n = Number(initialSoc_percent);
      els.planSocNow.textContent = String(Math.round(n));
    }
  }

  if (els.planTsStart) {
    if (!tsStart) {
      els.planTsStart.textContent = "—";
    } else {
      const raw = String(tsStart);
      let display = raw;
      const date = new Date(tsStart);
      if (!isNaN(date.getTime())) {
        display = `${fmtZonedDDMM(date)} ${fmtZonedHHMM(date)}`;
      }
      els.planTsStart.textContent = display;
    }
  }
}

// Summary helper
export function updateSummaryUI(els, summary) {
  if (!summary) {
    /* v8 ignore start — v8 statement counter splits the if-body into separate coverage entries */
    setText(els.sumLoad, "—");
    setText(els.sumPv, "—");
    setText(els.sumEv, "—");
    if (els.sumEvRow) els.sumEvRow.hidden = true;
    setText(els.sumLoadGrid, "—");
    /* v8 ignore end */
    setText(els.sumLoadBatt, "—");
    setText(els.sumLoadPv, "—");
    setText(els.avgImport, "—");
    setText(els.netCost, "—");
    setText(els.gridBatteryTp, "—");
    setText(els.gridChargeTp, "—");
    setText(els.batteryExportTp, "—");
    updateRebalanceStatus(els, null);
    updateEvSummary(els, null);
    updateHorizonWarnings(els, null);
    updateExtendedHorizonUI(els, null);

    // reset mini bars
    const loadSplitBar = document.getElementById("load-split-bar");
    /* v8 ignore start — DOM access, tested via integration only */
    if (loadSplitBar) loadSplitBar.innerHTML = "";
    /* v8 ignore stop */
    return;
  }

  const {
    loadTotal_kWh,
    pvTotal_kWh,
    loadFromGrid_kWh,
    loadFromBattery_kWh,
    loadFromPv_kWh,
    avgImportPrice_cents_per_kWh,
    netGridCost_cents,
    gridBatteryTippingPoint_cents_per_kWh,
    gridChargeTippingPoint_cents_per_kWh,
    batteryExportTippingPoint_cents_per_kWh,
    pvExportTippingPoint_cents_per_kWh,
  } = summary;

  setText(els.sumLoad, formatKWh(loadTotal_kWh));
  setText(els.sumPv, formatKWh(pvTotal_kWh));

  const evTotal_kWh = summary.evLoadTotal_kWh;
  if (els.sumEvRow) els.sumEvRow.hidden = !(Number(evTotal_kWh) > 0);
  if (Number(evTotal_kWh) > 0) setText(els.sumEv, formatKWh(evTotal_kWh));
  setText(els.sumLoadGrid, formatKWh(loadFromGrid_kWh));
  setText(els.sumLoadBatt, formatKWh(loadFromBattery_kWh));
  setText(els.sumLoadPv, formatKWh(loadFromPv_kWh));
  setText(els.avgImport, formatCentsPerKWh(avgImportPrice_cents_per_kWh));
  setText(els.netCost, formatCostCents(netGridCost_cents));
  setText(els.gridBatteryTp, formatTippingPoint(gridBatteryTippingPoint_cents_per_kWh, "↓"));
  setText(els.gridChargeTp, formatTippingPoint(gridChargeTippingPoint_cents_per_kWh, "↓"));
  // Show battery export tp if present, otherwise fall back to PV export tp
  const exportTp = batteryExportTippingPoint_cents_per_kWh ?? pvExportTippingPoint_cents_per_kWh;
  setText(els.batteryExportTp, formatTippingPoint(exportTp, "↑"));


  // --- Load Split Bar ---
  const loadTotal =
    (Number(loadFromGrid_kWh) || 0) +
    (Number(loadFromBattery_kWh) || 0) +
    (Number(loadFromPv_kWh) || 0);

  updateStackedBarContainer(
    document.getElementById("load-split-bar"),
    loadTotal,
    [
      { value: loadFromGrid_kWh, color: SOLUTION_COLORS.g2l, title: `Grid: ${formatKWh(loadFromGrid_kWh)}` },
      { value: loadFromBattery_kWh, color: SOLUTION_COLORS.b2l, title: `Battery: ${formatKWh(loadFromBattery_kWh)}` },
      { value: loadFromPv_kWh, color: SOLUTION_COLORS.pv2l, title: `PV: ${formatKWh(loadFromPv_kWh)}` },
    ]
  );

  updateRebalanceStatus(els, summary.rebalanceStatus);
  updateEvSummary(els, summary);
  updateHorizonWarnings(els, summary.horizonWarnings);
  updateExtendedHorizonUI(els, summary.extendedHorizon ?? null);

  // --- Energy Flow Bar ---
  const g2b = Number(summary.gridToBattery_kWh) || 0;
  const g2l = Number(loadFromGrid_kWh) || 0;
  const b2l = Number(loadFromBattery_kWh) || 0;
  const b2g = Number(summary.batteryToGrid_kWh) || 0;

  const flowTotal = g2b + g2l + b2l + b2g;

  updateStackedBarContainer(
    document.getElementById("flow-split-bar"),
    flowTotal,
    [
      { value: g2b, color: SOLUTION_COLORS.g2b, title: `Grid to Battery: ${formatKWh(g2b)}` },
      { value: g2l, color: SOLUTION_COLORS.g2l, title: `Grid to Load: ${formatKWh(g2l)}` },
      { value: b2l, color: SOLUTION_COLORS.b2l, title: `Battery to Load: ${formatKWh(b2l)}` },
      { value: b2g, color: SOLUTION_COLORS.b2g, title: `Battery to Grid: ${formatKWh(b2g)}` },
    ]
  );
}

function updateEvSummary(els, summary) {
  if (!els.evSummaryBlock) return;

  const total = Number(summary?.evChargeTotal_kWh) || 0;
  if (total <= 0) {
    els.evSummaryBlock.classList.add("hidden");
    setText(els.sumEvGrid, "—");
    setText(els.sumEvPv, "—");
    setText(els.sumEvBatt, "—");
    setText(els.sumEvTotal, "—");
    return;
  }

  els.evSummaryBlock.classList.remove("hidden");
  const fromGrid = Number(summary.evChargeFromGrid_kWh) || 0;
  const fromPv   = Number(summary.evChargeFromPv_kWh) || 0;
  const fromBatt = Number(summary.evChargeFromBattery_kWh) || 0;

  setText(els.sumEvGrid, formatKWh(fromGrid));
  setText(els.sumEvPv, formatKWh(fromPv));
  setText(els.sumEvBatt, formatKWh(fromBatt));
  setText(els.sumEvTotal, formatKWh(total));

  updateStackedBarContainer(
    document.getElementById("ev-split-bar"),
    total,
    [
      { value: fromGrid, color: SOLUTION_COLORS.g2ev,  title: `Grid: ${formatKWh(fromGrid)}` },
      { value: fromBatt, color: SOLUTION_COLORS.b2ev,  title: `Battery: ${formatKWh(fromBatt)}` },
      { value: fromPv,   color: SOLUTION_COLORS.pv2ev, title: `PV: ${formatKWh(fromPv)}` },
    ]
  );
}

function updateHorizonWarnings(els, warnings) {
  if (!els.horizonWarningsBlock || !els.horizonWarningsList) return;
  els.horizonWarningsList.innerHTML = '';
  if (!Array.isArray(warnings) || warnings.length === 0) {
    els.horizonWarningsBlock.classList.add('hidden');
    return;
  }
  els.horizonWarningsBlock.classList.remove('hidden');
  for (const w of warnings) {
    const li = document.createElement('li');
    li.textContent = String(w);
    els.horizonWarningsList.appendChild(li);
  }
}

function updateRebalanceStatus(els, status) {
  if (!els.rebalanceStatus || !els.rebalanceStatusRow) return;
  if (!status || status === 'disabled') {
    els.rebalanceStatusRow.classList.add('hidden');
    return;
  }
  els.rebalanceStatusRow.classList.remove('hidden');
  if (status === 'active') {
    els.rebalanceStatus.textContent = 'Active';
    els.rebalanceStatus.className = 'text-sm font-medium text-emerald-600 dark:text-emerald-400';
  } else {
    els.rebalanceStatus.textContent = 'Scheduled';
    els.rebalanceStatus.className = 'text-sm font-medium text-sky-600 dark:text-sky-400';
  }
}

export function updateRebalanceNudgeUI(els, nudge) {
  const lastFullText = formatLastFullSoc(nudge?.lastFullSocAt);
  const title = `Schedule battery rebalancing. Last 100% SoC: ${lastFullText}.`;
  if (els.rebalanceToggleLabel) els.rebalanceToggleLabel.title = title;

  if (!els.rebalanceNudge) return;

  const recommended = !!nudge?.rebalanceRecommended;
  const alreadyEnabled = !!els.rebalanceEnabled?.checked;
  const shouldShow = recommended && !alreadyEnabled;
  els.rebalanceNudge.classList.toggle("hidden", !shouldShow);

  if (shouldShow) {
    const days = nudge.daysSinceLastFullSoc;
    const threshold = nudge.thresholdDays;
    els.rebalanceNudge.textContent = days == null
      ? `Battery has not reached 100% in over ${threshold} days. Consider scheduling battery rebalancing.`
      : `Battery last reached 100% ${days} days ago. Consider scheduling battery rebalancing.`;
  }
}

export function updateTerminalCustomUI(els) {
  const isCustom = els.terminal?.value === "custom";
  if (els.terminalCustom) els.terminalCustom.disabled = !isCustom;
}

// Read-only "charging speed (%/h)" hint derived from max current + phases +
// capacity, so users migrating from EV Smart Charging recognize the figure.
export function updateEvChargingSpeedHint(els, obj = {}) {
  if (!els.evChargingSpeedHint) return;
  const amps = Number(obj.evMaxChargeCurrent_A);
  const phases = Number(obj.evChargePhases) === 1 ? 1 : 3;
  const capKwh = Number(obj.evBatteryCapacity_kWh);
  if (!Number.isFinite(amps) || !Number.isFinite(capKwh) || capKwh <= 0 || amps <= 0) {
    els.evChargingSpeedHint.textContent = "";
    return;
  }
  const maxPowKw = (amps * 230 * phases) / 1000;
  const pctPerH = (maxPowKw / capKwh) * 100;
  els.evChargingSpeedHint.textContent = `≈ ${pctPerH.toFixed(0)}%/h at max (${maxPowKw.toFixed(1)} kW)`;
}


// ---------- Helpers ----------

// Helper to update specific bar elements (legacy support for Load Split if we want, or unified)
export function updateStackedBarContainer(container, total, segments) {
  if (!container) return;
  container.innerHTML = ""; // Clear for simplicity (or diff if performance needed, but this is infrequent)

  if (total <= 0) return;

  segments.forEach(seg => {
    const pct = (seg.value / total) * 100;
    if (pct <= 0) return; // skip empty

    const el = document.createElement("div");
    el.style.height = "100%";
    el.style.width = `${pct}%`;
    el.style.backgroundColor = seg.color;
    if (seg.title) el.title = seg.title;
    container.appendChild(el);
  });
}


// small utils
function setIfDef(el, v) {
  if (!el) return;
  if (v === 0) {
    if ("value" in el) el.value = "0";
    else el.textContent = "0";
    return;
  }
  if (v == null || (typeof v === "string" && v.length === 0)) return;
  const s = String(v);
  if ("value" in el) el.value = s;
  else el.textContent = s;
}

function num(val) {
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

// Parse a CSV/space-separated current-levels string ("400, 180, 50, 0") into a
// number array. A part that is no level stays in it as it was typed: saveConfig
// refuses it by name, where leaving it out would store the list without it.
function parseLevels(val) {
  return String(val ?? "")
    .split(/[\s,]+/)
    .filter(s => s.length > 0)
    .map(s => (Number(s) >= 0 && Number(s) < Infinity ? Number(s) : s));
}

function formatLevels(levels) {
  return (Array.isArray(levels) ? levels : []).join(", ");
}

function setText(el, txt) {
  if (!el) return;
  if (el.textContent === txt) return;

  // Only animate real DOM elements (those with a style object)
  if (!el.style) {
    el.textContent = txt;
    return;
  }

  // Clear any in-flight fade
  /* v8 ignore start — setTimeout + isConnected CSS transitions, untestable in jsdom */
  if (el._fadeTimer) clearTimeout(el._fadeTimer);

  el.style.transition = 'opacity 0.15s ease';
  if (el.classList) el.classList.add('value-updating');
  el._fadeTimer = setTimeout(() => {
    if (el.isConnected) {
      el.textContent = txt;
      el.classList.remove('value-updating');
    }
    el._fadeTimer = null;
  }, 150);
  /* v8 ignore stop */
}

function formatLastFullSoc(value) {
  if (!value) return "not recorded yet";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "not recorded yet";
  return date.toLocaleString(undefined, withDisplayTimeZone({
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23", // 24-hour clock regardless of the browser locale
  }));
}

export function formatKWh(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) < 0.005) return "0.00 kWh";
  return `${n.toFixed(2)} kWh`;
}

function toFinite(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function formatCentsPerKWh(v) {
  const n = toFinite(v);
  return n === null ? "—" : `${n.toFixed(2)} c€/kWh`;
}

function formatCostCents(v) {
  const n = toFinite(v);
  return n === null ? "—" : `${n.toFixed(2)} c€`;
}

function formatTippingPoint(v, symbol) {
  const n = toFinite(v);
  return n === null ? "—" : `${symbol} ${n.toFixed(2)} c€`;
}
