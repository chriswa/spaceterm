# Spaceterm mobile

A web app for the phone, served by the Spaceterm server and reached over
Tailscale. It is the desktop app with a different host underneath, not a
second client: as much as possible is literally the same code.

## What is shared, and how

| Piece | Desktop | Phone |
|---|---|---|
| Protocol client | `src/shared/server-client.ts` | same |
| `window.api` | `src/shared/client-api.ts` | same |
| Startup, resync, reconnect | `renderer/src/lib/install-api.ts` | same |
| Transport | Electron main's byte pipe to the Unix socket | WebSocket to `src/server/web-gateway.ts` |
| Host (window, perf, system) | preload | `browser-platform.ts` |
| Canvas | `App` | same `App`, plus touch (`useTouchCamera`) |
| A focused terminal | live in its card | the same `TerminalCard`, chromeless, full screen (`TerminalView.tsx`) |
| Ship it | `src/server/ship-it.ts` | same |
| Hands-free (below) | `desktop-hands-free.ts` from the renderer's `main.tsx`; the button in the toolbar, beside Control | `hands-free-mode.ts` from `main.tsx`; the button on the bottom bar |

The one switch is `surfacePresenterStore`: with `external` set, `App` keeps
every canvas card on snapshots and publishes which terminal is focused, and
`MobileApp` draws it. Focus, unread handling and the camera stay `App`'s.

Phone-only: the gestures, the key row, the composer (dictate → edit → ship),
the surface list, and the microphone button's dictation capture. Hands-free
is Voice Operator's, followed by the same code on both (see "On the Mac"
below).

## The terminal view

Just the terminal, at a grid that fits the screen above the bottom bar. That grid is *borrowed*
(`terminal-borrow-size`): the server keeps the surface's own size as a
persisted `homeSize` and gives it back when the view closes, when the phone
disconnects, or — if the server died mid-borrow — at its next start. A
deliberate resize on the desktop ends the borrow.

Touches never reach xterm (`terminal-gesture.ts`):

| Gesture | Does |
|---|---|
| drag up / down | scrolls — sent as wheel events, so the card's own routing picks the TUI's mouse protocol or the shell's scrollback, as on the desktop |
| swipe sideways, pinch in | back to the canvas the moment it goes far enough; the rest of the gesture pans or zooms the canvas (`handTouchToCanvas`) |
| tap | the composer, keyboard up, dictating — unless the last prompt shipped with the microphone off (`compose-mic-memory.ts`) |
| long press | a radial menu around the thumb: slide to **Keyboard** (the keyboard and extra-key row, typing straight into the terminal; *Hide keyboard* while it is up), and let go. Letting go in the middle does nothing |

On the canvas, a long press on a card is the desktop's ⌘-click: the
quick-actions toolbar; moving on without lifting drags the card instead.
On a terminal it carries one button the desktop lacks: copy the whole buffer
(scrollback and screen) as one line, its rows trimmed and run together — for a
long link the terminal wrapped, which xterm's own selection cannot get out on a
phone. The page has no clipboard over plain http, so the app writes it
(`copy-buffer.ts`, `NativeClipboard.swift`).
A long press on the bare background is the desktop's right-button drag: a
dot marks the press, and moving the finger down from it zooms out about it,
up zooms in (`useZoomDrag`); sideways is ignored.
The server rebuilds the bundle a couple of seconds after its sources stop
changing (`MobileBuildKeeper` in `src/server/mobile-build.ts`) and tells the
phone. Anything waiting — a server restart an agent flagged, a newer native
app, a newer page — counts on the rocket as a notification
(`update-notices.ts`), and in the toolbar sheet it opens, the button for each
marches its ants: **↻** (restart
the server), **Install the app** (the Mac builds and installs it:
`src/server/mobile-install.ts`, the same `install.sh`) and **Reload client**
(`updateActionsStore.ts`).
Pressing any of the three, here or on the Mac, lets go of Control first
(Off) and then puts up a screen that cannot be dismissed
(`UpdateBlocker.tsx`) until the page goes: for a restart, until the new server
answers and the page reloads; for an install, until iOS closes and relaunches
the app. Only a failure takes it down, with a toast.
These two sit after Help, where the desktop has fit-to-monitor, and only on the
phone (`mobileOnly` in `toolbar/registry.tsx`). A reload is not asked for while
a restart is, which reloads the page anyway, or while the app is behind, whose
replacement loads the new page (`clientStalenessStore.ts`). The build writes
`build.json` (its id and the native fingerprint from `ios/native-version.mjs`),
which `install.sh` also stamps into the app — see `update-check.ts`.

The bottom bar (`BottomBar.tsx`) is a solid band the canvas stops above: AI usage on the left, Control, the microphone and the hands-free button in the middle, the toolbar's rocket, which carries the notifications, on the right. It stays up over the toolbar sheet, where the rocket closes the sheet again, and over the terminal view, which stops above it (costing a few rows); it goes while the composer is open, which has its own microphone. Its left shows AI usage as [AI Spend Tracker](https://github.com/chriswa/ai-spend-tracker)'s menu-bar bars,
with the reading's age; the server reads the tracker's `--json` CLI
(`src/server/usage-tracker.ts`). Dictation streams 16 kHz PCM to the server, which
relays it through Voice Operator (`src/server/remote-dictation.ts`) — the only
process that may hold Wispr's rotating tokens. A dropped connection does not end
it: the server keeps it 30 s, the page keeps its audio and resends what the
server lacks on reconnect (`dictation-resume`), a stop waits for the connection,
and the resync reload waits for the dictation (`dictation.ts`, `reload-guard.ts`).

Stacked under the AI usage on the bottom bar, against Control, is the Mac's
system monitor as mini-stats (`~/mini-stats`) draws it in the menu bar
(`SystemStatsReadout.tsx`), shrunk to fit and without the bars' letters.
mini-stats writes what its menu-bar item draws, colours and sizes decided, to
`~/.mini-stats/menubar.json`; the server reads it every 2 s, but only while a
phone is watching (`system-stats-watch`, `src/server/system-stats.ts`).
Tapping either readout opens one panel with every set of figures (`MacReadouts.tsx`):
each mini-stats module's reading, and each usage window's used, elapsed and
time-to-reset. Where a provider has several accounts, every account gets its own
group of bars, named in the figures, with a line under the signed-in one's; the
others' numbers are the tracker's last reading of them, carried forward.

## Control: here, muted, or let go

The headset left of the microphone (`ControlButton.tsx`) opens Control's
transcript (below), and a tap does nothing else: taking Control, letting it go
and muting it are the transcript's buttons. The button says how those stand
(`ControlBadges.tsx`, shared with the Mac's toolbar button):

| Mark | Shows |
|---|---|
| arcs either side of the headset | sound: Control is unmuted on this phone; no arcs is muted |
| a big red X across the button | this phone does not hold Control |
| top right | the holder's name (*Mac*) while another device holds Control |
| bottom right | replies written here muted and not read yet, counted as the rocket does |

The button is filled, the headset dark on light, while the transcript is open.

Muted, Control stays on this phone but writes instead of speaking: its
replies go into the transcript, unread until read. The headset is dim while
Control is not here. A yellow ring shows while it thinks, and while anything is said
through it a ring in the colour of who is speaking — white for Control, a hue
of their own for an agent it quotes. The server takes each
of the transcript's presses as said outright (`receptionist-hold`: `mute`,
`take`, `speak-here`, `release`), so two devices pressing at once cannot cross.

