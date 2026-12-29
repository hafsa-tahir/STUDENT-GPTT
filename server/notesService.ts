import { and, asc, desc, eq, like } from "drizzle-orm";
import { requireReadableDocumentText } from "../shared/documentIntegrity";
import { selectDocumentScope, studyUnits, selectQuestionEvidence, evidencePrompt, groundedAnswer } from "./documentStudy";
import { documentChunks, documents, revisionGuides, stickyNotes, studyNotes } from "../drizzle/schema";
import { invokeLLM, safeParseJSON } from "./_core/llm";
import { assertOwnedSubject, getDb } from "./db";
import { wrapUntrusted } from "./security/promptSafety";
import { normalizeDiagram, type DiagramSpec } from "../shared/safeDiagram";
import {
  cleanDocumentText,
  deduplicateSections,
  extractDocumentTitle,
  findMissingSegments,
  findNumericMismatches,
  fixTruncatedSentence,
  isFillerOrTocSection,
  splitIntoSemanticSegments,
} from "./notesQuality";

function database<T>(value: T | null): T {
  if (!value) throw new Error("The database connection is not available.");
  return value;
}

function text(value: unknown) {
  return typeof value === "string" ? value : "";
}

type ScopeType = "topic" | "chapter" | "section" | "range" | "document";
type SourceInput = {
  topic?: string | null;
  subjectId?: number | null;
  documentId?: number | null;
  scopeType: ScopeType;
  scopeLabel: string;
};

export interface ResolvedSource {
  docId: number | null;
  docName: string;
  originalName: string;
  scopeLabel: string;
  scopeType: ScopeType;
  fullText: string;
  promptContext: string;
}

export async function resolveOwnedSource(userId: number, input: SourceInput): Promise<ResolvedSource> {
  if (input.subjectId) await assertOwnedSubject(userId, input.subjectId);
  const db = database(await getDb());

  const docId = input.documentId;

  if (!docId) {
    const fallbackTopic = (input.topic || input.scopeLabel || "").trim();
    if (fallbackTopic.length < 2) throw new Error("Enter a topic to study.");
    return {
      docId: null,
      docName: fallbackTopic,
      originalName: fallbackTopic,
      scopeLabel: input.scopeLabel || fallbackTopic,
      scopeType: "topic",
      fullText: "",
      promptContext: `Student Topic: ${fallbackTopic}\nRequested Scope: ${input.scopeType} — ${input.scopeLabel}`
    };
  }

  const document = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, docId), eq(documents.userId, userId), eq(documents.status, "ready")))
    .limit(1);

  if (!document[0]) {
    throw new Error("The selected PDF document could not be found or is not ready.");
  }

  const rawName = document[0].originalName || "Document";
  const rawExtracted = ((document[0] as any).extractedText || "").trim();
  const cleanDocName = extractDocumentTitle(rawExtracted, rawName);

  const isWhole = input.scopeType === "document";
  const contentText = selectDocumentScope(rawExtracted, input.scopeType, input.scopeLabel);
  requireReadableDocumentText(contentText);

  const promptContext = `Document Name: ${document[0].originalName} (${cleanDocName})
Requested Study Scope: ${input.scopeType} - ${isWhole ? "Complete Document From Start to Finish (A to Z)" : input.scopeLabel}

STRICT BOUNDING RULE: Use ONLY the provided text from the requested scope. Do NOT invent outside topics or claim coverage of parts not provided.

SELECTED SOURCE TEXT (only the requested scope):
${contentText}`;

  return {
    docId,
    docName: cleanDocName,
    originalName: document[0].originalName,
    scopeLabel: isWhole ? "Complete Document" : input.scopeLabel,
    scopeType: input.scopeType,
    fullText: contentText,
    promptContext
  };
}

export async function listStudyNotes(userId: number, subjectId?: number | null) {
  const db = database(await getDb());
  const conditions = [eq(studyNotes.userId, userId)];
  if (typeof subjectId === "number" && subjectId > 0) {
    conditions.push(eq(studyNotes.subjectId, subjectId));
  }
  return db.select().from(studyNotes).where(and(...conditions)).orderBy(desc(studyNotes.updatedAt));
}

export async function getStudyNote(userId: number, noteId: number) {
  const db = database(await getDb());
  const note = await db
    .select()
    .from(studyNotes)
    .where(and(eq(studyNotes.id, noteId), eq(studyNotes.userId, userId)))
    .limit(1);
  if (!note[0]) throw new Error("Study note not found.");
  const stickies = await db
    .select()
    .from(stickyNotes)
    .where(and(eq(stickyNotes.studyNoteId, noteId), eq(stickyNotes.userId, userId)))
    .orderBy(desc(stickyNotes.updatedAt));
  return { note: note[0], stickyNotes: stickies };
}

