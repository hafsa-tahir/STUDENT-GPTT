import { describe, expect, it } from "vitest";
import { filterGenuineQuote } from "../shared/quoteFilter";
import { normalizeDiagram, sanitizeMermaidDiagram } from "../shared/safeDiagram";
import { safeParseJSON } from "./_core/llm";
import { repairCorruptedLatex } from "../client/src/components/MathRenderer";

describe("Research quote filtering", () => {
  it("drops placeholder quotes and Unknown/missing authors", () => {
    expect(
      filterGenuineQuote({
        text: "No established quote found for the term 'client hunting' in recognized academic literature.",
        author: "Unknown",
        context: "The term is primarily used in business contexts.",
      })
    ).toBeNull();
    expect(filterGenuineQuote({ text: "Quote not found for this subject.", author: "Authority" })).toBeNull();
    expect(filterGenuineQuote({ text: "Some real looking sentence here.", author: "Unknown" })).toBeNull();
    expect(filterGenuineQuote({ text: "Some real looking sentence here.", author: "N/A" })).toBeNull();
    expect(filterGenuineQuote({ text: "Too short", author: "Isaac Newton" })).toBeNull();
    expect(filterGenuineQuote(null)).toBeNull();
  });

  it("keeps genuine attributed quotes", () => {
    expect(
      filterGenuineQuote({
        text: '"If I have seen further it is by standing on the shoulders of Giants."',
        author: "Isaac Newton",
        context: "Letter to Robert Hooke, 1675",
      })
    ).toEqual({
      text: "If I have seen further it is by standing on the shoulders of Giants.",
      author: "Isaac Newton",
      context: "Letter to Robert Hooke, 1675",
    });
  });
});

describe("LaTeX JSON escaping and corruption repair", () => {
  it("preserves \\bigg, \\big, \\boxed, \\binom, \\frac, \\tilde, \\rangle inside LLM JSON", () => {
    const raw =
      '{"formula": "$V = k\\\\lambda \\ln\\!\\bigg(\\dfrac{a+L}{a}\\bigg)$", "box": "$\\boxed{F=ma}$", "vec": "$\\tilde{x} \\rangle \\binom{n}{k}$"}';
    const parsed = safeParseJSON<{ formula: string; box: string; vec: string }>(raw);
    expect(parsed.formula).toContain("\\bigg(");
    expect(parsed.formula).not.toContain("\u0008");
    expect(parsed.box).toBe("$\\boxed{F=ma}$");
    expect(parsed.vec).toBe("$\\tilde{x} \\rangle \\binom{n}{k}$");
  });

  it("repairs already-corrupted formulas from older saved notes", () => {
    const corrupted = "V = k\\lambda \\ln\\!\u0008igg(\\dfrac{a+L}{a}\u0008igg) + \u000crac{1}{2}";
    expect(repairCorruptedLatex(corrupted)).toBe("V = k\\lambda \\ln\\!\\bigg(\\dfrac{a+L}{a}\\bigg) + \\frac{1}{2}");
  });
});

describe("Safe Mermaid diagram sanitization", () => {
  it("accepts clean structured Mermaid diagrams and strips code fences", () => {
    const code = '```mermaid\nflowchart LR\n  A["Charged Rod (L, Q)"] --> B["Element dq = lambda dx"]\n  B --> C["Integrate V = k int dq/r"]\n```';
    const norm = normalizeDiagram({ title: "Electric Potential Derivation Steps", mermaid: code });
    expect(norm?.title).toBe("Electric Potential Derivation Steps");
    expect(norm?.mermaid.startsWith("flowchart LR")).toBe(true);
  });

  it("rejects scripts, click directives, HTML tags, init overrides, raw SVG, and 1-node stubs", () => {
    expect(sanitizeMermaidDiagram('flowchart TD\n  A["hi"] --> B["<script>alert(1)</script>"]')).toBeNull();
    expect(sanitizeMermaidDiagram('flowchart TD\n  A["hi"] --> B["go"]\n  click A "javascript:alert(1)"')).toBeNull();
    expect(sanitizeMermaidDiagram('%%{init: {"securityLevel":"loose"}}%%\nflowchart TD\n  A --> B\n  B --> C')).toBeNull();
    expect(sanitizeMermaidDiagram('flowchart TD\n  A["only one line"]')).toBeNull();
    expect(normalizeDiagram({ title: "Old raw SVG", svg: "<svg><circle r='5'/></svg>" })).toBeUndefined();
  });
});

