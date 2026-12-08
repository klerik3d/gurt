// `SessionsPort` (docs/requirements-delivery.md §11) over the session manager:
// DPM's view of sessions. The manager does the work (src/main/sessions/dpm.ts,
// drafts.ts, rpm.ts); this adapter only maps names and subscribes to the bus.
import type { RepoProposalTexts, SessionFacts, SessionsPort } from '../../dpm/main'
import type { Bus } from '../bus'
import type { SessionManager } from '../sessions'

export interface DpmSessionsPortDeps {
  /** The bus the manager emits on (`session.settled`, `session.deleted`, `session.copied`). */
  bus: Bus
}

export function createDpmSessionsPort(sessions: SessionManager, deps: DpmSessionsPortDeps): SessionsPort {
  return {
    info(id): SessionFacts | undefined {
      const f = sessions.rpmFacts(id)
      return f && { id: f.id, ws: f.ws, task: f.task, title: f.title, role: f.role, writeRepos: [...f.writeRepos], state: f.state }
    },
    list: () => sessions.allSessions().map((s) => s.id),
    writers: (ws, task, repo) => sessions.writers(ws, task, repo),
    onSettled: (fn) => deps.bus.on('session.settled', (e) => fn(e.turn)),
    lastSettled: (id) => sessions.lastSettled(id),
    lastChanged: (id) => sessions.lastChanged(id),
    onDeleted: (fn) => deps.bus.on('session.deleted', ({ sessionId }) => fn(sessionId)),
    onCopied: (fn) => deps.bus.on('session.copied', ({ from, to }) => fn(from, to)),
    proposal(id, repo): RepoProposalTexts | undefined {
      const p = sessions.proposalFor(id, repo)
      if (!p || (!p.commit && !p.pr)) return undefined
      return {
        ...(p.commit && { commit: { subject: p.commit.subject, ...(p.commit.body !== undefined && { body: p.commit.body }) } }),
        ...(p.pr && { pr: { title: p.pr.title, ...(p.pr.body !== undefined && { body: p.pr.body }) } })
      }
    },
    checkpointBefore: (id, turnId) => sessions.checkpointBefore(id, turnId),
    firstCheckpointAfter: (id, afterTurnId) => sessions.firstCheckpointAfter(id, afterTurnId),
    userPrompts: (id) => sessions.userPrompts(id),
    quiet: (ws, task, repo) => sessions.quiet(ws, task, repo),
    onQuiet: (fn) => sessions.onQuiet(fn),
    hold: (ws, task, repo) => sessions.holdClone(ws, task, repo),
    release: (ws, task, repo) => sessions.releaseClone(ws, task, repo),
    send: (id, m) => sessions.dpmSend(id, m),
    sent: (id, key) => sessions.dpmSent(id, key),
    draftExecutor: (from, d) => sessions.draftExecutor(from, d),
    chatLine: (id, line) => void sessions.dpmChatLine(id, line)
  }
}