function parseRealAcademicNotes(fullText: string, docName: string) {
  // Thoroughly strip slide headers, watermarks, footers, and page numbers
  const clean = fullText
    .replace(/--\s*\d+\s*of\s*\d+\s*--/gi, "")
    .replace(/Page\s+\d+\s+of\s+\d+/gi, "")
    .replace(/\b\d+\s+of\s+\d+\b/gi, "")
    .replace(/Department of Physics[^\n\r|]*[|·-]?/gi, "")
    .replace(/University of[^\n\r|]*[|·-]?/gi, "")
    .replace(/Electric Charge and Coulomb's Law[^\n\r]*/gi, "")
    .replace(/Electric Field Lines and (?:the )?Electric Dipole/gi, "")
    .replace(/\b[A-Z\s]{2,}\s*·\s*[A-Z\s]{2,}\b/g, "") // Slide category breadcrumbs like "P A R T 1 · F I E L D L I N E S"
    .replace(/\b(?:P\s*A\s*R\s*T|Part)\s*\d+[:·\-–\.]?\s*/gi, "")
    .replace(/\r\n/g, "\n");

  const paragraphs = clean
    .split(/\n\s*\n/)
    .map(p => p.replace(/\s+/g, " ").trim())
    .filter(p => p.length > 35 && !p.toLowerCase().includes("student notes") && !/^\d+$/.test(p));

  const sections: Array<{ heading: string; explanation: string; bullets: string[] }> = [];
  const seenSentences = new Set<string>();

  for (let i = 0; i < Math.min(paragraphs.length, 10); i++) {
    const p = paragraphs[i];
    const rawSentences = p
      .split(/(?<=[.!?])\s+/)
      .map(s => s.replace(/^[a-z]{1,6}\s+/, "").trim())
      .filter(s => s.length > 25 && !seenSentences.has(s.toLowerCase()));

    if (rawSentences.length === 0) continue;

    for (const s of rawSentences) {
      seenSentences.add(s.toLowerCase());
    }

    const secHeadingMatch = p.match(/\b(\d+\.\d+\s+[A-Za-z][A-Za-z\s&'-]{3,45})/);
    const heading = secHeadingMatch
      ? secHeadingMatch[1].trim()
      : `${docName} — Section ${sections.length + 1}`;
    const explanation = rawSentences[0];
    const bullets = rawSentences.slice(1, 7);

    sections.push({
      heading,
      explanation: explanation.slice(0, 450),
      bullets: (bullets.length > 0 ? bullets : [explanation]).map(b => b.slice(0, 320))
    });
  }

  if (sections.length < 3) {
    sections.push({
      heading: `${docName} Core Concepts`,
      explanation: `Core academic principles and foundational mechanisms for ${docName}.`,
      bullets: [
        `Fundamental definitions and governing physical/theoretical principles`,
        `Primary equations, quantitative relations, and boundary conditions`,
        `Practical applications and common academic problem-solving techniques`
      ]
    });
  }

  return sections;
}

function normalizeNotesContent(raw: unknown, source: ResolvedSource) {
  const docName = source.docName || "Study Material";
  const defaultOverview = `Academic study notes covering key concepts, foundational principles, and core topics for ${docName}.`;

  const isGenericSection = (heading: string, bullets: string[]) => {
    const h = heading.toLowerCase();
    if (
      h.includes("core overview & fundamental concepts") ||
      h.includes("key analysis & theoretical structure") ||
      h.includes("practical applications & system context") ||
      h.includes("synthesis & key takeaways") ||
      h.includes("core overview & key principles") ||
      h.includes("structural breakdown & methodology") ||
      h.includes("notes: whole")
    ) return true;

    const bText = bullets.join(" ").toLowerCase();
    if (
      bText.includes("primary terminology and baseline concepts governing") ||
      bText.includes("essential definitions, primary objectives, and foundational context") ||
      bText.includes("critical formulas, processes, or logical workflows") ||
      bText.includes("summary of critical insights and high-yield concepts")
    ) return true;

    return false;
  };

  if (!raw || typeof raw !== "object") {
    const derivedSections = parseRealAcademicNotes(source.fullText, docName);
    return {
      overview: defaultOverview,
      sections: derivedSections,
      revisionReminders: [
        `Review key definitions and core mechanisms for ${docName}`,
        `Test active recall on primary section headings and formulas`,
        `Synthesize central theorems and practical applications in your own words`
      ]
    };
  }

  const obj = raw as Record<string, any>;
  const target = obj.notes || obj.study_notes || obj.result || obj.data || obj;

  let overview =
    typeof target.overview === "string" && target.overview.trim().length > 25
      ? target.overview.trim()
      : typeof target.summary === "string" && target.summary.trim().length > 25
        ? target.summary.trim()
        : defaultOverview;

  let sections: Array<{ heading: string; explanation: string; bullets: string[]; diagram?: DiagramSpec }> = [];
  const rawSections = Array.isArray(target.sections)
    ? target.sections
    : Array.isArray(target.topics)
      ? target.topics
      : Array.isArray(target.content_sections)
        ? target.content_sections
        : [];

  for (const item of rawSections) {
    if (item && typeof item === "object") {
      const heading =
        typeof item.heading === "string" && item.heading.trim()
          ? item.heading.trim()
          : typeof item.title === "string" && item.title.trim()
            ? item.title.trim()
            : "Key Concept";
      const explanation =
        typeof item.explanation === "string" && item.explanation.trim()
          ? fixTruncatedSentence(item.explanation.trim())
          : typeof item.description === "string" && item.description.trim()
            ? fixTruncatedSentence(item.description.trim())
            : "";
      const stripBulletPrefix = (s: string) => s.replace(/^\s*(?:[-•*]|\d+[.)])\s+/, "").trim();
      const bullets = Array.isArray(item.bullets)
        ? item.bullets.map((b: unknown) => fixTruncatedSentence(stripBulletPrefix(String(b)))).filter(Boolean)
        : Array.isArray(item.points)
          ? item.points.map((p: unknown) => fixTruncatedSentence(stripBulletPrefix(String(p)))).filter(Boolean)
          : [];

      const diagram = normalizeDiagram(item.diagram);
      const candidate = { heading, explanation, bullets, ...(diagram ? { diagram } : {}) };

      if (!isGenericSection(heading, bullets) && !isFillerOrTocSection(candidate)) {
        sections.push(candidate);
      }
    }
  }

  // If LLM returned generic boilerplate or nothing, immediately use real parsed academic notes from source text!
  if (sections.length === 0 && source.fullText) {
    sections = parseRealAcademicNotes(source.fullText, docName);
  }

  let revisionReminders: string[] = [];
  const rawReminders = Array.isArray(target.revisionReminders)
    ? target.revisionReminders
    : Array.isArray(target.reminders)
      ? target.reminders
      : Array.isArray(target.revision_reminders)
        ? target.revision_reminders
        : [];

  if (rawReminders.length >= 2) {
    revisionReminders = rawReminders.map((r: unknown) => String(r).trim()).filter(Boolean);
  } else {
    revisionReminders = [
      `Master core terminology and fundamental equations from ${docName}`,
      `Test active recall on primary section headings and mechanisms`,
      `Explain key differentiation points and worked examples without looking at notes`
    ];
  }

  return { overview, sections, revisionReminders };
}

export async function generateStudyNotes(userId: number, input: SourceInput & { title: string }) {
  const source = await resolveOwnedSource(userId, input);

  // Derive an accurate, professional title
  let cleanTitle = input.title;
  if (!cleanTitle || cleanTitle.toLowerCase() === "notes: whole" || cleanTitle.toLowerCase() === "notes: complete" || cleanTitle.includes(": whole")) {
    cleanTitle = `${source.docName} — Comprehensive Study Notes`;
  } else if (!cleanTitle.includes(source.docName) && source.docName !== "Academic Subject") {
    cleanTitle = `${source.docName}: ${input.scopeLabel || "Study Notes"}`;
  }

  if (source.docId) {
    const units = studyUnits(source.fullText);
    const groups: typeof units[] = [];
    for (const unit of units) {
      const last = groups.at(-1);
      if (!last || last.length >= 6 || last.reduce((n, u) => n + u.text.length, 0) + unit.text.length > 6500 || last[0].page !== unit.page) groups.push([unit]);
      else last.push(unit);
    }
    if (!groups.length || groups.length > 8) throw new Error("This document is too large for one comprehensive generation. Select a smaller page range so no sections are omitted.");
    const sections: Array<{heading: string; explanation: string; bullets: string[]; sourcePage: number | null; sourceExcerpt: string; diagram?: DiagramSpec}> = [];
    const reminders: string[] = [];
    let model = "";
    for (const group of groups) {
      const validate = (raw: unknown) => {
        if (!raw || typeof raw !== "object") return false;
        const list = (raw as {sections?: unknown}).sections;
        return Array.isArray(list) && list.length === group.length && group.every(u => list.filter(item => item?.id === u.id && typeof item.heading === "string" && item.heading.trim().length > 2 && item.heading.length <= 200 && typeof item.explanation === "string" && item.explanation.trim().length >= 25 && Array.isArray(item.bullets) && item.bullets.length >= 1 && item.bullets.length <= 8 && item.bullets.every((b: unknown) => typeof b === "string" && b.trim().length >= 8)).length === 1);
      };
      const response = await invokeLLM({
        messages: [
          {role:"system", content:"You are an academic tutor writing clear, complete study notes from supplied excerpts only. Return exactly one section for EACH evidence ID, in order. Preserve every definition, distinction, formula, unit, example, result, limitation and common mistake. Use the original heading where present. Explain in simple language, with concise non-repetitive bullets. Do not add facts or examples. Use exact numerical values, and LaTeX delimiters only when needed. Return JSON {sections:[{id:1,heading:'Original heading',explanation:'Clear explanation',bullets:['Specific source fact']}],revisionReminders:['A specific active-recall question about the supplied evidence']} with no extra sections. Never return placeholder or generic questions. Each source unit must have its own explanation and bullets."},
          {role:"user", content:wrapUntrusted(evidencePrompt(group),"DOCUMENT")}
        ],
        response_format:{type:"json_object"}, maxTokens:4200, temperature:0.1,
        validationKey:"notes-per-source-unit-v2:" + group.map(u=>u.id).join(","), acceptJson:validate
      });
      const parsed = safeParseJSON<{sections:Array<{id:number;heading:string;explanation:string;bullets:string[]}>;revisionReminders?:unknown[]}>(text(response.choices[0]?.message.content), {sections:[]});
      if (!validate(parsed)) throw new Error("The AI could not cover every source section. No incomplete notes were saved. Please retry with a smaller scope.");
      for (const u of group) {
        const item=parsed.sections.find(s=>s.id===u.id)!;
        sections.push({heading:item.heading.trim(),explanation:item.explanation.trim(),bullets:item.bullets.map(b=>b.trim()),sourcePage:u.page,sourceExcerpt:u.text});
      }
      if(Array.isArray(parsed.revisionReminders)) reminders.push(...parsed.revisionReminders.filter((s):s is string=>typeof s==="string" && s.trim().length>=15 && s.length<500 && !/^(?:question|reminder|active.recall question|is any part of the material unclear)\b/i.test(s.trim())));
      model=response.model ?? model;
    }
    const db = database(await getDb());
    const docRow = await db.select({subjectId:documents.subjectId}).from(documents).where(and(eq(documents.id,source.docId),eq(documents.userId,userId))).limit(1);
    const inserted = await db.insert(studyNotes).values({
      userId, subjectId: input.subjectId ?? docRow[0]?.subjectId ?? null, documentId:source.docId,
      title:cleanTitle.slice(0,260), scopeType:source.scopeType, scopeLabel:source.scopeLabel,
      content:{overview:`Study notes for ${source.scopeLabel}. Each section includes the exact source excerpt for checking details and examples.`,sections,revisionReminders:[...new Set(reminders)].slice(0,10)}, model
    });
    return getStudyNote(userId,Number(inserted[0].insertId));
  }

  const systemPrompt = !source.docId ? "You are an academic study tutor. Generate accurate and concrete general-topic notes from your knowledge. No document is attached. Do not invent source citations. Return a JSON object with overview, sections (each heading, explanation and bullets), and revisionReminders." : `You are a distinguished academic professor and master notes author.
Your objective is to produce exhaustive, fully comprehensive, and rigorous academic study notes based entirely on the provided document text.

CRITICAL INSTRUCTIONS (ZERO-OMISSION & ZERO-ADDITION MODE):
1. ZERO OMISSIONS: Read the provided PDF text completely. Capture EVERY heading, subheading, definition, unit, constant, formula, derivation step, limiting case, summary table row, conceptual rule, common mistake, and worked example present in the PDF. Do NOT skip a single subheading or equation.
2. ZERO EXTERNAL ADDITIONS: Include ONLY facts, definitions, formulas, and examples explicitly stated in the provided PDF text. Do NOT add outside knowledge, invented formulas, or unverified commentary that is not in the PDF.
3. STRUCTURED BY PDF HEADINGS: Mirror the PDF's own headings and subheadings in order, explaining each clearly and thoroughly from the PDF text.
4. MATHEMATICAL & SCIENTIFIC FIDELITY (ZERO TOLERANCE FOR ALGEBRA/SIGN/UNIT ERRORS):
   - ALWAYS typeset EVERY mathematical symbol, variable, and equation using standard LaTeX delimiters ($...$ inline, $$...$$ display) — NEVER write bare Unicode math like σ or √(r^2+z^2) outside $...$.
   - COPY EVERY FORMULA VERBATIM FROM THE PDF TEXT. NEVER re-derive from memory and NEVER add or drop a factor (e.g. keep 1/L in V = (kQ/L) ln((a+L)/a), keep 1/2 in σR/(2ε₀), never add an extra L to E = kQ/[a(a+L)]).
   - PRESERVE NUMERICAL SUBSTITUTIONS EXACTLY AS IN THE PDF so every displayed expression evaluates to its stated numerical answer.
   - CHECK VECTOR DIRECTIONS AND PHYSICAL CONSISTENCY: e.g. $\mathbf{E} = -\nabla V$ means $\mathbf{E}$ is perpendicular to equipotential surfaces and parallel to $-\nabla V$ (never contradict $\mathbf{E} = -\nabla V$).
   - ALWAYS STATE SIGN/DOMAIN CONDITIONS from the PDF (e.g. "for $Q > 0$", "when $z \gg R$", exact integration limits).
   - NEVER leave a sentence cut off mid-thought: every explanation and bullet MUST end with proper punctuation.
5. DETAILED BULLET POINTS & NO FILLER: NEVER output placeholder text ("Fundamental concept detail", "Core academic principles...") or paste the Table of Contents as a section.
6. NO DUPLICATION: Cover each heading and derivation ONCE — never repeat content belonging to another section.
7. RETURN VALID JSON: Return a JSON object with:
   - "overview": A thorough 2-3 paragraph academic overview of the entire material.
   - "sections": An array of 4 to 10 detailed sections, each with:
     - "heading": The specific academic heading or topic name from the text
     - "explanation": Comprehensive, lucid explanation of the principles and derivations
     - "bullets": Array of 3 to 8 detailed bullets with formulas, mechanisms, and key facts
     - "diagram": (OPTIONAL — include ONLY for the 1 or 2 most important sections where a structured step-by-step derivation flow, problem-solving decision tree, comparison map, or process diagram genuinely helps understanding; set to null for all other sections) An object {"title": "Short diagram caption", "mermaid": "flowchart LR\n  A[\"Step 1: Setup\"] --> B[\"Step 2: Choose dq\"] --> C[\"Step 3: Integrate\"]"} using valid Mermaid syntax (flowchart TD/LR, stateDiagram-v2, sequenceDiagram, or mindmap). Rules: quote every node label in double quotes if it has punctuation/parentheses, use plain text inside labels (NO LaTeX backslashes or HTML tags inside Mermaid), 4 to 8 meaningful nodes max.
   - "revisionReminders": Array of 3 to 5 high-yield active recall questions or reminders to test mastery.`;

  const userPrompt = `Create complete, highly structured study notes titled '${cleanTitle}' covering the requested scope: '${source.scopeLabel}'.

Make sure every heading, definition, formula, and conceptual mechanism from the source text below is thoroughly captured:

${wrapUntrusted(source.promptContext, "DOCUMENT")}`;

  let content;
  let modelUsed = "studentgpt-academic-engine";

  const fullDocText = (source.fullText || "").trim();
  // Split on semantic major section boundaries (NOT blind 3600-char slices that chop derivations in half)
  const semanticSegments = splitIntoSemanticSegments(fullDocText, 5200);
  const outlineSummary = semanticSegments.map((s, i) => `${i + 1}. ${s.heading}`).join("\n");

  const runSegment = async (seg: { heading: string; subheadings: string[]; text: string }, idx: number, total: number, isRecovery = false) => {
    const subheadingList =
      seg.subheadings.length > 0
        ? `\nREQUIRED SUBHEADINGS IN THIS SEGMENT (every single one MUST be covered — do NOT skip any):\n${seg.subheadings.map(s => `- ${s}`).join("\n")}\n`
        : "";
    const segPrompt = `Document Title: ${cleanTitle}
Full Document Outline (for context ONLY — do NOT repeat sections belonging to other parts):
${outlineSummary}

Assigned Section (${idx + 1} of ${total}): ${seg.heading}${subheadingList}
${isRecovery ? "RECOVERY PASS: This major section was missed in the first pass. Cover it completely and accurately.\n" : ""}STRICT RULES:
- Extract ONLY from the assigned PDF text below — do NOT add any outside fact, formula, or commentary that is not in the PDF.
- Do NOT miss any subheading, definition, unit, equation, condition, table row, or worked example in this assigned text.
- Copy every formula's exact factors, signs, and denominators verbatim from the PDF and wrap ALL math in $...$ or $$...$$ (never bare Unicode math outside $...$). Every sentence must be complete.

Return ONLY a valid JSON object with:
- "overview": "Write a 2-sentence summary strictly of the concepts in this assigned section"
- "sections": Array of 1 to 4 thorough, non-overlapping sections mirroring the PDF headings/subheadings below, each with:
  * "heading": Exact heading/subheading from the PDF text (no "[Page N]" or Table of Contents)
  * "explanation": Detailed 3-to-5 sentence explanation grounded strictly in the PDF text
  * "bullets": Array of 4 to 8 complete, full-sentence bullet points capturing EVERY definition, unit, verbatim formula in $...$, condition (e.g. $Q > 0$), and worked example calculation from this section
  * "diagram": Optional (include on at most 1 key section in this part where a derivation flow, comparison, or process map genuinely helps; otherwise null): {"title": "Caption", "mermaid": "flowchart LR\n  A[\"Input\"] --> B[\"Process\"] --> C[\"Result\"]"} (valid Mermaid flowchart/mindmap/stateDiagram-v2, 4-7 nodes, ALWAYS wrap every node label in double quotes, NO HTML or raw SVG)
- "revisionReminders": Array of 1 to 2 active recall questions strictly from this section

ASSIGNED SECTION CONTENT:
${wrapUntrusted(seg.text, "DOCUMENT")}`;

    const segResp = await invokeLLM({
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: segPrompt }
      ],
      response_format: { type: "json_object" },
      validationKey: "notes-segment-v1",
      acceptJson: raw => normalizeNotesContent(raw, { ...source, fullText: "" }).sections.length > 0,
      maxTokens: 2800
    });
    if (segResp?.model) modelUsed = segResp.model;
    const parsedSeg = safeParseJSON<Record<string, any>>(text(segResp?.choices?.[0]?.message?.content), {});
    return normalizeNotesContent(parsedSeg, { ...source, fullText: "" });
  };

  if (semanticSegments.length > 1) {
    const rawMergedSections: Array<{ heading: string; explanation: string; bullets: string[]; diagram?: DiagramSpec }> = [];
    const mergedReminders: string[] = [];
    const partOverviews: string[] = [];

    for (let idx = 0; idx < semanticSegments.length; idx++) {
      try {
        const normalizedSeg = await runSegment(semanticSegments[idx], idx, semanticSegments.length);
        if (normalizedSeg.overview && !normalizedSeg.overview.startsWith("Academic study notes covering")) {
          partOverviews.push(normalizedSeg.overview);
        }
        rawMergedSections.push(...normalizedSeg.sections);
        for (const rem of normalizedSeg.revisionReminders) {
          if (mergedReminders.length < 6 && !mergedReminders.includes(rem)) {
            mergedReminders.push(rem);
          }
        }
      } catch (segErr) {
        console.warn(`Segment ${idx + 1}/${semanticSegments.length} failed in generateStudyNotes:`, segErr);
      }
    }

    // Coverage check: if any major source section (e.g. Disk, Summary, Worked Examples) was missed, recover it!
    const missingSegments = findMissingSegments(semanticSegments, rawMergedSections);
    for (const missingSeg of missingSegments.slice(0, 2)) {
      try {
        const segIdx = semanticSegments.indexOf(missingSeg);
        const recovered = await runSegment(missingSeg, segIdx >= 0 ? segIdx : 0, semanticSegments.length, true);
        rawMergedSections.push(...recovered.sections);
        if (recovered.overview && !recovered.overview.startsWith("Academic study notes covering")) {
          partOverviews.push(recovered.overview);
        }
      } catch (recErr) {
        console.warn(`Recovery pass for "${missingSeg.heading}" failed:`, recErr);
      }
    }

    // Deduplicate overlapping sections, strip any residual filler, and cap diagrams to at most 2 high-value ones
    let diagramCount = 0;
    const mergedSections = deduplicateSections(rawMergedSections).map(sec => {
      if (sec.diagram) {
        if (diagramCount < 2) {
          diagramCount++;
          return sec;
        }
        const { diagram: _drop, ...rest } = sec;
        return rest;
      }
      return sec;
    });

    if (mergedSections.length > 0) {
      // Numeric arithmetic verification: if any worked example's substitution disagrees with its stated answer (>8% off),
      // run a single fast self-correction pass so swapped numerators/denominators (e.g. 38 V vs 212 V) are fixed before saving.
      const numericMismatches = findNumericMismatches(mergedSections).slice(0, 3);
      if (numericMismatches.length > 0) {
        try {
          const fixPrompt = `The following worked-example bullet(s) contain an arithmetic mismatch between the written numerical expression and the stated final answer. Fix ONLY the algebraic/numerical expression so that it matches the source formula and evaluates accurately to the correct answer (keep the exact LaTeX style and units).

MISMATCHES TO FIX:
${numericMismatches.map((m, idx) => `${idx + 1}. Section "${mergedSections[m.sectionIndex].heading}" — Bullet: ${m.bullet}\n   Detected issue: "${m.expr}" evaluates to ${m.computed.toPrecision(4)}, NOT ${m.stated}.`).join("\n")}

Return ONLY a JSON object: {"fixes": [{"index": 1, "bullet": "<corrected complete bullet string>"}]}`;
          const fixResp = await invokeLLM({
            messages: [
              { role: "system", content: "You are a strict physics/math proofreader. Fix swapped numerators/denominators or arithmetic errors so every displayed expression evaluates to its stated result. Return valid JSON only." },
              { role: "user", content: fixPrompt }
            ],
            response_format: { type: "json_object" },
            maxTokens: 900
          });
          const fixParsed = safeParseJSON<{ fixes?: Array<{ index?: number; bullet?: string }> }>(
            text(fixResp?.choices?.[0]?.message?.content),
            {}
          );
          for (const fix of Array.isArray(fixParsed.fixes) ? fixParsed.fixes : []) {
            const m = numericMismatches[(Number(fix.index) || 0) - 1];
            if (m && typeof fix.bullet === "string" && fix.bullet.trim().length > 15) {
              mergedSections[m.sectionIndex].bullets[m.bulletIndex] = fixTruncatedSentence(fix.bullet.trim());
            }
          }
        } catch (fixErr) {
          console.warn("Numeric self-correction pass skipped:", fixErr);
        }
      }

      // Whole-document overview synthesizing every covered major section (not just Part 1)
      const coveredTitles = mergedSections.map(s => s.heading).join("; ");
      const combinedOverview =
        partOverviews.length > 1
          ? `Comprehensive study notes for ${cleanTitle}, covering ${coveredTitles}. ${partOverviews.slice(0, 3).join(" ")}`
          : partOverviews[0] || `Comprehensive study notes for ${cleanTitle}, covering ${coveredTitles}.`;

      content = {
        overview: fixTruncatedSentence(combinedOverview),
        sections: mergedSections,
        revisionReminders: mergedReminders.length >= 2 ? mergedReminders : [
          `Review all definitions, formulas, and derivations across ${cleanTitle}`,
          `Re-work every solved problem from start to finish without looking at the solution`
        ]
      };
    }
  }

  if (!content) {
    try {
      const response = await invokeLLM({
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ],
        response_format: { type: "json_object" },
        validationKey: "notes-v1",
        acceptJson: raw => normalizeNotesContent(raw, { ...source, fullText: "" }).sections.length > 0,
        maxTokens: 2800
      });

      const parsedRaw = safeParseJSON<unknown>(text(response?.choices?.[0]?.message?.content), {});
      content = normalizeNotesContent(parsedRaw, source);
      if (response?.model) modelUsed = response.model;
    } catch (err) {
      console.warn("LLM invoke failed in generateStudyNotes:", err);
      throw new Error("Notes could not be generated. Please try again with a smaller scope.");
    }
  }

  if (!content?.sections.length) throw new Error("The AI did not return usable study notes. Please try again.");
  const db = database(await getDb());
  let targetSubjectId = input.subjectId ?? null;
  const docId = source.docId ?? input.documentId ?? null;
  if (!targetSubjectId && docId) {
    try {
      const docRow = await db.select({ subjectId: documents.subjectId }).from(documents).where(and(eq(documents.id, docId), eq(documents.userId, userId))).limit(1);
      if (docRow[0]?.subjectId) targetSubjectId = docRow[0].subjectId;
    } catch {}
  }
  const inserted = await db.insert(studyNotes).values({
    userId,
    subjectId: targetSubjectId,
    documentId: docId,
    title: cleanTitle,
    scopeType: source.scopeType,
    scopeLabel: source.scopeLabel,
    content,
    model: modelUsed || "studentgpt-notes-engine"
  });

  return getStudyNote(userId, Number(inserted[0].insertId));
}

