import type { TimeSeries, PlanRow, DessSlot, TerminalSocValuation, PriceForecastSourceKind } from '../lib/types.ts';
import type { PvCurtailmentSlot } from '../lib/pv-curtailment.ts';
import type { DayFilter, Aggregation } from '../lib/load-predictor-historical.ts';
import type { SelectionMetric, SelectionReason, StrategyScore } from '../lib/strategy-selector.ts';
import type { HaSensor, HaDerivedSensor } from '../lib/ha-postprocess.ts';
import type { PriceForecastRegion } from '../lib/price-forecast.ts';

export type { TimeSeries };

// Re-export HA types used by prediction config
export type { HaSensor, HaDerivedSensor };

// ----------------------------- Data sources -----------------------------

export type DataSource = 'vrm' | 'api' | 'ha';
export type SocSource = 'mqtt' | 'api';

export interface DataSources {
  load: DataSource;
  pv: DataSource;
  prices: DataSource;
  soc: SocSource;
  evLoad?: DataSource;
}

// ----------------------------- Settings ---------------------------------

export interface Settings {
  stepSize_m: number;
  batteryCapacity_Wh: number;
  minSoc_percent: number;
  maxSoc_percent: number;
  maxChargePower_W: number;
  maxDischargePower_W: number;
  maxGridImport_W: number;
  maxGridExport_W: number;
  chargeEfficiency_percent: number;
  dischargeEfficiency_percent: number;
  inverterEfficiency_percent: number;
  batteryCost_cent_per_kWh: number;
  idleDrain_W: number;
  blockFeedInOnNegativePrices: boolean;
  terminalSocValuation: TerminalSocValuation;
  terminalSocCustomPrice_cents_per_kWh: number;
  optimizerQuickSettings: string[];
  dataSources: DataSources;
  rebalanceEnabled: boolean;
  rebalanceHoldHours: number;
  haUrl: string;
  haToken: string;
  autoCalculate?: AutoCalculateConfig;
  /** Notify service (`notify.<name>`) for a phone message when planning stops and works again. Empty = none. */
  planAlarmNotifyService?: string;
  haPriceConfig?: HaPriceConfig;
  dessPriceRefresh?: DessPriceRefreshConfig;
  shoreOptimizer?: ShoreOptimizerConfig;
  pvCurtailment?: PvCurtailmentConfig;
  exportTariff?: ExportTariffConfig;
  extendedHorizon?: ExtendedHorizonConfig;
  cvPhase?: CvPhaseConfig;
  batteryChargeControl?: BatteryChargeControlConfig;
  batteryBalanceControl?: BatteryBalanceControlConfig;
  adaptiveLearning?: AdaptiveLearningConfig;
  predictionAutoSelect?: PredictionAutoSelectConfig;
  essConfig?: EssConfig;
  evEnabled: boolean;
  evMinChargeCurrent_A: number;
  evMaxChargeCurrent_A: number;
  /** AC phases the EV charger uses (1 or 3). Three-phase delivers 3x the power per amp. */
  evChargePhases: number;
  evBatteryCapacity_kWh: number;
  evSocSensor: string;
  evPlugSensor: string;
  /** "Ready by" as a standing daily wall-clock time ("HH:MM"); "" = no deadline. See api/services/ev-departure.ts. */
  evDepartureTime: string;
  /** The day the first "ready by" fell on, seen from the moment it was saved (`evDepartureSetAtMs`). */
  evDepartureDay?: 'today' | 'tomorrow';
  /**
   * When `evDepartureTime` or `evDepartureDay` last changed (epoch ms). Server-owned:
   * `updateSettings` stamps it and ignores any value sent by a client. Absent until
   * the first change after upgrading from a version without it.
   */
  evDepartureSetAtMs?: number;
  evTargetSoc_percent: number;
  /**
   * Optional HA entity holding the target SoC — typically the car's own charge
   * limit (`number.tesla_charge_limit`). When set and readable its state wins
   * over `evTargetSoc_percent`, so changing the limit in the car's app steers
   * both the plan and the live charge decision.
   */
  evTargetSocEntity?: string;
  evChargeEfficiency_percent: number;

