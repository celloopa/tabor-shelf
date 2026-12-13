// A sliding one-minute window per key (owner-services' ConnectorRateLimit): 120 requests a minute, then 429.
import type { Context } from "hono";
import { isIP } from "node:net";
import { isBlockedIp } from "../enrich/fetch-meta.ts";

/** Keys kept before stale ones are dropped: a limit keyed on callers' addresses can't grow without end. */
const KEYS_MAX = 10_000;

export class RateLimit {
  private readonly hits = new Map<string, number[]>();
  private readonly perMinute: number;
  private readonly now: () => number;
  private readonly windowMs: number;
  constructor(perMinute: number, now: () => number = Date.now, windowMs = 60_000) {
    this.perMinute = perMinute;
    this.now = now;
    this.windowMs = windowMs;
  }
  /** True when this request is allowed (and counts it). */
  take(key: string): boolean {
    const t = this.now();
    const recent = this.recent(key, t);
    const ok = recent.length < this.perMinute;
    if (ok) recent.push(t);
    if (this.hits.size >= KEYS_MAX && !this.hits.has(key)) {
      for (const [k, v] of this.hits) if (!v.some((x) => t - x < this.windowMs)) this.hits.delete(k);
    }
    this.hits.set(key, recent);
    return ok;
  }
  /** True when this key's window is full, without counting anything (a limit on failures asks first, counts after). */
  full(key: string): boolean {
    return this.recent(key, this.now()).length >= this.perMinute;
  }
  private recent(key: string, t: number): number[] {
    return (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
  }
}

const unmapped = (ip: string) => ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");

/** An IPv6 address's /64, the block one caller holds. */
function prefix64(ip: string): string {
  const [head = "", tail] = ip.split("%")[0]!.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** The caller's address, for a limit per caller (spec part 16): the socket's peer, or, when that peer is a local proxy
 *  (any address that isn't public: loopback for Tailscale Funnel, the Docker gateway for a port mapping), the last
 *  address in X-Forwarded-For, the one that proxy added. An IPv6 caller is its /64. "unknown" with no socket (a request
 *  made in-process). A caller reaching the server directly from a public address can't name another in the header. */
export function callerOf(c: Context): string {
  const peer = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  let ip = peer ? unmapped(peer) : "";
  if (ip && isBlockedIp(ip)) {
    const last = unmapped(c.req.header("x-forwarded-for")?.split(",").pop()?.trim() ?? "");
    if (isIP(last)) ip = last;
  }
  if (!isIP(ip)) return "unknown";
  return isIP(ip) === 6 ? prefix64(ip) : ip;
}
