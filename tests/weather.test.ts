import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { pino } from "pino";
import { parseEnv } from "../src/config.js";
import {
  addDays,
  analyzeDay,
  localNow,
  longestWindows,
  mergeHours,
  parseRunHours,
  type WeatherThresholds,
} from "../src/weather/analyze.js";
import { fetchForecast, forecastUrl } from "../src/weather/fetch.js";
import { compassWord, formatRange, UNAVAILABLE_MESSAGE } from "../src/weather/format.js";
import { parseForecast } from "../src/weather/parse.js";
import { buildWeatherMessage, runWeather } from "../src/weather/run.js";

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "weather", name), "utf8"));

const thresholds: WeatherThresholds = {
  rainThresholdMm: 0.2,
  windRunMaxKmh: 15,
  gustRunMaxKmh: 30,
  runStartHour: 6,
  runEndHour: 21,
};
const TODAY = "2026-12-13";
const TOMORROW = "2026-12-14";
// 07:00 in Istanbul (UTC+3).
const NOW = new Date("2026-12-13T04:00:00Z");
const NOW_LOCAL = "2026-12-13T07:00";

describe("parseForecast", () => {
  it("reads every model by its suffix", () => {
    const forecasts = parseForecast(fixture("all-rain.json"));
    expect(forecasts.map((f) => f.model)).toEqual([
      "ecmwf_ifs025",
      "icon_seamless",
      "gfs_seamless",
    ]);
    expect(forecasts[0]?.hours).toHaveLength(72);
  });

  it("moves precipitation and gusts back to the hour in which they happen", () => {
    const json = fixture("all-dry.json") as { hourly: Record<string, number[]> };
    // The API value at 15:00 is for 14:00–15:00. The wind speed is for 15:00 itself.
    json.hourly["precipitation_ecmwf_ifs025"]![15] = 7;
    json.hourly["wind_gusts_10m_ecmwf_ifs025"]![15] = 77;
    json.hourly["wind_speed_10m_ecmwf_ifs025"]![15] = 55;
    const hours = parseForecast(json)[0]!.hours;
    expect(hours[14]).toMatchObject({ precipitation: 7, windGusts: 77 });
    expect(hours[15]).toMatchObject({ windSpeed: 55 });
    expect(hours[15]!.precipitation).toBe(0);
  });

  it("drops a model that is missing or has only nulls", () => {
    expect(parseForecast(fixture("missing-model.json")).map((f) => f.model)).toEqual([
      "ecmwf_ifs025",
      "gfs_seamless",
    ]);
    const json = fixture("all-rain.json") as { hourly: Record<string, unknown[]> };
    json.hourly["precipitation_icon_seamless"] = json.hourly["time"]!.map(() => null);
    expect(parseForecast(json).map((f) => f.model)).not.toContain("icon_seamless");
  });

  it("treats null values as no data in the wind columns", () => {
    const json = fixture("all-rain.json") as { hourly: Record<string, (number | null)[]> };
    json.hourly["wind_speed_10m_gfs_seamless"] = json.hourly["time"]!.map(() => null);
    const gfs = parseForecast(json).find((f) => f.model === "gfs_seamless")!;
    expect(gfs.hours[0]?.windSpeed).toBeNull();
    const day = analyzeDay([gfs], TODAY, NOW_LOCAL, thresholds);
    expect(day.amountMm.max).toBe(4);
  });

  it("throws on an invalid shape or when no model is usable", () => {
    expect(() => parseForecast({})).toThrow();
    expect(() => parseForecast({ hourly: { time: [] } })).toThrow(/usable/);
  });
});

describe("windows", () => {
  it("merges consecutive hours", () => {
    expect(mergeHours([15, 14, 14, 16, 20])).toEqual([
      { start: 14, end: 17 },
      { start: 20, end: 21 },
    ]);
    expect(mergeHours([])).toEqual([]);
  });

  it("keeps the 3 longest windows, the longest first", () => {
    const windows = mergeHours([6, 8, 9, 10, 12, 13, 15, 16, 17, 18]);
    expect(longestWindows(windows)).toEqual([
      { start: 15, end: 19 },
      { start: 8, end: 11 },
      { start: 12, end: 14 },
    ]);
  });
});

