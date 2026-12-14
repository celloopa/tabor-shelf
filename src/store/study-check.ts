import { pageDocError, isPagePreview, type WorkerPage } from "./page-doc.ts";
import { studyVoice } from "./voice.ts";
import { needsVisual } from "./evidence.ts";

export function studyError(input: unknown): string | null {
  const error = pageDocError(input);
  if (error) return error;
  const page = input as WorkerPage;
  if (page.type !== "research") return "Use type research.";
  if (needsVisual(page)) return "Add a captioned figure for this visual study.";
  const { findings, figures = [] } = page.body;
  for (const { url } of page.body.sources ?? []) {
    if (!URL.canParse(url) || new URL(url).protocol !== "https:" || new URL(url).username || new URL(url).password)
      return "Use a shareable HTTPS source without embedded credentials.";
  }
  const cited = new Set<number>();
  for (const [index, finding] of findings.entries()) {
    for (const match of finding.evidence.matchAll(/\bfigure\s+(\d+)\b/gi)) {
      const n = Number(match[1]);
      if (!figures[n - 1]) return `Finding ${index + 1} cites missing Figure ${n}.`;
      cited.add(n);
    }
  }
  const images = new Set<string>();
  const cover = page.body.cover;
  if (cover && (!isPagePreview(cover.image) || new URL(cover.image).search || new URL(cover.image).hash)) return "Use an HTTPS shelf upload for the cover.";
  if (cover) images.add(cover.image);
  for (const [i, figure] of figures.entries()) {
    const label = `Figure ${i + 1}`;
    if (!isPagePreview(figure.image) || new URL(figure.image).search || new URL(figure.image).hash) return `${label} needs an HTTPS shelf upload URL.`;
    if (images.has(figure.image)) return `${label} repeats an image. Cite the existing figure again.`;
    images.add(figure.image);
    if (!cited.has(i + 1)) return `Name ${label} in the evidence it supports.`;
    if (!new RegExp(`^${label}\\b[.:— -]*[\\p{L}\\p{N}]`, "iu").test(figure.caption.trim()))
      return `Start the caption with ${label} and describe the observation.`;
  }
  return studyVoice(page.title, page.answer, page.body);
}
