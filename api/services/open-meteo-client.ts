/**
 * open-meteo-client.ts
 *
 * Thin HTTP wrapper around the Open-Meteo API.
 * Uses the pure URL builders and response parsers from lib/open-meteo.ts.
 */

import {
  buildArchiveUrl,
  buildForecastUrl,
  buildTemperatureUrl,
  parseIrradianceResponse,
  parseForecastResponse,
  parseTemperatureResponse,
  forecastNullTimes,
  spliceIrradiance,
  EXTENDED_FORECAST_MODEL,
} from '../../lib/open-meteo.ts';
import type { SplicedIrradiance } from '../../lib/open-meteo.ts';
import type { IrradianceRecord } from '../../lib/predict-pv.ts';
import type { TemperatureRecord } from '../../lib/load-predictor-temperature.ts';
import { fetchWithTimeout } from '../../lib/fetch-utils.ts';

const OPEN_METEO_TIMEOUT_MS = 15_000;
/** At every whole quarter of an hour Open-Meteo is busy (503) for a few seconds. */
const EXTENSION_RETRY_WAITS_MS = [1_000, 2_000];
const LAST_EXTENSION_MAX_AGE_MS = 6 * 3600_000;

/** The last good ICON seamless answer, for when the next one doesn't come. */
let lastExtension: { site: string; receivedMs: number; irradiance: SplicedIrradiance } | null = null;

/**
 * Fetch historical irradiance data from the Open-Meteo Archive API.
 */
export async function fetchArchiveIrradiance(
  lat: number,
  lon: number,
  startDate: string,
  endDate: string,
  timeoutMs = OPEN_METEO_TIMEOUT_MS,
): Promise<IrradianceRecord[]> {
  const url = buildArchiveUrl({ latitude: lat, longitude: lon, startDate, endDate });
  const response = await fetchWithTimeout(url, {}, { timeoutMs, label: 'Open-Meteo Archive API request' });

  if (!response.ok) {
    throw new Error(`Open-Meteo Archive API returned status ${response.status}`);
  }

  const data = await response.json();
  return parseIrradianceResponse(data);
}

/**
 * Fetch forecast irradiance data from the Open-Meteo Forecast API.
 */
export async function fetchForecastIrradiance(
  lat: number,
  lon: number,
  model?: string,
  resolution: 15 | 60 = 60,
  timeoutMs = OPEN_METEO_TIMEOUT_MS,
): Promise<IrradianceRecord[]> {
  const url = buildForecastUrl({ latitude: lat, longitude: lon, model, pastDays: 1, forecastDays: 2, resolution });
  const response = await fetchWithTimeout(url, {}, { timeoutMs, label: 'Open-Meteo Forecast API request' });

  if (!response.ok) {
    throw new Error(`Open-Meteo Forecast API returned status ${response.status}`);
  }

  const data = await response.json();
  return parseForecastResponse(data, resolution);
}

async function fetchForecastWithNulls(
  lat: number,
  lon: number,
  model: string | undefined,
  forecastDays: number,
  resolution: 15 | 60,
  timeoutMs: number,
): Promise<SplicedIrradiance> {
  const url = buildForecastUrl({ latitude: lat, longitude: lon, model, pastDays: 1, forecastDays, resolution });
  const response = await fetchWithTimeout(url, {}, { timeoutMs, label: 'Open-Meteo Forecast API request' });

  if (!response.ok) {
    throw new Error(`Open-Meteo Forecast API returned status ${response.status}`);
  }

  const data = await response.json();
  return { records: parseForecastResponse(data, resolution), nullTimes: forecastNullTimes(data, resolution) };
}

export interface ExtendedForecastIrradiance extends SplicedIrradiance {
  /** Set when the ICON seamless request failed. */
  extensionError?: string;
  /** Set when an earlier ICON seamless answer takes its place: when that came in. Without it only ICON D2 was used. */
  extensionReceivedMs?: number;
  /** Set when the first ICON seamless request failed, see fetchExtendedForecastIrradiance(). Never rejects. */
  retryExtension?: () => Promise<ExtendedForecastIrradiance>;
}

