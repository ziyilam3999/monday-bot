import * as fs from "node:fs";
import * as path from "node:path";
import type { Alert } from "./alert";

/** Load health per source, kept in memory. Only the names of the sources that owe an all-clear are kept over a restart. */
export type SourceName = "Confluence" | "Jira";

export const stamp = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export class SourceHealth {
  private begun = 0;
  /** Newest noted load per space or project: start order and count, 0 for a fault. */
  private readonly loads = new Map<SourceName, Map<string, { order: number; count: number }>>();
  private readonly downSince = new Map<SourceName, number>();
  /** Sources with a fault and no all-clear known to be sent: what the file holds. */
  private readonly owed = new Set<SourceName>();
  /** Those of `owed` from before this start, until a load here settles them. */
  private readonly before = new Set<SourceName>();
  /** Number of spaces or projects to read before an all-clear from before this start goes out. */
  readonly expected = new Map<SourceName, number>();
  private file?: string;

  constructor(
    private readonly alert: Alert,
    private readonly now: () => number = Date.now,
  ) {}

  /** Keeps the owed all-clears in this folder, and takes up those of the run before. */
  keepIn(dir: string): void {
    this.file = path.join(dir, "@faults.json");
    try {
      const kept = JSON.parse(fs.readFileSync(this.file, "utf8"));
      for (const source of ["Confluence", "Jira"] as const)
        if (kept.includes(source)) [this.owed, this.before].forEach((set) => set.add(source));
    } catch {} // No file, or a damaged one: nothing is owed.
  }

  private save(): void {
    if (!this.file) return;
    const temp = `${this.file}.tmp`;
    try {
      fs.rmSync(temp, { force: true });
      fs.writeFileSync(temp, JSON.stringify([...this.owed]), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.file);
    } catch {} // Not kept: the warnings do not depend on it.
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
      // Does not wait for the report of the send, so a stop before it loses no all-clear.
      this.owed.add(source);
      this.save();
      this.alert(`${source} load fault since ${stamp(at)}${why ? ` (${why})` : ""}.`);
    } else {
      this.downSince.delete(source);
      const total = counts.reduce((sum, n) => sum + n, 0);
      this.alert(`${source} is loaded again, ${total} ${source === "Jira" ? "issues" : "pages"}.`, (sent) => {
        // An unsent one stays owed for the next start; so does one of a fault that began meanwhile.
        if (!sent || this.downSince.has(source)) return;
        this.owed.delete(source);
        this.save();
      });
    }
  }
}
