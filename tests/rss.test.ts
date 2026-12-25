import { once } from "node:events";
import { request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { XMLParser } from "fast-xml-parser";
import { pino } from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRss, type FeedItem } from "../src/rss/feed.js";
import { startFeedServer } from "../src/rss/server.js";

const item = (over: Partial<FeedItem> = {}): FeedItem => ({
  id: 7,
  headline: "Agents & tools: a <b> test",
  summary: "Summary.",
  whyMe: "It changes your work.",
  url: "https://x.example/a?b=1&c=2",
  sentAt: new Date("2026-12-25T04:30:11Z"),
  ...over,
});

const parse = (xml: string) =>
  new XMLParser({ ignoreAttributes: false, isArray: (name) => name === "item" }).parse(xml).rss
    .channel;

describe("buildRss", () => {
  it("escapes the text and sets all item fields", () => {
    const xml = buildRss([item()]);
    expect(xml).toContain("<title>Agents &amp; tools: a &lt;b&gt; test</title>");
    expect(parse(xml).item).toEqual([
      {
        title: "Agents & tools: a <b> test",
        link: "https://x.example/a?b=1&c=2",
        description: "Summary.\n\nIt changes your work.",
        guid: { "#text": "digest-item-7", "@_isPermaLink": "false" },
        pubDate: "Fri, 25 Dec 2026 04:30:11 GMT",
      },
    ]);
  });

  it("removes characters that XML does not allow", () => {
    const xml = buildRss([item({ headline: "A\u0000B\u000bC\ud800" })]);
    expect(parse(xml).item[0].title).toBe("ABC\ufffd");
  });

  it("omits an empty why-me line and builds a feed without items", () => {
    expect(parse(buildRss([item({ whyMe: null })])).item[0].description).toBe("Summary.");
    expect(parse(buildRss([])).item).toBeUndefined();
  });
});

describe("startFeedServer", () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((s) => s.close()));

  const start = async (loadItems: () => Promise<FeedItem[]>) => {
    const server = startFeedServer({ port: 0, loadItems, logger: pino({ level: "silent" }) });
    servers.push(server);
    await once(server, "listening");
    return server.address() as AddressInfo;
  };
  const get = (port: number, path: string, options: { host?: string; method?: string } = {}) =>
    new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            path,
            method: options.method ?? "GET",
            headers: { host: options.host ?? `127.0.0.1:${port}` },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
          },
        );
        req.on("error", reject);
        req.end();
      },
    );

  it("serves the feed on the loopback interface only", async () => {
    const { address, port } = await start(async () => [item()]);
    expect(address).toBe("127.0.0.1");
    const res = await get(port, "/digest.xml");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/rss+xml; charset=utf-8");
    expect(parse(res.body).item).toHaveLength(1);
  });

  it("rejects a foreign Host header, other paths and other methods", async () => {
    const loadItems = vi.fn(async () => [item()]);
    const { port } = await start(loadItems);
    expect((await get(port, "/digest.xml", { host: "evil.example" })).status).toBe(403);
    expect((await get(port, "/")).status).toBe(404);
    expect((await get(port, "/digest.xml", { method: "POST" })).status).toBe(405);
    expect(loadItems).not.toHaveBeenCalled();
  });

  it("answers 500 without details when the database fails", async () => {
    const { port } = await start(async () => {
      throw new Error("secret detail");
    });
    const res = await get(port, "/digest.xml");
    expect(res.status).toBe(500);
    expect(res.body).toBe("Internal error\n");
  });

  it("does not throw when the port is in use", async () => {
    const { port } = await start(async () => []);
    const logger = pino({ level: "silent" });
    const error = vi.spyOn(logger, "error");
    startFeedServer({ port, loadItems: async () => [], logger });
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
  });
});
