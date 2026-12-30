import { describe, expect, it } from "vitest";
import { isSerpNoResultsError, normaliseCommunityResults, normaliseInstitutionalResults, institutionalHost } from "./serpapiService";

describe("community search result normalization", () => {
  it("keeps only unique Reddit and Quora result cards with clear source labels", () => {
    const results = normaliseCommunityResults({ organic_results: [
      { title: "A Reddit thread", link: "https://www.reddit.com/r/study/comments/example", snippet: "A useful community point." },
      { title: "Duplicate", link: "https://www.reddit.com/r/study/comments/example", snippet: "Duplicate." },
      { title: "A Quora answer", link: "https://www.quora.com/How-do-students-study", snippet: "Another public view." },
      { title: "Unrelated result", link: "https://example.com/article", snippet: "Ignore this." },
    ] });
    expect(results).toEqual([
      { title: "A Reddit thread", url: "https://www.reddit.com/r/study/comments/example", snippet: "A useful community point.", source: "Reddit" },
      { title: "A Quora answer", url: "https://www.quora.com/How-do-students-study", snippet: "Another public view.", source: "Quora" },
    ]);
  });
});

describe("SerpAPI error classification", () => {
  it("treats a provider no-results message as an empty result condition", () => {
    expect(isSerpNoResultsError("Google hasn't returned any results for this query.")).toBe(true);
    expect(isSerpNoResultsError("No results found")).toBe(true);
    expect(isSerpNoResultsError("Invalid API key")).toBe(false);
  });
});

describe("institutional search provenance",()=>{
  it("accepts known institutional HTTPS hosts, rejects lookalikes and deduplicates",()=>{
    const snippet = "A source describes network addresses and protocol definitions in a standard.";
    const results = normaliseInstitutionalResults({organic_results:[
      {title:"Network standard",link:"https://www.rfc-editor.org/rfc/rfc2131#heading",snippet},
      {title:"Duplicate",link:"https://www.rfc-editor.org/rfc/rfc2131",snippet},
      {title:"University",link:"https://cs.example.edu/network",snippet},
      {title:"Spoof",link:"https://rfc-editor.org.attacker.example/fake",snippet},
      {title:"Wrong scheme",link:"http://rfc-editor.org/test",snippet},
      {title:"Unverified",link:"https://www.reddit.com/example",snippet},
    ]});
    expect(results.map(r=>r.url)).toEqual(["https://www.rfc-editor.org/rfc/rfc2131","https://cs.example.edu/network"]);
    expect(institutionalHost("https://user:password@www.rfc-editor.org/test")).toBeNull();
  });
});
