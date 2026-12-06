/**
 * What the receptionist's model says back, and how it becomes speech.
 *
 * The model answers every turn with one JSON object: the parts it wants spoken,
 * and the tools it wants run. JSON rather than real tool use because the model
 * runs through claude-print-daemon's warm `claude -p` processes, which is what
 * keeps a turn near the API's own latency; the price is that the shape is
 * checked here instead of by the API.
 */
import { commandKind } from '../earwig'
import { interruptedWordStart, redactUnheard } from '../unheard'
import { AGENT_TOKEN, stripBraces } from './agent-token'
import type { VoiceGender } from './name-voice-table'
import { DEFAULT_NODE_LIST_SHOW, NODE_LIST_SHOWS, type NodeListShow } from './node-list'

/** Who a spoken part comes from: the receptionist itself, or an agent by its token. */
export const CONTROL = 'control'

export type SayPart = { from: string; text: string }

/** A name Control gives an agent, with the gender its voice must match. */
export type GivenName = { name: string; gender: VoiceGender }

/**
 * A tool call. Actions run before any of the reply's words are said, which
 * report them afterwards, except those that wait for the words
 * (`letsGo`): see `Receptionist.speak`.
 */
export type ToolCall = (
  /** `before`: a message number from an earlier read, for the page ending just before it. */
  | { tool: 'read'; agent: string; search?: string; before?: number }
  | { tool: 'ask_agent'; agent: string; question: string }
  | { tool: 'monitor'; agent: string }
  | { tool: 'send'; agent: string; message: string }
  | { tool: 'interrupt'; agent: string }
  /** Allow or deny the permission prompt the agent is blocked on: see blocked.ts. */
  | { tool: 'answer_permission'; agent: string; allow: boolean }
  | { tool: 'archive_agent'; agent: string }
  | { tool: 'unarchive_agent'; agent: string }
  /** `under`: the handle of the directory or title the new agent goes under. */
  | { tool: 'spawn'; under: string; title: string; prompt: string; name?: GivenName }
  /** At least one of `title` and `name`. */
  | { tool: 'rename_agent'; agent: string; title?: string; name?: GivenName }
  | { tool: 'recall'; search: string }
  | { tool: 'list_agents' }
  | { tool: 'list_nodes'; show: NodeListShow }
  | { tool: 'agent_details'; agent: string }
  | { tool: 'find_agent'; query: string }
  | { tool: 'nearby' }
  /** AI Spend Tracker's Claude usage and agent spend, as `ai-spend` prints it: see ai-spend.ts. */
  | { tool: 'agent_usage' }
  /** The date and time where the Mac is, in its own time zone: see current-time.ts. */
  | { tool: 'current_time' }
  /** The Mac's CPU, GPU, memory, disk, temperatures, fans and battery, from mini-stats: see mac-stats.ts. */
  | { tool: 'mac_stats' }
  | { tool: 'force_user_camera'; target: string }
  | { tool: 'restart_server' }
  | { tool: 'refresh_clients' }
  /** Build the iPhone app on the Mac and install it on the phone; its result comes later, as news. */
  | { tool: 'install_phone_app' }
  /** With `id`, rewrites that item in place rather than adding another: see backlog.ts. */
  | { tool: 'backlog_add'; item: string; id?: string }
  /** Close items for good: told and done with, no longer true, or folded into another. */
  | { tool: 'backlog_done'; ids: string[] }
  /** Items the user put off: waiting again, in their place, until the user next speaks. */
  | { tool: 'backlog_later'; ids: string[] }
  /** Items this reply brings up, picked by Control: raised once the reply is heard, put back if it is not. */
  | { tool: 'backlog_tell'; ids: string[] }
  /** Mark the agent read once the user has heard this reply: see deferred-reads.ts. */
  | { tool: 'mark_read'; agent: string }
  /** Everything on the backlog, in full: each turn shows only the newest. */
  | { tool: 'backlog_list' }
  /** The waiting item that matters most now, as Jev picks it, to bring up in this reply. */
  | { tool: 'backlog_next' }
  /** A command line for Earwig, the user's music player, such as "volume 40"; "--help" lists them: see earwig/index.ts. */
  | { tool: 'earwig'; args: string }
  /**
   * The system volume of the device holding Control, the phone's or the
   * Mac's: read it, or with `set`, a percentage, set it. Not Earwig's own
   * volume, which is earwig's: see device-volume.ts.
   */
  | { tool: 'device_volume'; set?: number }
  /**
   * Claude Code's own scheduling tools, under their own names and with their
   * own fields, so what the model knows of them carries over: see cron-jobs.ts.
   * `recurring` defaults to true, as in Claude Code; `durable` is accepted and
   * dropped, since every job of Control's is kept on disk.
   */
  | { tool: 'CronCreate'; cron: string; prompt: string; recurring: boolean }
  /**
   * A notification on the user's phone: the agents' own Spaceterm tool, under
   * its name and with its field, as the phone gets it from them. See
   * `ReceptionistDeps.notifyPhone`.
   */
  | { tool: 'notify_user'; body: string }
  | { tool: 'CronList' }
  | { tool: 'CronDelete'; id: string }
)