  // ---- Feature-parity planning controls (port of EV Smart Charging) ----
  /** Earliest charge time (ISO local datetime). Empty = no earliest-start restriction. */
  evStartTime?: string;
  /** Never charge (normal planning) in slots whose import price exceeds evMaxPrice. */
  evApplyPriceLimit?: boolean;
  evMaxPrice_cents_per_kWh?: number;
  /** Minimum-SoC safety floor (%) reached ASAP, independent of price. */
  evMinSoc_percent?: number;
  /**
   * Multi-day horizon (`extendedHorizon.mode` `on`), no "ready by" time (or
   * one past the published prices): the charge may wait for cheaper forecast
   * days, but the car is first topped up to this SoC (%) as soon as possible,
   * whatever the price. Default 20. At or above the target, a car without a
   * deadline never waits (target due at the end of the published prices).
   */
  evDeferMinSoc_percent?: number;
  /** Top up beyond target toward this SoC (%) when energy is cheap/surplus. */
  evOpportunisticEnabled?: boolean;
  evOpportunisticLevel_percent?: number;
  /** Second, higher opportunistic band. */
  evOpportunisticType2Enabled?: boolean;
  evOpportunisticType2Level_percent?: number;
  /** Reactive override: charge now at full power when the live buy price is at/below the level. */
  evLowPriceChargingEnabled?: boolean;
  evLowPriceChargingLevel_cents_per_kWh?: number;
  /** Reactive override: charge now when live EV SoC is below the level (priority over low-price). */
  evLowSocChargingEnabled?: boolean;
  evLowSocChargingLevel_percent?: number;
  /** Prefer a single contiguous charging block (MILP contiguity bias). */
  evContinuous?: boolean;
  /** Keep the charger energized once started within the charge window. */
  evKeepOn?: boolean;
  /**
   * Opt-in: feed the learned EV charge-acceptance taper into the planner. Data
   * collection + curve learning run regardless (so the curve is visible first);
   * this flag only gates whether the taper affects the plan. Default false.
   */
  evChargeCurveEnabled?: boolean;

  // ---- Actuation (OptiVolt drives the charger itself via HA service calls) ----
  /** When true, the actuator controls the physical charger. Default false. */
  evActuationEnabled?: boolean;
  /** switch.* entity that starts/stops charging. */
  evChargerSwitchEntity?: string;
  /** number.* entity for charge current in A (optional). */
  evChargerCurrentEntity?: string;
  /** Actuator tick cadence in seconds. Default 60. */
  evControlIntervalSeconds?: number;
  /** Ignore plans older than this (fail-safe). Default 1800. */
  evMaxPlanAgeSeconds?: number;
  /** On sustained error/restart: 'hold' = no write (default), 'stop' = turn off. */
  evFailSafeMode?: EvFailSafeMode;
  /** User kill-switch to suspend OptiVolt charger control. */
  evActuationPaused?: boolean;
  /**
   * Manual charging override, held until the user clears it back to 'auto'.
   * 'auto'   — follow the optimizer/plan (default).
   * 'charge' — force-charge now at max current, regardless of plan/price/target.
   * 'stop'   — force-stop charging, regardless of plan.
   * Takes priority over every reactive override (low_soc/low_price/min_soc).
   */
  evOverrideMode?: EvOverrideMode;
}

export type EvFailSafeMode = 'hold' | 'stop';

export type EvOverrideMode = 'auto' | 'charge' | 'stop';

export interface CvPhaseConfig {
  enabled: boolean;
  thresholds: { soc_percent: number; maxChargePower_W: number }[];
}

/**
 * Real-time charge-current limiter (port of the HA "Battery Charge Current State
 * Machine" automation). Reacts to live max cell voltage with hysteresis and an
 * emergency stop, writing the Victron ESS max-charge-current register. Unlike the
 * CvPhase planner taper (SoC → planned power), this actuates the real register.
 */
