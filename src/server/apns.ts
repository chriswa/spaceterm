/**
 * Apple's push service: reaches a phone with its app suspended or not running,
 * which nothing over the Spaceterm socket can. Sent directly, over HTTP/2,
 * signed with the key the user saved in `~/.spaceterm/`
 * (src/mobile/README.md, "Told when an agent is blocked").
 *
 * Never throws and never rejects: a push that cannot be sent is reported with
 * its reason, for the caller to log and to fall back on the socket. Every
 * reason is said, and so is every push sent: on 2026-11-12 a missing key sent
 * nothing for a day, and the log, which only spoke of Apple's refusals, could
 * not tell that apart from pushes that had gone and were never shown.
 */

import { sign } from 'crypto'
import * as fs from 'fs'
import * as http2 from 'http2'
import * as path from 'path'
import type { NodeId } from '../shared/ids'

/** Sandbox because every install of the app is signed for development (install.sh). */
const APNS_ORIGIN = 'https://api.sandbox.push.apple.com'
/** Apple accepts a token for an hour and refuses new ones more often than every 20 minutes. */
const JWT_LIFETIME_MS = 50 * 60_000
const REQUEST_TIMEOUT_MS = 10_000
/** A push is at most 4 KB of JSON, and these are UTF-16 units of up to 3 bytes each. */
const TITLE_CHARS = 100
const BODY_CHARS = 800

export interface ApnsCredentials {
  keyId: string
  teamId: string
  /** The app's bundle id. */
  topic: string
  /** The `.p8` file's contents. */
  key: string
}

export interface ApnsResponse {
  status: number
  reason?: string
}

/** Whether any phone was reached, and if not, why not. */
export type ApnsOutcome = { sent: true } | { sent: false; why: string }

export interface ApnsAlert {
  nodeId: NodeId
  title: string
  body: string
  /** Shown even on that agent's own terminal: see `BlockAlertMessage.always`. */
  always?: boolean
}

/**
 * A phone that has asked for pushes. `host` is this Mac's name as that phone
 * reaches it (its tailnet name), which each notification carries as `mac`:
 * the app has to be on that Mac's tailnet to open what was tapped, and one
 * phone hears from Macs on several tailnets.
 */
export interface ApnsDevice {
  token: string
  host?: string
}

export interface ApnsDeps {
  /** Null until the key is saved; asked again each time, so saving one needs no restart. */
  credentials(): ApnsCredentials | null
  loadDevices(): Record<string, ApnsDevice>
  saveDevices(devices: Record<string, ApnsDevice>): void
  post(path: string, headers: Record<string, string>, body: string): Promise<ApnsResponse>
  log(message: string): void
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url')
}

function capped(text: string, chars: number): string {
  return text.length > chars ? `${text.slice(0, chars - 1)}…` : text
}

export class ApnsSender {
  /** By device id. A token is a phone's, so it is under one device at most. */
  private readonly devices: Record<string, ApnsDevice>
  private jwt: { token: string; keyId: string; mintedAt: number } | undefined

  constructor(private readonly deps: ApnsDeps) {
    this.devices = deps.loadDevices()
  }

  register(deviceId: string, token: string, host?: string): void {
    if (!/^[0-9a-f]{32,400}$/i.test(token)) {
      this.deps.log(`[apns] Ignored a malformed token from ${deviceId}`)
      return
    }
    const known = this.devices[deviceId]
    if (known?.token === token && known.host === host) return
    for (const [other, existing] of Object.entries(this.devices)) {
      if (existing.token === token) delete this.devices[other]
    }
    this.devices[deviceId] = { token, ...(host ? { host } : {}) }
    this.deps.saveDevices(this.devices)
    this.deps.log(`[apns] Registered ${deviceId}`)
  }

  alert(alert: ApnsAlert, now = Date.now()): Promise<ApnsOutcome> {
    return this.deliver({
      'apns-push-type': 'alert',
      'apns-priority': '10',
      // A second prompt from the same agent replaces the first.
      'apns-collapse-id': alert.nodeId,
    }, (device) => ({
      aps: { alert: { title: capped(alert.title, TITLE_CHARS), body: capped(alert.body, BODY_CHARS) }, sound: 'default' },
      nodeId: alert.nodeId,
      // Which Mac, so a tap can take the app to its tailnet first.
      ...(device.host ? { mac: device.host } : {}),
      ...(alert.always ? { always: true } : {}),
    }), now)
  }

  /** A quiet push asking the app to take that agent's notification away. iOS may delay or drop it. */
  clear(nodeId: NodeId, now = Date.now()): Promise<ApnsOutcome> {
    return this.deliver(
      { 'apns-push-type': 'background', 'apns-priority': '5' },
      () => ({ aps: { 'content-available': 1 }, clearNodeId: nodeId }),
      now,
    )
  }

  /** `payload` is per phone: each reaches this Mac by its own name for it. */
  private async deliver(headers: Record<string, string>, payload: (device: ApnsDevice) => object, now: number): Promise<ApnsOutcome> {
    const outcome = await this.tryDeliver(headers, payload, now)
    const what = headers['apns-push-type'] === 'alert' ? 'notification' : 'quiet push'
    this.deps.log(outcome.sent ? `[apns] Sent a ${what}` : `[apns] No ${what} sent: ${outcome.why}`)
    return outcome
  }

