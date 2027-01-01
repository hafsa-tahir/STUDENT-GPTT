import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "./rateLimitStores";
import { UNTRUSTED_CONTENT_RULE } from "./promptSafety";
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
  it("builds independently of live provider availability",()=>{
    const config=JSON.parse(fs.readFileSync(new URL("../../vercel.json",import.meta.url),"utf8"));
    expect(config.buildCommand).toBe("npm run build");
  });
  it("uses Granite only for an opt-in short non-structured request",async()=>{
    const calls:string[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(url,init)=>{
      expect(String(url)).toBe(endpoint);
      const payload=JSON.parse(String(init?.body));calls.push(payload.model);
      if(payload.model===GRANITE) {
        expect(payload.max_tokens).toBe(400); expect(payload.temperature).toBe(0);
        expect(payload.messages[0].content).toContain("You are StudentGPT. Explain in simple, accurate language.");
        expect(payload.messages[0].content).toContain(UNTRUSTED_CONTENT_RULE);
      }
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
  it("retains the full original instruction on fallback and rejects multi-turn or multi-system Granite requests",async()=>{
    const seen: any[]=[];
    vi.spyOn(globalThis,"fetch").mockImplementation(async(_url,init)=>{
      const payload=JSON.parse(String(init?.body));seen.push(payload);
      return payload.model===GRANITE?response(GRANITE,"unfinished","length"):response(GEMMA);
    });
    const {invokeLLM}=await import("../_core/llm");
    const original={role:"system" as const,content:"Original academically careful tutor instruction."};
    await invokeLLM({...base,messages:[original,...base.messages],preferEfficient:true});
    await invokeLLM({...base,messages:[original,...base.messages,{role:"assistant",content:"Prior response"},{role:"user",content:"Explain more"}],preferEfficient:true});
    await invokeLLM({...base,messages:[original,{role:"system",content:"Document context"},...base.messages],preferEfficient:true});
    expect(seen.map(x=>x.model)).toEqual([GRANITE,GEMMA,GEMMA,GEMMA]);
    expect(seen[0].messages[0].content).not.toContain(original.content);
    expect(seen[1].messages[0].content).toContain(original.content);
    expect(seen[3].messages.some((m:any)=>m.content==="Document context")).toBe(true);
  });
  it("replays the three previously recorded real Granite answers against the lecture facts (not live AI)",async()=>{
    const fixtures = [
      {"question": "What is DNS?", "answer": "DNS stands for Domain Name System. It is like a phonebook for the internet. When you type a website address, like www.example.com, into your web browser, the DNS system helps translate that human-readable name into a computer-friendly IP address, which is a series of numbers (like 192.0.2.1). This allows your computer to connect to the correct server hosting the website you want to visit. So, DNS acts as a bridge between the user-friendly domain names we use and the complex numerical IP addresses that computers use to identify each other on the internet."},
      {"question": "What is a router?", "answer": "A router is a device that connects multiple networks together and directs data traffic between them. It acts as a traffic controller, ensuring that data packets are sent to the correct destination within a network.\n\nHere are some key points about routers:\n\n1. Connection: Routers connect different networks, such as a local area network (LAN) to the internet or between different LANs.\n\n2. Data forwarding: When a data packet arrives at a router, it examines the destination address in the packet and determines the best path to forward the packet to its intended recipient.\n\n3. IP addressing: Routers use Internet Protocol (IP) addresses to identify and route data packets. Each device connected to a network has a unique IP address, which helps routers identify where to send the data.\n\n4. Subnetting: Routers can divide a larger network into smaller subnetworks called subnets. This helps improve network performance and security by segmenting the network.\n\n5. Security: Routers can be configured with security features like firewalls, access control lists (ACLs), and virtual private network (VPN) support to protect the network from unauthorized access and malicious traffic.\n\n6. Types: There are different types of routers, including home routers (used in residential settings), enterprise routers (used in large organizations), and wireless routers (which provide wireless connectivity).\n\nIn simple terms, a router is like a traffic controller for data, ensuring that information is sent to the right place within a network. It helps connect different networks, directs data packets, and provides security features to keep the network safe."},
      {"question": "What is throughput?", "answer": "Throughput is a term used to describe the amount of data or work that can be processed or transmitted in a given amount of time. It is a measure of the efficiency and capacity of a system, network, or process.\n\nIn simpler terms, throughput is like the speed at which something can be done or moved. It tells us how many units (like bits of data, tasks, or items) can be handled or completed within a specific period, such as seconds, minutes, or hours.\n\nFor example, in a computer network, throughput refers to the amount of data that can be successfully transmitted over the network in a certain time frame, usually measured in bits per second (bps). A higher throughput means that more data can be sent and received quickly, resulting in faster communication and better performance.\n\nSimilarly, in manufacturing or production, throughput refers to the rate at which products are produced or processed. It indicates how many items can be made or completed within a given time period, such as units per hour or items per day. A higher throughput means that more products can be manufactured or processed in a shorter amount of time, leading to increased efficiency and productivity.\n\nIn general, throughput is an important metric because it helps us understand the capacity and performance of a system or process. By measuring and optimizing throughput, we can identify bottlenecks, improve efficiency, and ensure that resources are utilized effectively to meet the desired goals or requirements."},
    ];
    const {invokeLLM}=await import("../_core/llm");
    const {eligibleForEfficientTutor}=await import("../chatService");
    vi.spyOn(globalThis,"fetch").mockImplementation(async(_url,init)=>{
      const payload=JSON.parse(String(init?.body));
      expect(payload.model).toBe(GRANITE);
      const fixture=fixtures.find(f=>f.question===payload.messages.at(-1).content);
      expect(fixture).toBeDefined();
      return response(GRANITE,fixture!.answer);
    });
    for (const [i,fixture] of fixtures.entries()) {
      expect(eligibleForEfficientTutor("explain",fixture.question,0,false)).toBe(true);
      const result=await invokeLLM({...base,messages:[{role:"user",content:fixture.question}],preferEfficient:true});
      const answer=result.choices[0].message.content as string;
      expect(answer).toBe(fixture.answer);
      expect([/Domain Name System/i.test(answer)&&/translat.*IP address/i.test(answer), /connects multiple networks/i.test(answer)&&/forward.*packet/i.test(answer)&&/IP\)? addresses/i.test(answer), /successfully transmitted/i.test(answer)&&/bits per second/i.test(answer)][i], fixture.question).toBe(true);
    }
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
