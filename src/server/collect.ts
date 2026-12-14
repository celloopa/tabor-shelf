import { createHash } from "node:crypto";
import type { ResearchPageBody } from "../generated/types.ts";
import { ShelfError, normalizeUrl, type Actor, type Shelf } from "../store/index.ts";
import { localMediaId } from "../store/media.ts";
import { articleSource, articleViews } from "./articles.ts";
import { Wiki } from "./wiki.ts";
import { citation } from "./reader.ts";

export type Proposal = {
  title: string; text: string; sources: string[]; inventory: { id: string; page: boolean; label: string; reason: string; excerpt: string }[];
  coverage: string[]; images: { id: string; caption: string }[]; revision: string;
};
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const words = (s: string) => " " + s.normalize("NFKC").toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu," ").trim() + " ";
const topics = [
  { names: ["3d modeling","3d modelling","3d models"], hints: ["blender","mesh modeling","sculpting","gltf","retopology"], task: "Build and export a model" },
  { names: ["web game dev","web game development","web games","browser games"], hints: ["three.js","webgl","webgpu","babylon.js","playcanvas","browser game","phaser"], task: "Run a game in the browser" },
  { names: ["raea","r.a.e.a."], hints: [], task: "RAEA" },
];

function parse(request: string) {
  if (!request.trim() || request.length > 500) throw new ShelfError("invalid","Describe the topics in up to 500 characters.");
  const q = request.replace(/^.*?\b(?:resources|references|saves|research|links|articles)\s+(?:on|about|for)\s+/i,"")
    .replace(/^collect\s+/i,"").replace(/\s+into\s+.*$/i,"").replace(/[.?!]+$/,"");
  const groups = q.split(/\s+including\s+/i);
  const terms = groups.flatMap((group,i) => group.split(/,|\s+(?:and|&|\+)\s+/i).map(t => t.trim()).filter(t => words(t).trim()).map(name => {
    const match = topics.find(topic => topic.names.some(n => words(n) === words(name)));
    const aliases = (match ? [...match.names,...match.hints] : [name]).map(words);
    return { name, required: i > 0, task: match?.task ?? name, hits: 0, included: 0,
      matches: (hay: string) => aliases.some(a => hay.includes(a)) };
  }));
  if (!terms.length || terms.length > 12) throw new ShelfError("invalid","Choose between one and twelve topics.");
  return terms;
}

function pictures(shelf: Shelf, id: string, base: string) {
  if (!base) return [];
  const row = shelf.db.prepare("SELECT images,doc,type,key_name FROM pages WHERE id=?").get(id);
  if (!row) return [];
  const body: ResearchPageBody | undefined = row.type === "research" ? JSON.parse(String(row.doc)) : undefined;
  const refs: { image: string; caption: string }[] = body ? [...(body.cover ? [body.cover] : []), ...body.figures ?? []] :
    (JSON.parse(String(row.images)) as string[]).map(image => ({ image, caption: "Article figure" }));
  return refs.flatMap(ref => {
    const media = localMediaId(ref.image,[base]);
    return media && shelf.db.prepare("SELECT 1 FROM page_media WHERE key_name=? AND id=?").get(String(row.key_name),media)
      ? [{ id: media, caption: ref.caption }] : [];
  });
}

