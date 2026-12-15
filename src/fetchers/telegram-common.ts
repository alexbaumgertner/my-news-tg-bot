// Helpers shared by the Telegram fetchers (`telegram_web` and `telegram_folder`).

const MAX_TITLE_LENGTH = 120;

/** True for an absolute http(s) URL that does not point to Telegram. */
export function isExternalUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return !(host === "t.me" || host.endsWith(".t.me") || host === "telegram.me");
}

/** First non-empty line of a text, cut at 120 characters. */
export function makeTitle(text: string): string {
  const line = text.split("\n").find((l) => l.length > 0) ?? "";
  return line.length > MAX_TITLE_LENGTH
    ? `${line.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`
    : line;
}
