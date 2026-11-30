import { createServer, type Server } from 'http'
import { afterEach, describe, expect, it } from 'vitest'
import { commandKind, Earwig, overallHelp, statusText, type EarwigDeps, type NowPlaying } from './index'

/** A stand-in Earwig relay: records each /cmd body and answers with `answer`. */
async function fakeRelay(answer: (body: Record<string, unknown>) => { status: number; json: unknown } = () => ({ status: 200, json: { ok: true } })) {
  const bodies: Array<{ auth?: string; body: Record<string, unknown> }> = []
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => { raw += c.toString() })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      bodies.push({ auth: req.headers.authorization, body })
      const a = answer(body)
      res.writeHead(a.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(a.json))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}`, bodies, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

function deps(over: Partial<EarwigDeps> = {}): EarwigDeps {
  return {
    fetch: (...args) => fetch(...args),
    token: () => 'sekrit',
    nowPlaying: async () => ({}),
    ...over,
  }
}

const closers: Array<() => Promise<void>> = []
afterEach(async () => { for (const c of closers.splice(0)) await c() })

describe('Earwig', () => {
  it('sends each music command to /cmd with the token, and says what it did', async () => {
    const relay = await fakeRelay()
    closers.push(relay.close)
    const earwig = new Earwig(deps(), relay.url)
    expect(await earwig.run('pause')).toBe('Paused')
    expect(await earwig.run('next')).toBe('Skipped to the next song')
    expect(await earwig.run('dislike')).toBe('Disliked and skipped the song')
    expect(await earwig.run('volume 40.4')).toBe("Earwig's volume is now 40%")
    expect(relay.bodies.map((b) => b.body)).toEqual([{ cmd: 'pause' }, { cmd: 'next' }, { cmd: 'dislike' }, { cmd: 'volume', volume: 40 }])
    expect(relay.bodies.every((b) => b.auth === 'Bearer sekrit')).toBe(true)
  })

  it('answers help, unknown commands and bad volumes without calling Earwig', async () => {
    const relay = await fakeRelay()
    closers.push(relay.close)
    const earwig = new Earwig(deps(), relay.url)
    expect(await earwig.run('')).toBe(overallHelp())
    expect(await earwig.run('--help')).toBe(overallHelp())
    expect(await earwig.run('shuffle')).toContain('there is no "shuffle" command')
    expect(await earwig.run('volume loud')).toContain('volume needs one percentage from 0 to 100')
    expect(await earwig.run('pause --on phone')).toContain('pause has no --on option')
    expect(relay.bodies).toHaveLength(0)
  })

  it('has no command that moves the music between devices', () => {
    expect(overallHelp()).not.toMatch(/play_here|--on/)
  })

  it('passes on what Earwig refuses, and says when Earwig is not running', async () => {
    const relay = await fakeRelay(() => ({ status: 200, json: { ok: false, error: 'nothing to skip' } }))
    closers.push(relay.close)
    expect(await new Earwig(deps(), relay.url).run('next')).toBe('earwig next failed: nothing to skip')
    // A port nothing listens on.
    expect(await new Earwig(deps(), 'http://127.0.0.1:9').run('play')).toContain("Earwig isn't running on the Mac")
    expect(await new Earwig(deps({ token: () => { throw new Error('ENOENT') } }), relay.url).run('play')).toContain('no relay token')
  })

  it('reads status from /events, with the token in the WebSocket URL', async () => {
    let asked = ''
    const np: NowPlaying = { title: 'Plaza', artists: ['Lyst'], position_ms: 62_000, duration_ms: 220_000, is_playing: false, output: 'mac', volume: 60, liked: true }
    const earwig = new Earwig(deps({ nowPlaying: async (url) => { asked = url; return np } }), 'http://127.0.0.1:47900')
    expect(await earwig.run('status')).toBe('Paused on the Mac: "Plaza" by Lyst, 1:02 of 3:40, liked, Earwig volume 60%')
    expect(asked).toBe('ws://127.0.0.1:47900/events?token=sekrit')
  })

  it('says when nothing is loaded', () => {
    expect(statusText({ output: 'phone' })).toBe('Nothing is loaded in Earwig; its music is set to play on the phone.')
  })

  it('calls status and help lookups and the rest actions', () => {
    for (const args of ['status', '--help', '', 'pause --help', 'nonsense']) expect(commandKind(args)).toBe('lookup')
    for (const args of ['play', 'pause', 'next', 'previous', 'like', 'dislike', 'volume 40']) expect(commandKind(args)).toBe('action')
  })
})
