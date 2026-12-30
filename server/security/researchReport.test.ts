import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeResearchReferences, normalizeBackgroundReferences, retrieveResearchReferences, validateEvidenceMarkers, selectResearchPromptEvidence, referenceContext } from "../researchReferences";
import { parseFoundation, parseAnalysis, evidenceCaveat, sectionEvidenceStatus } from "../researchReport";
import { createResearchMarkdown } from "../researchService";
const evidence = "Network protocols use addressing, routing, and forwarding to transmit data. This article compares protocol performance under laboratory conditions.";
const refs = normalizeResearchReferences({ message:{items:[
  {DOI:"10.1234/networks",title:["Computer networks"],abstract:evidence,issued:{"date-parts":[[2023]]},author:[{given:"Jane",family:"Example"}]},
  {DOI:"10.1234/meta",title:["Computer network history"]},
]}});
const prose = "Networking connects devices through layered protocols and addressing mechanisms, with different capabilities and trade-offs.";
const foundation = {topicType:"technology_or_system",definition:prose,overview:prose,howItWorks:prose,pastSummary:prose,presentAndContributors:prose+" [R1]",futureOutlook:prose,keyFeatures:Array.from({length:3},(_,i)=>({name:`Feature ${i}`,explanation:prose})),workedExample:prose};
const lines = ["Routing selects the next hop.","Addressing enables transport of packets."];
const analysis = {keyConcepts:foundation.keyFeatures,perspectives:[{position:"Centralized approach",explanation:prose,caveat:"It can be brittle."},{position:"Distributed approach",explanation:prose,caveat:"Coordination is difficult."}],benefits:lines,tradeoffs:lines,applications:lines,misconceptions:lines,openQuestions:lines,methodology:lines,studyQuestions:lines,actionPlan:lines,objectives:lines.map((description,i)=>({title:`Objective ${i}`,description})),conclusion:prose,limitations:lines};
afterEach(()=>vi.restoreAllMocks());
describe("evidence-based research reports",()=>{
  it("does not accept invented or metadata-only evidence markers",()=>{
    expect(refs[0]).toMatchObject({kind:"abstract",year:2023,authors:"Jane Example"});
    expect(refs[1].kind).toBe("metadata");
    expect(validateEvidenceMarkers("Claim [R1]",refs)).toBe(true);
    expect(validateEvidenceMarkers("Claim [R2]",refs)).toBe(false);
    expect(validateEvidenceMarkers("Claim [R99]",refs)).toBe(false);
  });
  it("rejects missing sections, placeholder content and unknown citations, and accepts complete reports",()=>{
    expect(parseFoundation(foundation,refs)).not.toBeNull();
    expect(parseFoundation({...foundation,workedExample:""},refs)).toBeNull();
    expect(parseFoundation({...foundation,presentAndContributors:prose+" [R2]"},refs)).toBeNull();
    expect(parseAnalysis(analysis,refs)).not.toBeNull();
    expect(parseAnalysis({...analysis,perspectives:[]},refs)).toBeNull();
    expect(parseAnalysis({...analysis,conclusion:prose+" [R99]"},refs)).toBeNull();
  });
  it("marks unsupported historical or current details and reports which source text was cited",()=>{
    expect(evidenceCaveat(prose,refs,true)).toContain("not a verified account");
    expect(sectionEvidenceStatus(prose+" [R1]",refs)).toEqual(["R1"]);
    expect(sectionEvidenceStatus(prose+" [R2]",refs)).toEqual([]);
  });
  it("searches bounded complementary queries and deduplicates records, even with provider errors",async()=>{
    const call=vi.spyOn(globalThis,"fetch").mockImplementation(async input=>{
      const url=new URL(String(input));
      if(url.hostname==="en.wikipedia.org") return new Response(JSON.stringify({query:{pages:[{title:"Computer network",extract:evidence,fullurl:"https://en.wikipedia.org/wiki/Computer_network"}]}}));
      if(url.searchParams.get("filter")?.includes("from-pub-date")) throw new Error("Provider failed");
      return new Response(JSON.stringify({message:{items:[{DOI:"10.1234/networks",title:["Computer networks"],abstract:evidence},{DOI:"10.1234/unrelated",title:["Baking sourdough"],abstract:"Bread fermentation studies with no relevant information."}]}}));
    });
    const results=await retrieveResearchReferences("computer networks");
    expect(call).toHaveBeenCalledTimes(5);
    expect(results.map(r=>r.url)).toEqual(expect.arrayContaining(["https://doi.org/10.1234/networks","https://en.wikipedia.org/wiki/Computer_network"]));
    expect(results.some(r=>r.title==="Baking sourdough")).toBe(false);
    expect(new Set(results.map(r=>r.url)).size).toBe(results.length);
    expect(results.map(r=>r.id)).toEqual(results.map((_,i)=>`R${i+1}`));
  });
  it("bounds the generation evidence pack and omits metadata-only records",()=>{
    const mixed = [...refs, ...Array.from({length:10},(_,i)=>({...refs[0],id:`R${i+3}`, evidence:evidence.repeat(20)}))];
    const selected = selectResearchPromptEvidence(mixed);
    expect(selected).toHaveLength(6);
    expect(selected.every(r=>r.evidence.length<=650 && r.kind!=="metadata")).toBe(true);
    expect(referenceContext(mixed).length).toBeLessThan(6000);
    expect(referenceContext(mixed)).not.toContain("[R2]");
    const sources = [{...refs[0],id:"R30",kind:"search_snippet" as const},{...refs[0],id:"R31",kind:"institutional_snippet" as const}];
    expect(selectResearchPromptEvidence(sources).map(r=>r.id)).toEqual(["R31","R30"]);
    const wide = [...Array.from({length:8},(_,i)=>({...refs[0],id:`A${i}` })), ...Array.from({length:4},(_,i)=>({...refs[0],id:`I${i}`,kind:"institutional_snippet" as const})), {...refs[0],id:"W1",kind:"background" as const}];
    expect(selectResearchPromptEvidence(wide).map(r=>r.id)).toEqual(["A0","A1","A2","I0","I1","W1"]);
    expect(referenceContext([refs[1]])).toContain("No source text available");
  });
  it("rejects unrelated or unsafe background URLs",()=>{
    expect(normalizeBackgroundReferences({query:{pages:[{title:"Network",extract:evidence,fullurl:"https://not-wikipedia.test/wiki/Network"}]}})).toEqual([]);
  });
  it("includes new sections and source evidence in the standalone markdown report",()=>{
    const report=createResearchMarkdown({title:"Computer networks",researchQuestion:"How do networks operate?",overview:prose,keyConcepts:analysis.keyConcepts,studyQuestions:lines,actionPlan:lines,boardContent:{...analysis,...foundation,retrievedReferences:refs,retrievalSummary:{textCount:1,total:2}},sources:[],videos:[],community:[]});
    for(const heading of ["Worked Example","Key Features & Properties","Perspectives, Debates & Evidence","Strengths & Benefits","Trade-offs, Risks & Limitations","Open Questions & Future Research","Conclusion","Evidence Coverage","Reference Appendix"]) expect(report).toContain(heading);
    expect(report).toContain("https://doi.org/10.1234/networks");
  });
});
