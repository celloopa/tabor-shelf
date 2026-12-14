import { practiceError } from "./practice.ts";
import { decodeEntities } from "./media.ts";
// Worker words are data. Only the prototype bundle is executable, in its isolated frame.
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { WorkerPage, PageSummary } from "../generated/types.ts";

export type { WorkerPage };
export const PROTOTYPE_BYTES = 2_000_000;
export const PROTOTYPE_REQUEST_BYTES = 2_500_000;
export const NUL_CHAR = /\u0000/;
const ONE_LINE_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
export const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const VIDEO_MIMES: ReadonlySet<string> = new Set(["video/mp4", "video/webm", "video/quicktime"]);
const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
const CLIP_EXTS = new Set(["mp4", "webm", "mov", "qt"]);
const OTHER_VIDEO_EXTS = new Set(["m4v", "mkv", "avi", "ogv", "m3u8", "flv", "wmv"]);
const UNSUPPORTED_EXTS = new Set([
  "svg", "svgz", "html", "htm", "xhtml", "xml", "js", "mjs", "cjs", "ts", "css",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "json", "yaml", "yml",
  "zip", "tar", "gz", "tgz", "7z", "rar", "exe", "dmg", "pkg", "sh", "bat", "ps1", "wasm",
  "mp3", "wav", "ogg", "flac", "aac", "m4a", "bmp", "ico", "tiff", "tif", "heic", "heif",
]);
const BUCKET_LOCATOR = /^bucket:\/\/([A-Za-z0-9][A-Za-z0-9._-]{0,62})\/([^\s;,'"?#\\\u0000-\u001f\u007f]+)$/;
const LOCAL_NON_MEDIA = /^\/(?:p\/|v1\/|mcp(?:\/|$)|signin(?:\/|$)|signout(?:\/|$))/;
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
const schemas = ["../common", "page", "page-summary"].map((name) =>
  JSON.parse(readFileSync(new URL(`../../contracts/shelf/pages/${name}.schema.json`, import.meta.url), "utf8")));
for (const schema of schemas) ajv.addSchema(schema);
const pageSchema = schemas.find((s) => s.title === "WorkerPage")!;
const itemSchema = JSON.parse(readFileSync(new URL("../../contracts/shelf/item.schema.json", import.meta.url), "utf8"));
const previewUrl = ajv.compile(itemSchema.properties.images.items);

/** Plain http(s) URL with a host and no embedded credentials, whitespace or control characters. */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 8 || value.length > 2048) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && Boolean(url.hostname);
}

/** Well-formed bucket://<bucket>/<key> locator without path traversal, whitespace or CSP-breaking characters. */
function isBucketLocator(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  const m = BUCKET_LOCATOR.exec(value);
  if (!m) return false;
  const segments = m[2]!.split("/");
  return segments.every((s) => s.length > 0 && s !== "." && s !== "..");
}

