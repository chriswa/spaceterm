import { describe, expect, it } from 'vitest'
import { parseAgentRef } from './agent-token'
import { CONTROL, isAction, isBlocking, isBookkeeping, isLookup, letsGo, NOTIFY_BODY_CHARS, parseReply, playedLengths, redactSpoken, renderSpeech, type Speaker } from './reply'

const KEVIN: Speaker = { name: 'Kevin', voice: 'am_michael' }
const resolveKevin = (handle: string): Speaker | undefined => handle === 'a1' ? KEVIN : undefined

describe('parseReply', () => {
  it('reads parts and tools', () => {
    const reply = parseReply('{"say":[{"from":"control","text":"Checking."}],"tools":[{"tool":"read","agent":"a1","search":"bananas"}]}')
    expect(reply.say).toEqual([{ from: CONTROL, text: 'Checking.' }])
    expect(reply.tools).toEqual([{ tool: 'read', agent: 'a1', search: 'bananas' }])
  })

  it('tolerates a code fence or preamble around the object', () => {
    expect(parseReply('Sure:\n```json\n{"say":[{"text":"Hi."}]}\n```').say).toEqual([{ from: CONTROL, text: 'Hi.' }])
  })

  it('reads restart_server, refresh_clients and install_phone_app, which take nothing', () => {
    const parsed = parseReply('{"say":[{"text":"Restarting."}],"tools":[{"tool":"restart_server"},{"tool":"refresh_clients"},{"tool":"install_phone_app","extra":1}]}')
    expect(parsed.tools).toEqual([{ tool: 'restart_server' }, { tool: 'refresh_clients' }, { tool: 'install_phone_app' }])
    expect(parsed.tools.every(letsGo)).toBe(true)
  })

  it('reads earwig\'s command line, as a lookup when it only looks and an action when it changes the music', () => {
    const actions = parseReply('{"say":[{"text":"Done."}],"tools":[{"tool":"earwig","args":" pause "},{"tool":"earwig","args":"volume 40"}]}').tools
    expect(actions).toEqual([{ tool: 'earwig', args: 'pause' }, { tool: 'earwig', args: 'volume 40' }])
    expect(actions.every(call => isAction(call) && !isBlocking(call) && !letsGo(call))).toBe(true)
    const lookups = parseReply('{"tools":[{"tool":"earwig","args":"--help"},{"tool":"earwig","args":"status"},{"tool":"earwig","args":"pause --help"},{"tool":"earwig"}]}').tools
    expect(lookups).toContainEqual({ tool: 'earwig', args: '' })
    expect(lookups.every(call => isLookup(call) && isBlocking(call))).toBe(true)
    expect(() => parseReply('{"tools":[{"tool":"earwig","args":["pause"]}]}')).toThrow('"earwig" takes its command line as one string in "args"')
  })

  it('reads device_volume: a lookup without "set", an action with a percentage', () => {
    const [read] = parseReply('{"tools":[{"tool":"device_volume"}]}').tools
    expect(read).toEqual({ tool: 'device_volume' })
    expect(isLookup(read) && isBlocking(read)).toBe(true)
    const sets = parseReply('{"say":[{"text":"Done."}],"tools":[{"tool":"device_volume","set":40.4},{"tool":"device_volume","set":"70%"}]}').tools
    expect(sets).toEqual([{ tool: 'device_volume', set: 40 }, { tool: 'device_volume', set: 70 }])
    expect(sets.every(call => isAction(call) && !isBlocking(call))).toBe(true)
    for (const bad of ['120', '-5', '"loud"']) {
      expect(() => parseReply(`{"tools":[{"tool":"device_volume","set":${bad}}]}`)).toThrow('a percentage from 0 to 100')
    }
  })

  it('reads agent_usage, a lookup that takes nothing', () => {
    const [call] = parseReply('{"tools":[{"tool":"agent_usage"}]}').tools
    expect(call).toEqual({ tool: 'agent_usage' })
    expect(isBlocking(call) && !isAction(call)).toBe(true)
  })

  it('reads current_time, a lookup that takes nothing', () => {
    const [call] = parseReply('{"tools":[{"tool":"current_time"}]}').tools
    expect(call).toEqual({ tool: 'current_time' })
    expect(isBlocking(call) && !isAction(call)).toBe(true)
  })

  it('refuses go_quiet, which is no longer a tool', () => {
    expect(() => parseReply('{"tools":[{"tool":"go_quiet"}]}')).toThrow('unknown tool "go_quiet"')
  })

  it('reads a call written among the parts as one in "tools", in the order written', () => {
    const parsed = parseReply('{"say":[{"from":"control","text":"Sent."},{"tool":"send","agent":"a1","message":"m"}],"tools":[{"tool":"monitor","agent":"a2"}]}')
    expect(parsed).toEqual({
      say: [{ from: CONTROL, text: 'Sent.' }],
      tools: [{ tool: 'send', agent: 'a1', message: 'm' }, { tool: 'monitor', agent: 'a2' }],
    })
  })

  it('treats missing say and tools as empty, and drops blank parts', () => {
    expect(parseReply('{"say":[{"from":"control","text":"  "}]}')).toEqual({ say: [], tools: [] })
  })

  it('rejects what it cannot use, with a reason', () => {
    expect(() => parseReply('no json here')).toThrow(/JSON object/)
    expect(() => parseReply('{"tools":[{"tool":"launch","agent":"a1"}]}')).toThrow(/unknown tool/)
    expect(() => parseReply('{"tools":[{"tool":"ask_agent","agent":"a1"}]}')).toThrow(/question/)
    expect(() => parseReply('{"tools":[{"tool":"read"}]}')).toThrow(/agent/)
  })

  it('answers a guessed tool with the real ones, not with the fields the guess lacks', () => {
    // The guesses Control made with no instructions to go on.
    expect(() => parseReply('{"tools":[{"name":"send_to_agent","input":{"agent":"a1","message":"hi"}}]}')).toThrow(/"tool" name, one of: [^]*\bsend\b/)
    expect(() => parseReply('{"tools":[{"tool":"Bash","input":{"command":"ls"}}]}')).toThrow(/unknown tool "Bash"; the tools are: [^]*\bspawn\b/)
    expect(() => parseReply('{"tools":[{"tool":"send","input":{"agent":"a1","message":"hi"}}]}')).toThrow(/beside "tool", not under "input"/)
  })

  it('takes an agent token, braces and all, wherever an agent goes', () => {
    const reply = parseReply('{"say":[{"from":"{Kevin:a1}","text":"Hi."}],"tools":[{"tool":"send","agent":"{Kevin:a1}","message":"m"},{"tool":"force_user_camera","target":"{a1}"}]}')
    expect(reply.say).toEqual([{ from: 'Kevin:a1', text: 'Hi.' }])
    expect(reply.tools).toEqual([{ tool: 'send', agent: 'Kevin:a1', message: 'm' }, { tool: 'force_user_camera', target: 'a1' }])
  })

  it('reads unarchive_agent, which takes an agent like archive_agent', () => {
    expect(parseReply('{"tools":[{"tool":"unarchive_agent","agent":"{Kevin:a1}"}]}').tools).toEqual([{ tool: 'unarchive_agent', agent: 'Kevin:a1' }])
    expect(() => parseReply('{"tools":[{"tool":"unarchive_agent"}]}')).toThrow('tool "unarchive_agent" needs an "agent"')
  })

  it('reads a name given in spawn, which needs a gender with it', () => {
    const spawn = (extra: string): string => `{"tools":[{"tool":"spawn","under":"node-x","title":"t","prompt":"p"${extra}}]}`
    expect(parseReply(spawn('')).tools).toEqual([{ tool: 'spawn', under: 'node-x', title: 't', prompt: 'p' }])
    expect(parseReply(spawn(',"name":"Bob","gender":"masculine"')).tools)
      .toEqual([{ tool: 'spawn', under: 'node-x', title: 't', prompt: 'p', name: { name: 'Bob', gender: 'masculine' } }])
    expect(() => parseReply(spawn(',"name":"Bob"'))).toThrow('"spawn" with a "name" needs a "gender" for it, "masculine" or "feminine"')
    expect(() => parseReply(spawn(',"name":"Bob","gender":"male"'))).toThrow(/"masculine" or "feminine"/)
    expect(() => parseReply(spawn(',"gender":"feminine"'))).toThrow('"spawn" has a "gender" but no "name"')
  })

  it('reads spawn under a handle written as list_nodes shows it', () => {
    const tools = parseReply('{"tools":[{"tool":"spawn","under":"[node-x]","title":"t","prompt":"p"}]}').tools
    expect(tools).toEqual([{ tool: 'spawn', under: 'node-x', title: 't', prompt: 'p' }])
    expect(() => parseReply('{"tools":[{"tool":"spawn","directory":"node-x","title":"t","prompt":"p"}]}')).toThrow('"spawn" needs an "under"')
  })

  it('reads list_nodes, defaulting to directories and titles, and refuses a filter it does not know', () => {
    expect(parseReply('{"tools":[{"tool":"list_nodes"}]}').tools).toEqual([{ tool: 'list_nodes', show: 'directories and titles' }])
    expect(parseReply('{"tools":[{"tool":"list_nodes","show":"Titles"}]}').tools).toEqual([{ tool: 'list_nodes', show: 'titles' }])
    expect(() => parseReply('{"tools":[{"tool":"list_nodes","show":"notes"}]}')).toThrow(/"list_nodes" takes "show" as one of: "directories", "titles"/)
  })

  it('reads rename_agent: a title, a name with its gender, or both', () => {
    const rename = (extra: string): string => `{"tools":[{"tool":"rename_agent","agent":"{Kevin:a1}"${extra}}]}`
    expect(parseReply(rename(',"title":"water sim"')).tools).toEqual([{ tool: 'rename_agent', agent: 'Kevin:a1', title: 'water sim' }])
    expect(parseReply(rename(',"name":"Ruth","gender":"feminine"')).tools)
      .toEqual([{ tool: 'rename_agent', agent: 'Kevin:a1', name: { name: 'Ruth', gender: 'feminine' } }])
    expect(parseReply(rename(',"title":"t","name":"Ruth","gender":"feminine"')).tools)
      .toEqual([{ tool: 'rename_agent', agent: 'Kevin:a1', title: 't', name: { name: 'Ruth', gender: 'feminine' } }])
    expect(() => parseReply(rename(''))).toThrow('"rename_agent" needs a "title", a "name", or both')
    expect(() => parseReply(rename(',"name":"Ruth"'))).toThrow(/needs a "gender"/)
    expect(() => parseReply('{"tools":[{"tool":"rename_agent","title":"t"}]}')).toThrow('tool "rename_agent" needs an "agent"')
  })

  it('only read blocks the turn', () => {
    expect(isBlocking({ tool: 'read', agent: 'a1' })).toBe(true)
    expect(isBlocking({ tool: 'monitor', agent: 'a1' })).toBe(false)
    expect(isBlocking({ tool: 'ask_agent', agent: 'a1', question: 'q' })).toBe(false)
  })
})

