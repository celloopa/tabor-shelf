// Local authoring only. No provider, publication or key is selected by an incoming article.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import sharp from "sharp";

async function render(html: string, width: number, height: number) {
  if (Buffer.byteLength(html) > 4_000_000) throw Error("Use a smaller HTML source");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height }, javaScriptEnabled: false,
      offline: true, serviceWorkers: "block", reducedMotion: "reduce", acceptDownloads: false });
    await page.route("**/*", route => route.abort());
    const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
    await page.setContent('<!doctype html><meta http-equiv="Content-Security-Policy" content="' + policy +
      '"><style>body{margin:0}*{animation:none!important;transition:none!important}</style>' + html, { timeout: 10000 });
    const ok = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
      document.documentElement.scrollHeight <= innerHeight && Array.from(document.images).every(i => i.naturalWidth > 0));
    if (!ok || page.url() !== "about:blank") throw Error("Fix overflowing content or missing inline images");
    return await page.screenshot({ type: "png", timeout: 10000 });
  } finally { await browser.close(); }
}

function generated(provider: string, input: Buffer, width: number, height: number): Buffer {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(provider)) throw Error("Invalid provider name");
  const name = "TABOR_ART_" + provider.toUpperCase().replaceAll("-", "_");
  const adapter = process.env[name];
  if (!adapter || !isAbsolute(adapter)) throw Error("Set " + name + " to a trusted absolute adapter path or import a finished image");
  const prompt = input.toString("utf8").trim();
  if (!prompt || prompt.length > 6000 || prompt.includes("\0")) throw Error("Use a short text prompt");
  const result = spawnSync(adapter, [], { input: JSON.stringify({ provider, prompt, width, height }),
    shell: false, timeout: 180000, maxBuffer: 12_000_000, stdio: ["pipe", "pipe", "ignore"] });
  if (result.error || result.status !== 0) throw Error(provider + " adapter failed. No provider fallback");
  return result.stdout;
}

export async function art(args: string[]) {
  const { values: v, positionals } = parseArgs({ args, allowPositionals: true, options: {
    via: { type: "string", default: "local" }, size: { type: "string", default: "1200x800" },
    credit: { type: "string" }, role: { type: "string", default: "figure" },
  } });
  const [input, output] = positionals;
  if (!input || !output || positionals.length !== 2 || !output.endsWith(".png") || !["cover", "figure"].includes(v.role))
    throw Error("study-art.ts [--via local|gemini|codex] [--role cover|figure] input output.png");
  if (!/^\d{3,4}x\d{3,4}$/.test(v.size)) throw Error("Use WIDTHxHEIGHT");
  const [width, height] = v.size.split("x").map(Number) as [number, number];
  if (Math.max(width, height) > 2400) throw Error("Maximum dimension 2400");
  const ext = extname(input).toLowerCase();
  const source = readFileSync(input);
  const imported = [".png", ".jpg", ".jpeg", ".webp"].includes(ext);
  if (v.credit && (!imported || !/^[a-z][a-z0-9-]{0,39}$/.test(v.credit))) throw Error("Credit only an imported image");
  let bytes: Buffer;
  if (v.via !== "local") {
    if (ext !== ".txt" || v.credit) throw Error("A provider accepts only a reviewed .txt prompt");
    bytes = generated(v.via, source, width, height);
  } else if (ext === ".html") bytes = await render(source.toString("utf8"), width, height);
  else if (imported) bytes = source;
  else throw Error("Use HTML or an existing PNG, JPEG or WebP");
  const img = sharp(bytes, { limitInputPixels: 24_000_000 });
  if (!["png","jpeg","webp"].includes((await img.metadata()).format ?? "")) throw Error("Expected a still raster image");
  const { data, info } = await img.rotate().resize({ width, height, fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
  if (data.length > 2_000_000) throw Error("Over the Shelf limit. Reduce --size");
  writeFileSync(output, data, { flag: "wx", mode: 0o600 });
  return { role: v.role, createdWith: v.credit ?? v.via, width: info.width, height: info.height, file: output };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  console.log(JSON.stringify(await art(process.argv.slice(2))));
