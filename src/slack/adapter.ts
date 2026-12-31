import { App, LogLevel } from "@slack/bolt";
import { handleQuery } from "./queryHandler";
import { errorText } from "../errorText";
import { formatAskDefectsBlocks } from "./formatter";
import { AskAugmentResult, parseAskDefectsMax } from "../jira/askAreaAugment";
import {
  AdminService,
  statusCommand,
  syncConfluenceCommand,
  reindexCommand,
  jqlCommand,
  helpCommand,
  feedbackCommand,
  classifyMentionIntent,
} from "./commands";

/**
 * Minimal contract the adapter requires from the knowledge layer. We don't import
 * `KnowledgeService` directly so the adapter stays decoupled from the concrete
 * class — any object with this shape works (including test fakes).
 */
export interface AnswerProvider {
  query(question: string): Promise<{
    answer: string;
    citations: Array<{ num?: number; number?: number; source: string; heading?: string }>;
  }>;
}

export interface SlackAdapterOptions {
  /** xoxb- bot token. Required. */
  botToken: string;
  /** xapp- app-level token used by Socket Mode. Required. */
  appToken: string;
  /** Knowledge service used to answer questions. Required. */
  knowledgeService: AnswerProvider | null | undefined;
  /**
   * Optional admin surface used by /status-monday, /sync-confluence, /reindex,
   * /feedback-monday. May be the same object as `knowledgeService` if it implements
   * both contracts. Missing methods degrade to "not configured" responses.
   */
  adminService?: AdminService;
  /**
   * Optional override for the Bolt `App` constructor. Used by tests to inject a
   * fake without monkey-patching the SDK at runtime.
   */
  appFactory?: AppFactory;
  /** Optional log level. Defaults to LogLevel.INFO. */
  logLevel?: LogLevel;
  /**
   * Optional label-aware `/ask` augment (#1386). When present, an `/ask` (or
   * app_mention DOC-branch) question that names a known feature/flow area ALSO
   * surfaces that area's tagged Jira defects, appended AFTER the cited doc answer.
   * ABSENCE = today's behaviour (no defects block ever). NEVER perturbs the doc
   * answer's citations or abstain logic — the augment only appends blocks, and a
   * thrown/`null` augment leaves the reply unchanged.
   */
  askAugment?: (question: string) => Promise<AskAugmentResult | null>;
  /** True for a thread that an outbox message began: a mention there gets one fixed line. */
  isReportThread?: (channel: string, threadTs: string) => boolean;
}

export type AppFactory = (opts: ConstructorParameters<typeof App>[0]) => App;

export class SlackConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlackConfigError";
  }
}

const DEFAULT_FALLBACK_TEXT =
  "Sorry, I hit an error while looking that up. Please try again or check the bot logs.";

export const REPORT_THREAD_TEXT =
  "This is a test report. I cannot answer questions on it yet. Please ask the owner of the tests.";

/**
 * Slack adapter — connects via Socket Mode and routes `app_mention` events plus
 * the `/ask` slash command to the injected knowledge service. Replies are
 * formatted via `formatAnswer` and posted in-thread for mentions, ephemerally
 * for slash commands.
 */
export class SlackAdapter {
  private readonly botToken: string;
  private readonly appToken: string;
  private readonly knowledgeService: AnswerProvider;
  private readonly adminService: AdminService;
  private readonly askAugment?: (question: string) => Promise<AskAugmentResult | null>;
  private readonly isReportThread?: (channel: string, threadTs: string) => boolean;
  private readonly app: App;