describe('renderSpeech', () => {
  it('names placeholders and introduces an agent in its own voice', () => {
    const parts = renderSpeech([
      { from: CONTROL, text: '{a1} is on the water simulation.' },
      { from: 'a1', text: 'The solver is done.' },
    ], resolveKevin, 'af_heart')
    expect(parts).toEqual([
      { text: 'Kevin is on the water simulation.', voice: 'af_heart' },
      { text: 'Kevin here. The solver is done.', voice: 'am_michael' },
    ])
  })

  it('introduces an agent once when it is quoted twice in a row, and again after someone else speaks', () => {
    const parts = renderSpeech([
      { from: 'a1', text: 'First.' },
      { from: 'a1', text: 'Second.' },
      { from: CONTROL, text: 'Meanwhile.' },
      { from: 'a1', text: 'Third.' },
    ], resolveKevin, 'af_heart')
    expect(parts.map(part => part.text)).toEqual(['Kevin here. First.', 'Second.', 'Meanwhile.', 'Kevin here. Third.'])
  })

  it('does not introduce an agent twice when the model wrote the introduction itself', () => {
    const [part] = renderSpeech([{ from: 'a1', text: 'Kevin here. Done.' }], resolveKevin, 'af_heart')
    expect(part.text).toBe('Kevin here. Done.')
  })

  it('never lends an agent voice to a part from an unknown handle', () => {
    const [part] = renderSpeech([{ from: 'zz', text: 'Hello.' }], resolveKevin, 'af_heart')
    expect(part.voice).toBe('af_heart')
    expect(part.text).toBe('Hello.')
  })

  it('speaks an unresolvable placeholder as "an agent", not as its handle', () => {
    const [part] = renderSpeech([{ from: CONTROL, text: '{zz} stopped.' }], resolveKevin, 'af_heart')
    expect(part.text).toBe('an agent stopped.')
  })
})