export interface BatteryChargeControlConfig {
  /** Master on/off. Default false. */
  enabled: boolean;
  /** Log the intended write without actuating. Default true. */
  dryRun: boolean;
  /** Control-loop tick cadence in seconds. Default 30. */
  controlIntervalSeconds: number;
  /** Max cell voltage (V) at/above which charging stops immediately (→ 0 A). Default 3.65. */
  emergencyVoltage: number;
  /** Max cell voltage (V) above which the level steps down. Default 3.5. */
  reduceVoltage: number;
  /** Max cell voltage (V) below which the level steps back up (after dwell). Default 3.4. */
  restoreVoltage: number;
  /** Minimum seconds between non-emergency level changes (hysteresis dwell). Default 30. */
  stabilizationSeconds: number;
  /** Discrete current levels (A), descending. Default [400, 180, 50, 0]. */
  currentLevels: number[];
  /**
   * Max-cell-voltage source entities. Empty → derive from essConfig batteries'
   * maxCellVoltageEntity (the controller uses the max across all of them).
   */
  maxCellVoltageEntities?: string[];
  /** Charge-current number entity to write. Empty → essConfig.system.maxChargeCurrentEntity. */
  maxChargeCurrentEntity?: string;
}

/**
 * Per-BMS adaptive balancer-threshold tuner (port of the HA `periodic_balance_check`
 * automation). Reads each BMS's max cell voltage + pack current and writes that
 * BMS's balance start voltage + trigger (delta) numbers: tight trigger + high start
 * near the top of charge, looser trigger stepped down toward a bottom floor, with a
 * high-current back-off. The JK BMS performs the actual balancing.
 */
export interface BatteryBalanceControlConfig {
  /** Master on/off. Default false. */
  enabled: boolean;
  /** Log the intended writes without actuating. Default true. */
  dryRun: boolean;
  /** Control-loop tick cadence in seconds. Default 300. */
  controlIntervalSeconds: number;
  /** |pack current| (A) above which balancing backs off (fixed start/trigger). Default 50. */
  highCurrentThreshold_A: number;
  /** Tight trigger delta (V) used in the top region. Default 0.005. */
  tightTrigger: number;
  /** Looser trigger delta (V) used in transition/bottom regions. Default 0.02. */
  looseTrigger: number;
  /** Voltage quantization step (V) for the stepped start voltage. Default 0.05. */
  step: number;
  /** Maximum balance start voltage (V) cap in the top window. Default 3.55. */
  topCap: number;
  /** Max cell voltage (V) above which the critical-high branch applies. Default 3.549. */
  criticalHighVoltage: number;
  /** Bottom of the top window / start of aggressive balancing (V). Default 3.45. */
  topStart: number;
  /** Top of the transition band; at/below this the low-voltage branch applies (V). Default 3.40. */
  bottomTop: number;
  /** Minimum balance start voltage (V) floor in the low region. Default 2.9. */
  bottomFloor: number;
  /** Max cell voltage (V) above which an out-of-range warning is surfaced. Default 3.6. */
  maxWarnVoltage: number;
}

// ----------------------------- ESS dashboard ----------------------------

/**
 * One battery in the ESS dashboard. Entity ids are user-specific and may drift
 * (BMS firmware updates, renames), so every scalar/series entity is optional —
 * a missing or unresolved id renders as a "not found" placeholder rather than
 * blanking the tab.
 */
export interface EssBatteryConfig {
  /** Display name, e.g. "Basen Green". */
  name: string;
  /**
   * Cell voltages: either a `prefix` + `cellCount` that expands to
   * `${cellVoltagePrefix}${n}` for n in 1..cellCount, or an explicit list
   * (`cellVoltageEntities`) which wins over the prefix form.
   */
  cellVoltagePrefix?: string;
  cellCount?: number;
  cellVoltageEntities?: string[];
  /** Temperature sensors with display names (e.g. "MOS Temperature"). */
  temperatureEntities?: { entity: string; name: string }[];
  socEntity?: string;
  currentEntity?: string;
  totalVoltageEntity?: string;
  chargingPowerEntity?: string;
  dischargingPowerEntity?: string;
  capacitySettingEntity?: string;
  capacityRemainingEntity?: string;
  minCellVoltageEntity?: string;
  maxCellVoltageEntity?: string;
  balancingBinaryEntity?: string;
  balancingCurrentEntity?: string;
  /** number.* — JK BMS balance start voltage (write target for the balance tuner). */
  balanceStartVoltageEntity?: string;
  /** number.* — JK BMS balance trigger/delta voltage (write target for the balance tuner). */
  balanceTriggerVoltageEntity?: string;
  /**
   * sensor.* — BMS alarm/errors text sensor (e.g. the JK BMS "errors" text
   * sensor). Any state other than empty/idle is shown as an active alarm.
   */
  alarmEntity?: string;
  /** number.* — SoC calibration write target (write-through to the BMS SoC register). */
  socCalibrationEntity?: string;
  /** Free-form extra entities, e.g. calibration numbers. */
  extraEntities?: { entity: string; name?: string }[];
}

