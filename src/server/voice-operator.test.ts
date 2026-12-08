import { describe, it, expect } from 'vitest'
import { VoiceOperator, joinSpeechParts, speechPartStarts } from './voice-operator'

/** A Voice Operator whose every request is recorded and accepted. */
function recording() {
  const bodies: unknown[] = []
  const vo = new VoiceOperator({
    readDiscovery: () => ({ port: 8123 }),
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ id: 'job-1', state: 'in_progress' }), { status: 202 })
    },
  })
  return { vo, bodies }
}

describe('VoiceOperator.speak', () => {
  it('sends plain text as the single-voice API always has, naming Spaceterm for its cut-ins', async () => {
    const { vo, bodies } = recording()
    await vo.speak('Hello.', 'af_bella')
    await vo.speak('Hello.')
    expect(bodies).toEqual([
      { text: 'Hello.', voice: 'af_bella', client: 'spaceterm', device: '@user' },
      { text: 'Hello.', client: 'spaceterm', device: '@user' },
    ])
  })

  it('speaks to the user wherever Voice Operator says they are, and on the Mac to a Voice Operator that does not know where', async () => {
    const bodies: unknown[] = []
    const vo = new VoiceOperator({
      readDiscovery: () => ({ port: 8123 }),
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { device?: string }
        bodies.push(body)
        return body.device === '@user'
          ? new Response(JSON.stringify({ error: 'unknown_device' }), { status: 404 })
          : new Response(JSON.stringify({ id: 'job-1', state: 'in_progress' }), { status: 202 })
      },
    })
    const response = await vo.speak('Hello.')
    expect(response?.status).toBe(202)
    expect(bodies).toEqual([{ text: 'Hello.', client: 'spaceterm', device: '@user' }, { text: 'Hello.', client: 'spaceterm' }])
  })

  it('sends parts, each unvoiced part taking the request voice', async () => {
    const { vo, bodies } = recording()
    await vo.speak([{ text: 'One.', voice: 'af_bella' }, { text: 'Two.' }], 'am_adam')
    await vo.speak([{ text: 'Three.' }])
    expect(bodies).toEqual([
      { parts: [{ text: 'One.', voice: 'af_bella' }, { text: 'Two.', voice: 'am_adam' }], client: 'spaceterm', device: '@user' },
      { parts: [{ text: 'Three.' }], client: 'spaceterm', device: '@user' },
    ])
  })

  it('leaves a device\'s speech addressed to its own client and device', async () => {
    const { vo, bodies } = recording()
    await vo.speak('Hi.', undefined, undefined, { client: 'spaceterm', device: 'phone-abc' })
    expect(bodies).toEqual([{ text: 'Hi.', client: 'spaceterm', device: 'phone-abc' }])
  })
})

describe('VoiceOperator.drop', () => {
  it('says when the listener stopped hearing it, if before now, for Voice Operator to count up to', async () => {
    const urls: string[] = []
    const vo = new VoiceOperator({
      readDiscovery: () => ({ port: 8123 }),
      fetch: async (input, init) => {
        urls.push(`${init?.method} ${String(input)}`)
        return new Response(JSON.stringify({ id: 'job-1', state: 'cancelled_by_client', character_offset: 12 }), { status: 410 })
      },
    })
    await vo.drop('job-1')
    await vo.drop('job-1', 1_792_081_234_567.4)
    expect(urls).toEqual([
      'DELETE http://127.0.0.1:8123/v1/speech/job-1',
      'DELETE http://127.0.0.1:8123/v1/speech/job-1?heard_until=1792081234567',
    ])
  })
})

describe('joinSpeechParts', () => {
  it('joins with a single space, and passes plain text through', () => {
    expect(joinSpeechParts([{ text: 'One.' }, { text: 'Two.' }, { text: 'Three.' }])).toBe('One. Two. Three.')
    expect(joinSpeechParts('as is ')).toBe('as is ')
  })

  it('agrees with speechPartStarts, in UTF-16 units', () => {
    const parts = [{ text: '🙂 hi' }, { text: 'é' }, { text: 'end' }]
    const joined = joinSpeechParts(parts)
    speechPartStarts(parts).forEach((start, i) => {
      expect(joined.slice(start, start + parts[i].text.length)).toBe(parts[i].text)
    })
  })
})