  constructor(opts: SlackAdapterOptions) {
    if (!opts || typeof opts !== "object") {
      throw new SlackConfigError("SlackAdapter: options object is required");
    }
    if (typeof opts.botToken !== "string" || opts.botToken.trim().length === 0) {
      throw new SlackConfigError(
        "SlackAdapter: botToken is required (set SLACK_BOT_TOKEN; missing or empty token rejected)",
      );
    }
    if (typeof opts.appToken !== "string" || opts.appToken.trim().length === 0) {
      throw new SlackConfigError(
        "SlackAdapter: appToken is required (set SLACK_APP_TOKEN; missing or empty token rejected)",
      );
    }
    if (!opts.knowledgeService || typeof (opts.knowledgeService as AnswerProvider).query !== "function") {
      throw new SlackConfigError(
        "SlackAdapter: knowledgeService is required and must expose a query(question) method",
      );
    }

    this.botToken = opts.botToken.trim();
    this.appToken = opts.appToken.trim();
    this.knowledgeService = opts.knowledgeService;
    // Default: if the knowledgeService object also exposes admin methods (e.g.
    // KnowledgeService's getStatus()), use it for /status-monday. Otherwise the admin
    // surface is empty and individual handlers degrade to "not configured".
    this.adminService = opts.adminService ?? (opts.knowledgeService as unknown as AdminService);
    // #1386 — optional label-aware augment. Absent ⇒ today's behaviour (the
    // augment is never invoked, no defects block ever appended).
    this.askAugment = opts.askAugment;
    this.isReportThread = opts.isReportThread;

    const factory: AppFactory = opts.appFactory ?? ((appOpts) => new App(appOpts));
    this.app = factory({
      token: this.botToken,
      appToken: this.appToken,
      socketMode: true,
      logLevel: opts.logLevel ?? LogLevel.INFO,
      // A Web API request error then has its message and code, without the request.
      clientOptions: { attachOriginalToWebAPIRequestError: false },
    });

    // In place of the library's default error handler, which logs the whole object.
    this.app.error?.(async (err) => {
      console.error("SlackAdapter event failed:", errorText(err));
      throw err;
    });

    this.registerHandlers();
  }

  private registerHandlers(): void {
    // app_mention: someone wrote "@monday <question>" in a channel. Reply in-thread.
    this.app.event("app_mention", async (args: any) => {
      const event = args?.event ?? {};
      const client = args?.client;
      const logger = args?.logger ?? console;
      const text: string = typeof event.text === "string" ? event.text : "";
      const channel: string = typeof event.channel === "string" ? event.channel : "";
      // Strip ALL <@U123456> mentions (leading and interior) so the question is clean.
      const question = text.replace(/<@[^>]+>/g, "").replace(/\s+/g, " ").trim();
      const threadTs: string | undefined = event.thread_ts ?? event.ts;

      if (event.thread_ts && this.isReportThread?.(channel, event.thread_ts)) {
        try {
          await client?.chat?.postMessage?.({ channel, thread_ts: threadTs, text: REPORT_THREAD_TEXT });
        } catch (err) {
          logger.error?.("SlackAdapter report-thread reply failed:", errorText(err));
        }
        return;
      }

      if (!question) {
        try {
          await client?.chat?.postMessage?.({
            channel,
            thread_ts: threadTs,
            text: "Hi — ask me a question and I'll search the indexed docs for an answer.",
          });
        } catch (err) {
          logger.error?.("SlackAdapter app_mention empty-question reply failed:", errorText(err));
        }
        return;
      }

      try {
        // #1344 — route a natural mention to the defect-slice (NL→JQL) skill
        // when it reads as a defect question, else the unchanged doc-Q&A path.
        // The classifier is PURE/no-network so routing needs no Jira creds;
        // both branches sit INSIDE this try/catch so a failing postMessage logs
        // + falls back instead of escaping into the Bolt event loop (AC12).
        const intent = classifyMentionIntent(question);
        if (intent.route === "jql") {
          // jqlCommand reuses the exact /jql seam: it calls answerJql, formats
          // JQL-first via formatJqlReply, and NEVER throws — it degrades to a
          // safe "not configured"/"failed" STRING when Jira isn't wired (AC12).
          const reply = await jqlCommand(this.adminService, intent.query);
          await client?.chat?.postMessage?.({
            channel,
            thread_ts: threadTs,
            text: reply,
          });
        } else {
          // handleQuery centralises the success/error split — never throws.
          // #1386 — run the label-aware augment CONCURRENTLY (no added latency);
          // a thrown/null augment degrades to today's doc-only reply.
          const [payload, augment] = await Promise.all([
            handleQuery(question, this.knowledgeService),
            this.askAugment ? this.askAugment(question).catch(() => null) : Promise.resolve(null),
          ]);
          const blocks = augment
            ? [
                ...(payload.blocks ?? []),
                ...formatAskDefectsBlocks(augment, parseAskDefectsMax(process.env.ASK_DEFECTS_MAX)),
              ]
            : payload.blocks;
          await client?.chat?.postMessage?.({
            channel,
            thread_ts: threadTs,
            text: payload.text,
            blocks,
          });
        }
      } catch (err) {
        // Should only fire if the Slack client itself fails.
        logger.error?.("SlackAdapter app_mention post failed:", errorText(err));
        try {
          await client?.chat?.postMessage?.({
            channel,
            thread_ts: threadTs,
            text: DEFAULT_FALLBACK_TEXT,
          });
        } catch (err2) {
          logger.error?.("SlackAdapter app_mention fallback post failed:", errorText(err2));
        }
      }
    });

    // /ask <question> slash command. Acknowledge immediately, then reply ephemerally.
    this.app.command("/ask", async (args: any) => {
      const ack = args?.ack;
      const respond = args?.respond;
      const command = args?.command ?? {};
      const logger = args?.logger ?? console;
      try {
        await ack?.();
      } catch (err) {
        logger.error?.("SlackAdapter /ask ack failed:", errorText(err));
      }
      const question = typeof command.text === "string" ? command.text.trim() : "";
      if (!question) {
        await respond?.({
          response_type: "ephemeral",
          text: "Usage: `/ask <question>` — for example, `/ask how many days of annual leave do I get?`",
        });
        return;
      }
      try {
        // handleQuery centralises the success/error split — never throws.
        // #1386 — run the label-aware augment CONCURRENTLY (no added latency);
        // a thrown/null augment degrades to today's doc-only reply.
        const [payload, augment] = await Promise.all([
          handleQuery(question, this.knowledgeService),
          this.askAugment ? this.askAugment(question).catch(() => null) : Promise.resolve(null),
        ]);
        const blocks = augment
          ? [
              ...(payload.blocks ?? []),
              ...formatAskDefectsBlocks(augment, parseAskDefectsMax(process.env.ASK_DEFECTS_MAX)),
            ]
          : payload.blocks;
        await respond?.({
          response_type: "ephemeral",
          text: payload.text,
          blocks,
        });
      } catch (err) {
        // Should only fire if the Slack respond() call itself fails.
        logger.error?.("SlackAdapter /ask respond failed:", errorText(err));
        await respond?.({
          response_type: "ephemeral",
          text: DEFAULT_FALLBACK_TEXT,
        });
      }
    });

    this.registerAdminCommand("/status-monday", (_args, _text) => statusCommand(this.adminService));
    this.registerAdminCommand("/sync-confluence", (_args, text) =>
      syncConfluenceCommand(this.adminService, text),
    );
    this.registerAdminCommand("/reindex", (_args, _text) => reindexCommand(this.adminService));
    this.registerAdminCommand("/jql", (_args, text) => jqlCommand(this.adminService, text));
    this.registerAdminCommand("/help", (_args, _text) => helpCommand(this.adminService));
    this.registerAdminCommand("/feedback-monday", (_args, text) =>
      feedbackCommand(this.adminService, text),
    );
  }

