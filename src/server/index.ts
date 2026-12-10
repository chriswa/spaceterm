import * as net from 'net'
import * as fs from 'fs'
import * as path from 'path'
import { execFile } from 'child_process'
import { SOCKET_DIR, DEFAULT_SOCKET_DIR, isOperatorHome, SOCKET_PATH, HOOKS_SOCKET_PATH, SCRIPTS_SOCKET_PATH, HOOK_LOG_DIR, CLIENT_PROTOCOL_VERSION, MIN_CLIENT_PROTOCOL_VERSION } from '../shared/protocol'
import { checkProtocolVersion } from '../shared/protocol-handshake'
import type { BlockAlertMessage, ClientMessage, IngestMessage, ScriptMessage, ServerMessage, CreateOptions, CameraBounds, ClaudeSessionEntry, ClientDevice, ControlImage, ControlTranscriptEntry } from '../shared/protocol'
import { ScriptApi, type CardPosition, type ScriptConnection } from './script-api'
import { ModRegistry } from './mod-registry'
import { respawnTerminal, type TerminalRespawnDeps, type SpawnedPty } from './terminal-respawn'
import { RestartRecoveryLedger } from './restart-recovery'
import { recoverSurfaces, type DaemonSessionInfo } from './startup-recovery'
import {
  agentSessionIdFromPayload,
  findValidClaudeSession,
  lastAgentSessionId,
  resolveNonClaudeResumeId
} from './resume-target'
import { assertNever, unhandledVariant } from '../shared/exhaustive'
import { dictatedText, routeHandsFreeWords, routeWords } from './receptionist-words'
import { hookPayloadAgentType, isForeignAgentHook } from './hook-agent'
import { agentTypeOrDefault, type AgentType } from '../shared/agent-type'
import { createAgentDrivers, driverFor, type AgentDriver, type AgentLaunchSpec } from './agent-drivers'
import { REAL_AGENT_PROVISIONING } from './agent-provisioning'
import { probeCapabilities, formatCapabilityReport, REAL_CAPABILITY_DEPS } from './capabilities'
import { asClaudeSessionId, asNodeId, asPtySessionId, nodeIdsOf, nodeIdFromFirstPtySession, ROOT_NODE_ID, type NodeId, type PtySessionId, type ClaudeSessionId } from '../shared/ids'
import { randomBytes, randomUUID } from 'crypto'
import { SessionManager } from './session-manager'
import { LoginShellEnv } from './login-env'
import { askEndedSession, realEndedAskDeps } from './ended-side-question'
import { UNTITLED_AGENT, agentSurfaceTitle, collectAgentSurfaces, jevCliRunner, searchAgentSurfaces, transcriptTail, type AgentSearchDeps } from './agent-search'
import { isAgentSurface } from '../shared/node-utils'
import { serverLog, serverLogSync, sanitizeForLog } from './server-log'
import { MobileEventsLog } from './mobile-events'
import { AutomationEventLog } from './automation-event-log'
import { NotificationLog } from './notification-log'
import { expandTilde } from './cwd'
import { AutomationRunner, fileHeartbeat } from './automation-runner'
import { isAutomationRun, parseAutomationPatch, type AutomationPatch } from '../shared/automation'
import type { BrowserProfile } from '../shared/browser'
import { CARD_TYPE_SPECS } from '../shared/card-types'
import { BrowserManager } from './browser/browser-manager'
import { BrowserUnavailableError, IsolatedChrome, connectLiveChrome } from './browser/chrome-endpoints'
import { DaemonClient } from './daemon-client'
import { StateManager } from './state-manager'
import { SnapshotManager } from './snapshot-manager'
import { receivesSnapshots, owedOnResume } from './snapshot-delivery'
import { agentSurfaceFootprint, computePlacement, placeDirectlyBelow, type NewNodeFootprint } from './node-placement'
import { terminalPixelSize, directoryFolderWidth, clampTerminalSize, clampBorrowedTerminalSize, MARKDOWN_DEFAULT_WIDTH, MARKDOWN_DEFAULT_HEIGHT, DIRECTORY_HEIGHT, FILE_WIDTH, FILE_HEIGHT, TITLE_DEFAULT_WIDTH, TITLE_HEIGHT, AUTOMATION_WIDTH, AUTOMATION_HEIGHT } from '../shared/node-size'
import { setupShellIntegration } from './shell-integration'
import { shipIt } from './ship-it'
import { RemoteDictation } from './remote-dictation'
import { DictationPresence } from './dictation-presence'
import { HandsFreePresence, REAL_CONNECT, VoiceOperatorHandsFree, handsFreeAction, type HandsFreeCommand, type LineConnection, type VoiceOperatorEvent } from './voice-operator-hands-free'
import { UsageTracker } from './usage-tracker'
import { SystemStatsWatcher } from './system-stats'
import { SpeechLinks } from './voice-operator-speech'
import { ActionButtonShortcut, realActionButtonShortcutDeps } from './action-button-shortcut'
import { MobileAppInstaller, realMobileInstallDeps } from './mobile-install'
import { announceInstallStage, type DownloadStage } from './install-announcer'
import { readAgentMemoryBytes } from './agent-memory'
import type { ClientLink } from './client-link'
import { startWebGateway, loadOrCreateWebToken, DEFAULT_WEB_PORT } from './web-gateway'
import { BlockAlerts } from './block-alerts'
import { ApnsSender, realApnsDeps } from './apns'
import { fromMac, realMacName } from './mac-name'
import { refreshMobileBuild, realMobileBuildDeps, MobileBuildKeeper, watchMobileSources } from './mobile-build'
import { LineParser } from './line-parser'
import { CacheWarmthTracker } from './cache-warmth'
import { readClaudeCacheTouch } from './claude-cache-warmth'
import { CodexCacheReader } from './codex-cache-warmth'
import { cursorCacheWarmth } from './cursor-cache-warmth'
import { SessionFileWatcher } from './session-file-watcher'
import { readRestartFlag, clearRestartFlag, watchRestartFlag } from './restart-flag'
import { realProcess, relaunchInPlace } from './relaunch'
import { pendingStatus, type StatusSample } from './receptionist/spaceterm-status'
import { CodexSessionFileWatcher, findCodexSessionFile } from './codex-session-file-watcher'
import { CursorSessionFileWatcher, findCursorTranscript } from './cursor-session-file-watcher'
import { ClaudeStateMachine } from './claude-state'
import { localISOTimestamp } from './timestamp'
import { FileContentManager } from './file-content-manager'
import { GitStatusPoller } from './git-status-poller'
import { PromptedCommands } from './prompted-command'
import { AGENT_META_ENABLED } from '../shared/feature-flags'
import { AgentMetaManager } from './agent-meta-manager'
import { AgentMetaAvailability } from './agent-meta-availability'
import { SessionStatusObserver, type ObservedSurface } from './claude-state/session-status-observer'
import { resolveFilePath, getAncestorCwd } from './path-utils'
import { ancestorsOf, lookupIn } from '../shared/node-ancestry'
import { DESKTOP_DEVICE, isNodeStamp, type AutomationNodeData, type BrowserNodeData, type MarkdownNodeData, type NodeData, type ReceptionistHolder, type TerminalNodeData } from '../shared/state'
import { forkSession, sessionFilePath } from './session-fork'
import { ForkTitler, forkName, surfaceTitle, FORK_LABEL } from './fork-title'
import { parse as shellParse } from 'shell-quote'
import { PotentialErrorDetector } from './auto-continue'
import { readTranscript, readWholeTranscript } from './agent-transcript'
import { NO_LISTENER, Receptionist, VOICE_FOLLOW_MS, type PhoneInstallResult } from './receptionist/receptionist'
import { jevJudge } from './receptionist/self-interruption'
import { jevTurnEndJudge } from './receptionist/turn-end'
import { Backlog, jevBacklogJudge } from './receptionist/backlog'
import { Watches } from './receptionist/watches'
import { DeferredReads } from './receptionist/deferred-reads'
import { BackBurner } from './receptionist/back-burner'
import { EndedAgents } from './receptionist/ended-agents'
import { PendingNews } from './receptionist/pending-news'
import { CarryOver } from './receptionist/carry-over'
import { blockingPrompt, isBlocked, type BlockingPrompt } from './receptionist/blocked'
import { jevPauseJudge } from './receptionist/backlog-pause'
import { NameRegistry, NAMES_FILE, fileStore } from './receptionist/name-registry'
import { REAL_RECEPTIONIST_RECORD, REAL_RECEPTIONIST_SESSION, RecordNameScanner, appendReceptionistLog, askReceptionistModel, compactReceptionistSession } from './receptionist/real-deps'
import { ControlImages } from './control-images'
import { HandleNames, isHandleOf } from './receptionist/transcript-names'
import { parseRecordLine, type Speakers } from './receptionist/transcript'
import { SideQuestions, serveSideQuestions } from './side-questions'
import { Earwig } from './earwig'
import { aiSpendRunner } from './ai-spend'
import { currentTime, utcOffsetMinutes } from './receptionist/current-time'
import { macStats } from './receptionist/mac-stats'
import { CronJobs } from './receptionist/cron-jobs'
import { RECEPTIONIST_NAME, type VoiceGender } from './receptionist/name-voice-table'
import { readWakeLimit } from './receptionist/wake-limit'
import { nodesNearView, type NearbyNode } from './receptionist/nearby'
import type { RosterAgent } from './receptionist/roster'
import { readPeerNames } from './claude-peer-names'
import { AutoStamper } from './auto-stamp'
import { askClaudePrint, setClaudePrintEnv } from './claude-print'
import { DirectSpeech } from './direct-speech'
import { VoiceOperator, DISCOVERY_PATH as VOICE_OPERATOR_DISCOVERY_PATH, type SpeechBackend } from './voice-operator'
import { REAL_IS_ALIVE, VoiceOperatorPresence } from './voice-operator-presence'
import { VoiceOperatorSubscription } from './voice-operator-subscription'
import { parseCodexEffort, parseStatusLineEffort } from '../shared/agent-effort'
import { LocationBroker } from './location-broker'
import { deviceVolume, PhoneVolumeRequests, type VolumeTarget } from './device-volume'
import { isVolumeReading } from '../shared/device-volume'
import { ClaudeContextPercent } from './claude-context-percent'
import { isLocationFix } from '../shared/location'

/** Each Claude surface's context %, fed by both its status line and its transcript. */
const claudeContextPercent = new ClaudeContextPercent()

/**
 * How long a script-requested fork may take to replay its transcript and fire
 * SessionStart before the request is failed. Generous: a long transcript on a
 * cold filesystem is slow, and a spurious timeout leaves a live terminal the
 * caller believes does not exist.
 */
const FORK_SETTLE_TIMEOUT_MS = 30_000
/** How long Control's unarchive_agent waits for the agent to be ready, as a fork waits to settle. */
const UNARCHIVE_READY_TIMEOUT_MS = FORK_SETTLE_TIMEOUT_MS
/**
 * The furthest back a phone's stop may date the cut (`ReceptionistStopMessage.cutInMsAgo`):
 * hands-free's check takes a second or two, and anything far past that is a fault, not a cut-in.
 */
const MAX_CUT_IN_MS = 10_000

/** Spaceterm project root (two levels up from src/server/). */

/**
 * Appends a timestamped message to the shared electron.log file so that server-side
 * events are visible alongside main-process logs. Uses async appendFile to avoid
 * blocking the event loop.
 */

/**
 * Build CreateOptions for spawning a Claude Code PTY with full plugin/settings args.
 * Paths are absolute so they work regardless of the spawned process's cwd.
 */
/**
 * Walk the ancestor chain from `startNodeId` upward, collecting context from
 * markdown nodes (non-file-backed content), automation cards (their prompt) and
 * file nodes (resolved paths).
 * Returns the accumulated pieces joined with newlines, or undefined if none found.
 */
function gatherAncestorPrompt(nodes: Record<string, NodeData>, startNodeId: NodeId): string | undefined {
  const parts: string[] = []
  for (const node of ancestorsOf(lookupIn(nodes), startNodeId, { includeSelf: true })) {
    if (node.type === 'markdown' && !node.fileBacked && node.content.trim()) {
      parts.push(node.content)
    }
    // An automation card's own prompt, so its runs get it after the markdown above the card.
    if (node.type === 'automation' && node.prompt?.trim()) {
      parts.push(node.prompt)
    }
    if (node.type === 'file' && node.filePath) {
      parts.push(resolveFilePath(node.filePath, ancestorCwd(nodes, node.parentId)))
    }
  }
  // Reverse so outermost ancestors come first
  parts.reverse()
  return parts.length > 0 ? parts.join('\n') : undefined
}

/** Parse an extraCliArgs string into an array of string arguments, ignoring shell operators/globs. */
function parseExtraCliArgs(s?: string): string[] {
  if (!s || !s.trim()) return []
  return shellParse(s).filter((entry): entry is string => typeof entry === 'string')
}

/**
 * The agent registry. The argv each CLI needs lives in the driver; what has to
 * exist on disk first lives in agent-provisioning.ts.
 */
const agentDrivers = createAgentDrivers(REAL_AGENT_PROVISIONING)

/** Driver for a surface, defaulting to Claude when no agentType was recorded. */
function agentDriver(agentType: AgentType | undefined): AgentDriver {
  return driverFor(agentDrivers, agentType)
}

/**
 * Decode a client's CreateOptions into the agent it asks for and a launch spec.
 *
 * The wire format carries a per-agent sub-object (`options.codex`,
 * `options.cursor`, `options.claude`); this is the one place that shape is
 * read. Returns undefined for a plain shell terminal, which has no agent.
 */
function agentRequestFrom(
  options: CreateOptions | undefined
): { agentType: AgentType; spec: AgentLaunchSpec } | undefined {
  if (options?.codex) {
    return {
      agentType: 'codex',
      spec: {
        cwd: options.cwd,
        resumeSessionId: options.codex.resumeSessionId,
        forkSessionId: options.codex.forkSessionId,
        prompt: options.codex.prompt,
      },
    }
  }
  if (options?.cursor) {
    return {
      agentType: 'cursor',
      spec: {
        cwd: options.cwd,
        resumeSessionId: options.cursor.resumeSessionId,
        prompt: options.cursor.prompt,
      },
    }
  }
  if (options?.claude) {
    return {
      agentType: 'claude',
      spec: {
        cwd: options.cwd,
        resumeSessionId: options.claude.resumeSessionId,
        prompt: options.claude.prompt,
        appendSystemPrompt: options.claude.appendSystemPrompt,
      },
    }
  }
  return undefined
}

/** Agents whose transcripts are not Claude ~/.claude/projects JSONL. */
function isNonClaudeAgent(agentType: AgentType | undefined): boolean {
  return !agentDriver(agentType).capabilities.claudeTranscript
}

/**
 * What one client receives for one terminal session. A single value rather than
 * two independent sets, so a client can never be sent both — they used to be
 * separate, and an unfocused card received rendered snapshots *and* the raw
 * byte stream only a live xterm can use, for every surface on the canvas.
 *
 * - `live`: raw `data` and `exit`, following an `attach` that sent the
 *   serialized emulator state. Only a focused card asks for this.
 * - `snapshot`: periodic rendered `snapshot` frames.
 *
 * No entry means nothing session-specific. Surface metadata (context %, Claude
 * state, …) is node state and reaches every client through `node-updated`
 * regardless, so nothing should ever subscribe just to learn about a surface.
 */
type TerminalSubscription = 'live' | 'snapshot'

interface ClientConnection {
  id: string
  link: ClientLink
  /** What the client called itself in `client-hello`, once it has. */
  name?: string
  /** The device it said it runs on in `client-hello`: what can hold Control. */
  device?: ClientDevice
  /** The client protocol it said it speaks in `client-hello`. */
  protocolVersion?: number
  subscriptions: Map<PtySessionId, TerminalSubscription>
  /**
   * Sessions mid-attach: live output is queued here instead of being sent,
   * until the serialized state has been captured and sent. Guarantees a clean
   * cut between the serialized snapshot and the live feed (see the 'attach'
   * handler). Absence of an entry means "send live normally".
   */
  attachBuffers: Map<string, ServerMessage[]>
  parser: LineParser
  cameraBounds: CameraBounds | null
  /** When `cameraBounds` last changed: which screen the user moved most recently. */
  cameraBoundsAt?: number
  /** Receives the system monitor (`system-stats-watch`). */
  watchesSystemStats?: boolean
  /** Its canvas is paused (`canvas-pause`): no snapshots. See snapshot-delivery.ts. */
  canvasPaused?: boolean
}

/**
 * Manual restarts being watched, so a surface whose new CLI arguments turn out
 * to be unlaunchable is reverted rather than archived. See restart-recovery.ts
 * for the three rules and why each one exists.
 */
const restartRecovery = new RestartRecoveryLedger()

/** Shut down, then exit with the code given, or for `'restart'` come back as a fresh server: see relaunch.ts. */
let shutdownServer: ((then?: number | 'restart') => Promise<void>) | null = null
let serverRestartScheduled = false

/**
 * Begin a graceful restart, for a client's ↻ or Control's restart_server.
 * Returns why it cannot, or undefined once it is under way. `ack` is sent
 * first: the shutdown waits a moment so that it leaves before every client's
 * connection closes.
 */
function restartServer(requestedBy: string, ack: () => void = () => {}): string | undefined {
  if (serverRestartScheduled) return 'Server restart is already in progress'
  if (!shutdownServer) return 'Server restart is unavailable during startup'
  serverRestartScheduled = true
  serverLog(`[restart] Restart requested by ${requestedBy}`)
  ack()
  // Every client, not only the one that asked: Control's restart_server has no button of its own.
  broadcastToAll({ type: 'server-restarting' })
  setTimeout(() => void shutdownServer?.('restart'), 25)
  return undefined
}

const clients = new Set<ClientConnection>()

let daemonClient: DaemonClient
let sessionManager: SessionManager
/** Shared by terminal spawns and the `jev` CLI, which needs `TYPESAFE_API_KEY` from the rc files. */
let loginEnv: LoginShellEnv
const agentSearchDeps: AgentSearchDeps = {
  runJev: jevCliRunner(() => loginEnv.current() ?? process.env),
  transcriptTail,
}
let stateManager: StateManager

/**
 * `getAncestorCwd` with the root node's default working directory supplied.
 *
 * Every cwd question asked in this file goes through here rather than calling
 * the shared walk directly, so a surface hung straight off the root inherits
 * `ServerState.rootCwd` wherever it is asked about — spawning, reparenting,
 * resolving a file card's path — instead of at whichever site remembered to.
 */
function ancestorCwd(nodes: Record<string, NodeData>, nodeId: NodeId): string | undefined {
  return getAncestorCwd(nodes, nodeId, stateManager.getRootCwd())
}
let snapshotManager: SnapshotManager
let sessionFileWatcher: SessionFileWatcher
let restartFlagWatcher: (() => void) | null = null
let stopWatchingMobileSources: (() => void) | null = null
/** AI usage from AI Spend Tracker, for the phone's corner readout. */
const usageTracker = new UsageTracker((snapshot) => broadcastToAll({ type: 'usage-report', snapshot }))
/** The Mac's system monitor from mini-stats, for the phones watching it. */
const systemStats = new SystemStatsWatcher((snapshot) => {
  clients.forEach((client) => {
    if (client.watchesSystemStats) send(client.link, { type: 'system-stats', snapshot })
  })
})
function updateSystemStatsWatched(): void {
  systemStats.setWatched([...clients].some((client) => client.watchesSystemStats))
}
let codexSessionFileWatcher: CodexSessionFileWatcher
let cursorSessionFileWatcher: CursorSessionFileWatcher
let fileContentManager: FileContentManager
let gitStatusPoller: GitStatusPoller
/** Undefined until startup has recovered surfaces, so nothing fires into a half-built canvas. */
let automationRunner: AutomationRunner | undefined
let promptedCommands: PromptedCommands
let agentMetaManager: AgentMetaManager
let agentMetaAvailability: AgentMetaAvailability
let sessionStatusObserver: SessionStatusObserver
let claudeStateMachine: ClaudeStateMachine
let potentialErrorDetector: PotentialErrorDetector
let forkTitler: ForkTitler
/** Undefined until startup builds it; Claude state changes arrive before then. */
let receptionist: Receptionist | undefined
/** Pictures agents show the user in Control's transcript. */
const controlImages = new ControlImages()
/** Control's backlog, built with it: its size and whether it is held go to every client, for the transcript's badge and toggle. */
let receptionistBacklog: Backlog | undefined
/** Who Control's speech is being heard as, while it speaks: see `ReceptionistStatusMessage.speaker`. */
let receptionistSpeaker: string | undefined
/**
 * Whether Voice Operator's speaker is on. Stopped ("Operator, lock") it refuses
 * every speech request, so nobody can hear Control: it is away, as when its
 * device is gone, until "Operator, unlock" starts it again and Control catches
 * the user up (`updateReceptionistListener`). Voice Operator says which on the
 * hands-free control connection, whenever it changes and on registration; kept
 * as last said while that connection is down, since speech goes nowhere then
 * either. A Voice Operator from before December 8 2026 never says, and is on.
 */
let voiceOperatorSpeakerOn = true
let agentNames: NameRegistry
/** Side questions to agents, through Spaceterm's Claude Code plugin. See side-questions.ts. */
const sideQuestions = new SideQuestions()
/** Earwig, the user's music player, for Control's earwig tool: see earwig/index.ts. */
const earwig = new Earwig()
/** Side questions to agents that have ended, run in the login environment a terminal would have. */
const endedAskDeps = realEndedAskDeps(() => loginEnv.current() ?? process.env)
let sideQuestionServer: import('http').Server | undefined
/** Undefined until startup builds it; node updates arrive before then. */
let autoStamper: AutoStamper | undefined
/**
 * Speech for text nobody had to generate: the speak-the-selection chord.
 * Constructed eagerly: it needs nothing from startup recovery.
 */
const directSpeech = new DirectSpeech({
  vo: new VoiceOperator(),
  onActiveChanged: (active) => broadcastToAll({ type: 'speech-active', active }),
})

/** Whether the user is dictating, on the phone or the Mac: what Control holds for. See dictation-presence.ts. */
const dictationPresence = new DictationPresence((speaking) => receptionist?.userSpeaking(speaking))

/** Phone dictation, relayed through Voice Operator. See remote-dictation.ts. */
const remoteDictation = new RemoteDictation(new VoiceOperator(), {
  onSpeaking: (speaking) => dictationPresence.phone(speaking),
})

/** What the phone calls itself in `client-hello` (src/mobile/main.tsx). */
const MOBILE_CLIENT_NAME = 'spaceterm-mobile'
/** What the desktop client calls itself in `client-hello` (src/client/renderer/src/main.tsx). */
const DESKTOP_CLIENT_NAME = 'spaceterm-electron'

/**
 * Hands-free, which Voice Operator runs: this server registers "control" with
 * it, turns it on on the Mac's microphone for the desktop, and relays each
 * phone's stream to it. See voice-operator-hands-free.ts.
 */
const handsFreePresence = new HandsFreePresence((speaking) => dictationPresence.handsFree(speaking))
const voiceOperatorHandsFree = new VoiceOperatorHandsFree(
  {
    readDiscovery: () => {
      try { return JSON.parse(fs.readFileSync(VOICE_OPERATOR_DISCOVERY_PATH, 'utf8')) as { pid?: unknown; hands_free_socket?: unknown } } catch { return undefined }
    },
    connect: REAL_CONNECT,
    log: (message) => serverLog(message),
  },
  (event) => {
    actOnHandsFree(event, DESKTOP_DEVICE)
    handsFreePresence.see('mac', event)
    // Every window shows it; the first one plays its sounds, so each is heard once.
    let audio = true
    for (const client of clients) {
      if (client.name !== DESKTOP_CLIENT_NAME) continue
      send(client.link, { type: 'hands-free-event', source: 'mac', event, audio })
      audio = false
    }
  },
  isOperatorHome(),
)
/** Each phone's hands-free stream to Voice Operator, by client id. */
const handsFreeStreams = new Map<string, LineConnection>()

/**
 * Who owns a client's dictations: its device, which a reconnect keeps, so a
 * phone back from a dropped connection can carry on with what it was saying.
 */
const dictationOwner = (client: { device?: ClientDevice; id: string }) => client.device?.id ?? client.id

/** The phone's audio and lifecycle record, ~/.spaceterm/mobile-events.jsonl. */
const mobileEventsLog = new MobileEventsLog()
const automationEventLog = new AutomationEventLog()
/** Every notification sent towards the phone, for the toolbar's history. */
const notificationLog = new NotificationLog()

/** Hands-free is registered with Voice Operator only while a desktop or phone client is connected. */
function updateHandsFreeClients(): void {
  voiceOperatorHandsFree.setClientsPresent([...clients].some((c) => c.name === DESKTOP_CLIENT_NAME || c.name === MOBILE_CLIENT_NAME))
}

/** Control stopped mid-reply because the user began talking `cutInMsAgo` ago: heard up to then, within reason. */
function cutInOnReceptionist(cutInMsAgo: number | undefined): void {
  void receptionist?.cancel(typeof cutInMsAgo === 'number' && cutInMsAgo > 0 ? Date.now() - Math.min(cutInMsAgo, MAX_CUT_IN_MS) : undefined)
}

/**
 * One of Voice Operator's hands-free messages, acted on here and nowhere
 * else, once: the words said go to Control, which comes to `holder`, the
 * device they were said on; a cut-in stops Control. Clients only show it.
 */
function actOnHandsFree(event: VoiceOperatorEvent, holder: ReceptionistHolder | undefined): void {
  const action = handsFreeAction(event)
  if (!action) return
  if (action.kind === 'speaker') {
    setVoiceOperatorSpeaker(action.on, 'Voice Operator said so')
    return
  }
  if (action.kind === 'cut-in') {
    serverLog(`[hands-free] ${holder?.label ?? 'a phone'} cut Control off as of ${action.msAgo}ms ago`)
    cutInOnReceptionist(action.msAgo)
    return
  }
  // Heard, not yet routed: where the words go — Control, or kept off it by "dictate" — is logged where they go.
  serverLog(`[hands-free] ${action.text.length} chars heard from ${holder?.label ?? 'a phone'} (ended on ${String(event.reason)}${action.interrupted ? ', having cut Control off' : ''})`)
  handsFreeWords(action, holder)
}

