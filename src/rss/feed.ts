import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { XMLBuilder } from "fast-xml-parser";
import type { Db } from "../db/client.js";
import { digestItems, digests } from "../db/schema.js";

/** The feed holds at most this many stories. */
export const FEED_MAX_ITEMS = 30;

export interface FeedItem {
  id: number;
  headline: string;
  summary: string;
  whyMe: string | null;
  url: string;
  sentAt: Date;
}

/** Load the stories of the sent digests: newest digest first, then the digest order. */
export async function loadFeedItems(
  db: Db,
  userId: number,
  limit = FEED_MAX_ITEMS,
): Promise<FeedItem[]> {
  const rows = await db
    .select({
      id: digestItems.id,
      headline: digestItems.headline,
      summary: digestItems.summary,
      whyMe: digestItems.whyMe,
      url: digestItems.url,
      sentAt: digests.sentAt,
    })
    .from(digestItems)
    .innerJoin(digests, eq(digests.id, digestItems.digestId))
    .where(and(eq(digests.userId, userId), eq(digests.status, "sent"), isNotNull(digests.sentAt)))
    .orderBy(desc(digests.sentAt), desc(digests.id), asc(digestItems.position))
    .limit(limit);
  return rows.flatMap((row) => (row.sentAt ? [{ ...row, sentAt: row.sentAt }] : []));
}

/** Remove the characters that XML 1.0 does not allow. An XML parser rejects the whole feed. */
function xmlText(value: string): string {
  return (
    value
      .replace(/\p{Surrogate}/gu, "\ufffd")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  );
}

const builder = new XMLBuilder({ ignoreAttributes: false, format: true });

/** Build an RSS 2.0 document. */
export function buildRss(items: FeedItem[]): string {
  return builder.build({
    "?xml": { "@_version": "1.0", "@_encoding": "UTF-8" },
    rss: {
      "@_version": "2.0",
      channel: {
        title: "my-news-tg-bot",
        link: "https://github.com/alexbaumgertner/my-news-tg-bot",
        description: "Stories of the latest digests",
        item: items.map((item) => ({
          title: xmlText(item.headline),
          link: xmlText(item.url),
          description: xmlText([item.summary, item.whyMe].filter(Boolean).join("\n\n")),
          guid: { "@_isPermaLink": "false", "#text": `digest-item-${item.id}` },
          pubDate: item.sentAt.toUTCString(),
        })),
      },
    },
  });
}