Being muted is the device's own, separate from holding Control, and outlasts
handing Control away and back (`receptionistMuted` in the server state). The
transcript shows the two as one choice of what you get of Control's replies
here — **Off**, **Read** (held, muted) or **Hear** (held, unmuted) — since a mute matters only while Control is
here; Read mutes before it takes, so Control never arrives speaking. A muted phone is still Control's
listener when it is not connected, so it can sleep (`stay-awake.ts` lets it):
everything is waiting in the transcript when it wakes. Letting go of Control
altogether — nobody hears it, and it tells you what you missed when you are
back — is the transcript's **Off**.

Holding Control survives a reload, a server restart and a relaunch: while the
phone is disconnected Control does not speak to it (as Off), and as it
reconnects it holds Control again, muted or not as before. Hands-free comes
back on likewise (`hands-free-memory.ts`), except after the app is replaced.

"Hey Siri, Space term" opens the app, launching it if need be, and turns
hands-free on (`HandsFreeIntents.swift`, `native-hands-free-request.ts`). Siri
knows the app as "Space" too (`INAlternativeAppNames`), which is what makes
the phrase `\(.applicationName) term`; "Start hands-free in Spaceterm" does
the same. The app has to come to the front, since iOS opens no microphone
from the background, so a locked phone asks to be unlocked first. On a cold
launch the app holds the request for 90 s while the page loads.

## Control's transcript

The Control button opens the
whole conversation with Control above the bottom bar, with a box to type to it
(`ControlTranscript.tsx`, shared with the desktop, where it is a dialog).
It reads Control's full record
(`~/.spaceterm/receptionist/conversation.jsonl`), not its session, so
compaction never shortens it: it opens at the newest — or at the first reply
with words waiting for you, under a red Unread line — and loads older pages
as you scroll up.
Under the box to type in, centred: the Off / Read / Hear choice, then two
toggles, purple when on: **Verbose**, whether Control's activity shows between
its words, kept per device; and **Hold backlog**, which keeps anything on
Control's backlog from coming up on its own at a pause (`backlog-pause.ts`)
until it is turned off. It is Control's own, the same on every device and
kept across restarts (`receptionist-hold-backlog`); items still go on the
backlog, and asking Control what is next still brings one up. Above the box, while
replies wait unread: **Read aloud**, which reads them out on this device in
the voices they were written in — nothing goes to Control, and they count as
read at once, the transcript lighting each word as it is said and scrolling to
keep it in view — and **Mark all read**. A reading, like a part played again
with its own button, looks just as Control speaking does: the bar is gone,
the Control button shows who is speaking, and what stops Control stops it.
Above the box too, while Control has set anything aside, a yellow badge
counts the backlog; tapping it lists the items above it, oldest first, and
tapping it again hides them. The list closes with the badge when the last
item goes.

While it is open the bar stays up: the Control button is a down arrow that
closes it, and the microphone talks to Control, with what it heard appearing at the bottom. It and the toolbar sheet are screens, not
layers — opening one closes the other — and a one-finger sideways drag
dismisses either, as it leaves the terminal view (`swipe-dismiss.ts`), except
from the sheet's button strip, which scrolls sideways, a row's reorder handle,
or the transcript's text box. Agents Control quoted by handle alone
are named from the record and log (`transcript-names.ts`), since the name
registry forgets archived agents; one never named shows its title.

What you cut Control off in the middle of shows once you interrupt: the words
you never heard struck out, and, as dashed struck pills, "not done, cut off",
the actions that were waiting on them and so never ran, each with **Do it
now** to ask for it after all. While Control speaks, the word being said is
lit and the rest of the reply dim. Talked over hands-free, the cut is dated to
your first syllable, not to the moment the Mac decided you were talking to
Control: from then on Control was turned down under your voice, and unheard
(`cutInMsAgo` in `ReceptionistStopMessage`). The same holds when Control is
speaking on the Mac: the phone stops it, dated the same way, and Voice
Operator counts back to then (`heard_until`). The Mac's own push-to-talk needs
none of this — Voice Operator stops the voice on the key going down.

Words still waiting for you — written while muted, or cut off while you were
away or had moved to another device — sit under the red Unread line, with a
red edge on their bubbles, until you read them. Nothing counts as read for
being on screen: **Mark all read**, above the box to type in, says you have, and so does
typing your next message here. Speaking your next message instead strikes
them out as missed, so Control knows you never took them in.

Everything Control has said since your last message — its own words and the
agents it quoted, however many replies — can still be marked: tap a word,
struck or not, and everything up to it counts as taken in and everything
after as missed. Tap again
to move the mark, as often as you like, until you send your next message,
which locks it. Not while Control is speaking, when the voice decides. All of
it is recorded as transcript-only lines the model never sees (`amendHeard`,
`notDone`, `consumed` in `real-deps.ts`). The view follows new content while
you are near the bottom, including the circle that turns while Control
thinks; a button takes you back down when you are not.

An agent's name over what it said goes to that agent: its card, or, once
archived, the card whose archives hold it (the root when none does). Control's
own name is not a button.

Every part of a reply has a ▶ that plays it again on this device, in the
voice it was said in and with its "Kevin here." (replies keep their voices
and introductions in the record; older ones cannot be replayed). Control
holds its tongue while a replay plays, and talking over it just stops it.

**Keeping Control in step with what you took in.** Control writes knowing
everything it says, and assumes it was heard. The server's
`ConsumptionLedger` (`src/server/receptionist/consumption.ts`) follows what
you actually took in of each reply — heard, read, replayed or summed up — and
counts nothing taken in without evidence: a reply spoken through is heard,
one written while muted waits until you read it, and a cut-off one is heard
only up to the cut. Where you marked that you stopped is told to Control with
your next message, as "they stopped taking in your words after …, and cut in
there", so it answers from that point; other changes go with the next message
it gets, never with a turn of its own. So it never builds on a reply you have
not taken in, and stops repeating what you have since read or replayed.

## Hearing Control with the phone locked

While this phone holds Control, the app keeps itself running in the
background — locked, or with another app in front — so Control's reports and
answers are still heard. iOS suspends an app whose audio is not running, and
the page and its connection to the server go with it: the server then had
nobody to speak to, and saved it all for when the app came back. Now the page
asks the app to stay awake while it holds Control (`stay-awake.ts`), and the
app runs its audio engine without the microphone (`NativeMicrophone.swift`,
`Mode.speaker`): playback only, mixing with other apps' audio, playing
silence, and Control's voice through the speaker or AirPods. Hands-free's
microphone does the same job when it is on. Handing Control to the Mac, or to
nobody, or muting it, lets the app be suspended again.

It costs the battery a running audio engine, and does nothing once the app
has been swiped away; a call or Siri stops it until the interruption ends.
So does the page's own microphone — a held dictation, through WebKit — and
iOS never says when *that* interruption ends, so the app starts the engine
again itself once WebKit's capture closes. Until it has, the app reports
itself not awake and the page plays Control's voice; and a job the app says
nothing of within a few seconds is taken back and played by the page
(`native-speech-taken-back`), so a stopped engine can delay a reply but not
silence it. `native-stay-awake` and `native-awake-running` in the event record show it
coming and going, and the `native-heartbeat` while in the background says
whether the page still answers (`pageAnsweredMs`).

