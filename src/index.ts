import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { App } from "@slack/bolt";
import { MissingEnvVarError, validateEnv, AppEnv, parseDefaultProjects } from "./config/env";
import { loadConfig, AppConfig } from "./config/config";
import { KnowledgeService } from "./knowledge/service";
import {
  startKnowledgeSources,
  buildIssueLookupFromEnv,
  KnowledgeSourcesHandle,
  Scheduler,
} from "./knowledge/startup";
import { ConfluenceFetcher } from "./confluence/sync";
import { JiraFetcher } from "./jira/sync";
import { SlackAdapter, AppFactory, REPORT_THREAD_TEXT } from "./slack/adapter";
import { buildOutbox, OutboxPoster, slackPoster, telegramCopy } from "./slack/outbox";
import { resolveModel } from "./llm/modelConfig";
import { llmAuthMode } from "./llm/anthropicClient";
import { crashText } from "./errorText";
import { AdminService } from "./slack/commands";
import { TelegramAdapter } from "./telegram/adapter";
import { HttpTelegramTransport, TelegramTransport } from "./telegram/transport";
import { buildAlert } from "./knowledge/alert";
import { buildAnswerJql } from "./jira/answerJql";
import { buildAskJiraAugment } from "./jira/askAreaAugment";

export interface RunMondayOptions {
  /** Override Bolt App factory (jest tests + AC-06 shell-spawn path). */
  appFactory?: AppFactory;
  /** Override config.yaml path. Defaults to <cwd>/config.yaml. */
  configPath?: string;
  /**
   * If true (production default), startup errors call `process.exit(1)`.
   * If false (jest tests), startup errors are thrown so callers can assert.
   */
  exitOnError?: boolean;
  /** Inject a Confluence fetcher (tests). Defaults to a real one built from env. */
  confluenceFetcher?: ConfluenceFetcher;
  /** Inject a Jira fetcher (tests). Defaults to a real one built from env. */
  jiraFetcher?: JiraFetcher;
  /** Inject a scheduler (tests) so no real timers leak. */
  scheduler?: Scheduler;
  /** Override Telegram transport factory (#3277 tests). Default: real HTTP transport. */
  telegramTransportFactory?: () => TelegramTransport;
  /** Inject the send of the outbox (tests). With a fake app and no such send the outbox stays off. */
  outboxPost?: OutboxPoster;
}

export interface RunMondayHandle {
  adapter: SlackAdapter;
  knowledge: KnowledgeService;
  /** Knowledge-source sync handle (Confluence + Jira). Exposed for tests. */
  sources: KnowledgeSourcesHandle;
  /** Idempotent shutdown — stops the outbox (waits for its post), both chat adapters and the sync timers. */
  shutdown: () => Promise<void>;
  /** Admin surface wired onto the Slack slash commands. Exposed for tests (#1346). */
  adminService: AdminService;
}

/**
 * Inline no-op fake Bolt App. Used only when MONDAY_TEST_MODE=1 is set and no
 * explicit `appFactory` was supplied — i.e. the AC-06 shell-spawn verifier
 * (`node dist/index.js` with stub Slack tokens). Production has MONDAY_TEST_MODE
 * unset and so always falls through to the real `@slack/bolt` App.
 */
function createFakeAppFactory(): AppFactory {
  return ((_opts: unknown) => {
    const handlers = new Map<string, unknown>();
    return {
      event: (name: string, handler: unknown) => handlers.set(`event:${name}`, handler),
      command: (name: string, handler: unknown) => handlers.set(`command:${name}`, handler),
      start: async () => undefined,
      stop: async () => undefined,
    } as unknown as App;
  }) as AppFactory;
}

/**
 * Durable feedback sink. Echoes to stdout (`[feedback] …`, unchanged) AND
 * best-effort appends a timestamped line to a log file. Resolves the path from
 * `MONDAY_FEEDBACK_LOG` (override) else `~/Library/Logs/monday-bot-feedback.log`.
 * ALL file I/O is wrapped in try/catch that SWALLOWS errors — a read-only FS or
 * a missing dir (ubuntu/windows CI) must never throw.
 */
export function recordFeedbackToSink(message: string): void {
  // eslint-disable-next-line no-console
  console.log(`[feedback] ${message}`);
  try {
    const logPath =
      process.env.MONDAY_FEEDBACK_LOG ??
      path.join(os.homedir(), "Library", "Logs", "monday-bot-feedback.log");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
  } catch {
    /* best-effort — never throw (read-only FS / CI must not break) */
  }
}

