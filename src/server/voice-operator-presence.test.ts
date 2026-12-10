import { describe, it, expect } from 'vitest'
import { VoiceOperatorPresence, voiceOperatorRunning } from './voice-operator-presence'

describe('Voice Operator presence', () => {
  it('is running only with a discovery document whose process is alive', () => {
    expect(voiceOperatorRunning({ readDiscovery: () => undefined, isAlive: () => true })).toBe(false)
    expect(voiceOperatorRunning({ readDiscovery: () => ({ pid: 'x' }), isAlive: () => true })).toBe(false)
    expect(voiceOperatorRunning({ readDiscovery: () => ({ pid: 42 }), isAlive: () => false })).toBe(false)
    expect(voiceOperatorRunning({ readDiscovery: () => ({ pid: 42 }), isAlive: (pid) => pid === 42 })).toBe(true)
  })

  it('tells each change, once', () => {
    let alive = false
    const told: boolean[] = []
    const presence = new VoiceOperatorPresence({ readDiscovery: () => ({ pid: 7 }), isAlive: () => alive }, (running) => told.push(running))
    expect(presence.running).toBe(false)
    presence.check()
    alive = true
    presence.check()
    presence.check()
    alive = false
    presence.check()
    expect(told).toEqual([true, false])
  })
})
