import assert from "node:assert/strict";
import { COOKIE, createPage } from "../src/server/page/index.ts";
import { harness, assertResult } from "./server-harness.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
export function seedWikiFixture() {
  let tick = Date.parse("2026-12-08T16:00:00Z");
  const h = harness({
    shelf: {
      now: () => new Date(tick),
      workerRoles: '{"idx":"wikiIndexer"}',
    },
  });
  h.keys.idx = h.shelf.mintKey({ name: "idx", handle: "idx", scopes: ["shelf:read", "shelf:curate"] });

  const call = async (as: "owner" | "idx", tool: string, args: Record<string, unknown>) => {
    const r = await h.call(as, tool, args);
    assert.equal(r.isError, false, `${tool}: ${JSON.stringify(r.out)}`);
    assertResult(tool, r.out);
    return r.out;
  };

  const makePage = (title: string, claims: [{ claim: string; evidence: string }, ...Array<{ claim: string; evidence: string }>], isoDate: string) => {
    tick = Date.parse(isoDate);
    const base = structuredClone(typedFixtures.find(f => f.type === "research")!);
    base.title = title;
    base.body.findings = claims;
    const { id } = h.shelf.saveTypedPage({ actor: h.researcher, page: base });
    h.shelf.setPageReference({ actor: h.owner, id, enabled: true });
    return id;
  };

  const makeIdea = (text: string, isoDate: string) => {
    tick = Date.parse(isoDate);
    return h.shelf.save({ actor: h.owner, text }).item!.id;
  };

  const makeLink = (url: string, title: string, isoDate: string) => {
    tick = Date.parse(isoDate);
    const id = h.shelf.save({ actor: h.owner, url }).item!.id;
    h.shelf.setEnrichment(id, {
      state: "done",
      title,
      description: `Synthetic description for ${title}.`,
      classifiers: { type: "article", topics: ["design"], source: "example.com", why: "Synthetic test source." },
      model: "fake",
    });
    return id;
  };

  return { h, call, makePage, makeIdea, makeLink, setTick: (iso: string) => { tick = Date.parse(iso); } };
}

