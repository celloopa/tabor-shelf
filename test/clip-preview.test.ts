import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { harness, assertResult } from "./server-harness.ts";
import { ItemFiles } from "../src/store/files.ts";
import { mp4 } from "./fixtures/video.ts";
import { png } from "./fixtures/images.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { pagePreviews } from "../src/server/page/typed.ts";

function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "shelf-poster-"));
  const options = { localDir: join(dir, "files"), spoolDir: join(dir, "spool") };
  const h = harness({ deps: { files: options } });
  t.after(() => { h.app.page.shutdown(); h.shelf.close(); rmSync(dir, { recursive: true, force: true }); });
  const item = h.shelf.save({ actor:h.owner, text:"Check the blue frame." }).item!;
  const path = "/v1/items/" + item.id + "/files";
  const headers = {authorization: "Bearer " + h.keys.owner};
  const upload = (body: Buffer) => h.app.request(path, {method:"POST",headers,body:Uint8Array.from(body)});
  const clock = {time: 0};
  const files = new ItemFiles(h.shelf,{...options,now:()=>clock.time});
  return {...h, item, path, options, headers, upload, files, clock};
}

test("timed clip gets its own actual frame even with unrelated artwork; access follows the original", async t => {
  const h = setup(t);
  assert.equal((await h.upload(png())).status,201);
  const response = await h.upload(mp4());
  assert.equal(response.status,201);
  const file = await response.json() as any;
  const poster = file.url + "/poster";
  assert.deepEqual(file.preview, {state:"ready", durationMs:80, poster});
  const get = await h.call("reader","shelf_get",{id:h.item.id});
  assertResult("shelf_get", get.out);
  assert.deepEqual(get.out.item.files.find((f:{id:string})=>f.id===file.id).preview,file.preview);
  const headers = {authorization:"Bearer " + h.keys.reader};
  const image = await h.app.request(poster, {headers});
  assert.equal(image.headers.get("content-type"),"image/jpeg");
  assert.equal(image.headers.get("cache-control"),"no-store");
  const rgb = await sharp(await image.arrayBuffer()).resize(1,1).raw().toBuffer();
  assert.ok(rgb[2]! > rgb[0]! + 100);
  assert.equal((await h.app.request(poster)).status,404);
  h.shelf.setVisibility({actor:h.owner,id:h.item.id,visibility:"private"});
  assert.equal((await h.app.request(poster,{headers})).status,404);
  const cookie = "tabor_session=" + h.app.page.sessions.open(h.owner).id;
  const wall = await (await h.app.request("/?view=all",{headers:{cookie}})).text();
  assert.ok(wall.includes('poster="'+poster+'"'));
  assert.match(wall,/data-dur>0:01/);
  assert.equal((await h.app.request(poster,{headers:{cookie}})).status,200);
  await h.files.delete(h.owner,h.item.id,file.id);
  assert.equal((await h.app.request(poster,{headers:h.headers})).status,404);
  assert.equal(h.shelf.db.prepare("SELECT count(*) n FROM clip_previews").get()!.n,0);
});

test("fake signatures fail before publication, leaving no stored file or reservation",async t=>{
  const h=setup(t);
  for(const bytes of [mp4().subarray(0,32),png().subarray(0,32),Buffer.from("GIF89a")]){
    const r=await h.upload(bytes);
    assert.equal(r.status,415);
    assert.match(await r.text(),/decode/);
  }
  assert.deepEqual(h.shelf.fileRefs(h.item.id),[]);
  assert.equal(h.shelf.db.prepare("SELECT sum(reserved) n FROM file_uploads").get()!.n,0);
  assert.deepEqual(readdirSync(h.options.spoolDir),[]);
});

test("legacy backfill checks hash, retries with backoff, leaves failed sources accessible",async t=>{
  const h=setup(t);
  const file=await (await h.upload(mp4())).json() as any;
  const preview=()=>h.shelf.fileRefs(h.item.id)[0]!.preview;
  const db=h.shelf.db;
  db.exec("DELETE FROM clip_previews");
  assert.equal(preview()?.state,"pending");
  assert.equal(await h.files.prepareClip(),"ready");
  assert.deepEqual(preview(),file.preview);
  assert.equal(await h.files.prepareClip(),"idle");
  db.exec("DELETE FROM clip_previews; UPDATE item_files SET sha256='wrong'");
  for(const state of ["retry","retry","failed"]){
    assert.equal(await h.files.prepareClip(),state);
    assert.equal(await h.files.prepareClip(),"idle");
    h.clock.time+=180000;
  }
  assert.equal(await h.files.prepareClip(),"idle");
  assert.equal(preview()?.state,"failed");
  const r=await h.app.request(file.url,{headers:h.headers});
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),mp4());
  assert.deepEqual(readdirSync(h.options.spoolDir),[]);
});

test("every detail clip has its own poster and a separate image stays visible",async t=>{
  const h=setup(t);
  const image=await (await h.upload(png())).json() as any;
  const clips=[];
  for(let i=0;i<2;i++) clips.push(await (await h.upload(mp4())).json() as any);
  const cookie="tabor_session="+h.app.page.sessions.open(h.owner).id;
  const html=await (await h.app.request("/?view=all&item="+h.item.id,{headers:{cookie}})).text();
  for (const clip of clips) assert.ok(html.includes('poster="'+clip.url+'/poster"'));
  assert.ok(html.includes('src="'+image.url+'"'));
});

test("streamed WebM without a duration header gets a measured duration", async t=>{
  const {execFileSync}=await import("node:child_process");
  const webm=execFileSync("ffmpeg",["-nostdin","-v","error","-f","lavfi","-i","color=c=green:s=128x72:d=0.8",
    "-c:v","libvpx-vp9","-threads","1","-f","webm","pipe:1"]);
  const h=setup(t);
  const r=await h.upload(webm);
  assert.equal(r.status,201);
  const file=await r.json() as any;
  assert.equal(file.mime,"video/webm");
  assert.ok(Math.abs(file.preview.durationMs-800)<=40);
});

test("concept previews reuse a local clip poster until the attachment disappears", async t => {
  const h = setup(t);
  const file = await (await h.upload(mp4())).json() as { id: string; url: string; preview: unknown };
  const page = structuredClone(typedFixtures.find(f => f.type === "concept")!);
  if (page.type !== "concept") throw Error("missing concept fixture");
  const mediaBases = ["https://shelf.example.com/shelf"];
  page.body.figure = { clip: mediaBases[0] + file.url, caption: "The background turns blue." };
  const { id } = h.shelf.saveTypedPage({ actor: h.owner, page, mediaBases });
  const preview = () => pagePreviews(h.shelf, [id], mediaBases).get(id)?.concept;
  assert.deepEqual(preview()?.video, { url: file.url, preview: file.preview });
  await h.files.delete(h.owner, h.item.id, file.id);
  assert.equal(preview()?.video, undefined);
  assert.equal(preview()?.caption, "The background turns blue.");
});
