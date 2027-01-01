import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { defaultPagesDir } from "../src/confluence/pageCopy";
import { KnowledgeService } from "../src/knowledge/service";
import { startKnowledgeSources } from "../src/knowledge/startup";

const AT = Date.UTC(2030, 0, 2, 3, 4);
const DAY = 86_400_000;
const FROM = "I use saved Confluence pages from 2030-01-02 03:04 UTC.";
const GONE = new Error("410 Gone");

type Load = string[] | Error;
type State = Record<string, Load | Promise<Load>>;

let home: string;
let dir: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "page-copy-"));
  dir = path.join(home, "pages");
  // No test may reach the real home folder.
  jest.spyOn(os, "homedir").mockReturnValue(home);
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });

const file = (space = "DEMO") => path.join(dir, `${space}.json`);
const page = (id: string) => ({ id, title: `Title "ë" \\ ${id}`, body: `secret words\nsecret words\nof ${id}` });
const savedIds = (space?: string) => JSON.parse(fs.readFileSync(file(space), "utf8")).pages.map((p: { id: string }) => p.id);
/** An address that ends with /more gets the second reply. */
const reply = (first: unknown, second?: unknown) =>
  jest.spyOn(globalThis, "fetch").mockImplementation((async (url: string) => ({ ok: true, json: async () => (url.endsWith("/more") ? second : first) })) as unknown as typeof fetch);

/** One start of the bot; each load of a space takes its current state: page ids, or an error. */
async function start(state: State, env: Record<string, string> = {}, { inject = true, wait = true, from = AT, cut = false } = {}) {
  const logs: string[] = [], alerts: string[] = [], ticks: Array<() => void> = [];
  let at = from;
  const cutShort = { on: cut };
  const knowledge = new KnowledgeService({
    generator: async (_q, chunks) => ({ answer: [...new Set(chunks.map((c) => c.source))].sort().join(), citations: [] }),
  });
  const sources = startKnowledgeSources({
    knowledge,
    env: {
      CONFLUENCE_URL: "https://fixture.example.invalid/wiki",
      CONFLUENCE_EMAIL: "fixture-user",
      CONFLUENCE_API_TOKEN: "fixture-placeholder",
      CONFLUENCE_SPACES: "DEMO",
      MONDAY_PAGES_DIR: dir,
      ...env,
    },
    confluenceFetcher: inject ? {
      async fetchPages(space, onCutShort) {
        at += 1000;
        const load = await state[space];
        if (cutShort.on) onCutShort?.();
        if (load instanceof Error) throw load;
        return load.map(page);
      },
    } : undefined,
    scheduler: (cb) => (ticks.push(cb), { clear: () => undefined }),
    logger: { info: (msg) => logs.push(msg), error: () => undefined },
    alert: (text) => alerts.push(text),
    now: () => at,
  });
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };
  const tick = async (load: Load | Promise<Load>) => { state.DEMO = load; ticks[0](); await settle(); };
  if (wait) await sources.ready;
  return { later: (ms: number) => (at += ms), cutShort, knowledge, logs, alerts, sources, settle, tick, answer: async () => (await knowledge.query("words")).answer };
}

