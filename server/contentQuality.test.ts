import { describe, expect, it } from "vitest";
import { filterGenuineQuote } from "../shared/quoteFilter";
import { normalizeDiagram, sanitizeMermaidDiagram } from "../shared/safeDiagram";
import { safeParseJSON } from "./_core/llm";
import { repairCorruptedLatex } from "../client/src/components/MathRenderer";
import {
  cleanDocumentText,
  deduplicateSections,
  evaluateNumericLatex,
  extractDocumentTitle,
  extractSubheadings,
  findMissingSegments,
  findNumericMismatches,
  fixTruncatedSentence,
  isFillerOrTocSection,
  splitIntoSemanticSegments,
} from "./notesQuality";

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
    // Auto-quotes unquoted node labels containing parentheses so Mermaid never fails to parse them
    const unquoted = sanitizeMermaidDiagram("flowchart LR\n  A[Define V(z)=kQ/r] --> B[Differentiate: E_z = -dV/dz]\n  B --> C[Result: E_z]");
    expect(unquoted).toContain('A["Define V(z)=kQ/r"]');
    expect(unquoted).toContain('B["Differentiate: E_z = -dV/dz"]');
  });

  it("rejects scripts, click directives, HTML tags, init overrides, raw SVG, and 1-node stubs", () => {
    expect(sanitizeMermaidDiagram('flowchart TD\n  A["hi"] --> B["<script>alert(1)</script>"]')).toBeNull();
    expect(sanitizeMermaidDiagram('flowchart TD\n  A["hi"] --> B["go"]\n  click A "javascript:alert(1)"')).toBeNull();
    expect(sanitizeMermaidDiagram('%%{init: {"securityLevel":"loose"}}%%\nflowchart TD\n  A --> B\n  B --> C')).toBeNull();
    expect(sanitizeMermaidDiagram('flowchart TD\n  A["only one line"]')).toBeNull();
    expect(normalizeDiagram({ title: "Old raw SVG", svg: "<svg><circle r='5'/></svg>" })).toBeUndefined();
  });
});


