import {describe,it,expect} from "vitest";
import {balanceQuizOptions} from "./aiJson";
import {indexedPages,selectPageRange} from "../../shared/documentIntegrity";
import {selectDocumentScope,studyUnits,selectQuestionEvidence,groundedAnswer} from "../documentStudy";
import {normalizeResearchReferences,validateReferenceMarkers} from "../researchReferences";
import {latestReviews,nextReviewAt} from "../../shared/practiceSchedule";
const page1="1. Network models\n1.1 Switches and routers\nA switch forwards frames using MAC addresses. A router forwards packets using IP addresses.";
const page2="2. IPv4 and subnetting\n2.1 Subnet capacity\nA /26 prefix has six host bits, 64 total addresses and 62 usable host addresses.\nWorked example: 192.168.50.64/26\nThe broadcast address is 192.168.50.127. The usable host range is 192.168.50.65 through 192.168.50.126.\n2.2 DNS and DHCP\nDNS resolves domain names. DHCP supplies network settings.";
const page3="3. Transport protocols\n3.1 Throughput and bandwidth\nThroughput is the actual useful data rate; bandwidth is the theoretical capacity.\nWorked example: transfer time\nA 24 MB file at 12 Mb/s contains 192 megabits. Transfer time is 192 / 12 = 16 seconds.";
const pdf=[page1,page2,page3].map((p,i)=>`[Page ${i+1}]\n${p}`).join("\n\n");
describe("real PDF study regressions",()=>{
  it("reads current and legacy page delimiters and isolates page 2",()=>{
    const legacy=[page1,page2,page3].map((p,i)=>`${p}\n-- ${i+1} of 3 --`).join("\n\n");
    for(const data of [pdf,legacy]){
      expect(indexedPages(data).map(p=>p.page)).toEqual([1,2,3]);
      const scope=selectPageRange(data,"2-2");
      expect(scope).toContain("192.168.50.127");
      expect(scope).not.toContain("Switches");
      expect(scope).not.toContain("Throughput");
    }
  });
  it("sends complete short documents including both exact examples, and scopes explicit pages",()=>{
    const subnet=selectQuestionEvidence(pdf,"According to page 2 what is the broadcast address of 192.168.50.64/26?");
    expect(subnet.every(s=>s.page===2)).toBe(true);
    expect(subnet[0].text).toContain("192.168.50.127");
    const time=selectQuestionEvidence(pdf,"What is transfer time for 24 MB at 12 Mb/s?");
    expect(time[0].text).toContain("16 seconds");
    expect(new Set(time.map(s=>s.page))).toEqual(new Set([1,2,3]));
  });
  it("validates exact evidence citations, rejects fabricated quotes and unrelated IDs",()=>{
    const evidence=selectQuestionEvidence(pdf,"transfer time");
    const target=evidence.find(e=>e.text.includes("16 seconds"))!;
    const good={answer:"16 seconds",notFound:false,citations:[{id:target.id,quote:"Transfer time is 192 / 12 = 16 seconds."}]};
    expect(groundedAnswer(good,evidence)?.relevantSnippets[0].page).toBe(3);
    expect(groundedAnswer({...good,citations:[{id:target.id,quote:"Transfer time is 100 seconds."}]},evidence)).toBeNull();
    expect(groundedAnswer({...good,citations:[{id:999,quote:good.citations[0].quote}]},evidence)).toBeNull();
    expect(groundedAnswer({answer:"Not found",notFound:true,citations:[]},evidence)?.relevantSnippets).toEqual([]);
  });
  it("keeps all source units and their page provenance",()=>{
    const units=studyUnits(pdf);expect(units.map(u=>u.id)).toEqual(units.map((_,i)=>i+1));
    const reconstruct=(s:string)=>s.replace(/\s+/g," ").trim();
    for(const page of indexedPages(pdf))expect(reconstruct(units.filter(u=>u.page===page.page).map(u=>u.text).join(" "))).toBe(reconstruct(page.text));
  });
  it("refuses missing and ambiguous scope; section starts and ends correctly",()=>{
    expect(()=>selectDocumentScope(pdf,"section","Nonexistent")).toThrow();
    const section=selectDocumentScope(pdf,"section","2.1");
    expect(selectDocumentScope(pdf,"section","Subnet capacity")).toEqual(section);
    expect(selectDocumentScope(pdf,"chapter","2")).not.toContain("Throughput");
    expect(section).toContain("62 usable");
    expect(section).not.toContain("DNS and DHCP");
    expect(section).not.toContain("Switches");
  });
});
describe("progress and research evidence",()=>{
  it("calculates due dates from persisted newest reviews, with deterministic ties",()=>{
    const reviewedAt=new Date("2026-12-28T00:00:00Z");
    const last=latestReviews([{id:2,flashcardId:1,reviewedAt,outcome:"good" as const},{id:1,flashcardId:1,reviewedAt,outcome:"again" as const}]).get(1)!;
    expect(last.id).toBe(2);
    expect(nextReviewAt(last)).toBe(+reviewedAt+3*86400000);
  });
  it("only accepts actual retrieved DOI records and prevents unknown inline reference IDs",()=>{
    const refs=normalizeResearchReferences({message:{items:[{DOI:"10.1234/example",title:["Network standards"],abstract:"<jats:p>Study results.</jats:p>"},{DOI:"javascript:alert(1)",title:["Invalid"]},{DOI:"10.1234/example",title:["Duplicate"]}]}});
    expect(refs).toEqual([{id:"R1",title:"Network standards",url:"https://doi.org/10.1234/example",evidence:"Study results.",kind:"abstract"}]);
    expect(validateReferenceMarkers("Claim [R1]",refs)).toBe(true);
    expect(validateReferenceMarkers("Claim [R2]",refs)).toBe(false);
  });
});

describe("quiz option ordering",()=>{
  it("distributes correct options across all four positions per block and preserves grading",()=>{
    const source=Array.from({length:9},(_,i)=>({prompt:`Question ${i}`,options:["Correct","Wrong 1","Wrong 2","Wrong 3"],correctAnswer:"Correct",explanation:"Correct is supported by the lecture."}));
    const result=balanceQuizOptions(source);
    for(const question of result){
      expect(question.options.slice().sort()).toEqual(source[0].options.slice().sort());
      expect(question.correctAnswer).toBe("Correct");
    }
    for(let i=0;i<8;i+=4)expect(new Set(result.slice(i,i+4).map(q=>q.options.indexOf(q.correctAnswer))).size).toBe(4);
    expect(source.every(q=>q.options[0]==="Correct")).toBe(true);
  });
  it("does not reorder options that explicitly depend on their position",()=>{
    const source=[{prompt:"Which claims apply?",options:["One","Two","Both A and B","None of the above"],correctAnswer:"Both A and B",explanation:"Both claims apply."}];
    expect(balanceQuizOptions(source)).toEqual(source);
  });
});
