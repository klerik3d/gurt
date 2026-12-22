// Settings editors: errors a screen reader hears (WCAG 2.2 SC 3.3.1, 4.1.3).
//
// A save/delete error appears after an action, so its container is a
// role="alert" live region. A validation message is recomputed on every
// keystroke, so it is NOT a live region: the input it is about carries
// aria-invalid and aria-describedby pointing at it instead.
//
//   node --test scripts/settings-a11y.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const root = path.resolve(import.meta.dirname, '..')
const SETTINGS = path.join(root, 'src/renderer/src/components/settings')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-settings-a11y-'))
const outfile = path.join(dir, 'ui.mjs')
const S = (file) => JSON.stringify(path.join(SETTINGS, file))
await bundle({
  stdin: {
    contents: `
      export { EnvModal } from ${S('EnvironmentsSection.tsx')}
      export { SkillModal } from ${S('SkillsSection.tsx')}
      export { EventTopicModal, newTopicIdProblem } from ${S('EventsSection.tsx')}
      export { McpServerModal, McpValueRowEditor, mcpProblemField } from ${S('McpServersSection.tsx')}
      export { createElement } from 'react'
      export { renderToStaticMarkup } from 'react-dom/server'
    `,
    resolveDir: root,
    loader: 'tsx'
  },
  jsx: 'automatic',
  loader: { '.css': 'empty' },
  banner: { js: "import { createRequire as __gurtRequire } from 'node:module'; const require = __gurtRequire(import.meta.url);" },
  outfile
})
// Effects do not run in a static render; the Modal reads the focused element.
Object.defineProperty(globalThis, 'document', { configurable: true, value: { activeElement: null } })
Object.defineProperty(globalThis, 'window', { configurable: true, value: { gurt: {} } })
const { EnvModal, SkillModal, EventTopicModal, newTopicIdProblem, McpServerModal, McpValueRowEditor, mcpProblemField, createElement, renderToStaticMarkup } =
  await import(pathToFileURL(outfile).href)
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const render = (C, props) => renderToStaticMarkup(createElement(C, { ws: 'w', onClose() {}, ...props }))

/** The opening tag of the one <input>/<textarea> matching `marker`. */
function field(html, marker) {
  const tags = (html.match(/<(input|textarea)\b[^>]*>/g) ?? []).filter((t) => marker.test(t))
  assert.equal(tags.length, 1, `one field matching ${marker}`)
  return tags[0]
}

/** Asserts `tag` is invalid and described by an .error whose text matches
 *  `message`. A failed Save focuses the first `data-problem` field, so a
 *  problem that blocks Save carries it (`blocks`). */
function describedBy(html, tag, message, { blocks = true } = {}) {
  assert.match(tag, /aria-invalid="true"/)
  if (blocks) assert.match(tag, /data-problem=""/, 'a Save-blocking problem is a focus target')
  const id = tag.match(/aria-describedby="([^"]+)"/)?.[1]
  assert.ok(id, `aria-describedby on ${tag}`)
  const el = html.match(new RegExp(`<(div|span) class="error" id="${id}"[^>]*>([^<]*)<`))
  assert.ok(el, `an .error with id ${id}`)
  assert.match(el[2].replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&'), message)
  assert.doesNotMatch(el[0], /role=/, 'a validation message is not a live region')
}

/** Every field that is not `except` is left alone. */
function othersValid(html, except) {
  for (const tag of html.match(/<(input|textarea)\b[^>]*>/g) ?? [])
    if (tag !== except) assert.doesNotMatch(tag, /aria-invalid="true"|aria-describedby=/, tag)
}