/**
 * Words dictated hands-free, the wake word off, for Control; empty when
 * nothing was caught for it, so that it stops waiting and carries on with
 * whatever the dictation stopped. `interrupted`: the dictation cut Control's
 * reply off. Speaking to Control hands-free brings it to `holder`, its
 * replies as that device had them (Hear, or Read). Which words need
 * "Control" first is Voice Operator's to decide (always listening or split
 * attention), and so are the phrases that move between them.
 */
function handsFreeWords(
  words: { text: string; interrupted: boolean; triggered: boolean; command?: HandsFreeCommand }, holder: ReceptionistHolder | undefined,
): void {
  if (!receptionist) return
  const from = holder?.label ?? 'a phone'
  switch (routeHandsFreeWords(words)) {
    case 'nothing':
      // "Control." alone brings Control back from Off, as words would — but
      // only when nobody holds it: a misheard wake word with nothing after it
      // must not take Control from another device.
      if (words.triggered && holder && !stateManager.getReceptionistHolder()) {
        serverLog(`[receptionist] "Control." alone from ${holder.label}: back from Off`)
        setReceptionistHolder(holder)
      }
      receptionist.heardNothing(words.interrupted)
      return
    case 'quiet':
      // Voice Operator quiets Control as its speaker stops, which has already sent Control away
      // until it starts again: sent away for good as well, it would miss its turn to catch up then.
      if (!voiceOperatorSpeakerOn) {
        serverLog(`[receptionist] "${words.text}" from ${from}: quiet, with Voice Operator's speaker stopped — away until it starts again`)
        receptionist.heardNothing(words.interrupted)
        return
      }
      quietReceptionist(words.text, from, words.interrupted)
      return
    case 'attention':
      // Voice Operator has moved the user's attention, and played its cue: no words for Control.
      serverLog(`[receptionist] "${words.text}" from ${from}: ${words.command}, not for Control`)
      receptionist.heardNothing(words.interrupted)
      return
    case 'dictate':
      // Not for Control: the rest is kept on the device it was said on.
      keepDictation(dictatedText(words.text) ?? '', holder)
      receptionist.heardNothing(words.interrupted)
      return
    case 'hear':
      // The wake word names Control: speaking to it brings it here.
      if (holder) setReceptionistHolder(holder)
      void receptionist.hear(words.text, 'spoken')
  }
}

/**
 * A quiet phrase — "stop talking", "end conversation", "shutdown", "let me
 * turn this off", … (control-shutdown.ts) — said hands-free or as a whole
 * message: at once and without asking the model, Control lets go of the
 * device, as the Off choice does — its voice cut off with whatever was
 * queued, its replies waiting as unread text — until "Control" brings it
 * back. Hands-free stays on, in split attention: Voice Operator moved it there
 * for what was said hands-free, and is told to here for anything else. Let go
 * before the dictation that carried the words does, so nothing resumes on
 * that device first.
 */
function quietReceptionist(text: string, from: string, interrupted: boolean, tellVoiceOperator = false): void {
  serverLog(`[receptionist] "${text}" from ${from}: quiet, until "Control" again`)
  setReceptionistHolder(null)
  receptionist?.sentAway(interrupted)
  if (tellVoiceOperator) voiceOperatorHandsFree.setListening('split')
}

const clientLabel = (client: { name?: string; id: string }) => `${client.name ?? 'client'} ${client.id.slice(0, 8)}`

/** Keeping a "dictate …" (`dictation-kept`) was new in v33. */
const DICTATION_KEPT_PROTOCOL_VERSION = 33

/**
 * "Dictate …" said hands-free on `holder`: its words to that device, once —
 * the first desktop window puts them on the Mac's clipboard, the phone keeps
 * them for its Action button — which chimes (`dictation-kept`).
 */
function keepDictation(text: string, holder: ReceptionistHolder | undefined): void {
  const from = holder?.label ?? 'a phone'
  if (!text) {
    serverLog(`[hands-free] "dictate" from ${from} with nothing after it: nothing to keep`)
    return
  }
  const client = holder?.deviceId === DESKTOP_DEVICE.deviceId
    ? [...clients].find((c) => c.name === DESKTOP_CLIENT_NAME)
    : [...clients].find((c) => holder !== undefined && dictationOwner(c) === holder.deviceId && handsFreeStreams.has(c.id))
  if (!client) {
    serverLog(`[hands-free] ${text.length} chars dictated on ${from}, which is not connected: not kept`)
    return
  }
  if ((client.protocolVersion ?? 0) < DICTATION_KEPT_PROTOCOL_VERSION) {
    serverLog(`[hands-free] ${text.length} chars dictated on ${from}, whose page is too old to keep them: not kept`)
    return
  }
  serverLog(`[hands-free] ${text.length} chars dictated on ${from}, not for Control: kept by ${clientLabel(client)}`)
  send(client.link, { type: 'dictation-kept', text })
}

/** The iPhone's Action button shortcut for "dictate …", signed here (action-button-shortcut.ts). */
const actionButtonShortcut = new ActionButtonShortcut(
  realActionButtonShortcutDeps(path.resolve(__dirname, '..', '..'), path.join(SOCKET_DIR, 'action-button')),
  serverLog,
)

/** The phone's "App update" badge builds and installs the iPhone app from here. */
const mobileAppInstaller = new MobileAppInstaller(
  realMobileInstallDeps(path.resolve(__dirname, '..', '..')),
  (stage) => announceDownloadStage(stage),
)

/** Voice Operator's local API: speech on the Mac and on the phone, and the rest. */
const speechVoiceOperator = new VoiceOperator()

/**
 * Voice Operator sends command dictations and dictation start/end to whoever
 * registered for them; keep that this process's hooks socket. Checked every
 * few seconds once the socket listens, so a Voice Operator that starts (or
 * restarts) later is picked up. See voice-operator-subscription.ts.
 */
const voiceOperatorSubscription = new VoiceOperatorSubscription(
  { socket: HOOKS_SOCKET_PATH, commands: true, events: ['dictation'] },
  {
    readDiscovery: () => {
      try { return JSON.parse(fs.readFileSync(VOICE_OPERATOR_DISCOVERY_PATH, 'utf8')) as { pid?: unknown } } catch { return undefined }
    },
    subscribe: (name, registration) => speechVoiceOperator.subscribe(name, registration),
    log: (message) => serverLog(message),
  },
)
/** Whether Voice Operator is running, for the dictate buttons. See voice-operator-presence.ts. */
const voiceOperatorPresence = new VoiceOperatorPresence(
  {
    readDiscovery: () => {
      try { return JSON.parse(fs.readFileSync(VOICE_OPERATOR_DISCOVERY_PATH, 'utf8')) as { pid?: unknown } } catch { return undefined }
    },
    isAlive: REAL_IS_ALIVE,
  },
  (running) => {
    serverLog(`[voice-operator] ${running ? 'running' : 'not running'}: dictation ${running ? 'available' : 'unavailable'}`)
    broadcastToAll({ type: 'voice-operator-status', running })
  },
)
const findClient = (id: string) => [...clients].find((c) => c.id === id)
/** Phones' speaker connections to Voice Operator, which plays Control's voice on them. See voice-operator-speech.ts. */
const speechLinks = new SpeechLinks({
  connect: (onLine, onClose) => voiceOperatorHandsFree.openStream(onLine, onClose),
  send: (clientId, msg) => {
    const client = findClient(clientId)
    if (client) send(client.link, msg)
  },
  buffered: (clientId) => findClient(clientId)?.link.buffered?.(),
  record: (clientId, kind, detail) => {
    const client = findClient(clientId)
    if (client?.name === MOBILE_CLIENT_NAME) mobileEventsLog.server(kind, clientLabel(client), detail)
  },
})

/**
 * Point the right transcript watcher at a surface's agent session.
 *
 * Which watcher follows which agent is a per-agent fact, so it is decided once
 * here rather than re-derived at each wiring site. The `assertNever` makes
 * adding an agent a compile error in exactly one place.
 */
function watchAgentTranscript(
  surfaceId: PtySessionId,
  agentType: AgentType | undefined,
  sessionId: ClaudeSessionId,
  cwd: string | undefined,
  transcriptPath?: string,
): void {
  const driver = agentDriver(agentType)
  switch (driver.type) {
    case 'claude':
      // Claude's transcript path is computed from (cwd, sessionId), so without
      // a cwd there is nothing to watch.
      if (cwd) sessionFileWatcher.watch(surfaceId, sessionId, cwd)
      return
    case 'codex':
      codexSessionFileWatcher.watch(surfaceId, sessionId)
      return
    case 'cursor':
      // A known path beats a search: Cursor often names the file before
      // creating it. Do not clobber an already-resolved path with a fresh
      // search when SessionStart arrives without transcript_path.
      if (transcriptPath) {
        cursorSessionFileWatcher.watchPath(surfaceId, transcriptPath)
      } else if (!cursorSessionFileWatcher.getFilePath(surfaceId)) {
        cursorSessionFileWatcher.watch(surfaceId, sessionId)
      }
      return
    default:
      assertNever(driver.type, 'watchAgentTranscript')
  }
}

function surfaceAgentType(surfaceId: PtySessionId): AgentType | undefined {
  // Was `getNodeIdForSession(surfaceId) ?? surfaceId` — falling back to the pty
  // session id as a node id, which only resolves while the two still coincide,
  // i.e. before the terminal's first restart. resolveNodeIdForPtySession scans
  // node data on a map miss instead, which is right in both cases.
  const nodeId = stateManager.resolveNodeIdForPtySession(surfaceId)
  if (!nodeId) return undefined
  const node = stateManager.getNode(nodeId)
  if (node && node.type === 'terminal') return node.agentType
  return undefined
}

/**
 * A new Claude surface parented to `parentNodeId`, started on `prompt` with
 * its ancestors' prompts in front — the MCP `spawn_claude_surface` tool and the
 * receptionist's `spawn` both come through here. Returns the new node.
 */
function spawnClaudeSurface(
  parentNodeId: NodeId,
  cwd: string | undefined,
  prompt: string,
  title?: string,
  placement: 'auto' | 'below' = 'auto'
): TerminalNodeData {
  const ancestorContext = gatherAncestorPrompt(stateManager.getState().nodes, parentNodeId)
  const fullPrompt = ancestorContext ? `${ancestorContext}\n${prompt}` : prompt
  const options = agentDrivers.claude.buildCreateOptions({ cwd, prompt: fullPrompt })
  const { sessionId, cols, rows } = sessionManager.create(options)
  snapshotManager.addSession(sessionId, cols, rows)
  const parent = stateManager.getNode(parentNodeId)
  const position = placement === 'below' && parent
    ? placeDirectlyBelow(parent, terminalPixelSize(cols, rows))
    : computePlacement(stateManager.getState().nodes, parentNodeId, agentSurfaceFootprint(cols, rows))
  return stateManager.createTerminal({
    sessionId, parentId: parentNodeId, x: position.x, y: position.y, cols, rows, cwd, name: title, agentType: 'claude',
  })
}

const transcriptHandleNames = new HandleNames()
const transcriptNameScanner = new RecordNameScanner(transcriptHandleNames)

/**
 * Who each handle in Control's record is, for its transcript: the name the
 * registry holds now, else one the record or log tied to it, else — for an
 * agent never named — its title, archived or not. And its node, archived or
 * not, so a click on its name can go to it.
 */
function transcriptSpeakers(): Speakers {
  transcriptNameScanner.update()
  for (const name of agentNames.assignedNames()) {
    const nodeId = agentNames.byName(name)
    if (nodeId) transcriptHandleNames.learnNode(nodeId, name)
  }
  let agents: TerminalNodeData[] | undefined
  const agentOf = (handle: string): TerminalNodeData | undefined => {
    agents ??= stateManager.getNodesIncludingArchived().filter(isAgentSurface)
    const key = handle.trim().toLowerCase()
    return agents.find(node => isHandleOf(node.id, key))
  }
  return {
    nameOf: (handle) => {
      const name = transcriptHandleNames.resolve(handle)
      if (name) return name
      const agent = agentOf(handle)
      const title = agent && agentSurfaceTitle(agent)
      // Nothing to call it by: its handle says more than "(untitled)".
      return title === UNTITLED_AGENT ? undefined : title
    },
    nodeOf: (handle) => agentOf(handle)?.id,
  }
}

/** Control's activity entries were new in client protocol v13: an older client would draw one as a broken reply. */
const TRACE_PROTOCOL_VERSION = 13
/** And what was taken in of a reply (`consumed`) in v14. */
const CONSUMED_PROTOCOL_VERSION = 14
/** How far Control's voice has got (`receptionist-speaking`) was new in v15. */
const SPEAKING_PROTOCOL_VERSION = 15
/** Pictures agents showed the user (`images`) in v20. */
const IMAGES_PROTOCOL_VERSION = 20

function transcriptEntriesFor(client: ClientConnection, entries: ControlTranscriptEntry[]): ControlTranscriptEntry[] {
  const version = client.protocolVersion ?? 0
  return entries.filter(entry =>
    !(entry.kind === 'trace' && version < TRACE_PROTOCOL_VERSION) && !(entry.kind === 'consumed' && version < CONSUMED_PROTOCOL_VERSION) &&
    !(entry.kind === 'images' && version < IMAGES_PROTOCOL_VERSION))
}

/**
 * An agent's pictures, copied in and put in Control's transcript. One that
 * cannot be copied is logged and left out; the tool checked each was an
 * image, so that is a file gone or changed since.
 */
async function showUserImages(nodeId: NodeId, images: Array<{ path: string; caption?: string }>, summary?: string): Promise<void> {
  const shown: ControlImage[] = []
  for (const image of images) {
    const stored = await controlImages.store(image.path)
    if (!stored.ok) {
      serverLog(`[show-user-images] ${stored.error}`)
      continue
    }
    shown.push({ id: stored.id, ...(image.caption ? { caption: image.caption } : {}) })
  }
  serverLog(`[show-user-images] ${shown.length} of ${images.length} shown from ${nodeId.slice(0, 8)}`)
  receptionist?.showImages(nodeId, shown, summary)
}

/** Lines just added to Control's record, sent to every open transcript view. Returns where each starts. */
function announceRecorded(appended: Array<{ line: string; offset: number }>): number[] {
  if (appended.length) {
    const speakers = transcriptSpeakers()
    const entries = appended.flatMap(({ line, offset }) => parseRecordLine(line, offset, speakers) ?? [])
    for (const client of clients) {
      const theirs = transcriptEntriesFor(client, entries)
      if (theirs.length) send(client.link, { type: 'receptionist-transcript-appended', entries: theirs })
    }
  }
  return appended.map(({ offset }) => offset)
}

/**
 * The tool call each surface last asked the user's permission for, by pty
 * session: the PermissionRequest hook's, for Control to tell the user what a
 * blocked agent wants (receptionist/blocked.ts). Only read while the surface
 * is blocked, which only a PermissionRequest puts it in, so it is never stale
 * then. Not kept across a restart: a block from before one is told by kind alone.
 */
const blockingPrompts = new Map<PtySessionId, BlockingPrompt>()

/** Reaches a phone through Apple, with its app suspended or not running. */
const apns = new ApnsSender(realApnsDeps(SOCKET_DIR, path.resolve(__dirname, '..', '..'), serverLog))
/** This Mac's name on the phone's notifications, which come from several Macs. */
const macName = realMacName(SOCKET_DIR)

/**
 * What the user calls an agent: a notification's title. Its name first
 * ("Alice: Fix the build"), which is what a glance at a locked phone needs;
 * the surface's title after it, which the phone cuts short as it must.
 */
function agentTitle(nodeId: NodeId): string {
  const node = stateManager.getNode(nodeId)
  const title = node?.type === 'terminal' ? agentSurfaceTitle(node) : UNTITLED_AGENT
  const name = agentNames?.get(nodeId)?.name
  return name ? `${name}: ${title}` : title
}

/** Phones connected now: every client but the Mac's own. */
function connectedPhones(): number {
  return [...clients].filter((client) => client.device && client.device.id !== DESKTOP_DEVICE.deviceId).length
}

/**
 * A notification on the user's phone. Through Apple where it can be, which
 * reaches a connected phone as well, so the socket's own alert is only for
 * when it cannot: no key on this Mac, no phone registered, or Apple refused or
 * could not be reached. Resolves to how it went, in words for an agent.
 */
async function notifyPhones(alert: BlockAlertMessage): Promise<{ reached: boolean; outcome: string }> {
  const result = await sendToPhones(alert)
  const { nodeId, kind, title, body } = alert
  broadcastToAll({ type: 'notification-sent', notification: notificationLog.record({ nodeId, kind, title, body, reached: result.reached }, Date.now()) })
  return result
}

async function sendToPhones(unsourced: BlockAlertMessage): Promise<{ reached: boolean; outcome: string }> {
  const alert = { ...unsourced, title: fromMac(macName(), unsourced.title) }
  const apple = await apns.alert(alert)
  if (apple.sent) return { reached: true, outcome: 'sent through Apple’s push service' }
  broadcastToAll(alert)
  const phones = connectedPhones()
  return phones > 0
    ? { reached: true, outcome: `not through Apple (${apple.why}), so sent to the ${phones === 1 ? 'phone' : `${phones} phones`} connected now, which shows it only while the app is open or kept awake` }
    : { reached: false, outcome: `reached no phone: not through Apple (${apple.why}), and no phone is connected` }
}

/** Tells the phones when an agent stops on a prompt only the user can answer. */
const blockAlerts = new BlockAlerts({
  send: (msg) => {
    if (msg.type === 'block-alert-cleared') {
      broadcastToAll(msg)
      void apns.clear(msg.nodeId)
    } else {
      void notifyPhones(msg)
    }
  },
  title: agentTitle,
})

/** Live Claude Code surfaces: everything the receptionist knows about. */
function receptionistAgents(): RosterAgent[] {
  const messagingIds = readPeerNames()
  return stateManager.getNodes()
    .filter(isAgentSurface)
    .filter(node => node.alive && (node.agentType ?? 'claude') === 'claude')
    .map(node => ({
      nodeId: node.id,
      title: agentSurfaceTitle(node),
      cwd: node.cwd,
      state: node.claudeState,
      ...(isBlocked(node.claudeState) && blockingPrompts.has(node.sessionId) ? { prompt: blockingPrompts.get(node.sessionId)! } : {}),
      transcriptPath: transcriptPathForTerminal(node),
      claudeSessionId: node.claudeSessionHistory.at(-1)?.claudeSessionId,
      unread: node.claudeStatusUnread,
      stateSince: node.claudeStateDecidedAt,
      lastActivityAt: node.lastAgentActivityAt,
      cacheWarmUntil: node.cacheWarmUntil,
      cacheWarmTokens: node.cacheWarmTokens,
      startedAt: parseTimestamp(node.claudeSessionHistory[0]?.timestamp),
      takesSideQuestions: sideQuestions.takesSideQuestions(node.sessionId),
      messagingId: messagingIds.get(node.claudeSessionHistory.at(-1)?.claudeSessionId ?? ''),
    }))
}

function parseTimestamp(iso: string | undefined): number | undefined {
  const ms = iso ? Date.parse(iso) : NaN
  return Number.isFinite(ms) ? ms : undefined
}

/** A `client-hello` device worth trusting with Control: it arrives off the wire. */
function isClientDevice(value: unknown): value is ClientDevice {
  if (typeof value !== 'object' || value === null) return false
  const { id, label } = value as Record<string, unknown>
  return typeof id === 'string' && id !== '' && typeof label === 'string' && label !== ''
}

/**
 * What each device last said is behind the Mac's source (`app-behind`): its
 * native app, and its page. Kept while it is away: what is behind stays behind
 * until an install or a reload, and the device says so again when it next
 * connects.
 */
const devicesBehind = new Map<string, { native: boolean; web: boolean }>()

/**
 * What Spaceterm is waiting on the user to do, for Control: see
 * receptionist/spaceterm-status.ts. Each device's by the rule its rocket menu
 * shows, so Control is told what the menu shows.
 */
function spacetermStatus(): StatusSample {
  const holder = stateManager.getReceptionistHolder()
  return {
    ...pendingStatus(readRestartFlag() !== null, devicesBehind.values()),
    ...(holder ? { device: holder.label } : {}),
  }
}

/** Opening the download link Control's install sends (`mobile-app-install-link`) was new in v31. */
const INSTALL_LINK_PROTOCOL_VERSION = 31

/**
 * Control's install_phone_app: the toolbar's install, run for Control. Away
 * from the Mac's network, the phones are sent the download link to open, as
 * the toolbar's install opens it on the phone that asked.
 */
async function installPhoneAppForControl(): Promise<PhoneInstallResult> {
  const outcome = await mobileAppInstaller.install()
  if (outcome.ok) return { result: 'installed' }
  if (!('installUrl' in outcome)) return { result: 'failed', message: outcome.message }
  const phones = [...clients].filter((client) =>
    client.name === MOBILE_CLIENT_NAME && (client.protocolVersion ?? 0) >= INSTALL_LINK_PROTOCOL_VERSION)
  for (const phone of phones) send(phone.link, { type: 'mobile-app-install-link', installUrl: outcome.installUrl })
  offerDownload(phones)
  serverLog(`[mobile-install] Sent the download link to ${phones.length} phone(s), for Control`)
  return { result: 'download', sentToPhone: phones.length > 0 }
}

/**
 * The devices the current over-the-air download was offered to: they hear how
 * it goes, and end their app once Install is pressed (install-announcer.ts).
 * By device rather than connection, for a phone that reconnects meanwhile.
 */
let downloadOfferedTo = new Set<string>()

function offerDownload(phones: ClientConnection[]): void {
  downloadOfferedTo = new Set(phones.map((phone) => phone.device?.id ?? phone.id))
}

/** Ending its app once Install is pressed on a download (`mobile-app-quit`) was new in v32. */
const APP_QUIT_PROTOCOL_VERSION = 32

/** iOS has shown its install dialog, or Install was pressed: say so on the phones, and end the app. */
function announceDownloadStage(stage: DownloadStage): void {
  const byDevice = new Map<string, ClientConnection>()
  for (const client of clients) {
    const key = client.device?.id ?? client.id
    if (downloadOfferedTo.has(key)) byDevice.set(key, client)
  }
  const phones = [...byDevice.values()].map((client) => ({
    label: client.device?.label ?? client.id,
    speech: phoneSpeech(client),
    quit: () => {
      if ((client.protocolVersion ?? 0) < APP_QUIT_PROTOCOL_VERSION) return false
      send(client.link, { type: 'mobile-app-quit' })
      return true
    },
  }))
  if (!phones.length) serverLog(`[mobile-install] ${stage}, but no phone it was offered to is connected`)
  void announceInstallStage(stage, phones, { log: serverLog })
}

/** Voice Operator's speaker started or stopped: see `voiceOperatorSpeakerOn`. */
function setVoiceOperatorSpeaker(on: boolean, why: string): void {
  if (on === voiceOperatorSpeakerOn) return
  voiceOperatorSpeakerOn = on
  serverLog(`[receptionist] Voice Operator's speaker ${on ? 'started' : 'stopped'} (${why}): Control is ${on ? 'heard again' : 'away'}`)
  updateReceptionistListener()
  sonarForVoiceOperatorPhone()
}

/** The connections from the device holding Control, newest last. */
function holderClients(): ClientConnection[] {
  const holder = stateManager.getReceptionistHolder()
  return holder ? [...clients].filter(client => client.device?.id === holder.deviceId) : []
}

/**
 * Point Control at the device holding it, or at nobody when no device does or
 * the one that does is not connected. Called on everything that changes
 * either: a hold, a device naming itself, a disconnect.
 *
 * A muted device is listening even when it is not connected: Control writes to
 * it, and the user reads it when they are back — which is what lets a muted
 * phone sleep.
 *
 * With Voice Operator's speaker stopped, an unmuted device is not listening
 * either: nothing Control says can be heard, so it is away, its replies
 * unspoken and what the user missed kept for when the speaker is back. A muted
 * one is unaffected, since its replies are only written.
 */
function updateReceptionistListener(): void {
  if (!receptionist) return
  const holder = stateManager.getReceptionistHolder()
  const client = holderClients().at(-1)
  const reading = holder?.muted === true
  if (holder && reading && !client) {
    receptionist.setListener({ id: holder.deviceId, speech: NO_LISTENER, reading })
    return
  }
  receptionist.setListener(!holder || !client || (!reading && !voiceOperatorSpeakerOn) ? undefined
    // The Mac's voice is Voice Operator, which plays it itself, whichever window is open.
    : holder.deviceId === DESKTOP_DEVICE.deviceId ? { id: holder.deviceId, speech: speechVoiceOperator, reading }
    : { id: client.id, speech: phoneSpeech(client), reading })
}

/** Where a client hears Control's words, as `updateReceptionistListener` would send them there: for a replay. */
function speechFor(client: ClientConnection): SpeechBackend {
  return client.device?.id === DESKTOP_DEVICE.deviceId || !client.device ? speechVoiceOperator : phoneSpeech(client)
}

/** Control's voice on a phone: Voice Operator plays it there while its speaker is up, and otherwise nobody hears it. */
function phoneSpeech(client: ClientConnection): SpeechBackend {
  return speechLinks.backend(client.id, speechVoiceOperator, NO_LISTENER)
}

/** Whether Voice Operator was last asked to play the sonar, so each change is said once. */
let voiceOperatorSonar = false

/**
 * Control's thinking sonar for the user on Voice Operator's phone app. Control held on the Mac
 * speaks wherever Voice Operator says the user is (`VoiceOperator.speak`), so its sonar goes the same
 * way: while Control thinks, or its voice is being made — the wait the phone hears, as Spaceterm's
 * own phone page does (thinking-cue.ts) — Voice Operator plays it in its phone app if the user is
 * there, and answers `to: none` otherwise, the Mac's window playing its own.
 */
function sonarForVoiceOperatorPhone(): void {
  const holder = stateManager.getReceptionistHolder()
  const phase = receptionist?.phase
  const on = holder?.deviceId === DESKTOP_DEVICE.deviceId && holder.muted !== true && voiceOperatorSpeakerOn
    && (phase === 'thinking' || phase === 'synthesizing')
  if (on === voiceOperatorSonar) return
  voiceOperatorSonar = on
  void speechVoiceOperator.userPendingTone(on)
}

