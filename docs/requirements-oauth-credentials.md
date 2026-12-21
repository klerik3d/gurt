# Requirements: OAuth credentials (sign in instead of pasting a key)

Status: §8 phases 1–3 implemented. Phase 3 (the generic `mcp` provider)
is built and tested against mocks; its **live smoke test against a real
Cloudflare account is outstanding** (§9.11, §12). · Target: gurt Electron MVP
(this repo)

This document is a work order for an implementing agent. Read
`requirements-git-access.md` §3 first — this adds one kind to its
credential store and changes nothing about how entries link, seal, mask
or block deletion. Key code: `src/shared/credentials.ts`
(`CREDENTIAL_KINDS`, `resolveAgentSecret`, `resolveMcpSecret`),
`src/main/credentials.ts` (sealing, masks, `feedRedactor`, the save
chain), `src/main/containers.ts` (`resolveLaunch` — the `secretEnv`
injection), `src/main/proxy/config.ts` + `src/main/proxy/manager.ts`
(the header a `pushScope` carries), `src/main/redact.ts` (`addSecrets`),
and `src/main/oauth/` (the flow, the refresh, the generic `mcp` provider,
the live-scope keeper). The agent providers are **not** modules in that
directory: each is declared by its agent plugin (`AgentMainPlugin.oauth`,
`src/plugins/agents/<kind>/main.ts`) and run by the shared flow; the one
provider no plugin declares is `mcp` (`src/main/oauth/mcp.ts`).

> **Extends** `requirements-git-access.md`: §3's store gains a kind
> whose secret gurt *obtains* rather than the user pasting it. The
> linking model (§3.1), the sealing (`main/credentials.ts`), the
> renderer masking and the delete-while-linked rule are reused exactly
> as they are — that reuse is the design, and §5 below is the list of
> places where "exactly" has to be checked rather than assumed.

## 1. Motivation

**The credential a user actually has is a login, not a string.** An
`agent-token` entry is a pasted static secret. That fits an API key and
nothing else: Claude, ChatGPT and Gemini subscription plans authenticate
by OAuth sign-in, and the tokens those flows mint are not something a
user can reasonably extract from another tool's keychain and paste into
a form. The MCP specification's authorization model is OAuth outright
(authorization code + PKCE against a server that advertises its
endpoints), so a remote MCP server that follows the spec cannot be
configured with an `mcp-token` at all — there is no static token to
have.

**OAuth complements `agent-token`; it never replaces it.** API keys stay
first-class: CI, self-hosted gateways and enterprise proxies
authenticate with keys, and a key is the right shape there. This
document adds a second way to fill the same slot, not a migration.

## 2. The model

A new kind in `CREDENTIAL_KINDS`:

```
kind: 'oauth'
data:
  providerId   which provider owns this entry: an agent plugin's
               `oauth.client.id` (anthropic / openai / google), or `mcp`
  refresh      the refresh token — secret, sealed, never leaves the host
  access       the current access token — secret, sealed
  expiresAt    when `access` expires (ISO 8601)
  account      display identity of the signed-in user ("jane@example.com")
```

**Provider-specific extra fields are legal and named by the provider
module.** The list above is the common core, not a closed set: a provider
whose native consumer needs more than an access token stores the more,
under keys its own module names, persisted through the same
`patchCredentialData` path (which merges keys — extras survive a core
patch). The **openai** provider stores two:

```
  idToken      the id_token JWT — secret, sealed (it is bearer-ish;
               declared hidden+secret in CREDENTIAL_KINDS per §2.1)
  accountId    the ChatGPT account id, from the id_token's
               `https://api.openai.com/auth` claim — plaintext