describe("analyzeDay", () => {
  it("says rain when all models have rain", () => {
    const day = analyzeDay(parseForecast(fixture("all-rain.json")), TODAY, NOW_LOCAL, thresholds);
    expect(day.verdict).toBe("rain");
    expect(day.agree).toBe(true);
    expect(day.rainWindows).toEqual([{ start: 14, end: 19 }]);
    expect(day.amountMm).toEqual({ min: 4, max: 12 });
    expect(day.wind).toMatchObject({ speedMin: 18, speedMax: 22, gusts: { min: 35, max: 40 } });
    expect(day.runWindows).toEqual([
      { start: 7, end: 14 },
      { start: 19, end: 21 },
    ]);
  });

  it("says dry when no model has rain", () => {
    const day = analyzeDay(parseForecast(fixture("all-dry.json")), TOMORROW, NOW_LOCAL, thresholds);
    expect(day.verdict).toBe("dry");
    expect(day.agree).toBe(true);
    expect(day.runWindows).toEqual([{ start: 6, end: 21 }]);
  });

  it("says maybe and lists the models when they disagree", () => {
    const day = analyzeDay(parseForecast(fixture("disagree.json")), TODAY, NOW_LOCAL, thresholds);
    expect(day.verdict).toBe("maybe");
    expect(day.agree).toBe(false);
    expect(day.rainModels).toEqual(["ecmwf_ifs025", "icon_seamless"]);
    // The union of 10–13 and 12–15.
    expect(day.rainWindows).toEqual([{ start: 10, end: 15 }]);
  });

  it("works with fewer models", () => {
    const day = analyzeDay(
      parseForecast(fixture("missing-model.json")),
      TODAY,
      NOW_LOCAL,
      thresholds,
    );
    expect(day.modelCount).toBe(2);
    expect(day.verdict).toBe("dry");
  });

  it("skips a model without data for the day instead of calling it dry", () => {
    const forecasts = parseForecast(fixture("all-rain.json"));
    for (const p of forecasts[0]!.hours) p.precipitation = null;
    const day = analyzeDay(forecasts, TODAY, NOW_LOCAL, thresholds);
    expect(day.modelCount).toBe(2);
    expect(day.verdict).toBe("rain");
    for (const f of forecasts) for (const p of f.hours) p.precipitation = null;
    expect(() => analyzeDay(forecasts, TODAY, NOW_LOCAL, thresholds)).toThrow(/no data/);
  });

  it("skips a model with one unknown hour of rain", () => {
    const forecasts = parseForecast(fixture("all-dry.json"));
    forecasts[0]!.hours[14]!.precipitation = null;
    expect(analyzeDay(forecasts, TODAY, NOW_LOCAL, thresholds).modelCount).toBe(2);
    for (const f of forecasts) f.hours[14]!.precipitation = null;
    expect(() => analyzeDay(forecasts, TODAY, NOW_LOCAL, thresholds)).toThrow(/no data/);
  });

  it("counts a rain hour only at or above the threshold", () => {
    const forecasts = parseForecast(fixture("all-dry.json"));
    for (const f of forecasts) f.hours[10]!.precipitation = 0.19;
    expect(analyzeDay(forecasts, TODAY, NOW_LOCAL, thresholds).verdict).toBe("dry");
    for (const f of forecasts) f.hours[10]!.precipitation = 0.2;
    const day = analyzeDay(forecasts, TODAY, NOW_LOCAL, thresholds);
    expect(day.verdict).toBe("rain");
    expect(day.runWindows).toEqual([
      { start: 11, end: 21 },
      { start: 7, end: 10 },
    ]);
  });

  it("has no running window on a windy day", () => {
    const day = analyzeDay(parseForecast(fixture("windy.json")), TOMORROW, NOW_LOCAL, thresholds);
    expect(day.runWindows).toEqual([]);
    expect(day.wind?.speedMax).toBe(30);
  });

  it("skips past hours of today for wind and running", () => {
    const forecasts = parseForecast(fixture("all-dry.json"));
    const late = analyzeDay(forecasts, TODAY, "2026-12-13T18:00", thresholds);
    expect(late.runWindows).toEqual([{ start: 18, end: 21 }]);
    for (const f of forecasts) f.hours[10]!.windSpeed = 14;
    expect(
      analyzeDay(forecasts, TODAY, "2026-12-13T18:00", thresholds).wind?.speedMax,
    ).toBeLessThan(14);
    const over = analyzeDay(forecasts, TODAY, "2026-12-13T22:00", thresholds);
    expect(over.runWindows).toEqual([]);
    expect(over.wind).toBeNull();
  });

  it("does not use a null hour for running", () => {
    const forecasts = parseForecast(fixture("all-dry.json"));
    forecasts[0]!.hours[12]!.windGusts = null;
    const day = analyzeDay(forecasts, TODAY, NOW_LOCAL, thresholds);
    expect(day.runWindows).toEqual([
      { start: 13, end: 21 },
      { start: 7, end: 12 },
    ]);
  });
});

