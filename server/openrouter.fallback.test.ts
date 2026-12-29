import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Hermetic: never depends on the developer's real .env. Only an OpenRouter test key is configured, the HF Space is
 * mocked as down, and database-backed provider tracking is disabled so no database is needed.
 */
const ENV: Record<string, string> = {
  OPENROUTER_API_KEY: "sk-or-test-key-0000000000",
  GROQ_API_KEYS: "", GROQ_API_KEY: "", GEMINI_API_KEYS: "", GEMINI_API_KEY: "",
  BUILT_IN_FORGE_API_KEY: "", AI_PROVIDER_TRACKING: "false",
};
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe("OpenRouter model fallback", () => {
  it("moves through configured models after provider failures", async () => {
    const { invokeLLM } = await import("./_core/llm");
    const requestedModels: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).includes(".hf.space")) return new Response("down", { status: 503 });
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      requestedModels.push(body.model ?? "");

      if (requestedModels.length < 3) {
        return new Response(JSON.stringify({ error: "temporarily unavailable" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "120" },
        });
      }
      return new Response(
        JSON.stringify({
          id: "fallback-test", created: Date.now(), model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "Fallback succeeded." }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const result = await invokeLLM({ messages: [{ role: "user", content: "Say hello." }], maxTokens: 32 });

    expect(requestedModels).toHaveLength(3);
    expect(new Set(requestedModels).size).toBe(3);
    expect(result.choices[0]?.message.content).toBe("Fallback succeeded.");
  });
  it("falls back when a provider returns valid JSON with the wrong structure", async () => {
    const { invokeLLM } = await import("./_core/llm");
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes(".hf.space")) return new Response("down", { status: 503 });
      calls++;
      const content = calls === 1 ? JSON.stringify({ unrelated: true }) : JSON.stringify({ questions: ["valid"] });
      return new Response(JSON.stringify({id:"structured",created:1,model:"test",choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]}), {headers:{"content-type":"application/json"}});
    });
    const result = await invokeLLM({
      messages:[{role:"user",content:"Generate quiz"}], responseFormat:{type:"json_object"},
      validationKey:"test-quiz", acceptJson: value => Array.isArray((value as {questions?: unknown}).questions)
    });
    expect(calls).toBe(2);
    expect(JSON.parse(result.choices[0].message.content as string)).toEqual({questions:["valid"]});
  });

  it("never serves another user's cached AI response", async () => {
    const { invokeLLM } = await import("./_core/llm");
    const { runWithUser } = await import("./security/requestContext");
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
      if (String(input).includes(".hf.space")) return new Response("down", { status: 503 });
      const content = `answer-${++calls}`;
      return new Response(JSON.stringify({id:"cache",created:1,model:"test",choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}]}), {headers:{"content-type":"application/json"}});
    });
    const ask = () => invokeLLM({messages:[{role:"user",content:"Same question"}], maxTokens:32});
    const first = await runWithUser(101, ask);
    const second = await runWithUser(102, ask);
    const again = await runWithUser(101, ask);
    expect(first.choices[0].message.content).toBe("answer-1");
    expect(second.choices[0].message.content).toBe("answer-2");
    expect(again.choices[0].message.content).toBe("answer-1");
    expect(calls).toBe(2);
  });
});
