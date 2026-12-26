import { config as loadDotenv } from "dotenv";
import { parseEnv } from "./config.js";
import { withRetry } from "./digest/retry.js";
import { createGrammySender } from "./digest/sender.js";
import { createLogger } from "./logger.js";
import { parseRunHours } from "./weather/analyze.js";
import { fetchForecast } from "./weather/fetch.js";
import { runWeather } from "./weather/run.js";

/** Send the weather message to the owner and exit. It does not use the database or the pipeline lock. */
async function main(): Promise<number> {
  loadDotenv({ quiet: true });
  const env = parseEnv({ ...process.env });
  const logger = createLogger({ nodeEnv: env.NODE_ENV, level: env.LOG_LEVEL });
  const { WEATHER_LAT: lat, WEATHER_LON: lon } = env;
  if (lat === undefined || lon === undefined) {
    logger.warn("WEATHER_LAT or WEATHER_LON is not set. No weather message is sent.");
    return 0;
  }
  const runHours = parseRunHours(env.WEATHER_RUN_HOURS);
  try {
    const status = await runWeather({
      fetchForecast: () => fetchForecast({ lat, lon, userAgent: env.HTTP_USER_AGENT }),
      sender: withRetry(createGrammySender(env.TELEGRAM_BOT_TOKEN), logger),
      // A private chat has the same id as the user.
      chatId: env.TELEGRAM_OWNER_ID,
      locationName: env.WEATHER_LOCATION_NAME,
      thresholds: {
        rainThresholdMm: env.WEATHER_RAIN_THRESHOLD_MM,
        windRunMaxKmh: env.WEATHER_WIND_RUN_MAX_KMH,
        gustRunMaxKmh: env.WEATHER_GUST_RUN_MAX_KMH,
        runStartHour: runHours.start,
        runEndHour: runHours.end,
      },
      logger,
    });
    logger.info({ status }, "Weather run finished");
    return 0;
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Weather message could not be sent",
    );
    return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
