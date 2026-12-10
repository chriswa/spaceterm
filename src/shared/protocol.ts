import { join, resolve } from 'path'
import { homedir } from 'os'

/** Sound names available for the play-sound MCP tool. */
export const SOUND_NAMES = ['done', 'error', 'success'] as const
export type SoundName = (typeof SOUND_NAMES)[number]

/**
 * Version of the scripts-socket contract this build speaks.
 *
 * Bump on any change a script written against an older version could notice:
 * a removed or renamed message or event, a field that stops being sent, a
 * changed meaning. Adding a new message type or an optional field does not
 * need a bump — an older script simply will not use it.
 *
 * Until this existed, the first tool written against `scripts.sock` froze the
 * protocol by accident, because there was no way for either side to say what it
 * expected. Nine tools already speak it (`src/claude-code-plugin/mcp-server/`).
 */
export const SCRIPT_PROTOCOL_VERSION = 1

/**
 * Oldest version this build still serves. Kept separate from the current
 * version so a script can be told "too old" rather than silently misbehaving.
 */
export const MIN_SCRIPT_PROTOCOL_VERSION = 1

// The client socket's version lives in its own module, which imports nothing,
// because the protocol client runs in browsers and this file imports `path`
// and `os`. Re-exported so server-side callers are unaffected.
export { CLIENT_PROTOCOL_VERSION, MIN_CLIENT_PROTOCOL_VERSION } from './client-protocol-version'

/**
 * The events a script may subscribe to.
 *
 * Documented as a closed set rather than "whatever the server happens to
 * broadcast" — a subscriber cannot discover events by reading server source it
 * does not have, and `broadcastToScriptSubscribers` is typed against this so
 * emitting an undocumented event is a compile error.
 */
export const SCRIPT_EVENTS = [
  /** A node's fields changed. Payload: `node-updated`. */
  'node-updated',
  /** A node was created. Payload: `node-added`. */
  'node-added',
  /** A node was archived or deleted. Payload: `node-removed`. */
  'node-removed',
  /** A terminal's PTY exited. Payload: `{ nodeId, sessionId, exitCode }`. */
  'exit',
  /** Another script called spaceterm-broadcast. Payload: the broadcast body. */
  'broadcast',
] as const
export type ScriptEvent = (typeof SCRIPT_EVENTS)[number]

/** The operator's own Spaceterm home; anything else is an isolated one, such as an e2e run's. */
export const DEFAULT_SOCKET_DIR = join(homedir(), '.spaceterm')
export const SOCKET_DIR = process.env.SPACETERM_HOME ?? DEFAULT_SOCKET_DIR

/**
 * Whether `home` is the operator's real Spaceterm rather than an isolated one.
 *
 * `SPACETERM_HOME` isolates everything kept under it: sockets, state, the PTY
 * daemon. It cannot isolate what lives elsewhere on the machine, such as Voice
 * Operator's subscriber list. Anything that claims a machine-wide resource
 * must check this first, or an e2e run takes it from the operator's Spaceterm
 * and leaves it pointing at a temp folder that is deleted when the run ends.
 */
export function isOperatorHome(home: string = SOCKET_DIR, operatorHome: string = DEFAULT_SOCKET_DIR): boolean {
  return resolve(home) === resolve(operatorHome)
}
/** Bidirectional socket for Electron client ↔ server communication. */
export const SOCKET_PATH = join(SOCKET_DIR, 'bidirectional.sock')
/** Ingest-only socket for fire-and-forget messages (hooks, status-line, MCP tools). */
export const HOOKS_SOCKET_PATH = join(SOCKET_DIR, 'hooks.sock')
/** Request/response socket for scripts running inside PTYs. */
export const SCRIPTS_SOCKET_PATH = join(SOCKET_DIR, 'scripts.sock')
/** Unix socket for the persistent PTY daemon. */
export const DAEMON_SOCKET_PATH = join(SOCKET_DIR, 'pty-daemon.sock')
export const HOOK_LOG_DIR = join(SOCKET_DIR, 'hook-logs')
export const DECISION_LOG_DIR = join(SOCKET_DIR, 'decision-logs')
/**
 * Observation log for Claude Code's own `~/.claude/sessions/<pid>.json` status,
 * paired with the state we decided at the same moment. Nothing reads it back —
 * it exists to be analysed after days of real use, to see whether that status
 * is a better or complementary signal to our hook/transcript inference.
 */
export const SESSION_STATUS_LOG_DIR = join(SOCKET_DIR, 'session-status-logs')

export interface SessionInfo {
  sessionId: PtySessionId
  cols: number
  rows: number
}

// --- Client → Server messages ---

export interface CreateOptions {
  cwd?: string
  command?: string
  args?: string[]
  claude?: { prompt?: string; resumeSessionId?: string; appendSystemPrompt?: boolean }
  /** Cursor Agent CLI surface (binary: `agent`). Mutually exclusive with `claude`/`codex` in practice. */
  cursor?: { prompt?: string; resumeSessionId?: string }
  /** Codex CLI surface (binary: `codex`). Mutually exclusive with `claude`/`cursor` in practice. */
  codex?: { prompt?: string; resumeSessionId?: string; forkSessionId?: string }
  /** Stable node ID for SPACETERM_NODE_ID env var. Used during reincarnation when nodeId !== sessionId. */
  nodeId?: NodeId
  /**
   * Grid to spawn the PTY at. Omitted for a brand new surface, which gets the
   * default; supplied when rebinding an existing node, whose stored size the
   * user may have chosen and which reincarnation would otherwise discard.
   */
  cols?: number
  rows?: number
}

export interface CreateMessage {
  type: 'create'
  seq: number
  options?: CreateOptions
}

export interface ListMessage {
  type: 'list'
  seq: number
}

/** Request a graceful server process restart. The persistent PTY daemon is left running. */
export interface ServerRestartMessage {
  type: 'server-restart'
  seq: number
}

/**
 * Ask whether a server restart has been flagged as needed. The PULL half of the
 * restart-required signal — authoritative on every renderer (re)load, since a
 * PUSH does not repeat across a renderer refresh that keeps the socket open.
 * See {@link RestartRequiredMessage} and `src/server/restart-flag.ts`.
 */
export interface RestartFlagQueryMessage {
  type: 'restart-flag-query'
  seq: number
}

/**
 * Ask for the latest AI usage reading (PULL), for a client that has just
 * loaded. See {@link UsageReportMessage} and `src/server/usage-tracker.ts`.
 */
export interface UsageReportQueryMessage {
  type: 'usage-report-query'
  seq: number
}

/**
 * Start or stop receiving the Mac's system monitor. While watching, the
 * client gets a {@link SystemStatsMessage} at once and on every change. Not
 * remembered across a reconnect. See `src/server/system-stats.ts`.
 */
export interface SystemStatsWatchMessage {
  type: 'system-stats-watch'
  watching: boolean
}

/**
 * This phone's address for Apple's push service, so the server can reach it
 * with the app not running. Kept across restarts. See `src/server/apns.ts`.
 */
export interface PushTokenMessage {
  type: 'push-token'
  deviceId: string
  /** Hex, as Apple's `/3/device/<token>` wants it. */
  token: string
  /**
   * This Mac's name as the phone reached it (its tailnet name), which every
   * push carries back as `mac` so a tap can take the app to that Mac's tailnet
   * first. Absent from a page built before it was sent.
   */
  host?: string
}

/**
 * Pause or resume this client's canvas. While paused it is sent no terminal
 * `snapshot` frames — they are dropped, not queued — and on resume it is sent
 * each subscribed terminal's screen as it now stands. The phone pauses while
 * Control's transcript covers its canvas or its screen is off. Not remembered
 * across a reconnect. See `src/server/snapshot-delivery.ts`.
 */
export interface CanvasPauseMessage {
  type: 'canvas-pause'
  paused: boolean
}

// --- Browser cards (see shared/browser.ts) ---

/**
 * Send me frames of a browser card's page. `live` is for a card being used:
 * frames as fast as this client acknowledges them. Otherwise a thumbnail now
 * and then. `scale` is device pixels per page pixel the client would like.
 * `viewport` borrows the page's size for this client, as the phone does; the
 * page gets its own size back when the client stops watching.
 * Sending it again replaces this client's previous watch on the card.
 */
export interface BrowserWatchMessage {
  type: 'browser-watch'
  nodeId: NodeId
  live: boolean
  scale: number
  viewport?: BrowserViewport
}

export interface BrowserUnwatchMessage {
  type: 'browser-unwatch'
  nodeId: NodeId
}

/** The last `browser-frame` for this card is drawn: the next may be sent. */
export interface BrowserAckMessage {
  type: 'browser-ack'
  nodeId: NodeId
}

export interface BrowserInputMessage {
  type: 'browser-input'
  nodeId: NodeId
  input: BrowserInput
}

export interface BrowserHistoryMessage {
  type: 'browser-history'
  nodeId: NodeId
  action: BrowserHistoryAction
}

/** This device's answer to `location-request`: a fix, or why there is none. */
export type LocationReplyMessage =
  | { type: 'location-reply'; requestId: string; fix: LocationFix }
  | { type: 'location-reply'; requestId: string; error: string }

/** This device's answer to `device-volume-request`: its system volume now (after any change), or why there is none. */
export type DeviceVolumeReplyMessage =
  | { type: 'device-volume-reply'; requestId: string; reading: VolumeReading }
  | { type: 'device-volume-reply'; requestId: string; error: string }

export interface AttachMessage {
  type: 'attach'
  seq: number
  sessionId: PtySessionId
}

export interface DetachMessage {
  type: 'detach'
  seq: number
  sessionId: PtySessionId
}

export interface DestroyMessage {
  type: 'destroy'
  seq: number
  sessionId: PtySessionId
}

export interface WriteMessage {
  type: 'write'
  sessionId: PtySessionId
  data: string
}

export interface HookMessage {
  type: 'hook'
  surfaceId: PtySessionId
  ts?: number          // epoch ms — when hook event fired (added by hook-handler.sh)
  payload: Record<string, unknown>
}

export interface StatusLineMessage {
  type: 'status-line'
  surfaceId: PtySessionId
  payload: Record<string, unknown>
}

export interface EmitMarkdownMessage {
  type: 'emit-markdown'
  surfaceId: PtySessionId
  content: string
}

export interface EmitMarkdownOnParentMessage {
  type: 'emit-markdown-on-parent'
  surfaceId: PtySessionId
  content: string
}

export interface SpawnClaudeSurfaceMessage {
  type: 'spawn-claude-surface'
  surfaceId: PtySessionId
  prompt: string
  title: string
}

export interface ForkClaudeSurfaceMessage {
  type: 'fork-claude-surface'
  surfaceId: PtySessionId
  prompt: string
  title: string
}