describe("saved Confluence pages", () => {
  it("saves by a rename, folder 700 and file 600, over a left-over temp file", async () => {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(`${file()}.tmp`, "half", { mode: 0o644 });
    await start({ DEMO: ["1"] });
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    const before = fs.readFileSync(file(), "utf8");
    // A folder in the way of the temp file: its removal fails, the old copy stays whole.
    fs.mkdirSync(`${file()}.tmp`);
    const h = await start({ DEMO: ["1", "2"] });
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
    expect(h.logs.filter((l) => l.includes("saved"))).toEqual(["confluence:DEMO pages not saved (ERR_FS_EISDIR)"]);
    expect(h.alerts).toEqual([]);
    expect(await h.answer()).toBe("confluence:1,confluence:2");
    fs.renameSync(dir, `${dir}-old`);
    await start({ DEMO: ["1"] });
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(dir)).toEqual(["DEMO.json"]);
    // A folder in the way of the file: the rename fails.
    fs.unlinkSync(file());
    fs.mkdirSync(file());
    expect((await start({ DEMO: ["1"] })).logs).toContain("confluence:DEMO pages not saved (EISDIR)");
  });

  it.each<[string, Load]>([["a failed load", new Error("410 Gone")], ["a load of 0 pages", []]])("%s leaves the copy; the next good load replaces it, also with one page that fails to index", async (_n, load) => {
    const h = await start({ DEMO: ["1", "2"] });
    expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toEqual({ version: 1, site: "https://fixture.example.invalid", spaceKey: "DEMO", readAt: AT, pages: [page("1"), page("2")] });
    await h.tick(load);
    expect(savedIds()).toEqual(["1", "2"]);
    // Page 1 is gone in Confluence.
    await h.tick(["2", "3"]);
    expect(savedIds()).toEqual(["2", "3"]);
    await h.tick(["4", "5", ""]);
    expect(h.logs).toContain("ConfluenceSync: spaceKey=DEMO indexed=2 failed=1");
    expect(savedIds()).toEqual(["4", "5", ""]);
    expect(h.logs.join()).not.toMatch(/Title|secret|fixture\.example/);
  });

  it("a page list that is cut short leaves the copy", async () => {
    await start({ DEMO: ["7", "8"] });
    const _links = { next: "/wiki/api/v2/more" };
    const lists: Array<[unknown, string[]]> = [
      [{ results: [], _links }, ["7", "8"]],
      [{}, ["7", "8"]],
      // A list without an end stops at the page cap.
      [{ results: [{ id: "9" }], _links }, ["7", "8"]],
      [{ results: [] }, ["7"]],
    ];
    for (const [second, ids] of lists) {
      reply({ results: [{ id: "7", key: "DEMO" }], _links }, second);
      const h = await start({}, {}, { inject: false });
      expect(savedIds()).toEqual(ids);
      expect(h.logs.filter((l) => l.includes("cut short"))).toEqual(ids.length > 1 ? ["confluence:DEMO page list cut short, pages not saved"] : []);
    }
  });

  it("keeps a file per configured space, none for another one typed by hand", async () => {
    const h = await start({ DEMO: ["1"], "~x/y": ["2"], TYPO: ["3"] }, { CONFLUENCE_SPACES: "DEMO,~x/y", MONDAY_PAGES_DIR: ` ${dir} ` });
    expect(await h.sources.syncConfluence("TYPO")).toContain("TYPO (1 pages)");
    expect(fs.readdirSync(dir).sort()).toEqual(["DEMO.json", "~x%2Fy.json"]);
  });

  it("a slow older load does not replace the copy of a newer one", async () => {
    let end: (load: Load) => void = () => undefined;
    const h = await start({ DEMO: ["1"] });
    await h.tick(new Promise<Load>((resolve) => (end = resolve)));
    await h.tick(["2"]);
    end(["1"]);
    await h.settle();
    expect(savedIds()).toEqual(["2"]);
  });

  it("refuses a folder in a git repo, also behind a link and '..', a relative one and one open to others", async () => {
    const refused = async (folder: string, why: string) => {
      const h = await start({ DEMO: ["1"] }, { MONDAY_PAGES_DIR: folder });
      expect(h.logs.filter((l) => l.includes("not kept on disk"))).toEqual([`Confluence pages are not kept on disk: ${why}`]);
      expect(await h.answer()).toBe("confluence:1");
    };
    const inRepo = "the folder is inside a git repo";
    const repo = path.join(home, "repo");
    for (const d of [path.join(repo, "sub"), path.join(home, "b", "sub")]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(repo, ".git"), "gitdir: elsewhere");
    fs.symlinkSync(path.join(repo, "sub"), path.join(home, "link"));
    fs.symlinkSync(path.join(home, "b", "sub"), path.join(repo, "link"));
    for (const tail of ["link/../pages", "link/.."]) await refused(`${repo}/${tail}`, inRepo);
    expect(fs.readdirSync(repo).sort()).toEqual([".git", "link", "sub"]);
    await refused(path.join(home, "link", "new", "pages"), inRepo);
    expect(fs.readdirSync(path.join(repo, "sub"))).toEqual([]);
    await refused("~/pages", "the path is not absolute");
    fs.writeFileSync(path.join(home, "file"), "");
    await refused(path.join(home, "file"), "EEXIST");
    const open = path.join(home, "open");
    fs.mkdirSync(open);
    for (const mode of [0o710, 0o701]) {
      fs.chmodSync(open, mode);
      await refused(open, "the folder is open to other users, it needs mode 700");
    }
    expect(fs.readdirSync(open)).toEqual([]);
  });

  it("uses a folder under the home folder by default, not for an injected fetcher", async () => {
    reply({ results: [{ id: "7", key: "DEMO" }] });
    const own = defaultPagesDir();
    // Stops here when the fake home is not in use, before anything is written.
    expect(own).toBe(path.join(home, "Library", "Application Support", "monday-bot", "pages"));
    await start({ DEMO: ["1"] }, { MONDAY_PAGES_DIR: " " });
    expect(fs.readdirSync(home)).toEqual([]);
    dir = own;
    await start({}, { MONDAY_PAGES_DIR: "" }, { inject: false });
    expect(savedIds()).toEqual(["7"]);
  });

  it.each([["a failed load", GONE], ["0 pages", []]])("a start with %s answers from the copy and says its time", async (_n, load) => {
    await start({ DEMO: ["1", "2"] });
    const h = await start({ DEMO: load }, {}, { from: AT + DAY });
    const answer = await h.answer();
    expect(answer).toContain("Note: I cannot fully read Confluence (since 2030-01-03 03:04 UTC)");
    expect(answer).toContain(` ${FROM}\n\nconfluence:1,confluence:2`);
    await h.tick(load);
    expect(h.alerts).toHaveLength(1);
    expect(savedIds()).toEqual(["1", "2"]);
    expect(h.logs.join()).not.toMatch(/Title|secret|fixture\.example/);
    await h.tick(["2", "3"]);
    expect(await h.answer()).toBe("confluence:2,confluence:3");
    expect(h.knowledge.getChunkCountForSource("confluence:2")).toBe(1);
    expect(savedIds()).toEqual(["2", "3"]);
    expect(h.alerts[1]).toBe("Confluence is loaded again, 2 pages.");
  });

  it("names the oldest copy of two spaces", async () => {
    const env = { CONFLUENCE_SPACES: "DEMO,~x/y" };
    await start({ DEMO: ["1"] });
    await start({ DEMO: GONE, "~x/y": ["2"] }, env, { from: AT + DAY });
    const h = await start({ DEMO: GONE, "~x/y": GONE }, env, { from: AT + 2 * DAY });
    expect(await h.answer()).toContain(`${FROM}\n\nconfluence:1,confluence:2`);
  });

  it("pages that Confluence gave are not mixed with saved ones", async () => {
    await start({ DEMO: ["1", "2"] });
    let end: (load: Load) => void = () => undefined;
    // A load by hand gives a part of the list before the first load fails.
    const state: State = { DEMO: new Promise<Load>((resolve) => (end = resolve)) };
    const h = await start(state, {}, { wait: false });
    state.DEMO = ["2"];
    h.cutShort.on = true;
    // The first load fails right after page 2 went in: no saved page and no note of a copy may come in then.
    const put = h.knowledge.indexConfluencePage.bind(h.knowledge), seen: string[] = [];
    h.knowledge.indexConfluencePage = async (p) => { await put(p); end(GONE); await h.settle(); seen.push(await h.answer()); };
    await h.sources.syncConfluence();
    await h.sources.ready;
    expect(seen[0]).toBe("Note: I cannot fully read Confluence (since 2030-01-02 03:04 UTC), so this answer may be incomplete.\n\nconfluence:2");
    expect([await h.answer(), h.logs.filter((l) => l.includes(" uses "))]).toEqual([`Note: I cannot fully read Confluence (since 2030-01-02 03:04 UTC), so this answer may be incomplete. ${FROM}\n\nconfluence:1,confluence:2`, []]);
    // A load by hand is good while the saved pages go in.
    await start({ DEMO: ["1", "2"] });
    const late: State = { DEMO: GONE };
    const both = await start(late, {}, { wait: false });
    const index = both.knowledge.indexConfluencePage.bind(both.knowledge);
    const steps: string[] = [];
    let hand: Promise<string> | undefined;
    both.knowledge.indexConfluencePage = async (page) => {
      late.DEMO = ["2", "3"];
      hand ??= both.sources.syncConfluence();
      steps.push(`in ${page.id}`);
      await index(page);
      steps.push(`out ${page.id}`);
    };
    await both.sources.ready.then(() => hand);
    expect(steps.join()).toBe("in 1,out 1,in 2,out 2,in 2,out 2,in 3,out 3,in 1,out 1");
    expect(await both.answer()).toBe("confluence:2,confluence:3");
  });

  it.each([
    ["good", false, "confluence:2"],
    ["cut-short", true, `Note: I cannot fully read Confluence (since 2030-01-02 03:04 UTC), so this answer may be incomplete. ${FROM}\n\nconfluence:1,confluence:2`],
  ])("the put-back stays out when the first load fails after a %s load by hand has ended", async (_n, cut, answer) => {
    await start({ DEMO: ["1", "2"] });
    // A folder in the way of the temp file: the old copy stays on disk after a good load too.
    fs.mkdirSync(`${file()}.tmp`);
    let end: (load: Load) => void = () => undefined;
    const state: State = { DEMO: new Promise<Load>((resolve) => (end = resolve)) };
    const h = await start(state, {}, { wait: false, cut });
    state.DEMO = ["2"];
    await h.sources.syncConfluence();
    end(GONE);
    await h.sources.ready;
    expect([await h.answer(), h.logs.filter((l) => l.includes(" uses "))]).toEqual([answer, []]);
  });

  it("a page that moved to another space stays as Confluence gave it", async () => {
    const env = { CONFLUENCE_SPACES: "DEMO,OTHER" };
    await start({ DEMO: ["1", "2"], OTHER: ["3"] }, env);
    const h = await start({ DEMO: GONE, OTHER: ["1", "3"] }, env);
    expect(h.logs).toContain("confluence:DEMO uses 1 saved pages from 2030-01-02 03:04 UTC");
    expect(await h.answer()).toContain("confluence:1,confluence:2,confluence:3");
    await h.tick(["4", "6"]);
    expect(await h.answer()).toBe("confluence:1,confluence:3,confluence:4,confluence:6");
    expect(await (await start({ DEMO: GONE, OTHER: ["4", "6"] }, env)).answer()).not.toContain("saved");
    const state: State = { DEMO: GONE, OTHER: ["4"] };
    const next = await start(state, env);
    state.OTHER = ["3"];
    await next.sources.syncConfluence("OTHER");
    await next.tick(["5"]);
    expect(await next.answer()).toBe("confluence:3,confluence:5");
  });

  it("a first load that hangs holds the copy back for 60 seconds", async () => {
    await start({ DEMO: ["1", "2"] });
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    try {
      let end: (load: Load) => void = () => undefined;
      const h = await start({ DEMO: new Promise<Load>((resolve) => (end = resolve)) }, {}, { wait: false });
      jest.advanceTimersByTime(59_999);
      await h.settle();
      expect(await h.answer()).not.toContain("confluence:1");
      jest.advanceTimersByTime(1);
      await h.settle();
      expect(await h.answer()).toBe(`${FROM}\n\nconfluence:1,confluence:2`);
      end(GONE);
      await h.sources.ready;
      expect(h.alerts).toHaveLength(1);
      expect(h.logs.filter((l) => l.includes("uses 2 saved pages"))).toHaveLength(1);
      // No timer is left after a stop.
      (await start({ DEMO: new Promise<Load>(() => undefined) }, {}, { wait: false })).sources.stop();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("a cut-short list leaves the saved pages in use", async () => {
    await start({ DEMO: ["1", "2"] });
    const h = await start({ DEMO: GONE }, {}, { from: AT - 1000 });
    h.cutShort.on = true;
    await h.tick(["2"]);
    expect(await h.answer()).toBe(`Note: I cannot fully read Confluence (since 2030-01-02 03:04 UTC), so this answer may be incomplete. ${FROM}\n\nconfluence:1,confluence:2`);
    expect(savedIds()).toEqual(["1", "2"]);
  });

  it("a cut-short list leaves the saved pages in use when their file is gone", async () => {
    await start({ DEMO: ["1", "2"] });
    const h = await start({ DEMO: GONE });
    fs.unlinkSync(file());
    h.cutShort.on = true;
    await h.tick(["2"]);
    expect(await h.answer()).toBe(`Note: I cannot fully read Confluence (since 2030-01-02 03:04 UTC), so this answer may be incomplete. ${FROM}\n\nconfluence:1,confluence:2`);
  });

  const ids = (n: number) => [...Array(n).keys()].map(String);

  it("a start with a cut-short list keeps all pages, warns with both counts and clears once", async () => {
    await start({ DEMO: ["1", "2", "3", ""] });
    const h = await start({ DEMO: ["3"] }, {}, { cut: true });
    await h.tick(["3"]);
    expect([h.alerts, h.knowledge.getStatus().documentCount]).toEqual([["Confluence load fault since 2030-01-02 03:04 UTC (1 loaded, 4 saved)."], 3]);
    h.cutShort.on = false;
    await h.tick(["2", "3"]);
    await h.tick(["2", "3"]);
    expect([h.alerts.slice(1), await h.answer()]).toEqual([["Confluence is loaded again, 2 pages."], "confluence:2,confluence:3"]);
    h.cutShort.on = true;
    await h.tick(["9"]);
    expect(h.alerts[2]).toContain("(1 loaded, 2 saved).");
    expect(await h.answer()).toContain("confluence:2,confluence:3,confluence:9");
    expect(h.logs.filter((l) => l.includes("fill"))).toEqual([2, 0, 0].map((n) => `confluence:DEMO fills in ${n} saved pages from 2030-01-02 03:04 UTC`));
    // A page that the cut load gives as empty does not get its saved text back.
    await start({ DEMO: ["7"] });
    reply({ results: [{ id: "7", key: "DEMO" }], _links: { next: "/wiki/api/v2/more" } }, {});
    const empty = await start({}, {}, { inject: false, from: AT + DAY });
    expect(empty.knowledge.getStatus().documentCount).toBe(0);
  });

  it("a load by hand waits while saved pages fill in", async () => {
    await start({ DEMO: ["1", "2", "3"] });
    const h = await start({ DEMO: ["3"] }, {}, { wait: false, cut: true });
    const one = h.knowledge.indexConfluencePage.bind(h.knowledge), put: string[] = [];
    let hand: Promise<string> | undefined;
    h.knowledge.indexConfluencePage = async (p) => { if (p.id === "1") hand = h.sources.syncConfluence(); put.push(p.id); await one(p); };
    await h.sources.ready.then(() => hand);
    expect(put.join()).toBe("3,1,2,3");
  });

  it("a first start with a cut-short list warns with 0 saved, and keeps no copy", async () => {
    const h = await start({ DEMO: ["1"] }, {}, { cut: true });
    expect(h.alerts).toEqual(["Confluence load fault since 2030-01-02 03:04 UTC (1 loaded, 0 saved)."]);
    expect(fs.existsSync(file())).toBe(false);
  });

  it("holds the copy against a list of under half its size for 24 hours, across restarts", async () => {
    await start({ DEMO: ids(5) });
    expect((await start({ DEMO: ids(3) })).alerts).toEqual([]);
    // Exactly half is a good load.
    await start({ DEMO: ids(6) });
    expect((await start({ DEMO: ids(3) })).alerts).toEqual([]);
    await start({ DEMO: ids(5) });
    const h = await start({ DEMO: ids(2) });
    expect(h.alerts).toEqual(["Confluence load fault since 2030-01-02 03:04 UTC (2 loaded, 5 saved; the saved pages it lacks are kept for 24 hours from the first such load)."]);
    expect([h.knowledge.getStatus().documentCount, savedIds().length]).toEqual([5, 5]);
    expect(await h.sources.syncConfluence()).toContain("DEMO (2 loaded, 5 saved;");
    // 1 ms short of 24 hours after the first small load, then 24 hours.
    const near = await start({ DEMO: ids(1) }, {}, { from: AT + DAY - 1 });
    expect([near.alerts.length, savedIds().length, near.logs.includes("confluence:DEMO page list much shorter than the saved copy, copy kept")]).toEqual([1, 5, true]);
    await h.tick(ids(2));
    const late = await start({ DEMO: ids(2) }, {}, { from: AT + DAY });
    expect([late.alerts, savedIds(), late.knowledge.getStatus().documentCount]).toEqual([["Confluence is loaded again, 2 pages."], ids(2), 2]);
  });

  it.each(["x", null, 0, AT + 2 * DAY, String(AT), [AT]])("a start time of %p in the copy starts the 24 hours anew", async (shortSince) => {
    await start({ DEMO: ids(5) });
    fs.writeFileSync(file(), JSON.stringify({ ...JSON.parse(fs.readFileSync(file(), "utf8")), shortSince }));
    await start({ DEMO: ids(2) }, {}, { from: AT + DAY });
    expect(savedIds()).toHaveLength(5);
    await start({ DEMO: ids(2) }, {}, { from: AT + 2 * DAY });
    expect(savedIds()).toEqual(ids(2));
  });

  it("a running bot clears the warning when it takes the small list; a load of full size resets the 24 hours", async () => {
    await start({ DEMO: ids(5) });
    const h = await start({ DEMO: ids(1) });
    await h.tick(ids(5));
    await h.tick(ids(1));
    expect(h.alerts).toHaveLength(3);
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).shortSince).toBeGreaterThan(AT);
    h.later(DAY);
    await h.tick([]);
    expect(savedIds()).toHaveLength(5);
    await h.tick(ids(1));
    expect([h.alerts.slice(3), await h.answer()]).toEqual([["Confluence is loaded again, 1 pages."], "confluence:0"]);
  });

  it("a page gone from a good load leaves a running bot; a cut or held list takes none out", async () => {
    const h = await start({ DEMO: ids(5) });
    const docs = () => h.knowledge.getStatus().documentCount;
    await h.tick(ids(4));
    expect(await h.answer()).toBe("confluence:0,confluence:1,confluence:2,confluence:3");
    h.cutShort.on = true;
    await h.tick(["0", "7"]);
    expect(docs()).toBe(5);
    h.cutShort.on = false;
    await h.tick(ids(1));
    await h.tick([]);
    expect(docs()).toBe(5);
    // Page 7 came with the cut load only.
    await h.tick(ids(3));
    expect(await h.answer()).toBe("confluence:0,confluence:1,confluence:2");
    await h.tick(ids(1));
    h.later(DAY);
    await h.tick(ids(1));
    expect(docs()).toBe(1);
  });

  it("a saved copy that agrees with the load lets many pages of cut loads go", async () => {
    const h = await start({ DEMO: ids(2) });
    h.cutShort.on = true;
    await h.tick(ids(6));
    h.cutShort.on = false;
    await h.tick(ids(2));
    expect(h.knowledge.getStatus().documentCount).toBe(2);
  });

  it("with no saved copy to judge by or in use, a list of under half takes none out; one of half does", async () => {
    const h = await start({ DEMO: ids(6) });
    // One page named three times counts as one.
    for (const [given, docs] of [[ids(2), 6], [["0", "0", "0"], 6], [ids(3), 3], [ids(2), 2]] as Array<[string[], number]>) {
      fs.unlinkSync(file());
      await h.tick(given);
      expect(h.knowledge.getStatus().documentCount).toBe(docs);
    }
  });

  it("a page gone from a good load leaves also when the new copy cannot be written", async () => {
    const h = await start({ DEMO: ids(4) });
    fs.mkdirSync(`${file()}.tmp`);
    await h.tick(ids(3));
    expect([await h.answer(), savedIds()]).toEqual(["confluence:0,confluence:1,confluence:2", ids(4)]);
  });

  it("a page gone from a good load of the second of two spaces leaves too", async () => {
    const state: State = { DEMO: ["1"], OTHER: ["2", "3"] };
    const h = await start(state, { CONFLUENCE_SPACES: "DEMO,OTHER" });
    state.OTHER = ["2"];
    await h.sources.syncConfluence("OTHER");
    expect(await h.answer()).toBe("confluence:1,confluence:2");
  });

  it("a page that a slow older load brought back leaves at the next good load", async () => {
    let end: (load: Load) => void = () => undefined;
    const h = await start({ DEMO: ["1", "2", "3"] });
    await h.tick(new Promise<Load>((resolve) => (end = resolve)));
    await h.tick(["1", "2"]);
    end(["1", "2", "3"]);
    await h.settle();
    expect(h.knowledge.getStatus().documentCount).toBe(3);
    await h.tick(["1", "2"]);
    expect(await h.answer()).toBe("confluence:1,confluence:2");
  });

  it.each<[string, boolean, string[], string[], string, string]>([
    ["a whole one, which is given", false, ["1", "2", "4", "5", "6"], ["1", "3"], "1,2,4,5,6", "1,2,4,5,6"],
    ["a cut-short one, both are given until the next good load", true, ["1", "9"], ["1", "3", "4"], "1,3,4,9", "1,3,4"],
  ])("two loads at once, the newer one is read first: %s", async (_n, cut, newer, older, given, next) => {
    const ends: Array<(load: Load) => void> = [];
    const h = await start({ DEMO: ["1", "3", "4"] });
    for (let i = 0; i < 2; i++) await h.tick(new Promise<Load>((resolve) => ends.push(resolve)));
    h.cutShort.on = cut;
    ends[1](newer);
    if (cut) await h.settle();
    h.cutShort.on = false;
    ends[0](older);
    await h.settle();
    const sources = async () => (await h.answer()).replace(/^Note.*\n\n|confluence:/g, "");
    expect(await sources()).toBe(given);
    await h.tick(cut ? older : newer);
    expect(await sources()).toBe(next);
  });

  it("saved pages that fill in while a newer good load ends leave at the next good load", async () => {
    await start({ DEMO: ids(4) });
    const ends: Array<(load: Load) => void> = [], slow = () => new Promise<Load>((resolve) => ends.push(resolve));
    const state: State = { DEMO: slow() };
    const h = await start(state, {}, { wait: false });
    state.DEMO = slow();
    const hand = h.sources.syncConfluence(), put = h.knowledge.indexConfluencePage.bind(h.knowledge);
    let filled: () => void = () => undefined, read: () => void = () => undefined;
    const fill = new Promise<void>((resolve) => (filled = resolve)), newer = new Promise<void>((resolve) => (read = resolve));
    // Page 3 is the last one of the newer load, page 0 comes from the saved copy.
    h.knowledge.indexConfluencePage = async (p) => { if (p.id === "3") await newer; if (p.id === "0" && p.body) await fill; await put(p); };
    ends[1](["2", "3"]);
    await h.settle();
    h.cutShort.on = true;
    ends[0](["2"]);
    await h.settle();
    h.cutShort.on = false;
    read();
    await hand;
    filled();
    await h.sources.ready;
    await h.tick(["2", "3"]);
    expect(await h.answer()).toBe("confluence:2,confluence:3");
  });

  it("the last list is kept per space: one that is read late still holds its page", async () => {
    let end: (load: Load) => void = () => undefined;
    const state: State = { DEMO: new Promise<Load>((resolve) => (end = resolve)), OTHER: ["1", "2"] };
    const h = await start(state, { CONFLUENCE_SPACES: "DEMO,OTHER" }, { wait: false });
    await h.settle();
    end(["1"]);
    await h.sources.ready;
    state.OTHER = ["2"];
    await h.sources.syncConfluence("OTHER");
    expect(await h.answer()).toBe("confluence:1,confluence:2");
  });

  const good = { version: 1, site: "https://fixture.example.invalid", spaceKey: "DEMO", readAt: AT, pages: [page("1")] };
  const text = JSON.stringify(good);
  const NOW = AT + 1000; // the clock after a first load
  it.each<[string, string, string]>([
    ["cut off", text.slice(0, -9), "not JSON"],
    ["empty", "", "not JSON"],
    ["plain text", "secret text", "not JSON"],
    ["a zero byte", text.replace("secret", "sec\0ret"), "not JSON"],
    ["null", "null", "another version"],
    ["a newer version", JSON.stringify({ ...good, version: 2 }), "another version"],
    ["another space", JSON.stringify({ ...good, spaceKey: "OTHER" }), "another space"],
    ["another site", JSON.stringify({ ...good, site: "https://other.example.invalid" }), "another site"],
    ["no time", JSON.stringify({ ...good, readAt: "x" }), "broken"],
    ["a time to come", JSON.stringify({ ...good, readAt: NOW + 1 }), "broken"],
    ["pages not a list", JSON.stringify({ ...good, pages: { length: 1 } }), "broken"],
    ["no pages", JSON.stringify({ ...good, pages: [] }), "broken"],
    ["a null page", JSON.stringify({ ...good, pages: [page("1"), null] }), "broken"],
    ["an id that is no text", JSON.stringify({ ...good, pages: [{ ...page("1"), id: 1 }] }), "broken"],
    ["no title", JSON.stringify({ ...good, pages: [{ id: "1", body: "b" }] }), "broken"],
    ["no body", JSON.stringify({ ...good, pages: [{ id: "1", title: "t" }] }), "broken"],
    ["1 ms over 30 days", JSON.stringify({ ...good, readAt: NOW - 30 * DAY - 1 }), "older than 30 days"],
  ])("ignores a file: %s", async (_name, content, why) => {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(file(), content, { mode: 0o600 });
    const h = await start({ DEMO: GONE });
    expect(h.logs.filter((l) => l.includes("saved pages"))).toEqual([`confluence:DEMO saved pages ignored (${why})`]);
    expect(await h.answer()).toContain("My first knowledge sync didn't complete");
    expect(fs.readFileSync(file(), "utf8")).toBe(content);
  });

  it("takes a copy of 30 days, also with a page that cannot be indexed; no file gives no log line", async () => {
    fs.mkdirSync(dir, { mode: 0o700 });
    expect((await start({ DEMO: GONE })).logs.join()).not.toContain("saved pages");
    fs.writeFileSync(file(), `${JSON.stringify({ ...good, pages: [page(""), page("1")] })}\r\n`, { mode: 0o600 });
    const h = await start({ DEMO: GONE }, {}, { from: AT + 30 * DAY - 1000 });
    expect(await h.answer()).toContain(`${FROM}\n\nconfluence:1`);
    await h.tick(["2"]);
    expect(await h.answer()).toBe("confluence:2");
  });

  it("ignores a link, a folder, a file open to others and one it may not read", async () => {
    await start({ DEMO: ["1"] });
    const ignored = async (why: string) =>
      expect((await start({ DEMO: GONE })).logs.filter((l) => l.includes("saved pages"))).toEqual([`confluence:DEMO saved pages ignored (${why})`]);
    for (const [mode, why] of [[0o640, "open to other users"], [0o604, "open to other users"], [0o200, "EACCES"]] as const) {
      fs.chmodSync(file(), mode);
      await ignored(why);
    }
    fs.chmodSync(file(), 0o600);
    fs.renameSync(file(), path.join(home, "kept"));
    fs.symlinkSync(path.join(home, "kept"), file());
    await ignored("not a plain file");
    fs.unlinkSync(file());
    fs.mkdirSync(file());
    await ignored("not a plain file");
  });

  it("a page in two copies is in the index once, and stays while one of the copies is in use", async () => {
    const env = { CONFLUENCE_SPACES: "DEMO,OTHER" };
    await start({ DEMO: ["1"], OTHER: ["1"] }, env);
    const h = await start({ DEMO: GONE, OTHER: GONE }, env);
    expect(h.knowledge.getChunkCountForSource("confluence:1")).toBe(1);
    await h.tick(["2"]);
    expect(await h.answer()).toContain(`${FROM}\n\nconfluence:1,confluence:2`);
  });
});