export interface Reply {
  say: SayPart[]
  tools: ToolCall[]
}

const LET_GO_TOOLS = ['restart_server', 'refresh_clients', 'install_phone_app'] as const
export type LetGoTool = typeof LET_GO_TOOLS[number]

/**
 * Tools after which nobody hears Control: restart_server and refresh_clients,
 * which take every client away, and install_phone_app, which replaces the
 * phone's app — as the toolbar's buttons for each let go of Control first
 * (updateActionsStore.ts). Each lets go of Control the moment it runs.
 * They take the user's page away, not the user: the words that came with one
 * are said first, and it runs once they have been heard.
 */
export function letsGo(call: ToolCall): call is { tool: LetGoTool } {
  return (LET_GO_TOOLS as readonly string[]).includes(call.tool)
}

/**
 * Tools that only find things out. They change nothing the user hears about,
 * so they run at once, never waiting for speech.
 */
export function isLookup(call: ToolCall): boolean {
  return call.tool === 'read' || call.tool === 'recall' || call.tool === 'list_agents' || call.tool === 'list_nodes' || call.tool === 'agent_details' || call.tool === 'find_agent' || call.tool === 'nearby' ||
    call.tool === 'agent_usage' || call.tool === 'current_time' || call.tool === 'mac_stats' || call.tool === 'backlog_list' || call.tool === 'backlog_next' || call.tool === 'CronList' ||
    // status and help only look; play, pause and the rest change the music.
    (call.tool === 'earwig' && commandKind(call.args) === 'lookup') ||
    // Reading the volume only looks; setting it is an action.
    (call.tool === 'device_volume' && call.set === undefined)
}

/**
 * Control's own bookkeeping: changes nothing the user hears about, and has no
 * result the model must wait for, so it is done as soon as a reply is
 * accepted, never waiting for speech and never costing another step.
 * mark_read is only taken down then: what it asks for waits on the user.
 */
export function isBookkeeping(call: ToolCall): boolean {
  return call.tool === 'backlog_add' || call.tool === 'backlog_done' || call.tool === 'backlog_later' || call.tool === 'backlog_tell' ||
    call.tool === 'mark_read'
}

/** Tools that do something for the user, and so get a spoken confirmation, said once they have run. */
export function isAction(call: ToolCall): boolean {
  return !isLookup(call) && !isBookkeeping(call)
}

/**
 * Tools whose results the model must see before it can go on: the lookups;
 * unarchive_agent, which waits for the agent to be ready so that the model's
 * next step can send to it; spawn, whose result names the new agent for
 * the confirmation to introduce; and CronCreate and CronDelete, whose results
 * say when the job fires, or whether there was one, for the confirmation.
 */
export function isBlocking(call: ToolCall): boolean {
  return isLookup(call) || call.tool === 'unarchive_agent' || call.tool === 'spawn' || call.tool === 'CronCreate' || call.tool === 'CronDelete'
}

/**
 * An action as the record's own lines put it once done — "SENT TO {Kevin}: …"
 * — for the transcript to show, struck out, when it never ran. Agents stay
 * tokens, which the transcript reads as names.
 */
