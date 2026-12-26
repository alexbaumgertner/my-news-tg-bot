import { createBot, startBot } from "./bot/bot.js";
import { createBotDeps } from "./bot/deps.js";
import { ConfigError, loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { createLogger } from "./logger.js";
import { loadProfileOrExample } from "./profile.js";
import { loadFeedItems } from "./rss/feed.js";
import { startFeedServer } from "./rss/server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({ nodeEnv: config.env.NODE_ENV, level: config.env.LOG_LEVEL });
  logger.info({ sources: config.sources.length }, "Configuration loaded");

  const { db, client } = createDb(config.env.DATABASE_URL);
  const profile = loadProfileOrExample(config.env.CONFIG_DIR, logger);
  const bot = createBot(createBotDeps({ env: config.env, db, logger, profile }));
  bot.catch((err) => logger.error({ err: err.error }, "Bot error"));

  const feedServer =
    config.env.RSS_PORT > 0
      ? startFeedServer({
          port: config.env.RSS_PORT,
          loadItems: () => loadFeedItems(db, config.env.TELEGRAM_OWNER_ID),
          logger,
        })
      : null;

  const stop = async (): Promise<void> => {
    feedServer?.close();
    feedServer?.closeAllConnections();
    await bot.stop();
    await client.end();
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());

  await startBot(bot, () => logger.info("Bot started (long polling)"));
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
});
