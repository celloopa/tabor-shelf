// Days are America/Los_Angeles days (APP-20 decision b): a bare YYYY-MM-DD in since or until names a Pacific day, as
// on owner-services' read path. The store takes a bare date as a UTC day, so the server turns a bare date into the
// exact instants that bound the Pacific day before it reaches the store; a full RFC 3339 time passes through as it is.
export const HOME_TZ = "America/Los_Angeles";
const BARE = /^(\d{4})-(\d{2})-(\d{2})$/;

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: HOME_TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

/** How far the Pacific wall clock is from UTC at instant t, in ms (negative: -8 h or -7 h). */
function offsetAt(t: number): number {
  const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return wall - Math.floor(t / 1000) * 1000;
}

/** The instant a Pacific day starts. */
function pacificMidnight(y: number, m: number, d: number): number {
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - offsetAt(wall);
  t = wall - offsetAt(t);
  return t;
}

/** A since/until value as the store should see it: a bare date becomes the Pacific day's first instant (since) or last
 * millisecond (until, so the day is included); anything else is passed on for the store to check. */
export function pacificBound(v: unknown, until: boolean): unknown {
  if (typeof v !== "string") return v;
  const m = BARE.exec(v);
  if (!m) return v;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return v; // the store refuses it
  return new Date(until ? pacificMidnight(y, mo, d + 1) - 1 : pacificMidnight(y, mo, d)).toISOString();
}

/** Filters with since and until made Pacific. */
export function pacificFilters<T extends { since?: unknown; until?: unknown }>(f: T): T {
  const out = { ...f };
  if (out.since !== undefined) out.since = pacificBound(out.since, false) as T["since"];
  if (out.until !== undefined) out.until = pacificBound(out.until, true) as T["until"];
  return out;
}

/** The instant this Pacific week started: Monday's first instant, for the Agents view's "this week" (spec part 17). */
export function pacificWeekStart(now: number): number {
  const p = Object.fromEntries(fmt.formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const [y, m, d] = [Number(p.year), Number(p.month), Number(p.day)];
  const back = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // days since Monday
  return pacificMidnight(y, m, d - back);
}

const DAY_TIME = new Intl.DateTimeFormat("en-US", { timeZone: HOME_TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DATE_ONLY = new Intl.DateTimeFormat("en-US", { timeZone: HOME_TZ, month: "short", day: "numeric" });

/** A step's time on a handoff, in Pacific time: "Thu 10:45" within the last six days, else "Dec 2". */
export function stepTime(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return now - t < 6 * 86_400_000 ? DAY_TIME.format(new Date(t)).replace(",", "") : DATE_ONLY.format(new Date(t));
}
