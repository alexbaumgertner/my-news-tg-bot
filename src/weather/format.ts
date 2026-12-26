import { escapeHtml } from "../digest/format.js";
import type { DayForecast, HourForecast, HourWindow, WindSummary } from "./analyze.js";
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

/** "0,1–2,8": one decimal below 10 mm, none above. */
function formatMm({ min, max }: { min: number; max: number }): string {
  const one = (mm: number): string =>
    mm >= 9.95 ? String(Math.round(mm)) : mm.toFixed(1).replace(".", ",").replace(",0", "");
  return one(min) === one(max) ? one(min) : `${one(min)}–${one(max)}`;
}

const LEGEND = "✅ можно бежать · ▫️ сухо, но ветер · 🌦 дождь не у всех моделей · 🌧 у всех";

function hourIcon(hour: HourForecast, modelCount: number): string {
  if (hour.good) return "✅";
  if (hour.rainModelCount === 0) return "▫️";
  return hour.rainModelCount === modelCount ? "🌧" : "🌦";
}

/** One line for each hour with rain. Dry hours in a row with the same icon share one line. */
export function formatHours(day: DayForecast): string[] {
  const groups: { icon: string; hours: HourForecast[] }[] = [];
  for (const hour of day.hours) {
    const icon = hourIcon(hour, day.modelCount);
    const last = groups[groups.length - 1];
    if (last?.icon === icon && hour.rainModelCount === 0) last.hours.push(hour);
    else groups.push({ icon, hours: [hour] });
  }
  return groups.map(({ icon, hours }) => {
    const start = hours[0]!.hour;
    const time = hours.length === 1 ? pad(start) : `${pad(start)}–${pad(start + hours.length)}`;
    const winds = hours.flatMap((h) => h.windMax ?? []);
    const gusts = hours.flatMap((h) => h.gustMax ?? []);
    const parts = [
      hours[0]!.rainModelCount === 0 ? "сухо" : `${formatMm(hours[0]!.rainMm)} мм`,
      ...(winds.length > 0 ? [`ветер ${Math.round(Math.max(...winds))}`] : []),
      ...(gusts.length > 0 ? [`порывы ${Math.round(Math.max(...gusts))}`] : []),
    ];
    return `${time} ${icon} ${parts.join(", ")}`;
  });
}

function formatRun(day: DayForecast): string {
  if (day.runWindows.length > 0) return formatWindows(day.runWindows);
  return day.chanceWindows.length > 0 ? `нет, шанс ${formatWindows(day.chanceWindows)}` : "нет";
}

/**
 * Build the Telegram HTML message for today and tomorrow: a summary, then the hours.
 * The hours of tomorrow are in a collapsed quote.
 */
export function formatWeatherMessage(
  locationName: string,
  today: DayForecast,
  tomorrow: DayForecast,
): string {
  const todayHours = formatHours(today);
  const tomorrowHours = formatHours(tomorrow);
  return [
    `🌧 ${escapeHtml(locationName)}`,
    ...formatDay("Сегодня", today),
    ...formatDay("Завтра", tomorrow),
    `🏃 Бег: сегодня ${formatRun(today)} · завтра ${formatRun(tomorrow)}`,
    ...(todayHours.length > 0 ? ["", "<b>Сегодня по часам</b>", ...todayHours] : []),
    ...(tomorrowHours.length > 0
      ? [
          "",
          `<blockquote expandable><b>Завтра по часам</b>\n${tomorrowHours.join("\n")}</blockquote>`,
        ]
      : []),
    ...(todayHours.length + tomorrowHours.length > 0 ? [LEGEND] : []),
  ].join("\n");
}
