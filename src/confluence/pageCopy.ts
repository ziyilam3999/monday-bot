import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { stamp } from "../knowledge/health";
import { ConfluencePage, ConfluenceSync, ConfluenceSyncOptions, ConfluenceSyncResult } from "./sync";

const VERSION = 1;
/** An older copy is not used: its pages may be long changed or withdrawn. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const defaultPagesDir = (): string =>
  path.join(os.homedir(), "Library", "Application Support", "monday-bot", "pages");

/** How long the copy is held against whole lists of under half its size, from the first such load. */
const HOLD_MS = 24 * 60 * 60 * 1000;

/** `fault`, when set, marks a cut-short or held small load and holds the two counts. */
export type Loaded = ConfluenceSyncResult & { fault?: string };

type SavedPage = Pick<ConfluencePage, "id" | "title" | "body">;
interface Saved {
  version: number;
  /** The address of the Confluence site; PageCopy does not log it. */
  site: string;
  spaceKey: string;
  readAt: number;
  pages: SavedPage[];
  /** Start time of the first load with a whole list of under half the pages of this copy. */
  shortSince?: number;
}

/** An error's code only: its message can hold a path. */
const code = (err: unknown): string => (err as NodeJS.ErrnoException)?.code ?? "no error code";

/** The path with its links followed; a part that cannot be resolved stays as given. */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realPath(up), path.basename(p));
  }
}

/** Makes the folder unless the path is refused; returns why it cannot be used, or undefined. */
export function preparePagesDir(dir: string): string | undefined {
  if (!path.isAbsolute(dir)) return "the path is not absolute";
  for (let p = realPath(dir); ; p = path.dirname(p)) {
    if (fs.existsSync(path.join(p, ".git"))) return "the folder is inside a git repo";
    if (p === path.dirname(p)) break;
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.statSync(dir).mode & 0o077) return "the folder is open to other users, it needs mode 700";
  } catch (err) {
    return code(err);
  }
  return undefined;
}

/** Loads spaces like ConfluenceSync and saves the pages of the newest good load on disk. */
export class PageCopy {
  private begun = 0;
  /** Start order of the newest good load, per space. */
  private readonly savedOrder = new Map<string, number>();
  /** Ids of the pages that Confluence gave last, per space. */
  private readonly fetched = new Map<string, Set<string>>();
  private readonly fetchedOrder = new Map<string, number>();
  /** Spaces whose copy was asked for; `restoring` ends with the last put-back or fill-in. */
  private readonly asked = new Set<string>();
  private restoring = Promise.resolve();
  /** Ids that loads gave or a fill-in put back, per space; a good load that can take all of them out starts the list anew. */
  private readonly indexed = new Map<string, Set<string>>();
  /** Saved copies in use, per space. */
  private readonly inUse = new Map<string, Saved>();

  constructor(
    private readonly opts: ConfluenceSyncOptions & {
      dir: string;
      site: string;
      log: (msg: string) => void;
      now?: () => number;
    },
  ) {}

  /** One load. A good one replaces the saved copy unless a newer good one ended first; a failed one, one of 0 pages, a cut-short list or a held small one does not. */
  async syncSpace(space: string): Promise<Loaded> {
    const order = ++this.begun;
    const readAt = (this.opts.now ?? Date.now)();
    let pages: ConfluencePage[] = [];
    let whole = true;
    const res = await this.index(space, async () => {
      pages = await this.opts.fetcher.fetchPages(space, () => (whole = false));
      if (pages.length > 0 && order > (this.fetchedOrder.get(space) ?? 0)) {
        this.fetchedOrder.set(space, order);
        this.fetched.set(space, new Set(pages.map((p) => p.id)));
      }
      // The newer pages go in after the saved ones.
      await this.restoring;
      return pages;
    });
    const before = this.indexed.get(space) ?? new Set<string>();
    const ids = new Set(pages.map((p) => p.id));
    this.indexed.set(space, new Set([...before, ...ids]));
    if (!whole) this.opts.log(`confluence:${space} page list cut short, pages not saved`);
    if (res.pagesIndexed === 0 || order < (this.savedOrder.get(space) ?? 0)) return res;
    const saved = this.read(space);
    if (!whole || (saved && this.heldBack(pages.length, saved, readAt))) {
      if (saved) await (this.restoring = this.restoring.then(() => this.fillIn(saved)));
      return { ...res, fault: `${pages.length} loaded, ${saved?.pages.length ?? 0} saved${whole ? "; the saved pages it lacks are kept for 24 hours from the first such load" : ""}` };
    }
    this.savedOrder.set(space, order);
    const kept = pages.map(({ id, title = "", body }) => ({ id, title, body }));
    this.save({ version: VERSION, site: this.opts.site, spaceKey: space, readAt, pages: kept });
    const old = new Set(this.inUse.get(space)?.pages.map((p) => p.id));
    this.inUse.delete(space);
    // With no saved copy to judge by, a list of under half the pages of before takes out only those of a copy in use.
    if (saved || ids.size * 2 >= before.size) {
      before.forEach((id) => old.add(id));
      this.indexed.set(space, new Set([...ids, ...(this.fetched.get(space) ?? [])]));
    }
    const held = new Set([...this.inUse.values()].flatMap((s) => s.pages.map((p) => p.id)));
    // An empty body takes a page out of the index. One that Confluence gave, or that another copy in use holds, stays.
    for (const id of old) if (id && !ids.has(id) && !this.isGiven(id) && !held.has(id)) await this.opts.knowledge.indexConfluencePage({ id, body: "" });
    return res;
  }

