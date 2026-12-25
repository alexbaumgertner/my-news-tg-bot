import { createServer, type Server } from "node:http";
import type { Logger } from "pino";
import { buildRss, type FeedItem } from "./feed.js";

/** Only programs on this host can read the feed. */
const HOST = "127.0.0.1";
export const FEED_PATH = "/digest.xml";

export interface FeedServerOptions {
  port: number;
  loadItems: () => Promise<FeedItem[]>;
  logger: Logger;
}

/**
 * Serve the digest feed on the loopback interface. An error of this server (for example, a port in
 * use) is logged and does not stop the bot.
 */
export function startFeedServer({ port, loadItems, logger }: FeedServerOptions): Server {
  const server = createServer((req, res) => {
    const reply = (status: number, body: string, type = "text/plain; charset=utf-8"): void => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    // A web page can point its own domain at 127.0.0.1 (DNS rebinding). Such a request has a
    // different Host header.
    const hostname = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (hostname !== HOST && hostname !== "localhost") return reply(403, "Forbidden\n");
    if (req.method !== "GET" && req.method !== "HEAD") return reply(405, "Method not allowed\n");
    if (req.url?.split("?")[0] !== FEED_PATH) return reply(404, "Not found\n");
    loadItems()
      .then((items) => reply(200, buildRss(items), "application/rss+xml; charset=utf-8"))
      .catch((err: unknown) => {
        logger.error({ err }, "Digest feed failed");
        reply(500, "Internal error\n");
      });
  });
  server.on("error", (err) => logger.error({ err, port }, "Digest feed server error"));
  server.listen(port, HOST, () => logger.info({ port, path: FEED_PATH }, "Digest feed started"));
  return server;
}