  private async tryDeliver(headers: Record<string, string>, payload: (device: ApnsDevice) => object, now: number): Promise<ApnsOutcome> {
    const devices = Object.entries(this.devices)
    if (devices.length === 0) return { sent: false, why: 'no phone has registered for pushes' }
    try {
      const credentials = this.deps.credentials()
      if (!credentials) return { sent: false, why: 'no APNs key (AuthKey_<id>.p8) saved in ~/.spaceterm' }
      const authorized = {
        ...headers,
        authorization: `bearer ${this.providerToken(credentials, now)}`,
        'apns-topic': credentials.topic,
      }
      const sent = await Promise.all(devices.map(([deviceId, device]) => this.send(deviceId, device.token, authorized, JSON.stringify(payload(device)))))
      return sent.some(Boolean) ? { sent: true } : { sent: false, why: 'Apple refused it or could not be reached' }
    } catch (err) {
      return { sent: false, why: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Whether that phone was reached; its failures are logged here, by device. */
  private async send(deviceId: string, token: string, headers: Record<string, string>, body: string): Promise<boolean> {
    try {
      const { status, reason } = await this.deps.post(`/3/device/${token}`, headers, body)
      if (status === 200) return true
      this.deps.log(`[apns] ${deviceId}: ${status} ${reason ?? ''}`)
      if (status === 410 || reason === 'BadDeviceToken') {
        delete this.devices[deviceId]
        this.deps.saveDevices(this.devices)
      }
      if (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') this.jwt = undefined
    } catch (err) {
      this.deps.log(`[apns] ${deviceId}: ${err instanceof Error ? err.message : String(err)}`)
    }
    return false
  }

  private providerToken(credentials: ApnsCredentials, now: number): string {
    if (this.jwt && this.jwt.keyId === credentials.keyId && now - this.jwt.mintedAt < JWT_LIFETIME_MS) return this.jwt.token
    const header = base64url(JSON.stringify({ alg: 'ES256', kid: credentials.keyId }))
    const claims = base64url(JSON.stringify({ iss: credentials.teamId, iat: Math.floor(now / 1000) }))
    const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: credentials.key, dsaEncoding: 'ieee-p1363' })
    const token = `${header}.${claims}.${base64url(signature)}`
    this.jwt = { token, keyId: credentials.keyId, mintedAt: now }
    return token
  }
}

/** POSTs over one HTTP/2 connection, kept open as Apple asks and reopened when it drops. */
export function http2Poster(origin: string): ApnsDeps['post'] {
  let session: http2.ClientHttp2Session | undefined
  const connect = (): http2.ClientHttp2Session => {
    if (session && !session.closed && !session.destroyed) return session
    const opened = http2.connect(origin)
    opened.unref()
    opened.on('error', () => opened.destroy())
    opened.on('close', () => { if (session === opened) session = undefined })
    session = opened
    return opened
  }
  return (requestPath, headers, body) => new Promise((resolve, reject) => {
    const request = connect().request({ ':method': 'POST', ':path': requestPath, ...headers })
    let status = 0
    let text = ''
    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.close(http2.constants.NGHTTP2_CANCEL)
      reject(new Error('timed out'))
    })
    request.setEncoding('utf8')
    request.on('response', (responseHeaders) => { status = Number(responseHeaders[':status']) })
    request.on('data', (chunk: string) => { text += chunk })
    request.on('error', reject)
    request.on('end', () => {
      let reason: string | undefined
      try { reason = (JSON.parse(text) as { reason?: string }).reason } catch { /* A 200 has no body. */ }
      resolve({ status, ...(reason ? { reason } : {}) })
    })
    request.end(body)
  })
}

/** The devices file, read leniently: written before hosts were kept, each device was its bare token. */
export function parseDevices(json: unknown): Record<string, ApnsDevice> {
  const devices: Record<string, ApnsDevice> = {}
  if (!json || typeof json !== 'object') return devices
  for (const [deviceId, entry] of Object.entries(json as Record<string, unknown>)) {
    if (typeof entry === 'string') {
      devices[deviceId] = { token: entry }
    } else if (entry && typeof entry === 'object' && typeof (entry as ApnsDevice).token === 'string') {
      const { token, host } = entry as ApnsDevice
      devices[deviceId] = { token, ...(typeof host === 'string' && host ? { host } : {}) }
    }
  }
  return devices
}

/** `name = value` from an xcconfig, or undefined. */
export function xcconfigValue(text: string, name: string): string | undefined {
  for (const line of text.split('\n')) {
    const [key, ...value] = line.split('=')
    if (key.trim() === name && value.length > 0) return value.join('=').trim() || undefined
  }
  return undefined
}

export function realApnsDeps(dir: string, repoRoot: string, log: (message: string) => void): ApnsDeps {
  const devicesFile = path.join(dir, 'apns-devices.json')
  return {
    credentials() {
      const keyFile = fs.readdirSync(dir).filter((name) => /^AuthKey_\w+\.p8$/.test(name)).sort().at(-1)
      if (!keyFile) return null
      const config = fs.readFileSync(path.join(repoRoot, 'src/mobile/ios/Local.xcconfig'), 'utf8')
      const teamId = xcconfigValue(config, 'DEVELOPMENT_TEAM')
      const topic = xcconfigValue(config, 'PRODUCT_BUNDLE_IDENTIFIER')
      if (!teamId || !topic) {
        log('[apns] Local.xcconfig has no DEVELOPMENT_TEAM or PRODUCT_BUNDLE_IDENTIFIER')
        return null
      }
      return { keyId: keyFile.slice('AuthKey_'.length, -'.p8'.length), teamId, topic, key: fs.readFileSync(path.join(dir, keyFile), 'utf8') }
    },
    loadDevices() {
      try {
        return parseDevices(JSON.parse(fs.readFileSync(devicesFile, 'utf8')))
      } catch {
        return {}
      }
    },
    saveDevices(devices) {
      fs.writeFileSync(devicesFile, JSON.stringify(devices, null, 2) + '\n', { mode: 0o600 })
    },
    post: http2Poster(APNS_ORIGIN),
    log,
  }
}