export interface SpacetermBroadcastMessage {
  type: 'spaceterm-broadcast'
  surfaceId: PtySessionId
  content: string
}

/**
 * An agent showing the user pictures, in Control's transcript: see
 * `src/server/control-images.ts`. `path`s are absolute, checked by the tool to
 * be images. Control is told how many there are and their captions, never
 * the pictures themselves.
 */
export interface ShowUserImagesMessage {
  type: 'show-user-images'
  surfaceId: PtySessionId
  images: Array<{ path: string; caption?: string }>
  summary?: string
}

export interface PlaySoundMessage {
  type: 'play-sound'
  surfaceId: PtySessionId
  sound: SoundName
}

// --- Client → Server node mutation messages ---

export interface NodeSyncRequestMessage {
  type: 'node-sync-request'
  seq: number
}

export interface NodeMoveMessage {
  type: 'node-move'
  seq: number
  nodeId: NodeId
  x: number
  y: number
}

export interface NodeBatchMoveMessage {
  type: 'node-batch-move'
  seq: number
  moves: Array<{ nodeId: NodeId; x: number; y: number }>
}

export interface NodeRenameMessage {
  type: 'node-rename'
  seq: number
  nodeId: NodeId
  name: string
}

export interface NodeSetColorMessage {
  type: 'node-set-color'
  seq: number
  nodeId: NodeId
  colorPresetId: string
}

export interface NodeSetStampMessage {
  type: 'node-set-stamp'
  seq: number
  nodeId: NodeId
  stamp: NodeStamp
}

/** Generate a different auto-stamp icon for a node. See `AutoStamp`. */
export interface NodeRegenerateAutoStampMessage {
  type: 'node-regenerate-auto-stamp'
  seq: number
  nodeId: NodeId
}

export interface NodeArchiveMessage {
  type: 'node-archive'
  seq: number
  nodeId: NodeId
}

export interface NodeUnarchiveMessage {
  type: 'node-unarchive'
  seq: number
  /** The live node (or `ROOT_NODE_ID`) whose archive holds the top of the path. */
  parentNodeId: NodeId
  /**
   * Archive entry ids from the host's own entry down to the one to restore,
   * outermost first — `[id]` for an entry sitting directly in the host's
   * archive.
   *
   * A path rather than a single id because archives nest: an entry can sit
   * inside an archived subtree, and naming only the leaf left the server unable
   * to find it. Restoring brings back the named entry and its whole group.
   */
  path: NodeId[]
}

export interface NodeArchiveDeleteMessage {
  type: 'node-archive-delete'
  seq: number
  parentNodeId: NodeId
  /** Same addressing as {@link NodeUnarchiveMessage.path}. Deletes the entry and its whole group. */
  path: NodeId[]
}

export interface UndoBufferPushMessage {
  type: 'undo-buffer-push'
  seq: number
  entry: import('./undo-types').UndoEntry
}

export interface UndoBufferSetCursorMessage {
  type: 'undo-buffer-set-cursor'
  seq: number
  cursor: number
}

export interface NodeBringToFrontMessage {
  type: 'node-bring-to-front'
  seq: number
  nodeId: NodeId
}

export interface NodeReparentMessage {
  type: 'node-reparent'
  seq: number
  nodeId: NodeId
  newParentId: NodeId
}

export interface NodeSwapParentChildMessage {
  type: 'node-swap-parent-child'
  seq: number
  nodeId: NodeId   // P — the node being re-parented
  childId: NodeId  // C — P's immediate child that becomes P's new parent
}

export interface TerminalCreateMessage {
  type: 'terminal-create'
  seq: number
  parentId: NodeId
  x?: number
  y?: number
  options?: CreateOptions
  initialTitleHistory?: string[]
  initialName?: string
  /** Typed into the shell, followed by Enter, once it draws its first prompt. */
  initialInput?: string
}

/**
 * Paste `text` into a live terminal surface and submit it — see
 * `src/server/ship-it.ts`. Replies `mutation-ack`, or a correlated
 * `server-error` when the node is not a live terminal.
 */
export interface ShipItMessage {
  type: 'ship-it'
  seq: number
  nodeId: NodeId
  text: string
}

/**
 * Dictation for a client that cannot transcribe itself (the phone): it
 * streams PCM to the server, which relays it through Voice Operator. See
 * `src/server/remote-dictation.ts`.
 *
 * `dictation-start` replies `dictation-started` with the session id, or a
 * correlated `server-error` (Voice Operator not running, signed out, …).
 */
export interface DictationStartMessage {
  type: 'dictation-start'
  seq: number
  /** Hz. PCM is signed 16-bit little-endian mono at this rate. */
  sampleRate: number
  /**
   * The words go to Control. The server then holds Control from the start
   * until the client hands it the words, or says there were none, with a
   * `receptionist-say`.
   */
  forControl?: boolean
}

// The grace itself lives in a module with no Node imports, so the phone's page can read it.
export { DICTATION_RESUME_GRACE_MS } from './dictation-resume'

/** One chunk of audio, base64. Fire-and-forget: failures surface at finish. */
export interface DictationAudioMessage {
  type: 'dictation-audio'
  id: string
  pcm: string
  /**
   * Where in the dictation's audio this chunk starts, in samples. The server
   * drops what it already has, and a chunk that would leave a gap. Absent
   * (protocol v24 and below): straight after what came before.
   */
  at?: number
}

/**
 * Carry on with a dictation after reconnecting: replies `dictation-resumed`
 * with how many samples the server has, to send the rest from; or a
 * correlated `server-error` once it is gone ({@link DICTATION_RESUME_GRACE_MS}).
 */
export interface DictationResumeMessage {
  type: 'dictation-resume'
  seq: number
  id: string
}

/** No more audio. Replies `dictation-result`, or a correlated `server-error`. */
export interface DictationFinishMessage {
  type: 'dictation-finish'
  seq: number
  id: string
}

export interface DictationCancelMessage {
  type: 'dictation-cancel'
  id: string
}

/**
 * Hands-free on the Mac's microphone, on or off: the desktop toolbar's button.
 * Voice Operator listens (voice-operator-hands-free.ts); what it says comes
 * back as `hands-free-event`.
 */
export interface HandsFreeMacMessage {
  type: 'hands-free-mac'
  on: boolean
}

/**
 * A phone's hands-free stream to Voice Operator, relayed by the server: the
 * phone's Voice Operator SDK writes lines of Voice Operator's hands-free
 * protocol, and reads its answers back (`hands-free-stream`). Open, then
 * lines, then close; the server reads none of them.
 */
export interface HandsFreeStreamOpenMessage {
  type: 'hands-free-stream-open'
}

export interface HandsFreeStreamLineMessage {
  type: 'hands-free-stream-line'
  line: string
}

export interface HandsFreeStreamCloseMessage {
  type: 'hands-free-stream-close'
}

/**
 * Borrow a terminal surface's grid — the phone fitting it to its screen. The
 * server remembers the surface's own size (persisted, as `homeSize`) and gives
 * it back on `terminal-return-size`, on this client's disconnect, or on the
 * next server start. Re-borrowing while borrowed resizes again. Replies
 * `mutation-ack`.
 */
export interface TerminalBorrowSizeMessage {
  type: 'terminal-borrow-size'
  seq: number
  nodeId: NodeId
  cols: number
  rows: number
}

/** End this client's borrow. A no-op for a surface it does not hold. Replies `mutation-ack`. */
export interface TerminalReturnSizeMessage {
  type: 'terminal-return-size'
  seq: number
  nodeId: NodeId
}

/**
 * A terminal surface's whole buffer — scrollback and screen — as plain text,
 * for the phone to copy. Replies `terminal-buffer-text-result`.
 */
export interface TerminalBufferTextMessage {
  type: 'terminal-buffer-text'
  seq: number
  nodeId: NodeId
}

export interface TerminalBufferTextResult {
  type: 'terminal-buffer-text-result'
  seq: number
  /** Null when the node is not a terminal with a running session. */
  text: string | null
}

/** Total memory of every process under the PTY daemon. Replies `agent-memory-result`. */
/**
 * A log line from a client with no log file of its own — the phone — written
 * into the server's log so it can be read on the Mac. Fire-and-forget.
 */
export interface ClientLogMessage {
  type: 'client-log'
  message: string
}

/**
 * Whether the app around this page is older than the Mac's source, so that
 * only an install from the Mac brings it up to date, and whether the page
 * itself is older than the Mac's latest build, which a reload fixes
 * (`update-check.ts`). Sent by the phone on each connect and whenever either
 * changes; the server keeps each device's last word, so that Control is told
 * what the device's rocket menu shows. See `receptionist/spaceterm-status.ts`.
 */
export interface AppBehindMessage {
  type: 'app-behind'
  /**
   * The device's id, as `client-hello` gives it: said again here because a
   * report sent on connect can arrive before the handshake has named it.
   */
  deviceId: string
  /** The native app is behind. */
  behind: boolean
  /** The page is behind. Absent from a phone before v31, which never says. */
  web?: boolean
}

/**
 * One entry in the phone's audio and lifecycle record (src/mobile/mobile-events.ts):
 * the microphone, dictation, playback, and the app coming and going.
 */
export interface MobileEventRecord {
  /** When it happened, ISO — on the phone's clock, which for the app's own events is the app's. */
  t: string
  /** The page load that recorded it; with `n`, what makes a resent batch harmless. */
  page: string
  /** Its place in that page load's sequence. */
  n: number
  kind: string
  /**
   * `native`: what the iPhone app saw (NativeEvents.swift); `server`: what the
   * server saw of the phone, written by the server itself; `page` otherwise.
   */
  src: 'page' | 'native' | 'server'
  /** The app's own number for a `native` event, which the app keeps it under until the server has it. */
  nativeSeq?: number
  detail?: Record<string, unknown>
  /** The audio state of the page as it was recorded: hold, dictation, playback, visibility. */
  ctx?: Record<string, unknown>
}

/**
 * The phone's audio and lifecycle events, appended to
 * ~/.spaceterm/mobile-events.jsonl. Replies `mutation-ack` once written, so
 * the phone keeps a batch until the server has it.
 */
export interface MobileEventsMessage {
  type: 'mobile-events'
  seq: number
  events: MobileEventRecord[]
}

export interface AgentMemoryQueryMessage {
  type: 'agent-memory-query'
  seq: number
}

/** The history of notifications sent towards the phone. Replies `notifications-result`. */
export interface NotificationsQueryMessage {
  type: 'notifications-query'
  seq: number
}

/** The automation event log. Replies `automation-events-result`. */
export interface AutomationEventsQueryMessage {
  type: 'automation-events-query'
  seq: number
}

