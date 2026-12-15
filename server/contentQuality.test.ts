import { describe, expect, it } from "vitest";
import { filterGenuineQuote } from "../shared/quoteFilter";
import { normalizeDiagram, sanitizeDiagramSvg } from "../shared/safeDiagram";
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

describe("Safe SVG diagram sanitization", () => {
  it("accepts clean static geometric SVG diagrams", () => {
    const svg =
      '<svg viewBox="0 0 480 200" xmlns="http://www.w3.org/2000/svg"><line x1="40" y1="100" x2="240" y2="100" stroke="#724060" stroke-width="6"/><text x="140" y="85">Charged Rod L</text></svg>';
    const norm = normalizeDiagram({ title: "Charged Rod Potential Setup", svg });
    expect(norm).toEqual({ title: "Charged Rod Potential Setup", svg });
  });

  it("rejects scripts, event handlers, foreignObject, external refs, and empty SVGs", () => {
    expect(sanitizeDiagramSvg('<svg><script>alert(1)</script><line x1="0" y1="0" x2="10" y2="10"/></svg>')).toBeNull();
    expect(sanitizeDiagramSvg('<svg onload="alert(1)"><rect width="10" height="10"/></svg>')).toBeNull();
    expect(sanitizeDiagramSvg('<svg><foreignObject><div>hi</div></foreignObject><rect width="10" height="10"/></svg>')).toBeNull();
    expect(sanitizeDiagramSvg('<svg><image href="https://evil.example/x.png"/><rect width="10" height="10"/></svg>')).toBeNull();
    expect(sanitizeDiagramSvg('<svg><use href="#x"/><rect width="10" height="10"/></svg>')).toBeNull();
    expect(sanitizeDiagramSvg('<svg><text>no shapes</text></svg>')).toBeNull();
  });
});

