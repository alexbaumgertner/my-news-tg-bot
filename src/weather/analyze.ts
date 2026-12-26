import type { HourPoint, ModelForecast, WeatherModel } from "./parse.js";

export interface WeatherThresholds {
  rainThresholdMm: number;
  windRunMaxKmh: number;
  gustRunMaxKmh: number;
  /** First hour in which a run is allowed. */
  runStartHour: number;
  /** End hour, exclusive. */
  runEndHour: number;
}

/** Consecutive hours. `end` is exclusive: the window 14–19 holds the hours 14 to 18. */
export interface HourWindow {
  start: number;
  end: number;
}

export type Verdict = "rain" | "maybe" | "dry";

export interface WindSummary {
  speedMin: number;
  speedMax: number;
  /** Null when no model has gust data. */
  gusts: { min: number; max: number } | null;
  /** Directions in degrees, one for each model, at the hour of its maximum mean wind. */
  directions: number[];
}

export interface HourForecast {
  hour: number;
  /** How many models see rain in this hour. */
  rainModelCount: number;
  /** Min and max precipitation over the models, in mm. */
  rainMm: { min: number; max: number };
  /** The highest value over the models. Null when no model has data. */
  windMax: number | null;
  gustMax: number | null;
  /** No model has rain and every model is inside the wind limits. */
  good: boolean;
}

export interface DayForecast {
  /** "2026-12-13" */
  date: string;
  verdict: Verdict;
  agree: boolean;
  /** The models that see rain, in display order. */
  rainModels: WeatherModel[];
  modelCount: number;
  rainWindows: HourWindow[];
  /** Min and max of the daily sums over the models, in mm. */
  amountMm: { min: number; max: number };
  /** Null when no hour of the run hours is left or no model has wind data. */
  wind: WindSummary | null;
  /** The hours of the run hours that are not past. */
  hours: HourForecast[];
  /** At most 3, the longest first. */
  runWindows: HourWindow[];
  /** Hours with good wind in which some models see rain and some do not. At most 3. */
  chanceWindows: HourWindow[];
}

const hourOf = (point: HourPoint): number => Number(point.time.slice(11, 13));
const dateOf = (point: HourPoint): string => point.time.slice(0, 10);

/** Parse "06-21" into the start hour and the exclusive end hour. */
export function parseRunHours(value: string): { start: number; end: number } {
  const [start, end] = value.split("-").map(Number) as [number, number];
  return { start, end };
}

/** Merge hours into windows of consecutive hours. The input need not be sorted or unique. */
export function mergeHours(hours: Iterable<number>): HourWindow[] {
  const sorted = [...new Set(hours)].sort((a, b) => a - b);
  const windows: HourWindow[] = [];
  for (const hour of sorted) {
    const last = windows[windows.length - 1];
    if (last && last.end === hour) last.end = hour + 1;
    else windows.push({ start: hour, end: hour + 1 });
  }
  return windows;
}

/** Take at most `limit` windows, the longest first. Equal lengths keep the time order. */
export function longestWindows(windows: HourWindow[], limit = 3): HourWindow[] {
  return [...windows]
    .sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start)
    .slice(0, limit);
}

/**
 * Analyze one day. `nowLocal` is the local time of the run in the form "2026-12-13T07:00".
 * A model without precipitation data for every hour of the day is skipped: an unknown hour is not a dry hour. Throws when no model is left.
 * An hour of today before the current hour is past and is skipped for wind and running.
 */
