// Claude sign-in and claude.ai connectors (docs/requirements-oauth-credentials.md
// §3, §5.2.1).
//
// The Anthropic client config must mirror the claude.ai login of the CLI the
// adapter pins (CLI 2.1.326, read out of its binary): authorize on
// claude.com/cai, token on platform.claude.com, the full claude.ai scope set, a
// random loopback port spelled `localhost`, a JSON code exchange carrying
// `state`, and a JSON refresh carrying `scope`. The flow runs end to end here
// against a local mock token endpoint; only the real claude.com/platform hosts
// are not exercised.
//
// Then the delivery half: an oauth sign-in's granted scopes ride
// CLAUDE_CODE_OAUTH_SCOPES beside the token (that is what lets the CLI load
// claude.ai connectors) and CLAUDE_CODE_ARTIFACT=1 (the Agent SDK launch
// otherwise withholds the Artifact tools), a setup-token gets nothing extra,
// and both cases say what they can't do.
//
//   node scripts/claude-oauth.test.mjs
import { test, before, after } from 'node:test'
import { bundle } from './lib/bundle.mjs'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const S = (rel) => JSON.stringify(path.join(ROOT, rel))
const outfile = path.join(os.tmpdir(), `gurt-claude-oauth-${process.pid}.mjs`)

await bundle({
  stdin: {
    contents: `
      export { authorizeGrant, refreshGrant } from ${S('src/main/oauth/flow.ts')}
      export { main, ANTHROPIC_SCOPES, ANTHROPIC_REFRESH_SCOPES } from ${S('src/plugins/agents/claude-code/main.ts')}
      export { shared, CONNECTORS_SCOPE } from ${S('src/plugins/agents/claude-code/shared.ts')}
    `,
    resolveDir: ROOT,
    loader: 'ts',
    sourcefile: 'entry.ts'
  },
  external: ['electron'],
  outfile
})
const m = await import(pathToFileURL(outfile).href)

// What the CLI 2.1.326 binary declares (prod OAuth config and scope helpers).
const CLI_LOGIN_SCOPES =
  'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins user:privacy_consents:write'
const CLI_REFRESH_SCOPES =
  'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins'

/** The mock token endpoint: records each request and answers like Anthropic's. */
let server
let tokenUrl
const requests = []
/** @type {(body: any) => any} */
let answer = () => ({})
before(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      requests.push({ type: req.headers['content-type'], body: JSON.parse(body) })
      const out = answer(JSON.parse(body))
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.body ?? out))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  tokenUrl = `http://127.0.0.1:${server.address().port}/v1/oauth/token`
})
after(() => {
  server?.close()
  fs.rmSync(outfile, { force: true })
})

const client = () => m.main.oauth.client
/** The real claude-code config, its token endpoint pointed at the mock. */
const cfg = () => ({
  ...client(),
  tokenEndpoint: tokenUrl,
  extraData: (t, cur) => m.main.oauth.extraData(t, cur, {})
})

test('the client config is the CLI’s claude.ai login', () => {
  const c = client()
  assert.equal(c.authorizationEndpoint, 'https://claude.com/cai/oauth/authorize')
  assert.equal(c.tokenEndpoint, 'https://platform.claude.com/v1/oauth/token')
  assert.equal(c.clientId, '9d1c250a-e61b-44d9-88ed-5944d1962f5e')
  assert.equal(c.scopes.join(' '), CLI_LOGIN_SCOPES)
  assert.equal(c.refreshScopes({ extra: {} }).join(' '), CLI_REFRESH_SCOPES)
  // The CLI asks again for a held privacy consent / projects grant, never more.
  assert.equal(
    c.refreshScopes({ extra: { scopes: CLI_LOGIN_SCOPES } }).join(' '),
    `${CLI_REFRESH_SCOPES} user:privacy_consents:write`
  )
  assert.equal(
    c.refreshScopes({ extra: { scopes: 'user:inference user:projects:write' } }).join(' '),
    `${CLI_REFRESH_SCOPES} user:projects:write`
  )
  assert.equal(c.tokenBody, 'json')
  assert.equal(c.port, undefined, 'no pinned port: the CLI binds a random one')
  assert.equal(c.redirectHost, 'localhost')
  assert.equal(c.redirectPath, '/callback')
})

