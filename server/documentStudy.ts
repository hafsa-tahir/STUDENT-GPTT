import { indexedPages, requireReadableDocumentText, selectPageRange } from "../shared/documentIntegrity";

export type StudyUnit = { id: number; page: number | null; text: string };
const visualMarker = "\n\n[Visual Diagrams, Figures & Slide Analysis]";
const normalized = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

/** Split on explicit headings and identifiable subsections, keeping the unmodified text of each unit. */
export function studyUnits(text: string): StudyUnit[] {
  const pages = indexedPages(text);
  const source: Array<{page:number|null;text:string}> = pages.length ? [...pages] : [{ page: null, text }];
  // Visual summaries need their own unit so no unlocated OCR is attributed to a page.
  if (pages.length && text.includes(visualMarker)) source.push({ page: null, text: text.split(visualMarker)[1] });
  const units: StudyUnit[] = [];
  for (const page of source) {
    const pieces = page.text.split(/(?=(?:^|\s)(?:\d{1,2}\.\d{1,2}\s+[A-Z]|Worked example:|Common mistake\b))/gi);
    // Do not split off a document title/header as a standalone tiny unit.
    let pending = "";
    for (const piece of pieces) {
      const part = piece.trim();
      if (!part) continue;
      if (part.length < 100 && !pending) { pending = part; continue; }
      const combined = [pending, part].filter(Boolean).join("\n");
      pending = "";
      for (let offset = 0; offset < combined.length;) {
        let end = Math.min(combined.length, offset + 4200);
        if (end < combined.length) {
          const boundary = combined.lastIndexOf(" ", end);
          if (boundary > offset + 3000) end = boundary;
        }
        units.push({ id: units.length + 1, page: page.page, text: combined.slice(offset, end).trim() });
        offset = end;
      }
    }
    if (pending) {
      const last = units.at(-1);
      if (last && last.page === page.page) last.text += "\n" + pending;
      else units.push({ id: units.length + 1, page: page.page, text: pending });
    }
  }
  return units;
}

export function selectDocumentScope(text: string, scope: string, label: string): string {
  requireReadableDocumentText(text);
  if (scope === "document") return text;
  if (scope === "range") return selectPageRange(text, label);
  const search = normalized(label);
  if (search.length < 2 && !/^\d$/.test(search)) throw new Error("Enter an exact heading or topic from the document.");
  const pages = indexedPages(text);
  // For chapter/section selection require a heading match, not a mention in another chapter.
  const source = pages.length ? pages : [{ page: null, text: text.split(visualMarker)[0] }];
  if (scope === "chapter" || scope === "section") {
    const matches: Array<{page: number | null; text: string}> = [];
    const explicitNumber = /^(?:(?:chapter|section)\s+)?(\d+(?:\.\d+)*)[.:]?$/i.exec(search)?.[1];
    const boundaries = /(?:^|\n|\s)(?:(?:chapter|section|unit|lecture|module)\s+)?(\d{1,2}(?:\.\d{1,2})*)[.)]?\s+(?=[A-Z])/g;
    for (const p of source) {
      const headings = [...p.text.matchAll(boundaries)];
      for (let i=0;i<headings.length;i++) {
        const h = headings[i], number = h[1];
        // Ignore numbers in examples; a heading must be a numbered subsection or chapter label/line.
        if (!number.includes(".") && !/^\s*(?:chapter|section|unit|lecture|module)\s+/i.test(h[0]) && h.index !== 0 && !h[0].startsWith("\n") && !/\d\./.test(h[0])) continue;
        const next = headings.slice(i+1).find(n => scope === "section" || !n[1].startsWith(number + "."));
        const end = next?.index ?? p.text.length;
        const headingStart = p.text.slice(h.index!, Math.min(end, h.index! + 140)).trimStart().split("\n")[0];
        if ((explicitNumber && number === explicitNumber) || (!explicitNumber && (normalized(headingStart).startsWith(search) || normalized(headingStart.replace(/^(?:(?:chapter|section|unit|lecture|module)\s+)?\d+(?:\.\d+)*[.)]?\s+/i,"")).startsWith(search)))) {
          matches.push({page:p.page,text:p.text.slice(h.index!,end).trim()});
        }
      }
      // Exact plain line heading for unnumbered documents with retained line breaks.
      if (!explicitNumber && !matches.some(m=>m.page===p.page)) {
        const lines=p.text.split("\n");
        const idx=lines.findIndex(l=>normalized(l)===search);
        if(idx>=0) {
          const end=lines.findIndex((l,i)=>i>idx+1 && !l.trim());
          if(end>idx) matches.push({page:p.page,text:lines.slice(idx,end).join("\n")});
          else if(idx===0 && lines.length>1) matches.push({page:p.page,text: p.text});
        }
      }
    }
    if (matches.length !== 1) throw new Error("The exact chapter or section could not be identified unambiguously. Select a page range or re-upload a text PDF.");
    return (matches[0].page ? `[Page ${matches[0].page}]\n` : "") + matches[0].text;
  }
  const matches = studyUnits(text).filter(unit => normalized(unit.text).includes(search));
  if (!matches.length) throw new Error("The requested topic was not found in the selected document.");
  const grouped = new Map<number | null,string[]>();
  for (const unit of matches) grouped.set(unit.page,[...(grouped.get(unit.page)??[]),unit.text]);
  return [...grouped].map(([page,parts]) => (page ? `[Page ${page}]\n` : "")+parts.join("\n\n")).join("\n\n");
}

