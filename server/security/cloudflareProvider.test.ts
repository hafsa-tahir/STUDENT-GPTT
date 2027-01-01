import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const account = "1234567890abcdef1234567890abcdef";
const model = "@cf/google/gemma-4-26b-a4b-it";
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`;
const mockToken = "test-workers-ai-token";
const params = { messages: [{ role: "user" as const, content: "Explain packet switching." }], maxTokens: 50 };

function ok(content = "Packets are routed independently.", finish_reason = "stop") {
  return new Response(JSON.stringify({
    id: "test", created: 1, model,
    usage: { prompt_tokens: 8, completion_tokens: 12, total_tokens: 20 },
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason }],
  }), { status: 200, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  vi.resetModules();
  // The checked-in endpoint takes precedence over CUSTOM_MODEL_API_URL. Isolate
  // that specific file so these mock requests always use our deterministic URL.
  const realExists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation(file =>
    String(file).endsWith("model-training/active_endpoint.txt") ||
    String(file).endsWith("model-training\\active_endpoint.txt") ? false : realExists(file));
  for (const [name, val] of Object.entries({
    GROQ_API_KEYS: "", GROQ_API_KEY: "", GEMINI_API_KEYS: "", GEMINI_API_KEY: "",
    OPENROUTER_API_KEY: "", BUILT_IN_FORGE_API_KEY: "", HF_SPACE_API_SECRET: "",
    CUSTOM_MODEL_API_URL: "", CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: mockToken,
    CLOUDFLARE_AI_ENABLED: "true", CLOUDFLARE_GRANITE_ENABLED: "false", ZAI_API_KEY: "", AI_PROVIDER_LIMITS: "", AI_PROVIDER_TRACKING: "false",
  })) vi.stubEnv(name, val);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("Cloudflare Workers AI provider", () => {
  it("uses the official OpenAI-compatible URL and sends the secret only in the authorization header", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe(endpoint);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${mockToken}`);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe(model);
      expect(body.messages.at(-1).content).toBe(params.messages[0].content);
      expect(JSON.stringify(body)).not.toContain(mockToken);
      return ok();
    });
    const { invokeLLM } = await import("../_core/llm");
    expect((await invokeLLM(params)).choices[0].message.content).toContain("routed");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  function enableOtherProviders() {
    vi.stubEnv("CUSTOM_MODEL_API_URL", "https://studentgpt-test.hf.space");
    vi.stubEnv("HF_SPACE_API_SECRET", "mock-shared-secret");
    vi.stubEnv("GROQ_API_KEYS", "groq-test");
    vi.stubEnv("GEMINI_API_KEYS", "AIzaSy-mock-test-key");
    vi.stubEnv("OPENROUTER_API_KEY", "openrouter-test");
  }

  it.each([false, true])("tries Cloudflare before all other configured providers (structured=%s)", async structured => {
    enableOtherProviders();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      structured ? ok('{"topic":"Networking"}') : ok());
    const { invokeLLM } = await import("../_core/llm");
    await invokeLLM({ ...params, ...(structured ? { responseFormat: { type: "json_object" } as const } : {}) });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(endpoint);
  });

  it.each([false, true])("tries Hugging Face next when Cloudflare fails (structured=%s)", async structured => {
    enableOtherProviders();
    const answer = structured ? '{"topic":"Networking"}' : "HF answer";
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push(String(url));
      if (String(url) === endpoint) return new Response("Limited", { status: 429 });
      if (String(url) === "https://studentgpt-test.hf.space/gradio_api/call/predict") {
        expect(JSON.parse(String(init?.body)).data[3]).toBe("mock-shared-secret");
        return new Response(JSON.stringify({ event_id: "mock-event" }));
      }
      if (String(url) === "https://studentgpt-test.hf.space/gradio_api/call/predict/mock-event") {
        return new Response("event: complete\ndata: " + JSON.stringify([answer]) + "\n\n");
      }
      return new Response("Unexpected provider", { status: 400 });
    });
    const { invokeLLM } = await import("../_core/llm");
    const result = await invokeLLM({ ...params, ...(structured ? { responseFormat: { type: "json_object" } as const } : {}) });
    expect(result.model).toBe("StudentGPT-7B-ZeroGPU");
    expect(result.choices[0].message.content).toBe(answer);
    expect(calls).toEqual([endpoint, "https://studentgpt-test.hf.space/gradio_api/call/predict",
      "https://studentgpt-test.hf.space/gradio_api/call/predict/mock-event"]);
  });

  it("keeps Groq, Gemini and OpenRouter in order if the first two providers fail", async () => {
    enableOtherProviders();
    const hosts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const host = new URL(String(url)).hostname;
      if (hosts.at(-1) !== host) hosts.push(host);
      return host === "openrouter.ai" ? ok() : new Response("Unavailable", { status: 400 });
    });
    const { invokeLLM } = await import("../_core/llm");
    await invokeLLM(params);
    expect(hosts).toEqual(["api.cloudflare.com", "studentgpt-test.hf.space", "api.groq.com",
      "generativelanguage.googleapis.com", "openrouter.ai"]);
  });

  it("rejects invalid structured Hugging Face output and falls through to Groq", async () => {
    enableOtherProviders();
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      calls.push(String(url));
      if (String(url) === endpoint) return ok('{"wrong":"value"}');
      if (String(url) === "https://studentgpt-test.hf.space/gradio_api/call/predict") return new Response(JSON.stringify({ event_id: "mock-event" }));
      if (String(url) === "https://studentgpt-test.hf.space/gradio_api/call/predict/mock-event") return new Response('event: complete\ndata: ["not JSON"]\n\n');
      if (String(url) === "https://api.groq.com/openai/v1/chat/completions") return ok('{"topic":"Networking"}');
      return new Response("Unexpected provider", { status: 400 });
    });
    const { invokeLLM } = await import("../_core/llm");
    const result = await invokeLLM({ ...params, responseFormat: { type: "json_object" },
      acceptJson: value => (value as { topic?: string })?.topic === "Networking" });
    expect(result.choices[0].message.content).toBe('{"topic":"Networking"}');
    expect(calls).toEqual([endpoint, "https://studentgpt-test.hf.space/gradio_api/call/predict",
      "https://studentgpt-test.hf.space/gradio_api/call/predict/mock-event",
      "https://api.groq.com/openai/v1/chat/completions"]);
  });

  it("accepts validated JSON only", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok('{"topic":"Networking"}'));
    const { invokeLLM } = await import("../_core/llm");
    const result = await invokeLLM({ ...params, responseFormat: { type: "json_object" },
      acceptJson: value => (value as { topic?: string })?.topic === "Networking" });
    expect(JSON.parse(String(result.choices[0].message.content))).toEqual({ topic: "Networking" });
  });

  it("does not accept truncated structured study output", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok('{"topic":"Networking"}', "length"));
    const { invokeLLM } = await import("../_core/llm");
    await expect(invokeLLM({ ...params, responseFormat: { type: "json_object" } })).rejects.toThrow("unavailable");
  });

  it("falls back after a Cloudflare 429 and skips it on the next call while cooling down", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "openrouter-test");
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      calls.push(String(url));
      return String(url) === endpoint
        ? new Response("Free quota exhausted", { status: 429, headers: { "retry-after": "120" } })
        : ok();
    });
    const { invokeLLM } = await import("../_core/llm");
    await invokeLLM(params);
    await invokeLLM({ ...params, messages: [{ role: "user", content: "What is DNS?" }] });
    expect(calls.filter(url => url === endpoint)).toHaveLength(1);
    expect(calls.filter(url => url.includes("openrouter.ai"))).toHaveLength(2);
  });

  it.each(["", "invalid/account"])("never calls Cloudflare with invalid account ID %s", async id => {
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", id);
    vi.stubEnv("OPENROUTER_API_KEY", "openrouter-test");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok());
    const { invokeLLM } = await import("../_core/llm");
    await invokeLLM(params);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toContain("openrouter.ai");
  });

  it("keeps all Cloudflare models on one conservative account-level cap", async () => {
    const { providerKeyFor, capForProvider } = await import("./providerQuota");
    const key = providerKeyFor({ name: "Cloudflare (Gemma)", model });
    expect(key).toBe("cloudflare:account");
    expect(providerKeyFor({ name: "Cloudflare (Other)", model: "@cf/other" })).toBe(key);
    expect(capForProvider(key)).toEqual({ tpd: 330_000 });
  });

  it("skips the network call once the shared Cloudflare token cap is exhausted", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "openrouter-test");
    const quota = await import("./providerQuota");
    quota.__setProviderQuotaExecutorForTests({
      async run(sql) {
        return { affectedRows: 0, rows: sql.includes("SELECT `requests`") ? [{ requests: 1 }] : [] };
      },
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok());
    const { invokeLLM } = await import("../_core/llm");
    await invokeLLM(params);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toContain("openrouter.ai");
  });

  it("streams from the Workers AI endpoint with an explicit max token budget", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe(endpoint);
      expect(JSON.parse(String(init?.body))).toMatchObject({ stream: true, model, max_tokens: 800 });
      return new Response("data: [DONE]\\n\\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const { streamLLM } = await import("../_core/llm");
    const result = await streamLLM({ messages: params.messages });
    expect(result.headers.get("content-type")).toBe("text/event-stream");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("respects the disable switch", async () => {
    vi.stubEnv("CLOUDFLARE_AI_ENABLED", "false");
    vi.stubEnv("OPENROUTER_API_KEY", "openrouter-test");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok());
    const { invokeLLM } = await import("../_core/llm");
    await invokeLLM(params);
    expect(String(fetchSpy.mock.calls[0][0])).toContain("openrouter.ai");
  });
});
