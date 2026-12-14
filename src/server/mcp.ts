// JSON-RPC by hand for POST /mcp, the same shape as owner-services' /read/mcp (src/mcp.ts there): initialize, ping,
// tools/list (only the tools this key reaches) and tools/call. A tool's answer is one text block of compact JSON;
// a tool that fails answers isError with {error: {code, message}}. A message that isn't a request is -32600.
import { protocol, revision, capabilities } from "../mcp-http.ts";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { ShelfError, type Actor, type Shelf } from "../store/index.ts";
import { describeTool, reaches, TOOLS, type ToolContext, type ToolDef } from "../tools/index.ts";
import { THIRD_PARTY_RULE } from "../tools/third-party.ts";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-11-25", "2025-03-26", "2024-11-05"];
/** A tool call's arguments are at most this many bytes of JSON (spec part 3); shelf_save_many may carry 100 saves,
 * shelf_page_save a page of up to 100,000 characters (APP-72), and shelf_article_save an article of up to 30,000
 * (APP-130). */
const ARGS_MAX = 64 * 1024;
const ARGS_MAX_MANY = 512 * 1024;
const BIG_ARGS: ReadonlySet<string> = new Set(["shelf_save_many", "shelf_page_save", "shelf_study_check", "shelf_media_upload", "shelf_article_save"]);

const INSTRUCTIONS = `Use shelf_search once for links, clips, notes and all readable pages, including research and reports. Omit kind for everything. Search before saving. Look up concepts and aliases with shelf_wiki. For a correction, counterexample or follow-up, use shelf_contribute on the existing source and keep one independently useful idea per note. Reserve new articles for independent questions with evidence. A wiki association is not a citation. Read the original and its additions with shelf_get. Use shelf_save for new links and ideas. For several items, use shelf_get_many for up to 10 distinct IDs or shelf_save_many for up to 100 saves when available. Check each outcome. Check the returned state. Kept items are available immediately. Suggested items await owner review. Find references with shelf_search or shelf_recent and load kept items with shelf_context. Use shelf_page_save for a Markdown report or a research page with findings, evidence and sources. Complete studies may already be on the shelf. Resolve missing evidence before choosing a reference with shelf_page_reference. Read the evidence with shelf_get. Cite only what you used with shelf_cite, including the page version and finding indices. Check later uses and revisions with shelf_uses. After work that drew on a kept link, note, study or report, add what that work learned with shelf_contribute, naming the work (ticket key or https link) and, for research, the finding and page version. Save research as a research page with findings, not as a long note: put each finding's evidence next to its claim. Visual research (design inspiration, UI patterns, layouts, visual comparisons, screenshot claims) needs one to three captioned figures, with the observation explained in the evidence; if shelf_page_save answers evidence, the page is saved and the original saving key can republish at the same id with a figure. Text-only research needs no figure. To edit a study with its original key, read shelf_get with edit true. Upload each new figure with shelf_media_upload. Check the complete draft with shelf_study_check, then send its fields to shelf_page_save with id and expectedVersion from research.version. On conflict read again. If a detail cannot be verified, name it in unknowns. Curators use shelf_article_queue and shelf_article_save at the returned revision, keeping the sources and crediting additions. Attach a public image or video URL with shelf_attach, or PUT a local file to a shelf_upload_link URL. ${THIRD_PARTY_RULE}`;

export interface RpcRequest { jsonrpc?: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> }
export type RpcResponse = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string; data?: unknown } };

const fail = (code: number, message: string, id: string | number | null): RpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const idOf = (msg: unknown) => (plain(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null);

export function malformed(msg: unknown): string | null {
  if (!plain(msg)) return "a message must be an object";
  if (typeof msg.method !== "string" || !msg.method) return "a message needs a method";
  if (msg.id !== undefined && msg.id !== null && typeof msg.id !== "string" && typeof msg.id !== "number") return "id must be a string or a number";
  if (msg.params !== undefined && !plain(msg.params)) return "params must be an object";
  return null;
}

const supported = [revision, ...PROTOCOL_VERSIONS];
const cache = { ttlMs: 0, cacheScope: "private" };

function modernBody(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(v => !Array.isArray(v) && modernBody(v));
  if (!plain(value)) return false;
  const meta = plain(value.params) ? value.params._meta : undefined;
  return value.method === "server/discover" || (plain(meta) && (protocol in meta || capabilities in meta));
}

function matchesHeader(value: string | null, expected: unknown) {
  if (typeof expected !== "string" || value === null) return false;
  if (value.startsWith("=?base64?") && value.endsWith("?=")) {
    return value.slice(9, -2) === Buffer.from(expected).toString("base64");
  }
  return value === expected;
}

// Validate before dispatch so a malformed request cannot execute a write or silently downgrade.
export function envelope(headers: Headers, body: unknown): { modern: boolean; error?: RpcResponse; status?: 400 | 404 } {
  const version = headers.get("MCP-Protocol-Version");
  const method = headers.get("Mcp-Method");
  const name = headers.get("Mcp-Name");
  if (method === null && name === null && (!version || PROTOCOL_VERSIONS.includes(version)) && !modernBody(body)) {
    return { modern: false };
  }
  const reject = (code: number, message: string, data?: unknown) => ({
    modern: true, status: code === -32601 ? 404 as const : 400 as const,
    error: { ...fail(code, message, idOf(body)), error: { code, message, ...(data ? { data } : {}) } },
  });
  if (!plain(body) || malformed(body) || body.jsonrpc !== "2.0" ||
      (typeof body.id !== "string" && !Number.isSafeInteger(body.id) &&
       !(body.id === undefined && String(body.method).startsWith("notifications/")))) return reject(-32600, "Invalid request");
  const params = plain(body.params) ? body.params : {};
  const meta = params._meta;
  if (!plain(meta) || typeof meta[protocol] !== "string" || !plain(meta[capabilities])) {
    return reject(-32602, "Missing or invalid protocol metadata");
  }
  const named = body.method === "tools/call" || body.method === "prompts/get" || body.method === "resources/read";
  if (version !== meta[protocol] || !method || method !== body.method ||
      (named ? !matchesHeader(name, method === "resources/read" ? params.uri : params.name) : name !== null)) {
    return reject(-32020, "Header mismatch");
  }
  if (version !== revision) return reject(-32022, "Unsupported protocol version", { requested: version, supported });
  if (!["server/discover", "tools/list", "tools/call"].includes(method) && !method.startsWith("notifications/")) {
    return reject(-32601, "Method not found");
  }
  return { modern: true };
}

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: false }));
const validators = new Map<string, ValidateFunction>(TOOLS.map((t) => [t.name, ajv.compile(t.inputSchema)]));

