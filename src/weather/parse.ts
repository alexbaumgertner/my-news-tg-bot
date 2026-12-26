import { z } from "zod";

/** The models that the forecast asks for, in display order. */
export const WEATHER_MODELS = ["ecmwf_ifs025", "icon_seamless", "gfs_seamless"] as const;
export type WeatherModel = (typeof WEATHER_MODELS)[number];

export const MODEL_LABELS: Record<WeatherModel, string> = {
  ecmwf_ifs025: "ECMWF",
  icon_seamless: "ICON",
  gfs_seamless: "GFS",
};

export const FORECAST_TIME_ZONE = "Europe/Istanbul";

/**
 * One hour of one model: the hour that starts at `time`. A value is null when the model has no data for the hour.
 */
export interface HourPoint {
  /** Local time, for example "2026-12-13T14:00". */
  time: string;
  precipitation: number | null;
  windSpeed: number | null;
  windGusts: number | null;
  windDirection: number | null;
}

export interface ModelForecast {
  model: WeatherModel;
  hours: HourPoint[];
}

const numberArray = z.array(z.number().nullable());

const responseSchema = z.object({
  hourly: z.object({ time: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)) }).loose(),
});

function column(source: Record<string, unknown>, key: string, length: number): (number | null)[] {
  const parsed = numberArray.safeParse(source[key]);
  if (!parsed.success || parsed.data.length !== length) return Array<null>(length).fill(null);
  return parsed.data.map((value) => (Number.isFinite(value) ? value : null));
}

/**
 * Open-Meteo gives precipitation and gusts for the hour BEFORE the timestamp: the value at
 * 15:00 is the rain from 14:00 to 15:00. Move them back, so index 14 holds the hour 14–15.
 */
function fromPrecedingHour(values: (number | null)[]): (number | null)[] {
  return [...values.slice(1), null];
}

/**
 * Parse an Open-Meteo response for several models. Fields carry the model name as a suffix,
 * for example `precipitation_ecmwf_ifs025`. A model without any precipitation value is
 * dropped. Throws when the response has an invalid shape or no usable model.
 */
export function parseForecast(json: unknown): ModelForecast[] {
  const parsed = responseSchema.safeParse(json);
  if (!parsed.success) throw new Error("Weather response has an unexpected shape");
  const { hourly } = parsed.data;
  const length = hourly.time.length;
  const forecasts: ModelForecast[] = [];
  for (const model of WEATHER_MODELS) {
    const precipitation = fromPrecedingHour(column(hourly, `precipitation_${model}`, length));
    if (precipitation.every((value) => value === null)) continue;
    const speed = column(hourly, `wind_speed_10m_${model}`, length);
    const gusts = fromPrecedingHour(column(hourly, `wind_gusts_10m_${model}`, length));
    const direction = column(hourly, `wind_direction_10m_${model}`, length);
    const hours = hourly.time.map((time, i): HourPoint => ({
      time,
      precipitation: precipitation[i] ?? null,
      windSpeed: speed[i] ?? null,
      windGusts: gusts[i] ?? null,
      windDirection: direction[i] ?? null,
    }));
    forecasts.push({ model, hours });
  }
  if (forecasts.length === 0) throw new Error("Weather response has no usable model");
  return forecasts;
}
