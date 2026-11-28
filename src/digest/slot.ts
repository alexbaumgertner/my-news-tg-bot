import type { DigestKind } from "../pipeline/rank.js";

/** Local hour from which a manual digest is an evening digest. */
export const EVENING_START_HOUR = 14;

/** Choose the slot of a manual digest by the local hour in `timeZone`: before 14:00 is morning. */
export function pickSlot(now: Date, timeZone: string): DigestKind {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(now),
  );
  return hour < EVENING_START_HOUR ? "morning" : "evening";
}