```

Both exist because codex's native `auth.json` (§5.2) needs them; a
refresh response may rotate the `id_token`, and one that omits it keeps
the stored value.

`hosts` is `[]` and the kind joins `NON_GIT_KINDS`: like `agent-token`
and `mcp-token` it links explicitly and never auto-matches a git host.

**Linking is unchanged.** An agent's `credentialId` and an MCP registry
entry's `credentialId` may point at an `oauth` entry exactly as they
point at an `agent-token` / `mcp-token` today. The link pools the
editors offer (`agentCredentials`, `mcpCredentials`) grow to include the
kind, the wrong-kind errors in `resolveAgentSecret` /
`resolveMcpSecret` accept it, and `credentialUsedBy` needs no change
at all — it never looked at `kind`. Delete-while-linked still blocks.

**What a consumer gets is still "a secret string now" — but for this
kind, getting it is async.** Resolution may have to refresh (§5.2), and
a refresh is a network call plus a store write. The pure resolvers in
`shared/credentials.ts` stay pure: they identify the entry and its kind,
and the *main*-side caller — `resolveLaunch` for agents, the
(already async) proxy-plan caller for MCP — awaits the refresh before
handing the plain string onward. `planProxy` itself stays a pure
function of arrays; the token it composes into a header is resolved
before it runs, the same seam its credential store input already
crosses.

**An entry that cannot resolve blocks, with a sentence.** The existing
credential policy (`requirements-git-access.md` §3.1, restated at
`RETIRED_KINDS` in `shared/credentials.ts`) holds unchanged: a refresh
token that is expired or revoked fails the session start with
`credential "<label>" is signed out — sign in again in Credentials`,
and never falls back to ambient auth, an empty env var, or a container
that starts and then 401s with no explanation. The error is actionable
or it is not an error message.

### 2.1 The fields list is the sealing manifest

`CREDENTIAL_KINDS[].fields` does two jobs today: it renders the modal's
form, and `secretKeys()` in `main/credentials.ts` reads it to decide
which `data` keys get sealed, masked and fed to the redactor. An `oauth`
entry renders no text inputs (§4) — but `refresh` and `access` **must**
still be declared as secret-flagged fields, or they are stored in
plaintext, served to the renderer unmasked and never redacted. The
implementation may hide the fields from the form (a per-kind render
branch, or a `hidden` flag on `CredentialField`); it may not omit them
from the definition. This is the one place §5's "reuse as-is" needs a
mechanical check, so it is named here rather than discovered as a leak.

`providerId`, `expiresAt`, `account` and the openai provider's
`accountId` are plaintext `data` — none is a secret, and `account`
exists precisely to be shown. The openai `idToken` is on the secret
side of the line: declared hidden+secret like `refresh` and `access`.

The **mcp** provider stores four more plaintext extras, because a refresh
has no plugin config to read them from:

```
  serverUrl      the canonical MCP URL signed in to (also the RFC 8707 resource)
  tokenEndpoint  the authorization server's token endpoint, from discovery
  clientId       the public client dynamic registration minted
  scopes         optional — the user's override of the advertised scopes
```

`account` is the `id_token`'s email/name when the server sends one, else the
server's host (the protocol defines no identity). **A sign-in is bound to its
server:** `resolveMcpHeaders` refuses an `oauth` entry whose `serverUrl` is not
the URL of the entry it is linked from (`linked credential "…" is signed in to
A, not B — sign in again from this server`), so editing a server's URL or
linking by hand never hands server B a token minted for server A. A local
(`npm`/`command`) server is not that server either: `resolveMcpSecretEnv`
refuses a bound sign-in, and an agent is not it either: the Agents editor does
not offer an `mcp` sign-in and `resolveAgentSecret` refuses one — its token
would otherwise be sent to a model provider as the agent's key. The editor reuses its credential only while the URL
still matches — signed in or not: a signed-out credential keeps its binding
and other servers may still link it; after the URL changed, Sign in mints a new one instead of
rebinding a credential other servers may link. A sign-in the editor made is
taken back if the editor is closed without Save, and on Save when the saved
entry no longer links it (replaced by a sign-in for a changed URL, or unlinked).

## 3. Providers

One interface, all specifics behind it. The agent providers are declared by
their agent plugins (`AgentMainPlugin.oauth` → `OAuthClient` + hooks, run by
`src/main/oauth/flow.ts`); the engine builds `OAUTH_PROVIDERS` from them, and
`OAUTH_PROVIDER_REGISTRY` adds the generic `mcp` provider on top (kept out of
`OAUTH_PROVIDERS` because that set is pinned to the agent kinds — it is also
the picker's list, and `mcp` is started from the MCP registry editor):

```ts
interface OAuthProvider {
  id: string
  /** Run the full sign-in: system browser, loopback redirect, code
   *  exchange. Resolves when the tokens are in hand. `context.data` is the
   *  entry's data — only the `mcp` provider reads it (serverUrl, scopes). */
  authorize(signal?: AbortSignal, context?: { data: Record<string, string> }): Promise<TokenSet>
  /** Exchange a refresh token for a new access token. MAY rotate the
   *  refresh token — the returned set is the truth. */
  refresh(current: TokenSet): Promise<TokenSet>
}

interface TokenSet {
  access: string
  refresh: string
  expiresAt: string
  account: string
  extra?: Record<string, string>   // provider-named §2 extras
}
```

The flow is standard OAuth 2.0 authorization code with PKCE (S256), in
the system browser, with the redirect on a loopback listener —
`http://127.0.0.1:<random port>/callback`, bound to `127.0.0.1` only —
per RFC 8252. `state` is generated per attempt and checked on the way
back; a mismatch is an aborted flow, not a warning.