export interface TerminalResizeMessage {
  type: 'terminal-resize'
  seq: number
  nodeId: NodeId
  cols: number
  rows: number
}

export interface MarkdownAddMessage {
  type: 'markdown-add'
  seq: number
  parentId: NodeId
  x?: number
  y?: number
}

export interface MarkdownResizeMessage {
  type: 'markdown-resize'
  seq: number
  nodeId: NodeId
  width: number
  height: number
}

export interface MarkdownContentMessage {
  type: 'markdown-content'
  seq: number
  nodeId: NodeId
  content: string
}

export interface MarkdownSetMaxWidthMessage {
  type: 'markdown-set-max-width'
  seq: number
  nodeId: NodeId
  maxWidth: number
}

export interface TerminalReincarnateMessage {
  type: 'terminal-reincarnate'
  seq: number
  nodeId: NodeId
  options?: CreateOptions
}

export interface DirectoryAddMessage {
  type: 'directory-add'
  seq: number
  parentId: NodeId
  x?: number
  y?: number
  cwd: string
}

export interface DirectoryCwdMessage {
  type: 'directory-cwd'
  seq: number
  nodeId: NodeId
  cwd: string
}

/**
 * Set (or clear, with an empty string) the directory the root node supplies.
 *
 * Named for the action rather than the field, so it cannot be confused with the
 * `root-cwd` broadcast that carries the answer back out — the same split
 * `save-viewport` / `saved-viewports` draws.
 */
export interface SetRootCwdMessage {
  type: 'set-root-cwd'
  seq: number
  cwd: string
}

/** Turn auto-stamp generation on or off for every client. Answered by `auto-stamps-enabled`. */
export interface SetAutoStampsEnabledMessage {
  type: 'set-auto-stamps-enabled'
  seq: number
  enabled: boolean
}

export interface DirectoryGitFetchMessage {
  type: 'directory-git-fetch'
  seq: number
  nodeId: NodeId
}

/**
 * Run `git pull` or `git push` for a directory node, in a new terminal child of
 * it that closes itself on success. Answered with a `directory-command-result`
 * once the command finishes — the terminal exiting, or its shell coming back
 * to a prompt, which means the command failed and the terminal stays open.
 */
export interface DirectoryGitRunMessage {
  type: 'directory-git-run'
  seq: number
  nodeId: NodeId
  command: 'pull' | 'push'
}

/**
 * Open a directory node's repo in GitHub Desktop (`github .`). Answered with a
 * `directory-command-result`.
 */
export interface DirectoryOpenGitHubDesktopMessage {
  type: 'directory-open-github-desktop'
  seq: number
  nodeId: NodeId
}

/** How a command run in a directory node's cwd on the client's behalf ended. */
export interface DirectoryCommandResult {
  type: 'directory-command-result'
  seq: number
  ok: boolean
  /** The command's stderr, or why it could not be run. */
  error?: string
}

export interface ValidateDirectoryMessage {
  type: 'validate-directory'
  seq: number
  path: string
}

export interface ValidateDirectoryResult {
  type: 'validate-directory-result'
  seq: number
  valid: boolean
  error?: string
}

export interface FileAddMessage {
  type: 'file-add'
  seq: number
  parentId: NodeId
  x?: number
  y?: number
  filePath: string
}

export interface FilePathMessage {
  type: 'file-path'
  seq: number
  nodeId: NodeId
  filePath: string
}

export interface TitleAddMessage {
  type: 'title-add'
  seq: number
  parentId: NodeId
  x?: number
  y?: number
}

export interface TitleTextMessage {
  type: 'title-text'
  seq: number
  nodeId: NodeId
  text: string
}

export interface AutomationAddMessage {
  type: 'automation-add'
  seq: number
  parentId: NodeId
  x?: number
  y?: number
}

/** Change any of an automation card's trigger, overlap mode and prompt. */
export type AutomationUpdateMessage = AutomationPatch & {
  type: 'automation-update'
  seq: number
  nodeId: NodeId
}

/** Throw away every firing waiting on an automation card. */
export interface AutomationClearQueueMessage {
  type: 'automation-clear-queue'
  seq: number
  nodeId: NodeId
}

export interface CacheTimerMuteMessage {
  type: 'cache-timer-mute'
  seq: number
  nodeId: NodeId
  muted: boolean
}

export interface ValidateFileMessage {
  type: 'validate-file'
  seq: number
  path: string
  cwd?: string
}

export interface ValidateFileResult {
  type: 'validate-file-result'
  seq: number
  valid: boolean
  error?: string
}

export interface SetTerminalModeMessage {
  type: 'set-terminal-mode'
  sessionId: PtySessionId
  /**
   * `none`: the card asking for snapshots has gone. Ends a snapshot
   * subscription and leaves a live one alone, as `live` does — which is also
   * how a server older than `none` reads it.
   */
  mode: 'live' | 'snapshot' | 'none'
}

/** Fire-and-forget: a genuine user interaction (e.g. a keystroke) with a node. */
export interface NodeInteractionMessage {
  type: 'node-interaction'
  nodeId: NodeId
}

export interface SetClaudeStatusUnreadMessage {
  type: 'set-claude-status-unread'
  sessionId: PtySessionId
  unread: boolean
}

export interface SetClaudeStatusAsleepMessage {
  type: 'set-claude-status-asleep'
  sessionId: PtySessionId
  asleep: boolean
}

/**
 * Right-click on the agent mark: take this surface's dismissed background work
 * back up (`background: true`) or stop counting it (`background: false`).
 * Fire-and-forget — the server may decline (nothing dismissed, or the surface
 * is no longer idle) and the authoritative answer arrives as a node update.
 */
export interface SetClaudeStatusBackgroundMessage {
  type: 'set-claude-status-background'
  sessionId: PtySessionId
  background: boolean
}

export interface ForkSessionMessage {
  type: 'fork-session'
  seq: number
  nodeId: NodeId
}

export interface TerminalRestartMessage {
  type: 'terminal-restart'
  seq: number
  nodeId: NodeId
  extraCliArgs: string
}

export interface CrabReorderMessage {
  type: 'crab-reorder'
  seq: number
  order: NodeId[]  // Node IDs in desired visual order
}

export interface SetAlertsReadTimestampMessage {
  type: 'set-alerts-read-timestamp'
  nodeId: NodeId
  timestamp: number
}

export interface CameraBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface CameraBoundsMessage {
  type: 'camera-bounds'
  bounds: CameraBounds
}

/**
 * Request the server to raise whichever surface an id names, without the sender
 * claiming to know what kind of id it is.
 *
 * Carried by the `spaceterm-surface://` deep link, where the id arrives from
 * outside as an opaque string: whoever wrote the URL used whatever they had —
 * a `SPACETERM_SURFACE_ID`, or an agent session id from Claude, Codex, or
 * Cursor. Both are UUIDs, so the kind cannot be told from the value, and it is
 * the server holding node state that can answer. Deliberately `string` rather
 * than a branded id: branding it either way here would be a claim about where
 * the value came from that this sender is in no position to make.
 *
 * See `StateManager.resolveNodeIdForFocus` for the resolution order.
 */
export interface FocusIdRequestMessage {
  type: 'focus-id-request'
  id: string
}

/**
 * Request the server to focus whichever surface hosts a given Claude session.
 * Used by external senders (e.g. Voice Operator) that know only claude session
 * ids, not spaceterm's surface/node ids — the server resolves it against each
 * node's persisted `claudeSessionHistory` (see `getNodeIdForClaudeSession`),
 * the same restart-surviving matching the speaking indicator uses. Keeps
 * spaceterm's internal id vocabulary out of external clients.
 *
 * Distinct from {@link FocusIdRequestMessage}, which guesses: this one is for a
 * sender that *knows* it holds an agent session id and wants only that reading,
 * so a stray match against the surface namespace can never raise a wrong card.
 */
export interface FocusClaudeSessionMessage {
  type: 'focus-claude-session'
  claudeSessionId: ClaudeSessionId
}

/**
 * Speak a selection, or stop the speech a previous press started.
 *
 * The client sends what it has — the text under the cursor — and the server
 * rules on whether this press starts or stops: only the side holding the
 * Voice Operator job knows whether anything is still being said. The client's
 * view of that lags by a broadcast hop, so a client that decided for itself
 * would send a second start for a press meant to cancel the first.
 */
export interface SpeakToggleMessage {
  type: 'speak-toggle'
  seq: number
  text: string
}

/** Stop anything the direct speech path is saying. Ignored when it is silent. */
export interface SpeakStopMessage {
  type: 'speak-stop'
}

/**
 * Build the iPhone app on this Mac and install it on the paired phone — the
 * phone's update badge. See `src/server/mobile-install.ts`.
 */
export interface MobileAppInstallMessage {
  type: 'mobile-app-install'
  seq: number
  /**
   * The asking app's own id (a UUID it made on first run), which the install
   * script finds in that phone's copy of the app: what picks it out from
   * other iPhones paired with the Mac. Absent from an app built before it was sent.
   */
  installId?: string
}

/**
 * The iPhone's Action button shortcut for hands-free's "dictate …": made and
 * signed on this Mac if need be, and its path on the web gateway returned.
 * See `src/server/action-button-shortcut.ts`.
 */
export interface ActionButtonShortcutMessage {
  type: 'action-button-shortcut'
  seq: number
}

/**
 * A phone's speaker connection to Voice Operator, relayed by the server: the
 * page is a speaker on Voice Operator's client socket (its DESIGN.md, "Speech
 * on a device"), and plays the speech Voice Operator makes for it. Open, then
 * lines, then close; the server reads none of them but to keep the phone's
 * record, and to know the speaker is up (`speech-link`).
 */
export interface SpeechLinkOpenMessage {
  type: 'speech-link-open'
}

export interface SpeechLinkLineMessage {
  type: 'speech-link-line'
  line: string
}

export interface SpeechLinkCloseMessage {
  type: 'speech-link-close'
}

/** Stop Control mid-answer, without letting go of it: a talk button pressed over it. */
export interface ReceptionistStopMessage {
  type: 'receptionist-stop'
  /**
   * How long before this was sent the user began talking over Control, by the
   * phone's audio clock: hands-free cuts Control off only once the Mac has
   * checked the speech was for it, and Control was talked over, unheard, from
   * the first syllable. What was heard is counted up to then. Absent for a
   * press, which is its own moment.
   */
  cutInMsAgo?: number
}

/**
 * Where Control speaks, said outright rather than toggled, so two presses
 * cannot cross. Holding and muting are independent:
 * - `take` brings Control to this device, muted or not as this device last
 *   left it;
 * - `release` lets go of it, if this device holds it, so that it speaks nowhere;
 * - `mute` / `unmute` set whether Control writes to this device rather than
 *   speaking, whether or not this device holds it now;
 * - `speak-here` is `unmute` and `take` at once: a v16 phone's Control button.
 *
 * Answered by `receptionist-holder`.
 */
