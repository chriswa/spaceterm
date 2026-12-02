#!/usr/bin/env node
/**
 * Give the development Electron its own identity, so `spaceterm-surface://`
 * links open *this* checkout rather than some other Electron on the machine.
 *
 * A packaged build has no such problem: electron-builder.yml declares
 * `appId: com.spaceterm.app` and the `spaceterm-surface` protocol, and macOS
 * resolves the scheme to that bundle. Development is the broken case.
 * `electron-vite dev` runs `node_modules/electron/dist/Electron.app`, which is
 * the stock Electron bundle — `CFBundleIdentifier` is `com.github.Electron`,
 * and it declares no URL types at all.
 *
 * `app.setAsDefaultProtocolClient` still registers the scheme at runtime, but
 * it can only register it to the bundle id it has, so the handler preference
 * points at "whichever bundle claims com.github.Electron". Every Electron app
 * ever run from a checkout or an `npx` cache claims exactly that. LaunchServices
 * picks one, and the odds it picks yours fall with every Electron you install:
 * on this machine it chose an `~/.npm/_npx/…` copy, which has no app inside it,
 * so a clicked link opened Electron's "run a local app" placeholder window.
 *
 * So: clone the stock bundle to `Spaceterm.app` (see `dev-electron.mjs` for
 * why the folder name matters), stamp the clone with an id nobody else uses
 * and the URL type it should have had, ad-hoc re-sign it (editing Info.plist
 * invalidates the signature), and re-register it with LaunchServices.
 *
 * While it is in there it also stamps the bundle's name. macOS takes the menu
 * bar's application menu title from the running bundle's `CFBundleName`, not
 * from `app.setName`; Cmd-Tab takes its label from the folder name.
 *
 * Idempotent, and cheap to re-run — which matters, because `npm install`
 * replaces the whole `dist` directory and silently undoes all of this. That is
 * why `electron:install` runs it rather than leaving it as a step someone has
 * to remember after every dependency change.
 *
 * Not fatal, ever: a machine where this fails still builds, tests and runs.
 * Deep links are the only thing that degrades, and it says so.
 */
import { existsSync, rmSync } from 'fs'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { STOCK_ELECTRON_APP, DEV_ELECTRON_APP } from './dev-electron.mjs'

/**
 * The dev bundle id.
 *
 * Deliberately *not* `com.spaceterm.app`, which electron-builder stamps on a
 * packaged build: a machine with both installed would otherwise have two
 * bundles claiming one id, which is the exact failure this script exists to
 * undo.
 */
const DEV_BUNDLE_ID = 'com.spaceterm.app.dev'
const SCHEME = 'spaceterm-surface'
/** What the menu bar and Cmd-Tab call the dev client. Matches electron-builder's productName. */
const DEV_BUNDLE_NAME = 'Spaceterm'

const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework'
  + '/Frameworks/LaunchServices.framework/Support/lsregister'

/** Log and exit zero: a missing deep-link registration must not fail a build. */
function skip(reason) {
  console.log(`[url-scheme] skipped: ${reason}`)
  process.exit(0)
}

if (process.platform !== 'darwin') skip('not macOS')

if (!existsSync(STOCK_ELECTRON_APP)) skip('no Electron binary installed — run `npm run electron:install` first')

