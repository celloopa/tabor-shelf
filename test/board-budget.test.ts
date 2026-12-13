// APP-159. Count SQLite calls on the signed-in route, including article and
// media lookups. A loaded runner can affect milliseconds but not this budget.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./server-harness.ts";

test("serving a full board stays within the SQLite budget and includes the entire wall",async t=>{
  let time=Date.parse("2026-01-01T00:00:00Z");
  const h=harness({shelf:{now:()=>new Date(time++)}});
  t.after(()=>{ h.app.page.shutdown(); h.shelf.close(); });
  const {shelf,owner}=h;
  const actor=shelf.authenticate(shelf.mintKey({name:"budget",handle:"budget",scopes:["shelf:read","shelf:curate"]}))!;
  const ids=Array.from({length:200},(_,i)=>shelf.save({actor:owner,url:"https://example.org/board/"+i,for:["researcher"]}).item!.id);
  const boards=Array.from({length:8},(_,i)=>({name:"Reference set "+i,intention:"Synthetic references for the board budget.",itemIds:i?ids.slice(i,i+24):ids}));
  const {proposal}=shelf.proposeBoardSet({actor,boards});
  const board=shelf.approveProposal({actor:owner,id:proposal.id}).boards[0]!;
  const cookie="tabor_session="+h.app.page.sessions.open(owner).id;
  let calls=0;
  const prepare=shelf.db.prepare.bind(shelf.db);
  shelf.db.prepare=(sql:string)=>{
    const statement=prepare(sql);
    for(const op of ["all","get","run","iterate"] as const){
      const execute=statement[op].bind(statement) as (...args:unknown[])=>unknown;
      Object.assign(statement,{[op]:(...args:unknown[])=>{ calls++;return execute(...args); }});
    }
    return statement;
  };
  const response=await h.app.request("/?board="+board.id,{headers:{cookie}});
  assert.equal(response.status,200);
  const html=await response.text();
  assert.equal(ids.filter(id=>html.includes("item="+id)).length,200);
  const groups = html.split('<div class="wall">').slice(1);
  assert.ok(groups.length > 1);
  for (const group of groups) assert.ok((group.match(/<article class="card"/g) ?? []).length <= 16);
  t.diagnostic("SQLite calls for 200 visible items: "+calls);
  assert.ok(calls<500,"the board, preview metadata and sidebar used "+calls+" SQLite calls");

  const path = "/?board=" + board.id + "&item=" + ids[0];
  const headers = { "X-Shelf-Panel": "detail" };
  assert.equal((await h.app.request(path, { headers })).status, 303);
  const panel = await h.app.request(path, { headers: { ...headers, cookie } });
  assert.equal(panel.status, 200);
  assert.equal(panel.headers.get("cache-control"), "no-store");
  const fragment = await panel.text();
  assert.match(fragment, /^<aside class="side detail"/);
  assert.ok(fragment.includes('data-id="' + ids[0] + '"'));
  assert.doesNotMatch(fragment, /<main|class="wall"/);
  assert.ok(fragment.length < html.length / 4);
  const full = await (await h.app.request(path, { headers: { cookie } })).text();
  assert.ok(full.includes(fragment), "direct navigation keeps the same detail and full board");
  assert.match(full, /class="wall"/);
});