Control's voice reaches the phone as Voice Operator's speech on a device (its
DESIGN.md, "Speech on a device"). The page is a speaker on Voice Operator's
client socket, named by this phone's device id (`speech-link.ts`), over a
connection the server relays unread (`speech-link-*`,
`src/server/voice-operator-speech.ts`). Each reply is a Voice Operator job
naming no device: Voice Operator plays every job wherever it says the user
is, making it a sentence at a time and, when that is this phone, sending each
one here. The page plays it, through the app or itself as above, and says
when each sentence starts and finishes. Voice Operator keeps the job,
including how far the listener got when it was cut off. The server only
chooses which device Control speaks for. A reply waits up to three
seconds for a phone whose speaker connection is still coming up. If the
connection drops, Voice Operator ends what was playing at the point the
listener had heard.

### Told when an agent is blocked

When an agent stops on a prompt only you can answer — permission for a tool, a
question, or approval of a plan — the phone raises a notification at once. Its
title leads with the Mac and the agent's name, then the surface's title, which
the phone cuts short (`[Work] Alice: Fix the build`); its body leads with the
kind of prompt, then what it holds (`[QUESTION] Ship it now? …`,
`[PERMISSION] Bash: npm test — Run the tests`, `[PLAN] …`). Tapping it opens that terminal. Answering
the prompt, here or on the Mac, takes the notification away, and asking again
replaces it. There is none for the terminal you are looking at.

The server decides (`src/server/block-alerts.ts`) and sends it through Apple's
push service (`src/server/apns.ts`), so it arrives with the phone locked and the
app suspended or not running, as long as the Mac is awake and online. It takes
one file: an APNs key from
<https://developer.apple.com/account/resources/authkeys/list>, saved as it
downloads (`AuthKey_<id>.p8`) in `~/.spaceterm/`. The team and bundle id come
from `ios/Local.xcconfig`, and the app gives the server its address when it
opens (`push-token`, kept in `~/.spaceterm/apns-devices.json`). The app is
signed for development, so this is Apple's sandbox service; an App Store or
ad hoc build would need the production one.

Without a key, or if Apple refuses, the server tells connected phones over the
socket instead (`block-alert`), and the app raises the notification itself.
That needs the page running: on screen, or kept awake by holding Control or by
hands-free. The server log says which it was for every one (`[apns] Sent a
notification`, or `[apns] No notification sent: <why>`).

Each Mac the app reaches (`ios/macs.local`) sends its own, and each title
starts with which Mac it is, in brackets (`[Work] …`): the line in `~/.spaceterm/mac-name` if there
is one ("Work"), else the Mac's name from System Settings → Sharing
(`src/server/mac-name.ts`). Apple carries them, so the phone need not be on
that Mac's tailnet to get one — but each Mac needs its own copy of the key, and
learns where the phone is only when the app has connected to it, so after a
reinstall that changes the token, a Mac stays silent until the phone has
visited its tailnet once.

Each push also carries the Mac's host as the phone reaches it (`mac`), which
the page gives the server with the push token. Tapping one takes the app to
that Mac first (`WebViewController.follow`): onto whichever tailnet lists it —
the phone's own, or one the app joins — and to its page rather than another
Mac's on the same tailnet. The tap waits until that Mac's page is up, and is
dropped after five minutes if it never comes; if the Mac does not answer, the
app loads whichever does. A push from a Mac whose server predates this, or
that has not heard from the phone since, carries no host, and opens on
whatever page is showing, as before.

The key reaches another Mac through this repo, sealed with a password
(`src/cli/push-key.ts`): `npm run mobile:push-key -- seal` on the Mac that has
it writes `ios/push-key.sealed.json` to commit, and `npm run mobile:push-key --
unseal` after a pull on the other writes the key to `~/.spaceterm/`, and
`ios/Local.xcconfig` if that Mac has none. The repo is public, so anyone can
try passwords against the sealed file offline: use a long passphrase, and if it
ever leaks, revoke the key at Apple and seal a new one.

An agent can also notify you on purpose, with its `notify_user` tool. That goes
the same way and says back whether a phone was reached. Unlike a prompt, it is
shown even on the terminal you are looking at (`always`), which needs an app
built after 2026-11-12; an older one treats it as a prompt.

Control has the same tool, `notify_user`, which is how a reminder you ask it for
reaches the phone. Its notifications are titled Control and each carries an id
of its own (`control-…`) rather than a node's, so none replaces another and an
agent's block clearing never takes one down. Tapping one opens the canvas.

Taking a notification away from a suspended app is a quiet push, which iOS may
delay or drop, and which never reaches an app that was swiped away, so one can
outlast its prompt. Tapping it still opens the terminal.
`native-notification` in the event record shows registration and each one.

### Music from other apps

In the iPhone app, Spotify or any other app's audio always comes back after
Spaceterm has had it. WebKit could not manage that: its recording and its
playback type both interrupt other audio, and it deactivates without
notifying others, so music it stopped stayed stopped. So in the app every
dictation uses the app's own microphone (`held-microphone.ts`), and the
page's idle type is ambient, WebKit's one type that mixes. The app then
decides what other audio gets (`Others` in `NativeMicrophone.swift`):

- **turned down** while a dictation's microphone is open, and for two
  seconds after (`duckHoldSeconds`), so a dictation flows into Control
  thinking without the music swelling between; and while Control thinks or
  speaks aloud here (`duck-others.ts`, which waits `DUCK_RELEASE_MS` before
  letting go);
- **left alone** otherwise.

Never paused. iOS has no way for one app to mute another: the only way to
stop it is a non-mixable session, which interrupts it, and Spotify takes an
interruption as a pause. From October 12 to 13 the dictation did exactly
that ("muted"), with the music told to carry on after; now every session
of the app's mixes. `other-audio` records each time other audio starts or
stops, with what the app's audio was doing then.

Hands-free's held microphone never changes the session for any of this, as
each change would drop the AirPods' microphone link. Voice processing turns
music down instead (`voiceProcessingOtherAudioDuckingConfiguration`, at its
most rather than its least), which works on the running engine, in the
background too — only while hands-free takes a dictation down
(`followHandsFree` in `duck-others.ts`, `hands-free-dictating`).
`native-voice-ducking` shows each change.

