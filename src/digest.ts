import { parseArgs } from "node:util";
import { ConfigError, loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { buildAndSendDigest } from "./digest/service.js";
import { createLogger } from "./logger.js";
import type { DigestKind } from "./pipeline/rank.js";
import { loadProfileOrExample } from "./profile.js";

const USAGE = "Usage: pnpm digest --slot morning|evening [--dry-run]";

function parseCli(argv: string[]): { kind: DigestKind; dryRun: boolean } {
  const { values } = parseArgs({
    args: argv,
    options: { slot: { type: "string" }, "dry-run": { type: "boolean", default: false } },
    strict: true,
  });
  if (values.slot !== "morning" && values.slot !== "evening") {
    throw new ConfigError(`--slot must be "morning" or "evening". ${USAGE}`);
  }
  return { kind: values.slot, dryRun: values["dry-run"] === true };
}

/** Build one digest for a slot, send it to the owner, and exit. */
async function main(): Promise<number> {
  const { kind, dryRun } = parseCli(process.argv.slice(2));
  const { env } = loadConfig();
  const logger = createLogger({ nodeEnv: env.NODE_ENV, level: env.LOG_LEVEL });
  const profile = loadProfileOrExample(env.CONFIG_DIR, logger);
  const { db, client } = createDb(env.DATABASE_URL, { max: 2 });
  try {
    const result = await buildAndSendDigest({
      env,
      db,
      logger,
      profile,
      kind,
      dryRun,
      print: (text) => console.log(text),
    });
    const summary = `Digest ${kind}: ${result.status}, ${result.stories} stories, ${result.messages} messages${result.degraded ? " (degraded)" : ""}`;
    logger.info(result, "Digest run finished");
    console.log(summary);
    return 0;
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      "Digest failed",
    );
    return 1;
  } finally {
    await client.end({ timeout: 5 });
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