function why(v: ValidateFunction): string {
  const e = v.errors?.[0];
  if (!e) return "arguments don't match the tool's schema";
  const where = e.instancePath ? e.instancePath.slice(1).replace(/\//g, ".") : "arguments";
  const extra = e.keyword === "additionalProperties" ? ` (${String((e.params as { additionalProperty?: unknown }).additionalProperty).slice(0, 40)})` : "";
  return `${where}: ${e.message ?? "invalid"}${extra}`.slice(0, 300);
}

function visibleTools(shelf: Shelf, actor: Actor): ToolDef[] {
  return TOOLS.filter((t) => reaches(shelf, actor, t));
}

const text = (v: unknown, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(v) }], ...(isError ? { isError: true } : {}) });

interface CallLog { tool: string; ok: boolean; ms: number }

/** Handles one message; null for a notification. `onCall` gets one line per tool call (never the arguments). */
export async function handleRpc(ctx: ToolContext, version: string, msg: RpcRequest, onCall: (line: CallLog) => void, now: () => number = Date.now, modern = false): Promise<RpcResponse | null> {
  const bad = malformed(msg);
  if (bad) return fail(-32600, bad, idOf(msg));
  if (msg.id === undefined) return null;
  const id = msg.id ?? null;
  const ok = (result: object): RpcResponse => ({ jsonrpc: "2.0", id, result: modern ? { ...result, resultType: "complete" } : result });
  switch (msg.method) {
    case "server/discover":
      if (!modern) return fail(-32601, "Method not found", id);
      return ok({ supportedVersions: supported, capabilities: { tools: {} }, ...cache,
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "tabor-shelf", version } }, instructions: INSTRUCTIONS });
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "tabor-shelf", version },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        ...(modern ? cache : {}),
        tools: visibleTools(ctx.shelf, ctx.actor).map((t) => ({
          name: t.name, description: describeTool(t), inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.scope === "shelf:read" || t.name === "shelf_study_check", destructiveHint: t.name === "shelf_page_save", openWorldHint: false },
        })),
      });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = msg.params?.arguments ?? {};
      if (!plain(args)) return fail(-32602, "arguments must be an object", id);
      const tool = TOOLS.find(t => t.name === name && reaches(ctx.shelf, ctx.actor, t));
      if (!tool) return fail(-32602, `unknown tool ${name.slice(0, 80)}`, id);
      const started = now();
      const done = (result: ReturnType<typeof text>, good: boolean) => {
        onCall({ tool: tool.name, ok: good, ms: Math.max(0, now() - started) });
        return ok(result);
      };
      const size = Buffer.byteLength(JSON.stringify(args));
      if (size > (BIG_ARGS.has(tool.name) ? ARGS_MAX_MANY : ARGS_MAX)) return done(text({ error: { code: "too-big", message: "arguments are too large" } }, true), false);
      const v = validators.get(tool.name)!;
      const study = tool.name === "shelf_study_check" || tool.name === "shelf_media_upload" || (tool.name === "shelf_page_save" && args.id !== undefined);
      if (!v(args)) return done(text({ error: { code: "invalid", message: study ? "Check study fields and lengths." : why(v) } }, true), false);
      try {
        return done(text(await tool.run(ctx, args)), true);
      } catch (err) {
        if (err instanceof ShelfError) {
          const message = study && err.code === "invalid" && err.message.includes("additional properties")
            ? "Remove unrecognized study fields." : err.message;
          return done(text({ error: { code: err.code, message } }, true), false);
        }
        console.error(JSON.stringify({ kind: "shelf_call_error", tool: tool.name, error: err instanceof Error ? err.name : "unknown" }));
        return done(text({ error: { code: "internal", message: "something went wrong in the shelf" } }, true), false);
      }
    }
    default:
      return fail(-32601, `method not found: ${msg.method.slice(0, 80)}`, id);
  }
}
