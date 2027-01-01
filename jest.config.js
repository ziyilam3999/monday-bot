const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createDefaultPreset } = require("ts-jest");

// By default the live bot's logs and saved pages sit under the home folder. Jest reads this file
// before it starts its workers, so they and the programs the tests start inherit a scratch HOME.
const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), "monday-bot-test-home-"));
process.env.HOME = scratchHome;
process.on("exit", () => fs.rmSync(scratchHome, { recursive: true, force: true }));
// A bot setting of the caller's shell could lead past the scratch HOME or hold a real key.
for (const name of Object.keys(process.env)) {
  if (/^(ALERT|ANTHROPIC|CONFLUENCE|JIRA|MONDAY|OUTBOX|REDEPLOY|SLACK|TELEGRAM)_/.test(name)) delete process.env[name];
}

module.exports = {
  ...createDefaultPreset(),
  testEnvironment: "node",
  testMatch: ["<rootDir>/tests/**/*.test.ts"],
  moduleFileExtensions: ["ts", "js"],
  moduleNameMapper: {
    "^@xenova/transformers$": "<rootDir>/tests/__stubs__/xenova-transformers.js",
    "^@anthropic-ai/sdk$": "<rootDir>/tests/__stubs__/anthropic-sdk.js",
    "^@slack/bolt$": "<rootDir>/tests/__stubs__/slack-bolt.js",
  },
};
