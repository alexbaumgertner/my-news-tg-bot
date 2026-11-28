import { describe, expect, it } from "vitest";
import { pickSlot } from "../src/digest/slot.js";

describe("pickSlot", () => {
  it("chooses morning before 14:00 local time", () => {
    expect(pickSlot(new Date("2026-11-28T05:59:00Z"), "Europe/Moscow")).toBe("morning");
    expect(pickSlot(new Date("2026-11-28T10:59:00Z"), "Europe/Moscow")).toBe("morning");
  });

  it("chooses evening from 14:00 local time", () => {
    expect(pickSlot(new Date("2026-11-28T11:00:00Z"), "Europe/Moscow")).toBe("evening");
    expect(pickSlot(new Date("2026-11-28T23:30:00Z"), "UTC")).toBe("evening");
  });

  it("uses the time zone, not UTC", () => {
    // 22:00 UTC is 07:00 the next day in Tokyo.
    expect(pickSlot(new Date("2026-11-28T22:00:00Z"), "Asia/Tokyo")).toBe("morning");
    expect(pickSlot(new Date("2026-11-28T22:00:00Z"), "UTC")).toBe("evening");
  });

  it("treats midnight as morning", () => {
    expect(pickSlot(new Date("2026-11-28T00:00:00Z"), "UTC")).toBe("morning");
  });
});