export interface EssSystemConfig {
  name?: string;
  maxChargeCurrentEntity?: string;
  batteryPowerEntity?: string;
  batteryCurrentEntity?: string;
  batteryVoltageEntity?: string;
  socEntity?: string;
  extraEntities?: { entity: string; name?: string }[];
}

export type EssHistoryPeriod = '5minute' | 'hour';

export interface EssConfig {
  enabled: boolean;
  batteries: EssBatteryConfig[];
  system?: EssSystemConfig;
  /** Trend-chart lookback window, in hours. Default 24. */
  historyWindowHours: number;
  /** Statistics aggregation granularity for trends. Default '5minute'. */
  historyPeriod: EssHistoryPeriod;
  /** Live-state poll cadence while the tab is open, in seconds. Default 30. */
  refreshIntervalSeconds: number;
}

export interface AutoCalculateConfig {
  enabled: boolean;
  intervalMinutes: number;
  updateData: boolean;
  writeToVictron: boolean;
}

export interface DessPriceRefreshConfig {
  enabled: boolean;
  time: string;             // HH:MM local time, e.g. "23:00"
  durationMinutes: number;  // how long to stay in Mode 1, e.g. 15
}

export interface HaPriceConfig {
  sensor: string;
  todayAttribute: string;
  tomorrowAttribute: string;
  timeKey: string;
  valueKey: string;
  valueMultiplier: number;
  importEqualsExport: boolean;
  priceInterval: number;
  /**
   * Optional sensor holding the bare market price (excl. VAT and energy tax),
   * read with the same attribute/key/multiplier/interval settings as `sensor`
   * and stored as `data.marketPrice`. "" = none.
   */
  exportSensor?: string;
}

export type ExportTariffMode = 'auto' | 'netMetering' | 'marketPrice';
export type ExportNegativePriceRule = 'floorZero' | 'passThrough';
/** `tailMin`: max(0, min import price over the last `terminalTail_h` hours). */
export type ExportTariffTerminalValuation = TerminalSocValuation | 'tailMin';

/**
 * How export is valued once net metering (salderingsregeling) ends. A
 * settings object without this block behaves as `netMetering`.
 */
export interface ExportTariffConfig {
  /** `auto`: net metering before `effectiveFrom`, market price from then on (needs a market source). */
  mode: ExportTariffMode;
  /** ISO instant with an explicit offset, on a 15-minute UTC boundary. */
  effectiveFrom: string;
  /** Subtracted from the market price; finite and ≥ 0. */
  fee_cents_per_kWh: number;
  /** `floorZero`: export earns max(0, market − fee); `passThrough`: negatives reach the LP. */
  negativePrice: ExportNegativePriceRule;
  /** End-of-horizon SoC valuation, used only when the last slot is market-priced. */
  terminalSocValuation: ExportTariffTerminalValuation;
  /** Tail window for `tailMin`, in hours (1–24). */
  terminalTail_h: number;
}

export type { PriceForecastRegion };

/**
 * `off`: no forecast is fetched. `collect`: the price forecast is fetched and
 * logged (and load/PV extended) but plans are unchanged. `on`: the plan is
 * also extended with forecast-priced days.
 */
export type ExtendedHorizonMode = 'off' | 'collect' | 'on';

/**
 * Multi-day planning horizon with forecast market prices after the published
 * day-ahead prices (plans/multi-day-horizon-plan.md). A settings object
 * without this block behaves as `mode: "off"`.
 */
