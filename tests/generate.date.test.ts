// Stand-in model; made-up source.
import Anthropic from "@anthropic-ai/sdk";
import { generateAnswer, SYSTEM_PROMPT } from "../src/llm/generate";

const stub = Anthropic as any;
const chunks = [{ id: "c1", text: "Run of 14 December 2026: login test failed.", source: "runs.txt", score: 1 }];
const QUESTION = "Which test failed today?";
const BEFORE = new Date("2027-01-03T15:59:59Z"); // 23:59:59 in Malaysia
const AFTER = new Date("2027-01-03T16:00:00Z"); // 00:00:00 in Malaysia
const SUNDAY = "Today is Sunday, January 3, 2027 (Asia/Kuala_Lumpur).\n\nQuestion: Which test failed today?\n";
const MONDAY = "Today is Monday, January 4, 2027 (Asia/Kuala_Lumpur).\n\nQuestion: Which test failed today?\n";

async function ask(now?: Date): Promise<{ system: string; user: string }> {
  await generateAnswer(QUESTION, chunks, now);
  const { system, messages } = stub.__getLastRequest();
  return { system, user: messages[0].content };
}

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = "made-up";
  stub.__reset();
});
afterEach(() => jest.useRealTimers());

it("gives the day in Malaysia on both sides of midnight and leaves the system prompt the same", async () => {
  const before = await ask(BEFORE);
  const after = await ask(AFTER);
  expect(before.user.startsWith(SUNDAY)).toBe(true);
  expect(after.user.startsWith(MONDAY)).toBe(true);
  expect(before.system).toBe(SYSTEM_PROMPT);
  expect(after.system).toBe(SYSTEM_PROMPT);
});

it("reads the clock again for a question asked twice over a day change", async () => {
  jest.useFakeTimers({ now: BEFORE });
  expect((await ask()).user.startsWith(SUNDAY)).toBe(true);
  jest.setSystemTime(AFTER);
  expect((await ask()).user.startsWith(MONDAY)).toBe(true);
});

it("sends the date with the second try too", async () => {
  stub.__setResponses(["I couldn't find that.", "Text [1]."]);
  const { user } = await ask(AFTER);
  expect(stub.__getCallCount()).toBe(2);
  expect(user.startsWith(MONDAY)).toBe(true);
});

it("says what the date is for, with an opening that is not taken for a refusal", async () => {
  expect(SYSTEM_PROMPT).toMatch(/use it to read words such as today, this week or last sprint against the dates in the sources, or to tell the date when asked; never cite it, and leave it out/);
  expect(SYSTEM_PROMPT).toMatch(/happened or is due at such a time \(not what the app can do today\) and .*never pass off an older or undated thing as from then/);
  const opening = SYSTEM_PROMPT.match(/open with "([^"]+) \.\.\." \(the one exception to MUST OPEN and to leading with what you found\), then give the newest on-topic thing with \[N\] and any date it has;/)?.[1];
  expect(opening).toBe("Nothing on this in the sources is dated");
  const answer = `${opening} January 4, 2027. The newest is of December 14, 2026: the login test failed [1].`;
  stub.__setResponses([answer]);
  expect(await generateAnswer(QUESTION, chunks, AFTER)).toEqual({ answer, citations: [{ number: 1, source: "runs.txt" }] });
  expect(stub.__getCallCount()).toBe(1);
});
