// The Agents view (spec part 17, APP-106): Team (a card per agent and its week), an agent's own page, the Handoffs
// board (Passed, Picked up, Used), the hand form, and the item's Handed block. Every link and form works without the
// script; shelf.js makes hand, take back and "I've read it" optimistic with an undo, and adds dragging a card onto an
// agent in the rail. Every value goes through esc(); a handoff's note is its passer's words, shown as a quote.
import type { ShelfItem } from "../../generated/types.ts";
import { esc, hostOf } from "./html.ts";
import { button, hidden } from "./render.ts";
import { stepTime } from "../dates.ts";
import { isWaiting, type AgentPage, type AgentWeek, type Handoff, type Stage } from "./agents.ts";
import { card, itemHref, link, plural, seg, since, thumb, titleOf, FROM_PAGE_TITLE, type Ctx } from "./views.ts";

export interface AgentRow {
  handle: string;
  janitor: boolean;
  waiting: number;
}

export interface HandForm {
  /** The handle picked to start with, when the form opens on an agent's page. */
  to?: string | undefined;
  /** His newest items an agent can read, each with the handles he has already handed it to. */
  items: Array<{ item: ShelfItem; handed: string[] }>;
  /** Whom he may hand to: the agents the shelf knows, not the janitor. */
  targets: string[];
}

const agentHref = (c: Ctx, handle: string) => link(c.base, { agent: handle });
const handHref = (c: Ctx) => link(c.base, { ...c.q, hand: "1" });

// ---------------------------------------------------------------- who: a lettered mark, colour from the handle

const JANITOR_MARK = `<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="1" y="1" width="5" height="5" rx="1.5" fill="currentColor"/><rect x="8" y="1" width="5" height="5" rx="1.5" fill="currentColor" opacity=".55"/><rect x="1" y="8" width="5" height="5" rx="1.5" fill="currentColor" opacity=".55"/><rect x="8" y="8" width="5" height="5" rx="1.5" fill="currentColor"/></svg>`;

/** One of six hues, the same for a handle everywhere. */
function hue(handle: string): number {
  let n = 0;
  for (const ch of handle) n = (n * 31 + ch.charCodeAt(0)) % 9973;
  return (n % 6) + 1;
}

export function avatar(c: Ctx, handle: string, size: "s" | "m" | "l" = "s"): string {
  if (handle === c.owner) return `<span class="av you av-${size}" aria-hidden="true">Y</span>`;
  if (c.agents.some((a) => a.handle === handle && a.janitor)) return `<span class="av jan av-${size}" aria-hidden="true">${JANITOR_MARK}</span>`;
  return `<span class="av av-${size}" data-hue="${hue(handle)}" aria-hidden="true">${esc(handle.replace(/^app-/, "").charAt(0).toUpperCase())}</span>`;
}

/** A handle as the page says it: "You" for the owner (lowercase mid-sentence), the handle for everyone else. */
const nameOf = (c: Ctx, handle: string, mid = false) => handle === c.owner ? (mid ? "you" : "You") : handle;

function who(c: Ctx, handle: string): string {
  const inner = `${avatar(c, handle)}<span>${esc(nameOf(c, handle))}</span>`;
  return handle === c.owner ? `<span class="who-h">${inner}</span>` : `<a class="who-h" href="${esc(agentHref(c, handle))}">${inner}</a>`;
}

// ---------------------------------------------------------------- a handoff: who to whom, and its three steps

const STEPS: Array<[Stage, string]> = [["passed", "Passed"], ["picked", "Picked up"], ["used", "Used"]];

/** A handoff that isn't on its way: its handle can't read the item now, or it was passed before pickups were tracked. */
function offLine(c: Ctx, h: Handoff): string | null {
  if (h.stage !== "passed") return null;
  if (!h.readable) return `${nameOf(c, h.to)} can't read this now`;
  if (!h.tracked) return `Passed ${stepTime(h.at, c.now)}, before pickups were tracked`;
  return null;
}

function steps(c: Ctx, h: Handoff): string {
  const off = offLine(c, h);
  if (off) return `<p class="ho-off">${esc(off)}</p>`;
  const at: Record<Stage, string | undefined> = { passed: h.at, picked: h.pickedAt, used: h.usedAt };
  const reached = (s: Stage) => !!at[s];
  return `<ol class="steps" data-stage="${h.stage}" aria-label="Progress">${STEPS.map(([s, label]) => {
    const state = s === h.stage ? "now" : reached(s) ? "done" : "todo";
    const when = at[s] ? `<time datetime="${esc(at[s])}">${esc(stepTime(at[s]!, c.now))}</time>` : `<span class="t">Not yet</span>`;
    return `<li data-step="${s}" data-state="${state}"><span class="dot" aria-hidden="true"></span><span class="lbl">${label}</span>${when}</li>`;
  }).join("")}</ol>`;
}

