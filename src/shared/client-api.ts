import type { Api, PlatformApi } from './api'
import type { ServerClient, ServerEvent, ServerEventType } from './server-client'
import type { NodeId, PtySessionId } from './ids'
import type { NodeData } from './state'
import type { BrowserStatus } from './browser'
import { BrowserWatches } from './browser-watches'

/** Entries per page of Control's transcript: a few screens' worth, so a scroll up rarely waits. */
const TRANSCRIPT_PAGE = 60

/**
 * Assemble `window.api` from a server connection and a host platform.
 *
 * This is the whole of what used to be a hundred `ipcMain` handlers, a
 * hundred preload relays and twenty-five event forwards in Electron's main
 * process — translation, not logic. Doing it here, once, in code both the
 * Electron renderer and the mobile web app run, is what lets the two clients
 * share every server interaction rather than each keeping a copy.
 */
export function createApi(client: ServerClient, platform: PlatformApi): Api {
  // The server forgets a paused canvas with its connection: say so again on each one.
  let canvasPaused = false
  client.onLifecycle('connect', () => { if (canvasPaused) client.pauseCanvas(true) })

  // An agent asked for the user's position (`get_user_location`): the server
  // asks every client, and this one answers from its host's location service.
  client.on('location-request', ({ requestId }) => {
    platform.log('[location] The server asked for this device\'s position')
    platform.currentLocation().then(
      (fix) => client.replyLocation(requestId, { fix }),
      (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err)
        platform.log(`[location] No position to give: ${error}`)
        client.replyLocation(requestId, { error })
      }
    )
  })

  // Control's device_volume tool, while this device holds Control.
  client.on('device-volume-request', ({ requestId, set }) => {
    platform.log(`[volume] The server asked for this device's volume${set === undefined ? '' : `, set to ${set}%`}`)
    const read = platform.deviceVolume?.(set) ?? Promise.reject(new Error('this Spaceterm client has no system volume it can read or set'))
    read.then(
      (reading) => client.replyDeviceVolume(requestId, { reading }),
      (err: unknown) => {
        const error = err instanceof Error ? err.message : String(err)
        platform.log(`[volume] No volume to give: ${error}`)
        client.replyDeviceVolume(requestId, { error })
      }
    )
  })

  /**
   * Per-session listeners, keyed so a canvas of fifty cards does not run
   * fifty filters on every output chunk and snapshot.
   */
  function bySession<T extends 'data' | 'exit' | 'snapshot'>(type: T) {
    const listeners = new Map<PtySessionId, Set<(msg: ServerEvent<T>) => void>>()
    client.on(type, (msg) => {
      const set = listeners.get((msg as { sessionId: PtySessionId }).sessionId)
      set?.forEach((fn) => fn(msg))
    })
    return (sessionId: PtySessionId, fn: (msg: ServerEvent<T>) => void): (() => void) => {
      let set = listeners.get(sessionId)
      if (!set) {
        set = new Set()
        listeners.set(sessionId, set)
      }
      set.add(fn)
      return () => {
        set.delete(fn)
        if (set.size === 0) listeners.delete(sessionId)
      }
    }
  }
  const onSessionData = bySession('data')
  const onSessionExit = bySession('exit')
  const onSessionSnapshot = bySession('snapshot')

  const on = <T extends ServerEventType>(type: T, fn: (msg: ServerEvent<T>) => void) => client.on(type, fn)

  const browserWatches = new BrowserWatches({
    watch: (nodeId, opts) => client.browserWatch(nodeId, opts),
    unwatch: (nodeId) => client.browserUnwatch(nodeId),
    ack: (nodeId) => client.browserAck(nodeId)
  })
  client.on('browser-frame', (frame) => browserWatches.deliver(frame))
  /** Each card's last status, for a view that subscribes after the server said it. */
  const browserStatuses = new Map<NodeId, BrowserStatus>()
  const browserStatusListeners = new Map<NodeId, Set<(status: BrowserStatus) => void>>()
  client.on('browser-status', (msg) => {
    browserStatuses.set(msg.nodeId, msg.status)
    browserStatusListeners.get(msg.nodeId)?.forEach((fn) => fn(msg.status))
  })

  /**
   * A channel whose message is state, "sent on connect and broadcast on
   * change": remember the latest and hand it to each new subscriber at once.
   * `window.api` exists before the connection opens, but the stores subscribe
   * only once the app has mounted — after the on-connect push has come and
   * gone. A reconnect reloads the page, so the remembered value is never stale.
   */
  function latest<T extends ServerEventType>(type: T) {
    let last: ServerEvent<T> | undefined
    client.on(type, (msg) => { last = msg })
    return (fn: (msg: ServerEvent<T>) => void): (() => void) => {
      if (last) fn(last)
      return client.on(type, fn)
    }
  }
  const onReceptionistStatus = latest('receptionist-status')
  const onReceptionistHolder = latest('receptionist-holder')
  const onReceptionistUnread = latest('receptionist-unread')
  const onVoiceOperatorStatus = latest('voice-operator-status')
  const onReceptionistBacklog = latest('receptionist-backlog')
  const onAgentNames = latest('agent-names')

  return {
    pty: {
      create: (options) => client.create(options),
      list: () => client.list(),
      attach: (sessionId) => client.attach(sessionId),
      write: (sessionId, data) => client.write(sessionId, data),
      destroy: (sessionId) => client.destroy(sessionId),
      onData: (sessionId, cb) => onSessionData(sessionId, (m) => cb(m.data)),
      onExit: (sessionId, cb) => onSessionExit(sessionId, (m) => cb(m.exitCode))
    },
    node: {
      syncRequest: () => client.syncRequest(),
      move: (nodeId, x, y) => client.nodeMove(nodeId, x, y),
      batchMove: (moves) => client.nodeBatchMove(moves),
      rename: (nodeId, name) => client.nodeRename(nodeId, name),
      setColor: (nodeId, colorPresetId) => client.nodeSetColor(nodeId, colorPresetId),
      setStamp: (nodeId, stamp) => client.nodeSetStamp(nodeId, stamp),
      regenerateAutoStamp: (nodeId) => client.nodeRegenerateAutoStamp(nodeId),
      archive: (nodeId) => client.nodeArchive(nodeId),
      unarchive: (parentNodeId, path) => client.nodeUnarchive(parentNodeId, path),
      archiveDelete: (parentNodeId, path) => client.nodeArchiveDelete(parentNodeId, path),
      undoPush: (entry) => client.undoPush(entry),
      undoSetCursor: (cursor) => client.undoSetCursor(cursor),
      bringToFront: (nodeId) => client.nodeBringToFront(nodeId),
      recordInteraction: (nodeId) => client.recordInteraction(nodeId),
      reparent: (nodeId, newParentId) => client.nodeReparent(nodeId, newParentId),
      swapParentChild: (nodeId, childId) => client.nodeSwapParentChild(nodeId, childId),
      terminalCreate: (parentId, options, initialTitleHistory, initialName, x, y, initialInput) =>
        client.terminalCreate(parentId, options, initialTitleHistory, initialName, x, y, initialInput),
      terminalResize: (nodeId, cols, rows) => client.terminalResize(nodeId, cols, rows),
      terminalBorrowSize: (nodeId, cols, rows) => client.terminalBorrowSize(nodeId, cols, rows),
      terminalReturnSize: (nodeId) => client.terminalReturnSize(nodeId),
      terminalBufferText: (nodeId) => client.terminalBufferText(nodeId),
      terminalReincarnate: (nodeId, options) => client.terminalReincarnate(nodeId, options),
      terminalRestart: (nodeId, extraCliArgs) => client.terminalRestart(nodeId, extraCliArgs),
      forkSession: (nodeId) => client.forkSession(nodeId),
      shipIt: (nodeId, text) => client.shipIt(nodeId, text),
      setTerminalMode: (sessionId, mode) => client.setTerminalMode(sessionId, mode),
      crabReorder: (order) => client.crabReorder(order),
      directoryAdd: (parentId, cwd, x, y) => client.directoryAdd(parentId, cwd, x, y),
      directoryCwd: (nodeId, cwd) => client.directoryCwd(nodeId, cwd),
      setRootCwd: (cwd) => client.setRootCwd(cwd),
      setAutoStampsEnabled: (enabled) => client.setAutoStampsEnabled(enabled),
      directoryGitFetch: (nodeId) => client.directoryGitFetch(nodeId),
      directoryGitRun: (nodeId, command) => client.directoryGitRun(nodeId, command),
      directoryOpenGitHubDesktop: (nodeId) => client.directoryOpenGitHubDesktop(nodeId),
      validateDirectory: (path) => client.validateDirectory(path),
      fileAdd: (parentId, filePath, x, y) => client.fileAdd(parentId, filePath, x, y),
      filePath: (nodeId, filePath) => client.filePath(nodeId, filePath),
      validateFile: (path, cwd) => client.validateFile(path, cwd),
      markdownAdd: (parentId, x, y) => client.markdownAdd(parentId, x, y),
      markdownResize: (nodeId, width, height) => client.markdownResize(nodeId, width, height),
      markdownContent: (nodeId, content) => client.markdownContent(nodeId, content),
      markdownSetMaxWidth: (nodeId, maxWidth) => client.markdownSetMaxWidth(nodeId, maxWidth),
      agentMetaToggle: (nodeId) => client.agentMetaToggle(nodeId),
      agentMetaRescan: (nodeId) => client.agentMetaRescan(nodeId),
      metaDocResize: (nodeId, width, height) => client.metaDocResize(nodeId, width, height),
      metaDocContent: (nodeId, content) => client.metaDocContent(nodeId, content),
      titleAdd: (parentId, x, y) => client.titleAdd(parentId, x, y),
      titleText: (nodeId, text) => client.titleText(nodeId, text),
      automationAdd: (parentId, x, y) => client.automationAdd(parentId, x, y),
      automationUpdate: (nodeId, patch) => client.automationUpdate(nodeId, patch),
      automationClearQueue: (nodeId) => client.automationClearQueue(nodeId),
      automationEvents: () => client.automationEvents(),
      onAutomationEvent: (cb) => on('automation-event', (m) => cb(m.event)),
      notifications: () => client.notifications(),
      onNotificationSent: (cb) => on('notification-sent', (m) => cb(m.notification)),
      cacheTimerMute: (nodeId, muted) => client.cacheTimerMute(nodeId, muted),
      setClaudeStatusUnread: (sessionId, unread) => client.setClaudeStatusUnread(sessionId, unread),
      setClaudeStatusAsleep: (sessionId, asleep) => client.setClaudeStatusAsleep(sessionId, asleep),
      setClaudeStatusBackground: (sessionId, background) => client.setClaudeStatusBackground(sessionId, background),
      setAlertsReadTimestamp: (nodeId, timestamp) => client.setAlertsReadTimestamp(nodeId, timestamp),
      sendCameraBounds: (bounds) => client.sendCameraBounds(bounds),
      saveViewport: (slot, bounds) => client.saveViewport(slot, bounds),
      onSnapshot: (sessionId, cb) => onSessionSnapshot(sessionId, cb),
      onUpdated: (cb) => on('node-updated', (m) => cb(m.nodeId, m.fields as Partial<NodeData>)),
      onAdded: (cb) => on('node-added', (m) => cb(m.node)),
      onRemoved: (cb) => on('node-removed', (m) => cb(m.nodeId)),
      onFileContent: (cb) => on('file-content', (m) => cb(m.nodeId, m.content)),
      onServerError: (cb) => on('server-error', (m) => cb(m.message)),
      onPlaySound: (cb) => on('play-sound', (m) => cb(m.sound)),
      onSavedViewports: (cb) => on('saved-viewports', (m) => cb(m.viewports)),
      onRootCwd: (cb) => on('root-cwd', (m) => cb(m.cwd)),
      onAutoStampsEnabled: (cb) => on('auto-stamps-enabled', (m) => cb(m.enabled)),
      onRestartRequired: (cb) => on('restart-required', (m) => cb(m.required, m.reason)),
      onAgentMetaAvailability: (cb) => on('agent-meta-availability', (m) => cb(m.nodeId, m.available)),
      agentMetaAvailabilityStatus: () => client.agentMetaAvailabilityStatus(),
      agentSearch: (query, mode) => client.agentSearch(query, mode),
      restartFlagStatus: () => client.restartFlagQuery(),
      onUsageReport: (cb) => on('usage-report', (m) => cb(m.snapshot)),
      usageReportStatus: () => client.usageReportQuery(),
      watchSystemStats: (cb) => {
        // The server forgets a watch with its connection: ask again on each one.
        const watch = () => client.watchSystemStats(true)
        const offStats = on('system-stats', (m) => cb(m.snapshot))
        const offConnect = client.onLifecycle('connect', watch)
        watch()
        return () => {
          offStats()
          offConnect()
          client.watchSystemStats(false)
        }
      },
      onMobileBuildChanged: (cb) => on('mobile-build-changed', () => cb()),
      onReloadRequested: (cb) => on('reload-page', () => cb()),
      onServerRestarting: (cb) => on('server-restarting', () => cb()),
      pauseCanvas: (paused) => {
        canvasPaused = paused
        client.pauseCanvas(paused)
      }
    },
    log: (message) => platform.log(message),
    installMobileApp: (installId) => client.installMobileApp(installId),
    actionButtonShortcut: () => client.actionButtonShortcut(),
    async restartSpaceterm() {
      platform.log('[restart] Restart Spaceterm requested')
      await client.restartServer()
      platform.log('[restart] Server accepted restart; restarting this client')
      platform.restartClient()
    },
    writeDebugLog: (content) => platform.writeDebugLog(content),
    openExternal: (url) => platform.openExternal(url),
    tts: {
      toggle: (text) => client.toggleSpeak(text),
      stop: () => client.stopSpeak(),
      onActiveChanged: (cb) => on('speech-active', (m) => cb(m.active))
    },
    dictation: {
      start: (sampleRate, forControl) => client.dictationStart(sampleRate, forControl),
      audio: (id, pcm, at) => client.dictationAudio(id, pcm, at),
      resume: (id) => client.dictationResume(id),
      finish: (id) => client.dictationFinish(id),
      cancel: (id) => client.dictationCancel(id),
      isConnected: () => client.isConnected(),
      onConnect: (listener) => client.onLifecycle('connect', listener),
      onAvailable: (cb) => onVoiceOperatorStatus((m) => cb(m.running))
    },
    handsFree: {
      setMac: (on) => client.handsFreeMac(on),
      onMacEvent: (cb) => on('hands-free-event', (m) => cb(m.event, m.audio)),
      openStream: () => client.handsFreeStreamOpen(),
      streamLine: (line) => client.handsFreeStreamLine(line),
      closeStream: () => client.handsFreeStreamClose(),
      onStream: (cb) => on('hands-free-stream', (m) => cb(m.kind === 'line' && typeof m.line === 'string' ? { kind: 'line', line: m.line } : { kind: 'closed' })),
      onDictationKept: (cb) => on('dictation-kept', (m) => cb(m.text))
    },
    speechLink: {
      open: () => client.speechLinkOpen(),
      line: (line) => client.speechLinkLine(line),
      close: () => client.speechLinkClose(),
      onLink: (cb) => on('speech-link', (m) => cb(m.kind === 'line' && typeof m.line === 'string' ? { kind: 'line', line: m.line } : { kind: 'closed' }))
    },
    receptionist: {
      stop: (cutInMsAgo) => client.stopReceptionist(cutInMsAgo),
      hold: (action) => client.holdReceptionist(action),
      holdBacklog: (held) => client.holdReceptionistBacklog(held),
      say: (text, how) => client.sayToReceptionist(text, how?.spoken === true, how?.staysPut === true),
      mark: (of, part, char) => client.markReceptionistReply(of, part, char),
      readAll: () => client.readAllOfReceptionist(),
      replay: (of, part) => client.replayReceptionistReply(of, part),
      stopReplay: () => client.stopReceptionistReplay(),
      readAloud: () => client.readReceptionistAloud(),
      onUnread: (cb) => onReceptionistUnread(({ count, first }) => cb({ count, ...(first === undefined ? {} : { first }) })),
      onBacklog: (cb) => onReceptionistBacklog(({ count, held, items }) => cb({ count, held: held === true, items: items ?? [] })),
      onReplaying: (cb) => on('receptionist-replaying', ({ playing, refused }) => cb(playing, refused)),
      onSpeaking: (cb) => on('receptionist-speaking', (m) => cb(m.speaking)),
      transcript: (before) => client.receptionistTranscript(before, TRANSCRIPT_PAGE),
      image: (id, size) => client.controlImage(id, size),
      onTranscriptAppended: (cb) => on('receptionist-transcript-appended', (m) => cb(m.entries)),
      onStatus: (cb) => onReceptionistStatus(({ phase, message, speaker }) => cb({ phase, message, speaker })),
      deviceId: client.device.id,
      onHolder: (cb) => onReceptionistHolder((m) => cb(m.holder, m.muted)),
      onAgentNames: (cb) => onAgentNames((m) => cb(m.names)),
      onCameraFollow: (cb) => on('camera-follow', (m) => cb(m.nodeId)),
      onNotice: (cb) => on('receptionist-notice', (m) => cb(m.text))
    },
    perf: platform.perf,
    window: {
      ...platform.window,
      // The server picks which client should answer a focus request and sends
      // it `focus-surface`; this client raising itself is the host's half.
      onFocusNode: (cb) => on('focus-surface', (m) => {
        platform.raiseWindow()
        cb(m.nodeId as NodeId | null)
      })
    },
    system: { ...platform.system, getAgentMemory: () => client.agentMemory() },
    browser: {
      watch: (nodeId, opts, onFrame) => browserWatches.watch(nodeId, opts, onFrame),
      input: (nodeId, input) => client.browserInput(nodeId, input),
      history: (nodeId, action) => client.browserHistory(nodeId, action),
      onStatus: (nodeId, cb) => {
        const known = browserStatuses.get(nodeId)
        if (known) cb(known)
        let set = browserStatusListeners.get(nodeId)
        if (!set) {
          set = new Set()
          browserStatusListeners.set(nodeId, set)
        }
        set.add(cb)
        return () => { set.delete(cb) }
      }
    },
    mods: {
      send: (modId, event, payload) => client.sendMod(modId, event, payload),
      // Filtered here so a mod never sees another's traffic by accident.
      onMessage: (modId, cb) => on('mod', (m) => { if (m.modId === modId) cb(m.event, m.payload) })
    }
  }
}