/** Who holds Control and who muted it, as every client is told it. */
function receptionistHolderMessage(): ServerMessage {
  return { type: 'receptionist-holder', holder: stateManager.getReceptionistHolder(), muted: stateManager.getReceptionistMuted() }
}

/**
 * Hand Control to a device, or to nobody, and tell every client. Whether it
 * is muted there is the device's own: see `ServerState.receptionistMuted`.
 */
function setReceptionistHolder(to: ReceptionistHolder | null): void {
  const holder = to && { deviceId: to.deviceId, label: to.label, ...(stateManager.isReceptionistMuted(to.deviceId) ? { muted: true as const } : {}) }
  if (stateManager.setReceptionistHolder(holder)) {
    serverLog(`[receptionist] now held by ${holder?.label ?? 'nobody'}`)
    broadcastToAll(receptionistHolderMessage())
  }
  updateReceptionistListener()
}

/**
 * Mute or unmute Control on a device, whether or not it holds Control now,
 * and tell every client: a device that mutes first and takes Control after
 * gets it muted.
 */
function setReceptionistMuted(deviceId: string, muted: boolean): void {
  if (!stateManager.setReceptionistMuted(deviceId, muted)) return
  serverLog(`[receptionist] ${muted ? 'muted' : 'unmuted'} on ${deviceId}`)
  const holder = stateManager.getReceptionistHolder()
  // The holder carries its own mute; refresh it if it is this device.
  if (holder?.deviceId === deviceId) {
    stateManager.setReceptionistHolder({ deviceId: holder.deviceId, label: holder.label, ...(muted ? { muted: true as const } : {}) })
  }
  broadcastToAll(receptionistHolderMessage())
  updateReceptionistListener()
}

/**
 * What the user is looking at, for the receptionist's `nearby` tool: the
 * screen of the device holding Control, else whichever screen moved last.
 */
/** Reading the device's position (`location-request`) was new in v29. */
const LOCATION_PROTOCOL_VERSION = 29

/**
 * The user's position for an agent, from whichever device they are holding:
 * the one holding Control, then whichever screen moved last, as for
 * `receptionistView`. See location-broker.ts for how the answers are weighed.
 */
const locationBroker = new LocationBroker({
  candidates: () => {
    const holder = stateManager.getReceptionistHolder()
    return [...clients]
      .filter((client): client is ClientConnection & { device: ClientDevice } =>
        client.device !== undefined && (client.protocolVersion ?? 0) >= LOCATION_PROTOCOL_VERSION)
      .sort((a, b) =>
        Number(b.device.id === holder?.deviceId) - Number(a.device.id === holder?.deviceId) ||
        (b.cameraBoundsAt ?? 0) - (a.cameraBoundsAt ?? 0))
      .map((client) => ({ clientId: client.id, device: client.device.label }))
  },
  ask: (clientId, requestId) => {
    const client = [...clients].find((c) => c.id === clientId)
    if (client) send(client.link, { type: 'location-request', requestId })
  },
})

/** Reading and setting the device's volume (`device-volume-request`) was new in v39. */
const DEVICE_VOLUME_PROTOCOL_VERSION = 39

/** The phone round trips behind Control's device_volume tool. */
const phoneVolume = new PhoneVolumeRequests({
  send: (clientId, requestId, set) => {
    const client = [...clients].find((c) => c.id === clientId)
    if (client) send(client.link, { type: 'device-volume-request', requestId, ...(set === undefined ? {} : { set }) })
  },
})

/**
 * Whose volume device_volume reads and sets: the device holding Control.
 * The Mac's the server reads itself; a phone's, through its newest connection.
 */
function volumeTarget(): VolumeTarget {
  const holder = stateManager.getReceptionistHolder()
  if (!holder) return { kind: 'unavailable', reason: 'no device holds Control' }
  if (holder.deviceId === DESKTOP_DEVICE.deviceId) return { kind: 'mac' }
  const client = holderClients().at(-1)
  if (!client) return { kind: 'unavailable', reason: `${holder.label}, which holds Control, is not connected` }
  if ((client.protocolVersion ?? 0) < DEVICE_VOLUME_PROTOCOL_VERSION) {
    return { kind: 'unavailable', reason: `the Spaceterm page on ${holder.label} is too old to read or set the volume; it needs reloading` }
  }
  return { kind: 'phone', label: holder.label, ask: (set) => phoneVolume.ask(client.id, set) }
}

/** Spaceterm's own headless Chrome, behind `isolated` browser cards. Started on first use. */
const isolatedChrome = new IsolatedChrome(path.join(SOCKET_DIR, 'browser-profile'), (line) => serverLog(line))

/** The pages behind browser cards. See browser-manager.ts. */
const browserManager = new BrowserManager({
  connect: async (profile) => {
    if (profile === 'isolated') return isolatedChrome.connect()
    // The user's Chrome is machine-wide: a test run's server must not claim it.
    if (!isOperatorHome()) throw new BrowserUnavailableError('Only the Spaceterm in ~/.spaceterm uses your Chrome.')
    return connectLiveChrome()
  },
  targetStyle: (profile) => (profile === 'chrome' ? 'hidden' : 'window'),
  getNode: (nodeId) => {
    const node = stateManager.getNode(nodeId)
    return node?.type === 'browser' ? node : undefined
  },
  pageChanged: (nodeId, patch) => stateManager.updateBrowserPage(nodeId, patch),
  sendFrame: (clientId, frame) => {
    const client = [...clients].find((c) => c.id === clientId)
    if (client) send(client.link, frame)
  },
  sendStatus: (clientId, status) => {
    const client = [...clients].find((c) => c.id === clientId)
    if (client) send(client.link, status)
  },
  log: (line) => serverLog(line),
})

/** A new browser card under `parentId`, at `position` or the usual spot below it. */
function addBrowserCard(parentId: NodeId, url: string, profile: BrowserProfile, position: CardPosition | undefined): BrowserNodeData {
  const pos = placeCard(parentId, CARD_TYPE_SPECS.browser.defaultSize, position)
  return stateManager.createBrowser(parentId, pos.x, pos.y, url, profile)
}

function navigateBrowserCard(nodeId: NodeId, url: string): void {
  // Saved first, so a page that is not open yet opens there.
  stateManager.updateBrowserPage(nodeId, { url })
  browserManager.navigate(nodeId, url)
}

function receptionistView(): { view: CameraBounds; nodes: NearbyNode[] } | undefined {
  const spokenFrom = holderClients().filter(client => client.cameraBounds).at(-1)
  const lastMoved = [...clients]
    .filter(client => client.cameraBounds)
    .sort((a, b) => (b.cameraBoundsAt ?? 0) - (a.cameraBoundsAt ?? 0))[0]
  const view = (spokenFrom ?? lastMoved)?.cameraBounds
  return view ? { view, nodes: nodesNearView(stateManager.getNodes(), view) } : undefined
}

/** Give a surface's agent a name of `gender`, the receptionist or the agent itself, and tell every client. */
function setAgentName(nodeId: NodeId, name: string, gender: VoiceGender): ReturnType<NameRegistry['setName']> {
  const result = agentNames.setName(nodeId, name, gender)
  if (result.ok) broadcastToAll({ type: 'agent-names', names: agentNameMap() })
  return result
}

function agentNameMap(): Record<string, string> {
  const names: Record<string, string> = {}
  for (const name of agentNames.assignedNames()) {
    const nodeId = agentNames.byName(name)
    if (nodeId) names[nodeId] = name
  }
  return names
}

function receptionistStatus(message?: string): ServerMessage {
  return {
    type: 'receptionist-status',
    phase: receptionist?.phase ?? 'ready',
    ...(message ? { message } : {}),
    ...(receptionistSpeaker && receptionist?.phase === 'speaking' ? { speaker: receptionistSpeaker } : {}),
  }
}

function transcriptPathForNode(nodeId: NodeId): string | undefined {
  const node = stateManager.getNode(nodeId)
  if (!node || node.type !== 'terminal') return undefined
  return transcriptPathForTerminal(node)
}

/**
 * Also answers for an archived terminal: the watchers only know live
 * sessions, so it falls back to locating the file from the last recorded
 * agent session id.
 */
function transcriptPathForTerminal(node: TerminalNodeData): string | undefined {
  // The watcher cache is the fast path, but it can be empty after a search
  // budget expires before Cursor creates the JSONL. Fall back to an on-demand
  // locate using the conversation id we already persisted.
  const latestAgentSessionId = node.claudeSessionHistory.at(-1)?.claudeSessionId
  switch (node.agentType) {
    case 'codex':
      return codexSessionFileWatcher.getFilePath(node.sessionId)
        ?? (latestAgentSessionId ? findCodexSessionFile(latestAgentSessionId) : undefined)
    case 'cursor':
      return cursorSessionFileWatcher.getFilePath(node.sessionId)
        ?? (latestAgentSessionId ? findCursorTranscript(latestAgentSessionId) : undefined)
    case 'claude':
    default: {
      const watched = sessionFileWatcher.getFilePath(node.sessionId)
      if (watched || !latestAgentSessionId || !node.cwd) return watched
      const located = sessionFilePath(node.cwd, latestAgentSessionId)
      return fs.existsSync(located) ? located : undefined
    }
  }
}

/**
 * Cursor often never fires SessionStart. Record chat ids from status-line /
 * UserPromptSubmit / Stop so Extra CLI restart can --resume.
 * Skips PreToolUse — subagents can carry a different conversation_id.
 */
function ensureNonClaudeSessionRecorded(
  surfaceId: PtySessionId,
  payload: Record<string, unknown> | undefined,
  source: string = 'startup',
): void {
  if (!isNonClaudeAgent(surfaceAgentType(surfaceId))) return
  const sid = agentSessionIdFromPayload(payload)
  if (!sid) return
  const transcriptPath = typeof payload?.transcript_path === 'string' && payload.transcript_path
    ? payload.transcript_path
    : undefined
  if (sessionManager.getLastClaudeSessionId(surfaceId) !== sid) {
    sessionManager.handleClaudeSessionStart(surfaceId, sid, source)
  }
  // Cursor: keep attaching a transcript watcher until we have a path. The old
  // early-return on a already-recorded id left surfaces permanently unresolved
  // when the first search gave up before the JSONL existed.
  if (surfaceAgentType(surfaceId) !== 'cursor') return
  const resolved = cursorSessionFileWatcher.getFilePath(surfaceId)
  if (transcriptPath) {
    if (resolved !== transcriptPath) cursorSessionFileWatcher.watchPath(surfaceId, transcriptPath)
    return
  }
  if (!resolved) cursorSessionFileWatcher.watch(surfaceId, sid)
}

/** After reincarnating a PTY, keep in-memory session history aligned with the node. */
/**
 * The five collaborators `respawnTerminal` needs, bound to this server's
 * singletons. Defined once so all five respawn paths share it — see
 * terminal-respawn.ts for why the order inside matters.
 */
const RESPAWN_DEPS: TerminalRespawnDeps = {
  sizeOf: (nodeId) => {
    const node = stateManager.getNode(nodeId)
    return node?.type === 'terminal' ? { cols: node.cols, rows: node.rows } : undefined
  },
  addSnapshotSession: (sessionId, cols, rows) => snapshotManager.addSession(sessionId, cols, rows),
  seedTitleHistory: (sessionId, titles) => sessionManager.seedTitleHistory(sessionId, titles),
  titleHistoryOf: (nodeId) => {
    const node = stateManager.getNode(nodeId)
    return node?.type === 'terminal' ? node.shellTitleHistory : undefined
  },
  agentSessionHistoryOf: (nodeId) => {
    const node = stateManager.getNode(nodeId)
    return node?.type === 'terminal' ? node.claudeSessionHistory : []
  },
  seedAgentSessionHistory: (sessionId, history) =>
    sessionManager.seedClaudeSessionHistory(sessionId, history as ClaudeSessionEntry[]),
  rebindNode: (nodeId, sessionId, cols, rows) =>
    stateManager.reincarnateTerminal(nodeId, sessionId, cols, rows)
}


function send(link: ClientLink, msg: ServerMessage): void {
  try {
    link.write(JSON.stringify(msg) + '\n')
  } catch {
    // Client disconnected
  }
}

/**
 * Tell one client to raise itself and show `focusNodeId` — or, when that is
 * null, to raise and zoom out to the whole canvas because nothing matched the
 * request. Routes to the first-connected client so the choice is deterministic
 * regardless of which client the OS handed a URL to. `tag` names the caller for
 * the log line. Shared by both focus paths: the deep link's guess-the-id-kind
 * resolution and the external claude-session one.
 */
function raiseNodeOnClient(focusNodeId: NodeId | null, tag: string): void {
  // A deep link is clicked on this Mac, so it belongs to the desktop client
  // even when a phone connected first.
  const all = [...clients]
  const target = all.find((c) => c.name === 'spaceterm-electron') ?? all[0]
  if (!target) {
    serverLog(`[${tag}] No connected clients to raise`)
    return
  }
  const what = focusNodeId ? `node=${focusNodeId.slice(0, 8)}` : 'no match (zoom out)'
  serverLog(`[${tag}] ${what} -> client=${target.id.slice(0, 8)}`)
  send(target.link, { type: 'focus-surface', nodeId: focusNodeId })
}

/**
 * Everything outside the node graph that a card owns, handed back before the
 * card leaves the canvas: its pty and that pty's scrollback, the attachments
 * clients hold on it, the file it was watching, its place in the git poll.
 *
 * One function because archiving now takes a whole subtree, and a release that
 * covered only the node the user clicked would leave the descendants' ptys
 * running with nothing on screen attached to them.
 */
function releaseNodeResources(node: NodeData): void {
  if (node.type === 'terminal' && node.alive) {
    snapshotManager.removeSession(node.sessionId)
    sessionManager.destroy(node.sessionId)
    unsubscribeAll(node.sessionId)
  }
  fileContentManager.stopWatching(node.id)
  gitStatusPoller.removeNode(node.id)
}

/**
 * Bring an archive entry back: the node the user named, the subtree that was
 * archived with it, and the agents and file watchers all of them had.
 *
 * The mirror of {@link releaseNodeResources}. Directory nodes need nothing —
 * the git poller reads the live node list each tick — but a file-backed
 * markdown's watcher is started explicitly, so a restore has to start it again
 * or the card comes back showing a file it has stopped following.
 *
 * Returns the restored nodes, entry root first; empty when the path names
 * nothing.
 */
function restoreArchiveEntry(hostNodeId: NodeId, path: NodeId[]): NodeData[] {
  const restored = stateManager.unarchiveNodeAtPath(hostNodeId, path)
  for (const node of restored) {
    if (node.type === 'terminal') {
      reincarnateRestoredTerminal(node)
    } else if (node.type === 'markdown' && node.fileBacked) {
      startFileBackedWatch(node)
    }
  }
  return restored
}

/** Point a restored file-backed markdown at its file again. */
function startFileBackedWatch(node: MarkdownNodeData): void {
  const nodes = stateManager.getState().nodes
  const parent = nodes[node.parentId]
  if (parent?.type !== 'file') return
  const path = resolveFilePath(parent.filePath, ancestorCwd(nodes, parent.id))
  fileContentManager.startWatching(node.id, parent.id, path)
}

// Card creation and edits, shared by the client socket and the scripts socket.
// None of these records an interaction: the client handlers that are a human
// editing do that themselves, and a script's edits are not the user's.

/** A client's `x`/`y`, which place a card only when both are given. */
function clientPosition(msg: { x?: number | null; y?: number | null }): CardPosition | undefined {
  return msg.x != null && msg.y != null ? { x: msg.x, y: msg.y } : undefined
}

/** `position` when the caller chose one, otherwise the usual spot below `parentId`. */
function placeCard(parentId: NodeId, footprint: NewNodeFootprint, position: CardPosition | undefined): CardPosition {
  return position ?? computePlacement(stateManager.getState().nodes, parentId, footprint)
}

/**
 * A new markdown card under `parentId`. Under a file node the card mirrors that
 * file, so it is file-backed and watched from the start.
 */
function addMarkdownCard(parentId: NodeId, position: CardPosition | undefined, content?: string): MarkdownNodeData {
  const pos = placeCard(parentId, { width: MARKDOWN_DEFAULT_WIDTH, height: MARKDOWN_DEFAULT_HEIGHT }, position)
  const fileBacked = stateManager.getNode(parentId)?.type === 'file'
  const node = stateManager.createMarkdown(parentId, pos.x, pos.y, content, fileBacked || undefined)
  if (fileBacked) startFileBackedWatch(node)
  return node
}

/** Replace a markdown card's content: in the file it mirrors, if it is file-backed, else in state. */
function writeMarkdownContent(nodeId: NodeId, content: string): void {
  if (fileContentManager.isWatched(nodeId)) {
    fileContentManager.writeContent(nodeId, content)
  } else {
    stateManager.updateMarkdownContent(nodeId, content)
  }
}

function addAutomationCard(parentId: NodeId, position: CardPosition | undefined): AutomationNodeData {
  const pos = placeCard(parentId, { width: AUTOMATION_WIDTH, height: AUTOMATION_HEIGHT }, position)
  return stateManager.createAutomation(parentId, pos.x, pos.y)
}

function applyAutomationPatch(nodeId: NodeId, patch: AutomationPatch): void {
  stateManager.updateAutomation(nodeId, patch)
  // Switching a card back on may let its queue start.
  if (patch.enabled === true) scheduleAutomationDrain()
}

/**
 * Put a node under a new parent. A file-backed markdown card follows the file
 * node it lands on; under anything else it is left unwatched, which the card
 * shows as an error.
 */
function reparentCard(nodeId: NodeId, newParentId: NodeId): void {
  const node = stateManager.getNode(nodeId)
  const fileBacked = node?.type === 'markdown' && node.fileBacked
  if (fileBacked) fileContentManager.stopWatching(nodeId)
  stateManager.reparentNode(nodeId, newParentId)
  // Read back rather than assumed: a refused reparent leaves the card where it
  // was, still on its own file.
  const moved = stateManager.getNode(nodeId)
  if (fileBacked && moved?.type === 'markdown') startFileBackedWatch(moved)
}

/**
 * Bring the agent back on a terminal that was just restored from the archive:
 * resume its recorded session on a fresh pty.
 *
 * Returns the new pty, or undefined when the surface could not come back — no
 * resumable session, or a spawn that threw. Either way the surface is archived
 * again rather than left as a card whose agent silently never returned, which
 * is what the caller reports on.
 */
function reincarnateRestoredTerminal(restored: TerminalNodeData): SpawnedPty | undefined {
  const agentType = restored.agentType
  const isCursorOrCodex = !agentDriver(agentType).capabilities.claudeTranscript
  const resumeId = isCursorOrCodex
    ? resolveNonClaudeResumeId(restored)
    : findValidClaudeSession(restored.claudeSessionHistory ?? [], restored.cwd)
  // Claude still requires a resumable JSONL session. Cursor/Codex can come
  // back fresh if we never recorded a chat id (same class of bug as restart).
  if (!resumeId && !isCursorOrCodex) {
    serverLog(`[unarchive] No valid Claude session for ${restored.id.slice(0, 8)}; re-archiving`)
    stateManager.archiveTerminal(restored.id)
    return undefined
  }
  try {
    const restoreOptions = {
      ...agentDriver(agentType).buildCreateOptions({
        cwd: restored.cwd,
        resumeSessionId: resumeId,
        extraArgs: parseExtraCliArgs(restored.extraCliArgs),
      }),
      nodeId: restored.id,
    }
    const pty = respawnTerminal(
      restored.id, (size) => sessionManager.create({ ...restoreOptions, ...size }), RESPAWN_DEPS)
    // A bad resume or a slow start must not re-archive the surface the user
    // just restored. The window belongs to this pty and expires on its own.
    stateManager.protectFromArchival(pty.sessionId)
    serverLog(`[unarchive] Reincarnated terminal ${restored.id.slice(0, 8)} with ${agentDriver(agentType).label} session ${resumeId ? resumeId.slice(0, 8) : '(fresh)'}`)
    return pty
  } catch (err: any) {
    console.error(`[unarchive] Failed to reincarnate terminal ${restored.id.slice(0, 8)}: ${err.message}`)
    stateManager.archiveTerminal(restored.id)
    return undefined
  }
}

/**
 * Last resort for a deep link no live surface answers: the surface it names may
 * have been archived rather than lost.
 *
 * Archiving is how surfaces leave the canvas, not how they end, so a link to a
 * conversation someone tidied away a week ago still names something real. The
 * archive forest is searched to any depth, the match is restored as a child of
 * the nearest node that is not itself archived, and its agent is resumed — the
 * same restore the unarchive gesture performs, just reached by id.
 *
 * Returns the node to raise, or undefined if nothing matched (or the match
 * could not be resumed and went back into the archive), leaving the caller to
 * fall back to zooming out.
 */
function reviveArchivedSurfaceForFocus(id: string): NodeId | undefined {
  const match = stateManager.findArchivedNodeForFocus(id)
  if (!match) return undefined
  serverLog(
    `[focus-id] ${match.matchedAs}=${id.slice(0, 8)} found in archive: node=${match.data.id.slice(0, 8)} ` +
    `depth=${match.path.length} host=${match.hostNodeId.slice(0, 8)} archivedAt=${match.archivedAt}`
  )

  const restored = restoreArchiveEntry(match.hostNodeId, match.path)
  if (restored.length === 0) return undefined
  // Raise the surface the link named, which is the entry root unless the link
  // pointed at something buried in the group that came back with it.
  return stateManager.getNode(match.data.id) ? match.data.id : undefined
}

/** Forget every client's subscription to a session that no longer exists. */
function unsubscribeAll(sessionId: PtySessionId): void {
  clients.forEach((client) => {
    client.subscriptions.delete(sessionId)
    client.attachBuffers.delete(sessionId)
  })
}

/**
 * Which client is borrowing each surface's size (see
 * StateManager.borrowTerminalSize). In memory only: the borrowers are
 * connections, and none survive a restart — startup returns every size.
 */
const terminalBorrowers = new Map<NodeId, string>()

/** Put a surface's pty and headless emulator at its node's current size. */
function applyNodeSize(nodeId: NodeId): void {
  const node = stateManager.getNode(nodeId)
  if (!node || node.type !== 'terminal') return
  // A dead surface has neither; both no-op, and a revive spawns at the node's size.
  sessionManager.resize(node.sessionId, node.cols, node.rows)
  snapshotManager.resize(node.sessionId, node.cols, node.rows)
}

/** End a borrow, whoever held it, and put the surface back at its own size. */
function returnBorrowedSize(nodeId: NodeId, why: string): void {
  terminalBorrowers.delete(nodeId)
  const home = stateManager.returnTerminalSize(nodeId)
  if (!home) return
  applyNodeSize(nodeId)
  serverLog(`[borrow] ${nodeId.slice(0, 8)} back to ${home.cols}x${home.rows} (${why})`)
}

/**
 * Archive a node and everything under it: the client's archive, and Control's
 * archive_agent. Returns how many nodes went.
 *
 * Every agent in the subtree is told to Control as ended here, not when its
 * pty exits: the exit arrives after the surface has left the live roster, too
 * late to say which agent it was, and an agent the user archived by hand was
 * then one Control could neither read nor bring back.
 */
function archiveNode(nodeId: NodeId): number {
  const subtree = stateManager.subtreeNodes(nodeId)
  const inSubtree = new Set(subtree.map((node) => node.id))
  const ending = receptionistAgents().filter((agent) => inSubtree.has(agent.nodeId))
  // Close any agent-meta branches in the subtree first, so their cards are
  // torn down by their owner rather than swept into the archive entry.
  for (const node of subtree) {
    agentMetaManager.onHostRemoved(node.id)
    agentMetaAvailability.forget(node.id)
  }
  // Leaf-first, so a child's surface is released before its parent's.
  for (const node of stateManager.subtreeNodes(nodeId)) {
    releaseNodeResources(node)
  }
  stateManager.archiveSubtree(nodeId)
  for (const agent of ending) receptionist?.agentEnded(agent, true)
  return subtree.length
}

/**
 * Ships whose Enter is still on a timer. Shutdown waits for them: a restart
 * in the same Control turn as a send otherwise leaves the message typed into
 * the agent's prompt but never submitted.
 */
const shipsInFlight = new Set<Promise<void>>()
/** Far past the slowest ship, so a write the daemon never takes cannot hold up shutdown for good. */
const SHIPS_DRAIN_TIMEOUT_MS = 5_000

/**
 * Paste text into a live surface and (usually) submit it. Every way of
 * shipping — the client's `ship-it`, the scripts socket — goes through here.
 */
/** How often cron triggers are checked. Cron's resolution is a minute; this is how late within it a run may start. */
const AUTOMATION_TICK_MS = 15_000

let automationDrainScheduled = false

/**
 * Start queued automation firings that a removal may have unblocked. Deferred
 * and coalesced: removals arrive mid-mutation, often many at once when a
 * subtree is archived, and a spawn must not run inside that.
 */
function scheduleAutomationDrain(): void {
  if (automationDrainScheduled || !automationRunner) return
  automationDrainScheduled = true
  setImmediate(() => {
    automationDrainScheduled = false
    automationRunner?.drainQueues()
  })
}

function shipToSession(sessionId: PtySessionId, text: string, submit: boolean): void {
  // An agent waiting on an AskUserQuestion prompt would take the text as a choice; see shipIt.
  const surface = stateManager.getNodes().find((node) => node.type === 'terminal' && node.sessionId === sessionId)
  const dismissQuestion = surface?.type === 'terminal' && surface.claudeState === 'waiting_question'
  if (dismissQuestion) serverLog(`[ship-it] ${sessionId.slice(0, 8)} is waiting on a question: Escape first`)
  const shipping = shipIt({ write: (data) => sessionManager.write(sessionId, data), schedule: (fn, ms) => setTimeout(fn, ms) }, text, submit, { dismissQuestion })
  shipsInFlight.add(shipping)
  void shipping.finally(() => shipsInFlight.delete(shipping))
  // Mark read; the resulting UserPromptSubmit hook drives the working state.
  claudeStateMachine.handleClientInteract(sessionId)
}