export interface ReceptionistHoldMessage {
  type: 'receptionist-hold'
  action: ReceptionistHoldAction
}

export type ReceptionistHoldAction = 'take' | 'release' | 'mute' | 'unmute' | 'speak-here'

/**
 * Whether Control's backlog is held: held, nothing on it comes up on its own
 * at a pause, though the user can still ask for it. Control's, not this
 * device's. Answered by `receptionist-backlog`.
 */
export interface ReceptionistHoldBacklogMessage {
  type: 'receptionist-hold-backlog'
  held: boolean
}

/**
 * Sent by v14 clients when a part had been on screen a second. Ignored: being
 * on screen is not reading, so nothing counts as read without the user saying.
 */
export interface ReceptionistReadMessage {
  type: 'receptionist-read'
  of: number
  part: number
}

/**
 * The user clicked a word in the transcript: they took in what Control has
 * said since their last message up to `char` characters into part `part` of
 * the reply at `of`, and none of the rest. Ignored for anything said before
 * their last message, and while Control speaks. See `ConsumptionLedger.mark`.
 */
export interface ReceptionistMarkMessage {
  type: 'receptionist-mark'
  of: number
  part: number
  char: number
}

/** The user marked everything of Control's waiting for them as read. */
export interface ReceptionistReadAllMessage {
  type: 'receptionist-read-all'
}

/** Play part `part` of the reply at `of` again, on this device, in the voice it was said in. */
export interface ReceptionistReplayMessage {
  type: 'receptionist-replay'
  of: number
  part: number
}

/** Stop this device's replay, if one is playing. */
export interface ReceptionistReplayStopMessage {
  type: 'receptionist-replay-stop'
}

/**
 * Read what waits unread out on this device, in the voices it was written in,
 * as a replay is: it counts as read at once, and nothing goes to Control.
 */
export interface ReceptionistReadAloudMessage {
  type: 'receptionist-read-aloud'
}

/**
 * Words typed to Control in its transcript view: as speaking to it does, they
 * bring Control here. `spoken`: dictated rather than typed — the Mac's
 * dictation pasted with nothing to paste into — so Control takes it as said.
 * `staysPut`: from the phone's microphone button, which leaves Control where
 * it is — held elsewhere, or by nobody — rather than bringing it here; the
 * transcript's holder badge says where that is.
 */
export interface ReceptionistSayMessage {
  type: 'receptionist-say'
  text: string
  spoken?: true
  staysPut?: true
}

/**
 * A page of Control's full record, for its transcript view: up to `count`
 * entries ending before byte `before`, or the newest when it is left out.
 * Replies `receptionist-transcript-result`.
 */
export interface ReceptionistTranscriptMessage {
  type: 'receptionist-transcript'
  seq: number
  before?: number
  count: number
}

/**
 * One picture an agent showed the user, from an `images` transcript entry:
 * its small copy for the list, or the whole one. Replies `control-image-result`.
 */
export interface ControlImageMessage {
  type: 'control-image'
  seq: number
  id: string
  size: 'thumb' | 'full'
}

export interface VoiceCommandMessage {
  type: 'voice-command'
  text: string
}

/** Voice Operator started or ended a dictation on the Mac: see dictation-presence.ts. */
export interface VoiceDictationMessage {
  type: 'voice-dictation'
  active: boolean
  /** Names the Voice Operator process: a new one starts `seq` again. */
  launch: string
  /** Counts up with each report from one process. */
  seq: number
}

/** Store the camera bounds for a numbered viewport slot ('0'..'9'), shared across all clients. */
export interface SaveViewportMessage {
  type: 'save-viewport'
  slot: string
  bounds: CameraBounds
}

/** Fire-and-forget messages received on the hooks socket (no response sent). */
export type IngestMessage =
  | HookMessage
  | StatusLineMessage
  | EmitMarkdownMessage
  | EmitMarkdownOnParentMessage
  | SpawnClaudeSurfaceMessage
  | ForkClaudeSurfaceMessage
  | SpacetermBroadcastMessage
  | PlaySoundMessage
  | ShowUserImagesMessage
  | VoiceCommandMessage
  | VoiceDictationMessage

/**
 * Version handshake, sent by a client immediately on connect.
 *
 * Optional in the sense that the server serves a client that never sends it —
 * but the Electron client does send it, and a mismatch is reported rather than
 * discovered later as a message that does not parse.
 */
export interface ClientHelloMessage {
  type: 'client-hello'
  seq: number
  /** The version the client was built against. */
  protocolVersion: number
  /** Free-form identifier for the server log, e.g. "spaceterm-electron/0.1.0". */
  client?: string
  /**
   * The device this client runs on, the same across reconnects and restarts:
   * what holds Control (see `ReceptionistHolder`). Every Electron window on
   * the Mac is one device.
   */
  device?: ClientDevice
}

export interface ClientDevice {
  id: string
  /** What the device is called where Control's holder is shown, e.g. "Phone". */
  label: string
}

export interface ClientHelloResult {
  type: 'client-hello-result'
  seq: number
  /** True when `protocolVersion` is within this build's supported range. */
  compatible: boolean
  /** What this build speaks. */
  protocolVersion: number
  /** Oldest version this build still serves. */
  minProtocolVersion: number
  /** Present when `compatible` is false. Safe to show a user. */
  error?: string
}

/** Bidirectional messages received on the main socket (may trigger responses/broadcasts). */
/**
 * A message the base relays without understanding: the whole of a mod's wire
 * protocol, as far as spaceterm is concerned.
 *
 * ## Why one variant instead of a channel per mod
 *
 * A mod's two halves — the part that draws and the part that runs
 * out-of-process — need to talk, and every previous answer to that meant
 * widening `ClientMessage`, `ServerMessage`, the preload `Api` and the socket
 * dispatch once per mod. That is the same 45% "wiring in shared files" tax
 * MODDING.md measures, charged to every mod forever.
 *
 * Instead the base learns exactly one variant per union and routes it by
 * `modId`. `payload` is `unknown` and stays that way — nothing in this repo may
 * inspect it, and there is a test that says so. The mod ships its own
 * discriminated union and its own `assertNever`, so it keeps the safety the
 * base has, internally, without the base being a party to it.
 *
 * This is the same shape the theme facets use (`Theme.modFacets` is
 * `Record<string, unknown>`): the base stores and routes, the mod owns the
 * type. Two subsystems solving extension two different ways would be the smell.
 *
 * Exhaustiveness survives, which is the reason this is safe. Every `switch`
 * over these unions gains one `case 'mod':` that routes and returns; the union
 * stays closed while the payload is open.
 */
export interface ModMessage {
  type: 'mod'
  /**
   * The owning mod. The only field the base reads, and the namespace that
   * keeps two mods' traffic apart.
   */
  modId: string
  /** The mod's own discriminant, in the mod's own vocabulary. */
  event: string
  /** The mod's own shape. Opaque here, by design. */
  payload: unknown
}

// --- Agent meta ---

/**
 * Open or close a host's agent-meta branch. The server decides which, and says
 * so in the ack — the client cannot know whether a host has anything to show
 * without doing the filesystem work itself.
 */
export interface AgentMetaToggleMessage {
  type: 'agent-meta-toggle'
  seq: number
  nodeId: NodeId
}

export interface AgentMetaToggleResult {
  type: 'agent-meta-toggle-result'
  seq: number
  open: boolean
}

/** Re-read a branch's tree now, rather than waiting for a watch event. */
export interface AgentMetaRescanMessage {
  type: 'agent-meta-rescan'
  seq: number
  nodeId: NodeId
}

/** A generated document card reporting the size it measured for itself. */
export interface MetaDocResizeMessage {
  type: 'meta-doc-resize'
  seq: number
  nodeId: NodeId
  width: number
  height: number
}

/**
 * An edit to a generated document, written straight through to the file.
 *
 * Deliberately not `markdown-content`: that one also writes `node.content` for
 * cards that are not file-backed, and a generated card has no content field to
 * write. Keeping them separate means neither has to ask which kind it is.
 */
export interface MetaDocContentMessage {
  type: 'meta-doc-content'
  seq: number
  nodeId: NodeId
  content: string
}

/**
 * Whether a host has an agent-meta branch available, pushed as it changes.
 *
 * A dedicated broadcast rather than a `node-updated` patch: the root node is
 * not in `state.nodes`, and the existing `'root'` special case in the client
 * store exists to carry `archivedChildren` — it is a wart, not an extension
 * point. This is also ephemeral in the same sense `gitStatus` is, so it has no
 * business on `NodeData`.
 */
export interface AgentMetaAvailabilityMessage {
  type: 'agent-meta-availability'
  nodeId: NodeId
  available: boolean
}

/**
 * Ask for every host's availability at once (the PULL).
 *
 * The broadcast above fires when the *socket* connects and then only on change,
 * which a renderer that loaded afterwards — or reloaded over a socket that
 * stayed up — never hears. Exactly the trap `restartFlagStatus` documents. The
 * renderer asks for this once at startup and is authoritative from then on.
 */
export interface AgentMetaAvailabilityQueryMessage {
  type: 'agent-meta-availability-query'
  seq: number
}

export interface AgentMetaAvailabilityResult {
  type: 'agent-meta-availability-result'
  seq: number
  entries: Array<{ nodeId: NodeId; available: boolean }>
}

/** Which Jev passes an agent search ran. See `src/server/agent-search.ts`. */
export type AgentSearchPass = 'titles' | 'transcripts'

/**
 * `auto` runs the titles pass, then the transcripts pass only if needed.
 * `transcripts` runs just the transcripts pass, for when the user wants it
 * after an `auto` search stopped at titles.
 */
export type AgentSearchMode = 'auto' | 'transcripts'

export interface AgentSearchHit {
  nodeId: NodeId
  probability: number
}

/**
 * Ask Jev which agent surface — live, or one of the most recently archived —
 * a free-text query is about. Answered with an `agent-search-result`.
 */
export interface AgentSearchMessage {
  type: 'agent-search'
  seq: number
  query: string
  /** Absent means `auto`. */
  mode?: AgentSearchMode
}

export type AgentSearchResult =
  | {
      type: 'agent-search-result'
      seq: number
      ok: true
      /** The last pass that ran: `transcripts` means both did. */
      pass: AgentSearchPass
      /** Every candidate, most probable first. */
      hits: AgentSearchHit[]
      noneProbability: number
      /** Summed over the passes this request ran; null if a pass could not be priced. */
      costUsd: number | null
    }
  | { type: 'agent-search-result'; seq: number; ok: false; error: string }