const stop = new Set("what which where when who how why does did the from this that with about according please source document page example worked give tell calculate mentioned".split(" "));
const terms = (s: string) => [...new Set(normalized(s).match(/[\p{L}\p{N}]+(?:[./-][\p{L}\p{N}]+)*/gu) ?? [])].filter(t=>t.length>1&&!stop.has(t));

/** Small PDFs receive all their evidence; larger ones receive the highest-scoring adjacent evidence, never arbitrary opening chunks. */
export function selectQuestionEvidence(text: string, question: string, maxChars = 14000): StudyUnit[] {
  const units = studyUnits(text);
  const requested = /\b(?:page|p\.)\s*(\d+)\b/i.exec(question);
  const page = requested ? Number(requested[1]) : null;
  const candidates = page ? units.filter(u=>u.page===page) : units;
  const q = terms(question);
  const ranked = candidates.map(u => {
    const content = new Set(terms(u.text));
    return {u, score:q.reduce((n,t)=> n+(content.has(t)? (/[0-9]/.test(t)?3:1):0),0)};
  }).sort((a,b)=>b.score-a.score || a.u.id-b.u.id);
  if (candidates.reduce((total,u)=>total+u.text.length+80,0)<=maxChars) return ranked.map(r=>r.u);
  const selected: StudyUnit[]=[];
  let remaining=maxChars;
  for(const {u} of ranked) if(u.text.length+80<=remaining){ selected.push(u); remaining-=u.text.length+80; }
  return selected;
}

export function evidencePrompt(units: StudyUnit[]) {
  return units.map(u=>`[Evidence ${u.id}${u.page ? `, page ${u.page}` : ""}]\n${u.text}`).join("\n\n");
}

export function groundedAnswer(raw: unknown, units: StudyUnit[]) {
  if (!raw || typeof raw!=="object") return null;
  const value=raw as {answer?:unknown; citations?:unknown; notFound?:unknown};
  if(typeof value.answer!=="string" || !value.answer.trim() || value.answer.length>10000 || !Array.isArray(value.citations)) return null;
  if(value.notFound===true && value.citations.length===0) return {answer:"The supplied document evidence does not answer this question.", relevantSnippets:[]};
  if(value.notFound!==false || !value.citations.length || value.citations.length>6) return null;
  const relevantSnippets=[];
  for(const c of value.citations){
    const unit=units.find(u=>u.id===c?.id);
    if(!unit || typeof c?.quote!=="string" || c.quote.trim().length<12 || c.quote.length>1100 || !normalized(unit.text).includes(normalized(c.quote))) return null;
    relevantSnippets.push({chunkIndex:unit.id-1,preview:c.quote.trim(),page:unit.page});
  }
  return {answer:value.answer.trim(), relevantSnippets};
}
