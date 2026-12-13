// A conservative evidence check for agent research (APP-141). A research page whose subject is plainly visual (design
// inspiration, UI patterns, layouts, a visual comparison) or whose findings rest on a screenshot should carry at least
// one captioned figure; text-only research never needs one. The check reads only the page it is given: no network, no
// scores or thresholds, and it never refuses a save. When in doubt it answers false.

import type { ShelfPageSaveResult } from "../generated/types.ts";

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const filled = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;

/** Phrases that make a page's subject visual. Read in the title and answer only, where the subject is stated. */
const VISUAL_SUBJECT: readonly RegExp[] = [
  /\b(?:design|visual|ui|ux) inspiration\b/,
  /\bmood ?boards?\b/,
  /\b(?:ui|ux|interface|design|layout|navigation|onboarding|screen) patterns?\b/,
  /\b(?:screen|page|ui|app|site|landing[- ]page|grid) layouts?\b/,
  /\bvisual (?:comparison|design|direction|references?|styles?|treatments?|language)\b/,
  /\blook and feel\b/,
  /\bcompar(?:e|es|ing|ison of) (?:the )?(?:screens|layouts|interfaces|uis|visuals)\b/,
];

/** A claim that rests on a screenshot, anywhere in the title, answer, claims or evidence. */
const SCREENSHOT = /\b(?:screenshots?|screen ?shots?|screen captures?|screen grabs?)\b/;
/** A screenshot named only to say there was none ("no screenshot", "without screenshots"). */
const NO_SCREENSHOT = /\b(?:no|without|not a|never took(?: a)?|didn't take(?: a)?)\s+(?:screenshots?|screen ?shots?|screen captures?|screen grabs?)\b/g;

const lower = (s: string) => s.toLowerCase().replace(/\s+/g, " ");

function namesScreenshot(s: string): boolean {
  return SCREENSHOT.test(lower(s).replace(NO_SCREENSHOT, " "));
}

/** Whether a typed research envelope `{type: "research", title, answer, body: {findings, figures, ...}}` reads as
 *  visual research and carries no captioned figure. Anything else (a Markdown report, another type, a malformed page)
 *  answers false. */
export function needsVisual(page: unknown): boolean {
  if (!plain(page) || page.type !== "research" || !plain(page.body) || !Array.isArray(page.body.findings)) return false;
  const body = page.body;
  const figures = Array.isArray(body.figures) ? body.figures : [];
  if (figures.some((f) => plain(f) && filled(f.image) && filled(f.caption))) return false;
  const findings = (body.findings as unknown[]).filter(plain);
  const subject = lower(`${text(page.title)}\n${text(page.answer)}`);
  if (VISUAL_SUBJECT.some((re) => re.test(subject))) return true;
  return [text(page.title), text(page.answer), ...findings.flatMap((f) => [text(f.claim), text(f.evidence)])].some(namesScreenshot);
}

/** The optional note shelf_page_save adds when needsVisual is true (its type is the contract's): the page is saved as
 *  sent, and how to add a figure to the same page. Our own words, never the page's. */
export type EvidenceNote = NonNullable<ShelfPageSaveResult["evidence"]>;

/** `pageUrl` is the page's link (<the shelf's public address>/p/<id>); the REST address sits beside it. */
export function evidenceNote(id: string, pageUrl?: string): EvidenceNote {
  const suffix = `/p/${id}`;
  const url = pageUrl?.endsWith(suffix) ? `${pageUrl.slice(0, -suffix.length)}/v1/pages/${id}` : undefined;
  return {
    needsVisual: true,
    saved: true,
    message: "Saved as sent. This reads as visual research but has no captioned figure, so automatic selection may leave it out. To add one, PUT the whole page again to the same id with the original saving key, adding body.figures (up to 3, each an https or bucket:// image with a caption saying what it shows) and naming the figure in the evidence of the finding it supports.",
    republish: { method: "PUT", path: `/v1/pages/${id}`, ...(url ? { url } : {}) },
  };
}
