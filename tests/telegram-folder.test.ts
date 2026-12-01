import { pino } from "pino";
import { describe, expect, it, vi } from "vitest";
import { canonicalizeUrl } from "../src/fetchers/normalize.js";
import {
  firstExternalLink,
  folderChannelPeers,
  readTelegramFolderConfig,
  TelegramFloodWaitError,
  TelegramFolderFetcher,
  type ChannelInfo,
  type ChannelStateStore,
  type DialogFilterLike,
  type MessageLike,
  type TelegramFolderConfig,
  type TelegramSession,
} from "../src/fetchers/telegram-folder.js";
import { parseTelegramPreview } from "../src/fetchers/telegram-web.js";
import type { FetchSource } from "../src/fetchers/types.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const config: TelegramFolderConfig = {
  apiId: 1,
  apiHash: "hash",
  session: "session",
  folderTitle: "News",
};
const source: FetchSource = {
  id: 7,
  slug: "tg-folder",
  type: "telegram_folder",
  url: "telegram-folder:news",
  language: "en",
  etag: null,
  lastModified: null,
};
const privateChannel: ChannelInfo = {
  id: "1234567890",
  title: "Private One",
  username: null,
  broadcast: true,
  peer: {},
};
const publicChannel: ChannelInfo = {
  id: "555",
  title: "Public One",
  username: "pubchan",
  broadcast: true,
  peer: {},
};
const group: ChannelInfo = { ...publicChannel, id: "999", username: "grp", broadcast: false };

const peer = (className: string) => ({ className });
const filters: DialogFilterLike[] = [
  { className: "DialogFilterDefault" },
  { className: "DialogFilter", title: { text: "Other" }, includePeers: [peer("InputPeerChannel")] },
  {
    className: "DialogFilterChatlist",
    title: { text: " news " },
    includePeers: [peer("InputPeerChannel"), peer("InputPeerUser"), peer("InputPeerChannel")],
    pinnedPeers: [peer("InputPeerChat")],
  },
];

function message(id: number, text: string, extra: Partial<MessageLike> = {}): MessageLike {
  return {
    className: "Message",
    id,
    date: NOW / 1000 - 3600,
    message: text,
    entities: [],
    ...extra,
  };
}

function memoryStore(initial: Record<string, number> = {}) {
  const saved: { lastIds: Map<string, number>; active: string[] }[] = [];
  const store: ChannelStateStore = {
    load: async () => new Map(Object.entries(initial)),
    save: async (_id, lastIds, active) => {
      saved.push({ lastIds, active });
    },
  };
  return { store, saved };
}

function makeFetcher(options: {
  channels?: ChannelInfo[];
  messages?: Record<string, MessageLike[] | (() => MessageLike[])>;
  state?: Record<string, number>;
  config?: TelegramFolderConfig | null;
  filters?: DialogFilterLike[];
  getMessages?: TelegramSession["getMessages"];
}) {
  const { store, saved } = memoryStore(options.state);
  const getMessages = vi.fn<TelegramSession["getMessages"]>(
    options.getMessages ??
      (async (channel) => {
        const m = options.messages?.[channel.id] ?? [];
        return typeof m === "function" ? m() : m;
      }),
  );
  const disconnect = vi.fn(async () => {});
  const session: TelegramSession = {
    getDialogFilters: async () => options.filters ?? filters,
    resolveChannels: async () => options.channels ?? [privateChannel, publicChannel],
    getMessages,
    disconnect,
  };
  const connect = vi.fn(async () => session);
  const sleep = vi.fn(async () => {});
  const warn = vi.fn();
  const logger = Object.assign(pino({ level: "silent" }), { warn });
  const fetcher = new TelegramFolderFetcher({
    config: options.config === undefined ? config : options.config,
    missing: ["TELEGRAM_SESSION"],
    connect,
    store,
    logger,
    sleep,
    now: () => NOW,
  });
  return { fetcher, connect, getMessages, disconnect, sleep, saved, warn };
}

describe("folderChannelPeers", () => {
  it("finds the folder by title and keeps only channel peers", () => {
    const peers = folderChannelPeers(filters, "News");
    expect(peers).toHaveLength(2);
    expect(peers!.every((p) => p.className === "InputPeerChannel")).toBe(true);
  });

  it("accepts a plain string title and returns null for an unknown title", () => {
    const plain: DialogFilterLike[] = [{ className: "DialogFilter", title: "Plain" }];
    expect(folderChannelPeers(plain, "plain")).toEqual([]);
    expect(folderChannelPeers(filters, "Missing")).toBeNull();
  });
});

