import { cleanText } from "../pipeline/normalize.js";

/** Settings of the excerpt under a story. `paragraphs` 0 turns the excerpt off. */
export interface ExcerptOptions {
  paragraphs: number;
  maxChars: number;
}

/** How many characters of item text the store must load to build an excerpt. */
export function excerptSourceChars(options: ExcerptOptions | undefined): number {
  if (!options || options.paragraphs <= 0) return 0;
  // Reserve room for paragraphs that are dropped as empty or boilerplate.
  return Math.min(20_000, options.maxChars * 4);
}

const MAX_INPUT_CHARS = 20_000;
/** Do not cut a paragraph when less than this many characters of room are left. */
const MIN_PARTIAL_CHARS = 80;
const BLOCK_END = /<\/(?:p|div|li|h[1-6]|blockquote|tr|section|article)\s*>|<br\s*\/?>/gi;
const BOILERPLATE =
  /^(?:read more|continue reading|read the full (?:story|article)|click here|subscribe|share this|follow us|sign up|advertisement|the post .{0,300} appeared first on .{0,100}|(?:читать|читайте) (?:далее|полностью|продолжение)|подписывайтесь|подписаться|реклама)\b/i;
const URL_ONLY = /^(?:https?:\/\/|www\.)\S+$/i;

/**
 * Split item text into plain paragraphs. The stored text is plain with newlines at block
 * boundaries. Text that still holds HTML is converted first. Empty and boilerplate paragraphs
 * are dropped.
 */
export function toParagraphs(text: string): string[] {
  let source = text.slice(0, MAX_INPUT_CHARS);
  if (/<[a-z!/]/i.test(source) || /&[a-z#0-9]+;/i.test(source)) {
    source = cleanText(source.replace(BLOCK_END, "\n"), MAX_INPUT_CHARS);
  }
  const paragraphs: string[] = [];
  for (const line of source.split(/\n+/)) {
    const paragraph = line.replace(/\s+/g, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(paragraph)) continue;
    if (URL_ONLY.test(paragraph) || BOILERPLATE.test(paragraph)) continue;
    paragraphs.push(paragraph);
  }
  return paragraphs;
}

/** Cut at the last space before `max` characters and add an ellipsis. */
function cutAtWord(value: string, max: number): string {
  if (value.length <= max) return value;
  const head = value.slice(0, Math.max(0, max - 1));
  const space = head.lastIndexOf(" ");
  const cut = space > max / 2 ? head.slice(0, space) : head;
  return `${cut.trimEnd()}…`;
}

/**
 * Build the excerpt: the first paragraphs of the text, verbatim, as plain text with one
 * paragraph per line. Returns null when the excerpt is off or the text has no usable paragraph.
 */
export function buildExcerpt(text: string | null, options: ExcerptOptions): string | null {
  if (!text || options.paragraphs <= 0 || options.maxChars <= 0) return null;
  const out: string[] = [];
  let used = 0;
  for (const paragraph of toParagraphs(text).slice(0, options.paragraphs)) {
    const room = options.maxChars - used - (out.length > 0 ? 1 : 0);
    if (paragraph.length <= room) {
      out.push(paragraph);
      used += paragraph.length + (out.length > 1 ? 1 : 0);
      continue;
    }
    if (out.length === 0 || room >= MIN_PARTIAL_CHARS) out.push(cutAtWord(paragraph, room));
    break;
  }
  return out.length > 0 ? out.join("\n") : null;
}
