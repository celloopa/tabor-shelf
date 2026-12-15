import { typedFixtures } from "./fixtures/typed-pages.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./server-harness.ts";
import { createReader, citation, shareOrigin } from "../src/server/reader.ts";
import { propose } from "../src/server/collect.ts";
import { png } from "./fixtures/images.ts";

const address = "https://private.example.com/shelf";
function setup() {
  const h = harness({deps:{basePath:"/shelf",publicUrl:address,shareUrl:"https://read.example.com"}});
  const {id,session} = h.app.page.sessions.open(h.owner);
  const headers = {cookie:"tabor_session="+id, origin:"http://localhost"};
  const get = (path:string) => h.app.request(path,{headers});
  const post = (path:string, data:Record<string,string>) => h.app.request(path,{method:"POST",headers,
    body:new URLSearchParams({csrf:session.csrf,...data})});
  return {...h,get,post,reader:createReader(h.shelf.db)};
}
function form(html:string) {
  const field = (name:string) => html.match(new RegExp('name="'+name+'" value="([^"]*)"'))?.[1] ?? "";
  return {nonce:field("nonce"),revision:field("revision")};
}

test("owner review freezes an isolated, revocable article with only selected pictures", async () => {
  const h = setup();
  const media = await h.shelf.uploadMedia({actor:h.owner,bytes:png()});
  const {id} = h.shelf.savePage({actor:h.owner,title:"A small study",body:"An internal note.",images:[address+"/m/"+media.id]});
  const path = "/shelf/publish/"+id;
  const previewPath = path + "/preview";
  const grokSession = h.app.page.sessions.open(h.researcher);
  const grokHeaders = { cookie: "tabor_session=" + grokSession.id, origin: "http://localhost" };
  for (const gated of ["/shelf/collect", path, previewPath]) {
    assert.equal((await h.app.request(gated)).status, 404, `anon 404 on ${gated}`);
    assert.equal((await h.app.request(gated, { headers: grokHeaders })).status, 404, `non-owner 404 on ${gated}`);
  }
  const collectHtml = await (await h.get("/shelf/collect")).text();
  assert.match(collectHtml, /What should the article cover\?/);
  assert.equal((collectHtml.match(/<nav class="rail"/g) ?? []).length, 1);
  assert.doesNotMatch(/<nav class="tabs"[^>]*>.*?<\/nav>/s.exec(collectHtml)![0], /aria-current="page"/);
  const editor = await (await h.get(path)).text();
  assert.match(editor,/image0/);
  assert.equal((editor.match(/<nav class="rail"/g) ?? []).length, 1);
  assert.doesNotMatch(/<nav class="tabs"[^>]*>.*?<\/nav>/s.exec(editor)![0], /aria-current="page"/);
  const fields = form(editor);
  const draft = {...fields,action:"preview",title:"The findings",text:"## Examples\nA <script> sample.",image0:"yes"};
  assert.equal((await h.post(path,{...draft,csrf:"wrong"})).status,403);
  assert.equal((await h.post(path,{...draft,text:"https://shelf.example.com/private"})).status,400);
  const previewRes = await h.post(path,draft);
  assert.doesNotMatch(previewRes.headers.get("content-security-policy") ?? "", /unsafe-inline/);
  const preview = await previewRes.text();
  // Preview stays inside the signed-in shell and isolates reader HTML inside a sandboxed preview frame.
  assert.equal((preview.match(/<nav class="rail"/g) ?? []).length, 1);
  assert.doesNotMatch(preview,/data:image\/jpeg;base64/);
  assert.match(preview, new RegExp(`<iframe class="sharing-preview-frame"[^>]*src="${previewPath.replaceAll("/", "\\/")}"[^>]*sandbox=""`));
  const frameRes = await h.get(previewPath);
  assert.equal(frameRes.status, 200);
  assert.match(frameRes.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
  const frameHtml = await frameRes.text();
  assert.match(frameHtml,/data:image\/jpeg;base64/);
  const release = {...form(preview),action:"publish",rights:"yes"};
  assert.equal((await h.post(path,{...release,rights:""})).status,403);
  assert.equal((await h.post(path,release)).status,303);
  assert.equal((await h.post(path,release)).status,409);
  const shared = await (await h.get(path)).text();
  const url = shared.match(/https:\/\/read.example.com\/s\/[\w-]+/)![0]!;
  const live = await h.reader.request(url,{headers:{"user-agent":"ExampleBot"}});
  const body = await live.text();
  assert.equal(body.match(/<main>.*<\/main>/s)?.[0],frameHtml.match(/<main>.*<\/main>/s)?.[0]);
  assert.doesNotMatch(body,/internal note|private.example|<script>|csrf|\/shelf\//);
  assert.match(live.headers.get("cache-control")!,/no-store/);
  assert.match(live.headers.get("x-robots-tag")!,/noindex/);
  assert.equal((await h.reader.request(url,{method:"HEAD"})).status,200);
  assert.equal((await h.reader.request(url,{method:"POST"})).status,404);
  for (const bad of ["/s/"+id,"/m/"+media.id,"/shelf","/mcp","/collect","/p/"+id,url+"/file"])
    assert.equal((await h.reader.request(bad)).status,404);
  const update = await (await h.post(path,{...draft,...form(shared),text:"Second version",image0:""})).text();
  assert.equal(await (await h.reader.request(url)).text(),body);
  assert.equal((await h.post(path,{...release,...form(update)})).status,303);
  const second = await (await h.reader.request(url)).text();
  assert.match(second,/Second version/);
  assert.doesNotMatch(second,/base64/);
  assert.equal((await h.post(path,{...form(await (await h.get(path)).text()),action:"revoke"})).status,303);
  assert.equal((await h.reader.request(url)).status,404);
  assert.equal((await h.post(path,{...release,...form(update)})).status,409);
});

test("collection tracks separate topics past the first page, holds notes and refreshes in place",async () => {
  const h = setup();
  for(let i=0;i<55;i++) h.shelf.save({actor:h.owner,url:"https://example.com/blender/"+i});
  const last = h.shelf.save({actor:h.owner,url:"https://example.com/three.js",note:"private observation"}).item!;
  h.shelf.save({actor:h.owner,url:"https://example.com/other",note:"Blender secret"});
  h.shelf.savePage({actor:h.researcher,title:"RAEA",body:"Unreleased artwork."});
  const request = "collect all my resources on 3d modeling and web game dev including raea into one shareable article";
  const res = await h.post("/shelf/collect",{request});
  assert.equal(res.status,303);
  const path = res.headers.get("location")!;
  const editor = await (await h.get(path)).text();
  assert.match(editor,/Required · raea · 1 match, 0 included/);
  assert.match(editor,/web game dev · 1 match, 1 included/);
  assert.match(editor,/Match in a note only/);
  assert.match(editor,/Missing from draft/);
  assert.match(editor,/Unreleased artwork/);
  assert.match(editor,/href="\/shelf\/p\//);
  const proposal = propose(h.shelf,h.owner,"",request,address);
  assert.equal(proposal.sources.length,56);
  assert.doesNotMatch(proposal.text,/observation|secret|artwork/);
  assert.match(propose(h.shelf,h.owner,"","Blender including missingword",address).coverage.join(" "),/missingword · 0 matches/);
  const preview = await h.post(path,{...form(editor),action:"preview",title:"Models",text:"A draft",sources:proposal.sources.join("\n")});
  assert.equal(preview.status,200);
  const fields = form(await preview.text());
  h.shelf.review({ actor: h.owner, ids: [last.id], action: "toss" });
  assert.equal((await h.post(path,{...fields,action:"publish",rights:"yes"})).status,409);
  assert.equal((await h.post(path,{...fields,action:"refresh"})).headers.get("location"),path);
  assert.match(await (await h.get(path)).text(),/Removed or withheld/);
  assert.equal(h.shelf.db.prepare("SELECT token FROM publications").get()?.token,null);
});

test("public host and citation restrictions", () => {
  assert.throws(()=>shareOrigin("http://read.example.com"));
  assert.throws(()=>shareOrigin("https://private.example.com",address));
  for(const raw of ["https://private.example.com/x","https://127.0.0.1","https://x.internal/doc","https://example.com/?key=x","https://a:b@example.com","javascript:void(0)"])
    assert.equal(citation(raw,"private.example.com"),undefined);
});

test("a research citation and a save count once, withdrawn findings leave the next draft", () => {
  const h = setup();
  const study = structuredClone(typedFixtures.find(p => p.type === "research")!);
  assert.ok(study.type === "research");
  const page = h.shelf.saveTypedPage({actor:h.owner,page:study});
  h.shelf.db.prepare("UPDATE pages SET visibility='shared' WHERE id=?").run(page.id);
  h.shelf.setPageReference({actor:h.owner,id:page.id,enabled:true});
  const collect = () => propose(h.shelf,h.owner,"","reading",address);
  assert.equal(collect().sources.length,1);
  h.shelf.save({actor:h.owner,url:study.body.sources![0]!.url});
  assert.equal(collect().sources.length,1);
  assert.equal(collect().inventory.length,2);
  h.shelf.setPageReference({actor:h.owner,id:page.id,enabled:false});
  assert.ok(collect().inventory.some(r => r.reason.includes("withdrawn")));
});

test("without an external address only the owner can preview and nobody can issue a link",async () => {
  const h = harness();
  const other = h.app.page.sessions.open(h.researcher);
  assert.equal((await h.app.request("/collect",{headers:{cookie:"tabor_session="+other.id}})).status,404);
  const owner = h.app.page.sessions.open(h.owner);
  const headers = {cookie:"tabor_session="+owner.id,origin:"http://localhost"};
  const idea = h.shelf.save({actor:h.owner,text:"Read the guide."}).item!;
  const path = "/publish/"+idea.id;
  const draft = form(await (await h.app.request(path,{headers})).text());
  const submit = (data:Record<string,string>) => h.app.request(path,{method:"POST",headers,body:new URLSearchParams({csrf:owner.session.csrf,...data})});
  const preview = await (await submit({...draft,action:"preview",title:"Guide",text:"Read the guide."})).text();
  assert.match(preview,/Public links are off/);
  const row = h.shelf.db.prepare("SELECT nonce FROM publications").get()!;
  assert.equal((await submit({...draft,nonce:String(row.nonce),action:"publish",rights:"yes"})).status,403);
  assert.equal(h.shelf.db.prepare("SELECT published FROM publications").get()?.published,null);
});