export function actionHeadline(call: ToolCall): string {
  const who = (ref: string) => `{${stripBraces(ref)}}`
  switch (call.tool) {
    case 'send': return `SENT TO ${who(call.agent)}: ${call.message}`
    case 'ask_agent': return `ASKED ${who(call.agent)}: ${call.question}`
    case 'monitor': return `WATCHED ${who(call.agent)}`
    case 'interrupt': return `INTERRUPTED ${who(call.agent)}`
    case 'answer_permission': return `${call.allow ? 'ALLOWED' : 'DENIED'} ${who(call.agent)}'S PERMISSION REQUEST`
    case 'archive_agent': return `ARCHIVED ${who(call.agent)}`
    case 'unarchive_agent': return `UNARCHIVED ${who(call.agent)}`
    case 'spawn': return `STARTED AN AGENT under ${call.under}: ${call.prompt}`
    case 'rename_agent': return `RENAMED ${who(call.agent)}: ${[call.name?.name, call.title && `"${call.title}"`].filter(Boolean).join(' ')}`
    case 'force_user_camera': return `TOOK YOU TO ${call.target}`
    case 'restart_server': return 'RESTARTED THE SERVER'
    case 'refresh_clients': return 'REFRESHED EVERY PAGE'
    case 'install_phone_app': return 'STARTED INSTALLING THE IPHONE APP'
    case 'earwig': return `EARWIG: ${call.args}`
    case 'device_volume': return call.set === undefined ? 'READ THE DEVICE VOLUME' : `SET THE DEVICE VOLUME TO ${call.set}%`
    case 'CronCreate': return `SCHEDULED "${call.cron}"${call.recurring ? ' (recurring)' : ''}: ${call.prompt}`
    case 'CronDelete': return `DELETED SCHEDULED JOB ${call.id}`
    case 'notify_user': return `NOTIFIED YOUR PHONE: ${call.body}`
    default: return showToolCall(call)
  }
}

/** A tool call as the model wrote it, to show the model again. */
export function showToolCall(call: ToolCall): string {
  return JSON.stringify(call)
}

/**
 * Parse one model reply. Throws with a reason the model can be shown when the
 * reply is not the agreed shape, so a retry can tell it what went wrong.
 */
