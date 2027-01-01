/**
 * The bug fields of a ticket (fields found by name), in the indexed
 * copy and in the live fetch. Made-up site, keys and names; a fake fetch.
 */
import { VectorIndex } from "../src/index/vectorIndex";
import { KnowledgeService } from "../src/knowledge/service";
import { Chunk as LlmChunk } from "../src/llm/generate";
import * as jira from "../src/jira/sync";

const CONFIG = { baseUrl: "https://example.atlassian.net/", email: "made-up-name", apiToken: "tok" };

const doc = (text: string): unknown => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});
const long = (what: string) =>
  doc(Array.from({ length: 58 }, (_, i) => `${what} ${i} of the page is fine.`).join(" "));

/** Names in mixed case, out of order, two for one wanted name, and entries to pass over. */
const FIELDS: unknown[] = [
  null, { id: 7, name: "Expected Result" }, { id: "customfield_9" },
  { id: "customfield_1", name: "Actual Results" }, { id: "customfield_2", name: "EXPECTED RESULT " },
  { id: "customfield_3", name: "Steps To Reproduce" }, { id: "customfield_4", name: "Actual result" },
  { id: "customfield_5", name: "Expected Results Summary" }, { id: "customfield_10", name: "Old expected result" },
  { id: "customfield_6", name: "Old steps to reproduce" }, { id: "customfield_11", name: "Steps to reproduce notes" },
  { id: "customfield_12", name: "Actual results summary" }, { id: "customfield_13", name: "Old actual result" },
  { id: "customfield_14", name: "Steps needed to reproduce" }, { id: "customfield_7", name: "Expected results" },
];
const IDS = "customfield_3,customfield_2,customfield_7,customfield_1,customfield_4";

const ticket = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  fields: {
    summary: "Save button does nothing",
    description: doc("Seen on the form page."),
    comment: { comments: [{ body: doc("Fixed by a null check.") }] },
    customfield_1: doc("Nothing happens."),
    customfield_2: doc("The form is saved."),
    customfield_3: doc("Open the form and press Save."),
    customfield_4: { value: "High" }, // a bug field by name, but no text in it
    ...extra,
  },
});

const reply = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body });

function site(fields: () => unknown, ...pages: unknown[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let at = 0;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return url.endsWith("/field") ? fields() : reply(pages[at++ % pages.length]);
  }) as unknown as typeof fetch;
  const fieldsAsked = () => calls.flatMap(({ url }) => /&fields=([^&]+)/.exec(url)?.slice(1) ?? []);
  return { fetchImpl, calls, fieldsAsked };
}

/** A bot on that site, with one page of another source in its index. */
async function bot(fetchImpl: typeof fetch) {
  const index = new VectorIndex();
  let given: LlmChunk[] = [];
  const knowledge = new KnowledgeService({
    index,
    generator: async (_q, chunks) => {
      given = chunks;
      return { answer: "ok", citations: [] };
    },
    issueLookup: { projectKeys: ["DEMO"], issueFetcher: jira.buildIssueFetcher(CONFIG, fetchImpl) },
  });
  await knowledge.indexChunks([{ text: "another page", source: "confluence:1" }]);
  const sync = new jira.JiraSync({ knowledge, fetcher: jira.buildJiraFetcher(CONFIG, fetchImpl) });
  const load = async (key = "DEMO-1") => {
    await sync.syncProject("DEMO");
    return index.getChunksBySource(`jira:${key}`).map((c) => c.text);
  };
  /** The passages pinned for a question that names the ticket. */
  const ask = async () => {
    await knowledge.query("What went wrong in DEMO-1?");
    return given.filter((c) => c.score === 1).map((c) => c.text);
  };
  return { load, ask };
}

const WITH_FIELDS =
  "DEMO-1 Save button does nothing Steps To Reproduce: Open the form and press Save. " +
  "EXPECTED RESULT: The form is saved. Actual Results: Nothing happens. " +
  "Seen on the form page. Fixed by a null check.";

/** A passage joins sentences with one space, so line ends are compared as spaces. */
const flat = (texts: string[]) => texts.join(" ").replace(/\s+/g, " ");

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("a load indexes each bug field that holds text under its name, on every page", async () => {
  const s = site(
    () => reply(FIELDS),
    { issues: [ticket("DEMO-1")], nextPageToken: "t1" },
    { issues: [ticket("DEMO-2", { customfield_1: null, customfield_2: doc("  ") })], isLast: true },
  );
  const { load } = await bot(s.fetchImpl);
  expect(flat(await load())).toBe(WITH_FIELDS);
  const second = flat(await load("DEMO-2"));
  expect(second).toContain("Steps To Reproduce: Open");
  expect(second).not.toMatch(/result/i); // empty fields
  expect(s.calls[0].url).toBe("https://example.atlassian.net/rest/api/3/field");
  expect(s.calls[0].init.headers).toEqual(s.calls[1].init.headers);
  expect(s.fieldsAsked()).toEqual(Array(4).fill(`summary,description,comment,status,${IDS}`));
});

