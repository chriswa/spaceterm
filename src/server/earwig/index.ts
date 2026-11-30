import { readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { parseWords, splitWords, type ParsedLine } from './command-line'

/**
 * Control's `earwig` tool: the user's own music player, Earwig (~/earwig),
 * whose menu bar app runs a relay on this Mac (port 47900). Control can play,
 * pause, skip, go back, like, dislike, set Earwig's own volume and read what
 * is playing. It never moves the music between the Mac and the phone: Earwig's
 * output is pull-only, so only the device the user is on can take it.
 *
 * Every request carries the relay's token, read from
 * ~/.config/earwig/relay-token on each call, so a new token needs no restart.
 * See ~/earwig/PROTOCOL.md for the relay's API.
 */

export const EARWIG_URL = 'http://127.0.0.1:47900'
export const TOKEN_FILE = join(homedir(), '.config', 'earwig', 'relay-token')
const TIMEOUT_MS = 5_000
const NOT_RUNNING = "Earwig isn't running on the Mac, so nothing changed. The user starts it from ~/Applications/Earwig.app."

/** What `status` reads: the first now_playing message from /events. */
export interface NowPlaying {
  title?: string
  artists?: string[]
  album?: string
  duration_ms?: number
  position_ms?: number
  is_playing?: boolean
  liked?: boolean | null
  disliked?: boolean
  output?: 'phone' | 'mac'
  volume?: number | null
}

export interface EarwigDeps {
  fetch: typeof fetch
  /** The relay's token; throws when there is none. */
  token(): string
  /** The first now_playing message from /events, or rejects. */
  nowPlaying(url: string): Promise<NowPlaying>
}

/** Open /events, take the first now_playing message, close. */
function realNowPlaying(url: string): Promise<NowPlaying> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const timer = setTimeout(() => { ws.close(); reject(new Error('Earwig did not say what is playing')) }, TIMEOUT_MS)
    ws.onmessage = (m) => {
      try {
        const j = JSON.parse(String(m.data)) as NowPlaying & { type?: string }
        if (j.type !== 'now_playing') return
        clearTimeout(timer)
        ws.close()
        resolve(j)
      } catch { /* not JSON: wait for the next */ }
    }
    ws.onerror = () => { clearTimeout(timer); reject(new Error('could not connect')) }
  })
}

const REAL_DEPS: EarwigDeps = {
  fetch: (...args) => fetch(...args),
  token: () => readFileSync(TOKEN_FILE, 'utf8').trim(),
  nowPlaying: realNowPlaying,
}

export type CommandKind = 'lookup' | 'action'

interface Command {
  name: string
  kind: CommandKind
  usage: string
  summary: string
  /** The relay command and its fields, from the command's arguments; throws a UsageError on bad ones. */
  body?: (args: string[]) => Record<string, unknown>
  /** What to say once the relay said ok. */
  done?: string
}

class UsageError extends Error {}

const COMMANDS: Command[] = [
  { name: 'status', kind: 'lookup', usage: 'status', summary: 'what is playing, where (the Mac or the phone), whether it is paused, and the volume' },
  { name: 'play', kind: 'action', usage: 'play', summary: 'resume the music where it already plays', body: () => ({ cmd: 'play' }), done: 'Playing' },
  { name: 'pause', kind: 'action', usage: 'pause', summary: 'pause the music', body: () => ({ cmd: 'pause' }), done: 'Paused' },
  { name: 'next', kind: 'action', usage: 'next', summary: 'skip to the next song (logged as a skip, not a dislike)', body: () => ({ cmd: 'next' }), done: 'Skipped to the next song' },
  { name: 'previous', kind: 'action', usage: 'previous', summary: 'start the song over, or go back a song when it has just started', body: () => ({ cmd: 'previous' }), done: 'Went back' },
  { name: 'like', kind: 'action', usage: 'like', summary: 'record that the user likes the current song; the song keeps playing', body: () => ({ cmd: 'like' }), done: 'Liked the current song' },
  { name: 'dislike', kind: 'action', usage: 'dislike', summary: 'record a dislike, block the song from coming back, and skip it', body: () => ({ cmd: 'dislike' }), done: 'Disliked and skipped the song' },
  {
    name: 'volume', kind: 'action', usage: 'volume <0-100>',
    summary: "set Earwig's own volume as a percentage (not the device's system volume: that is device_volume)",
    body: (args) => {
      const volume = Number(args[0])
      if (args.length !== 1 || !Number.isFinite(volume) || volume < 0 || volume > 100) throw new UsageError('volume needs one percentage from 0 to 100, such as "volume 40"')
      return { cmd: 'volume', volume: Math.round(volume) }
    },
  },
]