describe('renderSpeech: each agent named once', () => {
  const AGENTS: Record<string, Speaker> = {
    'royal-anchor': { name: 'Naomi', voice: 'af_kore' },
    'keen-iguana': { name: 'Tessa', voice: 'bf_emma' },
    'swift-hammer': KEVIN,
  }
  // As the receptionist resolves: the handle decides, whatever name is written in front of it.
  const resolve = (ref: string): Speaker | undefined => AGENTS[parseAgentRef(ref).key]
    ?? Object.values(AGENTS).find(agent => agent.name.toLowerCase() === ref.toLowerCase())
  const speak = (text: string): string => renderSpeech([{ from: CONTROL, text }], resolve, 'af_heart')[0].text

  it('speaks a full token as the name alone, and a stale name in it as the real one', () => {
    expect(speak('{Naomi:royal-anchor} looked into it.')).toBe('Naomi looked into it.')
    expect(speak('{Nora:royal-anchor} looked into it.')).toBe('Naomi looked into it.')
    expect(speak('{Naomi} and {royal-anchor} are one agent.')).toBe('Naomi and Naomi are one agent.')
  })

  // Each of these was spoken in Control's own voice with the name twice (Control's transcript, 2026-10-04).
  it.each([
    ['{royal-anchor}, Naomi, looked into the Voice Operator death when you tapped white.', 'Naomi looked into the Voice Operator death when you tapped white.'],
    ['Next for {keen-iguana}, Tessa, is finishing the self-interruption wiring.', 'Next for Tessa is finishing the self-interruption wiring.'],
    ["I'm fairly sure that other agent is {royal-anchor}, Naomi, the one fixing the Control button.", "I'm fairly sure that other agent is Naomi the one fixing the Control button."],
  ])('drops the name written beside a token as an aside: %s', (written, heard) => {
    expect(speak(written)).toBe(heard)
  })

  it.each([
    ['{Naomi:royal-anchor}, Naomi, looked into it.', 'Naomi looked into it.'],
    ['Kevin {swift-hammer} finished.', 'Kevin finished.'],
    ['Kevin, {swift-hammer}, finished.', 'Kevin finished.'],
    ['{swift-hammer} Kevin finished.', 'Kevin finished.'],
    ['{swift-hammer}, Kevin.', 'Kevin.'],
    ['{swift-hammer} kevin finished.', 'Kevin finished.'],
    ["{royal-anchor}, Naomi's fix is in.", "Naomi's fix is in."],
    ['{Kevin} {swift-hammer} finished.', 'Kevin finished.'],
    // A comma that was not setting the name off stays: it belongs to the sentence.
    ['{swift-hammer} Kevin, then Tessa.', 'Kevin, then Tessa.'],
  ])('collapses the same name repeated beside a token: %s', (written, heard) => {
    expect(speak(written)).toBe(heard)
  })

  it.each([
    ['{swift-hammer}, Tessa and Naomi are done.', 'Kevin, Tessa and Naomi are done.'],
    ['{swift-hammer}, {keen-iguana} and {royal-anchor} are done.', 'Kevin, Tessa and Naomi are done.'],
    ['{swift-hammer} finished, so Kevin can rest.', 'Kevin finished, so Kevin can rest.'],
    ['{swift-hammer} told Kevinson.', 'Kevin told Kevinson.'],
    ['Ask {swift-hammer} what Kevin meant.', 'Ask Kevin what Kevin meant.'],
    ['{unknown-agent}, Kevin, is here.', 'an agent, Kevin, is here.'],
  ])('leaves anything else beside a token as written: %s', (written, heard) => {
    expect(speak(written)).toBe(heard)
  })

  it('collapses in an agent\'s own part too, after its introduction', () => {
    const [part] = renderSpeech([{ from: 'Kevin:swift-hammer', text: 'I asked {keen-iguana}, Tessa, about it.' }], resolve, 'af_heart')
    expect(part.text).toBe('Kevin here. I asked Tessa about it.')
  })
})