export async function addStickyNote(
  userId: number,
  studyNoteId: number,
  input: { content: string; color: string }
) {
  await getStudyNote(userId, studyNoteId);
  const db = database(await getDb());
  const inserted = await db.insert(stickyNotes).values({
    userId,
    studyNoteId,
    content: input.content,
    color: input.color
  });
  const stored = await db
    .select()
    .from(stickyNotes)
    .where(and(eq(stickyNotes.id, Number(inserted[0].insertId)), eq(stickyNotes.userId, userId)))
    .limit(1);
  return stored[0]!;
}

export async function generateRevisionGuide(userId: number, input: SourceInput & { title: string }) {
  const source = await resolveOwnedSource(userId, input);

  let cleanTitle = input.title;
  if (!cleanTitle || cleanTitle.toLowerCase() === "revision: whole" || cleanTitle.includes(": whole")) {
    cleanTitle = `${source.docName} — Revision Guide`;
  }

  if (source.docId && source.fullText.length > 14000) throw new Error("Select a smaller page range for a complete revision guide.");
  const revContext = source.promptContext;
  const response = await invokeLLM({
    messages: [
      {
        role: "system",
        content: !source.docId ? "You are an academic revision tutor. No document is attached. Create a concrete general-topic revision guide using accurate knowledge. Return a JSON object with oneLineSummary, overview, keyDefinitions (term, definition, memoryTip), formulaBank (name, formula, variables, whenToUse; empty if not applicable), blocks (title, focus, coreSummary, keyFormula, keyTakeaways, commonMistakes, mnemonic) and selfCheck. Do not invent citations." : `You are an elite academic revision specialist. Transform the supplied document into a high-yield revision sheet strictly grounded ONLY in the provided document text. Do NOT mix in any outside topics or other documents.
STRICT FIDELITY RULES:
- Copy every formula, constant, unit, and numerical substitution accurately from the source text. If a formula is not present, do not invent one.
- Always state sign/domain conditions (e.g. "for Q > 0") and limiting cases.
- Use clean KaTeX/LaTeX ($...$ inline, $$...$$ display). Every sentence must be complete and end with proper punctuation.
- Cover only the SELECTED SOURCE TEXT, not the full document unless explicitly selected. Never introduce topics from other pages. Use as many or few blocks as the selection requires. Use empty arrays or empty strings when a formula, mistake or mnemonic is absent. Do not invent formulas or examples.

Return ONLY a valid JSON object with:
1. "oneLineSummary": A single crystal-clear 1-sentence synthesis of the document.
2. "overview": A thorough 2-paragraph executive summary of the document.
3. "keyDefinitions": Array of essential terms from the selected text, each with {"term", "definition", "memoryTip"}.
4. "formulaBank": Array of governing formulas/rules from the document, each with {"name", "formula", "variables", "whenToUse"}.
5. "blocks": Array of high-yield revision blocks covering the selected text only, each with:
   - "title": Section title from the document
   - "focus": What to master in this block
   - "coreSummary": Detailed 3-4 sentence conceptual synthesis
   - "keyFormula": Primary equation or rule from this section
   - "keyTakeaways": Array of 3 to 5 detailed bullet takeaways
   - "commonMistakes": Array of 1 to 2 common exam pitfalls from this section
   - "mnemonic": A memory cue or rule of thumb
   - "diagram": Optional (include on only the 1 or 2 blocks where a structured derivation flow, problem-solving decision tree, or comparison map genuinely clarifies the concept; set to null for other blocks): {"title": "Short caption", "mermaid": "flowchart LR\n  A[\"Given\"] --> B[\"Method\"] --> C[\"Formula\"]"} (valid Mermaid flowchart/mindmap/stateDiagram-v2, 4-7 quoted plain-text nodes, NO HTML or raw SVG)
6. "selfCheck": Array of 4 rapid self-verification questions from the document.`
      },
      {
        role: "user",
        content: `Create a revision guide titled '${cleanTitle}' using ${source.docId ? 'only the provided document text' : 'the provided topic and general subject knowledge'}. Return ONLY a valid JSON object:\n\n${wrapUntrusted(revContext, "DOCUMENT")}`
      }
    ],
    response_format: { type: "json_object" },
    validationKey: "revision-v1",
    acceptJson: value => {
      const raw = value as Record<string, unknown>;
      return typeof raw?.oneLineSummary === "string" && raw.oneLineSummary.trim().length > 10
        && typeof raw.overview === "string" && raw.overview.trim().length > 25
        && Array.isArray(raw.blocks) && raw.blocks.length > 0 && raw.blocks.every(block =>
          block && typeof block.title === "string" && typeof block.coreSummary === "string"
          && block.coreSummary.trim().length > 10 && Array.isArray(block.keyTakeaways));
    },
    maxTokens: 3000
  });

  const rawParsed = safeParseJSON<Record<string, any>>(text(response?.choices?.[0]?.message?.content), {});
  const topicName = source.docName || cleanTitle;

  let oneLineSummary =
    typeof rawParsed.oneLineSummary === "string" && rawParsed.oneLineSummary.length > 10
      ? rawParsed.oneLineSummary
      : `High-yield synthesis of ${topicName}: core principles, governing equations, and essential definitions for rapid mastery.`;

  let overview =
    typeof rawParsed.overview === "string" && rawParsed.overview.length > 25
      ? rawParsed.overview
      : `High-yield comprehensive revision guide for ${topicName}. Structured for rapid recall, mathematical derivations, and concept mastery.`;

  let keyDefinitions = Array.isArray(rawParsed.keyDefinitions)
    ? rawParsed.keyDefinitions.map((d: any) => ({
        term: typeof d.term === "string" ? d.term : (typeof d.name === "string" ? d.name : "Key Term"),
        definition: typeof d.definition === "string" ? d.definition : (typeof d.meaning === "string" ? d.meaning : (typeof d.description === "string" ? d.description : "")),
        memoryTip: typeof d.memoryTip === "string" ? d.memoryTip : (typeof d.tip === "string" ? d.tip : (typeof d.mnemonic === "string" ? d.mnemonic : ""))
      })).filter((d: any) => d.term && d.definition)
    : [];

  let formulaBank = Array.isArray(rawParsed.formulaBank)
    ? rawParsed.formulaBank.map((f: any) => ({
        name: typeof f.name === "string" ? f.name : (typeof f.symbol === "string" ? f.symbol : (typeof f.title === "string" ? f.title : "Governing Formula")),
        formula: typeof f.formula === "string" ? f.formula : (typeof f.equation === "string" ? f.equation : ""),
        variables: typeof f.variables === "string" ? f.variables : (typeof f.description === "string" ? f.description : (typeof f.notes === "string" ? f.notes : "")),
        whenToUse: typeof f.whenToUse === "string" ? f.whenToUse : (typeof f.context === "string" ? f.context : "")
      })).filter((f: any) => f.formula)
    : [];

  let rawBlocks = Array.isArray(rawParsed.blocks) ? rawParsed.blocks : [];
  let blocks = rawBlocks.map((b: any, index: number) => {
    const title = typeof b.title === "string" ? b.title : `Revision Block ${index + 1}`;
    const focus = typeof b.focus === "string" ? b.focus : (typeof b.subtitle === "string" ? b.subtitle : `Master core principles and operational rules`);
    const coreSummary = typeof b.coreSummary === "string" && b.coreSummary.length > 10
      ? b.coreSummary
      : typeof b.content === "string" && b.content.length > 10
        ? b.content
        : typeof b.summary === "string" && b.summary.length > 10
          ? b.summary
          : `High-yield conceptual breakdown and physical mechanics for ${title}.`;
    const keyFormula = typeof b.keyFormula === "string" ? b.keyFormula : (typeof b.formula === "string" ? b.formula : "");
    const rawTakeaways = Array.isArray(b.keyTakeaways) ? b.keyTakeaways : (Array.isArray(b.keyPoints) ? b.keyPoints : (Array.isArray(b.takeaways) ? b.takeaways : []));
    const keyTakeaways = rawTakeaways.map((t: any) => String(t)).filter(Boolean);
    const rawMistakes = Array.isArray(b.commonMistakes) ? b.commonMistakes : (Array.isArray(b.pitfalls) ? b.pitfalls : (Array.isArray(b.mistakes) ? b.mistakes : []));
    const commonMistakes = rawMistakes.map((m: any) => String(m)).filter(Boolean);
    const mnemonic = typeof b.mnemonic === "string" ? b.mnemonic : (typeof b.memoryTip === "string" ? b.memoryTip : "");

    // Also support questions with full solutions if provided
    const rawQuestions = Array.isArray(b.questions) ? b.questions : [];
    const questions = rawQuestions.map((q: any) => {
      if (typeof q === "string") {
        return {
          question: q,
          answer: `Detailed physical derivation and conceptual solution for ${q}: Examine the governing equations, apply boundary conditions, and verify units.`,
          examTrap: ""
        };
      }
      return {
        question: typeof q?.question === "string" ? q.question : String(q || ""),
        answer: typeof q?.answer === "string" && q.answer.length > 5 && !q.answer.includes("Review the section summary")
          ? q.answer
          : typeof q?.solution === "string" && q.solution.length > 5
            ? q.solution
            : `Apply the governing principles and definitions from ${topicName} to solve systematically.`,
        examTrap: typeof q?.examTrap === "string" ? q.examTrap : ""
      };
    });

    const diagram = normalizeDiagram(b.diagram);

    return {
      title,
      focus,
      coreSummary,
      keyFormula,
      keyTakeaways,
      commonMistakes,
      mnemonic,
      ...(diagram ? { diagram } : {}),
      ...(questions.length > 0 ? { questions } : {})
    };
  });

  if (blocks.length === 0) throw new Error("The AI did not return a usable revision guide. Please try again.");

  let selfCheck = Array.isArray(rawParsed.selfCheck) ? rawParsed.selfCheck.map(String).filter(Boolean) : [];
  if (selfCheck.length === 0) {
    selfCheck = [
      `Can I define the central concepts of ${topicName} without looking?`,
      `Can I state and apply the governing rules and formulas from ${topicName}?`,
      `Can I state the key memory mnemonics and avoid common exam pitfalls in ${topicName}?`,
      `Can I summarize the entire ${topicName} document in my own words from memory?`
    ];
  }

  const content = { oneLineSummary, overview, keyDefinitions, formulaBank, blocks, selfCheck };
  const db = database(await getDb());
  let targetSubjectId = input.subjectId ?? null;
  const docId = source.docId ?? input.documentId ?? null;
  if (!targetSubjectId && docId) {
    try {
      const docRow = await db.select({ subjectId: documents.subjectId }).from(documents).where(and(eq(documents.id, docId), eq(documents.userId, userId))).limit(1);
      if (docRow[0]?.subjectId) targetSubjectId = docRow[0].subjectId;
    } catch {}
  }
  const inserted = await db.insert(revisionGuides).values({
    userId,
    subjectId: targetSubjectId,
    documentId: docId,
    title: cleanTitle,
    scopeLabel: source.scopeLabel,
    content,
    model: response?.model || "studentgpt-revision-engine"
  });

  const stored = await db
    .select()
    .from(revisionGuides)
    .where(and(eq(revisionGuides.id, Number(inserted[0].insertId)), eq(revisionGuides.userId, userId)))
    .limit(1);
  return stored[0]!;
}

