import { useRef, useEffect, useState } from 'react'
import { usePerfStore } from '../../stores/perfStore'
import { useCameraLockStore } from '../../stores/cameraLockStore'
import { useNotificationSoundStore, useBellMode, type BellMode } from '../../stores/notificationSoundStore'
import { ControlCross } from '../ControlBadges'
import { useCopyCleanupStore } from '../../stores/copyCleanupStore'
import { useAutoStampsEnabledStore } from '../../stores/autoStampsEnabledStore'
import { sendAutoStampsEnabled } from '../../lib/server-sync'
import { useThemeStore } from '../../stores/themeStore'
import { usePowerMonitorStore } from '../../stores/powerMonitorStore'
import { useFramePolicyStore } from '../../stores/framePolicyStore'
import { REDUCED_HZ } from '../../lib/frame-policy'
import { resolveTheme } from '../../lib/theme/themes'
import { useThemes } from '../../hooks/useFacet'
import { useFps } from '../../hooks/useFps'
import { useAgentMemory } from '../../hooks/useAgentMemory'
import { formatBytes } from '../../lib/format-bytes'
import { useToolbarMenu } from './useToolbarMenu'
import { showToast } from '../../lib/toast'
import { realActionButtonSetupDeps, setUpActionButton } from '../../../../../mobile/action-button-setup'
import { nativeTailnetsAvailable, openNativeTailnets } from '../../../../../mobile/native-tailnets'
import { useDimStaleStore } from '../../stores/dimStaleStore'
import { isSupersampleActive, realDevicePixelRatio } from '../../lib/supersample'
import {
  ACTIVE_HOURS,
  ACTIVE_HOURS_OPTIONS,
  OLDEST_BAND_AGE_MULTIPLE,
  DEFAULT_STALE_THRESHOLD_HOURS,
  STALE_THRESHOLD_HOUR_OPTIONS,
  type ActiveHoursId,
} from '../../lib/dim-stale'
import { useRestartRequiredStore } from '../../stores/restartRequiredStore'
import { usePendingUpdates } from '../../stores/clientStalenessStore'
import { restartUnderway, useUpdateActionsStore } from '../../stores/updateActionsStore'
import { useNodeStore } from '../../stores/nodeStore'
import { restartableAgentSurfaces } from '../../lib/rolling-restart'
import { useRollingRestartStore } from '../../stores/rollingRestartStore'
import { BugIcon, StopwatchIcon, CameraIcon, ScrollIcon, FitToMonitorIcon, LockIcon, BellIcon, AutoStampIcon, DustpanIcon, DimIcon, KeycastIcon, GaugeIcon, ChipIcon, CaretIcon, FramesIcon, ReloadClientIcon, InstallAppIcon, ActionButtonIcon, TailnetIcon } from './icons'

/**
 * The toolbar's buttons.
 *
 * All but `DebugDropdown` are *standalone*: each owns its own state through a
 * store or through `window.api`, and takes no props at all. That is not an
 * accident of style — it is what lets `registry.tsx` type them as widgets that
 * cannot reach the host, and it is the shape a mod-supplied button would have.
 */