export interface ExtendedHorizonConfig {
  mode: ExtendedHorizonMode;
  /** Days planned past the local midnight at or after the firm end (1–4). */
  extraDays: number;
  /**
   * Base URL of the EpexPredictor feed (http(s), no credentials), or `auto`:
   * the EpexPredictor add-on when installed and started, else the public
   * server (api/services/forecast-source.ts).
   */
  forecastUrl: string;
  /** Bidding zone requested from the feed. */
  region: PriceForecastRegion;
  /** Fallback slope (1 + VAT) of the import fit when the overlap's spread is too small. */
  importVat_percent: number;
  /** Dead-band on the carry-over at the firm boundary, in c/kWh (≥ 0). Not a price shift. */
  riskMargin_cents_per_kWh: number;
  /** Background refresh interval of the forecast, in minutes (≥ 30, with jitter). */
  refreshMinutes: number;
}

export interface ShoreOptimizerConfig {
  enabled: boolean;
  dryRun: boolean;
  tickMs: number;
  stepA: number;
  minShoreA: number;
  maxShoreA: number;
  minChargingPowerW: number;
  gateOnDessSchedule: boolean;
  portalId: string;
  multiInstance: number;
  acInputIndex: number;
  mpptInstance: number;
  batteryInstance: number;
}

export interface PvCurtailmentConfig {
  enabled: boolean;
  dryRun: boolean;
  tickMs: number;
  minPvPowerW: number;
  minGridHeadroomW: number;
  negativePriceThreshold_cents_per_kWh: number;
  portalId: string;
  acsystemInstance: number;
  enphaseSwitchEntity: string;
}

// ----------------------------- Persisted data ---------------------------

export interface SocData {
  timestamp: string;
  value: number;
}

export interface RebalanceState {
  startMs: number | null;
  /**
   * When rebalancing first became pending (enabled, hold not started). Stamped
   * when the settings route switches rebalancing on (the first Optimal plan
   * stamps it as a fallback). Cleared when the hold starts, the cycle ends or
   * rebalancing is switched off.
   */
  pendingSinceMs?: number | null;
}

export type PredictionAdjustmentSeries = 'load' | 'pv';
export type PredictionAdjustmentMode = 'set' | 'add';

export interface PredictionAdjustment {
  id: string;
  series: PredictionAdjustmentSeries;
  mode: PredictionAdjustmentMode;
  value_W: number;
  start: string;
  end: string;
  label?: string;
  createdAt: string;
  updatedAt: string;
}

/** Last accepted import fit `import = a·market + b` (written by the forecast pricing). */
export interface PriceForecastFit {
  a: number;
  b: number;
  /** Overlap points the fit used. */
  n: number;
  /** Median absolute residual, c/kWh. */
  mad: number;
  /** ISO timestamp of the fit. */
  fittedAt: string;
}

/**
 * The stored market price forecast (server-derived, never in settings). Only
 * the background refresh writes `fetchedAt`/`publishedEnd`/`region`/`series`
 * and it keeps `fit` across refreshes.
 */
export interface PriceForecastData {
  /** ISO timestamp of the fetch; older than 12 h counts as missing. */
  fetchedAt: string;
  /** ISO end of the published (EPEX) prices in the feed: `knownUntil` + 15 min. */
  publishedEnd: string;
  /** Bidding zone the forecast was fetched for. */
  region: PriceForecastRegion;
  /** Market price, c/kWh ex VAT, 15-minute slots, as fetched (from local midnight). */
  series: TimeSeries;
  fit?: PriceForecastFit;
  /** Where it was fetched from (absent in a forecast stored before 0.7.73). */
  source?: PriceForecastSourceKind;
  /** Base URL it was fetched from (absent in a forecast stored before 0.7.73). */
  url?: string;
  /** `forecastUrl` `auto` only, with `source` `public`: why the local add-on was not used. */
  sourceReason?: string;
}

export interface Data {
  load: TimeSeries;
  pv: TimeSeries;
  importPrice: TimeSeries;
  /**
   * VRM prices only: end (exclusive, ISO) of the last slot VRM returned a buy
   * price for; `importPrice` is zero-filled after it. Absent for other sources.
   */
  importPricePublishedUntil?: string;
  exportPrice: TimeSeries;
  /** Bare market price in c€/kWh (excl. VAT and tax); the export value once net metering ends. */
  marketPrice?: TimeSeries;
  soc: SocData;
  lastFullSocAt?: string | null;
  rebalanceState?: RebalanceState;
  evLoad?: TimeSeries;
  predictionAdjustments?: PredictionAdjustment[];
  priceForecast?: PriceForecastData;
}