describe('redactSpoken', () => {
  const parts = [
    { text: 'Kevin is done.', voice: 'af_heart' },
    { text: 'Kevin here. The solver works now.', voice: 'am_michael' },
  ]

  it('keeps everything when all of it was heard', () => {
    expect(redactSpoken(parts, 1_000)).toEqual(parts)
  })

  it('offsets into the single-space join, cutting inside the second part', () => {
    const intoSecond = parts[0].text.length + 1 + 'Kevin here. The sol'.length
    const kept = redactSpoken(parts, intoSecond)
    expect(kept).toHaveLength(2)
    expect(kept[0]).toEqual(parts[0])
    expect(kept[1].text).toBe('Kevin here. The *INTERRUPTED*')
  })

  it('drops parts after the cut entirely', () => {
    const kept = redactSpoken(parts, 6)
    expect(kept).toHaveLength(1)
    expect(kept[0].text).toMatch(/INTERRUPTED/)
  })
})

describe('playedLengths', () => {
  const parts = [{ text: 'Kevin is done.' }, { text: 'Kevin here. The solver works.' }, { text: 'Ada here.' }]
  const second = parts[0].text.length + 1

  it('runs through the word being said, and leaves the parts not yet reached at none', () => {
    expect(playedLengths(parts, second + 'Kevin'.length)).toEqual([14, 5, 0])
    expect(playedLengths(parts, second + 'Kevin here. The so'.length)).toEqual([14, 'Kevin here. The solver'.length, 0])
  })

  it('lights nothing before the voice starts', () => {
    expect(playedLengths(parts, 0)).toEqual([0, 0, 0])
  })
})

