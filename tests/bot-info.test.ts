import { resolve } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, it } from "vitest";
import {
  formatAgo,
  formatDigestHeader,
  formatInfo,
  getLastDigest,
  getSourceStatus,
  resolveVersion,
} from "../src/bot/info.js";
import { createDb } from "../src/db/client.js";
import { digests, sources } from "../src/db/schema.js";

describe("formatting", () => {
  const now = new Date("2026-12-01T10:12:00Z");

  it("formats the age", () => {
    expect(formatAgo(new Date("2026-12-01T10:00:00Z"), now)).toBe("12 min ago");
    expect(formatAgo(new Date("2026-12-01T07:00:00Z"), now)).toBe("3 h ago");
    expect(formatAgo(now, now)).toBe("just now");
  });

  it("formats /info and caps the failing list at 10", () => {
    const failing = Array.from({ length: 12 }, (_, i) => `s${String(i).padStart(2, "0")}`);
    const text = formatInfo(
      "v1.2.3 (abc1234)",
      { active: 20, ok: 8, failing, lastSuccessAt: new Date("2026-12-01T10:00:00Z") },
      "Europe/Moscow",
      now,
    );
    expect(text).toContain("Version: v1.2.3 (abc1234)");
    expect(text).toContain("20 active, 8 fetched, 12 failing");
    expect(text).toContain("s09 and 2 more");
    expect(text).not.toContain("s10");
    expect(text).toContain("2026-12-01 13:00 (12 min ago)");
  });

  it("formats the digest header", () => {
    const header = formatDigestHeader(
      { id: 1, kind: "morning", sentAt: new Date("2026-12-01T04:30:00Z"), messageIds: [1] },
      "Europe/Moscow",
    );
    expect(header).toBe("Morning digest, 1 December, sent 07:30");
  });

  it("falls back to package.json outside a git checkout", () => {
    expect(resolveVersion("/nonexistent-dir-for-test")).toBe("unknown");
    expect(resolveVersion(resolve("."))).toMatch(/\S/);
  });
});

// Needs a throwaway PostgreSQL database with pgvector. Run: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("/info and /last on the database", () => {
  async function fresh() {
    const { db, client } = createDb(url!, { max: 1 });
    await client.unsafe(
      "DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public",
    );
    await migrate(db, { migrationsFolder: resolve("drizzle") });
    return { db, client };
  }
  const source = (slug: string, extra: Partial<typeof sources.$inferInsert> = {}) => ({
    userId: 1,
    slug,
    name: slug,
    type: "rss",
    url: `https://${slug}.example/rss`,
    language: "en",
    trust: 3,
    pollInterval: "1h",
    active: true,
    ...extra,
  });

  it("counts active, failing and inactive sources", async () => {
    const { db, client } = await fresh();
    try {
      const older = new Date("2026-12-01T08:00:00Z");
      const newer = new Date("2026-12-01T09:00:00Z");
      await db
        .insert(sources)
        .values([
          source("ok-old", { lastSuccessAt: older }),
          source("ok-new", { lastSuccessAt: newer }),
          source("failing", { lastSuccessAt: older, consecutiveFailures: 3 }),
          source("never"),
          source("off", { active: false, lastSuccessAt: new Date("2026-12-01T10:00:00Z") }),
        ]);
      const status = await getSourceStatus(db, 1);
      expect(status).toEqual({
        active: 4,
        ok: 2,
        failing: ["failing", "never"],
        lastSuccessAt: newer,
      });
    } finally {
      await client.end();
    }
  });

  it("returns empty results on an empty database", async () => {
    const { db, client } = await fresh();
    try {
      expect(await getSourceStatus(db, 1)).toEqual({
        active: 0,
        ok: 0,
        failing: [],
        lastSuccessAt: null,
      });
      expect(await getLastDigest(db, 1)).toBeNull();
    } finally {
      await client.end();
    }
  });

  it("picks the newest sent digest and ignores claimed and failed", async () => {
    const { db, client } = await fresh();
    try {
      const row = (day: string, status: string, ids: number[]) => ({
        userId: 1,
        kind: "morning",
        language: "en",
        digestDate: day,
        status,
        sentAt: new Date(`${day}T05:00:00Z`),
        telegramMessageIds: ids,
      });
      await db
        .insert(digests)
        .values([
          row("2026-11-29", "sent", [1]),
          row("2026-11-30", "sent", [2, 3]),
          row("2026-12-01", "claimed", [4]),
          row("2026-12-02", "failed", [5]),
        ]);
      const last = await getLastDigest(db, 1);
      expect(last?.messageIds).toEqual([2, 3]);
      expect(await getLastDigest(db, 2)).toBeNull();
    } finally {
      await client.end();
    }
  });
});
