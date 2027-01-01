import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "./rateLimitStores";
import { CLOUDFLARE_GEMMA_MODEL as GEMMA, CLOUDFLARE_GRANITE_MODEL as GRANITE } from "./providerQuota";

const base = { messages: [{ role: "user" as const, content: "What is DNS?" }], maxTokens: 1200 };
const account = "1234567890abcdef1234567890abcdef";
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`;
const zaiEndpoint = "https://api.z.ai/api/paas/v4/chat/completions";
const secret = "mock-secret-never-in-body";
const response = (model: string, content = "DNS resolves names to records.", finish_reason = "stop") => new Response(JSON.stringify({
  id: "test", created: 1, model, usage: {prompt_tokens:250, completion_tokens:150, total_tokens:400},
  choices: [{ index:0, message:{ role:"assistant",content }, finish_reason }],
}), {status:200});

beforeEach(() => {
  vi.resetModules();
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation(p => String(p).endsWith("active_endpoint.txt") ? false : exists(p));
  Object.entries({
    CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:"cf-test",CLOUDFLARE_AI_ENABLED:"true",CLOUDFLARE_GRANITE_ENABLED:"true",
    CUSTOM_MODEL_API_URL:"",HF_SPACE_API_SECRET:"",GROQ_API_KEYS:"",GROQ_API_KEY:"",GEMINI_API_KEYS:"",GEMINI_API_KEY:"",
    OPENROUTER_API_KEY:"",BUILT_IN_FORGE_API_KEY:"",ZAI_API_KEY:secret,ZAI_AI_ENABLED:"true",ZAI_QA_APPROVED:"true",AI_PROVIDER_TRACKING:"false",
    AI_PROVIDER_LIMITS:"",CLOUDFLARE_DAILY_NEURON_BUDGET:"9000"
  }).forEach(([k,v])=>vi.stubEnv(k,v));
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});

describe("free provider routing",()=>{
  it("uses Granite only for an opt-in short non-structured request",async()=>{
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      expect(String(url)).toBe(endpoint);
      const payload=JSON.parse(String(init?.body));calls.push(payload.model);
      if(payload.model===GRANITE) { expect(payload.max_tokens).toBe(400); expect(payload.temperature).toBe(0); }
      return response(payload.model);
    });
    const {invokeLLM}=await import("../_core/llm");
    expect((await invokeLLM({...base,preferEfficient:true})).model).toBe(GRANITE);
    expect((await invokeLLM(base)).model).toBe(GEMMA);
    expect(calls).toEqual([GRANITE,GEMMA]);
  });
  it("never uses Granite for structured or long-document requests, even with opt-in",async()=>{
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(_url,init)=>{
      const model=JSON.parse(String(init?.body)).model; calls.push(model);
      return response(model,'{"ok":true}');
    });
    const {invokeLLM}=await import("../_core/llm");
    await invokeLLM({...base,preferEfficient:true,responseFormat:{type:"json_object"},acceptJson:v=>(v as any)?.ok===true});
    await invokeLLM({...base,preferEfficient:true,messages:[{role:"user",content:"Long PDF evidence ".repeat(400)}]});
    expect(calls).toEqual([GEMMA,GEMMA]);
  });
  it("enables basic Granite by default but honors its emergency disable switch",async()=>{
    vi.stubEnv("CLOUDFLARE_GRANITE_ENABLED",undefined);
    vi.spyOn(globalThis,"fetch").mockImplementation(async(_url,init)=>response(JSON.parse(String(init?.body)).model));
    const {invokeLLM}=await import("../_core/llm");
    expect((await invokeLLM({...base,preferEfficient:true})).model).toBe(GRANITE);
    vi.resetModules();
    vi.stubEnv("CLOUDFLARE_GRANITE_ENABLED","false");
    const disabled=await import("../_core/llm");
    expect((await disabled.invokeLLM({...base,preferEfficient:true})).model).toBe(GEMMA);
  });
  it("keeps unapproved Z.AI off even with a configured key and legacy enabled flag",async()=>{
    vi.stubEnv("ZAI_QA_APPROVED",undefined);
    vi.stubEnv("CLOUDFLARE_AI_ENABLED","false");
    vi.stubEnv("GROQ_API_KEYS","gsk-test");
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      calls.push(String(url));return response(JSON.parse(String(init?.body)).model);
    });
    const {invokeLLM}=await import("../_core/llm");
    expect((await invokeLLM(base)).model).toBe("openai/gpt-oss-20b");
    expect(calls).not.toContain(zaiEndpoint);
  });
  it("falls back from a truncated Granite answer and shares a rate-limit cooldown",async()=>{
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(_url,init)=>{
      const model=JSON.parse(String(init?.body)).model; calls.push(model);
      return model===GRANITE?response(model,"unfinished","length"):response(model);
    });
    const {invokeLLM}=await import("../_core/llm");
    expect((await invokeLLM({...base,preferEfficient:true})).model).toBe(GEMMA);
    expect(calls).toEqual([GRANITE,GEMMA]);
  });
  it("skips both Cloudflare candidates after the first 429, and calls only the fixed Z.AI free model",async()=>{
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      calls.push(String(url));const payload=JSON.parse(String(init?.body));
      if(String(url)===endpoint)return new Response("limit",{status:429,headers:{"retry-after":"120"}});
      expect(String(url)).toBe(zaiEndpoint);
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
      expect(payload.model).toBe("glm-4.7-flash");
      expect(JSON.stringify(payload)).not.toContain(secret);
      expect(payload.thinking).toEqual({type:"disabled"});
      return response(payload.model);
    });
    const {invokeLLM}=await import("../_core/llm");
    expect((await invokeLLM({...base,preferEfficient:true})).model).toBe("glm-4.7-flash");
    expect(calls).toEqual([endpoint,zaiEndpoint]);
    await invokeLLM({...base,model:"glm-5.4"});
    expect(calls).toEqual([endpoint,zaiEndpoint,zaiEndpoint]);
  });
  it("rejects invalid or truncated Z.AI structured output and falls through to Groq",async()=>{
    vi.stubEnv("CLOUDFLARE_AI_ENABLED","false");
    vi.stubEnv("GROQ_API_KEYS","gsk-test");
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      const model=JSON.parse(String(init?.body)).model;calls.push(model);
      if(String(url)===zaiEndpoint) {
        expect(JSON.parse(String(init?.body)).response_format).toEqual({type:"json_object"});
        return response(model,'{"valid":false}',"length");
      }
      return response(model,'{"valid":true}');
    });
    const {invokeLLM}=await import("../_core/llm");
    expect((await invokeLLM({...base,responseFormat:{type:"json_object"},acceptJson:v=>(v as any)?.valid===true})).model).toBe("openai/gpt-oss-120b");
    expect(calls).toEqual(["glm-4.7-flash","openai/gpt-oss-120b"]);
  });
  it("Z.AI cooldown avoids repeat calls after a 429",async()=>{
    vi.stubEnv("CLOUDFLARE_AI_ENABLED","false");vi.stubEnv("GROQ_API_KEYS","gsk-test");
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      calls.push(String(url));
      return String(url)===zaiEndpoint?new Response("quota",{status:429,headers:{"retry-after":"120"}}):response(JSON.parse(String(init?.body)).model);
    });
    const {invokeLLM}=await import("../_core/llm");
    await invokeLLM(base);await invokeLLM({...base,messages:[{role:"user",content:"Define LAN."}]});
    expect(calls.filter(u=>u===zaiEndpoint)).toHaveLength(1);
  });
  it("uses only safe tutor intents, never a PDF or multi-turn prompt",async()=>{
    const {eligibleForEfficientTutor:eligible}=await import("../chatService");
    expect(eligible("explain","What is DNS?",0,false)).toBe(true);
    expect(eligible("simplify","Define throughput",0,false)).toBe(true);
    for(const q of ["What is 192.168.50.64/26?","What is DNS and DHCP?","How does DNS work?","Calculate 12 times 24","Compare TCP and UDP"])expect(eligible("explain",q,0,false)).toBe(false);
    expect(eligible("explain","What is DNS?",1,false)).toBe(false);
    expect(eligible("explain","What is DNS?",0,true)).toBe(false);
    expect(eligible("pdf_qa","What is DNS?",0,false)).toBe(false);
  });
});

describe("Cloudflare neuron accounting",()=>{
  it("weights actual tokens at model-specific published rates; unknown models cannot be budgeted",async()=>{
    const p=await import("./providerQuota");
    expect(p.cloudflareMicroNeurons(GEMMA,250,150)).toBe(6363700);
    expect(p.cloudflareMicroNeurons(GRANITE,250,150)).toBe(1909200);
    expect(p.cloudflareMicroNeurons("@cf/unknown",250,150)).toBeNull();
    expect(p.cloudflareMicroNeurons(GRANITE,-1,0)).toBeNull();
    expect(p.cloudflareNeuronBudget({CLOUDFLARE_DAILY_NEURON_BUDGET:"10000"})).toBe(9000000000);
  });
  it("atomically reserves, shares, includes legacy usage and settles the same day",async()=>{
    const p=await import("./providerQuota");
    vi.stubEnv("CLOUDFLARE_DAILY_NEURON_BUDGET","20");let reserved=0;
    const legacyTokens=100;
    const dayKeys:number[]=[];
    const exec:SqlExecutor={async run(sql, params=[]) {
      if(sql.startsWith("SELECT `promptTokens`"))return {affectedRows:0,rows:[{promptTokens:legacyTokens,completionTokens:0}]};
      if(sql.startsWith("INSERT IGNORE"))return {affectedRows:1,rows:[]};
      if(sql.startsWith("UPDATE")&&sql.includes("`requests` = `requests` + 1")){
        const [units,key,day,,check,budget]=params as [number,string,number,number,number,number];
        expect(key).toBe(p.CLOUDFLARE_NEURON_LEDGER);
        expect(check).toBe(units);expect(budget).toBe(20_000_000-legacyTokens*27273);
        if(reserved+units>budget)return {affectedRows:0,rows:[]}; reserved+=units;dayKeys.push(day);
        return {affectedRows:1,rows:[]};
      }
      if(sql.startsWith("UPDATE")&&sql.includes("GREATEST")){
        const [change,key,day]=params as [number,string,number];
        expect(key).toBe(p.CLOUDFLARE_NEURON_LEDGER);expect(dayKeys).toContain(day);
        reserved+=change;
        return {affectedRows:1,rows:[]};
      }
      return {affectedRows:0,rows:[]};
    }};
    p.__setProviderQuotaExecutorForTests(exec);
    const attempts=await Promise.all(Array.from({length:20},(_,i)=>p.reserveCloudflareRequest(i%2?GRANITE:GEMMA,250,150)));
    expect(attempts.some(x=>x.allowed)).toBe(true);
    expect(attempts.some(x=>!x.allowed)).toBe(true);
    expect(reserved).toBeLessThanOrEqual(20_000_000-legacyTokens*27273);
    const first=attempts.findIndex(x=>x.allowed);const before=reserved;
    const model=first%2?GRANITE:GEMMA;
    await p.settleCloudflareUsage(model,attempts[first],250,150);
    expect(reserved).toBe(before-attempts[first].cloudflareReservedMicro+p.cloudflareMicroNeurons(model,250,150)!);
  });
  it("fails closed for unavailable DB in production",async()=>{
    const p=await import("./providerQuota");
    vi.stubEnv("NODE_ENV","production");
    p.__setProviderQuotaExecutorForTests({async run(){throw Error("database error");}});
    expect(await p.reserveCloudflareRequest(GEMMA,250,150)).toMatchObject({allowed:false,reason:"unavailable"});
  });
});
