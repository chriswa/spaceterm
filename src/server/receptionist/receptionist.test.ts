import { afterEach, describe, expect, it } from 'vitest'
import { asNodeId, asPtySessionId, ROOT_NODE_ID, type NodeId } from '../../shared/ids'
import type { ClaudeState, NodeData } from '../../shared/state'
import type { TranscriptMessage } from '../agent-transcript'
import type { SpeechBackend, SpeechContent, SpeechStatus } from '../voice-operator'
import type { SideQuestionResult } from '../side-questions'
import type { NamedVoice } from './name-voice-table'
import { RECEPTIONIST_VOICE } from './name-voice-table'
import { ASK_AGENT_REMINDER, BACK_REQUEST, ENDED_UNKNOWN, FINAL_UPDATE_QUESTION, HANDOVER_PROMPT, HEARD_AGAIN, LISTENING_AGAIN, RECEPTIONIST_SYSTEM_PROMPT } from './prompt'
import type { EndedAnswer } from '../ended-side-question'
import {
  MAX_TURN_RETRIES, PROMPT_HASH, RETRYING_AFTER_ERROR, TURN_RETRY_MS, Receptionist, SessionBusy, sideQuestionPrompt, STOP_HOLD_MS, TENTATIVE_STOP_HOLD_MS, WARM_UP_MESSAGE, WARM_UP_TIMEOUT_MS, type AgentRanking, type PhoneInstallResult, type ReceptionistDeps, type RecordedMessage, type SavedSession, type SessionTurn,
} from './receptionist'
import type { RosterAgent } from './roster'
import { Handles, NODE_PREFIX } from './handles'
import { Backlog } from './backlog'
import { INTERRUPTION_QUIET_MS, MID_TOPIC_PAUSE_MS, PAUSE_MS } from './backlog-pause'
import { Watches } from './watches'
import { DeferredReads } from './deferred-reads'
import { BackBurner, FORGOTTEN_MS } from './back-burner'
import { CronJobs } from './cron-jobs'
import { EndedAgents } from './ended-agents'
import { PendingNews } from './pending-news'
import { CarryOver, CRASHED_MID_REPLY, RESTARTED_MID_REPLY } from './carry-over'
import type { Compaction } from './compaction'
import { isBlocked, type BlockingPrompt } from './blocked'
import type { NameRegistryStore } from './name-registry'
import type { ControlImage, ControlTrace, ControlTranscriptEntry } from '../../shared/protocol'
import { spokenPart } from './transcript'
import { STATUS_HEADING, type StatusSample } from './spaceterm-status'

const KEVIN_ID = asNodeId('11111111-0000-4000-8000-000000000000')
const SALLY_ID = asNodeId('22222222-0000-4000-8000-000000000000')
const DIR_ID = asNodeId('33333333-0000-4000-8000-000000000000')
const HANDLES = new Handles([KEVIN_ID, SALLY_ID])
const KEVIN = HANDLES.of(KEVIN_ID)!
const SALLY = HANDLES.of(SALLY_ID)!
const TITLE_ID = asNodeId('title-1')
const NOTE_ID = asNodeId('note-1')
const SHELL_ID = asNodeId('shell-1')
const placed = (id: NodeId, parentId: NodeId) => ({ id, parentId, x: 0, y: 0, zIndex: 1, archivedChildren: [] })
const agentSurface = (id: NodeId, parentId: NodeId, name: string) => ({
  ...placed(id, parentId), type: 'terminal', name, alive: true, sessionId: asPtySessionId(id), cols: 80, rows: 24, claudeState: 'stopped',
  claudeStatusUnread: false, claudeStatusAsleep: false, sortOrder: 0, terminalSessions: [], claudeSessionHistory: [], shellTitleHistory: [],
}) as unknown as NodeData
/** The fake canvas: the spaceterm directory, a Fleet title under it, and the agents, a note and a shell. */
const CANVAS: NodeData[] = [
  { ...placed(DIR_ID, ROOT_NODE_ID), type: 'directory', cwd: '/Users/me/spaceterm' },
  { ...placed(TITLE_ID, DIR_ID), type: 'title', text: 'Fleet' },
  agentSurface(KEVIN_ID, TITLE_ID, 'water sim'),
  agentSurface(SALLY_ID, DIR_ID, 'login page'),
  { ...placed(NOTE_ID, DIR_ID), type: 'markdown', width: 400, height: 300, content: 'Design notes\nand much more' },
  agentSurface(SHELL_ID, ROOT_NODE_ID, 'zsh'),
]
const NODE_HANDLES = new Handles(CANVAS.map(node => node.id), NODE_PREFIX)
const DIR = NODE_HANDLES.of(DIR_ID)!
const TITLE = NODE_HANDLES.of(TITLE_ID)!
const NOTE = NODE_HANDLES.of(NOTE_ID)!
const SHELL = NODE_HANDLES.of(SHELL_ID)!

const TRANSCRIPTS: Record<string, TranscriptMessage[]> = {
  '/t/kevin.jsonl': [
    { role: 'user', text: 'Make the water simulation conserve volume.' },
    { role: 'assistant', text: 'Volume is conserved now; I measured 42 litres in the big tank.' },
  ],
  '/t/sally.jsonl': [
    { role: 'user', text: 'Fix the login page.' },
    { role: 'assistant', text: 'Working on the login form validation.' },
  ],
}

/** Hours-old messages that only a whole-transcript read reaches. */
const EARLY: Record<string, TranscriptMessage[]> = {
  '/t/kevin.jsonl': [{ role: 'assistant', text: 'Early on: the boundary handling uses ghost cells.' }],
}

/**
 * Failures inside a scripted reply. The receptionist catches whatever its
 * model call throws — that is a failed turn to it, not a test failure — so an
 * `expect` inside a script would fail silently without this.
 */
const scriptFailures: unknown[] = []
afterEach(() => { expect(scriptFailures.splice(0)).toEqual([]) })

type Script = string | ((turn: SessionTurn) => string | Promise<string>)

/** The agents' states, and when each was reached: what a server restart leaves as it was. */
interface AgentWorld {
  states: Map<NodeId, ClaudeState>
  since: Map<NodeId, number>
  /** Agents off the live roster: ended, or archived. Outlives a server, as the archive does. */
  gone: Set<NodeId>
}
function agentWorld(): AgentWorld {
  return { states: new Map([[KEVIN_ID, 'stopped'], [SALLY_ID, 'working']]), since: new Map(), gone: new Set() }
}
let clock = Date.now()
/** An agent's state changes. Alone, no server sees it: as while the server is down. */
function changeState(world: AgentWorld, nodeId: NodeId, state: ClaudeState): void {
  world.states.set(nodeId, state)
  world.since.set(nodeId, ++clock)
}
/** A file kept in memory, for what the receptionist keeps on disk across restarts. */
function memoryStore(): NameRegistryStore {
  let json: string | undefined
  return { load: () => json, save: (next) => { json = next } }
}

/** Everything a receptionist touches, faked, with the calls it made recorded. */
function harness(opts: {
  replies: Script[]
  /** Status the speech job ends in. Defaults to completing. */
  speechEnds?: Partial<SpeechStatus>
  /** Why restart_server cannot restart the server; by default it can. */
  restartRefused?: string
  /** How install_phone_app's install goes; by default it never finishes. */
  phoneInstall?: () => Promise<PhoneInstallResult>
  /** What ai-spend prints, or the error it fails with. */
  agentUsage?: string | Error
  /** What the Mac's clock reads, or the error reading it fails with. */
  currentTime?: string | Error
  /** What Earwig answers every command line with. */
  earwig?: string
  /** What device_volume answers with, given what it was asked to set. */
  deviceVolume?: (set: number | undefined) => string
  /** Where Control speaks to begin with, in place of the recording fake. */
  speech?: SpeechBackend
  /** What the user is looking at; by default nothing has said. */
  userView?: () => ReturnType<ReceptionistDeps['userView']>
  /** How the agents answer side questions; by default every one answers. */
  askAgent?: (nodeId: NodeId, prompt: string) => Promise<SideQuestionResult>
  /** How ended agents answer from their cache; by default every one answers. */
  askEnded?: ReceptionistDeps['askEnded']
  /** The session saved by an earlier server. */
  saved?: SavedSession
  findAgents?: (query: string) => Promise<AgentRanking>
  /** Sessions the fake daemon no longer has. */
  lostSessions?: string[]
  /** When each answer says the daemon will compact the session (epoch ms); by default it never does. */
  compactsAt?: number
  /** The compaction the daemon reports to each message continuing a session, and the model's window; by default none. */
  compaction?: { report: Compaction; contextWindow: number }
  /** The session's context after each answer, in tokens; by default unknown. */
  contextTokens?: number | ((turn: SessionTurn) => number)
  /** How a compaction asked for goes; by default it compacts to 3,000 tokens at once. */
  compact?: (sessionId: string) => Promise<Compaction>
  /** Messages the model fails to answer, as when its safeguards flag one. */
  failWhen?: (turn: SessionTurn) => boolean
  /** How many messages find the session busy with a turn some earlier server left behind. */
  busyFor?: number
  /** Whether an abort stops the turn; when not, it lands after the turn finished, which comes back whole. Default true. */
  abortsLand?: boolean
  /** Jev's verdict on cutting a reply short; by default never. */
  judgeInterruption?: ReceptionistDeps['judgeInterruption']
  /** Jev's probabilities for the backlog's items; by default it cannot say. */
  judgeBacklog?: ReceptionistDeps['judgeBacklog']
  judgePause?: ReceptionistDeps['judgePause']
  /** What Control set aside before this server started. */
  backlog?: string[]
  /** The record's last entries as an earlier server left them, for the consumption ledger. */
  tail?: ControlTranscriptEntry[]
  /** How an unarchived agent comes back; by default up and ready. */
  unarchived?: 'ready' | 'not-ready' | 'failed'
  /** When Kevin's prompt cache goes cold (epoch ms); by default nothing is known of it. */
  kevinCacheWarmUntil?: number
  /** This machine's limit for waking a cold agent without asking; 0 by default, so every cold agent's line says to check. */
  wakeLimit?: number
  /** How waiting goes; by default every wait is over at once. */
  sleep?: (ms: number) => Promise<void>
  /** The agents as an earlier server left them; by default Kevin stopped and Sally at work. */
  world?: AgentWorld
  /** Where watches are kept, from an earlier server; by default nothing is watched. */
  watchStore?: NameRegistryStore
  /** Where the back burner is kept, from an earlier server; by default nothing is on it. */
  burnerStore?: NameRegistryStore
  /** How a phone notification goes; by default through Apple. */
  notifyPhone?: { reached: boolean; outcome: string }
  /** Where cron jobs are kept, from an earlier server; by default none are scheduled. */
  cronStore?: NameRegistryStore
  /** Where the ended agents are kept, from an earlier server; by default none have ended. */
  endedStore?: NameRegistryStore
  /** Where news not yet told is kept, from an earlier server; by default there is none. */
  newsStore?: NameRegistryStore
  /** Where what Control has yet to be told is kept, from an earlier server; by default nothing. */
  carryStore?: NameRegistryStore
  /** When it is time to look where the voice is again; by default never. */
  voiceTick?: () => Promise<void>
  /** What Spaceterm is waiting on the user for, read as each message leaves; by default nothing, on the Mac. */
  status?: () => StatusSample
  /** Agents with news the user has not looked at; by default none. */
  unread?: NodeId[]
  /** Where reads waiting on the user are kept, from an earlier server; by default none wait. */
  readsStore?: NameRegistryStore
  /** The record as an earlier server left it, carried on; by default empty. */
  record?: RecordedMessage[]
  /** Jev's probability that a still-busy agent's message is news; by default it cannot say. */
  judgeTurnEnd?: ReceptionistDeps['judgeTurnEnd']
  /** Transcripts in place of the usual ones, by path. */
  transcripts?: Record<string, TranscriptMessage[]>
  /** What each agent's last PermissionRequest asked, shown while it is blocked; by default nothing is known. Changed in place as a test goes on. */
  prompts?: Map<NodeId, BlockingPrompt>
}) {
  const world = opts.world ?? agentWorld()
  const states = world.states
  const gone = world.gone
  const unread = new Set(opts.unread ?? [])
  const agents = (): RosterAgent[] => [
    {
      nodeId: KEVIN_ID, title: 'water sim', cwd: '/src/fluids', state: states.get(KEVIN_ID)!, stateSince: world.since.get(KEVIN_ID), transcriptPath: '/t/kevin.jsonl', claudeSessionId: 'kevin-session',
      ...(opts.kevinCacheWarmUntil !== undefined ? { cacheWarmUntil: opts.kevinCacheWarmUntil, cacheWarmTokens: 38_000 } : {}),
    },
    { nodeId: SALLY_ID, title: 'login page', cwd: '/src/web', state: states.get(SALLY_ID)!, stateSince: world.since.get(SALLY_ID), transcriptPath: '/t/sally.jsonl', claudeSessionId: 'sally-session' },
  ].filter(agent => !gone.has(agent.nodeId))
    .map(agent => unread.has(agent.nodeId) ? { ...agent, unread: true } : agent)
    .map(agent => isBlocked(agent.state) && opts.prompts?.has(agent.nodeId) ? { ...agent, prompt: opts.prompts.get(agent.nodeId)! } : agent)
  /** Every message sent, in order, with the session it went to. */
  const turns: SessionTurn[] = []
  const replies = [...opts.replies]
  let sessions = 0
  /** The message the session is answering, if any. */
  let busy: SessionTurn | undefined
  /** Messages the daemon was told to abort, and whether each had reached the session. */
  const aborted: Array<{ prompt: string; promptInSession: boolean }> = []
  let busyFor = opts.busyFor ?? 0
  let overlapped = false
  const assigned = new Map<NodeId, NamedVoice>()
  const pool: NamedVoice[] = [
    { name: 'Kevin', voice: 'am_michael', gender: 'masculine' },
    { name: 'Sally', voice: 'bf_emma', gender: 'feminine' },
  ]
  const spoken: Array<{ content: SpeechContent; voice?: string }> = []
  const focused: NodeId[] = []
  const sideQuestions: Array<{ nodeId: NodeId; prompt: string }> = []
  /** Side questions to ended agents, by the session each resumed. */
  const endedQuestions: Array<{ claudeSessionId?: string; prompt: string }> = []
  const wire: string[] = []
  const notices: string[] = []
  let session: SavedSession | undefined = opts.saved
  const record: RecordedMessage[] = opts.record ?? []
  const heardMarks: Array<{ replyAt: number; parts: number[]; unread?: true }> = []
  const consumedMarks: Array<{ of: number; part: number; from: number; to: number; how: string }> = []
  const notDone: string[] = []
  const traces: ControlTrace[] = []
  /** Each compaction asked for, by session, and how many messages had been sent when it was. */
  const compactions: Array<{ sessionId: string; afterTurns: number }> = []
  const shownImages: Array<{ from: string; images: ControlImage[]; summary?: string }> = []
  /** How far the voice had got, each time it moved on, and undefined each time nothing was spoken. */
  const speaking: Array<{ of: number; parts: number[] } | undefined> = []
  /** What `onError` showed the user. */
  const errors: string[] = []
  /** How often Control told whoever points it at its listener that Voice Operator's speaker is stopped. */
  let speakerStops = 0
  let backlogJson: string | undefined
  const backlog = new Backlog({ store: { load: () => backlogJson, save: (json) => { backlogJson = json } } })
  // Set aside a minute apart, the last a minute ago.
  opts.backlog?.forEach((item, i, all) => backlog.add(item, Date.now() - (all.length - i) * 60_000))
  let job = 0
  const speech: SpeechBackend = {
    speak: async (content, voice) => {
      spoken.push({ content, voice })
      return { status: 202, body: { id: `job-${++job}`, state: 'in_progress', playback_state: 'queued', version: 1 } }
    },
    status: async (id) => ({ status: 200, body: { id, state: 'completed', version: 2, ...opts.speechEnds } }),
    drop: async (id) => ({ status: 410, body: { id, state: 'cancelled_by_client' } }),
  }
  const receptionist = new Receptionist({
    // As the daemon: one turn at a time per session. A caller that gives up
    // on the time limit is rejected at once, while the daemon finishes the
    // turn; an abort stops the turn, and answers at once that it did.
    askModel: (turn, signal, abort) => {
      if (busy || busyFor > 0) {
        if (busy) overlapped = true
        busyFor--
        return Promise.reject(new SessionBusy('session already has a turn in progress'))
      }
      if (opts.failWhen?.(turn)) return Promise.reject(new Error('API Error: safeguards flagged this message'))
      if (abort?.aborted) {
        aborted.push({ prompt: turn.prompt, promptInSession: false })
        return Promise.resolve({ text: '', sessionId: turn.sessionId ?? '', aborted: { promptInSession: false } })
      }
      turns.push(turn)
      busy = turn
      const answering = (async () => {
        if (turn.sessionId && opts.lostSessions?.includes(turn.sessionId)) throw new Error('session not found')
        const next = replies.shift()
        if (next === undefined) throw new Error('no scripted reply left')
        let text: string
        if (typeof next !== 'function') {
          text = next
        } else {
          try {
            text = await next(turn)
          } catch (err) {
            scriptFailures.push(err)
            throw err
          }
        }
        return {
          text, sessionId: turn.sessionId ?? `session-${++sessions}`,
          ...(opts.compactsAt !== undefined ? { compactsAt: opts.compactsAt } : {}),
          ...(opts.contextTokens !== undefined ? { contextTokens: typeof opts.contextTokens === 'number' ? opts.contextTokens : opts.contextTokens(turn) } : {}),
          ...(opts.compaction && turn.sessionId ? { compaction: opts.compaction.report, contextWindow: opts.compaction.contextWindow } : {}),
        }
      })().finally(() => { if (busy === turn) busy = undefined })
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        if (opts.abortsLand !== false) abort?.addEventListener('abort', () => {
          if (busy === turn) busy = undefined
          aborted.push({ prompt: turn.prompt, promptInSession: true })
          resolve({ text: '', sessionId: turn.sessionId ?? `session-${++sessions}`, aborted: { promptInSession: true } })
        }, { once: true })
        answering.then(resolve, reject)
      })
    },
    findAgents: opts.findAgents ?? (async () => ({
      hits: [{ nodeId: SALLY_ID, probability: 0.82 }, { nodeId: KEVIN_ID, probability: 0.1 }], noneProbability: 0.08,
    })),
    agents,
    wakeLimit: () => opts.wakeLimit ?? 0,
    readTranscript: (path) => (opts.transcripts?.[path] ?? TRANSCRIPTS[path] ?? []).slice(-2),
    readWholeTranscript: (path) => [...(EARLY[path] ?? []), ...(TRANSCRIPTS[path] ?? [])],
    session: { load: () => session, save: (next) => { session = next } },
    record: {
      append: (messages) => messages.map(message => record.push(message) - 1),
      amendHeard: (replyAt, parts, unread) => { heardMarks.push({ replyAt, parts, ...(unread ? { unread: true as const } : {}) }) },
      consumed: (of, part, from, to, how) => { consumedMarks.push({ of, part, from, to, how }) },
      tail: () => opts.tail ?? [],
      spokenPart: (of, part) => record[of] ? spokenPart(JSON.stringify(record[of]), part) : undefined,
      notDone: (actions) => { notDone.push(...actions) },
      trace: (trace) => { traces.push(trace) },
      images: (from, images, summary) => { shownImages.push({ from, images, ...(summary ? { summary } : {}) }) },
      search: (query) => record.filter(message => message.content.includes(query)).map(message => message.content).join('\n') || 'nothing',
      recent: (count) => record.slice(-count),
    },
    names: {
      get: (nodeId) => assigned.get(nodeId),
      assign: (nodeId) => {
        const next = pool[assigned.size]
        if (next) assigned.set(nodeId, next)
        return next
      },
      touch: () => {},
      byName: (name) => [...assigned].find(([, named]) => named.name.toLowerCase() === name.toLowerCase())?.[0],
      // The registry's rules are name-registry.test.ts's; this keeps only their shape.
      nameProblem: (nodeId, name) => {
        if (!/^[A-Za-z]+$/.test(name)) return { kind: 'not-a-name' }
        const holder = [...assigned].find(([id, named]) => id !== nodeId && named.name.toLowerCase() === name.toLowerCase())
        return holder ? { kind: 'taken', by: holder[0], name: holder[1].name } : undefined
      },
      setName: (nodeId, name, gender) => {
        const holder = [...assigned].find(([id, named]) => id !== nodeId && named.name.toLowerCase() === name.toLowerCase())
        if (holder) return { ok: false, problem: { kind: 'taken', by: holder[0], name: holder[1].name } }
        const previous = assigned.get(nodeId)
        const voice = previous?.gender === gender ? previous.voice : gender === 'feminine' ? 'af_bella' : 'am_adam'
        assigned.set(nodeId, { name, voice, gender })
        return { ok: true, named: assigned.get(nodeId)!, voiceChanged: previous !== undefined && previous.voice !== voice }
      },
    },
    askAgent: async (nodeId, prompt) => {
      sideQuestions.push({ nodeId, prompt })
      if (opts.askAgent) return opts.askAgent(nodeId, prompt)
      return { ok: true, text: 'It was 42 litres exactly.', usage: { cache_read_input_tokens: 38_291, input_tokens: 40 } }
    },
    askEnded: async (agent, prompt) => {
      endedQuestions.push({ claudeSessionId: agent.claudeSessionId, prompt })
      if (opts.askEnded) return opts.askEnded(agent, prompt)
      return { result: { ok: true, text: 'It was 42 litres exactly.', usage: { cache_read_input_tokens: 38_291, cache_creation_input_tokens: 1_500, input_tokens: 2 } } }
    },
    focus: (nodeId) => focused.push(nodeId),
    nodes: () => CANVAS,
    rootCwd: () => '/Users/me',
    judgeInterruption: opts.judgeInterruption ?? (async () => 0),
    judgeTurnEnd: opts.judgeTurnEnd ?? (async () => { throw new Error('no judge') }),
    backlog,
    watches: new Watches({ store: opts.watchStore ?? memoryStore() }),
    deferredReads: new DeferredReads({ store: opts.readsStore ?? memoryStore() }),
    backBurner: new BackBurner({ store: opts.burnerStore ?? memoryStore() }),
    cronJobs: new CronJobs({ store: opts.cronStore ?? memoryStore() }),
    // Vancouver's, as the Mac says it: UTC-7.
    utcOffsetMinutes: async () => -420,
    notifyPhone: async (body) => {
      wire.push(`notify ${body}`)
      return opts.notifyPhone ?? { reached: true, outcome: 'sent through Apple’s push service' }
    },
    ended: new EndedAgents({ store: opts.endedStore ?? memoryStore() }),
    news: new PendingNews({ store: opts.newsStore ?? memoryStore() }),
    carryOver: new CarryOver({ store: opts.carryStore ?? memoryStore() }),
    judgeBacklog: opts.judgeBacklog ?? (async () => { throw new Error('no judge') }),
    judgePause: opts.judgePause ?? (async () => { throw new Error('no judge') }),
    archive: (nodeId) => { wire.push(`archive ${nodeId}`); gone.add(nodeId); return nodeId === KEVIN_ID ? 3 : 1 },
    unarchive: async (nodeId) => {
      wire.push(`unarchive ${nodeId}`)
      if (!gone.has(nodeId)) return 'not-archived'
      gone.delete(nodeId)
      return opts.unarchived ?? 'ready'
    },
    notify: (text) => notices.push(text),
    send: (nodeId, text) => wire.push(`send ${nodeId} ${text}`),
    interrupt: (nodeId) => wire.push(`escape ${nodeId}`),
    answerPermission: (nodeId, allow) => wire.push(`${allow ? 'allow' : 'deny'} ${nodeId}`),
    markRead: (nodeId) => { wire.push(`read ${nodeId}`); unread.delete(nodeId) },
    // As the server does: no device holds Control, so nobody hears it.
    letGo: () => { wire.push('let go'); receptionist.setListener(undefined) },
    restartServer: () => { wire.push('restart server'); return opts.restartRefused },
    reloadPages: () => wire.push('reload pages'),
    installPhoneApp: () => { wire.push('install phone app'); return opts.phoneInstall?.() ?? new Promise(() => {}) },
    agentUsage: async () => {
      wire.push('ai-spend')
      if (opts.agentUsage instanceof Error) throw opts.agentUsage
      return opts.agentUsage ?? '{"omittedAccounts":["Claude: Spare"],"providers":[]}'
    },
    macStats: async () => {
      wire.push('mini-stats')
      return 'mac_stats (from mini-stats, 2 seconds ago):\nDisk (Macintosh HD): 372 GB free of 995 GB, 37% remaining, 63% used.'
    },
    currentTime: async () => {
      wire.push('date')
      if (opts.currentTime instanceof Error) throw opts.currentTime
      return opts.currentTime ?? 'Sunday, November 15, 2026, 12:27 PM, in the Mac\'s time zone, America/Vancouver (MST, UTC-07:00)'
    },
    earwig: async (args) => {
      wire.push(`earwig ${args}`)
      return opts.earwig ?? 'Paused'
    },
    deviceVolume: async (set) => {
      wire.push(set === undefined ? 'volume' : `volume ${set}`)
      return opts.deviceVolume?.(set) ?? (set === undefined ? 'device_volume: the Mac\'s system volume is 25%.' : `device_volume set the Mac's system volume to ${set}%.`)
    },
    userView: opts.userView ?? (() => undefined),
    spawn: (parent, title, prompt) => {
      wire.push(`spawn ${parent} ${title}: ${prompt}`)
      return { nodeId: SALLY_ID, cwd: '/Users/me/spaceterm' }
    },
    retitle: (nodeId, title) => wire.push(`retitle ${nodeId} ${title}`),
    log: () => {},
    sleep: opts.sleep ?? (async () => {}),
    voiceTick: opts.voiceTick ?? (() => new Promise(() => {})),
    voiceOperatorDiscovered: () => true,
    compactSession: (sessionId) => {
      compactions.push({ sessionId, afterTurns: turns.length })
      return opts.compact?.(sessionId) ?? Promise.resolve({
        trigger: 'size', finishedBeforeMs: 0, durationMs: 30_000, tokensBefore: 45_000, tokensAfter: 3_000,
        thresholdTokens: 40_000, costUsd: 0.05, cachedTokens: 9_000, uncachedTokens: 36_000,
      })
    },
    spacetermStatus: opts.status ?? (() => ({ restartPending: false, phoneInstallPending: false, reloadPending: false, device: 'Mac' })),
  }, {
    listener: { id: 'here', speech: opts.speech ?? speech }, onPhase: () => {}, onError: (message) => errors.push(message), onSpeaking: (now) => speaking.push(now),
    onSpeakerStopped: () => { speakerStops++ },
  })
  return {
    receptionist, listener: { id: 'here', speech }, backlog, errors, turns, aborted, spoken, focused, sideQuestions, endedQuestions, assigned, wire, notices, record, heardMarks, consumedMarks, notDone, traces, speaking, shownImages, compactions,
    get session() { return session },
    get overlapped() { return overlapped },
    get speakerStops() { return speakerStops },
    setState(nodeId: NodeId, state: ClaudeState) {
      changeState(world, nodeId, state)
      receptionist.agentStateChanged(nodeId, state)
    },
    /** The agent's session exits and its surface goes into the archive, as a self-terminate does. */
    end(nodeId: NodeId) {
      const agent = agents().find(candidate => candidate.nodeId === nodeId)!
      gone.add(nodeId)
      receptionist.agentEnded(agent, true)
    },
  }
}

