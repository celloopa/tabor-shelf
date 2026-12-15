// The owner's OAuth pages (spec part 16, APP-109), in the shelf page's look (render.ts): the consent page an app's
// sign-in opens, the connected apps list with Revoke, an error page, and the one-line bounce that lets the session cookie
// (SameSite=Strict) arrive when an app's site opened the consent page. A client's name and addresses are its own words:
// every one goes through esc() and is labeled as the app's own claim, never as the shelf's.
import { ago, esc } from "../page/html.ts";
import { button, hidden, layout } from "../page/render.ts";

const SCOPE_WORDS: Record<string, string> = {
  "shelf:read": "search and read what's on your shelf (never your private or tossed items)",
  "shelf:write": "save links and ideas, which wait in New saves as suggestions until you keep them",
};

export interface ConsentView {
  base: string;
  csrf: string;
  name: string;
  /** The handle its saves show under: unique to this app (store.ts handleFor). */
  handle: string;
  /** The host of a metadata document's URL (the app is who that host says), or null for a registered app. */
  documentHost: string | null;
  redirectUri: string;
  scope: string[];
  /** The authorize request, as hidden fields to post back. */
  params: Record<string, string>;
}

export function consentPage(v: ConsentView): string {
  const back = new URL(v.redirectUri);
  const who = v.documentHost
    ? `<p class="muted">Its details come from <strong>${esc(v.documentHost)}</strong>.</p>`
    : `<p class="muted">This app registered itself with the shelf. The name is the app's own claim, not checked by the shelf.</p>`;
  return layout("Connect an app · Tabor shelf", `<main class="signin">
<h1>Let “${esc(v.name)}” use your shelf?</h1>
${who}
<p>It will be able to:</p>
<ul>${v.scope.map((s) => `<li>${esc(SCOPE_WORDS[s] ?? s)}</li>`).join("")}</ul>
<p>Its saves show as <span class="who">${esc(v.handle)}</span>, a name no other app shares.</p>
<p>It can't review, keep, toss or make anything private. You can disconnect it at any time from Connected apps.</p>
<p>After you choose, your browser goes back to <strong>${esc(back.host)}</strong>${back.protocol === "http:" ? " (an app on that computer)" : ""}.</p>
<form method="post" action="${esc(v.base)}/authorize">
${hidden("csrf", v.csrf)}${Object.entries(v.params).map(([k, val]) => hidden(k, val)).join("")}
${button("primary", "Allow", { attrs: ' name="decision" value="allow"' })}
${button("secondary", "Deny", { attrs: ' name="decision" value="deny"' })}
</form>
</main>`, { base: v.base, bodyClass: "page-signin" });
}

export function oauthErrorPage(base: string, message: string): string {
  return layout("Can't connect · Tabor shelf", `<main class="signin">
<h1>This app can't connect</h1>
<p class="err" role="alert">${esc(message)}</p>
<p class="muted">Nothing was shared. Go back to the app and try adding the shelf again.</p>
</main>`, { base, bodyClass: "page-signin" });
}

/** A same-site hop to the same URL: the browser then sends the SameSite=Strict session cookie it held back on the
 *  cross-site arrival. No script (the CSP allows none inline); a link for a browser that ignores refresh. */
export function bouncePage(url: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="same-origin">
<meta http-equiv="refresh" content="0;url=${esc(url)}"><title>Tabor shelf</title></head>
<body><p><a href="${esc(url)}">Continue to your shelf</a></p></body></html>
`;
}

export interface AppView {
  keyName: string;
  handle: string;
  name: string;
  documentHost: string | null;
  redirectHosts: string[];
  createdAt: string;
  lastUsedAt: string | null;
  revoked: boolean;
}

export function appsContent(v: { base: string; csrf: string; now: number; apps: AppView[] }): string {
  const live = v.apps.filter((a) => !a.revoked);
  const row = (a: AppView) => `<li class="row">
<p><strong>${esc(a.name)}</strong> <span class="badge">${a.revoked ? "disconnected" : "connected"}</span></p>
<p class="meta">${a.documentHost ? `details from ${esc(a.documentHost)}` : "registered itself"} · returns to ${a.redirectHosts.map(esc).join(", ")} · saves as <span class="who">${esc(a.handle)}</span> · key ${esc(a.keyName)}</p>
<p class="meta">connected <time datetime="${esc(a.createdAt)}">${esc(ago(a.createdAt, v.now))}</time> · ${a.lastUsedAt ? `last used <time datetime="${esc(a.lastUsedAt)}">${esc(ago(a.lastUsedAt, v.now))}</time>` : "not used yet"}</p>
${a.revoked ? "" : `<details class="confirm-action"><summary class="kit-button" data-style="secondary" data-size="touch">Disconnect</summary><div class="confirm-box"><p class="muted">End ${esc(a.name)}'s access immediately?</p><form method="post" action="${esc(v.base)}/apps/revoke">${hidden("csrf", v.csrf)}${hidden("key", a.keyName)}${button("secondary", "Confirm disconnect", { attrs: ' data-action="disconnect" data-action-kind="irreversible"' })}</form></div></details>`}
</li>`;
  return `<div class="pad">
<h1>Connected apps</h1>
<p class="muted">Apps you allowed through their own sign-in (a cloud agent such as ChatGPT or Claude). Each saves as an ordinary agent: its saves wait in New saves. Names are each app's own words.</p>
${live.length ? "" : `<p class="empty">No app is connected. Sign-in starts in the other app.</p>`}
<ul class="list">${v.apps.map(row).join("")}</ul>
</div>`;
}
