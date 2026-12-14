// APP-162: canonical intake validation across typed pages (research, concept, comparison, prototype),
// Markdown reports and edited article editions over public REST and MCP APIs, with zero partial writes.
// Synthetic fixtures only; preserves valid text-only saves and external HTTPS references.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { articleSource, saveArticle } from "../src/server/articles.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { png } from "./fixtures/images.ts";
import { assertResult, harness } from "./server-harness.ts";

const PNG = png();

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "tab162-files-"));
  let clock = new Date("2026-12-05T12:00:00Z");
  const h = harness({
    shelf: { now: () => clock, autoIntake: true },
    deps: {
      basePath: "/shelf",
      publicUrl: "https://shelf.example/shelf",
      ratePerMinute: 1000,
      files: { localDir: dir },
    },
  });
  h.keys.worker = h.shelf.mintKey({ name: "page-worker", handle: "worker", scopes: ["shelf:page"] });
  h.keys.other = h.shelf.mintKey({ name: "other-worker", handle: "worker", scopes: ["shelf:page"] });
  h.keys.curator = h.shelf.mintKey({ name: "curator", handle: "curator", scopes: ["shelf:read", "shelf:curate"] });

  const rest = (method: string, path: string, key = h.keys.researcher!, body?: unknown) => h.app.request(`/shelf${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const uploadMedia = (key = h.keys.researcher!) => h.app.request("/shelf/v1/media", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "image/png" },
    body: new Uint8Array(PNG),
  });
  const uploadItemPng = (itemId: string, key = h.keys.researcher!) => h.app.request(`/shelf/v1/items/${itemId}/files`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "image/png" },
    body: new Uint8Array(PNG),
  });
  const insertItemFile = (itemId: string, id: string, mime: string) => {
    h.shelf.db.prepare("INSERT INTO item_files (id, item_id, r2_key, mime, bytes, sha256, source_url, added_by, added_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, itemId, `items/${itemId}/${id}.bin`, mime, 16, "0".repeat(64), null, "researcher", clock.toISOString());
    return `https://shelf.example/shelf/f/${id}`;
  };
  const count = (table: string) => Number((h.shelf.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  const tick = () => { clock = new Date(clock.getTime() + 60_000); };
  const close = () => {
    h.app.page.shutdown();
    h.shelf.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { ...h, rest, uploadMedia, uploadItemPng, insertItemFile, count, tick, close };
}

const clone = <T>(v: T): T => structuredClone(v);
const byType = (type: string) => clone(typedFixtures.find((f) => f.type === type)!) as any;

test("typed pages: blank/invalid fields, NUL bytes, broken source URLs, bad bucket locators and comparison keys are refused with no partial writes", async () => {
  const h = setup();
  try {
    // Research: NUL bytes, broken source URLs, malformed bucket locators, invalid HTTPS figure URLs
    const badResearchCases: Array<[string, (p: any) => void, RegExp]> = [
      ["NUL in title", (p) => { p.title = "Study\u0000title"; }, /^title:/],
      ["NUL in answer", (p) => { p.answer = "Short\u0000answer."; }, /^answer:/],
      ["NUL in evidence", (p) => { p.body.findings[0].evidence = "Observed\u0000value."; }, /body\/findings\/0\/evidence/],
      ["credentials in source URL", (p) => { p.body.sources[0].url = "https://user:pass@example.com/notes"; }, /body\/sources\/0\/url/],
      ["invalid port in source URL", (p) => { p.body.sources[0].url = "https://example.com:99999/notes"; }, /body\/sources\/0\/url/],
      ["bare https:// figure", (p) => { p.body.figures = [{ image: "https://", caption: "Broken" }]; }, /body\/figures\/0\/image/],
      ["credentials in figure URL", (p) => { p.body.figures = [{ image: "https://u:p@example.com/a.png", caption: "Creds" }]; }, /body\/figures\/0\/image/],
      ["CSP semicolon in figure URL", (p) => { p.body.figures = [{ image: "https://images.example.com/a.png;script-src", caption: "Bad" }]; }, /body\/figures\/0\/image/],
      ["spaces in figure URL", (p) => { p.body.figures = [{ image: "https://images.example.com/a b.png", caption: "Spaces" }]; }, /body\/figures\/0\/image/],
      ["bare bucket:// locator", (p) => { p.body.figures = [{ image: "bucket://", caption: "Empty" }]; }, /body\/figures\/0\/image/],
      ["bucket locator missing key", (p) => { p.body.figures = [{ image: "bucket://sample", caption: "No key" }]; }, /body\/figures\/0\/image/],
      ["bucket locator empty key", (p) => { p.body.figures = [{ image: "bucket://sample/", caption: "Empty key" }]; }, /body\/figures\/0\/image/],
      ["bucket path traversal", (p) => { p.body.figures = [{ image: "bucket://sample/../secret.png", caption: "Traversal" }]; }, /body\/figures\/0\/image/],
      ["bucket whitespace", (p) => { p.body.figures = [{ image: "bucket://sample/a b.png", caption: "Space" }]; }, /body\/figures\/0\/image/],
    ];
    for (const [label, mutate, expected] of badResearchCases) {
      const p = byType("research");
      mutate(p);
      const res = await h.rest("POST", "/v1/pages", h.keys.researcher!, p);
      assert.equal(res.status, 400, `REST ${label}`);
      assert.match(((await res.json()) as any).error.message, expected, `REST ${label}`);
      const mcp = await h.call("researcher", "shelf_page_save", p);
      assert.equal(mcp.isError, true, `MCP ${label}`);
      assert.equal(mcp.out.error.code, "invalid", `MCP ${label}`);
    }

    // Comparison: blank/whitespace/control/duplicate criteria keys and trimmed duplicate option names
    const badComparisonCases: Array<[string, (p: any) => void, RegExp]> = [
      ["empty criterion key", (p) => { p.body.options[0].rows = { "": "a" }; p.body.options[1].rows = { "": "b" }; }, /rows/],
      ["whitespace criterion key", (p) => { p.body.options[0].rows = { "   ": "a" }; p.body.options[1].rows = { "   ": "b" }; }, /rows/],
      ["multiline criterion key", (p) => { p.body.options[0].rows = { "Speed\nnow": "a" }; p.body.options[1].rows = { "Speed\nnow": "b" }; }, /rows/],
      ["trimmed duplicate criterion keys", (p) => {
        p.body.options[0].rows = { Speed: "a", " Speed ": "b" };
        p.body.options[1].rows = { Speed: "c", " Speed ": "d" };
      }, /rows/],
      ["trimmed duplicate option names", (p) => { p.body.options[1].name = ` ${p.body.options[0].name} `; }, /options\/name/],
    ];
    for (const [label, mutate, expected] of badComparisonCases) {
      const p = byType("comparison");
      mutate(p);
      const res = await h.rest("POST", "/v1/pages", h.keys.researcher!, p);
      assert.equal(res.status, 400, label);
      assert.match(((await res.json()) as any).error.message, expected, label);
    }

    // Concept: malformed image & clip URLs
    for (const figure of [
      { image: "https://", caption: "Bare" },
      { image: "https://u:p@example.com/a.png", caption: "Creds" },
      { image: "bucket://sample/../escape.png", caption: "Traversal" },
      { clip: "https://", caption: "Bare clip" },
      { clip: "https://u:p@example.com/v.mp4", caption: "Clip creds" },
      { clip: "bucket://sample/", caption: "Empty clip key" },
    ]) {
      const p = byType("concept");
      p.body.figure = figure;
      const res = await h.rest("POST", "/v1/pages", h.keys.researcher!, p);
      assert.equal(res.status, 400, JSON.stringify(figure));
      assert.match(((await res.json()) as any).error.message, /body\/figure\/(image|clip)/);
    }

    // Zero partial writes across all tables
    for (const table of ["pages", "page_bundles", "page_references", "intake_changes"]) {
      assert.equal(h.count(table), 0, `${table} must remain empty`);
    }
  } finally { h.close(); }
});

test("media mismatches and unsupported attachments are refused across external URLs, local /m/ media and local /f/ files", async () => {
  const h = setup();
  try {
    // Seed local /m/ image (owned by researcher and by other)
    const ownMedia = (await (await h.uploadMedia(h.keys.researcher!)).json()) as { id: string; url: string };
    const otherMedia = (await (await h.uploadMedia(h.keys.other!)).json()) as { id: string; url: string };

    // Seed kept shared item, private item, and tossed item with local /f/ attachments
    const sharedItem = h.shelf.save({ actor: h.owner, text: "Shared synthetic item for attachment checks." }).item!;
    const privateItem = h.shelf.save({ actor: h.owner, text: "Private synthetic item." }).item!;
    h.shelf.setVisibility({ actor: h.owner, id: privateItem.id, visibility: "private" });
    const tossedItem = h.shelf.save({ actor: h.owner, text: "Tossed synthetic item." }).item!;
    h.shelf.review({ actor: h.owner, ids: [tossedItem.id], action: "toss" });

    const sharedPngRes = await h.uploadItemPng(sharedItem.id, h.keys.researcher!);
    assert.equal(sharedPngRes.status, 201);
    const sharedPngUrl = `https://shelf.example/shelf${((await sharedPngRes.json()) as { url: string }).url}`;
    const sharedMp4Url = h.insertItemFile(sharedItem.id, "01JFILE0000000000000000001", "video/mp4");
    const sharedPdfUrl = h.insertItemFile(sharedItem.id, "01JFILE0000000000000000002", "application/pdf");
    const privatePngUrl = h.insertItemFile(privateItem.id, "01JFILE0000000000000000003", "image/png");
    const tossedPngUrl = h.insertItemFile(tossedItem.id, "01JFILE0000000000000000004", "image/png");
    const missingFileUrl = "https://shelf.example/shelf/f/01JFILE9999999999999999999";
    const pageRouteUrl = "https://shelf.example/shelf/p/01JPAGE0000000000000000001";

    // 1. Image slots (research figure, concept image, report images) refuse videos, unsupported attachments, broken /f/, private/tossed /f/, /p/ routes
    const badImages = [
      "https://images.example.com/clip.mp4",
      "https://images.example.com/clip.webm",
      "https://images.example.com/icon.svg",
      "https://images.example.com/doc.pdf",
      "https://images.example.com/archive.zip",
      "https://images.example.com/audio.mp3",
      sharedMp4Url,
      sharedPdfUrl,
      privatePngUrl,
      tossedPngUrl,
      missingFileUrl,
      pageRouteUrl,
    ];
    for (const url of badImages) {
      const research = byType("research");
      research.body.figures = [{ image: url, caption: "Invalid media" }];
      const r1 = await h.rest("POST", "/v1/pages", h.keys.researcher!, research);
      assert.equal(r1.status, 400, `research REST ${url}`);
      assert.match(((await r1.json()) as any).error.message, /body\/figures\/0\/image/);

      const mcpResearch = await h.call("researcher", "shelf_page_save", research);
      assert.equal(mcpResearch.isError, true, `research MCP ${url}`);
      assert.equal(mcpResearch.out.error.code, "invalid");

      const concept = byType("concept");
      concept.body.figure = { image: url, caption: "Invalid media" };
      const r2 = await h.rest("POST", "/v1/pages", h.keys.researcher!, concept);
      assert.equal(r2.status, 400, `concept image REST ${url}`);
      assert.match(((await r2.json()) as any).error.message, /body\/figure\/image/);

      const report = { title: "Bad media report", body: `Report body referencing ${url}`, images: [url] };
      const r3 = await h.rest("POST", "/v1/pages", h.keys.researcher!, report);
      assert.equal(r3.status, 400, `report REST ${url}`);
      assert.match(((await r3.json()) as any).error.message, /images\/0/);

      const mcpReport = await h.call("researcher", "shelf_page_save", report);
      assert.equal(mcpReport.isError, true, `report MCP ${url}`);
      assert.equal(mcpReport.out.error.code, "invalid");
    }

    // Bucket locators with video/unsupported extensions are also refused in image slots
    for (const badBucket of ["bucket://sample/clip.mp4", "bucket://sample/doc.pdf", "bucket://sample/icon.svg"]) {
      const research = byType("research");
      research.body.figures = [{ image: badBucket, caption: "Bad bucket" }];
      assert.equal((await h.rest("POST", "/v1/pages", h.keys.researcher!, research)).status, 400, badBucket);
    }

    // A shelf:page-only key cannot reference an item attachment /f/<id> (cannot read items)
    const pageOnlyResearch = byType("research");
    pageOnlyResearch.body.figures = [{ image: sharedPngUrl, caption: "Not readable by page-only key" }];
    const pageOnlyRes = await h.rest("POST", "/v1/pages", h.keys.worker!, pageOnlyResearch);
    assert.equal(pageOnlyRes.status, 400);
    assert.match(((await pageOnlyRes.json()) as any).error.message, /body\/figures\/0\/image/);

    // 2. Clip slot (concept.body.figure.clip) refuses images (external, /m/ own & foreign, /f/ image), unsupported attachments, broken /f/ & /p/
    const badClips = [
      "https://images.example.com/photo.png",
      "https://images.example.com/photo.jpg",
      "https://images.example.com/doc.pdf",
      "https://images.example.com/icon.svg",
      "https://images.example.com/legacy.avi",
      "bucket://sample/photo.png",
      ownMedia.url,
      otherMedia.url,
      "https://shelf.example/shelf/m/01JMISSING0000000000000001",
      sharedPngUrl,
      sharedPdfUrl,
      privatePngUrl,
      missingFileUrl,
      pageRouteUrl,
    ];
    for (const clip of badClips) {
      const concept = byType("concept");
      concept.body.figure = { clip, caption: "Bad clip" };
      const res = await h.rest("POST", "/v1/pages", h.keys.researcher!, concept);
      assert.equal(res.status, 400, `concept clip ${clip}`);
      assert.match(((await res.json()) as any).error.message, /body\/figure\/clip/);
    }

    assert.equal(h.count("pages"), 0, "no invalid page should have been stored");

    // 3. Positive: readable local /f/ PNG works in research & report; readable local /f/ MP4 works in concept clip
    const okResearch = byType("research");
    okResearch.body.figures = [{ image: sharedPngUrl, caption: "Attached PNG figure" }];
    const okR = await h.call("researcher", "shelf_page_save", okResearch);
    assert.equal(okR.isError, false, JSON.stringify(okR.out));
    assertResult("shelf_page_save", okR.out);

    const okClip = byType("concept");
    okClip.body.figure = { clip: sharedMp4Url, caption: "Attached MP4 clip" };
    assert.equal((await h.rest("POST", "/v1/pages", h.keys.researcher!, okClip)).status, 201);

    const okReport = { title: "Report with attached image", body: `See ![chart](${sharedPngUrl})`, images: [sharedPngUrl] };
    assert.equal((await h.rest("POST", "/v1/pages", h.keys.researcher!, okReport)).status, 201);
  } finally { h.close(); }
});

test("prototype bundles: blank, unsafe, mismatched and broken static media refs are refused; valid refs succeed", async () => {
  const h = setup();
  try {
    const mediaResponse = await h.uploadMedia();
    const ownMedia = await mediaResponse.json() as { url: string };
    const sharedItem = h.shelf.save({ actor: h.owner, text: "Item for prototype checks." }).item!;
    const sharedMp4Url = h.insertItemFile(sharedItem.id, "01JFILE0000000000000000010", "video/mp4");

    const badBundles = [
      `<img src="">`,
      `<img src="   ">`,
      `<img src="javascript:alert(1)">`,
      `<img src="http://images.example.com/a.png">`,
      `<img src="https://u:p@example.com/a.png">`,
      `<img src="https://images.example.com/clip.mp4">`,
      `<img src="https://images.example.com/doc.pdf">`,
      `<img src="data:image/svg+xml,<svg/>">`,
      `<video src="https://images.example.com/photo.png"></video>`,
      `<video src="${ownMedia.url}"></video>`,
      `<img src="${sharedMp4Url}">`,
      `<img src="/shelf/f/01JMISSING0000000000000002">`,
    ];
    for (const bundle of badBundles) {
      const proto = byType("prototype");
      proto.body.bundle = bundle;
      const res = await h.rest("POST", "/v1/pages", h.keys.researcher!, proto);
      assert.equal(res.status, 400, bundle);
      assert.match(((await res.json()) as any).error.message, /body\/bundle/);
    }
    assert.equal(h.count("pages"), 0);
    assert.equal(h.count("page_bundles"), 0);

    // Positive: data:,x, data:image/png, external HTTPS image/video, own /m/ image
    const goodProto = byType("prototype");
    goodProto.body.bundle = `<img src="data:,x"><img src="${ownMedia.url}"><img src="https://images.example.com/ok.png"><video src="https://images.example.com/ok.mp4"></video>`;
    assert.equal((await h.rest("POST", "/v1/pages", h.keys.researcher!, goodProto)).status, 201);
  } finally { h.close(); }
});

test("republish atomicity: invalid PUT across typed pages and reports leaves stored state and version untouched", async () => {
  const h = setup();
  try {
    const research = byType("research");
    const created = (await (await h.rest("POST", "/v1/pages", h.keys.researcher!, research)).json()) as { id: string; updatedAt: string };
    const report = (await (await h.rest("POST", "/v1/pages", h.keys.researcher!, { title: "Original report", body: "Initial report body." })).json()) as { id: string };
    h.tick();

    // Invalid research republish (video in image slot)
    const badResearch = byType("research");
    badResearch.title = "Should not persist";
    badResearch.body.figures = [{ image: "https://images.example.com/clip.mp4", caption: "Wrong type" }];
    const r1 = await h.rest("PUT", `/v1/pages/${created.id}`, h.keys.researcher!, badResearch);
    assert.equal(r1.status, 400);
    assert.match(((await r1.json()) as any).error.message, /body\/figures\/0\/image/);

    const afterResearch = h.shelf.getPage({ actor: h.owner, id: created.id })!;
    assert.equal(afterResearch.version, 1);
    assert.equal(afterResearch.title, research.title);
    assert.equal(afterResearch.updatedAt, created.updatedAt);

    // Invalid report republish (NUL byte in body, unsupported attachment in images)
    for (const bad of [
      { title: "Changed", body: "Has\u0000null" },
      { title: "Changed", body: "Body", images: ["https://images.example.com/report.pdf"] },
    ]) {
      const r2 = await h.rest("PUT", `/v1/pages/${report.id}`, h.keys.researcher!, bad);
      assert.equal(r2.status, 400);
    }
    const afterReport = h.shelf.getPage({ actor: h.owner, id: report.id })!;
    assert.equal(afterReport.version, 1);
    assert.equal(afterReport.title, "Original report");
    assert.equal(h.shelf.get({ actor: h.owner, id: report.id })!.body, "Initial report body.");
  } finally { h.close(); }
});

test("edited editions (shelf_article_save): malformed markdown, raw HTML, broken links and unlisted images are refused; valid editions succeed", async () => {
  const h = setup();
  try {
    const figureUrl = "https://images.example.com/study-fig.png";
    const research = byType("research");
    research.body.figures = [{ image: figureUrl, caption: "Figure 1. Sample screen." }];
    const savedResearch = await h.call("researcher", "shelf_page_save", research);
    assert.equal(savedResearch.isError, false);
    const researchId = savedResearch.out.id as string;
    const researchRev = articleSource(h.shelf, h.owner, researchId)!.revision;

    const reportImage = "https://images.example.com/report-chart.png";
    const savedReport = await h.call("researcher", "shelf_page_save", { title: "Latency report", body: `Summary with ![chart](${reportImage}).`, images: [reportImage] });
    assert.equal(savedReport.isError, false);
    const reportId = savedReport.out.id as string;
    const reportRev = articleSource(h.shelf, h.owner, reportId)!.revision;

    const ideaId = h.shelf.save({ actor: h.owner, text: "A kept shared idea note about reading speed." }).item!.id;
    const ideaRev = articleSource(h.shelf, h.owner, ideaId)!.revision;

    const badDrafts: Array<[string, Record<string, unknown>, RegExp]> = [
      ["only matching heading", { title: "Study heading", markdown: "# Study heading\n\n   " }, /content beyond the title/],
      ["markers only", { title: "Study heading", markdown: "---\n\n# \n\n> " }, /readable content/],
      ["unclosed code fence", { title: "Study heading", markdown: "Intro.\n\n```ts\nconst x = 1;" }, /unclosed fenced code block/],
      ["raw script tag", { title: "Study heading", markdown: "Intro.\n\n<script>alert(1)</script>" }, /raw HTML/],
      ["raw img tag", { title: "Study heading", markdown: `Intro.\n\n<img src="${figureUrl}">` }, /raw HTML/],
      ["empty link target", { title: "Study heading", markdown: "Read [the notes]()." }, /malformed link URL/],
      ["javascript link", { title: "Study heading", markdown: "Read [the notes](javascript:alert(1))." }, /valid http\(s\) URLs/],
      ["credentials link", { title: "Study heading", markdown: "Read [the notes](https://u:p@example.com/a)." }, /valid http\(s\) URLs/],
      ["relative link", { title: "Study heading", markdown: "Read [the notes](/local/path)." }, /valid http\(s\) URLs/],
      ["blank link text", { title: "Study heading", markdown: "Read [   ](https://example.com/a)." }, /link text must not be blank/],
      ["unclosed link paren", { title: "Study heading", markdown: "Read [the notes](https://example.com/a" }, /missing closing parenthesis/],
      ["bad autolink scheme", { title: "Study heading", markdown: "See <javascript:alert(1)>." }, /valid http\(s\) URLs/],
      ["unlisted image", { title: "Study heading", markdown: "Body.\n\n![Other](https://evil.example.com/other.png)" }, /original's own HTTPS figures/],
      ["video in image markdown", { title: "Study heading", markdown: "Body.\n\n![Clip](https://images.example.com/clip.mp4)" }, /expected an image/],
      ["blank image alt text", { title: "Study heading", markdown: `Body.\n\n![](${figureUrl})` }, /alt text/],
      ["unclosed image paren", { title: "Study heading", markdown: `Body.\n\n![Caption](${figureUrl}` }, /missing closing parenthesis/],
    ];
    for (const [label, patch, expected] of badDrafts) {
      const args = { id: researchId, revision: researchRev, title: "Study heading", summary: "A short summary.", markdown: "Body.", changes: "", ...patch };
      const r = await h.call("curator", "shelf_article_save", args);
      assert.equal(r.isError, true, `MCP ${label}`);
      assert.equal(r.out.error.code, "invalid", `MCP ${label}`);
      assert.match(r.out.error.message, expected, `MCP ${label}`);
    }

    // Idea notes have no figures, so any Markdown image in an idea edition is refused
    const ideaImg = await h.call("curator", "shelf_article_save", {
      id: ideaId, revision: ideaRev, title: "Idea summary", summary: "Short summary.",
      markdown: `Reading speed notes.\n\n![Unlisted](${figureUrl})`, changes: "",
    });
    assert.equal(ideaImg.isError, true);
    assert.match(ideaImg.out.error.message, /original's own HTTPS figures/);
    assert.equal(h.count("article_editions"), 0, "no malformed edition should be stored");

    // Non-plain array draft refused directly
    assert.throws(() => saveArticle(h.shelf, h.owner, researchId, researchRev, [] as unknown as never), (e: any) => e.code === "invalid");

    // Positive: valid article over research with its own figure, code block containing HTML, balanced-paren URL and autolink
    const goodResearchEdition = await h.call("curator", "shelf_article_save", {
      id: researchId, revision: researchRev,
      title: "Where the sample reading flow slows down",
      summary: "Placing the answer first cut the time readers spent searching.",
      markdown: [
        "## Reading order",
        "Six synthetic readers located the decision faster when the answer appeared above the sources.",
        `![Figure 1. Sample screen.](${figureUrl})`,
        "Reference: [Notes (v2)](https://example.com/notes_(v2) \"Reading notes\") and <https://example.com/reading-notes>.",
        "Code sample mentioning `<script>` inline:",
        "```html",
        "<script>exampleOnly()</script>",
        "```",
      ].join("\n\n"),
      changes: "",
    });
    assert.equal(goodResearchEdition.isError, false, JSON.stringify(goodResearchEdition.out));
    assertResult("shelf_article_save", goodResearchEdition.out);
    assert.equal(goodResearchEdition.out.changed, true);

    // A malformed retry at the same revision must still be refused (not masked as changed: false)
    const badRetry = await h.call("curator", "shelf_article_save", {
      id: researchId, revision: researchRev,
      title: "Where the sample reading flow slows down",
      summary: "Short summary.",
      markdown: "# Where the sample reading flow slows down\n\n",
      changes: "",
    });
    assert.equal(badRetry.isError, true);
    assert.equal(badRetry.out.error.code, "invalid");

    // Positive: valid article over report embedding the report's own image, and text-only article over idea
    const goodReportEdition = await h.call("curator", "shelf_article_save", {
      id: reportId, revision: reportRev,
      title: "Latency report summary",
      summary: "Median latency stayed flat across runs.",
      markdown: `The test harness held steady.\n\n![Latency chart](${reportImage})`,
      changes: "",
    });
    assert.equal(goodReportEdition.isError, false, JSON.stringify(goodReportEdition.out));

    const goodIdeaEdition = await h.call("curator", "shelf_article_save", {
      id: ideaId, revision: ideaRev,
      title: "Reading speed note",
      summary: "Short sentences aid scanning.",
      markdown: "Keep the main point in the opening sentence so readers can scan quickly.",
      changes: "",
    });
    assert.equal(goodIdeaEdition.isError, false, JSON.stringify(goodIdeaEdition.out));
    assert.equal(h.count("article_editions"), 3);
  } finally { h.close(); }
});

test("preserves existing valid text-only saves, extensionless/query external HTTPS references and valid bucket locators", async () => {
  const h = setup();
  try {
    // Text-only research (no figures, no sources) over MCP
    const textResearch = await h.call("researcher", "shelf_page_save", {
      type: "research", provider: "codex", title: "Queue retry count",
      answer: "One synthetic job retried after a brief pause.",
      body: { findings: [{ claim: "Retries stayed rare.", evidence: "One retry occurred across 90 local runs." }], unknowns: "Peak load was not measured." },
    });
    assert.equal(textResearch.isError, false, JSON.stringify(textResearch.out));
    assertResult("shelf_page_save", textResearch.out);

    // Text-only Markdown report (no images) over MCP and REST
    const textReportMcp = await h.call("researcher", "shelf_page_save", { title: "Plain text report", body: "All local checks finished cleanly." });
    assert.equal(textReportMcp.isError, false, JSON.stringify(textReportMcp.out));
    const textReportRest = await h.rest("POST", "/v1/pages", h.keys.researcher!, { title: "Plain REST report", body: "Second plain report body." });
    assert.equal(textReportRest.status, 201);

    // External HTTPS references: extensionless CDN URL, query string image, bucket locator, external MP4/WebM/MOV clip
    const extResearch = byType("research");
    extResearch.title = "External references study";
    extResearch.body.sources = [
      { title: "HTTP ref", url: "http://example.com/plain" },
      { title: "HTTPS ref", url: "https://example.org/secure?page=2#top" },
    ];
    extResearch.body.figures = [
      { image: "https://cdn.example.com/media/abc123", caption: "Extensionless CDN figure." },
      { image: "https://images.example.com/shot.png?v=2", caption: "Query-string PNG figure." },
      { image: "bucket://sample/figure.png", caption: "Valid bucket locator." },
    ];
    assert.equal((await h.rest("POST", "/v1/pages", h.keys.researcher!, extResearch)).status, 201);

    for (const clip of ["https://cdn.example.com/video/clip1", "https://images.example.com/demo.mp4", "https://images.example.com/demo.webm", "https://images.example.com/demo.mov", "bucket://sample/demo.mp4"]) {
      const c = byType("concept");
      c.body.figure = { clip, caption: "Valid clip" };
      assert.equal((await h.rest("POST", "/v1/pages", h.keys.researcher!, c)).status, 201, clip);
    }
  } finally { h.close(); }
});
