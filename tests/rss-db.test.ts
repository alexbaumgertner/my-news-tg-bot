import { resolve } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";
import { digestItems, digests, stories } from "../src/db/schema.js";
import { loadFeedItems } from "../src/rss/feed.js";

// Needs a throwaway PostgreSQL database with pgvector. Run: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("digest feed on the database", () => {
  it("loads only sent digests of the owner, newest first, in digest order", async () => {
    const { db, client } = createDb(url!, { max: 1 });
    try {
      await client.unsafe(
        "DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public",
      );
      await migrate(db, { migrationsFolder: resolve("drizzle") });
      const addDigest = async (
        userId: number,
        date: string,
        status: "sent" | "failed",
        headlines: string[],
      ) => {
        const [digest] = await db
          .insert(digests)
          .values({
            userId,
            kind: "morning",
            language: "en",
            digestDate: date,
            status,
            sentAt: status === "sent" ? new Date(`${date}T04:30:00Z`) : null,
          })
          .returning();
        // Insert the last position first, so the test does not pass by insertion order.
        for (const [index, headline] of [...headlines.entries()].reverse()) {
          const [story] = await db.insert(stories).values({ userId, title: headline }).returning();
          await db.insert(digestItems).values({
            userId,
            digestId: digest!.id,
            storyId: story!.id,
            position: index + 1,
            headline,
            summary: "Summary",
            url: "https://x.example/1",
          });
        }
      };
      await addDigest(1, "2026-12-24", "sent", ["old 1", "old 2"]);
      await addDigest(1, "2026-12-25", "sent", ["new 1", "new 2"]);
      await addDigest(1, "2026-12-26", "failed", ["not sent"]);
      await addDigest(2, "2026-12-25", "sent", ["other user"]);

      const all = await loadFeedItems(db, 1);
      expect(all.map((i) => i.headline)).toEqual(["new 1", "new 2", "old 1", "old 2"]);
      expect(all[0]!.sentAt).toEqual(new Date("2026-12-25T04:30:00Z"));
      expect((await loadFeedItems(db, 1, 3)).map((i) => i.headline)).toEqual([
        "new 1",
        "new 2",
        "old 1",
      ]);
    } finally {
      await client.end();
    }
  });
});
