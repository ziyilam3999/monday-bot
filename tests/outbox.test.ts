import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Outbox, OutboxPost } from "../src/slack/outbox";

const SAMPLE = fs.readFileSync(path.join(__dirname, "fixtures", "outbox-sample.json"));
const RED = JSON.parse(SAMPLE.toString("utf8"));
const CH = "C0FIXTURE";
const REFUSED = "outbox: a file broke the rules and was not posted, see the folder refused";
const UNSURE = "outbox: a message may not have arrived and is not posted again, see the folder unsure";
const no = (error?: string) => ({ code: "slack_webapi_platform_error", data: { error } });
const broken = (code: string) => ({ code: "slack_webapi_request_error", original: { code } });

let dir: string;
beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-"))));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const file = (name: string, data: string | Buffer, folder = "new") => fs.writeFileSync(path.join(dir, folder, name), data);
const put = (id: string, over: object = {}, folder = "new") => file(`${id}.json`, JSON.stringify({ ...RED, id, ...over }), folder);
const ls = (folder: string) => fs.readdirSync(path.join(dir, folder)).sort();

/** An outbox whose posts are kept in a list. `answer` stands in for Slack. */
async function setup(answer: (n: number) => unknown = (n) => ({ ts: `1700.${n}` }), channel = CH, at = dir) {
  const [posts, alerts] = [[], []] as [OutboxPost[], string[]];
  const post = async (msg: OutboxPost) => (expect(ls("sending")).not.toEqual([]), await answer(posts.push(msg))) as { ts?: string };
  const box = new Outbox({ dir: at, channel, post, alert: (t) => void alerts.push(t) });
  const ready = box.prepare();
  if (ready) await box.tick();
  return { box, posts, alerts, ready };
}