export type ClientMessage =
  | ShipItMessage
  | ClientLogMessage
  | AppBehindMessage
  | MobileEventsMessage
  | AgentMemoryQueryMessage
  | AutomationEventsQueryMessage
  | NotificationsQueryMessage
  | TerminalBorrowSizeMessage
  | TerminalReturnSizeMessage
  | TerminalBufferTextMessage
  | DictationStartMessage
  | DictationAudioMessage
  | DictationResumeMessage
  | DictationFinishMessage
  | DictationCancelMessage
  | HandsFreeMacMessage
  | HandsFreeStreamOpenMessage
  | HandsFreeStreamLineMessage
  | HandsFreeStreamCloseMessage
  | AgentSearchMessage
  | AgentMetaAvailabilityQueryMessage
  | AgentMetaToggleMessage
  | AgentMetaRescanMessage
  | MetaDocResizeMessage
  | MetaDocContentMessage
  | ModMessage
  | ClientHelloMessage
  | CreateMessage
  | ListMessage
  | ServerRestartMessage
  | RestartFlagQueryMessage
  | UsageReportQueryMessage
  | SystemStatsWatchMessage
  | PushTokenMessage
  | CanvasPauseMessage
  | LocationReplyMessage
  | DeviceVolumeReplyMessage
  | AttachMessage
  | DetachMessage
  | DestroyMessage
  | WriteMessage
  | NodeSyncRequestMessage
  | NodeMoveMessage
  | NodeBatchMoveMessage
  | NodeRenameMessage
  | NodeSetColorMessage
  | NodeSetStampMessage
  | NodeRegenerateAutoStampMessage
  | NodeArchiveMessage
  | NodeUnarchiveMessage
  | NodeArchiveDeleteMessage
  | NodeBringToFrontMessage
  | NodeReparentMessage
  | NodeSwapParentChildMessage
  | TerminalCreateMessage
  | TerminalResizeMessage
  | MarkdownAddMessage
  | MarkdownResizeMessage
  | MarkdownContentMessage
  | MarkdownSetMaxWidthMessage
  | TerminalReincarnateMessage
  | SetTerminalModeMessage
  | NodeInteractionMessage
  | SetClaudeStatusUnreadMessage
  | SetClaudeStatusAsleepMessage
  | SetClaudeStatusBackgroundMessage
  | DirectoryAddMessage
  | DirectoryCwdMessage
  | DirectoryGitFetchMessage
  | DirectoryGitRunMessage
  | DirectoryOpenGitHubDesktopMessage
  | ValidateDirectoryMessage
  | FileAddMessage
  | FilePathMessage
  | ValidateFileMessage
  | TitleAddMessage
  | TitleTextMessage
  | AutomationAddMessage
  | AutomationUpdateMessage
  | AutomationClearQueueMessage
  | CacheTimerMuteMessage
  | ForkSessionMessage
  | TerminalRestartMessage
  | CrabReorderMessage
  | SetAlertsReadTimestampMessage
  | UndoBufferPushMessage
  | UndoBufferSetCursorMessage
  | CameraBoundsMessage
  | FocusIdRequestMessage
  | FocusClaudeSessionMessage
  | SpeechLinkOpenMessage
  | SpeechLinkLineMessage
  | SpeechLinkCloseMessage
  | MobileAppInstallMessage
  | ActionButtonShortcutMessage
  | SpeakToggleMessage
  | SpeakStopMessage
  | SaveViewportMessage
  | SetRootCwdMessage
  | SetAutoStampsEnabledMessage
  | ReceptionistSayMessage
  | ReceptionistTranscriptMessage
  | ControlImageMessage
  | ReceptionistStopMessage
  | BrowserWatchMessage
  | BrowserUnwatchMessage
  | BrowserAckMessage
  | BrowserInputMessage
  | BrowserHistoryMessage
  | ReceptionistHoldMessage
  | ReceptionistHoldBacklogMessage
  | ReceptionistReadMessage
  | ReceptionistMarkMessage
  | ReceptionistReadAllMessage
  | ReceptionistReplayMessage
  | ReceptionistReplayStopMessage
  | ReceptionistReadAloudMessage

// --- Server → Client messages ---

export interface CreatedMessage {
  type: 'created'
  seq: number
  sessionId: PtySessionId
  cols: number
  rows: number
}

/** Acknowledges that the server has begun its graceful restart sequence. */
export interface ServerRestartedMessage {
  type: 'server-restarted'
  seq: number
}

/** Reply to {@link RestartFlagQueryMessage}: the current restart-required state. */
export interface RestartFlagResultMessage {
  type: 'restart-flag-result'
  seq: number
  required: boolean
  /** Human-readable why, or '' when not required. */
  reason: string
}

/**
 * Unsolicited broadcast: the restart-required flag changed. The PUSH half of the
 * signal, so a badge appears the moment an agent raises the flag mid-session
 * without waiting for a reload. See `src/server/restart-flag.ts`.
 */
export interface RestartRequiredMessage {
  type: 'restart-required'
  required: boolean
  /** Human-readable why, or '' when not required. */
  reason: string
}

/** Reply to {@link UsageReportQueryMessage}; null until the tracker has been read. */
export interface UsageReportResultMessage {
  type: 'usage-report-result'
  seq: number
  snapshot: UsageSnapshot | null
}

/** A line from Voice Operator for this phone's speaker connection, or word that it closed. */
export interface SpeechLinkMessage {
  type: 'speech-link'
  kind: 'line' | 'closed'
  line?: string
}

/**
 * Reply to {@link MobileAppInstallMessage}. A success rarely arrives: the new
 * app replaces the one that asked. One that does means the install went to
 * another phone; `message` then says which.
 */
export interface MobileAppInstallResultMessage {
  type: 'mobile-app-install-result'
  seq: number
  ok: boolean
  message?: string
  /**
   * The phone is away from the Mac's network, so the app was built as a
   * download instead: an `itms-services:` link for the phone to open, which
   * has iOS ask, then install it.
   */
  installUrl?: string
}

/** Reply to {@link ActionButtonShortcutMessage}. */
export interface ActionButtonShortcutResultMessage {
  type: 'action-button-shortcut-result'
  seq: number
  ok: boolean
  /** Where the web gateway serves the signed shortcut. */
  urlPath?: string
  message?: string
}

/**
 * Unsolicited, to the phones: open this `itms-services:` link, which has iOS
 * ask, then install the app as a download. Control's install_phone_app found
 * the phone away from the Mac's network; the toolbar's install is answered in
 * `mobile-app-install-result` instead. See `src/server/mobile-install.ts`.
 */
export interface MobileAppInstallLinkMessage {
  type: 'mobile-app-install-link'
  installUrl: string
}

/**
 * Unsolicited, to a phone installing the app as a download: Install was
 * pressed, and iOS installs it only once this app has ended — so end it. Sent
 * after the phone has been told so aloud (`src/server/install-announcer.ts`).
 */
export interface MobileAppQuitMessage {
  type: 'mobile-app-quit'
}

/**
 * Unsolicited broadcast: the server now serves a new build of the mobile web
 * app. A phone checks whether that leaves its page behind
 * (src/mobile/update-check.ts) rather than waiting for its next look.
 */
export interface MobileBuildChangedMessage {
  type: 'mobile-build-changed'
}

/**
 * Unsolicited broadcast: an agent has just stopped on a prompt only the user
 * can answer, or sent the user a notification on purpose (`notify_user`). A
 * phone raises a notification (src/mobile/block-alerts.ts); the Mac ignores
 * it. Sent once and never replayed on connect, so it is an event, not state:
 * `claudeState` on the node is what stays true.
 */
export interface BlockAlertMessage {
  type: 'block-alert'
  nodeId: NodeId
  /** For the toolbar's history; the phone does not read it. */
  kind: NotificationKind
  /**
   * Which agent: its surface's title. On the phone, led by the Mac's name in
   * brackets (`[Work] …`, `src/server/mac-name.ts`), since one phone hears from
   * several Macs, each on its own tailnet.
   */
  title: string
  /** What it waits on, in full enough to decide whether to go and answer, or what it chose to say. */
  body: string
  /**
   * Shown even when the user is looking at that agent's terminal. A prompt is
   * already on screen there; a notification the agent sent on purpose is the
   * point in itself.
   */
  always?: boolean
}

/** Unsolicited broadcast: that block is over, so its notification should go. */
export interface BlockAlertClearedMessage {
  type: 'block-alert-cleared'
  nodeId: NodeId
}

/**
 * Unsolicited broadcast: reload the page, as the toolbar's reload does.
 * Control's refresh_clients, which lets go of Control first.
 */
export interface ReloadPageMessage {
  type: 'reload-page'
}

/**
 * Unsolicited broadcast: the server has taken a restart, whoever asked for it,
 * and is on its way down, so every client's restart button shows it under way.
 */
export interface ServerRestartingMessage {
  type: 'server-restarting'
}

/**
 * An agent asked for the user's position (`script-get-location`): read this
 * device's and answer with `location-reply`. Sent to every client on v29 or
 * later at once; the server keeps the answer from the device the user is
 * most likely holding. See src/server/location-broker.ts.
 */
export interface LocationRequestMessage {
  type: 'location-request'
  requestId: string
}

/**
 * Control's device_volume tool, for the phone holding Control: read this
 * device's system volume, or set it to `set` percent first, and answer with
 * `device-volume-reply`. Sent only to the holder, on v39 or later; the Mac's
 * volume the server reads itself. See src/server/device-volume.ts.
 */
export interface DeviceVolumeRequestMessage {
  type: 'device-volume-request'
  requestId: string
  set?: number
}

/** To watching clients only: the system monitor, or null when mini-stats is not running (PUSH). */
export interface SystemStatsMessage {
  type: 'system-stats'
  snapshot: SystemStatsSnapshot | null
}

/** Unsolicited broadcast: a new AI usage reading (PUSH). */
export interface UsageReportMessage {
  type: 'usage-report'
  snapshot: UsageSnapshot
}

export interface ListedMessage {
  type: 'listed'
  seq: number
  sessions: SessionInfo[]
}

export interface ClaudeSessionEntry {
  claudeSessionId: ClaudeSessionId
  reason: 'startup' | 'fork' | 'clear' | 'compact' | 'resume'
  timestamp: string
}

export interface AttachedMessage {
  type: 'attached'
  seq: number
  sessionId: PtySessionId
  scrollback: string
}

export interface DetachedMessage {
  type: 'detached'
  seq: number
  sessionId: PtySessionId
}

export interface DestroyedMessage {
  type: 'destroyed'
  seq: number
}

export interface DataMessage {
  type: 'data'
  sessionId: PtySessionId
  data: string
}

export interface ExitMessage {
  type: 'exit'
  sessionId: PtySessionId
  exitCode: number
}

// --- Server → Client node state messages ---

