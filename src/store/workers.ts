import { createHash } from "node:crypto";
import baseline from "./worker-policy.json" with { type: "json" };

export type Policy = typeof baseline;
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function validate(policy: Policy) {
  const { start, expandTo, maxEvidenceBytes, maxExtraRecords, policyVersion, roles } = policy;
  if (![start, expandTo, maxEvidenceBytes, maxExtraRecords, policyVersion].every(Number.isSafeInteger) ||
      start < 1 || expandTo < start || expandTo > 40 || maxEvidenceBytes < 1 || maxExtraRecords < 0 ||
      policyVersion < baseline.policyVersion || policy.profile !== baseline.profile) throw Error("Invalid profile");
  for (const [name, actions] of Object.entries(roles)) {
    if (!Object.hasOwn(baseline.roles, name) || !Array.isArray(actions) ||
        actions.some(action => !baseline.roles[name as keyof Policy["roles"]].includes(action))) throw Error("Role exceeds ceiling");
  }
  const hash = (p: Policy) => createHash("sha256").update(JSON.stringify(p)).digest("hex");
  const sha256 = hash(policy);
  if (policyVersion === baseline.policyVersion && sha256 !== hash(baseline)) throw Error("Increment policyVersion");
  return { policyVersion, sha256 };
}

import { readFileSync } from "node:fs";
import type { ShelfToolName } from "../generated/contract.ts";

type Role = keyof Policy["roles"];
const reads = ["shelf_search", "shelf_get", "shelf_wiki"] as const;
const actions: Record<string, readonly ShelfToolName[]> = {
  "context.read": ["shelf_context"], "source.read": reads,
  "board.propose": [...reads, "shelf_recent", "shelf_boards", "shelf_board_items", "shelf_proposals", "shelf_vocabulary", "shelf_board_propose"],
  "board.fileApproved": [...reads, "shelf_recent", "shelf_boards", "shelf_board_items", "shelf_proposals", "shelf_vocabulary", "shelf_board_file"],
  "edition.saveCurrent": ["shelf_article_queue", "shelf_article_save", ...reads],
  "links.suggest": [...reads, "shelf_recent", "shelf_wiki_suggest"],
  "addition.submit": ["shelf_contribute"],
  "checks.report": reads, "policy.suggest": ["shelf_context"],
};

// Key names are assigned by the operator. A role can only narrow the underlying grant.
export function workerRules(bindings = process.env.TABOR_WORKER_ROLES, file = process.env.TABOR_WORKER_POLICY) {
  const policy: Policy = file ? JSON.parse(readFileSync(file, "utf8")) : baseline;
  const pin = validate(policy);
  const roles = new Map<string, Role>();
  const config = JSON.parse(bindings ?? "{}");
  if (!config || Array.isArray(config) || typeof config !== "object") throw Error("Invalid worker assignments");
  for (const [name, role] of Object.entries(config)) {
    if (typeof role !== "string" || !Object.hasOwn(policy.roles, role) || !/^[a-z][a-z0-9-]{1,63}$/.test(name))
      throw Error("Invalid worker assignment");
    roles.set(name, role as Role);
  }
  return {
    pin, policy, bound: (key: string) => roles.has(key),
    allows(key: string, tool: ShelfToolName) {
      const role = roles.get(key);
      return !role || policy.roles[role].some(action => actions[action]?.includes(tool));
    },
    rest(key: string, path: string, method: string) {
      const role = roles.get(key);
      if (!role) return true;
      if (role === "enrichment" && policy.roles[role].includes("metadata.update")) return path.startsWith("/v1/enrich/");
      if (role === "digest" && policy.roles[role].includes("digest.forClaim"))
        return method === "GET" ? path === "/v1/digest/pending" : method === "POST" && /^\/v1\/digest\/[0-9A-Z]{26}(\/fail)?$/.test(path);
      return false;
    },
  };
}
