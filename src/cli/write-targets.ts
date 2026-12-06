/**
 * The pure half of `spaceterm-cli write`: turning its arguments into bytes,
 * and the server's node map into the sessions to write them to.
 */

import type { NodeData, TerminalNodeData } from '../shared/state'
import type { PtySessionId } from '../shared/ids'
import { isAgentSurface } from '../shared/node-utils'
import { agentTypeOrDefault } from '../shared/agent-type'
import { agentSurfaceTitle } from '../server/agent-search'

export interface WriteTarget {
  nodeId: string
  sessionId: PtySessionId
  title: string
}

const ESCAPES: Record<string, string> = {
  r: '\r',
  n: '\n',
  t: '\t',
  e: '\x1b',
  '\\': '\\',
}

/**
 * Backslash escapes as a shell user expects them inside single quotes:
 * `\r` (Enter), `\n`, `\t`, `\e` (Escape), `\xHH`, `\\`. An unknown escape is
 * refused, so a typo cannot reach a terminal as literal text.
 */
export function unescapeText(text: string): string {
  return text.replace(/\\(x[0-9a-fA-F]{2}|[\s\S])?/g, (whole, code: string | undefined) => {
    if (code === undefined) throw new Error('text ends in a lone backslash')
    if (code.startsWith('x') && code.length === 3) return String.fromCharCode(parseInt(code.slice(1), 16))
    const char = ESCAPES[code]
    if (char === undefined) throw new Error(`unknown escape ${whole} (known: \\r \\n \\t \\e \\xHH \\\\)`)
    return char
  })
}

/**
 * The writes to send, in order. A trailing Enter goes as its own write after a
 * pause: Claude Code's prompt takes `text\r` arriving in one read as typed
 * text with a newline in it, not as a submit.
 */
export function splitTrailingEnter(data: string): { body: string; enter: boolean } {
  return data.endsWith('\r') ? { body: data.slice(0, -1), enter: true } : { body: data, enter: false }
}

function toTarget(node: TerminalNodeData): WriteTarget {
  return { nodeId: node.id, sessionId: node.sessionId, title: agentSurfaceTitle(node) }
}

/** A live surface whose PTY runs Claude Code (an agent surface's PTY root is the agent CLI). */
export function isLiveClaudeSurface(node: NodeData): node is TerminalNodeData {
  return isAgentSurface(node) && node.alive && agentTypeOrDefault(node.agentType) === 'claude'
}

/** Every live Claude surface not named in `exclude` (by surface or session id). */
export function claudeTargets(nodes: Record<string, NodeData>, exclude: readonly string[]): WriteTarget[] {
  const skip = new Set(exclude)
  return Object.values(nodes)
    .filter(isLiveClaudeSurface)
    .filter((node) => !skip.has(node.id) && !skip.has(node.sessionId))
    .map(toTarget)
}

/** The live terminal a surface id or PTY session id names, or why there is none. */
export function resolveTarget(nodes: Record<string, NodeData>, id: string): WriteTarget | string {
  const node = nodes[id] ?? Object.values(nodes).find((n) => n.type === 'terminal' && n.sessionId === id)
  if (!node) return `no surface or session ${id}`
  if (node.type !== 'terminal') return `${id} is a ${node.type} card, not a terminal`
  if (!node.alive) return `${id} is not running`
  return toTarget(node)
}
