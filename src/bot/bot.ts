import { Bot } from "grammy";
import type { BotCommand } from "grammy/types";
import type { Db } from "../db/client.js";
import { LockBusyError } from "../digest/lock.js";
import type { DigestResult } from "../digest/run.js";
import { parseFeedback } from "../feedback/callback.js";
import { createDbFeedbackStore, type FeedbackStore } from "../feedback/store.js";
import { DEFAULT_FEEDBACK_CONFIG, type FeedbackConfig } from "../feedback/rules.js";
import { formatDigestHeader, formatInfo, getLastDigest, getSourceStatus } from "./info.js";
import { parseLanguage, parseSchedule } from "./parse.js";
import { getSettings, updateSettings } from "./settings.js";

export const COMMANDS: BotCommand[] = [
  { command: "start", description: "Bind this chat" },
  { command: "digest", description: "Build a digest now" },
  { command: "lang", description: "Set output language: ru or en" },
  { command: "schedule", description: "Show or set digest times" },
  { command: "info", description: "Bot version and source status" },
  { command: "last", description: "Show the last digest" },
];

/** The Bot API accepts at most 100 message ids in one `copyMessages` call. */
const COPY_CHUNK = 100;

export interface BotDeps {
  token: string;
  ownerId: number;
  db: Db;
  /** Bounds of the feedback multipliers. Default: the defaults of `FEEDBACK_*`. */
  feedback?: FeedbackConfig;
  /** Stores votes. Default: on `db`. Tests may pass a fake. */
  feedbackStore?: FeedbackStore;
  /** Build and send a digest to a chat now. Throws `LockBusyError` when a run holds the lock. */
  buildDigest?: (userId: number, chatId: number) => Promise<DigestResult | void>;
  /** Version string for /info. Resolve it once at startup. */
  version?: string;
  now?: () => Date;
}

export function createBot(deps: BotDeps): Bot {
  const { ownerId, db } = deps;
  const bot = new Bot(deps.token);

  // Whitelist: drop every update that does not come from the owner. No reply.
  bot.use(async (ctx, next) => {
    if (ctx.from?.id !== ownerId) return;
    await next();
  });

  bot.command("start", async (ctx) => {
    await updateSettings(db, ownerId, { chatId: ctx.chat.id });
    await ctx.reply(
      "Ready. Commands: /digest, /lang ru|en, /schedule, /info, /last. Use /schedule morning 07:30 to set a time.",
    );
  });

  bot.command("info", async (ctx) => {
    const settings = await getSettings(db, ownerId);
    const status = await getSourceStatus(db, ownerId);
    const now = (deps.now ?? (() => new Date()))();
    await ctx.reply(formatInfo(deps.version ?? "unknown", status, settings.timezone, now));
  });

  bot.command("last", async (ctx) => {
    const digest = await getLastDigest(db, ownerId);
    if (!digest) {
      await ctx.reply("No digest yet.");
      return;
    }
    const settings = await getSettings(db, ownerId);
    const header = formatDigestHeader(digest, settings.timezone);
    // The digest went to the bound chat. Fall back to this chat.
    const fromChatId = settings.chatId ?? ctx.chat.id;
    const total = digest.messageIds.length;
    let headerSent = false;
    let copied = 0;
    try {
      if (total === 0) throw new Error("no stored message ids");
      await ctx.reply(header);
      headerSent = true;
      for (let i = 0; i < total; i += COPY_CHUNK) {
        // Telegram skips messages that it cannot copy. Count the ids that it returns.
        const result = await ctx.api.copyMessages(
          ctx.chat.id,
          fromChatId,
          digest.messageIds.slice(i, i + COPY_CHUNK),
        );
        copied += result.length;
      }
      if (copied < total) {
        await ctx.reply(
          `${total - copied} of ${total} messages are not available. They may be deleted.`,
        );
      }
    } catch (error) {
      console.error("last digest copy failed", error);
      const notice = "The messages are not available. They may be deleted or too old.";
      await ctx.reply(headerSent ? notice : `${header}\n${notice}`);
    }
  });

  bot.command("digest", async (ctx) => {
    if (!deps.buildDigest) {
      await ctx.reply("The digest builder is not available yet.");
      return;
    }
    await ctx.reply("Building the digest…");
    try {
      const result = await deps.buildDigest(ownerId, ctx.chat.id);
      if (result?.status === "already_sent") {
        await ctx.reply("The digest of this slot was already sent today.");
      } else if (result?.status === "in_progress") {
        await ctx.reply("A digest of this slot is being sent. Try again later.");
      }
    } catch (error) {
      if (error instanceof LockBusyError) {
        await ctx.reply("Another digest or collection run is active. Try again in a few minutes.");
        return;
      }
      console.error("digest failed", error);
      await ctx.reply("The digest failed. See the logs.");
    }
  });

  bot.command("lang", async (ctx) => {
    const arg = ctx.match.trim();
    if (!arg) {
      const settings = await getSettings(db, ownerId);
      await ctx.reply(`Language: ${settings.language}. Use /lang ru or /lang en.`);
      return;
    }
    const language = parseLanguage(arg);
    if (!language) {
      await ctx.reply("Use /lang ru or /lang en.");
      return;
    }
    await updateSettings(db, ownerId, { language });
    await ctx.reply(`Language set to ${language}.`);
  });

  bot.command("schedule", async (ctx) => {
    const arg = ctx.match.trim();
    if (arg) {
      const parsed = parseSchedule(arg);
      if (!parsed) {
        await ctx.reply("Use /schedule morning HH:MM or /schedule evening HH:MM.");
        return;
      }
      await updateSettings(
        db,
        ownerId,
        parsed.slot === "morning" ? { morningTime: parsed.time } : { eveningTime: parsed.time },
      );
    }
    const s = await getSettings(db, ownerId);
    await ctx.reply(
      `Morning: ${s.morningTime}\nEvening: ${s.eveningTime}\nTime zone: ${s.timezone}`,
    );
  });

  const feedbackStore =
    deps.feedbackStore ?? createDbFeedbackStore(db, deps.feedback ?? DEFAULT_FEEDBACK_CONFIG);

  // Feedback buttons. The whitelist above already drops a press from anyone but the owner.
  bot.on("callback_query:data", async (ctx) => {
    const action = parseFeedback(ctx.callbackQuery.data);
    if (!action) {
      // Not a feedback button. Answer so that the client stops the spinner.
      await ctx.answerCallbackQuery();
      return;
    }
    let text: string;
    try {
      const outcome = await feedbackStore.press(ownerId, action);
      if (outcome.status === "not_found")
        text = "This digest was replaced. Use the buttons of the newest one.";
      else if (outcome.vote === "up") text = "👍 Noted";
      else if (outcome.vote === "down") text = "👎 Noted";
      else text = "Vote removed";
    } catch (error) {
      console.error("feedback failed", error);
      text = "Could not save the vote. Try again.";
    }
    await ctx.answerCallbackQuery({ text });
  });

  return bot;
}

/** Register the command list with the Bot API, then start long polling. */
export async function startBot(bot: Bot, onStart: () => void): Promise<void> {
  await bot.api.setMyCommands(COMMANDS);
  await bot.start({ onStart });
}
