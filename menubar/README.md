# SpacetermBar

A macOS menu bar app that keeps Spaceterm running, so `npm run dev` in a
terminal is no longer part of the routine. It starts the server and the
client at login, restarts them when they ask to be restarted, brings them back
when they crash, and gives you a menu to start, stop and restart either half.

The icon is a crescent moon (the server) beside an angle brace (the client).
Each half is an outline or a thin stroke while its service is down and solid
while it is up. There are no badges beside the icon: the reasons for any state
live in the menu, and a pending server restart is already lit up on the client.

## Build

```bash
cd menubar
./bundle.sh          # build, install to /Applications (else ~/Applications), (re)launch
```

Needs Xcode's command line tools (Swift 6). No dependencies.

`./bundle.sh` stamps the app with the checkout it was built from, so the
installed app knows where Spaceterm is. To point an existing install
elsewhere:

```bash
defaults write local.spacetermbar SpacetermDirectory ~/somewhere/else/spaceterm
```

A value with no `package.json` behind it is ignored, and the menu says so.

## What it runs

Exactly what `npm run dev` runs, minus `concurrently` and the `sh -c 'while …'`
wrappers, which this app replaces:

| service | command | log |
|---|---|---|
| Server | `node node_modules/.bin/tsx src/server/index.ts` | `~/.spaceterm/bar-server.log` |
| Client | `node node_modules/.bin/electron-vite dev` | `~/.spaceterm/bar-client.log` |
| Second Client | the same, with `SPACETERM_DEBUG_PORT=9223` | `~/.spaceterm/bar-client2.log` |

The second client is a second window onto the same server, started only from
the menu. Start, Restart and Stop Spaceterm and the icon are about the server
and the first client; Stop Spaceterm stops the second client too, and Restart
Spaceterm restarts it if it is running. Its Vite dev server takes the next free
port by itself. Both clients share Electron's profile directory, so the second
one's renderer storage (theme and other `localStorage` preferences) may not
persist.

Each is launched through `zsh -l -c 'exec …'`, so it gets the PATH a terminal
would (Homebrew's node is not on a GUI app's PATH). A login shell does not read
`.zshrc`, where nvm, fnm and volta usually put node, so when a login shell
finds no node the bar asks an interactive one (`zsh -l -i`) once and adds that
node's directory to the services' PATH (`Shell.loginShellNode`). The services
also run minus any agent-session
variables the bar itself inherited (`open SpacetermBar.app` from a Claude Code
shell forwards them, and passed on they make every Claude session in Spaceterm
think it is a nested child — see `Spawn.inheritedAgentSessionVars`), and in its own session
(`POSIX_SPAWN_SETSID`). The session is what makes the rest work:

- **Stop reaches the whole tree.** `tsx` forks the real server; `electron-vite`
  forks Electron, which forks its helpers. One `kill(-pgid, SIGTERM)` reaches
  all of them; nothing else on the machine is in that group. After 8 seconds
  anything still standing gets `SIGKILL`. The pty-daemon starts its own session
  and is never touched, so terminals survive a server stop, as they do today.
- **Spaceterm outlives the bar.** Quitting or relaunching SpacetermBar leaves
  the server and client running. Their pids are recorded in
  `~/.spaceterm/spaceterm-bar.json`, and the next instance adopts them — after
  checking that the pid is alive *and* its command line is still the
  service's, because pids get recycled and a stale record must never make the
  app signal a stranger. The two clients have the same command line, so a
  process in a group the bar already supervises is never counted as
  "running outside SpacetermBar".

## Restart policy

| exit | then |
|---|---|
| code 75 | relaunch immediately. This is `CLIENT_RESTART_EXIT_CODE`, where the client's ↻ Restart button ends. The server restarts in place instead (`src/server/relaunch.ts`), so the bar never sees it go; it exits 75 only on a Node too old to do that. |
| code 0 | stopped, and stays stopped. Cmd-Q on the client is not a crash. Start it again from the menu. |
| anything else | relaunch after 1s, 2s, 4s… (capped at 30s). Six crashes in a row without a stable minute in between and it stops trying, says so in the menu, and waits for you to press Start. |
| adopted process, status unknowable | treated as a restart request. |

## When something else started Spaceterm

If `npm run dev` is already running in a terminal, the menu says
"running outside SpacetermBar" and offers no buttons for that service. Two
servers would fight over `~/.spaceterm/bidirectional.sock`, so the app never
starts a second one, and it never signals a process it did not start.

## Menu

- Status of server and client, and the restart flag with its reason when one
  is raised (`npm run flag-restart -- "why"`; see `src/server/restart-flag.ts`).
- Start / Restart / Stop Spaceterm — both halves together.
- Start / Restart / Stop for the server, the client and the second client
  individually.
- Logs — the two supervisor logs and `electron.log`, opened in Console.
- **Control Wakes Cold Agents Without Asking** — never, up to 100K, 250K or
  500K tokens of context, or with no limit (stored as `null`, and the default
  when nothing is set). Above it, Control checks with you before it
  asks an agent whose prompt cache is cold or about to be, since that makes the
  agent write its whole context to the cache again. Per machine, in
  `~/.spaceterm/control.json`; the server reads it each time, so a change
  applies at once (`src/server/receptionist/wake-limit.ts`).
- **Start Spaceterm when SpacetermBar Opens** — on by default; this is what
  brings Spaceterm up at login.
- **Open on Login** — `SMAppService.mainApp`. macOS may answer
  `requiresApproval`; the menu then offers to open the right System Settings
  pane. Because registration resolves against the bundle's path, keep the app
  where `bundle.sh` puts it: `/Applications`, or `~/Applications` without write
  access there (where menu bar managers like Ice may hide its icon on macOS 27).
- Restart SpacetermBar / Quit SpacetermBar — both keep Spaceterm running.
  Hold ⌥ for **Quit SpacetermBar and Stop Spaceterm**.

## Verifying from a terminal

```bash
.build/debug/SpacetermBar --probe        # what it sees: dir, node, who is running, pid file, flag
.build/debug/SpacetermBar --spawn-test   # supervisor against throwaway shell commands
.build/debug/SpacetermBar --watch        # print state transitions (adopts, does not start)
.build/debug/SpacetermBar --start --stop-after 60   # start both, stop after 60s, print transitions
.build/debug/SpacetermBar --icons ~/Desktop/icons   # PNGs of the icon
.build/debug/SpacetermBar --app-icon ../build/icon.png   # the client's coloured Dock/Cmd-Tab icon
/Applications/SpacetermBar.app/Contents/MacOS/SpacetermBar --login-status
```

`--spawn-test` covers what would otherwise need a keyboard: a tree dying
together on stop, exit 75 relaunching, backoff on a crash, exit 0 meaning
stopped, and restart() producing a new pid.

## Caveats

- Logging out ends the user session and everything in it, this app and
  Spaceterm included; login brings it all back if Open on Login is on.
- "Up" is detected without talking to the server: the socket file's
  modification time versus the process start (every connection is a peer to
  the server and gets announced to the other clients, so the app does not
  connect just to look). The client counts as up once Electron exists in its
  process group.
