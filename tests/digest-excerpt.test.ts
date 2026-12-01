import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config.js";
import { feedbackKeyboard } from "../src/feedback/callback.js";
import { buildExcerpt, excerptSourceChars, toParagraphs } from "../src/digest/excerpt.js";
import { formatDegradedDigest, formatDigest } from "../src/digest/format.js";
import type { ComposedItem } from "../src/llm/compose.js";
import { profileSchema } from "../src/profile.js";

const env = {
  TELEGRAM_BOT_TOKEN: "token",
  TELEGRAM_OWNER_ID: "123",
  DATABASE_URL: "postgres://localhost/db",
  CONFIG_DIR: "./config",
};

const topic = {
  id: "ai",
  title: "AI",
  weight: 1,
  description: "d",
  keywords: ["a1", "a2", "a3", "a4", "a5"],
};
const profile = profileSchema.parse({
  version: 1,
  about_me: "A developer.",
  hard_exclusions: { description: "x", keywords: ["gossip"] },
  safety_exception: { description: "x", keywords: ["Antalya"] },
  topics: [topic],
});
const base = {
  kind: "morning" as const,
  language: "en" as const,
  profile,
  now: new Date("2026-11-27T04:30:00Z"),
  timeZone: "UTC",
};

/** A paragraph of article text. It is longer than the minimum paragraph length. */
function para(label: string): string {
  return `${label} is a full sentence of article text that is long enough to keep.`;
}

function item(id: number, text: string | null): ComposedItem {
  return {
    storyId: id,
    title: "t",
    text,
    url: `https://example.com/${id}`,
    sourceName: "Src",
    sourceLanguage: "en",
    topic: "ai",
    studyType: null,
    whyMeHint: null,
    headline: `Headline ${id}`,
    summary: "Summary.",
    whyMe: "Why.",
  };
}

describe("excerpt env values", () => {
  it("defaults to 5 paragraphs and 1500 characters", () => {
    const parsed = parseEnv(env);
    expect(parsed.DIGEST_EXCERPT_PARAGRAPHS).toBe(5);
    expect(parsed.DIGEST_EXCERPT_MAX_CHARS).toBe(1500);
  });

  it("clamps paragraphs to 1..10 and keeps 0 as off", () => {
    const paragraphs = (value: string) =>
      parseEnv({ ...env, DIGEST_EXCERPT_PARAGRAPHS: value }).DIGEST_EXCERPT_PARAGRAPHS;
    expect(paragraphs("0")).toBe(0);
    expect(paragraphs("1")).toBe(1);
    expect(paragraphs("7")).toBe(7);
    expect(paragraphs("10")).toBe(10);
    expect(paragraphs("25")).toBe(10);
    expect(paragraphs("-3")).toBe(1);
  });
});

describe("toParagraphs", () => {
  it("splits plain text on newlines and drops empty and boilerplate paragraphs", () => {
    const text = `${para("First")}\n\n  \n---\nRead more\nhttps://example.com/x\n${para("Second")}`;
    expect(toParagraphs(text)).toEqual([para("First"), para("Second")]);
  });

  it("drops heading-only text", () => {
    const text = [
      "Minister befürwortet Projekte",
      "Automatisiertes Fahren mit Rufbus geplant",
      "„Kein Luftschloss“",
      "Tesla erprobt Fahrerassistenzsystem zwischen Schulen",
    ].join("\n");
    expect(toParagraphs(text)).toEqual([]);
    expect(buildExcerpt(text, { paragraphs: 5, maxChars: 1500 })).toBeNull();
  });

  it("drops menu lines and link-block labels", () => {
    const text = [
      "Home",
      "News",
      "Future & Science",
      "Verpasse keine News mehr!",
      "Lesen Sie auch",
      para("Body"),
    ].join("\n");
    expect(toParagraphs(text)).toEqual([para("Body")]);
  });

  it("drops the story title line and a paragraph that starts with it", () => {
    const title = "Sycophancy in language models and how to measure it properly";
    const text = [
      title,
      `${title.toUpperCase()} - by the editors of the magazine`,
      "Intro",
      para("Body"),
    ].join("\n");
    expect(toParagraphs(text, title)).toEqual([para("Body")]);
    expect(toParagraphs(text)).toEqual([text.split("\n")[0], text.split("\n")[1], para("Body")]);
  });

  it("keeps literal markup in plain text verbatim", () => {
    const a = "Use <dialog> rather than <div> &amp; more, because it is better.";
    const b = "<script>alert(1)</script> is shown as text and it is not run.";
    expect(toParagraphs(`${a}\n${b}`)).toEqual([a, b]);
  });
});