export async function buildRichWiki() {
  const fx = seedWikiFixture();
  const { h, call, makePage, makeIdea, makeLink } = fx;

  const pMix = makePage(
    "Keep active mix playing during late renders",
    [
      { claim: "Audio stays on the chosen take when a background render finishes.", evidence: "Playback continued uninterrupted across five synthetic runs." },
      { claim: "Queue badges stay visible until the listener switches.", evidence: "The queued take remained selectable after export finished." },
    ],
    "2026-12-08T15:00:00Z",
  );
  const pFrames = makePage(
    "Skip stale terminal frames without dropping edits",
    [{ claim: "Coalescing draw ticks preserves pending text input.", evidence: "No keystrokes dropped under synthetic load." }],
    "2026-12-10T11:30:00Z",
  );
  const pSearch = makePage(
    "Compare design references across two catalogs",
    [{ claim: "Exact screen names matter more than broad categories.", evidence: "Three of three prompts found a match on the first pass." }],
    "2026-12-12T09:15:00Z",
  );
  const ideaCue = makeIdea("Cue markers should snap to frame boundaries on export", "2026-12-10T18:00:00Z");
  const ideaPrompt = makeIdea("Turn repeated review habits into deterministic checks", "2026-12-12T14:20:00Z");
  const linkSwipe = makeLink("https://example.com/synth/swipe", "Swipe actions with reversible commit", "2026-12-13T10:00:00Z");
  const linkHidden = makeLink("https://example.com/synth/private", "Private draft never shown on wiki", "2026-12-13T12:00:00Z");
  const linkArchived = makeLink("https://example.com/synth/archived", "Archived sprint retro note", "2026-12-09T10:00:00Z");

  // Add a work note on pMix finding 0.
  fx.setTick("2026-12-11T16:00:00Z");
  const noteRes = await h.call("writer", "shelf_contribute", {
    id: pMix,
    work: "SYN-42",
    finding: 0,
    version: 1,
    text: "Verified that the player holds the selected mix until pause.",
  });
  assert.equal(noteRes.isError, false);
  const noteId = String(noteRes.out.id);

  // Define 4 subjects (3 active + 1 archived project).
  await call("owner", "shelf_wiki_manage", { action: "define", id: "sound", kind: "area", name: "Sound & mixes", aliases: ["audio"] });
  await call("owner", "shelf_wiki_manage", { action: "define", id: "editor", kind: "project", name: "Editor timing", aliases: ["renders"] });
  await call("owner", "shelf_wiki_manage", { action: "define", id: "design-ops", kind: "concept", name: "Design patterns", aliases: ["ui patterns"] });
  await call("owner", "shelf_wiki_manage", { action: "define", id: "old-sprint", kind: "project", name: "Old sprint", aliases: [] });

  // Pin multiple targets on pMix (finding 0, finding 1, AND work note) to test distinct source count honesty!
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "sound", source: pMix, note: noteId, relation: "extends",
    heading: "Holding the active mix", reason: "Work note confirms the player keeps the active take.",
  });
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "sound", source: pMix, index: 1, version: 1,
    reason: "Second finding on the same page shows queue badges.",
  });
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "sound", source: ideaCue,
    reason: "Frame-snapped cue markers pair with audio playback timing.",
  });

  // Bridge pMix into Editor timing (via approved suggestion, not pinned, so dashed vs solid provenance is tested!).
  await call("idx", "shelf_wiki_suggest", {
    kind: "concept", label: "Editor timing",
    links: [
      { source: pMix, index: 0, version: 1, reason: "Late renders should not interrupt an active cut." },
      { source: pFrames, index: 0, version: 1, reason: "Frame skipping shares the same stale-result rule." },
    ],
  });
  const pending = (await call("owner", "shelf_wiki_manage", { action: "review" })).pending as Array<{ id: string }>;
  assert.equal(pending.length, 2);
  for (const row of pending) await call("owner", "shelf_wiki_manage", { action: "approve", id: row.id });

  // Design patterns links (bridge pSearch + linkSwipe + ideaPrompt).
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "design-ops", source: pSearch, index: 0, version: 1,
    reason: "Catalog search naming affects first-try recall.",
  });
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "design-ops", source: linkSwipe,
    reason: "Reversible swipe gestures avoid accidental commits.",
  });
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "design-ops", source: ideaPrompt,
    reason: "Deterministic checks reduce repetitive review work.",
  });
  // Also bridge linkSwipe into Editor timing.
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "editor", source: linkSwipe, relation: "supports",
    reason: "Undoable gestures align with keeping user choices intact.",
  });

  // Link a private item (then mark private — must vanish from Wiki!) and archive old-sprint.
  await call("owner", "shelf_wiki_manage", { action: "pin", id: "design-ops", source: linkHidden, reason: "Should disappear when private." });
  h.shelf.setVisibility({ actor: h.owner, id: linkHidden, visibility: "private" });

  await call("owner", "shelf_wiki_manage", { action: "pin", id: "old-sprint", source: linkArchived, reason: "Historical sprint reference." });
  await call("owner", "shelf_wiki_manage", { action: "archive", id: "old-sprint" });

  const ui = createPage({ shelf: h.shelf, timers: false, log: () => {} });
  const cookie = COOKIE + "=" + ui.sessions.open(h.owner).id;
  const close = () => { ui.shutdown(); h.app.page.shutdown(); h.shelf.close(); };

  return {
    ...fx, ui, cookie, close,
    ids: { pMix, pFrames, pSearch, ideaCue, ideaPrompt, linkSwipe, linkHidden, linkArchived, noteId },
  };
}