function broadcastToAttached(sessionId: PtySessionId, msg: ServerMessage): void {
  clients.forEach((client) => {
    if (client.subscriptions.get(sessionId) === 'live') {
      // Mid-attach: queue instead of sending, so live output is held until the
      // serialized state has been captured and sent (see the 'attach' handler).
      const buffer = client.attachBuffers.get(sessionId)
      if (buffer) buffer.push(msg)
      else send(client.link, msg)
    }
  })
}

/**
 * Admit one client connection, whatever carried it, and greet it.
 *
 * The Unix socket and the WebSocket gateway both come through here, so a phone
 * and the desktop app are the same kind of client from this point on: the
 * same greeting, the same handler, the same peer bookkeeping.
 */
function acceptClient(link: ClientLink): { feed(data: string | Buffer): void; close(): void } {
  const client: ClientConnection = {
    id: randomUUID(),
    link,
    subscriptions: new Map(),
    attachBuffers: new Map(),
    parser: new LineParser((msg) => {
      handleMessage(client, msg as ClientMessage)
    }),
    cameraBounds: null
  }

  clients.add(client)
  console.log(`Client connected id=${client.id.slice(0, 8)} (${clients.size} total)`)

  // Send the shared saved viewport slots to the new client
  send(link, { type: 'saved-viewports', viewports: stateManager.getSavedViewports() })

  // Same for the root node's working directory, which the client needs before
  // it can tell you where a top-level card is about to be created.
  send(link, { type: 'root-cwd', cwd: stateManager.getRootCwd() })
  send(link, { type: 'auto-stamps-enabled', enabled: stateManager.getAutoStampsEnabled() })
  send(link, receptionistStatus())
  send(link, receptionistHolderMessage())
  send(link, { type: 'receptionist-unread', ...receptionist?.unread() ?? { count: 0 } })
  send(link, { type: 'voice-operator-status', running: voiceOperatorPresence.running })
  send(link, { type: 'receptionist-backlog', ...receptionistBacklog?.state ?? { count: 0, held: false, items: [] } })
  send(link, { type: 'agent-names', names: agentNameMap() })

  // Availability is pushed on change, which a client that connected after the
  // last change would never have heard. Replay what is known.
  for (const { nodeId, available } of agentMetaAvailability.snapshot()) {
    send(link, { type: 'agent-meta-availability', nodeId, available })
  }

  return {
    feed: (data) => client.parser.feed(data),
    // Idempotent: a socket error is followed by a close, and both end here.
    close() {
      if (!clients.delete(client)) return
      // The phone's socket dropping, which the phone itself — asleep, or killed — often cannot record.
      if (client.name === MOBILE_CLIENT_NAME) mobileEventsLog.server('client-disconnected', clientLabel(client))
      updateSystemStatsWatched()
      // Kept a while for the device to come back and carry on: see remote-dictation.ts.
      remoteDictation.disconnected(dictationOwner(client))
      // Voice Operator keeps the session a while for the phone to come back and resume it.
      handsFreeStreams.get(client.id)?.close()
      updateHandsFreeClients()
      speechLinks.close(client.id)
      updateReceptionistListener()
      locationBroker.disconnected(client.id)
      phoneVolume.disconnected(client.id)
      browserManager.dropClient(client.id)
      for (const [nodeId, owner] of terminalBorrowers) {
        if (owner === client.id) returnBorrowedSize(nodeId, 'borrower disconnected')
      }
      console.log(`Client disconnected id=${client.id.slice(0, 8)} (${clients.size} total)`)
    }
  }
}

function broadcastToAll(msg: ServerMessage): void {
  clients.forEach((client) => {
    send(client.link, msg)
  })
}

function broadcastToOthers(exclude: ClientConnection, msg: ServerMessage): void {
  clients.forEach((client) => {
    if (client !== exclude) {
      send(client.link, msg)
    }
  })
}

/** How a new agent session's start went: see `untilSessionStarts`. */
type SessionStartOutcome = { kind: 'started' } | { kind: 'timed-out' } | { kind: 'exited'; exitCode: number }

/** Surfaces waiting for their agent's SessionStart: pty session id → how to tell them. */
const pendingSessionStarts = new Map<string, (outcome: SessionStartOutcome) => void>()

/**
 * Resolves once the agent on a pty just spawned has started: its SessionStart
 * hook fired, which is when Claude Code has loaded its transcript and takes
 * input. Or once its pty exits first, or `timeoutMs` passes. Call it in the
 * same tick as the spawn: the hook cannot arrive before then.
 */
function untilSessionStarts(ptyId: PtySessionId, timeoutMs: number): Promise<SessionStartOutcome> {
  return new Promise((resolve) => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const settle = (outcome: SessionStartOutcome): void => {
      if (pendingSessionStarts.get(ptyId) !== settle) return
      pendingSessionStarts.delete(ptyId)
      clearTimeout(timeoutId)
      resolve(outcome)
    }
    pendingSessionStarts.get(ptyId)?.({ kind: 'timed-out' })
    pendingSessionStarts.set(ptyId, settle)
    timeoutId = setTimeout(() => settle({ kind: 'timed-out' }), timeoutMs)
  })
}

// --- Script socket (scripts.sock) ---

/**
 * Manifests under `<SPACETERM_HOME>/mods/`, read once before anything can
 * connect. A mod with no manifest here runs unscoped — see ModRegistry.
 */
const modRegistry = new ModRegistry((line) => serverLog(line))
modRegistry.loadFrom(SOCKET_DIR)
for (const { modId, peer, range } of modRegistry.missingPeers()) {
  serverLog(`[mods] ${modId} names peer ${peer}@${range}, which is not installed`)
}
for (const { modId, capability } of modRegistry.unprovidedCapabilities()) {
  serverLog(`[mods] ${modId} requests ${capability}, which no installed mod provides`)
}

/**
 * The mod-facing API. Everything it is allowed to do is the `ScriptHost`
 * literal below; the dispatch itself lives in script-api.ts, away from the
 * singletons, so it can be tested without a server.
 */
const scriptApi = new ScriptApi({
  getNode: (nodeId) => stateManager.getNode(nodeId),
  // Undefined until startup builds the registry; scripts can connect before then.
  getAgentName: (nodeId) => agentNames?.get(nodeId),
  setAgentName: (nodeId, name, gender) => agentNames ? setAgentName(nodeId, name, gender) : undefined,
  getNodeIdForSession: (surfaceId) => stateManager.getNodeIdForSession(surfaceId),
  getNearestTerminalAncestor: (nodeId) => stateManager.getNearestTerminalAncestor(nodeId),
  log: (line) => serverLog(line),

  // The base's entire understanding of a mod's message: which mod, and pass it
  // on. `payload` is not read here or anywhere else in this repo.
  emitMod: (modId, event, payload) => broadcastToAll({ type: 'mod', modId, event, payload }),
  capabilitiesFor: (modId) => modRegistry.capabilitiesFor(modId),
  fireEvent: (eventId, payload) => ({
    matched: automationRunner?.fireEvent(eventId, payload, Date.now()) ?? 0,
    disabled: automationRunner?.disabledListeners(eventId) ?? 0
  }),
  recordEvent: (event) => broadcastToAll({ type: 'automation-event', event: automationEventLog.record(event, Date.now()) }),

  addMarkdown: (parentId, content, position) => addMarkdownCard(parentId, position, content).id,
  setMarkdown: writeMarkdownContent,
  addAutomation(parentId, patch, position) {
    const node = addAutomationCard(parentId, position)
    applyAutomationPatch(node.id, patch)
    return node.id
  },
  updateAutomation: applyAutomationPatch,
  archive: archiveNode,
  reparent: reparentCard,
  move: (nodeId, { x, y }) => stateManager.moveNode(nodeId, x, y),
  setStamp: (nodeId, stamp) => stateManager.setNodeStamp(nodeId, stamp),
  addBrowser: (parentId, url, profile, position) => addBrowserCard(parentId, url, profile, position).id,
  navigateBrowser: navigateBrowserCard,
  getLocation(askedBy) {
    const located = locationBroker.locate()
    // Said every time, so the log shows who has had the user's position.
    located.then(
      ({ device, fix }) => serverLog(`[location] ${askedBy} was given ${device}'s position (±${Math.round(fix.accuracyMeters)} m)`),
      (err: unknown) => serverLog(`[location] ${askedBy} asked; ${err instanceof Error ? err.message : String(err)}`)
    )
    return located
  },
  notifyUser: (nodeId, body) => notifyPhones({ type: 'block-alert', nodeId, kind: 'manual', title: agentTitle(nodeId), body, always: true }),

  shipIt: shipToSession,

  markUnread: (sessionId) => claudeStateMachine.handleClientMarkUnread(sessionId, true),

  resolveTranscript(node) {
    const cwd = node.cwd
    if (!cwd) return { isFork: false }
    // Walk backwards: the newest session whose transcript still exists on disk.
    const history = node.claudeSessionHistory ?? []
    for (let i = history.length - 1; i >= 0; i--) {
      const candidate = sessionFilePath(cwd, history[i].claudeSessionId)
      if (!fs.existsSync(candidate)) continue
      let isFork = false
      try {
        // fork stamps `forkedFrom` on every copied prefix entry; a non-forked
        // (spawned or root) session's transcript never contains it.
        isFork = fs.readFileSync(candidate, 'utf8').includes('"forkedFrom"')
      } catch { /* leave isFork=false when unreadable */ }
      return { path: candidate, isFork }
    }
    return { isFork: false }
  },

  forkClaude(sourceNodeId, parentId) {
    return new Promise<NodeId>((resolve, reject) => {
      const forkNode = stateManager.getNode(sourceNodeId)
      if (!forkNode || forkNode.type !== 'terminal') {
        return reject(new Error(`node ${sourceNodeId} is not a terminal`))
      }
      const history = forkNode.claudeSessionHistory ?? []
      if (history.length === 0) return reject(new Error('no Claude session history'))
      const forkCwd = forkNode.cwd ?? sessionManager.getCwd(forkNode.sessionId)
      if (!forkCwd) return reject(new Error('cannot determine cwd'))

      let sourceClaudeSessionId: ClaudeSessionId | undefined
      for (let i = history.length - 1; i >= 0; i--) {
        if (fs.existsSync(sessionFilePath(forkCwd, history[i].claudeSessionId))) {
          sourceClaudeSessionId = history[i].claudeSessionId
          break
        }
      }
      if (!sourceClaudeSessionId) return reject(new Error('no session transcript file found on disk'))

      const newClaudeSessionId = forkSession(forkCwd, sourceClaudeSessionId)
      const forkOptions = agentDrivers.claude.buildCreateOptions({
        cwd: forkCwd,
        resumeSessionId: newClaudeSessionId,
        extraArgs: parseExtraCliArgs(forkNode.extraCliArgs)
      })
      const { sessionId: forkPtyId, cols: forkCols, rows: forkRows } = sessionManager.create(forkOptions)
      snapshotManager.addSession(forkPtyId, forkCols, forkRows)

      // Place the new terminal below the specified parent, not the source node.
      const forkPos = computePlacement(stateManager.getState().nodes, parentId, agentSurfaceFootprint(forkCols, forkRows))
      stateManager.createTerminal({
        sessionId: forkPtyId, parentId, x: forkPos.x, y: forkPos.y, cols: forkCols, rows: forkRows,
        cwd: forkCwd, initialTitleHistory: forkNode.shellTitleHistory, insertAfterNodeId: sourceNodeId,
        name: FORK_LABEL, pendingForkTitle: { parentTitle: surfaceTitle(forkNode) }, agentType: 'claude',
      })
      if (forkNode.shellTitleHistory?.length) {
        sessionManager.seedTitleHistory(forkPtyId, forkNode.shellTitleHistory)
      }

      // The pty exists but Claude has not replayed the transcript yet.
      void untilSessionStarts(forkPtyId, FORK_SETTLE_TIMEOUT_MS).then((outcome) => {
        if (outcome.kind === 'timed-out') reject(new Error('Timed out waiting for session to settle'))
        else if (outcome.kind === 'exited') reject(new Error(`Session exited with code ${outcome.exitCode} before settling`))
        // createTerminal seeds the node id from the pty session id, so for a
        // terminal that has never restarted the two are the same value.
        else resolve(nodeIdFromFirstPtySession(forkPtyId))
      })

      serverLog(`[script-fork-claude] Forked terminal ${sourceNodeId.slice(0, 8)} → ${forkPtyId.slice(0, 8)} (parent ${parentId.slice(0, 8)}), waiting for settle...`)
    })
  }
})

/**
 * Bridge one `net.Socket` to the transport-free `ScriptConnection` the API
 * speaks. Writes to a disconnected socket are swallowed: a script that hung up
 * mid-command is normal, not an error.
 */
function scriptConnectionFor(socket: net.Socket): ScriptConnection {
  return {
    send(message) {
      try {
        socket.write(JSON.stringify(message) + '\n')
      } catch { /* disconnected */ }
    },
    close() {
      socket.end()
    },
    onDisconnect(fn) {
      socket.on('close', fn)
      socket.on('error', fn)
    }
  }
}

/** Handle fire-and-forget messages from the hooks socket. No response is sent. */
function handleIngestMessage(msg: IngestMessage): void {
  switch (msg.type) {
    case 'hook': {
      const hookType =
        msg.payload && typeof msg.payload === 'object' && 'hook_event_name' in msg.payload
          ? String(msg.payload.hook_event_name)
          : 'unknown'
      // A nested sub-agent (e.g. a `cursor-agent` run started inside a Claude
      // terminal) inherits SPACETERM_SURFACE_ID and fires its own hooks tagged
      // with this surface's id. Left unfiltered they drive the surface's state
      // machine off a foreign turn, record a session the surface's own agent
      // cannot resume, and seed the per-surface hook log with an id resume-target
      // would later hand back. Drop them here, before anything downstream —
      // logging included. The discriminator is the agent's own transcript root
      // (see hook-agent), so only a *confidently* foreign event is dropped.
      if (isForeignAgentHook(msg.payload, surfaceAgentType(msg.surfaceId))) {
        serverLog(`[ingest] ${msg.surfaceId.slice(0, 8)} dropped foreign ${hookType} from ${hookPayloadAgentType(msg.payload) ?? 'unknown'} on ${surfaceAgentType(msg.surfaceId) ?? 'unknown'} surface`)
        return
      }
      const logEntry =
        JSON.stringify({
          timestamp: localISOTimestamp(),
          hookType,
          payload: msg.payload
        }) + '\n'
      const logPath = path.join(HOOK_LOG_DIR, `${msg.surfaceId}.jsonl`)
      fs.appendFile(logPath, logEntry, (err) => {
        if (err) console.error(`Failed to write hook log: ${err.message}`)
      })

      const hookTime = typeof msg.ts === 'number' ? msg.ts : Date.now()

      // Any hook is genuine agent activity on this surface — tool calls, turn
      // boundaries, and question/notification hooks alike. Recorded here (not in
      // the state machine) so hook types the state machine ignores, like the
      // question notification, still count as an interaction.
      stateManager.recordAgentActivity(msg.surfaceId, hookTime)

      if (hookType === 'PermissionRequest') {
        const prompt = blockingPrompt(msg.payload)
        if (prompt) blockingPrompts.set(msg.surfaceId, prompt)
      }

      // Delegate state transition logic to the state machine
      claudeStateMachine.handleHook(msg.surfaceId, hookType, msg.payload as Record<string, unknown>, hookTime)
      if (hookType === 'Stop') {
        const nodeId = stateManager.getNodeIdForSession(msg.surfaceId)
        if (nodeId) receptionist?.agentTurnEnded(nodeId)
      }

      // Process SessionStart hooks for agent session history tracking
      // (session lifecycle management stays here — not state machine concern)
      if (hookType === 'SessionStart' && msg.payload && typeof msg.payload === 'object') {
        const claudeSessionId = 'session_id' in msg.payload ? asClaudeSessionId(String(msg.payload.session_id)) : ''
        const source = 'source' in msg.payload ? String(msg.payload.source) : 'startup'
        const transcriptPath = typeof msg.payload.transcript_path === 'string' && msg.payload.transcript_path
          ? msg.payload.transcript_path
          : undefined
        if (claudeSessionId) {
          sessionManager.handleClaudeSessionStart(msg.surfaceId, claudeSessionId, source)
          watchAgentTranscript(
            msg.surfaceId,
            surfaceAgentType(msg.surfaceId),
            claudeSessionId,
            sessionManager.getCwd(msg.surfaceId),
            transcriptPath,
          )
        }
      }

      // Cursor rarely emits SessionStart — record chat id from turn boundaries.
      if (
        (hookType === 'UserPromptSubmit' || hookType === 'Stop') &&
        msg.payload &&
        typeof msg.payload === 'object'
      ) {
        ensureNonClaudeSessionRecorded(
          msg.surfaceId,
          msg.payload as Record<string, unknown>,
          hookType === 'Stop' ? 'resume' : 'startup',
        )
      }

      if (hookType === 'SessionStart') pendingSessionStarts.get(msg.surfaceId)?.({ kind: 'started' })

      if (hookType === 'UserPromptSubmit' && msg.payload && typeof msg.payload === 'object' && 'prompt' in msg.payload) {
        const promptNodeId = stateManager.getNodeIdForSession(msg.surfaceId)
        if (promptNodeId) void forkTitler.onPrompt(promptNodeId, msg.payload.prompt)
      }
      break
    }

    case 'voice-dictation': {
      dictationPresence.mac({ active: msg.active === true, launch: String(msg.launch), seq: Number(msg.seq) })
      break
    }

    case 'voice-command': {
      const text = msg.text.trim()
      if (!text) break
      // Command mode is dictated on the Mac, so the Mac takes Control.
      if (!receptionist) break
      setReceptionistHolder(DESKTOP_DEVICE)
      void receptionist.hear(text, 'spoken')
      break
    }

    case 'emit-markdown': {
      const parentNodeId = stateManager.getNodeIdForSession(msg.surfaceId)
      if (!parentNodeId) {
        serverLog(`[emit-markdown] Unknown surfaceId: ${msg.surfaceId}`)
        break
      }
      addMarkdownCard(parentNodeId, undefined, msg.content)
      break
    }

    case 'emit-markdown-on-parent': {
      const callerNodeId = stateManager.getNodeIdForSession(msg.surfaceId)
      if (!callerNodeId) {
        console.error(`[emit-markdown-on-parent] Unknown surfaceId: ${msg.surfaceId}`)
        break
      }
      const targetNodeId = stateManager.getNearestTerminalAncestor(callerNodeId)
      if (!targetNodeId) {
        console.error(`[emit-markdown-on-parent] No terminal ancestor for ${callerNodeId.slice(0, 8)}`)
        break
      }
      addMarkdownCard(targetNodeId, undefined, msg.content)
      break
    }

    case 'show-user-images': {
      const nodeId = stateManager.getNodeIdForSession(msg.surfaceId)
      if (!nodeId) {
        serverLog(`[show-user-images] Unknown surfaceId: ${msg.surfaceId}`)
        break
      }
      void showUserImages(nodeId, msg.images, msg.summary)
      break
    }

    case 'spawn-claude-surface': {
      const spawnParentNodeId = stateManager.getNodeIdForSession(msg.surfaceId)
      if (!spawnParentNodeId) {
        console.error(`[spawn-claude-surface] Unknown surfaceId: ${msg.surfaceId}`)
        break
      }
      try {
        spawnClaudeSurface(spawnParentNodeId, sessionManager.getCwd(msg.surfaceId), msg.prompt, msg.title)
        console.log(`[spawn-claude-surface] Created terminal "${msg.title}" parented to ${spawnParentNodeId.slice(0, 8)}`)
      } catch (err: any) {
        console.error(`[spawn-claude-surface] Failed: ${err.message}`)
      }
      break
    }

    case 'fork-claude-surface': {
      const forkSrcNodeId = stateManager.getNodeIdForSession(msg.surfaceId)
      if (!forkSrcNodeId) {
        console.error(`[fork-claude-surface] Unknown surfaceId: ${msg.surfaceId}`)
        break
      }
      try {
        const forkSrcNode = stateManager.getNode(forkSrcNodeId)
        if (!forkSrcNode || forkSrcNode.type !== 'terminal') {
          console.error(`[fork-claude-surface] Node ${forkSrcNodeId} is not a terminal`)
          break
        }
        const history = forkSrcNode.claudeSessionHistory ?? []
        if (history.length === 0) {
          console.error(`[fork-claude-surface] No Claude session history for ${forkSrcNodeId.slice(0, 8)}`)
          break
        }
        const forkCwd = forkSrcNode.cwd ?? sessionManager.getCwd(forkSrcNode.sessionId)
        if (!forkCwd) {
          console.error(`[fork-claude-surface] Cannot determine cwd for ${forkSrcNodeId.slice(0, 8)}`)
          break
        }
        let sourceClaudeSessionId: ClaudeSessionId | undefined
        for (let i = history.length - 1; i >= 0; i--) {
          if (fs.existsSync(sessionFilePath(forkCwd, history[i].claudeSessionId))) {
            sourceClaudeSessionId = history[i].claudeSessionId
            break
          }
        }
        if (!sourceClaudeSessionId) {
          console.error(`[fork-claude-surface] No session transcript found on disk for ${forkSrcNodeId.slice(0, 8)}`)
          break
        }

        const newClaudeSessionId = forkSession(forkCwd, sourceClaudeSessionId)
        const forkOptions = agentDrivers.claude.buildCreateOptions({ cwd: forkCwd, resumeSessionId: newClaudeSessionId, prompt: msg.prompt, extraArgs: parseExtraCliArgs(forkSrcNode.extraCliArgs) })
        const { sessionId: forkPtyId, cols: forkCols, rows: forkRows } = sessionManager.create(forkOptions)
        snapshotManager.addSession(forkPtyId, forkCols, forkRows)

        const forkPos = computePlacement(stateManager.getState().nodes, forkSrcNodeId, agentSurfaceFootprint(forkCols, forkRows))
        stateManager.createTerminal({
          sessionId: forkPtyId, parentId: forkSrcNodeId, x: forkPos.x, y: forkPos.y,
          cols: forkCols, rows: forkRows, cwd: forkCwd,
          initialTitleHistory: forkSrcNode.shellTitleHistory, name: forkName(msg.title), agentType: 'claude',
        })
        if (forkSrcNode.shellTitleHistory?.length) {
          sessionManager.seedTitleHistory(forkPtyId, forkSrcNode.shellTitleHistory)
        }

        console.log(`[fork-claude-surface] Forked "${msg.title}" from ${forkSrcNodeId.slice(0, 8)} → ${forkPtyId.slice(0, 8)} (claude session ${newClaudeSessionId.slice(0, 8)})`)
      } catch (err: any) {
        console.error(`[fork-claude-surface] Failed: ${err.message}`)
      }
      break
    }

    case 'spaceterm-broadcast': {
      const broadcastNodeId = stateManager.getNodeIdForSession(msg.surfaceId)
      if (!broadcastNodeId) {
        console.error(`[spaceterm-broadcast] Unknown surfaceId: ${msg.surfaceId}`)
        break
      }
      scriptApi.broadcast('broadcast', broadcastNodeId, {
        type: 'broadcast',
        nodeId: broadcastNodeId,
        surfaceId: msg.surfaceId,
        content: msg.content,
      })
      break
    }

    case 'play-sound': {
      broadcastToAll({ type: 'play-sound', sound: msg.sound })
      break
    }

    case 'status-line': {
      // A nested sub-agent's status-line reaches this surface's id the same way
      // its hooks do (see the 'hook' case). Unfiltered it overwrites the
      // surface's context-% and model with a foreign agent's, and records a
      // session its own agent cannot resume. Drop a confidently-foreign one.
      if (isForeignAgentHook(msg.payload, surfaceAgentType(msg.surfaceId))) {
        serverLog(`[ingest] ${msg.surfaceId.slice(0, 8)} dropped foreign status-line from ${hookPayloadAgentType(msg.payload) ?? 'unknown'} on ${surfaceAgentType(msg.surfaceId) ?? 'unknown'} surface`)
        break
      }
      // Delegate state logic (stale timer reset, stuck recovery) to state machine
      claudeStateMachine.handleStatusLine(msg.surfaceId)

      const logEntry =
        JSON.stringify({
          timestamp: localISOTimestamp(),
          type: 'status-line',
          payload: msg.payload
        }) + '\n'
      const slLogPath = path.join(HOOK_LOG_DIR, `${msg.surfaceId}.jsonl`)
      fs.appendFile(slLogPath, logEntry, (err) => {
        if (err) console.error(`Failed to write status-line log: ${err.message}`)
      })

      // Spend and context size, which automation cards total per run. Claude's
      // `cost` is a running total for the session; the context_window token
      // counts are the current context, not cumulative.
      const costUsd = (msg.payload?.cost as Record<string, unknown> | undefined)?.total_cost_usd
      const window = msg.payload?.context_window as Record<string, unknown> | undefined
      const inputTokens = window?.total_input_tokens
      const outputTokens = window?.total_output_tokens
      stateManager.updateClaudeUsage(msg.surfaceId, {
        ...(typeof costUsd === 'number' && Number.isFinite(costUsd) ? { costUsd } : {}),
        ...(typeof inputTokens === 'number' && typeof outputTokens === 'number' ? { contextTokens: inputTokens + outputTokens } : {}),
      })

      // Context window remaining %. Right after a compaction the status line
      // reads zero, so `ClaudeContextPercent` estimates from the transcript.
      const cw = msg.payload?.context_window as Record<string, unknown> | undefined
      if (cw) {
        const remainingPercent = claudeContextPercent.observeStatusLine(msg.surfaceId, msg.payload?.session_id, cw)
        if (remainingPercent != null) {
          stateManager.updateClaudeContextPercent(msg.surfaceId, remainingPercent)
        }
      }

      // Extract model display name (Claude + Cursor share this shape)
      const model = msg.payload?.model as { display_name?: string } | undefined
      if (model?.display_name) {
        stateManager.updateClaudeModel(msg.surfaceId, model.display_name)
      }
      const effort = parseStatusLineEffort(msg.payload as Record<string, unknown> | undefined)
      if (effort) stateManager.updateClaudeEffort(msg.surfaceId, effort)

      // Cursor (and similar) often skip SessionStart; statusLine still carries session_id.
      if (msg.payload && typeof msg.payload === 'object') {
        ensureNonClaudeSessionRecorded(msg.surfaceId, msg.payload as Record<string, unknown>, 'startup')
      }
      break
    }

    default: {
      // The hooks socket is fire-and-forget, so there is nobody to reply to —
      // without this branch an unhandled ingest message vanished silently.
      const unknownType = unhandledVariant(msg)
      console.error(`[ingest] Unknown message type: ${unknownType}`)
      break
    }
  }
}

