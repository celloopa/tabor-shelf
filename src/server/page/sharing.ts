import sharp from "sharp";
import { ShelfError, type Shelf } from "../../store/index.ts";
import { propose, type Proposal } from "../collect.ts";
import { citation, checkCopy, readerHtml, shareOrigin, type Snapshot } from "../reader.ts";
import { esc } from "./html.ts";
import { button, hidden, layout } from "./render.ts";
import { newToken, type Session } from "./sessions.ts";

type State = { id: string; request: string; draft: string; nonce: string; token: string | null; review: string | null };
const stale = () => new ShelfError("conflict","The draft or its sources changed. Reopen it and refresh before sharing.");

export class Sharing {
  origin: string;
  shelf: Shelf;
  base: string;
  address: string;
  constructor(shelf: Shelf, base: string, address = "", origin = "") {
    this.shelf = shelf;
    this.base = base;
    this.address = address;
    this.origin = shareOrigin(origin,address);
  }

  owner(s: Session | null): s is Session {
    return !!s && s.actor.handle === this.shelf.ownerHandle && s.actor.scopes.includes("shelf:owner") &&
      !this.shelf.workers.bound(s.actor.keyName) && this.shelf.accessLevel(s.actor) === "write";
  }

  homeContent(s: Session): { title: string; body: string } {
    const list = this.shelf.db.prepare("SELECT id, json_extract(draft,'$.title') AS title,token IS NOT NULL AS live FROM publications ORDER BY rowid DESC").all();
    return {
      title: "Collect",
      body: `<div class="report sharing"><nav class="page-actions" aria-label="Page actions"><a class="quiet-link" href="${esc(this.base)}/">Back to Wiki</a></nav>
<h1>Collect references</h1><form method="post">${hidden("csrf",s.csrf)}
<label>What should the article cover?<textarea required name="request" rows="3" maxlength="500" placeholder="Collect my resources on illustration and animation including Blender into one article"></textarea></label>
<p class="muted">Separate topics with commas. Use “including” for anything you want checked by name.</p>
${button("primary","Create private draft")}</form>
<h2>Your articles</h2>${list.map(r => `<p class="sharing-row"><a href="${esc(this.base)}/publish/${esc(r.id)}">${esc(r.title)}</a> · <span class="badge">${r.live ? "Shared" : "Private draft"}</span></p>`).join("") || `<p class="muted">Drafts and shared links will appear here.</p>`}</div>`,
    };
  }

  home(s: Session) {
    const { title, body } = this.homeContent(s);
    return layout(`${title} · Tabor`, `<main>${body}</main>`, { base: this.base });
  }

  create(s: Session, request: string) {
    if (!request.trim()) throw new ShelfError("invalid","Enter a topic.");
    const id = "c-"+newToken();
    const draft = propose(this.shelf,s.actor,id,request,this.address);
    this.shelf.db.prepare("INSERT INTO publications(id,request,draft,nonce) VALUES(?,?,?,?)").run(id,request,JSON.stringify(draft),newToken());
    return id;
  }

  state(id: string) {
    return this.shelf.db.prepare("SELECT id,request,draft,nonce,token,review FROM publications WHERE id=?").get(id) as State | undefined;
  }

  previewDocument(id: string): string | null {
    const row = this.state(id);
    if (!row?.review) return null;
    try {
      return readerHtml(JSON.parse(row.review) as Snapshot);
    } catch {
      return null;
    }
  }

  editorContent(s: Session, id: string, preview?: { nonce: string; revision: string; live: boolean }): { title: string; body: string } {
    const row = this.state(id);
    const d: Proposal = row ? JSON.parse(row.draft) : propose(this.shelf,s.actor,id,"",this.address);
    const nonce = preview?.nonce ?? row?.nonce ?? "";
    const revision = preview?.revision ?? d.revision;
    const form = (action:string) => `<form method="post">${hidden("csrf",s.csrf)}${hidden("action",action)}${hidden("nonce",nonce)}${hidden("revision",revision)}`;
    const inventory = d.inventory.map(r => `<li><a href="${esc(this.base)}/${r.page ? "p/" : "?item="}${esc(r.id)}" target="_blank" rel="noopener">${esc(r.label)}</a> · ${esc(r.reason)}${r.excerpt ? `<p>${esc(r.excerpt)}</p>` : ""}</li>`).join("");
    const previewSection = preview ? `<section class="sharing-preview" aria-labelledby="preview-heading">
<div class="sharing-preview-head"><h2 id="preview-heading">Signed-out preview</h2><a class="quiet-link" href="${esc(this.base)}/publish/${esc(id)}">Edit draft</a></div>
<p class="muted">Anyone with the link can read and forward this version. Public preview stays isolated below.</p>
<iframe class="sharing-preview-frame" src="${esc(this.base)}/publish/${esc(id)}/preview" title="Signed-out reader preview" sandbox="" referrerpolicy="no-referrer"></iframe>
${this.origin ? `${form("publish")}<label class="sharing-rights"><input required type="checkbox" name="rights" value="yes"> <span>I checked the text, sources and images and have permission to share them.</span></label>
${button("primary", preview.live ? "Update shared version" : "Make public", { attrs: ' data-action="publish" data-action-kind="irreversible"' })}</form>` : `<p class="muted">Public links are off on this shelf. Your draft is saved.</p>`}
</section>` : "";
    return {
      title: "Review article",
      body: `<div class="report sharing"><nav class="page-actions" aria-label="Page actions"><a class="quiet-link" href="${esc(this.base)}/collect">All drafts and links</a></nav>
<h1>${row?.token ? "Shared article" : "Private draft"}</h1>
${previewSection}
${row?.token ? `<p>Anyone with this link can read and forward the last version you shared. Revoking it stops future visits. People may have saved copies.</p>
${this.origin ? `<div class="sharing-link-row"><input aria-label="Public link" id="public-link" readonly value="${esc(this.origin)}/s/${row.token}">${button("secondary","Copy link",{type:"button",attrs:' id="copy-public-link"'})}</div>` : ""}
<details class="confirm-action"><summary class="kit-button" data-style="secondary" data-size="touch">Revoke link</summary><div class="confirm-box"><p class="muted">Stop future visits to this public link?</p>${form("revoke")}${button("secondary","Confirm revoke",{attrs:' data-action="revoke" data-action-kind="irreversible"'})}</form></div></details>` : ""}
${row?.request ? `<h2>Source review</h2><p>${esc(row.request)}</p>${d.coverage.map(t => `<p>${esc(t)}</p>`).join("")}
<details><summary>${d.inventory.length} matches · private inventory</summary><ol>${inventory}</ol></details>
<p class="muted">Check the sources for disagreements and missing topics. Only the article below can be shared.</p>` : ""}
${row ? `<details class="confirm-action"><summary class="kit-button" data-style="secondary" data-size="touch">Refresh and replace draft</summary><div class="confirm-box"><p class="muted">This replaces your draft edits and leaves any shared copy alone.</p>${form("refresh")}${button("secondary","Confirm replace draft",{attrs:' data-action="refresh" data-action-kind="irreversible"'})}</form></div></details>` : ""}
${form("preview")}<label>Title<input name="title" required maxlength="200" value="${esc(d.title)}"></label>
<label>Article<textarea name="text" rows="16" required>${esc(d.text)}</textarea></label>
<label>Sources, one public HTTPS address per line<textarea name="sources" rows="4">${esc(d.sources.join("\n"))}</textarea></label>
<p class="muted">Use ## for headings. Remove private details, check citation numbers and confirm you can share each source.</p>
${d.images.map((f,i) => `<label><input type="checkbox" name="image${i}" value="yes"> Include ${esc(f.caption)}<img loading="lazy" src="${esc(this.base)}/m/${esc(f.id)}" alt="${esc(f.caption)}"></label>`).join("")}
${button("primary","Save and preview")}</form></div>`,
    };
  }