import type { ServerState, NodeData, NodeStamp, ReceptionistHolder } from './state'
import type { AutomationEventRecord, AutomationPatch } from './automation'
import type { NotificationKind, NotificationRecord } from './notifications'
import type { NodeId, PtySessionId, ClaudeSessionId } from './ids'
import type { UsageSnapshot } from './usage-report'
import type { SystemStatsSnapshot } from './system-stats'
import type { LocationFix } from './location'
import type { VolumeReading } from './device-volume'
import type { BrowserHistoryAction, BrowserInput, BrowserProfile, BrowserStatus, BrowserViewport } from './browser'

export interface SyncStateMessage {
  type: 'sync-state'
  seq: number
  state: ServerState
}

export interface NodeUpdatedMessage {
  type: 'node-updated'
  nodeId: NodeId
  fields: Partial<NodeData>
}

export interface NodeAddedMessage {
  type: 'node-added'
  node: NodeData
}

export interface NodeRemovedMessage {
  type: 'node-removed'
  nodeId: NodeId
}

export interface MutationAckMessage {
  type: 'mutation-ack'
  seq: number
}

export interface NodeAddAckMessage {
  type: 'node-add-ack'
  seq: number
  nodeId: NodeId
}

// --- Snapshot types ---

/** A single run of characters with the same attributes */
export interface AttrSpan {
  text: string
  fg: string  // hex color
  bg: string  // hex color
  bold?: boolean
  italic?: boolean
  underline?: boolean
}

/** One row of the terminal snapshot */
export type SnapshotRow = AttrSpan[]

/**
 * One frame of a browser card's page: a JPEG, base64, showing a viewport of
 * `width × height` page pixels. The next is not sent until this one is
 * acknowledged (`browser-ack`).
 */
export interface BrowserFrameMessage {
  type: 'browser-frame'
  nodeId: NodeId
  data: string
  width: number
  height: number
}

/** What a browser card's page is doing, for every client watching it. */
export interface BrowserStatusMessage {
  type: 'browser-status'
  nodeId: NodeId
  status: BrowserStatus
}

export interface SnapshotMessage {
  type: 'snapshot'
  sessionId: PtySessionId
  cols: number
  rows: number
  cursorX: number
  cursorY: number
  lines: SnapshotRow[]
}

export interface FileContentMessage {
  type: 'file-content'
  nodeId: NodeId   // markdown node ID
  content: string  // full file contents
}

export interface ServerErrorMessage {
  type: 'server-error'
  message: string
  /** When set, correlates with a pending client request so it can reject. */
  seq?: number
}

export interface PlaySoundServerMessage {
  type: 'play-sound'
  sound: SoundName
}

/** What a speak request did, as far as the listener is concerned. */
export type SpeakOutcome = 'started' | 'stopped' | 'unavailable' | 'muted' | 'empty'

/**
 * The answer to one `speak-toggle`, sent to the client that pressed the key
 * rather than broadcast — the toast it may raise belongs to one person.
 */
export interface SpeakToggleResultMessage {
  type: 'speak-toggle-result'
  seq: number
  outcome: SpeakOutcome
}

/**
 * Whether the direct speech path is saying anything, broadcast so every client
 * can play its start and stop cues.
 */
export interface SpeechActiveMessage {
  type: 'speech-active'
  active: boolean
}

/**
 * What Control is doing.
 *
 * `thinking`, `synthesizing`, `speaking` and `ready` are one *phase*: the
 * server emits them from a single transition point, so exactly one is true at
 * a time and no consumer has to reconcile overlapping signals.
 *
 * This mattered: the waiting cue used to be driven by "is thinking" while the
 * server left the voice in `thinking` for the whole duration of its spoken
 * answer, so the cue played *over* the speech — and never stopped at all if
 * the speech job never reached a terminal state.
 *
 * `synthesizing` exists for the same reason, one handoff earlier. It is the
 * stretch after Voice Operator has accepted the speech job and before any
 * sound comes out of it — a wait that *is* still a wait, but not spaceterm's
 * any more. Voice Operator runs its own echo and its own menu-bar colour
 * across exactly this window, so staying `thinking` here put two different
 * waiting cues on top of each other. The rule the phase encodes: spaceterm is
 * audible only while the model is the thing being waited on.
 */
export type ReceptionistPhase = 'thinking' | 'synthesizing' | 'speaking' | 'ready'

/**
 * Sent to exactly one client, instructing it to raise its window and show what
 * a focus request named.
 *
 * `nodeId: null` is the answer to a request whose id matched nothing — not on
 * the canvas and not in the archive either, so a stale or rotated surface id, a
 * deleted surface, or a typo. The client still raises, but zooms out to the
 * whole canvas instead of flying to a node, so the user sees that they landed
 * in spaceterm without their surface rather than being left staring at whatever
 * they happened to be zoomed into. Silence would be indistinguishable from a
 * successful focus on the surface already under the camera.
 *
 * An id the server found in the archive arrives here as an ordinary node id:
 * the server restores that surface first, so by the time this message is sent
 * the node exists and is focused like any other.
 */
export interface FocusSurfaceMessage {
  type: 'focus-surface'
  nodeId: NodeId | null
}

/**
 * The root node's working directory. Sent on connect and broadcast on every
 * change; `cwd` is absent when the root supplies none.
 */
export interface RootCwdMessage {
  type: 'root-cwd'
  cwd?: string
}

/**
 * The receptionist's lifecycle. Sent on connect and broadcast on every change.
 * `message` explains an error.
 */
export interface ReceptionistStatusMessage {
  type: 'receptionist-status'
  phase: ReceptionistPhase
  message?: string
  /** Who is being heard while `phase` is `speaking`: "Control", or the agent it is quoting. */
  speaker?: string
}

/**
 * How many of Control's replies have words waiting for the user — written to
 * a muted device, or cut off while they were not there — and where the oldest
 * of them is in the record. Sent on connect and broadcast on every change.
 */
/**
 * Whether Voice Operator is running on the Mac: without it nothing can be
 * dictated, so the dictate buttons say so before anyone talks. Sent on
 * connect and broadcast on every change.
 */
export interface VoiceOperatorStatusMessage {
  type: 'voice-operator-status'
  running: boolean
}

export interface ReceptionistUnreadMessage {
  type: 'receptionist-unread'
  count: number
  first?: number
}

/** One item on Control's backlog, as the user reads it: agents by name rather than as tokens. */
export interface ReceptionistBacklogEntry {
  text: string
  /** Epoch ms. */
  addedAt: number
}

/**
 * What is on Control's backlog (see `backlog.ts`), for the badge at the foot
 * of its transcript and the list it opens, and whether it is held (Hold
 * backlog). Sent on connect and broadcast on every change.
 */
export interface ReceptionistBacklogMessage {
  type: 'receptionist-backlog'
  count: number
  /** Absent from a server too old to hold its backlog. */
  held?: boolean
  /** Oldest first. Absent from a server too old to list its backlog. */
  items?: ReceptionistBacklogEntry[]
}

/**
 * How far Control's voice has got through the reply at `of` in the record:
 * `parts[i]` characters of its part `i`, as stored. Null once nothing is being
 * spoken. Broadcast as it changes; not replayed.
 */
export interface ReceptionistSpeakingMessage {
  type: 'receptionist-speaking'
  speaking: { of: number; parts: number[] } | null
}

/** This client's replay: the part playing, or null once it has stopped. Sent only to the client that asked. */
export interface ReceptionistReplayingMessage {
  type: 'receptionist-replaying'
  playing: { of: number; part: number } | null
  /** Why it would not play, when it would not. */
  refused?: string
}

/**
 * Which device holds Control, if any, and which devices have muted it. Sent
 * on connect and broadcast on every change to either.
 */
export interface ReceptionistHolderMessage {
  type: 'receptionist-holder'
  holder: ReceptionistHolder | null
  /** Device ids: see `ServerState.receptionistMuted`. Absent from servers before v16, which tell a device its mute only while it holds Control. */
  muted?: string[]
}

/**
 * One entry of Control's full record (`~/.spaceterm/receptionist/conversation.jsonl`),
 * which compaction never touches: what the user said, what Control said —
 * each part in the voice it was spoken in — or something Control did.
 */
export type ControlTranscriptEntry = {
  /** Where it starts in the record, in bytes: its id, and the cursor for the page before it. */
  offset: number
  /** When it was recorded, ISO. */
  timestamp: string
} & (
  /** `context` is what came with the user's words: events, news on their return. */
  | { kind: 'user'; text: string; context?: string }
  /**
   * `from` is "Control", or the agent Control quoted in its voice; `nodeId`
   * is that agent's node, live or archived, when the server knows it. `delivery`
   * is `text` when it was written to a muted device rather than spoken: unread
   * until it is read (see `consumed`).
   */
  | { kind: 'reply'; parts: Array<{ from: string; text: string; nodeId?: NodeId }>; delivery?: 'text' }
  /**
   * Something Control did: sent to an agent, started, archived, renamed one.
   * `notDone` when it never ran, because the user spoke before Control's reply was said.
   */
  | { kind: 'log'; text: string; notDone?: true }
  /**
   * Not shown itself: the reply at offset `of` was cut off, or the user marked
   * where they stopped taking it in, and `parts[i]` is how many characters of
   * its part `i` were taken in. The rest is struck out. `unread` when the rest
   * is still waiting for them instead — they muted Control partway through,
   * or were not there to hear it — until their next message settles it.
   */
  | { kind: 'heard'; of: number; parts: number[]; unread?: true }
  /**
   * Not shown itself: part `part` of the reply at `of` has since been taken
   * in — characters `from` to `to` of it — by reading it, hearing it replayed,
   * or hearing Control sum it up.
   */
  | { kind: 'consumed'; of: number; part: number; from: number; to: number; how: 'read' | 'replayed' | 'summary' | 'aloud' }
  /** What Control did, and what came to it: see `ControlTrace`. Shown only when the view is asked to show Control's activity. */
  | ({ kind: 'trace' } & ControlTrace)
  /**
   * Pictures an agent showed the user (`show_user_images`). `from` and
   * `nodeId` as for a reply part. Each image's `id` is what `control-image`
   * fetches it by. Never part of what Control is shown of its record.
   */
  | { kind: 'images'; from: string; nodeId?: NodeId; images: ControlImage[]; summary?: string }
)

/** One picture in an `images` transcript entry. */
export interface ControlImage {
  id: string
  caption?: string
}

/**
 * What Control's activity entries are about, which the transcript view
 * colours by: news arriving (`events`), or a turn on it dropped and its news
 * kept for the next (`requeued`); the backlog gaining an item, losing one, or
 * holding back while the user is mid-topic; a watch on an agent set up,
 * firing, or ending; a reply that was never spoken; Control cutting its own
 * reply short for news; a turn that failed (`failed`), which the view shows
 * even with the activity hidden, since Control said so out loud; Control's
 * session compacted to a summary (`compacted`), also always shown; an agent
 * Control told of marked read once the user answered, or left unread
 * (`mark-read`); the server shutting down or starting up (`server`).
 */
