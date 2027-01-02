import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runMonday } from "../src/index";
import { withoutTicks } from "../src/knowledge/alert";
import { REPORT_THREAD_TEXT } from "../src/slack/adapter";
import { Outbox, telegramCopy } from "../src/slack/outbox";
import { HttpTelegramTransport, TelegramFetch, TgUpdate } from "../src/telegram/transport";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-copy-"));
  for (const m of ["log", "warn"] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const ENV = {
  TELEGRAM_BOT_TOKEN: "fixture-placeholder",
  TELEGRAM_ALLOWED_CHAT_IDS: "4242,-100,4343",
  OUTBOX_TELEGRAM_CHAT_ID: " -100 ",
};
const file = (name: string, data: object) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
};
const put = (id: string, text = `text of ${id}`) => file(`new/${id}.json`, { v: 1, id, text, thread: null, also_channel: false, to: "team" });
const ls = (folder: string) => fs.readdirSync(path.join(dir, folder));
const state = (id: string) => JSON.parse(fs.readFileSync(path.join(dir, "copied", `${id}.json`), "utf8")).copy;
const gone = Object.assign(new Error("x"), { code: "ENOTFOUND" });
const no = { code: "slack_webapi_platform_error", data: { error: "not_in_channel" } };
const ok = async () => ({ ts: "1700.1", chat: -100 });

function setup(slack: () => Promise<{ ts: string }>, telegram?: () => Promise<{ chat: number }>) {
  const [posts, copies, alerts] = [[], [], []] as string[][];
  const copy = telegram && ((t: string) => (copies.push(t), telegram()));
  const box = new Outbox({ dir, channel: "C0FIXTURE", post: (m) => (posts.push(m.text), slack()), copy, alert: (t) => void alerts.push(t) });
  return { box, posts, copies, alerts, ready: box.prepare() };
}

