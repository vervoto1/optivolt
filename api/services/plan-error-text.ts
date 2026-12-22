/**
 * Says in plain words why planning failed. The text ends up in a notification
 * and in GET /status, so it is built only from fixed sentences: the raw error
 * message (which may hold a URL, a token or a file path) is matched against,
 * never copied. The log still has the original error.
 */
import { SolverStatusError } from '../../lib/parse-solution.ts';
import { HttpError } from '../http-errors.ts';

/** Where it went wrong: reading the settings, making the plan, or writing it to the inverter. */
export type PlanStage = 'settings' | 'plan' | 'write';

const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE',
]);

/** A setting named by our own validation, e.g. `maxGridImport_W must be a finite number`. */
const INVALID_SETTING = /^([A-Za-z]\w*(?:\.\w+)*) must /;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : '';
}

/** Why a call to the inverter (Victron MQTT) failed. */
function inverterProblem(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  const message = messageOf(err);
  if (/not authorized|bad user ?name or password/i.test(message)) return 'it refused the login';
  if (typeof code === 'string' && NETWORK_ERROR_CODES.has(code)) return 'it cannot be reached on the network';
  if (/timeout|timed out/i.test(message)) return 'it did not answer in time';
  return 'the add-on log has the details';
}

export function describePlanError(stage: PlanStage, err: unknown): string {
  const message = messageOf(err);
  if (stage === 'write') {
    return `A plan was made but could not be sent to the inverter: ${inverterProblem(err)}.`;
  }
  if (err instanceof SolverStatusError) {
    return `The optimizer found no usable plan (solver status "${err.status}").`;
  }
  if (err instanceof SyntaxError) {
    return stage === 'settings'
      ? 'The settings file is damaged and cannot be read.'
      : 'A stored settings or data file is damaged and cannot be read.';
  }
  if (err instanceof HttpError) {
    const setting = INVALID_SETTING.exec(message);
    if (setting) return `The setting "${setting[1]}" is missing or not valid.`;
    if (message === 'Insufficient future data') return 'There are no electricity prices or forecasts for the coming hours.';
    if (/^Series '\w+' starts after/.test(message)) return 'The electricity prices or the load forecast do not cover the current time.';
    if (message.startsWith('Refusing to write schedule')) {
      return 'The optimizer did not finish in time, so its plan was not sent to the inverter.';
    }
    if (message.startsWith('Failed to read battery SoC')) {
      return `The battery level could not be read from the inverter: ${inverterProblem(err.cause)}.`;
    }
    if (message === 'Victron MQTT returned no battery SoC') return 'The inverter does not report a battery level.';
  }
  if (/^Invalid \w+/.test(message)) return 'The stored prices or forecasts are not valid.';
  return stage === 'settings'
    ? 'The settings could not be read. The add-on log has the details.'
    : 'Something unexpected went wrong while planning. The add-on log has the details.';
}