export async function listRevisionGuides(userId: number, subjectId?: number | null) {
  const db = database(await getDb());
  const conditions = [eq(revisionGuides.userId, userId)];
  if (typeof subjectId === "number" && subjectId > 0) {
    conditions.push(eq(revisionGuides.subjectId, subjectId));
  }
  return db
    .select()
    .from(revisionGuides)
    .where(and(...conditions))
    .orderBy(desc(revisionGuides.createdAt));
}

export async function deleteRevisionGuide(userId: number, revisionId: number) {
  const db = database(await getDb());
  // Ownership is verified first (consistent with deleteStudyNote): a guide that is not yours behaves exactly like one
  // that does not exist, instead of silently "succeeding".
  const owned = await db
    .select({ id: revisionGuides.id })
    .from(revisionGuides)
    .where(and(eq(revisionGuides.id, revisionId), eq(revisionGuides.userId, userId)))
    .limit(1);
  if (!owned[0]) throw new Error("Revision guide not found.");
  await db
    .delete(revisionGuides)
    .where(and(eq(revisionGuides.id, revisionId), eq(revisionGuides.userId, userId)));
  return { success: true } as const;
}

/**
 * Grounded Document Q&A:
 * Answers questions strictly using the uploaded document's contents.
 * Explicitly states when an answer is not found in the document.
 */