async function flush(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** An agent's token with whatever name it was given, then `rest`: the fake names agents in the order they are acted on. */
const namedToken = (handle: string, rest = ''): RegExp => new RegExp(`\\{\\w+:${handle}\\}${rest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
const reply = (say: Array<{ from: string; text: string }>, tools: unknown[] = []): string => JSON.stringify({ say, tools })
const said = (h: { spoken: Array<{ content: SpeechContent }> }): string[] => h.spoken.map(entry => JSON.stringify(entry.content))

describe('Receptionist', () => {
  it('names an agent when it is first mentioned and quotes it in its own voice', async () => {
    const h = harness({
      replies: [reply([
        { from: 'control', text: `{${KEVIN}} is on the water simulation.` },
        { from: KEVIN, text: 'Volume is conserved now.' },
      ])],
    })
    await h.receptionist.hear('what is going on with the water sim?', 'spoken')
    await flush()
    expect(h.spoken[0].content).toEqual([
      { text: 'Kevin is on the water simulation.', voice: RECEPTIONIST_VOICE },
      { text: 'Kevin here. Volume is conserved now.', voice: 'am_michael' },
    ])
    // Sally was never mentioned, so she was never named.
    expect([...h.assigned.keys()]).toEqual([KEVIN_ID])
    // Talking about an agent never moves the user's camera.
    expect(h.focused).toEqual([])
  })

  it('starts one session, then sends only what is new into it, always with the instructions', async () => {
    const h = harness({ replies: [reply([{ from: 'control', text: 'Hi.' }]), reply([{ from: 'control', text: 'Again.' }])] })
    await h.receptionist.hear('hello', 'spoken')
    await flush()
    await h.receptionist.hear('anything else?', 'spoken')
    await flush()
    expect(h.turns[0]).toMatchObject({ systemPrompt: RECEPTIONIST_SYSTEM_PROMPT })
    expect(h.turns[0].sessionId).toBeUndefined()
    // The instructions go every time: a process the daemon resumes on the
    // session runs on whatever prompt the message carries, and on none if it
    // carries none, which leaves Control without its tools.
    expect(h.turns[1]).toMatchObject({ sessionId: 'session-1', systemPrompt: RECEPTIONIST_SYSTEM_PROMPT })
    // No roster, no history: the session has those.
    expect(h.turns[1].prompt).toMatch(/^THE USER SAYS: anything else\?/)
    expect(h.turns[1].prompt).not.toContain('hello')
    expect(h.session).toEqual({ sessionId: 'session-1', promptHash: PROMPT_HASH })
  })

  it('carries on the saved session after a restart', async () => {
    const same = harness({ saved: { sessionId: 'kept', promptHash: PROMPT_HASH }, replies: [reply([{ from: 'control', text: 'Yes.' }])] })
    await same.receptionist.hear('still there?', 'spoken')
    await flush()
    expect(same.turns).toHaveLength(1)
    expect(same.turns[0]).toMatchObject({ sessionId: 'kept', systemPrompt: RECEPTIONIST_SYSTEM_PROMPT })
  })

  it('moves to a new session on new instructions, after the old one hands over what it knows', async () => {
    const h = harness({
      saved: { sessionId: 'old', promptHash: 'other' },
      replies: ['The user is waiting on Kevin\'s water sim and wants to hear when it is done.', reply([{ from: 'control', text: 'Yes.' }]), reply([{ from: 'control', text: 'Still.' }])],
    })
    await h.receptionist.hear('still there?', 'spoken')
    await flush()
    // The old session runs on the instructions it keeps, so none are sent, and it is let go afterwards.
    expect(h.turns[0]).toEqual({ prompt: HANDOVER_PROMPT, sessionId: 'old', retiring: true })
    // A new session, on the new instructions, told what the old one knew.
    expect(h.turns[1].sessionId).toBeUndefined()
    expect(h.turns[1].systemPrompt).toBe(RECEPTIONIST_SYSTEM_PROMPT)
    expect(h.turns[1].prompt).toMatch(/^HANDOVER, from your previous session:\nThe user is waiting on Kevin's water sim[^]*THE USER SAYS: still there\?/)
    expect(h.session).toEqual({ sessionId: 'session-1', promptHash: PROMPT_HASH })
    // Once.
    await h.receptionist.hear('and now?', 'spoken')
    await flush()
    expect(h.turns[2]).toMatchObject({ sessionId: 'session-1' })
    expect(h.turns[2].prompt).not.toContain('HANDOVER')
  })

  it('still moves to a new session when the old one cannot hand over', async () => {
    const h = harness({
      saved: { sessionId: 'old', promptHash: 'other' },
      lostSessions: ['old'],
      replies: [reply([{ from: 'control', text: 'Yes.' }])],
    })
    await h.receptionist.hear('still there?', 'spoken')
    await flush()
    expect(h.turns.map(turn => turn.sessionId)).toEqual(['old', undefined])
    expect(h.turns[1].prompt).toMatch(/^THE USER SAYS: still there\?/)
    expect(said(h)).toEqual([JSON.stringify([{ text: 'Yes.', voice: RECEPTIONIST_VOICE }])])
  })

  it('starts afresh when the session is gone', async () => {
    const h = harness({
      saved: { sessionId: 'vanished', promptHash: PROMPT_HASH },
      lostSessions: ['vanished'],
      replies: [reply([{ from: 'control', text: 'Here.' }])],
    })
    await h.receptionist.hear('hello?', 'spoken')
    await flush()
    // The failed turn is tried again, in a new session.
    expect(h.turns.map(turn => turn.sessionId)).toEqual(['vanished', undefined])
    expect(h.session?.sessionId).toBe('session-1')
    // Told what was said before it, and why the user's words come again.
    const prompt = h.turns.at(-1)!.prompt
    expect(prompt).toMatch(/^EARLIER CONVERSATION[^]*THE USER SAYS: hello\?[^]*/)
    expect(prompt).toContain(RETRYING_AFTER_ERROR)
    expect(said(h)).toEqual([JSON.stringify([{ text: 'Here.', voice: RECEPTIONIST_VOICE }])])
  })

  it('waits out a session still busy with an abandoned turn, and keeps it', async () => {
    const h = harness({
      saved: { sessionId: 'kept', promptHash: PROMPT_HASH },
      busyFor: 2,
      replies: [reply([{ from: 'control', text: 'Here.' }])],
    })
    await h.receptionist.hear('still there?', 'spoken')
    await flush()
    expect(h.turns.map(turn => turn.sessionId)).toEqual(['kept'])
    expect(h.session?.sessionId).toBe('kept')
    expect(said(h)).toEqual([JSON.stringify([{ text: 'Here.', voice: RECEPTIONIST_VOICE }])])
  })

  it('repeats the last exchanges word for word to a session the daemon has since compacted', async () => {
    const run = async (compactsAt: number) => {
      const h = harness({
        compactsAt,
        replies: [reply([{ from: 'control', text: 'Kevin is on it.' }]), reply([{ from: 'control', text: 'Sent.' }])],
      })
      await h.receptionist.hear('what is Kevin doing?', 'spoken')
      await flush()
      await h.receptionist.hear('tell him to do that now', 'spoken')
      await flush()
      return h.turns[1]
    }
    const after = await run(Date.now() - 1_000)
    // The process that resumes the compacted session takes its instructions,
    // tool list included, from this message: Claude Code does not keep them.
    expect(after.systemPrompt).toBe(RECEPTIONIST_SYSTEM_PROMPT)
    const compacted = after.prompt
    expect(compacted).toMatch(/^EARLIER CONVERSATION[^]*THE USER SAYS: what is Kevin doing\?[^]*YOU: [^\n]*Kevin is on it/)
    expect(compacted).toContain('THE USER SAYS: tell him to do that now')
    // Not yet compacted: the session still has it all, and the cache does too.
    expect((await run(Date.now() + 3_600_000)).prompt).toMatch(/^THE USER SAYS: tell him to do that now/)
  })

  it('shows a compaction of its session in the transcript, once', async () => {
    const h = harness({
      compactsAt: Date.now() - 5 * 60_000,
      replies: [reply([{ from: 'control', text: 'Kevin is on it.' }]), reply([{ from: 'control', text: 'Sent.' }]), reply([{ from: 'control', text: 'Done.' }])],
    })
    await h.receptionist.hear('what is Kevin doing?', 'spoken')
    await flush()
    // A brand-new session forgets too, but nothing was compacted.
    expect(h.traces.filter(trace => trace.what === 'compacted')).toEqual([])
    await h.receptionist.hear('tell him to do that now', 'spoken')
    await flush()
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.traces.filter(trace => trace.what === 'compacted').map(trace => trace.text))
      .toEqual(['Memory compacted 5 min ago: its last few messages were repeated to it word for word'])
  })

  it('shows how a compaction went, as the daemon reported it, in place of when it was due', async () => {
    const report: Compaction = {
      trigger: 'idle', lastActivity: Date.now() - 60 * 60_000, finishedBeforeMs: 5 * 60_000, durationMs: 15_000,
      tokensBefore: 14_831, tokensAfter: 1_830, thresholdTokens: 40_000, costUsd: 0.0358, cachedTokens: 9_306, uncachedTokens: 4_872,
    }
    const h = harness({
      compactsAt: Date.now() - 5 * 60_000,
      compaction: { report, contextWindow: 1_000_000 },
      replies: [reply([{ from: 'control', text: 'Kevin is on it.' }]), reply([{ from: 'control', text: 'Sent.' }])],
    })
    await h.receptionist.hear('what is Kevin doing?', 'spoken')
    await flush()
    await h.receptionist.hear('tell him to do that now', 'spoken')
    await flush()
    const traces = h.traces.filter(trace => trace.what === 'compacted')
    expect(traces.map(trace => trace.text)).toEqual([
      'Memory compacted (idle 55 minutes): 14.8k → 1.8k tokens, 1% (37% threshold) · idle 1 hour before this message',
    ])
    expect(traces[0].detail).toContain('repeated to it word for word')
  })

  describe('compaction for size', () => {
    const texts = (h: { spoken: Array<{ content: SpeechContent }> }): string[] =>
      h.spoken.map(entry => (entry.content as Array<{ text: string }>).map(part => part.text).join(' '))

    it('compacts quietly once the turn is over, and the next message repeats the last exchanges', async () => {
      const h = harness({
        contextTokens: turn => turn.sessionId ? 3_100 : 45_000,
        replies: [reply([{ from: 'control', text: 'Kevin is on it.' }]), reply([{ from: 'control', text: 'Sent.' }])],
      })
      await h.receptionist.hear('what is Kevin doing?', 'spoken')
      await flush()
      expect(h.compactions).toEqual([{ sessionId: 'session-1', afterTurns: 1 }])
      expect(texts(h)).toEqual(['Kevin is on it.'])
      expect(h.traces.filter(trace => trace.what === 'compacted').map(trace => trace.text))
        .toEqual([expect.stringMatching(/^Memory compacted \(over the size threshold\): 45\.0k → 3\.0k tokens/)])
      await h.receptionist.hear('tell him to do that now', 'spoken')
      await flush()
      expect(h.turns[1].prompt).toMatch(/^EARLIER CONVERSATION[^]*THE USER SAYS: what is Kevin doing\?/)
      // Shown once, when it ran, not again by the message that first reaches the compacted session.
      expect(h.traces.filter(trace => trace.what === 'compacted')).toHaveLength(1)
    })

    it('holds every message back until the compaction is done, then just answers it', async () => {
      let finish: (c: Compaction) => void = () => {}
      const h = harness({
        contextTokens: turn => turn.sessionId ? 3_100 : 45_000,
        compact: () => new Promise(resolve => { finish = resolve }),
        replies: [reply([{ from: 'control', text: 'Kevin is on it.' }]), reply([{ from: 'control', text: 'Sent.' }])],
      })
      await h.receptionist.hear('what is Kevin doing?', 'spoken')
      await flush()
      const second = h.receptionist.hear('tell him to do that now', 'spoken')
      await flush()
      expect(h.turns).toHaveLength(1)
      finish({
        trigger: 'size', finishedBeforeMs: 0, durationMs: 30_000, tokensBefore: 45_000, tokensAfter: 3_000,
        thresholdTokens: 40_000, costUsd: 0.05, cachedTokens: 9_000, uncachedTokens: 36_000,
      })
      await second
      await flush()
      expect(h.turns).toHaveLength(2)
      expect(texts(h)).toEqual(['Kevin is on it.', 'Compacting.', 'Sent.'])
      // Small again: nothing more to compact.
      expect(h.compactions).toHaveLength(1)
    })

    it('never compacts between the steps of a turn', async () => {
      const h = harness({
        contextTokens: 45_000,
        replies: [reply([], [{ tool: 'list_agents' }]), reply([{ from: 'control', text: 'Two agents.' }])],
      })
      await h.receptionist.hear('who is there?', 'spoken')
      await flush()
      expect(h.compactions).toEqual([{ sessionId: 'session-1', afterTurns: 2 }])
    })

    it('waits for an agent\'s answer to be told before compacting, so the user hears it all before any wait', async () => {
      let answerSide: ((result: SideQuestionResult) => void) | undefined
      const h = harness({
        contextTokens: 45_000,
        askAgent: () => new Promise((resolve) => { answerSide = resolve }),
        replies: [
          reply([{ from: 'control', text: 'Asked.' }], [{ tool: 'ask_agent', agent: KEVIN, question: 'How big is the tank?' }]),
          reply([{ from: KEVIN, text: 'Forty-two litres.' }, { from: 'control', text: 'Want it bigger?' }]),
        ],
      })
      await h.receptionist.hear('ask Kevin how big the tank is', 'spoken')
      await flush()
      expect(h.compactions).toEqual([])
      answerSide?.({ ok: true, text: '42 litres.', usage: {} })
      await flush()
      expect(h.compactions).toEqual([{ sessionId: 'session-1', afterTurns: 2 }])
      expect(texts(h)).toEqual(['Asked.', 'Kevin here. Forty-two litres. Want it bigger?'])
    })

    it('says it is done when it followed the user\'s words answered with silence', async () => {
      const h = harness({ contextTokens: 45_000, replies: [reply([])] })
      await h.receptionist.hear('thanks', 'spoken')
      await flush()
      expect(h.compactions).toHaveLength(1)
      expect(texts(h)).toEqual(['Compaction complete.'])
    })

    it('says nothing after news Control chose to keep quiet about', async () => {
      const h = harness({
        contextTokens: turn => turn.sessionId ? 45_000 : 30_000,
        replies: [reply([{ from: 'control', text: 'Watching Sally.' }], [{ tool: 'monitor', agent: SALLY }]), reply([])],
      })
      await h.receptionist.hear('tell me when Sally is done', 'spoken')
      await flush()
      h.setState(SALLY_ID, 'stopped')
      await flush()
      expect(h.turns).toHaveLength(2)
      expect(h.compactions).toHaveLength(1)
      expect(texts(h)).toEqual(['Watching Sally.'])
    })

    it('leaves a session under the threshold alone', async () => {
      const h = harness({ contextTokens: 39_000, replies: [reply([{ from: 'control', text: 'Kevin is on it.' }])] })
      await h.receptionist.hear('what is Kevin doing?', 'spoken')
      await flush()
      expect(h.compactions).toEqual([])
      expect(texts(h)).toEqual(['Kevin is on it.'])
    })

    it('says a failed compaction failed, and does not try again straight away', async () => {
      const h = harness({
        contextTokens: 45_000,
        compact: () => Promise.reject(new Error('daemon returned 404 Not Found')),
        replies: [reply([{ from: 'control', text: 'Kevin is on it.' }]), reply([{ from: 'control', text: 'Sent.' }])],
      })
      await h.receptionist.hear('what is Kevin doing?', 'spoken')
      await flush()
      await h.receptionist.hear('tell him to do that now', 'spoken')
      await flush()
      expect(h.compactions).toHaveLength(1)
      expect(texts(h)).toEqual(['Kevin is on it.', 'Compaction failed.', 'Sent.'])
      expect(h.traces.filter(trace => trace.what === 'compacted').map(trace => trace.text))
        .toEqual([expect.stringMatching(/^Memory compaction failed \(over the size threshold\) at 45\.0k tokens/)])
      // Kept whole: the session still has every word.
      expect(h.turns[1].prompt).toMatch(/^THE USER SAYS: tell him to do that now/)
    })
  })

  describe('Spaceterm status', () => {
    it('tells the session what is pending only when it changes, ahead of the user\'s words', async () => {
      let status: StatusSample = { restartPending: false, phoneInstallPending: false, reloadPending: false, device: 'Mac' }
      const h = harness({ status: () => status, replies: ['a', 'b', 'c', 'd'].map(text => reply([{ from: 'control', text }])) })
      await h.receptionist.hear('hello', 'spoken')
      await flush()
      // Nothing pending is what a new session already assumes.
      expect(h.turns[0].prompt).not.toContain(STATUS_HEADING)
      status = { ...status, restartPending: true }
      await h.receptionist.hear('anything new?', 'spoken')
      await flush()
      const told = h.turns[1].prompt
      expect(told).toMatch(new RegExp(`^${STATUS_HEADING}, from the Spaceterm system itself, not from the user[^]*Server restart: pending[^]*THE USER SAYS: anything new\\?`))
      expect(told).toContain('The user is on the Mac.')
      expect(h.session?.toldStatus).toEqual({ restartPending: true, phoneInstallPending: false, reloadPending: false })
      // Unchanged: not said again.
      await h.receptionist.hear('ok', 'spoken')
      await flush()
      expect(h.turns[2].prompt).not.toContain(STATUS_HEADING)
      // Done: said once more, as no longer needed.
      status = { ...status, restartPending: false }
      await h.receptionist.hear('and now?', 'spoken')
      await flush()
      expect(h.turns[3].prompt).toContain('Server restart: not needed any more')
      expect(h.session?.toldStatus).toBeUndefined()
    })

    it('never puts the status in the record, so the transcript shows only what the user said', async () => {
      const h = harness({
        status: () => ({ restartPending: true, phoneInstallPending: true, reloadPending: false, device: 'Phone' }),
        replies: [reply([{ from: 'control', text: 'A restart is waiting.' }])],
      })
      await h.receptionist.hear('hello', 'spoken')
      await flush()
      expect(h.turns[0].prompt).toContain('iPhone app install: pending')
      expect(h.record.map(message => message.content).join('\n')).not.toContain(STATUS_HEADING)
    })

    it('remembers across a server restart what the session was told', async () => {
      const toldStatus = { restartPending: true, phoneInstallPending: false, reloadPending: false }
      const replies = [reply([{ from: 'control', text: 'Yes.' }])]
      // The flag outlived the restart that did not clear it: nothing to tell.
      const still = harness({ saved: { sessionId: 'kept', promptHash: PROMPT_HASH, toldStatus }, status: () => ({ ...toldStatus }), replies: [...replies] })
      await still.receptionist.hear('still there?', 'spoken')
      await flush()
      expect(still.turns[0].prompt).not.toContain(STATUS_HEADING)
      // The restart it asked for: the session is told it is done.
      const restarted = harness({ saved: { sessionId: 'kept', promptHash: PROMPT_HASH, toldStatus }, status: () => ({ restartPending: false, phoneInstallPending: false, reloadPending: false }), replies: [...replies] })
      await restarted.receptionist.hear('still there?', 'spoken')
      await flush()
      expect(restarted.turns[0].prompt).toContain('Server restart: not needed any more; the restart has been done.')
      expect(restarted.session).toEqual({ sessionId: 'kept', promptHash: PROMPT_HASH })
    })

    it('tells a compacted session again what is still pending, since its summary may have dropped it', async () => {
      const toldStatus = { restartPending: true, phoneInstallPending: false, reloadPending: false }
      const h = harness({
        saved: { sessionId: 'kept', promptHash: PROMPT_HASH, toldStatus, compactsAt: Date.now() - 1_000 },
        status: () => ({ ...toldStatus }),
        replies: [reply([{ from: 'control', text: 'Yes.' }])],
      })
      await h.receptionist.hear('still there?', 'spoken')
      await flush()
      expect(h.turns[0].prompt).toContain('Server restart: pending')
      expect(h.turns[0].prompt).toContain('a reminder, not news')
    })

    it('tells it again when the message carrying it failed', async () => {
      const failed: string[] = []
      const h = harness({
        status: () => ({ restartPending: true, phoneInstallPending: false, reloadPending: false }),
        // The first message fails, as one the model's safeguards flag.
        failWhen: (turn) => failed.length === 0 && failed.push(turn.prompt) > 0,
        replies: [reply([{ from: 'control', text: 'Yes.' }])],
      })
      await h.receptionist.hear('hello', 'spoken')
      await flush()
      expect(failed[0]).toContain('Server restart: pending')
      expect(h.turns).toHaveLength(1)
      expect(h.turns[0].prompt).toContain('Server restart: pending')
      expect(h.session?.toldStatus).toEqual({ restartPending: true, phoneInstallPending: false, reloadPending: false })
    })
  })

  it('lists only the agents in list_agents', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'list_agents' }]),
        (turn) => {
          expect(turn.prompt).toContain(`{${KEVIN}} (no name yet): water sim`)
          expect(turn.prompt).toContain('state: working')
          expect(turn.prompt).not.toContain(DIR)
          expect(turn.prompt).not.toContain('/Users/me/spaceterm')
          return reply([{ from: 'control', text: 'Two agents.' }])
        },
      ],
    })
    await h.receptionist.hear("what's everyone up to?", 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(1)
  })

  it('lists the directories and titles, each with what it sits under, by the same handles nearby gives', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'list_nodes', show: 'directories and titles' }, { tool: 'list_nodes', show: 'everything' }]),
        (turn) => {
          expect(turn.prompt).toContain(`list_nodes (directories and titles):\n[${DIR}] directory /Users/me/spaceterm | at the top level`)
          expect(turn.prompt).toContain(`[${TITLE}] title "Fleet" | under: directory /Users/me/spaceterm | agents started here run in /Users/me/spaceterm`)
          // Everything adds the agents, by their tokens, and the note, by its first line alone.
          expect(turn.prompt).toContain(`{${KEVIN}} agent "water sim" | under: directory /Users/me/spaceterm > title "Fleet"`)
          expect(turn.prompt).toContain(`[${NOTE}] note "Design notes"`)
          expect(turn.prompt).not.toContain('and much more')
          return reply([{ from: 'control', text: 'One directory.' }])
        },
      ],
    })
    await h.receptionist.hear('where can you start agents?', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(1)
  })

  it('says in agent_details what the agent sits under', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'agent_details', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain('under: directory /Users/me/spaceterm > title "Fleet"')
          return reply([{ from: 'control', text: 'Under Fleet.' }])
        },
      ],
    })
    await h.receptionist.hear('where is Kevin?', 'spoken')
    await flush()
  })

  it('lists each agent on one line, leaving its last exchange to agent_details', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'list_agents' }]),
        (turn) => {
          expect(turn.prompt).not.toContain('last said')
          expect(turn.prompt).not.toContain('42 litres')
          return reply([], [{ tool: 'agent_details', agent: KEVIN }])
        },
        (turn) => {
          expect(turn.prompt).toContain(`agent_details:\n{${KEVIN}} (no name yet): water sim`)
          expect(turn.prompt).toContain('last asked: Make the water simulation conserve volume.')
          expect(turn.prompt).toContain('last said: Volume is conserved now; I measured 42 litres in the big tank.')
          expect(turn.prompt).not.toContain('login page')
          return reply([{ from: 'control', text: 'Kevin measured 42 litres.' }])
        },
      ],
    })
    await h.receptionist.hear('what did the water agent find?', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(1)
  })

  it('finds an agent with Jev, reporting confidences and the chance of none', async () => {
    const queries: string[] = []
    const h = harness({
      findAgents: async (query) => {
        queries.push(query)
        return { hits: [{ nodeId: SALLY_ID, probability: 0.82 }, { nodeId: KEVIN_ID, probability: 0.1 }], noneProbability: 0.08 }
      },
      replies: [
        reply([], [{ tool: 'find_agent', query: 'the one fixing the login form validation' }]),
        (turn) => {
          expect(turn.prompt).toContain(`82% {${SALLY}}: login page (working)`)
          expect(turn.prompt).toContain('8% none of these')
          return reply([{ from: 'control', text: `{${SALLY}} is on it.` }])
        },
      ],
    })
    await h.receptionist.hear('who is doing the login form?', 'spoken')
    await flush()
    expect(queries).toEqual(['the one fixing the login form validation'])
  })

  it('falls back to list_agents when Jev fails', async () => {
    const h = harness({
      findAgents: async () => { throw new Error('jev is down') },
      replies: [
        reply([], [{ tool: 'find_agent', query: 'login' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/find_agent failed: jev is down\. Use list_agents instead\./)
          return reply([{ from: 'control', text: 'Checking another way.' }])
        },
      ],
    })
    await h.receptionist.hear('who is doing login?', 'spoken')
    await flush()
  })

  it('speaks what it says alongside a read before the answer', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Let me check {${KEVIN}}'s transcript.` }], [{ tool: 'read', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain('42 litres')
          return reply([{ from: KEVIN, text: 'Volume is conserved now.' }])
        },
      ],
    })
    await h.receptionist.hear('what did Kevin finish?', 'spoken')
    await flush()
    expect(h.spoken.map(entry => entry.content)).toEqual([
      [{ text: "Let me check Kevin's transcript.", voice: RECEPTIONIST_VOICE }],
      [{ text: 'Kevin here. Volume is conserved now.', voice: 'am_michael' }],
    ])
  })

  it('writes what it says alongside a lookup into the transcript, after the actions it reports', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Sent to {${KEVIN}}: commit it.` }], [{ tool: 'send', agent: KEVIN, message: 'Please commit.' }, { tool: 'backlog_next' }]),
        reply([{ from: 'control', text: 'Nothing else is waiting.' }]),
      ],
    })
    await h.receptionist.hear('tell Kevin to commit, then what is next?', 'spoken')
    await flush()
    const replies = h.record.filter(message => message.role === 'assistant').map(message => message.content)
    expect(replies).toEqual([
      'SENT TO Kevin: Please commit.',
      JSON.stringify({ say: [{ from: 'control', text: 'Sent to Kevin: commit it.' }] }),
      JSON.stringify({ say: [{ from: 'control', text: 'Nothing else is waiting.' }] }),
    ])
  })

  it('says with a read whether the agent\'s cache is warm, which decides whether to ask it', async () => {
    const h = harness({
      kevinCacheWarmUntil: Date.now() - 20 * 60_000,
      replies: [
        reply([], [{ tool: 'read', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toMatch(new RegExp(`read \\{${KEVIN}\\}:\\ncache: cold for 20 minutes \\(38k tokens\\)`))
          return reply([{ from: 'control', text: 'Summarized.' }])
        },
      ],
    })
    await h.receptionist.hear('what is Kevin up to?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it("weighs a cold agent's size against this machine's limit wherever its cache is shown", async () => {
    const above = 'cold for 20 minutes (38k tokens): above the 10k tokens this machine wakes without asking, so check with the user before asking it'
    const h = harness({
      kevinCacheWarmUntil: Date.now() - 20 * 60_000,
      wakeLimit: 10_000,
      replies: [
        reply([], [{ tool: 'read', agent: KEVIN }, { tool: 'list_agents' }, { tool: 'agent_details', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain(`read {${KEVIN}}:\ncache: ${above}`)
          expect(turn.prompt).toContain(`| cache: ${above}`)
          expect(turn.prompt).toContain(`  cache: ${above}`)
          return reply([{ from: 'control', text: 'Summarized.' }])
        },
      ],
    })
    await h.receptionist.hear('what is Kevin up to?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('lets a cold agent within the limit be asked without checking', async () => {
    const h = harness({
      kevinCacheWarmUntil: Date.now() - 20 * 60_000,
      wakeLimit: 250_000,
      replies: [
        reply([], [{ tool: 'read', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain('(38k tokens): within the 250k tokens this machine wakes without asking, so you may ask it without checking with the user')
          return reply([{ from: 'control', text: 'Summarized.' }])
        },
      ],
    })
    await h.receptionist.hear('what is Kevin up to?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('searches the whole transcript', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'read', agent: KEVIN, search: 'ghost cells' }]),
        (turn) => {
          expect(turn.prompt).toContain('the boundary handling uses ghost cells')
          return reply([{ from: KEVIN, text: 'The boundary handling uses ghost cells.' }])
        },
      ],
    })
    await h.receptionist.hear('what did Kevin say about ghost cells?', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(1)
  })

  it('tells the model what was wrong with an unusable reply and lets it try again', async () => {
    const h = harness({
      replies: ['I think Kevin is fine.', (turn) => {
        expect(turn.prompt).toMatch(/not usable/)
        return reply([{ from: 'control', text: 'Kevin is fine.' }])
      }],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(1)
  })

  it('leaves a reply the voice failed to say waiting to be read, and tells the model', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }]),
        (turn) => {
          expect(turn.prompt).toContain('None of your last reply was heard, because Voice Operator could not turn it into speech.')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
      speechEnds: { state: 'synthesis_failed' },
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('Kevin is done.'))
    expect(h.heardMarks).toEqual([{ replyAt: at, parts: [0], unread: true }])
    expect(h.receptionist.unread()).toEqual({ count: 1, first: at })
    await h.receptionist.hear('and?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('tells the model how much of an interrupted reply was heard', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/^NOTE: (.* )?Your last reply was cut off before the user heard all of it\. They heard only: "Kevin is done\. Kevin here\. The \*INTERRUPTED\*"/)
          expect(turn.prompt).toContain('THE USER SAYS: wait, what?')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
      speechEnds: { state: 'interrupted_by_user', character_offset: 'Kevin is done. Kevin here. The sol'.length },
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    await h.receptionist.hear('wait, what?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    // And marks it in the record, for the transcript: all of Control's part, "Kevin here. The " of Kevin's.
    const replyAt = h.record.findIndex(message => message.content.includes('The solver works'))
    expect(h.heardMarks).toEqual([{ replyAt, parts: ['Kevin is done.'.length, 'Kevin here. The '.length] }])
  })

  it('drops a reply still held back when the user\'s words arrive, and tells the model none of it was heard', async () => {
    // Voice Operator holds a job queued while the user dictates, and plays it once they stop.
    const wire: string[] = []
    let dropped: (() => void) | undefined
    const held: SpeechBackend = {
      speak: async () => ({ status: 202, body: { id: 'held', state: 'in_progress', playback_state: 'queued', version: 1 } }),
      status: () => new Promise((resolve) => {
        dropped = () => resolve({ status: 410, body: { id: 'held', state: 'cancelled_by_client', character_offset: 0, version: 2 } })
      }),
      drop: async (id) => {
        wire.push(`drop ${id}`)
        dropped?.()
        return { status: 410, body: { id, state: 'cancelled_by_client', character_offset: 0, version: 2 } }
      },
    }
    const h = harness({
      speech: held,
      replies: [
        reply([{ from: 'control', text: 'Kevin is done. Want me to tell him to commit and push?' }]),
        (turn) => {
          wire.push('model')
          expect(turn.prompt).toMatch(/^NOTE: (.* )?Your last reply was never heard: the user started talking before any of it was played\./)
          expect(turn.prompt).toContain('What they say next does not answer anything in what they did not hear')
          expect(turn.prompt).toContain('THE USER SAYS: okay, sounds good')
          return reply([{ from: 'control', text: 'Noted.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    await h.receptionist.hear('okay, sounds good', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    // Gone from the queue before the model is asked, so it can never play after the user's words.
    expect(wire.slice(0, 2)).toEqual(['drop held', 'model'])
    const replyAt = h.record.findIndex(message => message.content.includes('commit and push'))
    expect(h.heardMarks).toEqual([{ replyAt, parts: [0] }])
  })

  it('after an interruption nothing was caught in, says it had not finished and carries on', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }]),
        (turn) => {
          expect(turn.prompt).toContain('They heard only: "Kevin is done. Kevin here. The *INTERRUPTED*')
          expect(turn.prompt).toContain("nothing they said was caught. Say in a few words that you hadn't finished, then carry on")
          expect(turn.prompt).not.toContain('THE USER SAYS')
          return reply([{ from: 'control', text: "Sorry, I hadn't finished: the solver works." }])
        },
      ],
      speechEnds: { state: 'interrupted_by_user', character_offset: 'Kevin is done. Kevin here. The sol'.length },
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    h.receptionist.heardNothing(true)
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.spoken).toHaveLength(2)
  })

  it('after "Control, shutdown" cut it off, carries on away rather than saying it had not finished', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }]),
        (turn) => {
          expect(turn.prompt).toContain('The user said a fixed phrase that sends you away')
          expect(turn.prompt).toContain('carry on from where you stopped, away')
          expect(turn.prompt).not.toContain("hadn't finished")
          expect(turn.prompt).toContain('THE USER IS AWAY')
          return reply([])
        },
        (turn) => {
          expect(turn.prompt).toContain('THE USER SAYS: go on')
          return reply([{ from: 'control', text: 'The solver works.' }])
        },
      ],
      speechEnds: { state: 'interrupted_by_user', character_offset: 'Kevin is done. Kevin here. The sol'.length },
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    // As the server does: let go of Control, then tell the receptionist why.
    h.receptionist.setListener(undefined)
    h.receptionist.sentAway(true)
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.spoken).toHaveLength(1)
    // "Control, …" again: taken back, then heard.
    h.receptionist.setListener(h.listener)
    await h.receptionist.hear('go on', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(said(h).at(-1)).toContain('The solver works.')
  })

  it('after "Control, shutdown", "Control." alone brings it back to tell what was missed', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching Sally.' }], [{ tool: 'monitor', agent: SALLY }]),
        reply([]),
        (turn) => {
          expect(turn.prompt).toContain('THE USER IS BACK')
          expect(turn.prompt).not.toContain('THE USER SAYS')
          return reply([{ from: 'control', text: 'Sally finished while you were away.' }])
        },
      ],
    })
    await h.receptionist.hear('tell me when Sally is done', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    h.receptionist.sentAway(false)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(said(h)).toHaveLength(1)
    // As the server does for an empty hands-free dictation while nobody holds Control: take it, then nothing heard.
    h.receptionist.userSpeaking(true)
    h.receptionist.setListener(h.listener)
    h.receptionist.heardNothing(false)
    h.receptionist.userSpeaking(false)
    await flush()
    expect(said(h).at(-1)).toContain('Sally finished while you were away.')
  })

  it('after "Control, shutdown" with nothing under way, starts no turn, and is told why with the next', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Hi.' }]),
        (turn) => {
          expect(turn.prompt).toContain('The user said a fixed phrase that sends you away')
          expect(turn.prompt).not.toContain('carry on from where you stopped')
          // Being sent away is told with the very message they are back for: so is their being back, after it.
          expect(turn.prompt.indexOf(LISTENING_AGAIN)).toBeGreaterThan(turn.prompt.indexOf('sends you away'))
          expect(turn.prompt.indexOf(LISTENING_AGAIN)).toBeLessThan(turn.prompt.indexOf('THE USER SAYS: I am back'))
          return reply([{ from: 'control', text: 'Welcome back.' }])
        },
        (turn) => {
          expect(turn.prompt).not.toContain(LISTENING_AGAIN)
          return reply([{ from: 'control', text: 'Yes.' }])
        },
      ],
    })
    await h.receptionist.hear('hello', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    h.receptionist.sentAway(false)
    await flush()
    expect(h.turns).toHaveLength(1)
    h.receptionist.setListener(h.listener)
    await h.receptionist.hear('I am back', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    await h.receptionist.hear('still there?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('told the user is away, is told they are listening again with the next turn they can hear, though they missed nothing', async () => {
    const h = harness({
      replies: [
        (turn) => {
          expect(turn.prompt).toContain('THE USER IS AWAY')
          return reply([])
        },
        (turn) => {
          expect(turn.prompt).not.toContain('THE USER IS AWAY')
          expect(turn.prompt).not.toContain('THE USER IS BACK')
          expect(turn.prompt.indexOf(LISTENING_AGAIN)).toBeGreaterThanOrEqual(0)
          expect(turn.prompt.indexOf(LISTENING_AGAIN)).toBeLessThan(turn.prompt.indexOf('THE USER SAYS: can you hear me?'))
          return reply([{ from: 'control', text: 'Yes.' }])
        },
      ],
    })
    h.receptionist.setListener(undefined)
    await h.receptionist.hear('hello?', 'typed')
    await flush()
    h.receptionist.setListener(h.listener)
    await h.receptionist.hear('can you hear me?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h).at(-1)).toContain('Yes.')
  })

  it('never overlaps two messages to the session, and says when a reply was talked over', async () => {
    let releaseStale: ((text: string) => void) | undefined
    const h = harness({
      abortsLand: false,
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        () => new Promise<string>((resolve) => { releaseStale = resolve }),
        (turn) => {
          expect(turn.prompt).toContain('never spoken')
          expect(turn.prompt).toContain('THE USER SAYS: hello')
          return reply([{ from: 'control', text: 'Hello.' }])
        },
        reply([{ from: 'control', text: 'Sally finished.' }]),
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    void h.receptionist.hear('hello', 'spoken')
    await flush()
    // The talked-over turn is still being answered; the next must wait for it.
    expect(h.turns).toHaveLength(2)
    releaseStale?.(reply([{ from: 'control', text: 'Stale.' }]))
    await flush()
    expect(h.overlapped).toBe(false)
    expect(said(h).some(text => text.includes('Stale'))).toBe(false)
    // The event the talked-over turn carried was not lost.
    expect(said(h).some(text => text.includes('Sally finished'))).toBe(true)
    expect(h.turns[3].prompt).toContain('EVENTS')
  })

  it('speaks up when a monitored agent stops, and only then', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `I'll let you know when {${SALLY}} is done.` }], [{ tool: 'monitor', agent: SALLY }]),
        (turn) => {
          expect(turn.prompt).toContain('EVENTS')
          expect(turn.prompt).toContain('The user has not said anything')
          return reply([{ from: 'control', text: `{${SALLY}} has finished.` }])
        },
      ],
    })
    await h.receptionist.hear('tell me when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'working_background')
    await flush()
    expect(h.turns).toHaveLength(1)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    // The monitor was used up.
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('puts an agent\'s pictures in the transcript, and tells the model only how many and their captions', async () => {
    const id = `${'ab'.repeat(32)}.png`
    const h = harness({
      replies: [
        (turn) => {
          expect(turn.prompt).toContain('2 pictures')
          expect(turn.prompt).toContain('"Water at dusk"')
          expect(turn.prompt).toContain('"Foam close-up"')
          // Not the picture, nor anything that fetches it.
          expect(turn.prompt).not.toContain(id)
          return reply([{ from: 'control', text: `{${KEVIN}} has two pictures for you.` }])
        },
      ],
    })
    h.receptionist.showImages(KEVIN_ID, [{ id, caption: 'Water at dusk' }, { id, caption: 'Foam  close-up\n' }])
    await flush()
    expect(h.turns).toHaveLength(1)
    expect(h.shownImages).toEqual([{ from: expect.stringContaining(KEVIN), images: [{ id, caption: 'Water at dusk' }, { id, caption: 'Foam  close-up\n' }] }])
    // Only ever in the transcript view: nothing the model reads back of its record.
    expect(h.record.some(message => message.content.includes(id))).toBe(false)
  })

  it('never asks the model about events while the user is dictating, then sends them all at once', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching both.' }], [{ tool: 'monitor', agent: SALLY }, { tool: 'monitor', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now'))
          expect(turn.prompt).toMatch(namedToken(KEVIN, ' is now'))
          return reply([{ from: 'control', text: 'Both are done.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Sally and Kevin are done', 'spoken')
    await flush()
    h.receptionist.userSpeaking(true)
    h.setState(SALLY_ID, 'stopped')
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(1)
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h).at(-1)).toContain('Both are done.')
  })

  it('drops an unprompted turn when the user starts talking, and brings its events back once they stop', async () => {
    let releaseStale: ((text: string) => void) | undefined
    const h = harness({
      abortsLand: false,
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        () => new Promise<string>((resolve) => { releaseStale = resolve }),
        (turn) => {
          expect(turn.prompt).toContain('never spoken')
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now'))
          return reply([{ from: 'control', text: 'Sally finished.' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    h.receptionist.userSpeaking(true)
    releaseStale?.(reply([{ from: 'control', text: 'Stale news.' }]))
    await flush()
    expect(said(h).some(text => text.includes('Stale'))).toBe(false)
    expect(h.turns).toHaveLength(2)
    h.receptionist.userSpeaking(false)
    await flush()
    expect(said(h).at(-1)).toContain('Sally finished.')
  })

  it('aborts the answer to a question the moment the user starts talking again, and carries on if nothing they said was for it', async () => {
    const h = harness({
      replies: [
        () => new Promise<string>(() => {}),
        (turn) => {
          expect(turn.prompt).toContain('You were stopped part-way through answering the message just before this one')
          expect(turn.prompt).toContain('nothing they said was for you. Carry on from where you stopped.')
          // Its words are in the session already, with the aborted answer: not said again.
          expect(turn.prompt).not.toContain('THE USER SAYS')
          return reply([{ from: 'control', text: 'Kevin is testing.' }])
        },
      ],
    })
    void h.receptionist.hear('what is Kevin doing?', 'spoken')
    await flush()
    h.receptionist.userSpeaking(true)
    await flush()
    expect(h.aborted).toEqual([{ prompt: expect.stringContaining('THE USER SAYS: what is Kevin doing?'), promptInSession: true }])
    expect(h.turns).toHaveLength(1)
    h.receptionist.userSpeaking(false)
    await flush()
    expect(said(h)).toEqual([JSON.stringify([{ text: 'Kevin is testing.', voice: RECEPTIONIST_VOICE }])])
  })

  it('takes the words the user says next in place of the answer it stopped', async () => {
    const h = harness({
      replies: [
        () => new Promise<string>(() => {}),
        (turn) => {
          expect(turn.prompt).toContain('You were stopped part-way through answering the message just before this one')
          expect(turn.prompt).not.toContain('Carry on from where you stopped')
          expect(turn.prompt).toContain('THE USER SAYS: no, Sally')
          return reply([{ from: 'control', text: 'Sally is on the login page.' }])
        },
      ],
    })
    void h.receptionist.hear('what is Kevin doing?', 'spoken')
    await flush()
    h.receptionist.userSpeaking(true)
    await flush()
    // On the Mac the words come before the dictation is reported over.
    void h.receptionist.hear('no, Sally', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(0)
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h)).toEqual([JSON.stringify([{ text: 'Sally is on the login page.', voice: RECEPTIONIST_VOICE }])])
  })

  it('says again the words of a turn stopped before they reached the session', async () => {
    let finishEarlier: ((text: string) => void) | undefined
    const h = harness({
      abortsLand: false,
      replies: [
        // A message already in the session, which the next waits behind.
        () => new Promise<string>((resolve) => { finishEarlier = resolve }),
        (turn) => {
          expect(turn.prompt).toContain('THE USER SAYS: tell Kevin to commit and also push')
          return reply([{ from: 'control', text: 'Will do.' }])
        },
      ],
    })
    void h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    void h.receptionist.hear('tell Kevin to commit', 'spoken')
    await flush()
    // Still queued behind the first when the user starts talking again.
    h.receptionist.userSpeaking(true)
    finishEarlier?.(reply([{ from: 'control', text: 'Kevin is fine.' }]))
    await flush()
    expect(h.turns).toHaveLength(1)
    void h.receptionist.hear('and also push', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns).toHaveLength(2)
    // The record has each of the user's words once.
    expect(h.record.filter(message => message.role === 'user').map(message => message.content))
      .toEqual(['THE USER SAYS: how is Kevin?', 'THE USER SAYS: tell Kevin to commit', 'THE USER SAYS: and also push'])
  })

  describe('words whose message is stopped only after the next turn has begun', () => {
    // On 2026-10-15 the daemon was compacting Control's session: "make it
    // orange" waited behind the compaction, the user spoke again, and the
    // abort was answered — never in the session — only once the compaction
    // was over, after the turn for "make it yellow" had begun. The orange
    // words went with the turn after that, on their own, and Control took
    // them for a change of mind.
    const stoppedLate = (saved?: SavedSession) => {
      let release: (() => void) | undefined
      let gated = false
      const h = harness({
        ...(saved ? { saved } : {}),
        // The session is busy when the first message comes, and stays so until released.
        busyFor: 1,
        sleep: (ms) => {
          if (ms !== 1_000 || gated) return Promise.resolve()
          gated = true
          return new Promise<void>((resolve) => { release = resolve })
        },
        replies: [reply([{ from: 'control', text: 'Yellow it is.' }])],
      })
      return { h, release: () => release?.() }
    }
    const speakTwice = async ({ h, release }: ReturnType<typeof stoppedLate>) => {
      void h.receptionist.hear('make it orange', 'spoken')
      await flush()
      h.receptionist.userSpeaking(true)
      void h.receptionist.hear('actually no, make it yellow', 'spoken')
      h.receptionist.userSpeaking(false)
      await flush()
      expect(h.turns).toHaveLength(0)
      release()
      await flush()
    }

    it('says them with the next message to leave, ahead of its own, and never again after', async () => {
      const run = stoppedLate({ sessionId: 'kept', promptHash: PROMPT_HASH })
      await speakTwice(run)
      const { h } = run
      expect(h.turns).toHaveLength(1)
      expect(h.turns[0].prompt).toMatch(/^THE USER SAYS: make it orange actually no, make it yellow/)
      expect(said(h)).toEqual([JSON.stringify([{ text: 'Yellow it is.', voice: RECEPTIONIST_VOICE }])])
    })

    it('leaves them out of the recap of a compacted session, which never had them', async () => {
      const run = stoppedLate({ sessionId: 'kept', promptHash: PROMPT_HASH, compactsAt: Date.now() - 1_000 })
      await speakTwice(run)
      const { h } = run
      expect(h.turns).toHaveLength(1)
      const prompt = h.turns[0].prompt
      expect(prompt.split('make it orange')).toHaveLength(2)
      expect(prompt).toContain('THE USER SAYS: make it orange actually no, make it yellow')
    })
  })

  it('takes no action in a step that looks something up while the user is talking', async () => {
    let answer: ((text: string) => void) | undefined
    const h = harness({
      abortsLand: false,
      replies: [
        () => new Promise<string>((resolve) => { answer = resolve }),
        (turn) => {
          expect(turn.prompt).toContain(`so this action was not carried out: {"tool":"send","agent":"${KEVIN}","message":"Commit."}`)
          return reply([{ from: 'control', text: 'Okay.' }])
        },
      ],
    })
    void h.receptionist.hear('tell Kevin to commit, and read me Sally', 'spoken')
    await flush()
    h.receptionist.userSpeaking(true)
    answer?.(reply([], [{ tool: 'send', agent: KEVIN, message: 'Commit.' }, { tool: 'read', agent: SALLY }]))
    await flush()
    void h.receptionist.hear('never mind', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.wire).toEqual([])
  })

  it('marks a side question asked before the user last spoke', async () => {
    let answerSide: ((result: SideQuestionResult) => void) | undefined
    const h = harness({
      askAgent: () => new Promise((resolve) => { answerSide = resolve }),
      replies: [
        reply([{ from: 'control', text: 'Asking.' }], [{ tool: 'ask_agent', agent: KEVIN, question: 'How big is the tank?' }]),
        reply([{ from: 'control', text: 'Sally is fine.' }]),
        (turn) => {
          expect(turn.prompt).toContain('You asked this before the user last spoke')
          return reply([])
        },
      ],
    })
    await h.receptionist.hear('ask Kevin how big the tank is', 'spoken')
    await flush()
    h.receptionist.userSpeaking(true)
    void h.receptionist.hear('how is Sally?', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    answerSide?.({ ok: true, text: '42 litres.', usage: {} })
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('reports an answer that came before the monitor did, and ignores the stop of a declined question', async () => {
    // Sally is sitting on a question. The send's Escape declines it — a stop —
    // before the message goes in; then she works, and answers.
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Sent to {${SALLY}}.` }], [{ tool: 'send', agent: SALLY, message: 'Do not push.' }]),
        (turn) => {
          // Only her real answer, not the declined question's stop.
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          expect(turn.prompt).toContain('Working on the login form validation.')
          return reply([{ from: 'control', text: 'She answered.' }])
        },
      ],
    })
    h.setState(SALLY_ID, 'waiting_question')
    await h.receptionist.hear('tell Sally not to push', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(1)
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('fires a monitor set on an agent that already stopped unreported, but not again for a stop it reported', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain(`{Kevin:${KEVIN}} is now stopped`)
          return reply([], [{ tool: 'monitor', agent: KEVIN }])
        },
      ],
    })
    await h.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    // Reported at once; watched again, the same stop is not reported twice.
    expect(h.turns).toHaveLength(2)
  })

  it('stays quiet when it decides an event is not worth saying', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        reply([], [{ tool: 'monitor', agent: SALLY }]),
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.spoken).toHaveLength(1)
  })

  it('acts on what it was asked while nobody can hear, refusing a reply that talks, and catches the user up on their return', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          expect(turn.prompt).toContain('THE USER IS AWAY')
          return reply([{ from: 'control', text: `Passing it to {${KEVIN}}.` }], [{ tool: 'send', agent: KEVIN, message: 'Sally fixed the form.' }])
        },
        (turn) => {
          expect(turn.prompt).toContain('the user is away, so "say" must be empty')
          return reply([], [{ tool: 'send', agent: KEVIN, message: 'Sally fixed the form.' }])
        },
        (turn) => {
          expect(turn.prompt).toContain('THE USER IS BACK')
          // What happened while they were gone, told again: the session may have compacted it away.
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          expect(turn.prompt).not.toContain('THE USER IS AWAY')
          return reply([{ from: 'control', text: 'Sally finished, and I told Kevin.' }])
        },
      ],
    })
    await h.receptionist.hear('when Sally is done, tell Kevin what she did', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    // The refused reply's send never went; the silent one did, once.
    expect(h.wire).toEqual([`send ${KEVIN_ID} Sally fixed the form.`])
    expect(said(h)).toHaveLength(1)
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(4)
    expect(said(h).at(-1)).toContain('Sally finished, and I told Kevin.')
  })

  it('tells the user on their return where they left the reply they walked out on', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }]),
        (turn) => {
          expect(turn.prompt).toContain('They left in the middle of your reply, and heard only: "Kevin is done. Kevin here. The *INTERRUPTED*')
          return reply([{ from: 'control', text: 'As I was saying.' }])
        },
      ],
      // The phone's page went, mid-sentence.
      speechEnds: { state: 'cancelled_by_client', character_offset: 'Kevin is done. Kevin here. The sol'.length },
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    await flush()
    expect(h.turns).toHaveLength(1)
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it("takes a reply refused with Voice Operator's speaker stopped as unheard, shows no error, and catches the user up when it starts again", async () => {
    const muted: SpeechBackend = {
      speak: async () => ({ status: 503, body: { error: 'speech_muted' } }),
      status: async (id) => ({ status: 404, body: { id } }),
      drop: async (id) => ({ status: 404, body: { id } }),
    }
    const h = harness({
      speech: muted,
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }]),
        (turn) => {
          expect(turn.prompt).toContain('THE USER IS BACK')
          expect(turn.prompt).toContain('A reply you wrote just as they left was never spoken.')
          expect(turn.prompt).toContain("Voice Operator's speaker was stopped")
          return reply([{ from: 'control', text: 'Kevin is done, as I said.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    expect(h.errors).toEqual([])
    expect(h.speakerStops).toBe(1)
    // In the record, unheard and waiting to be read.
    expect(h.heardMarks).toEqual([{ replyAt: expect.any(Number), parts: [0], unread: true }])
    expect(h.traces.some(trace => trace.what === 'unspoken' && trace.text.includes('speaker was stopped'))).toBe(true)
    // Away: no turn to catch up on until the speaker is back.
    expect(h.turns).toHaveLength(1)
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h)).toHaveLength(1)
    expect(said(h)[0]).toContain('Kevin is done, as I said.')
  })

  it("takes a reply refused after Voice Operator's speaker stopped mid-request as unheard, too", async () => {
    let refuse: () => void = () => {}
    const muted: SpeechBackend = {
      speak: () => new Promise((resolve) => { refuse = () => resolve({ status: 503, body: { error: 'speech_muted' } }) }),
      status: async (id) => ({ status: 404, body: { id } }),
      drop: async (id) => ({ status: 404, body: { id } }),
    }
    const h = harness({
      speech: muted,
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }]),
        (turn) => {
          expect(turn.prompt).toContain('A reply you wrote just as they left was never spoken.')
          return reply([{ from: 'control', text: 'Kevin is done, as I said.' }])
        },
      ],
    })
    const heard = h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    // Voice Operator says its speaker stopped while the reply's request is on its way.
    h.receptionist.setListener(undefined)
    await flush()
    refuse()
    await heard
    await flush()
    expect(h.errors).toEqual([])
    expect(h.heardMarks).toEqual([{ replyAt: expect.any(Number), parts: [0], unread: true }])
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('comes back without a word when nothing happened while the user was away', async () => {
    const h = harness({ replies: [reply([{ from: 'control', text: 'Hi.' }])] })
    await h.receptionist.hear('hello', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    await flush()
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(1)
    // The same listener handed over again is no move either.
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(1)
  })

  it('after refresh_clients with nothing missed, says nothing on return, and is told it is heard again with the next event', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'monitor', agent: KEVIN }, { tool: 'refresh_clients' }]),
        (turn) => {
          expect(turn.prompt.indexOf(HEARD_AGAIN)).toBeGreaterThanOrEqual(0)
          expect(turn.prompt.indexOf(HEARD_AGAIN)).toBeLessThan(turn.prompt.indexOf('EVENTS:'))
          expect(turn.prompt).not.toContain('THE USER IS BACK')
          return reply([{ from: 'control', text: `{${KEVIN}} stopped.` }])
        },
        (turn) => {
          // Told once.
          expect(turn.prompt).not.toContain(HEARD_AGAIN)
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    // Working, so the monitor waits for its next stop.
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('watch Kevin, and refresh the pages', 'spoken')
    await flush()
    expect(h.wire).toEqual(['let go', 'reload pages'])
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(1)
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h).join(' ')).toContain('stopped.')
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it.each([
    ['restart_server', 'restart server'],
    ['refresh_clients', 'reload pages'],
    ['install_phone_app', 'install phone app'],
  ] as const)('%s lets go of Control before it runs, once the words it came with are heard out', async (tool, done) => {
    const speech = handPlayed()
    const h = harness({ speech: speech.backend, replies: [reply([{ from: 'control', text: 'Here is the answer first.' }], [{ tool }])] })
    await h.receptionist.hear(tool === 'restart_server' ? 'restart the server' : 'refresh the pages', 'spoken')
    await flush()
    expect(speech.spoken).toEqual([[{ text: 'Here is the answer first.', voice: RECEPTIONIST_VOICE }]])
    expect(h.wire).toEqual([])
    speech.end('completed')
    await flush()
    expect(h.wire).toEqual(['let go', done])
  })

  it.each([
    ['restart_server', 'RESTARTED THE SERVER'],
    ['refresh_clients', 'REFRESHED EVERY PAGE'],
    ['install_phone_app', 'STARTED INSTALLING THE IPHONE APP'],
  ] as const)('%s does not run when the user talks over the words it waited for, and the model is told', async (tool, headline) => {
    const speech = handPlayed()
    const h = harness({
      speech: speech.backend,
      replies: [
        reply([{ from: 'control', text: 'Here is the answer first.' }], [{ tool }]),
        (turn) => {
          expect(turn.prompt).toContain(`${tool} did not run: it waited for the words it came with`)
          return reply([{ from: 'control', text: 'Holding off.' }])
        },
      ],
    })
    await h.receptionist.hear('do it once I have heard it', 'spoken')
    await flush()
    speech.heard('Here is'.length)
    await flush()
    await h.receptionist.cancel()
    await h.receptionist.hear('wait', 'spoken')
    await flush()
    expect(h.wire).toEqual([])
    expect(h.notDone).toEqual([headline])
    expect(h.turns).toHaveLength(2)
  })

  it('runs restart_server at once when the words it came with are muted, and so only written', async () => {
    const h = harness({ replies: [reply([{ from: 'control', text: 'Here is the answer first.' }], [{ tool: 'restart_server' }])] })
    h.receptionist.setListener({ ...h.listener, reading: true })
    await h.receptionist.hear('restart the server', 'typed')
    await flush()
    expect(h.wire).toEqual(['let go', 'restart server'])
    expect(h.spoken).toEqual([])
  })

  it('restarts the server only after the reply\'s other actions, wherever it was written', async () => {
    const h = harness({
      replies: [reply([], [
        { tool: 'restart_server' },
        { tool: 'send', agent: KEVIN, message: 'Commit, please.' },
        { tool: 'send', agent: SALLY, message: 'Push, please.' },
      ])],
    })
    await h.receptionist.hear('tell Kevin to commit, Sally to push, and restart the server', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} Commit, please.`, `send ${SALLY_ID} Push, please.`, 'let go', 'restart server'])
  })

  it('restarts the server last in a reply that also looks something up', async () => {
    const h = harness({
      replies: [reply([], [
        { tool: 'restart_server' },
        { tool: 'read', agent: KEVIN },
        { tool: 'send', agent: SALLY, message: 'Push, please.' },
      ])],
    })
    void h.receptionist.hear('read Kevin, tell Sally to push, and restart the server', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${SALLY_ID} Push, please.`, 'let go', 'restart server'])
  })

  it('holds the restart until a send waiting out an interrupt has gone', async () => {
    let settled: () => void = () => {}
    const h = harness({
      // Only the interrupt's settling pause is held; INTERRUPT_SETTLE_MS is 800.
      sleep: (ms) => ms === 800 ? new Promise<void>((resolve) => { settled = resolve }) : Promise.resolve(),
      replies: [reply([], [
        { tool: 'interrupt', agent: SALLY },
        { tool: 'send', agent: SALLY, message: 'Stop and commit.' },
        { tool: 'restart_server' },
      ])],
    })
    // The turn itself is held up by the restart, so it is not awaited.
    void h.receptionist.hear('stop Sally, have her commit, and restart the server', 'spoken')
    await flush()
    expect(h.wire).toEqual([`escape ${SALLY_ID}`, 'let go'])
    settled()
    await flush()
    expect(h.wire).toEqual([`escape ${SALLY_ID}`, 'let go', `send ${SALLY_ID} Stop and commit.`, 'restart server'])
  })

  it('tells the model when restart_server could not restart the server', async () => {
    const h = harness({
      restartRefused: 'Server restart is already in progress',
      replies: [
        reply([], [{ tool: 'restart_server' }]),
        (turn) => {
          expect(turn.prompt).toContain(HEARD_AGAIN)
          expect(turn.prompt).toContain('restart_server did not restart the server: Server restart is already in progress')
          return reply([{ from: 'control', text: 'It was already restarting.' }])
        },
      ],
    })
    await h.receptionist.hear('restart the server', 'spoken')
    await flush()
    h.receptionist.setListener(h.listener)
    void h.receptionist.hear('did it work?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.record.map(message => message.content)).toContain('RESTART REFUSED: Server restart is already in progress')
  })

  it('puts restart_server in the record, for the transcript to show as an action', async () => {
    const h = harness({ replies: [reply([], [{ tool: 'restart_server' }])] })
    await h.receptionist.hear('restart the server', 'spoken')
    await flush()
    expect(h.record).toContainEqual({ role: 'assistant', content: 'RESTARTED THE SERVER' })
  })

  it('shows the server starting up and shutting down in the activity log', async () => {
    const h = harness({ replies: [] })
    h.receptionist.serverStarted()
    await h.receptionist.shutdown(true)
    expect(h.traces.filter(trace => trace.what === 'server').map(trace => trace.text)).toEqual(['Server started', 'Server shutting down to restart'])
  })

  it('after refresh_clients, coming back by talking tells it it is heard again with the user\'s words, in one turn', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'refresh_clients' }]),
        (turn) => {
          expect(turn.prompt).toContain(HEARD_AGAIN)
          expect(turn.prompt).toContain('THE USER SAYS: how is Kevin?')
          // Nothing was missed: no catching up.
          expect(turn.prompt).not.toContain('THE USER IS BACK')
          return reply([{ from: 'control', text: 'Kevin is fine.' }])
        },
      ],
    })
    await h.receptionist.hear('refresh the pages', 'spoken')
    await flush()
    // As the server does: speaking to Control takes it back, then is heard.
    h.receptionist.setListener(h.listener)
    void h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h)).toHaveLength(1)
  })

  it('after refresh_clients, news that came while away gets a turn on return, which says it is heard again', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'monitor', agent: KEVIN }, { tool: 'refresh_clients' }]),
        (turn) => {
          // Away: still quiet, and not told otherwise.
          expect(turn.prompt).toContain('THE USER IS AWAY')
          expect(turn.prompt).not.toContain(HEARD_AGAIN)
          return reply([])
        },
        (turn) => {
          expect(turn.prompt).toContain(HEARD_AGAIN)
          expect(turn.prompt).toContain('THE USER IS BACK')
          expect(turn.prompt).toContain(`They say: "${BACK_REQUEST}"`)
          expect(turn.prompt).toMatch(namedToken(KEVIN, ' is now stopped'))
          return reply([{ from: 'control', text: `{${KEVIN}} stopped while you were away.` }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('watch Kevin, and refresh the pages', 'spoken')
    await flush()
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(said(h).join(' ')).toContain('stopped while you were away.')
  })

  it.each([
    [{ result: 'installed' } as const, 'the new app is installed on the phone'],
    [{ result: 'download', sentToPhone: true } as const, 'The phone was sent the download link'],
    [{ result: 'download', sentToPhone: false } as const, 'No phone was connected to send the download link to'],
    [{ result: 'failed', message: 'No paired iPhone.' } as const, 'failed. The install script said: No paired iPhone.'],
  ])('install_phone_app tells how it went (%o) as news, told once the user is back', async (outcome, words) => {
    let finish: (result: PhoneInstallResult) => void = () => {}
    const h = harness({
      phoneInstall: () => new Promise((resolve) => { finish = resolve }),
      replies: [
        (turn) => {
          expect(turn.prompt).toContain('THE USER SAYS: install the iPhone app')
          return reply([{ from: 'control', text: 'Installing the iPhone app.' }], [{ tool: 'install_phone_app' }])
        },
        (turn) => {
          // Let go of: still quiet while it builds.
          expect(turn.prompt).toContain('THE USER IS AWAY')
          expect(turn.prompt).toContain(words)
          return reply([])
        },
        (turn) => {
          expect(turn.prompt).toContain(HEARD_AGAIN)
          expect(turn.prompt).toContain('THE USER IS BACK')
          expect(turn.prompt).toContain(words)
          return reply([{ from: 'control', text: 'The install is done.' }])
        },
      ],
    })
    await h.receptionist.hear('install the iPhone app', 'spoken')
    await flush()
    expect(h.wire).toEqual(['let go', 'install phone app'])
    expect(h.record).toContainEqual({ role: 'assistant', content: 'STARTED INSTALLING THE IPHONE APP' })
    // Minutes later.
    expect(h.turns).toHaveLength(1)
    finish(outcome)
    await flush()
    expect(h.turns).toHaveLength(2)
    h.receptionist.setListener(h.listener)
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(said(h).join(' ')).toContain('The install is done.')
  })

  it('tells the model install_phone_app has started, and that its result comes later', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'install_phone_app' }]),
        (turn) => {
          expect(turn.prompt).toContain(HEARD_AGAIN)
          expect(turn.prompt).toContain('install_phone_app is building the iPhone app on the Mac, which takes a few minutes, and you will be told how it went')
          return reply([{ from: 'control', text: 'Still building.' }])
        },
      ],
    })
    await h.receptionist.hear('install the iPhone app', 'spoken')
    await flush()
    h.receptionist.setListener(h.listener)
    void h.receptionist.hear('is it done?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('cuts off a reply when Control moves to another device, and carries on there from where it was cut', async () => {
    const cut = { id: 'long', state: 'cancelled_by_client' as const, character_offset: 'Kevin is done. Kevin here. The sol'.length, version: 2 }
    let dropped: (() => void) | undefined
    // The Mac, still talking when the phone takes Control.
    const mac: SpeechBackend = {
      speak: async () => ({ status: 202, body: { id: 'long', state: 'in_progress', playback_state: 'speaking', version: 1 } }),
      status: () => new Promise((resolve) => { dropped = () => resolve({ status: 410, body: cut }) }),
      drop: async () => { dropped?.(); return { status: 410, body: cut } },
    }
    const h = harness({
      speech: mac,
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }]),
        (turn) => {
          expect(turn.prompt).toContain('THE USER SWITCHED DEVICES')
          expect(turn.prompt).toContain('heard only: "Kevin is done. Kevin here. The *INTERRUPTED*')
          return reply([{ from: KEVIN, text: 'The solver works and the tests pass.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(0)
    h.receptionist.setListener({ id: 'phone', speech: h.listener.speech })
    await flush()
    expect(said(h)).toEqual([JSON.stringify([{ text: 'Kevin here. The solver works and the tests pass.', voice: 'am_michael' }])])
  })

  describe('self-interruption', () => {
    const LONG = `{${KEVIN}} is still working on the solver. He expects to need another hour, and then he will run the full test suite before he commits anything.`
    /** Speech that is audibly playing until dropped; a bare status read says where the voice is. */
    function playing(offset: () => number) {
      const spoken: SpeechContent[] = []
      const pending = new Map<string, () => void>()
      const polled = new Set<string>()
      let jobs = 0
      const cut = (id: string) => ({ status: 410, body: { id, state: 'cancelled_by_client' as const, character_offset: offset(), version: 3 } })
      const backend: SpeechBackend = {
        speak: async (content) => {
          spoken.push(content)
          return { status: 202, body: { id: `job-${++jobs}`, state: 'in_progress', playback_state: 'queued', version: 1 } }
        },
        status: (id, opts) => {
          if (opts === undefined) return Promise.resolve({ status: 200, body: { id, state: 'in_progress', playback_state: 'speaking', character_offset: offset(), version: 2 } })
          if (!polled.has(id)) {
            polled.add(id)
            return Promise.resolve({ status: 200, body: { id, state: 'in_progress', playback_state: 'speaking', version: 2 } })
          }
          return new Promise((resolve) => pending.set(id, () => resolve(cut(id))))
        },
        drop: async (id) => { pending.get(id)?.(); return cut(id) },
      }
      return { backend, spoken }
    }
    // The monitor ahead of the words: it is set at once, so news can come while they play.
    const watchSally = JSON.stringify({ say: [{ tool: 'monitor', agent: SALLY }, { from: 'control', text: LONG }], tools: [] })

    it('cuts its own reply short for news that makes the rest stale, says "Hang on.", and tells the model what was heard', async () => {
      const speech = playing(() => 'Kevin is still working'.length)
      const judged: string[] = []
      const h = harness({
        speech: speech.backend,
        judgeInterruption: async (ctx) => { judged.push(`${ctx.speech.currentWord}|${ctx.speech.remaining.slice(0, 15)}|${ctx.events.length}`); return 0.9 },
        replies: [
          watchSally,
          (turn) => {
            expect(turn.prompt).toContain('You stopped your own last reply to bring the news below, and have just said "Hang on."')
            // Cut where the voice was: the word being said counts as heard, the rest does not.
            expect(turn.prompt).toMatch(/The user heard only: "\w+ is still \*INTERRUPTED\*"/)
            expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
            return reply([{ from: 'control', text: `{${SALLY}} just finished.` }])
          },
        ],
      })
      await h.receptionist.hear('what is Kevin doing? and watch Sally', 'spoken')
      await flush()
      h.setState(SALLY_ID, 'stopped')
      await flush()
      expect(judged).toEqual(['working|on the solver. |1'])
      expect(speech.spoken.map(c => JSON.stringify(c))).toContainEqual(JSON.stringify([{ text: 'Hang on.', voice: RECEPTIONIST_VOICE }]))
      expect(h.turns).toHaveLength(2)
      // And the transcript's activity log says it cut itself off, for what, and what it dropped.
      const cut = h.traces.filter(trace => trace.what === 'cut-in')
      expect(cut).toHaveLength(1)
      expect(cut[0].text).toMatch(new RegExp(`^Cut its own reply short, saying "Hang on\\.", for news: \\{\\w+:${SALLY}\\} is now stopped, waiting for the user$`))
      expect(cut[0].detail).toContain('Judged 90% worth cutting in for, with ')
      expect(cut[0].detail).toContain('Never said: "on the solver. He expects')
      expect(cut[0].detail).toMatch(/It last said:/)
    })

    it('finishes without asking when a dozen words or fewer are left', async () => {
      const text = 'Kevin is still working on the solver. He expects to need another hour, and then he will run the full test suite before he commits anything.'
      const speech = playing(() => text.indexOf('run the full'))
      let asked = false
      const h = harness({ speech: speech.backend, judgeInterruption: async () => { asked = true; return 1 }, replies: [watchSally] })
      await h.receptionist.hear('what is Kevin doing? and watch Sally', 'spoken')
      await flush()
      h.setState(SALLY_ID, 'stopped')
      await flush()
      expect(asked).toBe(false)
      expect(h.turns).toHaveLength(1)
    })

    it('carries on below the threshold, and weighs the same news only once', async () => {
      const speech = playing(() => 'Kevin is'.length)
      let asked = 0
      const h = harness({ speech: speech.backend, judgeInterruption: async () => { asked++; return 0.2 }, replies: [watchSally] })
      await h.receptionist.hear('what is Kevin doing? and watch Sally', 'spoken')
      await flush()
      h.setState(SALLY_ID, 'stopped')
      await flush()
      h.receptionist.agentStateChanged(KEVIN_ID, 'working')
      await flush()
      expect(asked).toBe(1)
      expect(h.turns).toHaveLength(1)
      // Carrying on is no cut: nothing in the activity log says it stopped.
      expect(h.traces.some(trace => trace.what === 'cut-in')).toBe(false)
    })
  })

  it('drops the words of a reply finished after the user left, and says so', async () => {
    let answer: ((text: string) => void) | undefined
    const h = harness({
      replies: [
        () => new Promise<string>((resolve) => { answer = resolve }),
        (turn) => {
          expect(turn.prompt).toContain('the user was away, so they heard none of it')
          expect(turn.prompt).toContain('A reply you wrote just as they left was never spoken.')
          return reply([{ from: 'control', text: 'Sorry, as I was saying.' }])
        },
      ],
    })
    void h.receptionist.hear('tell Kevin to commit', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    answer?.(reply([{ from: 'control', text: `Sent to {${KEVIN}}.` }], [{ tool: 'send', agent: KEVIN, message: 'Commit.' }]))
    await flush()
    // Its tools ran all the same.
    expect(h.wire).toEqual([`send ${KEVIN_ID} Commit.`])
    expect(h.spoken).toHaveLength(0)
    h.receptionist.setListener(h.listener)
    await flush()
    expect(said(h)).toHaveLength(1)
  })

  it('asks the agent itself a side question, and toasts what it used', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `I'll ask {${KEVIN}}.` }], [{ tool: 'ask_agent', agent: KEVIN, question: 'Exactly how many litres?' }]),
        (turn) => {
          expect(turn.prompt).toContain(`{Kevin:${KEVIN}} was asked "Exactly how many litres?" and answered: It was 42 litres exactly. ${ASK_AGENT_REMINDER}`)
          return reply([{ from: KEVIN, text: 'It was 42 litres exactly.' }])
        },
      ],
    })
    await h.receptionist.hear('ask Kevin exactly how many litres', 'spoken')
    await flush()
    expect(h.sideQuestions).toEqual([{ nodeId: KEVIN_ID, prompt: sideQuestionPrompt('Exactly how many litres?') }])
    // The agent is told its answer is heard, word for word, so it writes something quotable.
    expect(h.sideQuestions[0].prompt).toMatch(/text-to-speech[^]*concise and conversational[^]*summarized by the receptionist[^]*Question: Exactly how many litres\?$/)
    expect(h.notices).toEqual(['Control asked Kevin: 38.3k cached, 0k new'])
    expect(h.spoken).toHaveLength(2)
  })

  describe('a cold agent', () => {
    const asked = reply([{ from: 'control', text: `I'll ask {${KEVIN}}.` }], [{ tool: 'ask_agent', agent: KEVIN, question: 'Exactly how many litres?' }])
    const answered = reply([{ from: KEVIN, text: 'It was 42 litres exactly.' }])
    // The wake-up never times out unless a test says so.
    const patient = (ms: number) => ms === WARM_UP_TIMEOUT_MS ? new Promise<void>(() => {}) : Promise.resolve()

    it('is woken with a real turn before the side question, so both read one cache', async () => {
      const h = harness({ kevinCacheWarmUntil: Date.now() - 60_000, sleep: patient, replies: [asked, answered] })
      await h.receptionist.hear('ask Kevin exactly how many litres', 'spoken')
      await flush()
      expect(h.wire).toEqual([`send ${KEVIN_ID} ${WARM_UP_MESSAGE}`])
      expect(h.sideQuestions).toHaveLength(0)
      // A stop before it has even started on the wake-up is not its answer.
      h.setState(KEVIN_ID, 'stopped')
      await flush()
      expect(h.sideQuestions).toHaveLength(0)
      h.setState(KEVIN_ID, 'working')
      h.setState(KEVIN_ID, 'stopped')
      await flush()
      expect(h.sideQuestions).toEqual([{ nodeId: KEVIN_ID, prompt: sideQuestionPrompt('Exactly how many litres?') }])
      // The wake-up is between Control and the agent: not in the record, and its "ok" is no news.
      expect(h.record.some(entry => entry.content.includes('SENT TO'))).toBe(false)
      expect(h.turns).toHaveLength(2)
    })

    it('is asked anyway when it never answers the wake-up', async () => {
      const h = harness({ kevinCacheWarmUntil: Date.now() - 60_000, replies: [asked, answered] })
      await h.receptionist.hear('ask Kevin exactly how many litres', 'spoken')
      await flush()
      expect(h.wire).toEqual([`send ${KEVIN_ID} ${WARM_UP_MESSAGE}`])
      expect(h.sideQuestions).toHaveLength(1)
    })

    it('is not woken when its cache is warm, or when it is busy', async () => {
      const warm = harness({ kevinCacheWarmUntil: Date.now() + 60_000, sleep: patient, replies: [asked, answered] })
      await warm.receptionist.hear('ask Kevin exactly how many litres', 'spoken')
      await flush()
      expect(warm.wire).toEqual([])
      expect(warm.sideQuestions).toHaveLength(1)

      // Waiting on a permission prompt: a wake-up typed there would answer it.
      const waiting = harness({ kevinCacheWarmUntil: Date.now() - 60_000, sleep: patient, replies: [asked, answered] })
      waiting.setState(KEVIN_ID, 'waiting_permission')
      await waiting.receptionist.hear('ask Kevin exactly how many litres', 'spoken')
      await flush()
      expect(waiting.wire).toEqual([])
      expect(waiting.sideQuestions).toHaveLength(1)
    })
  })

  it('wakes a just-resumed agent that has nothing to fork, and asks again', async () => {
    let forks = 0
    const h = harness({
      askAgent: async () => (++forks === 1 ? { ok: false, reason: 'nothing-to-fork' } : { ok: true, text: 'Yes, all done.' }),
      replies: [
        reply([{ from: 'control', text: `I'll ask {${KEVIN}}.` }], [{ tool: 'ask_agent', agent: KEVIN, question: 'Done yet?' }]),
        (turn) => {
          expect(turn.prompt).toContain('answered: Yes, all done.')
          return reply([{ from: KEVIN, text: 'Yes, all done.' }])
        },
      ],
    })
    await h.receptionist.hear('ask Kevin if he is done', 'spoken')
    await flush()
    // Its cache is warm, so only the missing fork brought on the wake-up.
    expect(h.wire).toEqual([`send ${KEVIN_ID} ${WARM_UP_MESSAGE}`])
    expect(h.sideQuestions).toHaveLength(2)
  })

  it('says a just-resumed agent has nothing to ask yet, if a wake-up did not change that', async () => {
    const h = harness({
      askAgent: async () => ({ ok: false, reason: 'nothing-to-fork' }),
      replies: [
        reply([{ from: 'control', text: `I'll ask {${KEVIN}}.` }], [{ tool: 'ask_agent', agent: KEVIN, question: 'Done yet?' }]),
        (turn) => {
          expect(turn.prompt).toContain('it was just restarted or resumed')
          expect(turn.prompt).toContain('answer from that with read instead')
          return reply([{ from: 'control', text: 'Reading instead.' }], [])
        },
      ],
    })
    await h.receptionist.hear('ask Kevin if he is done', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} ${WARM_UP_MESSAGE}`])
    expect(h.notices).toEqual(["Control's question to Kevin failed: it has not taken a turn since it was started or resumed"])
  })

  it('tells the model why an agent could not answer, so it can send instead', async () => {
    const h = harness({
      askAgent: async () => ({ ok: false, reason: 'not-listening' }),
      replies: [
        reply([{ from: 'control', text: `I'll ask {${KEVIN}}.` }], [{ tool: 'ask_agent', agent: KEVIN, question: 'Done yet?' }]),
        (turn) => {
          expect(turn.prompt).toContain(`Asking {Kevin:${KEVIN}} "Done yet?" failed: that agent's Claude Code was started before side questions were added`)
          expect(turn.prompt).toContain('This is not because it is busy')
          return reply([{ from: 'control', text: `{${KEVIN}} needs a restart before I can ask it things.` }])
        },
      ],
    })
    await h.receptionist.hear('ask Kevin if he is done', 'spoken')
    await flush()
    expect(h.notices).toEqual(["Control's question to Kevin failed: it was started before side questions existed, and takes them after a restart"])
  })

  it('sends a message to the real agent, records it, and then watches for its answer', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Sent to {${KEVIN}}.` }], [{ tool: 'send', agent: KEVIN, message: 'Please finish up and commit.' }]),
        (turn) => {
          expect(turn.prompt).toContain('EVENTS')
          return reply([{ from: KEVIN, text: 'Committed.' }])
        },
      ],
    })
    await h.receptionist.hear('tell Kevin to finish up and commit', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} Please finish up and commit.`])
    expect(h.record.some(message => message.content === 'SENT TO Kevin: Please finish up and commit.')).toBe(true)
    h.setState(KEVIN_ID, 'working')
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('archives an agent when asked, says what went with it, and stops watching it', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
        reply([{ from: 'control', text: `Archived {${KEVIN}}.` }], [{ tool: 'archive_agent', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain(`archive_agent archived {Kevin:${KEVIN}}`)
          expect(turn.prompt).toContain('with the 2 nodes under it')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    await h.receptionist.hear('archive Kevin', 'spoken')
    await flush()
    expect(h.wire).toEqual([`archive ${KEVIN_ID}`])
    // Archived before "Archived Kevin." was said, so recorded before it.
    expect(h.record.at(-2)?.content).toMatch(/^ARCHIVED \{Kevin:/)
    expect(h.record.at(-1)?.content).toContain('Archived Kevin.')
    // No longer watched: its stopping says nothing.
    h.setState(KEVIN_ID, 'working')
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
  })

  it('retracts a misdirected message: Escape first, then the correction', async () => {
    const h = harness({
      replies: [reply([{ from: 'control', text: 'Done.' }], [
        { tool: 'interrupt', agent: SALLY },
        { tool: 'send', agent: SALLY, message: 'Please disregard my last message; it was sent to you by mistake.' },
      ])],
    })
    await h.receptionist.hear('no, that was meant for Kevin, take it back from Sally', 'spoken')
    await flush()
    expect(h.wire).toEqual([`escape ${SALLY_ID}`, `send ${SALLY_ID} Please disregard my last message; it was sent to you by mistake.`])
  })

  it('says "Told" when the model sent something and said nothing', async () => {
    const h = harness({ replies: [reply([], [{ tool: 'send', agent: KEVIN, message: 'Commit, please.' }])] })
    await h.receptionist.hear('tell Kevin to commit', 'spoken')
    await flush()
    expect(h.spoken[0].content).toEqual([{ text: 'Told Kevin.', voice: RECEPTIONIST_VOICE }])
  })

  it('starts a new agent in a directory, and watches for its first answer', async () => {
    const h = harness({
      replies: [
        reply([], [
          { tool: 'spawn', under: DIR, title: 'shorter answers', prompt: 'Make Control answer in one sentence.' },
        ]),
        () => reply([{ from: 'control', text: `Started {${SALLY}}.` }]),
        (turn) => {
          expect(turn.prompt).toContain('EVENTS')
          return reply([{ from: 'control', text: 'The new agent finished.' }])
        },
      ],
    })
    await h.receptionist.hear('yes, start a new agent for that', 'spoken')
    await flush()
    expect(h.wire).toEqual([`spawn ${DIR_ID} shorter answers: Make Control answer in one sentence.`])
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('starts a new agent under a title, and says the directory it runs in', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'spawn', under: `[${TITLE}]`, title: 'fleet work', prompt: 'Tidy the fleet.' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/spawn started \{Kevin:[-\w]+\} "fleet work" under title "Fleet", running in \/Users\/me\/spaceterm\./)
          return reply([{ from: 'control', text: `Started {Kevin:${SALLY}} under Fleet.` }])
        },
      ],
    })
    await h.receptionist.hear('start one under Fleet', 'spoken')
    await flush()
    expect(h.wire).toEqual([`spawn ${TITLE_ID} fleet work: Tidy the fleet.`])
  })

  it('starts a new agent under anything the user could: an agent, a note, or the root', async () => {
    const h = harness({
      replies: [
        reply([], [
          { tool: 'spawn', under: `{${KEVIN}}`, title: 'helper', prompt: 'Help Kevin.' },
          { tool: 'spawn', under: NOTE, title: 'notes', prompt: 'Act on the notes.' },
          { tool: 'spawn', under: 'root', title: 'loose', prompt: 'Something new.' },
        ]),
        (turn) => {
          expect(turn.prompt).toMatch(new RegExp(`"helper" under \\{${KEVIN}\\} agent "water sim", running in /Users/me/spaceterm\\.`))
          expect(turn.prompt).toContain('"notes" under note "Design notes", running in /Users/me/spaceterm.')
          expect(turn.prompt).toContain('"loose" under the top level of the canvas, running in /Users/me/spaceterm.')
          return reply([{ from: 'control', text: 'Started three.' }])
        },
      ],
    })
    await h.receptionist.hear('start three', 'spoken')
    await flush()
    expect(h.wire).toEqual([
      `spawn ${KEVIN_ID} helper: Help Kevin.`,
      `spawn ${NOTE_ID} notes: Act on the notes.`,
      'spawn root loose: Something new.',
    ])
  })

  it('refuses to spawn under something that is not on the canvas, before anything runs', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'spawn', under: 'node-nowhere-at-all', title: 'lost', prompt: 'Go nowhere.' }]),
        (turn) => {
          expect(turn.prompt).toContain('"node-nowhere-at-all" (in spawn) is not root, a live agent\'s token, or a node\'s handle.')
          return reply([{ from: 'control', text: 'Where should it go?' }])
        },
      ],
    })
    await h.receptionist.hear('start one over there', 'spoken')
    await flush()
    expect(h.wire).toEqual([])
  })

  it('names an agent it starts at once, and is told the name before it confirms', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'spawn', under: DIR, title: 'login page', prompt: 'Fix the login page.' }]),
        (turn) => {
          // Within the same turn: the result comes back before anything is said.
          // The fake spawns onto Sally's node, so the new handle is hers with a suffix.
          expect(turn.prompt).toMatch(new RegExp(`spawn started \\{Kevin:${SALLY}[-\\w]*\\} "login page" under directory /Users/me/spaceterm\\. It is called Kevin\\.`))
          return reply([{ from: 'control', text: `Started {Kevin:${SALLY}} in the spaceterm directory.` }])
        },
      ],
    })
    await h.receptionist.hear('start one on the login page', 'spoken')
    await flush()
    expect(h.assigned.get(SALLY_ID)?.name).toBe('Kevin')
    expect(h.turns).toHaveLength(2)
    expect(said(h)).toEqual([JSON.stringify([{ text: 'Started Kevin in the spaceterm directory.', voice: RECEPTIONIST_VOICE }])])
    // The record says who was started, for recall.
    expect(h.record.some(message => message.content.startsWith(`STARTED {Kevin:${SALLY}`) && message.content.endsWith(' under directory /Users/me/spaceterm: Fix the login page.'))).toBe(true)
  })

  it('is told of an agent it started even when the user talks before its result is sent', async () => {
    let talkOver: () => void = () => {}
    const h = harness({
      replies: [
        // The lookup beside it runs after the spawn: the user talks while it does.
        reply([], [
          { tool: 'spawn', under: DIR, title: 'login page', prompt: 'Fix the login page.' },
          { tool: 'find_agent', query: 'the login page' },
        ]),
        (turn) => {
          expect(turn.prompt).toMatch(new RegExp(`Your last actions: spawn started \\{Kevin:${SALLY}[-\\w]*\\}`))
          return reply([{ from: 'control', text: 'Yes.' }])
        },
      ],
      findAgents: async () => { talkOver(); return { hits: [], noneProbability: 1 } },
    })
    talkOver = () => { void h.receptionist.hear('actually, is it running?', 'spoken') }
    await h.receptionist.hear('start one on the login page', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('starts a new agent with the name it was given, in a voice of that gender', async () => {
    const h = harness({
      replies: [
        reply([], [
          { tool: 'spawn', under: DIR, title: 'login page', prompt: 'Fix the login page.', name: 'Bob', gender: 'masculine' },
        ]),
        (turn) => {
          // The fake spawns onto Sally's node, so the new handle is hers with a suffix.
          expect(turn.prompt).toMatch(new RegExp(`spawn started \\{Bob:${SALLY}[-\\w]*\\} "login page" under directory /Users/me/spaceterm\\. It is called Bob\\.`))
          return reply([{ from: 'control', text: `Started {Bob:${SALLY}} on the login page.` }])
        },
      ],
    })
    await h.receptionist.hear('start an agent called Bob on the login page', 'spoken')
    await flush()
    expect(h.assigned.get(SALLY_ID)).toEqual({ name: 'Bob', voice: 'am_adam', gender: 'masculine' })
    expect(h.turns).toHaveLength(2)
    expect(said(h)[0]).toContain('Started Bob on the login page.')
  })

  it('renames an agent of the other gender into a voice to match, and is told its new token', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is now Ruth.` }], [
          { tool: 'rename_agent', agent: KEVIN, name: 'Ruth', gender: 'feminine' },
        ]),
        (turn) => {
          expect(turn.prompt).toContain(`rename_agent named it Ruth, in a new feminine voice to match: {Kevin:${KEVIN}} ("water sim") is now {Ruth:${KEVIN}}`)
          return reply([{ from: `{Ruth:${KEVIN}}`, text: 'Volume is conserved now.' }])
        },
      ],
    })
    h.assigned.set(KEVIN_ID, { name: 'Kevin', voice: 'am_michael', gender: 'masculine' })
    await h.receptionist.hear('call Kevin Ruth from now on', 'spoken')
    await flush()
    expect(h.spoken[0].content).toEqual([{ text: 'Kevin is now Ruth.', voice: RECEPTIONIST_VOICE }])
    await h.receptionist.hear('what did she do?', 'spoken')
    await flush()
    expect(h.spoken[1].content).toEqual([{ text: 'Ruth here. Volume is conserved now.', voice: 'af_bella' }])
    expect(h.wire).toEqual([])
  })

  it('speaks a nameless agent in the name and voice its rename gives it, never a name it was given first', async () => {
    const h = harness({
      replies: [
        reply([
          { from: 'control', text: 'It is now Ruth.' },
          { from: `{${KEVIN}}`, text: 'Volume is conserved now.' },
        ], [
          { tool: 'rename_agent', agent: KEVIN, name: 'Ruth', gender: 'feminine' },
        ]),
      ],
    })
    await h.receptionist.hear('name the water sim agent and tell me what it said', 'spoken')
    await flush()
    expect(h.spoken[0].content).toEqual([
      { text: 'It is now Ruth.', voice: RECEPTIONIST_VOICE },
      { text: 'Ruth here. Volume is conserved now.', voice: 'af_bella' },
    ])
    expect(h.record.find(message => message.content.startsWith('RENAMED'))?.content).toBe(`RENAMED {${KEVIN}} ("water sim"): now {Ruth:${KEVIN}}`)
    expect(h.record.some(message => message.content.includes('Kevin'))).toBe(false)
  })

  it('keeps the voice of an agent renamed to a name of the same gender, and retitles it', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is now Jim, on the fluids.` }], [
          { tool: 'rename_agent', agent: KEVIN, name: 'Jim', gender: 'masculine', title: 'fluids' },
        ]),
        (turn) => {
          expect(turn.prompt).toContain(`rename_agent named it Jim and titled it "fluids": {Kevin:${KEVIN}} ("water sim") is now {Jim:${KEVIN}}`)
          return reply([{ from: 'control', text: 'Yes.' }])
        },
      ],
    })
    h.assigned.set(KEVIN_ID, { name: 'Kevin', voice: 'am_michael', gender: 'masculine' })
    await h.receptionist.hear('rename Kevin to Jim, and call it fluids', 'spoken')
    await flush()
    expect(h.assigned.get(KEVIN_ID)).toEqual({ name: 'Jim', voice: 'am_michael', gender: 'masculine' })
    expect(h.wire).toEqual([`retitle ${KEVIN_ID} fluids`])
    await h.receptionist.hear('done?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('refuses a reply that gives an agent a name another agent has, before anything is said or done', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is on the water simulation.` }]),
        reply([{ from: 'control', text: `{${SALLY}} is now Kevin.` }], [
          { tool: 'rename_agent', agent: SALLY, name: 'kevin', gender: 'masculine' },
        ]),
        (turn) => {
          expect(turn.prompt).toContain('NOTHING WAS DONE AND NOTHING YOU SAID WAS SPOKEN.')
          expect(turn.prompt).toContain(`"kevin" (in rename_agent) cannot be given: that is, or sounds like, the name of {Kevin:${KEVIN}}`)
          return reply([{ from: 'control', text: 'Kevin is taken. What else should I call it?' }])
        },
      ],
    })
    await h.receptionist.hear('what is Kevin doing?', 'spoken')
    await flush()
    await h.receptionist.hear('call the login agent Kevin', 'spoken')
    await flush()
    expect(said(h).some(text => text.includes('is now Kevin'))).toBe(false)
    expect(h.assigned.get(SALLY_ID)).toBeUndefined()
    expect(said(h).at(-1)).toContain('Kevin is taken')
  })

  it('recalls from the full record what the session may have compacted away', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Noted the bananas.' }]),
        reply([{ from: 'control', text: 'Let me look back.' }], [{ tool: 'recall', search: 'bananas' }]),
        (turn) => {
          expect(turn.prompt).toContain('recall "bananas"')
          expect(turn.prompt).toContain('remember the bananas')
          expect(turn.prompt).toContain('Noted the bananas')
          return reply([{ from: 'control', text: 'You mentioned bananas.' }])
        },
      ],
    })
    await h.receptionist.hear('remember the bananas', 'spoken')
    await flush()
    await h.receptionist.hear('what did I say about bananas?', 'spoken')
    await flush()
    expect(said(h).some(text => text.includes('Let me look back'))).toBe(true)
  })

  it('refuses a miscopied handle before anything runs or is spoken, and suggests the real one', async () => {
    const typo = KEVIN.slice(0, -1) + (KEVIN.endsWith('x') ? 'y' : 'x')
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Sent to {${typo}}.` }], [{ tool: 'send', agent: typo, message: 'Commit, please.' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/^NOTHING WAS DONE AND NOTHING YOU SAID WAS SPOKEN\./)
          expect(turn.prompt).toContain(`"${typo}" (in send) is not a live agent's token, name or handle. Did you mean {${KEVIN}}`)
          return reply([{ from: 'control', text: `Sent to {${KEVIN}}.` }], [{ tool: 'send', agent: KEVIN, message: 'Commit, please.' }])
        },
      ],
    })
    await h.receptionist.hear('tell Kevin to commit', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} Commit, please.`])
    expect(h.spoken.map(entry => entry.content)).toEqual([[{ text: 'Sent to Kevin.', voice: RECEPTIONIST_VOICE }]])
  })

  it('catches a miscopied handle in what it would say, too', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: '{not-a-handle} finished.' }]),
        (turn) => {
          expect(turn.prompt).toContain('"not-a-handle" (in what you said) is not a live agent\'s token, name or handle.')
          return reply([{ from: 'control', text: `{${KEVIN}} finished.` }])
        },
      ],
    })
    await h.receptionist.hear('who finished?', 'spoken')
    await flush()
    expect(h.spoken.map(entry => entry.content)).toEqual([[{ text: 'Kevin finished.', voice: RECEPTIONIST_VOICE }]])
  })

  it('tells the model the name an agent was given as it was spoken of', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} finished.` }]),
        (turn) => {
          // Its list_agents said "no name yet"; without this it would deny knowing Kevin.
          expect(turn.prompt).toContain(`NOTE: {${KEVIN}}, which had no name, has been given one: it is now {Kevin:${KEVIN}}, and the user hears and sees it as Kevin.`)
          return reply([{ from: 'control', text: `{Kevin:${KEVIN}} is done.` }])
        },
        (turn) => {
          expect(turn.prompt).not.toContain('has been given one')
          return reply([{ from: 'control', text: 'Yes.' }])
        },
      ],
    })
    await h.receptionist.hear('who finished?', 'spoken')
    await flush()
    expect(h.spoken.map(entry => entry.content)[0]).toEqual([{ text: 'Kevin finished.', voice: RECEPTIONIST_VOICE }])
    await h.receptionist.hear('tell me about Kevin', 'spoken')
    await flush()
    await h.receptionist.hear('really?', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(3)
  })

  it('tells the model which agent each action reached, with the next message', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Sent to {${KEVIN}}.` }], [{ tool: 'send', agent: KEVIN, message: 'Commit, please.' }, { tool: 'monitor', agent: SALLY }]),
        (turn) => {
          expect(turn.prompt).toContain(`Your last actions: send delivered to {Kevin:${KEVIN}} ("water sim")`)
          expect(turn.prompt).toContain(`monitor is watching {Sally:${SALLY}} ("login page")`)
          return reply([{ from: 'control', text: 'Done.' }])
        },
      ],
    })
    await h.receptionist.hear('tell Kevin to commit and watch the login one', 'spoken')
    await flush()
    await h.receptionist.hear('ok', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('takes a live agent\'s name wherever a handle goes', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is on the water sim.` }]),
        reply([{ from: 'control', text: 'Sent to {Kevin}.' }, { from: 'kevin', text: 'Volume is conserved.' }], [{ tool: 'send', agent: 'Kevin', message: 'Commit, please.' }]),
      ],
    })
    await h.receptionist.hear('who is on the water sim?', 'spoken')
    await flush()
    await h.receptionist.hear('tell him to commit', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} Commit, please.`])
    expect(h.spoken[1].content).toEqual([
      { text: 'Sent to Kevin.', voice: RECEPTIONIST_VOICE },
      { text: 'Kevin here. Volume is conserved.', voice: 'am_michael' },
    ])
  })

  it('shows a named agent as one token, name and handle, in lists, results, events and read headers', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Watching {${KEVIN}}.` }], [{ tool: 'monitor', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain(`monitor is watching {Kevin:${KEVIN}} ("water sim")`)
          expect(turn.prompt).toContain(`{Kevin:${KEVIN}} is now stopped`)
          return reply([], [{ tool: 'list_agents' }, { tool: 'read', agent: KEVIN }])
        },
        (turn) => {
          expect(turn.prompt).toContain(`{Kevin:${KEVIN}}: water sim`)
          expect(turn.prompt).toContain(`{${SALLY}} (no name yet): login page`)
          expect(turn.prompt).toContain(`read {Kevin:${KEVIN}}:`)
          // Never the handle and the name side by side, which is what the model copied.
          expect(turn.prompt).not.toContain(`${KEVIN}] Kevin`)
          return reply([{ from: 'control', text: `{Kevin:${KEVIN}} is done.` }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(said(h).at(-1)).toContain('Kevin is done.')
  })

  it('takes the full token wherever an agent goes, braces or not, and speaks the name once', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is on the water sim.` }]),
        reply(
          [{ from: 'control', text: `Sent to {Kevin:${KEVIN}}.` }, { from: `{Kevin:${KEVIN}}`, text: 'Volume is conserved.' }],
          [{ tool: 'send', agent: `{Kevin:${KEVIN}}`, message: 'Commit, please.' }, { tool: 'monitor', agent: `Kevin:${KEVIN}` }],
        ),
      ],
    })
    await h.receptionist.hear('who is on the water sim?', 'spoken')
    await flush()
    await h.receptionist.hear('tell him to commit', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} Commit, please.`])
    expect(h.spoken[1].content).toEqual([
      { text: 'Sent to Kevin.', voice: RECEPTIONIST_VOICE },
      { text: 'Kevin here. Volume is conserved.', voice: 'am_michael' },
    ])
  })

  it('lets the handle decide when the name in a token is wrong: the real name is spoken, and the model told', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is on the water sim.` }]),
        reply([{ from: 'control', text: `Sent to {Kevn:${KEVIN}}.` }], [{ tool: 'send', agent: `Kevn:${KEVIN}`, message: 'Commit, please.' }]),
        (turn) => {
          expect(turn.prompt).toContain(`you wrote {Kevn:${KEVIN}}, but ${KEVIN} is {Kevin:${KEVIN}}`)
          return reply([{ from: 'control', text: 'Okay.' }])
        },
      ],
    })
    await h.receptionist.hear('who is on the water sim?', 'spoken')
    await flush()
    await h.receptionist.hear('tell him to commit', 'spoken')
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} Commit, please.`])
    expect(said(h)[1]).toBe(JSON.stringify([{ text: 'Sent to Kevin.', voice: RECEPTIONIST_VOICE }]))
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('refuses a token whose handle is no agent\'s, even when the name in front is right', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is here.` }]),
        reply([{ from: 'control', text: 'Watching {Kevin:not-a-handle}.' }], [{ tool: 'monitor', agent: 'Kevin:not-a-handle' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/^NOTHING WAS DONE/)
          expect(turn.prompt).toContain(`"Kevin:not-a-handle" (in monitor) is not a live agent's token, name or handle. Did you mean {Kevin:${KEVIN}}`)
          return reply([{ from: 'control', text: `Watching {Kevin:${KEVIN}}.` }], [{ tool: 'monitor', agent: `Kevin:${KEVIN}` }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('who is around?', 'spoken')
    await flush()
    await h.receptionist.hear('watch kevin', 'spoken')
    await flush()
    expect(said(h).at(-1)).toBe(JSON.stringify([{ text: 'Watching Kevin.', voice: RECEPTIONIST_VOICE }]))
  })

  it('suggests the real name for a misheard one', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `{${KEVIN}} is here.` }]),
        reply([{ from: 'control', text: 'Asking {Kevn}.' }], [{ tool: 'monitor', agent: 'Kevn' }]),
        (turn) => {
          expect(turn.prompt).toContain(`"Kevn" (in monitor) is not a live agent's token, name or handle. Did you mean {Kevin:${KEVIN}} ("water sim")?`)
          return reply([{ from: 'control', text: 'Watching {Kevin}.' }], [{ tool: 'monitor', agent: 'Kevin' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('who is around?', 'spoken')
    await flush()
    await h.receptionist.hear('watch kevin', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('says what the user is looking at: an agent by handle, anything else for what it is', async () => {
    const view = { x: -500, y: -300, width: 1000, height: 600 }
    const h = harness({
      userView: () => ({
        view,
        nodes: [
          { nodeId: SALLY_ID, type: 'terminal', label: 'login page', distance: 0, inView: true },
          { nodeId: NOTE_ID, type: 'markdown', label: 'Design notes', distance: 120, inView: true },
          { nodeId: SHELL_ID, type: 'terminal', label: 'zsh', distance: 9_000, inView: false },
        ],
      }),
      replies: [
        reply([{ from: 'control', text: 'Let me see.' }], [{ tool: 'nearby' }]),
        (turn) => {
          expect(turn.prompt).toContain(`under the middle of the screen: {${SALLY}} ("login page"), an agent, working`)
          expect(turn.prompt).toContain(`on screen: [${NOTE}] a note "Design notes"`)
          expect(turn.prompt).toContain(`off screen, about 9 screens away: [${SHELL}] a terminal "zsh", not an agent you can act on`)
          return reply([{ from: 'control', text: `That's {${SALLY}}.` }])
        },
      ],
    })
    await h.receptionist.hear('what is this one doing?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('moves the camera only with force_user_camera: to an agent, a directory, or a node from nearby', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `Here is {${KEVIN}}.` }], [{ tool: 'force_user_camera', target: KEVIN }]),
        reply([{ from: 'control', text: 'There.' }], [{ tool: 'force_user_camera', target: DIR }, { tool: 'force_user_camera', target: NOTE }]),
        (turn) => {
          expect(turn.prompt).toContain(`force_user_camera took the user to [${DIR}]`)
          return reply([{ from: 'control', text: 'Done.' }])
        },
      ],
    })
    await h.receptionist.hear('take me to Kevin', 'spoken')
    await flush()
    expect(h.focused).toEqual([KEVIN_ID])
    await h.receptionist.hear('show me the spaceterm directory, then the design notes', 'spoken')
    await flush()
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.focused).toEqual([KEVIN_ID, DIR_ID, NOTE_ID])
  })

  it('runs earwig\'s commands that change the music before speaking, and tells the model what Earwig did', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Paused.' }], [{ tool: 'earwig', args: 'pause' }]),
        (turn) => {
          expect(turn.prompt).toContain('earwig pause: Paused')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    await h.receptionist.hear('pause the music', 'spoken')
    await flush()
    expect(h.wire).toEqual(['earwig pause'])
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('reads the device volume as a lookup, and sets it as an action told to the model next time', async () => {
    const h = harness({
      deviceVolume: (set) => set === undefined ? 'device_volume: the phone\'s system volume (Phone) is 60%.' : `device_volume set the phone's system volume (Phone) to ${set}%.`,
      replies: [
        reply([], [{ tool: 'device_volume' }]),
        (turn) => {
          expect(turn.prompt).toContain('device_volume: the phone\'s system volume (Phone) is 60%.')
          return reply([{ from: 'control', text: 'Your phone is at 60 percent.' }])
        },
        reply([{ from: 'control', text: 'Phone\'s at 30 percent.' }], [{ tool: 'device_volume', set: 30 }]),
        (turn) => {
          expect(turn.prompt).toContain('device_volume set the phone\'s system volume (Phone) to 30%.')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    await h.receptionist.hear('how loud is my phone?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    await h.receptionist.hear('set it to 30', 'spoken')
    await flush()
    expect(h.wire).toEqual(['volume', 'volume 30'])
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(4)
  })

  it('hands the model mini-stats\' readings for mac_stats, as a lookup', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'mac_stats' }]),
        (turn) => {
          expect(turn.prompt).toContain('Disk (Macintosh HD): 372 GB free of 995 GB, 37% remaining')
          return reply([{ from: 'control', text: 'The disk has 372 gigabytes free.' }])
        },
      ],
    })
    await h.receptionist.hear('how much disk space is left?', 'spoken')
    await flush()
    expect(h.wire).toEqual(['mini-stats'])
    expect(h.turns).toHaveLength(2)
  })

  it('hands the model the Mac\'s clock for current_time, as a lookup, and says when it fails', async () => {
    const h = harness({
      currentTime: 'Sunday, November 15, 2026, 12:27 PM, in the Mac\'s time zone, America/Vancouver (MST, UTC-07:00)',
      replies: [
        reply([], [{ tool: 'current_time' }]),
        (turn) => {
          expect(turn.prompt).toContain('current_time (the Mac\'s clock): Sunday, November 15, 2026, 12:27 PM, in the Mac\'s time zone, America/Vancouver (MST, UTC-07:00)')
          return reply([{ from: 'control', text: 'It is twenty-seven past twelve.' }])
        },
      ],
    })
    await h.receptionist.hear('what time is it?', 'spoken')
    await flush()
    expect(h.wire).toEqual(['date'])
    expect(h.turns).toHaveLength(2)

    const failing = harness({
      currentTime: new Error('could not run date: ENOENT'),
      replies: [
        reply([], [{ tool: 'current_time' }]),
        (turn) => {
          expect(turn.prompt).toContain('current_time failed: could not run date: ENOENT')
          return reply([{ from: 'control', text: 'I could not read the clock.' }])
        },
      ],
    })
    await failing.receptionist.hear('what day is it?', 'spoken')
    await flush()
    expect(failing.turns).toHaveLength(2)
  })

  it('hands the JSON from ai-spend to the model for agent_usage, as a lookup, and says when it fails', async () => {
    const h = harness({
      agentUsage: '{"omittedAccounts":["Claude: Spare"],"providers":[{"id":"claude","account":"Personal"}]}',
      replies: [
        reply([], [{ tool: 'agent_usage' }]),
        (turn) => {
          expect(turn.prompt).toContain('agent_usage (AI Spend Tracker\'s latest readings, from ai-spend):\n{"omittedAccounts":["Claude: Spare"],"providers":[{"id":"claude","account":"Personal"}]}')
          return reply([{ from: 'control', text: 'Your personal Claude week is at 77 percent.' }])
        },
      ],
    })
    await h.receptionist.hear('how is my Claude usage?', 'spoken')
    await flush()
    expect(h.wire).toEqual(['ai-spend'])
    expect(h.turns).toHaveLength(2)

    const failing = harness({
      agentUsage: new Error('ai-spend: AI Spend Tracker.app not found'),
      replies: [
        reply([], [{ tool: 'agent_usage' }]),
        (turn) => {
          expect(turn.prompt).toContain('agent_usage failed: ai-spend: AI Spend Tracker.app not found')
          return reply([{ from: 'control', text: 'I could not read your usage.' }])
        },
      ],
    })
    await failing.receptionist.hear('what are my agents costing?', 'spoken')
    await flush()
    expect(failing.turns).toHaveLength(2)
  })

  it('runs an earwig status as a silent lookup, handing the model what is playing before it answers', async () => {
    const h = harness({
      earwig: 'Paused on the Mac: "Plaza" by Lyst, 1:02 of 3:40, Earwig volume 60%',
      replies: [
        reply([], [{ tool: 'earwig', args: 'status' }]),
        (turn) => {
          expect(turn.prompt).toContain('earwig status: Paused on the Mac: "Plaza" by Lyst, 1:02 of 3:40, Earwig volume 60%')
          return reply([{ from: 'control', text: 'Plaza by Lyst, paused on the Mac.' }])
        },
      ],
    })
    await h.receptionist.hear('what song is this?', 'spoken')
    await flush()
    expect(h.wire).toEqual(['earwig status'])
    expect(h.turns).toHaveLength(2)
  })

  it('refuses a camera target that is nothing, before anything moves', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Going there.' }], [{ tool: 'force_user_camera', target: 'node-nowhere-at-all' }]),
        (turn) => {
          expect(turn.prompt).toContain('"node-nowhere-at-all" (in force_user_camera) is not a live agent, or a node from list_nodes or nearby')
          return reply([{ from: 'control', text: 'I could not find that.' }])
        },
      ],
    })
    await h.receptionist.hear('take me there', 'spoken')
    await flush()
    expect(h.focused).toEqual([])
  })

  it('says so when no screen has reported where it is looking', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'nearby' }]),
        (turn) => {
          expect(turn.prompt).toContain('where the user is looking is unknown')
          return reply([{ from: 'control', text: 'Which one do you mean?' }])
        },
      ],
    })
    await h.receptionist.hear('what is this one doing?', 'spoken')
    await flush()
  })
})