Providers, phase 1: **anthropic**, **openai**, **google** — hardcoded
configs (endpoints, client_id, scopes), declared by the agent plugin whose CLI
borrows the sign-in. Phase 3 adds the **generic `mcp` provider**
(`src/main/oauth/mcp.ts`, discovery and registration in
`src/main/oauth/mcpDiscovery.ts`): given a server URL it discovers the
authorization server and registers a client, then runs the same shared
authorize/refresh. It covers the MCP-spec OAuth path for any conforming
server, without a per-server module. What it does, in order:

1. **Probe.** An unauthenticated JSON-RPC `initialize` POST to the MCP URL.
   A `401` with `WWW-Authenticate: Bearer resource_metadata="…"` names the
   protected-resource metadata (RFC 9728) and may carry a `scope`.
2. **Protected-resource metadata.** The advertised URL; failing it,
   `/.well-known/oauth-protected-resource<path>` then the origin's
   `/.well-known/oauth-protected-resource`. Its `resource` must be the MCP URL
   (a document for another resource is refused). It names the authorization
   server (`authorization_servers[0]`).
3. **Authorization-server metadata.** RFC 8414
   (`/.well-known/oauth-authorization-server[<path>]`), then OIDC discovery
   (`/.well-known/openid-configuration`, path-inserted and path-appended); the
   document must carry an `issuer` and it must be the issuer asked for
   (absent or different: the document is not accepted).
4. **Refusals, as sentences, before any browser opens:** an MCP URL that is
   not https (plain http only for a loopback MCP server) — the token would
   travel in the clear; any discovered endpoint (metadata URL, authorization
   server, registration, token, authorize) that is not https, or that names this
   machine (`localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`) — judged before the
   scheme, so `https://localhost` is no way round it — unless the MCP server
   itself is on loopback. Redirects are never left to `fetch`: each hop of a
   discovery request is validated by the same rule, and the token endpoint
   (code exchange and refresh) is never followed through a redirect at all,
   since the request carries the code and verifier or the refresh token. The
   stored token endpoint is checked again before a refresh sends the refresh
   token to it; a
   protected-resource document without `resource` (RFC 9728 requires it); no
   `code_challenge_methods_supported` with `S256` (absent = no PKCE); no
   `registration_endpoint` (gurt has no pre-registered clients); an explicit
   `token_endpoint_auth_methods_supported` without `none` (public clients
   only); a non-https endpoint (loopback excepted).
5. **Dynamic client registration** (RFC 7591), *after* the loopback listener
   is bound so the real port is registered: `redirect_uris:
   ["http://127.0.0.1:<port>/callback"]` (RFC 8252 §7.3; the listener binds
   `127.0.0.1` only, like every flow here), `token_endpoint_auth_method:
   "none"`. A fresh client is registered per sign-in (a re-authentication gets
   a new port, and so a new client); any `client_secret` in the answer is
   ignored and never stored, and a server that answers with a confidential
   method is refused.
6. **Authorize + exchange**, PKCE S256, `state` checked, with the **RFC 8707
   `resource=<MCP URL>`** on the authorize request *and on every token request,
   the refresh included*.
7. **Scopes**, most specific first: the credential's `scopes` override; the
   401 challenge's `scope`; the protected resource's `scopes_supported`;
   otherwise **no `scope` parameter at all**. The authorization server's own
   `scopes_supported` is deliberately *not* a default — Cloudflare's lists ~400
   scopes, and asking for all of them is the opposite of least privilege.
8. **Refresh** is `refreshGrant` with the `tokenEndpoint` and `clientId` read
   from the credential's own data (§2), not from any plugin config. An
   `invalid_client` / `unauthorized_client` answer (the server dropped the
   dynamically registered client) counts as signed out — only a new sign-in,
   a new registration, can fix it. Every persist of a refresh result (and the
   signed-out marker) is a compare-and-set on the refresh token it was
   derived from, so a re-authentication that lands during an in-flight
   refresh is never overwritten by it (§5.3).

**Decision: reuse the official CLI clients' `client_id`s.** gurt does
not have its own registrations with Anthropic, OpenAI or Google, and it
does not need them: gurt literally launches those vendors' CLIs
(`AGENT_DEFS` in `src/shared/agents.ts`), so the token it obtains is
consumed by the exact client the `client_id` names. The tokens are for
those clients in the plainest sense. **The risk is real and is accepted
knowingly:** these are not our registrations. A vendor can rotate,
restrict or revoke a public client_id without notice, and a flow that
worked yesterday breaks with no action on our side. Each provider
module carries the client_id it borrows and a comment saying exactly
this, so the day it breaks the reason is one grep away.

## 4. UX

In the Credentials modal, an `oauth` entry renders a **Sign in** button
where other kinds render text fields.

