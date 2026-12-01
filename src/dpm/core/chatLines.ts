// DPM's lines in a session's chat (docs/requirements-delivery.md §12, the
// pattern of RPM's chat lines): one builder per kind. Each takes the fold the
// line describes (with the entry applied) and the journal entry it comes from;
// `text` is the full text the agent received, when there is one. Which session
// shows the line (the one a source or a fix came from) is the engine's choice.
import { callText } from './view'
import type { CallReason, DeliveryState, DpmChatLine, Entry } from './model'

type EntryOf<K extends Entry['kind']> = Extract<Entry, { kind: K }>
type Line = DpmChatLine

const head = (state: DeliveryState, seq: number): Pick<Line, 'ws' | 'task' | 'repo' | 'n' | 'seq'> => ({
  ws: state.ws, task: state.task, repo: state.repo, n: state.n, seq
})

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** `committed` — «committed 2 changes · PR #12» (the PR, once there is one). */
function committed(state: DeliveryState, e: EntryOf<'committed'>): Line {
  return { ...head(state, e.seq), kind: 'committed', label: `committed ${plural(e.commits.length, 'change')}${state.pr ? ` · PR #${state.pr.number}` : ''}` }
}

/** `pr` — «PR #12 opened» (as a draft when the snapshot says so). */
function prOpened(state: DeliveryState, e: EntryOf<'pr'>): Line {
  return { ...head(state, e.seq), kind: 'pr-opened', label: `PR #${e.number} opened${state.config?.draft ? ' as a draft' : ''}` }
}

/** `fix` — «CI red → fix sent», «conflict → fix sent»; to a draft: «… → fix drafted». `text` = the message. */
function fixSent(state: DeliveryState, e: EntryOf<'fix'>, text: string): Line {
  const what = e.why === 'ci' ? 'CI red' : 'conflict'
  return { ...head(state, e.seq), kind: 'fix-sent', label: `${what} → fix ${e.drafted ? 'drafted in a new session' : 'sent'}`, text }
}

/** `end` — «merged #12» (local: «merged»), «PR #12 closed». Ends you chose yourself get no line. */
function ended(state: DeliveryState, e: EntryOf<'end'>): Line | undefined {
  if (e.why === 'merged') return { ...head(state, e.seq), kind: 'merged', label: state.pr ? `merged #${state.pr.number}` : 'merged' }
  if (e.why === 'closed') return { ...head(state, e.seq), kind: 'closed', label: `PR #${state.pr?.number ?? '?'} closed without a merge` }
  return undefined
}

const CALL_LABEL: Record<CallReason, string> = {
  uncovered: 'changes no session made',
  'no-commit-text': 'no commit text',
  'wrong-branch': 'clone not on its branch',
  'fix-limit': 'fixes ran out',
  'fix-no-change': 'fix ended without changes',
  external: 'branch changed outside gurt',
  'ci-timeout': 'checks pending over 2 h',
  'changes-requested': 'changes requested on the PR',
  'no-merge-rights': 'no rights to merge',
  'session-gone': 'session gone',
  'git-failed': 'git failed',
  'forge-failed': 'forge failed'
}

/** `call` — «delivery needs you · no commit text»; `text` = the reason in full. */
function called(state: DeliveryState, e: EntryOf<'call'>): Line {
  const text = `${callText(e.why, state)}${e.detail ? ` — ${e.detail}` : ''}`
  return { ...head(state, e.seq), kind: 'called', label: `delivery needs you · ${CALL_LABEL[e.why]}`, text }
}

export const dpmChatLines = { committed, prOpened, fixSent, ended, called }

/** One plain line for the chat log (`ChatSystem.text`): the repo, then the label. */
export function dpmChatLineSummary(l: DpmChatLine): string {
  return `${l.repo} · ${l.label}`
}