export async function buildReviewWiki(opts: { basePath?: string } = {}) {
  const fx = seedWikiFixture();
  const { h, call } = fx;

  const pMix = fx.makePage(
    "Hold chosen mix through late renders",
    [
      { claim: "Audio stays on the chosen take when a background render finishes.", evidence: "Playback continued across five synthetic runs." },
      { claim: "Queue badges stay visible until the listener switches.", evidence: "The queued take remained selectable after export finished." },
    ],
    "2026-12-08T15:00:00Z",
  );
  const pFrames = fx.makePage(
    "Drop stale terminal frames without losing edits",
    [{ claim: "Coalescing draw ticks keeps typed characters intact.", evidence: "Zero keystrokes dropped under synthetic load." }],
    "2026-12-10T11:30:00Z",
  );
  const ideaCue = fx.makeIdea("Cue markers should snap to frame boundaries on export", "2026-12-10T18:00:00Z");
  const ideaBounce = fx.makeIdea("Keep bounce loudness inside target LUFS on short clips", "2026-12-11T12:00:00Z");
  const linkSwipe = fx.makeLink("https://example.com/synth/swipe-review", "Swipe gestures with reversible commit", "2026-12-12T10:00:00Z");
  const linkGhost = fx.makeLink("https://example.com/synth/draft-bridge", "Reversible actions preserve user trust", "2026-12-13T10:00:00Z");

  // 1 approved subject with 1 pinned link.
  await call("owner", "shelf_wiki_manage", { action: "define", id: "sound", kind: "area", name: "Sound & mixes", aliases: ["audio"] });
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "sound", source: pMix, index: 0, version: 1,
    heading: "Holding the active mix", reason: "Pinned audio playback evidence.",
  });

  // 1 pending link on the existing approved subject ("Sound & mixes").
  const suggestLink = await call("idx", "shelf_wiki_suggest", {
    kind: "concept", label: "Sound & mixes",
    links: [{ source: ideaCue, reason: "Cue markers align with export timing.", heading: "Frame-snapped cue markers" }],
  });
  assert.equal(suggestLink.submitted, true);

  // 1 pending suggested topic (draft with 2 distinct sources, including a bridge source shared with Sound & mixes).
  const suggestDraft = await call("idx", "shelf_wiki_suggest", {
    kind: "concept", label: "Reversible gestures",
    links: [
      { source: linkSwipe, reason: "Reversible swipe actions prevent accidental commits." },
      { source: linkGhost, reason: "Undo windows keep destructive edits safe." },
    ],
  });
  assert.equal(suggestDraft.submitted, true);

  // A second pending draft topic we can dismiss cleanly in tests.
  const suggestDismissDraft = await call("idx", "shelf_wiki_suggest", {
    kind: "concept", label: "Loudness checks",
    links: [
      { source: ideaBounce, reason: "Target LUFS keeps short clips balanced." },
      { source: pFrames, index: 0, version: 1, reason: "Export checks run before final render." },
    ],
  });
  assert.equal(suggestDismissDraft.submitted, true);

  const review = await call("owner", "shelf_wiki_manage", { action: "review" });
  const pendingLinkId = String(review.pending[0]!.id);
  const draftAcceptId = String(review.drafts.find((d: { subject: { name: string } }) => d.subject.name === "Reversible gestures")!.subject.id);
  const draftDismissId = String(review.drafts.find((d: { subject: { name: string } }) => d.subject.name === "Loudness checks")!.subject.id);

  const ui = createPage({ shelf: h.shelf, timers: false, log: () => {}, basePath: opts.basePath });
  const opened = ui.sessions.open(h.owner);
  const session = opened.session;
  const cookie = `${COOKIE}=${opened.id}`;
  const close = () => { ui.shutdown(); h.app.page.shutdown(); h.shelf.close(); };

  return {
    ...fx, ui, session, cookie, close,
    ids: { pMix, pFrames, ideaCue, ideaBounce, linkSwipe, linkGhost, pendingLinkId, draftAcceptId, draftDismissId },
  };
}
