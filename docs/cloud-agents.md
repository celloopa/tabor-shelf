# Connect a cloud agent

**Experimental.** These steps describe the expected OAuth flow. End-to-end testing with hosted clients is still pending. Keep the shelf local if you only need a client on your computer.

Cloud clients connect to your shelf from their own servers. You paste your shelf's `/mcp`
address into the app's connector form, and your browser opens your shelf's own page asking
**Let "…" use your shelf?** You press **Allow**. No key is copied anywhere.

After that the app works like any other agent on your shelf. It can search and read your shared items, and its saves
wait in **New saves** as suggestions by default. It cannot read private or tossed links and ideas. Shelf readers can search and open research pages and reports, including pages you have not selected. Keep sensitive material out of those pages. You can disconnect it at any time.

Cloud apps refuse `localhost`, so your shelf first needs a public HTTPS address on port 443: a tunnel.

## 1. Give the shelf a public address

### Tailscale Funnel (recommended)

Funnel gives you a stable name such as `https://<machine>.<tailnet>.ts.net`, free on every Tailscale plan. A stable
name matters here: the app's connection and its tokens are tied to the address.

Per Tailscale's docs you need Tailscale 1.38.3 or newer, MagicDNS, HTTPS certificates and the Funnel attribute.
The CLI offers to turn on the last two and asks you to approve in the admin console. Then, on the computer running the
shelf (port 8787 by default):

```bash
tailscale funnel --bg 8787
```

`--bg` keeps it running after you close the terminal. DNS for a new name can take up to 10 minutes. Funnel is in beta,
with bandwidth limits Tailscale doesn't number.

### Cloudflare quick tunnel (to try it now)

No account needed. Install `cloudflared`, then:

```bash
cloudflared tunnel --url http://localhost:8787
```

It prints a random `https://….trycloudflare.com` address. **The address changes every time you start the tunnel**,
and the tunnel stops when the command stops. Each new address means removing the connector in the app and adding it
again. Cloudflare says quick tunnels are for testing only, with no uptime guarantee.

### Tell the shelf its address

Set `TABOR_PUBLIC_URL` to the tunnel's address (with your base path, if you use one) in `$TABOR_HOME/.env`, then restart
the shelf (`pnpm start`):

```bash
TABOR_PUBLIC_URL=https://<machine>.<tailnet>.ts.net
```

The shelf names itself by that address in its sign-in metadata, and checks that each token is for it. Check from any
computer:

```bash
curl https://<your address>/.well-known/oauth-authorization-server
```

It should answer JSON whose `issuer` is your address.

### Under a base path (for example `/shelf`)

With `TABOR_BASE_PATH=/shelf`, most of the sign-in sits under `/shelf`, but apps look for the server's metadata at the
root of the host, at `/.well-known/oauth-authorization-server/shelf`. Your proxy must send that path to the shelf
unchanged. The shelf answers it (and `/.well-known/oauth-protected-resource/shelf/mcp`) even though both are outside
`/shelf`. With Funnel that is a second path beside `/shelf`. This command follows the `--set-path` form in Tailscale's
CLI docs and is untested:

```bash
tailscale funnel --bg --https=443 --set-path=/.well-known/oauth-authorization-server/shelf \
  http://127.0.0.1:8787/.well-known/oauth-authorization-server/shelf
```

Without it, ChatGPT, Claude and the MCP Inspector can't find where to sign in.

## 2. Add the shelf in the app

Use `https://<your address>/mcp` (or `…/shelf/mcp`). The steps below come from each app's help pages, read on
2026-12-10. None was tried against a real shelf, because each needs an account and a public address.

**Claude (claude.ai, Claude Desktop, Cowork).** On Free, Pro, Max, Ultra, Team and Enterprise; Free allows one custom
connector. On Pro or Max: **Customize › Connectors**, **+ Add**, **Add custom connector**, enter the URL, **Continue**.
On Team or Enterprise an Owner adds it under **Organization settings › Connectors**: **Add**, hover **Custom**,
choose **Web**. For sign-in choose **OAuth**. For the OAuth client, Claude's own docs recommend
**Claude's OAuth client (CIMD)**. **Automatic registration (DCR)** works too. The address must be on port 443.

**ChatGPT.** Business and Enterprise/Edu, on the web only. On Business only admins and owners can add one. Open
**Plugins**, the plus button, **Add custom MCP server**. Give it a name, enter the **Server URL**, choose **OAuth** for
authentication, tick **I understand and want to continue**, then **Create as a plugin**.

**Gemini app (gemini.google.com).** For a personal Google account, 18 or over, in the US, in English, with history on.
Open **Settings › Connected Apps**. Under **Custom apps** choose **Add a custom app**, enter the URL and press **Next**.
Gemini registers itself (DCR).

## 3. Allow it

The app opens your shelf in your browser. Sign in with your owner key if asked. The page names the app and the site
your browser goes back to:

- **"Its details come from claude.ai"** (or another host): the app's identity was read from that address.
- **"This app registered itself"**: the name is the app's own claim. Allow only if you just started this connection
  yourself.

Press **Allow**, and the app finishes connecting. Press **Deny** if you didn't expect the page.

## See and disconnect apps

- On your shelf page: **Connected apps** (top right), at `/apps`. **Disconnect** ends the app's access at once.
- In a terminal with your owner key: `shelf keys` marks each app's key with its name. To disconnect one:
  `shelf keys revoke <app key name>`.
- On the shelf's computer: `pnpm tabor keys revoke --name <app key name>`.

Each app saves under its own handle, its name and a short id (`app-claude-1a2b3c`), shown on the consent page; two
apps with the same name never share one. Access tokens last an hour. The app renews them
with a refresh token that works once and lasts 30 days. A disconnected app has to ask you again.

## What a tunnel exposes

While the tunnel is open, anyone who learns the address can reach your shelf's sign-in page and its API.
Every read and save still needs a key or a token. Anyone can register an app, but only your owner sign-in can allow
one. Registration and token requests are rate-limited. Close the tunnel when you don't need it: stop `cloudflared`, or
turn Funnel off with the same `tailscale funnel` command plus `off`.

Claude also accepts a plain agent key instead of OAuth (sign-in **API key**, sent as `Authorization`, value
`Bearer <agent key>`). That key then sits in Anthropic's connector settings and doesn't expire, so OAuth is the
better default.

## Sources opened (2026-12-10)

- MCP authorization, 2026-07-28: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization
- Client ID metadata documents, draft -03: https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/
- Claude: https://support.claude.com/en/articles/11175166-custom-connectors,
  https://claude.com/docs/connectors/custom/remote-mcp, https://claude.com/docs/connectors/building/authentication.md
- ChatGPT: https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt,
  https://developers.openai.com/api/docs/guides/developer-mode.md
- Gemini: https://support.google.com/gemini/answer/17209137
- Tailscale: https://tailscale.com/docs/features/tailscale-funnel, https://tailscale.com/docs/reference/tailscale-cli/funnel
- Cloudflare: https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/