describe('Receptionist: a turn ended while background work keeps the agent busy', () => {
  /** Waits that end at once, except a tentative stop's hold, which ends when `release` is called. */
  function heldTentativeStops() {
    const holds: Array<() => void> = []
    return {
      sleep: (ms: number) => ms === TENTATIVE_STOP_HOLD_MS ? new Promise<void>((resolve) => { holds.push(resolve) }) : Promise.resolve(),
      release: () => { for (const resolve of holds.splice(0)) resolve() },
    }
  }
  const watchSally = reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }])
  const SALLY_AT_A_TOOL: Record<string, TranscriptMessage[]> = {
    '/t/sally.jsonl': [
      { role: 'assistant', text: 'Starting the listener.' },
      { role: 'assistant', text: '[agent tool activity, not speech] Ran: python3 listener.py' },
    ],
  }
  /** Sally, watched, ends a turn with a subagent still running. */
  async function sallyEndsATurn(h: ReturnType<typeof harness>, holds: ReturnType<typeof heldTentativeStops>) {
    h.setState(SALLY_ID, 'working_background')
    h.receptionist.agentTurnEnded(SALLY_ID)
    holds.release()
    await flush()
  }

  it('tells a message judged to be news, each turn it ends, and keeps watching when Control says nothing', async () => {
    // Ivy, as it happened: an orchestrator with a subagent running for the
    // whole session answered Control with her next finding, and was never told.
    const holds = heldTentativeStops()
    const judged: string[] = []
    const h = harness({
      sleep: holds.sleep,
      judgeTurnEnd: async (message) => { judged.push(message); return 0.9 },
      replies: [
        watchSally,
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now possibly done'))
          expect(turn.prompt).toContain('It last said: Working on the login form validation.')
          // Not worth saying: its last words say it is still at work.
          return reply([], [])
        },
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now possibly done'))
          return reply([{ from: 'control', text: `{${SALLY}} has news.` }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    await sallyEndsATurn(h, holds)
    expect(judged).toEqual(['Working on the login form validation.'])
    expect(h.turns).toHaveLength(2)
    // Its next turn, woken by its subagent, is judged afresh.
    h.setState(SALLY_ID, 'working')
    await sallyEndsATurn(h, holds)
    expect(judged).toHaveLength(2)
    expect(h.turns).toHaveLength(3)
    // Told, the watch is used up: a later turn is not judged.
    h.setState(SALLY_ID, 'working')
    await sallyEndsATurn(h, holds)
    expect(judged).toHaveLength(2)
  })

  it('says nothing of a message judged to be progress, and keeps watching for the real stop', async () => {
    const holds = heldTentativeStops()
    const h = harness({
      sleep: holds.sleep,
      judgeTurnEnd: async () => 0.3,
      replies: [
        watchSally,
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          return reply([{ from: 'control', text: `{${SALLY}} has finished.` }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    await sallyEndsATurn(h, holds)
    expect(h.turns).toHaveLength(1)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('judges nothing while the agent\'s last act is a tool call, not a final message', async () => {
    const holds = heldTentativeStops()
    let judged = 0
    const h = harness({ sleep: holds.sleep, judgeTurnEnd: async () => { judged++; return 1 }, transcripts: SALLY_AT_A_TOOL, replies: [watchSally] })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    await sallyEndsATurn(h, holds)
    expect(judged).toBe(0)
    expect(h.turns).toHaveLength(1)
  })

  it('judges nothing when the agent wakes within the hold, as a monitor\'s ping wakes it', async () => {
    const holds = heldTentativeStops()
    let judged = 0
    const h = harness({ sleep: holds.sleep, judgeTurnEnd: async () => { judged++; return 1 }, replies: [watchSally] })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'working_background')
    h.receptionist.agentTurnEnded(SALLY_ID)
    h.setState(SALLY_ID, 'working')
    holds.release()
    await flush()
    expect(judged).toBe(0)
  })

  it('judges nothing of an agent it is not watching', async () => {
    const holds = heldTentativeStops()
    let judged = 0
    const h = harness({ sleep: holds.sleep, judgeTurnEnd: async () => { judged++; return 1 }, replies: [] })
    await sallyEndsATurn(h, holds)
    expect(judged).toBe(0)
    expect(h.turns).toHaveLength(0)
  })

  it('says nothing when Jev cannot judge', async () => {
    const holds = heldTentativeStops()
    const h = harness({ sleep: holds.sleep, replies: [watchSally] })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    await sallyEndsATurn(h, holds)
    expect(h.turns).toHaveLength(1)
  })
})

describe('Receptionist: watching an agent until the user is told', () => {
  /** Waits that end at once, except a stop's hold, which ends when `release` is called. */
  function heldStops() {
    const holds: Array<() => void> = []
    return {
      sleep: (ms: number) => ms === STOP_HOLD_MS ? new Promise<void>((resolve) => { holds.push(resolve) }) : Promise.resolve(),
      release: () => { for (const resolve of holds.splice(0)) resolve() },
    }
  }

  it('does not take the end of the turn a send was queued behind for the answer to it', async () => {
    // Logan, as it happened: sent a second message while still at work on the
    // first, it stopped for 48 ms between the two, and that stop was reported
    // as its answer. Control said nothing of it, and the real answer went untold.
    const stops = heldStops()
    const h = harness({
      sleep: stops.sleep,
      replies: [
        reply([{ from: 'control', text: `Sent to {${SALLY}}.` }], [{ tool: 'send', agent: SALLY, message: 'Also the buttons.' }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          return reply([{ from: 'control', text: `{${SALLY}} is done.` }])
        },
      ],
    })
    await h.receptionist.hear('tell Sally to do the buttons too', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    h.setState(SALLY_ID, 'working')
    stops.release()
    await flush()
    expect(h.turns).toHaveLength(1)
    // Its real answer holds, and is told.
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(1)
    stops.release()
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('keeps watching an agent whose stop it said nothing about, and says so every turn', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        // Not worth saying: still waiting on something.
        reply([], []),
        (turn) => {
          expect(turn.prompt).toMatch(new RegExp(`WATCHING \\(told when each next stops\\): \\{\\w+:${SALLY}\\}\\.`))
          return reply([{ from: 'control', text: 'Nothing new.' }])
        },
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          return reply([{ from: 'control', text: `{${SALLY}} has finished.` }])
        },
        (turn) => {
          // Told, the watch is over.
          expect(turn.prompt).not.toContain('WATCHING')
          return reply([{ from: 'control', text: 'Nothing new.' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    await h.receptionist.hear('anything new?', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(4)
    await h.receptionist.hear('anything new?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(5)
  })

  it('tells a stop it passed over while answering the user in a turn of its own, not at a next stop that never comes', async () => {
    // Henry, as it happened: his stop came with the user's words, Control
    // answered the words and said nothing of him, and he was watched for a
    // next stop. Waiting on the user, he never stopped again, and was never told.
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          expect(turn.prompt).toMatch(/THE USER SAYS: what about Leon/)
          return reply([{ from: 'control', text: 'Leon is still working.' }])
        },
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          expect(turn.prompt).not.toMatch(/THE USER SAYS/)
          return reply([{ from: 'control', text: `{${SALLY}} finished the login form.` }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.receptionist.userSpeaking(true)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    const heard = h.receptionist.hear('what about Leon', 'spoken')
    h.receptionist.userSpeaking(false)
    await heard
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(h.traces.map(trace => `${trace.what}: ${trace.text}`)).toContainEqual(expect.stringMatching(
      new RegExp(`^requeued: Said nothing of \\{\\w+:${SALLY}\\}'s stop while answering you`)))
    // Not left to a watch for a stop that would never come.
    expect(h.traces.map(trace => trace.text)).not.toContainEqual(expect.stringMatching(/watched again/))
  })

  it('stops watching an agent whose stop it set aside on the backlog', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        reply([], [{ tool: 'backlog_add', item: `{${SALLY}} finished the login form.` }]),
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  describe('across a server restart', () => {
    const sendTo = (agent: string) => reply([{ from: 'control', text: `Sent to {${agent}}.` }], [{ tool: 'send', agent, message: 'Commit it.' }])
    // Names are the registry's, on disk; each fake server here starts without them.
    const toldOf = (agent: string): Script => (turn) => {
      expect(turn.prompt).toMatch(new RegExp(`\\{(\\w+:)?${agent}\\} is now stopped`))
      return reply([{ from: 'control', text: `{${agent}} is done.` }])
    }

    it('still tells of the stop of an agent sent a message before it', async () => {
      // Dean, as it happened: sent a message at work, the server restarted
      // a minute later, and when Dean stopped nothing was watching for it.
      const world = agentWorld()
      const watchStore = memoryStore()
      const before = harness({ world, watchStore, replies: [sendTo(SALLY)] })
      await before.receptionist.hear('tell Sally to commit', 'spoken')
      await flush()
      const after = harness({ world, watchStore, replies: [toldOf(SALLY)] })
      after.receptionist.resumeWatches()
      await flush()
      expect(after.turns).toHaveLength(0)
      after.setState(SALLY_ID, 'stopped')
      await flush()
      expect(after.turns).toHaveLength(1)
    })

    it('tells of a stop that came while the server was down', async () => {
      const world = agentWorld()
      const watchStore = memoryStore()
      const before = harness({ world, watchStore, replies: [sendTo(KEVIN)] })
      await before.receptionist.hear('tell Kevin to commit', 'spoken')
      await flush()
      changeState(world, KEVIN_ID, 'working')
      changeState(world, KEVIN_ID, 'stopped')
      const after = harness({ world, watchStore, replies: [toldOf(KEVIN)] })
      after.receptionist.resumeWatches()
      await flush()
      expect(after.turns).toHaveLength(1)
    })

    it('does not take a stopped agent that has not started on the message yet for one that answered', async () => {
      const world = agentWorld()
      const watchStore = memoryStore()
      const before = harness({ world, watchStore, replies: [sendTo(KEVIN)] })
      await before.receptionist.hear('tell Kevin to commit', 'spoken')
      await flush()
      const after = harness({ world, watchStore, replies: [toldOf(KEVIN)] })
      after.receptionist.resumeWatches()
      await flush()
      expect(after.turns).toHaveLength(0)
      after.setState(KEVIN_ID, 'working')
      after.setState(KEVIN_ID, 'stopped')
      await flush()
      expect(after.turns).toHaveLength(1)
    })

    it('forgets a watch once the user has been told', async () => {
      const world = agentWorld()
      const watchStore = memoryStore()
      const before = harness({ world, watchStore, replies: [sendTo(SALLY), toldOf(SALLY)] })
      await before.receptionist.hear('tell Sally to commit', 'spoken')
      await flush()
      before.setState(SALLY_ID, 'stopped')
      await flush()
      changeState(world, SALLY_ID, 'working')
      changeState(world, SALLY_ID, 'stopped')
      const after = harness({ world, watchStore, replies: [] })
      after.receptionist.resumeWatches()
      await flush()
      expect(after.turns).toHaveLength(0)
    })
  })

  it('stops watching an agent the user takes over, and tells the model', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' themselves, so you are no longer watching it.'))
          expect(turn.prompt).not.toContain('WATCHING')
          return reply([{ from: 'control', text: 'Nothing new.' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.receptionist.userTookOver(SALLY_ID)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(1)
    await h.receptionist.hear('anything new?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })
})

describe('Receptionist: the back burner', () => {
  /** Waits that end at once, except the wait for an agent to be forgotten, which ends when `forget` is called. */
  function heldForgetting() {
    const waits: Array<() => void> = []
    return {
      sleep: (ms: number) => ms > STOP_HOLD_MS ? new Promise<void>((resolve) => { waits.push(resolve) }) : Promise.resolve(),
      forget: () => { for (const resolve of waits.splice(0)) resolve() },
      get waiting() { return waits.length },
    }
  }
  const monitorSally = reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }])

  it('sets an agent the user took over aside once it sits stopped without them, and says nothing meanwhile', async () => {
    const wait = heldForgetting()
    const h = harness({ sleep: wait.sleep, replies: [monitorSally] })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.receptionist.userTookOver(SALLY_ID)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(1)
    expect(h.backlog.size).toBe(0)
    wait.forget()
    await flush()
    expect(h.turns).toHaveLength(1)
    expect(h.backlog.all().map(item => item.text)).toEqual([expect.stringMatching(namedToken(SALLY, ' may have been forgotten'))])
    expect(h.backlog.all()[0]!.agents).toEqual([SALLY_ID])
  })

  it('tells the model the agent is on the back burner when it takes it over', async () => {
    const h = harness({
      sleep: heldForgetting().sleep,
      replies: [
        monitorSally,
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' themselves, so you are no longer watching it. They are working with it directly'))
          return reply([{ from: 'control', text: 'Nothing new.' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.receptionist.userTookOver(SALLY_ID)
    await h.receptionist.hear('anything new?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('starts the wait over each time the user types into it again', async () => {
    const wait = heldForgetting()
    const h = harness({ sleep: wait.sleep, replies: [monitorSally] })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.receptionist.userTookOver(SALLY_ID)
    h.setState(SALLY_ID, 'stopped')
    h.receptionist.userTookOver(SALLY_ID)
    h.setState(SALLY_ID, 'working')
    wait.forget()
    await flush()
    expect(h.backlog.size).toBe(0)
  })

  it('puts an agent whose watch fired a moment ago on the back burner too', async () => {
    const wait = heldForgetting()
    const h = harness({
      sleep: wait.sleep,
      replies: [monitorSally, reply([{ from: 'control', text: `{${SALLY}} is done.` }])],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    h.receptionist.userTookOver(SALLY_ID)
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    wait.forget()
    await flush()
    expect(h.backlog.size).toBe(1)
  })

  it('leaves alone an agent Control never had in hand', async () => {
    const wait = heldForgetting()
    const h = harness({ sleep: wait.sleep, replies: [] })
    h.receptionist.userTookOver(SALLY_ID)
    h.setState(SALLY_ID, 'stopped')
    wait.forget()
    await flush()
    expect(h.backlog.size).toBe(0)
    expect(wait.waiting).toBe(0)
  })

  it('takes it off the back burner when Control watches it again, or it ends', async () => {
    const wait = heldForgetting()
    const h = harness({
      sleep: wait.sleep,
      replies: [monitorSally, monitorSally],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.receptionist.userTookOver(SALLY_ID)
    await h.receptionist.hear('watch Sally again', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'waiting_permission')
    wait.forget()
    await flush()
    // Watched: its stop is news, not something forgotten.
    expect(h.backlog.size).toBe(0)

    const ended = harness({ sleep: wait.sleep, replies: [monitorSally] })
    await ended.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    ended.receptionist.userTookOver(SALLY_ID)
    ended.setState(SALLY_ID, 'stopped')
    ended.end(SALLY_ID)
    wait.forget()
    await flush()
    expect(ended.backlog.size).toBe(0)
    expect(ended.turns).toHaveLength(1)
  })

  it('keeps the back burner across a server restart', async () => {
    const world = agentWorld()
    const burnerStore = memoryStore()
    const before = harness({ world, burnerStore, sleep: heldForgetting().sleep, replies: [monitorSally] })
    await before.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    before.receptionist.userTookOver(SALLY_ID)
    // It stops while no server is looking.
    changeState(world, SALLY_ID, 'stopped')
    const waits: number[] = []
    const after = harness({ world, burnerStore, sleep: async (ms) => { waits.push(ms) }, replies: [] })
    after.receptionist.resumeWatches()
    await flush()
    expect(waits.some(ms => ms > FORGOTTEN_MS - 60_000 && ms <= FORGOTTEN_MS)).toBe(true)
    expect(after.backlog.size).toBe(1)
  })
})

describe('Receptionist across a server restart mid-reply', () => {
  const HEARD = 'Kevin is done. Kevin here. The sol'.length
  /** Speech that plays until it is dropped, and is then found to have got `HEARD` characters in. */
  function playingUntilDropped(): SpeechBackend {
    let dropped: (() => void) | undefined
    const stopped = new Promise<void>((resolve) => { dropped = resolve })
    return {
      speak: async () => ({ status: 202, body: { id: 'job-1', state: 'in_progress', playback_state: 'speaking', version: 1 } }),
      status: async (id) => {
        await stopped
        return { status: 200, body: { id, state: 'cancelled_by_client', character_offset: HEARD, version: 2 } }
      },
      drop: async (id) => {
        dropped?.()
        return { status: 200, body: { id, state: 'cancelled_by_client', character_offset: HEARD, version: 2 } }
      },
    }
  }
  const kevinIsDone = reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }])

  it('marks a reply a restart cut off, and tells the next server how much was heard', async () => {
    const carryStore = memoryStore()
    const before = harness({ carryStore, speech: playingUntilDropped(), replies: [kevinIsDone] })
    await before.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    await before.receptionist.shutdown()
    const replyAt = before.record.findIndex(message => message.content.includes('The solver works'))
    // The user was not cut off by their own doing: the rest waits for them, unread.
    expect(before.heardMarks).toEqual([{ replyAt, parts: ['Kevin is done.'.length, 'Kevin here. The '.length], unread: true }])
    const after = harness({
      carryStore,
      replies: [(turn) => {
        expect(turn.prompt).toContain(`${RESTARTED_MID_REPLY} Your last reply was cut off before the user heard all of it. They heard only: "Kevin is done. Kevin here. The *INTERRUPTED*"`)
        return reply([{ from: 'control', text: 'Where was I.' }])
      }],
    })
    await after.receptionist.hear('go on', 'spoken')
    await flush()
    expect(after.turns).toHaveLength(1)
  })

  it('tells the next server a reply may have been cut off when the last one crashed mid-reply', async () => {
    const carryStore = memoryStore()
    const before = harness({ carryStore, speech: playingUntilDropped(), replies: [kevinIsDone] })
    await before.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const after = harness({
      carryStore,
      replies: [(turn) => {
        expect(turn.prompt).toContain(CRASHED_MID_REPLY)
        return reply([{ from: 'control', text: 'Where was I.' }])
      }],
    })
    await after.receptionist.hear('go on', 'spoken')
    await flush()
    expect(after.turns).toHaveLength(1)
  })

  it('says nothing of a reply that was heard to the end', async () => {
    const carryStore = memoryStore()
    const before = harness({ carryStore, replies: [kevinIsDone] })
    await before.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    await before.receptionist.shutdown()
    expect(before.heardMarks).toEqual([])
    const after = harness({
      carryStore,
      replies: [(turn) => {
        expect(turn.prompt).not.toContain(RESTARTED_MID_REPLY)
        expect(turn.prompt).not.toContain(CRASHED_MID_REPLY)
        expect(turn.prompt).not.toContain('cut off')
        return reply([{ from: 'control', text: 'Hi.' }])
      }],
    })
    await after.receptionist.hear('hello', 'spoken')
    await flush()
    expect(after.turns).toHaveLength(1)
  })
})

describe('Receptionist: agents it started, and agents that end', () => {
  it('hears from an agent it started at its next stop only, as after a send', async () => {
    const h = harness({
      replies: [
        reply([], [
          { tool: 'spawn', under: DIR, title: 'tidy', prompt: 'Tidy the imports.' },
        ]),
        (turn) => {
          expect(turn.prompt).toContain('It is now watched for its next stop')
          return reply([{ from: 'control', text: `Started {${SALLY}}.` }])
        },
        (turn) => {
          expect(turn.prompt).toContain('is now stopped')
          return reply([{ from: 'control', text: `{${SALLY}} tidied them.` }])
        },
      ],
    })
    h.setState(SALLY_ID, 'stopped')
    await h.receptionist.hear('start one to tidy the imports', 'spoken')
    await flush()
    // A stop on the way in — before it has worked on its prompt — is not its answer.
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(3)
    // Told, the monitor was used up: neither a later stop nor its end is told.
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    h.end(SALLY_ID)
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('is told when an agent it started ends itself, and can still read what it said', async () => {
    const h = harness({
      replies: [
        reply([], [
          { tool: 'spawn', under: DIR, title: 'login page', prompt: 'Fix the login page.' },
        ]),
        () => reply([{ from: 'control', text: `Started {${SALLY}}.` }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' has ended: its session closed, and its surface went into the archive'))
          expect(turn.prompt).toContain('It last said: Working on the login form validation.')
          return reply([], [{ tool: 'read', agent: SALLY }])
        },
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ':'))
          expect(turn.prompt).toContain('This agent has ended and its cache is unknown, so ask_agent cannot reach it: answer from its transcript')
          expect(turn.prompt).toContain('Fix the login page.')
          return reply([{ from: 'control', text: 'The login agent finished and closed itself.' }])
        },
      ],
    })
    await h.receptionist.hear('start one on the login page', 'spoken')
    await flush()
    h.end(SALLY_ID)
    await flush()
    expect(h.turns).toHaveLength(4)
    expect(said(h).some(text => text.includes('closed itself'))).toBe(true)
  })

  it('is told when a monitored agent ends, and only once, even with its last stop still unsaid', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain(`{Kevin:${KEVIN}} has ended`)
          expect(turn.prompt).not.toContain('is now stopped')
          return reply([{ from: 'control', text: 'Kevin has ended.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    // Stopped and ended in one breath, while the user was talking: one event, the end.
    h.receptionist.userSpeaking(true)
    h.setState(KEVIN_ID, 'stopped')
    h.end(KEVIN_ID)
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('says nothing when an agent nobody watched ends', async () => {
    const h = harness({ replies: [] })
    h.end(KEVIN_ID)
    await flush()
    expect(h.turns).toHaveLength(0)
  })

  describe('asking an ended agent', () => {
    const watchAndEnd = async (h: ReturnType<typeof harness>) => {
      h.setState(KEVIN_ID, 'working')
      await h.receptionist.hear('tell me when Kevin is done', 'spoken')
      await flush()
      h.end(KEVIN_ID)
      await flush()
    }

    it('says in the ended news that a warm one can still be asked', async () => {
      const h = harness({
        kevinCacheWarmUntil: Date.now() + 30 * 60_000,
        replies: [
          reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
          (turn) => {
            expect(turn.prompt).toContain('has ended')
            expect(turn.prompt).toMatch(/its cache is warm for 30 minutes more \(38k tokens\), so ask_agent can still ask it without bringing it back/)
            return reply([])
          },
        ],
      })
      await watchAndEnd(h)
      expect(h.turns).toHaveLength(2)
    })

    it('asks a warm one from its cache, without bringing it back', async () => {
      const h = harness({
        kevinCacheWarmUntil: Date.now() + 30 * 60_000,
        replies: [
          reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
          reply([]),
          reply([], [{ tool: 'ask_agent', agent: `Kevin:${KEVIN}`, question: 'How many litres?' }]),
          (turn) => {
            expect(turn.prompt).toContain(`ask_agent asked {Kevin:${KEVIN}}, which has ended, from its still-warm cache`)
            return reply([])
          },
          (turn) => {
            expect(turn.prompt).toContain('answered: It was 42 litres exactly.')
            expect(turn.prompt).toContain('this agent has ended and is still archived')
            return reply([{ from: 'control', text: 'Kevin said it was 42 litres exactly.' }])
          },
        ],
      })
      await watchAndEnd(h)
      await h.receptionist.hear('ask Kevin how many litres', 'spoken')
      await flush()
      expect(h.endedQuestions).toEqual([
        { claudeSessionId: 'kevin-session', prompt: sideQuestionPrompt(FINAL_UPDATE_QUESTION) },
        { claudeSessionId: 'kevin-session', prompt: sideQuestionPrompt('How many litres?') },
      ])
      expect(h.sideQuestions).toEqual([])
      expect(h.wire).toEqual([])
      expect(h.notices).toEqual(['Control asked Kevin: 38.3k cached, 1.5k new'])
    })

    describe('its final update', () => {
      const committed = async (): Promise<EndedAnswer> => ({ result: { ok: true, text: 'I updated the rules file, committed it and pushed.' } })
      /** What a self-terminate leaves: the instruction, then tool calls and nothing said. */
      const silentEnd = {
        '/t/kevin.jsonl': [
          { role: 'assistant' as const, text: 'Volume is conserved now; I measured 42 litres in the big tank.' },
          { role: 'user' as const, text: 'Update the rules file, then commit, push and self-terminate.' },
          { role: 'assistant' as const, text: '[agent tool activity, not speech] 2 calls: Bash, self_terminate.\n- Bash: git commit && git push\n- self_terminate' },
        ],
      }

      it('asks a warm one what it got done as it ends, and tells its end with the answer', async () => {
        const h = harness({
          kevinCacheWarmUntil: Date.now() + 30 * 60_000,
          askEnded: committed,
          transcripts: silentEnd,
          replies: [
            reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
            (turn) => {
              expect(turn.prompt).toMatch(namedToken(KEVIN, ' has ended: its session closed, and its surface went into the archive'))
              expect(turn.prompt).toContain('a copy of it answered: I updated the rules file, committed it and pushed.')
              expect(turn.prompt).toContain('this agent has ended and is still archived')
              expect(turn.prompt).not.toContain(ENDED_UNKNOWN)
              return reply([{ from: 'control', text: 'Kevin committed and pushed the rules update, then ended.' }])
            },
          ],
        })
        await watchAndEnd(h)
        expect(h.endedQuestions).toEqual([{ claudeSessionId: 'kevin-session', prompt: sideQuestionPrompt(FINAL_UPDATE_QUESTION) }])
        expect(h.turns).toHaveLength(2)
        expect(h.wire).toEqual([])
      })

      it('holds the end until the answer comes', async () => {
        let answer: (value: EndedAnswer) => void = () => {}
        const h = harness({
          kevinCacheWarmUntil: Date.now() + 30 * 60_000,
          askEnded: () => new Promise<EndedAnswer>((resolve) => { answer = resolve }),
          replies: [
            reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
            (turn) => {
              expect(turn.prompt).toContain('a copy of it answered: I updated the rules file, committed it and pushed.')
              return reply([])
            },
          ],
        })
        await watchAndEnd(h)
        expect(h.turns).toHaveLength(1)
        answer(await committed())
        await flush()
        expect(h.turns).toHaveLength(2)
      })

      it('tells a cold one\'s end with what it was last asked, and how to find out whether it did it', async () => {
        const h = harness({
          kevinCacheWarmUntil: Date.now() - 60_000,
          transcripts: silentEnd,
          replies: [
            reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
            (turn) => {
              expect(turn.prompt).toContain('It was last asked: "Update the rules file, then commit, push and self-terminate.". It wrote nothing after that.')
              expect(turn.prompt).toContain(ENDED_UNKNOWN)
              expect(turn.prompt).not.toContain('a copy of it answered')
              return reply([])
            },
          ],
        })
        await watchAndEnd(h)
        expect(h.endedQuestions).toEqual([])
        expect(h.turns).toHaveLength(2)
      })

      it('tells the end without an answer when asking fails', async () => {
        const h = harness({
          kevinCacheWarmUntil: Date.now() + 30 * 60_000,
          askEnded: async () => ({ result: { ok: false, reason: 'timeout' } }),
          replies: [
            reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
            (turn) => {
              expect(turn.prompt).toMatch(namedToken(KEVIN, ' has ended'))
              expect(turn.prompt).toContain('It last said: Volume is conserved now')
              expect(turn.prompt).toContain(ENDED_UNKNOWN)
              return reply([])
            },
          ],
        })
        await watchAndEnd(h)
        expect(h.turns).toHaveLength(2)
      })

      it('asks again after a restart, and tells the end with the answer', async () => {
        const world = agentWorld()
        const newsStore = memoryStore()
        const endedStore = memoryStore()
        const warm = Date.now() + 30 * 60_000
        const before = harness({
          world, newsStore, endedStore, kevinCacheWarmUntil: warm,
          askEnded: () => new Promise<EndedAnswer>(() => {}),
          replies: [reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }])],
        })
        await watchAndEnd(before)
        expect(before.turns).toHaveLength(1)

        const after = harness({
          world, newsStore, endedStore, kevinCacheWarmUntil: warm,
          askEnded: committed,
          replies: [(turn) => {
            expect(turn.prompt).toContain('has ended')
            expect(turn.prompt).toContain('a copy of it answered: I updated the rules file, committed it and pushed.')
            return reply([])
          }],
        })
        after.receptionist.resumeWatches()
        await flush()
        expect(after.endedQuestions).toEqual([{ claudeSessionId: 'kevin-session', prompt: sideQuestionPrompt(FINAL_UPDATE_QUESTION) }])
        expect(after.turns).toHaveLength(1)
      })
    })

    it('does not ask a cold one, and says unarchiving it needs the user', async () => {
      const h = harness({
        kevinCacheWarmUntil: Date.now() - 60_000,
        replies: [
          reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
          reply([]),
          reply([], [{ tool: 'ask_agent', agent: `Kevin:${KEVIN}`, question: 'How many litres?' }]),
          (turn) => {
            expect(turn.prompt).toContain(`ask_agent did not ask {Kevin:${KEVIN}}: This agent has ended and its cache is cold`)
            expect(turn.prompt).toContain('which only the user can agree to')
            return reply([{ from: 'control', text: 'Kevin has ended; I can bring him back if you like.' }])
          },
        ],
      })
      await watchAndEnd(h)
      await h.receptionist.hear('ask Kevin how many litres', 'spoken')
      await flush()
      expect(h.endedQuestions).toEqual([])
      expect(h.wire).toEqual([])
    })

    it('says in a read whether it can still be asked', async () => {
      const h = harness({
        kevinCacheWarmUntil: Date.now() + 10 * 60_000,
        replies: [
          reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
          reply([]),
          reply([], [{ tool: 'read', agent: `Kevin:${KEVIN}` }]),
          (turn) => {
            expect(turn.prompt).toContain('so ask_agent can still ask it without bringing it back')
            return reply([{ from: 'control', text: 'Kevin finished.' }])
          },
        ],
      })
      await watchAndEnd(h)
      await h.receptionist.hear('what did Kevin say?', 'spoken')
      await flush()
    })
  })

  it('tells the user on their return what they missed, though the server restarted while they were away', async () => {
    const world = agentWorld()
    const newsStore = memoryStore()
    const before = harness({
      world, newsStore,
      replies: [
        reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: SALLY }]),
        // Told while nobody could hear: acted on, said nothing.
        reply([]),
      ],
    })
    await before.receptionist.hear('tell me when Sally is done', 'spoken')
    await flush()
    before.receptionist.setListener(undefined)
    before.setState(SALLY_ID, 'stopped')
    await flush()
    expect(before.turns).toHaveLength(2)

    // A new server, which the user's device has already reconnected to.
    const after = harness({
      world, newsStore,
      replies: [(turn) => {
        expect(turn.prompt).toContain('THE USER IS BACK')
        expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
        return reply([{ from: 'control', text: 'Sally finished while you were away.' }])
      }],
    })
    after.receptionist.resumeWatches()
    await flush()
    expect(after.turns).toHaveLength(1)
    expect(said(after).at(-1)).toContain('Sally finished while you were away.')
  })

  it('answers words the last server took but never answered', async () => {
    const world = agentWorld()
    const newsStore = memoryStore()
    // The model is still writing its answer when the server goes.
    const before = harness({ world, newsStore, replies: [() => new Promise<string>(() => {})] })
    void before.receptionist.hear('how is the water sim going?', 'spoken')
    await flush()
    expect(before.turns).toHaveLength(1)

    const after = harness({
      world, newsStore,
      replies: [(turn) => {
        expect(turn.prompt).toContain('The server restarted before you answered what the user last said')
        expect(turn.prompt).toContain('how is the water sim going?')
        return reply([{ from: 'control', text: 'Kevin conserved the volume.' }])
      }],
    })
    after.receptionist.resumeWatches()
    await flush()
    expect(after.turns).toHaveLength(1)
  })

  it('asks again a side question the last server never had answered', async () => {
    const world = agentWorld()
    const newsStore = memoryStore()
    const before = harness({
      world, newsStore,
      // The answer was on its way when the server went.
      askAgent: () => new Promise<SideQuestionResult>(() => {}),
      replies: [reply([{ from: 'control', text: `I'll ask {${KEVIN}}.` }], [{ tool: 'ask_agent', agent: KEVIN, question: 'How many litres?' }])],
    })
    await before.receptionist.hear('ask Kevin how many litres', 'spoken')
    await flush()
    expect(before.sideQuestions).toHaveLength(1)

    const after = harness({
      world, newsStore,
      replies: [(turn) => {
        expect(turn.prompt).toContain('was asked "How many litres?" and answered: It was 42 litres exactly.')
        return reply([{ from: KEVIN, text: 'It was 42 litres exactly.' }])
      }],
    })
    after.receptionist.resumeWatches()
    await flush()
    expect(after.sideQuestions).toEqual([{ nodeId: KEVIN_ID, prompt: sideQuestionPrompt('How many litres?') }])
    expect(after.turns).toHaveLength(1)
    // Answered: a third server has nothing to ask.
    const third = harness({ world, newsStore, replies: [] })
    third.receptionist.resumeWatches()
    await flush()
    expect(third.sideQuestions).toHaveLength(0)
  })

  it('says a side question failed when the agent it was for is gone after the restart', async () => {
    const world = agentWorld()
    const newsStore = memoryStore()
    const before = harness({
      world, newsStore,
      askAgent: () => new Promise<SideQuestionResult>(() => {}),
      replies: [reply([{ from: 'control', text: `I'll ask {${KEVIN}}.` }], [{ tool: 'ask_agent', agent: KEVIN, question: 'How many litres?' }])],
    })
    await before.receptionist.hear('ask Kevin how many litres', 'spoken')
    await flush()
    world.gone.add(KEVIN_ID)

    const after = harness({
      world, newsStore,
      replies: [(turn) => {
        expect(turn.prompt).toContain('"How many litres?" failed: the server restarted while it was being asked, and the agent can no longer be asked')
        return reply([{ from: 'control', text: 'I lost the answer from Kevin.' }])
      }],
    })
    after.receptionist.resumeWatches()
    await flush()
    expect(after.sideQuestions).toHaveLength(0)
    expect(after.turns).toHaveLength(1)
  })

  describe('news in a turn that fails', () => {
    const watched = async (h: ReturnType<typeof harness>) => {
      await h.receptionist.hear('tell me when Sally is done', 'spoken')
      await flush()
      h.setState(SALLY_ID, 'stopped')
      await flush()
    }
    it('is told by a later turn', async () => {
      let failed = 0
      const h = harness({
        failWhen: (turn) => turn.prompt.includes('is now stopped') && failed++ === 0,
        replies: [
          reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: SALLY }]),
          (turn) => {
            expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
            return reply([{ from: SALLY, text: 'The login page is done.' }])
          },
        ],
      })
      await watched(h)
      expect(failed).toBe(2)
      expect(h.turns).toHaveLength(2)
      expect(said(h).at(-1)).toContain('The login page is done.')
    })

    it('is set down where the user can see it once it has failed every try', async () => {
      let failed = 0
      const h = harness({
        failWhen: (turn) => turn.prompt.includes('is now stopped') && ++failed > 0,
        replies: [reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: SALLY }])],
      })
      await watched(h)
      expect(failed).toBe(MAX_TURN_RETRIES + 1)
      expect(h.notices.at(-1)).toMatch(/^Control could not take in this news: /)
      expect(h.traces.some(trace => trace.what === 'failed' && trace.text.startsWith(`Gave up on news after ${MAX_TURN_RETRIES + 1} failed turns`))).toBe(true)
    })
  })

  it('tells news the last server caught but never got to tell', async () => {
    const world = agentWorld()
    const watchStore = memoryStore()
    const newsStore = memoryStore()
    const before = harness({ world, watchStore, newsStore, replies: [reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }])] })
    changeState(world, KEVIN_ID, 'working')
    before.receptionist.agentStateChanged(KEVIN_ID, 'working')
    await before.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    // The user is talking, so the news waits; then the server goes.
    before.receptionist.userSpeaking(true)
    before.end(KEVIN_ID)
    await flush()
    expect(before.turns).toHaveLength(1)

    const after = harness({
      world, watchStore, newsStore,
      replies: [(turn) => {
        expect(turn.prompt).toMatch(/\{Kevin:[a-z]+-[a-z]+\} has ended/)
        return reply([{ from: 'control', text: 'Kevin has ended.' }])
      }],
    })
    after.receptionist.resumeWatches()
    await flush()
    expect(after.turns).toHaveLength(1)
    // Told: a third server has nothing to tell.
    const third = harness({ world, watchStore, newsStore, replies: [] })
    third.receptionist.resumeWatches()
    await flush()
    expect(third.turns).toHaveLength(0)
  })

  it('still reads and brings back an agent that ended before the server restarted', async () => {
    const world = agentWorld()
    const endedStore = memoryStore()
    const before = harness({
      world, endedStore,
      replies: [reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]), reply([])],
    })
    changeState(world, KEVIN_ID, 'working')
    before.receptionist.agentStateChanged(KEVIN_ID, 'working')
    await before.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    before.end(KEVIN_ID)
    await flush()

    // A new server: nothing in memory, the same archive and the same files.
    const after = harness({
      world, endedStore,
      replies: [
        reply([], [{ tool: 'read', agent: `Kevin:${KEVIN}` }]),
        (turn) => {
          expect(turn.prompt).toContain(`read {Kevin:${KEVIN}}:`)
          expect(turn.prompt).toContain('This agent has ended')
          expect(turn.prompt).toContain('42 litres in the big tank')
          return reply([{ from: 'control', text: 'Kevin measured 42 litres.' }])
        },
        reply([{ from: 'control', text: 'Bringing Kevin back.' }], [{ tool: 'unarchive_agent', agent: `Kevin:${KEVIN}` }]),
        (turn) => {
          expect(turn.prompt).toContain(`unarchive_agent brought back {Kevin:${KEVIN}} ("water sim"): it is live again`)
          return reply([{ from: 'control', text: 'Kevin is back.' }])
        },
      ],
    })
    // The names outlive the server too (names.json); this fake keeps them per harness.
    after.assigned.set(KEVIN_ID, before.assigned.get(KEVIN_ID)!)
    await after.receptionist.hear('what did Kevin say?', 'spoken')
    await flush()
    await after.receptionist.hear('bring Kevin back', 'spoken')
    await flush()
    expect(after.wire).toEqual([`unarchive ${KEVIN_ID}`])
    // Back, and so no longer among the ended, on disk as in memory.
    expect(new EndedAgents({ store: endedStore }).get(KEVIN_ID)).toBeUndefined()
  })

  it('refuses an ended agent for anything but read, ask_agent and unarchive_agent', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
        reply([], []),
        reply([{ from: 'control', text: `Sent to {Kevin:${KEVIN}}.` }], [{ tool: 'send', agent: `Kevin:${KEVIN}`, message: 'Carry on.' }]),
        (turn) => {
          expect(turn.prompt).toContain(`"Kevin:${KEVIN}" (in send) is no longer live: only read, ask_agent and unarchive_agent take it`)
          return reply([{ from: 'control', text: 'Kevin has ended; I can bring him back.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    h.end(KEVIN_ID)
    await flush()
    await h.receptionist.hear('tell Kevin to carry on', 'spoken')
    await flush()
    expect(h.wire).toEqual([])
  })

  it('brings an ended agent back with unarchive_agent, after which it is live again', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
        reply([], []),
        reply([{ from: 'control', text: 'Bringing Kevin back.' }], [{ tool: 'unarchive_agent', agent: `Kevin:${KEVIN}` }]),
        (turn) => {
          expect(turn.prompt).toContain(`unarchive_agent brought back {Kevin:${KEVIN}} ("water sim"): it is live again`)
          return reply([{ from: 'control', text: `Sent to {Kevin:${KEVIN}}.` }], [{ tool: 'send', agent: `Kevin:${KEVIN}`, message: 'Carry on.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    h.end(KEVIN_ID)
    await flush()
    await h.receptionist.hear('bring Kevin back', 'spoken')
    await flush()
    await h.receptionist.hear('tell him to carry on', 'spoken')
    await flush()
    expect(h.wire).toEqual([`unarchive ${KEVIN_ID}`, `send ${KEVIN_ID} Carry on.`])
    expect(h.record.some(message => message.content === `UNARCHIVED {Kevin:${KEVIN}}`)).toBe(true)
  })

  it('brings back an agent it archived itself, by name', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Watching.' }], [{ tool: 'monitor', agent: KEVIN }]),
        reply([{ from: 'control', text: 'Archived Kevin.' }], [{ tool: 'archive_agent', agent: KEVIN }]),
        reply([{ from: 'control', text: 'Bringing Kevin back.' }], [{ tool: 'unarchive_agent', agent: 'Kevin' }]),
        (turn) => {
          expect(turn.prompt).toContain('unarchive_agent brought back')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Kevin is done', 'spoken')
    await flush()
    await h.receptionist.hear('archive Kevin', 'spoken')
    await flush()
    await h.receptionist.hear('actually, bring Kevin back', 'spoken')
    await flush()
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.wire).toEqual([`archive ${KEVIN_ID}`, `unarchive ${KEVIN_ID}`])
  })

  it('says unarchive_agent changed nothing for an agent that is live', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Done.' }], [{ tool: 'unarchive_agent', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain('is live, not archived, so nothing changed')
          return reply([{ from: 'control', text: 'Kevin was never archived.' }])
        },
      ],
    })
    await h.receptionist.hear('unarchive Kevin', 'spoken')
    await flush()
    await h.receptionist.hear('ok', 'spoken')
    await flush()
    expect(h.wire).toEqual([])
  })
})

/**
 * Speech the test plays by hand, as Voice Operator reports it: `heard` moves
 * the voice on through the newest job, `end` finishes it or cuts it off.
 * Long polls wait for the next change, as `?since=` does.
 */
function handPlayed() {
  const spoken: SpeechContent[] = []
  const jobs = new Map<string, { status: Partial<SpeechStatus>; version: number; waiters: Array<() => void> }>()
  let count = 0
  const update = (id: string, status: Partial<SpeechStatus>): void => {
    const job = jobs.get(id)!
    job.status = { ...job.status, ...status }
    job.version++
    for (const wake of job.waiters.splice(0)) wake()
  }
  const newest = (): string => `job-${count}`
  const backend: SpeechBackend = {
    speak: async (content) => {
      spoken.push(content)
      const id = `job-${++count}`
      jobs.set(id, { status: { state: 'in_progress', playback_state: 'queued' }, version: 1, waiters: [] })
      return { status: 202, body: { id, state: 'in_progress', playback_state: 'queued', version: 1 } }
    },
    status: async (id, opts) => {
      const job = jobs.get(id)!
      if (opts?.since !== undefined && job.version <= opts.since && job.status.state === 'in_progress') {
        await new Promise<void>((resolve) => job.waiters.push(resolve))
      }
      return { status: 200, body: { id, ...job.status, version: job.version } }
    },
    drop: async (id) => {
      if (jobs.get(id)!.status.state === 'in_progress') update(id, { state: 'cancelled_by_client' })
      return { status: 410, body: { id, ...jobs.get(id)!.status } }
    },
  }
  return {
    backend, spoken,
    heard: (offset: number, id = newest()) => update(id, { playback_state: 'speaking', character_offset: offset }),
    /** The voice moves on without the job's change feed hearing of it, as Voice Operator's does within a sentence. */
    quietly: (offset: number, id = newest()) => { jobs.get(id)!.status.character_offset = offset },
    end: (state: Exclude<SpeechStatus['state'], 'in_progress'>, offset?: number, id = newest()) =>
      update(id, { state, ...(offset !== undefined ? { character_offset: offset } : {}) }),
  }
}

describe('Receptionist: the user starts talking over its words', () => {
  it('cuts a reply off where the user started, and carries on if nothing they said was for Control', async () => {
    const speech = handPlayed()
    const h = harness({
      speech: speech.backend,
      replies: [
        reply([{ from: 'control', text: 'Kevin finished the solver and every test passes.' }]),
        (turn) => {
          expect(turn.prompt).toContain('They heard only: "Kevin *INTERRUPTED*"')
          expect(turn.prompt).toContain("nothing they said was caught. Say in a few words that you hadn't finished")
          return reply([{ from: 'control', text: 'As I was saying, every test passes.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    speech.heard('Kevin finished'.length)
    await flush()
    h.receptionist.userSpeaking(true)
    await flush()
    // Struck out in the transcript the moment it stops, while they are still talking.
    const replyAt = h.record.findIndex(message => message.content.includes('Kevin finished'))
    expect(h.heardMarks).toEqual([{ replyAt, parts: ['Kevin '.length] }])
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.heardMarks).toHaveLength(1)
    expect(speech.spoken.at(-1)).toEqual([{ text: 'As I was saying, every test passes.', voice: RECEPTIONIST_VOICE }])
  })

  it('strikes out the rest the moment the phone stops it to dictate, before the words arrive', async () => {
    const speech = handPlayed()
    const h = harness({
      speech: speech.backend,
      replies: [
        reply([{ from: 'control', text: 'Kevin finished the solver and every test passes.' }]),
        (turn) => {
          expect(turn.prompt).toContain('They heard only: "Kevin *INTERRUPTED*"')
          expect(turn.prompt).toContain('THE USER SAYS: what about Sally?')
          return reply([{ from: 'control', text: 'Sally is still on the login page.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    speech.heard('Kevin finished'.length)
    await flush()
    // Hands-free, or a tap on the microphone: the phone stops Control first, then dictates.
    await h.receptionist.cancel()
    h.receptionist.userSpeaking(true)
    await flush()
    const replyAt = h.record.findIndex(message => message.content.includes('Kevin finished'))
    expect(h.heardMarks).toEqual([{ replyAt, parts: ['Kevin '.length] }])
    void h.receptionist.hear('what about Sally?', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.heardMarks).toHaveLength(1)
    expect(speech.spoken.at(-1)).toEqual([{ text: 'Sally is still on the login page.', voice: RECEPTIONIST_VOICE }])
  })

  it('tells the model how much it heard of what was said while looking things up', async () => {
    const speech = handPlayed()
    const h = harness({
      speech: speech.backend,
      replies: [
        reply([{ from: 'control', text: 'Let me check on Kevin for you.' }], [{ tool: 'read', agent: KEVIN }]),
        // The read's results go back, and the model is still answering them when the user talks.
        () => new Promise<string>(() => {}),
        (turn) => {
          expect(turn.prompt).toContain('The user cut off what you said while looking things up. They heard only: "Let me check"')
          expect(turn.prompt).toContain('THE USER SAYS: never mind')
          return reply([{ from: 'control', text: 'Okay.' }])
        },
      ],
    })
    // The read's results go back to the model, which the fake keeps waiting on.
    void h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    speech.heard('Let me check'.length)
    await flush()
    h.receptionist.userSpeaking(true)
    void h.receptionist.hear('never mind', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns.at(-1)?.prompt).toContain('never mind')
    // And struck out in the transcript from the word it was cut off in, as a reply is.
    const interimAt = h.record.findIndex(message => message.content.includes('Let me check on Kevin'))
    expect(h.heardMarks).toEqual([{ replyAt: interimAt, parts: ['Let me '.length] }])
  })

  it('counts what was heard of them from where the stop landed, not the last sentence the voice reported', async () => {
    const speech = handPlayed()
    const h = harness({
      speech: speech.backend,
      replies: [
        reply([{ from: 'control', text: 'Let me check on Kevin for you.' }], [{ tool: 'read', agent: KEVIN }]),
        () => new Promise<string>(() => {}),
        (turn) => {
          expect(turn.prompt).toContain('They heard only: "Let me check on Kevin"')
          return reply([{ from: 'control', text: 'Okay.' }])
        },
      ],
    })
    void h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    speech.heard(0)
    await flush()
    // Word by word within the sentence, which the change feed never says.
    speech.quietly('Let me check on Kevin'.length)
    h.receptionist.userSpeaking(true)
    void h.receptionist.hear('never mind', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns.at(-1)?.prompt).toContain('never mind')
  })
})

describe('Receptionist actions run before the words that report them', () => {
  /** "Sent to Kevin." with a send to Kevin written after it, then more words, then a send to Sally in "tools". */
  const sendBoth = JSON.stringify({
    say: [
      { from: 'control', text: `Sent to {${KEVIN}}.` },
      { tool: 'send', agent: KEVIN, message: 'Run the tests.' },
      { from: 'control', text: 'And Sally is still on the login page.' },
    ],
    tools: [{ tool: 'send', agent: SALLY, message: 'Push it.' }],
  })
  const toKevin = `send ${KEVIN_ID} Run the tests.`
  const toSally = `send ${SALLY_ID} Push it.`

  it('runs every action, wherever it was written, before a word is spoken', async () => {
    const speech = handPlayed()
    const h = harness({ speech: speech.backend, replies: [sendBoth] })
    let sentWhenSpoken: string[] | undefined
    const deliver = speech.backend.speak.bind(speech.backend)
    speech.backend.speak = (...args) => {
      sentWhenSpoken ??= [...h.wire]
      return deliver(...args)
    }
    await h.receptionist.hear('tell Kevin to run the tests and Sally to push', 'spoken')
    await flush()
    expect(sentWhenSpoken).toEqual([toKevin, toSally])
  })

  it('does not undo or report as not done what the user talked over', async () => {
    const speech = handPlayed()
    const h = harness({
      speech: speech.backend,
      replies: [
        sendBoth,
        (turn) => {
          expect(turn.prompt).not.toContain('NOT DONE')
          expect(turn.prompt).toContain('Your last actions:')
          return reply([{ from: 'control', text: 'Both went.' }])
        },
      ],
    })
    await h.receptionist.hear('tell Kevin to run the tests and Sally to push', 'spoken')
    await flush()
    speech.end('interrupted_by_user', 'Sent to Kev'.length)
    await flush()
    await h.receptionist.hear('did they both go?', 'spoken')
    await flush()
    expect(h.wire).toEqual([toKevin, toSally])
    expect(h.notDone).toEqual([])
  })

  it('acts on a monitor with nobody listening, without waiting for speech', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: `I'll tell {${SALLY}} when {${KEVIN}} is done.` }], [{ tool: 'monitor', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(KEVIN, ' is now stopped'))
          return reply([], [{ tool: 'send', agent: SALLY, message: 'Kevin says the solver is done.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('when Kevin finishes, tell Sally what he said', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(h.wire).toEqual([`send ${SALLY_ID} Kevin says the solver is done.`])
  })

  it('tells the model which actions never ran when its unprompted reply was dropped for the user talking', async () => {
    let releaseStale: ((text: string) => void) | undefined
    const h = harness({
      abortsLand: false,
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        () => new Promise<string>((resolve) => { releaseStale = resolve }),
        (turn) => {
          expect(turn.prompt).toContain('Your previous reply was never spoken')
          expect(turn.prompt).toContain(`so this action was not carried out: {"tool":"send","agent":"${KEVIN}","message":"Restart the daemon."}`)
          return reply([{ from: 'control', text: 'Sending it now.' }], [{ tool: 'send', agent: KEVIN, message: 'Restart the daemon.' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    h.receptionist.userSpeaking(true)
    releaseStale?.(reply([{ from: 'control', text: `Asked {${KEVIN}}.` }], [{ tool: 'send', agent: KEVIN, message: 'Restart the daemon.' }]))
    await flush()
    expect(h.wire).toEqual([])
    // Their words were for someone else: the events get their turn again, with the note.
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.wire).toEqual([`send ${KEVIN_ID} Restart the daemon.`])
    // And into the record for the transcript, struck out, as its line would read had it run.
    expect(h.notDone).toEqual([`SENT TO {${KEVIN}}: Restart the daemon.`])
  })
})

describe('Receptionist unarchive_agent', () => {
  it('brings the agent back before its words are said, waits until it is ready, and lets the next step send to it', async () => {
    const speech = handPlayed()
    const h = harness({
      speech: speech.backend,
      replies: [
        // Not live yet, so named in plain words.
        reply([{ from: 'control', text: 'Bringing Kevin back.' }], [{ tool: 'unarchive_agent', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain(`{${KEVIN}} ("water sim"): it is live again and ready`)
          return reply([{ from: 'control', text: `Sent to {${KEVIN}}.` }], [{ tool: 'send', agent: KEVIN, message: 'Restart the daemon.' }])
        },
      ],
    })
    h.end(KEVIN_ID)
    // Not awaited: the turn's speech is played by hand.
    void h.receptionist.hear('bring Kevin back and have him restart the daemon', 'spoken')
    await flush()
    // Neither step waited for its words.
    expect(h.turns).toHaveLength(2)
    expect(h.wire).toEqual([`unarchive ${KEVIN_ID}`, `send ${KEVIN_ID} Restart the daemon.`])
  })

  it('says so when the agent came back but did not say it was ready', async () => {
    const h = harness({
      unarchived: 'not-ready',
      replies: [
        reply([{ from: 'control', text: 'Bringing it back.' }], [{ tool: 'unarchive_agent', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toContain('has not said it is ready yet, so a message sent now may be lost')
          return reply([{ from: 'control', text: 'It is coming back.' }])
        },
      ],
    })
    h.end(KEVIN_ID)
    await h.receptionist.hear('bring Kevin back', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })
})

/** What is on the backlog, by id and text, with where each stands. */
const listed = (backlog: Backlog): string[] => backlog.all().map(item => `${item.id} ${item.text}${item.status ? ` (${item.status})` : ''}`)

describe('Receptionist backlog', () => {
  it('shows the whole list, with ids, on every turn while there is anything on it, and not after', async () => {
    const h = harness({
      backlog: ['Leon finished; the user has not heard its report.'],
      replies: [
        (turn) => {
          expect(turn.prompt).toContain('BACKLOG, 1 item, oldest first:\nb1: Leon finished; the user has not heard its report. (set aside 1 minute ago)')
          return reply([], [{ tool: 'backlog_next' }])
        },
        reply([{ from: 'control', text: 'Leon finished.' }]),
        (turn) => {
          expect(turn.prompt).toContain('b1: Leon finished; the user has not heard its report. (brought up; the topic in hand)')
          return reply([{ from: 'control', text: 'Sure.' }], [{ tool: 'backlog_done', ids: ['b1'] }])
        },
        (turn) => {
          expect(turn.prompt).not.toContain('BACKLOG')
          return reply([{ from: 'control', text: 'Hi.' }])
        },
      ],
    })
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    await h.receptionist.hear('ok, got it', 'spoken')
    await flush()
    await h.receptionist.hear('hello', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(4)
  })

  it('lists the whole backlog, in full, when Control asks', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.', 'Leon finished.'],
      replies: [
        reply([], [{ tool: 'backlog_list' }]),
        (turn) => {
          expect(turn.prompt).toContain('backlog_list: BACKLOG, 2 items, oldest first:\nb1: Dean asked two questions. (set aside 2 minutes ago)\nb2: Leon finished.')
          return reply([{ from: 'control', text: 'Two things.' }])
        },
      ],
    })
    await h.receptionist.hear('what is on your backlog?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('rewrites an item in place with newer news of the same thing', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.', `{${KEVIN}} is blocked on a permission.`],
      replies: [
        reply([], [{ tool: 'backlog_add', id: 'b2', item: `{${KEVIN}} is blocked again, on a second permission.` }]),
      ],
    })
    await h.receptionist.hear('anyway', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b1 Dean asked two questions.', `b2 {${KEVIN}} is blocked again, on a second permission.`])
    expect(h.backlog.all()[1].agents).toEqual([KEVIN_ID])
  })

  it('adds an item afresh when the one it would rewrite is gone, and says so', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.'],
      replies: [
        reply([], [{ tool: 'backlog_add', id: 'b7', item: 'Leon finished.' }, { tool: 'backlog_done', ids: ['b9'] }]),
        (turn) => {
          expect(turn.prompt).toContain('backlog_add could not rewrite b7: it is no longer on your backlog, so the item was added as b2.')
          expect(turn.prompt).toContain('backlog_done: b9 is not on your backlog')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    await h.receptionist.hear('anyway', 'spoken')
    await flush()
    await h.receptionist.hear('ok', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b1 Dean asked two questions.', 'b2 Leon finished.'])
  })

  it('closes an item that is no longer true', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.', 'Leon is blocked.'],
      replies: [reply([], [{ tool: 'backlog_done', ids: ['b2'] }])],
    })
    await h.receptionist.hear('anyway', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b1 Dean asked two questions.'])
  })

  it('sets something aside silently, in the same step, as neither an action nor a lookup', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        reply([], [{ tool: 'backlog_add', item: `{${SALLY}} finished the login page.` }]),
        (turn) => {
          expect(turn.prompt).toContain(`b1: {${SALLY}} finished the login page. (set aside just now)`)
          expect(turn.prompt).not.toContain('NOT DONE')
          expect(turn.prompt).not.toContain('Your last actions')
          return reply([{ from: 'control', text: 'Yes.' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    // One model step for the event: setting it aside cost no second one.
    expect(h.turns).toHaveLength(2)
    expect(h.spoken).toHaveLength(1)
    expect(h.backlog.all().map(item => item.text)).toEqual([`{${SALLY}} finished the login page.`])
    await h.receptionist.hear('right, so we agree?', 'spoken')
    await flush()
  })

  it('gives Control the item Jev picks, and keeps it as the topic in hand', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.', 'Leon finished the go-quiet follow-up.', 'Sally is stuck on an error.'],
      judgeBacklog: async (ctx) => {
        expect(ctx.items.map(item => item.text)).toHaveLength(3)
        expect(ctx.conversation).toContain('that settles it')
        return [0.1, 0.2, 0.7]
      },
      replies: [
        reply([], [{ tool: 'backlog_next' }]),
        (turn) => {
          expect(turn.prompt).toContain('backlog_next: b3: Sally is stuck on an error. (set aside 1 minute ago). 2 more items are waiting.')
          return reply([{ from: 'control', text: 'Sally is stuck. Two more things after that.' }])
        },
      ],
    })
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b1 Dean asked two questions.', 'b2 Leon finished the go-quiet follow-up.', 'b3 Sally is stuck on an error. (raised)'])
  })

  it('finishes what was in hand when the user asks what is next', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.', 'Leon finished.'],
      judgeBacklog: async () => [0.9, 0.1],
      replies: [
        reply([], [{ tool: 'backlog_next' }]),
        reply([{ from: 'control', text: 'Dean asked you two things.' }]),
        reply([], [{ tool: 'backlog_next' }]),
        reply([{ from: 'control', text: 'Leon finished.' }]),
      ],
    })
    await h.receptionist.hear('what is next?', 'spoken')
    await flush()
    await h.receptionist.hear('ok, and next?', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b2 Leon finished. (raised)'])
  })

  it('brings up the items Control picks itself when the user asks about them, raising them once heard', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.', 'Leon finished the go-quiet follow-up.', 'Sally is stuck on an error.'],
      judgeBacklog: async () => { throw new Error('Control picked these itself') },
      replies: [
        reply([{ from: 'control', text: 'Leon finished it, and Sally is stuck.' }], [{ tool: 'backlog_tell', ids: ['b2', 'b3'] }]),
      ],
    })
    await h.receptionist.hear('what happened with Leon and Sally?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(1)
    expect(listed(h.backlog)).toEqual(['b1 Dean asked two questions.', 'b2 Leon finished the go-quiet follow-up. (raised)', 'b3 Sally is stuck on an error. (raised)'])
  })

  it('puts back what Control picked to bring up if the reply goes unheard', async () => {
    let h: ReturnType<typeof harness> | undefined
    h = harness({
      abortsLand: false,
      backlog: ['Leon finished the go-quiet work.', 'Dean asked two questions.', 'Leon asked whether to restart the server.'],
      replies: [
        () => {
          h!.receptionist.userSpeaking(true)
          return reply([{ from: 'control', text: 'Two things from Leon.' }], [{ tool: 'backlog_tell', ids: ['b1', 'b3'] }])
        },
        reply([{ from: 'control', text: 'Go ahead.' }]),
      ],
    })
    void h.receptionist.hear('where are we with Leon?', 'spoken')
    await flush()
    // The user started talking before the reply was said: the turn stopped, and the items went back at once.
    expect(listed(h.backlog)).toEqual(['b1 Leon finished the go-quiet work.', 'b2 Dean asked two questions.', 'b3 Leon asked whether to restart the server.'])
    const answered = h.receptionist.hear('actually, wait', 'spoken')
    h.receptionist.userSpeaking(false)
    await answered
    await flush()
    expect(h.backlog.size).toBe(3)
  })

  it('puts off an item the user turned down, in its place, without adding it again', async () => {
    const h = harness({
      backlog: ['Ivy is waiting on the user.', 'Leon finished.'],
      judgeBacklog: async () => [0.9, 0.1],
      replies: [
        reply([], [{ tool: 'backlog_next' }]),
        reply([{ from: 'control', text: 'Ivy is waiting on you. Want to look?' }]),
        reply([{ from: 'control', text: 'Later, then.' }], [{ tool: 'backlog_later', ids: ['b1'] }]),
      ],
    })
    await h.receptionist.hear('what is next?', 'spoken')
    await flush()
    await h.receptionist.hear('not now', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b1 Ivy is waiting on the user.', 'b2 Leon finished.'])
    expect(h.backlog.all()[0].waitsForUser).toBe(true)
  })

  it('notes the agents an item names, and warns Jev when one is about to go cold', async () => {
    const h = harness({
      kevinCacheWarmUntil: Date.now() + 3 * 60_000,
      backlog: ['Dean asked two questions.'],
      judgeBacklog: async (ctx) => {
        expect(ctx.items[0].cache).toBeUndefined()
        expect(ctx.items[1].cache).toMatch(new RegExp(`^WARNING: \\{(\\w+:)?${KEVIN}\\}'s prompt cache goes cold in 3 minutes`))
        return [0.3, 0.7]
      },
      replies: [
        reply([{ from: 'control', text: 'Noted.' }], [{ tool: 'backlog_add', item: `{${KEVIN}} finished the water simulation.` }]),
        reply([], [{ tool: 'backlog_next' }]),
        reply([{ from: 'control', text: 'Kevin finished.' }]),
      ],
    })
    await h.receptionist.hear('anyway', 'spoken')
    await flush()
    expect(h.backlog.all()[1].agents).toEqual([KEVIN_ID])
    await h.receptionist.hear('done with that', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b1 Dean asked two questions.', `b2 {${KEVIN}} finished the water simulation. (raised)`])
  })

  it('gives the oldest item when Jev cannot say', async () => {
    const h = harness({
      backlog: ['Dean asked two questions.', 'Leon finished.'],
      replies: [
        reply([], [{ tool: 'backlog_next' }]),
        (turn) => {
          expect(turn.prompt).toContain('backlog_next: b1: Dean asked two questions.')
          return reply([{ from: 'control', text: 'Dean asked you two things.' }])
        },
      ],
    })
    await h.receptionist.hear('done with that', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual(['b1 Dean asked two questions. (raised)', 'b2 Leon finished.'])
  })

  it('puts the item back when the reply that would bring it up is never heard', async () => {
    let h: ReturnType<typeof harness> | undefined
    h = harness({
      abortsLand: false,
      backlog: ['Leon finished.'],
      replies: [
        reply([], [{ tool: 'backlog_next' }]),
        () => {
          // The user starts talking before the reply can be said.
          h!.receptionist.userSpeaking(true)
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
        (turn) => {
          expect(turn.prompt).toContain('b1: Leon finished. (set aside 1 minute ago)')
          return reply([{ from: 'control', text: 'Go ahead.' }])
        },
      ],
    })
    void h.receptionist.hear('ok, done', 'spoken')
    await flush()
    // Stopped as the user started talking, before the reply was said: the item is back at once.
    expect(h.backlog.size).toBe(1)
    const answered = h.receptionist.hear('wait, one more thing', 'spoken')
    h.receptionist.userSpeaking(false)
    await answered
    await flush()
    expect(said(h).some(text => text.includes('Leon finished'))).toBe(false)
    expect(listed(h.backlog)).toEqual(['b1 Leon finished.'])
  })

  it('keeps news set aside mid-topic in front of Control until the topic is wrapped up', async () => {
    // Today's sequence: Leon stops while Control and the user are going through
    // Dean's questions. Control sets it aside; when the user says "Yeah" and the
    // answers go to Dean, it is still there to bring up.
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        reply([{ from: 'control', text: 'Shall I send Kevin the three answers?' }]),
        reply([], [{ tool: 'backlog_add', item: `{${SALLY}} finished; the user has not heard its report.` }]),
        (turn) => {
          expect(turn.prompt).toContain('THE USER SAYS: Yeah.')
          expect(turn.prompt).toContain(`b1: {${SALLY}} finished; the user has not heard its report.`)
          return reply([], [{ tool: 'backlog_next' }])
        },
        (turn) => {
          expect(turn.prompt).toContain('finished; the user has not heard its report')
          return reply([{ from: 'control', text: `Sent. Meanwhile, {${SALLY}} finished.` }], [{ tool: 'send', agent: KEVIN, message: 'the answers' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    await h.receptionist.hear('early audio: drop it for now', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    await h.receptionist.hear('Yeah.', 'spoken')
    await flush()
    expect(said(h).some(text => text.includes('Meanwhile'))).toBe(true)
    expect(h.backlog.size).toBe(0)
  })
})

describe('Receptionist backlog at a pause', () => {
  const READY_NOW = { now: 0.9, afterPause: 0.95 }
  const READY_AFTER = { now: 0.1, afterPause: 0.9 }
  const NOT_READY = { now: 0.1, afterPause: 0.2 }

  /**
   * A sleep that holds each pause until `wake` ends the oldest still held, and
   * lets every other wait through. A pause is any wait from `PAUSE_MS` to
   * `MID_TOPIC_PAUSE_MS`: what is left of the quiet after an interruption is
   * not a round number.
   */
  function heldPause() {
    const pauses: number[] = []
    const held: Array<() => void> = []
    return {
      pauses,
      wake: () => held.shift()?.(),
      sleep: (ms: number) => {
        if (ms < PAUSE_MS || ms > MID_TOPIC_PAUSE_MS) return Promise.resolve()
        pauses.push(ms)
        return new Promise<void>((resolve) => { held.push(resolve) })
      },
    }
  }

  it('brings up the next item at once when Jev says the user could switch now', async () => {
    const pause = heldPause()
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async (conversation) => {
        expect(conversation).toContain('that settles it')
        return READY_NOW
      },
      sleep: pause.sleep,
      replies: [
        reply([{ from: 'control', text: 'Good.' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG: the user has finished with the last topic and gone quiet, so this item was taken from your backlog for you to bring up now: b1: Leon finished. (set aside 1 minute ago). Nothing else is waiting.')
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    expect(pause.pauses).toEqual([])
    expect(h.turns).toHaveLength(2)
    expect(h.backlog.size).toBe(0)
  })

  it('brings it up after a quiet pause when Jev says the user will be ready then', async () => {
    const pause = heldPause()
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => READY_AFTER,
      sleep: pause.sleep,
      replies: [
        reply([{ from: 'control', text: 'Sent to Sally.' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG')
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })
    await h.receptionist.hear('tell Sally to carry on', 'spoken')
    await flush()
    expect(pause.pauses).toEqual([PAUSE_MS])
    expect(h.turns).toHaveLength(1)
    pause.wake()
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.backlog.size).toBe(0)
  })

  it('brings up nothing while the backlog is held, and brings it up once it is let go', async () => {
    let judged = 0
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => { judged++; return READY_NOW },
      replies: [
        reply([{ from: 'control', text: 'Good.' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG')
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })
    h.receptionist.holdBacklog(true)
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    expect(judged).toBe(0)
    expect(h.turns).toHaveLength(1)
    expect(h.backlog.size).toBe(1)
    h.receptionist.holdBacklog(false)
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.backlog.size).toBe(0)
  })

  it('does not bring an item straight back up when Control puts it back, until the user speaks again', async () => {
    const h = harness({
      backlog: ['Ivy is waiting on the user.'],
      judgePause: async () => READY_NOW,
      replies: [
        reply([{ from: 'control', text: 'Good.' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG')
          return reply([], [{ tool: 'backlog_later', ids: ['b1'] }])
        },
        reply([{ from: 'control', text: 'Sure.' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG: the user has finished with the last topic and gone quiet, so this item was taken from your backlog for you to bring up now: b1: Ivy is waiting on the user.')
          return reply([{ from: 'control', text: 'Ivy is waiting on you.' }])
        },
      ],
    })
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.backlog.size).toBe(1)
    await h.receptionist.hear('ok, what now', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(4)
    expect(h.backlog.size).toBe(0)
  })

  it('keeps what it brought up until the user has answered and gone quiet, then is done with it', async () => {
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => READY_NOW,
      replies: [
        reply([{ from: 'control', text: 'Good.' }]),
        reply([{ from: 'control', text: 'Leon finished. Want its report?' }]),
        reply([{ from: 'control', text: 'Here it is.' }]),
      ],
    })
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    // Brought up, and a pause after it, but the user has not answered: still in hand.
    expect(listed(h.backlog)).toEqual(['b1 Leon finished. (raised)'])
    await h.receptionist.hear('sure', 'spoken')
    await flush()
    expect(listed(h.backlog)).toEqual([])
  })

  it('puts an item back to wait for the user when the reply that was to bring it up says nothing', async () => {
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => READY_NOW,
      replies: [
        reply([{ from: 'control', text: 'Good.' }]),
        reply([]),
      ],
    })
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.backlog.all()).toEqual([expect.objectContaining({ id: 'b1', text: 'Leon finished.', waitsForUser: true })])
  })

  it('keeps an item the user turned down from coming up at the next pause', async () => {
    const h = harness({
      backlog: ['Ivy is waiting on the user.'],
      judgePause: async () => READY_NOW,
      replies: [
        reply([{ from: 'control', text: 'Good.' }]),
        reply([{ from: 'control', text: 'Ivy is waiting on you. Want to look?' }]),
        reply([{ from: 'control', text: 'Put Ivy back on the backlog.' }], [{ tool: 'backlog_later', ids: ['b1'] }]),
      ],
    })
    await h.receptionist.hear('thanks, that settles it', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    await h.receptionist.hear('not yet, put it back', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(h.backlog.all()).toEqual([expect.objectContaining({ id: 'b1', text: 'Ivy is waiting on the user.', waitsForUser: true })])
  })

  it('leaves the item when the backlog is held during the pause', async () => {
    const pause = heldPause()
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => READY_AFTER,
      sleep: pause.sleep,
      replies: [reply([{ from: 'control', text: 'Sent.' }])],
    })
    await h.receptionist.hear('tell Sally to carry on', 'spoken')
    await flush()
    h.receptionist.holdBacklog(true)
    pause.wake()
    await flush()
    expect(h.turns).toHaveLength(1)
    expect(h.backlog.size).toBe(1)
  })

  it('leaves the item when the user talks during the pause', async () => {
    const pause = heldPause()
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => READY_AFTER,
      sleep: pause.sleep,
      replies: [reply([{ from: 'control', text: 'Sent.' }])],
    })
    await h.receptionist.hear('tell Sally to carry on', 'spoken')
    await flush()
    h.receptionist.userSpeaking(true)
    pause.wake()
    await flush()
    expect(h.turns).toHaveLength(1)
    expect(h.backlog.size).toBe(1)
  })

  it('leaves the item when an event comes in during the pause, and judges the next pause afresh', async () => {
    const pause = heldPause()
    let judged = 0
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => { judged++; return READY_AFTER },
      sleep: pause.sleep,
      replies: [
        reply([{ from: 'control', text: `Watching {${SALLY}}.` }], [{ tool: 'monitor', agent: SALLY }]),
        (turn) => {
          expect(turn.prompt).toContain('EVENTS:')
          expect(turn.prompt).not.toContain('FROM YOUR BACKLOG')
          return reply([])
        },
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG')
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    expect(judged).toBe(1)
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(2)
    // The first pause's wait ends, but the quiet it waited on was broken.
    pause.wake()
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.backlog.size).toBe(1)
    // The quiet after the event's turn was judged afresh, and its wait is unbroken.
    expect(judged).toBe(2)
    pause.wake()
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(h.backlog.size).toBe(0)
  })

  it('brings it up only after a long quiet when Jev says the user is still on a topic', async () => {
    const pause = heldPause()
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => NOT_READY,
      sleep: pause.sleep,
      replies: [
        reply([{ from: 'control', text: 'Which one, Kevin or Sally?' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG')
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })
    await h.receptionist.hear('check on the agent', 'spoken')
    await flush()
    expect(pause.pauses).toEqual([MID_TOPIC_PAUSE_MS])
    expect(h.turns).toHaveLength(1)
    pause.wake()
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.backlog.size).toBe(0)
  })

  it('brings up nothing when Jev cannot say', async () => {
    const pause = heldPause()
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => { throw new Error('no jev') },
      sleep: pause.sleep,
      replies: [reply([{ from: 'control', text: 'Which one, Kevin or Sally?' }])],
    })
    await h.receptionist.hear('check on the agent', 'spoken')
    await flush()
    expect(pause.pauses).toEqual([])
    expect(h.turns).toHaveLength(1)
    expect(h.backlog.size).toBe(1)
  })

  it('shows Jev the dialogue, one line a message', async () => {
    let shown = ''
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async (conversation) => { shown = conversation; throw new Error('enough') },
      replies: [reply([{ from: 'control', text: 'Sent to Sally.' }])],
    })
    await h.receptionist.hear('tell Sally to carry on', 'spoken')
    await flush()
    expect(shown).toBe('USER: tell Sally to carry on\nRECEPTIONIST: Sent to Sally.')
  })

  it('waits out a quiet after the user cuts Control off to talk, even when Jev says now', async () => {
    const pause = heldPause()
    let h: ReturnType<typeof harness> | undefined
    h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => READY_NOW,
      sleep: pause.sleep,
      replies: [
        () => {
          h!.receptionist.userSpeaking(true)
          return reply([{ from: 'control', text: 'Kevin is still working.' }])
        },
        reply([{ from: 'control', text: 'Sure.' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG')
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin doing', 'spoken')
    await flush()
    h.receptionist.userSpeaking(false)
    await h.receptionist.hear('never mind, tell me about Sally', 'spoken')
    await flush()
    expect(pause.pauses).toHaveLength(1)
    expect(pause.pauses[0]).toBeGreaterThan(INTERRUPTION_QUIET_MS - 1_000)
    expect(pause.pauses[0]).toBeLessThanOrEqual(INTERRUPTION_QUIET_MS)
    expect(h.turns).toHaveLength(2)
    pause.wake()
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('asks nothing when the backlog is empty', async () => {
    let judged = 0
    const h = harness({
      judgePause: async () => { judged++; return READY_NOW },
      replies: [reply([{ from: 'control', text: 'Good.' }])],
    })
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(judged).toBe(0)
  })

  it('puts the item back when the user talks over the turn that brings it up', async () => {
    let h: ReturnType<typeof harness> | undefined
    h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => READY_NOW,
      replies: [
        reply([{ from: 'control', text: 'Good.' }]),
        () => {
          h!.receptionist.userSpeaking(true)
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(listed(h.backlog)).toEqual(['b1 Leon finished.'])
  })

  it('keeps what was set aside about an agent when the user types into it themselves', async () => {
    const h = harness({
      replies: [reply([], [{ tool: 'backlog_add', item: `{${KEVIN}} wants two decisions from the user.` }])],
    })
    await h.receptionist.hear('anyway', 'spoken')
    await flush()
    h.receptionist.userTookOver(KEVIN_ID)
    expect(h.backlog.size).toBe(1)
  })
  describe('muted, with replies the user has not read', () => {
    const backlogged = (judged: { count: number }) => harness({
      backlog: ['Leon finished.', 'Sally finished.', 'Kevin finished.'],
      judgePause: async () => { judged.count++; return READY_NOW },
      replies: [
        reply([{ from: 'control', text: 'Oliver is done. Want the next one now?' }]),
        (turn) => {
          expect(turn.prompt).toContain('FROM YOUR BACKLOG')
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
      ],
    })

    it('brings up nothing while the reply waits unread, however long the quiet', async () => {
      const judged = { count: 0 }
      const h = backlogged(judged)
      h.receptionist.setListener({ ...h.listener, reading: true })
      await h.receptionist.hear('what about Oliver?', 'typed')
      await flush()
      await flush()
      expect(h.receptionist.unread().count).toBe(1)
      expect(judged.count).toBe(0)
      expect(h.turns).toHaveLength(1)
      expect(h.backlog.size).toBe(3)
    })

    it('brings up one item once the user has read what waited', async () => {
      const judged = { count: 0 }
      const h = backlogged(judged)
      h.receptionist.setListener({ ...h.listener, reading: true })
      await h.receptionist.hear('what about Oliver?', 'typed')
      await flush()
      h.receptionist.readAll()
      await flush()
      expect(judged.count).toBe(1)
      expect(h.turns).toHaveLength(2)
      // The item it brought up waits unread in turn: nothing more until that is read too.
      expect(h.receptionist.unread().count).toBe(1)
      expect(h.backlog.size).toBe(2)
    })

    it('brings up one item once unread replies read aloud have been heard out', async () => {
      const judged = { count: 0 }
      const h = backlogged(judged)
      h.receptionist.setListener({ ...h.listener, reading: true })
      await h.receptionist.hear('what about Oliver?', 'typed')
      await flush()
      expect(await h.receptionist.readAloud(h.listener.speech)).toBeUndefined()
      await flush()
      // Judged once, after the reading: one judged as it started would be broken by it, and lost.
      expect(judged.count).toBe(1)
      expect(h.turns).toHaveLength(2)
      expect(h.backlog.size).toBe(2)
    })
  })
})

describe("Receptionist: the transcript's activity log", () => {
  /** What the transcript's activity log says, in order, each as `what: text`. */
  const lines = (h: ReturnType<typeof harness>) => h.traces.map(trace => `${trace.what}: ${trace.text}`)

  it('shows news dropped with a turn the user talked over, the words never said, and the silence and watch that followed', async () => {
    let releaseStale: ((text: string) => void) | undefined
    const h = harness({
      abortsLand: false,
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        () => new Promise<string>((resolve) => { releaseStale = resolve }),
        // Heard once already, it says nothing the second time: the case this view was made for.
        reply([]),
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    h.receptionist.userSpeaking(true)
    releaseStale?.(reply([{ from: 'control', text: 'Sally finished the login form.' }]))
    await flush()
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns).toHaveLength(3)
    const sally = new RegExp(`\\{\\w+:${SALLY}\\}`).source
    expect(lines(h).map(line => line.replace(new RegExp(sally, 'g'), '{Sally}'))).toEqual([
      'watch: Watching {Sally} for its next stop: Control called monitor',
      'fired: Watch fired: {Sally} is now stopped, waiting for the user',
      'events: News: {Sally} is now stopped, waiting for the user',
      'stopped: Stopped before replying: you started talking',
      'unspoken: Never spoken: you spoke over it before a word of it was said',
      'requeued: Turn dropped before a word of it was said; its news waits for the next: {Sally} is now stopped, waiting for the user',
      'resumed: Carried on: nothing you said was for Control',
      'events: News: {Sally} is now stopped, waiting for the user',
      'watch: Watching {Sally} for its next stop: its stop was neither told nor set aside, so it is watched again',
    ])
    // What was never said is there word for word, and what the agent last said with the news.
    expect(h.traces.find(trace => trace.what === 'unspoken')?.detail).toBe('Control: Sally finished the login form.')
    expect(h.traces.find(trace => trace.what === 'events')?.detail).toMatch(/It last said:/)
    // The silence itself is the reply on record, after the news and before the watch it left.
    expect(h.record.at(-1)?.content).toBe('{"say":[]}')
  })

  it('shows what goes on the backlog, what comes off it, and what goes back', async () => {
    let h: ReturnType<typeof harness> | undefined
    h = harness({
      backlog: ['Leon finished.'],
      judgeBacklog: async () => [0.9, 0.1],
      replies: [
        reply([{ from: 'control', text: 'Noted.' }], [{ tool: 'backlog_add', item: `{${SALLY}} finished the login form.` }]),
        reply([], [{ tool: 'backlog_next' }]),
        () => {
          h!.receptionist.userSpeaking(true)
          return reply([{ from: 'control', text: 'Leon finished.' }])
        },
        reply([{ from: 'control', text: 'Go ahead.' }]),
      ],
    })
    await h.receptionist.hear('Sally is done, tell me later', 'spoken')
    await flush()
    void h.receptionist.hear("what's next?", 'spoken')
    await flush()
    const answered = h.receptionist.hear('actually, wait', 'spoken')
    h.receptionist.userSpeaking(false)
    await answered
    await flush()
    expect(lines(h).filter(line => /^backlog-(add|take|back)/.test(line))).toEqual([
      `backlog-add: Set aside for later: {${SALLY}} finished the login form.`,
      'backlog-take: From the backlog: Leon finished.',
      'backlog-back: Back on the backlog, since the reply that brought it up was never heard: Leon finished.',
    ])
  })

  it('shows the backlog held back while the user is mid-topic, with the odds', async () => {
    const h = harness({
      backlog: ['Leon finished.'],
      judgePause: async () => ({ now: 0.34, afterPause: 0.31 }),
      // The long quiet never ends, so nothing comes up.
      sleep: (ms) => ms === MID_TOPIC_PAUSE_MS ? new Promise(() => undefined) : Promise.resolve(),
      replies: [reply([{ from: 'control', text: 'Which one, Kevin or Sally?' }])],
    })
    await h.receptionist.hear('check on the agent', 'spoken')
    await flush()
    expect(h.traces).toEqual([{
      what: 'backlog-wait', text: `Backlog waits for ${MID_TOPIC_PAUSE_MS / 1000} seconds of quiet: you seem to be in the middle of a topic`,
      detail: `Ready now 34%, after ${PAUSE_MS / 1000} seconds of quiet 31%.`,
    }])
  })

  it('shows each failed turn and its error, the retries, the apology once they run out, and the rest of the error one tap away', async () => {
    const fail = () => { throw new Error('claude-print-daemon exited 2: flag provided but not defined: -turn-id\nUsage of ask:\n  -auto-compact') }
    const waits: number[] = []
    const h = harness({
      replies: Array.from({ length: MAX_TURN_RETRIES + 1 }, () => fail),
      sleep: async (ms) => { waits.push(ms) },
    })
    await h.receptionist.hear("what's next?", 'spoken')
    await flush()
    // The failure is this test's subject, not a broken script.
    scriptFailures.splice(0)
    const error = 'claude-print-daemon exited 2: flag provided but not defined: -turn-id'
    expect(h.traces).toEqual([
      ...[1, 2, 4].map(n => ({ what: 'failed', text: `could not answer (trying again in ${n * TURN_RETRY_MS / 1000} seconds): ${error}`, detail: 'Usage of ask:\n  -auto-compact' })),
      { what: 'failed', text: `"Sorry, I lost my train of thought. Could you say that again?" — could not answer: ${error}`, detail: 'Usage of ask:\n  -auto-compact' },
    ])
    expect(waits.filter(ms => ms >= TURN_RETRY_MS)).toEqual([1, 2, 4].map(n => n * TURN_RETRY_MS))
    // Each retry says the user's words again.
    expect(h.turns.slice(1).every(turn => turn.prompt.includes("what's next?"))).toBe(true)
  })

  it('holds news back while a failed turn waits to be tried again', async () => {
    let wake: () => void = () => {}
    let failed = 0
    const h = harness({
      failWhen: (turn) => turn.prompt.includes('is now stopped') && failed++ === 0,
      sleep: (ms) => ms === TURN_RETRY_MS ? new Promise<void>((resolve) => { wake = resolve }) : Promise.resolve(),
      replies: [
        reply([{ from: 'control', text: 'Watching both.' }], [{ tool: 'monitor', agent: SALLY }, { tool: 'monitor', agent: KEVIN }]),
        (turn) => {
          expect(turn.prompt).toMatch(namedToken(SALLY, ' is now stopped'))
          expect(turn.prompt).toMatch(namedToken(KEVIN, ' is now stopped'))
          return reply([{ from: 'control', text: 'Both are done.' }])
        },
      ],
    })
    h.setState(KEVIN_ID, 'working')
    await h.receptionist.hear('tell me when Sally and Kevin are done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(failed).toBe(1)
    // Kevin stopping does not spend the retry early: his news waits to go with it.
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(1)
    wake()
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h).at(-1)).toContain('Both are done.')
  })

  it('shows a watch ending when the user takes the agent over', async () => {
    const h = harness({ replies: [reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }])] })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.receptionist.userTookOver(SALLY_ID)
    expect(lines(h).at(-1)).toMatch(new RegExp(`^unwatch: Stopped watching \\{\\w+:${SALLY}\\}: you typed into it yourself, so it is on the back burner$`))
  })
})

describe('Receptionist muted, and what the user has taken in', () => {
  /** The same device, muted or not, as the server hands it over when the device mutes Control. */
  const listen = (h: ReturnType<typeof harness>, reading: boolean) => h.receptionist.setListener({ ...h.listener, reading })

  it('writes a reply to a muted device instead of speaking it, and counts it unread', async () => {
    const h = harness({ replies: [reply([{ from: 'control', text: 'Kevin is done.' }])] })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    expect(h.spoken).toEqual([])
    const at = h.record.findIndex(message => message.content.includes('Kevin is done.'))
    expect(h.record[at]).toMatchObject({ delivery: 'text', voices: [RECEPTIONIST_VOICE] })
    expect(h.receptionist.unread()).toEqual({ count: 1, first: at })
  })

  it('tells the model it was muted, and that a reply was not read by the time the user spoke again', async () => {
    const h = harness({
      replies: [
        (turn) => {
          expect(turn.prompt).toContain('The user has muted you')
          return reply([{ from: 'control', text: 'Kevin is done, and asks whether to push.' }])
        },
        (turn) => {
          expect(turn.prompt).toContain('A reply of yours was written to the user rather than spoken, and they spoke again without reading it: "Kevin is done, and asks whether to push."')
          return reply([{ from: 'control', text: 'Sally is still going.' }])
        },
        (turn) => {
          // Told once, not with every message after.
          expect(turn.prompt).not.toContain('asks whether to push')
          return reply([{ from: 'control', text: 'Fine.' }])
        },
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    await h.receptionist.hear('and Sally?', 'spoken')
    await flush()
    await h.receptionist.hear('ok', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('says nothing of a muted reply the user marked read before speaking again', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }]),
        (turn) => {
          expect(turn.prompt).not.toContain('have not read')
          expect(turn.prompt).not.toContain('Since then')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('Kevin is done.'))
    h.receptionist.readAll()
    expect(h.receptionist.unread()).toEqual({ count: 0 })
    expect(h.consumedMarks).toEqual([{ of: at, part: 0, from: 0, to: 'Kevin is done.'.length, how: 'read' }])
    await h.receptionist.hear('push it', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('tells the model where the user marked they stopped, once their next message locks it', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }]),
        (turn) => {
          expect(turn.prompt).toContain('They stopped taking in your words after "Kevin is done. Kevin here. The solver works", and cut in there: they did not take in "and the tests pass."')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('The solver works'))
    h.receptionist.mark(at, 1, 'Kevin here. The solver works'.length)
    expect(h.heardMarks).toEqual([{ replyAt: at, parts: ['Kevin is done.'.length, 'Kevin here. The solver works'.length] }])
    await h.receptionist.hear('which tests?', 'typed')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('lets the user move the mark back and forth until their next message, and not after', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works and the tests pass.' }]),
        (turn) => {
          // Moved back to the end: they took it all in after all.
          expect(turn.prompt).not.toContain('did not take in')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('The solver works'))
    h.receptionist.mark(at, 0, 'Kevin'.length)
    h.receptionist.mark(at, 1, 'Kevin here. The solver works and the tests pass.'.length)
    expect(h.heardMarks).toEqual([
      { replyAt: at, parts: ['Kevin'.length, 0] },
      { replyAt: at, parts: ['Kevin is done.'.length, 'Kevin here. The solver works and the tests pass.'.length] },
    ])
    await h.receptionist.hear('ok', 'typed')
    await flush()
    h.receptionist.mark(at, 0, 0)
    expect(h.heardMarks).toHaveLength(2)
  })

  it('takes a reply written muted as read when the user types their next message', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }]),
        (turn) => {
          expect(turn.prompt).not.toContain('written to the user')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('Kevin is done.'))
    await h.receptionist.hear('push it', 'typed')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.consumedMarks).toEqual([{ of: at, part: 0, from: 0, to: 'Kevin is done.'.length, how: 'read' }])
    // Only the answer to it waits now.
    expect(h.receptionist.unread()).toEqual({ count: 1, first: h.record.findIndex(message => message.content.includes('Sure.')) })
  })

  it('takes a reply written muted as missed when the user speaks their next message', async () => {
    const h = harness({ replies: [reply([{ from: 'control', text: 'Kevin is done.' }]), reply([{ from: 'control', text: 'Sure.' }])] })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('Kevin is done.'))
    await h.receptionist.hear('push it', 'spoken')
    await flush()
    expect(h.heardMarks).toEqual([{ replyAt: at, parts: [0] }])
    expect(h.receptionist.unread()).toEqual({ count: 1, first: h.record.findIndex(message => message.content.includes('Sure.')) })
  })

  it('keeps what the user missed by leaving mid-reply waiting for them', async () => {
    const speech = handPlayed()
    const h = harness({ speech: speech.backend, replies: [reply([{ from: 'control', text: 'Kevin finished the solver and every test passes.' }])] })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    speech.heard('Kevin finished'.length)
    await flush()
    h.receptionist.setListener(undefined)
    await flush()
    const at = h.record.findIndex(message => message.content.includes('Kevin finished'))
    expect(h.heardMarks).toEqual([{ replyAt: at, parts: ['Kevin '.length], unread: true }])
    expect(h.receptionist.unread()).toEqual({ count: 1, first: at })
  })

  it('follows the voice word by word, which its change feed does not, and takes no mark while it speaks', async () => {
    const speech = handPlayed()
    let tick = (): void => {}
    const h = harness({
      speech: speech.backend,
      replies: [reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works.' }])],
      voiceTick: () => new Promise((resolve) => { tick = resolve }),
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('The solver works'))
    // Dim as it joins the transcript, before the voice reports anything.
    expect(h.speaking.find(Boolean)).toEqual({ of: at, parts: [0, 0] })
    // The feed's offsets do not move the light: they lag going forward and run ahead of a rewind.
    speech.heard('Kevin is done. Kevin here. The sol'.length)
    await flush()
    expect(h.speaking.at(-1)).toEqual({ of: at, parts: [0, 0] })
    // Asked outright: lit to the end of the word it is in, counting the introduction the voice said.
    tick()
    await flush()
    expect(h.speaking.at(-1)).toEqual({ of: at, parts: ['Kevin is done.'.length, 'Kevin here. The solver'.length] })
    speech.quietly('Kevin is done. Kevin here. The solver works'.length)
    tick()
    await flush()
    expect(h.speaking.at(-1)).toEqual({ of: at, parts: ['Kevin is done.'.length, 'Kevin here. The solver works.'.length] })
    h.receptionist.mark(at, 0, 'Kevin'.length)
    expect(h.heardMarks).toEqual([])
    speech.end('completed')
    await flush()
    expect(h.speaking.at(-1)).toBeUndefined()
  })

  it('follows words said while looking things up word by word too', async () => {
    const speech = handPlayed()
    let tick = (): void => {}
    const h = harness({
      speech: speech.backend,
      replies: [
        reply([{ from: 'control', text: 'Let me check on Kevin for you.' }], [{ tool: 'read', agent: KEVIN }]),
        () => new Promise<string>(() => {}),
      ],
      voiceTick: () => new Promise((resolve) => { tick = resolve }),
    })
    void h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('Let me check on Kevin'))
    expect(h.speaking.at(-1)).toEqual({ of: at, parts: [0] })
    speech.heard(0)
    speech.quietly('Let me check on Ke'.length)
    tick()
    await flush()
    expect(h.speaking.at(-1)).toEqual({ of: at, parts: ['Let me check on Kevin'.length] })
  })

  it('dims the words after where the listener rewinds to, and tells the model they heard only that far', async () => {
    const speech = handPlayed()
    let tick = (): void => {}
    let told = false
    const h = harness({
      speech: speech.backend,
      replies: [
        reply([{ from: 'control', text: 'Kevin is done. The solver works.' }]),
        (turn) => {
          expect(turn.prompt).toContain('They heard only: "Kevin is done. *INTERRUPTED*"')
          told = true
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
      voiceTick: () => new Promise((resolve) => { tick = resolve }),
    })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('The solver works'))
    speech.heard(0)
    await flush()
    speech.quietly('Kevin is done. The solver works'.length)
    tick()
    await flush()
    expect(h.speaking.at(-1)).toEqual({ of: at, parts: ['Kevin is done. The solver works.'.length] })
    // Rewound into the first sentence, which the feed has long since reported finished.
    speech.quietly('Kevin is'.length)
    tick()
    await flush()
    expect(h.speaking.at(-1)).toEqual({ of: at, parts: ['Kevin is'.length] })
    // Talked over there: what they heard is where they had rewound to.
    speech.end('interrupted_by_user', 'Kevin is done. '.length)
    await flush()
    await h.receptionist.hear('wait', 'spoken')
    await flush()
    expect(told).toBe(true)
  })

  it('tells the model when it is unmuted', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }]),
        (turn) => {
          expect(turn.prompt).toContain('The user has unmuted you')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    listen(h, false)
    await h.receptionist.hear('ok', 'spoken')
    await flush()
    expect(h.spoken).toHaveLength(1)
  })

  it('replays a part in the voice it was said in, with its introduction, and counts what was heard of it', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works.' }]),
        reply([{ from: 'control', text: 'Sure.' }]),
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('The solver works'))
    const playing: boolean[] = []
    expect(await h.receptionist.replay(at, 1, h.listener.speech, (now) => playing.push(now))).toBeUndefined()
    await flush()
    expect(h.spoken).toEqual([{ content: [{ text: 'Kevin here. The solver works.', voice: h.assigned.get(KEVIN_ID)!.voice }] }])
    expect(playing).toEqual([true, false])
    expect(h.consumedMarks).toEqual([{ of: at, part: 1, from: 0, to: 'Kevin here. The solver works.'.length, how: 'replayed' }])
  })

  it('reads what waits unread aloud in its own voices, with nothing to Control, read at once and lit as it goes', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works.' }]),
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('The solver works'))
    expect(h.receptionist.unread()).toEqual({ count: 1, first: at })
    expect(await h.receptionist.readAloud(h.listener.speech)).toBeUndefined()
    await flush()
    expect(h.turns).toHaveLength(1)
    expect(h.receptionist.unread()).toEqual({ count: 0 })
    expect(h.consumedMarks.map(mark => mark.how)).toEqual(['aloud', 'aloud'])
    expect(h.spoken.at(-1)).toEqual({ content: [
      { text: 'Kevin is done.', voice: expect.any(String) },
      { text: 'Kevin here. The solver works.', voice: h.assigned.get(KEVIN_ID)!.voice },
    ] })
    expect(h.speaking.find(Boolean)).toEqual({ of: at, parts: [0, 0] })
    expect(h.speaking.at(-1)).toBeUndefined()
  })

  it('stops a turn that is only thinking to read aloud at once, and carries it on once the reading ends', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works.' }], [{ tool: 'monitor', agent: KEVIN }]),
        // News of Kevin, as catching the user up after a restart is: it never answers, and is stopped.
        () => new Promise<string>(() => {}),
        (turn) => {
          expect(turn.prompt).toContain('had their unread replies read aloud to them while you were working on your reply, so you stopped')
          return reply([{ from: 'control', text: 'Sally is at work.' }])
        },
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    listen(h, false)
    expect(h.receptionist.phase).toBe('thinking')
    expect(h.receptionist.unread().count).toBe(1)
    expect(await h.receptionist.readAloud(h.listener.speech)).toBeUndefined()
    await flush()
    expect(h.receptionist.unread()).toEqual({ count: 0 })
    const spoken = said(h)
    expect(spoken.at(-2)).toContain('Kevin here. The solver works.')
    expect(spoken.at(-1)).toContain('Sally is at work.')
    expect(h.traces.map(trace => `${trace.what}: ${trace.text}`).filter(line => /^(stopped|resumed):/.test(line))).toEqual([
      'stopped: Stopped before replying: you asked for what waited to be read aloud',
      'resumed: Carried on: the reading aloud is over',
    ])
  })

  it('refuses a replay while Control thinks, which a reading would stop', async () => {
    let answer: ((text: string) => void) | undefined
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Kevin is done.' }, { from: KEVIN, text: 'The solver works.' }]),
        () => new Promise<string>((resolve) => { answer = resolve }),
      ],
    })
    listen(h, true)
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    const at = h.record.findIndex(message => message.content.includes('The solver works'))
    void h.receptionist.hear('and Sally?', 'spoken')
    await flush()
    expect(await h.receptionist.replay(at, 1, h.listener.speech, () => {})).toBe('Control is thinking')
    answer?.(reply([{ from: 'control', text: 'Sally is at work.' }]))
    await flush()
    expect(await h.receptionist.replay(at, 1, h.listener.speech, () => {})).toBeUndefined()
  })

  describe('holding its tongue through a replay', () => {
    /** Speech that plays until `finish` is called. */
    function playingUntilFinished(): { speech: SpeechBackend; finish: () => void } {
      let finish = (): void => {}
      const finished = new Promise<void>((resolve) => { finish = resolve })
      return {
        finish: () => finish(),
        speech: {
          speak: async () => ({ status: 202, body: { id: 'replay-1', state: 'in_progress', playback_state: 'speaking', version: 1 } }),
          status: async (id) => {
            await finished
            return { status: 200, body: { id, state: 'completed', version: 2 } }
          },
          drop: async (id) => ({ status: 200, body: { id, state: 'cancelled_by_client', version: 2 } }),
        },
      }
    }
    const watching = (): Parameters<typeof harness>[0] => ({
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        reply([{ from: 'control', text: 'Sally finished.' }]),
      ],
    })

    async function replaying(h: ReturnType<typeof harness>): Promise<() => void> {
      await h.receptionist.hear('let me know when Sally is done', 'spoken')
      await flush()
      const at = h.record.findIndex(message => message.content.includes('Will do'))
      const { speech, finish } = playingUntilFinished()
      void h.receptionist.replay(at, 0, speech, () => {})
      await flush()
      h.setState(SALLY_ID, 'stopped')
      await flush()
      expect(h.turns).toHaveLength(1)
      return finish
    }

    it('shows a replay as Control speaking, lit as it goes, and what stops Control stops it', async () => {
      const h = harness({ replies: [reply([{ from: 'control', text: 'Will do.' }])] })
      await h.receptionist.hear('let me know when Sally is done', 'spoken')
      await flush()
      const at = h.record.findIndex(message => message.content.includes('Will do'))
      // Plays until dropped, as a voice told to stop does.
      const { speech: voice, finish } = playingUntilFinished()
      let dropped = false
      const speech: SpeechBackend = {
        ...voice,
        status: async (id) => {
          const status = await voice.status(id)
          return dropped ? { status: 200, body: { id, state: 'cancelled_by_client', version: 2 } } : status
        },
        drop: async (id) => { dropped = true; finish(); return voice.drop(id) },
      }
      const playing: boolean[] = []
      void h.receptionist.replay(at, 0, speech, (now) => playing.push(now))
      await flush()
      expect(h.receptionist.phase).not.toBe('ready')
      expect(h.speaking.at(-1)).toEqual({ of: at, parts: [0] })
      await h.receptionist.cancel()
      await flush()
      expect(h.receptionist.phase).toBe('ready')
      expect(h.speaking.at(-1)).toBeUndefined()
      expect(playing).toEqual([true, false])
    })

    it('says nothing until a replay ends, even once a dictation during it has ended', async () => {
      const h = harness(watching())
      const finish = await replaying(h)
      h.receptionist.userSpeaking(true)
      h.receptionist.userSpeaking(false)
      await flush()
      expect(h.turns).toHaveLength(1)
      finish()
      await flush()
      expect(said(h).at(-1)).toContain('Sally finished.')
    })

    it('says nothing until a dictation that outlasts the replay ends', async () => {
      const h = harness(watching())
      const finish = await replaying(h)
      h.receptionist.userSpeaking(true)
      finish()
      await flush()
      expect(h.turns).toHaveLength(1)
      h.receptionist.userSpeaking(false)
      await flush()
      expect(said(h).at(-1)).toContain('Sally finished.')
    })
  })
})

describe('Receptionist: mark_read waits on the user', () => {
  const report = (): string => reply(
    [{ from: KEVIN, text: 'Volume is conserved now.' }],
    [{ tool: 'mark_read', agent: KEVIN }],
  )
  const reads = (h: ReturnType<typeof harness>): string[] => h.wire.filter(line => line.startsWith('read '))

  it('marks the agent read once the user answers a reply they heard all of', async () => {
    const h = harness({ unread: [KEVIN_ID], replies: [report(), reply([{ from: 'control', text: 'Sure.' }])] })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    expect(said(h).at(-1)).toContain('Volume is conserved now.')
    // Heard, but not yet answered: the user may not have been listening.
    expect(reads(h)).toEqual([])
    await h.receptionist.hear('great, thanks', 'spoken')
    await flush()
    expect(reads(h)).toEqual([`read ${KEVIN_ID}`])
    expect(h.traces.at(-1)).toMatchObject({ what: 'mark-read', text: expect.stringContaining('marked read') })
  })

  it('never marks it read when the reply was cut off, however the user answers', async () => {
    const speech = handPlayed()
    const h = harness({ unread: [KEVIN_ID], speech: speech.backend, replies: [report(), reply([{ from: 'control', text: 'Sure.' }])] })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    speech.heard('Kevin here. Volume'.length)
    await flush()
    h.receptionist.userSpeaking(true)
    await flush()
    void h.receptionist.hear('wait, what about Sally?', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(reads(h)).toEqual([])
    expect(h.traces.some(trace => trace.what === 'mark-read' && trace.text.includes('cut off'))).toBe(true)
  })

  describe('cut off after the agent\'s own words', () => {
    const own = 'Kevin here. Volume is conserved now.'
    /** Kevin's report in his own voice, then Control on Sally, cut off `heard` characters into the speech. */
    const cutOff = async (say: Array<{ from: string; text: string }>, heard: number) => {
      const speech = handPlayed()
      const h = harness({
        unread: [KEVIN_ID, SALLY_ID],
        speech: speech.backend,
        replies: [reply(say, [{ tool: 'mark_read', agent: KEVIN }, { tool: 'mark_read', agent: SALLY }]), reply([{ from: 'control', text: 'Sure.' }])],
      })
      await h.receptionist.hear('what is new?', 'spoken')
      await flush()
      speech.heard(heard)
      await flush()
      h.receptionist.userSpeaking(true)
      await flush()
      void h.receptionist.hear('ok, push it', 'spoken')
      h.receptionist.userSpeaking(false)
      await flush()
      expect(h.turns).toHaveLength(2)
      return h
    }
    const markReads = (h: ReturnType<typeof harness>): string[] => h.traces.filter(trace => trace.what === 'mark-read').map(trace => trace.text)

    it('marks an agent read whose own words the user heard all of, and not one told of in Control\'s cut words', async () => {
      const h = await cutOff([
        { from: KEVIN, text: 'Volume is conserved now.' },
        { from: 'control', text: 'And Sally has finished the login page.' },
      ], `${own} And Sally`.length)
      expect(reads(h)).toEqual([`read ${KEVIN_ID}`])
      expect(markReads(h)).toEqual([
        expect.stringMatching(new RegExp(`${SALLY}.* left unread: the reply that told you of it was cut off$`)),
        expect.stringMatching(/Kevin.* marked read: you answered after hearing all it said in its own voice$/),
      ])
    })

    it('marks it read when cut off in another agent\'s own words', async () => {
      const h = await cutOff([
        { from: KEVIN, text: 'Volume is conserved now.' },
        { from: SALLY, text: 'The login page is done.' },
      ], `${own} Sally here. The login`.length)
      expect(reads(h)).toEqual([`read ${KEVIN_ID}`])
      expect(markReads(h)).toContainEqual(expect.stringMatching(/Sally.* left unread: the reply was cut off before you had heard all it said in its own voice$/))
    })

    it('leaves it unread when cut off in its own words, even with the rest of them heard', async () => {
      const h = await cutOff([
        { from: KEVIN, text: 'Volume is conserved now.' },
        { from: 'control', text: 'Sally is still working.' },
        { from: KEVIN, text: 'One more thing: the tests are slow.' },
      ], `${own} Sally is still working. Kevin here. One more`.length)
      expect(reads(h)).toEqual([])
      expect(markReads(h)).toContainEqual(expect.stringMatching(/Kevin.* left unread: the reply was cut off before you had heard all it said in its own voice$/))
    })
  })

  it('leaves an agent unread that has news since the reply that told of it', async () => {
    const h = harness({ unread: [KEVIN_ID], replies: [report(), reply([{ from: 'control', text: 'Sure.' }]), reply([], [])] })
    await h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    h.setState(KEVIN_ID, 'working')
    h.setState(KEVIN_ID, 'stopped')
    await flush()
    await h.receptionist.hear('great', 'spoken')
    await flush()
    expect(reads(h)).toEqual([])
    expect(h.traces.some(trace => trace.what === 'mark-read' && trace.text.includes('news since'))).toBe(true)
  })

  it('drops it with a reply that is never said', async () => {
    const h = harness({
      unread: [KEVIN_ID],
      replies: [() => new Promise<string>(() => {}), reply([{ from: 'control', text: 'Sally is on the login page.' }]), reply([{ from: 'control', text: 'Sure.' }])],
    })
    void h.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    // The user talks over the turn before it answers: its mark_read, had it come, would never be heard.
    h.receptionist.userSpeaking(true)
    void h.receptionist.hear('actually, Sally?', 'spoken')
    h.receptionist.userSpeaking(false)
    await flush()
    await h.receptionist.hear('ok', 'spoken')
    await flush()
    expect(reads(h)).toEqual([])
  })

  it('takes a muted reply as heard when the user types their answer, and not when they speak it', async () => {
    const listen = (h: ReturnType<typeof harness>) => h.receptionist.setListener({ ...h.listener, reading: true })
    const typed = harness({ unread: [KEVIN_ID], replies: [report(), reply([{ from: 'control', text: 'Sure.' }])] })
    listen(typed)
    await typed.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    await typed.receptionist.hear('push it', 'typed')
    await flush()
    expect(reads(typed)).toEqual([`read ${KEVIN_ID}`])

    const spoken = harness({ unread: [KEVIN_ID], replies: [report(), reply([{ from: 'control', text: 'Sure.' }])] })
    listen(spoken)
    await spoken.receptionist.hear('how is Kevin?', 'spoken')
    await flush()
    await spoken.receptionist.hear('push it', 'spoken')
    await flush()
    expect(reads(spoken)).toEqual([])
  })

  describe('across a server restart', () => {
    /** What the next server's ledger restores from: the record carried on, and the cuts marked in it. */
    const tailOf = (h: ReturnType<typeof harness>): ControlTranscriptEntry[] => [
      ...h.record.flatMap((message, offset): ControlTranscriptEntry[] => {
        if (message.role === 'user') return [{ offset, timestamp: '', kind: 'user', text: message.content }]
        const say = (JSON.parse(message.content) as { say: Array<{ from: string; text: string }> }).say
        return [{ offset, timestamp: '', kind: 'reply', parts: say, ...(message.delivery ? { delivery: message.delivery } : {}) }]
      }),
      ...h.heardMarks.map((mark): ControlTranscriptEntry => ({ offset: -1, timestamp: '', kind: 'heard', of: mark.replyAt, parts: mark.parts, ...(mark.unread ? { unread: true as const } : {}) })),
    ]
    /** The server after `before`, with Kevin still unread, answering the user's next message. */
    const next = (before: ReturnType<typeof harness>, readsStore: ReturnType<typeof memoryStore>) => harness({
      unread: [KEVIN_ID], readsStore, record: before.record, tail: tailOf(before), replies: [reply([{ from: 'control', text: 'Sure.' }])],
    })

    it('marks the agent read when the user answers the next server, having heard all of the report', async () => {
      const readsStore = memoryStore()
      const before = harness({ unread: [KEVIN_ID], readsStore, replies: [report()] })
      await before.receptionist.hear('how is Kevin?', 'spoken')
      await flush()
      await before.receptionist.shutdown()
      const after = next(before, readsStore)
      await after.receptionist.hear('great, thanks', 'spoken')
      await flush()
      expect(reads(after)).toEqual([`read ${KEVIN_ID}`])
    })

    it('still marks it read after a crash, once the report was said to the end', async () => {
      const readsStore = memoryStore()
      const before = harness({ unread: [KEVIN_ID], readsStore, replies: [report()] })
      await before.receptionist.hear('how is Kevin?', 'spoken')
      await flush()
      // No shutdown: the server crashed.
      const after = next(before, readsStore)
      await after.receptionist.hear('great, thanks', 'spoken')
      await flush()
      expect(reads(after)).toEqual([`read ${KEVIN_ID}`])
    })

    it('leaves it unread when a restart cut the report off', async () => {
      const speech = handPlayed()
      const readsStore = memoryStore()
      const before = harness({ unread: [KEVIN_ID], readsStore, speech: speech.backend, replies: [report()] })
      await before.receptionist.hear('how is Kevin?', 'spoken')
      await flush()
      speech.heard('Kevin here. Volume'.length)
      await flush()
      await before.receptionist.shutdown()
      const after = next(before, readsStore)
      await after.receptionist.hear('go on', 'typed')
      await flush()
      // Typed, the rest counts as read in the transcript; the cut still stands.
      expect(reads(after)).toEqual([])
    })

    it('leaves it unread when the server crashed while the report was being said', async () => {
      const speech = handPlayed()
      const readsStore = memoryStore()
      const before = harness({ unread: [KEVIN_ID], readsStore, speech: speech.backend, replies: [report()] })
      await before.receptionist.hear('how is Kevin?', 'spoken')
      await flush()
      speech.heard('Kevin here. Volume'.length)
      await flush()
      // No shutdown, and nothing knows how much was heard: the record shows it whole.
      const after = next(before, readsStore)
      await after.receptionist.hear('go on', 'spoken')
      await flush()
      expect(reads(after)).toEqual([])
    })

    it('keeps a muted report waiting through a crash, for the user to read', async () => {
      const readsStore = memoryStore()
      const before = harness({ unread: [KEVIN_ID], readsStore, replies: [report()] })
      before.receptionist.setListener({ ...before.listener, reading: true })
      await before.receptionist.hear('how is Kevin?', 'spoken')
      await flush()
      const after = next(before, readsStore)
      await after.receptionist.hear('push it', 'typed')
      await flush()
      expect(reads(after)).toEqual([`read ${KEVIN_ID}`])
    })
  })
})

describe('Receptionist: agents blocked on the user', () => {
  // Molly's, as it happened on 2026-11-01: told only as a stop, with nothing of what she wanted, it passed in silence.
  const MOLLY_PROMPT: BlockingPrompt = { tool: 'Bash', input: { command: 'kill 30179 30158 30219; rm -rf "$(cat $S/home-path)"' } }
  /** An agent's token, named or not yet, then `rest`. */
  const anyToken = (handle: string, rest = ''): RegExp => new RegExp(`\\{(?:\\w+:)?${handle}\\}${rest.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
  const WAITING_LINE = /WAITING ON THE USER \(each blocked until they answer it\): \{(?:\w+:)?[\w-]+\} for permission to use Bash/

  it('tells of an agent nobody is watching that asks permission, with what it wants to run', async () => {
    const h = harness({
      prompts: new Map([[SALLY_ID, MOLLY_PROMPT]]),
      replies: [(turn) => {
        expect(turn.prompt).toMatch(anyToken(SALLY, ' is BLOCKED, waiting on the user: it asks permission to use Bash: running `kill 30179'))
        expect(turn.prompt).toContain('Never answer it yourself')
        expect(turn.prompt).toMatch(WAITING_LINE)
        return reply([{ from: 'control', text: `{${SALLY}} wants to kill three processes. Allow it?` }])
      }],
    })
    h.setState(SALLY_ID, 'waiting_permission')
    await flush()
    expect(h.turns).toHaveLength(1)
  })

  it('tells of a question and a plan too, and of each block once', async () => {
    const h = harness({
      prompts: new Map([[SALLY_ID, {
        tool: 'AskUserQuestion',
        input: { questions: [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
      }]]),
      replies: [
        (turn) => {
          expect(turn.prompt).toMatch(anyToken(SALLY, ' is BLOCKED, waiting on the user: it asks the user a question.'))
          expect(turn.prompt).toContain('Question: Which database?\n- Postgres\n- SQLite')
          return reply([{ from: 'control', text: `{${SALLY}} asks which database: Postgres or SQLite?` }])
        },
        (turn) => {
          expect(turn.prompt).toMatch(anyToken(KEVIN, ' is BLOCKED, waiting on the user: it wants the user to approve its plan'))
          expect(turn.prompt).toContain('Only the user can approve or reject a plan')
          return reply([{ from: 'control', text: `{${KEVIN}} has a plan for you.` }])
        },
      ],
    })
    h.setState(SALLY_ID, 'waiting_question')
    await flush()
    // The same block again, as the server re-asserts it: nothing new.
    h.receptionist.agentBlocked(SALLY_ID)
    await flush()
    expect(h.turns).toHaveLength(1)
    h.setState(KEVIN_ID, 'working')
    h.setState(KEVIN_ID, 'waiting_plan')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('says nothing of a block the user answers at the screen within the hold', async () => {
    const holds: Array<() => void> = []
    const h = harness({
      sleep: (ms) => ms === STOP_HOLD_MS ? new Promise<void>((resolve) => { holds.push(resolve) }) : Promise.resolve(),
      replies: [],
    })
    h.setState(SALLY_ID, 'waiting_permission')
    h.setState(SALLY_ID, 'working')
    for (const resolve of holds.splice(0)) resolve()
    await flush()
    expect(h.turns).toHaveLength(0)
  })

  it('drops news of a block the user answered at the screen before Control got to it', async () => {
    // Molly's again: told sixteen seconds after the user had allowed it.
    const h = harness({
      prompts: new Map([[SALLY_ID, MOLLY_PROMPT]]),
      replies: [
        (turn) => {
          expect(turn.prompt).not.toContain('BLOCKED')
          expect(turn.prompt).not.toContain('WAITING ON THE USER')
          return reply([{ from: 'control', text: 'Nothing new.' }])
        },
      ],
    })
    // Held by the user talking, the news waits; meanwhile they allow it at the screen.
    h.receptionist.userSpeaking(true)
    h.setState(SALLY_ID, 'waiting_permission')
    await flush()
    h.setState(SALLY_ID, 'working')
    const heard = h.receptionist.hear('anything new?', 'spoken')
    h.receptionist.userSpeaking(false)
    await heard
    await flush()
    expect(h.turns).toHaveLength(1)
  })

  it('tells a block it passed over while answering the user again, in a turn of its own', async () => {
    const h = harness({
      prompts: new Map([[SALLY_ID, MOLLY_PROMPT]]),
      replies: [
        (turn) => {
          expect(turn.prompt).toMatch(anyToken(SALLY, ' is BLOCKED'))
          expect(turn.prompt).toMatch(/THE USER SAYS: what about the wraps/)
          // Passed over, answering the user.
          return reply([{ from: 'control', text: 'They have five wraps.' }])
        },
        (turn) => {
          expect(turn.prompt).toMatch(anyToken(SALLY, ' is BLOCKED'))
          expect(turn.prompt).not.toContain('THE USER SAYS')
          return reply([{ from: 'control', text: `{${SALLY}} needs your permission to kill some processes.` }])
        },
      ],
    })
    h.receptionist.userSpeaking(true)
    h.setState(SALLY_ID, 'waiting_permission')
    await flush()
    const heard = h.receptionist.hear('what about the wraps?', 'spoken')
    h.receptionist.userSpeaking(false)
    await heard
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('lists every blocked agent on each turn, longest waiting first', async () => {
    const h = harness({
      prompts: new Map([[SALLY_ID, MOLLY_PROMPT]]),
      replies: [
        reply([], []),
        reply([], []),
        (turn) => {
          expect(turn.prompt).toMatch(/WAITING ON THE USER \(each blocked until they answer it\): \{(?:\w+:)?[\w-]+\} for permission to use Bash, since just now; \{(?:\w+:)?[\w-]+\} with a question, since just now\./)
          return reply([{ from: 'control', text: 'Two agents need you.' }])
        },
      ],
    })
    h.setState(SALLY_ID, 'waiting_permission')
    await flush()
    h.setState(KEVIN_ID, 'working')
    h.setState(KEVIN_ID, 'waiting_question')
    await flush()
    await h.receptionist.hear('what needs me?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('keeps watching an agent through its block, and tells its stop once the user has answered', async () => {
    const h = harness({
      prompts: new Map([[SALLY_ID, MOLLY_PROMPT]]),
      replies: [
        reply([{ from: 'control', text: 'Will do.' }], [{ tool: 'monitor', agent: SALLY }]),
        (turn) => {
          expect(turn.prompt).toMatch(anyToken(SALLY, ' is BLOCKED'))
          expect(turn.prompt).not.toMatch(anyToken(SALLY, ' is now'))
          return reply([{ from: 'control', text: `{${SALLY}} needs your permission.` }])
        },
        (turn) => {
          expect(turn.prompt).toMatch(anyToken(SALLY, ' is now stopped'))
          return reply([{ from: 'control', text: `{${SALLY}} is done.` }])
        },
      ],
    })
    await h.receptionist.hear('let me know when Sally is done', 'spoken')
    await flush()
    h.setState(SALLY_ID, 'waiting_permission')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(h.turns[1].prompt).toMatch(new RegExp(`WATCHING \\(told when each next stops\\): \\{(?:\\w+:)?${SALLY}\\}\\.`))
    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'stopped')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('answers a permission prompt only when told to, and only the one it was shown', async () => {
    const prompts = new Map([[SALLY_ID, MOLLY_PROMPT]])
    const h = harness({
      prompts,
      replies: [
        reply([{ from: 'control', text: `{${SALLY}} wants to kill three processes. Allow it?` }]),
        (turn) => {
          expect(turn.prompt).toMatch(/THE USER SAYS: yes, allow it/)
          return reply([{ from: 'control', text: 'Allowed.' }], [{ tool: 'answer_permission', agent: SALLY, allow: true }])
        },
        reply([{ from: 'control', text: `{${SALLY}} wants to delete a folder. Allow it?` }]),
        // Before its news of the next prompt arrived: refused, and told what it asks now.
        (turn) => {
          expect(turn.prompt).toMatch(/THE USER SAYS: no, deny it/)
          return reply([{ from: 'control', text: 'Denied.' }], [{ tool: 'answer_permission', agent: SALLY, allow: false }])
        },
        reply([{ from: 'control', text: 'Denied.' }]),
      ],
    })
    h.setState(SALLY_ID, 'waiting_permission')
    await flush()
    await h.receptionist.hear('yes, allow it', 'spoken')
    await flush()
    expect(h.wire).toEqual([`allow ${SALLY_ID}`])
    expect(h.record.some(message => /ALLOWED \{(?:\w+:)?[\w-]+\}'S PERMISSION REQUEST/.test(message.content))).toBe(true)

    h.setState(SALLY_ID, 'working')
    h.setState(SALLY_ID, 'waiting_permission')
    prompts.set(SALLY_ID, { tool: 'Bash', input: { command: 'rm -rf build' } })
    await flush()
    expect(h.turns).toHaveLength(3)

    // A third prompt, before Control is told of it: it is not the one the user heard.
    const holds: Array<() => void> = []
    const held = harness({
      prompts,
      sleep: (ms) => ms === STOP_HOLD_MS ? new Promise<void>((resolve) => { holds.push(resolve) }) : Promise.resolve(),
      replies: [
        (turn) => {
          expect(turn.prompt).toMatch(/THE USER SAYS: deny it/)
          return reply([{ from: 'control', text: 'Denied.' }], [{ tool: 'answer_permission', agent: SALLY, allow: false }])
        },
        // Told now what it asks, with the user's next words.
        (turn) => {
          expect(turn.prompt).toContain('answer_permission did nothing')
          expect(turn.prompt).toContain('running `rm -rf build`')
          expect(turn.prompt).toMatch(/THE USER SAYS: yes, deny it/)
          return reply([{ from: 'control', text: 'Denied.' }], [{ tool: 'answer_permission', agent: SALLY, allow: false }])
        },
      ],
    })
    held.setState(SALLY_ID, 'waiting_permission')
    await held.receptionist.hear('deny it', 'spoken')
    await flush()
    expect(held.wire).toEqual([])
    // As if Control had told the user the new request, and they still say deny.
    await held.receptionist.hear('yes, deny it', 'spoken')
    await flush()
    expect(held.wire).toEqual([`deny ${SALLY_ID}`])
  })

  it('refuses to answer an agent that is not waiting for permission', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Allowed.' }], [{ tool: 'answer_permission', agent: SALLY, allow: true }]),
        (turn) => {
          expect(turn.prompt).toMatch(/answer_permission did nothing: \{(?:\w+:)?[\w-]+\} \("login page"\) is not waiting for permission, but working/)
          return reply([{ from: 'control', text: 'It is not asking for anything.' }])
        },
      ],
    })
    await h.receptionist.hear('allow Sally', 'spoken')
    await flush()
    expect(h.wire).toEqual([])
  })
})

describe('Receptionist cron jobs (CronCreate, CronList, CronDelete)', () => {
  /** A cron that pins a minute a day from now, in UTC-7 as the harness's Mac is: never due during a test unless made so. */
  function tomorrowCron(): { cron: string; at: number } {
    const at = Math.ceil((Date.now() + 24 * 60 * 60_000) / 60_000) * 60_000
    const local = new Date(at - 420 * 60_000)
    return { cron: `${local.getUTCMinutes()} ${local.getUTCHours()} ${local.getUTCDate()} ${local.getUTCMonth() + 1} *`, at }
  }

  it('schedules with CronCreate, waits for its result to confirm, lists with CronList and cancels with CronDelete', async () => {
    const { cron } = tomorrowCron()
    let id = ''
    const h = harness({
      replies: [
        reply([], [{ tool: 'CronCreate', cron, prompt: 'Remind the user to check on {Kevin:swift-hammer}.', recurring: false, durable: true }]),
        (turn) => {
          const match = /CronCreate scheduled job ([0-9a-f]{8}): cron "([^"]+)" \(one-shot\), next fires \w+, \w+ \d+ at \d+:\d\d [AP]M, in 24 hours/.exec(turn.prompt)
          expect(match, turn.prompt).not.toBeNull()
          id = match![1]
          return reply([{ from: 'control', text: 'I\'ll remind you tomorrow.' }])
        },
        reply([], [{ tool: 'CronList' }]),
        (turn) => {
          expect(turn.prompt).toContain(`CronList (1 job`)
          expect(turn.prompt).toContain(`${id}: cron "${cron}" (one-shot)`)
          expect(turn.prompt).toContain('Remind the user to check on {Kevin:swift-hammer}.')
          return reply([], [{ tool: 'CronDelete', id }])
        },
        (turn) => {
          expect(turn.prompt).toContain(`CronDelete cancelled job ${id}`)
          return reply([{ from: 'control', text: 'Cancelled it.' }])
        },
      ],
    })
    await h.receptionist.hear('remind me tomorrow to check on Kevin', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
    expect(said(h).join(' ')).toContain('remind you tomorrow')
    await h.receptionist.hear('actually, cancel that', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(5)
    expect(said(h).join(' ')).toContain('Cancelled it.')
  })

  it('ends every message with the soonest jobs while there are any, and says nothing of them when there are none', async () => {
    const { cron } = tomorrowCron()
    const h = harness({
      replies: [
        (turn) => {
          expect(turn.prompt).not.toContain('SCHEDULED')
          return reply([], [{ tool: 'CronCreate', cron, prompt: 'Remind the user to stretch.', recurring: false }])
        },
        reply([{ from: 'control', text: 'Set.' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/\n\nSCHEDULED \(your cron jobs, soonest first\): [0-9a-f]{8} fires \w+, \w+ \d+ at \d+:\d\d [AP]M, in 24 hours(?: 1 minute)?, one-shot: Remind the user to stretch\.(\n|$)/)
          return reply([{ from: 'control', text: 'One reminder.' }])
        },
      ],
    })
    await h.receptionist.hear('remind me to stretch tomorrow', 'spoken')
    await flush()
    await h.receptionist.hear('what reminders do I have?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(3)
  })

  it('tells the model why CronCreate scheduled nothing, and CronDelete of an unknown id', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'CronCreate', cron: '0 0 15 * * *', prompt: 'Wake up.' }, { tool: 'CronDelete', id: 'deadbeef' }]),
        (turn) => {
          expect(turn.prompt).toContain('CronCreate failed, so nothing was scheduled: "cron" must be five fields')
          expect(turn.prompt).toContain('CronDelete: there is no job deadbeef, so nothing was cancelled. No jobs are scheduled.')
          return reply([{ from: 'control', text: 'That did not work.' }])
        },
      ],
    })
    await h.receptionist.hear('set an alarm', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('a job that comes due is news Control speaks up about unprompted, and a one-shot is then gone', async () => {
    const { cron, at } = tomorrowCron()
    const h = harness({
      replies: [
        reply([], [{ tool: 'CronCreate', cron, prompt: 'The user\'s tea timer is up: tell them.', recurring: false }]),
        reply([{ from: 'control', text: 'Timer set.' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/EVENTS:\nYour scheduled job [0-9a-f]{8} fired \(CronCreate, cron "[^"]+"\)\. Its prompt: The user's tea timer is up: tell them\. It was a one-shot, so it is now deleted\./)
          expect(turn.prompt).not.toContain('late')
          expect(turn.prompt).not.toContain('THE USER SAYS')
          return reply([{ from: 'control', text: 'Your tea is ready.' }])
        },
        reply([], [{ tool: 'CronList' }]),
        (turn) => {
          expect(turn.prompt).toContain('CronList: no jobs are scheduled.')
          return reply([{ from: 'control', text: 'None.' }])
        },
      ],
    })
    await h.receptionist.hear('set a tea timer', 'spoken')
    await flush()
    expect(await h.receptionist.fireCronJobs(at - 1)).toEqual([])
    const fired = await h.receptionist.fireCronJobs(at)
    expect(fired.map(job => job.final)).toEqual([true])
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(said(h).join(' ')).toContain('Your tea is ready.')
    expect(h.traces.some(trace => trace.what === 'fired' && /Scheduled job [0-9a-f]{8} fired/.test(trace.text))).toBe(true)
    await h.receptionist.hear('any alarms left?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(5)
  })

  it('keeps jobs across a server restart, and fires one that came due while it was down, saying how late', async () => {
    const cronStore = memoryStore()
    const { cron, at } = tomorrowCron()
    const first = harness({ cronStore, replies: [reply([], [{ tool: 'CronCreate', cron, prompt: 'Remind the user about the dentist.', recurring: false }]), reply([{ from: 'control', text: 'Set.' }])] })
    await first.receptionist.hear('remind me about the dentist', 'spoken')
    await flush()
    await first.receptionist.shutdown(true)

    const second = harness({
      cronStore,
      replies: [(turn) => {
        expect(turn.prompt).toContain('Its prompt: Remind the user about the dentist.')
        expect(turn.prompt).toContain('10 minutes late, because the server was down when it was due')
        return reply([{ from: 'control', text: 'Time for the dentist.' }])
      }],
    })
    await second.receptionist.fireCronJobs(at + 10 * 60_000)
    await flush()
    expect(second.turns).toHaveLength(1)
    expect(said(second).join(' ')).toContain('Time for the dentist.')
  })

  it('a recurring job fires and says when it fires next', async () => {
    const h = harness({
      replies: [
        reply([], [{ tool: 'CronCreate', cron: '7 * * * *', prompt: 'Tell the user the hourly check is due.' }]),
        (turn) => {
          expect(turn.prompt).toMatch(/\(recurring, expires \w+, \w+ \d+ at \d+:\d\d [AP]M\)/)
          return reply([{ from: 'control', text: 'Every hour, for a week.' }])
        },
        (turn) => {
          expect(turn.prompt).toMatch(/It is recurring, and fires again \w+, \w+ \d+ at \d+:07 [AP]M, in 1 hour\./)
          return reply([{ from: 'control', text: 'Hourly check.' }])
        },
      ],
    })
    await h.receptionist.hear('every hour remind me to check', 'spoken')
    await flush()
    await h.receptionist.fireCronJobs(Date.now() + 2 * 60 * 60_000 - (Date.now() % (60 * 60_000)) + 7 * 60_000)
    await flush()
    expect(h.turns).toHaveLength(3)
  })
})

describe('Receptionist notify_user', () => {
  it('sends a notification to the phone as an action, confirmed aloud, and tells the model how it went', async () => {
    const h = harness({
      replies: [
        reply([{ from: 'control', text: 'Sent to your phone.' }], [{ tool: 'notify_user', body: 'Buy milk.' }]),
        (turn) => {
          expect(turn.prompt).toContain('notify_user sent through Apple’s push service')
          return reply([{ from: 'control', text: 'Sure.' }])
        },
      ],
    })
    await h.receptionist.hear('send "buy milk" to my phone', 'spoken')
    await flush()
    expect(h.wire).toEqual(['notify Buy milk.'])
    expect(said(h).join(' ')).toContain('Sent to your phone.')
    await h.receptionist.hear('thanks', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('tells the model plainly when no phone was reached', async () => {
    const h = harness({
      notifyPhone: { reached: false, outcome: 'reached no phone: not through Apple (no key), and no phone is connected' },
      replies: [
        reply([{ from: 'control', text: 'Sent to your phone.' }], [{ tool: 'notify_user', body: 'Ping.' }]),
        (turn) => {
          expect(turn.prompt).toContain('notify_user FAILED, the user was not notified: it reached no phone: not through Apple (no key), and no phone is connected')
          return reply([{ from: 'control', text: 'Actually, it did not reach your phone.' }])
        },
      ],
    })
    await h.receptionist.hear('ping my phone', 'spoken')
    await flush()
    await h.receptionist.hear('did it work?', 'spoken')
    await flush()
    expect(h.turns).toHaveLength(2)
  })

  it('a reminder that fires while the user is away still reaches their phone', async () => {
    const at = Math.ceil((Date.now() + 24 * 60 * 60_000) / 60_000) * 60_000
    const local = new Date(at - 420 * 60_000)
    const cron = `${local.getUTCMinutes()} ${local.getUTCHours()} ${local.getUTCDate()} ${local.getUTCMonth() + 1} *`
    const h = harness({
      replies: [
        reply([], [{ tool: 'CronCreate', cron, prompt: 'Send the user a phone notification with notify_user: time to leave for the dentist.', recurring: false }]),
        reply([{ from: 'control', text: 'I\'ll notify your phone.' }]),
        (turn) => {
          expect(turn.prompt).toContain('time to leave for the dentist')
          expect(turn.prompt).toContain('THE USER IS AWAY')
          return reply([], [{ tool: 'notify_user', body: 'Time to leave for the dentist.' }])
        },
      ],
    })
    await h.receptionist.hear('remind me on my phone when it is time for the dentist', 'spoken')
    await flush()
    h.receptionist.setListener(undefined)
    await h.receptionist.fireCronJobs(at)
    await flush()
    expect(h.turns).toHaveLength(3)
    expect(h.wire).toEqual(['notify Time to leave for the dentist.'])
  })
})
