import Network
import SwiftUI
import UIKit
import WebKit

/// The web view, configured for an app that is a web page and nothing else.
final class WebViewController: UIViewController, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    private var webView: WKWebView!
    /// Times iOS has ended the page's process since launch; see below.
    private var processRestarts = 0
    /// The app's life and its audio session, for the page's audio and lifecycle record.
    private let events = NativeEvents()
    /// The app's own microphone, which the page asks for: hands-free mode.
    private lazy var microphone = NativeMicrophone(events: events)
    /// The phone's position, which the page asks for when an agent wants the user's.
    private lazy var location = NativeLocation(events: events)
    /// The phone's system volume, which Control reads and sets (native-volume.ts).
    private lazy var volume = NativeVolume(events: events)
    /// The last "dictate …" said hands-free, kept for the Action button.
    private lazy var dictation = NativeDictation(events: events)
    /// Text the page puts on the clipboard, which it has no API for over http.
    private lazy var clipboard = NativeClipboard(events: events)
    /// The Action button's shortcut, offered to Shortcuts to add.
    private lazy var shortcutImport = NativeShortcutImport(events: events)

    /// `SpacetermURLs` from Info.plist, written at build time by install.sh:
    /// one pairing URL per Mac, for a phone that is on one tailnet at a time.
    /// What the app connects to unless a tailnet of its own is chosen.
    private let builtIn: [URL] = {
        guard let raw = Bundle.main.object(forInfoDictionaryKey: "SpacetermURLs") as? String else { return [] }
        return raw.split(whereSeparator: \.isWhitespace).compactMap { URL(string: String($0)) }
    }()
    /// The tailnets the user added, and which one is in use (TailnetsView.swift).
    private let tailnets = TailnetStore.shared
    /// The Macs to try: the chosen tailnet's, or the ones built in.
    private var candidates: [URL] { tailnets.active?.macURLs ?? builtIn }
    /// The chosen tailnet's node, when one is chosen.
    private var node: TailnetNode?
    /// Its proxy once it is running: every load goes through it.
    private var proxy: ProxyConfiguration?
    /// That proxy's port on loopback, to check it still answers.
    private var proxyPort: UInt16?
    /// The candidate that answered first, and so the page this view holds.
    private var activeURL: URL?
    private var race: AddressRace?
    /// The Mac a tapped notification came from (`follow`): the next load goes
    /// straight to it rather than to whichever Mac answers first.
    private var preferredHost: String?
    /// Whether the first network has been started: until then `follow` only
    /// chooses, and the start itself loads.
    private var started = false

    override func loadView() {
        let config = WKWebViewConfiguration()
        // Persistent storage: the pairing token, drafts and the open surface
        // survive relaunches, as they would in a browser.
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        // Lets the page tell it is running inside the app, should it need to.
        config.applicationNameForUserAgent = "SpacetermApp/1"

        // Which build of this app is running, for the page to compare with the
        // newest source (native-version.mjs) and ask for an update when behind.
        if let version = Bundle.main.object(forInfoDictionaryKey: "SpacetermNativeVersion") as? String,
           !version.isEmpty {
            config.userContentController.addUserScript(WKUserScript(
                source: "window.spacetermNativeVersion = '\(version)'",
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        // Which install of the app this is, so an update from the page goes to
        // this phone and not another paired with the Mac (install.sh reads it
        // back out of each phone's copy of the app).
        config.userContentController.addUserScript(WKUserScript(
            source: "window.spacetermInstallId = '\(Self.installID)'",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // The screen's corner radius, which a page cannot read: the canvas's
        // corner buttons sit as low and as far out as the curve allows.
        if let radius = Self.displayCornerRadius {
            config.userContentController.addUserScript(WKUserScript(
                source: "document.documentElement.style.setProperty('--m-corner-radius', '\(radius)px')",
                injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }

        // `window.webkit.messageHandlers.nativeMicrophone` is also how the
        // page knows it can hold a microphone without AirPods.
        config.userContentController.add(microphone, name: "nativeMicrophone")
        // The page's word that the server has the app's events, so it can forget
        // them — and, for an install from a download, to end the app.
        config.userContentController.add(events, name: "nativeEvents")
        config.userContentController.addUserScript(WKUserScript(
            source: "window.spacetermCanQuit = true", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        // Where the user is, for an agent that asked (native-location.ts).
        config.userContentController.add(location, name: "nativeLocation")
        // The phone's volume, for Control's device_volume tool (native-volume.ts).
        config.userContentController.addScriptMessageHandler(volume, contentWorld: .page, name: "nativeVolume")
        // Words said after "dictate", for the Action button to copy (native-dictation.ts).
        config.userContentController.add(dictation, name: "nativeDictation")
        // A terminal's buffer, copied from its action bar (native-clipboard.ts).
        config.userContentController.addScriptMessageHandler(clipboard, contentWorld: .page, name: "nativeClipboard")
        // Notifications of agents blocked on the user (block-alerts.ts).
        config.userContentController.add(NativeNotifications.shared, name: "nativeNotifications")
        // A shortcut the Mac signed, opened in Shortcuts (action-button-setup.ts).
        config.userContentController.add(shortcutImport, name: "nativeShortcut")
        // "Hey Siri, Space term": hands-free on (HandsFreeIntents.swift).
        config.userContentController.add(HandsFreeRequest.shared, name: "nativeHandsFreeRequest")
        // The toolbar's tailnet button (native-tailnets.ts): the settings sheet.
        // A weak box: the content controller holds its handlers strongly.
        config.userContentController.add(WeakMessageHandler(self), name: "nativeTailnets")

        webView = WKWebView(frame: .zero, configuration: config)
        microphone.webView = webView
        location.webView = webView
        volume.webView = webView
        shortcutImport.webView = webView
        shortcutImport.presenter = self
        events.webView = webView
        NativeNotifications.shared.webView = webView
        NativeNotifications.shared.events = events
        HandsFreeRequest.shared.webView = webView
        HandsFreeRequest.shared.events = events
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0x11 / 255, green: 0x11 / 255, blue: 0x1b / 255, alpha: 1)
        webView.scrollView.backgroundColor = webView.backgroundColor
        // The page lays itself out against env(safe-area-inset-*) and handles
        // every touch itself; the scroll view must neither inset nor scroll it.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.bounces = false
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        // Safari's Web Inspector can attach over USB/Wi-Fi: this is a personal tool.
        webView.isInspectable = true
        webView.removeFormAccessoryBar()
        view = webView
    }

    /// A random id made the first time this app runs on a phone, kept in
    /// UserDefaults: updates keep it, and only deleting the app loses it. The
    /// Mac matches it against the id in each paired iPhone's copy of the app
    /// (`devicectl device copy from`, install.sh), so two phones of the same
    /// model are still told apart. The key is install.sh's too.
    private static let installID: String = {
        let key = "spaceterm.installID"
        if let id = UserDefaults.standard.string(forKey: key) { return id }
        let id = UUID().uuidString
        UserDefaults.standard.set(id, forKey: key)
        return id
    }()

    /// UIKit knows it but does not publish it; a personal app may ask anyway.
    /// Nil when the key is missing, and the page falls back to its default.
    private static var displayCornerRadius: Double? {
        (UIScreen.main.value(forKey: "_displayCornerRadius") as? NSNumber)?.doubleValue
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        // A tap that launched the app chooses the network before anything starts.
        if let mac = NativeNotifications.shared.pendingTap?.mac { follow(mac: mac) }
        NativeNotifications.shared.onTap = { [weak self] mac in self?.follow(mac: mac) }
        tailnets.onActiveChange = { [weak self] in self?.restartTailnet() }
        NotificationCenter.default.addObserver(
            self, selector: #selector(willEnterForeground),
            name: UIApplication.willEnterForegroundNotification, object: nil)
        started = true
        restartTailnet()
    }

    // MARK: - Notifications

    /// Go to the Mac a tapped notification came from: onto its tailnet if the
    /// app is on another, then its page if another Mac's is showing. The tap
    /// itself waits in NativeNotifications for that page. A Mac on no network
    /// the app knows is left alone: the tap waits, and expires.
    private func follow(mac host: String) {
        guard let network = network(serving: host) else {
            events.record("notification-follow", ["mac": host, "known": false])
            return
        }
        let switching = network.id != tailnets.activeID
        events.record("notification-follow", ["mac": host, "known": true, "switch": switching])
        if switching {
            preferredHost = host
            tailnets.activate(network.id)  // restarts onto that tailnet, which loads
        } else if race != nil || webView.url?.host != host {
            preferredHost = host
            // Still joining the tailnet: its start loads once it is running.
            let joining = tailnets.active != nil && proxy == nil
            if started && !joining { load() }
        }
    }

    /// A network the app can be on: a tailnet of its own, or (nil) the phone's.
    private struct Network {
        let id: UUID?
    }

    /// Which network has this Mac: the one in use if it does, else the
    /// first that lists it.
    private func network(serving host: String) -> Network? {
        if candidates.contains(where: { $0.host == host }) { return Network(id: tailnets.activeID) }
        if builtIn.contains(where: { $0.host == host }) { return Network(id: nil) }
        return tailnets.profiles.first { $0.macURLs.contains { $0.host == host } }.map { Network(id: $0.id) }
    }

    // MARK: - Tailnets

    /// Start over on whichever network is now chosen: stop any node, start
    /// the chosen tailnet's, or go straight to the built-in Macs.
    private func restartTailnet() {
        race?.cancel()
        race = nil
        node?.stop()
        node = nil
        setProxy(nil)
        proxyPort = nil
        tailnets.status = ""
        tailnets.signInURL = nil
        guard let profile = tailnets.active else {
            load()
            return
        }
        events.record("tailnet-start", ["control": profile.controlHost, "macs": profile.macURLs.count])
        showProblem("Joining <b>\(escape(profile.name))</b>…", retry: false)
        let node = TailnetNode(profile: profile)
        node.onState = { [weak self] state in self?.tailnetChanged(state) }
        self.node = node
        node.start()
    }

    private func tailnetChanged(_ state: TailnetNode.State) {
        let name = escape(tailnets.active?.name ?? "the tailnet")
        tailnets.signInURL = nil
        switch state {
        case .starting:
            tailnets.status = "Starting…"
        case .needsLogin(let url):
            events.record("tailnet-needs-login", [:])
            tailnets.status = "Waiting for you to sign in."
            tailnets.signInURL = url
            showProblem("<b>\(name)</b> wants this phone to sign in.<br><br>"
                + "<a href=\"\(escape(url.absoluteString))\" style=\"color:#cba6f7\">Sign in</a>"
                + "<br><br>Come back here afterwards: the app carries on by itself.", retry: false)
        case .running(let port, let password):
            events.record("tailnet-running", ["port": Int(port)])
            tailnets.status = "Connected."
            proxyPort = port
            setProxy(TailnetNode.proxyConfiguration(port: port, password: password))
            load()
        case .failed(let message):
            events.record("tailnet-failed", ["error": message])
            tailnets.status = "Failed: \(message)"
            showProblem("Could not join <b>\(name)</b>: \(escape(message))")
        }
    }

    /// Every load the page makes goes through the tailnet node, or none does.
    private func setProxy(_ proxy: ProxyConfiguration?) {
        self.proxy = proxy
        webView.configuration.websiteDataStore.proxyConfigurations = proxy.map { [$0] } ?? []
    }

    /// iOS can take a suspended app's listening sockets; a node whose proxy
    /// no longer answers is started again, keeping its login.
    @objc private func willEnterForeground() {
        guard tailnets.active != nil, let port = proxyPort, !TailnetNode.proxyAnswers(port: port) else { return }
        events.record("tailnet-proxy-lost", ["port": Int(port)])
        restartTailnet()
    }

    /// The settings sheet: add, edit, remove and switch tailnets.
    private func showTailnets() {
        guard presentedViewController == nil else { return }
        let hosts = builtIn.compactMap(\.host)
        var sheet: UIViewController?
        let view = TailnetsView(store: tailnets, builtInHosts: hosts) { sheet?.dismiss(animated: true) }
        sheet = UIHostingController(rootView: view)
        present(sheet!, animated: true)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "nativeTailnets" { showTailnets() }
    }

    private func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
    }

    // MARK: - Loading

    /// Ask every Mac at once; the page comes from whichever answers first.
    private func load() {
        guard !candidates.isEmpty else {
            showProblem(tailnets.active == nil
                ? "This build has no Spaceterm address. Rebuild it with <code>src/mobile/ios/install.sh</code> on your Mac."
                : "This tailnet has no Macs yet. Add each Mac's pairing URL to it.")
            return
        }
        race?.cancel()
        // A tapped notification's Mac alone; any other would not have its agent.
        let preferred = preferredHost.flatMap { host in candidates.first { $0.host == host } }
        preferredHost = nil
        race = AddressRace(preferred.map { [$0] } ?? candidates, proxy: proxy) { [weak self] winner in
            guard let self else { return }
            self.race = nil
            if winner == nil, let preferred {
                // That Mac did not answer: whichever does is better than nothing.
                self.events.record("notification-mac-unreachable", ["mac": preferred.host ?? ""])
                return self.load()
            }
            guard let winner else {
                self.showProblem(self.unreachableMessage())
                return
            }
            self.activeURL = winner
            self.webView.load(URLRequest(url: winner))
        }
    }

    private func isSpaceterm(_ host: String?) -> Bool {
        guard let host else { return false }
        return candidates.contains { $0.host == host }
    }

    private func unreachableMessage() -> String {
        let hosts = candidates.compactMap(\.host).map { "<code>\($0)</code>" }.joined(separator: "<br>")
        let through = tailnets.active.map { "the app's own connection to <b>\(escape($0.name))</b>" } ?? "Tailscale"
        return "Could not connect to any of these:<br>\(hosts)<br><br>Is the Mac awake, and \(through) connected on both and on the same tailnet?"
    }

    // MARK: - Microphone

    /// Grant the microphone to Spaceterm's own page without asking each time.
    /// iOS still asks once, for the app, using NSMicrophoneUsageDescription.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(isSpaceterm(origin.host) ? .grant : .deny)
    }

    // MARK: - Navigation

    /// Spaceterm's own pages stay here; anything else opens in the browser, or
    /// the app its scheme names — even with a Spaceterm address in it.
    /// `spaceterm://retry` is the problem page's way back: another race.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.scheme == Self.retryScheme {
            decisionHandler(.cancel)
            if url.host == "tailnets" { showTailnets() } else { restartTailnet() }
        } else if url.scheme == "about" || (url.scheme == "http" || url.scheme == "https") && isSpaceterm(url.host) {
            decisionHandler(.allow)
        } else {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
        }
    }

    /// A page that has just loaded can take what the app kept for it.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        events.record("page-loaded", ["host": webView.url?.host ?? ""])
        events.pageChanged()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        events.record("page-load-failed", ["error": error.localizedDescription])
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        events.record("page-load-failed", ["error": error.localizedDescription, "host": activeURL?.host ?? ""])
        let host = activeURL?.host.map { "<code>\($0)</code>" } ?? "Spaceterm"
        showProblem("Could not reach \(host): \(escape(error.localizedDescription)).<br>Is the Mac awake, and Tailscale connected on both?")
    }

    /// iOS kills a page's process when it uses too much memory; without this
    /// the app would sit on a blank screen.
    /// The reloaded page is told how many times, so its log says why it reloaded.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        processRestarts += 1
        events.record("page-process-terminated", ["restarts": processRestarts])
        webView.configuration.userContentController.addUserScript(WKUserScript(
            source: "window.spacetermProcessRestarts = \(processRestarts)",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        load()
    }

    private static let retryScheme = "spaceterm"

    /// No browser to show an error page, so a minimal one with a way back,
    /// and a way to choose another network.
    private func showProblem(_ message: String, retry offerRetry: Bool = true) {
        let link = "style=\"color:#cba6f7\""
        let retry = (offerRetry ? "<p><a href=\"\(Self.retryScheme)://retry\" \(link)>Try again</a></p>" : "")
            + "<p><a href=\"\(Self.retryScheme)://tailnets\" \(link)>Tailnets…</a></p>"
        let html = """
        <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
        <body style="margin:0;padding:calc(48px + env(safe-area-inset-top)) 24px;background:#11111b;color:#cdd6f4;
          font:17px/1.45 -apple-system,system-ui">
        <h2 style="margin-top:0">Spaceterm</h2><p>\(message)</p>\(retry)
        """
        webView.loadHTMLString(html, baseURL: nil)
    }
}

/// Fetch every address's page at once. The first to answer wins and the rest
/// are cancelled; once all have failed, the answer is nil. One shot: the
/// completion runs once, on the main queue.
private final class AddressRace {
    private let session: URLSession
    private let completion: (URL?) -> Void
    private var pending: Int
    private var settled = false

    init(_ urls: [URL], proxy: ProxyConfiguration?, completion: @escaping (URL?) -> Void) {
        let config = URLSessionConfiguration.ephemeral
        // Through the app's own tailnet node, when one is in use.
        if let proxy { config.proxyConfigurations = [proxy] }
        // A Mac whose name resolves but which is asleep or on the other tailnet
        // answers nothing; this is how long the other one has to win.
        config.timeoutIntervalForRequest = 15
        config.waitsForConnectivity = false
        session = URLSession(configuration: config)
        self.completion = completion
        pending = urls.count
        for url in urls {
            session.dataTask(with: Self.probe(url)) { [weak self] _, response, error in
                let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                let reached = error == nil && (200..<400).contains(status)
                DispatchQueue.main.async { self?.settle(url, reached: reached) }
            }.resume()
        }
    }

    func cancel() {
        settled = true
        session.invalidateAndCancel()
    }

    private func settle(_ url: URL, reached: Bool) {
        guard !settled else { return }
        pending -= 1
        if reached {
            settled = true
            session.invalidateAndCancel()
            completion(url)
        } else if pending == 0 {
            settled = true
            session.invalidateAndCancel()
            completion(nil)
        }
    }

    /// The page without its fragment: the token never travels, as in a browser.
    private static func probe(_ url: URL) -> URL {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        parts?.fragment = nil
        return parts?.url ?? url
    }
}

/// A script message handler that does not keep its target alive: a web view's
/// content controller holds its handlers strongly, and this one's target owns
/// the web view.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}
