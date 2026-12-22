import { describe, expect, it } from 'vitest';
import { describePlanError } from '../../../api/services/plan-error-text.ts';
import { HttpError } from '../../../api/http-errors.ts';
import { SolverStatusError } from '../../../lib/parse-solution.ts';

const coded = (code) => Object.assign(new Error(`connect ${code} mqtts://user:hunter2@192.0.2.10:8883`), { code });
const socError = (cause) => new HttpError(503, 'Failed to read battery SoC from Victron MQTT', { cause });
const UNEXPECTED = 'Something unexpected went wrong while planning. The add-on log has the details.';

describe('describePlanError', () => {
  it.each([
    ['plan', new HttpError(422, 'Insufficient future data'), 'There are no electricity prices or forecasts for the coming hours.'],
    ['plan', new HttpError(422, "Series 'importPrice' starts after the plan window begins"), 'The electricity prices or the load forecast do not cover the current time.'],
    ['plan', new SolverStatusError('Infeasible'), 'The optimizer found no usable plan (solver status "Infeasible").'],
    ['plan', new HttpError(503, 'Refusing to write schedule to Victron: solver did not reach an optimal solution'), 'The optimizer did not finish in time, so its plan was not sent to the inverter.'],
    ['plan', new HttpError(503, 'Victron MQTT returned no battery SoC'), 'The inverter does not report a battery level.'],
    ['plan', socError(coded('ECONNREFUSED')), 'The battery level could not be read from the inverter: it cannot be reached on the network.'],
    ['plan', socError(new Error('Timeout after 5000ms waiting for N/+/system/0/Serial')), 'The battery level could not be read from the inverter: it did not answer in time.'],
    ['plan', socError(new Error('Connection refused: Not authorized')), 'The battery level could not be read from the inverter: it refused the login.'],
    ['plan', socError(undefined), 'The battery level could not be read from the inverter: the add-on log has the details.'],
    ['plan', new HttpError(400, 'autoCalculate.enabled must be a boolean'), 'The setting "autoCalculate.enabled" is missing or not valid.'],
    ['plan', new Error("Invalid load: 'start' is not a valid timestamp (secret-1234)"), 'The stored prices or forecasts are not valid.'],
    ['plan', new SyntaxError('Unexpected token s in JSON'), 'A stored settings or data file is damaged and cannot be read.'],
    ['plan', new HttpError(500, 'whatever'), UNEXPECTED],
    ['plan', 'a string', UNEXPECTED],
    ['plan', null, UNEXPECTED],
    ['settings', new SyntaxError('Unexpected token s in JSON'), 'The settings file is damaged and cannot be read.'],
    ['settings', new Error('EACCES: permission denied'), 'The settings could not be read. The add-on log has the details.'],
    ['write', coded('EHOSTUNREACH'), 'A plan was made but could not be sent to the inverter: it cannot be reached on the network.'],
    ['write', null, 'A plan was made but could not be sent to the inverter: the add-on log has the details.'],
  ])('%s: %s', (stage, err, text) => {
    expect(describePlanError(stage, err)).toBe(text);
  });

  it.each(['settings', 'plan', 'write'])('never copies a token, URL or stack trace from an error (%s)', (stage) => {
    const secret = 'https://user:hunter2@ha.test/api?token=eyJhbGciOi';
    const errors = [
      new Error(secret), new TypeError(`fetch failed ${secret}`), new SyntaxError(secret), coded('ECONNREFUSED'),
      new HttpError(400, `${secret} must be a URL`), new HttpError(503, `Failed to read battery SoC ${secret}`, { cause: new Error(secret) }),
      new Error(`Invalid load: ${secret}`), Object.assign(new Error('x'), { message: new Error(secret).stack }),
    ];
    for (const err of errors) {
      expect(describePlanError(stage, err)).not.toMatch(/hunter2|eyJ|:\/\/|\bat .*:\d+/);
    }
  });
});
