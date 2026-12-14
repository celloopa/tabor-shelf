import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { positions } from "./findings.ts";

type Scope = { sql: string; params: SQLInputValue[]; join?: string };
export type Match = { seq: number; score: number; snippet: string; note?: string; allTerms?: boolean; evidence?: boolean };

export function aliases(raw: string | undefined) {
  const map = new Map<string, string[]>();
  if (!raw) return map;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error();
    for (const [key, ids] of Object.entries(value)) {
      const name = key.trim().toLowerCase();
      if (!name || map.has(name) || !Array.isArray(ids) || !ids.length || ids.length > 40 ||
          !ids.every(id => typeof id === "string" && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id))) throw Error();
      map.set(name, [...new Set(ids)]);
    }
  } catch {
    throw new Error("TABOR_SEARCH_ALIASES must map unique names to arrays of 1–40 Shelf IDs");
  }
  return map;
}

function parent(w: Scope) {
  return w.join !== undefined
    ? { table: "pages", alias: "p", join: w.join }
    : { table: "items", alias: "i", join: "" };
}

// Resolve names against the same audience and board as the query. Never resolve a write this way.
export function identities(db: DatabaseSync, w: Scope, ids: string[]): Match[] {
  if (!ids.length) return [];
  const { table, alias, join } = parent(w);
  return db.prepare(`SELECT ${alias}.seq FROM ${table} ${alias} ${join}
    WHERE ${alias}.id IN (${ids.map(() => "?").join(",")}) AND ${w.sql} ORDER BY ${alias}.seq DESC`)
    .all(...ids, ...w.params).map(r => ({ seq: Number(r.seq), score: 1, snippet: "", allTerms: true }));
}

// The index locates text only. Resolve permissions and the finding against today's parent, even on old notes.
export function additions(db: DatabaseSync, w: Scope, terms: string[], depth: number): Match[] {
  const { table, alias, join } = parent(w);
  const pages = alias === "p";
  const allowed = pages ? "c.source_kind='page' AND p.type IN ('research','report')"
    : "c.source_kind='item' AND i.state='kept' AND i.visibility='shared'";
  const rows = db.prepare(`SELECT ${alias}.seq, c.id, c.by, c.at, c.finding_key,
      ${pages ? "p.version" : "NULL"} AS version, snippet(additions_fts,1,'[',']','…',18) AS passage
    FROM additions_fts f JOIN article_contributions c ON c.id=f.contribution_id
    JOIN ${table} ${alias} ON ${alias}.id=c.source_id ${join}
    WHERE additions_fts MATCH ? AND ${allowed} AND ${w.sql} ORDER BY c.at DESC,c.id DESC`)
    .iterate(terms.join(" AND "), ...w.params);
  const hits = new Map<number, Match>();
  const docs = new Map<number, ReturnType<typeof positions>>();
  const doc = db.prepare("SELECT doc FROM pages WHERE seq=? AND type='research'");
  for (const row of rows) {
    const seq = Number(row.seq);
    if (hits.has(seq)) continue;
    let anchor = "";
    if (row.finding_key != null) {
      if (!pages) continue;
      if (!docs.has(seq)) docs.set(seq, positions(doc.get(seq)?.doc));
      const index = docs.get(seq)!.get(String(row.finding_key));
      if (index == null) continue;
      anchor = `, finding ${index} (zero-based), v${row.version}`;
    }
    const snippet = `Addition by ${row.by} on ${row.at}${anchor}: ${row.passage}`.slice(0, 400).replace(/[\uD800-\uDBFF]$/, "");
    hits.set(seq, { seq, score: 1, snippet, note: String(row.id), evidence: true, allTerms: terms.length > 1 });
    if (hits.size === depth) break;
  }
  return [...hits.values()];
}

// Compare only bounded candidate names. Allow two edits on longer names, including adjacent swaps.
function near(a: string, b: string, edits: number): boolean {
  if (a === b) return true;
  if (!edits || Math.abs(a.length - b.length) > edits) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return near(a.slice(i + 1), b.slice(i + 1), edits - 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && near(a.slice(i + 2), b.slice(i + 2), edits - 1)) ||
    near(a.slice(i), b.slice(i + 1), edits - 1) || near(a.slice(i + 1), b.slice(i), edits - 1);
}

export function similar(db: DatabaseSync, w: Scope, q: string): Match[] {
  const word = q.trim().toLowerCase();
  if (!/^[a-z]{5,32}$/.test(word)) return [];
  const padded = " " + word + " ";
  const grams = Array.from({ length: word.length }, (_, i) => '"' + padded.slice(i, i + 3) + '"');
  const { table, alias, join } = parent(w);
  const index = table + "_names";
  const rows = db.prepare(`SELECT f.rowid, f.name FROM ${index} f
    JOIN ${table} ${alias} ON ${alias}.seq=f.rowid ${join}
    WHERE ${index} MATCH ? AND ${w.sql} ORDER BY f.rowid DESC LIMIT 40`).all(grams.join(" OR "), ...w.params);
  return rows.flatMap(row => {
    const name = String(row.name).toLowerCase().split(/[^a-z0-9]+/).find(t => word !== t && near(word, t, word.length >= 7 ? 2 : 1));
    return name ? [{ seq: Number(row.rowid), score: 0.01, snippet: "Possible name match: " + name, evidence: true }] : [];
  });
}
