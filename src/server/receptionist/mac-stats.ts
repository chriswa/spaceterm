import { readFile } from 'fs/promises'
import { EXPORT_PATH, STALE_AFTER_MS } from '../system-stats'

/**
 * The mac_stats tool: the Mac's vital signs in one call — CPU and GPU load,
 * memory, the disk's free space, temperatures, power, fans and battery — as
 * lines for Control to answer from.
 *
 * mini-stats (~/mini-stats), the menu-bar monitor, already measures all of
 * this, and writes each module's latest values in real units into the same
 * file the phone draws its bars from, under `readings` (its
 * `Kit/MenuBarExport.swift`). Reading that file is free; measuring the Mac
 * again here would need SMC access for the temperatures, which only
 * mini-stats has.
 */

type Json = Record<string, unknown>

const isRecord = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

const pct = (v: number): string => `${Math.round(v)}%`
/** Disks in decimal gigabytes, as Finder counts them. */
const diskGB = (bytes: number): string => `${bytes >= 100e9 ? Math.round(bytes / 1e9) : (bytes / 1e9).toFixed(1)} GB`
/** Memory in binary gigabytes, as the Mac's "32 GB" means them. */
const memGB = (bytes: number): string => `${(bytes / 2 ** 30).toFixed(1).replace(/\.0$/, '')} GB`
const celsius = (v: number): string => `${v.toFixed(1).replace(/\.0$/, '')}°C`
const watts = (v: number): string => `${v.toFixed(1).replace(/\.0$/, '')} W`
function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return s === 1 ? '1 second' : `${s} seconds`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} minutes`
  return `${Math.round(m / 60)} hours`
}

function cpu(r: Json): string | undefined {
  const usage = num(r.usagePercent)
  if (usage === undefined) return undefined
  const user = num(r.userPercent)
  const system = num(r.systemPercent)
  const split = user !== undefined && system !== undefined ? ` (${pct(user)} user, ${pct(system)} system)` : ''
  const cores = num(r.cores)
  return `CPU load: ${pct(usage)} busy${split}${cores ? `, across ${cores} cores` : ''}.`
}

function gpu(r: Json): string | undefined {
  const usage = num(r.usagePercent)
  if (usage === undefined) return undefined
  const model = str(r.model)
  const temperature = num(r.temperatureC)
  return `GPU load${model ? ` (${model})` : ''}: ${pct(usage)} busy${temperature !== undefined ? `, at ${celsius(temperature)}` : ''}.`
}

function memory(r: Json): string | undefined {
  const usage = num(r.usagePercent)
  const total = num(r.totalBytes)
  const used = num(r.usedBytes)
  if (usage === undefined) return undefined
  const parts = [`${pct(usage)} used${used !== undefined && total !== undefined ? `, ${memGB(used)} of ${memGB(total)}` : ''}`]
  const pressure = str(r.pressure)
  if (pressure) parts.push(`memory pressure ${pressure}`)
  const swap = num(r.swapUsedBytes)
  if (swap) parts.push(`${memGB(swap)} of swap in use`)
  return `Memory: ${parts.join('; ')}.`
}

function disk(r: Json): string | undefined {
  const free = num(r.freeBytes)
  const total = num(r.totalBytes)
  const freePercent = num(r.freePercent)
  if (free === undefined || total === undefined) return undefined
  const name = str(r.name)
  return `Disk${name ? ` (${name})` : ''}: ${diskGB(free)} free of ${diskGB(total)}` +
    `${freePercent !== undefined ? `, ${pct(freePercent)} remaining, ${pct(100 - freePercent)} used` : ''}.`
}

/** mini-stats' sensor keys, in the order and words a listener wants them. */
const TEMPERATURES: [key: string, label: string][] = [
  ['Hottest', 'hottest sensor'],
  ['Average CPU', 'CPU average'], ['Hottest CPU', 'CPU hottest'],
  ['Average GPU', 'GPU average'], ['Hottest GPU', 'GPU hottest'],
  ['Average SOC', 'chip average'], ['Hottest SOC', 'chip hottest'],
]
const POWER: [key: string, label: string][] = [
  ['Average System Total', 'whole Mac'], ['CPU Power', 'CPU'], ['GPU Power', 'GPU'], ['ANE Power', 'Neural Engine'], ['RAM Power', 'memory'],
]

function labelled(values: unknown, table: [string, string][], unit: (v: number) => string): string[] {
  if (!isRecord(values)) return []
  return table.flatMap(([key, label]) => {
    const v = num(values[key])
    return v === undefined ? [] : [`${label} ${unit(v)}`]
  })
}

function sensors(r: Json): string[] {
  const lines: string[] = []
  const temperatures = labelled(r.temperaturesC, TEMPERATURES, celsius)
  if (temperatures.length) lines.push(`Temperatures: ${temperatures.join(', ')}. mini-stats' heat bar runs from 50°C empty to 100°C full.`)
  const power = labelled(r.powerW, POWER, watts)
  if (power.length) lines.push(`Power draw: ${power.join(', ')}.`)
  const fans = Array.isArray(r.fans)
    ? r.fans.filter(isRecord).flatMap((f) => {
      const rpm = num(f.rpm)
      if (rpm === undefined) return []
      const percent = num(f.percent)
      return [`${str(f.name) ?? 'fan'} ${Math.round(rpm)} RPM${percent !== undefined ? ` (${pct(percent)} of its top speed)` : ''}`]
    })
    : []
  if (fans.length) lines.push(`Fans: ${fans.join(', ')}.`)
  return lines
}

