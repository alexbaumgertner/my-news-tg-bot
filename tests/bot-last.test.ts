import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/bot/info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/bot/info.js")>()),
  getLastDigest: vi.fn(),
}));
vi.mock("../src/bot/settings.js", () => ({
  getSettings: vi.fn(async () => ({ chatId: 1, timezone: "UTC" })),
  updateSettings: vi.fn(),
}));

import { createBot } from "../src/bot/bot.js";
import { getLastDigest } from "../src/bot/info.js";

interface Call {
  method: string;
  payload: Record<string, unknown>;
}

function setup(copy: (payload: Record<string, unknown>) => unknown) {
  const calls: Call[] = [];
  const bot = createBot({ token: "123:abc", ownerId: 1, db: {} as never });
  bot.botInfo = { id: 123, is_bot: true, first_name: "t", username: "t_bot" } as never;
  bot.api.config.use((_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (method === "copyMessages") {
      return Promise.resolve({
        ok: true,
        result: copy(payload as Record<string, unknown>),
      } as never);
    }
    return Promise.resolve({ ok: true, result: true } as never);
  });
  const send = () =>
    bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        date: 0,
        chat: { id: 1, type: "private" as const, first_name: "x" },
        from: { id: 1, is_bot: false, first_name: "x" },
        text: "/last",
        entities: [{ type: "bot_command" as const, offset: 0, length: 5 }],
      },
    });
  const texts = () => calls.filter((c) => c.method === "sendMessage").map((c) => c.payload.text);
  return { send, texts, calls };
}

describe("/last copy result", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getLastDigest).mockResolvedValue({
      kind: "morning",
      sentAt: new Date("2026-12-01T07:30:00Z"),
      messageIds: [10, 11, 12],
    } as never);
  });

  it("sends only the header when all messages are copied", async () => {
    const { send, texts } = setup((p) =>
      (p.message_ids as number[]).map((id) => ({ message_id: id })),
    );
    await send();
    expect(texts()).toHaveLength(1);
  });

  it("notifies once when fewer ids are returned", async () => {
    const { send, texts } = setup(() => [{ message_id: 20 }]);
    await send();
    const t = texts();
    expect(t).toHaveLength(2);
    expect(t[1]).toBe("2 of 3 messages are not available. They may be deleted.");
  });

  it("does not repeat the header when a copy throws", async () => {
    const { send, texts, calls } = setup(() => {
      throw new Error("boom");
    });
    await send();
    expect(calls.some((c) => c.method === "copyMessages")).toBe(true);
    const t = texts();
    expect(t).toHaveLength(2);
    expect(t[1]).toBe("The messages are not available. They may be deleted or too old.");
    expect(t.filter((x) => String(x).startsWith("Morning digest"))).toHaveLength(1);
  });
});
