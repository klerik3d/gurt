// Agent events in the renderer (docs/requirements-agent-events.md §8.4, §10):
// the card under a turn's prompt, the topic picker's trigger, and who a
// topic's delete refusal names. Static renders, as settings-a11y does.
//
//   node --test scripts/agent-events-ui.test.mjs
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { bundle } from './lib/bundle.mjs'

const root = path.resolve(import.meta.dirname, '..')
const C = (file) => JSON.stringify(path.join(root, 'src/renderer/src/components', file))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gurt-events-ui-'))
const outfile = path.join(dir, 'ui.mjs')
await bundle({
  stdin: {
    contents: `
      export { TurnEventsCard } from ${C('TurnEvents.tsx')}
      export { TopicPicker } from ${C('TopicPicker.tsx')}
      export { topicReferencers } from ${C('settings/EventsSection.tsx')}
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
Object.defineProperty(globalThis, 'document', { configurable: true, value: { activeElement: null } })
Object.defineProperty(globalThis, 'window', { configurable: true, value: { gurt: {} } })
const { TurnEventsCard, TopicPicker, topicReferencers, createElement, renderToStaticMarkup } = await import(
  pathToFileURL(outfile).href
)
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const at = Date.parse('2026-12-22T14:10:00Z')
const ev = (id, text) => ({ id: String(id), topic: 'pr.merged', at: '2026-12-22T14:09:00Z', from: { kind: 'gurt' }, text })

test('a turn card is compact: three lines, the rest counted, JSON behind a toggle', () => {
  const html = renderToStaticMarkup(
    createElement(TurnEventsCard, {
      at,
      events: { upTo: '9', total: 9, events: [1, 2, 3, 4, 5].map((i) => ev(i, `PR #${i} merged`)) }
    })
  )
  assert.match(html, /role="group" aria-label="9 events rode this turn"/)
  assert.equal((html.match(/<li /g) ?? []).length, 3)
  assert.match(html, /and 2 more/)
  assert.match(html, /4 not listed in the block \(up to #9\)/)
  assert.match(html, /aria-expanded="false"[^>]*>Show JSON</)
  assert.doesNotMatch(html, /<pre/)
})

test('one event says so in the singular, with nothing more to count', () => {
  const html = renderToStaticMarkup(
    createElement(TurnEventsCard, { at, events: { upTo: '1', total: 1, events: [ev(1, 'storefront · PR #123 merged')] } })
  )
  assert.match(html, /1 event rode this turn/)
  assert.doesNotMatch(html, /more|not listed/)
})

test('the topic picker names what is picked, and is a menu button', () => {
  const props = { label: 'Wake on', topics: { builtIn: [], topics: [] }, onChange() {} }
  const some = renderToStaticMarkup(createElement(TopicPicker, { ...props, selected: ['slack-mention', 'pr.merged'] }))
  assert.match(some, /aria-haspopup="menu"/)
  assert.match(some, /aria-expanded="false"/)
  assert.match(some, /aria-label="Wake on: slack-mention, pr.merged"/)
  const none = renderToStaticMarkup(createElement(TopicPicker, { ...props, selected: [] }))
  assert.match(none, /aria-label="Wake on: no topics"/)
})

test("a topic's referencers are its subscribers and producers, worded as the store's refusal", () => {
  const tree = {
    workspaces: [
      {
        name: 'w',
        proactive: [
          { name: 'slack-in', config: { emits: ['slack-mention'] } },
          { name: 'other', config: {} }
        ],
        watchers: [
          { name: 'day', config: { subscriptions: ['slack-mention', 'pr.merged'] } },
          { name: 'idle', config: {} }
        ]
      }
    ]
  }
  assert.deepEqual(topicReferencers(tree, 'w', 'slack-mention'), [
    'proactive agent "slack-in" (emits)',
    'orchestrator "day" (subscriptions)'
  ])
  assert.deepEqual(topicReferencers(tree, 'w', 'ci.release'), [])
  assert.deepEqual(topicReferencers(tree, 'x', 'slack-mention'), [])
})
