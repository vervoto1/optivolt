export const MppOperationMode = {
  off: 0,
  voltageCurrentLimited: 1,
  mpptActive: 2,
  notAvailable: 255,
} as const;

export type MppOperationModeId =
  | 'off'
  | 'voltage_current_limited'
  | 'mppt_active'
  | 'not_available'
  | 'unknown';

export type ShoreOptimizerSlotMode = 'grid_charge' | 'discharge' | 'idle' | 'unknown';

export interface MppOperationModeState {
  id: MppOperationModeId;
  display: string;
  rawValue: unknown;
}

export interface ShoreOptimizerDecisionConfig {
  stepA: number;
  minShoreA: number;
  maxShoreA: number;
  minChargingPowerW: number;
}

/** Readings are null when they are missing or stale. */
export interface ShoreOptimizerDecisionInput {
  enabled: boolean;
  /** Every reading is present and fresh: needed for a step, not for giving the limit back. */
  stateFresh: boolean;
  gateOnDessSchedule: boolean;
  slotMode: ShoreOptimizerSlotMode;
  currentShoreA: number | null;
  batteryPowerW: number | null;
  mppOperationMode: unknown;
  /** PV curtailment holds the panels off, so there is no PV to make room for. */
  pvCurtailed?: boolean;
  /** A step down was made a moment ago: do not probe upward yet. */
  holdUp?: boolean;
  config: ShoreOptimizerDecisionConfig;
}

/** Why the limit goes straight back to the maximum. */
export type ShoreReleaseReason = 'not_grid_charge_slot' | 'solar_charger_off' | 'pv_curtailment_active';

export type ShoreOptimizerBlockReason =
  | 'disabled'
  | 'stale_state'
  | 'missing_current_shore'
  | 'battery_not_charging'
  | 'dess_not_grid_charge'
  | 'mppt_idle'
  | 'pv_curtailment_active'
  | 'hold_after_step_down'
  | 'unchanged';

export type ShoreOptimizerDecision =
  | {
    shouldWrite: false;
    reason: ShoreOptimizerBlockReason;
    oldA: number | null;
    newA: number | null;
    mpptState: MppOperationModeState;
  }
  | {
    shouldWrite: true;
    /** Why the whole limit is given back; null for a single step. */
    release: ShoreReleaseReason | null;
    oldA: number;
    newA: number;
    mpptState: MppOperationModeState;
  };

const ABSOLUTE_MAX_SHORE_A = 25;
const DEFAULT_STEP_A = 0.5;
const CURRENT_STEP_A = 0.1;
/** Half the register's resolution: closer than this is the same value. */
const SAME_VALUE_A = CURRENT_STEP_A / 2;

export function normalizeMppOperationMode(value: unknown): MppOperationModeState {
  const rawValue = value;
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : value;
  const numeric = typeof normalized === 'number'
    ? normalized
    : typeof normalized === 'string' && normalized !== ''
      ? Number(normalized)
      : NaN;

  if (numeric === MppOperationMode.off || normalized === 'off') {
    return { id: 'off', display: 'Off', rawValue };
  }
  if (
    numeric === MppOperationMode.voltageCurrentLimited
    || normalized === 'voltage_current_limited'
    || normalized === 'voltage/current limited'
  ) {
    return { id: 'voltage_current_limited', display: 'Voltage/current limited', rawValue };
  }
  if (
    numeric === MppOperationMode.mpptActive
    || normalized === 'mppt_active'
    || normalized === 'mppt active'
  ) {
    return { id: 'mppt_active', display: 'MPPT active', rawValue };
  }
  if (numeric === MppOperationMode.notAvailable || normalized === 'not_available') {
    return { id: 'not_available', display: 'Not available', rawValue };
  }

  return { id: 'unknown', display: 'Unknown', rawValue };
}

/**
 * The grid input limit is only held down to make room for PV during a grid-charge
 * slot. Whenever that reason is gone the limit goes straight back to `maxShoreA`;
 * otherwise it moves one step at a time.
 */