/** What the owner can do with a handoff: take back his own while it waits (or while its handle can't read it), or say
 *  he has read one handed to him. A take back carries its note, so its undo hands it on again with the same words. */
function handoffActs(c: Ctx, h: Handoff): string {
  if (h.stage !== "passed" || !h.tracked) return "";
  if (h.to === c.owner) {
    if (!isWaiting(h)) return "";
    return `<form method="post" action="${esc(c.base)}/pickup" data-pickup>${hidden("csrf", c.csrf)}${hidden("id", h.itemId)}${hidden("back", c.back)}${button("secondary", "I've read it", { attrs: ` data-action="pickup"` })}</form>`;
  }
  if (h.from === c.owner) {
    return `<form method="post" action="${esc(c.base)}/hand/back" data-take-back>${hidden("csrf", c.csrf)}${hidden("ids", h.itemId)}${hidden("handle", h.to)}${hidden("at", h.at)}${h.note ? hidden("note", h.note) : ""}${hidden("back", c.back)}${button("secondary", "Take back", { size: "compact", attrs: ` data-action="take-back"` })}</form>`;
  }
  return "";
}

function handoffRow(c: Ctx, h: Handoff, boxed = false): string {
  const t = titleOf(h.item);
  const used = h.usedIn ? `<span class="meta"> · used in ${esc(/^[A-Z]/.test(h.usedIn) ? h.usedIn : hostOf(h.usedIn))}</span>` : "";
  return `<li class="ho${boxed ? " boxed" : ""}" data-stage="${h.stage}" data-id="${esc(h.itemId)}" data-to="${esc(h.to)}" data-action-scope>
<a class="ho-pic" href="${esc(itemHref(c, h.itemId))}" tabindex="-1" aria-hidden="true">${thumb(c, h.item)}</a>
<div class="ho-txt"><a class="ho-t" href="${esc(itemHref(c, h.itemId))}"${t.thirdParty ? ` title="${FROM_PAGE_TITLE}"` : ""}>${esc(t.text)}</a>
<p class="ho-who">${who(c, h.from)}<span class="to">to</span>${who(c, h.to)}${used}</p>
${h.note ? `<p class="ho-note">“${esc(h.note)}”</p>` : ""}</div>
${steps(c, h)}
<div class="ho-acts">${handoffActs(c, h)}</div>
</li>`;
}

const handoffList = (c: Ctx, list: Handoff[], empty: string) =>
  list.length ? `<ul class="hos">${list.map((h) => handoffRow(c, h)).join("")}</ul>` : `<p class="empty">${esc(empty)}</p>`;

// ---------------------------------------------------------------- the hand form

function handForm(c: Ctx, f: HandForm, cancel: string): string {
  const first = f.to && f.targets.includes(f.to) ? f.to : undefined;
  const chips = f.targets.map((h) => `<label class="pick-to"><input type="radio" name="handle" value="${esc(h)}" required${h === first ? " checked" : ""}>${avatar(c, h)}<span>${esc(h)}</span></label>`).join("");
  // A tile he has already handed to the picked agent is marked and can't be picked again (a hand adds nothing); the
  // script keeps the mark in step as he picks another agent.
  const tiles = f.items.map(({ item: i, handed }) => {
    const t = titleOf(i);
    const done = !!first && handed.includes(first);
    const full = t.thirdParty ? `${t.text} (${FROM_PAGE_TITLE})` : t.text;
    return `<label class="pick${done ? " handed" : ""}" data-handed="${esc(handed.join(" "))}"><input type="checkbox" name="ids" value="${esc(i.id)}"${done ? " disabled" : ""}><span class="pp" aria-hidden="true">${thumb(c, i)}</span><span class="pl" data-truncates="title" title="${esc(full)}">${esc(t.text)}</span>${handed.length ? `<span class="ph">Handed to ${esc(handed.join(", "))}</span>` : ""}</label>`;
  }).join("");
  return `<form class="hand" id="hand" method="post" action="${esc(c.base)}/hand" data-hand data-action-scope>
${hidden("csrf", c.csrf)}${hidden("back", cancel)}
<fieldset class="hand-to"><legend>To</legend><div class="chips-row">${chips || `<span class="meta">No agent has saved, been tagged or used anything yet.</span>`}</div></fieldset>
<fieldset class="hand-what"><legend>What</legend><p class="meta">Your newest saves an agent can read.<span class="fine-only"> Or drag any card onto an agent in the side rail.</span></p>
${tiles ? `<div class="picks">${tiles}</div>` : `<p class="meta">Nothing shared to hand on yet.</p>`}</fieldset>
<div class="hand-note"><label for="hand-note">Note <span class="meta">(optional)</span></label><input id="hand-note" name="note" maxlength="2000" autocomplete="off" placeholder="What it's for"></div>
<div class="hand-go">${button("primary", first ? `Hand to ${esc(first)}` : "Hand it", { attrs: ` data-action="hand"` })}<a class="kit-button" data-style="quiet" href="${esc(cancel)}">Cancel</a></div>
</form>`;
}

