/** One item as a fetcher returns it, before normalization. */
export interface RawItem {
  url: string;
  title: string;
  text: string | null;
  /**
   * Format of `text`. "html" (default): it may contain markup, so the normalizer strips it.
   * "text": it is plain text already, so the normalizer keeps markup characters.
   */
  textFormat?: "html" | "text";
  publishedAt: Date | null;
  language: string;
  /** Extra source-specific data, for example the Hacker News discussion. */
  metadata?: Record<string, unknown>;
}

/** The part of a `sources` row that a fetcher needs. */
export interface FetchSource {
  /** Row id in `sources`. Fetchers that keep state per source use it. */
  id?: number;
  slug: string;
  type: string;
  url: string;
  language: string;
  /** ETag from the last successful response, if any. */
  etag: string | null;
  /** Last-Modified header from the last successful response, if any. */
  lastModified: string | null;
  /** Days to look back on the first run. Used by fetchers that search an archive. */
  initialLookbackDays?: number | null;
}

export interface FetchResult {
  /** Items newer than `since`. Items without a date are always kept. */
  items: RawItem[];
  /** True when the server answered 304. Then `items` is empty. */
  notModified: boolean;
  /** Validators to store for the next conditional request. */
  etag: string | null;
  lastModified: string | null;
  /**
   * Optional. The collector calls it after it stored `items`, and before it marks the source
   * as successful. A fetcher with its own state saves the state here, so a failed insert loses nothing.
   */
  onStored?: () => Promise<void>;
}

export interface Fetcher {
  fetch(source: FetchSource, since: Date | null): Promise<FetchResult>;
}
