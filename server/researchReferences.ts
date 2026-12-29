/** Retrieve bibliographic records from Crossref's fixed public API. No generated URLs,
 * no access to private networks, no claim that metadata is a full-text verification. */
export type ResearchReference = {id:string;title:string;url:string;evidence:string};
const plain=(v:unknown)=>typeof v==="string"?v.replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim():"";
export function normalizeResearchReferences(payload: unknown): ResearchReference[] {
  const items=(payload as {message?:{items?:unknown[]}})?.message?.items;
  if(!Array.isArray(items)) return [];
  const refs:ResearchReference[]=[];
  const seen=new Set<string>();
  for(const raw of items.slice(0,12)){
    if(!raw||typeof raw!=="object") continue;
    const item=raw as {DOI?:unknown;title?:unknown;abstract?:unknown};
    const doi=typeof item.DOI==="string"?item.DOI.trim():"";
    const title=Array.isArray(item.title)?plain(item.title[0]).slice(0,280):"";
    if(!/^10\.\d{4,9}\/[\x21-\x7e]+$/.test(doi)||/[<>"'\\?#]/.test(doi)||doi.length>250||!title||seen.has(doi.toLowerCase())) continue;
    seen.add(doi.toLowerCase());
    const abstract=plain(item.abstract).slice(0,1600);
    refs.push({id:`R${refs.length+1}`,title,url:`https://doi.org/${doi.split("/").map(encodeURIComponent).join("/")}`,evidence:abstract||"Bibliographic metadata only; no abstract supplied."});
    if(refs.length===5) break;
  }
  return refs;
}
export async function retrieveResearchReferences(topic:string):Promise<ResearchReference[]> {
  try {
    const query=new URLSearchParams({"query.bibliographic":topic.slice(0,220),rows:"5",select:"DOI,title,abstract"});
    const response=await fetch("https://api.crossref.org/works?"+query,{signal:AbortSignal.timeout(7000),headers:{Accept:"application/json"}});
    return response.ok?normalizeResearchReferences(await response.json()):[];
  } catch { return []; }
}
export function validateReferenceMarkers(text:string,refs:ResearchReference[]):boolean {
  const known=new Set(refs.map(r=>r.id));
  return [...text.matchAll(/\[(R\d+)\]/g)].every(match=>known.has(match[1]));
}
export function referenceContext(refs:ResearchReference[]) {
  return refs.map(r=>`[${r.id}] ${r.title}\n${r.evidence}`).join("\n\n");
}
