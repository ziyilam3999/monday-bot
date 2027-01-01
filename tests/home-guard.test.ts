/** A test run must stay out of the live bot's files: jest.config.js sets a scratch HOME. */
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { defaultPagesDir } from "../src/confluence/pageCopy";
import { recordFeedbackToSink } from "../src/index";
import { recordAsk } from "../src/telegram/askLog";

// The objects that the source imports of node:fs and node:os read from.
const fs = require("node:fs") as typeof import("node:fs");
const os = require("node:os") as typeof import("node:os");
const SCRATCH = /^monday-bot-test-home-\w{6}$/;

describe("test run home folder", () => {
  afterEach(() => jest.restoreAllMocks());

  it("is a scratch folder for tests and for the programs they start", () => {
    expect(path.dirname(os.homedir())).toBe(os.tmpdir());
    expect(path.basename(os.homedir())).toMatch(SCRATCH);
    expect(execFileSync("bash", ["-c", 'printf %s "$HOME"']).toString()).toBe(os.homedir());
  });

  it("holds the default logs and pages folder", () => {
    // Nothing is written: a wrong path is only recorded.
    const written: string[] = [];
    jest.spyOn(fs, "mkdirSync").mockReturnValue(undefined);
    jest.spyOn(fs, "appendFileSync").mockImplementation((p) => void written.push(String(p)));
    jest.spyOn(console, "log").mockReturnValue(undefined);
    recordAsk({ chatId: 1, questionLen: 1, cited: false, latencyMs: 0 });
    recordFeedbackToSink("home guard");
    const inHome = [...written, defaultPagesDir()].map((p) => p.startsWith(os.homedir() + path.sep));
    expect(inHome).toEqual([true, true, true]);
  });

  it("drops the caller's bot settings and removes the scratch folder at the end", () => {
    const names = ["ALERT_A", "ANTHROPIC_A", "CONFLUENCE_A", "JIRA_A", "MONDAY_A", "OUTBOX_A", "REDEPLOY_A", "SLACK_A", "TELEGRAM_A"];
    const show = `require("./jest.config.js");
      const home = require("node:os").homedir();
      require("node:fs").writeFileSync(home + "/left-over", "");
      console.log(JSON.stringify({ home, names: Object.keys(process.env) }));`;
    const env = { PATH: process.env.PATH, HOME: "/nonexistent", MY_MONDAY_A: "x", ...Object.fromEntries(names.map((n) => [n, "x"])) };
    const out = execFileSync(process.execPath, ["-e", show], { cwd: path.join(__dirname, ".."), env, encoding: "utf8" });
    const seen = JSON.parse(out) as { home: string; names: string[] };
    expect(path.basename(seen.home)).toMatch(SCRATCH);
    expect(seen.names).toContain("MY_MONDAY_A");
    expect(seen.names.filter((n) => names.includes(n))).toEqual([]);
    expect(fs.existsSync(seen.home)).toBe(false);
  });
});
