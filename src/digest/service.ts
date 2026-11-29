import { feedbackConfig, type Env } from "../config.js";
import type { Db } from "../db/client.js";
import { getSettings } from "../bot/settings.js";
import { AnthropicProvider } from "../llm/anthropic.js";
import { DIGEST_LANGUAGES, type DigestLanguage } from "../llm/compose-schema.js";
import { pricingFromEnv } from "../llm/pricing.js";
import { createDbScoringStore } from "../llm/score-store.js";
import type { Logger } from "pino";
import type { DigestKind } from "../pipeline/rank.js";
import type { Profile } from "../profile.js";
import { withRetry } from "./retry.js";
import { runDigest, type DigestResult } from "./run.js";
import { createGrammySender } from "./sender.js";
import { createDbDigestStore } from "./store.js";

/** Hours of stories that a digest considers. Also the window of the footer counts. */
export const WINDOW_HOURS = 24;

export interface BuildAndSendOptions {
  env: Env;
  db: Db;
  logger: Logger;
  profile: Profile;
  kind: DigestKind;
  dryRun?: boolean;
  /** Target chat. Default: the chat of the settings, then the owner. */
  chatId?: number;
  /** Prints the messages of a dry run. */
  print?: (text: string) => void;
}

/** Build one digest for a slot and send it. Throws when the digest cannot be built or sent. */
export async function buildAndSendDigest(options: BuildAndSendOptions): Promise<DigestResult> {
  const { env, db, logger, profile, kind } = options;
  const settings = await getSettings(db, env.TELEGRAM_OWNER_ID);
  if (!(DIGEST_LANGUAGES as readonly string[]).includes(settings.language)) {
    throw new Error(`Digest language "${settings.language}" is not supported yet`);
  }
  return runDigest({
    store: createDbDigestStore({
      db,
      userId: env.TELEGRAM_OWNER_ID,
      profile,
      windowHours: WINDOW_HOURS,
      feedback: feedbackConfig(env),
    }),
    sender: withRetry(createGrammySender(env.TELEGRAM_BOT_TOKEN), logger),
    usageStore: createDbScoringStore(db, env.TELEGRAM_OWNER_ID),
    provider: env.ANTHROPIC_API_KEY
      ? new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY })
      : null,
    logger,
    profile,
    kind,
    language: settings.language as DigestLanguage,
    timeZone: settings.timezone,
    // A private chat has the same id as the user.
    chatId: options.chatId ?? settings.chatId ?? env.TELEGRAM_OWNER_ID,
    dryRun: options.dryRun ?? false,
    print: options.print ?? (() => undefined),
    windowHours: WINDOW_HOURS,
    model: env.LLM_MODEL,
    maxChars: env.SCORING_MAX_CHARS,
    excerpt: {
      paragraphs: env.DIGEST_EXCERPT_PARAGRAPHS,
      maxChars: env.DIGEST_EXCERPT_MAX_CHARS,
    },
    maxOutputTokens: env.COMPOSE_MAX_OUTPUT_TOKENS,
    pricing: pricingFromEnv(env),
    dailyLimitUsd: env.LLM_DAILY_LIMIT_USD,
    monthlyLimitUsd: env.LLM_MONTHLY_LIMIT_USD,
  });
}
