import type { Logger } from "pino";
import type { MessageSender } from "../digest/run.js";
import { addDays, analyzeDay, localNow, type WeatherThresholds } from "./analyze.js";
import { formatWeatherMessage, UNAVAILABLE_MESSAGE } from "./format.js";
import { FORECAST_TIME_ZONE, parseForecast } from "./parse.js";

export interface WeatherRunOptions {
  /** Returns the raw forecast JSON. Throws on failure, after its own retries. */
  fetchForecast: () => Promise<unknown>;
  sender: MessageSender;
  chatId: number;
  locationName: string;
  thresholds: WeatherThresholds;
  logger: Logger;
  now?: Date;
}

/** Build the message text from a raw forecast. Throws when the forecast is invalid. */
export function buildWeatherMessage(
  json: unknown,
  locationName: string,
  thresholds: WeatherThresholds,
  now: Date,
): string {
  const forecasts = parseForecast(json);
  const nowLocal = localNow(now, FORECAST_TIME_ZONE);
  const today = nowLocal.slice(0, 10);
  return formatWeatherMessage(
    locationName,
    analyzeDay(forecasts, today, nowLocal, thresholds),
    analyzeDay(forecasts, addDays(today, 1), nowLocal, thresholds),
  );
}

/**
 * Fetch the forecast and send one message. On a forecast failure, send the "unavailable"
 * message and log the error. Returns "sent" or "unavailable". Throws only when Telegram fails.
 */
export async function runWeather(options: WeatherRunOptions): Promise<"sent" | "unavailable"> {
  const { sender, chatId, logger } = options;
  let text: string;
  let status: "sent" | "unavailable" = "sent";
  try {
    text = buildWeatherMessage(
      await options.fetchForecast(),
      options.locationName,
      options.thresholds,
      options.now ?? new Date(),
    );
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Weather forecast failed",
    );
    text = UNAVAILABLE_MESSAGE;
    status = "unavailable";
  }
  await sender.send(chatId, text);
  return status;
}