// ---------------------------------------------------------------- Team

function statRow(cells: Array<[number, string]>): string {
  return `<div class="stats">${cells.map(([n, l]) => `<p class="stat"><b>${n}</b><span>${esc(l)}</span></p>`).join("")}</div>`;
}

function lastLine(c: Ctx, w: AgentWeek): string {
  if (w.lastSet) return `Last board set ${w.lastSet.state === "pending" ? "waits for you" : w.lastSet.state}, ${since(w.lastSet.at, c.now)}`;
  return w.lastAt ? `Last at work ${since(w.lastAt, c.now)}` : "Nothing yet";
}

function passedLine(c: Ctx, w: AgentWeek): string {
  if (!w.passed) return "Passed nothing on this week";
  const names = w.passedTo.map((h) => nameOf(c, h, true));
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0]!;
  return `Passed ${w.passed} to ${list}`;
}

function teamCard(c: Ctx, w: AgentWeek): string {
  // The janitor files boards; it doesn't find, take handoffs or cite, so a row of zeros would say nothing.
  const quiet = w.janitor && !w.found.length && !w.handedTo && !w.used.items;
  return `<article class="agent" data-agent="${esc(w.handle)}">
<a class="agent-who" href="${esc(agentHref(c, w.handle))}">${avatar(c, w.handle, "m")}<span class="aw"><span class="h">${esc(w.handle)}</span><span class="last">${esc(lastLine(c, w))}</span></span></a>
${quiet ? "" : statRow([[w.found.length, "found"], [w.handedTo, "handed to it"], [w.used.items, "used"]])}
${w.found.length ? `<div class="thumbs" aria-label="Found this week">${w.found.slice(0, 5).map((i) => `<a href="${esc(itemHref(c, i.id))}" aria-label="${esc(titleOf(i).text)}" title="${esc(titleOf(i).text)}">${thumb(c, i)}</a>`).join("")}</div>` : ""}
${quiet ? "" : `<p class="passed">${esc(passedLine(c, w))}</p>`}
</article>`;
}

function agentsTabs(c: Ctx, on: "team" | "handoffs", handoffs: number): string {
  return seg("Agents", [
    { label: "Team", href: link(c.base, { view: "agents" }), on: on === "team" },
    { label: "Handoffs", href: link(c.base, { view: "handoffs" }), on: on === "handoffs", n: handoffs },
  ]);
}

/** The view's one primary action: Hand something, left out while the hand form is open (its Hand button is the primary). */
const handLink = (c: Ctx, label: string, open: boolean) =>
  open ? "" : `<a class="kit-button" data-style="primary" data-size="touch" href="${esc(handHref(c))}#hand">${esc(label)}</a>`;

function head(c: Ctx, title: string, sub: string, open: boolean): string {
  return `<div class="head"><div><h1>${esc(title)}</h1><p class="sub">${esc(sub)}</p></div>${handLink(c, "Hand something", open)}</div>`;
}

export function teamView(c: Ctx, team: AgentWeek[], recent: Handoff[], hand: HandForm | null): string {
  const close = link(c.base, c.q);
  return `${head(c, "Agents", "This week, since Monday", !!hand)}
${hand ? handForm(c, hand, close) : ""}
<div class="filters">${agentsTabs(c, "team", recent.length)}</div>
${team.length ? `<div class="team">${team.map((w) => teamCard(c, w)).join("")}</div>` : `<p class="empty">No agent yet. Once an agent saves, is tagged or cites something, it shows here.</p>`}
<section class="section" aria-labelledby="passed-h"><div class="sect-head"><h2 id="passed-h">Passed between them</h2>${recent.length > 5 ? `<a class="kit-button" data-style="secondary" href="${esc(link(c.base, { view: "handoffs" }))}">All handoffs</a>` : ""}</div>
${handoffList(c, recent.slice(0, 5), "Nothing passed yet. Tag an agent on an item, or hand it something here.")}</section>`;
}