/** The shelf item contract accepts plain HTTPS previews. A study's own figures can also use bucket locators. */
export function isPagePreview(value: unknown): value is string {
  if (typeof value !== "string" || !previewUrl(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && Boolean(url.hostname);
}

/** Checks a media path's explicit file extension (if any) against the expected slot kind. Extensionless paths pass. */
function mediaExtensionError(path: string, kind: "image" | "clip" | "any"): string | null {
  let clean = path.split(/[?#]/)[0] ?? "";
  try { clean = decodeURIComponent(clean); } catch { /* inspect raw segment */ }
  const seg = clean.split("/").pop() ?? "";
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(seg);
  if (!m) return null;
  const ext = m[1]!.toLowerCase();
  if (kind === "image") {
    if (CLIP_EXTS.has(ext) || OTHER_VIDEO_EXTS.has(ext)) return "expected an image (PNG, JPEG, WebP or GIF), not a video";
    if (UNSUPPORTED_EXTS.has(ext)) return "unsupported image attachment format (use PNG, JPEG, WebP or GIF)";
  } else if (kind === "clip") {
    if (IMAGE_EXTS.has(ext)) return "expected a video clip (MP4, WebM or QuickTime), not an image";
    if (OTHER_VIDEO_EXTS.has(ext)) return "unsupported video clip format (use MP4, WebM or QuickTime)";
    if (UNSUPPORTED_EXTS.has(ext)) return "unsupported clip attachment format (use MP4, WebM or QuickTime)";
  } else {
    if (OTHER_VIDEO_EXTS.has(ext) || UNSUPPORTED_EXTS.has(ext)) return "unsupported media attachment format";
  }
  return null;
}

/** Validates a figure, clip or report image URL/locator and rejects mismatched or unsupported attachment formats. */
export function pageMediaUrlError(value: unknown, kind: "image" | "clip", allowBucket = false): string | null {
  if (typeof value !== "string") return allowBucket ? "must be a valid https URL or bucket:// locator" : "must be a valid https URL";
  if (value.startsWith("bucket://")) {
    if (!allowBucket) return "must be a valid https URL";
    if (!isBucketLocator(value)) return "must be a valid bucket://<bucket>/<key> locator";
    return mediaExtensionError(value.slice("bucket://".length), kind);
  }
  if (!isPagePreview(value)) {
    return allowBucket ? "must be a valid https URL or bucket:// locator without credentials" : "must be a valid https URL without credentials";
  }
  return mediaExtensionError(new URL(value).pathname, kind);
}

/** Whether a URL points at a known non-media route on one of this shelf's own bases (/p/, /v1/, /mcp, /signin). */
export function isLocalNonMediaRoute(url: string, bases: readonly string[]): boolean {
  for (const base of bases) {
    const b = new URL(base.replace(/\/+$/, "") + "/");
    let u: URL;
    try { u = new URL(url, b); } catch { continue; }
    if (u.origin !== b.origin || !u.pathname.startsWith(b.pathname)) continue;
    const rel = "/" + u.pathname.slice(b.pathname.length);
    if (LOCAL_NON_MEDIA.test(rel)) return true;
  }
  return false;
}

export interface TypedMediaRef { url: string; block: string; kind: "image" | "clip" | "any" }

/** Extracts static media references from prototype HTML tags with their expected media kind. */
export function bundleTagMediaRefs(bundle: string): TypedMediaRef[] {
  const refs: TypedMediaRef[] = [];
  for (const tagMatch of bundle.matchAll(/<(img|video|source)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
    const tag = tagMatch[1]!.toLowerCase();
    const attrs = tagMatch[2] ?? "";
    const kind: TypedMediaRef["kind"] = tag === "img" ? "image" : tag === "video" ? "clip" : "any";
    for (const m of attrs.matchAll(/\b(src|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
      const value = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
      const urls = m[1]!.toLowerCase() === "srcset" ? value.split(",").map((s) => s.trim().split(/\s+/)[0]!) : [value];
      for (const url of urls) refs.push({ url, block: "body/bundle", kind });
    }
  }
  return refs;
}

function prototypeMediaError(bundle: string): string | null {
  for (const ref of bundleTagMediaRefs(bundle)) {
    const u = ref.url.trim();
    if (!u) return "body/bundle: media reference must not be blank";
    if (ONE_LINE_CONTROL_CHARS.test(u)) return "body/bundle: media reference must not contain control characters";
    if (/^data:/i.test(u)) {
      if (ref.kind === "clip") return "body/bundle: video clip must not use a data URL";
      const header = u.slice(5, u.indexOf(",") === -1 ? u.length : u.indexOf(",")).split(";")[0]!.trim().toLowerCase();
      if (header && !IMAGE_MIMES.has(header)) return "body/bundle: unsupported data URL media type";
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(u)) {
      if (!/^https:\/\//i.test(u)) return "body/bundle: external media must use https";
      if (!isPagePreview(u)) return "body/bundle: invalid https media URL";
      const extErr = mediaExtensionError(new URL(u).pathname, ref.kind);
      if (extErr) return `body/bundle: ${extErr}`;
      continue;
    }
    const extErr = mediaExtensionError(u, ref.kind);
    if (extErr) return `body/bundle: ${extErr}`;
  }
  return null;
}

// Compile the matching branch so an error names the actual block, never another type's requirements.
const validators = new Map<string, ReturnType<typeof ajv.compile>>(pageSchema.oneOf.map((branch: any) => [
  branch.properties.type.const, ajv.compile({ ...branch, $defs: pageSchema.$defs, $id: `https://contracts.tabor-shelf.invalid/shelf/v1/pages/input-${branch.properties.type.const}.schema.json` }),
]));

/** Returns a repairable error without reflecting content, or null. Enforced by the store as well as REST. */
export function pageDocError(value: unknown): string | null {
  const input = value as WorkerPage | undefined;
  const validate = input && validators.get(input.type);
  if (!validate) return "type: research, concept, comparison or prototype";
  if (!validate(value)) {
    const e = validate.errors?.[0];
    const block = [e?.instancePath?.slice(1), e?.params.missingProperty ?? e?.params.additionalProperty].filter(Boolean).join("/") || "page";
    return `${block}: ${e?.message ?? "invalid"}`;
  }
  const doc = input!;
  if (!doc.title.trim()) return "title: must not be blank";
  if (NUL_CHAR.test(doc.title)) return "title: no NUL bytes";
  if (!doc.answer.trim()) return "answer: must not be blank";
  if (NUL_CHAR.test(doc.answer)) return "answer: no NUL bytes";
  if (doc.answer.trim().split(/[.!?]+(?:\s|$)/u).filter((s) => s.trim()).length > 3) return "answer: at most 3 sentences";
  // Empty required strings must not be disguised as whitespace, and NUL bytes are refused.
  const checkText = (v: unknown, path: string): string | null => {
    if (typeof v === "string") {
      if (!v.trim()) return `${path}: must not be blank`;
      if (NUL_CHAR.test(v)) return `${path}: no NUL bytes`;
      return null;
    }
    if (v && typeof v === "object") {
      for (const [k, child] of Object.entries(v)) {
        const err = checkText(child, `${path}/${k}`);
        if (err) return err;
      }
    }
    return null;
  };
  const textErr = checkText(doc.body, "body");
  if (textErr) return textErr;
  if (pageImages(doc).length > 3) return "images: at most 3 across all blocks";
  if (doc.type === "comparison") {
    const options = doc.body.options;
    for (const [i, o] of options.entries()) {
      const rowKeys = Object.keys(o.rows);
      for (const k of rowKeys) {
        if (!k.trim()) return `body/options/${i}/rows: criterion key must not be blank`;
        if (ONE_LINE_CONTROL_CHARS.test(k)) return `body/options/${i}/rows: criterion key must be one line with no control characters`;
      }
      if (new Set(rowKeys.map((k) => k.trim())).size !== rowKeys.length) return "options/rows: criteria keys must be unique";
    }
    const keys = JSON.stringify(Object.keys(options[0]!.rows).sort());
    if (options.some((o) => JSON.stringify(Object.keys(o.rows).sort()) !== keys)) return "options/rows: the same criteria keys are required on every option";
    if (new Set(options.map((o) => o.name.trim())).size !== options.length) return "options/name: option names must be unique";
    if (!options.some((o) => o.name === doc.body.verdict.winner)) return "verdict/winner: must name an option";
  }
  if (doc.type === "research") {
    const issue = practiceError(doc.body);
    if (issue) return "body/practice: " + issue;
    if (doc.body.embedHtml && !studyEmbed(doc.body.embedHtml)) return "body/embedHtml: use balanced, supported tags without attributes";
    if (doc.body.cover) {
      const err = pageMediaUrlError(doc.body.cover.image, "image", true);
      if (err) return "body/cover/image: " + err;
      if (doc.body.figures?.some(f => f.image === doc.body.cover!.image)) return "body/cover/image: use a distinct cover";
    }
    for (const [i, s] of (doc.body.sources ?? []).entries()) {
      if (!isHttpUrl(s.url)) return `body/sources/${i}/url: must be a valid http(s) URL without credentials`;
    }
    if (doc.body.findings.some((f) => f.source !== undefined && !doc.body.sources?.[f.source])) return "findings/source: must name an existing source index";
    for (const [i, f] of (doc.body.figures ?? []).entries()) {
      const err = pageMediaUrlError(f.image, "image", true);
      if (err) return `body/figures/${i}/image: ${err}`;
    }
  }
  if (doc.type === "concept") {
    if (typeof doc.body.figure.image === "string") {
      const err = pageMediaUrlError(doc.body.figure.image, "image", true);
      if (err) return `body/figure/image: ${err}`;
    }
    if (typeof doc.body.figure.clip === "string") {
      const err = pageMediaUrlError(doc.body.figure.clip, "clip", true);
      if (err) return `body/figure/clip: ${err}`;
    }
  }
  if (doc.type === "prototype") {
    if (Buffer.byteLength(doc.body.bundle, "utf8") > PROTOTYPE_BYTES) return "bundle: at most 2 MB in UTF-8 bytes";
    const protoErr = prototypeMediaError(doc.body.bundle);
    if (protoErr) return protoErr;
  }
  return null;
}

/** Counts occurrences, including repeats. Bundle images also count, with duplicates conservatively counted. */
export function pageImages(doc: WorkerPage): string[] {
  if (doc.type === "research") return [...(doc.body.cover ? [doc.body.cover.image] : []), ...(doc.body.figures ?? []).map((f) => f.image)];
  if (doc.type === "concept") return typeof doc.body.figure.image === "string" ? [doc.body.figure.image] : [];
  if (doc.type === "prototype") return [...doc.body.bundle.matchAll(/<img\b/gi)].map(() => "bundle-image");
  return [];
}

export type StoredPageDoc = Exclude<WorkerPage, { type: "prototype" }> | (Omit<Extract<WorkerPage, { type: "prototype" }>, "body"> & { body: Omit<Extract<WorkerPage, { type: "prototype" }>["body"], "bundle"> });
export interface PageRecord {
  id: string;
  type: WorkerPage["type"] | "report";
  title: string;
  answer: string;
  provider: PageSummary["provider"];
  ticket?: string;
  doc: StoredPageDoc | null;
  version: number;
  publishedAt: string;
  updatedAt: string;
  visibility: PageSummary["visibility"];
}

// Research embeds are native disclosure panels, tables and text. Rebuild only known tags.
// No attributes, executable markup, URLs, raw entities or document-level elements.
export function studyEmbed(html: string): string | null {
  const stack: string[] = [];
  let out = "";
  for (const part of html.split(/(<[^<]*?>)/)) {
    if (!part.startsWith("<")) {
      if (part.includes("<")) return null;
      out += part.replaceAll("&", "&amp;").replaceAll(">", "&gt;");
      continue;
    }
    const match = /^<(\/?)(details|summary|p|strong|em|code|ul|ol|li|table|thead|tbody|tr|th|td)>$/.exec(part);
    if (!match) return null;
    const tag = match[2]!;
    if (match[1]) {
      if (stack.pop() !== tag) return null;
      out += "</" + tag + ">";
    } else {
      if (stack.length >= 12) return null;
      stack.push(tag);
      out += "<" + tag + ">";
    }
  }
  return stack.length || !out.includes("<") ? null : out;
}
