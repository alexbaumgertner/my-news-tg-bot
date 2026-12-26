import { FORECAST_TIME_ZONE, WEATHER_MODELS } from "./parse.js";

const MAX_BODY_BYTES = 1_000_000;
const TIMEOUT_MS = 20_000;
const BASE_URL = "https://api.open-meteo.com/v1/forecast";

export interface FetchWeatherOptions {
  lat: number;
  lon: number;
  userAgent: string;
  /** Total attempts, the first one included. Default: 3 (the first try and 2 retries). */
  maxAttempts?: number;
  baseDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export function forecastUrl(lat: number, lon: number): string {
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    hourly: "precipitation,wind_speed_10m,wind_gusts_10m,wind_direction_10m",
    wind_speed_unit: "kmh",
    models: WEATHER_MODELS.join(","),
    timezone: FORECAST_TIME_ZONE,
    // The last hour of tomorrow is in the first value of the day after (see parse.ts).
    forecast_days: "3",
  });
  return `${BASE_URL}?${params.toString()}`;
}

/** Read a body as text. Throw when it is larger than `maxBytes`. */
async function readLimited(response: Response, maxBytes: number): Promise<string> {
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    throw new Error("Weather response is too large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Weather response is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Fetch the forecast JSON. Retry with backoff on a network error, 429 or 5xx.
 * Throw after the last attempt.
 */
export async function fetchForecast(options: FetchWeatherOptions): Promise<unknown> {
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const url = forecastUrl(options.lat, options.lon);
  let lastError: Error = new Error("No attempt made");
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let retryable = true;
    try {
      const response = await doFetch(url, {
        headers: { "User-Agent": options.userAgent, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) return JSON.parse(await readLimited(response, MAX_BODY_BYTES));
      lastError = new Error(`Weather API returned HTTP ${response.status}`);
      retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      await response.body?.cancel();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
    if (!retryable) break;
    if (attempt < maxAttempts) await sleep(baseDelayMs * 2 ** (attempt - 1));
  }
  throw lastError;
}