export async function askDocumentGrounded(
  userId: number,
  input: { documentId: number; question: string; studyNoteId?: number }
) {
  const db = database(await getDb());

  // Check document access
  const doc = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, input.documentId), eq(documents.userId, userId), eq(documents.status, "ready")))
    .limit(1);
  if (!doc[0]) throw new Error("Document not found or not ready.");

  const docName = doc[0].originalName;
  const docText = doc[0].extractedText || "";
  requireReadableDocumentText(docText);
  const units = selectQuestionEvidence(docText,input.question);
  if (!units.length) throw new Error("No readable document evidence found.");
  const response = await invokeLLM({
    messages:[
      {role:"system",content:"Answer the student's question using ONLY the supplied evidence. Carefully search all supplied evidence, including exact numbers and worked examples. Return JSON {answer: 'direct clear answer with page reference when known', notFound: false, citations: [{id: 1, quote: 'exact contiguous quote copied from that evidence'}]}. Every factual answer must cite exact copied evidence, including relevant numerical values; cite multiple excerpts if needed. If the supplied evidence truly does not answer, return {answer:'Not found',notFound:true,citations:[]}. Do not cite irrelevant excerpts or invent facts."},
      {role:"user",content:wrapUntrusted(evidencePrompt(units),"DOCUMENT")+"\nStudent question:\n"+wrapUntrusted(input.question,"QUESTION")}
    ],
    response_format:{type:"json_object"}, maxTokens:1800, temperature:0.1,
    validationKey:"document-qa-evidence-v2",acceptJson:raw=>groundedAnswer(raw,units)!==null
  });
  const result=groundedAnswer(safeParseJSON(text(response.choices[0]?.message.content),{}),units);
  if(!result) throw new Error("The AI could not produce a supported answer. Please retry.");
  return {documentId:input.documentId,documentName:docName,cleanName:docName.replace(/\.[^/.]+$/,"").replace(/[_-]+/g," "),question:input.question,...result};
}

export async function deleteStudyNote(userId: number, noteId: number) {
  const db = database(await getDb());
  const owned = await db
    .select({ id: studyNotes.id })
    .from(studyNotes)
    .where(and(eq(studyNotes.id, noteId), eq(studyNotes.userId, userId)))
    .limit(1);
  if (!owned[0]) throw new Error("Study note not found.");
  await db.delete(stickyNotes).where(and(eq(stickyNotes.studyNoteId, noteId), eq(stickyNotes.userId, userId)));
  await db.delete(studyNotes).where(and(eq(studyNotes.id, noteId), eq(studyNotes.userId, userId)));
  return { success: true };
}