test("without these fields the search asks for the four fields alone, and the defect triage read does not change", async () => {
  const s = site(() => reply([{ id: "customfield_8", name: "Team" }]), { issues: [ticket("DEMO-1")] });
  expect(flat(await (await bot(s.fetchImpl)).load())).not.toContain("Actual Results");
  expect(s.fieldsAsked()).toEqual(["summary,description,comment,status"]);
  expect(warn).not.toHaveBeenCalled();
  const one = jira.buildIssueFetcher(CONFIG, s.fetchImpl);
  for (let i = 0; i < 2; i++) expect(await one.fetchIssue("DEMO-1")).not.toHaveProperty("bugTexts");
  expect(s.calls).toHaveLength(5); // a load: list and search; one ticket twice: one list, two searches

  const t = site(() => reply(FIELDS), { issues: [ticket("DEMO-1")] });
  await jira.buildOpenDefectsFetcher(CONFIG, {}, t.fetchImpl).fetchOpenDefects("DEMO");
  expect(t.calls).toHaveLength(1);
  expect(t.fieldsAsked()).toEqual(["summary,description,comment,labels,issuetype"]);
});

test("a failed field list read does not stop a load, and the next good one indexes the ticket anew", async () => {
  const answers = [
    () => Promise.reject(new Error("down")),
    () => reply(FIELDS, 403), // a refusal, whatever its body
    () => reply({ message: "no list" }),
    () => reply(FIELDS),
    () => Promise.reject(new Error("down")),
    () => reply([]),
  ];
  const { load } = await bot(site(() => answers.shift()!(), { issues: [ticket("DEMO-1")] }).fetchImpl);
  for (let i = 0; i < 3; i++) expect(flat(await load())).not.toContain("Actual Results");
  expect(flat(await load())).toBe(WITH_FIELDS);
  expect(flat(await load())).toBe(WITH_FIELDS); // the last good answer
  expect(flat(await load())).not.toContain("Actual Results"); // read anew at each load
  expect(warn).toHaveBeenCalledTimes(4);
});

test("the live fetch gives the model the bug fields and keeps the first good list, not a failed one", async () => {
  const answers = [() => reply("", 500), () => reply(FIELDS)];
  const { ask } = await bot(site(() => answers.shift()!(), { issues: [ticket("DEMO-1")] }).fetchImpl);
  expect(flat(await ask())).not.toContain("Actual Results");
  expect(flat(await ask())).toBe(WITH_FIELDS);
  expect(flat(await ask())).toBe(WITH_FIELDS);
  expect(warn).toHaveBeenCalledTimes(1); // the third question reads no list
});

test("a named ticket gives its first two passages and its last two, live or indexed", async () => {
  const big = ticket("DEMO-1", { customfield_3: long("Step"), description: long("Part") });
  const { load, ask } = await bot(site(() => reply(FIELDS), { issues: [big] }).fetchImpl);
  const live = await ask();
  const all = await load();
  expect(all).toHaveLength(5); // one more than is given
  expect(all[all.length - 1]).toContain("Fixed by a null check.");
  expect(live).toEqual([...all.slice(0, 2), ...all.slice(-2)]);
  expect(await ask()).toEqual(live);
  const small = ticket("DEMO-1", { description: long("Part") });
  expect(await (await bot(site(() => reply(FIELDS), { issues: [small] }).fetchImpl)).ask()).toHaveLength(3);
});

test("the field list read has a time limit: 2 s for one ticket, 15 s for a load", async () => {
  const limit = jest.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  const s = site(() => reply(FIELDS), { issues: [] });
  await jira.buildIssueFetcher(CONFIG, s.fetchImpl).fetchIssue("DEMO-1");
  await jira.buildJiraFetcher(CONFIG, s.fetchImpl).fetchIssues("DEMO");
  expect(limit.mock.calls).toEqual([[2_000], [15_000]]);
  expect(s.calls.map(({ init }) => init.signal?.aborted)).toEqual([true, undefined, true, undefined]);
});