export function DebugDropdown({ onDebugCapture, onInertiaLogDump, keycastEnabled, onKeycastToggle }: {
  onDebugCapture: () => void
  onInertiaLogDump: () => void
  keycastEnabled: boolean
  onKeycastToggle: () => void
}) {
  // Read the perf store here rather than taking it as a prop: the toolbar was
  // subscribing to `recording` on behalf of a child, so every trace start
  // re-rendered the whole bar.
  const tracing = usePerfStore(s => s.recording) === 'trace'
  const startTrace = usePerfStore(s => s.startTrace)
  const powerMonitor = usePowerMonitorStore(s => s.enabled)
  const togglePowerMonitor = usePowerMonitorStore(s => s.toggle)
  // A rolling restart outlives the menu that started it, so the bug button
  // carries its progress the way the old standalone button did.
  const rolling = useRollingRestartStore(s => s.progress)
  const menu = useToolbarMenu()

  return (
    <div className="toolbar__menu-group" ref={menu.ref}>
      <button
        className={'toolbar__btn' + (menu.open || rolling ? ' toolbar__btn--active' : '')}
        onClick={menu.toggle}
        data-tooltip={rolling ? `Debug tools — rolling restart ${rolling.done}/${rolling.total}` : 'Debug tools'}
        data-tooltip-no-flip
      >
        <BugIcon />
      </button>
      {menu.open && (
        <div className="toolbar__menu toolbar__menu--wide">
          <button
            className={'toolbar__menu-item' + (tracing ? ' toolbar__menu-item--active' : '')}
            onClick={() => { startTrace(); menu.close() }}
            disabled={tracing}
          >
            <StopwatchIcon />
            <span>{tracing ? 'Recording trace…' : 'Perf Trace'}</span>
          </button>
          <button
            className="toolbar__menu-item"
            onClick={() => { onDebugCapture(); menu.close() }}
          >
            <CameraIcon />
            <span>Camera Debug</span>
          </button>
          <button
            className="toolbar__menu-item"
            onClick={() => { onInertiaLogDump(); menu.close() }}
          >
            <ScrollIcon />
            <span>Inertia Log</span>
          </button>
          {/* These stay open: each toggles something you want to see the state
              of, so closing the menu would hide the answer. */}
          <button
            className={'toolbar__menu-item' + (keycastEnabled ? ' toolbar__menu-item--active' : '')}
            onClick={onKeycastToggle}
            data-tooltip="Show key presses on screen"
            data-tooltip-no-flip
          >
            <KeycastIcon />
            <span>Keycast</span>
          </button>
          <button
            className={'toolbar__menu-item' + (powerMonitor ? ' toolbar__menu-item--active' : '')}
            onClick={togglePowerMonitor}
          >
            <GaugeIcon />
            <span>Power Monitor</span>
          </button>
          <HighPerformanceGpuItem />
          <BackgroundFramesItem />
          <RollingRestartItem onStart={menu.close} />
        </div>
      )}
    </div>
  )
}

/**
 * Whether an unfocused window keeps drawing at full rate.
 *
 * Active means "full" — the more expensive setting — so the lit item is the
 * one costing you something, which is the direction that makes a power toggle
 * readable at a glance.
 */
export function BackgroundFramesItem() {
  const full = useFramePolicyStore(s => s.unfocused) === 'full'
  const toggle = useFramePolicyStore(s => s.toggle)
  return (
    <button
      className={'toolbar__menu-item' + (full ? ' toolbar__menu-item--active' : '')}
      onClick={toggle}
      data-tooltip={full
        ? 'Draws at full rate even when another app has focus'
        : `Drops to ${REDUCED_HZ} fps when unfocused, full rate for a moment whenever something changes`}
      data-tooltip-no-flip
    >
      <FramesIcon />
      <span>Background Frames</span>
      <span className="toolbar__menu-note">{full ? 'full' : 'reduced'}</span>
    </button>
  )
}

/**
 * Restart every live agent surface, one at a time.
 *
 * Indiscriminate: a surface mid-turn or running a long background task is
 * killed along with the idle ones. So the item says how many surfaces it will
 * hit and what that costs, under a heading of its own and in the danger
 * colour, rather than reading as one more debug toggle.
 */
export function RollingRestartItem({ onStart }: { onStart: () => void }) {
  const count = useNodeStore(s => restartableAgentSurfaces(s.nodes).length)
  const progress = useRollingRestartStore(s => s.progress)
  const start = useRollingRestartStore(s => s.start)

  const onClick = () => {
    onStart()
    // Read at click time, not render time, so a surface spawned while the menu
    // was open is included.
    void start(restartableAgentSurfaces(useNodeStore.getState().nodes))
  }

  return (
    <>
      <div className="toolbar__menu-heading">Rolling restart</div>
      <button
        className="toolbar__menu-item toolbar__menu-item--stacked toolbar__menu-item--danger"
        onClick={onClick}
        disabled={count === 0 || progress !== null}
      >
        <span className="toolbar__menu-label">
          {progress
            ? `Restarting — ${progress.done}/${progress.total}`
            : count === 0 ? 'No live agent surfaces' : `Restart ${count} agent surface${count === 1 ? '' : 's'}`}
        </span>
        <span className="toolbar__menu-blurb">Kills turns and background tasks in flight; each resumes its session</span>
      </button>
    </>
  )
}



