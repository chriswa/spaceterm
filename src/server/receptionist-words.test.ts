import { describe, expect, it } from 'vitest'
import { dictatedText, routeHandsFreeWords, routeWords } from './receptionist-words'

describe('routeWords', () => {
  it('takes the quiet phrases without the model, and gives it everything else', () => {
    expect(routeWords('')).toBe('nothing')
    for (const text of ['Let me turn this off.', 'Let me turn this thing off', 'Control, shutdown.', 'Stop talking.', 'Stop conversation.', 'End conversation.']) {
      expect(routeWords(text), text).toBe('quiet')
    }
    expect(routeWords('What is Kevin doing?')).toBe('hear')
    expect(routeWords('Stop listening.')).toBe('hear')
  })
})

describe('routeHandsFreeWords', () => {
  it('goes by the command Voice Operator made of the words, not the words', () => {
    expect(routeHandsFreeWords({ text: 'stop talking', command: 'quiet' })).toBe('quiet')
    expect(routeHandsFreeWords({ text: 'always listening', command: 'always-listening' })).toBe('attention')
    expect(routeHandsFreeWords({ text: 'Stop listening.', command: 'stop-listening' })).toBe('attention')
    expect(routeHandsFreeWords({ text: 'Stop talking.' })).toBe('hear')
  })

  it('hears words, and nothing in nothing', () => {
    expect(routeHandsFreeWords({ text: 'And the tests?' })).toBe('hear')
    expect(routeHandsFreeWords({ text: '' })).toBe('nothing')
  })
})

describe('dictate', () => {
  it('keeps what follows "dictate" for the device', () => {
    expect(routeHandsFreeWords({ text: 'Dictate, haha, that sounds great.' })).toBe('dictate')
    expect(routeHandsFreeWords({ text: 'dictate see you at six' })).toBe('dictate')
    expect(routeHandsFreeWords({ text: 'Dictate stop listening.' })).toBe('dictate')
  })

  it('only as the first word', () => {
    expect(routeHandsFreeWords({ text: 'Can you dictate a note?' })).toBe('hear')
    expect(routeHandsFreeWords({ text: 'Dictation is broken.' })).toBe('hear')
    expect(routeWords('Dictate, haha.')).toBe('hear')
  })

  it('takes the word and its punctuation off, and capitalises what is left', () => {
    expect(dictatedText('Dictate, haha, that sounds great.')).toBe('Haha, that sounds great.')
    expect(dictatedText('dictate: See you at six')).toBe('See you at six')
    expect(dictatedText('Dictate iPhone is charging.')).toBe('iPhone is charging.')
    expect(dictatedText('Dictate.')).toBe('')
    expect(dictatedText('Dictated it already.')).toBeUndefined()
  })
})