describe("outbox copy", () => {
  it("sends the same text once, also when Slack says no or loses the answer, and not again after a new start", async () => {
    put("a");
    file("new/bad.json", {});
    file("new/re.json", { v: 1, id: "re", text: "text of re", thread: "a", also_channel: false, to: "team" }); // waits for a
    for (const copies of [["text of a"], []]) {
      const refused = setup(() => Promise.reject(no), ok);
      await refused.box.tick();
      await refused.box.tick();
      expect([refused.posts.length, refused.copies, state("a"), ls("new")]).toEqual([2, copies, "sent", ["a.json", "re.json"]]);
    }
    const lost = setup(() => Promise.reject(new Error("lost")), ok);
    put("b");
    await lost.box.tick();
    expect([ls("unsure"), lost.copies]).toEqual([["a.json", "b.json", "re.json"], ["text of b", "text of re"]]);
    const plain = setup(ok);
    put("c");
    await plain.box.tick();
    expect([ls("sent"), ls("copied")]).toEqual([["c.json"], ["a.json", "b.json", "re.json"]]);
  });

  it("takes the backtick signs out of a copy, also one that waited, unless it has nothing else; the post and the slip keep them", async () => {
    const sent: string[] = [];
    const telegram = telegramCopy(ENV as NodeJS.ProcessEnv, () => ({ getUpdates: async () => [], sendMessage: async (_c, t) => void sent.push(t) }))!;
    file("copied/0-old.json", { text: "waited `1a2b`", copy: "waiting" });
    put("a", "commit `1a2b3c4` is in");
    const posts: string[] = [];
    const box = new Outbox({ dir, channel: "C0FIXTURE", post: async (m) => (posts.push(m.text), ok()), copy: telegram, alert: () => undefined });
    box.prepare();
    await box.tick();
    const kept = ["sent", "copied"].map((f) => JSON.parse(fs.readFileSync(path.join(dir, f, "a.json"), "utf8")).text);
    expect([sent, ...posts, ...kept]).toEqual([["waited 1a2b", "commit 1a2b3c4 is in"], ...Array(3).fill("commit `1a2b3c4` is in")]);
    const odd = [["*no* _sign_", "no _sign_"], ["one ` alone", "one  alone"], ["```\nthree\n```", "\nthree\n"], ["```", "```"], ["` \n `", "` \n `"]];
    sent.length = 0;
    for (const [text] of odd) await telegram(text);
    expect(sent).toEqual(odd.map(([, copy]) => copy));
  });

  it("takes the bold marks out of a Telegram text and leaves each other asterisk", () => {
    const bold = [
      ['🔴 *Test red: shop-api, "a guest places an order" (orders/F2)*\nCommit `a1b2c3d`.', '🔴 Test red: shop-api, "a guest places an order" (orders/F2)\nCommit a1b2c3d.'],
      ['✅ *Fixed: shop-api, "a guest places an order" (orders/F2)* is green again.', '✅ Fixed: shop-api, "a guest places an order" (orders/F2) is green again.'],
      ["⚪ *A message about the tests was held back.* The owner of the tests is looking.", "⚪ A message about the tests was held back. The owner of the tests is looking."],
      ["*a* and (*b*), _*c*_ *`d*e`*", "a and (b), _c_ d*e"],
      ["*GET /x/* and 2 * 3* a *b and *c* d e*", "GET /x/* and 2 * 3 a *b and c d e*"],
    ];
    const kept = ["2 * 3 * 4", "a * b*", "*a * b", "lone *a", "a*b*", "*a*b", "*** **b** ****1234 *", "*one\ntwo*", "/u/*/r/*/x", "*a*/b", "/*a* b", "2*a*", "*a*2", "体*a*", "*a*体", "½*a*", "*a*½", "**a*", "*a**", "*\ta*", "*a\t*", "*.ts and src/*"];
    const code = [["`*a*`", "*a*"], ["```\n*a*\n``` *b* ```c```", "\n*a*\n b c"], ["`*a*\nb`", "a\nb"], ["*`a\nb`*", "*a\nb*"]];
    for (const [text, plain] of [...bold, ...kept.map((t) => [t, t]), ...code]) expect(withoutTicks(text)).toBe(plain);
  });

  it("tells of a failed copy and does not send it again; the post is not touched", async () => {
    for (const id of ["a", "b"]) put(id);
    const { box, posts, copies, alerts } = setup(ok, () => Promise.reject(new Error("sendMessage failed: HTTP 403")));
    await box.tick();
    expect(copies).toEqual(["text of a", "text of b"]);
    await box.tick();
    expect([posts.length, copies.length, state("a")]).toEqual([2, 2, "failed"]);
    expect(alerts).toEqual(Array(2).fill("outbox: a copy to Telegram may not have arrived (sendMessage failed: HTTP 403) and is not sent again"));
  });

  it("does not post or copy a new file while the state of its copy cannot be written or the file cannot be taken", async () => {
    put("a");
    const { box, posts, copies, alerts } = setup(ok, ok);
    for (const folder of ["copied", "sending"]) {
      fs.rmdirSync(path.join(dir, folder));
      for (let i = 0; i < 2; i++) await box.tick();
      expect([posts, copies, ls("new"), alerts.length]).toEqual([[], [], ["a.json"], 1]);
      fs.mkdirSync(path.join(dir, folder));
    }
    await box.tick();
    expect([posts, copies]).toEqual([["text of a"], ["text of a"]]);
  });

  it("tries 5 copies in a look and one when Telegram is not reached; a copy that a stop cut does not go again", async () => {
    for (const name of ["cut.json", ".left"]) file(`copied/${name}`, { text: "cut", copy: "trying" });
    for (let i = 0; i < 7; i++) put(`p${i}`);
    const [seen, codes] = [[] as string[], [...Array(5), "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]]; // of tries 6 to 8, all for p5
    const first = setup(ok, () => (seen.push(state(`p${Math.min(seen.length, 5)}`)), codes[seen.length - 1] ? Promise.reject({ code: codes[seen.length - 1] }) : ok()));
    await first.box.tick();
    expect([first.posts.length, seen, state("p4"), state("p5")]).toEqual([7, Array(5).fill("trying"), "sent", "waiting"]);
    for (let i = 0; i < 3; i++) await first.box.tick();
    expect([seen.length, state("p5"), state("p6"), first.alerts]).toEqual([8, "waiting", "waiting", []]);
    const halt = setup(ok, ok);
    await halt.box.stop().then(() => halt.box.tick()).then(() => setup(ok).box.tick()); // and one start without the setting
    const next = setup(ok, ok);
    await next.box.tick();
    expect([halt.copies, next.copies, state("cut")]).toEqual([[], ["text of p5", "text of p6"], "trying"]);
  });

  it("is off for a damaged slip of a copy", () => {
    for (const [name, slip] of [["x", { text: "x", copy: "sent" }], ["x.json", { text: "x", copy: "odd" }], ["x.json", { text: 5, copy: "sent" }], ["x.json", { copy: "sent" }]] as const) {
      file(`copied/${name}`, slip);
      expect(setup(ok, ok)).toMatchObject({ ready: false, alerts: ["outbox: off, a slip is damaged"] });
      setup(ok, ok).box.start();
      expect(console.log).not.toHaveBeenCalled();
      fs.unlinkSync(path.join(dir, "copied", name));
    }
  });

  it("goes to the chat of its setting, passes on the code of a failed connection, and gives up after 30 seconds", async () => {
    const sent: unknown[] = [];
    const via = (fetchFn: TelegramFetch, env: object = ENV) =>
      telegramCopy(env as NodeJS.ProcessEnv, () => new HttpTelegramTransport({ botToken: "fixture-placeholder", fetchFn }));
    const good: TelegramFetch = async (_u, init) => {
      sent.push(JSON.parse(init!.body!));
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }) };
    };
    expect(await via(good)!("hi")).toEqual({ chat: -100, message_id: 7 });
    expect(sent).toEqual([{ chat_id: -100, text: "hi" }]);
    expect(via(good, { ...ENV, OUTBOX_TELEGRAM_CHAT_ID: "" })).toBeUndefined();
    expect(console.log).not.toHaveBeenCalled();
    const bad = ["-101", "100", "-100,4242", "-100x"].map((OUTBOX_TELEGRAM_CHAT_ID) => ({ OUTBOX_TELEGRAM_CHAT_ID }));
    for (const over of [...bad, { TELEGRAM_BOT_TOKEN: " " }, { TELEGRAM_ALLOWED_CHAT_IDS: "" }]) {
      expect(via(good, { ...ENV, ...over })).toBeUndefined();
    }
    const lines = (console.log as jest.Mock).mock.calls.map(([line]) => /^outbox: no copy to Telegram, [^\d]*$/.test(line));
    expect(lines).toEqual(Array(6).fill(true));
    await expect(via(() => Promise.reject({ cause: gone }))!("hi")).rejects.toMatchObject({ code: "ENOTFOUND" });
    jest.useFakeTimers();
    const hang: TelegramFetch = (_u, init) => new Promise((_r, reject) => (init!.signal!.onabort = () => reject(new Error("aborted"))));
    let ended = false;
    const wait = expect(via(hang)!("hi").finally(() => (ended = true))).rejects.toThrow("sendMessage failed: network error (Error)");
    await jest.advanceTimersByTimeAsync(29_999);
    expect(ended).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await wait;
  });

  it("runMonday sends the copy, and a reply to it gets the fixed line, also after a new start", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, ENV, { SLACK_BOT_TOKEN: "bot-token-test-value", SLACK_APP_TOKEN: "app-token-test-value" });
    Object.assign(process.env, { OUTBOX_DIR: dir, OUTBOX_CHANNEL: "C0FIXTURE", MONDAY_TELEGRAM_ASK_LOG: path.join(dir, "asks") });
    put("a", "text of `a`");
    file("copied/0-old.json", { text: "x", copy: "sent", chat: -100, message_id: 3 });
    const none = async () => undefined;
    const run = async (chat: number, message_id?: number, text?: string) => {
      const sent: unknown[] = [];
      const reply = message_id === undefined ? {} : { reply_to_message: { message_id, text } };
      const batches: TgUpdate[][] = [[], [{ update_id: 1, message: { chat: { id: chat }, text: "since when?", ...reply } }]];
      const handle = await runMonday({
        exitOnError: false,
        appFactory: (() => ({ event: none, command: none, start: none, stop: none })) as never,
        outboxPost: ok,
        scheduler: () => ({ clear: () => undefined }),
        telegramTransportFactory: () => ({
          getUpdates: async (offset) => {
            if (offset >= 0) await new Promise((r) => setTimeout(r, 5)); // the copy goes first
            return batches.shift() ?? new Promise<never>(() => undefined);
          },
          sendMessage: async (c, t) => (sent.push([c, t]), { message_id: 7 }),
        }),
      });
      const query = jest.spyOn(handle.knowledge, "query").mockResolvedValue({ answer: "found", citations: [] });
      await new Promise((r) => setTimeout(r, 20));
      await handle.shutdown();
      return { sent, searched: query.mock.calls.length };
    };
    try {
      expect(await run(-100, 7)).toEqual({ sent: [[-100, "text of a"], [-100, REPORT_THREAD_TEXT]], searched: 0 });
      expect(console.log).toHaveBeenCalledWith("outbox: on, copy to Telegram on");
      expect(await run(-100, 7)).toEqual({ sent: [[-100, REPORT_THREAD_TEXT]], searched: 0 });
      expect(await run(4242, 9, REPORT_THREAD_TEXT)).toEqual({ sent: [[4242, REPORT_THREAD_TEXT]], searched: 0 });
      for (const [chat, id] of [[-100, 8], [4242, 7], [-100, undefined]] as Array<[number, number?]>) {
        expect(await run(chat, id, "other")).toEqual({ sent: [[chat, "found"]], searched: 1 });
      }
      delete process.env.OUTBOX_DIR;
      expect(await run(-100, 9, REPORT_THREAD_TEXT)).toMatchObject({ searched: 1 });
    } finally {
      process.env = saved;
    }
  });
});