describe("firstExternalLink", () => {
  it("prefers an entity link and ignores t.me links", () => {
    const m = message(1, "See the site and t.me", {
      entities: [
        { className: "MessageEntityUrl", offset: 0, length: 3, url: undefined },
        { className: "MessageEntityTextUrl", offset: 4, length: 3, url: "https://t.me/x/1" },
        { className: "MessageEntityTextUrl", offset: 8, length: 4, url: "https://example.org/a" },
      ],
    });
    expect(firstExternalLink(m)).toBe("https://example.org/a");
  });

  it("keeps punctuation inside a MessageEntityUrl", () => {
    const url = "https://en.wikipedia.org/wiki/Transformer_(deep_learning_architecture)";
    const m = message(1, `Read ${url}`, {
      entities: [{ className: "MessageEntityUrl", offset: 5, length: url.length }],
    });
    expect(firstExternalLink(m)).toBe(url);
  });

  it("trims trailing punctuation only in the text fallback", () => {
    expect(firstExternalLink(message(1, "See https://example.org/x."))).toBe(
      "https://example.org/x",
    );
    expect(firstExternalLink(message(2, "(see https://example.org/y)"))).toBe(
      "https://example.org/y",
    );
  });

  it("falls back to the text and then to the link preview", () => {
    expect(firstExternalLink(message(1, "Read https://example.org/x, now"))).toBe(
      "https://example.org/x",
    );
    const preview = message(2, "no link", {
      media: { className: "MessageMediaWebPage", webpage: { url: "https://example.net/p" } },
    });
    expect(firstExternalLink(preview)).toBe("https://example.net/p");
  });
});