/**
 * Toggle the discrete-GPU launch switch.
 *
 * Its own component, rather than more state inside `DebugDropdown`, because it
 * is the only toolbar control that cannot take effect when clicked: Chromium
 * parses its command line once at process start. So the item tracks two values
 * — what is stored and what the running process launched with — and says
 * "restart to apply" while they disagree. Reporting only the stored value
 * would show the flag as on while the app is demonstrably not using it, which
 * is exactly the confusion that makes an A/B comparison worthless.
 *
 * The restart is left to the user's ↻ button rather than done automatically:
 * exiting for a supervised restart only works under `npm run dev`, and quitting
 * the app instead would be a poor surprise.
 */
export function HighPerformanceGpuItem() {
  const [stored, setStored] = useState<boolean | null>(null)
  const [active, setActive] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      window.api.system.getLaunchPrefs(),
      window.api.system.getActiveLaunchPrefs(),
    ]).then(([next, running]) => {
      if (cancelled) return
      setStored(next.highPerformanceGpu)
      setActive(running.highPerformanceGpu)
    })
    return () => { cancelled = true }
  }, [])

  const toggle = () => {
    if (stored === null) return
    const next = !stored
    setStored(next)
    void window.api.system.setLaunchPrefs({ highPerformanceGpu: next }).then((prefs) => {
      setStored(prefs.highPerformanceGpu)
      showToast(
        prefs.highPerformanceGpu === active
          ? `High-performance GPU ${prefs.highPerformanceGpu ? 'on' : 'off'}`
          : `High-performance GPU ${prefs.highPerformanceGpu ? 'on' : 'off'} — restart to apply`,
      )
    })
  }

  const pending = stored !== null && active !== null && stored !== active

  return (
    <button
      className={'toolbar__menu-item' + (stored ? ' toolbar__menu-item--active' : '')}
      onClick={toggle}
      disabled={stored === null}
    >
      <ChipIcon />
      <span>
        High-Perf GPU
        {pending && <span className="toolbar__menu-note"> restart to apply</span>}
      </span>
    </button>
  )
}

export function CameraLockToggle() {
  const locked = useCameraLockStore(s => s.locked)
  const toggle = useCameraLockStore(s => s.toggle)
  return (
    <button
      className={'toolbar__btn' + (locked ? ' toolbar__btn--active' : '')}
      onClick={toggle}
      data-tooltip={locked ? 'Camera Lock — Unlock auto-zoom on focus' : 'Camera Lock — Lock camera from auto-zoom on focus'}
      data-tooltip-no-flip
    >
      <LockIcon />
    </button>
  )
}

// The window fills the display's work area — frameless, with the menu bar still
// showing. Dragging it to another monitor doesn't resize it automatically (the OS
// keeps the old bounds), so this button refits the window to whatever display it now
// sits on. It's a one-shot action, not a mode, so there's no toggle state.
export function FitToMonitorButton() {
  return (
    <button
      className="toolbar__btn"
      onClick={() => window.api.window.fitToWorkArea()}
      data-tooltip="Fit window to this monitor"
      data-tooltip-no-flip
    >
      <FitToMonitorIcon />
    </button>
  )
}

// Same corners as the fit-to-monitor button, but a camera action: it does what
// Cmd+Up does. Sized below a crab so it reads as a quiet utility at the bar's end.
export function StepOutButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      className="toolbar__step-out"
      onClick={onClick}
      data-tooltip="Step out (⌘↑)"
      data-tooltip-no-flip
    >
      <FitToMonitorIcon />
    </button>
  )
}

const BELL_TOOLTIPS: Record<BellMode, string> = {
  off: 'Notification Sound — Play sound when surfaces need attention, while Control is attached here',
  rings: 'Notification Sound — Disable sound on new unread surfaces',
  held: 'Notification Sound — On, but silent while Control is attached elsewhere. Click to disable',
}

export function NotificationSoundToggle() {
  const mode = useBellMode()
  const toggle = useNotificationSoundStore(s => s.toggle)
  return (
    <button
      className={'toolbar__btn' + (mode !== 'off' ? ' toolbar__btn--active' : '')}
      onClick={toggle}
      data-bell={mode}
      data-tooltip={BELL_TOOLTIPS[mode]}
      data-tooltip-no-flip
    >
      <span className="toolbar__bell">
        <BellIcon />
        {mode === 'held' && <ControlCross className="control-cross--small" />}
      </span>
    </button>
  )
}


