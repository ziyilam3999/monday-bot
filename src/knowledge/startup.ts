import * as path from "node:path";
import { KnowledgeService, IssueLookupOptions } from "./service";
import { SourceHealth } from "./health";
import type { Alert } from "./alert";
import { AppConfig } from "../config/config";
import {
  ConfluenceSync,
  ConfluenceFetcher,
  buildConfluenceFetcher,
} from "../confluence/sync";
import { PageCopy, Loaded, defaultPagesDir, preparePagesDir } from "../confluence/pageCopy";
import { JiraSync, JiraFetcher, buildJiraFetcher, buildIssueFetcher } from "../jira/sync";

/** Default periodic re-sync cadence: every 6 hours. */
export const DEFAULT_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** When reading the pages of a first load takes longer than this, the saved pages go in. */
const FIRST_LOAD_WAIT_MS = 60_000;

/** A scheduled timer handle. `clear()` cancels the callback. */
export interface ScheduledTimer {
  clear: () => void;
}

/** Schedules `cb` every `ms` and returns a clearable handle. Injectable for tests. */
export type Scheduler = (cb: () => void, ms: number) => ScheduledTimer;

export interface KnowledgeSourcesLogger {
  info?: (msg: string) => void;
  error?: (msg: string, err?: unknown) => void;
}

export interface KnowledgeSourcesDeps {
  knowledge: KnowledgeService;
  /** Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Defaults to `{}`. */
  config?: AppConfig;
  /** Injectable Confluence fetcher (tests). Defaults to a real one built from env. */
  confluenceFetcher?: ConfluenceFetcher;
  /** Injectable Jira fetcher (tests). Defaults to a real one built from env. */
  jiraFetcher?: JiraFetcher;
  /** Injectable scheduler (tests). Defaults to an unref'd setInterval wrapper. */
  scheduler?: Scheduler;
  logger?: KnowledgeSourcesLogger;
  /** Told when a source goes down or is back; defaults to a log line. */
  alert?: Alert;
  /** Clock for the "since" time and the start time of a saved load (tests). */
  now?: () => number;
}

export interface KnowledgeSourcesHandle {
  /** Clears every scheduled timer. Idempotent. */
  stop(): void;
  /** Resolves once all initial syncs have settled (never rejects). */
  ready: Promise<void>;
  /**
   * On-demand Confluence re-sync. Re-syncs the given space (if provided) or all
   * configured spaces. Returns a human-readable summary; never throws (errors
   * are caught + returned as a summary). "Confluence is not configured" when no
   * Confluence sync is wired (no creds OR no CONFLUENCE_SPACES).
   */
  syncConfluence(spaceKey?: string): Promise<string>;
  /**
   * Re-run every configured Confluence space + Jira project. Returns a summary;
   * never throws. Local folder ingestion has been removed, so reindexAll covers
   * Confluence + Jira — the bot's only knowledge sources.
   */
  reindexAll(): Promise<string>;
}

/** Default scheduler: an unref'd setInterval so it never blocks process exit. */
const defaultScheduler: Scheduler = (cb, ms) => {
  const timer = setInterval(cb, ms);
  if (typeof timer.unref === "function") timer.unref();
  return { clear: () => clearInterval(timer) };
};

/** Split a comma-separated env value into trimmed, non-empty tokens. */
function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Strip a trailing `/wiki` (and any trailing slash) from a Confluence URL to get
 * the Atlassian SITE ROOT. `buildConfluenceFetcher` re-appends `/wiki/api/v2/...`
 * and `buildJiraFetcher` appends `/rest/api/3`, so BOTH must receive the site
 * root — passing the raw `/wiki` URL would double it (plan-review fix A).
 */
function toSiteRoot(url: string): string {
  return url.replace(/\/wiki\/?$/, "").replace(/\/$/, "");
}

