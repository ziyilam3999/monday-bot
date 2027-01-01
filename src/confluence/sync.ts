import { KnowledgeService, ConfluencePageInput } from "../knowledge/service";

/**
 * Confluence sync: pulls pages from a Confluence space via the REST API and
 * routes each page through `KnowledgeService.indexConfluencePage` so the same
 * `source` identifier replaces (rather than accumulates) prior versions on
 * re-sync.
 *
 * The HTTP fetcher is injected so tests can drive the module without real
 * network calls. Production wiring builds a fetcher around `globalThis.fetch`
 * targeting the v2 REST API under `<baseUrl>/wiki/api/v2`.
 */

export interface ConfluencePage extends ConfluencePageInput {
  id: string;
  body: string;
}

/**
 * Lowest-common-denominator fetcher signature. Returns pages of one space.
 * Real impl strips HTML from `body.storage.value` before yielding
 * `ConfluencePage`s.
 */
export interface ConfluenceFetcher {
  /** `onCutShort` is called at the page cap, on an empty page with a next link and on a reply without a list. */
  fetchPages(spaceKey: string, onCutShort?: () => void): Promise<ConfluencePage[]>;
}

export interface ConfluenceSyncOptions {
  knowledge: KnowledgeService;
  fetcher: ConfluenceFetcher;
  /** Optional logger; defaults to a quiet no-op. */
  logger?: { info?: (msg: string) => void; error?: (msg: string, err?: unknown) => void };
}

export interface ConfluenceSyncResult {
  spaceKey: string;
  pagesIndexed: number;
  pagesFailed: number;
}

export interface ConfluenceClientConfig {
  baseUrl: string;
  email: string;
  apiToken: string;
  /**
   * Page-fetch size for the `limit=` query param. Default 100.
   *
   * NOTE (#1189): this controls only the per-request page SIZE. The Atlassian
   * v2 REST API caps `limit` and paginates further results
   * via `_links.next` cursors. The fetcher now FOLLOWS those cursors to
   * exhaustion (see `fetchPages`), so a space with more results than one page is
   * fully retrieved regardless of the `limit` value — `pageLimit` just tunes how
   * many pages the walk takes, not whether large spaces are truncated.
   */
  pageLimit?: number;
}

/**
 * Hard cap on the number of result pages walked while following `_links.next`.
 * Defends against a server that never drops the next link and keeps echoing a
 * cursor (1000 pages * 100 = 100k pages). Mirrors `src/jira/sync.ts`'s
 * `MAX_PAGES`. Exported so the pagination guard is assertable from tests.
 */
export const MAX_PAGES = 1000;

/**
 * Build a `ConfluenceFetcher` backed by the Atlassian v2 REST API, with Basic
 * auth (email + API token). Looks up the space id by key, then lists that
 * space's pages. Leaves out a page whose status is a string other than
 * `current` and strips the HTML of the rest to plain text.
 *
 * Exposed so the scheduler / CLI can wire production usage in one line.
 */
export function buildConfluenceFetcher(
  config: ConfluenceClientConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): ConfluenceFetcher {
  if (typeof fetchImpl !== "function") {
    throw new TypeError(
      "buildConfluenceFetcher: no global fetch available; pass an explicit fetchImpl",
    );
  }
  const auth = Buffer.from(`${config.email}:${config.apiToken}`).toString("base64");
  // Configurable page size (default 100). Follows `_links.next` cursors to walk
  // every page of a large space — see `fetchPages` below and ConfluenceClientConfig.
  const limit = typeof config.pageLimit === "number" && config.pageLimit > 0 ? config.pageLimit : 100;
  const base = config.baseUrl.replace(/\/$/, "");
  // One authenticated GET; a non-2xx reply throws.
  async function getJson(url: string, spaceKey: string) {
    const init = { headers: { Authorization: `Basic ${auth}`, Accept: "application/json" } };
    const res = await fetchImpl(url, init);
    if (!res.ok) {
      throw new Error(
        `Confluence REST API returned ${res.status} ${res.statusText} for spaceKey=${spaceKey}`,
      );
    }
    return (await res.json()) as { results?: unknown; _links?: { next?: unknown } };
  }
  return {
    async fetchPages(spaceKey: string, onCutShort?: () => void): Promise<ConfluencePage[]> {
      // An empty `keys=` filter would not name one space.
      if (!spaceKey) throw new TypeError("buildConfluenceFetcher: spaceKey must be non-empty");
      const spaces = await getJson(
        `${base}/wiki/api/v2/spaces?keys=${encodeURIComponent(spaceKey)}`,
        spaceKey,
      );
      // Match the key too: an ignored filter could put another space first.
      const spaceId = (Array.isArray(spaces.results) ? spaces.results : []).find(
        (s) => String(s?.key).toLowerCase() === spaceKey.toLowerCase(),
      )?.id;
      if (!spaceId) {
        throw new Error(`Confluence: no space id found for spaceKey=${spaceKey}`);
      }
      const out: ConfluencePage[] = [];
      // Cursor pagination: the first list request is the space's page list; a non-final
      // response carries `_links.next` (a path) pointing at the following page.
      // We follow it to exhaustion, mirroring the Jira `nextPageToken` loop.
      let url: string | undefined =
        `${base}/wiki/api/v2/spaces/${encodeURIComponent(spaceId)}/pages?limit=${limit}&body-format=storage`;
      let pages = 0;
      while (url) {
        const data: { results?: unknown; _links?: { next?: unknown } } = await getJson(url, spaceKey);
        const results = Array.isArray(data.results) ? data.results : [];
        if (!Array.isArray(data.results)) onCutShort?.();
        for (const raw of results) {
          const page = toConfluencePage(raw, spaceKey);
          if (page) out.push(page);
        }
        pages++;
        const next = typeof data._links?.next === "string" ? data._links.next : undefined;
        // Primary stop: no next link → this was the last page (Confluence has no
        // `isLast` flag; absence of the cursor IS the terminal signal).
        if (!next) break;
        // Loop guards (server misbehaving): bail after a sane page cap, and on a
        // 0-result page that still hands back a cursor (would otherwise spin).
        if (pages >= MAX_PAGES || results.length === 0) {
          onCutShort?.();
          break;
        }
        // `_links.next` may come with or without the `/wiki` context prefix;
        // add it when missing so the next GET does not 404. Reuse the
        // trailing-slash-trimmed base so a trailing slash on `baseUrl` does not
        // produce a double slash.
        const nextPath = next.startsWith("/wiki") ? next : `/wiki${next.startsWith("/") ? "" : "/"}${next}`;
        url = `${base}${nextPath}`;
      }
      return out;
    },
  };
}

