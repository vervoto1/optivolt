import { initSharedCrosshairToggle } from "./charts/core.js";
import { finishTyping } from "./form-save.js";

const $ = (sel) => document.querySelector(sel);

export function getElements() {
  return {
    // actions
    run: $("#run"),
    updateDataBeforeRun: $("#update-data-before-run"),
    pushToVictron: $("#push-to-victron"),
    optimizerQuickSettingsSection: $("#optimizer-quick-settings"),
    optimizerQuickSettingsBody: $("#optimizer-quick-settings-body"),
    optimizerQuickSettingsSelection: $("#optimizer-quick-settings-selection"),
    sourcePrices: $("#source-prices"),
    sourceLoad: $("#source-load"),
    sourcePv: $("#source-pv"),
    sourceSoc: $("#source-soc"),
    rebalanceToggleLabel: $("#rebalance-toggle-label"),
    rebalanceEnabled: $("#rebalance-enabled"),
    rebalanceNudge: $("#rebalance-nudge"),
    rebalanceHoldHours: $("#rebalance-hold-hours"),
    blockFeedInOnNegativePrices: $("#block-feedin-negative-prices"),

    // numeric inputs
    step: $("#step"),
    cap: $("#cap"),
    minsoc: $("#minsoc"),
    maxsoc: $("#maxsoc"),
    pchg: $("#pchg"),
    pdis: $("#pdis"),
    gimp: $("#gimp"),
    gexp: $("#gexp"),
    etaC: $("#etaC"),
    etaD: $("#etaD"),
    etaInv: $("#etaInv"),
    bwear: $("#bwear"),
    idleDrain: $("#idle-drain"),
    terminal: $("#terminal"),
    terminalCustom: $("#terminal-custom"),

    // plan metadata
    planSocNow: $("#plan-soc-now"),
    planTsStart: $("#plan-ts-start"),

    // charts + status
    flows: $("#flows"),
    flows15m: $("#flows-15m"),
    chartsCrosshair: $("#charts-crosshair"),
    soc: $("#soc"),
    prices: $("#prices"),
    loadpv: $("#loadpv"),
    table: $("#table"),
    tableDess: $("#table-dess"),
    tableKwh: $("#table-kwh"),
    tableUnit: $("#table-unit"),
    status: $("#status"),
    saveStatus: $("#save-status"),

    // summary fields
    sumLoad: $("#sum-load-kwh"),
    sumPv: $("#sum-pv-kwh"),
    sumEv: $("#sum-ev-kwh"),
    sumEvRow: $("#sum-ev-kwh-row"),
    sumLoadGrid: $("#sum-load-grid-kwh"),
    sumLoadBatt: $("#sum-load-batt-kwh"),
    sumLoadPv: $("#sum-load-pv-kwh"),
    avgImport: $("#avg-import-cent"),
    netCost: $("#net-cost-cent"),
    gridBatteryTp: $("#tipping-point-cent"),
    gridChargeTp: $("#grid-charge-point-cent"),
    batteryExportTp: $("#export-point-cent"),
    rebalanceStatus: $("#rebalance-status"),
    rebalanceStatusRow: $("#rebalance-status-row"),
    horizonWarningsBlock: $("#horizon-warnings-block"),
    horizonWarningsList: $("#horizon-warnings-list"),

    // VRM section
    vrmFetchSettings: $("#vrm-fetch-settings"),

    // Home Assistant connection (Settings tab)
    haUrl: $("#pred-ha-url"),
    haToken: $("#pred-ha-token"),
    haSettingsGroup: $("#pred-ha-settings-group"),

    // EV master switch (EV tab)
    evEnabled: document.getElementById('ev-enabled'),

    // CV Phase Tuning (Battery sub-tab)
    cvEnabled: document.getElementById('cv-enabled'),
    cvThreshold1Soc: document.getElementById('cv-threshold1-soc'),
    cvThreshold1Power: document.getElementById('cv-threshold1-power'),
    cvThreshold2Soc: document.getElementById('cv-threshold2-soc'),
    cvThreshold2Power: document.getElementById('cv-threshold2-power'),

    // Battery charge-current controller (Battery sub-tab)
    bccEnabled: document.getElementById('bcc-enabled'),
    bccDryRun: document.getElementById('bcc-dry-run'),
    bccInterval: document.getElementById('bcc-interval'),
    bccEmergency: document.getElementById('bcc-emergency'),
    bccReduce: document.getElementById('bcc-reduce'),
    bccRestore: document.getElementById('bcc-restore'),
    bccStabilization: document.getElementById('bcc-stabilization'),
    bccLevels: document.getElementById('bcc-levels'),
    bccStatus: document.getElementById('bcc-status'),

    // Battery cell-balancing tuner (Battery sub-tab)
    bbcEnabled: document.getElementById('bbc-enabled'),
    bbcDryRun: document.getElementById('bbc-dry-run'),
    bbcInterval: document.getElementById('bbc-interval'),
    bbcHighCurrent: document.getElementById('bbc-high-current'),
    bbcTightTrigger: document.getElementById('bbc-tight-trigger'),
    bbcLooseTrigger: document.getElementById('bbc-loose-trigger'),
    bbcStep: document.getElementById('bbc-step'),
    bbcTopCap: document.getElementById('bbc-top-cap'),
    bbcCriticalHigh: document.getElementById('bbc-critical-high'),
    bbcTopStart: document.getElementById('bbc-top-start'),
    bbcBottomTop: document.getElementById('bbc-bottom-top'),
    bbcBottomFloor: document.getElementById('bbc-bottom-floor'),
    bbcMaxWarn: document.getElementById('bbc-max-warn'),
    bbcStatus: document.getElementById('bbc-status'),

    // Auto-Calculate
    autoCalcEnabled: document.getElementById('auto-calc-enabled'),
    autoCalcInterval: document.getElementById('auto-calc-interval'),
    autoCalcUpdateData: document.getElementById('auto-calc-update-data'),
    autoCalcWriteVictron: document.getElementById('auto-calc-write-victron'),
    planAlarmNotifyService: document.getElementById('plan-alarm-notify-service'),

    // DESS Price Refresh
    dessRefreshEnabled: document.getElementById('dess-refresh-enabled'),
    dessRefreshTime: document.getElementById('dess-refresh-time'),
    dessRefreshDuration: document.getElementById('dess-refresh-duration'),

    // Shore Current Optimizer
    shoreOptEnabled: document.getElementById('shore-opt-enabled'),
    shoreOptDryRun: document.getElementById('shore-opt-dry-run'),
    shoreOptTickMs: document.getElementById('shore-opt-tick-ms'),
    shoreOptStepA: document.getElementById('shore-opt-step-a'),
    shoreOptMaxShoreA: document.getElementById('shore-opt-max-shore-a'),
    shoreOptMinChargingPowerW: document.getElementById('shore-opt-min-charging-power-w'),
    shoreOptGateOnDess: document.getElementById('shore-opt-gate-on-dess'),
    shoreOptPortalId: document.getElementById('shore-opt-portal-id'),
    shoreOptMultiInstance: document.getElementById('shore-opt-multi-instance'),
    shoreOptAcInputIndex: document.getElementById('shore-opt-ac-input-index'),
    shoreOptMpptInstance: document.getElementById('shore-opt-mppt-instance'),
    shoreOptBatteryInstance: document.getElementById('shore-opt-battery-instance'),
    shoreOptMinShoreA: document.getElementById('shore-opt-min-shore-a'),

    // PV Curtailment
    pvCurtailEnabled: document.getElementById('pv-curtail-enabled'),
    pvCurtailDryRun: document.getElementById('pv-curtail-dry-run'),
    pvCurtailTickMs: document.getElementById('pv-curtail-tick-ms'),
    pvCurtailMinPvPowerW: document.getElementById('pv-curtail-min-pv-power-w'),
    pvCurtailMinGridHeadroomW: document.getElementById('pv-curtail-min-grid-headroom-w'),
    pvCurtailPriceThreshold: document.getElementById('pv-curtail-price-threshold'),
    pvCurtailPortalId: document.getElementById('pv-curtail-portal-id'),
    pvCurtailAcsystemInstance: document.getElementById('pv-curtail-acsystem-instance'),
    pvCurtailEnphaseSwitch: document.getElementById('pv-curtail-enphase-switch'),

    // HA Price Sensor
    haPriceSensor: document.getElementById('ha-price-sensor'),
    haPriceInterval: document.getElementById('ha-price-interval'),
    haPriceTodayAttr: document.getElementById('ha-price-today-attr'),
    haPriceTomorrowAttr: document.getElementById('ha-price-tomorrow-attr'),
    haPriceTimeKey: document.getElementById('ha-price-time-key'),
    haPriceValueKey: document.getElementById('ha-price-value-key'),
    haPriceMultiplier: document.getElementById('ha-price-multiplier'),
    haPriceImportEqualsExport: document.getElementById('ha-price-import-equals-export'),
    haPriceExportSensor: document.getElementById('ha-price-export-sensor'),

    // Export tariff
    exportTariffMode: document.getElementById('export-tariff-mode'),
    exportTariffEffectiveFrom: document.getElementById('export-tariff-effective-from'),
    exportTariffEffectiveFromHint: document.getElementById('export-tariff-effective-from-hint'),
    exportTariffFee: document.getElementById('export-tariff-fee'),
    exportTariffNegativePrice: document.getElementById('export-tariff-negative-price'),
    exportTariffTerminal: document.getElementById('export-tariff-terminal'),
    exportTariffTail: document.getElementById('export-tariff-tail'),
    exportTariffStatus: document.getElementById('export-tariff-status'),

    // Multi-day horizon
    extendedHorizonMode: document.getElementById('extended-horizon-mode'),
    extendedHorizonExtraDays: document.getElementById('extended-horizon-extra-days'),
    extendedHorizonForecastUrl: document.getElementById('extended-horizon-forecast-url'),
    extendedHorizonRegion: document.getElementById('extended-horizon-region'),
    extendedHorizonVat: document.getElementById('extended-horizon-vat'),
    extendedHorizonRiskMargin: document.getElementById('extended-horizon-risk-margin'),
    extendedHorizonRefresh: document.getElementById('extended-horizon-refresh'),
    extendedHorizonStatus: document.getElementById('extended-horizon-status'),

    // EV summary (Optimizer tab)
    evSummaryBlock: $("#ev-summary-block"),
    sumEvGrid: $("#sum-ev-grid-kwh"),
    sumEvPv: $("#sum-ev-pv-kwh"),
    sumEvBatt: $("#sum-ev-batt-kwh"),
    sumEvTotal: $("#sum-ev-total-kwh"),

    // EV Charging LP-based fields (Settings tab)
    evMinChargeCurrent: $("#ev-min-charge-current"),
    evMaxChargeCurrent: $("#ev-max-charge-current"),
    evChargePhases: $("#ev-charge-phases"),
    evBatteryCapacity: $("#ev-battery-capacity"),
    evChargeEfficiency: $("#ev-charge-efficiency"),
    evDepartureTime: $("#ev-departure-time"),
    evDepartureDay: $("#ev-departure-day"),
    evTargetSoc: $("#ev-target-soc"),
    evTargetSocQuickSet: $("#ev-target-soc-quick-set"),
    evSocSensor: $("#ev-soc-sensor"),
    evPlugSensor: $("#ev-plug-sensor"),
    evTargetSocEntity: $("#ev-target-soc-entity"),
    evSocValue: $("#ev-soc-value"),
    evPlugValue: $("#ev-plug-value"),
    evTargetSocEntityValue: $("#ev-target-soc-entity-value"),

    // EV native-charging feature parity (EV tab)
    evStartTime: $("#ev-start-time"),
    evMinSoc: $("#ev-min-soc"),
    evDeferMinSoc: $("#ev-defer-min-soc"),
    evChargingSpeedHint: $("#ev-charging-speed-hint"),
    evApplyPriceLimit: $("#ev-apply-price-limit"),
    evMaxPrice: $("#ev-max-price"),
    evOpportunisticEnabled: $("#ev-opportunistic-enabled"),
    evOpportunisticLevel: $("#ev-opportunistic-level"),
    evOpportunisticType2Enabled: $("#ev-opportunistic-type2-enabled"),
    evOpportunisticType2Level: $("#ev-opportunistic-type2-level"),
    evLowPriceEnabled: $("#ev-low-price-enabled"),
    evLowPriceLevel: $("#ev-low-price-level"),
    evLowSocEnabled: $("#ev-low-soc-enabled"),
    evLowSocLevel: $("#ev-low-soc-level"),
    evKeepOn: $("#ev-keep-on"),
    evContinuous: $("#ev-continuous"),
    evChargeCurveEnabled: $("#ev-charge-curve-enabled"),
    evActuationEnabled: $("#ev-actuation-enabled"),
    evActuationPaused: $("#ev-actuation-paused"),
    evChargerSwitchEntity: $("#ev-charger-switch-entity"),
    evChargerSwitchValue: $("#ev-charger-switch-value"),
    evChargerCurrentEntity: $("#ev-charger-current-entity"),
    evChargerCurrentValue: $("#ev-charger-current-value"),
    evControlInterval: $("#ev-control-interval"),
    evFailSafeMode: $("#ev-fail-safe-mode"),

    // EV tab
    evTabModeRow: $("#ev-tab-mode-row"),
    evTabModeBadge: $("#ev-tab-mode-badge"),
    evTabTargetMet: $("#ev-tab-target-met"),
    evOverrideControls: $("#ev-override-controls"),
    evOverrideHint: $("#ev-override-hint"),
    evOverrideAuto: $("#ev-override-auto"),
    evOverrideCharge: $("#ev-override-charge"),
    evOverrideStop: $("#ev-override-stop"),
    evNoCharging: $("#ev-no-charging"),
    evNoChargingText: $("#ev-no-charging-text"),
    evChargingSummary: $("#ev-charging-summary"),
    evPreviewBanner: $("#ev-preview-banner"),
    evPreviewSoc: $("#ev-preview-soc"),
    evTabCurrentSocRow: $("#ev-tab-current-soc-row"),
    evTabCurrentSoc: $("#ev-tab-current-soc"),
    evTabPlugRow: $("#ev-tab-plug-row"),
    evTabPlugStatus: $("#ev-tab-plug-status"),
    evTabGridKwh: $("#ev-tab-grid-kwh"),
    evTabPvKwh: $("#ev-tab-pv-kwh"),
    evTabBattKwh: $("#ev-tab-batt-kwh"),
    evTabTotalKwh: $("#ev-tab-total-kwh"),
    evTabSplitBar: $("#ev-tab-split-bar"),
    evTabTotalCost: $("#ev-tab-total-cost"),
    evTabEffectiveRate: $("#ev-tab-effective-rate"),
    evTabFreeSolar: $("#ev-tab-free-solar"),
    evTabModeRows: $("#ev-tab-mode-rows"),
    evPowerChart: $("#ev-power-chart"),
    evSocChartTab: $("#ev-soc-chart-tab"),
    evScheduleTable: $("#ev-schedule-table"),
  };
}

