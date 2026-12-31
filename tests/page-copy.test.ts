import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { defaultPagesDir } from "../src/confluence/pageCopy";
import { KnowledgeService } from "../src/knowledge/service";
import { startKnowledgeSources } from "../src/knowledge/startup";

const AT = Date.UTC(2030, 0, 2, 3, 4);
const GONE = () => new Error("Confluence REST API returned 410 Gone for spaceKey=DEMO");
const SITE = "https://fixture.example.invalid";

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
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const file = (space = "DEMO") => path.join(dir, `${space}.json`);
const savedIds = (space?: string) => JSON.parse(fs.readFileSync(file(space), "utf8")).pages.map((p: { id: string }) => p.id);
/** Every address gets the same reply. */
const replyWith = (reply: unknown) =>
  jest.spyOn(globalThis, "fetch").mockImplementation((async () => ({ ok: true, json: async () => reply })) as unknown as typeof fetch);

/** One start of the bot; each load of a space takes its current state: page ids, or an error. */
async function start(state: State, env: Record<string, string> = {}, { inject = true } = {}) {
  const logs: string[] = [];
  const alerts: string[] = [];
  const ticks: Array<() => void> = [];
  const knowledge = new KnowledgeService({
    generator: async (_q, chunks) => ({ answer: [...new Set(chunks.map((c) => c.source))].sort().join(), citations: [] }),
  });
  const sources = startKnowledgeSources({
    knowledge,
    env: {
      CONFLUENCE_URL: `${SITE}/wiki`,
      CONFLUENCE_EMAIL: "fixture-user",
      CONFLUENCE_API_TOKEN: "fixture-placeholder",
      CONFLUENCE_SPACES: "DEMO",
      MONDAY_PAGES_DIR: dir,
      ...env,
    },
    confluenceFetcher: inject ? {
      async fetchPages(space) {
        const load = await state[space];
        if (load instanceof Error) throw load;
        return load.map((id) => ({ id, title: `Title ${id}`, body: `secret words of ${id}` }));
      },
    } : undefined,
    scheduler: (cb) => {
      ticks.push(cb);
      return { clear: () => undefined };
    },
    logger: { info: (msg) => logs.push(msg), error: () => undefined },
    alert: (text) => alerts.push(text),
    now: () => AT,
  });
  const settle = async () => {
    for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
  };
  const tick = async (load: Load | Promise<Load>) => {
    state.DEMO = load;
    ticks[0]();
    await settle();
  };
  await sources.ready;
  const answer = async () => (await knowledge.query("words")).answer;
  return { logs, alerts, knowledge, sources, settle, tick, answer };
}