describe("buildExcerpt", () => {
  const text = [para("One"), para("Two"), para("Three"), para("Four")].join("\n");

  it("takes the first N paragraphs verbatim", () => {
    expect(buildExcerpt(text, { paragraphs: 2, maxChars: 1500 })).toBe(
      `${para("One")}\n${para("Two")}`,
    );
  });

  it("counts only kept paragraphs against the paragraph and character limits", () => {
    const mixed = ["Home", para("One"), "News", para("Two"), "Lesen Sie auch", para("Three")].join(
      "\n",
    );
    expect(buildExcerpt(mixed, { paragraphs: 2, maxChars: 1500 })).toBe(
      `${para("One")}\n${para("Two")}`,
    );
    const room = para("One").length + 1 + para("Two").length;
    expect(buildExcerpt(mixed, { paragraphs: 5, maxChars: room })).toBe(
      `${para("One")}\n${para("Two")}`,
    );
  });

  it("drops the title paragraph when a title is given", () => {
    const title = "A long story title about something that happened today";
    expect(buildExcerpt(`${title}\n${para("One")}`, { paragraphs: 5, maxChars: 1500 }, title)).toBe(
      para("One"),
    );
  });

  it("returns null when off, empty or without usable paragraphs", () => {
    expect(buildExcerpt(text, { paragraphs: 0, maxChars: 1500 })).toBeNull();
    expect(buildExcerpt(null, { paragraphs: 5, maxChars: 1500 })).toBeNull();
    expect(buildExcerpt("---\n...", { paragraphs: 5, maxChars: 1500 })).toBeNull();
    expect(excerptSourceChars({ paragraphs: 0, maxChars: 1500 })).toBe(0);
    expect(excerptSourceChars(undefined)).toBe(0);
  });

  it("cuts a long first paragraph at a word and respects the character cap", () => {
    const long = "word ".repeat(200).trim();
    const excerpt = buildExcerpt(long, { paragraphs: 5, maxChars: 100 })!;
    expect(excerpt.length).toBeLessThanOrEqual(100);
    expect(excerpt.endsWith("…")).toBe(true);
  });

  it("stops before a paragraph that does not fit", () => {
    const two = `${"a".repeat(90)}\n${"b".repeat(90)}`;
    expect(buildExcerpt(two, { paragraphs: 5, maxChars: 100 })).toBe("a".repeat(90));
  });
});

describe("excerpt in the digest", () => {
  const options = { paragraphs: 2, maxChars: 1500 };

  it("renders an escaped expandable blockquote before the source link", () => {
    const { messages } = formatDigest({
      ...base,
      items: [
        item(
          1,
          `Fish & chips, 1 < 2 > 0, and a long enough line of text to be kept.\n${para("Second")}\n${para("Third")}`,
        ),
      ],
      excerpt: options,
    });
    expect(messages[0]).toContain(
      `<blockquote expandable>Fish &amp; chips, 1 &lt; 2 &gt; 0, and a long enough line of text to be kept.\n${para("Second")}</blockquote>`,
    );
    expect(messages[0]).not.toContain("Third is");
    expect(messages[0]!.indexOf("<blockquote")).toBeLessThan(messages[0]!.indexOf("🔗"));
  });

  it("keeps literal markup in the excerpt and escapes it in the digest", () => {
    const text = `Use <dialog> rather than <div>, because it is better for you.\n<script>alert(1)</script> is shown as text and it is not run.`;
    expect(buildExcerpt(text, options)).toBe(text);
    const { messages } = formatDigest({ ...base, items: [item(1, text)], excerpt: options });
    expect(messages[0]).toContain(
      "<blockquote expandable>Use &lt;dialog&gt; rather than &lt;div&gt;, because it is better for you.\n&lt;script&gt;alert(1)&lt;/script&gt; is shown as text and it is not run.</blockquote>",
    );
    expect(messages[0]).not.toContain("<script>");
    expect(messages[0]).not.toContain("<dialog>");
  });

  it("adds no blockquote when off or when there is no text", () => {
    const off = formatDigest({ ...base, items: [item(1, para("Text"))] });
    expect(off.messages[0]).not.toContain("blockquote");
    const none = formatDigest({ ...base, items: [item(1, null)], excerpt: options });
    expect(none.messages[0]).not.toContain("blockquote");
  });

  it("keeps every message under 4096 and maps buttons to the right story after splitting", () => {
    const long = Array.from({ length: 10 }, () => "x & y ".repeat(40).trim()).join("\n");
    const items = Array.from({ length: 12 }, (_, i) => item(i + 1, long));
    const formatted = formatDigest({
      ...base,
      items,
      excerpt: { paragraphs: 10, maxChars: 3000 },
    });
    expect(formatted.messages.length).toBeGreaterThan(1);
    for (const message of formatted.messages) expect(message.length).toBeLessThanOrEqual(4096);

    const itemIds = items.map((_, i) => 100 + i);
    const seen: number[] = [];
    formatted.messages.forEach((message, index) => {
      const positions = formatted.messageItems[index]!;
      for (const position of positions) {
        // The number in the text is the position that the button uses.
        expect(message).toContain(
          `${position}. <b>Headline ${formatted.shown[position - 1]!.storyId}</b>`,
        );
        seen.push(position);
      }
      const keyboard = feedbackKeyboard(positions, itemIds);
      expect(keyboard.inline_keyboard).toHaveLength(positions.length);
      keyboard.inline_keyboard.forEach((row, i) => {
        expect(row[0]!.text).toBe(`👍 ${positions[i]}`);
        expect(row[0]!.callback_data).toContain(String(itemIds[positions[i]! - 1]));
      });
    });
    expect(seen).toEqual(items.map((_, i) => i + 1));
  });

  it("adds the excerpt in the degraded digest too", () => {
    const { messages, messageItems } = formatDegradedDigest({
      ...base,
      stories: [
        {
          storyId: 1,
          topic: "ai",
          title: "Title",
          url: "https://example.com/1",
          sourceName: "Src",
          text: `${para("Para one")}\n${para("Para two")}\n${para("Para three")}`,
        },
      ],
      excerpt: options,
    });
    expect(messages[0]).toContain(
      `<blockquote expandable>${para("Para one")}\n${para("Para two")}</blockquote>`,
    );
    expect(messageItems.flat()).toEqual([1]);
  });
});