describe('parseReply: Claude Code\'s scheduling tools', () => {
  it('takes CronCreate, CronList and CronDelete under their own names and fields, recurring by default', () => {
    const { tools } = parseReply(JSON.stringify({
      say: [],
      tools: [
        { tool: 'CronCreate', cron: ' 30 14 23 11 * ', prompt: 'Remind the user to check the deploy.', recurring: false, durable: true },
        { tool: 'CronCreate', cron: '0 9 * * 1-5', prompt: 'Morning check.' },
        { tool: 'CronList' },
        { tool: 'CronDelete', id: 'a1b2c3d4' },
      ],
    }))
    expect(tools).toEqual([
      { tool: 'CronCreate', cron: '30 14 23 11 *', prompt: 'Remind the user to check the deploy.', recurring: false },
      { tool: 'CronCreate', cron: '0 9 * * 1-5', prompt: 'Morning check.', recurring: true },
      { tool: 'CronList' },
      { tool: 'CronDelete', id: 'a1b2c3d4' },
    ])
    const [create, , list, del] = tools
    // Created and deleted with a confirmation from their result; listed silently.
    expect(isAction(create) && isBlocking(create)).toBe(true)
    expect(isAction(del) && isBlocking(del)).toBe(true)
    expect(isLookup(list) && isBlocking(list)).toBe(true)
  })

  it('says what a scheduling call is missing', () => {
    expect(() => parseReply('{"tools": [{"tool": "CronCreate", "prompt": "x"}]}')).toThrow('"CronCreate" needs a "cron"')
    expect(() => parseReply('{"tools": [{"tool": "CronCreate", "cron": "* * * * *", "prompt": "x", "recurring": "no"}]}')).toThrow('"recurring" as true or false')
    expect(() => parseReply('{"tools": [{"tool": "CronDelete"}]}')).toThrow('"CronDelete" needs the "id"')
  })
})