test('every action error in the settings editors is announced', () => {
  // The save/delete (and move-origin) error of each editor, and the list's own
  // load/toggle error. A bare
  // `{error && <div className="error">{error}</div>}` is never announced.
  const files = ['EnvironmentsSection', 'ReposSection', 'McpServersSection', 'SkillsSection', 'EventsSection', 'CredentialsSection', 'ClientsSection']
  for (const name of files) {
    const src = fs.readFileSync(path.join(SETTINGS, `${name}.tsx`), 'utf8')
    const containers = [...src.matchAll(/<div className="error"[^>]*>\s*\{error\}/g)].map((m) => m[0])
    assert.ok(containers.length > 0, `${name} renders its action error`)
    for (const c of containers) assert.match(c, /role="alert"/, `${name}: ${c}`)
  }
})

// docs/design-forms.md: Save stays enabled and checks on click. An empty
// required field is reported only after that click, so a new editor opens
// clean; the required fields say so up front.

/** The editor's Save button. */
const saveButton = (html) => {
  const tags = html.match(/<button\b[^>]*>Save<\/button>/g) ?? []
  assert.equal(tags.length, 1, 'one Save button')
  return tags[0]
}

test('a new editor opens with no message and Save enabled', () => {
  const editors = [
    ['environment', render(EnvModal, { repos: [] })],
    ['skill', render(SkillModal, { taken: [] })],
    ['event topic', render(EventTopicModal, { taken: [], referencers: [] })],
    ...['http', 'npm', 'command'].map((kind) => [`mcp ${kind}`, render(McpServerModal, { taken: [], initialKind: kind })])
  ]
  for (const [name, html] of editors) {
    assert.doesNotMatch(html, /aria-invalid="true"/, name)
    assert.doesNotMatch(html, /class="error"/, name)
    assert.doesNotMatch(saveButton(html), /disabled/, name)
  }
})

test('required fields are marked before Save', () => {
  const env = render(EnvModal, { repos: [] })
  assert.match(field(env, /placeholder="web-app"/), /aria-required="true"/)
  assert.match(field(env, /placeholder="node:22-trixie"/), /aria-required="true"/)
  assert.doesNotMatch(field(env, /placeholder="KEY=VALUE"/), /aria-required/)
  const skill = render(SkillModal, { taken: [] })
  assert.match(field(skill, /placeholder="review-checklist"/), /aria-required="true"/)
  assert.match(field(skill, /snippet-input/), /aria-required="true"/)
  const mcp = render(McpServerModal, { taken: [], initialKind: 'npm' })
  assert.match(field(mcp, /placeholder="linear"/), /aria-required="true"/)
  assert.match(field(mcp, /placeholder="kubernetes-mcp-server"/), /aria-required="true"/)
  assert.doesNotMatch(field(mcp, /placeholder="latest"/), /aria-required/)
  for (const html of [env, skill, mcp]) assert.match(html, /<span class="fld-hint">required<\/span>/)
})

test('no editor disables Save (or Test) on what is in the form', () => {
  const files = ['EnvironmentsSection', 'ReposSection', 'McpServersSection', 'SkillsSection', 'EventsSection', 'CredentialsSection', 'ClientsSection']
  for (const name of files) {
    const src = fs.readFileSync(path.join(SETTINGS, `${name}.tsx`), 'utf8')
    assert.doesNotMatch(src, /disabled=\{[^}]*(valid|invalid|Problem|credError)/, name)
    assert.doesNotMatch(src, /'[^']*must not be empty'/, name)
    assert.match(src, /aria-required/, `${name} marks its required fields`)
  }
})

test('environment: a bad env key marks the environment editor', () => {
  const html = render(EnvModal, { repos: [], initial: { name: 'e', image: 'node:22', env: { '1X': 'y' } } })
  const env = field(html, /placeholder="KEY=VALUE"/)
  describedBy(html, env, /env key "1X"/)
  othersValid(html, env)
})

test('environment: the reported context error marks the context input even with a bad env key too', () => {
  const html = render(EnvModal, {
    repos: [],
    initial: { name: 'e', dockerfile: 'FROM node:22', build: { context: '../outside' }, env: { 'BAD-KEY': 'value' } }
  })
  const context = field(html, /placeholder="\. \(repo root\)"/)
  describedBy(html, context, /build\.context "\.\.\/outside"/)
  othersValid(html, context)
})

