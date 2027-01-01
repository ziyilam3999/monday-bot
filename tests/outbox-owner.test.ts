import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildAlert } from "../src/knowledge/alert";
import { buildOutbox } from "../src/slack/outbox";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "outbox-owner-"));
  fs.mkdirSync(path.join(dir, "new"));
  jest.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (id: string, over: object = {}) =>
  fs.writeFileSync(path.join(dir, "new", `${id}.json`), JSON.stringify({ v: 1, id, text: `text of ${id}`, thread: null, also_channel: false, to: "owner", ...over }));
const ls = (folder: string) => fs.readdirSync(path.join(dir, folder)).sort();
const ok = async () => undefined;
const fail = () => Promise.reject(new Error("x"));
const UNSURE = "outbox: a message may not have arrived and is not posted again, see the folder unsure";
const REFUSED = "outbox: a file broke the rules and was not posted, see the folder refused";

/** The outbox with the real alert; `telegram` and `slack` stand in for its two ways, left out: not set up. */
function setup(telegram?: () => Promise<unknown>, slack?: () => Promise<unknown>) {
  const [posts, copies, told] = [[], [], []] as [string[], string[], string[]];
  const alert = buildAlert({
    env: {
      ...(telegram && { TELEGRAM_BOT_TOKEN: "fixture-placeholder", TELEGRAM_ALLOWED_CHAT_IDS: "-100,4242" }),
      ...(slack && { ALERT_SLACK_USER_ID: "U0FIXTURE" }),
    },
    slackSend: (user, text) => (told.push(`${user} ${text}`), slack!()),
    telegram: () => ({ getUpdates: async () => [], sendMessage: (chat, text) => (told.push(`${chat} ${text}`), telegram!()) }),
    log: () => undefined,
  });
  const box = buildOutbox({
    env: { OUTBOX_DIR: dir, OUTBOX_CHANNEL: "C0FIXTURE" },
    post: async (m) => (posts.push(`${m.thread_ts ?? ""} ${m.text}`), { ts: "1700.1" }),
    copy: async (text) => (copies.push(text), { chat: -100 }),
    alert,
  })!;
  fs.chmodSync(dir, 0o700);
  return { box, posts, copies, told, ready: box.prepare() };
}