describe("TelegramFolderFetcher", () => {
  it("maps private and public posts to permalinks and external links", async () => {
    const { fetcher, disconnect } = makeFetcher({
      messages: {
        [privateChannel.id]: [message(10, "Private post\nmore")],
        [publicChannel.id]: [
          message(20, "Public post"),
          message(21, "Link post https://example.org/story"),
        ],
      },
    });
    const { items } = await fetcher.fetch(source);
    expect(items.map((i) => i.url)).toEqual([
      "https://t.me/c/1234567890/10",
      "https://t.me/pubchan/20",
      "https://example.org/story",
    ]);
    expect(items[0]).toMatchObject({
      title: "Private post",
      textFormat: "text",
      metadata: { telegram: { channelId: "1234567890", channelTitle: "Private One", postId: 10 } },
    });
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("skips groups, service messages, empty posts and repeated album captions", async () => {
    const { fetcher } = makeFetcher({
      channels: [group, publicChannel],
      messages: {
        [group.id]: [message(1, "From a group")],
        [publicChannel.id]: [
          { className: "MessageService", id: 30, date: NOW / 1000 },
          message(31, ""),
          message(32, "", { groupedId: 5 }),
          message(33, "Album caption", { groupedId: 5 }),
          message(34, "Second caption", { groupedId: 5 }),
        ],
      },
    });
    const { items } = await fetcher.fetch(source);
    expect(items.map((i) => i.title)).toEqual(["Album caption"]);
  });

  it("limits the first run to 50 posts and the lookback days", async () => {
    const { fetcher, getMessages } = makeFetcher({
      channels: [publicChannel],
      messages: {
        [publicChannel.id]: [
          message(5, "Old post", { date: NOW / 1000 - 3 * 86_400 }),
          message(6, "Fresh post"),
        ],
      },
    });
    const { items } = await fetcher.fetch(source);
    expect(getMessages).toHaveBeenCalledWith(publicChannel, {
      minId: 0,
      limit: 50,
      oldestFirst: false,
    });
    expect(items.map((i) => i.title)).toEqual(["Fresh post"]);
  });

  it("reads only newer posts and saves the state after storing", async () => {
    const { fetcher, getMessages, saved } = makeFetcher({
      channels: [publicChannel],
      state: { [publicChannel.id]: 20 },
      messages: { [publicChannel.id]: [message(21, "New")] },
    });
    const result = await fetcher.fetch(source);
    expect(getMessages).toHaveBeenCalledWith(publicChannel, {
      minId: 20,
      limit: 100,
      oldestFirst: true,
    });
    expect(saved).toHaveLength(0);
    await result.onStored!();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.lastIds.get(publicChannel.id)).toBe(21);
    expect(saved[0]!.active).toEqual([publicChannel.id]);
  });

  it("reads a backlog over two runs with no gap and no duplicate", async () => {
    const all = Array.from({ length: 150 }, (_, i) => message(101 + i, `Post ${101 + i}`));
    const backend: TelegramSession["getMessages"] = async (_c, { minId, limit, oldestFirst }) => {
      expect(oldestFirst).toBe(true);
      return all.filter((m) => m.id > minId).slice(0, limit);
    };
    const read: number[] = [];
    let state = 100;
    for (let run = 0; run < 2; run++) {
      const { fetcher, saved } = makeFetcher({
        channels: [publicChannel],
        state: { [publicChannel.id]: state },
        getMessages: backend,
      });
      const result = await fetcher.fetch(source);
      await result.onStored!();
      read.push(...result.items.map((i) => Number(i.url.split("/").pop())));
      state = saved[0]!.lastIds.get(publicChannel.id)!;
    }
    expect(read).toEqual(all.map((m) => m.id));
    expect(state).toBe(250);
  });

  it("reads the folder again on each run, so a removed channel is dropped", async () => {
    const run = makeFetcher({ channels: [privateChannel] });
    const result = await run.fetcher.fetch(source);
    await result.onStored!();
    expect(run.getMessages).toHaveBeenCalledTimes(1);
    expect(run.saved[0]!.active).toEqual([privateChannel.id]);
  });

  it("waits for a short FLOOD_WAIT and retries", async () => {
    let calls = 0;
    const { fetcher, sleep } = makeFetcher({
      channels: [publicChannel],
      getMessages: async () => {
        if (calls++ === 0) throw Object.assign(new Error("flood"), { seconds: 5 });
        return [message(1, "After wait")];
      },
    });
    const { items } = await fetcher.fetch(source);
    expect(sleep).toHaveBeenCalledWith(6000);
    expect(items).toHaveLength(1);
  });

  it("stops the source on a long FLOOD_WAIT and still disconnects", async () => {
    const { fetcher, disconnect } = makeFetcher({
      channels: [publicChannel],
      getMessages: async () => {
        throw Object.assign(new Error("A wait of 300 seconds is required"), {
          errorMessage: "FLOOD_WAIT_300",
        });
      },
    });
    await expect(fetcher.fetch(source)).rejects.toBeInstanceOf(TelegramFloodWaitError);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("throws when the folder is missing", async () => {
    const { fetcher, disconnect } = makeFetcher({ filters: [] });
    await expect(fetcher.fetch(source)).rejects.toThrow("not found");
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("warns once and skips when the environment is missing", async () => {
    const { fetcher, connect, warn } = makeFetcher({ config: null });
    expect((await fetcher.fetch(source)).items).toEqual([]);
    expect((await fetcher.fetch(source)).items).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("hash");
  });

  it("gives the same canonical URL as telegram_web for a public channel post", async () => {
    const { fetcher } = makeFetcher({
      channels: [{ ...publicChannel, username: "channel_a" }],
      messages: { [publicChannel.id]: [message(5245, "Курорт Моркам")] },
    });
    const { items } = await fetcher.fetch(source);
    const html = `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div data-post="channel_a/5245"></div><a class="tgme_widget_message_date" href="x"><time datetime="2026-11-11T14:25:46+00:00"></time></a><div class="tgme_widget_message_text js-message_text">Курорт Моркам</div></div>`;
    const web = parseTelegramPreview(html).posts[0]!;
    expect(canonicalizeUrl(items[0]!.url)).toBe(canonicalizeUrl(web.permalink));
  });
});

describe("readTelegramFolderConfig", () => {
  it("names the missing variables and never their values", () => {
    expect(readTelegramFolderConfig({ TELEGRAM_API_ID: 1, TELEGRAM_API_HASH: "h" })).toEqual({
      missing: ["TELEGRAM_SESSION", "TELEGRAM_FOLDER_TITLE"],
    });
    expect(
      readTelegramFolderConfig({
        TELEGRAM_API_ID: 1,
        TELEGRAM_API_HASH: "h",
        TELEGRAM_SESSION: "s",
        TELEGRAM_FOLDER_TITLE: "t",
      }),
    ).toEqual({ config: { apiId: 1, apiHash: "h", session: "s", folderTitle: "t" } });
  });
});