describe("helpers", () => {
  it("names the 8 compass points in Russian", () => {
    expect(compassWord(0)).toBe("север");
    expect(compassWord(44)).toBe("северо-восток");
    expect(compassWord(180)).toBe("юг");
    expect(compassWord(225)).toBe("юго-запад");
    expect(compassWord(315)).toBe("северо-запад");
    expect(compassWord(359)).toBe("север");
    expect(compassWord(-90)).toBe("запад");
  });

  it("formats a range", () => {
    expect(formatRange(10.2, 13.6)).toBe("10–14");
    expect(formatRange(12.1, 11.9)).toBe("12");
  });

  it("parses the run hours and the local time", () => {
    expect(parseRunHours("06-21")).toEqual({ start: 6, end: 21 });
    expect(localNow(NOW, "Europe/Istanbul")).toBe(NOW_LOCAL);
    expect(localNow(new Date("2026-12-13T21:30:00Z"), "Europe/Istanbul")).toBe("2026-12-14T00:00");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});

describe("message", () => {
  const build = (name: string, now = NOW): string =>
    buildWeatherMessage(fixture(name), "Хурма", thresholds, now);

  it("formats rain today and a dry tomorrow", () => {
    const summary = build("all-rain.json").split("\n\n")[0];
    expect(summary).toBe(
      [
        "🌧 Хурма",
        "Сегодня: дождь 14–19, ~4–12 мм, модели согласны",
        "  ветер до 18–22 км/ч, порывы до 35–40, юг",
        "Завтра: сухо",
        "  ветер до 7–9 км/ч, порывы до 14–16, юг",
        "🏃 Бег: сегодня 07–14, 19–21 · завтра 06–21",
      ].join("\n"),
    );
  });

  it("lists the hours: rain hour by hour, dry hours together, tomorrow collapsed", () => {
    const [, today, tomorrow] = build("all-rain.json").split("\n\n");
    const lines = today!.split("\n");
    expect(lines[0]).toBe("<b>Сегодня по часам</b>");
    expect(lines[1]).toMatch(/^07–14 ✅ сухо, ветер \d+, порывы \d+$/);
    expect(lines.slice(2, 7).map((l) => l.slice(0, 5))).toEqual([
      "14 🌦",
      "15 🌧",
      "16 🌧",
      "17 🌧",
      "18 🌦",
    ]);
    expect(lines[2]).toMatch(/^14 🌦 0–2 мм, ветер \d+, порывы \d+$/);
    expect(lines[7]).toMatch(/^19–21 ✅ сухо/);
    expect(lines).toHaveLength(8);
    expect(tomorrow).toMatch(
      /^<blockquote expandable><b>Завтра по часам<\/b>\n06–21 ✅ .*<\/blockquote>\n✅ /,
    );
  });

  it("names a chance window when only some models see rain", () => {
    // Every hour of today has rain in two models. GFS is dry from 9 to 11.
    const json = fixture("all-dry.json") as { hourly: Record<string, number[]> };
    for (let i = 1; i <= 24; i++) {
      json.hourly["precipitation_ecmwf_ifs025"]![i] = 2;
      json.hourly["precipitation_icon_seamless"]![i] = 1.5;
      json.hourly["precipitation_gfs_seamless"]![i] = i === 10 || i === 11 ? 0.1 : 0.7;
    }
    const text = buildWeatherMessage(json, "Хурма", thresholds, NOW);
    expect(text).toContain("🏃 Бег: сегодня нет, шанс 09–11 · завтра 06–21");
    expect(text).toContain("09 🌦 0,1–2 мм,");
    expect(text).toContain("11 🌧 0,7–2 мм,");
  });

  it("leaves out the hours of today when the run hours are over", () => {
    const text = build("all-dry.json", new Date("2026-12-13T19:00:00Z"));
    expect(text).not.toContain("Сегодня по часам");
    expect(text).toContain("Завтра по часам");
  });

  it("adds a line with the models that see rain when they disagree", () => {
    const lines = build("disagree.json").split("\n");
    expect(lines[1]).toBe("Сегодня: возможен дождь 10–15, ~0–3 мм, модели расходятся");
    expect(lines[3]).toBe("  Дождь видит: ECMWF, ICON");
  });

  it("writes нет when no hour is good", () => {
    expect(build("windy.json")).toContain("🏃 Бег: сегодня нет · завтра нет\n");
    expect(build("windy.json")).toContain("▫️ сухо, ветер");
  });

  it("escapes the location name", () => {
    expect(buildWeatherMessage(fixture("all-dry.json"), "A<B&C", thresholds, NOW)).toContain(
      "🌧 A&lt;B&amp;C",
    );
  });
});

describe("runWeather", () => {
  const logger = pino({ level: "silent" });
  const send = vi.fn(async () => 1);
  const base = { sender: { send }, chatId: 5, locationName: "Хурма", thresholds, logger, now: NOW };

  it("sends the forecast", async () => {
    send.mockClear();
    const status = await runWeather({
      ...base,
      fetchForecast: async () => fixture("all-dry.json"),
    });
    expect(status).toBe("sent");
    expect(send).toHaveBeenCalledWith(5, expect.stringContaining("Сегодня: сухо"));
  });

  it("sends the unavailable message and does not throw when the forecast fails", async () => {
    send.mockClear();
    const status = await runWeather({
      ...base,
      fetchForecast: async () => {
        throw new Error("boom");
      },
    });
    expect(status).toBe("unavailable");
    expect(send).toHaveBeenCalledWith(5, UNAVAILABLE_MESSAGE);
  });

  it("sends the unavailable message for an invalid forecast", async () => {
    send.mockClear();
    expect(await runWeather({ ...base, fetchForecast: async () => ({ nope: 1 }) })).toBe(
      "unavailable",
    );
  });
});

describe("fetchForecast", () => {
  const ok = (): Response => new Response(JSON.stringify({ a: 1 }), { status: 200 });
  const opts = { lat: 1, lon: 2, userAgent: "test", sleep: async () => undefined };

  it("builds the URL with the models", () => {
    const url = forecastUrl(36.8969, 30.7133);
    expect(url).toContain("models=ecmwf_ifs025%2Cicon_seamless%2Cgfs_seamless");
    expect(url).toContain("forecast_days=3");
    expect(url).toContain("wind_speed_unit=kmh");
  });

  it("retries twice and then succeeds", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(ok());
    await expect(fetchForecast({ ...opts, fetchImpl })).resolves.toEqual({ a: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("throws after 3 attempts", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("", { status: 500 }));
    await expect(fetchForecast({ ...opts, fetchImpl })).rejects.toThrow(/500/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 400", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("", { status: 400 }));
    await expect(fetchForecast({ ...opts, fetchImpl })).rejects.toThrow(/400/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws when the body is too large", async () => {
    const big = "x".repeat(1_000_001);
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(big));
    await expect(fetchForecast({ ...opts, fetchImpl, maxAttempts: 1 })).rejects.toThrow(/large/);
  });
});

describe("weather config", () => {
  const base = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_OWNER_ID: "1", DATABASE_URL: "postgres://x/y" };

  it("applies the defaults and leaves the coordinates unset", () => {
    const env = parseEnv(base);
    expect(env.WEATHER_LAT).toBeUndefined();
    expect(env.WEATHER_RAIN_THRESHOLD_MM).toBe(0.2);
    expect(env.WEATHER_WIND_RUN_MAX_KMH).toBe(15);
    expect(env.WEATHER_GUST_RUN_MAX_KMH).toBe(30);
    expect(env.WEATHER_RUN_HOURS).toBe("06-21");
  });

  it("reads the coordinates and rejects bad values", () => {
    const env = parseEnv({ ...base, WEATHER_LAT: "36.8969", WEATHER_LON: "30.7133" });
    expect(env.WEATHER_LAT).toBe(36.8969);
    expect(() => parseEnv({ ...base, WEATHER_LAT: "91" })).toThrow(/WEATHER_LAT/);
    expect(() => parseEnv({ ...base, WEATHER_RUN_HOURS: "21-06" })).toThrow(/WEATHER_RUN_HOURS/);
    expect(() => parseEnv({ ...base, WEATHER_RUN_HOURS: "abc" })).toThrow(/WEATHER_RUN_HOURS/);
  });
});