test('sign-in: the authorize URL and the code exchange match the CLI', async () => {
  requests.length = 0
  answer = () => ({
    access_token: 'sk-ant-oat01-A',
    refresh_token: 'sk-ant-ort01-R',
    expires_in: 28800,
    scope: 'user:inference user:mcp_servers user:profile',
    account: { email_address: 'jane@example.com' }
  })
  let opened = ''
  const set = await m.authorizeGrant(cfg(), (t) => m.main.oauth.account(t, {}), undefined, {
    open: (url) => {
      opened = url
      const u = new URL(url)
      const back = new URL(u.searchParams.get('redirect_uri'))
      // The redirect spells `localhost`; the listener is on 127.0.0.1 only.
      back.hostname = '127.0.0.1'
      back.searchParams.set('code', 'AUTH-CODE')
      back.searchParams.set('state', u.searchParams.get('state'))
      void fetch(back).catch(() => {})
    }
  })
  const u = new URL(opened)
  assert.equal(`${u.origin}${u.pathname}`, 'https://claude.com/cai/oauth/authorize')
  // The CLI's own append order.
  assert.deepEqual(
    [...u.searchParams.keys()],
    ['code', 'client_id', 'response_type', 'redirect_uri', 'scope', 'code_challenge', 'code_challenge_method', 'state']
  )
  assert.equal(u.searchParams.get('code'), 'true')
  assert.equal(u.searchParams.get('response_type'), 'code')
  assert.equal(u.searchParams.get('scope'), CLI_LOGIN_SCOPES)
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
  // 32 random bytes, base64url, like the CLI; claude.ai rejects a 22-char state.
  assert.equal(u.searchParams.get('state').length, 43)
  const redirect = u.searchParams.get('redirect_uri')
  assert.match(redirect, /^http:\/\/localhost:\d+\/callback$/)
  assert.notEqual(new URL(redirect).port, '54545')

  assert.equal(requests.length, 1)
  const [x] = requests
  assert.equal(x.type, 'application/json')
  assert.deepEqual(Object.keys(x.body).sort(), [
    'client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri', 'state'
  ])
  assert.equal(x.body.grant_type, 'authorization_code')
  assert.equal(x.body.code, 'AUTH-CODE')
  assert.equal(x.body.redirect_uri, redirect, 'the exchange repeats the exact redirect')
  assert.equal(x.body.state, u.searchParams.get('state'))
  assert.equal(x.body.client_id, '9d1c250a-e61b-44d9-88ed-5944d1962f5e')

  assert.equal(set.account, 'jane@example.com')
  assert.equal(set.extra.scopes, 'user:inference user:mcp_servers user:profile', 'the granted scopes are stored')
})

test('refresh: JSON, the CLI’s scope list, and granted scopes carried forward', async () => {
  requests.length = 0
  answer = () => ({ access_token: 'A2', refresh_token: 'R2', expires_in: 28800 })
  const current = {
    access: 'A1', refresh: 'R1', expiresAt: '', account: 'jane@example.com',
    extra: { scopes: 'user:inference user:mcp_servers' }
  }
  const set = await m.refreshGrant(cfg(), current)
  const [x] = requests
  assert.equal(x.type, 'application/json')
  assert.deepEqual(x.body, {
    grant_type: 'refresh_token',
    refresh_token: 'R1',
    scope: CLI_REFRESH_SCOPES,
    client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
  })
  assert.equal(set.access, 'A2')
  assert.equal(set.extra.scopes, 'user:inference user:mcp_servers', 'no `scope` in the answer keeps the stored grant')

  answer = () => ({ access_token: 'A3', expires_in: 28800, scope: 'user:inference' })
  const narrowed = await m.refreshGrant(cfg(), set)
  assert.equal(narrowed.extra.scopes, 'user:inference', 'a reported grant replaces the stored one')
})

