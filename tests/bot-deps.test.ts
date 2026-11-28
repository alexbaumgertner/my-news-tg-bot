import { describe, expect, it } from "vitest";
import { createBot } from "../src/bot/bot.js";
import { createBotDeps } from "../src/bot/deps.js";
import { LockBusyError, type WithLock } from "../src/digest/lock.js";
import { parseEnv } from "../src/config.js";

const env = parseEnv({
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  TELEGRAM_BOT_TOKEN: "123:abc",
  TELEGRAM_OWNER_ID: "1",
});

function makeDeps(withLock?: WithLock) {
  return createBotDeps({
    env,
    db: {} as never,
    logger: {} as never,
    profile: {} as never,
    withLock,
  });
}

describe("createBotDeps", () => {
  it("passes buildDigest to the bot", () => {
    expect(typeof makeDeps().buildDigest).toBe("function");
  });

  it("passes the token and the owner from the config", () => {
    const deps = makeDeps();
    expect(deps.token).toBe("123:abc");
    expect(deps.ownerId).toBe(1);
  });
});

describe("/digest with the real wiring", () => {
  async function run(withLock: WithLock) {
    const sent: string[] = [];
    const bot = createBot(makeDeps(withLock));
    bot.botInfo = { id: 123, is_bot: true, first_name: "t", username: "t_bot" } as never;
    bot.api.config.use((_prev, method, payload) => {
      if (method === "sendMessage") sent.push((payload as { text: string }).text);
      return Promise.resolve({ ok: true, result: true } as never);
    });
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        date: 0,
        chat: { id: 1, type: "private", first_name: "x" },
        from: { id: 1, is_bot: false, first_name: "x" },
        text: "/digest",
        entities: [{ type: "bot_command", offset: 0, length: 7 }],
      },
    } as never);
    return sent;
  }

  it("never answers that the builder is missing", async () => {
    const busy: WithLock = () => Promise.reject(new LockBusyError());
    const sent = await run(busy);
    expect(sent).not.toContain("The digest builder is not available yet.");
  });
});