export type ControlTraceKind =
  | 'events' | 'requeued'
  | 'backlog-add' | 'backlog-take' | 'backlog-back' | 'backlog-done' | 'backlog-dropped' | 'backlog-wait'
  | 'watch' | 'fired' | 'unwatch'
  | 'unspoken' | 'cut-in' | 'stopped' | 'resumed'
  | 'failed' | 'compacted'
  | 'mark-read'
  | 'server'

/** One activity entry: a line, and the detail behind it when there is more to say. */
export interface ControlTrace {
  what: ControlTraceKind
  text: string
  detail?: string
}

/** A page of the record, oldest first; `more` when the record goes back further. */
/** A picture asked for with `control-image`: base64 `data` of type `mime`, or `error`. */
export interface ControlImageResultMessage {
  type: 'control-image-result'
  seq: number
  id: string
  mime?: string
  data?: string
  error?: string
}

export interface ReceptionistTranscriptResultMessage {
  type: 'receptionist-transcript-result'
  seq: number
  entries: ControlTranscriptEntry[]
  more: boolean
}

/** Entries just added to Control's record. Broadcast; not replayed — a page request catches up. */
export interface ReceptionistTranscriptAppendedMessage {
  type: 'receptionist-transcript-appended'
  entries: ControlTranscriptEntry[]
}

/**
 * Move the camera to a surface because the conversation is about it — the
 * receptionist naming or quoting an agent. Unlike `focus-surface` it never
 * raises a window or takes focus: it follows talk, it does not answer a request.
 */
export interface CameraFollowMessage {
  type: 'camera-follow'
  nodeId: NodeId
}

/**
 * Something the receptionist did that costs money, worth a toast on every
 * client — a fork of an agent, or a follow-up to one — with what it cost.
 * Not replayed to late clients: it is news, not state.
 */
export interface ReceptionistNoticeMessage {
  type: 'receptionist-notice'
  text: string
}

/**
 * Every agent surface's receptionist name, whole, keyed by node id. Sent on
 * connect and broadcast whenever a name is assigned or released.
 */
export interface AgentNamesMessage {
  type: 'agent-names'
  names: Record<string, string>
}

/** Whether auto-stamp generation is on. Sent on connect and broadcast on every change. */
export interface AutoStampsEnabledMessage {
  type: 'auto-stamps-enabled'
  enabled: boolean
}

/** Full set of saved viewport slots (slot -> bounds). Sent on connect and broadcast on every save. */
export interface SavedViewportsMessage {
  type: 'saved-viewports'
  viewports: Record<string, CameraBounds>
}

// --- Script socket messages (scripts.sock) ---

export interface ScriptGetAncestorsMessage {
  type: 'script-get-ancestors'
  seq: number
  nodeId: NodeId
}

export interface ScriptGetNodeMessage {
  type: 'script-get-node'
  seq: number
  nodeId: NodeId
}

export interface ScriptShipItMessage {
  type: 'script-ship-it'
  seq: number
  nodeId: NodeId
  data: string
  submit?: boolean  // default true — send \r after 200ms delay
}

export interface ScriptSubscribeMessage {
  type: 'script-subscribe'
  seq: number
  events?: ScriptEvent[]  // event types to receive; omit for all
  nodeIds?: NodeId[]      // node IDs to filter on; omit for all
  /**
   * Mod envelopes to receive, by `modId`. Omit for none.
   *
   * Opt-in rather than opt-out, and not covered by the `events` wildcard: a
   * script asking for "all events" wants spaceterm's events, not every other
   * mod's private traffic. A mod that genuinely wants to observe another names
   * it, which is also what makes that dependency visible.
   */
  modIds?: string[]
}

/**
 * Version handshake. A script sends this first; the reply says what this build
 * speaks and what it offers, so a script can fail loudly on a mismatch instead
 * of misreading a message it half-understands.
 *
 * Optional — every existing tool works without it — but a mod should send it.
 */
/**
 * A mod process emitting one envelope to the rest of spaceterm.
 *
 * Fire-and-forget: the reply only acknowledges receipt, because the base has
 * no idea what a meaningful answer would be. A mod that wants a response
 * defines one in its own vocabulary and correlates it itself.
 */
export interface ScriptModEmitMessage {
  type: 'script-mod-emit'
  seq: number
  modId: string
  event: string
  payload: unknown
}

export interface ScriptHelloMessage {
  type: 'script-hello'
  seq: number
  /** The version the script was written against. */
  protocolVersion: number
  /** Free-form identifier for logs, e.g. "spaceterm-mcp/1.2.0". */
  client?: string
  /**
   * The mod this connection belongs to, matching a manifest's `id`.
   *
   * Optional, and omitting it means unscoped access — which is what the nine
   * existing MCP tools do. Sending it is how a mod opts into being held to its
   * manifest, so capability scoping can land without breaking anything.
   */
  modId?: string
}

export interface ScriptHelloResult {
  type: 'script-hello-result'
  seq: number
  /** True when `protocolVersion` is within this build's supported range. */
  compatible: boolean
  /** What this build speaks. */
  protocolVersion: number
  /** Oldest version this build still serves. */
  minProtocolVersion: number
  /** The complete set of subscribable events. */
  events: ScriptEvent[]
  /** Present when `compatible` is false. */
  error?: string
}

export interface ScriptForkClaudeMessage {
  type: 'script-fork-claude'
  seq: number
  nodeId: NodeId    // source terminal node to fork from
  parentId: NodeId  // parent node for placement (new terminal goes below this)
}

export interface ScriptUnreadMessage {
  type: 'script-unread'
  nodeId: NodeId
}

/**
 * Fire a custom event at every automation card whose trigger is `eventId`.
 * `payload` is any JSON, handed to each started agent as part of its prompt.
 */
export interface ScriptFireEventMessage {
  type: 'script-fire-event'
  seq: number
  /** Must start with `custom_`. See `isCustomEventId`. */
  eventId: string
  payload?: unknown
}

/**
 * Resolve everything the fork-handoff command needs, in one round-trip: the
 * caller surface's current transcript path, whether it is a fork (its transcript
 * carries `forkedFrom` markers), and the nearest ancestor terminal surface to
 * hand the summary off to (skipping intermediate nodes such as title cards).
 *
 * `surfaceId` is the caller's SPACETERM_SURFACE_ID — a *pty session id*, which is
 * resolved to a node id server-side via `getNodeIdForSession`. It is NOT a node
 * id: the two coincide only at a terminal's first launch and diverge after a
 * restart/resume (which rebinds the node to a fresh pty session id).
 */
export interface ScriptResolveHandoffMessage {
  type: 'script-resolve-handoff'
  seq: number
  surfaceId: PtySessionId
}

/**
 * The user's position, read on the client device they are most likely holding
 * (`get_user_location`). Answered within `LOCATION_DEADLINE_MS` of the server,
 * with a fix or with each device's reason for having none.
 */
export interface ScriptGetLocationMessage {
  type: 'script-get-location'
  seq: number
  /** The asking agent's SPACETERM_SURFACE_ID, for the server's log of who asked. */
  surfaceId?: PtySessionId
}

/**
 * A notification on the user's phone, from an agent (`notify_user`): through
 * Apple where it can be, else over the socket to a connected phone.
 */
export interface ScriptNotifyMessage {
  type: 'script-notify'
  seq: number
  /** The sending agent's SPACETERM_SURFACE_ID: the notification's title, and where tapping it goes. */
  surfaceId?: PtySessionId
  body: string
}

/**
 * Where a script puts a new card: both coordinates, or neither for the usual
 * spot below the parent (`computePlacement`).
 */
export interface ScriptCardPosition {
  x?: number
  y?: number
}

/** A new markdown card under `parentId`, holding `content`. */
export interface ScriptAddMarkdownMessage extends ScriptCardPosition {
  type: 'script-add-markdown'
  seq: number
  parentId: NodeId
  content: string
}

/** Replace a markdown card's content. A card mirroring a file writes the file. */
export interface ScriptSetMarkdownMessage {
  type: 'script-set-markdown'
  seq: number
  nodeId: NodeId
  content: string
}

/**
 * A new automation card under `parentId`, with any of the patch fields set.
 * Unlike the card, a script's trigger must parse (`parseTrigger`).
 */
export type ScriptAddAutomationMessage = AutomationPatch & ScriptCardPosition & {
  type: 'script-add-automation'
  seq: number
  parentId: NodeId
}

/** Change any of an automation card's patch fields, validated as for `script-add-automation`. */
export type ScriptUpdateAutomationMessage = AutomationPatch & {
  type: 'script-update-automation'
  seq: number
  nodeId: NodeId
}

/**
 * Archive a node and everything beneath it, as the card's archive button does:
 * the subtree leaves the canvas as one archive entry, which restores whole, and
 * every terminal in it is shut down. The root cannot be archived.
 */
export interface ScriptArchiveMessage {
  type: 'script-archive'
  seq: number
  nodeId: NodeId
}

/**
 * Put a node, with its subtree, under `newParentId`. A new parent that is the
 * node or beneath it is refused, since that would make a cycle.
 */
export interface ScriptReparentMessage {
  type: 'script-reparent'
  seq: number
  nodeId: NodeId
  newParentId: NodeId
}

/** Set one card's position. Its children stay where they are. */
export interface ScriptMoveMessage {
  type: 'script-move'
  seq: number
  nodeId: NodeId
  x: number
  y: number
}

/** Set the mark drawn beside a card, as the card's stamp picker does. */
export interface ScriptSetStampMessage {
  type: 'script-set-stamp'
  seq: number
  nodeId: NodeId
  stamp: NodeStamp
}

/**
 * Open a web page in a browser card under `parentId`. See shared/browser.ts
 * for the two profiles.
 */
export interface ScriptAddBrowserMessage {
  type: 'script-add-browser'
  seq: number
  parentId: NodeId
  url: string
  profile: BrowserProfile
  x?: number
  y?: number
}

/** Send a browser card's page to `url`. */
export interface ScriptNavigateBrowserMessage {
  type: 'script-navigate-browser'
  seq: number
  nodeId: NodeId
  url: string
}

/**
 * A surface's agent name and the voice it is spoken in, as the receptionist
 * keeps them (receptionist/name-registry.ts): sticky per surface, no two
 * sounding alike, and the voice always of the name's gender.
 */
export interface ScriptAgentVoice {
  name: string
  /** The Kokoro voice id, as Voice Operator's `/v1/speech` takes it. */
  voice: string
  gender: 'feminine' | 'masculine'
}

