import { describe, expect, it } from "vitest";
import { createHostedEmbeddingsClient } from "../src/pipeline/embeddings.js";

const DIMS = 3;

function okResponse(count: number, offset = 0): Response {
  const data = Array.from({ length: count }, (_, index) => ({
    index,
    embedding: [offset + index, 1, 0],
  }));
  return new Response(JSON.stringify({ data }), { status: 200 });
}

function client(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
  return createHostedEmbeddingsClient({
    apiKey: "key",
    url: "https://embeddings.example/v1",
    model: "m",
    userAgent: "test",
    dimensions: DIMS,
    batchSize: 2,
    baseDelayMs: 1,
    sleep: async () => {},
    fetchImpl,
    ...extra,
  });
}

describe("hosted embeddings client", () => {
  it("splits texts into batches and keeps the order", async () => {
    const sizes: number[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { input: string[] };
      sizes.push(body.input.length);
      return okResponse(body.input.length, sizes.length * 10);
    }) as unknown as typeof fetch;
    const vectors = await client(fetchImpl).embed(["a", "b", "c"]);
    expect(sizes).toEqual([2, 1]);
    expect(vectors.map((v) => v[0])).toEqual([10, 11, 20]);
  });

  it("retries a 503 and then succeeds", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return calls < 3 ? new Response("down", { status: 503 }) : okResponse(1);
    }) as unknown as typeof fetch;
    await expect(client(fetchImpl).embed(["a"])).resolves.toHaveLength(1);
    expect(calls).toBe(3);
  });

  it("does not retry a 401 and throws", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response("no", { status: 401 });
    }) as unknown as typeof fetch;
    await expect(client(fetchImpl).embed(["a"])).rejects.toThrow(/401/);
    expect(calls).toBe(1);
  });

  it("throws after the last attempt", async () => {
    const fetchImpl = (async () => new Response("x", { status: 500 })) as unknown as typeof fetch;
    await expect(client(fetchImpl, { maxAttempts: 2 }).embed(["a"])).rejects.toThrow(/500/);
  });

  it("throws on a wrong size, a missing vector and an oversized body", async () => {
    const wrongSize = (async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }))) as never;
    await expect(client(wrongSize).embed(["a"])).rejects.toThrow(/finite numbers/);

    const missing = (async () => okResponse(1)) as never;
    await expect(client(missing).embed(["a", "b"])).rejects.toThrow(/missing/);

    const big = (async () => okResponse(2)) as never;
    await expect(client(big, { maxResponseBytes: 10 }).embed(["a", "b"])).rejects.toThrow(
      /too large/,
    );
  });

  it("throws on invalid JSON", async () => {
    const fetchImpl = (async () => new Response("<html>")) as never;
    await expect(client(fetchImpl).embed(["a"])).rejects.toThrow(/not valid JSON/);
  });

  describe("HTTP 429", () => {
    function limited(headers: Record<string, string>, failures: number) {
      let calls = 0;
      const fetchImpl = (async () => {
        calls++;
        return calls <= failures ? new Response("slow", { status: 429, headers }) : okResponse(1);
      }) as unknown as typeof fetch;
      return { fetchImpl, calls: () => calls };
    }

    it("waits for Retry-After and then succeeds", async () => {
      const waits: number[] = [];
      const { fetchImpl, calls } = limited({ "retry-after": "7" }, 4);
      const c = client(fetchImpl, { sleep: async (ms: number) => void waits.push(ms) });
      await expect(c.embed(["a"])).resolves.toHaveLength(1);
      // More attempts than the 3 for other errors.
      expect(calls()).toBe(5);
      expect(waits).toEqual([7000, 7000, 7000, 7000]);
    });

    it("backs off with jitter when Retry-After is absent", async () => {
      const waits: number[] = [];
      const { fetchImpl } = limited({}, 3);
      const c = client(fetchImpl, {
        sleep: async (ms: number) => void waits.push(ms),
        random: () => 0.5,
      });
      await expect(c.embed(["a"])).resolves.toHaveLength(1);
      expect(waits).toEqual([1500, 3000, 6000]);
    });

    it("never waits longer than the single pause cap", async () => {
      const waits: number[] = [];
      const { fetchImpl } = limited({}, 7);
      const c = client(fetchImpl, {
        sleep: async (ms: number) => void waits.push(ms),
        random: () => 0.99,
        maxRateLimitWaitMs: 10_000_000,
      });
      await c.embed(["a"]);
      expect(Math.max(...waits)).toBeLessThanOrEqual(60_000);
    });

    it("gives up when Retry-After is longer than the cap", async () => {
      const { fetchImpl, calls } = limited({ "retry-after": "3600" }, 10);
      await expect(client(fetchImpl).embed(["a"])).rejects.toThrow(/429/);
      expect(calls()).toBe(1);
    });

    it("gives up when the total wait passes the cap", async () => {
      const { fetchImpl, calls } = limited({ "retry-after": "30" }, 100);
      const c = client(fetchImpl, { maxRateLimitWaitMs: 70_000 });
      await expect(c.embed(["a"])).rejects.toThrow(/429/);
      expect(calls()).toBe(3);
    });

    it("gives up after the attempt limit", async () => {
      const { fetchImpl, calls } = limited({ "retry-after": "1" }, 100);
      await expect(client(fetchImpl, { maxRateLimitAttempts: 4 }).embed(["a"])).rejects.toThrow(
        /429/,
      );
      expect(calls()).toBe(4);
    });
  });

  it("puts the status and a clean, cut body in the error, without secrets", async () => {
    const body = `bad\u0000input\n${"x".repeat(1000)}`;
    const fetchImpl = (async () => new Response(body, { status: 400 })) as unknown as typeof fetch;
    const error = (await client(fetchImpl)
      .embed(["a"])
      .catch((e: unknown) => e)) as Error;
    expect(error.message).toMatch(/HTTP 400: bad input/);
    expect(error.message.length).toBeLessThan(400);
    expect(error.message.includes("\u0000")).toBe(false);
    expect(error.message).not.toMatch(/key|Bearer/);
  });

  it("splits a batch on HTTP 400 and skips only the bad input", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls++;
      const { input } = JSON.parse(init.body as string) as { input: string[] };
      if (input.includes("bad")) return new Response("input too long", { status: 400 });
      return okResponse(input.length, 5);
    }) as unknown as typeof fetch;
    const outcome = await client(fetchImpl, { batchSize: 4 }).embedTolerant!([
      "a",
      "bad",
      "c",
      "d",
    ]);
    expect(outcome.vectors.map((v) => v !== null)).toEqual([true, false, true, true]);
    expect(outcome.rejected).toHaveLength(1);
    expect(outcome.rejected[0]).toMatchObject({ index: 1 });
    expect(outcome.rejected[0]!.message).toContain("input too long");
    // 400 is not retried as a transient error: 1 full + 2 halves + 2 singles + ... no repeats.
    expect(calls).toBe(5);
  });

  it("still throws other errors in tolerant mode", async () => {
    const fetchImpl = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(client(fetchImpl).embedTolerant!(["a"])).rejects.toThrow(/401/);
  });
});
