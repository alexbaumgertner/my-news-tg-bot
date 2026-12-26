import { resolve } from "node:path";
import { pino } from "pino";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";
import { items, sources } from "../src/db/schema.js";
import { runCollector } from "../src/fetchers/collector.js";
import { DbChannelStateStore } from "../src/fetchers/telegram-folder.js";
import type { Fetcher } from "../src/fetchers/types.js";

// Needs a throwaway PostgreSQL database with pgvector. Run: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("telegram channel state", () => {
  it("saves state after the insert, upserts it and drops removed channels", async () => {
    const { db, client } = createDb(url!, { max: 1 });
    try {
      await client.unsafe(
        "DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public",
      );
      await migrate(db, { migrationsFolder: resolve("drizzle") });
      const [row] = await db
        .insert(sources)
        .values({
          userId: 1,
          slug: "tg-folder",
          name: "Folder",
          type: "telegram_folder",
          url: "telegram-folder:news",
          language: "en",
          trust: 3,
          pollInterval: "1h",
          active: true,
        })
        .returning({ id: sources.id });
      const store = new DbChannelStateStore(db, 1);
      const fetcher: Fetcher = {
        async fetch(source) {
          expect(source.id).toBe(row!.id);
          return {
            items: [
              {
                url: "https://t.me/pubchan/5",
                title: "A",
                text: "A",
                textFormat: "text",
                publishedAt: new Date("2026-11-25T00:00:00Z"),
                language: "en",
              },
            ],
            notModified: false,
            etag: null,
            lastModified: null,
            onStored: () => store.save(source.id!, new Map([["10", 5]]), ["10", "11"]),
          };
        },
      };
      const logger = pino({ level: "silent" });
      await runCollector({
        db,
        userId: 1,
        fetchers: { telegram_folder: fetcher },
        logger,
        now: () => new Date("2026-11-26T10:00:00Z"),
      });
      expect(await db.$count(items)).toBe(1);
      expect(await store.load(row!.id)).toEqual(new Map([["10", 5]]));

      await store.save(row!.id, new Map([["10", 9]]), ["10"]);
      expect(await store.load(row!.id)).toEqual(new Map([["10", 9]]));
      await store.save(row!.id, new Map(), ["11"]);
      expect((await store.load(row!.id)).size).toBe(0);
    } finally {
      await client.end();
    }
  });
});
