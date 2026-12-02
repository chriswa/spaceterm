/**
 * Where the development client's Electron lives.
 *
 * Not the stock `node_modules/electron/dist/Electron.app`: Cmd-Tab labels an
 * app by its bundle's folder name, not its `CFBundleName`, so a client run
 * from `Electron.app` is "Electron" there whatever its Info.plist says.
 * `register-url-scheme.mjs` clones the stock bundle to `Spaceterm.app` beside
 * it and stamps the clone; `electron.vite.config.ts` points `electron-vite dev`
 * at it. The stock bundle is left alone for the e2e suite.
 *
 * Inside `dist` on purpose: `npm install` replaces that directory wholesale,
 * so the clone can never outlive the Electron it was copied from.
 *
 * SpacetermBar recognises the running client by this path too
 * (`SpacetermController.clientSpec`); keep the two in step.
 */
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

export const STOCK_ELECTRON_APP = join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app')
export const DEV_ELECTRON_APP = join(repoRoot, 'node_modules', 'electron', 'dist', 'Spaceterm.app')
/** The executable keeps Electron's name: Chromium finds its helpers by it. */
export const DEV_ELECTRON_EXECUTABLE = join(DEV_ELECTRON_APP, 'Contents', 'MacOS', 'Electron')