/**
 * Spawn a pty and hang a terminal node for it off `parentId` — at `x`/`y` if
 * given, otherwise wherever placement finds room.
 */
function spawnTerminalNode(
  parentId: NodeId,
  options: CreateOptions | undefined,
  extra: { x?: number; y?: number; initialTitleHistory?: string[]; name?: string; agentType: AgentType | undefined },
): { sessionId: PtySessionId; cols: number; rows: number } {
  const { sessionId, cols, rows } = sessionManager.create(options)
  snapshotManager.addSession(sessionId, cols, rows)
  const cwd = sessionManager.getCwd(sessionId)
  const pos = extra.x != null && extra.y != null
    ? { x: extra.x, y: extra.y }
    : computePlacement(
      stateManager.getState().nodes,
      parentId,
      extra.agentType ? agentSurfaceFootprint(cols, rows) : terminalPixelSize(cols, rows),
    )
  console.log(`[terminal-create] parent=${parentId.slice(0, 8)} termPos=(${pos.x}, ${pos.y}) requestedPos=(${extra.x}, ${extra.y})`)
  stateManager.createTerminal({
    sessionId, parentId, x: pos.x, y: pos.y, cols, rows, cwd,
    initialTitleHistory: extra.initialTitleHistory, name: extra.name, agentType: extra.agentType
  })
  if (extra.initialTitleHistory?.length) {
    sessionManager.seedTitleHistory(sessionId, extra.initialTitleHistory)
  }
  return { sessionId, cols, rows }
}

/**
 * Run a command in a directory node's cwd for a client, and answer with a
 * `directory-command-result` once it exits. `env` is layered over the server's
 * own.
 */
function runInDirectory(
  client: ClientConnection,
  seq: number,
  nodeId: NodeId,
  command: string,
  args: string[],
  opts: { timeout: number; env?: Record<string, string> },
): void {
  const reply = (ok: boolean, error?: string) =>
    send(client.link, { type: 'directory-command-result', seq, ok, error })
  const dirNode = stateManager.getNode(nodeId)
  if (!dirNode || dirNode.type !== 'directory') {
    reply(false, 'not a directory node')
    return
  }
  const env = { ...process.env, ...opts.env }
  execFile(command, args, { cwd: resolveFilePath(dirNode.cwd), timeout: opts.timeout, env }, (err, _stdout, stderr) => {
    if (!err) {
      reply(true)
      return
    }
    const error = stderr.trim() || err.message
    serverLog(`[${command} ${args.join(' ')}] ${dirNode.cwd}: ${sanitizeForLog(error)}`)
    reply(false, error)
  })
}

/** What this build serves on the client socket. */
const CLIENT_PROTOCOL_RANGE = { min: MIN_CLIENT_PROTOCOL_VERSION, current: CLIENT_PROTOCOL_VERSION }

