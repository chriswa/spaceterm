import { describe, it, expect } from 'vitest'
import { micLook, type MicInputs } from './mic-button'

const QUIET: MicInputs = {
  error: false, own: 'idle', composer: 'idle', capturing: false, transcribing: false,
  hold: 'off', handsFree: 'off',
}

describe('what the microphone looks like', () => {
  it('is grey when closed, and says how closely hands-free listens', () => {
    expect(micLook(QUIET)).toBe('off')
    expect(micLook({ ...QUIET, hold: 'preparing' })).toBe('preparing')
    expect(micLook({ ...QUIET, hold: 'held', handsFree: 'listening' })).toBe('armed')
  })

  it('is not orange until sound arrives: a tap first shows the microphone connecting, then retrying', () => {
    expect(micLook({ ...QUIET, own: 'starting' })).toBe('connecting')
    expect(micLook({ ...QUIET, composer: 'starting' })).toBe('connecting')
    expect(micLook({ ...QUIET, own: 'retrying' })).toBe('retrying')
    expect(micLook({ ...QUIET, own: 'starting', hold: 'held', handsFree: 'listening' })).toBe('connecting')
  })

  it('is orange whenever a voice is leaving the phone, whatever started it', () => {
    const sources: Partial<MicInputs>[] = [
      { own: 'listening' },
      { composer: 'listening' },
      { capturing: true },
      { hold: 'held', handsFree: 'hearing' },
    ]
    for (const source of sources) expect(micLook({ ...QUIET, ...source })).toBe('hearing')
  })

  it('waits for the words in the same orange, however they were spoken', () => {
    for (const source of [{ own: 'sending' }, { composer: 'transcribing' }, { transcribing: true }, { hold: 'held', handsFree: 'sending' }] as Partial<MicInputs>[]) {
      expect(micLook({ ...QUIET, ...source })).toBe('transcribing')
    }
  })

  it('lets hearing outrank waiting, and an error outrank everything', () => {
    expect(micLook({ ...QUIET, capturing: true, transcribing: true })).toBe('hearing')
    expect(micLook({ ...QUIET, error: true, capturing: true })).toBe('error')
  })
})