/** A bundle's `CFBundleShortVersionString`, or null if it has none. */
function bundleVersion(bundle) {
  try {
    return execFileSync('/usr/libexec/PlistBuddy',
      ['-c', 'Print :CFBundleShortVersionString', join(bundle, 'Contents', 'Info.plist')],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

// Re-clone when the stock bundle is a different Electron from the clone. In
// practice `npm install` deletes the clone along with the rest of `dist`, so
// this is a guard against a hand-replaced binary rather than the common path.
const stockVersion = bundleVersion(STOCK_ELECTRON_APP)
if (!existsSync(DEV_ELECTRON_APP) || bundleVersion(DEV_ELECTRON_APP) !== stockVersion) {
  try {
    rmSync(DEV_ELECTRON_APP, { recursive: true, force: true })
    // -c: an APFS clone, so the copy costs no disk and no time.
    execFileSync('cp', ['-cR', STOCK_ELECTRON_APP, DEV_ELECTRON_APP])
    console.log(`[url-scheme] cloned ${STOCK_ELECTRON_APP} → ${DEV_ELECTRON_APP}`)
  } catch (err) {
    skip(`could not clone the Electron bundle: ${err.message}`)
  }
}

const app = DEV_ELECTRON_APP

// Earlier versions of this script stamped the stock bundle itself, and
// LaunchServices remembers it under the dev id until the next `npm install`
// resets it. Forget it, so links resolve to the clone. Best-effort.
try {
  execFileSync(LSREGISTER, ['-u', STOCK_ELECTRON_APP], { stdio: 'ignore' })
} catch {
  // An unregistered stock bundle is the normal case.
}

const plist = join(app, 'Contents', 'Info.plist')
if (!existsSync(plist)) skip(`no Info.plist at ${plist}`)

const plistBuddy = (...args) =>
  execFileSync('/usr/libexec/PlistBuddy', [...args, plist], { encoding: 'utf-8' }).trim()

/**
 * A PlistBuddy read, or null when the key is absent.
 *
 * stderr is swallowed rather than inherited: "Entry Does Not Exist" is the
 * expected answer on a fresh bundle, and printing it makes a working run look
 * like a failing one.
 */
function read(entry) {
  try {
    return execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print :${entry}`, plist], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

const alreadyIdentified = read('CFBundleIdentifier') === DEV_BUNDLE_ID
const alreadyDeclared = read('CFBundleURLTypes:0:CFBundleURLSchemes:0') === SCHEME
const NAME_KEYS = ['CFBundleName', 'CFBundleDisplayName']
const alreadyNamed = NAME_KEYS.every((key) => read(key) === DEV_BUNDLE_NAME)

if (alreadyIdentified && alreadyDeclared && alreadyNamed) {
  // Still re-register: the bundle can be stamped correctly while LaunchServices
  // holds a stale record of it, which is what a restored backup or a moved
  // checkout looks like.
  try {
    execFileSync(LSREGISTER, ['-f', app], { stdio: 'ignore' })
  } catch {
    // Registration is best-effort; the stamp is the part that persists.
  }
  console.log(`[url-scheme] ${SCHEME}:// already registered to ${DEV_BUNDLE_ID}`)
  process.exit(0)
}

try {
  if (!alreadyIdentified) {
    plistBuddy('-c', `Set :CFBundleIdentifier ${DEV_BUNDLE_ID}`)
  }
  if (!alreadyDeclared) {
    // Replace rather than append: a half-written entry from an interrupted run
    // would otherwise accumulate a second, wrong URL type.
    if (read('CFBundleURLTypes') !== null) plistBuddy('-c', 'Delete :CFBundleURLTypes')
    plistBuddy('-c', 'Add :CFBundleURLTypes array')
    plistBuddy('-c', 'Add :CFBundleURLTypes:0 dict')
    plistBuddy('-c', 'Add :CFBundleURLTypes:0:CFBundleURLName string Spaceterm Surface')
    plistBuddy('-c', 'Add :CFBundleURLTypes:0:CFBundleURLSchemes array')
    plistBuddy('-c', `Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string ${SCHEME}`)
  }
  for (const key of NAME_KEYS) {
    if (read(key) === DEV_BUNDLE_NAME) continue
    plistBuddy('-c', read(key) === null ? `Add :${key} string ${DEV_BUNDLE_NAME}` : `Set :${key} ${DEV_BUNDLE_NAME}`)
  }
} catch (err) {
  skip(`could not edit ${plist}: ${err.message}`)
}

// Editing Info.plist breaks the bundle's signature, and macOS refuses to launch
// an Electron whose signature no longer matches its contents. Ad-hoc is all
// that is needed — and all that is possible without a developer certificate.
try {
  execFileSync('codesign', ['--force', '--sign', '-', app], { stdio: 'ignore' })
} catch (err) {
  console.log(`[url-scheme] warning: could not re-sign ${app}: ${err.message}`)
}

try {
  execFileSync(LSREGISTER, ['-f', app], { stdio: 'ignore' })
} catch (err) {
  skip(`could not register with LaunchServices: ${err.message}`)
}

console.log(`[url-scheme] ${SCHEME}:// → ${DEV_BUNDLE_ID} "${DEV_BUNDLE_NAME}" (${app})`)
console.log('[url-scheme] restart the Spaceterm client for it to claim the scheme')
