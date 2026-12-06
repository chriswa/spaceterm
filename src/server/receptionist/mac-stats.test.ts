import { describe, expect, it } from 'vitest'
import { macStatsFrom } from './mac-stats'

const NOW = Date.parse('2026-12-06T18:30:00Z')

/** mini-stats' export as an M1 Max MacBook Pro wrote it, widgets left out. */
const readings = {
  Battery: { charging: false, cycles: 362, healthPercent: 81, levelPercent: 65, minutesToEmpty: 59, onBattery: true },
  CPU: { cores: 10, systemPercent: 34.7, usagePercent: 76.2, userPercent: 41.5 },
  Disk: { freeBytes: 371540557529, freePercent: 37.4, name: 'Macintosh HD', totalBytes: 994662584320, usedPercent: 62.6 },
  GPU: { model: 'Apple M1 Max', renderPercent: 57, tilerPercent: 58, usagePercent: 58 },
  RAM: { freeBytes: 5545984000, pressure: 'warning', swapUsedBytes: 17339711488, totalBytes: 34359738368, usagePercent: 83.9, usedBytes: 28813754368 },
  Sensors: {
    fans: [{ name: 'Left', percent: 36, rpm: 1966 }, { name: 'Right', percent: 36, rpm: 2120 }],
    powerW: { 'Average System Total': 50.3, 'GPU Power': 6.7 },
    temperaturesC: { 'Average CPU': 94.2, 'Average GPU': 81.9, Hottest: 97.5, 'Hottest CPU': 97.5, 'Hottest GPU': 83.3 },
  },
}

const file = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: 1, updatedAt: '2026-12-06T18:29:58Z', spacing: 2.5, widgets: [], readings, ...over })

describe('macStatsFrom', () => {
  it('says every module in one answer, in real units', () => {
    const answer = macStatsFrom(file(), NOW)
    expect(answer).toContain('2 seconds ago')
    expect(answer).toContain('CPU load: 76% busy')
    expect(answer).toContain('GPU load (Apple M1 Max): 58% busy')
    expect(answer).toContain('26.8 GB of 32 GB')
    expect(answer).toContain('memory pressure warning')
    expect(answer).toContain('Disk (Macintosh HD): 372 GB free of 995 GB, 37% remaining')
    expect(answer).toContain('hottest sensor 97.5°C')
    expect(answer).toContain('GPU average 81.9°C')
    expect(answer).toContain('whole Mac 50.3 W')
    expect(answer).toContain('Left 1966 RPM')
    expect(answer).toContain('Battery: 65%, on battery; about 59 minutes left; health 81% after 362 charge cycles')
  })

  it('leaves out what a Mac does not have, such as a desktop\'s battery', () => {
    const { Battery: _battery, ...desktop } = readings
    const answer = macStatsFrom(file({ readings: desktop }), NOW)
    expect(answer).not.toContain('Battery')
    expect(answer).toContain('CPU load')
  })

  it('says mini-stats is not running rather than giving old readings', () => {
    const answer = macStatsFrom(file({ updatedAt: '2026-12-06T18:00:00Z' }), NOW)
    expect(answer).toContain('not running')
    expect(answer).toContain('30 minutes old')
    expect(answer).not.toContain('CPU load')
  })

  it('says why there is nothing, for each way there can be nothing', () => {
    expect(macStatsFrom(null, NOW)).toContain('never written')
    expect(macStatsFrom('{"version":', NOW)).toContain('could not be read')
    expect(macStatsFrom(file({ readings: undefined }), NOW)).toContain('too old to give readings')
    expect(macStatsFrom(file({ readings: {} }), NOW)).toContain('not taken any readings yet')
  })
})