describe("Notes quality pipeline (cleaning, title, semantic split, filler, deduplication, coverage)", () => {
  const sampleDoc =
    "[Page 1] Electric Potential of Continuous Charge Distributions Physics Notes Electric Potential due to Continuous Charge Distributions Detailed derivations for a Rod, a Ring and a Disk Contents 1 Foundations: what we are actually computing 1 1.1 What is electric potential? . . . . . . . . 1 2 Uniformly Charged Rod . . . . . . . 4 3 Uniformly Charged Ring . . . . . . . 6 4 Uniformly Charged Disk . . . . . . . 7 1 Foundations: what we are actually computing 1.1 Electric potential is measured in volts (J/C) and U = qV. [Page 2] Electric Potential of Continuous Charge Distributions Physics Notes 2 Uniformly Charged Rod 2.1 A thin rod of length L has linear charge density lambda = Q/L and field E = kQ/(a(a+L)). [Page 3] Electric Potential of Continuous Charge Distributions Physics Notes 3 Uniformly Charged Ring 3.1 A ring of radius R has axial potential V = kQ/sqrt(R^2+z^2). [Page 4] Electric Potential of Continuous Charge Distributions Physics Notes 4 Uniformly Charged Disk 4.1 Build the disk from rings: V = 2*pi*k*sigma*(sqrt(R^2+z^2) - |z|).";

  it("extracts the real title from page 1 instead of the filename", () => {
    expect(extractDocumentTitle(sampleDoc, "Electric_Potential_Rod_Ring_Disk_notessss.pdf")).toBe(
      "Electric Potential due to Continuous Charge Distributions"
    );
  });

  it("strips [Page N], repeated running headers, and TOC dot-leader blocks", () => {
    const cleaned = cleanDocumentText(sampleDoc);
    expect(cleaned).not.toContain("[Page 1]");
    expect(cleaned).not.toContain("[Page 2]");
    expect(cleaned).not.toContain("Physics Notes");
    expect(cleaned).not.toContain(". . . .");
  });

  it("splits along major section boundaries so Rod, Ring, and Disk stay intact", () => {
    const cleaned = cleanDocumentText(sampleDoc);
    const segs = splitIntoSemanticSegments(cleaned, 4000);
    const headings = segs.map(s => s.heading).join(" | ");
    expect(headings).toContain("Foundations");
    expect(headings).toContain("Uniformly Charged Rod");
    expect(headings).toContain("Uniformly Charged Ring");
    expect(headings).toContain("Uniformly Charged Disk");
    expect(extractSubheadings("1.1 What is electric potential? A test charge... 1.3 Equipotential surfaces The potential is constant.")).toEqual([
      "1.1 What is electric potential?",
      "1.3 Equipotential surfaces",
    ]);
  });

  it("rejects filler and TOC sections, deduplicates overlapping sections, and fixes cut-off sentences", () => {
    expect(isFillerOrTocSection({ heading: "Contents", explanation: "1.1 Intro . . . . . 1", bullets: ["Fundamental concept detail."] })).toBe(true);
    expect(fixTruncatedSentence("First sentence is complete. This predicts that the field")).toBe("First sentence is complete.");
    const merged = deduplicateSections([
      { heading: "Uniformly Charged Rod", explanation: "First rod explanation.", bullets: ["Linear density lambda = Q/L.", "Potential V = (kQ/L) ln((a+L)/a)."] },
      { heading: "Uniformly Charged Rod Derivation", explanation: "Duplicate rod explanation.", bullets: ["Linear density lambda = Q/L.", "Field E = kQ/(a(a+L))."] },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].bullets).toHaveLength(3);
  });

  it("detects missing major segments for coverage recovery", () => {
    const segs = [
      { heading: "2. Uniformly Charged Rod", text: "..." },
      { heading: "4. Uniformly Charged Disk", text: "..." },
    ];
    const missing = findMissingSegments(segs, [
      { heading: "Uniformly Charged Rod", explanation: "Rod derivation.", bullets: ["Linear density lambda = Q/L."] },
    ]);
    expect(missing.map(m => m.heading)).toEqual(["4. Uniformly Charged Disk"]);
  });
});

describe("Safe numeric LaTeX verifier (catches swapped numerator/denominator in worked examples)", () => {
  it("evaluates scientific notation, fractions, powers, and square roots accurately", () => {
    expect(evaluateNumericLatex("2(8.99\\times 10^{9})(5.0\\times 10^{-9})\\dfrac{0.0236}{(0.10)^{2}}")).toBeCloseTo(212.164, 1);
    expect(evaluateNumericLatex("2(8.99\\times 10^{9})(5.0\\times 10^{-9})\\dfrac{(0.10)^{2}}{0.0236}")).toBeCloseTo(38.093, 1);
    expect(evaluateNumericLatex("\\sqrt{0.01+0.04}")).toBeCloseTo(0.2236, 3);
    expect(evaluateNumericLatex("\\dfrac{kQ}{a(a+L)}")).toBeNull(); // symbolic -> ignored safely
  });

  it("flags the 38 V vs 212 V disk example mismatch and passes the corrected version", () => {
    const wrong = [
      {
        heading: "Example 3 – Disk",
        explanation: "Disk example.",
        bullets: [
          "Exact potential: $V = 2(8.99\\times10^{9})(5.0\\times10^{-9})\\dfrac{(0.10)^{2}}{0.0236}\\approx 212\\;\\text{V}$.",
        ],
      },
    ];
    const flagged = findNumericMismatches(wrong);
    expect(flagged).toHaveLength(1);
    expect(flagged[0].computed).toBeCloseTo(38.09, 0);
    expect(flagged[0].stated).toBe(212);

    const correct = [
      {
        heading: "Example 3 – Disk",
        explanation: "Disk example.",
        bullets: [
          "Exact potential: $V = 2(8.99\\times10^{9})(5.0\\times10^{-9})\\dfrac{0.0236}{(0.10)^{2}}\\approx 212\\;\\text{V}$.",
        ],
      },
    ];
    expect(findNumericMismatches(correct)).toHaveLength(0);
  });
});