describe('parseReply: notify_user', () => {
  it('takes the agents\' notify_user, with its body, as an action that waits for nothing', () => {
    const [call] = parseReply('{"tools": [{"tool": "notify_user", "body": " Time to leave. "}]}').tools
    expect(call).toEqual({ tool: 'notify_user', body: 'Time to leave.' })
    expect(isAction(call) && !isBlocking(call) && !isLookup(call)).toBe(true)
  })

  it('needs a body short enough to read at a glance', () => {
    expect(() => parseReply('{"tools": [{"tool": "notify_user"}]}')).toThrow('"notify_user" needs a "body"')
    expect(() => parseReply(JSON.stringify({ tools: [{ tool: 'notify_user', body: 'x'.repeat(NOTIFY_BODY_CHARS + 1) }] }))).toThrow(`at most ${NOTIFY_BODY_CHARS} characters`)
  })
})

describe('parseReply: keeping the backlog', () => {
  const tool = (call: object) => parseReply(JSON.stringify({ tools: [call] })).tools[0]

  it('takes ids as the backlog lists them, forgiving brackets, case, one id, and repeats', () => {
    expect(tool({ tool: 'backlog_done', ids: ['b3', '[B4]', 'b3'] })).toEqual({ tool: 'backlog_done', ids: ['b3', 'b4'] })
    expect(tool({ tool: 'backlog_later', id: 'b2' })).toEqual({ tool: 'backlog_later', ids: ['b2'] })
    expect(tool({ tool: 'backlog_tell', ids: 'b7' })).toEqual({ tool: 'backlog_tell', ids: ['b7'] })
    expect(tool({ tool: 'backlog_add', item: ' Kevin is blocked again. ', id: 'b3' })).toEqual({ tool: 'backlog_add', item: 'Kevin is blocked again.', id: 'b3' })
  })

  it('refuses an id that is not one, and backlog_next with anything to go on', () => {
    expect(() => tool({ tool: 'backlog_done', ids: ['Kevin'] })).toThrow('"ids", a list of backlog ids')
    expect(() => tool({ tool: 'backlog_done' })).toThrow('"ids", a list of backlog ids')
    expect(() => tool({ tool: 'backlog_add', item: 'x', id: 3 })).toThrow('"id" of backlog ids')
    expect(() => tool({ tool: 'backlog_next', about: "Kevin's water simulation" })).toThrow('use backlog_tell')
  })

  it('keeps the backlog as bookkeeping, done at once and costing no step', () => {
    for (const name of ['backlog_add', 'backlog_done', 'backlog_later', 'backlog_tell']) {
      const call = tool(name === 'backlog_add' ? { tool: name, item: 'x' } : { tool: name, ids: ['b1'] })
      expect(isBookkeeping(call)).toBe(true)
      expect(isBlocking(call)).toBe(false)
      expect(isAction(call)).toBe(false)
    }
  })
})
