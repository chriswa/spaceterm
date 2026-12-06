import { describe, it, expect } from 'vitest'
import type { NodeData, TerminalNodeData } from '../shared/state'
import { claudeTargets, resolveTarget, splitTrailingEnter, unescapeText } from './write-targets'

function terminal(id: string, fields: Partial<TerminalNodeData> = {}): TerminalNodeData {
  return {
    id,
    type: 'terminal',
    alive: true,
    sessionId: `s-${id}`,
    claudeSessionHistory: [],
    shellTitleHistory: [],
    name: id,
    ...fields,
  } as unknown as TerminalNodeData
}

function claude(id: string, fields: Partial<TerminalNodeData> = {}): TerminalNodeData {
  return terminal(id, { agentType: 'claude', ...fields })
}

function byId(...nodes: NodeData[]): Record<string, NodeData> {
  return Object.fromEntries(nodes.map((n) => [n.id, n]))
}

describe('unescapeText', () => {
  it('turns the escapes into the keys they name', () => {
    expect(unescapeText('/reload-plugins\\r')).toBe('/reload-plugins\r')
    expect(unescapeText('a\\nb\\tc\\e\\x03\\\\')).toBe('a\nb\tc\x1b\x03\\')
  })

  it('leaves plain text alone', () => {
    expect(unescapeText('hello world')).toBe('hello world')
  })

  it('refuses an escape it does not know rather than typing it literally', () => {
    expect(() => unescapeText('\\q')).toThrow(/unknown escape/)
    expect(() => unescapeText('\\xZZ')).toThrow(/unknown escape/)
    expect(() => unescapeText('oops\\')).toThrow(/lone backslash/)
  })
})

describe('splitTrailingEnter', () => {
  it('holds back a trailing Enter so it can be sent on its own', () => {
    expect(splitTrailingEnter('/reload-plugins\r')).toEqual({ body: '/reload-plugins', enter: true })
    expect(splitTrailingEnter('a\rb')).toEqual({ body: 'a\rb', enter: false })
    expect(splitTrailingEnter('\r')).toEqual({ body: '', enter: true })
  })
})

describe('claudeTargets', () => {
  it('picks live Claude surfaces, including ones from before agentType', () => {
    const nodes = byId(
      claude('a'),
      terminal('legacy', { claudeSessionHistory: [{} as TerminalNodeData['claudeSessionHistory'][number]] }),
      claude('dead', { alive: false }),
      terminal('codex', { agentType: 'codex' }),
      terminal('shell'),
      { id: 'md', type: 'markdown' } as unknown as NodeData,
    )
    expect(claudeTargets(nodes, []).map((t) => t.nodeId).sort()).toEqual(['a', 'legacy'])
  })

  it('drops excluded surfaces, named by surface or session id', () => {
    const nodes = byId(claude('a'), claude('b'), claude('c'))
    expect(claudeTargets(nodes, ['a', 's-c']).map((t) => t.nodeId)).toEqual(['b'])
  })
})

describe('resolveTarget', () => {
  const nodes = byId(claude('a', { sessionId: 's-reborn' as TerminalNodeData['sessionId'] }), claude('dead', { alive: false }), {
    id: 'md',
    type: 'markdown',
  } as unknown as NodeData)

  it('finds a terminal by surface id or by its current session id', () => {
    expect(resolveTarget(nodes, 'a')).toMatchObject({ nodeId: 'a', sessionId: 's-reborn' })
    expect(resolveTarget(nodes, 's-reborn')).toMatchObject({ nodeId: 'a', sessionId: 's-reborn' })
  })

  it('says why when there is nothing live to write to', () => {
    expect(resolveTarget(nodes, 'nope')).toMatch(/no surface or session/)
    expect(resolveTarget(nodes, 'dead')).toMatch(/not running/)
    expect(resolveTarget(nodes, 'md')).toMatch(/markdown card/)
  })
})