/**
 * #3299 — build the exact-key lookup wiring from env (env var NAMES only; the
 * dot-env file is never opened here). Returns undefined when no JIRA_PROJECTS
 * are configured (the question path stays byte-identical to today). The live
 * one-issue fetcher is attached only when the Atlassian creds the Jira sync
 * itself uses are present — no new auth site, the same buildIssueFetcher seam.
 */
export function buildIssueLookupFromEnv(
  env: NodeJS.ProcessEnv,
): IssueLookupOptions | undefined {
  const projects = splitList(env.JIRA_PROJECTS);
  if (projects.length === 0) return undefined;
  const url = env.CONFLUENCE_URL ?? env.CONFLUENCE_BASE_URL;
  const email = env.CONFLUENCE_EMAIL;
  const apiToken = env.CONFLUENCE_API_TOKEN;
  const lookup: IssueLookupOptions = { projectKeys: projects };
  if (url && email && apiToken) {
    lookup.issueFetcher = buildIssueFetcher({
      baseUrl: toSiteRoot(url),
      email: email!,
      apiToken: apiToken!,
    });
  }
  return lookup;
}

/**
 * Wire Confluence + Jira knowledge sources into the running KnowledgeService.
 *
 * Reads credentials/targets from env ONLY (the repo is public). When creds are
 * present, builds the relevant sync, kicks off an initial sync per space/project
 * and schedules a periodic re-sync. Missing creds → logged once + skipped (no
 * throw). Initial sync errors are caught + logged, never rejected/thrown, so
 * startup is non-blocking and non-fatal (plan-review fix D).
 */
