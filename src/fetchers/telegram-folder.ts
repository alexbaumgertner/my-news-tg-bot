import { and, eq, notInArray, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "../db/client.js";
import { telegramChannelState } from "../db/schema.js";
import { isExternalUrl, makeTitle } from "./telegram-common.js";
import type { FetchResult, FetchSource, Fetcher, RawItem } from "./types.js";

const DAY_MS = 86_400_000;
const DEFAULT_LOOKBACK_DAYS = 2;
/** Maximum number of posts read for a channel that has no stored state. */
const FIRST_RUN_MAX_POSTS = 50;
/** Maximum number of posts read for one channel in one run. */
const RUN_MAX_POSTS = 100;
/** Maximum number of channels in one run. A Telegram folder holds fewer chats than this. */
const MAX_CHANNELS = 200;
const DEFAULT_PAUSE_MS = 1000;
/** Wait for FLOOD_WAIT_X when X is at most this many seconds. Stop the run when X is larger. */
const MAX_FLOOD_WAIT_SECONDS = 60;
const MAX_FLOOD_ATTEMPTS = 3;

const URL_IN_TEXT = /https?:\/\/[^\s<>"]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}»”'"]+$/;
const FLOOD_WAIT_MESSAGE = /FLOOD_WAIT_(\d+)/;

/** The part of a GramJS input peer that this fetcher reads. */
export interface PeerLike {
  className: string;
}

/** The part of a GramJS dialog filter (a chat folder) that this fetcher reads. */
export interface DialogFilterLike {
  className: string;
  /** A string in old layers. A `TextWithEntities` object in current layers. */
  title?: string | { text?: string };
  includePeers?: PeerLike[];
  pinnedPeers?: PeerLike[];
}

export interface EntityLike {
  className: string;
  offset: number;
  length: number;
  url?: string;
}

/** The part of a GramJS message that this fetcher reads. `date` is in seconds. */
export interface MessageLike {
  className: string;
  id: number;
  date: number;
  message?: string;
  entities?: EntityLike[];
  groupedId?: unknown;
  media?: { className: string; webpage?: { url?: string } } | null;
}

/** A channel that the session can read. `peer` is opaque: only the session uses it. */
export interface ChannelInfo {
  /** Channel id without the -100 prefix. */
  id: string;
  title: string;
  username: string | null;
  broadcast: boolean;
  peer: unknown;
}

/** A connected read-only MTProto session. The real one is in `telegram-gramjs.ts`. */
export interface TelegramSession {
  getDialogFilters(): Promise<DialogFilterLike[]>;
  resolveChannels(peers: PeerLike[]): Promise<ChannelInfo[]>;
  /**
   * Messages with an id above `minId`, at most `limit`.
   * `oldestFirst` false: the newest ones, newest first.
   * `oldestFirst` true: the ones right after `minId`, oldest first.
   */
  getMessages(
    channel: ChannelInfo,
    options: { minId: number; limit: number; oldestFirst: boolean },
  ): Promise<MessageLike[]>;
  disconnect(): Promise<void>;
}

export interface TelegramFolderConfig {
  apiId: number;
  apiHash: string;
  session: string;
  folderTitle: string;
}

const ENV_NAMES = [
  ["TELEGRAM_API_ID", "apiId"],
  ["TELEGRAM_API_HASH", "apiHash"],
  ["TELEGRAM_SESSION", "session"],
  ["TELEGRAM_FOLDER_TITLE", "folderTitle"],
] as const;

/** Read the four Telegram variables. Returns the names of the missing ones when any is unset. */
export function readTelegramFolderConfig(env: {
  TELEGRAM_API_ID?: number;
  TELEGRAM_API_HASH?: string;
  TELEGRAM_SESSION?: string;
  TELEGRAM_FOLDER_TITLE?: string;
}): { config: TelegramFolderConfig } | { missing: string[] } {
  const missing = ENV_NAMES.filter(([name]) => env[name] === undefined).map(([name]) => name);
  if (missing.length > 0) return { missing };
  return {
    config: {
      apiId: env.TELEGRAM_API_ID!,
      apiHash: env.TELEGRAM_API_HASH!,
      session: env.TELEGRAM_SESSION!,
      folderTitle: env.TELEGRAM_FOLDER_TITLE!,
    },
  };
}

export interface ChannelStateStore {
  /** Last stored message id per channel id. */
  load(sourceId: number): Promise<Map<string, number>>;
  /** Save the ids. Remove the state of every channel that is not in `activeChannelIds`. */
  save(sourceId: number, lastIds: Map<string, number>, activeChannelIds: string[]): Promise<void>;
}

/** Keeps the last message id per channel in `telegram_channel_state`. */
export class DbChannelStateStore implements ChannelStateStore {
  constructor(
    private readonly db: Db,
    private readonly userId: number,
  ) {}

  async load(sourceId: number): Promise<Map<string, number>> {
    const rows = await this.db
      .select()
      .from(telegramChannelState)
      .where(
        and(
          eq(telegramChannelState.userId, this.userId),
          eq(telegramChannelState.sourceId, sourceId),
        ),
      );
    return new Map(rows.map((r) => [String(r.channelId), r.lastMessageId]));
  }

  async save(
    sourceId: number,
    lastIds: Map<string, number>,
    activeChannelIds: string[],
  ): Promise<void> {
    const values = [...lastIds].map(([channelId, lastMessageId]) => ({
      userId: this.userId,
      sourceId,
      channelId: Number(channelId),
      lastMessageId,
    }));
    if (values.length > 0) {
      await this.db
        .insert(telegramChannelState)
        .values(values)
        .onConflictDoUpdate({
          target: [telegramChannelState.sourceId, telegramChannelState.channelId],
          set: {
            lastMessageId: sql`excluded.last_message_id`,
            updatedAt: sql`now()`,
          },
        });
    }
    // A removed channel loses its state. If it returns, it starts as a first run.
    await this.db
      .delete(telegramChannelState)
      .where(
        and(
          eq(telegramChannelState.sourceId, sourceId),
          activeChannelIds.length > 0
            ? notInArray(telegramChannelState.channelId, activeChannelIds.map(Number))
            : undefined,
        ),
      );
  }
}

/** Telegram asked for a wait that is longer than the limit. */
export class TelegramFloodWaitError extends Error {
  constructor(readonly seconds: number) {
    super(`Telegram FLOOD_WAIT_${seconds}: stopped this source for this run`);
    this.name = "TelegramFloodWaitError";
  }
}

/** Seconds of a FLOOD_WAIT error from GramJS, or null for any other error. */
export function floodWaitSeconds(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const e = error as { seconds?: unknown; errorMessage?: unknown; message?: unknown };
  if (typeof e.seconds === "number" && Number.isFinite(e.seconds)) return e.seconds;
  for (const text of [e.errorMessage, e.message]) {
    if (typeof text !== "string") continue;
    const match = FLOOD_WAIT_MESSAGE.exec(text);
    if (match) return Number(match[1]);
  }
  return null;
}

function filterTitle(filter: DialogFilterLike): string | null {
  const title = filter.title;
  if (typeof title === "string") return title;
  return typeof title?.text === "string" ? title.text : null;
}

/**
 * Find the folder by title and return its channel peers. Case and outer spaces are ignored.
 * Both a normal folder and a shared chat-list folder have `includePeers`.
 * Returns null when no folder has the title.
 */
export function folderChannelPeers(
  filters: DialogFilterLike[],
  folderTitle: string,
): PeerLike[] | null {
  const wanted = folderTitle.trim().toLowerCase();
  const filter = filters.find((f) => filterTitle(f)?.trim().toLowerCase() === wanted);
  if (!filter) return null;
  const peers = [...(filter.pinnedPeers ?? []), ...(filter.includePeers ?? [])];
  return peers.filter((p) => p.className === "InputPeerChannel");
}

function stripTrailingPunctuation(url: string): string {
  return url.replace(TRAILING_PUNCTUATION, "");
}

/** First link of the post that does not point to Telegram: entities, then text, then link preview. */
export function firstExternalLink(message: MessageLike): string | null {
  const text = message.message ?? "";
  const entities = [...(message.entities ?? [])].sort((a, b) => a.offset - b.offset);
  for (const entity of entities) {
    let href: string | undefined;
    if (entity.className === "MessageEntityTextUrl") href = entity.url;
    else if (entity.className === "MessageEntityUrl") {
      // The entity bounds are exact. Do not trim them.
      href = text.slice(entity.offset, entity.offset + entity.length);
    }
    if (href && isExternalUrl(href)) return href;
  }
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const href = stripTrailingPunctuation(match[0]);
    if (isExternalUrl(href)) return href;
  }
  const preview =
    message.media?.className === "MessageMediaWebPage" ? message.media.webpage?.url : undefined;
  return preview && isExternalUrl(preview) ? preview : null;
}

