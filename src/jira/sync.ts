import { KnowledgeService } from "../knowledge/service";
import type { IssueMeta } from "../knowledge/service";

/**
 * Jira sync: pulls issues (summary + description + comments + bug fields + status) from a Jira project
 * via the Atlassian REST API and routes each issue through
 * `KnowledgeService.indexConfluencePage` — the generic single-doc index path —
 * under a stable `jira:<KEY>` source so a re-sync replaces (rather than
 * accumulates) the prior version.
 *
 * Mirrors `src/confluence/sync.ts`: the HTTP fetcher is injected so tests drive
 * the module without real network calls. Production wiring builds a fetcher
 * around `globalThis.fetch` targeting
 * `<baseUrl>/rest/api/3/search/jql?jql=project=<KEY>&fields=summary,description,comment,status`
 * (plus the ids of the site's bug fields) and flips through pages via the `nextPageToken` cursor.
 */

export interface JiraIssue {
  key: string;
  summary: string;
  descriptionText: string;
  commentTexts: string[];
  /** The bug fields that hold text, each as "<name>:\n<text>"; omitted when none. */
  bugTexts?: string[];
  projectKey?: string;
  /** Issue labels (`fields.labels`); omitted when the issue carries none. */
  labels?: string[];
  /** Issue type name (`fields.issuetype.name`); omitted when absent. */
  issueType?: string;
  /**
   * #3307 — metadata (status/assignee/priority/resolution/updated),
   * mapped ONLY when the fetch requested those fields (the one-issue fetcher
   * does; the knowledge-sync fetcher only the status, which goes to the source
   * line; the indexed body is unchanged). `assignee` is the DISPLAY NAME alone — the
   * mapper never reads `emailAddress` or any other assignee property, so an
   * email cannot reach an answer.
   */
  meta?: IssueMeta;
}

/**
 * Lowest-common-denominator fetcher signature. Returns the issues for a project
 * (paginated + ADF-flattened by the real impl, or the stubbed equivalent in
 * tests).
 */
export interface JiraFetcher {
  fetchIssues(projectKey: string): Promise<JiraIssue[]>;
}

/** Fetcher for the OPEN-DEFECTS scope (a different JQL + extra `fields`). */
export interface OpenDefectsFetcher {
  fetchOpenDefects(projectKey: string): Promise<JiraIssue[]>;
}

/**
 * #3299 — one-issue read for the exact-key lookup leg. `fetchIssue` returns the
 * SINGLE issue named by its exact key (`DEMO-673`), or null when Jira hands back
 * nothing (absent / not visible). Read-only: one search (plus the field list read), maxResults 1, no writes,
 * no project sweep. Structurally compatible with `KnowledgeService`'s
 * `IssueFetcher` seam (src/knowledge/service.ts), which never imports Jira code
 * at runtime.
 */
export interface IssueFetcher {
  fetchIssue(key: string): Promise<JiraIssue | null>;
}

export interface JiraClientConfig {
  baseUrl: string;
  email: string;
  apiToken: string;
}

/**
 * Environment-specific JQL fragments for the open-defects scope. Both default to
 * generic, universally-valid clauses; override per project when the team's
 * status/issuetype names differ. Pass an empty string to drop a clause entirely.
 */
export interface OpenDefectsScope {
  /** Open-state JQL clause. Default: `statusCategory != Done`. */
  statusJql?: string;
  /** Defect-issuetype JQL clause. Default: `issuetype in (Bug)`. */
  issueTypeJql?: string;
  /** Page size. Default 100. */
  maxResults?: number;
}

export interface JiraSyncOptions {
  knowledge: KnowledgeService;
  fetcher: JiraFetcher;
  /** Optional logger; defaults to a quiet no-op. */
  logger?: { info?: (msg: string) => void; error?: (msg: string, err?: unknown) => void };
}

export interface JiraSyncResult {
  projectKey: string;
  issuesIndexed: number;
  issuesFailed: number;
}

/**
 * Recursively flatten an Atlassian Document Format (ADF) node tree to plain
 * text. ADF appears in issue descriptions and comment bodies. Tolerates a node
 * that is a plain string, a `{ type: "text", text }` leaf, a container with a
 * `content` array, or null/undefined.
 *
 * The runs inside a block are joined as they stand, so a marked part of a word
 * stays in its word. A node with `content` and a hard break end their line; a
 * node without text (mention, emoji, link card) leaves a space. Excess
 * whitespace is collapsed and the result trimmed.
 */