describe("saved Confluence pages", () => {
  it("saves by a rename, folder 700 and file 600, over a left-over temp file", async () => {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(`${file()}.tmp`, "half", { mode: 0o644 });
    await start({ DEMO: ["1"] });
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    const before = fs.readFileSync(file(), "utf8");

    // A folder in the way of the temp file: the write fails, the old copy stays whole.
    fs.mkdirSync(`${file()}.tmp`);
    const h = await start({ DEMO: ["1", "2"] });
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
    expect(h.logs.filter((l) => l.includes("not saved"))).toHaveLength(1);
    expect(h.alerts).toEqual([]);
    expect(await h.answer()).toBe("confluence:1,confluence:2");

    fs.renameSync(dir, `${dir}-old`);
    await start({ DEMO: ["1"] });
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(dir)).toEqual(["DEMO.json"]);
  });

  it("a rename that fails gives one line, and the next good load saves", async () => {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdirSync(file());
    const h = await start({ DEMO: ["1"] });
    expect(h.logs.filter((l) => l.includes("not saved"))).toHaveLength(1);
    expect(h.alerts).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual(["DEMO.json", "DEMO.json.tmp"]);
    fs.rmdirSync(file());
    await start({ DEMO: ["2"] });
    expect(savedIds()).toEqual(["2"]);
    expect(fs.readdirSync(dir)).toEqual(["DEMO.json"]);
  });

  it.each<[string, Load]>([["a failed load", GONE()], ["a load of 0 pages", []]])("%s leaves the copy, the next good one replaces it", async (_n, load) => {
    const h = await start({ DEMO: ["1", "2"] });
    const page = (id: string) => ({ id, title: `Title ${id}`, body: `secret words of ${id}` });
    expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toEqual({ version: 1, site: SITE, spaceKey: "DEMO", readAt: AT, pages: [page("1"), page("2")] });
    await h.tick(load);
    expect(savedIds()).toEqual(["1", "2"]);
    // Page 1 is gone in Confluence.
    await h.tick(["2", "3"]);
    expect(savedIds()).toEqual(["2", "3"]);
    expect(h.logs.join()).not.toMatch(/Title|secret|fixture\.example/);
  });

  it("a page list that is cut short leaves the copy", async () => {
    await start({ DEMO: ["7", "8"] });
    const next = { next: "/wiki/api/v2/more" };
    const first = { results: [{ id: "7", key: "DEMO" }], _links: next };
    const lists: Array<[unknown, string[]]> = [
      [{ results: [], _links: next }, ["7", "8"]],
      [{}, ["7", "8"]],
      // A list without an end stops at the page cap.
      [{ results: [{ id: "9" }], _links: next }, ["7", "8"]],
      [{ results: [] }, ["7"]],
    ];
    for (const [second, ids] of lists) {
      const reply = async (url: string) => ({ ok: true, json: async () => (url.endsWith("/more") ? second : first) });
      jest.spyOn(globalThis, "fetch").mockImplementation(reply as unknown as typeof fetch);
      const h = await start({}, {}, { inject: false });
      expect(savedIds()).toEqual(ids);
      expect(h.logs.filter((l) => l.includes("cut short"))).toHaveLength(ids.length - 1);
    }
  });

  it("keeps other letters, quotes and repeated lines of a page as they are", async () => {
    const title = 'Zoë "quotes" \\ slash\nnext line';
    replyWith({ results: [{ id: "7", key: "DEMO", title, body: { storage: { value: "<p>one</p><p>one</p>" } } }] });
    await start({}, { MONDAY_PAGES_DIR: ` ${dir} ` }, { inject: false });
    expect(JSON.parse(fs.readFileSync(file(), "utf8")).pages).toEqual([{ id: "7", title, body: "one one" }]);
  });

  it("keeps a file per configured space, none for one typed by hand", async () => {
    const h = await start({ DEMO: ["1"], "~x/y": ["2"], TYPO: ["3"], demo: ["4"] }, { CONFLUENCE_SPACES: "DEMO,~x/y" });
    for (const typed of ["TYPO", "demo"]) {
      expect(await h.sources.syncConfluence(typed)).toContain(`${typed} (1 pages)`);
    }
    expect(fs.readdirSync(dir).sort()).toEqual(["DEMO.json", "~x%2Fy.json"]);
    expect(savedIds()).toEqual(["1"]);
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

  it("refuses a folder in a git repo, a relative one and one open to others", async () => {
    const refused = async (folder: string, why: string) => {
      const h = await start({ DEMO: ["1"] }, { MONDAY_PAGES_DIR: folder });
      expect(h.logs.filter((l) => l.includes("not kept on disk"))).toEqual([`Confluence pages are not kept on disk: ${why}`]);
      expect(fs.existsSync(path.join(folder, "DEMO.json"))).toBe(false);
      expect(await h.answer()).toBe("confluence:1");
    };
    const inRepo = "the folder is inside a git repo";
    const repo = path.join(home, "repo");
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    // A .git file, as in a work tree.
    fs.writeFileSync(path.join(repo, ".git"), "gitdir: elsewhere");
    fs.symlinkSync(path.join(repo, "sub"), path.join(home, "link"));
    await refused(path.join(repo, "pages"), inRepo);
    await refused(path.join(home, "link", "new", "pages"), inRepo);
    expect(fs.readdirSync(path.join(repo, "sub"))).toEqual([]);
    await refused("pages", "the path is not absolute");
    const open = path.join(home, "open");
    fs.mkdirSync(open);
    for (const mode of [0o710, 0o701]) {
      fs.chmodSync(open, mode);
      await refused(open, "the folder is open to other users, it needs mode 700");
    }
    expect(fs.readdirSync(open)).toEqual([]);
  });

  it("uses a folder outside the repo by default, not for an injected fetcher", async () => {
    replyWith({ results: [{ id: "7", key: "DEMO" }] });
    const own = defaultPagesDir();
    // Stops here when the fake home is not in use, before anything is written.
    expect(own).toBe(path.join(home, "Library", "Application Support", "monday-bot", "pages"));
    for (const blank of ["", " "]) {
      await start({ DEMO: ["1"] }, { MONDAY_PAGES_DIR: blank });
    }
    expect(fs.readdirSync(home)).toEqual([]);
    dir = own;
    await start({}, { MONDAY_PAGES_DIR: "" }, { inject: false });
    expect(savedIds()).toEqual(["7"]);
  });
});
