import { escapeHtml } from "../digest/format.js";
import type { DayForecast, HourWindow, WindSummary } from "./analyze.js";
import { MODEL_LABELS } from "./parse.js";

export const UNAVAILABLE_MESSAGE = "Прогноз погоды недоступен";

const COMPASS = [
  "север",
  "северо-восток",
  "восток",
  "юго-восток",
  "юг",
  "юго-запад",
  "запад",
  "северо-запад",
] as const;

/** The 8-point compass word in Russian for a direction in degrees. The direction is where the wind comes from. */
export function compassWord(degrees: number): string {
  const index = Math.round((((degrees % 360) + 360) % 360) / 45) % 8;
  return COMPASS[index] as string;
}

const pad = (hour: number): string => String(hour).padStart(2, "0");

/** "14–19", or "06–13, 15–21" for several windows. */
export function formatWindows(windows: HourWindow[]): string {
  return windows.map((w) => `${pad(w.start)}–${pad(w.end)}`).join(", ");
}

/** "10–14", or "12" when both numbers round to the same value. */
export function formatRange(min: number, max: number): string {
  const lo = Math.round(min);
  const hi = Math.round(max);
  return lo === hi ? String(lo) : `${lo}–${hi}`;
}

function formatAmount(day: DayForecast): string {
  const { min, max } = day.amountMm;
  if (Math.round(max) === 0) return "до 1 мм";
  return `~${formatRange(min, max)} мм`;
}

function formatWind(wind: WindSummary): string {
  const directions = [...new Set(wind.directions.map(compassWord))];
  const parts = [`ветер до ${formatRange(wind.speedMin, wind.speedMax)} км/ч`];
  if (wind.gusts) parts.push(`порывы до ${formatRange(wind.gusts.min, wind.gusts.max)}`);
  if (directions.length > 0) parts.push(directions.join("/"));
  return parts.join(", ");
}

function formatDay(label: string, day: DayForecast): string[] {
  let head: string;
  if (day.verdict === "dry") {
    head = `${label}: сухо`;
  } else {
    const verdict = day.verdict === "rain" ? "дождь" : "возможен дождь";
    head =
      `${label}: ${verdict} ${formatWindows(day.rainWindows)}, ${formatAmount(day)}` +
      (day.agree ? ", модели согласны" : ", модели расходятся");
  }
  const lines = [head];
  if (day.wind) lines.push(`  ${formatWind(day.wind)}`);
  if (!day.agree) {
    lines.push(`  Дождь видит: ${day.rainModels.map((m) => MODEL_LABELS[m]).join(", ")}`);
  }
  return lines;
}

/** Build the Telegram HTML message for today and tomorrow. */
export function formatWeatherMessage(
  locationName: string,
  today: DayForecast,
  tomorrow: DayForecast,
): string {
  const run = (day: DayForecast): string =>
    day.runWindows.length > 0 ? formatWindows(day.runWindows) : "нет";
  return [
    `🌧 ${escapeHtml(locationName)}`,
    ...formatDay("Сегодня", today),
    ...formatDay("Завтра", tomorrow),
    `🏃 Бег: сегодня ${run(today)} · завтра ${run(tomorrow)}`,
  ].join("\n");
}