test('refresh: a grant older than the scope list falls back to no `scope`', async () => {
  requests.length = 0
  // Refuses any refresh that asks for more than the original three scopes.
  answer = (b) =>
    b.scope
      ? { status: 400, body: { error: 'invalid_scope', error_description: 'scope exceeds grant' } }
      : { access_token: 'A4', refresh_token: 'R4', expires_in: 28800 }
  const old = { access: 'A0', refresh: 'R0', expiresAt: '', account: 'jane@example.com', extra: {} }
  const set = await m.refreshGrant(cfg(), old)
  assert.equal(requests.length, 2)
  assert.equal(requests[0].body.scope, CLI_REFRESH_SCOPES)
  assert.equal('scope' in requests[1].body, false, 'the retry keeps the original grant')
  assert.equal(set.access, 'A4')
  assert.equal(set.extra.scopes, undefined, 'a refresh never invents a grant')

  // Any other refusal is not retried.
  requests.length = 0
  answer = () => ({ status: 400, body: { error: 'invalid_grant' } })
  await assert.rejects(m.refreshGrant(cfg(), old), (/** @type {any} */ e) => e.code === 'invalid_grant')
  assert.equal(requests.length, 1)
})

test('a sign-in answer without `scope` assumes the requested set', () => {
  assert.equal(m.main.oauth.extraData({}, undefined, {}).scopes, CLI_LOGIN_SCOPES)
})

// --- delivery: CLAUDE_CODE_OAUTH_SCOPES -------------------------------------------

const signIn = (data) => ({
  id: 'c1', label: 'my claude', kind: 'oauth',
  data: { providerId: 'anthropic', access: 'x', refresh: 'y', ...data }
})
const setupToken = { id: 't1', label: 'setup token', kind: 'agent-token', data: { secret: 'sk-ant-oat01-S' } }

test('an oauth sign-in declares its granted scopes beside the token', () => {
  const env = m.main.launchEnv({ sessionId: 's1', credential: signIn({ scopes: CLI_LOGIN_SCOPES }) })
  assert.equal(env.CLAUDE_CODE_PROJECT_DIR_NAME, 's1')
  assert.equal(env.CLAUDE_CODE_OAUTH_SCOPES, CLI_LOGIN_SCOPES)
  assert.ok(env.CLAUDE_CODE_OAUTH_SCOPES.split(' ').includes(m.CONNECTORS_SCOPE))
  // Never a token or the refresh token in the launch env.
  assert.deepEqual(Object.keys(env).sort(), [
    'CLAUDE_CODE_ARTIFACT',
    'CLAUDE_CODE_OAUTH_SCOPES',
    'CLAUDE_CODE_PROJECT_DIR_NAME'
  ])
})

// CLI 2.1.326 withholds the Artifact tools from an SDK launch (`sdk-*`
// entrypoint) as `sdk_default_off` unless CLAUDE_CODE_ARTIFACT is truthy
// ("1", "true", "yes", "on"). Only a browser sign-in opts in — the same
// condition as its scopes; a setup-token, an old sign-in without a recorded
// grant and no credential stay at the CLI's default (the case below).
test('an oauth sign-in opts into the Artifact tools', () => {
  for (const scopes of [CLI_LOGIN_SCOPES, 'user:inference'])
    assert.equal(m.main.launchEnv({ sessionId: 's1', credential: signIn({ scopes }) }).CLAUDE_CODE_ARTIFACT, '1')
})

test('a setup-token, an old sign-in and no credential launch as before', () => {
  for (const credential of [setupToken, signIn({}), undefined])
    assert.deepEqual(m.main.launchEnv({ sessionId: 's1', credential }), { CLAUDE_CODE_PROJECT_DIR_NAME: 's1' })
})

test('the credential note says when connectors cannot load', () => {
  const note = m.shared.credentialNote
  assert.match(note(setupToken), /connectors .*unavailable with a setup-token/)
  assert.match(note(signIn({ scopes: 'user:inference user:profile' })), /re-authenticate/)
  assert.match(note(signIn({})), /re-authenticate/)
  assert.equal(note(signIn({ scopes: CLI_LOGIN_SCOPES })), undefined)
  assert.equal(note({ ...signIn({}), data: { providerId: 'mcp' } }), undefined)
})
