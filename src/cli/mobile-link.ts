/**
 * Print the link that pairs a phone with this Mac's Spaceterm.
 *
 *   npm run mobile:link
 *   npm run mobile:link -- --url    # just the URL, for scripts
 *   npm run mobile:link -- --urls   # this URL and every other Mac's, from ~/.spaceterm/other-macs,
 *                                   # space-separated on one line (src/mobile/ios/install.sh)
 *
 * The token rides in the URL fragment, which a browser never sends anywhere;
 * the app stores it on first load. Treat the link like a password — it opens a
 * shell on this machine to anyone who has it and can reach your tailnet.
 */
import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { SOCKET_DIR } from '../shared/protocol'
import { DEFAULT_WEB_PORT, loadOrCreateWebToken, readOtherMacUrls } from '../server/web-gateway'
import { parseMacs, macsProblems, macsListFor, pairingHost, LOCAL_MACS_LIST } from './mobile-macs'

const REPO_ROOT = join(__dirname, '..', '..')

// The standalone build (macsys) and the App Store build (macos). Neither has to
// live at /Applications/Tailscale.app: the standalone installer can leave the
// app in /Applications/Tailscale-<n>.localized/, one folder per update.
const TAILSCALE_BUNDLE_IDS = ['io.tailscale.ipn.macsys', 'io.tailscale.ipn.macos']

function run(bin: string, args: string[]): string | null {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    return null
  }
}

function versionKey(app: string): number[] {
  const version = run('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(app, 'Contents', 'Info.plist')])
  return (version ?? '').trim().split('.').map(Number)
}

/** The CLI on PATH, then the one inside each installed Tailscale.app, newest first. */
function tailscaleCandidates(): string[] {
  const query = TAILSCALE_BUNDLE_IDS.map((id) => `kMDItemCFBundleIdentifier == '${id}'`).join(' || ')
  const apps = (run('mdfind', [query]) ?? '').split('\n').filter(Boolean)
  const keyed = apps.map((app) => ({ app, key: versionKey(app) }))
  keyed.sort((a, b) => {
    for (let i = 0; i < Math.max(a.key.length, b.key.length); i++) {
      const d = (b.key[i] ?? 0) - (a.key[i] ?? 0)
      if (d) return d
    }
    return 0
  })
  const bundled = keyed.map(({ app }) => join(app, 'Contents', 'MacOS', 'Tailscale'))
  return ['tailscale', ...bundled, '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
}

function tailscale(args: string[]): string | null {
  for (const bin of tailscaleCandidates()) {
    if (bin.startsWith('/') && !existsSync(bin)) continue
    // Null when it is not this one, or it is not logged in.
    const out = run(bin, args)
    if (out !== null) return out
  }
  return null
}

const urlOnly = process.argv.includes('--url')
const allUrls = process.argv.includes('--urls')
const port = Number(process.env.SPACETERM_WEB_PORT ?? DEFAULT_WEB_PORT)
const token = loadOrCreateWebToken(SOCKET_DIR)

const status = tailscale(['status', '--json'])
const dnsName = status ? (JSON.parse(status) as { Self?: { DNSName?: string } }).Self?.DNSName?.replace(/\.$/, '') : undefined

if (!dnsName && (urlOnly || allUrls)) {
  console.error('Tailscale is not installed or not logged in on this Mac; run `npm run mobile:link` for setup steps.')
  process.exit(1)
}
// Serve config belongs to the tailnet device, so a reinstalled Tailscale that
// joins as a new device starts without it: the URL resolves but nothing answers.
function servedOnTailnet(): boolean {
  const serving = tailscale(['serve', 'status']) ?? ''
  return serving.includes(`127.0.0.1:${port}`) || serving.includes(`localhost:${port}`)
}

if ((urlOnly || allUrls) && !servedOnTailnet()) {
  console.error(`This Mac's web gateway is not exposed on the tailnet, so its pairing URL would not answer. Run: tailscale serve --bg ${port}`)
  process.exit(1)
}
if (urlOnly) {
  console.log(`https://${dnsName}/#token=${token}`)
  process.exit(0)
}
if (allUrls) {
  const own = `https://${dnsName}/#token=${token}`
  const others = readOtherMacUrls(SOCKET_DIR)
  const list = macsListFor(existsSync(join(REPO_ROOT, LOCAL_MACS_LIST)))
  const required = parseMacs(readFileSync(join(REPO_ROOT, list), 'utf8'))
  const problems = macsProblems({ required, list, own: dnsName!, others })
  if (problems.length) {
    console.error(problems.join('\n'))
    process.exit(1)
  }
  // This Mac first; another line for it in other-macs would only repeat it.
  console.log([own, ...others.filter((url) => pairingHost(url) !== dnsName)].join(' '))
  process.exit(0)
}

if (!dnsName) {
  console.log(`Tailscale is not installed or not logged in on this Mac.

The phone reaches Spaceterm through your tailnet, which is also what gives it
HTTPS — Safari will not allow the microphone without it. To set it up:

  1. Install Tailscale on this Mac and on the phone, signed in to the same account.
  2. In the Tailscale admin console, under DNS, enable MagicDNS and HTTPS Certificates.
  3. Run this again.

For a quick look in a browser on this Mac:
  http://127.0.0.1:${port}/#token=${token}`)
  process.exit(1)
}

if (!servedOnTailnet()) {
  console.log(`Expose the web gateway on your tailnet once (it survives restarts):

  tailscale serve --bg ${port}
`)
}

console.log(`Open this on your phone, then Share → Add to Home Screen:

  https://${dnsName}/#token=${token}
`)
