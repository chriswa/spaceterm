import { resolve } from 'path'
import { existsSync } from 'fs'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { DEV_ELECTRON_EXECUTABLE } from './scripts/dev-electron.mjs'

// Run the dev client from the `Spaceterm.app` clone so Cmd-Tab calls it
// Spaceterm (see scripts/dev-electron.mjs). electron-vite reads this when it
// launches Electron, after loading this file. Without the clone — not macOS,
// or `npm run electron:install` not yet run — it falls back to stock Electron.
if (!process.env.ELECTRON_EXEC_PATH && process.platform === 'darwin' && existsSync(DEV_ELECTRON_EXECUTABLE)) {
  process.env.ELECTRON_EXEC_PATH = DEV_ELECTRON_EXECUTABLE
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      lib: { entry: resolve('src/client/main/index.ts') }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { lib: { entry: resolve('src/client/preload/index.ts') } }
  },
  renderer: {
    root: 'src/client/renderer',
    build: {
      rollupOptions: {
        input: resolve('src/client/renderer/index.html')
      }
    },
    resolve: {
      alias: {
        '@': resolve('src/client/renderer/src')
      }
    },
    plugins: [react()]
  }
})