  /** Puts the saved pages of a space in the index, once, one space after the other, unless Confluence gave some already. */
  restore(space: string): Promise<void> {
    if (!this.asked.has(space)) this.restoring = this.restoring.then(() => this.putBack(space));
    this.asked.add(space);
    return this.restoring;
  }

  private async putBack(space: string): Promise<void> {
    if (this.fetched.has(space)) return;
    const saved = this.read(space);
    if (!saved) return;
    this.inUse.set(space, saved);
    const { pagesIndexed } = await this.index(space, async () => saved.pages.filter((p) => !this.isGiven(p.id)));
    if (pagesIndexed === 0) this.inUse.delete(space);
    this.opts.log(`confluence:${space} uses ${pagesIndexed} saved pages from ${stamp(saved.readAt)}`);
  }

  /** True for a whole list of under half the saved pages, until 24 hours after the first such load; the time is kept in the file. */
  private heldBack(count: number, saved: Saved, at: number): boolean {
    if (count * 2 >= saved.pages.length) return false;
    const since = typeof saved.shortSince === "number" ? saved.shortSince : 0;
    // A missing or odd time, or one ahead of the clock, starts anew.
    if (!(since >= saved.readAt && since <= at)) this.save({ ...saved, shortSince: at });
    else if (at - since >= HOLD_MS) return false;
    this.opts.log(`confluence:${saved.spaceKey} page list much shorter than the saved copy, copy kept`);
    return true;
  }

  /** Adds the saved pages that Confluence did not give last and the index lacks; a page that is there keeps its text. */
  private async fillIn(saved: Saved): Promise<void> {
    this.inUse.set(saved.spaceKey, saved);
    const lacked = saved.pages.filter((p) => !this.isGiven(p.id) && this.opts.knowledge.getChunkCountForSource(`confluence:${p.id}`) === 0);
    const { pagesIndexed } = await this.index(saved.spaceKey, async () => lacked);
    this.indexed.set(saved.spaceKey, new Set([...(this.indexed.get(saved.spaceKey) ?? []), ...lacked.map((p) => p.id)]));
    this.opts.log(`confluence:${saved.spaceKey} fills in ${pagesIndexed} saved pages from ${stamp(saved.readAt)}`);
  }

  /** One sentence for an answer while a saved copy is in use, with the time of the oldest. */
  notice(): string | undefined {
    if (this.inUse.size === 0) return undefined;
    const oldest = Math.min(...[...this.inUse.values()].map((s) => s.readAt));
    return `I use saved Confluence pages from ${stamp(oldest)}.`;
  }

  /** True when the page is among those Confluence gave last, for any configured space: it can have moved. */
  private isGiven(id: string): boolean {
    return [...this.fetched.values()].some((ids) => ids.has(id));
  }

  private index(space: string, fetchPages: () => Promise<ConfluencePage[]>): Promise<ConfluenceSyncResult> {
    return new ConfluenceSync({ ...this.opts, fetcher: { fetchPages } }).syncSpace(space);
  }

  private file(space: string): string {
    return path.join(this.opts.dir, `${encodeURIComponent(space)}.json`);
  }

  private save(saved: Saved): void {
    const file = this.file(saved.spaceKey);
    const temp = `${file}.tmp`;
    try {
      // A left-over temp file could have another mode.
      fs.rmSync(temp, { force: true });
      fs.writeFileSync(temp, JSON.stringify(saved), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
    } catch (err) {
      this.opts.log(`confluence:${saved.spaceKey} pages not saved (${code(err)})`);
    }
  }

  private read(space: string): Saved | undefined {
    const ignore = (why: string): undefined => this.opts.log(`confluence:${space} saved pages ignored (${why})`) as undefined;
    let saved: Saved;
    try {
      const stat = fs.lstatSync(this.file(space));
      if (!stat.isFile()) return ignore("not a plain file");
      if (stat.mode & 0o077) return ignore("open to other users");
      saved = JSON.parse(fs.readFileSync(this.file(space), "utf8"));
    } catch (err) {
      // The message of a parse error can quote page text.
      if ((err as Error).name === "SyntaxError") return ignore("not JSON");
      return code(err) === "ENOENT" ? undefined : ignore(code(err));
    }
    if (saved?.version !== VERSION) return ignore("another version");
    if (saved.site !== this.opts.site) return ignore("another site");
    if (saved.spaceKey !== space) return ignore("another space");
    const isText = (v: unknown): boolean => typeof v === "string";
    const whole =
      Number.isFinite(saved.readAt) &&
      Array.isArray(saved.pages) &&
      saved.pages.length > 0 &&
      saved.pages.every((p) => isText(p?.id) && isText(p.title) && isText(p.body));
    const age = (this.opts.now ?? Date.now)() - saved.readAt;
    if (!whole || age < 0) return ignore("broken");
    if (age > MAX_AGE_MS) return ignore("older than 30 days");
    return saved;
  }
}