export function AutoStampToggle() {
  const enabled = useAutoStampsEnabledStore(s => s.enabled)
  return (
    <button
      className={'toolbar__btn' + (enabled ? ' toolbar__btn--active' : '')}
      // The store follows the server's broadcast rather than the click, so
      // every client, this one included, shows what the server decided.
      onClick={() => { void sendAutoStampsEnabled(!enabled) }}
      data-tooltip={enabled ? 'Auto Stamp Generation — Stop drawing icons for surfaces' : 'Auto Stamp Generation — Draw an icon for each surface from its title'}
      data-tooltip-no-flip
    >
      <AutoStampIcon />
    </button>
  )
}

export function CopyCleanupToggle() {
  const enabled = useCopyCleanupStore(s => s.enabled)
  const toggle = useCopyCleanupStore(s => s.toggle)
  return (
    <button
      className={'toolbar__btn' + (enabled ? ' toolbar__btn--active' : '')}
      onClick={toggle}
      data-tooltip={enabled ? 'Copy Cleanup — Disable to copy raw terminal selection (for capturing fixtures)' : 'Copy Cleanup — Enable to strip Claude Code prefixes and reflow paragraphs on copy'}
      data-tooltip-no-flip
    >
      <DustpanIcon />
    </button>
  )
}

/**
 * Dim-stale: a one-click on/off toggle, plus a caret that pulls up the two
 * settings that decide how a node ages — which hours count as active, and how
 * much untouched active time a node gets before it fades.
 *
 * A split control rather than folding "off" into the menu (the move
 * `ThemePicker` made) because on/off is the setting reached constantly and the
 * other two are tuned once; making the common action two clicks to save a menu
 * item would be the wrong trade.
 *
 * Both settings share the one menu: they are two halves of the same sentence
 * ("fade after N hours, counting only these hours"), and neither is legible
 * without the other.
 */