function battery(r: Json): string | undefined {
  const level = num(r.levelPercent)
  if (level === undefined) return undefined
  const state = r.charging === true ? 'charging' : r.onBattery === true ? 'on battery' : 'plugged in, not charging'
  const parts = [`${pct(level)}, ${state}`]
  const toEmpty = num(r.minutesToEmpty)
  const toFull = num(r.minutesToFull)
  if (toEmpty) parts.push(`about ${toEmpty} minutes left`)
  if (toFull) parts.push(`full in about ${toFull} minutes`)
  const health = num(r.healthPercent)
  const cycles = num(r.cycles)
  if (health) parts.push(`health ${pct(health)}${cycles ? ` after ${cycles} charge cycles` : ''}`)
  return `Battery: ${parts.join('; ')}.`
}

/**
 * mini-stats' export, `raw` (null when there is no file), as the tool's
 * answer at `now`. Never throws: whatever is wrong is said instead, so
 * Control can tell the user.
 */
export function macStatsFrom(raw: string | null, now: number): string {
  if (raw === null) return 'mac_stats: mini-stats, the Mac\'s menu-bar monitor, has never written its readings on this Mac, so there are none to give.'
  let file: unknown
  try {
    file = JSON.parse(raw)
  } catch {
    return 'mac_stats: mini-stats\' readings file could not be read; try again in a moment.'
  }
  if (!isRecord(file)) return 'mac_stats: mini-stats\' readings file is not in a shape this understands.'
  const at = Date.parse(String(file.updatedAt))
  const age = Number.isFinite(at) ? now - at : Infinity
  if (age > STALE_AFTER_MS) {
    return `mac_stats: mini-stats, the Mac's menu-bar monitor, is not running${Number.isFinite(age) ? ` (its last readings are ${ago(age)} old)` : ''}, so there are no current stats.`
  }
  const readings = file.readings
  if (!isRecord(readings)) return 'mac_stats: the mini-stats running on the Mac is too old to give readings; it needs rebuilding with "make run" in ~/mini-stats.'
  const module = (name: string): Json => (isRecord(readings[name]) ? readings[name] : {})
  const lines = [
    cpu(module('CPU')),
    gpu(module('GPU')),
    memory(module('RAM')),
    disk(module('Disk')),
    ...sensors(module('Sensors')),
    battery(module('Battery')),
  ].filter((line): line is string => line !== undefined)
  if (!lines.length) return 'mac_stats: mini-stats is running but has not taken any readings yet; try again in a moment.'
  return `mac_stats (from mini-stats, ${ago(age)} ago):\n${lines.join('\n')}`
}

/** The mac_stats tool's answer, read from mini-stats' export now. Never rejects. */
export async function macStats(read: () => Promise<string | null> = () => readFile(EXPORT_PATH, 'utf8').catch(() => null)): Promise<string> {
  return macStatsFrom(await read(), Date.now())
}