// ---------------------------------------------------------------- Handoffs: three lanes

const LANES: Array<[Stage, string, string]> = [["passed", "Passed", "Waiting to be picked up"], ["picked", "Picked up", "Read, not used yet"], ["used", "Used", "Cited in a piece of work"]];
const LANE_MAX = 50;
const USED_SHOWN = 6;

export function handoffsView(c: Ctx, all: Handoff[], more: boolean, hand: HandForm | null): string {
  const close = link(c.base, c.q);
  // Passes made before pickups were tracked wait for nothing: they sit under the Passed lane, apart from it.
  const old = all.filter((h) => h.stage === "passed" && !h.tracked);
  const lanes = LANES.map(([stage, name, sub]) => {
    const list = all.filter((h) => h.stage === stage && h.tracked);
    const cap = stage === "used" && !more ? USED_SHOWN : LANE_MAX;
    const shown = list.slice(0, cap);
    const rest = list.length - shown.length;
    return `<section class="lane" data-lane="${stage}" aria-labelledby="lane-${stage}">
<h2 id="lane-${stage}"><span class="dot" aria-hidden="true"></span>${name} <span class="num">${list.length}</span></h2><p class="meta">${sub}</p>
${shown.length ? `<ul class="hos">${shown.map((h) => handoffRow(c, h, true)).join("")}</ul>` : `<p class="meta lane-empty">Nothing here.</p>`}
${rest > 0 ? (stage === "used" && !more ? `<a class="kit-button" data-style="secondary" href="${esc(link(c.base, { ...c.q, more: "used" }))}">Show ${rest} more</a>` : `<p class="meta">And ${rest} older.</p>`) : ""}
${stage === "passed" && old.length ? `<div class="lane-old"><p class="meta">Passed before pickups were tracked <span class="num">${old.length}</span></p><ul class="hos">${old.slice(0, LANE_MAX).map((h) => handoffRow(c, h, true)).join("")}</ul></div>` : ""}
</section>`;
  }).join("");
  return `${head(c, "Handoffs", "Who passed what to whom, and what came of it", !!hand)}
${hand ? handForm(c, hand, close) : ""}
<div class="filters">${agentsTabs(c, "handoffs", all.length)}</div>
<div class="lanes">${lanes}</div>`;
}

// ---------------------------------------------------------------- one agent's page

