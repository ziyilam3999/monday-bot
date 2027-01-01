import { runMonday } from "../src/index";
import { buildAlert } from "../src/knowledge/alert";
import type { TelegramTransport } from "../src/telegram/transport";

const BOTH = {
  TELEGRAM_BOT_TOKEN: "fixture-placeholder",
  TELEGRAM_ALLOWED_CHAT_IDS: "-100,0,4242,4343",
  ALERT_SLACK_USER_ID: "U0FIXTURE",
};
const settle = () => new Promise((r) => setImmediate(r));

function setup(env: Record<string, string>, fail: { telegram?: boolean; slack?: boolean } = {}) {
  const telegram: Array<[number, string]> = [];
  const slack: Array<[string, string]> = [];
  const logs: string[] = [];
  const transport: TelegramTransport = {
    getUpdates: async () => [],
    async sendMessage(chatId, text) {
      if (fail.telegram) throw new Error("sendMessage failed: HTTP 403");
      telegram.push([chatId, text]);
    },
  };
  const alert = buildAlert({
    env,
    slackSend: async (user, text) => {
      if (fail.slack) throw new Error("channel_not_found");
      slack.push([user, text]);
    },
    telegram: () => transport,
    log: (msg) => logs.push(msg),
  });
  return { alert, telegram, slack, logs };
}

describe("load alert", () => {
  it("goes to the first private chat and to the member", async () => {
    const h = setup({ ...BOTH, ALERT_SLACK_USER_ID: " U0FIXTURE " });
    h.alert("down");
    await settle();
    expect(h.telegram).toEqual([[4242, "down"]]);
    expect(h.slack).toEqual([["U0FIXTURE", "down"]]);
    expect(h.logs).toEqual(["alert: Telegram on, Slack on", "alert: down"]);
  });

  it("goes to Telegram without backtick signs, unless it has nothing else; Slack and the log keep them", async () => {
    const h = setup(BOTH);
    const text = "*commit* `1a2b`\nis _in_";
    for (const t of [text, "```"]) h.alert(t);
    await settle();
    expect(h.telegram).toEqual([[4242, "*commit* 1a2b\nis _in_"], [4242, "```"]]);
    expect(h.slack).toEqual([["U0FIXTURE", text], ["U0FIXTURE", "```"]]);
    expect(h.logs.slice(1)).toEqual([`alert: ${text}`, "alert: ```"]);
  });

  it("leaves out a group id, and a value that is not one member id", async () => {
    for (const bad of ["C0FIXTURE", "<U0FIXTURE", "U0FIXTURE,U1FIXTURE", "U0 fixture", "U"]) {
      const h = setup({ ...BOTH, TELEGRAM_ALLOWED_CHAT_IDS: "-100,0", ALERT_SLACK_USER_ID: bad });
      h.alert("down");
      await settle();
      expect([h.telegram, h.slack]).toEqual([[], []]);
      expect(h.logs).toEqual([
        "alert: ALERT_SLACK_USER_ID is not a member id, no Slack alert",
        "alert: Telegram off, Slack off",
        "alert: down",
      ]);
    }
  });

  it("is a log line when neither way is set up", async () => {
    const h = setup({ TELEGRAM_ALLOWED_CHAT_IDS: "4242", TELEGRAM_BOT_TOKEN: "  " });
    h.alert("down");
    await settle();
    expect([h.telegram, h.slack]).toEqual([[], []]);
    expect(h.logs).toEqual(["alert: Telegram off, Slack off", "alert: down"]);
  });

  it("one way failing is logged and the other still sends", async () => {
    const noTelegram = setup({ ...BOTH, ALERT_SLACK_USER_ID: "W0FIXTURE" }, { telegram: true });
    noTelegram.alert("down");
    await settle();
    expect(noTelegram.slack).toEqual([["W0FIXTURE", "down"]]);
    expect(noTelegram.logs).toContain("alert: Telegram send failed: sendMessage failed: HTTP 403");

    const noSlack = setup(BOTH, { slack: true });
    noSlack.alert("down");
    await settle();
    expect(noSlack.telegram).toHaveLength(1);
    expect(noSlack.logs).toContain("alert: Slack send failed: channel_not_found");

    const slack: string[] = [];
    const logs: string[] = [];
    const alert = buildAlert({
      env: BOTH,
      slackSend: async (_user: string, text: string) => void slack.push(text),
      telegram: () => {
        throw new Error("no transport");
      },
      log: (msg) => logs.push(msg),
    });
    expect(() => alert("down")).not.toThrow();
    expect(slack).toEqual(["down"]);
    await settle();
    expect(logs).toContain("alert: Telegram send failed: no transport");
  });

  it("a send that does not return is given up after 30 seconds and holds back nothing", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    try {
      const slack: string[] = [];
      const logs: string[] = [];
      const abortInFlight = jest.fn();
      const hang = () => new Promise<never>(() => undefined);
      const telegram = () => ({ getUpdates: hang, sendMessage: hang, abortInFlight });
      const slackSend = async (_user: string, text: string) => (slack.push(text), text === "down" ? hang() : 0);
      const alert = buildAlert({ env: BOTH, slackSend, telegram, log: (msg) => logs.push(msg) });
      expect(alert("down")).toBeUndefined();
      expect(slack).toEqual(["down"]);

      jest.advanceTimersByTime(29_999);
      await settle();
      expect(logs).toHaveLength(2);
      jest.advanceTimersByTime(1);
      await settle();
      expect(logs.slice(2)).toEqual([
        "alert: Telegram send failed: no reply in 30 seconds",
        "alert: Slack send failed: no reply in 30 seconds",
      ]);
      expect(abortInFlight).toHaveBeenCalledTimes(1);
      alert("back");
      await settle();
      expect(slack).toEqual(["down", "back"]);
      expect(jest.getTimerCount()).toBe(1); // only the hung Telegram send
    } finally {
      jest.useRealTimers();
    }
  });

  it("runMonday sends a failed first load both ways", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, BOTH, {
      SLACK_BOT_TOKEN: "bot-token-test-value",
      SLACK_APP_TOKEN: "app-token-test-value",
      CONFLUENCE_URL: "https://fixture.example.invalid/wiki",
      CONFLUENCE_EMAIL: "fixture-user",
      CONFLUENCE_API_TOKEN: "fixture-placeholder",
      CONFLUENCE_SPACES: "DEMO",
    });
    delete process.env.JIRA_PROJECTS;
    const quiet = [
      jest.spyOn(console, "log").mockImplementation(() => undefined),
      jest.spyOn(console, "error").mockImplementation(() => undefined),
    ];
    const telegram: number[] = [];
    const slack: string[] = [];
    const handle = await runMonday({
      exitOnError: false,
      confluenceFetcher: {
        fetchPages: async () => {
          throw new Error("returned 410 Gone");
        },
      },
      scheduler: () => ({ clear: () => undefined }),
      telegramTransportFactory: () => ({
        getUpdates: async () => [],
        sendMessage: async (chatId) => void telegram.push(chatId),
      }),
      appFactory: (() => ({
        event: () => undefined,
        command: () => undefined,
        start: async () => undefined,
        stop: async () => undefined,
        client: {
          chat: { postMessage: async (msg: { channel: string }) => void slack.push(msg.channel) },
        },
      })) as never,
    });
    try {
      await handle.sources.ready;
      await settle();
      expect(telegram).toEqual([4242]);
      expect(slack).toEqual(["U0FIXTURE"]);
    } finally {
      await handle.shutdown();
      process.env = saved;
      quiet.forEach((spy) => spy.mockRestore());
    }
  });
});
