import * as fs from "node:fs";
import * as http from "node:http";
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
  for (const t of ["setInterval", "clearInterval"] as const) jest.spyOn(global, t);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (id: string, thread: string | null = null) => {
  fs.mkdirSync(path.join(dir, "new"), { recursive: true });
  fs.writeFileSync(path.join(dir, "new", `${id}.json`), JSON.stringify({ v: 1, id, text: "x", thread, also_channel: false, to: "team" }));
};
const ls = (folder: string) => fs.readdirSync(path.join(dir, folder));
const build = (env: object, post: OutboxPoster = async () => ({}), alert = () => {}) => buildOutbox({ env: { ...env }, post, alert });

describe("outbox switched on", () => {
  it("is off with no setting, half of them or a value of another shape", () => {
    expect([build({}), (console.log as jest.Mock).mock.calls.length]).toEqual([undefined, 0]);
    const channels = ["U0FIXTURE", "c0", `${CH},G1`].map((c) => ({ OUTBOX_DIR: dir, OUTBOX_CHANNEL: c }));
    for (const env of [{ OUTBOX_DIR: dir }, { OUTBOX_CHANNEL: CH }, { OUTBOX_DIR: "box", OUTBOX_CHANNEL: CH }, ...channels]) expect(build(env)).toBeUndefined();
    expect((console.log as jest.Mock).mock.calls).toEqual(Array(6).fill(["outbox: off, OUTBOX_DIR must be a full path and OUTBOX_CHANNEL a channel id"]));
  });

  it("looks at the start and each 30 seconds; a stop waits for the post under way and takes no further file", async () => {
    let answer!: (r: { ts: string }) => void;
    put("a");
    const post = jest.fn((_: unknown) => new Promise<{ ts: string }>((r) => (answer = r)));
    const box = build({ OUTBOX_DIR: ` ${dir} `, OUTBOX_CHANNEL: " G0PRIVATE " }, post)!;
    box.start();
    const { calls, results } = (setInterval as unknown as jest.Mock).mock;
    expect([post.mock.calls, calls[0][1], results[0].value.hasRef()]).toEqual([[[{ channel: "G0PRIVATE", text: "x" }]], 30_000, false]);
    answer({ ts: "1700.0" });
    await new Promise((r) => setImmediate(r));
    for (const id of ["b", "c"]) put(id);
    calls[0][0]();
    setImmediate(() => answer({ ts: "1700.1" }));
    await box.stop();
    void box.tick();
    expect([post.mock.calls.length, ls("sent"), ls("new")]).toEqual([2, ["a.json", "b.json"], ["c.json"]]);
    expect((clearInterval as unknown as jest.Mock).mock.calls[0][0] === results[0].value).toBe(true);
  });

  it("starts no timer for a folder that others can open, also when the alert throws", () => {
    fs.chmodSync(dir, 0o755);
    const alert = jest.fn(() => { throw new Error("no way out"); });
    build({ OUTBOX_DIR: dir, OUTBOX_CHANNEL: CH }, undefined, alert)!.start();
    expect([alert.mock.calls.length, (setInterval as unknown as jest.Mock).mock.calls.length]).toEqual([1, 0]);
    expect(console.log).toHaveBeenCalledWith("outbox: an alert failed: no way out");
  });

  it("its Slack client sends a post once when the answer is lost, and gives the error codes that the outbox reads", async () => {
    const limit = jest.spyOn(http.ClientRequest.prototype, "setTimeout");
    const answers = [
      (_: http.ServerResponse, req: http.IncomingMessage) => req.socket.destroy(),
      (res: http.ServerResponse) => res.writeHead(429, { "retry-after": "1" }).end(),
      (res: http.ServerResponse) => res.end(JSON.stringify({ ok: false, error: "not_in_channel" })),
      (res: http.ServerResponse) => res.end(JSON.stringify({ ok: true, ts: "1700.9" })),
    ];
    let [calls, sent] = [0, ""];
    const listen = async () => {
      const server = http.createServer((req, res) => void req.on("data", (d) => (sent += d)).on("end", () => answers[calls++](res, req)));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return { close: () => new Promise((r) => server.close(r)), post: slackPoster("fixture-placeholder", `http://127.0.0.1:${(server.address() as { port: number }).port}/`) };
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
    Object.assign(process.env, { SLACK_BOT_TOKEN: "bot-token-test-value", SLACK_APP_TOKEN: "app-token-test-value", OUTBOX_DIR: dir, OUTBOX_CHANNEL: CH });
    const handlers: Record<string, (a: unknown) => Promise<void>> = {};
    const event = (name: string, h: (a: unknown) => Promise<void>) => void (handlers[name] = h);
    const appFactory = (() => ({ event, command: () => {}, start: () => {}, stop: () => {} })) as never;
    const start = (outboxPost?: OutboxPoster, more = {}) =>
      runMonday({ exitOnError: false, appFactory, outboxPost, scheduler: () => ({ clear: () => undefined }), ...more });
    const ask = async (thread_ts: string | undefined, channel = CH) => {
      const said: Array<{ text: string; thread_ts?: string }> = [];
      const client = { chat: { postMessage: async (m: { text: string }) => void said.push(m) } };
      await handlers.app_mention({ event: { text: "<@U1> since when is this red?", channel, ts: "1800.1", thread_ts }, client });
      return said;
    };
    try {
      for (const [mode, folders] of [["1", 0], ["", 5]] as const) {
        process.env.MONDAY_TEST_MODE = mode;
        await (await start(undefined, { appFactory: undefined })).shutdown(); // new is empty: no call to Slack
        expect(ls("")).toHaveLength(folders);
      }
      for (const [id, thread] of [["a-red", null], ["b-alone", "gone"]] as const) put(id, thread);
      const off = await start();
      expect((await ask("1700.1"))[0].text).not.toBe(REPORT_THREAD_TEXT);
      await off.shutdown();
      process.env.TELEGRAM_BOT_TOKEN = "fixture-placeholder"; // with no allowed chat the start fails
      await expect(start(async () => ({ ts: "1" }))).rejects.toThrow("TELEGRAM_ALLOWED_CHAT_IDS");
      delete process.env.TELEGRAM_BOT_TOKEN;
      expect(ls("new")).toEqual(["a-red.json", "b-alone.json"]); // not posted: a fake app with no send given, then a failed start
      await (await start(() => new Promise((r) => setImmediate(() => r({ ts: "1700.1" }))))).shutdown();
      expect(ls("sent")).toEqual(["a-red.json"]);
      const handle = await start(async () => ({ ts: "1700.3" }));
      const query = jest.spyOn(handle.knowledge, "query");
      expect(await ask("1700.1")).toEqual([{ channel: CH, thread_ts: "1700.1", text: REPORT_THREAD_TEXT }]);
      const error = jest.fn();
      const postMessage = () => Promise.reject(Object.assign(new Error("lost"), { request: "with a key" }));
      await handlers.app_mention({ event: { text: "?", channel: CH, thread_ts: "1700.3" }, client: { chat: { postMessage } }, logger: { error } });
      expect(error.mock.calls).toEqual([["SlackAdapter report-thread reply failed:", "lost"]]);
      for (const said of [await ask("1700.2"), await ask("1700.1", "C0OTHER"), await ask(undefined)]) {
        expect(said.map((m) => m.text)).not.toContain(REPORT_THREAD_TEXT);
      }
      expect(query).toHaveBeenCalledTimes(3);
      await handle.shutdown();
    } finally {
      process.env = saved;
    }
  });
});