export function overallHelp(): string {
  const width = Math.max(...COMMANDS.map((c) => c.usage.length))
  return [
    "earwig: control the user's music player, Earwig, wherever it is playing now (the Mac or the phone).",
    'Call it as {"tool": "earwig", "args": "<command line>"}. Commands:',
    ...COMMANDS.map((c) => `  ${c.usage.padEnd(width)}  ${c.summary}`),
    '',
    'status only looks; the others change the music. It cannot choose songs, and it cannot move the music between the Mac and the phone: the user does that on the device they want it on.',
  ].join('\n')
}

function findCommand(positional: readonly string[]): Command | undefined {
  return COMMANDS.find((c) => c.name === positional[0]?.toLowerCase())
}

/** Whether a command line only looks (status, help, anything it cannot read) or changes the music. */
export function commandKind(args: string): CommandKind {
  try {
    const line = parseWords(splitWords(args))
    if (line.options.has('help')) return 'lookup'
    return findCommand(line.positional)?.kind ?? 'lookup'
  } catch {
    return 'lookup'
  }
}

function fmt(ms: number | undefined): string {
  const s = Math.max(0, Math.round((ms ?? 0) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function statusText(np: NowPlaying): string {
  const where = np.output === 'phone' ? 'on the phone' : np.output === 'mac' ? 'on the Mac' : 'on an unknown device'
  if (!np.title) return `Nothing is loaded in Earwig; its music is set to play ${where}.`
  const by = np.artists?.length ? ` by ${np.artists.join(', ')}` : ''
  const verdict = np.disliked ? ', disliked' : np.liked === true ? ', liked' : ''
  const volume = typeof np.volume === 'number' ? `, Earwig volume ${np.volume}%` : ''
  return `${np.is_playing ? 'Playing' : 'Paused'} ${where}: "${np.title}"${by}, ${fmt(np.position_ms)} of ${fmt(np.duration_ms)}${verdict}${volume}`
}

export class Earwig {
  constructor(private readonly deps: EarwigDeps = REAL_DEPS, private readonly url = EARWIG_URL) {}

  /** Run one command line, such as "volume 40". Never rejects: every failure is a line saying what went wrong. */
  async run(args: string): Promise<string> {
    let line: ParsedLine
    try {
      line = parseWords(splitWords(args))
    } catch (err) {
      return `earwig: ${err instanceof Error ? err.message : String(err)}\n\n${overallHelp()}`
    }
    if (line.options.has('help') || !line.positional.length) return overallHelp()
    const command = findCommand(line.positional)
    if (!command) return `earwig: there is no "${line.positional.join(' ')}" command.\n\n${overallHelp()}`
    const unknown = [...line.options.keys()].filter((name) => name !== 'help')
    if (unknown.length) return `earwig: ${command.name} has no --${unknown[0]} option.\n\n${overallHelp()}`

    let token: string
    try {
      token = this.deps.token()
    } catch {
      return `earwig: no relay token at ${TOKEN_FILE}. ${NOT_RUNNING}`
    }
    try {
      if (command.name === 'status') {
        return statusText(await this.deps.nowPlaying(`${this.url.replace(/^http/, 'ws')}/events?token=${encodeURIComponent(token)}`))
      }
      const body = command.body!(line.positional.slice(1))
      const res = await this.deps.fetch(`${this.url}/cmd`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      const answer = await res.json().catch(() => ({})) as { ok?: boolean; error?: string }
      if (res.status === 401) return 'earwig: Earwig refused the token; it may have been replaced. Nothing changed.'
      if (!res.ok || answer.ok === false) return `earwig ${command.name} failed: ${answer.error ?? `Earwig answered ${res.status}`}`
      if (command.name === 'volume') return `Earwig's volume is now ${body.volume as number}%`
      return command.done ?? 'Done'
    } catch (err) {
      if (err instanceof UsageError) return `earwig: ${err.message}\n\n${overallHelp()}`
      return `earwig ${command.name}: ${NOT_RUNNING}`
    }
  }
}
