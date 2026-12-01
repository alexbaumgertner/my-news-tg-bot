import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { digests, sources } from "../db/schema.js";

const MAX_FAILING_SHOWN = 10;

export interface SourceStatus {
  active: number;
  ok: number;
  /** Slugs of the failing sources, sorted. */
  failing: string[];
  lastSuccessAt: Date | null;
}

/** Count the active sources of a user. Inactive sources are not counted. */
export async function getSourceStatus(db: Db, userId: number): Promise<SourceStatus> {
  const rows = await db
    .select({
      slug: sources.slug,
      lastSuccessAt: sources.lastSuccessAt,
      consecutiveFailures: sources.consecutiveFailures,
    })
    .from(sources)
    .where(and(eq(sources.userId, userId), eq(sources.active, true)));
  const failing: string[] = [];
  let ok = 0;
  let lastSuccessAt: Date | null = null;
  for (const row of rows) {
    if (row.lastSuccessAt && row.consecutiveFailures === 0) ok++;
    else failing.push(row.slug);
    if (row.lastSuccessAt && (!lastSuccessAt || row.lastSuccessAt > lastSuccessAt)) {
      lastSuccessAt = row.lastSuccessAt;
    }
  }
  failing.sort();
  return { active: rows.length, ok, failing, lastSuccessAt };
}

export interface LastDigest {
  id: number;
  kind: string;
  sentAt: Date | null;
  messageIds: number[];
}

/** Find the newest digest with status "sent". Return null when there is none. */
export async function getLastDigest(db: Db, userId: number): Promise<LastDigest | null> {
  const [row] = await db
    .select({
      id: digests.id,
      kind: digests.kind,
      sentAt: digests.sentAt,
      createdAt: digests.createdAt,
      messageIds: digests.telegramMessageIds,
    })
    .from(digests)
    .where(and(eq(digests.userId, userId), eq(digests.status, "sent")))
    .orderBy(desc(digests.sentAt), desc(digests.id))
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    kind: row.kind,
    sentAt: row.sentAt ?? row.createdAt,
    messageIds: row.messageIds ?? [],
  };
}

function formatLocal(date: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

export function formatAgo(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - from.getTime()) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export function formatInfo(
  version: string,
  status: SourceStatus,
  timeZone: string,
  now: Date,
): string {
  const lines = [`Version: ${version}`];
  lines.push(
    `Sources: ${status.active} active, ${status.ok} fetched, ${status.failing.length} failing`,
  );
  if (status.failing.length > 0) {
    const shown = status.failing.slice(0, MAX_FAILING_SHOWN).join(", ");
    const more = status.failing.length - MAX_FAILING_SHOWN;
    lines.push(`Failing: ${shown}${more > 0 ? ` and ${more} more` : ""}`);
  }
  lines.push(
    status.lastSuccessAt
      ? `Last collection: ${formatLocal(status.lastSuccessAt, timeZone)} (${formatAgo(status.lastSuccessAt, now)})`
      : "Last collection: never",
  );
  return lines.join("\n");
}

/** Header line of /last, for example "Morning digest, 1 December, sent 07:30". */
export function formatDigestHeader(digest: LastDigest, timeZone: string): string {
  const title = digest.kind === "morning" ? "Morning digest" : "Evening digest";
  if (!digest.sentAt) return title;
  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "numeric",
    month: "long",
  }).format(digest.sentAt);
  const time = formatLocal(digest.sentAt, timeZone).slice(11);
  return `${title}, ${day}, sent ${time}`;
}

const APP_DIR = fileURLToPath(new URL("../..", import.meta.url));

/**
 * Resolve the version once at startup: the release tag and short commit hash from git.
 * Fall back to `version` in package.json when git is not available or HEAD is not on a tag.
 */
export function resolveVersion(appDir: string = APP_DIR): string {
  try {
    const run = (args: string[]) =>
      execFileSync("git", args, {
        cwd: appDir,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    const tag = run(["describe", "--tags", "--exact-match"]);
    let hash = "";
    try {
      hash = run(["rev-parse", "--short", "HEAD"]);
    } catch {
      // The tag alone is enough.
    }
    if (tag) return hash ? `${tag} (${hash})` : tag;
  } catch {
    // Git is missing, this is not a checkout, or HEAD has no tag.
  }
  try {
    const pkg = JSON.parse(readFileSync(`${appDir}/package.json`, "utf8")) as { version?: string };
    if (pkg.version) return pkg.version;
  } catch {
    // Fall through.
  }
  return "unknown";
}