  /**
   * Generic glue for admin commands: ack immediately, run the handler, post the
   * result ephemerally. Errors are logged and surfaced as a fallback message
   * rather than crashing the Bolt event loop.
   */
  private registerAdminCommand(
    name: string,
    runner: (args: unknown, text: string) => string | Promise<string>,
  ): void {
    this.app.command(name, async (args: any) => {
      const ack = args?.ack;
      const respond = args?.respond;
      const command = args?.command ?? {};
      const logger = args?.logger ?? console;
      try {
        await ack?.();
      } catch (err) {
        logger.error?.(`SlackAdapter ${name} ack failed:`, errorText(err));
      }
      const text = typeof command.text === "string" ? command.text.trim() : "";
      try {
        const reply = await runner(args, text);
        await respond?.({
          response_type: "ephemeral",
          text: reply,
        });
      } catch (err) {
        logger.error?.(`SlackAdapter ${name} handler failed:`, errorText(err));
        await respond?.({
          response_type: "ephemeral",
          text: DEFAULT_FALLBACK_TEXT,
        });
      }
    });
  }

  /** Post to one member by member id. */
  async sendDirectMessage(userId: string, text: string): Promise<void> {
    await this.app.client.chat.postMessage({ channel: userId, text });
  }

  /** Connect to Slack via Socket Mode. */
  async start(): Promise<void> {
    await this.app.start();
  }

  /** Disconnect cleanly. Useful in tests and on shutdown. */
  async stop(): Promise<void> {
    await this.app.stop();
  }

  /** Exposed for tests — DO NOT use in production code. */
  _getApp(): App {
    return this.app;
  }
}