describe("outbox", () => {
  it("posts the sample file that the writing program shares, and leaves a slip", async () => {
    expect(createHash("sha256").update(SAMPLE).digest("hex")).toBe("e974429b271ecf8c33c1e9646fc99401dcd2797e73a6a7f7b8ae297440d45b55");
    const { box, posts, alerts } = await setup();
    file(`${RED.id}.json`, SAMPLE);
    file(".half", "{");
    await box.tick();
    expect(posts).toEqual([{ channel: CH, text: RED.text }]);
    expect([ls("new"), ls("sending"), ls("sent"), alerts]).toEqual([[".half"], [], [`${RED.id}.json`], []]);
    const [sent, slip] = ["", `${RED.id}.json`].map((name) => path.join(dir, "sent", name));
    expect(JSON.parse(fs.readFileSync(slip, "utf8"))).toEqual({ ...RED, channel: CH, ts: "1700.1", at: expect.stringMatching(/^\d{4}-.*Z$/) });
    expect([sent, slip].map((p) => fs.statSync(p).mode & 0o777)).toEqual([0o700, 0o600]);
  });

  it("puts a reply under its message, also after a new start, and lets it wait for that message", async () => {
    const first = await setup((n) => (n < 3 ? Promise.reject(no("not_in_channel")) : { ts: `1700.${n}` }));
    put("a-red");
    put("b-clear", { thread: "a-red", also_channel: true });
    await first.box.tick();
    await first.box.tick();
    expect(first.posts).toEqual(Array(2).fill({ channel: CH, text: RED.text }));
    expect(first.alerts).toEqual(["outbox: Slack did not take a message (not_in_channel), it is tried again"]);
    await Promise.all([first.box.tick(), first.box.tick()]);
    expect(first.posts[3]).toEqual({ channel: CH, text: RED.text, thread_ts: "1700.3", reply_broadcast: true });
    const again = await setup();
    const replies = { "c-quiet": "a-red", "d-alone": "gone", "under-b": "b-clear", "under-c": "c-quiet" };
    for (const [id, thread] of Object.entries(replies)) put(id, { thread });
    await again.box.tick();
    expect(again.posts).toEqual([{ ...first.posts[3], reply_broadcast: false }, { channel: CH, text: RED.text }]);
    expect(ls("refused")).toEqual(["under-b.json", "under-c.json"]);
    const moved = await setup(undefined, "G0OTHER");
    put("e", { thread: "a-red" });
    await moved.box.tick();
    expect(moved.posts).toEqual([{ channel: "G0OTHER", text: RED.text }]);
  });

  it("does not post a file again when the answer is lost, has no number, or a stop cut the post", async () => {
    // The last three: an answer cut short, one of a proxy, and one with no error word.
    const lost = [broken("ECONNRESET"), ...["fatal_error", "internal_error", '{"ok":true', "down {", undefined].map(no)];
    const { box, posts, alerts } = await setup((n) => (n > 6 ? {} : Promise.reject(lost[n - 1])));
    for (const id of "abcdefg") put(id);
    await Promise.all([box.tick(), box.tick()]);
    for (const id of ["cut", "done"]) put(id, {}, "sending");
    file(".cut.json", "{", "sent");
    put("done", { channel: CH, ts: "1699.1" }, "sent");
    for (const id of ["a", "done"]) put(id);
    const again = await setup();
    expect([posts.length, again.posts.length]).toEqual([7, 0]);
    expect([ls("sending"), ls("unsure").join()]).toEqual([[], "a.json,b.json,c.json,cut.json,d.json,e.json,f.json,g.json"]);
    expect([ls("refused"), alerts]).toEqual([["a.json", "done.json"], Array(7).fill(UNSURE)]);
    expect(again.alerts).toEqual([UNSURE, REFUSED, REFUSED]);
  });

  it("puts a file back when Slack does not take it, goes on only after a no, and tells each reason once until a post goes through", async () => {
    const errors = [1, 2].flatMap(() => [{ code: "slack_webapi_rate_limited_error" }, ...["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].map(broken), no("not_in_channel")]);
    const { box, posts, alerts } = await setup((n) => (n === 13 ? { ts: "1" } : Promise.reject(errors[(n - 1) % 5])));
    for (const id of ["a", "b"]) put(id);
    for (const _ of errors) await box.tick();
    expect([posts.length, alerts.length, ls("new"), ls("unsure")]).toEqual([12, 5, ["a.json", "b.json"], []]);
    await box.tick();
    expect([ls("new"), alerts[5]]).toEqual([["b.json"], alerts[3]]);
  });

  it("refuses a file that breaks a rule of the page, posts the next one, and tells of a file it cannot move", async () => {
    const { box, posts, alerts } = await setup();
    ["", " \n", "a<b", "a>b", "a&b", "@x", "a\u0000b", "a\tb", "a\r\nb", "a\u0085b", 5].forEach((text, i) => put(`t${i}`, { text }));
    const threads = [{ thread: "A" }, { thread: 1 }, { thread: "f2" }, { thread: undefined }, { also_channel: true }];
    [...threads, { also_channel: 1, thread: "a" }, { v: 2 }, { id: "other" }, { more: 1 }].forEach((over, i) => put(`f${i}`, over));
    ["", "null", "[]", "{", Buffer.from(JSON.stringify({ ...RED, id: "raw4", text: "\u00e9" }), "latin1")].forEach((data, i) => file(`raw${i}.json`, data));
    for (const id of ["-a", "Aa", "a.b", "a".repeat(81)]) put(id);
    file("a.txt", JSON.stringify({ ...RED, id: "a" }));
    fs.mkdirSync(path.join(dir, "new", "folder.json"));
    fs.symlinkSync(path.join(__dirname, "fixtures", "outbox-sample.json"), path.join(dir, "new", `${RED.id}.json`));
    const sized = (id: string, size: number) => file(`${id}.json`, JSON.stringify({ ...RED, id, text: "\u00e9" }).padEnd(size - 1));
    sized("size-4097", 4097);
    const bad = ls("new").length;
    sized("size-4096", 4096);
    put("z".repeat(80), { text: " last\nline\n" });
    await box.tick();
    expect(posts.map((p) => p.text)).toEqual(["\u00e9", " last\nline\n"]);
    put("held", {}, "sending");
    for (const id of ["size-4096", "f0", "held"]) put(id);
    put("waits", { thread: "held" });
    await box.tick();
    expect([posts.length, ls("new"), ls("refused").length, alerts]).toEqual([2, ["waits.json"], bad + 2, Array(bad + 3).fill(REFUSED)]);
    fs.mkdirSync(path.join(dir, "refused", "k.json"));
    file("k.json", ""); // cannot be moved to refused
    put("null");
    await box.tick();
    fs.rmSync(path.join(dir, "new"), { recursive: true });
    await box.tick();
    const moved = ["EISDIR", "ENOENT"].map((code) => `outbox: a file cannot be moved or read (${code})`);
    expect([posts.length, alerts.slice(bad + 3)]).toEqual([3, moved]);
  });

  it("is off, with an alert, for a missing folder, a link, one that others can open and a damaged slip", async () => {
    for (const mode of [0o710, 0o701]) {
      fs.chmodSync(dir, mode);
      expect(await setup()).toMatchObject({ ready: false, alerts: ["outbox: off, it is not a folder with mode 700"] });
    }
    expect(fs.readdirSync(dir)).toEqual([]);
    fs.chmodSync(dir, 0o700);
    fs.mkdirSync(path.join(dir, "sent"));
    file("a-note.txt", '{"channel":"C1","ts":"1"}', "sent");
    expect(await setup()).toMatchObject({ ready: false, alerts: ["outbox: off, a slip is damaged"] });
    fs.rmSync(path.join(dir, "sent", "a-note.txt"));
    for (const slip of ["", "{}", '{"channel":"C1"}', '{"ts":"1"}', "null"]) {
      file("a.json", slip, "sent");
      expect(await setup()).toMatchObject({ ready: false, alerts: ["outbox: off, a slip is damaged"] });
    }
    fs.symlinkSync(dir, path.join(dir, "link"));
    for (const [at, why] of [["link", "it is not a folder with mode 700"], ["none", "ENOENT"]]) {
      expect(await setup(undefined, CH, path.join(dir, at))).toMatchObject({ ready: false, alerts: [`outbox: off, ${why}`] });
    }
  });
});