/**
 * Layer 2 (#1348) — observability for the always-on launchd bot.
 *
 * logBuildStamp(): print the build-stamp the build step captured into
 * `dist/.build-stamp`, so the running build is identifiable from
 * `~/Library/Logs/monday-bot.out.log` alone. Read from `__dirname` (the dir the
 * compiled entrypoint runs from — `dist/` in prod, or `dist-last-good/` on a
 * Layer-3 fallback) so a degraded run truthfully logs the last-good stamp.
 *
 * Build-stamp contract: file line `sha=<short-sha> built=<iso>`; startup line
 * `build-stamp: sha=<short-sha> built=<iso>`; missing/malformed degrades to the
 * fixed literal `build-stamp: unavailable` and NEVER crashes the boot.
 */
function logBuildStamp(): void {
  try {
    const raw = fs.readFileSync(path.join(__dirname, ".build-stamp"), "utf8").trim();
    if (/^sha=[0-9a-f]{7,} built=[0-9TZ:-]+$/.test(raw)) {
      console.log(`build-stamp: ${raw}`);
      return;
    }
  } catch {
    /* missing / unreadable — degrade below, never throw */
  }
  console.log("build-stamp: unavailable");
}

/** Newest mtime (ms) across a directory tree; 0 if it can't be read. */
function newestMtimeMs(dir: string): number {
  let newest = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        newest = Math.max(newest, newestMtimeMs(full));
      } else {
        newest = Math.max(newest, fs.statSync(full).mtimeMs);
      }
    } catch {
      /* skip unreadable entries */
    }
  }
  return newest;
}

/**
 * Layer 2 (#1348) — in-process backstop: if `src/` is newer than the compiled
 * `dist/` the running process is STALE (someone restarted without rebuilding).
 * Emits a loud WARNING carrying the `stale`/`rebuild` keywords. Never crashes.
 */
function warnIfStaleBuild(): void {
  try {
    const distDir = __dirname;
    const repoRoot = path.dirname(distDir);
    const srcNewest = newestMtimeMs(path.join(repoRoot, "src"));
    const distNewest = newestMtimeMs(distDir);
    if (srcNewest > 0 && distNewest > 0 && srcNewest > distNewest) {
      console.warn(
        "WARNING: src/ is newer than dist/ — you are running a STALE build. " +
          "Run 'npm run build' (or 'npm run redeploy') to rebuild.",
      );
    }
  } catch {
    /* observability only — never break startup */
  }
}

/**
 * #1372 Part B — loud startup WARN when the defect-search scope env is unset.
 *
 * The #1363 default-scope feature only fences a no-project /jql search to
 * `JIRA_DEFAULT_PROJECTS`. When that env is blank the feature is INERT: searches
 * silently scan the WHOLE site (slow + noisy) with no signal that it's happening
 * — the exact silent-unset-default trap that left the #1363/#1364 fix invisible.
 *
 * The setting is genuinely OPTIONAL (.env.example), so this WARNS only — it
 * never throws. Pure + injectable: the `log` sink lets the unit test assert the
 * message without capturing global console. Mirrors logBuildStamp /
 * warnIfStaleBuild in shape + placement.
 */
export function warnIfDefectScopeUnset(
  env: NodeJS.ProcessEnv = process.env,
  log: (message: string) => void = console.warn,
): void {
  if (parseDefaultProjects(env.JIRA_DEFAULT_PROJECTS).length > 0) {
    return; // scope is set — stay silent on the happy path
  }
  log(
    "WARNING: JIRA_DEFAULT_PROJECTS is not set — defect searches that name no " +
      "project will scan the WHOLE Jira site (slow + noisy, and easy to miss). " +
      "Set JIRA_DEFAULT_PROJECTS to a comma-separated list of project key(s) to " +
      "scope them (see .env.example). This makes the #1363 default-scope feature " +
      "active; leaving it blank keeps the pre-#1363 whole-site behavior.",
  );
}

