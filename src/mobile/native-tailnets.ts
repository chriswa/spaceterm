/**
 * The iPhone app's tailnet settings (`TailnetsView.swift`): which network the
 * app reaches its Macs through — the phone's own, or a tailnet the app joins
 * by itself — and the tailnets the user has added. The sheet is native, since
 * it has to work when no Mac answers and there is no page.
 *
 *   page → app:  `{}` — open the sheet
 */

/** Whether this is an app with the sheet: false in Safari, or in an app built before it existed. */
export function nativeTailnetsAvailable(): boolean {
  return window.webkit?.messageHandlers?.nativeTailnets !== undefined
}

/** Open the app's tailnet settings over the page. */
export function openNativeTailnets(): void {
  window.webkit?.messageHandlers?.nativeTailnets?.postMessage({})
}