function handleMessage(client: ClientConnection, msg: ClientMessage): void {
  switch (msg.type) {
    case 'client-hello': {
      const { compatible, error } = checkProtocolVersion(msg.protocolVersion, CLIENT_PROTOCOL_RANGE)
      const who = msg.client ?? 'unknown client'
      client.name = msg.client
      client.protocolVersion = msg.protocolVersion
      updateHandsFreeClients()
      if (client.name === MOBILE_CLIENT_NAME) mobileEventsLog.server('client-connected', clientLabel(client), { protocol: msg.protocolVersion })
      if (isClientDevice(msg.device)) {
        client.device = { id: msg.device.id, label: msg.device.label }
        updateReceptionistListener()
      }
      serverLog(
        compatible
          ? `[client] ${who} connected on protocol v${msg.protocolVersion}`
          : `[client] ${who} rejected: ${error}`
      )
      send(client.link, {
        type: 'client-hello-result',
        seq: msg.seq,
        compatible,
        protocolVersion: CLIENT_PROTOCOL_VERSION,
        minProtocolVersion: MIN_CLIENT_PROTOCOL_VERSION,
        ...(compatible ? {} : { error })
      })
      break
    }

    case 'server-restart': {
      const refused = restartServer('client', () => send(client.link, { type: 'server-restarted', seq: msg.seq }))
      if (refused) send(client.link, { type: 'server-error', seq: msg.seq, message: refused })
      break
    }

    case 'browser-watch':
      browserManager.watch(client.id, msg.nodeId, { live: msg.live, scale: msg.scale, viewport: msg.viewport })
      break

    case 'browser-unwatch':
      browserManager.unwatch(client.id, msg.nodeId)
      break

    case 'browser-ack':
      browserManager.ack(client.id, msg.nodeId)
      break

    case 'browser-input':
      browserManager.input(msg.nodeId, msg.input)
      break

    case 'browser-history':
      browserManager.history(msg.nodeId, msg.action)
      break

    case 'canvas-pause': {
      const resuming = client.canvasPaused === true && !msg.paused
      client.canvasPaused = msg.paused
      if (resuming) {
        for (const sessionId of owedOnResume(client)) {
          const snap = snapshotManager.currentSnapshot(sessionId)
          if (snap) send(client.link, snap)
        }
      }
      break
    }

    case 'location-reply': {
      if ('fix' in msg) {
        if (isLocationFix(msg.fix)) locationBroker.answer(client.id, msg.requestId, { ok: true, fix: msg.fix })
        else locationBroker.answer(client.id, msg.requestId, { ok: false, error: 'it sent a malformed position' })
      } else {
        locationBroker.answer(client.id, msg.requestId, { ok: false, error: String(msg.error) })
      }
      break
    }

    case 'device-volume-reply': {
      if ('reading' in msg) {
        phoneVolume.answer(client.id, msg.requestId, isVolumeReading(msg.reading) ? msg.reading : new Error('it sent a malformed volume'))
      } else {
        phoneVolume.answer(client.id, msg.requestId, new Error(String(msg.error)))
      }
      break
    }

    case 'push-token': {
      apns.register(msg.deviceId, msg.token, typeof msg.host === 'string' && msg.host ? msg.host : undefined)
      break
    }

    case 'system-stats-watch': {
      client.watchesSystemStats = msg.watching
      updateSystemStatsWatched()
      if (msg.watching) send(client.link, { type: 'system-stats', snapshot: systemStats.current() })
      break
    }

    case 'usage-report-query': {
      send(client.link, { type: 'usage-report-result', seq: msg.seq, snapshot: usageTracker.current() })
      break
    }

    case 'restart-flag-query': {
      const flag = readRestartFlag()
      send(client.link, {
        type: 'restart-flag-result',
        seq: msg.seq,
        required: flag !== null,
        reason: flag?.reason ?? ''
      })
      break
    }

    case 'receptionist-stop': {
      // Talked over before the phone could stop it: heard up to when they began, within reason.
      cutInOnReceptionist(msg.cutInMsAgo)
      break
    }

    case 'receptionist-hold': {
      const device = client.device
      if (!device) break
      const holder = stateManager.getReceptionistHolder()
      const action = msg.action
      switch (action) {
        case 'release':
          if (holder?.deviceId === device.id) setReceptionistHolder(null)
          break
        case 'mute':
        case 'unmute':
          setReceptionistMuted(device.id, action === 'mute')
          break
        case 'speak-here':
        case 'take':
          if (action === 'speak-here') setReceptionistMuted(device.id, false)
          setReceptionistHolder({ deviceId: device.id, label: device.label })
          break
        default:
          serverLog(`[receptionist] unknown hold action: ${unhandledVariant(action)}`)
      }
      break
    }

    case 'receptionist-hold-backlog':
      receptionist?.holdBacklog(msg.held)
      break

    case 'receptionist-read':
      // A v14 client's: on screen a second, which is not reading.
      break

    case 'receptionist-mark':
      receptionist?.mark(msg.of, msg.part, msg.char)
      break

    case 'receptionist-read-all':
      receptionist?.readAll()
      break

    case 'receptionist-replay': {
      if (!receptionist) break
      const { of, part } = msg
      void receptionist.replay(of, part, speechFor(client), (playing) => {
        send(client.link, { type: 'receptionist-replaying', playing: playing ? { of, part } : null })
      }).then((refused) => {
        if (refused) send(client.link, { type: 'receptionist-replaying', playing: null, refused })
      })
      break
    }

    case 'receptionist-replay-stop':
      receptionist?.stopReplay()
      break

    case 'receptionist-read-aloud':
      // On this device, as a replay is: Control stays where it is, muted or not.
      void receptionist?.readAloud(speechFor(client)).then((refused) => {
        if (refused) send(client.link, { type: 'receptionist-replaying', playing: null, refused })
      })
      break

    case 'control-image': {
      const image = controlImages.read(msg.id, msg.size)
      send(client.link, image
        ? { type: 'control-image-result', seq: msg.seq, id: msg.id, mime: image.mime, data: image.data.toString('base64') }
        : { type: 'control-image-result', seq: msg.seq, id: msg.id, error: 'That picture is no longer kept.' })
      break
    }

    case 'receptionist-transcript': {
      const count = Math.max(1, Math.min(200, Math.floor(msg.count)))
      const page = REAL_RECEPTIONIST_RECORD.page(msg.before, count, transcriptSpeakers())
      send(client.link, { type: 'receptionist-transcript-result', seq: msg.seq, more: page.more, entries: transcriptEntriesFor(client, page.entries) })
      break
    }

    case 'mobile-app-install': {
      const installId = typeof msg.installId === 'string' && /^[0-9A-F-]{36}$/i.test(msg.installId) ? msg.installId : undefined
      void mobileAppInstaller.install(installId).then((outcome) => {
        if ('installUrl' in outcome) offerDownload([client])
        send(client.link, {
          type: 'mobile-app-install-result',
          seq: msg.seq,
          ok: outcome.ok,
          message: outcome.message,
          ...('installUrl' in outcome ? { installUrl: outcome.installUrl } : {}),
        })
      })
      break
    }

    case 'action-button-shortcut': {
      void actionButtonShortcut.prepare().catch((err: unknown) => ({ ok: false as const, message: `The Mac could not make the shortcut: ${err instanceof Error ? err.message : String(err)}` })).then((outcome) => {
        send(client.link, {
          type: 'action-button-shortcut-result',
          seq: msg.seq,
          ...(outcome.ok ? { ok: true, urlPath: outcome.urlPath } : { ok: false, message: outcome.message }),
        })
      })
      break
    }

    case 'speak-toggle': {
      void directSpeech.toggle(msg.text).then((outcome) => {
        // To the client that pressed the key: the toast it may raise belongs to
        // one person.
        send(client.link, { type: 'speak-toggle-result', seq: msg.seq, outcome })
      })
      break
    }

    case 'speak-stop': {
      void directSpeech.stop()
      break
    }

    case 'create': {
      const { sessionId, cols, rows } = sessionManager.create(msg.options)
      send(client.link, { type: 'created', seq: msg.seq, sessionId, cols, rows })
      break
    }

    case 'list': {
      const sessions = sessionManager.list()
      send(client.link, { type: 'listed', seq: msg.seq, sessions })
      break
    }

    case 'attach': {
      const sessionId = msg.sessionId

      // We replay terminal state by serializing the server-side headless
      // emulator (scrollback + screen + modes + alt buffer) rather than the
      // truncated raw byte buffer, which loses the one-time mode-setup
      // sequences for long-running TUI sessions.
      //
      // The cut between serialized state and live feed must be exact. These two
      // statements run in one synchronous block, so no onData chunk can slip
      // between them: from here on, live output for this session is queued in
      // attachBuffers (see broadcastToAttached) instead of being sent, and the
      // drain barrier inside serializeForAttach captures exactly the data
      // parsed before this point.
      client.subscriptions.set(sessionId, 'live')
      const liveBuffer: ServerMessage[] = []
      client.attachBuffers.set(sessionId, liveBuffer)

      snapshotManager.serializeForAttach(sessionId, (state) => {
        // The client may have disconnected during the (sub-frame) drain.
        if (!clients.has(client)) return

        send(client.link, {
          type: 'attached',
          seq: msg.seq,
          sessionId,
          scrollback: state ?? ''
        })

        // Stop buffering and flush queued live output in order — everything
        // after the serialized cut. Subsequent output goes live normally.
        // Skipped when this attach was superseded mid-drain: the card lost
        // focus (snapshot mode dropped the buffer) or re-attached (a newer
        // buffer owns the session now), and either way this output is stale.
        if (client.attachBuffers.get(sessionId) !== liveBuffer) return
        client.attachBuffers.delete(sessionId)
        for (const queued of liveBuffer) send(client.link, queued)
      })
      break
    }

    case 'detach': {
      client.subscriptions.delete(msg.sessionId)
      client.attachBuffers.delete(msg.sessionId)
      send(client.link, { type: 'detached', seq: msg.seq, sessionId: msg.sessionId })
      break
    }

    case 'destroy': {
      sessionManager.destroy(msg.sessionId)
      unsubscribeAll(msg.sessionId)
      send(client.link, { type: 'destroyed', seq: msg.seq })
      break
    }

    case 'write': {
      sessionManager.write(msg.sessionId, msg.data)
      // Interacting with the terminal only marks it read — state is derived from
      // hooks + transcript, not keystrokes.
      claudeStateMachine.handleClientInteract(msg.sessionId)
      // Enter: the user is working the agent themselves, so Control stops
      // watching it. Not any write: focus reports and the like are not typing.
      if (msg.data.includes('\r')) {
        const typedInto = stateManager.getNodeIdForSession(msg.sessionId)
        if (typedInto) receptionist?.userTookOver(typedInto)
      }
      break
    }

    case 'dictation-start': {
      const seq = msg.seq
      void remoteDictation.start(dictationOwner(client), msg.sampleRate, msg.forControl === true).then((outcome) => {
        send(client.link, outcome.ok
          ? { type: 'dictation-started', seq, id: outcome.value }
          : { type: 'server-error', seq, message: outcome.error })
      })
      break
    }

    case 'dictation-audio': {
      remoteDictation.audio(dictationOwner(client), msg.id, Buffer.from(msg.pcm, 'base64'), typeof msg.at === 'number' ? msg.at : undefined)
      break
    }

    case 'dictation-resume': {
      const outcome = remoteDictation.resume(dictationOwner(client), msg.id)
      serverLog(`[dictation] client=${client.id.slice(0, 8)} resume ${outcome.ok ? `from ${outcome.value} samples` : `failed: ${outcome.error}`}`)
      send(client.link, outcome.ok
        ? { type: 'dictation-resumed', seq: msg.seq, received: outcome.value }
        : { type: 'server-error', seq: msg.seq, message: outcome.error })
      break
    }

    case 'dictation-finish': {
      const seq = msg.seq
      void remoteDictation.finish(dictationOwner(client), msg.id).then((outcome) => {
        serverLog(`[dictation] client=${client.id.slice(0, 8)} ${outcome.ok ? `${outcome.value.length} chars` : `failed: ${outcome.error}`}`)
        send(client.link, outcome.ok
          ? { type: 'dictation-result', seq, text: outcome.value }
          : { type: 'server-error', seq, message: outcome.error })
      })
      break
    }

    case 'dictation-cancel': {
      remoteDictation.cancel(dictationOwner(client), msg.id)
      break
    }

    case 'hands-free-mac': {
      voiceOperatorHandsFree.setMac(msg.on)
      break
    }

    case 'speech-link-open': {
      speechLinks.open(client.id)
      break
    }

    case 'speech-link-line': {
      speechLinks.line(client.id, msg.line)
      break
    }

    case 'speech-link-close': {
      speechLinks.close(client.id)
      break
    }

    case 'hands-free-stream-open': {
      handsFreeStreams.get(client.id)?.close()
      const key = `stream:${client.id}`
      const stream = voiceOperatorHandsFree.openStream(
        (line) => {
          let event: VoiceOperatorEvent | undefined
          try { event = JSON.parse(line) as VoiceOperatorEvent } catch { /* not ours to judge */ }
          if (event) {
            // Acted on here, before the phone has it; the phone only shows it and plays its sounds.
            const holder = client.device ? { deviceId: client.device.id, label: client.device.label } : undefined
            actOnHandsFree(event, holder)
            handsFreePresence.see(key, event)
          }
          send(client.link, { type: 'hands-free-stream', kind: 'line', line })
        },
        () => {
          // Before the check below: a stream closed to be replaced, or by the phone, still held Control if it was mid-utterance.
          handsFreePresence.gone(key)
          if (handsFreeStreams.get(client.id) !== stream) return
          handsFreeStreams.delete(client.id)
          send(client.link, { type: 'hands-free-stream', kind: 'closed' })
        },
      )
      if (stream) handsFreeStreams.set(client.id, stream)
      else send(client.link, { type: 'hands-free-stream', kind: 'closed' })
      break
    }

    case 'hands-free-stream-line': {
      handsFreeStreams.get(client.id)?.write(msg.line)
      break
    }

    case 'hands-free-stream-close': {
      const stream = handsFreeStreams.get(client.id)
      handsFreeStreams.delete(client.id)
      stream?.close()
      break
    }

    case 'receptionist-say': {
      const text = msg.text.trim()
      if (!receptionist) {
        remoteDictation.delivered(dictationOwner(client))
        break
      }
      const route = routeWords(text)
      // A dictation for Control caught nothing for it: whatever its start stopped carries on.
      if (route === 'nothing') {
        receptionist.heardNothing(false)
        remoteDictation.delivered(dictationOwner(client))
        break
      }
      if (route === 'quiet') {
        quietReceptionist(text, client.device?.label ?? 'a client', false, true)
        remoteDictation.delivered(dictationOwner(client))
        break
      }
      // Typing in its transcript is writing to Control: as speaking to it
      // does, it brings Control here. Not the phone's microphone button,
      // which leaves it where it is: the transcript's holder badge says
      // where, and the phone plays a jingle when nobody holds it, so no reply
      // is coming.
      if (client.device && msg.staysPut !== true) setReceptionistHolder({ deviceId: client.device.id, label: client.device.label })
      // Writing to Control at the Mac says the user is here: Voice Operator plays speech for them on
      // the Mac, not in its phone app, until they next talk from the phone.
      if (client.device?.id === DESKTOP_DEVICE.deviceId) void speechVoiceOperator.userHere('mac', 'wrote to Control at the Mac')
      // Heard before the dictation that carried the words lets go, so that
      // letting go finds them already taken rather than resuming without them.
      void receptionist.hear(text, msg.spoken === true ? 'spoken' : 'typed')
      remoteDictation.delivered(dictationOwner(client))
      break
    }

    case 'terminal-borrow-size': {
      const { cols, rows } = clampBorrowedTerminalSize(msg.cols, msg.rows)
      if (!stateManager.borrowTerminalSize(msg.nodeId, cols, rows)) {
        send(client.link, { type: 'server-error', seq: msg.seq, message: 'Only a terminal surface can be resized' })
        break
      }
      terminalBorrowers.set(msg.nodeId, client.id)
      applyNodeSize(msg.nodeId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'terminal-return-size': {
      // Only the borrower gives it back; another client's stale return must
      // not cut someone else's borrow short.
      if (terminalBorrowers.get(msg.nodeId) === client.id) returnBorrowedSize(msg.nodeId, 'returned')
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'terminal-buffer-text': {
      const node = stateManager.getNode(msg.nodeId)
      if (node?.type !== 'terminal') {
        send(client.link, { type: 'terminal-buffer-text-result', seq: msg.seq, text: null })
        break
      }
      snapshotManager.bufferText(node.sessionId, (text) => {
        send(client.link, { type: 'terminal-buffer-text-result', seq: msg.seq, text })
      })
      break
    }

    case 'app-behind': {
      if (typeof msg.deviceId !== 'string' || msg.deviceId === '') break
      const behind = { native: msg.behind === true, web: msg.web === true }
      if (behind.native || behind.web) devicesBehind.set(msg.deviceId, behind)
      else devicesBehind.delete(msg.deviceId)
      break
    }

    case 'client-log': {
      serverLog(`[${client.name ?? 'client'} ${client.id.slice(0, 8)}] ${String(msg.message).slice(0, 2000)}`)
      break
    }

    case 'mobile-events': {
      mobileEventsLog.write(msg.events, clientLabel(client))
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'notifications-query': {
      send(client.link, { type: 'notifications-result', seq: msg.seq, notifications: notificationLog.list() })
      break
    }

    case 'automation-events-query': {
      send(client.link, { type: 'automation-events-result', seq: msg.seq, events: automationEventLog.list() })
      break
    }

    case 'agent-memory-query': {
      const seq = msg.seq
      void readAgentMemoryBytes().then((bytes) => send(client.link, { type: 'agent-memory-result', seq, bytes }))
      break
    }

    case 'ship-it': {
      const target = stateManager.getNode(msg.nodeId)
      if (!target || target.type !== 'terminal' || !target.alive) {
        send(client.link, { type: 'server-error', seq: msg.seq, message: 'Ship it needs a live terminal surface' })
        break
      }
      shipToSession(target.sessionId, msg.text, true)
      // The user's own Ship it, never Control's (that calls shipToSession itself).
      receptionist?.userTookOver(target.id)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    // --- Node state mutation messages ---

    case 'node-sync-request': {
      // The scripts socket rides along on a copy, so it is never persisted: see `ServerState.scriptsSocketPath`.
      send(client.link, { type: 'sync-state', seq: msg.seq, state: { ...stateManager.getState(), scriptsSocketPath: SCRIPTS_SOCKET_PATH } })
      // Send file content for all watched file-backed markdowns
      for (const nodeId of fileContentManager.getWatchedNodeIds()) {
        const fileContent = fileContentManager.getContent(nodeId)
        if (fileContent !== null) {
          send(client.link, { type: 'file-content', nodeId, content: fileContent })
        }
      }
      break
    }

    case 'node-move': {
      stateManager.moveNode(msg.nodeId, msg.x, msg.y)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-batch-move': {
      stateManager.batchMoveNodes(msg.moves)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-rename': {
      stateManager.renameNode(msg.nodeId, msg.name)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-set-color': {
      stateManager.setNodeColor(msg.nodeId, msg.colorPresetId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-regenerate-auto-stamp': {
      autoStamper?.regenerate(msg.nodeId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-set-stamp': {
      // The one field here the wire could fill with anything: every renderer
      // path draws from NODE_STAMPS, so an unknown value is refused, not stored.
      if (isNodeStamp(msg.stamp)) stateManager.setNodeStamp(msg.nodeId, msg.stamp)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-archive': {
      archiveNode(msg.nodeId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-unarchive': {
      restoreArchiveEntry(msg.parentNodeId, msg.path)
      // No `created` reply even for a single terminal: a group can restore any
      // number of them, and the cards attach to their own ptys as they mount.
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-archive-delete': {
      stateManager.deleteArchivedNode(msg.parentNodeId, msg.path)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'undo-buffer-push': {
      stateManager.pushUndoEntry(msg.entry)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'undo-buffer-set-cursor': {
      stateManager.setUndoCursor(msg.cursor)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-bring-to-front': {
      stateManager.bringToFront(msg.nodeId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-reparent': {
      reparentCard(msg.nodeId, msg.newParentId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'node-swap-parent-child': {
      const swapParent = stateManager.getNode(msg.nodeId)
      const swapChild = stateManager.getNode(msg.childId)

      if (!swapParent || !swapChild || swapChild.parentId !== msg.nodeId || msg.nodeId === 'root') {
        send(client.link, { type: 'mutation-ack', seq: msg.seq })
        break
      }

      // Collect all nodes whose parentId will change
      const affectedIds = [msg.nodeId, msg.childId]
      for (const node of Object.values(stateManager.getState().nodes)) {
        if (node.parentId === msg.childId) {
          affectedIds.push(node.id)
        }
      }

      // Stop file watchers for affected file-backed markdown nodes
      for (const id of affectedIds) {
        const node = stateManager.getNode(id)
        if (node?.type === 'markdown' && node.fileBacked) {
          fileContentManager.stopWatching(id)
        }
      }

      stateManager.swapParentChild(msg.nodeId, msg.childId)

      // Restart file watchers under new parents
      for (const id of affectedIds) {
        const node = stateManager.getNode(id)
        if (node?.type === 'markdown' && node.fileBacked) {
          const newParent = stateManager.getNode(node.parentId)
          if (newParent?.type === 'file') {
            const cwd = ancestorCwd(stateManager.getState().nodes, newParent.id)
            const filePath = resolveFilePath(newParent.filePath, cwd)
            fileContentManager.startWatching(id, newParent.id, filePath)
          }
        }
      }

      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'terminal-create': {
      try {
        const request = agentRequestFrom(msg.options)
        const agentType: AgentType | undefined = request?.agentType
        let options: CreateOptions | undefined
        if (request) {
          const spec: AgentLaunchSpec = request.agentType === 'claude'
            // A Claude surface with no explicit prompt inherits one from its
            // markdown ancestors.
            ? { ...request.spec, prompt: request.spec.prompt ?? gatherAncestorPrompt(stateManager.getState().nodes, msg.parentId) }
            : request.spec
          options = agentDrivers[request.agentType].buildCreateOptions(spec)
        } else {
          options = msg.options
        }
        const { sessionId, cols, rows } = spawnTerminalNode(msg.parentId, options, {
          x: msg.x, y: msg.y, initialTitleHistory: msg.initialTitleHistory, name: msg.initialName, agentType,
        })
        send(client.link, { type: 'created', seq: msg.seq, sessionId, cols, rows })
        if (msg.initialInput) promptedCommands.run(sessionId, msg.initialInput)
      } catch (err: any) {
        console.error(`terminal-create failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `terminal-create failed: ${err.message}` })
      }
      break
    }

    case 'terminal-resize': {
      const tNode = stateManager.getNode(msg.nodeId)
      // Previously fell back to using the node id as a pty id. That can only
      // ever name a live pty when node id == pty id, in which case getNode
      // would have succeeded — so the fallback was reachable only when there is
      // nothing to resize. Skipping is what it was already effectively doing.
      if (!tNode || tNode.type !== 'terminal') {
        send(client.link, { type: 'mutation-ack', seq: msg.seq })
        break
      }
      // The only door into terminal sizing, so the only place limits need
      // enforcing — the GUI, the emergency terminal and anything else all
      // arrive here, and the daemon casts to uint16 without checking.
      const { cols, rows } = clampTerminalSize(msg.cols, msg.rows)
      const ptyId = tNode.sessionId
      // A dead surface has neither a pty nor a headless emulator; both calls
      // no-op, and the size lands on the node so a revive spawns at it.
      sessionManager.resize(ptyId, cols, rows)
      snapshotManager.resize(ptyId, cols, rows)
      // A deliberate resize ends any borrow; this size is the surface's own now.
      stateManager.updateTerminalSize(ptyId, cols, rows)
      terminalBorrowers.delete(msg.nodeId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'terminal-reincarnate': {
      try {
        const rNode = stateManager.getNode(msg.nodeId)
        if (!rNode || rNode.type !== 'terminal' || rNode.alive) {
          send(client.link, { type: 'mutation-ack', seq: msg.seq })
          break
        }
        const rExtraArgs = parseExtraCliArgs(rNode.extraCliArgs)
        const rRequest = agentRequestFrom(msg.options)
        let rOptions: CreateOptions | undefined
        if (rRequest) {
          // The surface's Extra CLI arguments apply to every agent. The Claude
          // branch used to drop them here while restart, unarchive and revive
          // all passed them — an inconsistency that only survived because each
          // path built its own command line.
          rOptions = agentDrivers[rRequest.agentType].buildCreateOptions({ ...rRequest.spec, extraArgs: rExtraArgs })
        } else if (rNode.agentType && !agentDriver(rNode.agentType).capabilities.claudeTranscript) {
          // Revive a Cursor/Codex surface with no explicit payload (e.g. an
          // empty reincarnate) by resuming its most recent recorded chat.
          rOptions = agentDriver(rNode.agentType).buildCreateOptions({
            cwd: msg.options?.cwd ?? rNode.cwd,
            resumeSessionId: lastAgentSessionId(rNode.claudeSessionHistory ?? []),
            extraArgs: rExtraArgs,
          })
        } else {
          rOptions = msg.options ? { ...msg.options } : undefined
        }
        // Pass stable nodeId so SPACETERM_NODE_ID survives reincarnation
        rOptions = { ...rOptions, nodeId: msg.nodeId }
        const { sessionId: newPtyId, cols: rCols, rows: rRows } = respawnTerminal(
          msg.nodeId, (size) => sessionManager.create({ ...rOptions, ...size }), RESPAWN_DEPS)
        stateManager.setAlert(msg.nodeId, 'launch-failed', null)
        send(client.link, { type: 'created', seq: msg.seq, sessionId: newPtyId, cols: rCols, rows: rRows })
      } catch (err: any) {
        console.error(`terminal-reincarnate failed: ${err.message}`)
        stateManager.setAlert(msg.nodeId, 'launch-failed', `Could not revive this surface: ${err.message}`)
        send(client.link, { type: 'server-error', message: `terminal-reincarnate failed: ${err.message}` })
      }
      break
    }

    case 'directory-add': {
      try {
        let posX: number
        let posY: number
        if (msg.x != null && msg.y != null) {
          posX = msg.x
          posY = msg.y
        } else {
          const pos = computePlacement(stateManager.getState().nodes, msg.parentId, { width: directoryFolderWidth(msg.cwd), height: DIRECTORY_HEIGHT })
          posX = pos.x
          posY = pos.y
        }
        const dirNode = stateManager.createDirectory(msg.parentId, posX, posY, msg.cwd)
        gitStatusPoller.pollNode(dirNode.id)
        send(client.link, { type: 'node-add-ack', seq: msg.seq, nodeId: dirNode.id })
      } catch (err: any) {
        console.error(`directory-add failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `directory-add failed: ${err.message}` })
      }
      break
    }

    case 'directory-cwd': {
      try {
        stateManager.updateDirectoryCwd(msg.nodeId, msg.cwd)
        // Human-only path — the PTY-reported cwd writes a terminal node instead.
        stateManager.recordInteraction(msg.nodeId, Date.now())
        gitStatusPoller.pollNode(msg.nodeId)
        // The branch and the button both described the old directory.
        agentMetaManager.onHostChanged(msg.nodeId)
        agentMetaAvailability.invalidate(msg.nodeId)
        send(client.link, { type: 'mutation-ack', seq: msg.seq })
      } catch (err: any) {
        console.error(`directory-cwd failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `directory-cwd failed: ${err.message}` })
      }
      break
    }

    case 'directory-git-fetch': {
      const dirNode = stateManager.getNode(msg.nodeId)
      if (!dirNode || dirNode.type !== 'directory') {
        send(client.link, { type: 'mutation-ack', seq: msg.seq })
        break
      }
      const fetchCwd = resolveFilePath(dirNode.cwd)
      execFile('git', ['rev-parse', '--show-toplevel'], { cwd: fetchCwd, timeout: 5000 }, (topErr, topOut) => {
        const repoRoot = topErr ? fetchCwd : topOut.trim()
        execFile('git', ['fetch'], { cwd: repoRoot, timeout: 15000 }, () => {
          gitStatusPoller.pollNode(msg.nodeId)
        })
      })
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'directory-git-run': {
      // In a visible terminal rather than the background, so a failure leaves
      // its output — and any credential prompt — on screen. `&& exit` closes
      // the terminal when the command succeeds.
      const dirNode = stateManager.getNode(msg.nodeId)
      if (!dirNode || dirNode.type !== 'directory') {
        send(client.link, { type: 'directory-command-result', seq: msg.seq, ok: false, error: 'not a directory node' })
        break
      }
      const label = `git ${msg.command}`
      const reply = (ok: boolean, error?: string) =>
        send(client.link, { type: 'directory-command-result', seq: msg.seq, ok, error })
      try {
        const { sessionId } = spawnTerminalNode(msg.nodeId, { cwd: resolveFilePath(dirNode.cwd) }, { name: label, agentType: undefined })
        promptedCommands.run(sessionId, `${label} && exit`, (outcome) => {
          gitStatusPoller.pollNode(msg.nodeId)
          if (outcome.kind === 'exited' && outcome.exitCode === 0) reply(true)
          else if (outcome.kind === 'exited') reply(false, `terminal exited (code ${outcome.exitCode})`)
          else reply(false, 'see its terminal')
        })
      } catch (err: any) {
        reply(false, err.message)
      }
      break
    }

    case 'directory-open-github-desktop': {
      // GitHub Desktop's CLI shim installs to /usr/local/bin, which a server
      // started outside a login shell may not have on PATH.
      runInDirectory(client, msg.seq, msg.nodeId, 'github', ['.'], {
        timeout: 15_000,
        env: { PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin` },
      })
      break
    }

    case 'validate-directory': {
      try {
        const dirPath = resolveFilePath(msg.path)
        const stat = fs.statSync(dirPath)
        if (stat.isDirectory()) {
          send(client.link, { type: 'validate-directory-result', seq: msg.seq, valid: true })
        } else {
          send(client.link, { type: 'validate-directory-result', seq: msg.seq, valid: false, error: 'Path is a file, not a directory' })
        }
      } catch {
        send(client.link, { type: 'validate-directory-result', seq: msg.seq, valid: false, error: 'Path does not exist' })
      }
      break
    }

    case 'file-add': {
      try {
        let posX: number
        let posY: number
        if (msg.x != null && msg.y != null) {
          posX = msg.x
          posY = msg.y
        } else {
          const pos = computePlacement(stateManager.getState().nodes, msg.parentId, { width: FILE_WIDTH, height: FILE_HEIGHT })
          posX = pos.x
          posY = pos.y
        }
        const fileNode = stateManager.createFile(msg.parentId, posX, posY, msg.filePath)
        send(client.link, { type: 'node-add-ack', seq: msg.seq, nodeId: fileNode.id })
      } catch (err: any) {
        console.error(`file-add failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `file-add failed: ${err.message}` })
      }
      break
    }

    case 'file-path': {
      try {
        stateManager.updateFilePath(msg.nodeId, msg.filePath)
        // Update watchers for file-backed child markdowns
        const fpCwd = ancestorCwd(stateManager.getState().nodes, msg.nodeId)
        const fpResolvedPath = resolveFilePath(msg.filePath, fpCwd)
        const allNodes = stateManager.getState().nodes
        for (const child of Object.values(allNodes)) {
          if (child.type === 'markdown' && child.fileBacked && child.parentId === msg.nodeId) {
            fileContentManager.updatePath(child.id, msg.nodeId, fpResolvedPath)
          }
        }
        send(client.link, { type: 'mutation-ack', seq: msg.seq })
      } catch (err: any) {
        console.error(`file-path failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `file-path failed: ${err.message}` })
      }
      break
    }

    case 'validate-file': {
      try {
        const filePath = resolveFilePath(msg.path, msg.cwd)
        const stat = fs.statSync(filePath)
        if (stat.isFile()) {
          send(client.link, { type: 'validate-file-result', seq: msg.seq, valid: true })
        } else {
          send(client.link, { type: 'validate-file-result', seq: msg.seq, valid: false, error: 'Path is a directory, not a file' })
        }
      } catch {
        send(client.link, { type: 'validate-file-result', seq: msg.seq, valid: false, error: 'Path does not exist' })
      }
      break
    }

    case 'markdown-add': {
      const mdNode = addMarkdownCard(msg.parentId, clientPosition(msg))
      send(client.link, { type: 'node-add-ack', seq: msg.seq, nodeId: mdNode.id })
      break
    }

    case 'markdown-resize': {
      stateManager.resizeMarkdown(msg.nodeId, msg.width, msg.height)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'agent-search': {
      const seq = msg.seq
      const { nodes, rootArchivedChildren } = stateManager.getState()
      const candidates = collectAgentSurfaces(nodes, rootArchivedChildren).map(({ data, archived }) => ({
        nodeId: data.id,
        title: agentSurfaceTitle(data),
        cwd: data.cwd,
        archived,
        transcriptPath: transcriptPathForTerminal(data),
      }))
      searchAgentSurfaces(msg.query, candidates, agentSearchDeps, msg.mode).then(
        (outcome) => send(client.link, { type: 'agent-search-result', seq, ok: true, ...outcome }),
        (err: Error) => {
          serverLog(`[agent-search] failed: ${err.message}`)
          send(client.link, { type: 'agent-search-result', seq, ok: false, error: err.message })
        },
      )
      break
    }

    case 'agent-meta-availability-query': {
      send(client.link, {
        type: 'agent-meta-availability-result',
        seq: msg.seq,
        entries: agentMetaAvailability.snapshot()
      })
      break
    }

    case 'agent-meta-toggle': {
      // The button is withheld in the client, but the socket is reachable by
      // scripts and mods too, so the refusal belongs here as well.
      const open = AGENT_META_ENABLED ? agentMetaManager.toggle(msg.nodeId) : false
      send(client.link, { type: 'agent-meta-toggle-result', seq: msg.seq, open })
      break
    }

    case 'agent-meta-rescan': {
      agentMetaManager.rescan(msg.nodeId)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'meta-doc-resize': {
      stateManager.patchEphemeralNode(msg.nodeId, { width: msg.width, height: msg.height })
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'meta-doc-content': {
      // Straight to the file. A generated card has no `content` field to fall
      // back to, so unlike `markdown-content` there is no second path here.
      // Telling the manager first stops the write it is about to make from
      // reading back as a filesystem change and triggering a rescan.
      agentMetaManager.noteSelfWrite(msg.nodeId)
      fileContentManager.writeContent(msg.nodeId, msg.content)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'markdown-content': {
      writeMarkdownContent(msg.nodeId, msg.content)
      // A human edited this markdown — this handler is the human-only path
      // (agents write through emit_markdown or the scripts socket). Genuine interaction.
      stateManager.recordInteraction(msg.nodeId, Date.now())
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'markdown-set-max-width': {
      stateManager.setMarkdownMaxWidth(msg.nodeId, msg.maxWidth)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'set-terminal-mode': {
      if (msg.mode === 'snapshot') {
        // Replaces a live subscription: the raw stream stops here, and a later
        // focus re-attaches, which re-sends the serialized state it needs.
        client.subscriptions.set(msg.sessionId, 'snapshot')
        client.attachBuffers.delete(msg.sessionId)
        // Send an immediate snapshot so the client has something to render —
        // unless its canvas is paused, when resuming sends it instead.
        if (!client.canvasPaused) {
          const snap = snapshotManager.snapshotNow(msg.sessionId)
          if (snap) send(client.link, snap)
        }
      } else if (client.subscriptions.get(msg.sessionId) === 'snapshot') {
        // Stop snapshots: `none`, the card has gone; `live`, the live stream
        // starts at the `attach` the client sends next. A live subscription is
        // left alone rather than torn down either way.
        client.subscriptions.delete(msg.sessionId)
      }
      break
    }

    case 'node-interaction': {
      // Genuine user interaction with a node (currently: a keystroke into a
      // terminal). Server-stamped so the timestamp shares one clock with hook
      // and transcript activity.
      stateManager.recordInteraction(msg.nodeId, Date.now())
      break
    }

    case 'title-add': {
      try {
        let posX: number
        let posY: number
        if (msg.x != null && msg.y != null) {
          posX = msg.x
          posY = msg.y
        } else {
          const pos = computePlacement(stateManager.getState().nodes, msg.parentId, { width: TITLE_DEFAULT_WIDTH, height: TITLE_HEIGHT })
          posX = pos.x
          posY = pos.y
        }
        const titleNode = stateManager.createTitle(msg.parentId, posX, posY)
        send(client.link, { type: 'node-add-ack', seq: msg.seq, nodeId: titleNode.id })
      } catch (err: any) {
        console.error(`title-add failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `title-add failed: ${err.message}` })
      }
      break
    }

    case 'automation-add': {
      try {
        const node = addAutomationCard(msg.parentId, clientPosition(msg))
        send(client.link, { type: 'node-add-ack', seq: msg.seq, nodeId: node.id })
      } catch (err: any) {
        console.error(`automation-add failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `automation-add failed: ${err.message}` })
      }
      break
    }

    case 'automation-update': {
      const parsed = parseAutomationPatch(msg)
      if (!parsed.ok) {
        send(client.link, { type: 'server-error', message: `automation-update: ${parsed.error}` })
        break
      }
      applyAutomationPatch(msg.nodeId, parsed.patch)
      stateManager.recordInteraction(msg.nodeId, Date.now())
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'automation-clear-queue': {
      stateManager.setAutomationQueue(msg.nodeId, [])
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'title-text': {
      try {
        stateManager.updateTitleText(msg.nodeId, msg.text)
        // Human-only path — the auto-title summarizer writes shellTitleHistory instead.
        stateManager.recordInteraction(msg.nodeId, Date.now())
        send(client.link, { type: 'mutation-ack', seq: msg.seq })
      } catch (err: any) {
        console.error(`title-text failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `title-text failed: ${err.message}` })
      }
      break
    }

    case 'cache-timer-mute': {
      stateManager.setCacheTimerMuted(msg.nodeId, msg.muted)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'set-claude-status-unread': {
      claudeStateMachine.handleClientMarkUnread(msg.sessionId, msg.unread)
      break
    }

    case 'set-claude-status-asleep': {
      claudeStateMachine.handleClientMarkAsleep(msg.sessionId, msg.asleep)
      break
    }

    case 'set-claude-status-background': {
      // Async: restoring probes the dismissed launches. Probes resolve rather than throw.
      void claudeStateMachine.handleClientMarkBackground(msg.sessionId, msg.background)
      break
    }

    case 'fork-session': {
      try {
        const forkNode = stateManager.getNode(msg.nodeId)
        if (!forkNode || forkNode.type !== 'terminal') {
          send(client.link, { type: 'server-error', message: `fork-session: node ${msg.nodeId} is not a terminal` })
          break
        }
        const forkDriver = agentDriver(forkNode.agentType)
        if (forkDriver.capabilities.forkStrategy === 'none') {
          send(client.link, { type: 'server-error', message: `fork-session: ${forkDriver.label} does not support fork` })
          break
        }
        const history = forkNode.claudeSessionHistory ?? []
        if (history.length === 0) {
          send(client.link, { type: 'server-error', message: `fork-session: no agent session history` })
          break
        }
        const forkCwd = forkNode.cwd ?? sessionManager.getCwd(forkNode.sessionId)
        if (!forkCwd) {
          send(client.link, { type: 'server-error', message: `fork-session: cannot determine cwd` })
          break
        }

        const pendingForkTitle = { parentTitle: surfaceTitle(forkNode) }
        const forkParentId = msg.nodeId

        if (forkDriver.capabilities.forkStrategy === 'native') {
          // The CLI forks its own session; the new id arrives via SessionStart.
          const sourceSessionId = lastAgentSessionId(history)
          if (!sourceSessionId) {
            send(client.link, { type: 'server-error', message: `fork-session: no ${forkDriver.label} session id` })
            break
          }
          const forkOptions = forkDriver.buildCreateOptions({
            cwd: forkCwd,
            forkSessionId: sourceSessionId,
            extraArgs: parseExtraCliArgs(forkNode.extraCliArgs),
          })
          const { sessionId: forkPtyId, cols: forkCols, rows: forkRows } = sessionManager.create(forkOptions)
          snapshotManager.addSession(forkPtyId, forkCols, forkRows)
          const forkPos = computePlacement(stateManager.getState().nodes, forkParentId, agentSurfaceFootprint(forkCols, forkRows))
          stateManager.createTerminal({
            sessionId: forkPtyId, parentId: forkParentId, x: forkPos.x, y: forkPos.y,
            cols: forkCols, rows: forkRows, cwd: forkCwd, initialTitleHistory: forkNode.shellTitleHistory,
            name: FORK_LABEL, pendingForkTitle, insertAfterNodeId: msg.nodeId, agentType: forkDriver.type,
          })
          if (forkNode.shellTitleHistory?.length) {
            sessionManager.seedTitleHistory(forkPtyId, forkNode.shellTitleHistory)
          }
          send(client.link, { type: 'created', seq: msg.seq, sessionId: forkPtyId, cols: forkCols, rows: forkRows })
          console.log(`[fork-session] Forked Codex terminal ${msg.nodeId.slice(0, 8)} → ${forkPtyId.slice(0, 8)} (from ${sourceSessionId.slice(0, 8)})`)
          break
        }

        // Claude: clone JSONL then resume the new session id.
        let sourceClaudeSessionId: ClaudeSessionId | undefined
        for (let i = history.length - 1; i >= 0; i--) {
          if (fs.existsSync(sessionFilePath(forkCwd, history[i].claudeSessionId))) {
            sourceClaudeSessionId = history[i].claudeSessionId
            break
          }
        }
        if (!sourceClaudeSessionId) {
          send(client.link, { type: 'server-error', message: `fork-session: no session transcript file found on disk` })
          break
        }

        const newClaudeSessionId = forkSession(forkCwd, sourceClaudeSessionId)
        const forkOptions = agentDrivers.claude.buildCreateOptions({ cwd: forkCwd, resumeSessionId: newClaudeSessionId, extraArgs: parseExtraCliArgs(forkNode.extraCliArgs) })
        const { sessionId: forkPtyId, cols: forkCols, rows: forkRows } = sessionManager.create(forkOptions)
        snapshotManager.addSession(forkPtyId, forkCols, forkRows)

        const forkPos = computePlacement(stateManager.getState().nodes, forkParentId, agentSurfaceFootprint(forkCols, forkRows))
        stateManager.createTerminal({
          sessionId: forkPtyId, parentId: forkParentId, x: forkPos.x, y: forkPos.y,
          cols: forkCols, rows: forkRows, cwd: forkCwd, initialTitleHistory: forkNode.shellTitleHistory,
          name: FORK_LABEL, pendingForkTitle, insertAfterNodeId: msg.nodeId, agentType: 'claude',
        })
        if (forkNode.shellTitleHistory?.length) {
          sessionManager.seedTitleHistory(forkPtyId, forkNode.shellTitleHistory)
        }

        send(client.link, { type: 'created', seq: msg.seq, sessionId: forkPtyId, cols: forkCols, rows: forkRows })
        console.log(`[fork-session] Forked terminal ${msg.nodeId.slice(0, 8)} → ${forkPtyId.slice(0, 8)} (claude session ${newClaudeSessionId.slice(0, 8)})`)
      } catch (err: any) {
        console.error(`fork-session failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `fork-session failed: ${err.message}` })
      }
      break
    }

    case 'crab-reorder': {
      stateManager.reorderCrabs(msg.order)
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'set-alerts-read-timestamp': {
      stateManager.setAlertsReadTimestamp(msg.nodeId, msg.timestamp)
      break
    }

    case 'terminal-restart': {
      try {
        const restartNode = stateManager.getNode(msg.nodeId)
        // Allow dead remnants too — Extra CLI restart is how users revive them.
        if (!restartNode || restartNode.type !== 'terminal') {
          send(client.link, {
            type: 'server-error',
            seq: msg.seq,
            message: `terminal-restart: node ${msg.nodeId} is not a terminal`,
          })
          break
        }
        const restartCwd = restartNode.cwd ?? sessionManager.getCwd(restartNode.sessionId)
        const wasAlive = restartNode.alive

        // Capture previous extraCliArgs for recovery before updating
        const previousExtraCliArgs = restartNode.extraCliArgs ?? ''

        // Update extraCliArgs on the node
        stateManager.updateExtraCliArgs(msg.nodeId, msg.extraCliArgs)

        // Capture resume target BEFORE destroying the PTY (in-memory last id dies with it).
        const oldSessionId = restartNode.sessionId

        // The outgoing pty's exit is bookkeeping, not the surface dying, so it
        // must not archive. Scoped to that pty: the replacement archives normally.
        stateManager.suppressArchivalForRestart(oldSessionId)
        const restartHistory = restartNode.claudeSessionHistory ?? []
        const liveAgentSessionId = sessionManager.getLastClaudeSessionId(oldSessionId)
        const extraArgs = parseExtraCliArgs(msg.extraCliArgs)
        let resumeId: string | undefined
        if (!agentDriver(restartNode.agentType).capabilities.claudeTranscript) {
          resumeId = resolveNonClaudeResumeId(restartNode, liveAgentSessionId)
          if (!resumeId) {
            serverLog(`[terminal-restart] WARNING: no ${restartNode.agentType} session id to resume for node ${msg.nodeId.slice(0, 8)}`)
          } else {
            serverLog(`[terminal-restart] ${restartNode.agentType} resume id=${resumeId.slice(0, 8)}`)
          }
        } else {
          resumeId = findValidClaudeSession(restartHistory, restartCwd)
        }

        // Destroy old PTY if it still exists (skip for already-dead remnants).
        if (wasAlive || sessionManager.has(oldSessionId)) {
          snapshotManager.removeSession(oldSessionId)
          sessionFileWatcher.unwatch(oldSessionId)
          codexSessionFileWatcher.unwatch(oldSessionId)
          cursorSessionFileWatcher.unwatch(oldSessionId)
          sessionManager.destroy(oldSessionId)
          unsubscribeAll(oldSessionId)
        }

        const restartOptions: CreateOptions = {
          ...agentDriver(restartNode.agentType).buildCreateOptions({
            cwd: restartCwd,
            resumeSessionId: resumeId,
            extraArgs,
          }),
          nodeId: msg.nodeId,
        }
        const { sessionId: newPtyId, cols: restartCols, rows: restartRows } = respawnTerminal(
          msg.nodeId, (size) => sessionManager.create({ ...restartOptions, ...size }), RESPAWN_DEPS)
        // It launched, so whatever went wrong last time no longer applies.
        stateManager.setAlert(msg.nodeId, 'launch-failed', null)

        restartRecovery.record(msg.nodeId, {
          sessionId: newPtyId,
          previousExtraCliArgs,
          startedAt: Date.now(),
          isRetry: false
        })

        send(client.link, { type: 'created', seq: msg.seq, sessionId: newPtyId, cols: restartCols, rows: restartRows })
        serverLog(`[terminal-restart] Restarted terminal ${msg.nodeId.slice(0, 8)} with new session ${newPtyId.slice(0, 8)} resume=${resumeId ? resumeId.slice(0, 8) : '(none)'} extraCliArgs=${msg.extraCliArgs || '(none)'}`)
      } catch (err: any) {
        serverLog(`[terminal-restart] failed: ${err.message}${err.stack ? `\n${err.stack}` : ''}`)
        // The server-error toast is transient; the surface itself has to carry
        // the reason, or a terminal that failed to come back looks identical to
        // one the user deliberately left dead.
        stateManager.setAlert(msg.nodeId, 'launch-failed', `Restart failed: ${err.message}`)
        send(client.link, {
          type: 'server-error',
          seq: msg.seq,
          message: `terminal-restart failed: ${err.message}`,
        })
      }
      break
    }

    case 'camera-bounds': {
      client.cameraBounds = msg.bounds
      client.cameraBoundsAt = Date.now()
      break
    }

    case 'save-viewport': {
      stateManager.setSavedViewport(msg.slot, msg.bounds)
      serverLog(`[save-viewport] slot=${msg.slot} bounds=(${Math.round(msg.bounds.x)},${Math.round(msg.bounds.y)} ${Math.round(msg.bounds.width)}x${Math.round(msg.bounds.height)}) -> broadcasting to ${clients.size} clients`)
      broadcastToAll({ type: 'saved-viewports', viewports: stateManager.getSavedViewports() })
      break
    }

    case 'set-auto-stamps-enabled': {
      stateManager.setAutoStampsEnabled(msg.enabled === true)
      serverLog(`[auto-stamp] generation turned ${stateManager.getAutoStampsEnabled() ? 'on' : 'off'}`)
      broadcastToAll({ type: 'auto-stamps-enabled', enabled: stateManager.getAutoStampsEnabled() })
      // Turning it on catches up every surface whose icon is missing or stale.
      if (stateManager.getAutoStampsEnabled()) autoStamper?.resume()
      send(client.link, { type: 'mutation-ack', seq: msg.seq })
      break
    }

    case 'set-root-cwd': {
      try {
        stateManager.setRootCwd(msg.cwd)
        broadcastToAll({ type: 'root-cwd', cwd: stateManager.getRootCwd() })
        send(client.link, { type: 'mutation-ack', seq: msg.seq })
      } catch (err: any) {
        console.error(`set-root-cwd failed: ${err.message}`)
        send(client.link, { type: 'server-error', message: `set-root-cwd failed: ${err.message}` })
      }
      break
    }

    case 'focus-id-request': {
      // Deep-link path: the id is opaque, so try it as a surface id and then as
      // an agent session id (Claude/Codex/Cursor alike).
      const resolved = stateManager.resolveNodeIdForFocus(msg.id)
      if (resolved) {
        raiseNodeOnClient(resolved.nodeId, `focus-id ${resolved.matchedAs}=${msg.id.slice(0, 8)}`)
        break
      }

      // Nothing on the canvas answers to it. serverLog (not console.error) so
      // this reaches electron.log, with the full id so it can be
      // cross-referenced against the sender's own log.
      serverLog(`[focus-id] No live surface or agent session matches id: ${msg.id} (${clients.size} clients connected)`)

      // An archived surface is still a surface, so look there before giving up.
      const revived = reviveArchivedSurfaceForFocus(msg.id)
      if (revived) {
        raiseNodeOnClient(revived, `focus-id revived=${msg.id.slice(0, 8)}`)
        break
      }

      // Genuinely gone: a stale or rotated surface id, a surface deleted rather
      // than archived, an archived one whose agent could not be resumed, or a
      // typo. Raise a client anyway with no node to fly to — it zooms out to the
      // whole canvas, which reads as "you are in spaceterm, and what you asked
      // for is not here". Doing nothing would leave the user looking at whatever
      // surface was already under the camera, easily misread as the one they
      // clicked through to.
      raiseNodeOnClient(null, `focus-id unmatched=${msg.id.slice(0, 8)}`)
      break
    }

    case 'focus-claude-session': {
      // External path (e.g. Voice Operator): the sender knows only a claude
      // session id. WE resolve it to a node against persisted state, so external
      // clients never touch spaceterm's surface/node ids.
      const focusNodeId = stateManager.getNodeIdForClaudeSession(msg.claudeSessionId)
      if (!focusNodeId) {
        serverLog(`[focus-claude-session] Unknown claudeSessionId: ${msg.claudeSessionId} (${clients.size} clients connected)`)
        break
      }
      raiseNodeOnClient(focusNodeId, `focus-claude-session claudeSessionId=${msg.claudeSessionId.slice(0, 8)}`)
      break
    }

    // A mod's own traffic, relayed by `modId` and never inspected. Goes to
    // the other clients (a mod's renderer half in another window) and to the
    // script connections that named this modId when they subscribed.
    case 'mod': {
      broadcastToOthers(client, msg)
      scriptApi.broadcastMod(msg.modId, msg.event, msg.payload)
      break
    }

    default: {
      const unknownType = unhandledVariant(msg)
      console.error(`Unknown message type: ${unknownType}`)
      send(client.link, { type: 'server-error', message: `Unknown message type: ${unknownType}` })
      break
    }
  }
}

/**
 * Probe a Unix socket file and remove it if stale. If the socket is alive and
 * `exitIfAlive` is set, another server is running — exit immediately.
 * For secondary sockets (hooks.sock) we just unlink stale files without the
 * alive-check exit since the bidirectional socket probe is the authority.
 */
async function cleanStaleSocket(socketPath: string, exitIfAlive: boolean): Promise<void> {
  if (!fs.existsSync(socketPath)) return
  const isAlive = await new Promise<boolean>((resolve) => {
    const probe = net.createConnection(socketPath)
    const timer = setTimeout(() => { probe.destroy(); resolve(false) }, 1000)
    probe.on('connect', () => { clearTimeout(timer); probe.destroy(); resolve(true) })
    probe.on('error', () => { clearTimeout(timer); resolve(false) })
  })
  if (isAlive && exitIfAlive) {
    console.error(`Another spaceterm server is already listening on ${socketPath}. Exiting.`)
    process.exit(1)
  }
  try { fs.unlinkSync(socketPath) } catch { /* stale file already gone */ }
}

/**
 * One-shot daemon requests, phrased as promises.
 *
 * Both temporarily displace `DaemonClient`'s message handler to intercept a
 * single reply, which is the same trick the inline startup code used — kept
 * because the daemon protocol has no request ids, so correlating a reply means
 * watching for the next one of its type.
 */
function listDaemonSessions(client: DaemonClient): Promise<DaemonSessionInfo[]> {
  return requestFromDaemon(client, { type: 'list' }, (msg) =>
    msg.type === 'listed' ? (msg.sessions as DaemonSessionInfo[]) : undefined
  )
}

function attachDaemonSession(client: DaemonClient, sessionId: PtySessionId): Promise<string> {
  return requestFromDaemon(client, { type: 'attach', id: sessionId }, (msg) =>
    msg.type === 'attached' && msg.id === sessionId ? String(msg.scrollback ?? '') : undefined
  )
}

/**
 * Send `request` and resolve with the first reply `match` accepts, passing
 * every other message through to the normal handler untouched.
 *
 * The handler is displaced *before* the request goes out, because the daemon
 * may answer synchronously and a reply that arrives before the interceptor is
 * installed would hang the promise forever.
 */
function requestFromDaemon<T>(
  client: DaemonClient,
  request: Record<string, unknown>,
  match: (msg: import('./daemon-client').DaemonMessage) => T | undefined
): Promise<T> {
  return new Promise<T>((resolve) => {
    const original = client['onMessage']
    client['onMessage'] = (msg) => {
      const hit = match(msg)
      if (hit !== undefined) {
        client['onMessage'] = original
        resolve(hit)
      } else {
        original(msg)
      }
    }
    client.send(request as never)
  })
}

async function startServer(): Promise<void> {
  // Write shell integration scripts (OSC 7 hooks for CWD reporting)
  setupShellIntegration()

  // Ensure socket directory exists
  fs.mkdirSync(SOCKET_DIR, { recursive: true })
  fs.mkdirSync(HOOK_LOG_DIR, { recursive: true })

  // Remove stale socket files — but first check if another server is alive.
  // If we blindly unlink, we'd steal the socket from a running server: the running
  // server's FD stays open (existing connections work) but new connections (hooks
  // from freshly spawned Claude terminals) can't reach it, silently breaking
  // Claude surface detection.
  await cleanStaleSocket(SOCKET_PATH, true)
  await cleanStaleSocket(HOOKS_SOCKET_PATH, false)
  await cleanStaleSocket(SCRIPTS_SOCKET_PATH, false)

  // Initialize StateManager — broadcasts node changes to all clients and script subscribers
  stateManager = new StateManager({
    onNodeUpdate: (nodeId, fields) => {
      broadcastToAll({ type: 'node-updated', nodeId, fields })
      scriptApi.broadcast('node-updated', nodeId, { type: 'node-updated', nodeId, fields })
      if ('name' in fields || 'shellTitleHistory' in fields) autoStamper?.titleMaybeChanged(nodeId)
      // A child moved out from under an automation frees its queue, as archiving one does.
      if ('parentId' in fields) scheduleAutomationDrain()
    },
    onNodeAdd: (node) => {
      broadcastToAll({ type: 'node-added', node })
      scriptApi.broadcast('node-added', node.id, { type: 'node-added', node })
    },
    onNodeRemove: (nodeId) => {
      browserManager.forget(nodeId)
      broadcastToAll({ type: 'node-removed', nodeId })
      scriptApi.broadcast('node-removed', nodeId, { type: 'node-removed', nodeId })
      scheduleAutomationDrain()
    }
  })

  // Initialize FileContentManager — manages bidirectional file sync for file-backed markdowns
  fileContentManager = new FileContentManager((nodeId, content) => {
    broadcastToAll({ type: 'file-content', nodeId, content })
  })

  // Initialize SnapshotManager — sends periodic snapshots to clients in snapshot mode
  snapshotManager = new SnapshotManager((snapshot) => {
    clients.forEach((client) => {
      if (receivesSnapshots(client, snapshot.sessionId)) send(client.link, snapshot)
    })
  })

  // Initialize DaemonClient — manages connection to the persistent PTY daemon
  daemonClient = new DaemonClient((msg) => {
    switch (msg.type) {
      case 'data':
        sessionManager.handleDaemonData(asPtySessionId(msg.id as string), msg.data as string)
        break
      case 'exit':
        sessionManager.handleDaemonExit(asPtySessionId(msg.id as string), msg.exitCode as number)
        break
      case 'error':
        console.error(`[pty-daemon] Error: ${msg.message}`)
        break
      // 'created' and 'attached' are handled by the startup reconciliation logic below,
      // or ignored during normal operation (create is fire-and-forget from the server's perspective).
    }
  })
  await daemonClient.connect()
  console.log('[startup] Connected to PTY daemon')

  promptedCommands = new PromptedCommands({ write: (sessionId, data) => sessionManager.write(sessionId, data) })
  loginEnv = new LoginShellEnv()
  setClaudePrintEnv(() => loginEnv.current() ?? process.env)
  // Report which optional integrations this machine has. Several features
  // degrade silently without them, and the log is where someone will look.
  // Probed against the login env, which is what the tools are spawned with.
  void loginEnv.firstCapture.then(() => {
    for (const line of formatCapabilityReport(probeCapabilities(REAL_CAPABILITY_DEPS, loginEnv.current() ?? process.env))) serverLog(line)
  })
  sessionManager = new SessionManager(daemonClient, {
    loginEnv,
    // broadcast to attached clients + feed snapshot manager
    onData: (sessionId, data) => {
      snapshotManager.write(sessionId, data)
      broadcastToAttached(sessionId, { type: 'data', sessionId, data })
    },
    // broadcast to all attached clients + update state
    onExit: (sessionId, exitCode) => {
      promptedCommands.onExit(sessionId, exitCode)

      // Log every PTY exit with its final output. A surface that "dies
      // immediately" (bad CLI flag, failed MCP, startup crash) leaves its
      // reason in the last lines of scrollback — captured here before the
      // session is torn down. Only the tail is logged to keep the file small.
      {
        const exitNodeId = stateManager.getNodeIdForSession(sessionId)
        const exitNode = exitNodeId ? stateManager.getNode(exitNodeId) : undefined
        const exitAgentType = exitNode?.type === 'terminal' ? exitNode.agentType ?? 'shell' : 'shell'
        const tail = (sessionManager.getScrollback(sessionId) || '').slice(-2000)
        serverLog(
          `[exit] ${sessionId.slice(0, 8)} agent=${exitAgentType} exitCode=${exitCode}` +
          (tail ? `\n[exit-output] ${sessionId.slice(0, 8)}:\n${sanitizeForLog(tail)}` : ' (no output)')
        )
      }

      pendingSessionStarts.get(sessionId)?.({ kind: 'exited', exitCode })

      sessionFileWatcher.unwatch(sessionId)
      codexSessionFileWatcher.unwatch(sessionId)
      cursorSessionFileWatcher.unwatch(sessionId)
      snapshotManager.removeSession(sessionId)

      // If this pty was spawned by a manual restart and died quickly, the new
      // CLI args are the likely cause: revert them and relaunch once.
      const nodeId = stateManager.getNodeIdForSession(sessionId)
      if (nodeId) {
        const recovery = restartRecovery.onExit(nodeId, sessionId, Date.now())
        if (recovery.kind === 'recover') {
          const elapsed = recovery.elapsedMs
          console.log(`[restart-recovery] PTY exited after ${elapsed}ms (exitCode=${exitCode}), recovering node ${nodeId.slice(0, 8)} with previous args`)

          // This exit is the start of a relaunch, not the surface dying.
          stateManager.suppressArchivalForRestart(sessionId)
          stateManager.terminalExited(sessionId, exitCode)

          // Revert extraCliArgs and spawn new PTY
          stateManager.updateExtraCliArgs(nodeId, recovery.previousExtraCliArgs)
          const recoveryNode = stateManager.getNode(nodeId)
          if (recoveryNode && recoveryNode.type === 'terminal') {
            try {
              const recoveryCwd = recoveryNode.cwd
              const recoveryHistory = recoveryNode.claudeSessionHistory ?? []
              const recoveryArgs = parseExtraCliArgs(recovery.previousExtraCliArgs)
              const recoveryDriver = agentDriver(recoveryNode.agentType)
              const recoveryResumeId = recoveryDriver.capabilities.claudeTranscript
                ? findValidClaudeSession(recoveryHistory, recoveryCwd)
                : resolveNonClaudeResumeId(recoveryNode)
              const recoveryOptions: CreateOptions = {
                ...recoveryDriver.buildCreateOptions({
                  cwd: recoveryCwd,
                  resumeSessionId: recoveryResumeId,
                  extraArgs: recoveryArgs,
                }),
                nodeId,
              }
              const { sessionId: recoveryPtyId } = respawnTerminal(
                nodeId, (size) => sessionManager.create({ ...recoveryOptions, ...size }), RESPAWN_DEPS)

              restartRecovery.recordRetry(nodeId, recoveryPtyId, recovery.previousExtraCliArgs, Date.now())

              // Notify clients
              broadcastToAll({
                type: 'server-error',
                message: `Terminal restarted with new CLI args exited after ${(elapsed / 1000).toFixed(1)}s (exit code ${exitCode}). Reverted to previous args and restarted.`
              })
              console.log(`[restart-recovery] Recovered node ${nodeId.slice(0, 8)} → session ${recoveryPtyId.slice(0, 8)}`)
            } catch (err: any) {
              console.error(`[restart-recovery] Failed to recover node ${nodeId.slice(0, 8)}: ${err.message}`)
              restartRecovery.forget(nodeId)
            }
          } else {
            restartRecovery.forget(nodeId)
          }

          broadcastToAttached(sessionId, { type: 'exit', sessionId, exitCode })
          scriptApi.broadcast('exit', nodeId ?? undefined, { type: 'exit', nodeId, sessionId, exitCode })
          unsubscribeAll(sessionId)
          return
        }
        if (recovery.kind === 'give-up') {
          console.log(`[restart-recovery] Not recovering node ${nodeId.slice(0, 8)}: ${recovery.reason} (${recovery.elapsedMs}ms)`)
        }
      }

      // A pty that dies inside its post-spawn window failed to launch — the
      // surface it was bringing back (startup revival, unarchive) stays as a dead
      // remnant, so say why while its output is still around.
      if (stateManager.isArchivalProtected(sessionId)) {
        const node = nodeId ? stateManager.getNode(nodeId) : undefined
        const agentHistory = (node?.type === 'terminal' && node.claudeSessionHistory) || []
        const agentSessionId = agentHistory.length > 0 ? agentHistory[agentHistory.length - 1].claudeSessionId : 'unknown'
        const output = sessionManager.getScrollback(sessionId)
        serverLog(
          `[launch-failed] pty=${sessionId.slice(0, 8)} exitCode=${exitCode} resuming session ${agentSessionId} — ` +
          (output ? `output:\n${sanitizeForLog(output)}` : 'no output')
        )
      }

      // How the agent was, for Control, before the exit takes it off the roster.
      const ending = nodeId ? receptionistAgents().find((agent) => agent.nodeId === nodeId) : undefined
      stateManager.terminalExited(sessionId, exitCode)
      if (ending) receptionist?.agentEnded(ending, !stateManager.getNode(ending.nodeId))
      broadcastToAttached(sessionId, { type: 'exit', sessionId, exitCode })
      scriptApi.broadcast('exit', nodeId ?? undefined, { type: 'exit', nodeId, sessionId, exitCode })
      unsubscribeAll(sessionId)
    },
    // update state (node-updated broadcast handles client sync)
    onTitleHistory: (sessionId, history) => {
      stateManager.updateShellTitleHistory(sessionId, history)
    },
    // update state (node-updated broadcast handles client sync)
    onCwd: (sessionId, cwd) => {
      stateManager.updateCwd(sessionId, cwd)
      // Every prompt reports its cwd, so this doubles as "a prompt was drawn".
      promptedCommands.onPrompt(sessionId)
    },
    // update state (node-updated broadcast handles client sync)
    onClaudeSessionHistory: (sessionId, history) => {
      stateManager.updateClaudeSessionHistory(sessionId, history)
    }
  })

  forkTitler = new ForkTitler({
    async ask(prompt) {
      const response = await askClaudePrint({ prompt, model: 'haiku', noThinking: true, tag: 'fork-title' })
      return response.result
    },
    getNode: (nodeId) => stateManager.getNode(nodeId),
    clearPending: (nodeId) => stateManager.clearPendingForkTitle(nodeId),
    rename: (nodeId, name) => stateManager.renameNode(nodeId, name),
    log: serverLog,
  })

  // Initialize PotentialErrorDetector — identifies stopped API errors without writing to the PTY.
  potentialErrorDetector = new PotentialErrorDetector({
    getScrollback: (id) => sessionManager.getScrollback(id),
    getNodeTitle: (id) => {
      const nodeId = stateManager.getNodeIdForSession(id)
      if (!nodeId) return null
      const node = stateManager.getNode(nodeId)
      if (!node || node.type !== 'terminal') return null
      // Prefer user-set name, fall back to first shell title
      return node.name || node.shellTitleHistory?.[0] || null
    },
  })

  // Initialize ClaudeStateMachine — manages state indicator transitions, queue, stale sweep
  claudeStateMachine = new ClaudeStateMachine({
    getClaudeState: (id) => stateManager.getClaudeState(id),
    setClaudeState: (id, state) => {
      const previous = stateManager.getClaudeState(id)
      stateManager.updateClaudeState(id, state)
      // Transitions only: the state machine re-asserts unchanged states, and a
      // monitor waiting for "stopped" must not fire on a surface that already was.
      const nodeId = stateManager.getNodeIdForSession(id)
      if (nodeId) blockAlerts.observe(nodeId, previous, state, blockingPrompts.get(id))
      if (nodeId && state !== previous) receptionist?.agentStateChanged(nodeId, state)
      // Asked again while already blocked: a new prompt, with the same state.
      else if (nodeId && isBlocked(state)) receptionist?.agentBlocked(nodeId)
    },
    hasPotentialError: (id) => potentialErrorDetector.hasPotentialError(id),
    getClaudeStatusUnread: (id) => stateManager.getClaudeStatusUnread(id),
    setClaudeStatusUnread: (id, unread) => stateManager.updateClaudeStatusUnread(id, unread),
    setClaudeStatusAsleep: (id, asleep) => stateManager.updateClaudeStatusAsleep(id, asleep),
    setClaudeDismissedBackground: (id, count) => stateManager.updateClaudeDismissedBackground(id, count),
    setBackgroundLedger: (id, snapshot) => stateManager.setBackgroundLedger(id, snapshot),
    handleClaudeStop: (id) => sessionManager.handleClaudeStop(id),
    broadcastClaudeStateDecisionTime: (id, ts) => stateManager.updateClaudeStateDecisionTime(id, ts),
  })

  const claudeCacheWarmth = new CacheWarmthTracker((_surfaceId, entry) => readClaudeCacheTouch(entry))
  const codexCacheReader = new CodexCacheReader()
  const codexCacheWarmth = new CacheWarmthTracker(codexCacheReader.read)

  // Initialize SessionFileWatcher — watches Claude session JSONL files for line count + plan cache + state routing
  sessionFileWatcher = new SessionFileWatcher((surfaceId, newEntries, totalLineCount, isBackfill) => {
    stateManager.updateClaudeSessionLineCount(surfaceId, totalLineCount)

    // The newest transcript entry's timestamp is genuine agent activity. On
    // backfill (the whole file re-read when the watch starts) we `reset`, so a
    // surface's `lastInteractedAt` is re-seeded from real history on load rather
    // than inheriting a stale persisted value.
    let newestEntryTime = 0
    for (const entry of newEntries) {
      const raw = entry.timestamp
      const t = typeof raw === 'string' ? new Date(raw).getTime() : NaN
      if (Number.isFinite(t) && t > newestEntryTime) newestEntryTime = t
    }
    if (newestEntryTime > 0) {
      stateManager.recordAgentActivity(surfaceId, newestEntryTime, { reset: isBackfill })
    }

    // How long the surface's prompt cache has left, and how much is riding on
    // it. Read from the same entries rather than timed here: each one states
    // the TTL its request was cached at.
    const warmth = claudeCacheWarmth.observe(surfaceId, newEntries, { reset: isBackfill })
    if (warmth) stateManager.setCacheWarmth(surfaceId, warmth)

    const compactedPercent = claudeContextPercent.observeTranscript(surfaceId, newEntries, { reset: isBackfill })
    if (compactedPercent != null) stateManager.updateClaudeContextPercent(surfaceId, compactedPercent)

    // Delegate state routing to the state machine
    claudeStateMachine.handleJsonlEntries(surfaceId, newEntries, isBackfill)
  })

  // Codex's hooks expose lifecycle ids, while its rollout JSONL exposes the
  // context-window telemetry. Keep this independent of Claude-only parsing.
  codexSessionFileWatcher = new CodexSessionFileWatcher((surfaceId, newEntries, _totalLineCount, isBackfill) => {
    // Codex rollout entries carry a top-level ISO `timestamp`, like Claude's —
    // so genuine activity feeds `lastInteractedAt` the same way (reset on the
    // load-time backfill to re-seed from history).
    let newestEntryTime = 0
    for (const entry of newEntries) {
      const raw = entry.timestamp
      const t = typeof raw === 'string' ? new Date(raw).getTime() : NaN
      if (Number.isFinite(t) && t > newestEntryTime) newestEntryTime = t
    }
    if (newestEntryTime > 0) {
      stateManager.recordAgentActivity(surfaceId, newestEntryTime, { reset: isBackfill })
    }

    // Codex states no cache lifetime, so `CodexCacheReader` supplies OpenAI's
    // documented one for the model the rollout names.
    const warmth = codexCacheWarmth.observe(surfaceId, newEntries, { reset: isBackfill })
    if (warmth) stateManager.setCacheWarmth(surfaceId, warmth)

    // Codex sends no status line, so the model and effort the footer and the
    // crab show come from each turn's `turn_context` instead.
    for (const entry of newEntries) {
      if (entry.type !== 'turn_context') continue
      const payload = entry.payload as Record<string, unknown> | undefined
      if (typeof payload?.model === 'string') stateManager.updateClaudeModel(surfaceId, payload.model)
      const effort = parseCodexEffort(payload)
      if (effort) stateManager.updateClaudeEffort(surfaceId, effort)
    }

    for (const entry of newEntries) {
      if (entry.type !== 'event_msg') continue
      const payload = entry.payload as Record<string, unknown> | undefined
      if (payload?.type !== 'token_count') continue
      const info = payload.info as Record<string, unknown> | undefined
      const usage = info?.last_token_usage as Record<string, unknown> | undefined
      const usedTokens = usage?.total_tokens
      const windowTokens = info?.model_context_window
      if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens) || usedTokens < 0 ||
          typeof windowTokens !== 'number' || !Number.isFinite(windowTokens) || windowTokens <= 0) continue
      const remainingPercent = Math.max(0, Math.min(100, (1 - usedTokens / windowTokens) * 100))
      stateManager.updateClaudeContextPercent(surfaceId, remainingPercent)
    }
  })

  cursorSessionFileWatcher = new CursorSessionFileWatcher((surfaceId, newEntries, _totalLineCount, isBackfill) => {
    // Cursor transcript entries have no machine-readable timestamp (only a human
    // string inside the message), so we can't date history. Live growth is
    // genuine activity now — stamp it Date.now(); skip backfill, which we can't
    // place in time. (Cursor's hooks already feed the historical picture.)
    if (!isBackfill && newEntries.length > 0) {
      const now = Date.now()
      stateManager.recordAgentActivity(surfaceId, now)
      // Cursor reports no cache counters and no model, so the deadline is the
      // shortest lifetime it could have — see `cursor-cache-warmth.ts` — and it
      // is marked estimated, with no size to go with it.
      stateManager.setCacheWarmth(surfaceId, cursorCacheWarmth(now))
    }
    claudeStateMachine.handleCursorTranscriptEntries(surfaceId, newEntries)
  })

  sideQuestionServer = serveSideQuestions(sideQuestions, path.join(SOCKET_DIR, 'side-questions.sock'))
  agentNames = new NameRegistry({
    // `getNode` only finds live nodes, so an archived surface releases its name
    // (and takes it back on unarchive if no live surface has taken it since).
    isLive: (nodeId) => stateManager.getNode(nodeId) !== undefined,
    store: fileStore(NAMES_FILE),
  })
  receptionistBacklog = new Backlog({ onChange: (state) => broadcastToAll({ type: 'receptionist-backlog', ...state }) })
  receptionist = new Receptionist({
    askModel: askReceptionistModel,
    compactSession: compactReceptionistSession,
    agents: receptionistAgents,
    readTranscript,
    readWholeTranscript,
    session: REAL_RECEPTIONIST_SESSION,
    record: {
      ...REAL_RECEPTIONIST_RECORD,
      // Every addition goes straight to any open transcript view.
      append: (messages) => announceRecorded(REAL_RECEPTIONIST_RECORD.append(messages)),
      amendHeard: (replyAt, heard, unread) => { announceRecorded(REAL_RECEPTIONIST_RECORD.amendHeard(replyAt, heard, unread)) },
      consumed: (of, part, from, to, how) => { announceRecorded(REAL_RECEPTIONIST_RECORD.consumed(of, part, from, to, how)) },
      notDone: (actions) => { announceRecorded(REAL_RECEPTIONIST_RECORD.notDone(actions)) },
      trace: (trace) => { announceRecorded(REAL_RECEPTIONIST_RECORD.trace(trace)) },
      images: (from, images, summary) => { announceRecorded(REAL_RECEPTIONIST_RECORD.images(from, images, summary)) },
    },
    // Jev over titles and recent transcripts: the same chooser as the agent
    // search box, asked with the receptionist's description instead.
    // Jev weighs whether news that arrives mid-reply should cut it short: see self-interruption.ts.
    judgeInterruption: jevJudge(agentSearchDeps.runJev),
    // And whether a still-busy agent's message is news for the user: see turn-end.ts.
    judgeTurnEnd: jevTurnEndJudge(agentSearchDeps.runJev),
    // Kept on disk: what Control set aside outlasts its compacted memory. Jev picks what comes next: see backlog.ts.
    backlog: receptionistBacklog,
    // Kept on disk too: a restart must not cost the user an answer Control promised them.
    watches: new Watches(),
    // So is a read waiting on the user's answer to the report that asked for it.
    deferredReads: new DeferredReads(),
    backBurner: new BackBurner(),
    // And Control's alarms and reminders, its CronCreate jobs: a reminder is a promise to the user too.
    cronJobs: new CronJobs(),
    utcOffsetMinutes: () => utcOffsetMinutes(),
    // Control's notify_user: the agents' path to the phone. An id of its own, never a node's: Apple
    // collapses notifications by it, and an agent's block clearing would take Control's down with it.
    notifyPhone: (body) => notifyPhones({
      type: 'block-alert', nodeId: asNodeId(`control-${randomBytes(4).toString('hex')}`), kind: 'manual', title: RECEPTIONIST_NAME, body, always: true,
    }).catch((err: unknown) => ({ reached: false, outcome: `failed: ${err instanceof Error ? err.message : String(err)}` })),
    ended: new EndedAgents(),
    news: new PendingNews(),
    // And what Control has yet to be told, such as a reply a restart cut off.
    carryOver: new CarryOver(),
    judgeBacklog: jevBacklogJudge(agentSearchDeps.runJev),
    judgePause: jevPauseJudge(agentSearchDeps.runJev),
    findAgents: (query, agents) => searchAgentSurfaces(query, agents.map((agent) => ({
      nodeId: agent.nodeId, title: agent.title, cwd: agent.cwd, archived: false, transcriptPath: agent.transcriptPath,
    })), agentSearchDeps, 'transcripts'),
    names: {
      get: (nodeId) => agentNames.get(nodeId),
      assign: (nodeId) => {
        const named = agentNames.assign(nodeId)
        broadcastToAll({ type: 'agent-names', names: agentNameMap() })
        return named
      },
      touch: (nodeId) => agentNames.touch(nodeId),
      byName: (name) => agentNames.byName(name),
      nameProblem: (nodeId, name) => agentNames.nameProblem(nodeId, name),
      setName: setAgentName,
    },
    askAgent: async (nodeId, prompt) => {
      // The plugin identifies itself by the surface's current PTY session id.
      const node = stateManager.getNode(nodeId)
      if (node?.type !== 'terminal' || !node.alive) return { ok: false, reason: 'not-listening' }
      return sideQuestions.ask(node.sessionId, prompt)
    },
    askEnded: async (agent, prompt) => {
      if (!agent.claudeSessionId || !agent.cwd) return { result: { ok: false, reason: 'resume-failed', detail: 'no session to resume' } }
      return askEndedSession({ claudeSessionId: agent.claudeSessionId, cwd: agent.cwd, transcriptPath: agent.transcriptPath }, prompt, endedAskDeps)
    },
    focus: (nodeId) => {
      for (const client of holderClients()) send(client.link, { type: 'camera-follow', nodeId })
    },
    nodes: () => stateManager.getNodes(),
    rootCwd: () => stateManager.getRootCwd(),
    archive: (nodeId) => archiveNode(nodeId),
    unarchive: async (nodeId) => {
      const found = stateManager.findArchivedNode(nodeId)
      if (!found) return 'not-archived'
      restoreArchiveEntry(found.hostNodeId, found.path)
      const node = stateManager.getNode(nodeId)
      if (node?.type !== 'terminal' || !node.alive) return 'failed'
      // Typed into before Claude Code is up, a message can be lost: wait for
      // the session to say it has started. Agents that never say so are only
      // known to be back.
      if (!agentDriver(node.agentType).capabilities.claudeTranscript) return 'not-ready'
      const started = await untilSessionStarts(node.sessionId, UNARCHIVE_READY_TIMEOUT_MS)
      serverLog(`[receptionist] unarchived ${nodeId.slice(0, 8)}: session ${started.kind}`)
      if (started.kind === 'exited') return 'failed'
      return started.kind === 'started' ? 'ready' : 'not-ready'
    },
    notify: (text) => broadcastToAll({ type: 'receptionist-notice', text }),
    send: (nodeId, text) => {
      const node = stateManager.getNode(nodeId)
      if (node?.type === 'terminal' && node.alive) shipToSession(node.sessionId, text, true)
    },
    userView: receptionistView,
    // Anywhere the user could start one: the root, or any live node but a
    // generated one. The cwd is the one the canvas would give it — the
    // parent's own, if it is a directory or a terminal (where the terminal is
    // now), else the nearest above it, else the root's default.
    spawn: (parentNodeId, title, prompt) => {
      if (parentNodeId !== ROOT_NODE_ID) {
        const parent = stateManager.getNode(parentNodeId)
        if (!parent || parent.ephemeral) throw new Error('that is not on the canvas')
      }
      const inherited = ancestorCwd(stateManager.getState().nodes, parentNodeId)
      const cwd = inherited && (expandTilde(inherited) ?? inherited)
      return { nodeId: spawnClaudeSurface(parentNodeId, cwd, prompt, title).id, ...(inherited ? { cwd: inherited } : {}) }
    },
    retitle: (nodeId, title) => stateManager.renameNode(nodeId, title),
    interrupt: (nodeId) => {
      const node = stateManager.getNode(nodeId)
      if (node?.type === 'terminal' && node.alive) sessionManager.write(node.sessionId, '\x1b')
    },
    // The keys the user would press: "1" picks "Yes" (allow once) in every
    // Claude Code permission prompt, checked against 2.1.312 through a PTY; Escape
    // is its "No". Not Enter, which picks whichever option the cursor was left on.
    answerPermission: (nodeId, allow) => {
      const node = stateManager.getNode(nodeId)
      if (node?.type !== 'terminal' || !node.alive) return
      serverLog(`[receptionist] ${allow ? 'allowing' : 'denying'} ${nodeId.slice(0, 8)}'s permission request`)
      sessionManager.write(node.sessionId, allow ? '1' : '\x1b')
      claudeStateMachine.handleClientInteract(node.sessionId)
    },
    // As the user's own click on the unread badge (`set-claude-status-unread`).
    markRead: (nodeId) => {
      const node = stateManager.getNode(nodeId)
      if (node?.type === 'terminal') claudeStateMachine.handleClientMarkUnread(node.sessionId, false)
    },
    // Letting go of Control, as the transcript's Release does (`receptionist-hold`).
    letGo: () => setReceptionistHolder(null),
    restartServer: () => restartServer('Control'),
    reloadPages: () => broadcastToAll({ type: 'reload-page' }),
    installPhoneApp: installPhoneAppForControl,
    agentUsage: aiSpendRunner(() => loginEnv.current() ?? process.env),
    currentTime: () => currentTime(),
    macStats: () => macStats(),
    wakeLimit: () => readWakeLimit(),
    earwig: (args) => earwig.run(args),
    deviceVolume: (set) => deviceVolume(volumeTarget(), set),
    log: appendReceptionistLog,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    voiceTick: () => new Promise((resolve) => setTimeout(resolve, VOICE_FOLLOW_MS)),
    voiceOperatorDiscovered: () => speechVoiceOperator.isRunning(),
    spacetermStatus,
  }, {
    listener: undefined,
    onPhase: () => {
      broadcastToAll(receptionistStatus())
      sonarForVoiceOperatorPhone()
    },
    onError: (message) => {
      serverLog(`[receptionist] ${message}`)
      broadcastToAll(receptionistStatus(message))
    },
    onSpeaker: (speaker) => {
      if (speaker === receptionistSpeaker) return
      receptionistSpeaker = speaker
      broadcastToAll(receptionistStatus())
    },
    onUnread: (unread) => broadcastToAll({ type: 'receptionist-unread', ...unread }),
    onSpeaking: (speaking) => {
      for (const client of clients) {
        if ((client.protocolVersion ?? 0) >= SPEAKING_PROTOCOL_VERSION) send(client.link, { type: 'receptionist-speaking', speaking: speaking ?? null })
      }
    },
    // A refusal that raced Voice Operator saying its speaker stopped: away until it says it started.
    onSpeakerStopped: () => setVoiceOperatorSpeaker(false, 'it refused a reply as muted'),
  })
  updateReceptionistListener()

  autoStamper = new AutoStamper({
    async ask(prompt, signal) {
      const response = await askClaudePrint({ prompt, model: 'sonnet', tag: 'auto-stamp', signal })
      return { text: response.result, costUsd: response.total_cost_usd, claudeSessionId: response.session_id }
    },
    getNode: (nodeId) => stateManager.getNode(nodeId),
    getNodes: () => stateManager.getNodes(),
    isEnabled: () => stateManager.getAutoStampsEnabled(),
    isExempt: (node) => isAutomationRun((id) => stateManager.getNode(id), node),
    setAutoStamp: (nodeId, autoStamp) => stateManager.setNodeAutoStamp(nodeId, autoStamp),
    schedule(fn, ms) {
      const timer = setTimeout(fn, ms)
      return () => clearTimeout(timer)
    },
    log: serverLog,
  })
  autoStamper.resume()

  // --- Startup: reconcile with daemon sessions, then revive remaining terminals ---
  //
  // The sequence lives in startup-recovery.ts so it can be driven against a
  // fake daemon; this is only the wiring. Everything below is a one-line
  // adapter from a singleton to the narrow operation recovery asked for.
  //
  // Revived agents are spawned from the login env, so wait for its first
  // capture: without it they get this server's own env, which at boot is
  // launchd's and lacks everything exported from ~/.zshrc.
  await loginEnv.firstCapture
  const recoveryOutcome = await recoverSurfaces({
    listDaemonSessions: () => listDaemonSessions(daemonClient),
    attachDaemonSession: (sessionId) => attachDaemonSession(daemonClient, sessionId),
    destroyDaemonSession: (sessionId) => daemonClient.send({ type: 'destroy', id: sessionId }),

    takeRecoverableTerminals: () => stateManager.processDeadTerminals(),
    getNode: (nodeId) => stateManager.getNode(nodeId),
    archiveTerminal: (nodeId) => stateManager.archiveTerminal(nodeId),
    protectFromArchival: (sessionId) => stateManager.protectFromArchival(sessionId),

    resolveResumeTarget(node, recorded) {
      if (node.type !== 'terminal') return undefined
      return agentDriver(node.agentType).capabilities.claudeTranscript
        // Claude verifies against the transcript on disk: a recorded id whose
        // JSONL never got written is a ghost that fails every restart.
        ? (recorded ? findValidClaudeSession(node.claudeSessionHistory ?? [], node.cwd) : undefined)
        : resolveNonClaudeResumeId(node) ?? recorded
    },
    requiresResumableSession: (node) =>
      agentDriver(node?.type === 'terminal' ? node.agentType : undefined)
        .capabilities.requiresResumableSession,

    reattachSurface(nodeId, pty, scrollback, cwd) {
      respawnTerminal(nodeId, (stored) => {
        // The pty already exists in the daemon; adopt it rather than spawn one,
        // and take its size rather than the node's. The card has to match the
        // grid the running program actually has, and a SIGWINCH to every
        // surviving agent at boot is not a price worth paying to make the
        // stored number win. They only disagree if something went wrong, so
        // say so — that is the signal, not the resize.
        if (stored && (stored.cols !== pty.cols || stored.rows !== pty.rows)) {
          serverLog(
            `[startup] ${pty.sessionId.slice(0, 8)} size drift: daemon has ${pty.cols}x${pty.rows}, ` +
            `node stored ${stored.cols}x${stored.rows} — adopting the daemon's`
          )
        }
        sessionManager.reattachSession(pty.sessionId, scrollback, pty.cols, pty.rows, cwd)
        return pty
      }, RESPAWN_DEPS)
      // The pty survived, so anything this surface had running in the
      // background is still running under it. Put the persisted ledger back so
      // a yellow surface stays yellow — and drains through the ordinary probe
      // sweep — instead of coming up white with the completion tone.
      const persistedLedger = stateManager.getBackgroundLedger(pty.sessionId)
      if (persistedLedger) {
        claudeStateMachine.restoreBackgroundLedger(pty.sessionId, persistedLedger)
        serverLog(`[startup] Restored ${persistedLedger.launches.length} background launch(es) for ${pty.sessionId.slice(0, 8)}`)
      }
      // Feed scrollback into the snapshot manager so a client attaching
      // immediately sees the same screen the daemon has.
      if (scrollback) snapshotManager.write(pty.sessionId, scrollback)
    },

    reviveSurface(terminal, resumeSessionId) {
      const node = stateManager.getNode(terminal.nodeId)
      const driver = agentDriver(node?.type === 'terminal' ? node.agentType : undefined)
      const options = {
        ...driver.buildCreateOptions({
          cwd: terminal.cwd,
          resumeSessionId,
          extraArgs: parseExtraCliArgs(terminal.extraCliArgs),
        }),
        nodeId: terminal.nodeId,
      }
      return respawnTerminal(
        terminal.nodeId,
        (size) => sessionManager.create({ ...options, ...size }),
        RESPAWN_DEPS
      ).sessionId
    },

    watchTranscript(sessionId, nodeId, resumeSessionId) {
      const node = stateManager.getNode(nodeId)
      const agentType = node?.type === 'terminal' ? node.agentType : undefined
      watchAgentTranscript(sessionId, agentType, resumeSessionId, sessionManager.getCwd(sessionId))
    },

    log: (line) => console.log(line),
  })

  // Ledger entries keyed by a pty session id no surface holds any more — the
  // surfaces that had to be respawned. Their background work died with the old
  // pty, and nothing will ever key on those ids again.
  const reapedLedgers = stateManager.reapBackgroundLedgers()
  if (reapedLedgers > 0) serverLog(`[startup] Reaped ${reapedLedgers} stale background ledger(s)`)

  // A surface still on a borrowed size lost its borrower with the last server:
  // give its size back before any client sees it. Reattach adopted the pty's
  // (borrowed) size above, which is exactly what this undoes.
  for (const nodeId of stateManager.borrowedTerminals()) returnBorrowedSize(nodeId, 'startup')

  // Only now are the live agents known: what Control was watching before the
  // restart is picked up, and any stop it missed while down is reported.
  receptionist?.serverStarted()
  receptionist?.resumeWatches()

  // --- Claude Code's own session status, paired with ours ---
  // Reads ~/.claude/sessions/<pid>.json, logs how its busy/waiting/idle status
  // compares to the state we inferred at the same moment, and puts it in the
  // card footer next to that state. Its inputs to claudeState are two backstops:
  // `idle` for a 'working' surface whose turn ended without a Stop hook, and
  // `busy` for a waiting surface whose prompt was answered without a matching
  // clear (see ClaudeStateMachine.handleSessionStatus); hooks and the
  // transcript decide everything else.
  sessionStatusObserver = new SessionStatusObserver(() => {
    const surfaces: ObservedSurface[] = []
    for (const node of Object.values(stateManager.getState().nodes)) {
      if (node.type !== 'terminal' || !node.alive) continue
      surfaces.push({
        surfaceId: node.sessionId,
        claudeSessionId: sessionManager.getLastClaudeSessionId(node.sessionId),
        agentType: agentTypeOrDefault(node.agentType),
        state: node.claudeState,
        ...(node.claudeStateDecidedAt !== undefined && { stateDecidedAt: node.claudeStateDecidedAt })
      })
    }
    return surfaces
  }, (surfaceId, view) => {
    stateManager.updateCcSessionView(surfaceId, view)
  }, (surfaceId, record) => {
    claudeStateMachine.handleSessionStatus(surfaceId, record.status ?? null, record.statusUpdatedAt)
  })

  // --- Git status polling for directory nodes ---
  gitStatusPoller = new GitStatusPoller(
    () => stateManager.getDirectoryNodes(),
    (nodeId, gitStatus) => stateManager.updateDirectoryGitStatus(nodeId, gitStatus)
  )

  // --- Agent-meta branches ---
  agentMetaManager = new AgentMetaManager(stateManager, fileContentManager)
  agentMetaAvailability = new AgentMetaAvailability(
    {
      scan: (hostId) => agentMetaManager.scanFor(hostId),
      hosts: () => stateManager.getDirectoryNodes().map((node) => node.id),
      scheduleInterval: (fn, ms) => {
        const timer = setInterval(fn, ms)
        return () => clearInterval(timer)
      },
      now: () => Date.now()
    },
    (nodeId, available) => broadcastToAll({ type: 'agent-meta-availability', nodeId, available })
  )
  // Both ways in stay shut while the feature is parked: no availability sweep
  // means no button could light up even if one were rendered, and no restore
  // means a branch recorded as open before it was parked stays closed rather
  // than reappearing with no way to dismiss it.
  if (AGENT_META_ENABLED) {
    agentMetaAvailability.start()
    agentMetaManager.restoreFromState()
  }

  // --- Automations ---
  // After recovery, so a catch-up firing spawns into a canvas whose surfaces
  // are already adopted, and so a queued card sees its surviving children.
  automationRunner = new AutomationRunner({
    automations: () => stateManager.getAutomations(),
    childrenOf: (nodeId) => stateManager.childrenOf(nodeId),
    spawn: (automationId, line, placement) => {
      // The cwd the canvas would give any surface started here, as Control's spawn does.
      const inherited = ancestorCwd(stateManager.getState().nodes, automationId)
      spawnClaudeSurface(automationId, inherited && (expandTilde(inherited) ?? inherited), line, undefined, placement)
    },
    send: (terminalId, line) => {
      const node = stateManager.getNode(terminalId)
      if (node?.type === 'terminal' && node.alive) shipToSession(node.sessionId, line, true)
    },
    setQueue: (automationId, queue) => stateManager.setAutomationQueue(automationId, queue),
    recordFired: (automationId, at) => stateManager.recordAutomationFired(automationId, at),
    log: (line) => serverLog(line),
  }, fileHeartbeat(path.join(SOCKET_DIR, 'automation-heartbeat.json')))
  automationRunner.start(Date.now())
  setInterval(() => automationRunner?.tick(Date.now()), AUTOMATION_TICK_MS).unref()

  // --- Startup revival: start watchers for file-backed markdowns ---
  const allStartupNodes = stateManager.getState().nodes
  for (const node of Object.values(allStartupNodes)) {
    if (node.type === 'markdown' && node.fileBacked) {
      const parent = allStartupNodes[node.parentId]
      if (parent?.type === 'file') {
        const fbCwd = ancestorCwd(allStartupNodes, parent.id)
        const fbPath = resolveFilePath(parent.filePath, fbCwd)
        fileContentManager.startWatching(node.id, parent.id, fbPath)
        console.log(`[startup] Watching file-backed markdown ${node.id.slice(0, 8)} → ${fbPath}`)
      }
    }
  }

  // --- Bidirectional socket (Electron client ↔ server) ---
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    const connection = acceptClient({ write: (text) => socket.write(text) })
    socket.on('data', (data) => connection.feed(data))
    socket.on('close', () => connection.close())
    socket.on('error', (err) => {
      console.error('Client socket error:', err.message)
      connection.close()
    })
  })

  server.listen(SOCKET_PATH, () => {
    console.log(`Bidirectional server listening on ${SOCKET_PATH}`)
  })

  // --- Web gateway (mobile web app ↔ server), loopback only ---
  // SPACETERM_WEB_PORT=0 turns it off.
  const webPort = Number(process.env.SPACETERM_WEB_PORT ?? DEFAULT_WEB_PORT)
  if (webPort > 0) {
    const repoRoot = path.resolve(__dirname, '..', '..')
    const mobileOut = path.join(repoRoot, 'out', 'mobile')
    // Rebuilt at startup and whenever its sources change; phones are told, so
    // their page offers a reload. Not awaited: nothing waits on a bundle build.
    const mobileBuild = new MobileBuildKeeper({
      refresh: () => refreshMobileBuild(mobileOut, realMobileBuildDeps(repoRoot, mobileOut, serverLog)),
      schedule: (fn, ms) => {
        const timer = setTimeout(fn, ms)
        return () => clearTimeout(timer)
      },
    }, () => broadcastToAll({ type: 'mobile-build-changed' }))
    void mobileBuild.refreshNow()
    stopWatchingMobileSources = watchMobileSources(repoRoot, () => mobileBuild.changed(), serverLog)
    startWebGateway({
      port: webPort,
      staticRoot: mobileOut,
      token: loadOrCreateWebToken(SOCKET_DIR),
      accept: acceptClient,
      download: (urlPath) => mobileAppInstaller.downloadFile(urlPath) ?? actionButtonShortcut.downloadFile(urlPath),
      log: serverLog
    })
  }

  server.on('error', (err) => {
    console.error('Server error:', err)
    process.exit(1)
  })

  // --- Restart-required flag ---
  //
  // This process is starting fresh, so whatever change prompted a pending
  // restart is now loaded — clear the flag. Then watch for it being raised again
  // (via `npm run flag-restart`) and broadcast the change so every connected
  // client's Restart button lights up. Connecting clients read the current state
  // through `restart-flag-query`, which is authoritative across renderer reloads.
  clearRestartFlag()
  restartFlagWatcher = watchRestartFlag((flag) => {
    broadcastToAll({ type: 'restart-required', required: flag !== null, reason: flag?.reason ?? '' })
  })
  usageTracker.start()

  // --- Hooks socket (fire-and-forget ingest from hooks, status-line, MCP tools) ---
  const hooksServer = net.createServer((socket) => {
    socket.setEncoding('utf8')

    const parser = new LineParser((msg) => {
      handleIngestMessage(msg as IngestMessage)
    })

    socket.on('data', (data) => parser.feed(data))
    socket.on('error', (err) => {
      console.error('Hooks socket error:', err.message)
    })
  })

  hooksServer.listen(HOOKS_SOCKET_PATH, () => {
    console.log(`Hooks server listening on ${HOOKS_SOCKET_PATH}`)
    // Only read, never claimed: every home may watch it.
    setInterval(() => voiceOperatorPresence.check(), 2_000).unref()
    if (isOperatorHome()) {
      void voiceOperatorSubscription.check()
      setInterval(() => { void voiceOperatorSubscription.check() }, 5_000).unref()
      voiceOperatorHandsFree.check()
      setInterval(() => voiceOperatorHandsFree.check(), 2_000).unref()
    } else {
      serverLog(`[voice-operator] not registering: ${SOCKET_DIR} is an isolated home, and Voice Operator's commands belong to ${DEFAULT_SOCKET_DIR}`)
    }
  })

  hooksServer.on('error', (err) => {
    console.error('Hooks server error:', err)
    process.exit(1)
  })

  // --- Scripts socket (request/response + subscriptions for scripts inside PTYs) ---
  const scriptsServer = net.createServer((socket) => {
    socket.setEncoding('utf8')

    const connection = scriptConnectionFor(socket)
    const parser = new LineParser((msg) => {
      scriptApi.handle(connection, msg as ScriptMessage)
    })

    socket.on('data', (data) => parser.feed(data))
    socket.on('error', (err) => {
      console.error('Scripts socket error:', err.message)
    })
  })

  scriptsServer.listen(SCRIPTS_SOCKET_PATH, () => {
    console.log(`Scripts server listening on ${SCRIPTS_SOCKET_PATH}`)
  })

  scriptsServer.on('error', (err) => {
    console.error('Scripts server error:', err)
    process.exit(1)
  })

  // Graceful shutdown
  let socketWatchdog: ReturnType<typeof setInterval> | null = null
  let shuttingDown = false
  const shutdown = async (then: number | 'restart' = 0) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log('\nShutting down...')
    if (socketWatchdog) clearInterval(socketWatchdog)
    // Before anything is torn down: their last keystrokes need the daemon client.
    if (shipsInFlight.size) {
      serverLog(`[shutdown] Waiting for ${shipsInFlight.size} ship(s) to submit`)
      await Promise.race([Promise.allSettled(shipsInFlight), new Promise((resolve) => setTimeout(resolve, SHIPS_DRAIN_TIMEOUT_MS))])
    }
    // Flush queued transitions and stop timers before persisting state
    claudeStateMachine.dispose()
    gitStatusPoller.dispose()
    sessionStatusObserver.dispose()
    fileContentManager.dispose()
    sessionFileWatcher.dispose()
    if (restartFlagWatcher) restartFlagWatcher()
    stopWatchingMobileSources?.()
    usageTracker.stop()
    systemStats.setWatched(false)
    codexSessionFileWatcher.dispose()
    cursorSessionFileWatcher.dispose()
    // Awaited: Voice Operator is a separate process, so quitting mid-answer
    // without waiting for the cancellation to land leaves it talking on behalf
    // of an app that no longer exists. Bounded by the request timeout.
    await receptionist?.shutdown(then === 'restart')
    sideQuestionServer?.close()
    snapshotManager.dispose()
    await browserManager.shutdown()
    await isolatedChrome.shutdown()
    stateManager.persistImmediate()
    sessionManager.destroyAll() // Cleans local state only — daemon PTYs persist
    daemonClient.dispose()
    server.close()
    hooksServer.close()
    scriptsServer.close()
    try { fs.unlinkSync(SOCKET_PATH) } catch { /* ignore */ }
    try { fs.unlinkSync(HOOKS_SOCKET_PATH) } catch { /* ignore */ }
    try { fs.unlinkSync(SCRIPTS_SOCKET_PATH) } catch { /* ignore */ }
    if (then === 'restart') relaunchInPlace(realProcess(), serverLogSync)
    process.exit(then)
  }
  shutdownServer = shutdown

  // Node passes the signal name to listeners; keep it out of shutdown's
  // numeric exit-code parameter so Ctrl+C exits cleanly with code 0.
  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())

  // Socket watchdog — detect if our socket files disappear (e.g. another server
  // stole them, accidental rm). Without the files on disk, hook-handler.sh can't
  // deliver hooks via `nc -U`, silently breaking Claude surface detection.
  // Die immediately so the user (or a process manager) can restart cleanly.
  const SOCKET_WATCHDOG_INTERVAL_MS = 5_000
  socketWatchdog = setInterval(() => {
    if (!fs.existsSync(SOCKET_PATH) || !fs.existsSync(HOOKS_SOCKET_PATH) || !fs.existsSync(SCRIPTS_SOCKET_PATH)) {
      console.error('Socket file disappeared — another server may have taken over. Shutting down.')
      void shutdown()
    }
  }, SOCKET_WATCHDOG_INTERVAL_MS)
}

startServer()
