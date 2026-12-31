/**
 * #3136 fix 2 - `resolveModel` env-override contract. The scripts fell back
 * with `||` before the modelConfig consolidation; `??` handed the API an
 * EMPTY string when `ANTHROPIC_MODEL=""`. Empty must mean "unset".
 */
import { DEFAULT_MODEL, resolveModel, pricingForModel } from "../src/llm/modelConfig";
import { buildLlmFilterMapper } from "../src/jira/nlFilterMapper";

const LEGACY_ID = "claude-haiku-4-5-20251001";

describe("resolveModel (#3136 fix 2: empty-string fallback)", () => {
  const original = process.env.ANTHROPIC_MODEL;

  afterEach(() => {
    if (original === undefined) delete process.env.ANTHROPIC_MODEL;
    else process.env.ANTHROPIC_MODEL = original;
  });

  test("MUST-FIRE: ANTHROPIC_MODEL set to an empty string -> default id", () => {
    process.env.ANTHROPIC_MODEL = "";
    expect(resolveModel()).toBe(DEFAULT_MODEL);
  });

  test("unset ANTHROPIC_MODEL -> default id", () => {
    delete process.env.ANTHROPIC_MODEL;
    expect(resolveModel()).toBe(DEFAULT_MODEL);
  });

  test("MUST-NOT-FIRE: a set value (4.5 id) still overrides", () => {
    process.env.ANTHROPIC_MODEL = LEGACY_ID;
    expect(resolveModel()).toBe(LEGACY_ID);
  });

  test("default id is Sonnet 5.6 and the Haiku overrides price on their own cards", () => {
    delete process.env.ANTHROPIC_MODEL;
    expect(DEFAULT_MODEL).toBe("claude-sonnet-5-6");
    expect(resolveModel()).toBe("claude-sonnet-5-6");
    expect(pricingForModel(LEGACY_ID)).toEqual({ inputPerMTok: 1.0, outputPerMTok: 5.0 });
    expect(pricingForModel("claude-haiku-4-5")).toEqual({ inputPerMTok: 1.0, outputPerMTok: 5.0 });
    expect(pricingForModel("claude-haiku-5-5")).toEqual({ inputPerMTok: 0.1, outputPerMTok: 0.5 });
    expect(pricingForModel(DEFAULT_MODEL)).toEqual({ inputPerMTok: 2, outputPerMTok: 10 });
    expect(pricingForModel("claude-haiku-made-up")).toEqual({ inputPerMTok: 2, outputPerMTok: 10 });
  });

  test("the filter mapper asks the default, or ANTHROPIC_MODEL set after the import, with max_tokens 8192", async () => {
    const createMessage = jest.fn(async (_req: { model: string; max_tokens: number }) => ({ content: [] }));
    const vocab = { symptoms: new Set<string>(), featureIds: new Set<string>(), flowIds: new Set<string>() };
    delete process.env.ANTHROPIC_MODEL;
    const mapper = buildLlmFilterMapper({ createMessage });
    await mapper.map("anything", vocab);
    process.env.ANTHROPIC_MODEL = "made-up-model";
    await mapper.map("anything", vocab);
    await buildLlmFilterMapper({ createMessage, model: "made-up-dep" }).map("anything", vocab);
    expect(createMessage.mock.calls.map(([req]) => req.model)).toEqual(["claude-sonnet-5-6", "made-up-model", "made-up-dep"]);
    const [req] = createMessage.mock.calls[0];
    expect(req.max_tokens).toBe(8192);
    expect(Object.keys(req).sort()).toEqual(["max_tokens", "messages", "model", "output_config", "system"]);
  });
});
