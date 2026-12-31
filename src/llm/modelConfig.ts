/**
 * Single source of truth for the default Anthropic model id + rate card (#3136).
 *
 * Every call site — `src/llm/generate.ts`, `src/jira/nlFilterMapper.ts` and the
 * three `scripts/*.js` operators (which require this from `dist/`) — resolves
 * its model through here; no literal model id lives anywhere else in `src/` or
 * `scripts/`. The `ANTHROPIC_MODEL` env override contract (#18/#51) is
 * unchanged: env wins, else the default below.
 */

/** Default model: Claude Sonnet 5.6 (1M context, standard rate card). */
export const DEFAULT_MODEL = "claude-sonnet-5-6";

/**
 * Reasoning effort for the classifier routes (feature/flow matcher, NL filter
 * mapper, backfill) — ONE constant here, never a per-call-site literal (#3136).
 * Leg 1 ran `low` (A/B RED vs Haiku 4.5); leg 2 retries at `medium` per the
 * 2026-10-15 operator decision.
 */
export const CLASSIFIER_EFFORT: "low" | "medium" | "high" = "medium";

/**
 * Resolve the REQUESTED model id: `ANTHROPIC_MODEL` override, else the default.
 * An EMPTY override falls back to the default too (#3136 fix 2): the scripts
 * used `||` before the modelConfig consolidation, and `??` would hand the API
 * an empty string it rejects - empty means "unset", not "a model named """.
 */
export function resolveModel(): string {
  const override = process.env.ANTHROPIC_MODEL;
  return override && override.length > 0 ? override : DEFAULT_MODEL;
}

/**
 * Standard-rate card, Claude Sonnet 5.6, no-cache upper bound: $2/MTok input,
 * $10/MTok output (a cache read is $0.10/MTok; the bot sets no cache).
 * Source: platform.claude.com/docs/en/about-claude/pricing, fetched 2026-12-31.
 */
export const PRICING = { inputPerMTok: 2, outputPerMTok: 10 };

/**
 * Claude Haiku 5.5 card for an override, prompts up to 100K tokens (the eval
 * budgets ~2K input tokens per defect): $0.10/MTok input, $0.50/MTok output,
 * no-cache upper bound.
 * Source: platform.claude.com/docs/en/about-claude/pricing, fetched 2026-10-15.
 */
const HAIKU_5_5_PRICING = { inputPerMTok: 0.1, outputPerMTok: 0.5 };

/**
 * Legacy Haiku 4.5 card ($1/$5 per MTok, same source's legacy table) — kept
 * ONLY so `ANTHROPIC_MODEL` override / A-B arms price their runs on the card
 * of the model they actually requested.
 */
const LEGACY_PRICING = { inputPerMTok: 1.0, outputPerMTok: 5.0 };

/** Rate card for a REQUESTED model id: Haiku 4.x and 5.5 have their own; any other id gets the default's. */
export function pricingForModel(modelId: string): {
  inputPerMTok: number;
  outputPerMTok: number;
} {
  if (modelId.startsWith("claude-haiku-4")) return LEGACY_PRICING;
  return modelId === "claude-haiku-5-5" ? HAIKU_5_5_PRICING : PRICING;
}
