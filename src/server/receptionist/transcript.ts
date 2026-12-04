import type { NodeId } from '../../shared/ids'
import type { ControlTraceKind, ControlTranscriptEntry } from '../../shared/protocol'
import { AGENT_TOKEN, parseAgentRef } from './agent-token'
import { splitTurnBody } from './prompt'
import { CONTROL } from './reply'

/**
 * Control's transcript view, read from the full record — the conversation as
 * it happened, which the session's compaction never touches. The view loads
 * it a page at a time from the newest end, so the record is read backwards
 * from a byte offset rather than whole.
 */

/**
 * Who the handles in the record stand for. `nameOf`: `Kevin` for
 * `amber-otter`, when the record wrote the handle alone (see `HandleNames`).
 * `nodeOf`: the agent's node, live or archived, so the view can take the user
 * to it.
 */
export interface Speakers {
  nameOf(handle: string): string | undefined
  nodeOf(handle: string): NodeId | undefined
}

const NO_SPEAKERS: Speakers = { nameOf: () => undefined, nodeOf: () => undefined }

/** Every kind of activity entry; a line of any other is one this build cannot draw, and is skipped. */
const TRACE_KINDS: ReadonlySet<ControlTraceKind> = new Set<ControlTraceKind>([
  'events', 'requeued', 'backlog-add', 'backlog-take', 'backlog-back', 'backlog-done', 'backlog-dropped', 'backlog-wait',
  'watch', 'fired', 'unwatch', 'unspoken', 'cut-in', 'stopped', 'resumed', 'failed', 'compacted', 'mark-read', 'server',
])

/** The record, as bytes. A seam so tests need no file. */
export interface RecordFile {
  size(): number
  read(start: number, length: number): Buffer
}

const CHUNK_BYTES = 64 * 1024
const NEWLINE = 0x0a

/**
 * Up to `count` entries ending before byte `before` (the end of the record
 * when undefined), oldest first. `more` when the record goes back further.
 */
export function transcriptPage(file: RecordFile, before: number | undefined, count: number, speakers: Speakers = NO_SPEAKERS): { entries: ControlTranscriptEntry[]; more: boolean } {
  const end = Math.min(before ?? Infinity, file.size())
  let start = end
  let bytes = Buffer.alloc(0)
  let entries: ControlTranscriptEntry[] = []
  while (start > 0 && entries.length < count) {
    const from = Math.max(0, start - CHUNK_BYTES)
    bytes = Buffer.concat([file.read(from, start - from), bytes])
    start = from
    entries = parseRecordBytes(bytes, start, speakers)
  }
  const page = entries.slice(-count)
  return { entries: page, more: page.length > 0 && page[0].offset > 0 }
}

/** Every whole line of `bytes`, which start at `base` in the record. A line cut off at the front is skipped. */
export function parseRecordBytes(bytes: Buffer, base: number, speakers: Speakers = NO_SPEAKERS): ControlTranscriptEntry[] {
  const entries: ControlTranscriptEntry[] = []
  let at = 0
  if (base > 0) {
    // Whole only if the byte before it ends a line: the previous chunk's last byte, unseen here.
    const newline = bytes.indexOf(NEWLINE)
    if (newline < 0) return entries
    at = newline + 1
  }
  while (at < bytes.length) {
    const newline = bytes.indexOf(NEWLINE, at)
    const stop = newline < 0 ? bytes.length : newline
    const entry = parseRecordLine(bytes.toString('utf8', at, stop), base + at, speakers)
    if (entry) entries.push(entry)
    at = stop + 1
  }
  return entries
}