/**
 * Forecast irradiance for an extended planning window: ICON D2 (the same
 * request `fetchForecastIrradiance` makes) up to its last non-null value,
 * then ICON seamless (`forecastDays` days) after it. A failed ICON seamless
 * request keeps the ICON D2 records alone and reports `extensionError`; a
 * failed ICON D2 request throws, as it does today. `nullTimes` lists the
 * interval starts left without a radiation value.
 *
 * After a failed ICON seamless request `retryExtension` tries that one again.
 * It is for the caller to call once everything else it needs has come in: as
 * long as the whole forecast can still be started again, a repeat in here would
 * multiply with that. All tries together take no longer than `timeoutMs`,
 * counted from the first one. When they fail too, the last good answer for this
 * site takes its place.
 */
export async function fetchExtendedForecastIrradiance(
  lat: number,
  lon: number,
  resolution: 15 | 60,
  forecastDays: number,
  timeoutMs = OPEN_METEO_TIMEOUT_MS,
): Promise<ExtendedForecastIrradiance> {
  const deadlineMs = Date.now() + timeoutMs;
  const site = `${lat},${lon},${resolution}`;
  const fetchExtension = async (leftMs: number): Promise<SplicedIrradiance> => {
    const irradiance = await fetchForecastWithNulls(lat, lon, EXTENDED_FORECAST_MODEL, forecastDays, resolution, leftMs);
    lastExtension = { site, receivedMs: Date.now(), irradiance };
    return irradiance;
  };

  const [primary, secondary] = await Promise.allSettled([
    fetchForecastWithNulls(lat, lon, undefined, 2, resolution, timeoutMs),
    fetchExtension(timeoutMs),
  ]);
  if (primary.status === 'rejected') throw primary.reason;
  if (secondary.status === 'fulfilled') return spliceIrradiance(primary.value, secondary.value);

  let extensionError = errorText(secondary.reason);
  const retryExtension = async (): Promise<ExtendedForecastIrradiance> => {
    for (const waitMs of EXTENSION_RETRY_WAITS_MS) {
      const leftMs = deadlineMs - Date.now() - waitMs;
      if (leftMs <= 0) break;
      console.warn(`[predict] ICON seamless irradiance failed: ${extensionError}. Retrying in ${waitMs}ms…`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      try {
        return spliceIrradiance(primary.value, await fetchExtension(leftMs));
      } catch (err) {
        extensionError = errorText(err);
      }
    }
    if (lastExtension?.site === site && Date.now() - lastExtension.receivedMs <= LAST_EXTENSION_MAX_AGE_MS) {
      const { irradiance, receivedMs } = lastExtension;
      return { ...spliceIrradiance(primary.value, irradiance), extensionError, extensionReceivedMs: receivedMs };
    }
    return { ...primary.value, extensionError };
  };
  return { ...primary.value, extensionError, retryExtension };
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/**
 * Fetch hourly outside temperature (past + forecast) from the Open-Meteo
 * Forecast API. pastDays is capped at 92 and forecastDays at 16 (API limits);
 * hours older than about 68 days come back null and are dropped by the parser
 * (OPEN_METEO_TEMPERATURE_PAST_DAYS_WITH_DATA).
 */
export async function fetchTemperatureSeries(
  lat: number,
  lon: number,
  pastDays: number,
  forecastDays: number,
  timeoutMs = OPEN_METEO_TIMEOUT_MS,
): Promise<TemperatureRecord[]> {
  const url = buildTemperatureUrl({ latitude: lat, longitude: lon, pastDays, forecastDays });
  const response = await fetchWithTimeout(url, {}, { timeoutMs, label: 'Open-Meteo temperature request' });

  if (!response.ok) {
    throw new Error(`Open-Meteo temperature request returned status ${response.status}`);
  }

  const data = await response.json();
  return parseTemperatureResponse(data);
}