export function startKnowledgeSources(deps: KnowledgeSourcesDeps): KnowledgeSourcesHandle {
  const env = deps.env ?? process.env;
  const config = deps.config ?? {};
  const scheduler = deps.scheduler ?? defaultScheduler;
  const logger = deps.logger ?? {};
  const log = (msg: string): void => {
    if (logger.info) logger.info(msg);
    else console.log(msg);
  };

  const timers: ScheduledTimer[] = [];
  const initialSyncs: Array<Promise<unknown>> = [];

  // 3286 Part A (AC-3): track the initial-sync lifecycle so `query()` can give
  // a truthful "still warming up" while the first sync is in flight and a
  // distinct sync-failed copy after every wired initial sync errored. Errors
  // are still caught per-sync below, so `ready` never rejects.
  let initialSyncTotal = 0;
  let initialSyncFailed = 0;
  const trackInitialSync = <T,>(p: Promise<T>): Promise<T> => {
    initialSyncTotal++;
    deps.knowledge.noteInitialSyncStarted();
    return p.then(
      (res) => res,
      (err) => {
        initialSyncFailed++;
        throw err;
      },
    );
  };

  // Hoisted so the returned handle can reach them for on-demand re-sync. These
  // stay `undefined`/empty unless the corresponding source is actually wired
  // (creds present AND a non-empty space/project list).
  let confluenceSync: ConfluenceSync | undefined;
  let pageCopy: PageCopy | undefined;
  const confluenceSpaces: string[] = [];
  let jiraSync: JiraSync | undefined;
  const jiraProjects: string[] = [];

  const intervalMs = resolveIntervalMs(config);

  const health = new SourceHealth(deps.alert ?? log, deps.now);
  deps.knowledge.setSourceNotice(() => [health.notice(), pageCopy?.notice()].filter(Boolean).join(" ") || undefined);
  // A space typed by hand that is not configured does not mark the source.
  const loadSpace = (sync: ConfluenceSync, space: string): Promise<Loaded> =>
    confluenceSpaces.includes(space)
      ? health.track<Loaded>("Confluence", space, (pageCopy ?? sync).syncSpace(space), (r) => r.fault ?? r.pagesIndexed)
      : sync.syncSpace(space);
  const loadProject = (sync: JiraSync, project: string) =>
    health.track("Jira", project, sync.syncProject(project), (r) => r.issuesIndexed);

  // ── Confluence ──────────────────────────────────────────────────────────
  const confluenceUrl = env.CONFLUENCE_URL ?? env.CONFLUENCE_BASE_URL;
  const email = env.CONFLUENCE_EMAIL;
  const apiToken = env.CONFLUENCE_API_TOKEN;
  const haveAtlassianCreds = Boolean(confluenceUrl && email && apiToken);
  const siteRoot = confluenceUrl ? toSiteRoot(confluenceUrl) : "";

  if (haveAtlassianCreds) {
    const spaces = splitList(env.CONFLUENCE_SPACES);
    if (spaces.length === 0) {
      log("Confluence sync: no CONFLUENCE_SPACES configured, skipping");
    } else {
      const fetcher =
        deps.confluenceFetcher ??
        buildConfluenceFetcher({
          baseUrl: siteRoot,
          email: email!,
          apiToken: apiToken!,
          // Configurable page size (default 100 inside buildConfluenceFetcher).
          // Not a full large-space fix — cursor pagination is deferred (#1189).
          pageLimit: config.confluence?.pageLimit,
        });
      const sync = new ConfluenceSync({ knowledge: deps.knowledge, fetcher, logger });
      confluenceSync = sync;
      confluenceSpaces.push(...spaces);
      health.expected.set("Confluence", new Set(spaces).size);
      // One text for the check and the write, so a link before ".." cannot split them. Pages of an injected fetcher do not go to the default folder.
      const setting = env.MONDAY_PAGES_DIR?.trim();
      const dir = setting ? path.normalize(setting) : deps.confluenceFetcher ? undefined : defaultPagesDir();
      const refused = dir && preparePagesDir(dir);
      if (refused) log(`Confluence pages are not kept on disk: ${refused}`);
      else if (dir) {
        health.keepIn(dir);
        pageCopy = new PageCopy({ knowledge: deps.knowledge, fetcher, logger, dir, site: siteRoot, log, now: deps.now });
      }
      for (const space of spaces) {
        const wait = setTimeout(() => void pageCopy?.restore(space), FIRST_LOAD_WAIT_MS);
        wait.unref();
        timers.push({ clear: () => clearTimeout(wait) });
        initialSyncs.push(
          trackInitialSync(loadSpace(sync, space))
            .then((res) => {
              log(`confluence:${space} indexed ${res.pagesIndexed} pages`);
              return res.pagesIndexed;
            })
            .catch((err) => {
              if (logger.error) logger.error(`Confluence initial sync failed for ${space}`, err);
              else console.error(`Confluence initial sync failed for ${space}:`, err);
              return 0;
            })
            .then((count) => (count === 0 ? pageCopy?.restore(space) : undefined)),
        );
        timers.push(
          scheduler(() => {
            loadSpace(sync, space).catch((err) => {
              if (logger.error) logger.error(`Confluence re-sync failed for ${space}`, err);
              else console.error(`Confluence re-sync failed for ${space}:`, err);
            });
          }, intervalMs),
        );
      }
    }
  } else {
    log("Confluence sync disabled (creds not set)");
  }

  // ── Jira ────────────────────────────────────────────────────────────────
  // Jira reuses the Atlassian creds (CONFLUENCE_URL/EMAIL/API_TOKEN) + needs
  // its own JIRA_PROJECTS list.
  const projects = splitList(env.JIRA_PROJECTS);
  if (haveAtlassianCreds && projects.length > 0) {
    const fetcher =
      deps.jiraFetcher ??
      buildJiraFetcher({ baseUrl: siteRoot, email: email!, apiToken: apiToken! });
    const sync = new JiraSync({ knowledge: deps.knowledge, fetcher, logger });
    jiraSync = sync;
    jiraProjects.push(...projects);
    health.expected.set("Jira", new Set(projects).size);
    for (const project of projects) {
      initialSyncs.push(
        trackInitialSync(loadProject(sync, project))
          .then((res) => log(`jira:${project} indexed ${res.issuesIndexed} issues`))
          .catch((err) => {
            if (logger.error) logger.error(`Jira initial sync failed for ${project}`, err);
            else console.error(`Jira initial sync failed for ${project}:`, err);
          }),
      );
      timers.push(
        scheduler(() => {
          loadProject(sync, project).catch((err) => {
            if (logger.error) logger.error(`Jira re-sync failed for ${project}`, err);
            else console.error(`Jira re-sync failed for ${project}:`, err);
          });
        }, intervalMs),
      );
    }
  } else if (!haveAtlassianCreds) {
    log("Jira sync disabled (creds not set)");
  } else {
    log("Jira sync: no JIRA_PROJECTS configured, skipping");
  }

  // `ready` resolves once every initial sync has settled — never rejects. On
  // the way out it also settles the AC-3 lifecycle: all-failed (with nothing
  // indexed) is what `query()`'s empty-index branch reads as the sync-failed
  // copy; anything else settles normally.
  const ready = Promise.allSettled(initialSyncs).then(() => {
    deps.knowledge.noteInitialSyncSettled(initialSyncTotal > 0 && initialSyncFailed === initialSyncTotal);
  });

  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    for (const t of timers) {
      try {
        t.clear();
      } catch {
        // best-effort
      }
    }
    timers.length = 0;
  };

  /**
   * On-demand Confluence re-sync — covers BOTH no-creds AND creds-but-no-spaces
   * (confluenceSync stays undefined in both cases). Non-throwing.
   */
  const syncConfluence = async (spaceKey?: string): Promise<string> => {
    if (!confluenceSync) return "Confluence is not configured";
    const sync = confluenceSync;
    const targets = spaceKey && spaceKey.length > 0 ? [spaceKey] : confluenceSpaces;
    try {
      const parts: string[] = [];
      for (const space of targets) {
        const res = await loadSpace(sync, space);
        parts.push(`${space} (${res.fault ?? `${res.pagesIndexed} pages`})`);
      }
      return `Re-synced confluence: ${parts.join(", ")}`;
    } catch (err) {
      return `Confluence sync failed: ${(err as Error)?.message ?? "unknown error"}`;
    }
  };

  /**
   * Re-run every configured Confluence space + Jira project. Handles partial
   * config (confluence-only / jira-only) and reports each configured source.
   * Non-throwing. Local folder ingestion has been removed; Confluence + Jira are
   * the bot's only knowledge sources.
   */
  const reindexAll = async (): Promise<string> => {
    try {
      const parts: string[] = [];
      if (confluenceSync) {
        const sync = confluenceSync;
        let pages = 0;
        for (const space of confluenceSpaces) {
          const res = await loadSpace(sync, space);
          pages += res.pagesIndexed;
        }
        parts.push(`confluence ${pages} pages`);
      }
      if (jiraSync) {
        const sync = jiraSync;
        let issues = 0;
        for (const project of jiraProjects) {
          const res = await loadProject(sync, project);
          issues += res.issuesIndexed;
        }
        parts.push(`jira ${issues} issues`);
      }
      if (parts.length === 0) return "Nothing configured to reindex";
      return `Reindexed: ${parts.join(", ")}`;
    } catch (err) {
      return `Reindex failed: ${(err as Error)?.message ?? "unknown error"}`;
    }
  };

  return { stop, ready, syncConfluence, reindexAll };
}

/**
 * Resolve the periodic re-sync interval. We keep this simple — no cron-parser
 * dependency. A recognizable numeric "every N hours" hint in the config could be
 * honored later; for now any present schedule maps to the 6h default.
 */
function resolveIntervalMs(config: AppConfig): number {
  void config; // schedule fields are documentation-only today; see plan note.
  return DEFAULT_SYNC_INTERVAL_MS;
}
