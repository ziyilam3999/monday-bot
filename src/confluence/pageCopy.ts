import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { ConfluencePage, ConfluenceSync, ConfluenceSyncOptions, ConfluenceSyncResult } from "./sync";

const VERSION = 1;

export const defaultPagesDir = (): string =>
  path.join(os.homedir(), "Library", "Application Support", "monday-bot", "pages");

type SavedPage = Pick<ConfluencePage, "id" | "title" | "body">;
interface Saved {
  version: number;
  /** The address of the Confluence site; PageCopy does not log it. */
  site: string;
  spaceKey: string;
  readAt: number;
  pages: SavedPage[];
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

  constructor(
    private readonly opts: ConfluenceSyncOptions & {
      dir: string;
      site: string;
      log: (msg: string) => void;
      now?: () => number;
    },
  ) {}

  /** One load. A good one replaces the saved copy unless a newer good one ended first; a failed one, one of 0 pages or a cut-short list does not. */
  async syncSpace(space: string): Promise<ConfluenceSyncResult> {
    const order = ++this.begun;
    const readAt = (this.opts.now ?? Date.now)();
    let pages: ConfluencePage[] = [];
    let whole = true;
    const fetchPages = async () => (pages = await this.opts.fetcher.fetchPages(space, () => (whole = false)));
    const res = await new ConfluenceSync({ ...this.opts, fetcher: { fetchPages } }).syncSpace(space);
    if (!whole) this.opts.log(`confluence:${space} page list cut short, pages not saved`);
    if (!whole || res.pagesIndexed === 0 || order < (this.savedOrder.get(space) ?? 0)) return res;
    this.savedOrder.set(space, order);
    const kept = pages.map(({ id, title = "", body }) => ({ id, title, body }));
    this.save({ version: VERSION, site: this.opts.site, spaceKey: space, readAt, pages: kept });
    return res;
  }

  private save(saved: Saved): void {
    const file = path.join(this.opts.dir, `${encodeURIComponent(saved.spaceKey)}.json`);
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
}