export function analyzeDay(
  forecasts: ModelForecast[],
  date: string,
  nowLocal: string,
  thresholds: WeatherThresholds,
): DayForecast {
  const nowHour = nowLocal.slice(0, 13);
  const isPast = (point: HourPoint): boolean => point.time.slice(0, 13) < nowHour;
  const inRunHours = (point: HourPoint): boolean =>
    hourOf(point) >= thresholds.runStartHour && hourOf(point) < thresholds.runEndHour;

  const perModel = forecasts.flatMap((forecast) => {
    const dayHours = forecast.hours.filter((point) => dateOf(point) === date);
    if (dayHours.length === 0 || dayHours.some((p) => p.precipitation === null)) return [];
    const rainHours = dayHours
      .filter((point) => (point.precipitation ?? 0) >= thresholds.rainThresholdMm)
      .map(hourOf);
    const sum = dayHours.reduce((total, point) => total + (point.precipitation ?? 0), 0);
    return [{ forecast, dayHours, rainHours, sum }];
  });
  if (perModel.length === 0) throw new Error(`Weather response has no data for ${date}`);

  const rainModels = perModel.filter((m) => m.rainHours.length > 0).map((m) => m.forecast.model);
  const modelCount = perModel.length;
  const verdict: Verdict =
    rainModels.length === 0 ? "dry" : rainModels.length === modelCount ? "rain" : "maybe";
  const sums = perModel.map((m) => m.sum);

  // Wind: the hours of the run hours that are not past, for each model.
  const windStats = perModel.flatMap((m) => {
    const hours = m.dayHours.filter((p) => inRunHours(p) && !isPast(p));
    let best: HourPoint | null = null;
    let gustMax: number | null = null;
    for (const point of hours) {
      if (point.windSpeed !== null && (best === null || point.windSpeed > (best.windSpeed ?? 0))) {
        best = point;
      }
      if (point.windGusts !== null && (gustMax === null || point.windGusts > gustMax)) {
        gustMax = point.windGusts;
      }
    }
    if (best === null || best.windSpeed === null) return [];
    return [{ speed: best.windSpeed, gust: gustMax, direction: best.windDirection }];
  });
  const gusts = windStats.flatMap((w) => (w.gust === null ? [] : [w.gust]));
  const speeds = windStats.map((w) => w.speed);
  const wind: WindSummary | null =
    windStats.length === 0
      ? null
      : {
          speedMin: Math.min(...speeds),
          speedMax: Math.max(...speeds),
          gusts: gusts.length > 0 ? { min: Math.min(...gusts), max: Math.max(...gusts) } : null,
          directions: windStats.flatMap((w) => (w.direction === null ? [] : [w.direction])),
        };

  // Hour by hour. For running, an hour is good when every model has data for it and passes every limit.
  const hourMaps = perModel.map((m) => new Map(m.dayHours.map((p) => [hourOf(p), p])));
  const hours: HourForecast[] = [];
  const chanceHours: number[] = [];
  for (let hour = thresholds.runStartHour; hour < thresholds.runEndHour; hour++) {
    const points = hourMaps.flatMap((map) => map.get(hour) ?? []);
    if (points.length < hourMaps.length || points.some(isPast)) continue;
    const rain = points.map((p) => p.precipitation ?? 0);
    const rainModelCount = rain.filter((mm) => mm >= thresholds.rainThresholdMm).length;
    const winds = points.flatMap((p) => p.windSpeed ?? []);
    const hourGusts = points.flatMap((p) => p.windGusts ?? []);
    const windOk =
      winds.length === points.length &&
      hourGusts.length === points.length &&
      Math.max(...winds) <= thresholds.windRunMaxKmh &&
      Math.max(...hourGusts) <= thresholds.gustRunMaxKmh;
    hours.push({
      hour,
      rainModelCount,
      rainMm: { min: Math.min(...rain), max: Math.max(...rain) },
      windMax: winds.length > 0 ? Math.max(...winds) : null,
      gustMax: hourGusts.length > 0 ? Math.max(...hourGusts) : null,
      good: windOk && rainModelCount === 0,
    });
    if (windOk && rainModelCount > 0 && rainModelCount < points.length) chanceHours.push(hour);
  }

  return {
    date,
    verdict,
    agree: rainModels.length === 0 || rainModels.length === modelCount,
    rainModels,
    modelCount,
    rainWindows: mergeHours(perModel.flatMap((m) => m.rainHours)),
    amountMm: { min: Math.min(...sums), max: Math.max(...sums) },
    wind,
    hours,
    runWindows: longestWindows(mergeHours(hours.filter((h) => h.good).map((h) => h.hour))),
    chanceWindows: longestWindows(mergeHours(chanceHours)),
  };
}

/** The local date and hour of an instant in a time zone, as "2026-12-13T07:00". */
export function localNow(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:00`;
}

/** Add days to a "YYYY-MM-DD" date. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