On headphones — AirPods, any Bluetooth or wired set — hands-free runs as a
dictation does: no voice processing, and music turned down for the whole
session (`holdOnHeadphones`, decided when it starts and when a headset
comes or goes). Voice processing's voice-chat mode was what paused Spotify
for the whole of hands-free; a dictation, without it, had Spotify play on.
In an ear nothing played leaks into the microphone, so there is nothing to
cancel: the app still plays Control's voice and hands-free listens through
it, so "Control" still cuts it off (`echoFree` in the app's state). On the
phone's own speaker hands-free keeps voice processing, which does pause
Spotify.

Switching the app's active session between playback and play-and-record
pauses Spotify until a deactivation lets it carry on. So leaving the
microphone the session is given up first; going to hands-free's microphone
from the engine kept up for Control it is given up too, half a second before
the microphone (`releasePauseSeconds`). A dictation from that engine still
switches in place, for speed, and pauses Spotify until Control is done.
Otherwise no microphone is preceded by a deactivation, and never at once: a
deactivation followed at once by the microphone brought the AirPods'
microphone link up at 48 kHz sending only zeros, every time — twice on
October 13 the AirPods then needed the iPhone restarting. So a microphone keeps the treatment of
other audio it was activated with, and music is let back up when the
microphone goes. `other-audio` says when other audio plays, but counts the
page's own sonar and cues, which go through WebKit's process, as other
audio too.

iOS applies any session's treatment of other audio only when it is
activated, so each change brings the app's session up again, deactivated
between with `notifyOthersOnDeactivation`, which lets music back up.
Ambient's cost: the Ring/Silent switch silences the page's own sounds, the
sonar and the cues. `native-duck-others`, `native-duck-hold-ended` and the
`others` field on `native-awake-running` / `native-mic-running` show it.

The app's audio session is changed on its own queue, never the main thread:
activating it blocks for a second or two while AirPods change profile, and
on the main thread that froze the screen after every dictation.

Hands-free never runs on the AirPods' 48 kHz microphone link: it knocks out
Spotify, which hands-free plays under, and comes up on its own often. A
hands-free start that comes up at 48 kHz is activated again at once, up to
three times; still at 48 kHz, it is refused and tried again after 0.5, 1, 2,
4, then every 8 s until it gets 24 kHz, which has heard every time (Voice
Operator's SDK, `VoiceAudioEngine.swift`). Each try is in the record as
`native-mic-rate`, with the rate either side and whether other audio was
playing, to find what leaves Spotify paused. A dictation takes 48 kHz,
asking for iOS 26's AirPods high-quality recording
(`bluetoothHighQualityRecording`): without it that link sent only exact
zeros, every time. `native-mic-running`'s `highQuality` says whether it took.

The app's audio session is changed on its own queue, never the main thread:
activating it blocks for a second or two while AirPods change profile, and
on the main thread that froze the screen after every dictation.

## Control mode: the canvas stops

While Control's transcript is up, or the screen is off, the phone is only
talking to Control and nothing on the canvas could be seen, so the canvas does
nothing (`control-mode.ts`):

- It is covered, as under the terminal view: the background, card painting,
  camera flights and the clock behind the elapsed captions all stop.
- The server stops sending it terminal snapshots (`canvas-pause`,
  `src/server/snapshot-delivery.ts`). They were nearly everything the phone
  received — about 6 MB a minute with 25 terminals, parsed with the screen
  off — and are dropped, not queued: on the way back the server sends each
  card's screen as it now stands.
- The freeze and memory instruments (`diagnostics.ts`, `memory-probe.ts`)
  stop; the memory probe runs only while the canvas is on screen.

Everything else still arrives and lands in its store, so leaving Control mode
replays nothing. Agent spend and the mini stats carry on as before.

### The canvas is not always mounted

Paused, a mounted canvas still re-renders on agent updates and holds every
card, so it is only mounted while it might be looked at
(`canvas-lifecycle.ts`):

- **A start with the transcript up mounts no canvas at all.** The transcript
  reopens as it was left on this device, on the phone and the Mac alike. The
  canvas first mounts when you leave the transcript — closing it, the rocket's
  surface list, or an agent's name in it.
- **The screen going off, or another app coming in front, unmounts it at
  once**, with the terminal view and composer that are part of it.
- **Five minutes with the transcript up unmounts it** too. An open composer
  keeps it through both, and it is looked at again every five minutes.
- **Coming back** to the transcript leaves it unmounted. Coming back to the
  canvas or a terminal mounts it again, and App restores the camera and focus
  it saved, which puts you back on the same view or in the same terminal.

What the canvas did that the rest of the phone needs now lives outside it:
the server sync, which fills the stores everything reads, is held by
`main.tsx` for the page's life (`retainServerSync`), and toasts have their own
host (`ToastHost`). A focus request made with no canvas — an agent's name in
the transcript — waits for it, and App takes it once it has placed the camera.
A Control camera follow while it is unmounted is not kept. `canvas` events in
the record say when it comes and goes.

Whether it holds is in the event record: `control-mode` as it comes and goes,
and a `page-work` event every minute — messages and kilobytes received (the
heaviest types in `byType`, `[count, kb]`), the time spent handling them
(`handlingMs`), and how much of the minute was in Control mode
(`controlModeS`). A minute in Control mode should be kilobytes, not megabytes.

## The microphone

The big button in the middle of the bottom bar (`MicButton.tsx`) is the
phone's microphone, and only that; the rules for its looks are pure, in
`mic-button.ts`. It is a plain button: no long press, no drag.

| Gesture | Does |
|---|---|
| tap | speak to Control, and tap again to send. Over an answer, cuts it off and listens |
| tap while it is starting | gives up on starting |
| tap on red | tries again |

Every button in the bottom bar sinks and brightens the instant a finger lands
(`press-feedback.ts`), before anything the press starts has happened, so a
press that was taken is never mistaken for one that missed.

It looks the same however the listening started — a tap, "Control", words
said always listening, or a composer's dictation:

| Look | Means |
|---|---|
| grey | the microphone is closed |
| outlined, a gold spark running round | hands-free is on, waiting for the microphone (the hands-free button shows the spark too) |
| white, lock badge, thin white ring | hands-free holds it, streaming to Voice Operator, which listens for "Control" |
| dark, a gold spark running round the rim | a tap was taken and the microphone is starting — AirPods playing music take seconds to switch. Don't talk yet |
| dark, amber icon and spark | it did not start; trying once more by itself (the app's microphone needs no second tap) |
| solid orange, level bars | your voice is leaving the phone, whatever started it — the bars are its level (`mic-level.ts`, fed by each dictation). Only once sound is really arriving |
| orange, a white spark running round | waiting for the words |
| solid red, "!" | it failed; the message above says why, for 8 s. A tap tries again |

A small badge at its top right is where sound is going now, as the iPhone app
reads iOS's route (`audio-output.ts`): a speaker, headphones (AirPods or any
Bluetooth or wired set), or, in yellow, an ear for the earpiece or a dot for
anything else. Nothing on the phone chooses the route — iOS sends sound to
headphones while they are connected and to the speaker otherwise — so the
badge is there to make a wrong route visible. There was once a Speaker /
Earpiece choice, for holding the phone to the ear; it is gone. Only the app
can say; in a browser there is no badge.

Orange is the **MIC** label's (below) and iOS's own dot. What Control is
doing never shows here: its own button says that.

A composer's dictation carries on after its composer closes
(`dictation-session.ts`). The button stays up while it does, orange, and a tap
opens the open terminal's composer, which takes it over to stop or ship it; on
the canvas, with no terminal open, it only says so.

## What the phone makes you feel and hear

The microphone's states are haptics, not tones (`nativeHaptic`,
`native-microphone.ts`): a tone at the start or end of a dictation competed
with the ducking and echo cancellation around the microphone, and played into
AirPods still switching profile. Two patterns only:

| Haptic | Means |
|---|---|
| one tap | your words are being taken down: sound is arriving after a tap, or hands-free heard "Control" |
| two taps | hands-free took your words down, and is always listening: no "Control" needed next (also any recording over and on its way) |
| three taps | hands-free took your words down, in split attention: "Control" is needed next |

Speech hands-free is still checking buzzes nothing — every cough would — and
shows as the thick white ring. Haptics come from the app only (iOS gives a
page no vibration). On screen they are short taps. In a pocket or with the
screen locked, iOS plays no taps — UIKit's feedback generators and Core
Haptics are both kept to the app on screen — so the app uses the one
vibration iOS lets a background app play, `kSystemSoundID_Vibrate`, while
its audio is running (hands-free holding the microphone, or Control held
here): a buzz of about 0.4 s each, chained, so the patterns are the same
counts, longer. The phone's Sounds & Haptics settings can still silence it.
That needs the app built since this was added (`haptics: 2` in its state);
an older one taps on screen only. Every haptic is a `haptic` line in the
record, and a `native-haptic` line says how the app played it.

Sounds are few, and only where replies are **Hear** — this phone holds
Control, unmuted; on Read or Off the phone makes no sound of its own
(`cuesAudible`, `cues.ts`):

| Sound | Means |
|---|---|
| sonar, a soft repeating echo | Control is thinking, or its voice is being made (`thinking-cue.ts`). Looped by the app where it can, like the pending tone, so the screen lock, the Ring/Silent switch and hands-free's ducking do not silence it; else the page plays it (`playThinkingSonar`, cues.ts; `thinking-sonar` and `native-pending-tone` with `tone: sonar` in the record) |
| "beep boop", soft, stepping down | Control finished and chose to say nothing — not a failure (`control-tones.ts`) |
| two low notes | something failed: the microphone, a transcription, or Control |

Hands-free's own tones play whatever Off / Read / Hear is set to, and the app plays
them, so the Ring/Silent switch does not silence them (`playHandsFreeCue`):

| Sound | Means |
|---|---|
| three soft steps up | hands-free is ready: Voice Operator is listening (its `ready` cue) |
| two notes up | hands-free has begun taking your words down |
| two notes down | your words are taken down, and hands-free is always listening: no "Control" needed next |
| G5 twice, then up to C6 ("da-da-ding") | your words are taken down, and hands-free is in split attention: "Control" is needed next — after every utterance there, and as "Operator, hang up" or "Operator, lock" moves you there |
| a high sparkle, rising to a note left hanging | "dictate …": the words were kept, not sent to Control — on the Mac's clipboard, or on the phone for the Action button |
| the same sparkle, answering it home | the Action button took the last "dictate …" for the clipboard (played by the app, `dictationCopied`) |

The microphone button leaves Control where it is — it does not bring Control
to this phone; the transcript's holder badge says where it is. When nobody
holds Control, its words are still taken but no reply is coming, and a
short odd tune says so — a tritone leap up, a stutter, a drop, a pause, then
a leap to a long high note — played the same way as hands-free's tones (`playHeardUnattachedCue`).

## Hands-free: "Control, …"

The hands-free button right of the microphone (`HandsFreeButton.tsx`, an ear
with a voice arriving at it), always on the bar, is the always-listen switch:
a tap turns it on, and another off. While it is on, start talking with
**"Control"** — "Control, what's Kevin doing?" — and just keep going. The
phone taps once (a haptic) and the button turns orange; nothing waits on
that, since the dictation is fed everything from your first syllable. When
you are done, just stop. Two taps mean it was heard and sent: "Control" comes
off the front, and the rest goes to Control, which comes to this phone.

**Voice Operator runs hands-free**, on the Mac (its `DESIGN.md`, "Hands-free",
and `docs/hands-free-plan.md` for why it moved there). Everything that
listens and decides happens there: the speech detector (Silero VAD), whether
speech began with "control" (Apple's on-device model, never Wispr), your
attention and the phrases that move it, when you have finished (turn-1-mini, a streaming
end-of-turn model: half a second after its score first reaches its threshold
in a pause, unless you speak again; failing that, a silence timeout of three
seconds, growing to four at most in a long dictation), the transcription with
your provider, and the cue after each utterance. Spaceterm is one of its
consumers, registering "control" and its alias "patrol" (`hands-free.ts`):

- **In the app**, Voice Operator's iOS SDK owns the microphone and Control's
  voice (`NativeMicrophone.swift` is now a thin bridge to it) and streams the
  microphone to Voice Operator; the page carries its lines to the server
  (`hands-free-stream-*`), which passes them through
  (`src/server/voice-operator-hands-free.ts`). A dropped connection resumes
  where it left off: the SDK keeps a minute of audio until Voice Operator has
  it. The hold (`held-microphone.ts`) is the switch, as before; the stream
  follows it. In a browser there is no SDK, so the hold is only a held
  microphone for AirPods.
- **Control hears it from the server**, which reads every message from Voice
  Operator before any page does, the phone's and the Mac's alike: it gives
  Control your words, "Control" taken off, moving Control to the device you
  said them on, quiets it on a quiet phrase, and stops Control when you cut it off. Pages only show
  hands-free and play its sounds, so your words reach Control once however
  many windows are open. The server registers "control" with Voice Operator
  only while a phone or desktop client is connected.
- **What it shows** comes from Voice Operator's messages, animated here, and
  all of it on the hands-free button, the same on the phone and the Mac
  (the microphone button only turns orange while your words are taken
  down): a thick dark ring while speech is checked for "Control"; an orange
  ring round it while hands-free is always listening; and
  while a dictation runs, the button's two halves — **left, yellow**,
  turn-1-mini, which ends the dictation: its latest
  answer, a **red line** at its threshold (0.5 for now; Voice Operator sends it), and a dark tick at its highest
  since the pause began — half a second after it first reaches the line the
  dictation ends, unless you speak first; **right, magenta**, the quiet since you last
  spoke, ending it at the top (3 s, growing to 4 s at most in a long dictation).
  Both hold while what you said is sent, so you can see which ended it.
  While our own voice plays out loud — Control on the phone's speaker, Voice
  Operator on the Mac's — hands-free does not listen (it would take that voice
  for you), and the ear is **greyed and struck through**, as a muted
  microphone is, until it listens again; its tooltip and label say so.
  AirPods or a headset never cause it (Voice Operator's `standingAside`).
  While it is on, a **badge** in its lower right corner says where the sound
  goes (Voice Operator's `setup`): headphones for a headset, where "Control"
  cuts our voice off; an amber speaker for the phone's or the Mac's own
  speaker, where it stands aside instead; "?" for a route Voice Operator
  cannot tell. With Voice Operator's echo cancellation experiment on (its menu
  checkbox) and listening through our voice on the speaker, the badge is a
  **teal** speaker sounding waves, and only "Control" cuts in.
- **Its cues** are Voice Operator's to call and this device's to play: three
  soft steps up as it is ready, two notes up as your words begin to be taken
  down, and — the moment they are transcribed — the cue for the mode you are
  now in: two notes down always listening, "da-da-ding" (G5, G5, C6) in split attention.
- **Your attention** — whether you need to say "Control" first — is Voice
  Operator's to keep (its DESIGN.md, "Attention"), the same on every device.
  Two modes:
  - **Always listening**: anything you say goes to Control without
    "Control" — a cough or filler ignored — including cutting Control off
    mid-reply. **"Operator, call Control"** comes here.
  - **Split attention**: only what starts with "Control" goes to Control,
    and the next thing needs "Control" again; everything else is ignored,
    silently, so you can talk to people in the room. Turning hands-free on
    starts here, and **"Operator, hang up"** (or "disconnect", "end call")
    comes back.

  Nothing moves between them by itself: there is no timeout, no alarm and no
  deciding beep. Every phrase that moves attention is said to Operator
  (Voice Operator's DESIGN.md, December 7); bare, they are only words.
- **"Operator, lock"** — or "end conversation", "stop talking", "stop
  listening", "shutdown", all after "Operator" — is for when someone near you
  needs you: Voice Operator's speaker stops (`{"type":"speaker","on":false}`
  on the hands-free connection) and nothing is heard until "Operator,
  unlock". Control treats that as the user being away: its voice cut off, its
  replies unspoken and noted as missed, and when the speaker starts again it
  gets a turn to tell you what you missed, as when a device comes back. Typed to
  Control, or sent from the microphone button, the old quiet phrases still
  quiet it (`src/shared/control-shutdown.ts`).
- **Speaking to Control hands-free** brings Control to that device, its
  replies as the device has them: on Read it stays Read.
- **Interrupting Control.** Anyone speaking over Control's voice turns it
  down at once; once Voice Operator says it was for Control, it is cut off
  (`cut-in`), counted to when you began talking. If nothing is caught after
  "Control", Control says it had not finished and carries on.
- **A phone call** takes the microphone. The app's engine (Voice Operator's
  SDK, `EngineStartGate`) starts nothing while a call is in progress, and
  starts again when the last call ends; Voice Operator puts back the
  attention, split or always listening, and Operator's lock that the phone
  had before. Restarting the engine during a call (an empty route, no input)
  was what killed the app on December 7.
- **"Operator, lock"** drops everything until "Operator, unlock" — Voice
  Operator's stray-voice lock, above split attention (its DESIGN.md). Here
  it is only the speaker stopping, above.
- **Voice Operator restarting** leaves hands-free on, getting ready (the
  spark), and it starts again by itself once Voice Operator is back.
- **So does a Spaceterm restart**: whether hands-free was on is remembered
  (`hands-free-memory.ts`) across the server restarting, the page reloading
  and the app or desktop client relaunching — not across the app being
  replaced, which starts with it off. On the phone, a session the server took
  more than Voice Operator's 10 s to come back to starts afresh, unnoticed.
- **Why it did or did not trigger** is Voice Operator's record now:
  `~/Library/Application Support/VoiceOperator/hands-free/decisions.jsonl`
  and its `clips/`, with what Apple's model heard and what turn-1-mini made of
  every pause.
  `~/.spaceterm/mobile-events.jsonl` keeps this side's view: the phase, the
  cues, cut-ins, and how many characters went to Control.

### "Dictate …": words for the clipboard, not for Control

Words that start with "dictate" — said where any words reach Control, always
listening or after "Control" ("Control, dictate see you at six") —
go nowhere near Control: the server keeps the rest on the device they were
said on (`routeHandsFreeWords`, `dictatedText` in
`src/server/receptionist-words.ts`; `dictation-kept`), and a sparkle says so.
"Dictate" is no wake word: Voice Operator knows nothing of it, so in split
attention a bare "dictate …" is only speech without "Control".

- **On the Mac** the first window puts them on the clipboard (Electron's,
  which needs no focus).
- **On the phone** iOS will not let the app set the clipboard from the
  background — a write is dropped without an error, from the app and from an
  App Intent the Action button runs alike (tried on the iPhone, November 1
  2026). The app keeps them (`NativeDictation.swift`), and copies them at
  once only when it is in front. The Action button copies them, with a
  shortcut shaped like Wispr Flow's "Quick Dictation to Clipboard": the
  app's **Get Last Dictation** (`DictationIntents.swift`), Shortcuts' own
  **Copy to Clipboard**, and nothing shown — the Dynamic Island says it
  ran; a notification of what was copied was in the way. Nobody
  builds it: the toolbar sheet's Action button button (far right) has the
  Mac write it and sign it (`shortcuts sign`,
  `src/server/action-button-shortcut.ts`); the app fetches it and puts up
  iOS's Open In sheet, where Shortcuts opens it — tap Shortcuts, then Add
  Shortcut (`NativeShortcutImport.swift`, `action-button-setup.ts`).
  Shortcuts' `import-shortcut` link is no use here: it refuses any URL but an
  iCloud link as invalid, without fetching it, and Safari only offers a
  download. Choosing it in Settings → Action Button is left to the user, as
  iOS lets no app do it. Pasting into the field in
  front is beyond any shortcut: only a keyboard extension can type into
  another app.

### On the Mac

The same button sits right of Control in the toolbar (`chrome="toolbar"`).
There it switches Voice Operator's hands-free on the Mac's own microphone
(`desktop-hands-free.ts`, through the server's connection to Voice Operator);
the page holds no microphone. What differs:

- **macOS 26 or later**: below it the button is disabled, its tooltip saying
  why (`handsFreeBlocker`): Voice Operator's check uses SpeechTranscriber.
- **Control's voice** is Voice Operator's, and Voice Operator does not listen
  while it speaks on the Mac's speakers, so cutting Control off by voice
  needs a headset.
- **A Fn dictation** has the microphone to itself: hands-free stands aside
  until it ends.
- **Every window shows it, one plays it**: with a second client open, both
  hands-free buttons follow Voice Operator, but only one window plays its
  cues.
- **No haptics**: the cues play in the page.

## Notifications

The rocket (`RocketButton.tsx`) carries the phone's notifications, which are
the updates above (`update-notices.ts`): with any waiting it has a count, and
a ring pulsing out while any is unread, which ends once the toolbar sheet has
shown it. Unread is per phone, and survives a reload but nothing longer.

## The audio and lifecycle record

Every microphone, dictation, playback and app-switching event the phone sees
is appended, one JSON object per line, to `~/.spaceterm/mobile-events.jsonl`
on the Mac — forever, outside git — for tracing a microphone that did not come
back, or an answer that talked over a dictation. `mobile-events.ts` keeps
events in the page's storage until the server acknowledges them, so a dropped
socket, a suspended page or one iOS killed loses nothing; the server
(`src/server/mobile-events.ts`) skips a resent batch's duplicates.

Each line has `kind`, `t` (the phone's clock), `detail`, and `ctx` — the
hold, hands-free phase, dictation, audio session and whether anything was
playing at that moment. `src: "native"` lines come from the iPhone app
(`NativeEvents.swift`), which keeps running in the background while iOS
suspends the page: launches (and whether the last run ended in the
background — killed — or terminated), background and foreground, screen lock,
calls, audio interruptions, route changes with the inputs and outputs before
and after (AirPods coming and going), the input muted from the AirPods stem,
another app wanting quiet, WebKit taking the microphone, Low Power Mode and
heat, page loads, and a `native-heartbeat` every minute with the audio
session, the microphone's seconds heard and peak level, how long an
interruption has gone unended, and whether the page answers a ping.
`src: "server"` lines are what the server saw: the phone connecting and
disconnecting, and speech jobs sent to it and how each ended.

For a stalled connection — speech and the wake word's answer arriving
seconds late — each side says its part. The server records every sentence of
speech as it leaves (`speech-audio-sent`: size, how long it took to make, and
how much was already queued to the phone), and `electron.log` has the web
gateway's `[web-gateway] output backing up` / `backed up for` and `slow
pong`. The page records each sentence's arrival (`speech-audio-received`,
with `lateMs` against the server's clock), the socket opening and closing
(`socket`), nothing from the Mac for 8 s (`downlink-quiet`) and the gap when
it is heard from again (`downlink-gap`, with what arrived), and on being
shown again how long since the Mac was last heard from
(`downlink-on-visible`; `downlink-watch.ts`). The app records the network
path changing (`network-path`: the interfaces, the VPN's among them, and
whether the path is satisfied).

    jq -c 'select(.kind | test("speech-audio|socket|downlink|network-path|app-foreground|app-active|visibility|screen-"))' ~/.spaceterm/mobile-events.jsonl

Nothing is fired into the void. The app numbers its events (`nativeSeq`) and
keeps them in a file until the server has written them: the page records
them, the server acknowledges the batch, and only then does the page tell the
app it may forget them. Every new page is handed all the app still holds; the
page skips what it already has, and the server skips any `nativeSeq` it has
written, across restarts too.

A page has no event for being put to sleep; a `woke` line with `asleepMs`
says it was, and `heartbeat` lines say it was still running while hidden.
Nothing said is recorded here — only lengths.

For a microphone that did not come back: `audio-interruption-began` says
whether the page's own microphone was open (`pageMicrophone`), and app
events say how long an interruption has gone unended. iOS rarely ends one —
the page's own sound starting is the commonest, and is never ended — so the
app starts its engine again itself (`native-engine-recovering`: after an
interruption, on coming back, or found stopped), never while the page's
microphone is open (`native-restart-deferred`), as that took the microphone
from it. `mic-permission-changed` is the permission changing in Settings.
`web-mic-silent` is WebKit's microphone handing back a live track that sends
nothing, seen after the app has been away and lasting until it is
relaunched; the dictation carries on with the app's own microphone, and so
does every later one on that page.

In the app, once hands-free is on, the page opens the app's microphone once
and never closes or reopens it until hands-free is turned off
(`installNativeHold`). The app keeps it going: in place after iOS stops its
engine or it stalls (`native-mic-stalled`, `inPlace`; a new engine only if a
second stall follows within 15 s), and on a new engine when AirPods come or
go, or when it would not start. The page records a stall (`hold-stalled`,
`hold-recovered`) but does not act on it: it used to close and reopen the
microphone after three quiet seconds, and each time the AirPods dropped out
of their microphone link, and with the screen locked iOS refused to record
again.

A stall is either no audio from the engine or only exact zeros from the
input (`native-mic-stalled` says which). The app restarts for it in place,
then on a new engine, then less and less often (`native-mic-stall-restart`),
never every two seconds — that flipped the route between the earpiece and
the AirPods, the badge with it. There is no switch to the iPhone's own microphone, and no giving the
Bluetooth link up to take it again: tried October 13, that left the AirPods
without their music link to the phone until they were put back in the case.

Voice processing (echo cancellation) is for hands-free only, and is left off
over a Bluetooth route faster than 24 kHz (`voiceProcessingRate`, asked for
as the preferred rate): there every voice-processed start heard only exact
zeros, while 24 kHz ones heard, and 48 kHz ones without it did too. Each
time, the restarts that followed went on to leave the AirPods' link to the
phone broken. `native-mic-running` has the rate and whether it was on;
`native-mic-stalled` has the rate and every input iOS offers. The page is told
(`native-silent-input`), and the hold shows it waiting. A dictation goes
orange on the first sample that is not exactly zero: a live microphone in a
quiet room sends noise at once (95 heartbeats with the microphone running,
none with a peak of exact zero), so this is the microphone being live, not
the user speaking. A dead one sends zeros, and after two seconds the
dictation fails saying so.

    jq -c 'select((.kind | test("no-audio|web-mic-silent|recovering|deferred|hold-stalled|hold-recovered|native-mic-stall|silent-input|relink-bluetooth")) or .detail.why? == "it stopped delivering")' ~/.spaceterm/mobile-events.jsonl

Every cue is a `cue` line with its gain, its peak in dBFS counting any cue
it overlaps (`overlapping`), and whether it had to wait for a stopped audio
context (`waiting`). A cue that waited is played when the context runs again
only if it is fresh; otherwise, or when a newer cue replaces it, a
`cue-dropped` line says so (`cues.ts`, `CueTracker`) — iOS used to save them
all up and play them together, loudly.

**Seeing the turn model.** The left half of the hands-free button is
turn-1-mini's latest answer in a pause, with its threshold and peak (Voice
Operator's `gauge`), the right half the quiet against the patience
(`endSilence` in `hands-free.ts`); see "Hands-free" above. Voice Operator's
record has a `pause` line for each pause, and a `mini-ending` line each time
turn-1-mini crossed its threshold.

    jq -c 'select(.kind | test("interruption|route|hold|native-mic"))' ~/.spaceterm/mobile-events.jsonl
    jq -c 'select(.kind | test("^cue"))' ~/.spaceterm/mobile-events.jsonl

**What was said, kept on purpose.** Voice Operator keeps the other half in
its `hands-free/decisions.jsonl` (see "Hands-free" above): each trigger-word
and speech check with what Apple's model `heard` and whether it counted, and
each pause and dictation — every line timed, checks with their audio in its
`clips/` (16 kHz WAV, the newest 400 kept). So a "Control" heard as "patrol"
can be found and listened to.

    jq -c 'select(.kind == "check" and .match == false)' ~/Library/Application\ Support/VoiceOperator/hands-free/decisions.jsonl

While a dictation is sending your voice to be transcribed, an orange **MIC**
sits above the Dynamic Island (`MicIndicator.tsx`); it pulses while the words
are waited for. While the microphone is merely held open for hands-free, the
same place shows “let me turn this off” in cyan, a reminder of the phrase
that quiets Control; MIC replaces it whenever it shows. It uses only the strip above the island — iOS widens the island for Now
Playing and the like, and a page cannot see that — so the island's top (an
iPhone 17's) is the one measurement, in `mobile.css`.


### AirPods incidents

The AirPods' bad spells, and the iPhone restarts that ended them, are kept
apart as well, in `~/.spaceterm/airpods-incidents.jsonl` — the same lines,
written by the server (`isAirPodsIncident`, `src/server/mobile-events.ts`):

- `airpods-bad-state` — a Bluetooth microphone that came up faster than
  24 kHz without high quality on, or sent only digital silence. With what
  came before: the rate, the previous start's rate, the inputs iOS offered,
  seconds since the app launched and since the AirPods connected, whether
  the session was given up first, high quality supported / enabled before
  and after asking.
- `airpods-recovered` — sound from it again, and how.
- `iphone-restarted` — the app's first launch after a restart, from the
  boot time (`NativeEvents.swift`), with any incident still open then: the
  scenario where only a restart brought the AirPods back.
- `app-launch` with an incident still open — the app killed or relaunched
  mid-incident.

Every microphone start, good or bad, is a `native-mic-start` in the main
record with the same context, so a good one can be set beside a bad one.

## Running it

```
npm run mobile:build      # → out/mobile, served by the server on 127.0.0.1:7391
                          #   (the server also rebuilds it in the background on
                          #   startup whenever a source is newer than the build)
npm run mobile:link       # prints the pairing URL (and the tailscale serve step)
```

The gateway binds loopback only and requires the token from
`~/.spaceterm/web-token` on its socket. `tailscale serve --bg 7391` exposes it
to your tailnet with HTTPS, which Safari needs before it will open the
microphone. `SPACETERM_WEB_PORT=0` turns the gateway off.

## The iPhone app (`ios/`)

A native wrapper: one full-screen `WKWebView` on the gateway's tailnet URL,
which exists for what a browser tab cannot do — no browser chrome, a
microphone permission that sticks, and no form bar (AutoFill icons, ⌃ ⌄ Done)
above the keyboard (`FormAccessoryBar.swift`). It also reloads the page if iOS
kills its process. Everything else is the web app, so most changes need no
rebuild of this.

```
npm run mobile:ios        # build, sign, install on the paired iPhone, launch
```

With more than one iPhone paired with the Mac, the script will not guess.
The app makes itself an id the first time it runs (`spaceterm.installID` in
its UserDefaults, which updates keep), and its install button sends it
(`window.spacetermInstallId`); the script reads each paired iPhone's copy of
the app's preferences back (`devicectl device copy from`, about a second a
phone) and installs on the one that holds it. From a terminal,
`SPACETERM_IOS_DEVICE=<name>` says which instead. And `~/.spaceterm/iphones`,
if it exists, names the only phones the app may go on (a device name or UDID a
line): another paired phone, kept paired for other software, is never a
candidate however it is asked for, and neither is one paired later. On December 7 a guess put the
app on another iPhone paired with the Mac, and the phone that asked waited for
its replacement forever; a success that reaches the page now means exactly
that, and it says so and stops waiting.

A phone that moves between tailnets — home and work, say — needs every Mac's
address, and the app tries them all at launch and keeps whichever answers
first. `ios/macs.local` names each Mac by tailnet host name, one per line. It
is not committed, since host names identify you and your machines, so each Mac
you build on needs its own copy (the committed `ios/macs` is an empty
placeholder, read only when there is no local list).
`~/.spaceterm/other-macs` (private, since it carries tokens) holds the other
Macs' pairing URLs, one `npm run mobile:link -- --url` line each. The build
refuses, saying what to fill in, when this Mac is not in the list or a listed
Mac has no line in `other-macs` (`src/cli/mobile-macs.ts`).

The app can also join a tailnet by itself, beside whatever the Tailscale app
is connected to: a work tailnet run on a Tailscale-compatible control server
(Atoll, Headscale), say, while the phone stays on your own. The toolbar's
tailnet button (`native-tailnets.ts`), or "Tailnets…" on the page shown when
no Mac answers, opens a native sheet (`TailnetsView.swift`) to add, edit,
remove and switch between them. Each has a control server (blank for
Tailscale's), this phone's device name, an optional auth key, and its Macs'
pairing URLs. "This phone's network" — the Macs built in, reached through the
Tailscale app — stays the default and is always there.

The node is libtailscale (tsnet) in-process (`TailnetNode.swift`), built from
Go by `libtailscale.sh` into `build/libtailscale/`, pinned to one commit;
install.sh runs it, so a build needs Go (`brew install go`). Without an auth
key, the first connection shows a Sign in link that opens the control server's
login in Safari; the app carries on once you come back. Its login, keys and a
`tailscale.log` live in the app's Application Support under `Tailnets/<id>/`.
The page and the address race reach the tailnet through the node's SOCKS5
proxy on loopback (`WKWebsiteDataStore.proxyConfigurations`), which resolves
tailnet names itself. iOS can take a suspended app's listening socket, so on
coming back to the foreground the app checks the proxy still answers and
restarts the node if not. The event record shows `tailnet-*` events.

Signing is per person, so it is not committed either: `ios/Local.xcconfig`
holds `DEVELOPMENT_TEAM` and `PRODUCT_BUNDLE_IDENTIFIER`, and `install.sh`
passes it to `xcodebuild -xcconfig`. Without it the build stops before doing
anything and prints the file to write, with the team ids Xcode is signed in to
on this Mac (Xcode → Settings → Accounts). A free Apple ID works; its builds
expire after seven days.

Once only: accept Apple's latest Program License Agreement at
developer.apple.com (signing fails until you do); pair the phone in Xcode →
Devices and Simulators by cable and tick "Connect via network"; on the phone,
turn on Developer Mode. After that it installs over Wi-Fi. It builds against
the SDK rather than a device destination, so the multi-gigabyte iOS platform
download is not needed.

Away from the Mac's network — on Tailscale alone — Xcode cannot reach the
phone, so the toolbar's install button gets the app as a download instead:
`install.sh --over-the-air` archives and exports it, the web gateway serves it
under `/install/<secret>/`, and the phone opens the `itms-services:` link the
server answers with; iOS asks, then installs it over the running app
(`src/server/mobile-install.ts`). It is signed for development, like the cable
install, so it installs only on phones the team's profile lists — one paired
as above already is. Each build has a new secret, and nothing is served
without it, since the app carries this Mac's pairing tokens.

What iOS fetches says how the install is going, and the phone hears it in
fixed words spoken straight through Voice Operator, not by Control
(`src/server/install-announcer.ts`): the manifest means iOS's dialog is up
("tap Install"); the app itself means Install was pressed. iOS installs the
download only once the running app has ended, and this one keeps running for
its microphone, so after saying it is closing the server sends
`mobile-app-quit` and the app ends itself (`NativeEvents.swift`, `app-quit` in
the event record). An app cannot relaunch itself: the words say to open it
again from the home screen.

Control can do the same install when asked (its `install_phone_app`): the
server runs it, and away from the Mac's network sends every connected phone
the link to open (`mobile-app-install-link`). The phone also tells the server
what its rocket counts — app behind, page behind (`app-behind`) — so Control's
SPACETERM STATUS says what the rocket shows, by the same rule
(`src/shared/pending-updates.ts`).

## The user's position, for agents

An agent's `get_user_location` (or `spaceterm-cli location`) asks the server,
which asks every connected client at once (`location-request`) and keeps the
answer from the device the user is most likely holding: the one holding
Control, then whichever screen moved last; a better-ranked device still
looking holds the answer up to 20 s (`src/server/location-broker.ts`). Nothing
is stored, and the server log says who was given it (`[location]`).

On the phone it is the app's Core Location (`NativeLocation.swift`,
`native-location.ts`), asking for Always permission the first time, in the
foreground. Always, with the `location` background mode, is what answers a
request while the app is in the background (hands-free, screen locked); the
blue location indicator shows while it looks, and updates run only from a
request to its answer. With "while using" alone, a request in the background
fails at once, saying to choose Always. Only a
sample taken after the request counts; a cached one (a phone in the
background, or one that has not moved) is waited past, and none in time is an
error rather than a stale position. `native-location-*` lines in the event
record show each request. In Safari,
or an app built before this, it is the browser's `navigator.geolocation`.

## The phone's volume, for Control

Control's `device_volume` tool reads or sets the system volume of whichever
device holds Control (`src/server/device-volume.ts`) — separate from
Spotify's own volume, which is the `spotify` tool's. The Mac's the server
reads and sets itself, through AppleScript's `volume settings`. A phone's it
asks for (`device-volume-request`, to the holder's newest connection only),
and only the app can answer (`NativeVolume.swift`, `native-volume.ts`):
reading is `AVAudioSession.outputVolume`; setting, which iOS has no API for,
moves the slider of an off-screen `MPVolumeView`, added only while it sets so
the hardware buttons keep their volume HUD, and reads the result back, so a
change iOS ignored comes back as an error. `native-volume-*` lines in the
event record show each one. Safari cannot do either.

## Deliberately not done (yet)

- Text size is a hard-coded constant (`SCALE` in TerminalView.tsx, 0.94 —
  about 50 columns on a 393-pt phone); there is no control for it yet.
- Control's own replies are not pushed: an app swiped away hears nothing from
  Control until it is opened. Only blocked agents and `notify_user` are.
- A reconnect reloads the page (as the desktop does); drafts and the open
  surface survive it.