- Sign in opens the provider's authorization URL in the **system
  browser** via `shell.openExternal` — never an embedded webview or a
  `BrowserWindow`. The user's password manager, passkeys, SSO cookies
  and 2FA live in their browser; an Electron surface asking for a
  provider password is indistinguishable from a phish and would be
  training users to accept one.
- While the browser round-trip is pending the modal shows a waiting
  state with **Cancel**, and the attempt times out on its own (the
  loopback listener closes on either). One pending attempt per entry —
  a second click cancels and restarts rather than racing two listeners.
- On success the entry shows **signed in as `<account>`** and a
  **Re-authenticate** action (same flow, replaces the token set). On
  failure, the provider's error as a sentence, and the entry stays as
  it was.
- A signed-out entry (refresh token expired or revoked, detected at
  resolve time) shows the same Sign in button plus the blocking error
  from §2 — the modal is where the error's "sign in again" points.

**Two paths, one goal, presented as a choice — not a puzzle.** The
place a user meets this is "give this agent a credential", and both an
API key and a sign-in legitimately answer it. The intended
presentation: the kind picker offers `agent token` (relabelled in hint
text as the API-key path: *"paste an API key — CI, self-hosted,
enterprise"*) and `oauth sign-in` (*"sign in with your Claude / ChatGPT
/ Gemini account"*) side by side, as peers. Neither is marked
recommended, neither is buried under "advanced", and the hint says whose
account each expects — the existing `hint` field is where this lives, so
the renderer needs no new mechanism to say it.

## 5. Storage and transport

### 5.1 What is reused, unchanged

Sealing at rest (`safeStorage`, the `sealed` blob, the plaintext
fallback and its warning), the renderer mask round-trip
(`maskValue` / `resolveSentinels` / `UNSEAL_FAILED_MASK`), and the
redaction feed on every store read (`feedRedactor`). No new storage
mechanism, no second file, no keychain entries of our own.

### 5.2 Where the tokens go — and where they never go

**The refresh token never leaves the host.** Not into a container, not
into an env var, not into a proxy config, not to the renderer (it is
secret-flagged, so the renderer only ever sees its mask). It exists to
be spent by `refresh()` in main, and nowhere else.

**Only the short-lived access token reaches a container**, by the two
paths that already exist:

- **Agents:** `resolveLaunch` resolves the linked credential to a live
  access token at every adapter launch, so every launch starts with a
  fresh one. *How* the token then reaches the CLI is per agent kind —
  see the subsection below; it is not uniformly the `secretEnv` env
  var, and shipping it as if it were was this document's one design
  bug (§11).
- **MCP:** the access token composes into the upstream header exactly
  as an `mcp-token` does (`Authorization: Bearer <access>` by default),
  rides in the proxy scope, and reaches the proxy via `pushScope`. The
  scope file *is* the push (`requirements-mcp-proxy.md` §5.4), so a
  refreshed token can be delivered to a **live** session by rewriting
  the scope — no restart, no token reissue for the agent. **This is
  implemented** (`src/main/oauth/keeper.ts`, wired in
  `SessionManager.attachMcp`): for each session whose selected http servers
  link an `oauth` entry, one timer per entry fires when the access token's
  refresh window opens (`expiresAt` minus the 5-minute skew, +5 s; a token
  that lives *less* than the skew is inside the window from birth, so it is
  renewed at half its remaining life, with a 5 s floor against a hot loop —
  never later than its expiry minus that margin), resolves it through the same single-flight refresh,
  and — only when the token changed — rebuilds the session's plan with the
  same selection and host listeners and pushes it. A failed renewal is
  retried with back-off (60 s doubling to 10 min) and reported once per
  streak on the session's provisioning log; a dead refresh token
  (`SignedOutError`) is reported once and the entry is *parked* — no timer, no
  polling. While a session is watched the keeper listens to credential-store
  writes (`onCredentialsWritten`, coalesced over 250 ms) and rechecks every
  watched entry on one: a Re-authenticate of a still-signed-in entry replaces
  its token (and a provider may revoke the old grant) and a sign-in of a parked
  one ends its wait — both reach the running session promptly, not at the old
  timer. The first check at attach goes through the same path as every later
  one (so a watch that starts signed out parks at once, and an entry whose
  route was left out of the scope is pushed as soon as it resolves); checks of
  one entry never overlap. Rebuilds of one
  session run one at a time, each composing from the store as it is on its
  turn, so a late older plan can never overwrite a newer one. A rebuild fails
  only for the entry it is renewing (one signed-out server does not stop
  another's renewal), and it keeps the previous route only of a server whose
  own credential failed this time — the old scope still holds a token for a
  few minutes, which beats dropping a server from a running session; a route
  that is simply gone (entry deleted meanwhile) stays gone. A watch is never
  armed after the session's `detach`, even when the attach was in flight.
  A store write is answered by *reading* the stored token, never by a
  refresh (a refresh persists, and a token shorter than the skew would chase
  its own writes); only the entry's timer refreshes, and the rebuild reuses
  the token the keeper resolved instead of resolving again. A selected
  server whose credential failed at attach still gets its descriptor in
  `session/new`, with the route closed (404) until the keeper's rebuild opens
  it — the URL is the same either way. Whether the agent retries a server
  that failed its first connect is the agent's behaviour; part of the §12
  live check. Every token-endpoint request (exchange and refresh) has a 30 s
  deadline covering headers and body, and the exchange also ends on Cancel.
  `detach` unwatches before the scope is revoked, and a late
  rebuild checks it is still current before writing. Local (`npm`/`command`)
  servers take their token in the process environment at spawn and are not
  renewed this way.

### 5.2.1 Delivery is per agent kind — DECIDED

The original text assumed every agent CLI accepts an OAuth access token
through its `secretEnv` variable. That is true of exactly one of them,
and the assumption shipped unverified (§11). Each CLI is fed the way it
actually consumes a subscription sign-in:

- **claude-code** — env var, as shipped: `CLAUDE_CODE_OAUTH_TOKEN`
  accepts the OAuth access token directly. The CLI cannot see that token's
  grant, so it assumes `user:inference` alone unless
  `CLAUDE_CODE_OAUTH_SCOPES` (space-separated, not a secret) names it — and
  without `user:mcp_servers` it never loads the account's claude.ai
  connectors (Slack, Drive, …). The sign-in stores its granted scopes as the
  plaintext `scopes` extra (the token response's `scope`; on a refresh
  without one, the stored set is kept), and the plugin's `launchEnv` declares
  them beside the token. A setup-token (`agent-token`) gets nothing extra: it
  is inference-only by design, and the Clients card and the session's
  provisioning log say "connectors unavailable" instead. Verified against
  the pinned CLI 2.1.326 by reading its binary: an env-var token's scopes
  come from that variable (default `["user:inference"]`), and the connector
  loader checks them for `user:mcp_servers` before it fetches
  `/v1/mcp_servers`. Rejected alternatives: the SDK's host-side OAuth
  refresh callback (the ACP adapter does not expose it, and it carries no
  scopes); a materialized `~/.claude/.credentials.json` (a second copy of
  the token on disk, and the CLI would treat it as its own login to
  refresh); `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` (a refresh token in the
  container, racing the host keeper's rotation — §5.2's first rule).
  The same browser sign-in also gets `CLAUDE_CODE_ARTIFACT=1`: the adapter
  runs the CLI through the Agent SDK (entrypoint `sdk-*`), and an SDK launch
  withholds the Artifact tools (`Artifact`, `ArtifactComments`,
  `ArtifactData`, `ArtifactCheck`) as `sdk_default_off` unless that variable
  is truthy. It asks for no scope and lifts only that gate — the CLI's
  rollout flag and the org's Artifacts policy (plan pro/max/team/enterprise)
  still decide after it. A setup-token would pass the env gate too, but it is
  inference-only by design and artifacts live on claude.ai, so it gets
  nothing here either. The agent instance's own env wins over `launchEnv`,
  so `CLAUDE_CODE_ARTIFACT=0` in Settings → Clients switches the tools back
  off. Verified against CLI 2.1.326 by reading its binary. Design-type
  artifacts (`/v1/design/mcp`) would further need `user:design:read` /
  `user:design:write`, which the sign-in does not request.
- **codex** — the CLI ignores env vars for ChatGPT-plan auth and reads
  `~/.codex/auth.json`. `resolveLaunch` materializes that file in the
  container at **every adapter launch**, access-only (the freshly
  host-refreshed access token, the stored `idToken` and `accountId`
  from §2 — never the refresh token). Verified against the pinned
  binary: `OPENAI_API_KEY` must be null/absent or it *wins* and forces
  the API-key path; `tokens.id_token` is hard-required as a parseable
  JWT (which is why §2 stores it — an entry signed in before it was
  captured blocks the launch with the sign-in-again sentence);
  `refresh_token` cannot be omitted but an empty string is accepted,
  and empty is what it gets.
- **gemini** — same rule, file `~/.gemini/oauth_creds.json` (the
  google-auth credentials shape: `access_token`, `token_type`
  `"Bearer"`, `expiry_date` in epoch ms). Verified against the pinned
  CLI: the loader does no field validation, `refresh_token` is omitted
  outright and only ever consulted when the token is missing or
  expiring, and startup validates the access token with a live
  `tokeninfo` call — which a launch-fresh token passes.

For an oauth-linked codex or gemini agent the `secretEnv` variable
**must not be set**: a non-key value in `OPENAI_API_KEY` /
`GEMINI_API_KEY` makes the CLI take the API-key path and fail at
session start ("Authentication required"). Suppressing the env var is
part of the delivery, not an optimization. `agent-token` entries keep
the env-var path untouched — a pasted API key is exactly what those
variables mean.

**§5.2's core rule holds unchanged: only the ACCESS token ever enters a
container.** The materialized files carry no refresh token, so the CLI
cannot self-refresh; the session lives until the access token expires,
and §6's "mid-turn expiry is accepted, restart the turn" covers the
file path exactly as it covers the env-var path. Every adapter launch
rewrites the file with a fresh token at the same point `resolveLaunch`
resolves the secret today — there is no second refresh path. The exact
file shapes are verified against the *pinned* adapter/CLI versions in
`AGENT_DEFS` (`@agentclientprotocol/codex-acp@1.11.0` and its bundled
`@openai/codex`, `@google/gemini-cli@0.59.0`), and a pin bump re-checks
them, same rule as `skillsDir`.

### 5.3 Refresh

At resolve time: if `access` is expired, or within a small skew window
of expiring (a token that dies mid-injection helps nobody), call the
provider's `refresh()` and persist the result before handing the access
token out.

**Single-flight per credential — this is a correctness rule, not a
nicety.** Providers may rotate the refresh token on every refresh, and
the old one dies when the new one is born. Two sessions launching
concurrently, each refreshing the same entry, is two `refresh()` calls
racing: the loser holds a rotated-away refresh token, and whichever
result is persisted last may be the dead one. One in-flight refresh per
credential id; every concurrent resolver awaits the same promise and
gets the same fresh token.

**A rotated refresh token is persisted immediately** — before the new
access token is handed to any consumer, through the same serialized
write path (`saveChain`) every credential save takes, so it seals, it
feeds the redactor, and it cannot interleave with a renderer save. The
write path must read-modify-write the current store state: a renderer
save that was in flight when the refresh started (the user editing a
label, say) must not last-write-wins away the rotated token, and vice
versa — the save chain is the lock, and both writers sit on it. Losing
a rotated refresh token is losing the sign-in; the user pays with
another browser round-trip.

### 5.4 Redaction

`addSecrets` learns secrets from credential-store reads and saves
(`feedRedactor`) — today that is the only feed, and it is enough because
every secret enters the store before it is ever used. An OAuth token
breaks that assumption: it arrives over the network, mid-flight, and is
injected into a launch or a proxy scope in the same breath. **Every
`TokenSet` is fed to `addSecrets` the moment it is obtained** —
`authorize()` and `refresh()` results alike, in the oauth module itself,
not left to the store write that follows — so there is no window in
which a live token is loggable. The store write then re-feeds it
harmlessly; `addSecrets` is idempotent.

## 6. Accepted limits, decided now

**Mid-turn access-token expiry is accepted for v1.** The agent path
refreshes per adapter launch and what it delivers — the injected env
var, or the access-only auth file of §5.2.1, which holds no refresh
token for the CLI to spend — is fixed for the life of the adapter
process. A very long turn can outlive its token and die on a 401, and
v1 answers that with "start the turn again". (The
MCP path is better off: §5.2's live scope push can renew a running
session's header.) Two mitigations are recorded as future options,
neither committed: claude-code accepts a long-lived
`CLAUDE_CODE_OAUTH_TOKEN` minted for exactly this shape of consumer,
which would sidestep expiry for that agent entirely; and a host-side
token broker (the container asks the host for a token at use time,
never holding more than it needs) would fix it for every agent at the
cost of a new host surface — that shape already exists once in gurt as
the git broker, so it is a known pattern, not a research project.

**Borrowed client_ids** — decided, with the risk named, in §3.

**Two credential paths stay** — decided in §1; the presentation duty is
§4's last block.

## 7. Logging

The existing rule: values never, and the tokens are registered with the
redactor before anything can log them (§5.4). `account` and `providerId`
are not secrets and are what makes a record answerable.

New slugs, for `docs/logging.md`'s dictionary:

| slug | level | context |
|---|---|---|
| `oauth.authorize` | INF | `id`, `provider`, `ok`, `ms` — a sign-in attempt ended (success, failure or timeout) |
| `oauth.refresh` | INF | `id`, `provider`, `ok`, `rotated` (bool), `ms` |
| `oauth.expired` | WRN | `id`, `provider` — the refresh token is dead; the session start it blocked says so too |

The authorization code, the loopback URL (its port is fine; its query
string is not) and every token value appear in no record at any level.

## 8. Phases

1. **Model + refresh path.** The kind, the sealing manifest (§2.1), the
   async resolution seam, single-flight refresh with immediate
   persistence, the redaction feed, the three hardcoded providers, and
   the blocking signed-out error. An entry created by hand in
   `credentials.json` (a token set copied from a CLI's own storage)
   works end to end from here.
2. **UI.** The Sign in button, `shell.openExternal`, the loopback
   listener, pending/cancel/timeout, "signed in as", Re-authenticate,
   and the two-paths presentation (§4).
3. **The generic MCP provider.** RFC 9728/8414 discovery + RFC 7591 dynamic
   client registration behind the same interface, the live-scope keeper, and
   the MCP registry editor's **Sign in** button — **implemented** (see §3,
   §5.2). The button is on every remote entry, not only on "a server that
   advertises it": gurt cannot know that before discovery runs, and discovery
   runs when Sign in is pressed; a server that advertises nothing answers
   with a sentence (§3 step 4). It creates the `oauth` credential
   (`providerId: mcp`, `serverUrl` = the entry's URL) and links it as
   `Authorization: Bearer <access>` (replacing an `Authorization` row),
   showing pending/Cancel/timeout, "signed in as", Re-authenticate and the
   §2 signed-out sentence as §4 describes. Closing the editor mid-sign-in
   cancels it — including during the code exchange, which then stores
   nothing — and a sign-in the editor made but Save did not claim is removed
   when the editor closes or unmounts.

## 9. Acceptance

1. `npm run lint`, `npm run typecheck`, `npm test` clean; no
   pre-existing test changed to accommodate this work.
2. A pre-existing `credentials.json` round-trips unchanged — the new
   kind costs existing entries nothing.
3. With sealing available, a stored `oauth` entry's `refresh` and
   `access` appear only under `sealed`; the renderer sees masks; a log
   line hand-fed a live access token prints `[redacted]`.
4. Two sessions launched concurrently against one `oauth` credential
   with an expired access token produce exactly one `refresh()` call
   (single-flight proven, not assumed), and the rotated refresh token
   is on disk before either launch proceeds.
5. A revoked refresh token blocks the session start with the
   sign-in-again sentence; nothing falls back to ambient auth and no
   container starts with an empty or stale token.
6. `grep` finds the refresh token in no proxy config, no descriptor, no
   argv, no `--remote-env` **and no file materialized into a container**
   (`~/.codex/auth.json`, `~/.gemini/oauth_creds.json`) — only
   `credentials.json` holds it.
7. A codex agent linked to an openai `oauth` entry starts and answers a
   turn — the container holds an access-only `~/.codex/auth.json`, and
   `OPENAI_API_KEY` is not set in the adapter's environment.
8. A gemini agent linked to a google `oauth` entry starts and answers a
   turn — access-only `~/.gemini/oauth_creds.json`, no `GEMINI_API_KEY`.
9. **A per-provider LIVE smoke test is a RELEASE BLOCKER for the
   §5.2.1 fix**, performed by a human (the browser sign-in cannot be
   automated). For each of anthropic, openai, google: sign in through
   the Credentials modal ("signed in as `<account>`" appears), link the
   entry to the matching agent kind (claude-code / codex / gemini),
   launch a session, and get a real answer to one turn. "Working"
   means the turn completes — not merely that the adapter spawns; the
   §11 bug was invisible until exactly this check. The automated tests
   approximate items 7–8 (composed file content, env suppression); this
   item is the part no test can stand in for.

10. **MCP (phase 3), automated against mocks** (`scripts/mcp-oauth.test.mjs`):
    both discovery paths (the 401 challenge; the well-known fallbacks) and
    both metadata paths (RFC 8414; OIDC); DCR for the real loopback redirect
    as a public client; PKCE S256; `resource` on the authorize and every token
    request; single-flight refresh of an `mcp` credential from its own
    endpoint and client; a revoked refresh token blocking with the §2 sentence
    and leaving the server out of the scope (an MCP server whose credential
    cannot resolve is *not routed* — the session itself still starts, the
    existing rule of `requirements-mcp-proxy.md` §3.2; only an agent's own
    credential fails the start); the refresh token in no scope; the keeper's
    scheduling, de-duplication, retry and unwatch.
11. **MCP live smoke test, human** (release blocker for phase 3): add the
    Cloudflare MCP server to the registry, **Sign in**, start a session, and
    get a real answer to a D1 tool call (list databases); then leave the
    session running past the access token's lifetime and call it again (§5.2's
    live push). Checklist and what to record: §12.

## 10. Out of scope

A host-side token broker and any mid-turn refresh for the env-var path
(§6 — recorded as future options, not built). Device-code flow for
browserless machines. Our own client registrations with the agent
vendors (§3 — borrowed client_ids are the decision, revisited only when
one breaks). Revoking tokens upstream when an entry is deleted —
deleting the entry forgets the tokens, and the provider's own session
management is where revocation lives. Confidential clients / client
secrets: every flow here is a public client with PKCE. Migrating
existing `agent-token` entries to OAuth — they are not wrong, and §1
says why they stay.

## 11. Postmortem: the env-var delivery assumption

The first shipped version of §5.2 injected the OAuth access token into
the agent's `secretEnv` for **every** kind — the assumption "each CLI
accepts its subscription token via the same variable an API key fills"
was written down and implemented without checking a single consumer
other than claude-code. It happened to hold there
(`CLAUDE_CODE_OAUTH_TOKEN` is designed for exactly that), and failed
everywhere else: codex with ChatGPT-plan auth reads `~/.codex/auth.json`
and gemini reads `~/.gemini/oauth_creds.json`, and both, on finding a
non-key value in `OPENAI_API_KEY` / `GEMINI_API_KEY`, took the API-key
path and died at session start with "Authentication required". §5.2.1
is the fix.

The lesson, recorded so it is not re-learned: **a credential is only
delivered when the consumer's actual consumption path has been
verified** — per consumer, against the pinned version, the way
`skillsDir` in `AGENT_DEFS` already demands — and **a per-provider live
smoke test gates any release that touches credential delivery** (§9.9).
The bug was invisible to every automated check we had, because every
automated check stopped where the token left our code.

## 12. Phase 3 findings: Cloudflare MCP

Measured **2026-11-19** with unauthenticated requests only (a 401 probe and the
public metadata documents); **nothing below that needs an account has been
verified** — it is marked *unverified* and is the live smoke test's to fill in.

| | `https://bindings.mcp.cloudflare.com/mcp` | `https://mcp.cloudflare.com/mcp` |
|---|---|---|
| unauthenticated `initialize` | `401`, `resource_metadata=…/oauth-protected-resource/mcp` | `401`, same, plus `scope="user:read account:read"` |
| protected-resource metadata | `authorization_servers: [origin]`, **no** `scopes_supported` | same shape, `scopes_supported: ["user:read","account:read"]`, `resource_name: "Cloudflare API MCP Server"` |
| AS metadata (RFC 8414) | yes — authorize at `/oauth/authorize`, token at `/token` | yes — authorize at `/authorize`, token at `/token` |
| `registration_endpoint` (DCR) | `/register` ✔ | `/register` ✔ |
| `code_challenge_methods_supported` | `["S256"]` ✔ | `["S256"]` ✔ |
| `token_endpoint_auth_methods_supported` | `client_secret_basic`, `client_secret_post`, `none` ✔ | + `private_key_jwt`; `none` ✔ |
| grants | `authorization_code`, `refresh_token` | same |
| AS `scopes_supported` | absent | 403 scopes, incl. `offline_access`, `d1.read`, `d1.write`, `d1.metadata_read` |
| legacy `/sse` | `410` — use `/mcp` | not probed |

Every field gurt's flow requires is present on both, so **no spec-vs-doc
divergence was found** and discovery needed no workaround for either server.
(Dynamic registration itself was *not* exercised: it would create a client
registration on Cloudflare's side, which is the live test's job.)

**Which URL manages D1 — unverified.** Discovery cannot answer it; the tool
list needs a token. What the metadata does say: `bindings.mcp.cloudflare.com`
is the *bindings* server (D1/KV/R2/Workers by Cloudflare's own naming — not
checked against a tool list); `mcp.cloudflare.com` is the general API server
and advertises D1 scopes (`d1.read`, `d1.write`) but, by default, asks for
only `user:read account:read` — **a D1 call through it will likely need the
scopes override** (`d1.read d1.write`, probably `offline_access` too). Live
check, in this order: sign in to `bindings…/mcp` with the defaults, press
**Test** in the editor (the probe lists tools) and look for a D1 tool; if there
is none, sign in to `mcp.cloudflare.com/mcp` with the override and do the
same. Record the answer here.

**Also unverified (needs an account):** the access token's lifetime
(`expires_in`; `expiryFrom` assumes an hour when absent); whether the refresh
token rotates (gurt handles both — a response without a new `refresh_token`
keeps the old one — and logs `rotated` on `oauth.refresh`); whether a refresh
token is issued without `offline_access` on `mcp.cloudflare.com` (if not, the
sign-in fails with a sentence naming `offline_access` — the provider adds the
hint when the server advertises the scope — and the fix is the override);
whether Cloudflare's DCR accepts the `http://127.0.0.1:<random port>/callback`
redirect and a `scope` in the registration. If any of these differs from §3,
stop and record it here rather than work around it.