export async function runMonday(opts: RunMondayOptions = {}): Promise<RunMondayHandle> {
  const exitOnError = opts.exitOnError ?? true;

  const handleStartupError = (err: unknown): never => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`\nMonday cannot start: ${message}\n`);
    if (
      process.env.MONDAY_DEBUG === "1" &&
      err instanceof Error &&
      err.stack &&
      !(err instanceof MissingEnvVarError)
    ) {
      console.error(err.stack);
    }
    if (exitOnError) {
      process.exit(1);
    }
    throw err instanceof Error ? err : new Error(message);
  };

  let env: AppEnv;
  try {
    env = validateEnv();
  } catch (err) {
    return handleStartupError(err);
  }

  let config: AppConfig;
  try {
    config = loadConfig(opts.configPath);
  } catch (err) {
    return handleStartupError(err);
  }

  // Thread the recall v2 ranking levers (#1191) from config.yaml into the
  // long-lived KnowledgeService — this is THE instance the Slack adapter answers
  // from (passed to SlackAdapter below → handleQuery), so the levers run on the
  // real Slack path, not just in tests. config.recall omitted → shipped defaults
  // (expansion ON, diversity cap ON, rerank OFF).
  const knowledge = new KnowledgeService({
    recall: config.recall,
    // #3299 — exact-key lookup leg: JIRA_PROJECTS (env var NAME only) + the
    // one-issue read-only fetcher when the Atlassian creds the Jira sync uses
    // are present. No projects configured → undefined → unchanged path.
    issueLookup: buildIssueLookupFromEnv(process.env),
  });

  // Declared here for the Slack send of the alerts.
  let adapter: SlackAdapter;

  const telegramSender = () =>
    opts.telegramTransportFactory?.() ?? new HttpTelegramTransport({ botToken: env.telegramBotToken! });
  const alert = buildAlert({
    env: process.env,
    slackSend: (userId, text) => adapter.sendDirectMessage(userId, text),
    telegram: telegramSender,
  });

  // Wire Confluence + Jira knowledge sources (env-driven; skips cleanly when
  // creds absent). Initial sync runs in the background — it MUST NOT block
  // adapter.start() and a sync failure MUST NOT crash startup.
  const sources = startKnowledgeSources({
    knowledge,
    env: process.env,
    config,
    confluenceFetcher: opts.confluenceFetcher,
    jiraFetcher: opts.jiraFetcher,
    scheduler: opts.scheduler,
    alert,
  });

  const appFactoryExplicitlySupplied = opts.appFactory !== undefined;
  let appFactory = opts.appFactory;
  if (!appFactory && process.env.MONDAY_TEST_MODE === "1") {
    appFactory = createFakeAppFactory();
  }

  const outboxPost = opts.outboxPost ?? (appFactory ? undefined : slackPoster(env.slackBotToken));
  const copy = telegramCopy(process.env, telegramSender);
  const outbox = outboxPost && buildOutbox({ env: process.env, post: outboxPost, alert, copy });

  // Admin surface for the Slack slash commands. /status-monday keeps its real
  // doc count via knowledge.getStatus(); /sync-confluence + /reindex forward to
  // the on-demand re-sync methods on the knowledge-sources handle.
  const adminService: AdminService = {
    getStatus: () => knowledge.getStatus(),
    syncConfluence: (spaceKey?: string) => sources.syncConfluence(spaceKey),
    reindex: () => sources.reindexAll(),
    recordFeedback: (message: string) => recordFeedbackToSink(message),
    answerJql: buildAnswerJql({ env: process.env }),
  };

  try {
    adapter = new SlackAdapter({
      botToken: env.slackBotToken,
      appToken: env.slackAppToken,
      knowledgeService: knowledge,
      adminService,
      appFactory,
      // #1386 — label-aware /ask. Built once at startup like buildAnswerJql, but
      // caches NOTHING data-gated: the returned closure re-reads the catalog +
      // rebuilds the vocab on EVERY /ask, so label-awareness activates with no
      // restart the moment the catalog lands (in lockstep with /jql).
      askAugment: buildAskJiraAugment({ env: process.env }),
      isReportThread: outbox && ((channel, threadTs) => outbox.owns(channel, threadTs)),
    });
  } catch (err) {
    return handleStartupError(err);
  }

  try {
    await adapter.start();
  } catch (err) {
    return handleStartupError(err);
  }

  console.log(
    `Monday is listening (Socket Mode). Slack bot token configured (${env.slackBotToken.slice(0, 5)}...).`,
  );

  // #3277 — Telegram adapter, constructed and started ONLY when
  // TELEGRAM_BOT_TOKEN is set. A misconfigured second channel must not serve
  // silently beside a healthy Slack one: any Telegram startup failure (empty
  // allow-list, bad token, failed boot drain) funnels through the same
  // handleStartupError channel (exit 1 in prod). Mid-run poll failures never
  // reach this path — the adapter backs off and parks itself, so a Telegram
  // outage cannot take Slack down with it. No token slice is ever logged here
  // (unlike the Slack line above): the Telegram token lives in request URLs.
  let telegram: TelegramAdapter | null = null;
  if (env.telegramBotToken) {
    try {
      telegram = new TelegramAdapter({
        botToken: env.telegramBotToken,
        allowedChatIds: env.telegramAllowedChatIds,
        knowledgeService: knowledge,
        transportFactory: opts.telegramTransportFactory,
        fixedReply: (chat, to) =>
          outbox && (to.text === REPORT_THREAD_TEXT || outbox.ownsCopy(chat, to.message_id)) ? REPORT_THREAD_TEXT : undefined,
      });
      await telegram.start();
    } catch (err) {
      return handleStartupError(err);
    }
    console.log(`Telegram listening (allowed chats: ${env.telegramAllowedChatIds.length}).`);
  }

  // After the last start that can fail and end the process: that end could cut a post.
  outbox?.start();

  // Signal listener references — captured so shutdown() can remove them,
  // preventing listener accumulation when runMonday() is called repeatedly.
  let onSIGINT: (() => void) | undefined;
  let onSIGTERM: (() => void) | undefined;

  let stopped = false;
  const shutdown = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (onSIGINT) process.off("SIGINT", onSIGINT);
    if (onSIGTERM) process.off("SIGTERM", onSIGTERM);
    await outbox?.stop();
    try {
      await adapter.stop();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`Monday: error stopping Slack adapter: ${message}`);
    }
    if (telegram) {
      try {
        telegram.stop();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Monday: error stopping Telegram adapter: ${message}`);
      }
    }
    sources.stop();
  };

  if (exitOnError) {
    const onSignal = (signal: string): void => {
      console.log(`Monday: received ${signal}, shutting down…`);
      shutdown()
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          console.error(`Monday: shutdown error: ${message}`);
        })
        .finally(() => {
          process.exit(0);
        });
    };
    onSIGINT = (): void => onSignal("SIGINT");
    onSIGTERM = (): void => onSignal("SIGTERM");
    process.once("SIGINT", onSIGINT);
    process.once("SIGTERM", onSIGTERM);

    // In test mode (no real Slack workspace), exit cleanly after the ready-log
    // so AC-06's shell verifier can rely on `set -o pipefail` + `timeout` without
    // the timeout-signal exit-code (124) masking the success path.
    // Guard: only fire when no explicit appFactory was injected — callers that
    // supply a real factory intend to keep the process alive for test assertions.
    if (process.env.MONDAY_TEST_MODE === "1" && !appFactoryExplicitlySupplied) {
      setImmediate(() => {
        shutdown().finally(() => process.exit(0));
      });
    }
  }

  return { adapter, knowledge, sources, shutdown, adminService };
}

if (require.main === module) {
  // Log an uncaught error or unhandled rejection as message, code, status and stack frames.
  process.on("uncaughtException", (err) => {
    console.error(`Monday: crashed: ${crashText(err)}`);
    process.exit(1);
  });
  // Layer 2 (#1348): announce the running build + warn loudly if it's stale,
  // on the headless launchd entrypoint (and any `node dist/index.js` run).
  logBuildStamp();
  warnIfStaleBuild();
  // Load .env for the CLI entry path only. Native (Node >=20.12), dependency-free.
  // A missing .env is fine — fall back to shell-exported env vars.
  try {
    process.loadEnvFile();
  } catch {
    /* no .env file — rely on shell-exported env vars */
  }
  // #3136: announce the RESOLVED REQUESTED model id (env override or the
  // modelConfig default) once at boot, next to the build-stamp line. NEVER an
  // API-returned res.model — that may carry a date suffix, and the anchored
  // log grep must match the id we asked for. Printed after loadEnvFile so an
  // .env override is reflected.
  console.log(`llm-model: ${resolveModel()}`);
  console.log(`llm-auth: ${llmAuthMode()}`);
  // Layer B (#1372): WARN loudly (never throw) if the optional defect-search
  // scope env is blank, so the silent whole-site fallback can't go unnoticed.
  warnIfDefectScopeUnset();
  runMonday().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Monday: unhandled error during startup: ${message}`);
    process.exit(1);
  });
}
