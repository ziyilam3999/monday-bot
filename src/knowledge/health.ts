/** Load health per source, kept in memory (a restart starts clean). */
export type SourceName = "Confluence" | "Jira";

export const stamp = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export class SourceHealth {
  private begun = 0;
  /** Newest noted load per space or project: start order and count, 0 for a fault. */
  private readonly loads = new Map<SourceName, Map<string, { order: number; count: number }>>();
  private readonly downSince = new Map<SourceName, number>();

  constructor(
    private readonly alert: (text: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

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
    if (down === this.downSince.has(source)) return;
    if (down) {
      const at = this.now();
      this.downSince.set(source, at);
      this.alert(`${source} load fault since ${stamp(at)}${why ? ` (${why})` : ""}.`);
    } else {
      this.downSince.delete(source);
      const total = counts.reduce((sum, n) => sum + n, 0);
      this.alert(`${source} is loaded again, ${total} ${source === "Jira" ? "issues" : "pages"}.`);
    }
  }
}
