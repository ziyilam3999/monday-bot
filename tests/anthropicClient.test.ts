/** What the real client library would send. No network, made-up values. */
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let currentHome = tmpdir();

jest.mock("node:os", () => {
  const actual = jest.requireActual("node:os") as typeof import("node:os");
  return {
    ...actual,
    homedir: () => currentHome,
  };
});

const mockExecFileSync = jest.fn();

jest.mock("node:child_process", () => {
  const actual = jest.requireActual("node:child_process") as typeof import("node:child_process");
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
  };
});

// The real library, not the stub jest.config.js maps in.
jest.mock("@anthropic-ai/sdk", () => jest.requireActual("../node_modules/@anthropic-ai/sdk"));

import { getClient, llmAuthMode, resetClient } from "../src/llm/anthropicClient";

const SIGN_IN = JSON.stringify({
  claudeAiOauth: { accessToken: "made-up-sign-in", expiresAt: Date.now() + 60 * 60 * 1000 },
});

describe("anthropicClient.getClient", () => {
  const saved = { ...process.env };
  const savedFetch = globalThis.fetch;
  const platform = process.platform;
  const fakeFetch = jest.fn();

  beforeEach(() => {
    resetClient();
    delete process.env.ANTHROPIC_API_KEY;
    // Made-up sign-ins in the env, the file and the Keychain.
    process.env.ANTHROPIC_AUTH_TOKEN = "made-up-env-token";
    currentHome = mkdtempSync(join(tmpdir(), "monday-ac06-"));
    mkdirSync(join(currentHome, ".claude"));
    writeFileSync(join(currentHome, ".claude", ".credentials.json"), SIGN_IN);
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    mockExecFileSync.mockReset().mockReturnValue(SIGN_IN);
    fakeFetch.mockReset().mockImplementation(
      async () => new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    globalThis.fetch = fakeFetch as unknown as typeof fetch;
  });

  afterAll(() => {
    process.env = saved;
    globalThis.fetch = savedFetch;
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    resetClient();
  });

  test("the API key goes out, and no sign-in token", async () => {
    process.env.ANTHROPIC_API_KEY = " made-up-key ";
    await getClient().messages.create({
      model: "made-up-model",
      max_tokens: 1,
      messages: [{ role: "user", content: "hi" }],
    });
    const headers = new Headers(fakeFetch.mock.calls[0][1].headers);
    expect(headers.get("x-api-key")).toBe("made-up-key");
    expect(headers.get("authorization")).toBeNull();
    expect(llmAuthMode()).toBe("api-key");
    expect(getClient().apiKey).toBe("made-up-key"); // Headers cuts outer blanks by itself
  });

  test.each([undefined, "", "  "])("with API key %j there is no client, whatever sign-in is stored", (key) => {
    if (key !== undefined) process.env.ANTHROPIC_API_KEY = key;
    expect(() => getClient()).toThrow("ANTHROPIC_API_KEY is not set");
    currentHome = join(currentHome, "empty");
    expect(() => getClient()).toThrow("ANTHROPIC_API_KEY is not set");
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(llmAuthMode()).toBe("none");
  });

  test("caches the client across calls until reset", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test-stub";
    const a = getClient();
    const b = getClient();
    expect(a).toBe(b);
    resetClient();
    const c = getClient();
    expect(c).not.toBe(a);
  });
});
