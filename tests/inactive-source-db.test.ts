import { resolve } from "node:path";
import { pino } from "pino";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/client.js";
import { EMBEDDING_DIMENSIONS, items, sources, stories } from "../src/db/schema.js";
import { createDbScoringStore } from "../src/llm/score-store.js";
import { embedPendingItems, clusterPendingItems } from "../src/pipeline/dedup.js";
import { loadDegradedCandidates, loadRankCandidates } from "../src/pipeline/rank.js";
import type { EmbeddingsClient } from "../src/pipeline/embeddings.js";
import { profileSchema } from "../src/profile.js";
import { runPrefilter } from "../src/pipeline/prefilter.js";

// Needs a throwaway PostgreSQL database with pgvector. Run: TEST_DATABASE_URL=postgres://... pnpm test
const url = process.env.TEST_DATABASE_URL;

const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));

describe.skipIf(!url)("inactive sources and bad embedding inputs", () => {
  it("skips inactive sources in every stage and skips a rejected item", async () => {
    const { db, client } = createDb(url!, { max: 1 });
    try {
      await client.unsafe(
        "DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public",
      );
      await migrate(db, { migrationsFolder: resolve("drizzle") });
      const mk = (slug: string, active: boolean) => ({
        userId: 1,
        slug,
        name: slug,
        type: "rss" as const,
        url: `https://${slug}.example/rss`,
        language: "en",
        trust: 3,
        pollInterval: "1h",
        active,
      });
      const [on, off] = await db
        .insert(sources)
        .values([mk("on", true), mk("off", false)])
        .returning();
      const mkItem = (sourceId: number, n: number, title: string) => ({
        userId: 1,
        sourceId,
        url: `https://x.example/${n}`,
        canonicalUrl: `https://x.example/${n}`,
        title,
        text: "Body",
        contentHash: `h${n}`,
        publishedAt: new Date(),
      });
      const [good, bad, inactive] = await db
        .insert(items)
        .values([
          mkItem(on!.id, 1, "Claude agents"),
          mkItem(on!.id, 2, "BAD"),
          mkItem(off!.id, 3, "Claude MCP"),
        ])
        .returning();

      const embeddings: EmbeddingsClient = {
        embed: async () => {
          throw new Error("must use embedTolerant");
        },
        embedTolerant: async (texts) => ({
          vectors: texts.map((t) => (t.startsWith("BAD") ? null : vector)),
          rejected: texts.flatMap((t, index) =>
            t.startsWith("BAD") ? [{ index, message: "HTTP 400: too long" }] : [],
          ),
        }),
      };
      const logger = pino({ level: "silent" });
      await embedPendingItems({ db, userId: 1, embeddings, logger });
      const rows = await db.select().from(items);
      const vec = (id: number) => rows.find((r) => r.id === id)!.embedding;
      expect(vec(good!.id)).not.toBeNull();
      expect(vec(bad!.id)).toBeNull();
      expect(vec(inactive!.id)).toBeNull();

      // Give the inactive item a vector. Clustering must still skip it.
      await db.update(items).set({ embedding: vector }).where(eq(items.id, inactive!.id));
      const clustered = await clusterPendingItems({
        db,
        userId: 1,
        threshold: 0.88,
        windowMs: 48 * 3_600_000,
      });
      expect(clustered.clustered).toBe(1);

      // A story with an inactive representative is skipped by the later stages.
      const [oldStory] = await db
        .insert(stories)
        .values({ userId: 1, title: "Claude MCP", representativeItemId: inactive!.id })
        .returning();
      const profile = profileSchema.parse({
        version: 1,
        about_me: "test",
        hard_exclusions: { description: "x", keywords: ["gossip"] },
        safety_exception: { description: "x", keywords: ["Antalya"] },
        topics: [
          { id: "ai", title: "AI", weight: 1, description: "a", keywords: ["claude", "mcp"] },
        ],
      });
      const report = await runPrefilter({
        db,
        userId: 1,
        logger,
        profile,
        embeddings: null,
        minSimilarity: 0.4,
        weightDiscount: 0.05,
      });
      expect(report.passed).toBe(1);
      const after = await db.select().from(stories);
      expect(after.find((s) => s.id === oldStory!.id)!.prefilterStatus).toBeNull();

      await db
        .update(stories)
        .set({ prefilterStatus: "passed" })
        .where(eq(stories.id, oldStory!.id));
      const store = createDbScoringStore(db, 1);
      const candidates = await store.findCandidates(10, 1500);
      expect(candidates.map((c) => c.storyId)).not.toContain(oldStory!.id);
      const since = new Date(0);
      const degraded = await loadDegradedCandidates(db, 1, since, 1);
      expect(degraded.map((c) => c.storyId)).not.toContain(oldStory!.id);
      expect(await loadRankCandidates(db, 1, since)).toEqual([]);
    } finally {
      await client.end();
    }
  });
});