export function adfToText(node: unknown): string {
  return collapse(walkAdf(node));
}

function walkAdf(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node !== "object") return "";

  const n = node as { type?: unknown; text?: unknown; content?: unknown };

  if (n.type === "text" && typeof n.text === "string") {
    return n.text;
  }

  if (Array.isArray(n.content)) {
    return `${(n.content as unknown[]).map(walkAdf).join("")}\n`;
  }

  return n.type === "hardBreak" ? "\n" : " ";
}

function collapse(text: string): string {
  return text
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

/**
 * Single source of truth for the Jira Basic-auth header (email + API token,
 * Base64-encoded). EVERY authenticated Jira call — the knowledge-sync fetch, the
 * open-defects fetch, and the category writer — routes through here, so there is
 * exactly ONE Base64-auth site in `src/jira` (AC-9, anti-fork).
 */
export function basicAuthHeader(config: JiraClientConfig): string {
  return `Basic ${Buffer.from(`${config.email}:${config.apiToken}`).toString("base64")}`;
}

/** The text fields of a bug ticket, found on a site by name; the order of the text. */
const BUG_FIELD_NAMES = [/^steps to reproduce$/i, /^expected results?$/i, /^actual results?$/i];

type BugField = { id: string; name: string };

/**
 * Reads the bug fields from the site's field list. A failed read gives the last
 * good answer, or none, so a load goes on. `reuse` takes the last good answer
 * without a read and waits less, for the time-boxed one-issue fetch.
 */
function bugFieldReader(config: JiraClientConfig, fetchImpl: typeof fetch, reuse = false) {
  let last: BugField[] | undefined;
  return async (): Promise<BugField[]> => {
    if (reuse && last) return last;
    try {
      const res = await fetchImpl(`${config.baseUrl.replace(/\/$/, "")}/rest/api/3/field`, {
        headers: { Authorization: basicAuthHeader(config), Accept: "application/json" },
        signal: AbortSignal.timeout(reuse ? 2_000 : 15_000),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const all = (await res.json()) as Array<Partial<BugField> | null>;
      const named = all.flatMap((f) =>
        typeof f?.id === "string" && typeof f.name === "string"
          ? [{ id: f.id, name: f.name.trim() }]
          : [],
      );
      last = BUG_FIELD_NAMES.flatMap((wanted) => named.filter((f) => wanted.test(f.name)));
    } catch {
      console.warn("Jira: the field list was not read");
    }
    return last ?? [];
  };
}

/** Parameters for the single shared paginated-GET helper. */
interface PaginatedSearchParams {
  /** Raw (un-encoded) JQL — encoded once inside the helper. */
  jql: string;
  /** Comma-separated `fields` list, passed through verbatim. */
  fields: string;
  /** Page size; default 100. */
  maxResults?: number;
  bugFields?: BugField[];
}

/**
 * The ONE shared paginated-GET + Basic-auth implementation for Jira issue searches.
 *
 * Hits `GET <baseUrl>/rest/api/3/search/jql?jql=<JQL>&fields=<FIELDS>&maxResults=<N>`
 * with Basic auth. Paginates via the `nextPageToken` cursor: the first request
 * omits the token, each response returns `{ issues, nextPageToken, isLast }`, and
 * subsequent requests append `&nextPageToken=<token>`. Stops when `isLast === true`
 * OR no token is returned. Description / comment bodies (ADF or plain) are
 * flattened to text by `toJiraIssue`.
 *
 * BOTH `buildJiraFetcher` (knowledge scope) and `buildOpenDefectsFetcher` (defect
 * scope) construct their reads from THIS helper — the JQL + `fields` are the only
 * things they parameterize, bug fields included. The search URL and cursor loop live here and nowhere
 * else (AC-9, anti-fork): no module may copy them.
 */
async function fetchPaginatedIssues(
  config: JiraClientConfig,
  fetchImpl: typeof fetch,
  params: PaginatedSearchParams,
): Promise<JiraIssue[]> {
  const auth = basicAuthHeader(config);
  const base = config.baseUrl.replace(/\/$/, "");
  const maxResults = params.maxResults ?? 100;
  // Hard cap on pages walked — defends against a server that never sets
  // `isLast` and keeps echoing a cursor (1000 pages * 100 = 100k issues).
  const MAX_PAGES = 1000;

  const bugFields = params.bugFields ?? [];
  const fields = [params.fields, ...bugFields.map((f) => f.id)].join(",");

  const out: JiraIssue[] = [];
  let token: string | undefined;
  let pages = 0;
  // Cursor pagination: the first request omits the token; each response returns
  // the next page's cursor. Stop on `isLast === true` OR no token.
  for (;;) {
    let url =
      `${base}/rest/api/3/search/jql?jql=${encodeURIComponent(params.jql)}` +
      `&fields=${fields}&maxResults=${maxResults}`;
    if (token) url += `&nextPageToken=${encodeURIComponent(token)}`;
    const res = await fetchImpl(url, {
      headers: {
        Authorization: auth,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new Error(
        `Jira REST API returned ${res.status} ${res.statusText} for jql=${params.jql}`,
      );
    }
    const data = (await res.json()) as {
      issues?: unknown;
      nextPageToken?: unknown;
      isLast?: unknown;
    };
    const issues = Array.isArray(data.issues) ? data.issues : [];
    for (const raw of issues) {
      const mapped = toJiraIssue(raw, bugFields);
      if (mapped) out.push(mapped);
    }
    token = typeof data.nextPageToken === "string" ? data.nextPageToken : undefined;
    pages++;
    // Primary stop: the server says this was the last page, or no cursor.
    if (data.isLast === true || !token) break;
    // Loop guards (server misbehaving): bail after a sane page cap, and on a
    // 0-issue page that still hands back a token (would otherwise spin).
    if (pages >= MAX_PAGES) break;
    if (issues.length === 0) break;
  }
  return out;
}

/**
 * Build a `JiraFetcher` for the KNOWLEDGE scope (all issues in a project) backed
 * by the real Atlassian REST API. Constructed FROM the shared
 * `fetchPaginatedIssues` helper — it only parameterizes the JQL (`project=<KEY>`)
 * and `fields` (`summary,description,comment,status`, plus the site's bug fields); the auth + cursor loop are NOT
 * re-implemented here. The knowledge-sync URL contract asks for these four fields on a
 * site without bug fields (locked by `tests/key-lookup-meta.test.ts` and `tests/jira.bugFields.test.ts`).
 *
 * Not used by tests — tests inject a stub fetcher OR a fake `fetchImpl`. Exposed
 * so the scheduler / CLI can wire production usage in one line.
 */
export function buildJiraFetcher(
  config: JiraClientConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): JiraFetcher {
  if (typeof fetchImpl !== "function") {
    throw new TypeError(
      "buildJiraFetcher: no global fetch available; pass an explicit fetchImpl",
    );
  }
  const readBugFields = bugFieldReader(config, fetchImpl);
  return {
    async fetchIssues(projectKey: string): Promise<JiraIssue[]> {
      return fetchPaginatedIssues(config, fetchImpl, {
        jql: `project=${projectKey}`,
        fields: "summary,description,comment,status",
        maxResults: 100,
        bugFields: await readBugFields(),
      });
    },
  };
}

/**
 * Build an `IssueFetcher` for the #3299 exact-key live leg. Constructed FROM the
 * same shared `fetchPaginatedIssues` helper as every other Jira issue search — it only
 * parameterizes the JQL (`key = <KEY>`, `maxResults 1`) and its `fields` list;
 * the auth + cursor loop are NOT re-implemented (no new auth site, no new
 * search URL — anti-fork). A 404 or empty result surfaces as `null`
 * (honest-miss compatible), an HTTP error throws (the caller's time box +
 * honest-miss path handles it).
 *
 * #3307 — the field list is WIDENED beyond the sync's four (`assignee`,
 * `priority`, `resolution`, `updated` added to the SAME single GET)
 * so the caller can assemble a live facts line. Read-only, still maxResults 1;
 * the knowledge-sync fetcher above asks for none of these four (locked
 * by `tests/key-lookup-meta.test.ts`).
 */
export function buildIssueFetcher(
  config: JiraClientConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): IssueFetcher {
  if (typeof fetchImpl !== "function") {
    throw new TypeError(
      "buildIssueFetcher: no global fetch available; pass an explicit fetchImpl",
    );
  }
  const readBugFields = bugFieldReader(config, fetchImpl, true);
  return {
    async fetchIssue(key: string): Promise<JiraIssue | null> {
      const issues = await fetchPaginatedIssues(config, fetchImpl, {
        jql: `key = ${key}`,
        fields:
          "summary,description,comment,status,assignee,priority,resolution,updated",
        maxResults: 1,
        bugFields: await readBugFields(),
      });
      return issues.length > 0 ? issues[0] : null;
    },
  };
}

/**
 * Compose the open-defects JQL from a project key + the (configurable) scope.
 * Defaults are generic and universally valid (`statusCategory != Done`,
 * `issuetype in (Bug)`); an empty-string clause is dropped.
 */
export function buildOpenDefectsJql(projectKey: string, scope: OpenDefectsScope = {}): string {
  const status = scope.statusJql ?? "statusCategory != Done";
  const issueType = scope.issueTypeJql ?? "issuetype in (Bug)";
  return [`project=${projectKey}`, status, issueType]
    .filter((clause) => clause.trim().length > 0)
    .join(" AND ");
}

/**
 * Build an `OpenDefectsFetcher` for the DEFECT scope. Constructed FROM the same
 * shared `fetchPaginatedIssues` helper as `buildJiraFetcher` — it only swaps the
 * JQL (open-defects scope) and the `fields` (adds `labels,issuetype` so the
 * categorizer's input fields are surfaced), without the bug fields. No copied auth / pagination loop.
 */
export function buildOpenDefectsFetcher(
  config: JiraClientConfig,
  scope: OpenDefectsScope = {},
  fetchImpl: typeof fetch = globalThis.fetch,
): OpenDefectsFetcher {
  if (typeof fetchImpl !== "function") {
    throw new TypeError(
      "buildOpenDefectsFetcher: no global fetch available; pass an explicit fetchImpl",
    );
  }
  return {
    async fetchOpenDefects(projectKey: string): Promise<JiraIssue[]> {
      return fetchPaginatedIssues(config, fetchImpl, {
        jql: buildOpenDefectsJql(projectKey, scope),
        fields: "summary,description,comment,labels,issuetype",
        maxResults: scope.maxResults ?? 100,
      });
    },
  };
}

/** Fetcher for an ARBITRARY read-only JQL query (the NL→JQL viewing layer, #1332). */
export interface JqlSearchFetcher {
  /** Run a read-only search for `jql`, returning the matched issues. */
  search(jql: string): Promise<JiraIssue[]>;
}

/**
 * Build a `JqlSearchFetcher` for the NL→JQL viewing layer (#1332). Constructed
 * FROM the SAME shared `fetchPaginatedIssues` helper as `buildJiraFetcher` /
 * `buildOpenDefectsFetcher` — it only parameterizes the (caller-supplied) JQL and
 * a minimal `summary,labels` field set. READ-ONLY GET: no copied auth/pagination
 * loop and NO new search URL (anti-fork — the one search URL stays in the shared
 * helper). The JQL is built by the PURE `buildJqlFromFilter` upstream; this seam
 * never constructs or mutates a label.
 */
export function buildJqlSearchFetcher(
  config: JiraClientConfig,
  fetchImpl: typeof fetch = globalThis.fetch,
): JqlSearchFetcher {
  if (typeof fetchImpl !== "function") {
    throw new TypeError(
      "buildJqlSearchFetcher: no global fetch available; pass an explicit fetchImpl",
    );
  }
  return {
    async search(jql: string): Promise<JiraIssue[]> {
      return fetchPaginatedIssues(config, fetchImpl, {
        jql,
        fields: "summary,labels",
        maxResults: 100,
      });
    },
  };
}

/** Field-name extractor for Jira REST `{ name }` objects (status/priority/resolution). */
const nameOf = (v: unknown): string | undefined =>
  v && typeof v === "object" && typeof (v as { name?: unknown }).name === "string"
    ? (v as { name: string }).name
    : undefined;

function toJiraIssue(raw: unknown, bugFields: BugField[]): JiraIssue | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as {
    key?: unknown;
    fields?: {
      summary?: unknown;
      description?: unknown;
      comment?: { comments?: unknown };
      project?: { key?: unknown };
      labels?: unknown;
      issuetype?: { name?: unknown };
    };
  };
  if (typeof r.key !== "string" || r.key.length === 0) return null;
  const fields = r.fields ?? {};
  const summary = typeof fields.summary === "string" ? fields.summary : "";
  const descriptionText = adfToText(fields.description);
  const rawComments = Array.isArray(fields.comment?.comments) ? fields.comment!.comments! : [];
  const commentTexts = (rawComments as Array<{ body?: unknown }>).map((c) =>
    adfToText(c?.body),
  );
  const issue: JiraIssue = { key: r.key, summary, descriptionText, commentTexts };
  const bugTexts = bugFields.flatMap(({ id, name }) => {
    const text = adfToText((fields as Record<string, unknown>)[id]);
    return text ? [`${name}:\n${text}`] : [];
  });
  if (bugTexts.length > 0) issue.bugTexts = bugTexts;
  if (typeof fields.project?.key === "string") issue.projectKey = fields.project.key;
  // Extended mapping (AC-11): surface labels + issuetype for the categorizer.
  if (Array.isArray(fields.labels)) {
    const labels = (fields.labels as unknown[]).filter(
      (l): l is string => typeof l === "string",
    );
    if (labels.length > 0) issue.labels = labels;
  }
  if (typeof fields.issuetype?.name === "string") issue.issueType = fields.issuetype.name;
  // #3307 — metadata, mapped ONLY for fields the fetch actually returned
  // (`"x" in fields`): the knowledge-sync fetcher requests only the status,
  // which goes to the source line; the indexed body is unchanged. `null` is an
  // explicit tracker value (unassigned / unresolved / not set) and is KEPT;
  // `assignee` maps the DISPLAY NAME only — `emailAddress` (or any other
  // assignee property) is never read.
  const f = fields as Record<string, unknown>;
  const meta: IssueMeta = {};
  if ("status" in f) {
    meta.status = nameOf(f.status);
    const category = (f.status as { statusCategory?: { key?: unknown } } | null)?.statusCategory;
    if (typeof category?.key === "string") meta.statusCategory = category.key;
  }
  if ("assignee" in f) {
    if (f.assignee === null) {
      meta.assignee = null;
    } else {
      const displayName = (f.assignee as { displayName?: unknown } | null)?.displayName;
      if (typeof displayName === "string") meta.assignee = displayName;
    }
  }
  if ("priority" in f) meta.priority = f.priority === null ? null : nameOf(f.priority);
  if ("resolution" in f) {
    meta.resolution = f.resolution === null ? null : nameOf(f.resolution);
  }
  if ("updated" in f && typeof f.updated === "string") meta.updated = f.updated;
  if (Object.keys(meta).length > 0) issue.meta = meta;
  return issue;
}

export class JiraSync {
  private readonly knowledge: KnowledgeService;
  private readonly fetcher: JiraFetcher;
  private readonly logger: NonNullable<JiraSyncOptions["logger"]>;

  constructor(opts: JiraSyncOptions) {
    if (!opts || !opts.knowledge || !opts.fetcher) {
      throw new TypeError("JiraSync: knowledge and fetcher are required");
    }
    this.knowledge = opts.knowledge;
    this.fetcher = opts.fetcher;
    this.logger = opts.logger ?? {};
  }

  /**
   * Sync every issue in `projectKey` into the knowledge index. Re-syncing the
   * same issue replaces (rather than duplicates) the prior version because each
   * issue lands under a stable `jira:<KEY>` source identifier.
   */
  async syncProject(projectKey: string): Promise<JiraSyncResult> {
    if (typeof projectKey !== "string" || projectKey.length === 0) {
      throw new TypeError("JiraSync.syncProject: projectKey must be a non-empty string");
    }
    const issues = await this.fetcher.fetchIssues(projectKey);
    let issuesIndexed = 0;
    let issuesFailed = 0;
    for (const issue of issues) {
      try {
        const body = [
          issue.key,
          issue.summary,
          ...(issue.bugTexts ?? []),
          issue.descriptionText,
          ...issue.commentTexts,
        ]
          .filter(Boolean)
          .join("\n\n");
        await this.knowledge.indexConfluencePage({
          id: issue.key,
          title: issue.summary,
          body,
          source: `jira:${issue.key}`,
          spaceKey: issue.projectKey ?? projectKey,
          ticket: issue.meta ?? {},
        });
        issuesIndexed++;
      } catch (err) {
        issuesFailed++;
        if (this.logger.error) {
          this.logger.error(`JiraSync: failed to index issue ${issue.key}`, err);
        } else {
          // eslint-disable-next-line no-console
          console.error(`JiraSync: failed to index issue ${issue.key}:`, err);
        }
      }
    }
    if (this.logger.info) {
      this.logger.info(
        `JiraSync: projectKey=${projectKey} indexed=${issuesIndexed} failed=${issuesFailed}`,
      );
    }
    return { projectKey, issuesIndexed, issuesFailed };
  }
}