/** Permalink of a post. A public channel has a username. A private one uses its id. */
export function permalink(channel: ChannelInfo, messageId: number): string {
  return channel.username
    ? `https://t.me/${channel.username}/${messageId}`
    : `https://t.me/c/${channel.id}/${messageId}`;
}

export interface TelegramFolderOptions {
  /** Null when an environment variable is missing. Then the fetcher warns once and skips. */
  config: TelegramFolderConfig | null;
  /** Names of the missing environment variables, for the warning. */
  missing?: string[];
  connect: (config: TelegramFolderConfig) => Promise<TelegramSession>;
  store: ChannelStateStore;
  logger: Logger;
  /** Pause between two channels. Default: 1000 ms. */
  pauseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Reads new posts of every broadcast channel in one Telegram chat folder, with a user session (MTProto).
 * The fetcher is read-only. It resolves the folder on each run, so a channel that the owner adds
 * to the folder is read in the next run, and a removed channel is not read.
 * The last message id per channel is in `telegram_channel_state`. It is saved by `onStored`,
 * after the collector stored the items. `since` is not used.
 * It throws when the folder is missing, the session is not valid or a wait is longer than 60 seconds.
 */
export class TelegramFolderFetcher implements Fetcher {
  private warnedMissing = false;

  constructor(private readonly options: TelegramFolderOptions) {}

