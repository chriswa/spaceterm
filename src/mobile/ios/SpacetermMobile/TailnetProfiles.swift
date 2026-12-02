import Foundation

/// A tailnet the app joins by itself (TailnetNode.swift), and the Macs to look
/// for on it. The phone's own network — the Tailscale app, and the Macs this
/// build was made with — is not one of these: it is the default, always there,
/// and what `TailnetStore.activeID == nil` means.
struct TailnetProfile: Codable, Identifiable, Equatable {
    var id = UUID()
    var name = ""
    /// The coordination server; empty for Tailscale's own. A Tailscale-
    /// compatible one (Atoll, Headscale) is its https URL.
    var controlURL = ""
    /// This phone's name on that tailnet.
    var deviceName = "spaceterm-iphone"
    /// A pre-authorised key, for a tailnet that hands them out. Empty signs in
    /// in the browser instead. Only the first sign-in uses it; the node's
    /// state keeps the login after that.
    var authKey = ""
    /// Each Mac's pairing URL (`npm run mobile:link -- --url` on that Mac).
    var macs: [String] = []

    var macURLs: [URL] {
        macs.compactMap { URL(string: $0.trimmingCharacters(in: .whitespaces)) }.filter { $0.host != nil }
    }

    var controlHost: String {
        controlURL.isEmpty ? "Tailscale" : (URL(string: controlURL)?.host ?? controlURL)
    }

    /// What a running node depends on: a change to any of these restarts it.
    func sameNode(as other: TailnetProfile) -> Bool {
        id == other.id && controlURL == other.controlURL && deviceName == other.deviceName && authKey == other.authKey
    }
}

/// The tailnets the user has added, and which one the app connects through.
/// Kept in UserDefaults; each tailnet's node state (its keys and login) in its
/// own folder under Application Support, which removing the tailnet deletes.
@MainActor
final class TailnetStore: ObservableObject {
    static let shared = TailnetStore()

    @Published private(set) var profiles: [TailnetProfile]
    /// Nil: the phone's own network and the Macs built in.
    @Published private(set) var activeID: UUID?
    /// How the active tailnet's node is doing, for the settings sheet.
    @Published var status = ""
    /// Where to sign in, while the active tailnet's node is waiting for it.
    @Published var signInURL: URL?
    /// Runs on any change to which tailnet is used, or to the active one.
    var onActiveChange: (() -> Void)?

    private let defaults = UserDefaults.standard
    private static let profilesKey = "tailnetProfiles"
    private static let activeKey = "activeTailnet"

    private init() {
        profiles = (defaults.data(forKey: Self.profilesKey))
            .flatMap { try? JSONDecoder().decode([TailnetProfile].self, from: $0) } ?? []
        activeID = defaults.string(forKey: Self.activeKey).flatMap(UUID.init)
        if let id = activeID, !profiles.contains(where: { $0.id == id }) { activeID = nil }
    }

    var active: TailnetProfile? { profiles.first { $0.id == activeID } }

    func activate(_ id: UUID?) {
        guard id != activeID else { return }
        activeID = id
        status = ""
        signInURL = nil
        defaults.set(id?.uuidString, forKey: Self.activeKey)
        onActiveChange?()
    }

    func save(_ profile: TailnetProfile) {
        if let index = profiles.indices.first(where: { profiles[$0].id == profile.id }) {
            guard profiles[index] != profile else { return }
            profiles[index] = profile
        } else {
            profiles.append(profile)
        }
        persist()
        if profile.id == activeID { onActiveChange?() }
    }

    func remove(_ id: UUID) {
        profiles.removeAll { $0.id == id }
        persist()
        TailnetNode.forgetState(for: id)
        if id == activeID { activate(nil) }
    }

    /// Forget this phone's login to a tailnet: the next connection signs in afresh.
    func signOut(_ id: UUID) {
        TailnetNode.forgetState(for: id)
        if id == activeID { onActiveChange?() }
    }

    private func persist() {
        defaults.set(try? JSONEncoder().encode(profiles), forKey: Self.profilesKey)
    }

    nonisolated static func stateDirectory(for id: UUID) -> URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return support.appendingPathComponent("Tailnets", isDirectory: true)
            .appendingPathComponent(id.uuidString, isDirectory: true)
    }
}