// ----------------------------- Plan rows with DESS ----------------------

export interface PlanRowWithDess extends PlanRow {
  dess: DessSlot;
  pvControl?: PvCurtailmentSlot;
}

// ----------------------------- Adaptive learning -------------------------

export interface AdaptiveLearningConfig {
  enabled: boolean;
  mode: 'suggest' | 'auto';
  /** Minimum days of data before calibration is applied */
  minDataDays: number;
}

export type AutoSelectMode = 'suggest' | 'auto';

/** Daily load-predictor strategy auto-selection (see plans/load-strategy-auto-select-plan.md). */
export interface PredictionAutoSelectConfig {
  enabled: boolean;
  /** `suggest` records the winner for the UI; `auto` rewrites historicalPredictor when it clears the margin. */
  mode: AutoSelectMode;
  /** HH:MM local time of the daily run. */
  time: string;
  metric: SelectionMetric;
  /** Hysteresis: a candidate must beat the incumbent by at least this relative %. */
  minImprovement_percent: number;
  /** Backtest window length in full UTC days (14–56). */
  windowDays: number;
}

/** `failed` = the run threw (HA unreachable, scoring error); `error` carries the message. */
export type AutoSelectAction = 'kept' | 'suggested' | 'applied' | 'skipped' | 'failed';
export type AutoSelectTrigger = 'scheduled' | 'catch-up' | 'manual';

/** One persisted auto-select run (ring-buffered in DATA_DIR/prediction-auto-select.json). */
export interface AutoSelectRun {
  at: string;
  trigger: AutoSelectTrigger;
  sensor: string | null;
  windowDays: number;
  metric: SelectionMetric;
  mode: AutoSelectMode;
  minImprovement_percent: number;
  incumbent: StrategyScore | null;
  best: StrategyScore | null;
  improvement_percent: number | null;
  reason: SelectionReason | null;
  action: AutoSelectAction;
  skipReason?: string;
  /** Set when `action` is `failed`. */
  error?: string;
  /** Top eligible scores, ascending by metric (capped for file size). */
  ranking: StrategyScore[];
}

export interface PlanSnapshot {
  planId: string;
  createdAtMs: number;
  initialSoc_percent: number;
  slots: PlanSnapshotSlot[];
  config: PlanSnapshotConfig;
}

export interface PlanSnapshotSlot {
  timestampMs: number;
  predictedSoc_percent: number;
  chargePower_W: number;   // g2b + pv2b
  dischargePower_W: number; // b2l + b2g
  predictedLoad_W: number; // expected load at this slot
  predictedPv_W: number;   // expected PV at this slot
  strategy: number;
  /** Predicted EV SoC (%) at start-of-slot. Present only on EV-active solves. */
  predictedEvSoc_percent?: number;
  /** Planned AC charge power (W) delivered to the EV this slot. Present only on EV-active solves. */
  evChargePower_W?: number;
}

export interface PlanSnapshotConfig {
  chargeEfficiency_percent: number;
  dischargeEfficiency_percent: number;
  inverterEfficiency_percent: number;
  maxChargePower_W: number;
  maxDischargePower_W: number;
  batteryCapacity_Wh: number;
  idleDrain_W: number;
  stepSize_m: number;
}

export interface SocSample {
  timestampMs: number;
  soc_percent: number;
  actualLoad_W?: number;
  actualPv_W?: number;
  /** Actual EV SoC (%) read from the EV SoC sensor at sample time. */
  actualEvSoc_percent?: number;
  /** Whether the EV was plugged in at sample time (confound gate for EV calibration). */
  evPluggedIn?: boolean;
}

/**
 * A manual SoC-register calibration write. Recorded so the efficiency
 * calibrator can skip any SoC-sample pair that straddles the event: a manual
 * recalibration steps the system SoC discontinuously, which would otherwise
 * poison the actual-vs-predicted ratio for that slot.
 */
export interface SocCalibrationEvent {
  timestampMs: number;
  batteryIndex: number;
  entity: string;
  value: number;
}

export interface SlotDeviation {
  timestampMs: number;
  predictedSoc_percent: number;
  actualSoc_percent: number;
  deviation_percent: number;
}