function toConfluencePage(raw: unknown, spaceKey: string): ConfluencePage | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as {
    id?: unknown;
    title?: unknown;
    body?: { storage?: { value?: unknown } };
    status?: unknown;
  };
  if (typeof r.id !== "string" || r.id.length === 0) return null;
  if (typeof r.status === "string" && r.status !== "current") return null;
  const title = typeof r.title === "string" ? r.title : "";
  const html = typeof r.body?.storage?.value === "string" ? r.body!.storage!.value! : "";
  const body = stripHtml(html);
  const page: ConfluencePage = {
    id: r.id,
    title,
    body,
    source: `confluence:${r.id}`,
    spaceKey,
  };
  return page;
}

// The listed tags of inline marks and links go with nothing in their place, so a partly marked word stays one.
const INLINE_TAG =
  /^<\/?(?:a|b|i|u|s|em|strong|del|ins|sub|sup|small|big|span|code|ac:link|ac:link-body|ac:inline-comment-marker)(?=[\s/>])/;

function stripHtml(html: string): string {
  // Quick-and-correct-enough HTML→text for retrieval. Production-grade DOM
  // parsing isn't worth the dep here; the embedder is robust to leftover noise.
  //
  // Ordering is correctness-load-bearing and must stay:
  //   1. drop <style>/<script> blocks (their text content is noise),
  //   2. strip remaining tags (INLINE_TAG and a target before a link body add no space, others add one),
  //   3. THEN decode entities.
  // If entity-decode ran before tag-strip, an encoded `&lt;script&gt;` payload
  // inside text would materialize as a real `<script>` substring and survive
  // tag-stripping with its body intact. See ordering test in
  // tests/confluence.test.ts ("stripHtml ordering").
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    // A link target right before <ac:link-body> shows no text of its own, so it adds no space.
    // The whole run is one match: a lookahead would try again from each target of a run with no link body.
    .replace(/(?:<\/?ri:[^>]*>)+(<ac:link-body>)?/g, (run, linkBody?: string) => linkBody ?? run)
    .replace(/<[^>]+>/g, (tag) => (INLINE_TAG.test(tag) ? "" : " "))
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/\s+/g, " ")
    .trim();
}

export class ConfluenceSync {
  private readonly knowledge: KnowledgeService;
  private readonly fetcher: ConfluenceFetcher;
  private readonly logger: NonNullable<ConfluenceSyncOptions["logger"]>;

  constructor(opts: ConfluenceSyncOptions) {
    if (!opts || !opts.knowledge || !opts.fetcher) {
      throw new TypeError("ConfluenceSync: knowledge and fetcher are required");
    }
    this.knowledge = opts.knowledge;
    this.fetcher = opts.fetcher;
    this.logger = opts.logger ?? {};
  }

  /**
   * Sync every page in `spaceKey` into the knowledge index. Re-syncing the same
   * page replaces (rather than duplicates) the prior version because each page
   * lands under a stable `confluence:<id>` source identifier.
   */
  async syncSpace(spaceKey: string): Promise<ConfluenceSyncResult> {
    if (typeof spaceKey !== "string" || spaceKey.length === 0) {
      throw new TypeError("ConfluenceSync.syncSpace: spaceKey must be a non-empty string");
    }
    const pages = await this.fetcher.fetchPages(spaceKey);
    let pagesIndexed = 0;
    let pagesFailed = 0;
    for (const page of pages) {
      try {
        await this.knowledge.indexConfluencePage({
          id: page.id,
          title: page.title,
          body: page.body,
          source: page.source ?? `confluence:${page.id}`,
          spaceKey: page.spaceKey ?? spaceKey,
        });
        pagesIndexed++;
      } catch (err) {
        pagesFailed++;
        if (this.logger.error) {
          this.logger.error(`ConfluenceSync: failed to index page ${page.id}`, err);
        } else {
          // eslint-disable-next-line no-console
          console.error(`ConfluenceSync: failed to index page ${page.id}:`, err);
        }
      }
    }
    if (this.logger.info) {
      this.logger.info(
        `ConfluenceSync: spaceKey=${spaceKey} indexed=${pagesIndexed} failed=${pagesFailed}`,
      );
    }
    return { spaceKey, pagesIndexed, pagesFailed };
  }
}