/**
 * A surface's current agent name and voice. Never gives it one: a surface the
 * receptionist has not named yet answers with none. `surface` is a node id or
 * the caller's own SPACETERM_SURFACE_ID (a pty session id).
 */
export interface ScriptGetAgentNameMessage {
  type: 'script-get-agent-name'
  seq: number
  surface: NodeId | PtySessionId
}

/**
 * Give a terminal surface's agent `name`, as a name of `gender`: its voice is
 * kept if already that gender, otherwise replaced by one that is. Refused, with
 * nothing changed, for a name that is not one word, is the receptionist's own,
 * or is held by (or sounds like) another live surface's.
 */
export interface ScriptSetAgentNameMessage {
  type: 'script-set-agent-name'
  seq: number
  surface: NodeId | PtySessionId
  name: string
  gender: 'feminine' | 'masculine'
}

export type ScriptMessage =
  | ScriptModEmitMessage
  | ScriptHelloMessage
  | ScriptGetAncestorsMessage
  | ScriptGetNodeMessage
  | ScriptShipItMessage
  | ScriptSubscribeMessage
  | ScriptForkClaudeMessage
  | ScriptUnreadMessage
  | ScriptResolveHandoffMessage
  | ScriptFireEventMessage
  | ScriptGetLocationMessage
  | ScriptNotifyMessage
  | ScriptAddMarkdownMessage
  | ScriptSetMarkdownMessage
  | ScriptAddAutomationMessage
  | ScriptUpdateAutomationMessage
  | ScriptArchiveMessage
  | ScriptReparentMessage
  | ScriptMoveMessage
  | ScriptSetStampMessage
  | ScriptAddBrowserMessage
  | ScriptNavigateBrowserMessage
  | ScriptGetAgentNameMessage
  | ScriptSetAgentNameMessage

// --- Script socket responses ---

export interface ScriptModEmitResult {
  type: 'script-mod-emit-result'
  seq: number
  /** How many listeners it reached. Zero is normal and not an error. */
  delivered: number
}

export interface ScriptGetAncestorsResult {
  type: 'script-get-ancestors-result'
  seq: number
  ancestors: string[]  // [self, parent, grandparent, ...]
  error?: string
}

export interface ScriptGetNodeResult {
  type: 'script-get-node-result'
  seq: number
  node?: Omit<NodeData, 'archivedChildren'> & { archivedChildren: [] }
  /** The name the receptionist gave this surface's agent ("Kevin"), if it has one. */
  agentName?: string
  error?: string
}

export interface ScriptShipItResult {
  type: 'script-ship-it-result'
  seq: number
  ok: boolean
  error?: string
}

export interface ScriptSubscribeResult {
  type: 'script-subscribe-result'
  seq: number
  ok: boolean
}

export interface ScriptForkClaudeResult {
  type: 'script-fork-claude-result'
  seq: number
  nodeId: NodeId   // new node ID (empty string on error)
  error?: string
}

/** The parent surface a handoff can be shipped to. */
export interface HandoffTargetSurface {
  nodeId: NodeId
  title: string | null
  alive: boolean
}

export interface ScriptResolveHandoffResult {
  type: 'script-resolve-handoff-result'
  seq: number
  transcriptPath?: string                        // absent if no transcript found on disk
  isFork?: boolean                               // true when the transcript carries `forkedFrom` markers
  targetSurface?: HandoffTargetSurface | null    // null when there is no ancestor terminal to hand off to
  error?: string
}

export interface ScriptFireEventResult {
  type: 'script-fire-event-result'
  seq: number
  /** How many automation cards were listening. Zero usually means a typo in the id. */
  matched: number
  error?: string
}

export interface ScriptGetLocationResult {
  type: 'script-get-location-result'
  seq: number
  /** Absent on error. `device` is the label of the client that read it ("iPhone", "Mac"). */
  location?: LocationFix & { device: string }
  error?: string
}

export interface ScriptNotifyResult {
  type: 'script-notify-result'
  seq: number
  /** How it went, in words for the agent to pass on: by which route, or why it reached no phone. */
  outcome: string
  /** False when no phone was reached at all. */
  reached: boolean
}

/** A card a script created: its id, or why none was made. */
export interface ScriptAddCardResult {
  type: 'script-add-markdown-result' | 'script-add-automation-result' | 'script-add-browser-result'
  seq: number
  /** Absent on error. */
  nodeId?: NodeId
  error?: string
}

/** A card a script edited or moved. `error` names why nothing changed. */
export interface ScriptEditCardResult {
  type: 'script-set-markdown-result' | 'script-update-automation-result' | 'script-reparent-result' | 'script-move-result' | 'script-set-stamp-result' | 'script-navigate-browser-result'
  seq: number
  ok: boolean
  error?: string
}

/** A node a script archived, or why it was not. */
export interface ScriptArchiveResult {
  type: 'script-archive-result'
  seq: number
  ok: boolean
  /** How many nodes left the canvas: the node and its subtree. Absent on error. */
  archived?: number
  error?: string
}

/** A surface's agent name and voice: absent when it has none (get) or on error. */
export interface ScriptAgentNameResult {
  type: 'script-get-agent-name-result' | 'script-set-agent-name-result'
  seq: number
  agent?: ScriptAgentVoice
  error?: string
}

export type ScriptResponse =
  | ScriptModEmitResult
  | ScriptAddCardResult
  | ScriptEditCardResult
  | ScriptArchiveResult
  | ScriptHelloResult
  | ScriptGetAncestorsResult
  | ScriptGetNodeResult
  | ScriptShipItResult
  | ScriptSubscribeResult
  | ScriptForkClaudeResult
  | ScriptResolveHandoffResult
  | ScriptFireEventResult
  | ScriptGetLocationResult
  | ScriptNotifyResult
  | ScriptAgentNameResult

export interface DictationStartedMessage {
  type: 'dictation-started'
  seq: number
  id: string
}

export interface DictationResumedMessage {
  type: 'dictation-resumed'
  seq: number
  /** Samples of the dictation's audio the server has. */
  received: number
}

export interface DictationResultMessage {
  type: 'dictation-result'
  seq: number
  /** Exactly what Wispr returned, trailing space and all. */
  text: string
}

/**
 * What Voice Operator said about hands-free on the Mac's microphone (its
 * DESIGN.md, "Hands-free"): `state`, `gauge`, `cue`, `cut-in`, `transcript`,
 * `session`, `session-ended`, as it sent them. Broadcast to the desktop
 * clients, whose hands-free buttons follow it. The server has already acted
 * on it: the words went to Control, and a cut-in stopped Control.
 */
export interface HandsFreeEventMessage {
  type: 'hands-free-event'
  source: 'mac'
  event: Record<string, unknown>
  /** This client plays its sounds — cues and the deciding beep. Exactly one desktop client is sent `true`. */
  audio: boolean
}

/**
 * What the user said after "dictate", hands-free on this device, for it to
 * keep rather than Control: the Mac's clipboard, or the phone's last
 * dictation, which its Action button copies. Sent to one client of the device.
 */
export interface DictationKeptMessage {
  type: 'dictation-kept'
  text: string
}

/** A line from Voice Operator for this phone's stream, or word that the stream closed. */
export interface HandsFreeStreamMessage {
  type: 'hands-free-stream'
  kind: 'line' | 'closed'
  line?: string
}

export interface AgentMemoryResultMessage {
  type: 'agent-memory-result'
  seq: number
  /** Bytes, or null when no daemon is running. */
  bytes: number | null
}

export interface AutomationEventsResultMessage {
  type: 'automation-events-result'
  seq: number
  /** Oldest first. */
  events: AutomationEventRecord[]
}

export interface NotificationsResultMessage {
  type: 'notifications-result'
  seq: number
  /** Oldest first. */
  notifications: NotificationRecord[]
}

/** A notification was sent towards the phone, reached or not. Broadcast as each is sent. */
export interface NotificationSentMessage {
  type: 'notification-sent'
  notification: NotificationRecord
}

/** A script sent an event, whatever became of it. Broadcast as each one arrives. */
export interface AutomationEventMessage {
  type: 'automation-event'
  event: AutomationEventRecord
}

export type ServerMessage =
  | BrowserFrameMessage
  | BrowserStatusMessage
  | AgentMemoryResultMessage
  | AutomationEventsResultMessage
  | AutomationEventMessage
  | NotificationsResultMessage
  | NotificationSentMessage
  | DictationStartedMessage
  | DictationResumedMessage
  | DictationResultMessage
  | AgentMetaAvailabilityResult
  | AgentSearchResult
  | AgentMetaToggleResult
  | AgentMetaAvailabilityMessage
  | ModMessage
  | ClientHelloResult
  | CreatedMessage
  | ServerRestartedMessage
  | ListedMessage
  | AttachedMessage
  | DetachedMessage
  | DestroyedMessage
  | DataMessage
  | ExitMessage
  | SyncStateMessage
  | NodeUpdatedMessage
  | NodeAddedMessage
  | NodeRemovedMessage
  | MutationAckMessage
  | NodeAddAckMessage
  | SnapshotMessage
  | ValidateDirectoryResult
  | TerminalBufferTextResult
  | DirectoryCommandResult
  | ValidateFileResult
  | FileContentMessage
  | ServerErrorMessage
  | PlaySoundServerMessage
  | SpeakToggleResultMessage
  | SpeechActiveMessage
  | FocusSurfaceMessage
  | SavedViewportsMessage
  | RootCwdMessage
  | AutoStampsEnabledMessage
  | ReceptionistStatusMessage
  | ReceptionistHolderMessage
  | ReceptionistUnreadMessage
  | VoiceOperatorStatusMessage
  | ReceptionistBacklogMessage
  | ReceptionistReplayingMessage
  | ReceptionistSpeakingMessage
  | CameraFollowMessage
  | ReceptionistNoticeMessage
  | ReceptionistTranscriptResultMessage
  | ControlImageResultMessage
  | ReceptionistTranscriptAppendedMessage
  | HandsFreeEventMessage
  | DictationKeptMessage
  | HandsFreeStreamMessage
  | AgentNamesMessage
  | RestartFlagResultMessage
  | RestartRequiredMessage
  | UsageReportResultMessage
  | UsageReportMessage
  | SystemStatsMessage
  | SpeechLinkMessage
  | MobileAppInstallResultMessage
  | ActionButtonShortcutResultMessage
  | MobileBuildChangedMessage
  | BlockAlertMessage
  | BlockAlertClearedMessage
  | MobileAppInstallLinkMessage
  | MobileAppQuitMessage
  | ReloadPageMessage
  | ServerRestartingMessage
  | LocationRequestMessage
  | DeviceVolumeRequestMessage