describe("outbox, a message for the operator alone", () => {
  it("goes the ways of the alert, not to the channel and not to the copy chat, and leaves a slip", async () => {
    const h = setup(ok, ok);
    put("a-grey");
    put("b-red", { to: "team" });
    await h.box.tick();
    expect(h.told).toEqual(["4242 text of a-grey", "U0FIXTURE text of a-grey"]);
    expect([h.posts, h.copies, ls("copied")]).toEqual([[" text of b-red"], ["text of b-red"], ["b-red.json"]]);
    const slip = JSON.parse(fs.readFileSync(path.join(dir, "sent", "a-grey.json"), "utf8"));
    expect(slip).toMatchObject({ id: "a-grey", to: "owner", channel: "owner", ts: "" });
    const again = setup(ok);
    put("a-grey"); // a used id
    put("c-reply", { to: "team", thread: "a-grey" });
    await again.box.tick();
    expect([again.ready, again.posts, again.told]).toEqual([true, [" text of c-reply"], [`4242 ${REFUSED}`]]);
  });

  it("refuses a file with no such field or another word in it, and a reply for the operator: no channel, no copy", async () => {
    const h = setup(ok);
    [undefined, "", "Team", "team ", " team", "channel", null, 1, true, {}, ["team"], ["team", "owner"]].forEach((to, i) => put(`t${i}`, { to }));
    put("u", { thread: "b-red" });
    await h.box.tick();
    const refused = 13;
    expect([h.posts, h.copies, ls("new"), ls("refused").length]).toEqual([[], [], [], refused]);
    expect(h.told).toEqual(Array(refused).fill(`4242 ${REFUSED}`));
  });

  it("refuses a file that holds a field twice, and takes a text that looks like fields", async () => {
    const h = setup(ok);
    const raw = (id: string, tail: string) => fs.writeFileSync(path.join(dir, "new", `${id}.json`), `{"v":1,"id":"${id}","thread":null,"also_channel":false,${tail}}`);
    raw("a", '"text":"x","to":"owner","to":"team"');
    raw("b", '"text":"x","to":"team","to" : "owner"');
    raw("c", '"text":"x","to":"owner","t\\u006f":"team"');
    raw("d", '"text":":x \\"to\\":\\"team\\", \\\\","to":"owner"');
    raw("e", '"text":"x\\"","to":"owner"');
    await h.box.tick();
    expect([h.posts, h.copies, ls("refused")]).toEqual([[], [], ["a.json", "b.json", "c.json"]]);
    expect(h.told).toEqual([...Array(3).fill(`4242 ${REFUSED}`), '4242 :x "to":"team", \\', '4242 x"']);
  });

  it("is sent when one way works, else goes to unsure, and the look goes on", async () => {
    const cases: Array<[Parameters<typeof setup>, string]> = [[[fail, ok], "sent"], [[ok, fail], "sent"], [[fail, fail], "unsure"], [[], "unsure"]];
    for (const [i, [ways, folder]] of cases.entries()) {
      const h = setup(...ways);
      put(`g${i}`);
      put(`h${i}`, { to: "team" });
      await h.box.tick();
      expect([h.posts, h.copies]).toEqual([[` text of h${i}`], [`text of h${i}`]]);
      expect([ls(folder).includes(`g${i}.json`), ls("new"), ls("sending")]).toEqual([true, [], []]);
      expect(h.told.filter((t) => t.endsWith(UNSURE))).toHaveLength(folder === "unsure" ? ways.length : 0);
    }
  });

  it("a stop in the middle: unsure at the next start, not the channel", async () => {
    setup(ok);
    put("a-grey");
    fs.renameSync(path.join(dir, "new", "a-grey.json"), path.join(dir, "sending", "a-grey.json"));
    const h = setup(ok);
    await h.box.tick();
    expect([h.posts, h.copies, h.told, ls("unsure")]).toEqual([[], [], [`4242 ${UNSURE}`], ["a-grey.json"]]);
    fs.renameSync(path.join(dir, "unsure", "a-grey.json"), path.join(dir, "new", "a-grey.json")); // put back by hand
    await h.box.tick();
    expect([h.posts, h.copies, h.told.slice(1)]).toEqual([[], [], ["4242 text of a-grey"]]);
  });

  it("goes to unsure when neither way answers in 30 seconds, and when the slip cannot be written", async () => {
    jest.useFakeTimers();
    try {
      const hang = () => new Promise(() => undefined);
      const h = setup(hang, hang);
      put("a-grey");
      const look = h.box.tick();
      await jest.advanceTimersByTimeAsync(29_999);
      expect([ls("sending"), ls("unsure")]).toEqual([["a-grey.json"], []]);
      await jest.advanceTimersByTimeAsync(1);
      await look;
      expect([ls("sending"), ls("unsure"), h.posts]).toEqual([[], ["a-grey.json"], []]);
    } finally {
      jest.useRealTimers();
    }
    const h = setup(ok);
    fs.rmdirSync(path.join(dir, "sent"));
    put("b-grey");
    await h.box.tick();
    expect([ls("sending"), ls("unsure"), h.told]).toEqual([[], ["a-grey.json", "b-grey.json"], ["4242 text of b-grey", `4242 ${UNSURE}`]]);
  });

  it("goes to unsure when the alert throws", async () => {
    fs.chmodSync(dir, 0o700);
    const alert = () => {
      throw new Error("no way out");
    };
    const box = buildOutbox({ env: { OUTBOX_DIR: dir, OUTBOX_CHANNEL: "C0FIXTURE" }, post: fail, alert })!;
    box.prepare();
    put("a-grey");
    await box.tick();
    expect(ls("unsure")).toEqual(["a-grey.json"]);
  });
});
