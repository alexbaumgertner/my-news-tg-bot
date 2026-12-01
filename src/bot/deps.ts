import { feedbackConfig, type Env } from "../config.js";
import type { Db } from "../db/client.js";
import { createFlockGuard, type WithLock } from "../digest/lock.js";
import { pickSlot } from "../digest/slot.js";
import { buildAndSendDigest } from "../digest/service.js";
import type { Logger } from "pino";
import type { Profile } from "../profile.js";
import type { BotDeps } from "./bot.js";
import { resolveVersion } from "./info.js";
import { getSettings } from "./settings.js";

export interface BotDepsInput {
  env: Env;
  db: Db;
  logger: Logger;
  profile: Profile;
  /** Default: the `flock` lock of the systemd units. Tests may pass a fake. */
  withLock?: WithLock;
  now?: () => Date;
}

/** Build the dependencies of the bot from the configuration. */
export function createBotDeps(input: BotDepsInput): BotDeps {
  const { env, db, logger, profile } = input;
  const withLock = input.withLock ?? createFlockGuard();
  const now = input.now ?? (() => new Date());
  return {
    token: env.TELEGRAM_BOT_TOKEN,
    ownerId: env.TELEGRAM_OWNER_ID,
    db,
    feedback: feedbackConfig(env),
    version: resolveVersion(),
    buildDigest: async (_userId, chatId) => {
      const settings = await getSettings(db, env.TELEGRAM_OWNER_ID);
      const kind = pickSlot(now(), settings.timezone);
      // The lock keeps a manual digest apart from a timer digest and a pipeline run.
      return withLock(async () => {
        const result = await buildAndSendDigest({ env, db, logger, profile, kind, chatId });
        logger.info(result, "Manual digest finished");
        return result;
      });
    },
  };
}
