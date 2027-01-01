import * as fs from "node:fs";
import * as path from "node:path";
import type { Alert } from "./alert";

/** Load health per source, kept in memory. With a folder for the saved pages, the names of the sources that owe an all-clear are also written there. */
export type SourceName = "Confluence" | "Jira";

export const stamp = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export class SourceHealth {
  private begun = 0;
  /** Newest noted load per space or project: start order and count, 0 for a fault. */
  private readonly loads = new Map<SourceName, Map<string, { order: number; count: number }>>();
  private readonly downSince = new Map<SourceName, number>();
  /** Sources that warned and have no all-clear reported as sent yet, with the load that warned (0: an earlier run). Their names go in the file, if any. */
  private readonly owed = new Map<SourceName, number>();
  /** Those of `owed` from before this start, until this run warns or gives the all-clear. */
  private readonly before = new Set<SourceName>();
  /** Number of configured spaces or projects: with no warning in this run, an owed all-clear waits until each has been read. */
  readonly expected = new Map<SourceName, number>();
  private file?: string;

  constructor(
    private readonly alert: Alert,
    private readonly now: () => number = Date.now,
  ) {}

  /** Keeps the names of the sources that owe an all-clear in this folder, and takes up those of an earlier run. */
  keepIn(dir: string): void {
    this.file = path.join(dir, "@faults.json");
    try {
      const kept = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const source of ["Confluence", "Jira"] as const)
        if (Array.isArray(kept) && kept.includes(source)) this.before.add(source), this.owed.set(source, 0);
    } catch {} // No file, or one that cannot be read or parsed: it counts as none.
  }

  private save(): void {
    if (!this.file) return;
    const temp = `${this.file}.tmp`;
    try {
      fs.rmSync(temp, { force: true });
      fs.writeFileSync(temp, JSON.stringify([...this.owed.keys()]), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.file);
    } catch {} // Not saved, the old file can stay: the warnings do not depend on it.
  }

  /** Notes how one load ends; its result or error passes through. */
  track<T>(source: SourceName, name: string, load: Promise<T>, count: (res: T) => number | string): Promise<T> {
    const order = ++this.begun;
    return load.then(
      (res) => {
        // A text in place of a count is a fault, with its reason.
        const n = count(res);
        this.note(source, name, order, typeof n === "number" ? n : 0, typeof n === "number" ? "0 loaded" : n);
        return res;
      },
      (err) => {
        // The alert gets only the status number: the error text can name a space or a query.
        const status = /returned (\d{3})\b/.exec(String(err?.message))?.[1];
        this.note(source, name, order, 0, status && `status ${status}`);
        throw err;
      },
    );
  }

  /** One line for an answer, or undefined when no source is down. */
  notice(): string | undefined {
    if (this.downSince.size === 0) return undefined;
    const parts = [...this.downSince].map(([source, at]) => `${source} (since ${stamp(at)})`);
    return `Note: I cannot fully read ${parts.join(" or ")}, so this answer may be incomplete.`;
  }

  private note(source: SourceName, name: string, order: number, count: number, why?: string): void {
    const byName = this.loads.get(source) ?? new Map<string, { order: number; count: number }>();
    this.loads.set(source, byName);
    // A slow load that ends after a newer one is old news.
    if (order < (byName.get(name)?.order ?? 0)) return;
    byName.set(name, { order, count });

    const counts = [...byName.values()].map((l) => l.count);
    const down = counts.includes(0);
    const readAll = byName.size >= (this.expected.get(source) ?? 1);
    if (down === this.downSince.has(source) && !(readAll && this.before.has(source))) return;
    this.before.delete(source);
    if (down) {
      const at = this.now();
      this.downSince.set(source, at);
      // Saved before the warning goes out, so after a stop the next start can still give the all-clear.
      this.owed.set(source, order);
      this.save();
      this.alert(`${source} load fault since ${stamp(at)}${why ? ` (${why})` : ""}.`);
    } else {
      this.downSince.delete(source);
      const total = counts.reduce((sum, n) => sum + n, 0);
      const fault = this.owed.get(source);
      this.alert(`${source} is loaded again, ${total} ${source === "Jira" ? "issues" : "pages"}.`, (sent) => {
        // A report of no send, or one that comes after a newer fault began, does not settle what is owed.
        if (!sent || this.owed.get(source) !== fault) return;
        this.owed.delete(source);
        this.save();
      });
    }
  }
}