export function DimStaleToggle() {
  const enabled = useDimStaleStore(s => s.enabled)
  const toggle = useDimStaleStore(s => s.toggle)
  const thresholdHours = useDimStaleStore(s => s.thresholdHours)
  const setThresholdHours = useDimStaleStore(s => s.setThresholdHours)
  const activeHoursId = useDimStaleStore(s => s.activeHoursId)
  const setActiveHoursId = useDimStaleStore(s => s.setActiveHoursId)
  const menu = useToolbarMenu()

  // Picking either setting while the view is off would change nothing visible,
  // which reads as a dead control — so a pick turns the lens on.
  const lightUp = () => {
    if (!useDimStaleStore.getState().enabled) toggle()
  }
  const pickThreshold = (hours: number) => {
    setThresholdHours(hours)
    lightUp()
  }
  const pickActiveHours = (id: ActiveHoursId) => {
    setActiveHoursId(id)
    lightUp()
  }

  return (
    <div className="toolbar__menu-group toolbar__menu-group--split" ref={menu.ref}>
      <button
        className={'toolbar__btn' + (enabled ? ' toolbar__btn--active' : '')}
        onClick={toggle}
        data-tooltip={enabled ? 'Dim Stale — Disable to show every node in full colour' : 'Dim Stale — Drain the colour from untouched nodes by active-hour age; fresh descendants keep ancestors lit'}
        data-tooltip-no-flip
      >
        <DimIcon />
      </button>
      <button
        className={'toolbar__btn toolbar__btn--caret' + (menu.open ? ' toolbar__btn--active' : '')}
        onClick={menu.toggle}
        data-tooltip={`Dim Stale threshold — drains after ${thresholdHours}h of ${ACTIVE_HOURS[activeHoursId].blurb}, fully faded by ${thresholdHours * OLDEST_BAND_AGE_MULTIPLE}h`}
        data-tooltip-no-flip
      >
        <CaretIcon />
      </button>
      {menu.open && (
        // Stays open while you click through the options: what you are judging
        // is which settings light the right set of cards, and closing the
        // menu after each pick would make that comparison a chore.
        <div className="toolbar__menu toolbar__menu--scrolling">
          <div className="toolbar__menu-heading">Hours that count</div>
          {ACTIVE_HOURS_OPTIONS.map(schedule => (
            <button
              key={schedule.id}
              className={'toolbar__menu-item toolbar__menu-item--stacked' + (schedule.id === activeHoursId ? ' toolbar__menu-item--active' : '')}
              onClick={() => pickActiveHours(schedule.id)}
            >
              <span className="toolbar__menu-label">{schedule.label}</span>
              <span className="toolbar__menu-blurb">{schedule.blurb}</span>
            </button>
          ))}
          <div className="toolbar__menu-heading">Fade after (active hours)</div>
          {STALE_THRESHOLD_HOUR_OPTIONS.map(hours => (
            <button
              key={hours}
              className={'toolbar__menu-item' + (hours === thresholdHours ? ' toolbar__menu-item--active' : '')}
              onClick={() => pickThreshold(hours)}
            >
              <span>{hours === 1 ? '1 hour' : `${hours} hours`}</span>
              {hours === DEFAULT_STALE_THRESHOLD_HOURS && <span className="toolbar__menu-note">default</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Pick the theme.
 *
 * This replaced a `Good Gfx` on/off button. The toggle was really a choice
 * between two looks that happened to number two, and a third made that
 * obvious — so the widget lists every registered theme and stays open while you click
 * through them, which is the whole point when what you are judging is the
 * difference between them.
 */
export function ThemePicker() {
  const themeId = useThemeStore(s => s.themeId)
  const setThemeId = useThemeStore(s => s.setThemeId)
  // From the registry, not a constant: a mod may contribute themes, and may do
  // it after this component has already rendered once.
  const themes = useThemes()
  const menu = useToolbarMenu()

  return (
    <div className="toolbar__menu-group" ref={menu.ref}>
      <button
        className={'toolbar__btn' + (menu.open ? ' toolbar__btn--active' : '')}
        onClick={menu.toggle}
        data-tooltip={`Theme — ${resolveTheme(themeId).label}`}
        data-tooltip-no-flip
      >
        ✦
      </button>
      {menu.open && (
        <div className="toolbar__menu toolbar__menu--describing">
          {themes.map(t => (
            <button
              key={t.id}
              className={'toolbar__menu-item' + (t.id === themeId ? ' toolbar__menu-item--active' : '')}
              onClick={() => setThemeId(t.id)}
            >
              <span className="toolbar__menu-label">{t.label}</span>
              <span className="toolbar__menu-blurb">{t.blurb}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// --- Host-driven buttons ---
//
// These two cannot be standalone: their state lives in App (a keyboard-driven
// overlay, an in-flight server restart) rather than in a store. That is the
// honest dividing line between what a mod could supply today and what it could
// not.

export function HelpButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="toolbar__btn" onClick={onClick} data-tooltip="Help" data-tooltip-no-flip>
      ?
    </button>
  )
}

export function RestartButton({ restarting, onRestart }: { restarting: boolean; onRestart: () => void }) {
  const restartNeeded = useRestartRequiredStore(s => s.required)
  const reason = useRestartRequiredStore(s => s.reason)
  // The pending animation is a signal that a restart is *outstanding*; once the
  // click lands it becomes redundant with the in-progress state, so it drops.
  const pending = restartNeeded && !restarting
  const tooltip = restarting
    ? 'Restarting Spaceterm…'
    : pending
      ? `Restart needed${reason ? ` — ${reason}` : ''}`
      : 'Restart Spaceterm server'
  return (
    <button
      className={
        'toolbar__btn' +
        (restarting ? ' toolbar__btn--active' : '') +
        (pending ? ' toolbar__btn--pending' : '')
      }
      onClick={onRestart}
      disabled={restarting}
      data-tooltip={tooltip}
      data-tooltip-no-flip
    >
      ↻
    </button>
  )
}


// --- The phone's update buttons ---
//
// Beside the restart, where the desktop has fit-to-monitor. Each marches its
// ants while what it does is waiting to be done (clientStalenessStore), as the
// restart does for a flagged restart. The phone's notifications list starts
// the same actions (updateActionsStore).

/**
 * Reload this page. Asked for when the Mac has rebuilt it since it loaded —
 * unless a server restart is also waiting, which reloads it anyway. Busy while
 * this page is reloading, and while a server restart is under way, which
 * reloads it once the server is back: worked out here, with nothing asked of the server.
 */
export function ReloadClientButton() {
  const pending = usePendingUpdates().reload
  const reloading = useUpdateActionsStore(s => s.running.reload || restartUnderway(s))
  const afterRestart = useUpdateActionsStore(s => !s.running.reload && restartUnderway(s))
  return (
    <button
      className={'toolbar__btn' + (reloading ? ' toolbar__btn--active' : '') + (pending && !reloading ? ' toolbar__btn--pending' : '')}
      onClick={() => useUpdateActionsStore.getState().reload()}
      disabled={reloading}
      aria-label="Reload client"
      data-tooltip={afterRestart ? 'Reloads once the server is back' : reloading ? 'Reloading…' : pending ? 'Reload client — a newer page is waiting' : 'Reload client'}
      data-tooltip-no-flip
    >
      <ReloadClientIcon />
    </button>
  )
}

/**
 * Have the Mac build and install the phone app. Success replaces this app and
 * relaunches it, so it stays busy until the page goes; only a failure comes
 * back, as a toast.
 */
export function InstallAppButton() {
  const pending = usePendingUpdates().install
  const installing = useUpdateActionsStore(s => s.running.install)
  return (
    <button
      className={'toolbar__btn' + (installing ? ' toolbar__btn--active' : '') + (pending && !installing ? ' toolbar__btn--pending' : '')}
      onClick={() => { void useUpdateActionsStore.getState().install() }}
      disabled={installing}
      aria-label="Install the app"
      data-tooltip={pending ? 'Install the app — the Mac has a newer one' : 'Install the app'}
      data-tooltip-no-flip
    >
      <InstallAppIcon />
    </button>
  )
}

/**
 * The iPhone's Action button, set up to copy the last "dictate …": the Mac
 * signs a shortcut, and Shortcuts asks to add it (mobile/action-button-setup.ts).
 */
export function ActionButtonSetupButton() {
  const [busy, setBusy] = useState(false)
  return (
    <button
      className={'toolbar__btn' + (busy ? ' toolbar__btn--active' : '')}
      onClick={() => {
        setBusy(true)
        void setUpActionButton(realActionButtonSetupDeps()).finally(() => setBusy(false))
      }}
      disabled={busy}
      aria-label="Set up the Action button"
      data-tooltip="Action button — copy your last “dictate …”"
      data-tooltip-no-flip
    >
      <ActionButtonIcon />
    </button>
  )
}

/**
 * The iPhone app's tailnet settings: connect through the phone's own network
 * or a tailnet the app joins itself (mobile/native-tailnets.ts). Only in an
 * app that has them.
 */
export function TailnetsButton() {
  if (!nativeTailnetsAvailable()) return null
  return (
    <button
      className="toolbar__btn"
      onClick={openNativeTailnets}
      aria-label="Tailnets"
      data-tooltip="Tailnets — which network reaches your Macs"
      data-tooltip-no-flip
    >
      <TailnetIcon />
    </button>
  )
}

// --- Status metrics ---

export function FpsMetric() {
  // useFps writes into the span directly; a state update per frame would make
  // the counter the most expensive thing on screen.
  const ref = useRef<HTMLSpanElement>(null)
  useFps(ref)
  return (
    <span className="toolbar__status-item toolbar__metric">
      <span ref={ref}>0</span> <span className="toolbar__metric-label">fps</span>
    </span>
  )
}

/**
 * Whether this page is supersampled (lib/supersample.ts), which follows the
 * display: "2×" on a 1× monitor, "1×" on Retina. Read once, since a display
 * change that alters it reloads the page.
 */
export function SupersampleMetric() {
  const active = isSupersampleActive()
  return (
    <span
      className="toolbar__status-item toolbar__metric"
      data-tooltip={`Supersample — ${active ? 'rendering at 2× on' : 'off for'} this ${realDevicePixelRatio()}× display`}
      data-tooltip-no-flip
    >
      {active ? '2×' : '1×'} <span className="toolbar__metric-label">ss</span>
    </span>
  )
}

/**
 * Resident memory of every process under the PTY daemon — which is every agent
 * Spaceterm is running — refreshed once a second.
 *
 * A dash means there is no daemon to ask, which is a different thing from
 * agents using no memory and reads as one.
 */
export function AgentMemoryMetric() {
  const bytes = useAgentMemory()
  const formatted = bytes === null ? null : formatBytes(bytes)
  return (
    <span
      className="toolbar__status-item toolbar__metric toolbar__metric--memory"
      data-tooltip="Agent Memory — resident memory of every process under the PTY daemon"
    >
      {formatted === null
        ? <>&mdash;</>
        : <>{formatted.value} <span className="toolbar__metric-label">{formatted.unit}</span></>}
    </span>
  )
}