test('skill: a name problem marks the name input, not the document', () => {
  // A name that is there but wrong shows as it is; only an empty one waits
  // for Save.
  const html = render(SkillModal, { taken: [], initial: { name: 'Bad Name', files: [] } })
  const name = field(html, /placeholder="review-checklist"/)
  describedBy(html, name, /is not a valid skill name/)
  othersValid(html, name)
})

test('event topic: the three fields are required, and the id is fixed once saved', () => {
  const fresh = render(EventTopicModal, { taken: [], referencers: [] })
  assert.match(field(fresh, /placeholder="slack-mention"/), /aria-required="true"/)
  assert.match(field(fresh, /placeholder="Slack mention"/), /aria-required="true"/)
  assert.match(field(fresh, /placeholder="Someone mentioned me/), /aria-required="true"/)
  assert.match(fresh, /<span class="fld-hint">required<\/span>/)
  assert.doesNotMatch(fresh, />Delete</, 'a new topic has nothing to delete')
  const saved = render(EventTopicModal, {
    taken: [],
    referencers: [],
    initial: { id: 'slack-mention', label: 'Slack mention', description: 'd' }
  })
  assert.match(field(saved, /placeholder="slack-mention"/), /disabled=""/)
  assert.match(saved, />Delete</)
})

test('event topic: a malformed, reserved or taken id is reported as it is typed', () => {
  assert.equal(newTopicIdProblem('', []), undefined, 'empty waits for Save')
  assert.equal(newTopicIdProblem('slack-mention', ['other']), undefined)
  assert.equal(newTopicIdProblem('ci.release', []), undefined)
  assert.match(newTopicIdProblem('Bad Id', []), /lowercase words/)
  assert.match(newTopicIdProblem('pr.opened', []), /^Pick another ID: "pr\.opened" is gurt's own/)
  assert.match(newTopicIdProblem('session', []), /^Pick another ID: "session" is gurt's own/)
  assert.match(newTopicIdProblem('dup', ['dup']), /^Pick another ID: a topic "dup" already exists/)
})

test('mcp: an invalid URL marks the endpoint input', () => {
  const html = render(McpServerModal, { taken: [], initialKind: 'http', initial: { id: 'linear', url: 'xyz' } })
  const url = field(html, /placeholder="https:\/\/mcp\.example\.com\/mcp"/)
  describedBy(html, url, /url "xyz" is not a valid URL/)
  othersValid(html, url)
})

test('mcp: a taken id marks the id input', () => {
  const html = render(McpServerModal, { taken: ['dup'], initialKind: 'npm', initial: { kind: 'npm', id: 'dup', package: 'p' } })
  const id = field(html, /placeholder="linear"/)
  describedBy(html, id, /already used/)
  othersValid(html, id)
})

test('mcp: a versioned package marks the package input', () => {
  const html = render(McpServerModal, { taken: [], initialKind: 'npm', initial: { kind: 'npm', id: 'k', package: 'pkg@1.0.0' } })
  const pkg = field(html, /placeholder="kubernetes-mcp-server"/)
  describedBy(html, pkg, /must not carry a version/)
  othersValid(html, pkg)
})

test('mcp: a bad env variable name marks its own row', () => {
  const html = render(McpValueRowEditor, {
    kind: 'env',
    row: { name: '1BAD', value: 'v' },
    credentials: [],
    pending: {},
    onChange() {},
    onLift() {},
    onUnlink() {},
    onRemove() {}
  })
  const name = field(html, /aria-label="Environment variable name"/)
  // The row's own name check, rendered without the modal: not the modal's
  // Save check, so not a focus target of it.
  describedBy(html, name, /1BAD is not an environment variable name/, { blocks: false })
  othersValid(html, name)
})

/** The opening tags of every input with `aria-label`, in document order. */
const labelled = (html, label) => html.match(new RegExp(`<input\\b[^>]*aria-label="${label}"[^>]*>`, 'g')) ?? []

test('mcp: an invalid header name marks that row’s name input', () => {
  const html = render(McpServerModal, {
    taken: [],
    initialKind: 'http',
    initial: { id: 'linear', url: 'https://example.com', headers: [{ name: 'X-Ok', value: 'a' }, { name: 'Bad Name', value: 'x' }] }
  })
  const [ok, bad] = labelled(html, 'Header name')
  assert.ok(ok && bad)
  describedBy(html, bad, /"Bad Name" is not a valid header name/)
  othersValid(html, bad)
})

test('mcp: a bad header value marks that row’s value input, not its name', () => {
  const html = render(McpServerModal, {
    taken: [],
    initialKind: 'http',
    initial: { id: 'linear', url: 'https://example.com', headers: [{ name: 'X-Token', value: 'a\u0001b' }] }
  })
  const [value] = labelled(html, 'Header value')
  assert.ok(value)
  describedBy(html, value, /header "X-Token" contains a control character/)
  othersValid(html, value)
})

test('mcp: a blank header row before a bad one does not shift which row is marked', () => {
  // Normalization drops the blank row, so the validator never sees it; the
  // marked input must still be the second row's.
  const html = render(McpServerModal, {
    taken: [],
    initialKind: 'http',
    initial: { id: 'linear', url: 'https://example.com', headers: [{ name: '', value: '' }, { name: 'Bad Name', value: 'x' }] }
  })
  const rows = labelled(html, 'Header name')
  assert.equal(rows.length, 2)
  describedBy(html, rows[1], /"Bad Name" is not a valid header name/)
  othersValid(html, rows[1])
})

test('mcp: a NUL byte in an env value marks that row’s value input', () => {
  const html = render(McpServerModal, {
    taken: [],
    initialKind: 'command',
    initial: { kind: 'command', id: 'local', command: 'uvx', env: { OK: 'fine', TOKEN: 'a\u0000b' } }
  })
  const values = labelled(html, 'Environment variable value')
  assert.equal(values.length, 2)
  describedBy(html, values[1], /env "TOKEN" contains a NUL byte/)
  othersValid(html, values[1])
})

test('mcp: a bad prefix on a linked env value marks that row’s prefix input', () => {
  const html = render(McpServerModal, {
    taken: [],
    initialKind: 'npm',
    initial: { kind: 'npm', id: 'k', package: 'p', env: { TOKEN: { credentialId: 'c1', prefix: 'a\u0000' } } }
  })
  const [prefix] = labelled(html, 'Environment variable prefix')
  assert.ok(prefix)
  describedBy(html, prefix, /env "TOKEN" prefix contains a NUL byte/)
  othersValid(html, prefix)
})

// Rows that share a name only come from editing the form, so the lookup is
// checked on its own here rather than through a render.
const commandForm = (envRows) => ({
  kind: 'command',
  id: 'local',
  url: '',
  pkg: '',
  version: '',
  command: 'uvx',
  cwd: '',
  argsText: '',
  headers: [],
  envRows
})

test('mcp: an env name repeated in a later row is that later row, whose value the entry keeps', () => {
  const rows = [
    { name: 'TOKEN', value: 'a\u0000b' },
    { name: 'OTHER', value: 'c\u0000d' },
    { name: 'TOKEN', value: 'clean' }
  ]
  // The entry keeps TOKEN=clean, so it reports OTHER: OTHER's value is marked,
  // not the first TOKEN row the record overwrites.
  assert.equal(mcpProblemField(commandForm(rows), []), 'env-value-1')
  // With the last TOKEN bad too, TOKEN keeps its first place in the record and
  // is reported first, so the row marked is the last TOKEN row, not the first.
  rows[2] = { name: 'TOKEN', value: 'e\u0000f' }
  assert.equal(mcpProblemField(commandForm(rows), []), 'env-value-2')
})
