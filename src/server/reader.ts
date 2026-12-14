import type { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { esc } from "./page/html.ts";
import { ShelfError } from "../store/index.ts";

export type Snapshot = { title: string; text: string; sources: string[]; figures: { jpeg: string; caption: string }[] };

export function shareOrigin(value?: string, shelf?: string) {
  if (!value) return "";
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value.replace(/\/$/, "") || (shelf && new URL(shelf).origin === url.origin))
    throw new Error("TABOR_SHARE_URL needs a separate HTTPS origin");
  return url.origin;
}

// A public citation is a plain HTTPS path. Never follow it or load remote images.
export function citation(raw: string, privateHost: string): string | undefined {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname) || u.hostname === privateHost ||
        /(?:^|\.)(?:ts\.net|local|lan|internal|localhost|home|private|onion|localdomain)$/.test(u.hostname) ||
        /(?:^|\/)(?:m|f|s|p|shelf|publish|collect|oauth|signin|token|invite)(?:\/|$)/i.test(decodeURIComponent(u.pathname)) ||
        /[@\\]|[a-z0-9_-]{40,}/i.test(decodeURIComponent(u.pathname))) return;
    return u.href;
  } catch { return; }
}

export function checkCopy(text: string) {
  if (/(?:[a-z]+:\/\/|www\.|@|\.ts\.net\b|localhost\b|(?:^|[\s(])\/(?:shelf|p|m|f|s)\/|\b(?:bearer|password|api[_ -]?key|secret|token)\s*[:= ]|-----BEGIN |[a-z0-9_-]{40,}|\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b)/im.test(text))
    throw new ShelfError("invalid", "Remove addresses, handles, IDs and credentials from the text. Put public links in Sources.");
}

export function readerHtml(s: Snapshot, controls = "") {
  const intro = s.text.split("\n").find(t => t && !t.startsWith("#")) ?? "";
  const body = s.text.split(/\n+/).map(line => /^#{1,4} /.test(line) ? `<h2>${esc(line.replace(/^#{1,4} /, ""))}</h2>` : `<p>${esc(line)}</p>`).join("");
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(s.title)}</title><meta property="og:type" content="article"><meta property="og:title" content="${esc(s.title)}"><meta property="og:description" content="${esc(intro.slice(0,180))}">
<style>body{margin:0;background:#faf9f3;color:#193b33;font:1.16rem/1.65 Georgia,serif}main,aside{max-width:39rem;margin:auto;padding:2rem 6%;overflow-wrap:anywhere}h1,h2,aside,figcaption,footer{font-family:system-ui,sans-serif;line-height:1.2}h1{font-size:clamp(2rem,6vw,3rem);letter-spacing:-.04em}h2{margin-top:2em;font-size:1.45rem}a{color:#176853}img{width:100%}figure{margin:2em 0}figcaption,footer{font-size:.9rem}aside{background:#e4edde}button{font:inherit;padding:.6em}footer{margin:4em 0}</style>
<body>${controls}<main><article><h1>${esc(s.title)}</h1>${body}${s.figures.map(f => `<figure><img src="data:image/jpeg;base64,${f.jpeg}" alt="${esc(f.caption)}"><figcaption>${esc(f.caption)}</figcaption></figure>`).join("")}
${s.sources.length ? `<h2>Sources</h2><ol>${s.sources.map(url => `<li><a rel="noreferrer nofollow" href="${esc(url)}">${esc(url)}</a></li>`).join("")}</ol>` : ""}</article><footer>Shared from Tabor</footer></main></body></html>`;
}

// No fallback to the private application. Even the pictures are part of this one snapshot.
export function createReader(db: DatabaseSync) {
  const app = new Hono();
  app.use("*", async (c,next) => {
    c.header("Cache-Control","private, no-store");
    c.header("Referrer-Policy","no-referrer");
    c.header("X-Robots-Tag","noindex, nofollow, noarchive, nosnippet, noimageindex");
    c.header("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    c.header("X-Content-Type-Options","nosniff");
    await next();
  });
  app.onError((_,c) => c.notFound());
  app.get("/s/:token", c => {
    const token = c.req.param("token");
    if (!/^[\w-]{43}$/.test(token)) return c.notFound();
    const row = db.prepare("SELECT published FROM publications WHERE token=?").get(token);
    return typeof row?.published === "string" ? c.html(readerHtml(JSON.parse(row.published))) : c.notFound();
  });
  return app;
}
