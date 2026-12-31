import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { defaultPagesDir } from "../src/confluence/pageCopy";
import { KnowledgeService } from "../src/knowledge/service";
import { startKnowledgeSources } from "../src/knowledge/startup";

const AT = Date.UTC(2030, 0, 2, 3, 4);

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
async function start(state: State, env: Record<string, string> = {}, { inject = true } = {}) {
  const logs: string[] = [], alerts: string[] = [], ticks: Array<() => void> = [];
  let at = AT;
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
      async fetchPages(space) {
        at += 1000;
        const load = await state[space];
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
  await sources.ready;
  return { logs, alerts, sources, settle, tick, answer: async () => (await knowledge.query("words")).answer };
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
});
