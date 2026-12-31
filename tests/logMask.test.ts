/** A made-up key, used as a token or planted in an error, is in no log line of these cases. */
import { createServer, AddressInfo } from "node:net";
import { format, inspect } from "node:util";
import { crashText, errorText } from "../src/errorText";
import { SlackAdapter, AppFactory } from "../src/slack/adapter";
import { buildConfluenceFetcher } from "../src/confluence/sync";
import { startKnowledgeSources } from "../src/knowledge/startup";
import { TelegramAdapter } from "../src/telegram/adapter";
import { HttpTelegramTransport } from "../src/telegram/transport";

const KEY = "planted-made-up-key";
const planted = () =>
  Object.assign(new Error("made-up failure"), {
    code: "made_up_code",
    statusCode: 503,
    original: { config: { headers: { Authorization: `Bearer ${KEY}` } } },
  });
const fail = async (): Promise<never> => {
  throw planted();
};
const LINE = "made-up failure code=made_up_code status=503";
const answer = { query: async () => ({ answer: "a", citations: [] }) };

let lines: string[];
const collect = (...args: unknown[]) => void lines.push(format(...args));
beforeEach(() => {
  lines = [];
  jest.spyOn(console, "error").mockImplementation(collect);
  jest.spyOn(console, "warn").mockImplementation(collect);
  jest.spyOn(console, "log").mockImplementation(collect);
});
afterEach(() => jest.restoreAllMocks());

function expectMasked(count: number): void {
  const failures = lines.filter((line) => line.includes("made-up failure"));
  expect(failures).toHaveLength(count);
  for (const line of failures) expect(line).toContain(LINE);
  expect(lines.join("\n")).not.toContain(KEY);
}

test("errorText keeps the message, code and status", () => {
  expect(errorText(planted())).toBe(LINE);
  expect(errorText({ message: "m", code: 7, status: 401 })).toBe("m code=7 status=401");
  expect(errorText("plain")).toBe("plain");
  expect(errorText(undefined)).toBe("unknown error");
  expect(errorText(42)).toBe("unknown error");
  expect(errorText({ message: [KEY], code: [KEY], status: KEY })).toBe("unknown error");
  expect(errorText({ message: "m", code: true })).toBe("m");
});

test("crashText adds the stack frames and no other stack line", () => {
  const stack = `Error: look at ${KEY}\nat ${KEY}\n    at /made/up.js:1:2`;
  expect(crashText({ message: "m", stack })).toBe("m\n    at /made/up.js:1:2");
  expect(crashText({ message: "m", stack: Object.create(null) })).toBe("m");
});

test("the real Slack clients leave the request out of a request error", async () => {
  // The real library, not the stub; port 1 on this machine refuses the call.
  const { App } = jest.requireActual("../node_modules/@slack/bolt");
  let app: any;
  const appFactory: AppFactory = (opts: any) =>
    (app = new App({
      ...opts,
      botId: "B1", // with both ids no call is made at the start
      botUserId: "U1",
      clientOptions: {
        ...opts.clientOptions,
        slackApiUrl: "http://127.0.0.1:1/api/",
        retryConfig: { retries: 0 },
      },
    }));
  new SlackAdapter({ botToken: KEY, appToken: KEY, knowledgeService: answer, appFactory });

  for (const client of [app.client, app.receiver.client.webClient]) {
    const err = await client.auth.test().catch((e: unknown) => e);
    expect(err.code).toBe("slack_webapi_request_error");
    expect(inspect(err, { depth: 20, showHidden: true })).not.toContain(KEY);
  }

  // Both replies of /ask are refused, so the second error leaves the handler.
  const ack = jest.fn(async () => {});
  const body = { command: "/ask", text: "q", user_id: "U2", channel_id: "C1", team_id: "T1", response_url: `http://127.0.0.1:1/${KEY}` };
  await expect(app.processEvent({ body, ack })).rejects.toThrow("ECONNREFUSED");
  expect(lines.filter((line) => line.startsWith("SlackAdapter event failed: connect ECONNREFUSED"))).toHaveLength(1);
  expect(lines.join("\n")).toContain("SlackAdapter /ask respond failed: connect ECONNREFUSED");
  expect(lines.join("\n")).not.toContain(KEY);
});

test("the Slack handlers log one line for a client error", async () => {
  const handlers: Record<string, (args: unknown) => Promise<void>> = {};
  const register = (name: string, handler: any) => void (handlers[name] = handler);
  new SlackAdapter({
    botToken: "made-up",
    appToken: "made-up",
    knowledgeService: answer,
    appFactory: () => ({ event: register, command: register }) as any,
  });
  const logger = { error: collect };
  const client = { chat: { postMessage: fail } };
  const ok = async () => {};
  // The respond() after a failed one has no catch, so here it succeeds.
  const failOnce = () => jest.fn(ok).mockImplementationOnce(fail);

  await handlers.app_mention({ event: { text: "" }, client, logger });
  await handlers.app_mention({ event: { text: "what is it" }, client, logger });
  await handlers["/ask"]({ ack: fail, respond: failOnce(), command: { text: "q" }, logger });
  await handlers["/help"]({ ack: fail, respond: failOnce(), command: {}, logger });

  expectMasked(7);
});

test("Confluence and Jira load errors of the real fetch hold no key", async () => {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const handle = startKnowledgeSources({
    knowledge: { noteInitialSyncStarted() {}, noteInitialSyncSettled() {}, setSourceNotice() {} } as any,
    env: {
      CONFLUENCE_URL: baseUrl,
      CONFLUENCE_EMAIL: "made-up",
      CONFLUENCE_API_TOKEN: KEY,
      CONFLUENCE_SPACES: "SPACE",
      JIRA_PROJECTS: "PROJ",
    },
    confluenceFetcher: buildConfluenceFetcher({ baseUrl, email: "made-up", apiToken: KEY }),
    scheduler: () => ({ clear() {} }),
    logger: { error: (msg, err) => collect(msg, inspect(err, { depth: 20, showHidden: true })) },
    alert: () => {},
  });
  await handle.ready;
  server.close();

  const failures = lines.filter((line) => line.includes("initial sync failed"));
  expect(failures).toHaveLength(2);
  for (const line of failures) expect(line).toContain("fetch failed");
  expect(lines.join("\n")).not.toContain(KEY);
  expect(lines.join("\n")).not.toContain(Buffer.from(`made-up:${KEY}`).toString("base64"));
});

test("a Telegram send error logs no token", async () => {
  const adapter = new TelegramAdapter({
    botToken: KEY,
    allowedChatIds: [1],
    knowledgeService: answer,
    transportFactory: () =>
      new HttpTelegramTransport({
        botToken: KEY,
        fetchFn: async (url) => {
          throw Object.assign(planted(), { message: `request to ${url} failed` });
        },
      }),
  });

  await adapter.processUpdate({ update_id: 1, message: { chat: { id: 1 }, text: "/nope" } });

  expect(lines).toEqual([
    "Telegram adapter: sendMessage failed (sendMessage failed: network error (Error)).",
  ]);
});