export function wireGlobalInputs(
  els,
  {
    onInput,
    onSave = onInput,
    onRun,
    onTableDisplayChange = onRun,
    onFlowsAggregationChange,
    updateTerminalCustomUI,
    updateExportTariffUI,
    updateExtendedHorizonUI,
  }
) {
  // Auto-save only settings-owned controls.
  for (const el of document.querySelectorAll("[data-settings-input]")) {
    if (el.dataset.optimizerQuickMirror) continue; // Mirrors dispatch changes through their source input
    const handler = el.hasAttribute('data-no-autosolve') ? onSave : onInput;
    el.addEventListener("input", handler);
    el.addEventListener("change", handler);
  }

  els.terminal?.addEventListener("change", updateTerminalCustomUI);
  updateTerminalCustomUI();

  // The export-tariff hint and status follow the controls they describe.
  if (updateExportTariffUI) {
    const tariffInputs = [
      els.exportTariffMode,
      els.exportTariffEffectiveFrom,
      els.exportTariffTerminal,
      els.sourcePrices,
      els.haPriceExportSensor,
    ];
    for (const el of tariffInputs) {
      el?.addEventListener("input", updateExportTariffUI);
      el?.addEventListener("change", updateExportTariffUI);
    }
    updateExportTariffUI();
  }

  // The multi-day horizon status follows the mode it describes.
  if (updateExtendedHorizonUI) {
    els.extendedHorizonMode?.addEventListener("change", updateExtendedHorizonUI);
    updateExtendedHorizonUI();
  }

  // Manual recompute
  els.run?.addEventListener("click", onRun);

  // Table display toggles
  els.tableKwh?.addEventListener("change", onTableDisplayChange);
  els.tableDess?.addEventListener("change", onTableDisplayChange);

  if (onFlowsAggregationChange) {
    els.flows15m?.addEventListener("change", onFlowsAggregationChange);
  }

  // Shared crosshair across the charts: a per-browser view choice, not a setting.
  initSharedCrosshairToggle(els.chartsCrosshair);

  // Keyboard shortcut: Ctrl+Enter (or Cmd+Enter) to Recompute
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      finishTyping(); // the button takes the cursor out of the field only when it is on this tab
      // Visual feedback via focus, then click
      els.run?.focus();
      els.run?.click();
    }
  });
}

export function wireVrmSettingInput(els, { onRefresh }) {
  els.vrmFetchSettings?.addEventListener("click", onRefresh);
}
