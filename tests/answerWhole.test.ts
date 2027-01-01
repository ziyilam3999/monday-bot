// Made-up keys and names; stand-in model, transport, Slack and Jira.
import Anthropic from "@anthropic-ai/sdk";
import { KnowledgeService } from "../src/knowledge/service";
import { SlackAdapter } from "../src/slack/adapter";
import { TelegramAdapter } from "../src/telegram/adapter";
import { renderTelegramReply } from "../src/telegram/formatter";

const SOURCES = "\n\nSources:\n[1] doc:demo — Demo page";
const citations = [{ number: 1, source: "doc:demo", heading: "Demo page" }];
const answering = (answer: string) => ({ query: async () => ({ answer, citations }) });
const long = (n: number): string => "w".repeat(n - 3) + "END";

/** What Telegram gets; like Telegram, it refuses a blank, over-long or half-sign text. */
async function telegram(answer: string): Promise<string[]> {
  const sent: string[] = [];
  const adapter = new TelegramAdapter({
    botToken: "made-up",
    allowedChatIds: [1],
    knowledgeService: answering(answer),
    askLogPath: "/dev/null",
    transportFactory: () => ({
      getUpdates: async () => [],
      sendMessage: async (_chat: number, text: string) => {
        if (!text.trim() || text.length > 4096 || /\p{Cs}/u.test(text)) throw new Error("400");
        sent.push(text);
      },
    }),
  });
  const message = { text: "how do refunds work", chat: { id: 1 } };
  await adapter.processUpdate({ update_id: 1, message });
  return sent;
}

describe("a Telegram answer arrives whole", () => {
  it.each([1000, 1001, 4096 - SOURCES.length])("%i signs: one message", async (n) => {
    expect(await telegram(long(n))).toEqual([long(n) + SOURCES]);
  });

  it.each([
    ["one sign over 4,096", long(4097 - SOURCES.length)],
    ["no line end", long(9000)],
    ["a blank line at the cut", `${long(4096)}\n\n${long(5000)}`],
    ["a two-unit sign at the cut", "w" + "\u{1F600}".repeat(3000)],
  ])("several messages add up to the answer: %s", async (_name, answer) => {
    const sent = await telegram(answer);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.join("")).toBe(answer + SOURCES);
  });

  it("control: marks are taken out, a blank answer and the error fallback stay as before", async () => {
    expect(await telegram(" Short **answer** [1]. ")).toEqual(["Short answer [1]." + SOURCES]);
    expect(await telegram(" ")).toEqual(["(no answer)" + SOURCES]);
    expect(renderTelegramReply({ text: "Sorry." })).toBe("Sorry.");
    expect(renderTelegramReply({} as never)).toBe("");
  });

  it("control: Slack posts the cut notice and section, and no more", async () => {
    const knowledgeService = answering(long(3500));
    const adapter = new SlackAdapter({ botToken: "x", appToken: "x", knowledgeService });
    const app = adapter._getApp() as any;
    await app._triggerEvent("app_mention", { text: "<@U1> q", channel: "C1", ts: "1.1" });
    await app._triggerCommand("/ask", { text: "q" });
    const cut = (n: number) => "w".repeat(n) + "…";
    const elements = [{ type: "mrkdwn", text: "*[1]* doc:demo — Demo page" }];
    const section = { type: "section", text: { type: "mrkdwn", text: cut(2899) } };
    const blocks = [section, { type: "divider" }, { type: "context", elements }];
    const post = { text: cut(999), blocks };
    expect(app._postMessages).toEqual([{ channel: "C1", thread_ts: "1.1", ...post }]);
    expect(app._respondMessages).toEqual([{ response_type: "ephemeral", ...post }]);
  });
});

const META = { status: "Ready for test", assignee: "Pat Placeholder", resolution: null };
const NOTE = " — Status: Ready for test · Assignee: shown to the user only · Resolution: Unresolved " +
  "(live, fetched from Jira just now). The user already sees this line.\n\n";

/** DEMO-1's text is indexed, DEMO-2's is fetched live; `meta`, when given, comes live for both.
 * A null `meta` stands for a fetch that finds no issue. */
async function ask(meta?: object | null) {
  const passage = (text: string) => ({ id: text, text, source: "jira:DEMO-1" });
  const indexed = [passage("indexed body"), passage("second passage")];
  const index = { size: () => 2, getChunksBySource: (s: string) => (s === "jira:DEMO-1" ? indexed : []) };
  const issue = { summary: "", descriptionText: "live body", commentTexts: [], meta: meta as typeof META };
  const issueFetcher = { fetchIssue: async (key: string) => (meta === null ? null : { key, ...issue }) };
  const issueLookup = { projectKeys: ["DEMO"], issueFetcher };
  const service = new KnowledgeService({ index: index as never, issueLookup });
  jest.spyOn(service, "retrieve").mockResolvedValue([]);
  const { answer } = await service.query("compare DEMO-1 and DEMO-2");
  return { answer, prompt: (Anthropic as any).__getLastRequest()?.messages[0].content as string };
}

describe("the model is told the live state", () => {
  beforeEach(() => {
    (Anthropic as any).__reset();
    process.env.ANTHROPIC_API_KEY = "made-up";
    delete process.env.MONDAY_TEST_MODE;
  });

  it.each([["state fetched", META, NOTE], ["control: no state fetched", undefined, ""]])("%s", async (_name, meta, note) => {
    const { answer, prompt } = await ask(meta);
    expect(prompt).toContain(
      `[1] (source: jira:DEMO-1${meta ? ", ticket: status: Ready for test" : ""})\n${note && "DEMO-1" + note}indexed body\n\n[1] (source: jira:DEMO-1)\nsecond passage\n\n` +
        `[2] (source: jira:DEMO-2, ticket: status${meta ? ": Ready for test" : " not known"})\n${note && "DEMO-2" + note}DEMO-2\n\nlive body\n\n`,
    );
    expect(prompt).not.toContain("Placeholder");
    expect(answer.split("Assignee: Pat Placeholder").length).toBe(meta ? 3 : 1);
  });

  it("control: a fetch that finds no issue leaves the prompt without a state", async () => {
    const { prompt } = await ask(null);
    expect(prompt).toContain("[1] (source: jira:DEMO-1)\nindexed body\n\n[1] (source: jira:DEMO-1)\nsecond passage\n\n");
    expect(prompt).not.toMatch(/Status:|already sees/);
  });

  it("a ticket with no assignee reads Unassigned", async () => {
    expect((await ask({ ...META, assignee: null })).prompt).toContain("· Assignee: Unassigned ·");
  });

  it("control: an offline answer does not hold the note", async () => {
    process.env.MONDAY_TEST_MODE = "1";
    expect((await ask(META)).answer).toMatch(/just now\)\. indexed body second passage \[1\]$/);
  });
});