export function agentView(c: Ctx, d: AgentPage, hand: HandForm | null): string {
  const w = d.week;
  const close = link(c.base, c.q);
  const handName = w.handle.length > 16 ? "Hand something" : `Hand something to ${w.handle}`;
  const canHand = !w.janitor;
  const works = d.works.map((x) => {
    const label = x.ticket ?? hostOf(x.url);
    const href = x.ticket ? c.ticketHref(x.ticket) : null;
    return `<li class="work"><div><p class="wt">${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label)}</p><p class="meta">${x.project ? `${esc(x.project)} · ` : ""}<time datetime="${esc(x.at)}">${esc(stepTime(x.at, c.now))}</time></p></div><div class="minirow">${x.items.map((i) => `<a class="mini" href="${esc(itemHref(c, i.id))}"><span class="mp" aria-hidden="true">${thumb(c, i)}</span><span class="ml" data-truncates="title" title="${esc(titleOf(i).text)}">${esc(titleOf(i).text)}</span></a>`).join("")}</div></li>`;
  }).join("");
  const top = d.knows[0]?.cited ?? 1;
  const knows = d.knows.map((k) => `<li><a class="kn" href="${esc(itemHref(c, k.item.id))}"><span class="kp" aria-hidden="true">${thumb(c, k.item)}</span><span class="kt">${esc(titleOf(k.item).text)}</span><span class="kbar" aria-hidden="true"><i data-w="${Math.max(1, Math.round((k.cited / top) * 10))}"></i></span><span class="num">cited ${k.cited}</span></a></li>`).join("");
  return `<div class="head agent-head"><div class="agent-id">${avatar(c, w.handle, "l")}<div><h1>${esc(w.handle)}</h1><p class="sub">${esc(lastLine(c, w))} · <a href="${esc(link(c.base, { view: "agents" }))}">All agents</a></p></div></div>${canHand ? handLink(c, handName, !!hand) : ""}</div>
${hand ? handForm(c, hand, close) : ""}
<div class="stats big">${([[w.found.length, "found this week"], [w.waiting, "handed to it, waiting"], [w.used.items, `used in ${plural(w.used.works, "piece")} of work`], [w.passed, "passed on"]] as Array<[number, string]>).map(([n, l]) => `<p class="stat"><b>${n}</b><span>${esc(l)}</span></p>`).join("")}</div>
<section class="section" aria-labelledby="a-to"><h2 id="a-to">Handed to ${esc(w.handle)} <span class="num">${d.handedTo.length}</span></h2>
${handoffList(c, d.handedTo, `Nothing handed to ${w.handle} in the last 30 days.`)}</section>
<section class="section" aria-labelledby="a-found"><h2 id="a-found">Found this week <span class="num">${d.found.length}</span></h2>
${d.found.length ? `<div class="wall">${d.found.map((i) => card(c, i, d.lives.get(i.id))).join("\n")}</div>` : `<p class="empty">Nothing saved this week.</p>`}
${w.foundTotal > d.found.length ? `<p class="meta more">Showing the newest ${d.found.length} of ${w.foundTotal}.</p>` : ""}</section>
<div class="two">
<section class="section" aria-labelledby="a-used"><h2 id="a-used">Used, and where</h2>${works ? `<ul class="works">${works}</ul>` : `<p class="empty">Nothing used this week.</p>`}</section>
<section class="section" aria-labelledby="a-knows"><h2 id="a-knows">What it knows</h2><p class="meta">What it has cited most</p>${knows ? `<ul class="knows">${knows}</ul>` : `<p class="empty">It hasn't cited anything yet.</p>`}</section>
</div>
<section class="section" aria-labelledby="a-passed"><h2 id="a-passed">Passed on <span class="num">${d.passedOn.length}</span></h2>
${handoffList(c, d.passedOn, "Nothing passed on in the last 30 days.")}</section>`;
}

// ---------------------------------------------------------------- the item's Handed block

/** The item's handoffs, and a Hand to chip per agent while agents can read it (shared, not tossed). */
export function itemHanded(c: Ctx, item: ShelfItem, handoffs: Handoff[]): string {
  const rows = handoffs.map((h) => {
    const when = offLine(c, h) ?? `${h.stage === "used" ? "Used" : h.stage === "picked" ? "Picked up" : "Passed"} ${stepTime(h.usedAt ?? h.pickedAt ?? h.at, c.now)}`;
    const acts = handoffActs(c, h);
    return `<li data-stage="${h.stage}" data-id="${esc(h.itemId)}" data-to="${esc(h.to)}" data-action-scope><span class="w">${esc(nameOf(c, h.from))} to ${esc(nameOf(c, h.to, true))}${h.note ? ` <span class="meta">· “${esc(h.note)}”</span>` : ""}</span><span class="when">${esc(when)}</span>${acts ? `<span class="how">${acts}</span>` : ""}</li>`;
  }).join("");
  const waiting = new Set(handoffs.filter((h) => h.from === c.owner && h.stage !== "used").map((h) => h.to));
  const can = item.visibility === "shared" && item.state !== "tossed" && item.kind !== "page";
  // Never the janitor: it files boards, it doesn't take handoffs.
  const to = c.agents.filter((a) => a.handle !== c.owner && !a.janitor).slice(0, 12);
  // Each chip is its own action scope, so a refusal's rolled-back mark sits where the control is (APP-43).
  const chips = to.map((a) => {
    const done = waiting.has(a.handle);
    return `<form method="post" action="${esc(c.base)}/hand" data-hand-one data-action-scope>${hidden("csrf", c.csrf)}${hidden("ids", item.id)}${hidden("handle", a.handle)}${hidden("back", c.back)}<button type="submit" class="chip" data-action="hand" aria-pressed="${done}"${done ? " disabled" : ""}>${avatar(c, a.handle)}<span>${done ? "Handed to" : "Hand to"} ${esc(a.handle)}</span></button></form>`;
  }).join("");
  const hint = !can ? `<p class="meta">${item.visibility === "private" ? "Private: agents can't read it, so it can't be handed on." : "Tossed: agents can't read it."}</p>` : "";
  if (!rows && !chips) return "";
  return `<section class="blk" aria-labelledby="dt-handed" data-action-scope><h3 id="dt-handed">Handed <span class="num">${handoffs.length}</span></h3>
${rows ? `<ul class="uses handed">${rows}</ul>` : ""}
${can && chips ? `<div class="chips-row" data-hand-chips>${chips}</div>` : hint}
</section>`;
}

