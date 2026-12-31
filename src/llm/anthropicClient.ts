import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | null = null;

/**
 * #3136 fix-cycle RULE - no model call may present a reply cut at its output
 * cap as complete. Every call site that sets `max_tokens` calls this with its
 * OWN name after the reply lands; a `max_tokens` stop logs one warning line
 * naming that site. Reads only `stop_reason` and the site name (never the
 * reply text, never credentials), O(1).
 */
export function warnMaxTokensStop(
  response: { stop_reason?: string | null },
  callSite: string,
): void {
  if (response?.stop_reason === "max_tokens") {
    console.warn(
      `[${callSite}] model reply stopped at max_tokens - the text may be TRUNCATED; do not treat it as a complete answer`,
    );
  }
}

export function resetClient(): void {
  client = null;
}

function apiKeyFromEnv(): string {
  return process.env.ANTHROPIC_API_KEY?.trim() ?? "";
}

/** Whether ANTHROPIC_API_KEY is set. A name only, safe to log. */
export function llmAuthMode(): "api-key" | "none" {
  return apiKeyFromEnv() ? "api-key" : "none";
}

export function getClient(): Anthropic {
  if (client) return client;
  const apiKey = apiKeyFromEnv();
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  // The library fills a left-out authToken from the environment, hence the null.
  client = new Anthropic({ apiKey, authToken: null });
  return client;
}