export function parseReply(raw: string): Reply {
  const json = extractJsonObject(raw)
  if (json === undefined) throw new Error('reply was not a JSON object')
  let value: unknown
  try { value = JSON.parse(json) } catch (err) {
    throw new Error(`reply was not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!isRecord(value)) throw new Error('reply was not a JSON object')
  const say = value.say ?? []
  const tools = value.tools ?? []
  if (!Array.isArray(say)) throw new Error('"say" must be an array')
  if (!Array.isArray(tools)) throw new Error('"tools" must be an array')
  // A call the model put among the parts is taken as one in "tools": it
  // runs before any words are said, wherever it was written.
  const parts: SayPart[] = []
  const placed: ToolCall[] = []
  for (const item of say) {
    if (isRecord(item) && 'tool' in item) {
      placed.push(parseToolCall(item))
      continue
    }
    const part = parseSayPart(item)
    if (part.text !== '') parts.push(part)
  }
  return { say: parts, tools: [...placed, ...tools.map(parseToolCall)] }
}

function parseSayPart(value: unknown): SayPart {
  if (!isRecord(value) || typeof value.text !== 'string') throw new Error('each "say" part needs a "text" string')
  const from = typeof value.from === 'string' ? stripBraces(value.from) : ''
  return { from: from || CONTROL, text: value.text.trim() }
}

/** Every tool, so a wrong name is answered with the right ones rather than a guess at its fields. */
const TOOL_NAMES: Record<ToolCall['tool'], true> = {
  read: true, ask_agent: true, monitor: true, send: true, interrupt: true, answer_permission: true, archive_agent: true, unarchive_agent: true,
  spawn: true, rename_agent: true, recall: true, list_agents: true, list_nodes: true, agent_details: true, find_agent: true, nearby: true, agent_usage: true, current_time: true, mac_stats: true, force_user_camera: true,
  restart_server: true, refresh_clients: true, install_phone_app: true,
  backlog_add: true, backlog_done: true, backlog_later: true, backlog_tell: true, backlog_list: true, backlog_next: true, mark_read: true,
  earwig: true, device_volume: true,
  CronCreate: true, CronList: true, CronDelete: true, notify_user: true,
}
const TOOL_LIST = Object.keys(TOOL_NAMES).join(', ')
/** The longest notify_user body, as the agents' tool takes. */
export const NOTIFY_BODY_CHARS = 800

/** A node's handle as list_nodes shows it, `[node-amber-otter]`, or as a token, `{node-amber-otter}`, bare. */
function stripBrackets(written: string): string {
  const bare = stripBraces(written)
  return bare.startsWith('[') && bare.endsWith(']') ? bare.slice(1, -1).trim() : bare
}

/** A backlog item's id as its list shows it, "b3", from one id or a list of them; brackets and case forgiven. */
function backlogIds(tool: string, value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value]
  const ids = list.map(id => typeof id === 'string' ? stripBrackets(id).toLowerCase() : '')
  if (!ids.length || ids.some(id => !/^b\d+$/.test(id))) {
    throw new Error(`"${tool}" takes ${tool === 'backlog_add' ? '"id"' : '"ids", a list'} of backlog ids as your backlog lists them, such as ${tool === 'backlog_add' ? '"b3"' : '["b3"]'}`)
  }
  return [...new Set(ids)]
}

function parseToolCall(value: unknown): ToolCall {
  if (!isRecord(value) || typeof value.tool !== 'string') {
    throw new Error(`each tool call needs a "tool" name, one of: ${TOOL_LIST}`)
  }
  if (!Object.hasOwn(TOOL_NAMES, value.tool)) throw new Error(`unknown tool "${value.tool}"; the tools are: ${TOOL_LIST}`)
  // The shape of a native tool call, which a model without its instructions falls back on.
  if ('input' in value) throw new Error(`a tool call's fields go beside "tool", not under "input"`)
  if (value.tool === 'nearby') return { tool: 'nearby' }
  if (value.tool === 'agent_usage') return { tool: 'agent_usage' }
  if (value.tool === 'current_time') return { tool: 'current_time' }
  if (value.tool === 'mac_stats') return { tool: 'mac_stats' }
  if ((LET_GO_TOOLS as readonly string[]).includes(value.tool)) return { tool: value.tool as LetGoTool }
  if (value.tool === 'earwig') {
    if (value.args !== undefined && typeof value.args !== 'string') throw new Error('"earwig" takes its command line as one string in "args", such as "volume 40"; "--help" lists the commands')
    return { tool: 'earwig', args: (value.args ?? '').trim() }
  }
  if (value.tool === 'device_volume') {
    if (value.set === undefined) return { tool: 'device_volume' }
    const set = typeof value.set === 'string' ? Number(value.set.replace(/%$/, '')) : value.set
    if (typeof set !== 'number' || !Number.isFinite(set) || set < 0 || set > 100) {
      throw new Error('"device_volume" takes "set" as a percentage from 0 to 100, such as {"tool": "device_volume", "set": 40}, or no "set" to read the volume')
    }
    return { tool: 'device_volume', set: Math.round(set) }
  }
  if (value.tool === 'notify_user') {
    const body = typeof value.body === 'string' ? value.body.trim() : ''
    if (!body) throw new Error('"notify_user" needs a "body": what the notification says, short enough to read at a glance')
    if (body.length > NOTIFY_BODY_CHARS) throw new Error(`"notify_user" takes a "body" of at most ${NOTIFY_BODY_CHARS} characters, short enough to read at a glance`)
    return { tool: 'notify_user', body }
  }
  if (value.tool === 'CronList') return { tool: 'CronList' }
  if (value.tool === 'CronCreate') {
    const cron = typeof value.cron === 'string' ? value.cron.trim() : ''
    const prompt = typeof value.prompt === 'string' ? value.prompt.trim() : ''
    if (!cron || !prompt) throw new Error('"CronCreate" needs a "cron", a five-field cron in local time such as "30 14 23 11 *", and a "prompt"')
    if (value.recurring !== undefined && typeof value.recurring !== 'boolean') throw new Error('"CronCreate" takes "recurring" as true or false')
    return { tool: 'CronCreate', cron, prompt, recurring: value.recurring ?? true }
  }
  if (value.tool === 'CronDelete') {
    const id = typeof value.id === 'string' ? value.id.trim() : ''
    if (!id) throw new Error('"CronDelete" needs the "id" CronCreate gave the job')
    return { tool: 'CronDelete', id }
  }
  if (value.tool === 'backlog_list') return { tool: 'backlog_list' }
  if (value.tool === 'backlog_next') {
    if (value.about !== undefined || value.ids !== undefined || value.id !== undefined) {
      throw new Error('"backlog_next" takes nothing: it picks the item that matters most. Your backlog is listed on every message; to bring up particular items, use backlog_tell with their ids')
    }
    return { tool: 'backlog_next' }
  }
  if (value.tool === 'backlog_add') {
    if (typeof value.item !== 'string' || !value.item.trim()) throw new Error('"backlog_add" needs an "item"')
    if (value.id === undefined) return { tool: 'backlog_add', item: value.item.trim() }
    const [id] = backlogIds('backlog_add', value.id)
    return { tool: 'backlog_add', item: value.item.trim(), id }
  }
  if (value.tool === 'backlog_done' || value.tool === 'backlog_later' || value.tool === 'backlog_tell') {
    if (value.ids !== undefined && value.id !== undefined) throw new Error(`"${value.tool}" takes "ids", a list such as ["b3"]`)
    return { tool: value.tool, ids: backlogIds(value.tool, value.ids ?? value.id) }
  }
  if (value.tool === 'force_user_camera') {
    const target = typeof value.target === 'string' ? stripBraces(value.target) : ''
    if (!target) throw new Error('"force_user_camera" needs a "target"')
    return { tool: 'force_user_camera', target }
  }
  if (value.tool === 'list_agents') return { tool: 'list_agents' }
  if (value.tool === 'list_nodes') {
    if (value.show === undefined) return { tool: 'list_nodes', show: DEFAULT_NODE_LIST_SHOW }
    const show = typeof value.show === 'string' ? value.show.trim().toLowerCase() : ''
    const known = NODE_LIST_SHOWS.find(option => option === show)
    if (!known) throw new Error(`"list_nodes" takes "show" as one of: ${NODE_LIST_SHOWS.map(option => `"${option}"`).join(', ')}`)
    return { tool: 'list_nodes', show: known }
  }
  if (value.tool === 'find_agent') {
    if (typeof value.query !== 'string' || !value.query.trim()) throw new Error('"find_agent" needs a "query"')
    return { tool: 'find_agent', query: value.query.trim() }
  }
  if (value.tool === 'recall') {
    if (typeof value.search !== 'string' || !value.search.trim()) throw new Error('"recall" needs a "search"')
    return { tool: 'recall', search: value.search.trim() }
  }
  if (value.tool === 'spawn') {
    const field = (name: string): string => {
      const text = typeof value[name] === 'string' ? (value[name] as string).trim() : ''
      if (!text) throw new Error(`"spawn" needs ${/^[aeiou]/.test(name) ? 'an' : 'a'} "${name}"`)
      return text
    }
    const name = givenName(value, 'spawn')
    return { tool: 'spawn', under: stripBrackets(field('under')), title: field('title'), prompt: field('prompt'), ...(name && { name }) }
  }
  const agent = typeof value.agent === 'string' ? stripBraces(value.agent) : ''
  if (!agent) throw new Error(`tool "${value.tool}" needs an "agent"`)
  switch (value.tool) {
    case 'read': {
      const search = typeof value.search === 'string' && value.search.trim() ? value.search.trim() : undefined
      const before = value.before
      if (before !== undefined && (typeof before !== 'number' || !Number.isInteger(before) || before < 1)) {
        throw new Error('"read" takes "before" as a message number from an earlier read, such as 37')
      }
      return { tool: 'read', agent, ...(search && { search }), ...(before !== undefined && { before }) }
    }
    case 'ask_agent':
      if (typeof value.question !== 'string' || !value.question.trim()) throw new Error('"ask_agent" needs a "question"')
      return { tool: 'ask_agent', agent, question: value.question.trim() }
    case 'agent_details':
      return { tool: 'agent_details', agent }
    case 'monitor':
      return { tool: 'monitor', agent }
    case 'send':
      if (typeof value.message !== 'string' || !value.message.trim()) throw new Error('"send" needs a "message"')
      return { tool: 'send', agent, message: value.message.trim() }
    case 'interrupt':
      return { tool: 'interrupt', agent }
    case 'answer_permission':
      if (typeof value.allow !== 'boolean') throw new Error('"answer_permission" needs "allow": true to allow it or false to deny it')
      return { tool: 'answer_permission', agent, allow: value.allow }
    case 'archive_agent':
      return { tool: 'archive_agent', agent }
    case 'mark_read':
      return { tool: 'mark_read', agent }
    case 'unarchive_agent':
      return { tool: 'unarchive_agent', agent }
    case 'rename_agent': {
      const title = typeof value.title === 'string' ? value.title.trim() : ''
      const name = givenName(value, 'rename_agent')
      if (!title && !name) throw new Error('"rename_agent" needs a "title", a "name", or both')
      return { tool: 'rename_agent', agent, ...(title && { title }), ...(name && { name }) }
    }
    default:
      throw new Error(`unknown tool "${value.tool}"`)
  }
}

const GENDERS: Record<VoiceGender, true> = { masculine: true, feminine: true }

/**
 * A tool call's "name" and its "gender", or undefined if it gives no name.
 * The gender is required with a name: it picks the voice the name is spoken
 * in, and nothing but the model can tell a name's gender.
 */
function givenName(value: Record<string, unknown>, tool: string): GivenName | undefined {
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (!name) {
    if (value.gender !== undefined) throw new Error(`"${tool}" has a "gender" but no "name"`)
    return undefined
  }
  const gender = value.gender
  if (typeof gender !== 'string' || !Object.hasOwn(GENDERS, gender)) {
    throw new Error(`"${tool}" with a "name" needs a "gender" for it, "masculine" or "feminine", which picks its voice`)
  }
  return { name: stripBraces(name), gender: gender as VoiceGender }
}

/**
 * The outermost `{…}` in a reply. Haiku sometimes wraps JSON in a code fence
 * or a sentence of preamble despite being told not to; neither is worth a
 * retry when the object itself is intact.
 */
function extractJsonObject(raw: string): string | undefined {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  return start >= 0 && end > start ? raw.slice(start, end + 1) : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** One part, ready for the speech backend: words and the voice to say them in. */
export type SpokenPart = { text: string; voice?: string }

/** What an agent token resolves to when it is spoken: its name, assigned on first use, and its voice. */
export type Speaker = { name: string; voice: string }

/**
 * Turn a reply's parts into speech.
 *
 * Agent tokens become names, and an agent's own part is introduced in its own
 * voice — "Kevin here." — whenever the voice changes to it, so the voice and
 * the name arrive together and the listener learns which is which. The
 * receptionist's parts get no introduction. The introduction is part of the
 * text from here on: the record, the transcript and every offset into a part
 * count it, so what is read is what is heard.
 *
 * `resolve` takes a token as written, without its braces, and assigns a name
 * the first time an agent is spoken of, which is the whole of when names get
 * assigned: nothing is named until it is mentioned. A token that resolves to
 * nothing is spoken as "an agent" rather than as its handle.
 */
export function renderSpeech(
  say: readonly SayPart[],
  resolve: (ref: string) => Speaker | undefined,
  controlVoice: string,
): SpokenPart[] {
  const named = (text: string): string => nameAgents(text, ref => resolve(ref)?.name)
  let previousVoice: string | undefined
  return say.map(part => {
    const speaker = part.from === CONTROL ? undefined : resolve(part.from)
    // A part attributed to a handle that is not an agent is still the
    // receptionist talking; giving it a voice it does not own would break
    // the one rule the voices exist for.
    if (!speaker) {
      previousVoice = controlVoice
      return { text: named(part.text), voice: controlVoice }
    }
    // Introduced when the speaker changes, not on every part: an agent quoted
    // twice in a row is still the one voice already introduced.
    // Not twice, when the model wrote it anyway.
    const text = named(part.text)
    const introduced = previousVoice === speaker.voice || new RegExp(`^${escapeRegExp(speaker.name)} here\\b`, 'i').test(text)
    previousVoice = speaker.voice
    return { text: introduced ? text : `${speaker.name} here. ${text}`, voice: speaker.voice }
  })
}

/**
 * Every agent token in `text` as the agent's name, spoken once.
 *
 * The model sometimes writes the name beside the token as well — "Kevin
 * {amber-otter}", or as an aside, "{royal-anchor}, Naomi, looked into it" —
 * which spoken is "Naomi, Naomi, looked into it". The token form and the
 * instructions are meant to stop that; this is the net under them. A name
 * right beside the token that is that same agent's name is dropped, with the
 * commas that set it off. Anything else beside a token, including another
 * agent's name, is left as written.
 */
function nameAgents(text: string, nameOf: (ref: string) => string | undefined): string {
  let out = ''
  let consumed = 0
  for (const match of text.matchAll(AGENT_TOKEN)) {
    let before = out + text.slice(consumed, match.index)
    consumed = match.index + match[0].length
    const name = nameOf(match[1])
    if (!name) {
      out = before + 'an agent'
      continue
    }
    const word = escapeRegExp(name)
    // A comma after a name set off by one before it closes the same aside: "Naomi, {…}, looked" → "Naomi looked".
    const dropClosingComma = (): void => {
      const comma = /^\s*,/.exec(text.slice(consumed))
      if (comma) consumed += comma[0].length
    }
    const echoBefore = new RegExp(`(?<![A-Za-z0-9])${word}(\\s*,\\s*|\\s+)$`, 'i').exec(before)
    if (echoBefore) {
      before = before.slice(0, echoBefore.index)
      if (echoBefore[1].includes(',')) dropClosingComma()
    } else {
      const echoAfter = new RegExp(`^(\\s*,\\s*|\\s+)${word}(?![A-Za-z0-9])`, 'i').exec(text.slice(consumed))
      if (echoAfter) {
        consumed += echoAfter[0].length
        if (echoAfter[1].includes(',')) dropClosingComma()
      }
    }
    out = before + name
  }
  return out + text.slice(consumed)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The listener's view of a spoken reply, cut to what they heard.
 *
 * `heard` is Voice Operator's `character_offset` into the parts joined with a
 * single space — the convention the speech backends share. Parts after the cut
 * are dropped, and the part it fell in is cut as `redactUnheard` cuts an
 * answer (unheard.ts), whose rules about the half-heard word apply
 * unchanged within a part.
 */
export function redactSpoken<P extends SpokenPart>(parts: readonly P[], heard: number): P[] {
  const kept: P[] = []
  let start = 0
  for (const part of parts) {
    const end = start + part.text.length
    if (heard >= end) {
      kept.push(part)
    } else {
      kept.push({ ...part, text: redactUnheard(part.text, Math.max(0, heard - start)) })
      return kept
    }
    start = end + 1
  }
  return kept
}

/**
 * How far the voice has got into each part of a reply being spoken: through
 * the word it is saying, all of each part before it, and none of each part
 * after. `heard` is as for `redactSpoken`, though the voice reports it just
 * past the word sounding; one that lands inside a word is taken to the end of
 * it, so the word being said is always lit whole.
 */
export function playedLengths(parts: readonly SpokenPart[], heard: number): number[] {
  let start = 0
  return parts.map(part => {
    const at = Math.min(Math.max(0, heard - start), part.text.length)
    start += part.text.length + 1
    if (at === 0) return 0
    const rest = part.text.slice(at).search(/\s/)
    return /\S/.test(part.text[at - 1]) && rest !== 0 ? (rest < 0 ? part.text.length : at + rest) : at
  })
}

/**
 * How much of each part of a cut-off reply was heard: what the transcript
 * view leaves standing, striking out the rest. `heard` is as for
 * `redactSpoken`, and the word the voice was cut off in counts as unheard, as
 * there.
 */
export function heardLengths(parts: readonly SpokenPart[], heard: number): number[] {
  let start = 0
  return parts.map(part => {
    const at = Math.min(Math.max(0, heard - start), part.text.length)
    start += part.text.length + 1
    return at >= part.text.length ? at : interruptedWordStart(part.text, at)
  })
}