/** One line of the record, as the view shows it; undefined for anything it cannot read. */
export function parseRecordLine(line: string, offset: number, speakers: Speakers = NO_SPEAKERS): ControlTranscriptEntry | undefined {
  let raw: {
    timestamp?: unknown; role?: unknown; content?: unknown; heard?: { of?: unknown; parts?: unknown; unread?: unknown }; notDone?: unknown
    trace?: { what?: unknown; text?: unknown; detail?: unknown }
    consumed?: { of?: unknown; part?: unknown; from?: unknown; to?: unknown; how?: unknown }
    delivery?: unknown
    images?: { from?: unknown; images?: unknown; summary?: unknown }
  }
  try { raw = JSON.parse(line) } catch { return undefined }
  const base = { offset, timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : '' }
  const heard = raw.heard
  if (heard && typeof heard.of === 'number' && Array.isArray(heard.parts) && heard.parts.every(n => typeof n === 'number')) {
    return { ...base, kind: 'heard', of: heard.of, parts: heard.parts as number[], ...(heard.unread === true ? { unread: true as const } : {}) }
  }
  const consumed = raw.consumed
  if (consumed && typeof consumed.of === 'number' && typeof consumed.part === 'number' && typeof consumed.from === 'number' &&
    typeof consumed.to === 'number' && (consumed.how === 'read' || consumed.how === 'replayed' || consumed.how === 'summary' || consumed.how === 'aloud')) {
    return { ...base, kind: 'consumed', of: consumed.of, part: consumed.part, from: consumed.from, to: consumed.to, how: consumed.how }
  }
  const trace = raw.trace
  if (trace && TRACE_KINDS.has(trace.what as ControlTraceKind) && typeof trace.text === 'string') {
    return {
      ...base, kind: 'trace', what: trace.what as ControlTraceKind, text: readable(trace.text, speakers),
      ...(typeof trace.detail === 'string' && trace.detail ? { detail: readable(trace.detail, speakers) } : {}),
    }
  }
  const images = raw.images
  if (images && typeof images.from === 'string' && Array.isArray(images.images)) {
    const shown = images.images.flatMap((image: { id?: unknown; caption?: unknown }) =>
      typeof image?.id === 'string' ? [{ id: image.id, ...(typeof image.caption === 'string' && image.caption ? { caption: image.caption } : {}) }] : [])
    const nodeId = speakers.nodeOf(parseAgentRef(images.from).key)
    return {
      ...base, kind: 'images', from: speaker(images.from, speakers), ...(nodeId ? { nodeId } : {}), images: shown,
      ...(typeof images.summary === 'string' && images.summary ? { summary: images.summary } : {}),
    }
  }
  if (typeof raw.notDone === 'string') return { ...base, kind: 'log', text: readable(raw.notDone, speakers), notDone: true }
  if (typeof raw.content !== 'string' || (raw.role !== 'user' && raw.role !== 'assistant')) return undefined
  if (raw.role === 'user') {
    const split = splitTurnBody(raw.content)
    // Every user message on record is a turn the user spoke in; anything else is shown whole.
    return split ? { ...base, kind: 'user', text: split.heard, ...(split.context ? { context: readable(split.context, speakers) } : {}) }
      : { ...base, kind: 'user', text: raw.content }
  }
  const parts = replyParts(raw.content, speakers)
  return parts ? { ...base, kind: 'reply', parts, ...(raw.delivery === 'text' ? { delivery: 'text' as const } : {}) }
    : { ...base, kind: 'log', text: readable(raw.content, speakers) }
}

/**
 * Part `part` of a reply line as it was said, for a replay: the words, the
 * "Kevin here." they were spoken with in front of them (or nothing), and the
 * voice they were spoken in. Replies now keep the introduction in their words;
 * `intros` is how replies recorded before that kept it apart. `from`: who
 * said it, as the model wrote it. Undefined for a line that is not a reply,
 * or one recorded before replies kept their voices.
 */
export function spokenPart(line: string, part: number): { intro: string; text: string; voice: string; from: string } | undefined {
  let raw: { role?: unknown; content?: unknown; voices?: unknown; intros?: unknown }
  try { raw = JSON.parse(line) } catch { return undefined }
  if (raw.role !== 'assistant' || typeof raw.content !== 'string' || !Array.isArray(raw.voices)) return undefined
  const voice = raw.voices[part]
  const intro = Array.isArray(raw.intros) && typeof raw.intros[part] === 'string' ? raw.intros[part] as string : ''
  let say: unknown
  try { say = (JSON.parse(raw.content) as { say?: unknown }).say } catch { return undefined }
  const said = Array.isArray(say) ? say[part] as { text?: unknown; from?: unknown } | undefined : undefined
  const text = said?.text
  const from = typeof said?.from === 'string' ? said.from : CONTROL
  return typeof voice === 'string' && typeof text === 'string' ? { intro, text, voice, from } : undefined
}

/**
 * A stored reply (`{"say":[{from,text}]}`), or undefined when the content is
 * not one — a log line. A part an agent spoke carries its node, when known.
 */
function replyParts(content: string, speakers: Speakers): Array<{ from: string; text: string; nodeId?: NodeId }> | undefined {
  if (!content.startsWith('{')) return undefined
  let parsed: { say?: unknown }
  try { parsed = JSON.parse(content) } catch { return undefined }
  if (!Array.isArray(parsed.say)) return undefined
  return parsed.say.flatMap((part: { from?: unknown; text?: unknown }) => {
    if (typeof part?.text !== 'string') return []
    const from = typeof part.from === 'string' ? part.from : CONTROL
    const nodeId = from === CONTROL ? undefined : speakers.nodeOf(parseAgentRef(from).key)
    return [{ from: speaker(from, speakers), text: readable(part.text, speakers), ...(nodeId ? { nodeId } : {}) }]
  })
}

/**
 * "control" as Control, `Kevin:amber-otter` as Kevin, and a bare handle as
 * whoever `speakers` says it is — itself only when nobody knows.
 */
function speaker(from: string, speakers: Speakers): string {
  if (from === CONTROL) return 'Control'
  const ref = parseAgentRef(from)
  return ref.name || speakers.nameOf(ref.key) || ref.key
}

/** Agent tokens as the names they carry: `{Kevin:amber-otter}` reads "Kevin". */
function readable(text: string, speakers: Speakers): string {
  return text.replace(AGENT_TOKEN, (_, inside: string) => speaker(inside, speakers))
}