  editor(s: Session, id: string) {
    const { title, body } = this.editorContent(s, id);
    return layout(`${title} · Tabor`, `<main>${body}</main>`, { base: this.base });
  }

  async act(s: Session,id: string, fields: Record<string,unknown>) {
    const db = this.shelf.db;
    const row = this.state(id);
    const field = (k:string) => typeof fields[k] === "string" ? fields[k].trim() : "";
    if (fields.nonce !== (row?.nonce ?? "")) throw stale();
    const nonce = newToken();
    if (fields.action === "revoke" && row) {
      db.prepare("UPDATE publications SET token=NULL,published=NULL,review=NULL,nonce=? WHERE id=? AND nonce=?").run(nonce,id,row.nonce);
      return;
    }
    const current = propose(this.shelf,s.actor,id,row?.request ?? "",this.address);
    if (fields.action === "refresh" && row) {
      db.prepare("UPDATE publications SET draft=?,review=NULL,nonce=? WHERE id=? AND nonce=?").run(JSON.stringify(current),nonce,id,row.nonce);
      return;
    }
    if (current.revision !== fields.revision || (row && JSON.parse(row.draft).revision !== current.revision)) throw stale();
    if (fields.action === "publish") {
      if (!this.origin || !row?.review || fields.rights !== "yes") throw new ShelfError("forbidden","Review the article and confirm permission first.");
      if (!db.prepare("UPDATE publications SET token=coalesce(token,?),published=review,review=NULL,nonce=? WHERE id=? AND nonce=?").run(newToken(),nonce,id,row.nonce).changes) throw stale();
      return;
    }
    if (fields.action !== "preview") throw new ShelfError("invalid","Choose an action.");
    const title = field("title"), text = field("text").replace(/\r\n/g,"\n");
    if (!title || !text || title.length > 200) throw new ShelfError("invalid","Enter a short title and article.");
    checkCopy(title+"\n"+text);
    const host = this.address ? new URL(this.address).hostname : "";
    const sources = field("sources").split(/\s+/).filter(Boolean).map(raw => {
      const url = citation(raw,host);
      if (!url) throw new ShelfError("invalid","Use public HTTPS sources without credentials, parameters or private paths.");
      return url;
    });
    const snapshot: Snapshot = { title,text,sources,figures:[] };
    for (const [i,f] of current.images.entries()) {
      if (fields["image"+i] !== "yes") continue;
      checkCopy(f.caption);
      const image = db.prepare("SELECT bytes FROM page_media WHERE id=?").get(f.id);
      if (!image || snapshot.figures.length >= 6) throw new ShelfError("invalid","Choose up to six available figures.");
      const jpeg = await sharp(image.bytes as Uint8Array,{limitInputPixels:24_000_000}).rotate().resize({width:1280,height:1280,fit:"inside",withoutEnlargement:true}).jpeg().toBuffer();
      snapshot.figures.push({caption:f.caption,jpeg:jpeg.toString("base64")});
    }
    const draft = JSON.stringify({...current,title,text,sources});
    const updated = db.prepare(`INSERT INTO publications(id,request,draft,review,nonce) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET draft=excluded.draft,review=excluded.review,nonce=excluded.nonce WHERE publications.nonce=?`)
      .run(id,row?.request ?? "",draft,JSON.stringify(snapshot),nonce,row?.nonce ?? "");
    if (!updated.changes) throw stale();
    return { nonce, revision: current.revision, live: Boolean(row?.token) };
  }
}
