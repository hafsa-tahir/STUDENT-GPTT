/** Bounded retrieval from fixed public APIs. A retrieved record is not proof that the
 * full publication was read or independently verified. No model-generated links are used. */
export type ResearchReference = { id: string; title: string; url: string; evidence: string; kind?: "abstract" | "metadata" | "background" | "institutional_snippet" | "search_snippet"; year?: number; authors?: string; publisher?: string };
const plain = (v: unknown) => typeof v === "string" ? v.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() : "";
const metadataOnly = "Bibliographic metadata only; no abstract supplied.";

export function normalizeResearchReferences(payload: unknown): ResearchReference[] {
  const items = (payload as { message?: { items?: unknown[] } })?.message?.items;
  if (!Array.isArray(items)) return [];
  const refs: ResearchReference[] = [];
  const seen = new Set<string>();
  for (const raw of items.slice(0, 20)) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as { DOI?: unknown; title?: unknown; abstract?: unknown; issued?: { "date-parts"?: number[][] }; author?: Array<{ given?: unknown; family?: unknown }>; "container-title"?: unknown; publisher?: unknown };
    const doi = typeof item.DOI === "string" ? item.DOI.trim() : "";
    const title = Array.isArray(item.title) ? plain(item.title[0]).slice(0, 280) : "";
    if (!/^10\.\d{4,9}\/[\x21-\x7e]+$/.test(doi) || /[<>"'\\?#]/.test(doi) || doi.length > 250 || !title || seen.has(doi.toLowerCase())) continue;
    seen.add(doi.toLowerCase());
    const abstract = plain(item.abstract).slice(0, 1600);
    const year = item.issued?.["date-parts"]?.[0]?.[0];
    const authors = Array.isArray(item.author) ? item.author.slice(0, 4).map(a => [plain(a?.given), plain(a?.family)].filter(Boolean).join(" ")).filter(Boolean).join(", ").slice(0, 240) : "";
    const publisher = (Array.isArray(item["container-title"]) ? plain(item["container-title"][0]) : "") || plain(item.publisher);
    refs.push({ id: `R${refs.length + 1}`, title, url: `https://doi.org/${doi.split("/").map(encodeURIComponent).join("/")}`, evidence: abstract || metadataOnly, kind: abstract ? "abstract" : "metadata", ...(Number.isInteger(year) && year! > 0 ? { year } : {}), ...(authors ? { authors } : {}), ...(publisher ? { publisher: publisher.slice(0, 180) } : {}) });
  }
  return refs;
}

const stop = new Set(["the","and","for","with","what","how","does","about","from","into","of","in","to","a","an","on","is"]);
const terms = (s: string) => [...new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter(t => t.length >= 2 && !stop.has(t));
function relevance(topic: string, ref: ResearchReference) {
  const query = terms(topic);
  const title = ref.title.toLowerCase(), evidence = ref.evidence.toLowerCase();
  return query.length ? query.reduce((score, term) => score + (title.includes(term) ? 3 : evidence.includes(term) ? 1 : 0), 0) / query.length : 0;
}
export function hasTextEvidence(ref: ResearchReference) {
  return ref.kind !== "metadata" && ref.evidence !== metadataOnly && ref.evidence.length >= 40;
}

export function normalizeBackgroundReferences(payload: unknown): ResearchReference[] {
  const pages = (payload as { query?: { pages?: unknown[] } })?.query?.pages;
  if (!Array.isArray(pages)) return [];
  return pages.slice(0, 3).flatMap((raw: any, i) => {
    const title = plain(raw?.title).slice(0, 280), extract = plain(raw?.extract).slice(0, 1400), url = raw?.fullurl;
    if (!title || extract.length < 100 || typeof url !== "string" || !/^https:\/\/en\.wikipedia\.org\/wiki\//.test(url) || /may refer to:/i.test(extract)) return [];
    return [{ id: `W${i + 1}`, title, url, evidence: extract, kind: "background" as const, publisher: "English Wikipedia (tertiary reference, CC BY-SA)" }];
  });
}

async function crossref(topic: string, extra = "", filter?: string) {
  const query = new URLSearchParams({ "query.bibliographic": (topic + " " + extra).trim().slice(0, 300), rows: "7", select: "DOI,title,abstract,issued,author,container-title,publisher" });
  if (filter) query.set("filter", filter);
  try {
    const response = await fetch("https://api.crossref.org/works?" + query, { signal: AbortSignal.timeout(7000), headers: { Accept: "application/json", "User-Agent": "StudentGPT Research (https://student-gptt.vercel.app/)" } });
    return response.ok ? normalizeResearchReferences(await response.json()) : [];
  } catch { return []; }
}
async function background(topic: string) {
  const query = new URLSearchParams({ action: "query", generator: "search", gsrsearch: topic.slice(0, 220), gsrlimit: "3", gsrnamespace: "0", prop: "extracts|info", exintro: "1", explaintext: "1", exchars: "1400", exlimit: "3", inprop: "url", format: "json", formatversion: "2" });
  try {
    const response = await fetch("https://en.wikipedia.org/w/api.php?" + query, { signal: AbortSignal.timeout(7000), headers: { Accept: "application/json", "User-Agent": "StudentGPT Research (https://student-gptt.vercel.app/)" } });
    return response.ok ? normalizeBackgroundReferences(await response.json()) : [];
  } catch { return []; }
}

/** Different discovery queries deliberately seek background, history, reviews and recent evidence.
 * Prefer records with actual evidence, deduplicate DOI/URL and keep balanced coverage. */
export async function retrieveResearchReferences(topic: string): Promise<ResearchReference[]> {
  const year = new Date().getUTCFullYear();
  const batches = await Promise.all([
    crossref(topic, "review", "has-abstract:1"),
    crossref(topic, "history"),
    crossref(topic, "recent developments", `from-pub-date:${year - 4}-01-01,has-abstract:1`),
    crossref(topic, "limitations debate applications", "has-abstract:1"),
    background(topic),
  ]);
  const seen = new Set<string>(), selected: ResearchReference[] = [];
  // Round robin avoids letting the first query crowd out other areas.
  const ranked = batches.map(batch => batch.filter(ref => relevance(topic, ref) >= 0.5).sort((a, b) => (relevance(topic,b) + Number(hasTextEvidence(b))) - (relevance(topic,a) + Number(hasTextEvidence(a)))));
  for (let i = 0; i < 7; i++) {
    for (const batch of ranked) {
      const ref = batch[i];
      if (!ref || seen.has(ref.url.toLowerCase()) || selected.length >= 12) continue;
      seen.add(ref.url.toLowerCase());
      selected.push({ ...ref, id: `R${selected.length + 1}` });
    }
  }
  return selected;
}
export function validateReferenceMarkers(text: string, refs: ResearchReference[]): boolean {
  const known = new Set(refs.map(r => r.id));
  return [...text.matchAll(/\[(R\d+)\]/g)].every(match => known.has(match[1]));
}
export function validateEvidenceMarkers(text: string, refs: ResearchReference[]): boolean {
  const known = new Set(refs.filter(hasTextEvidence).map(r => r.id));
  return [...text.matchAll(/\[(R\d+)\]/g)].every(match => known.has(match[1]));
}
/** Keep only actual source text in the generation prompt. Preserve all retrieved
 * records separately for the bibliography, but never invite citations to metadata-only sources.
 * A bounded evidence pack also fits the context and rate limits of smaller fallback providers. */
export function selectResearchPromptEvidence(refs: ResearchReference[]): ResearchReference[] {
  const usable = refs.filter(hasTextEvidence);
  const academic = usable.filter(ref=>ref.kind==="abstract");
  const institutions = usable.filter(ref=>ref.kind==="institutional_snippet");
  const background = usable.filter(ref=>ref.kind==="background");
  const other = usable.filter(ref=>!["abstract","institutional_snippet","background"].includes(ref.kind??""));
  // Balance specific studies with explanatory institutional sources; context
  // must cover the subject, not just the most recent narrow research angle.
  const chosen = [...academic.slice(0,3), ...institutions.slice(0,2), ...background.slice(0,1)];
  for (const ref of [...institutions,...academic,...background,...other]) {
    if (chosen.length>=6) break;
    if (!chosen.some(item=>item.id===ref.id)) chosen.push(ref);
  }
  return chosen.slice(0,6).map(ref => ({
    ...ref, title: ref.title.slice(0, 180), authors: ref.authors?.slice(0, 120), evidence: ref.evidence.slice(0, 650),
  }));
}
export function referenceContext(refs: ResearchReference[]) {
  const selected = selectResearchPromptEvidence(refs);
  return selected.length
    ? selected.map(r => `[${r.id}] ${r.title} (${r.kind ?? "retrieved record"}${r.year ? ", "+r.year : ""})\n${r.evidence}`).join("\n\n")
    : "No source text available. Do not use citation markers or assert specific unsupported historical/current facts.";
}