export interface PlanAccuracyReport {
  planId: string;
  createdAtMs: number;
  evaluatedAtMs: number;
  slotsCompared: number;
  meanDeviation_percent: number;
  maxDeviation_percent: number;
  deviations: SlotDeviation[];
}

/** Per-SoC-band prediction accuracy curve: 100 entries indexed by SoC% (0–99). */
export type AccuracyCurve = number[];

/** Per-SoC-band sample counts: 100 entries indexed by SoC% (0–99). */
export type BandSampleCounts = number[];

export interface CalibrationResult {
  /** Per-SoC charge prediction accuracy (100 entries, index = SoC%). Each value is a multiplier, e.g. 0.82 = 82% of predicted charge occurred. */
  chargeCurve: AccuracyCurve;
  /** Per-SoC discharge prediction accuracy (100 entries, index = SoC%). */
  dischargeCurve: AccuracyCurve;
  /** Number of calibration samples per SoC band for charge. */
  chargeSamples: BandSampleCounts;
  /** Number of calibration samples per SoC band for discharge. */
  dischargeSamples: BandSampleCounts;
  /** Aggregate charge prediction accuracy (weighted average). */
  effectiveChargeRate: number;
  /** Aggregate discharge prediction accuracy (weighted average). */
  effectiveDischargeRate: number;
  sampleCount: number;
  confidence: number;             // 0..1
  lastCalibratedMs: number;
}

/**
 * Learned EV charge-acceptance taper. Mirrors {@link CalibrationResult} but for the
 * EV's onboard charger: how much of the predicted (flat-rate) EV charge actually
 * occurred per SoC band, derived from EV SoC history while plugged in. Used to
 * forecast the BMS taper near full so the planner stops assuming a flat rate.
 */
export interface EvCalibrationResult {
  /** Per-SoC EV charge acceptance (100 entries, index = SoC%). 0.40 = 40% of the predicted flat-rate charge occurred. */
  evChargeCurve: AccuracyCurve;
  /** Number of calibration samples per SoC band. */
  evChargeSamples: BandSampleCounts;
  /** Aggregate acceptance (weighted average over bands with data). */
  effectiveChargeRate: number;
  sampleCount: number;
  confidence: number;             // 0..1
  lastCalibratedMs: number;
}

// ----------------------------- Prediction config ------------------------

export interface PredictionValidationWindow {
  start: string;
  end: string;
}

/** Prediction mode for PV forecasting. Replaces the deprecated forecastResolution field. */
export type PvMode = 'hourly' | 'hybrid' | '15min';
export type PvModel = 'clearSkyRatio' | 'robustLinear';

export interface PvPredictionConfig {
  latitude: number;
  longitude: number;
  historyDays: number;
  pvSensor: string;
  pvMode?: PvMode;
  pvModel?: PvModel;
  /** @deprecated Use pvMode instead. 60 → 'hourly', 15 → 'hybrid'. */
  forecastResolution?: 15 | 60;
}

/** Temperature-anchored load predictor (lib/load-predictor-temperature.ts). */
export interface TemperaturePredictor {
  sensor: string;
  lookbackWeeks: number;
  dayFilter: DayFilter;
  bins: number;
}

export interface PredictionConfig {
  sensors: HaSensor[];
  derived: HaDerivedSensor[];
  /**
   * Which predictor feeds the live load forecast. 'temperature' is opt-in
   * only: nothing switches to it automatically (the strategy auto-select
   * tunes the historical predictor only and skips while another type is
   * active), and it falls back to `historicalPredictor` when Open-Meteo or
   * its anchors fail.
   */
  activeType?: 'historical' | 'fixed' | 'temperature';
  historicalPredictor?: { sensor: string; lookbackWeeks: number; dayFilter: DayFilter; aggregation: Aggregation };
  fixedPredictor?: { load_W: number };
  temperaturePredictor?: TemperaturePredictor;
  validationWindow?: PredictionValidationWindow;
  includeRecent?: boolean;
  pvConfig?: PvPredictionConfig;
}

/** PredictionConfig enriched with HA credentials from Settings, passed to prediction services. */
export interface PredictionRunConfig extends PredictionConfig {
  haUrl: string;
  haToken: string;
}
