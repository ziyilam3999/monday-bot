import * as fs from "node:fs";
import * as http from "node:http";
import { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { runMonday } from "../src/index";
import { REPORT_THREAD_TEXT } from "../src/slack/adapter";
import { buildOutbox, OutboxPoster, slackPoster } from "../src/slack/outbox";

const CH = "C0FIXTURE";
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-on-"));
  for (const m of ["log", "warn"] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  jest.spyOn(global, "setInterval");
  jest.spyOn(global, "clearInterval");
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (id: string) => {
  const msg = { v: 1, id, text: "x", thread: null, also_channel: false };
  fs.mkdirSync(path.join(dir, "new"), { recursive: true });
  fs.writeFileSync(path.join(dir, "new", `${id}.json`), JSON.stringify(msg));
};
const ls = (folder: string) => fs.readdirSync(path.join(dir, folder));
const build = (env: Record<string, string>, post: OutboxPoster = async () => ({}), alert: (t: string) => void = () => undefined) =>
  buildOutbox({ env, post, alert });

describe("outbox switched on", () => {
  it("is off with no setting, half of them or a value of another shape", () => {
    expect([build({}), (console.log as jest.Mock).mock.calls.length]).toEqual([undefined, 0]);
    const bad = [{ OUTBOX_DIR: dir }, { OUTBOX_CHANNEL: CH }, { OUTBOX_DIR: "box", OUTBOX_CHANNEL: CH }];
    for (const c of ["U0FIXTURE", "c0", `${CH},G1`]) bad.push({ OUTBOX_DIR: dir, OUTBOX_CHANNEL: c });
    for (const env of bad) expect(build(env as Record<string, string>)).toBeUndefined();
    expect(console.log).toHaveBeenCalledTimes(6);
  });

  it("looks at the start and each 30 seconds; a stop waits for the post under way and takes no further file", async () => {
    let answer!: (r: { ts: string }) => void;
    put("a");
    put("b");
    const post = jest.fn((_: unknown) => new Promise<{ ts: string }>((r) => (answer = r)));
    const box = build({ OUTBOX_DIR: ` ${dir} `, OUTBOX_CHANNEL: " G0PRIVATE " }, post)!;
    box.start();
    expect(setInterval).toHaveBeenCalledWith(expect.any(Function), 30_000);
    const stopped = box.stop();
    setImmediate(() => answer({ ts: "1700.1" }));
    await stopped;
    expect([post.mock.calls.length, ls("sent"), ls("new")]).toEqual([1, ["a.json"], ["b.json"]]);
    expect(post).toHaveBeenCalledWith({ channel: "G0PRIVATE", text: "x" });
    expect(clearInterval).toHaveBeenCalledTimes(1);
  });

  it("starts no timer for a folder that others can open, also when the alert throws", () => {
    fs.chmodSync(dir, 0o755);
    const alert = jest.fn(() => { throw new Error("no way out"); });
    build({ OUTBOX_DIR: dir, OUTBOX_CHANNEL: CH }, undefined, alert)!.start();
    expect([alert.mock.calls.length, (setInterval as unknown as jest.Mock).mock.calls.length]).toEqual([1, 0]);
  });

  it("its Slack client sends a post once when the answer is lost, and gives the error codes that the outbox reads", async () => {
    const limit = jest.spyOn(http.ClientRequest.prototype, "setTimeout");
    const answers = [
      (_: http.ServerResponse, req: http.IncomingMessage) => req.socket.destroy(),
      (res: http.ServerResponse) => res.writeHead(429, { "retry-after": "1" }).end(),
      (res: http.ServerResponse) => res.end(JSON.stringify({ ok: false, error: "not_in_channel" })),
      (res: http.ServerResponse) => res.end(JSON.stringify({ ok: true, ts: "1700.9" })),
    ];
    let calls = 0;
    let sent = "";
    const listen = async () => {
      const server = http.createServer((req, res) => void req.on("data", (d) => (sent += d)).on("end", () => answers[calls++](res, req)));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const post = slackPoster("fixture-placeholder", `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      return { post, close: () => new Promise((r) => server.close(r)) };
    };
    const { post, close } = await listen();
    const msg = { channel: CH, text: "x" };
    await expect(post(msg)).rejects.toMatchObject({ code: "slack_webapi_request_error", original: { code: "ECONNRESET" } });
    await expect(post(msg)).rejects.toMatchObject({ code: "slack_webapi_rate_limited_error" });
    await expect(post(msg)).rejects.toMatchObject({ code: "slack_webapi_platform_error", data: { error: "not_in_channel" } });
    await expect(post(msg)).resolves.toMatchObject({ ts: "1700.9" });
    expect([calls, sent.split("unfurl_links=false").length]).toEqual([4, 5]);
    expect(limit).toHaveBeenCalledWith(30_000, expect.any(Function));
    await close();
    const shut = await listen();
    await shut.close();
    await expect(shut.post(msg)).rejects.toMatchObject({ code: "slack_webapi_request_error", original: { code: "ECONNREFUSED" } });
  });

  it("runMonday answers a mention in the thread of a report with the fixed line and no search", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { SLACK_BOT_TOKEN: "bot-token-test-value", SLACK_APP_TOKEN: "app-token-test-value" });
    Object.assign(process.env, { OUTBOX_DIR: dir, OUTBOX_CHANNEL: CH });
    put("a-red");
    const handlers: Record<string, (a: unknown) => Promise<void>> = {};
    const none = async () => undefined;
    const event = (name: string, h: (a: unknown) => Promise<void>) => void (handlers[name] = h);
    const appFactory = (() => ({ event, command: none, start: none, stop: none })) as never;
    const start = (outboxPost?: OutboxPoster) =>
      runMonday({ exitOnError: false, appFactory, outboxPost, scheduler: () => ({ clear: () => undefined }) });
    const ask = async (thread_ts: string | undefined, channel = CH) => {
      const said: Array<{ text: string; thread_ts?: string }> = [];
      const client = { chat: { postMessage: async (m: { text: string }) => void said.push(m) } };
      await handlers.app_mention({ event: { text: "<@U1> since when is this red?", channel, ts: "1800.1", thread_ts }, client });
      return said;
    };
    try {
      await (await start()).shutdown();
      process.env.TELEGRAM_BOT_TOKEN = "fixture-placeholder"; // with no allowed chat the start fails
      await expect(start(async () => ({ ts: "1" }))).rejects.toThrow("TELEGRAM_ALLOWED_CHAT_IDS");
      delete process.env.TELEGRAM_BOT_TOKEN;
      expect(ls("new")).toEqual(["a-red.json"]); // nor with a fake app and no send given
      const handle = await start(async () => ({ ts: "1700.1" }));
      const query = jest.spyOn(handle.knowledge, "query");
      await new Promise((r) => setImmediate(r));
      expect(await ask("1700.1")).toEqual([{ channel: CH, thread_ts: "1700.1", text: REPORT_THREAD_TEXT }]);
      const error = jest.fn();
      const client = { chat: { postMessage: () => Promise.reject(Object.assign(new Error("lost"), { request: "with a key" })) } };
      await handlers.app_mention({ event: { text: "?", channel: CH, thread_ts: "1700.1" }, client, logger: { error } });
      expect(error.mock.calls).toEqual([["SlackAdapter report-thread reply failed:", "lost"]]);
      expect(query).not.toHaveBeenCalled();
      for (const said of [await ask("1700.2"), await ask("1700.1", "C0OTHER"), await ask(undefined)]) {
        expect(said.map((m) => m.text)).not.toContain(REPORT_THREAD_TEXT);
      }
      expect(query).toHaveBeenCalledTimes(3);
      const cleared = (clearInterval as unknown as jest.Mock).mock.calls.length;
      await handle.shutdown();
      expect(clearInterval).toHaveBeenCalledTimes(cleared + 1);
    } finally {
      process.env = saved;
    }
  });
});