  private sleep(ms: number): Promise<void> {
    return (this.options.sleep ?? ((n) => new Promise((r) => setTimeout(r, n))))(ms);
  }

  /** Run a request. Wait for a short FLOOD_WAIT and retry. Throw for a long one. */
  private async withFloodWait<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const seconds = floodWaitSeconds(error);
        if (seconds === null) throw error;
        if (seconds > MAX_FLOOD_WAIT_SECONDS || attempt >= MAX_FLOOD_ATTEMPTS) {
          this.options.logger.warn({ seconds }, "Telegram FLOOD_WAIT: stopping this source");
          throw new TelegramFloodWaitError(seconds);
        }
        this.options.logger.info({ seconds }, "Telegram FLOOD_WAIT: waiting");
        await this.sleep((seconds + 1) * 1000);
      }
    }
  }

  async fetch(source: FetchSource): Promise<FetchResult> {
    const { config, logger } = this.options;
    const empty: FetchResult = { items: [], notModified: false, etag: null, lastModified: null };
    if (!config) {
      if (!this.warnedMissing) {
        this.warnedMissing = true;
        logger.warn(
          { source: source.slug, missing: this.options.missing ?? [] },
          "Telegram folder source skipped: environment variables are missing",
        );
      }
      return empty;
    }
    if (source.id === undefined) throw new Error("telegram_folder needs the source id");
    const sourceId = source.id;

    const nowMs = (this.options.now ?? Date.now)();
    const lookbackMs = (source.initialLookbackDays ?? DEFAULT_LOOKBACK_DAYS) * DAY_MS;
    const pauseMs = this.options.pauseMs ?? DEFAULT_PAUSE_MS;

    const session = await this.options.connect(config);
    try {
      const filters = await this.withFloodWait(() => session.getDialogFilters());
      const peers = folderChannelPeers(filters, config.folderTitle);
      if (peers === null) throw new Error("Chat folder with the configured title not found");
      if (peers.length > MAX_CHANNELS) {
        throw new Error(`The folder has ${peers.length} channels. The limit is ${MAX_CHANNELS}.`);
      }
      const channels = (
        peers.length > 0 ? await this.withFloodWait(() => session.resolveChannels(peers)) : []
      ).filter((c) => c.broadcast);

      const state = await this.options.store.load(sourceId);
      const newState = new Map<string, number>();
      const items: RawItem[] = [];
      for (const [index, channel] of channels.entries()) {
        if (index > 0 && pauseMs > 0) await this.sleep(pauseMs);
        const last = state.get(channel.id);
        const messages = await this.withFloodWait(() =>
          session.getMessages(channel, {
            minId: last ?? 0,
            limit: last === undefined ? FIRST_RUN_MAX_POSTS : RUN_MAX_POSTS,
            // A known channel: read the backlog oldest first, so the cursor leaves no gap.
            oldestFirst: last !== undefined,
          }),
        );
        const newest = messages.reduce((max, m) => Math.max(max, m.id), last ?? 0);
        // A channel without any message stays a first run.
        if (newest > 0) newState.set(channel.id, newest);
        const cutoff = last === undefined ? nowMs - lookbackMs : null;
        items.push(...mapMessages(channel, messages, last ?? 0, cutoff, source.language));
      }
      logger.info({ channels: channels.length, items: items.length }, "Telegram folder read");
      return {
        ...empty,
        items,
        onStored: () =>
          this.options.store.save(
            sourceId,
            newState,
            channels.map((c) => c.id),
          ),
      };
    } finally {
      try {
        await session.disconnect();
      } catch (error) {
        logger.warn({ err: error }, "Telegram disconnect failed");
      }
    }
  }
}

/** Map messages of one channel to items. Oldest first. */
export function mapMessages(
  channel: ChannelInfo,
  messages: MessageLike[],
  afterId: number,
  cutoffMs: number | null,
  language: string,
): RawItem[] {
  const items: RawItem[] = [];
  const albums = new Set<string>();
  const ordered = [...messages].sort((a, b) => a.id - b.id);
  for (const message of ordered) {
    if (message.className !== "Message") continue; // Service message or empty slot.
    if (message.id <= afterId) continue;
    const publishedAt = new Date(message.date * 1000);
    if (cutoffMs !== null && publishedAt.getTime() < cutoffMs) continue;
    const text = (message.message ?? "").trim();
    const externalUrl = firstExternalLink(message);
    if (!text && !externalUrl) continue; // Media without a caption.
    if (message.groupedId !== undefined && message.groupedId !== null) {
      // An album: the caption is in one message. Use it once.
      const key = String(message.groupedId);
      if (albums.has(key)) continue;
      albums.add(key);
    }
    const link = permalink(channel, message.id);
    items.push({
      url: externalUrl ?? link,
      title: makeTitle(text) || externalUrl || link,
      text: text || null,
      textFormat: "text",
      publishedAt,
      language,
      metadata: {
        telegram: {
          channelId: channel.id,
          channelTitle: channel.title,
          postId: message.id,
          permalink: link,
        },
      },
    });
  }
  return items;
}
