import { KnowledgeService } from "../src/knowledge/service";
import { KnowledgeSourcesDeps, startKnowledgeSources } from "../src/knowledge/startup";

const AT = Date.UTC(2030, 0, 2, 3, 4);
const SINCE = "2030-01-02 03:04 UTC";
const DOWN = `Confluence load fault since ${SINCE} (status 410).`;
const EMPTY = `Confluence load fault since ${SINCE} (0 loaded).`;
const GONE = () => new Error("Confluence REST API returned 410 Gone for spaceKey=SECRETSPACE");

/** Each load takes the current value: a count, or an error to throw, or a promise of one. */
type State = Record<string, number | Error | Promise<number | Error>>;

async function setup(state: State, env: Record<string, string> = {}, over: Partial<KnowledgeSourcesDeps> = {}) {
  const alerts: string[] = [];
  const clock = { at: AT };
  const ticks: Array<() => void> = [];
  const items = async (name: string): Promise<number[]> => {
    const value = await (state[name] ?? 0);
    if (value instanceof Error) throw value;
    return [...Array(value).keys()];
  };
  const knowledge = new KnowledgeService({ generator: async () => ({ answer: "stub", citations: [] }) });
  const sources = startKnowledgeSources({
    knowledge,
    env: {
      CONFLUENCE_URL: "https://fixture.example.invalid/wiki",
      CONFLUENCE_EMAIL: "fixture-user",
      CONFLUENCE_API_TOKEN: "fixture-placeholder",
      CONFLUENCE_SPACES: "DEMO",
      ...env,
    },
    confluenceFetcher: {
      async fetchPages(space) {
        return (await items(space)).map((i) => ({ id: `${space}-${i}`, title: "t", body: "text" }));
      },
    },
    jiraFetcher: {
      async fetchIssues(project) {
        const issue = { summary: "s", descriptionText: "d", commentTexts: [] };
        return (await items(project)).map((i) => ({ ...issue, key: `${project}-${i}` }));
      },
    },
    scheduler: (cb) => {
      ticks.push(cb);
      return { clear: () => undefined };
    },
    logger: { info: () => undefined, error: () => undefined },
    alert: (text) => alerts.push(text),
    now: () => clock.at,
    ...over,
  });
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  /** Changes what the loads take, then runs each scheduled re-sync once. */
  const tick = async (change: State = {}): Promise<void> => {
    Object.assign(state, change);
    for (const cb of ticks) cb();
    await settle();
  };
  const answer = async (): Promise<string> => (await knowledge.query("q")).answer;
  await sources.ready;
  return { alerts, sources, settle, tick, answer, clock };
}

describe("source load health", () => {
  it("3 failed ticks give 1 message, back gives 1 with the page count", async () => {
    const state: State = { DEMO: 2 };
    const h = await setup(state);
    expect(h.alerts).toEqual([]);
    expect(await h.answer()).toBe("stub");

    await h.tick({ DEMO: GONE() });
    h.clock.at += 3_600_000;
    await h.tick();
    await h.tick();
    expect(h.alerts).toEqual([DOWN]);
    const note = `Note: I cannot fully read Confluence (since ${SINCE}), so this answer may be incomplete.`;
    expect(await h.answer()).toBe(`${note}\n\nstub`);

    await h.tick({ DEMO: 3 });
    await h.tick();
    expect(h.alerts).toEqual([DOWN, "Confluence is loaded again, 3 pages."]);
    expect(await h.answer()).toBe("stub");
  });

  it("a failed first load gives 1 message, again after a restart", async () => {
    const state = { DEMO: GONE() };
    const before = await setup(state);
    await before.tick();
    expect(before.alerts).toEqual([DOWN]);
    expect((await before.answer()).startsWith("Note: I cannot fully read Confluence")).toBe(true);

    const after = await setup(state);
    await after.tick();
    expect(after.alerts).toEqual([DOWN]);
  });

  it("both sources down give 1 message each and 1 line naming both", async () => {
    const state: State = {
      DEMO: GONE(),
      PROJ: new Error("returned 10000 rows from https://fixture.example.invalid"),
    };
    const h = await setup(state, { JIRA_PROJECTS: "PROJ" });
    expect(h.alerts).toHaveLength(2);
    await h.tick();
    expect(h.alerts).toEqual([DOWN, `Jira load fault since ${SINCE}.`]);
    expect(await h.answer()).toContain(`Confluence (since ${SINCE}) or Jira (since ${SINCE}), so`);

    await h.tick({ PROJ: 4 });
    expect(h.alerts[2]).toBe("Jira is loaded again, 4 issues.");
    await h.tick({ PROJ: new Error("returned the wrong shape") });
    expect(h.alerts[3]).toBe(`Jira load fault since ${SINCE}.`);
  });

  it("logs the message when no alert is given", async () => {
    const lines: string[] = [];
    const logger = { info: (line: string) => lines.push(line), error: () => undefined };
    await setup({ DEMO: 0 }, {}, { alert: undefined, logger });
    expect(lines).toContain(EMPTY);
  });

  it("0 pages is a fault, on the first load too", async () => {
    const h = await setup({ DEMO: 0 });
    expect(h.alerts).toEqual([EMPTY]);
    await h.tick();
    expect(h.alerts).toEqual([EMPTY]);

    await h.tick({ DEMO: 1 });
    await h.tick({ DEMO: 0 });
    await h.tick();
    expect(h.alerts).toEqual([EMPTY, "Confluence is loaded again, 1 pages.", EMPTY]);
  });

  it("a slow load that ends after a newer one changes nothing", async () => {
    let end: (value: number | Error) => void = () => undefined;
    const slow = () => new Promise<number | Error>((resolve) => (end = resolve));
    const h = await setup({ DEMO: 2 });
    await h.tick({ DEMO: slow() });
    await h.tick({ DEMO: 2 });
    end(GONE());
    await h.settle();
    expect(h.alerts).toEqual([]);

    await h.tick({ DEMO: slow() });
    await h.tick({ DEMO: GONE() });
    end(2);
    await h.settle();
    expect(h.alerts).toEqual([DOWN]);
  });

  it("is back when each space of the source loads, with the sum", async () => {
    const state: State = { DEMO: GONE(), OTHER: 2 };
    const h = await setup(state, { CONFLUENCE_SPACES: "DEMO,OTHER" });
    await h.tick();
    expect(h.alerts).toEqual([DOWN]);

    await h.tick({ DEMO: 1 });
    expect(h.alerts).toEqual([DOWN, "Confluence is loaded again, 3 pages."]);
  });

  it("notes a re-sync asked by hand, not one for a space that is not configured", async () => {
    const state: State = { DEMO: 1, TYPO: GONE(), PROJ: 1 };
    const h = await setup(state, { JIRA_PROJECTS: "PROJ" });

    await h.sources.syncConfluence("TYPO");
    expect(h.alerts).toEqual([]);

    state.DEMO = GONE();
    expect(await h.sources.syncConfluence()).toContain("returned 410");
    expect(h.alerts).toEqual([DOWN]);

    state.DEMO = 1;
    state.PROJ = new Error("Jira REST API returned 400 Bad Request for jql=project=PROJ");
    await h.sources.reindexAll();
    expect(h.alerts.slice(1)).toEqual([
      "Confluence is loaded again, 1 pages.",
      `Jira load fault since ${SINCE} (status 400).`,
    ]);
  });
});