export function decideShoreCurrent(input: ShoreOptimizerDecisionInput): ShoreOptimizerDecision {
  const mpptState = normalizeMppOperationMode(input.mppOperationMode);
  const oldA = Number.isFinite(input.currentShoreA) ? Number(input.currentShoreA) : null;

  if (!input.enabled) {
    return blocked('disabled', oldA, mpptState);
  }
  if (oldA == null) {
    return blocked(input.stateFresh ? 'missing_current_shore' : 'stale_state', oldA, mpptState);
  }

  // Giving back needs the register reading only: a dead battery or MPPT reading must
  // not keep the limit down.
  const limits = normalizeShoreLimits(input.config);
  const outsideSlot = input.gateOnDessSchedule && input.slotMode !== 'grid_charge';
  const release = releaseReason(outsideSlot, input.pvCurtailed ?? false, mpptState);
  if (release && isBelowLimit(oldA, limits.maxShoreA)) {
    return { shouldWrite: true, release, oldA, newA: limits.maxShoreA, mpptState };
  }

  if (input.pvCurtailed) {
    return blocked('pv_curtailment_active', oldA, mpptState);
  }
  if (!input.stateFresh) {
    return blocked('stale_state', oldA, mpptState);
  }
  if (outsideSlot) {
    return blocked('dess_not_grid_charge', oldA, mpptState);
  }
  if (mpptState.id !== 'voltage_current_limited' && mpptState.id !== 'mppt_active') {
    return blocked('mppt_idle', oldA, mpptState);
  }

  const stepDown = mpptState.id === 'voltage_current_limited';
  // Only for a step down: a limit that is already low can be why the battery does not
  // charge, so it must not block the way back up.
  const minChargingPowerW = finiteOr(input.config.minChargingPowerW, 0);
  if (stepDown && (!Number.isFinite(input.batteryPowerW) || Number(input.batteryPowerW) < minChargingPowerW)) {
    return blocked('battery_not_charging', oldA, mpptState);
  }
  if (!stepDown && input.holdUp) {
    return blocked('hold_after_step_down', oldA, mpptState);
  }

  const candidate = roundToCurrentStep(oldA + (stepDown ? -1 : 1) * limits.stepA);
  const newA = clamp(candidate, limits.minShoreA, limits.maxShoreA);

  if (Math.abs(newA - oldA) < SAME_VALUE_A) {
    return blocked('unchanged', oldA, mpptState, newA);
  }

  return { shouldWrite: true, release: null, oldA, newA, mpptState };
}

function releaseReason(
  outsideSlot: boolean,
  pvCurtailed: boolean,
  mpptState: MppOperationModeState,
): ShoreReleaseReason | null {
  if (pvCurtailed) return 'pv_curtailment_active';
  if (outsideSlot) return 'not_grid_charge_slot';
  if (mpptState.id === 'off' || mpptState.id === 'not_available') return 'solar_charger_off';
  return null;
}

/** Whether a register reading is really below `limitA`, not just rounded differently. */
export function isBelowLimit(readingA: number, limitA: number): boolean {
  return readingA <= limitA - SAME_VALUE_A;
}

export function normalizeShoreLimits(config: ShoreOptimizerDecisionConfig): {
  stepA: number;
  minShoreA: number;
  maxShoreA: number;
} {
  let minShoreA = clamp(finiteOr(config.minShoreA, 0), 0, ABSOLUTE_MAX_SHORE_A);
  let maxShoreA = clamp(finiteOr(config.maxShoreA, ABSOLUTE_MAX_SHORE_A), 0, ABSOLUTE_MAX_SHORE_A);
  if (maxShoreA < minShoreA) {
    [minShoreA, maxShoreA] = [maxShoreA, minShoreA];
  }

  return {
    stepA: Math.max(CURRENT_STEP_A, finiteOr(config.stepA, DEFAULT_STEP_A)),
    minShoreA,
    maxShoreA,
  };
}

function blocked(
  reason: ShoreOptimizerBlockReason,
  oldA: number | null,
  mpptState: MppOperationModeState,
  newA: number | null = null,
): ShoreOptimizerDecision {
  return { shouldWrite: false, reason, oldA, newA, mpptState };
}

function finiteOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function roundToCurrentStep(value: number): number {
  return Number((Math.round(value / CURRENT_STEP_A) * CURRENT_STEP_A).toFixed(1));
}