export function propose(shelf: Shelf, actor: Actor, id: string, request: string, base: string): Proposal {
  const db = shelf.db;
  const privateHost = base ? new URL(base).hostname : "";
  const inventory: Proposal["inventory"] = [], coverage: string[] = [], images: Proposal["images"] = [];
  const sources: string[] = [];
  if (!request) {
    const original = articleSource(shelf,actor,id);
    if (!original) throw new ShelfError("not-found","Article unavailable.");
    const edition = articleViews(shelf,actor,[id]).get(id);
    const title = edition?.title ?? original.title;
    const text = (edition?.markdown ?? original.text).replace(/!\[[^\]]*\]\([^)]+\)/g,"").replace(/https?:\/\/[^\s)]+/g, raw => {
      const url = citation(raw,privateHost);
      if (!url) return "[link removed]";
      if (!sources.includes(url)) sources.push(url);
      return "[" + (sources.indexOf(url)+1) + "]";
    });
    return { title, text, sources, inventory, coverage, images: pictures(shelf,id,base), revision: digest([original.revision,edition]) };
  }

  const terms = parse(request);
  const related = new Map<string,string[]>();
  const { pages, sources: targets } = new Wiki(shelf).view(actor);
  for (const page of pages.values()) {
    for (const link of page.links) {
      const target = targets.get(link.target);
      if (target) related.set(target.id,[...related.get(target.id) ?? [],page.name,...page.aliases]);
    }
  }
  const sections = new Map<string,string[]>(), seen = new Set<string>(), versions: string[] = [];
  // Iterate every record, including those beyond the search API's first page. Only matching rows enter the inventory.
  const rows = db.prepare(`SELECT id,title,url,text,description,state,visibility,NULL AS doc,NULL AS answer,kind,seq,cls_topics FROM items
    UNION ALL SELECT id,title,NULL,body,NULL,CASE WHEN type='research' AND NOT EXISTS
      (SELECT 1 FROM page_references WHERE page_id=pages.id) THEN 'unfiled' ELSE 'kept' END,visibility,doc,answer,type,NULL,NULL
    FROM pages WHERE type IN ('research','report') ORDER BY id`);
  const notes = db.prepare(`SELECT text AS note FROM article_contributions WHERE source_id=?
    UNION ALL SELECT note FROM savers WHERE item_seq=? UNION ALL SELECT note FROM tags WHERE item_seq=?`);
  const withheld = db.prepare("SELECT 1 FROM intake_changes WHERE item_id=? AND action='withheld' AND disturbed=0 AND undone_at IS NULL");
  for (const r of rows.iterate()) {
    const key = String(r.id);
    const doc: ResearchPageBody | undefined = r.doc ? JSON.parse(String(r.doc)) : undefined;
    const details = [related.get(key)?.join(" "),r.cls_topics,r.title,r.url,r.text,r.description,r.answer,JSON.stringify(doc?.findings),JSON.stringify(doc?.sources)].join(" ");
    const additions = notes.all(key,r.seq!,r.seq!).map(n => n.note).join(" ");
    const hay = words(details + " " + additions);
    const matches = terms.filter(t => t.matches(hay));
    if (!matches.length) continue;
    matches.forEach(t => t.hits++);
    versions.push(digest([r,additions]));
    const label = String(r.title || r.url || r.text || key).slice(0,150);
    const entry = { id:key, page:r.seq === null, label, reason:"", excerpt:"" };
    inventory.push(entry);
    const full = words(details);
    const subject = matches.find(t => t.matches(full));
    const held = r.state === "tossed" || withheld.get(key) ? "Removed or withheld" :
      r.state === "unfiled" ? "Unfiled or withdrawn study" : r.visibility !== "shared" ? "Private page or save" :
      !subject ? "Match in a note only" : "";
    const warning = /\b(?:conflict|contradict\w*|withdrawn|superseded|retracted|disputed|outdated)\b/i.test(details + " " + additions);
    const why = [held,warning ? "Check conflicting or outdated evidence" : ""].filter(Boolean).join(" · ");
    if (held !== "Removed or withheld") {
      const finding = doc?.findings.find(f => matches.some(t => t.matches(words(f.claim+" "+f.evidence))));
      entry.excerpt = String(finding?.claim || r.answer || r.description || r.text || "").slice(0,350);
    }
    const hits = matches.map(t => t.name).join(", ");
    if (why || !subject) {
      entry.reason = hits + " · " + why;
      continue;
    }
    const refs = r.url ? [{ url:String(r.url), title:String(r.title || r.host || new URL(String(r.url)).hostname) }] : doc?.sources ?? [];
    const used: number[] = [];
    for (const ref of refs) {
      const url = citation(ref.url,privateHost);
      if (!url) continue;
      let canonical: string;
      try { canonical = normalizeUrl(url).key; } catch { continue; }
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      used.push(sources.push(url));
      const section = sections.get(subject.task) ?? [];
      const finding = doc?.findings.find(f => f.source !== undefined && doc.sources?.[f.source]?.url === ref.url);
      const context = finding?.claim ?? r.description ?? ref.title;
      const label = ref.title === context ? new URL(url).hostname : ref.title;
      const excerpt = String(context).replace(/https?:\/\/[^\s)]+/g,"").trim();
      section.push(`${label} [${sources.length}]${excerpt && excerpt !== label ? "\n" + excerpt.slice(0,350) : ""}`);
      sections.set(subject.task,section);
    }
    entry.reason = hits + " · " + (used.length ? "Sources " + used.join(", ") : refs.length ? "Duplicate or restricted URL" : "No public citation");
    if (used.length) {
      matches.filter(t => t.matches(full)).forEach(t => t.included++);
      images.push(...pictures(shelf,key,base));
    }
  }
  for (const t of terms) coverage.push(`${t.required ? "Required · " : ""}${t.name} · ${t.hits} ${t.hits === 1 ? "match" : "matches"}, ${t.included} included${t.required && !t.included ? " · Missing from draft" : ""}`);
  const title = terms.filter(t => t.included).map(t => t.name).join(" · ").slice(0,200) || "New collection";
  const text = [...sections].map(([name,lines]) => "## "+name+"\n"+lines.join("\n\n")).join("\n\n");
  return { title, text, sources, inventory, coverage, images, revision:digest([versions,inventory,sources,images]) };
}
