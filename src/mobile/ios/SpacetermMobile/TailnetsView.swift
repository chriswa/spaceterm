import SwiftUI

/// Which network the app reaches its Macs through: the phone's own (the
/// Tailscale app, and the Macs this build knows — the default), or a tailnet
/// the app joins by itself (TailnetNode.swift). Add, edit, remove and switch
/// here. Opened from the toolbar's tailnet button (native-tailnets.ts) and
/// from the page shown when no Mac answers.
struct TailnetsView: View {
    @ObservedObject var store: TailnetStore
    /// The Macs built into this app, for the default's row.
    let builtInHosts: [String]
    let onDone: () -> Void

    @State private var editing: TailnetProfile?
    @Environment(\.openURL) private var openURL

    var body: some View {
        NavigationStack {
            List {
                Section {
                    row(title: "This phone's network",
                        detail: builtInHosts.isEmpty ? "No Macs built in" : builtInHosts.joined(separator: "\n"),
                        selected: store.activeID == nil) { store.activate(nil) }
                    ForEach(store.profiles) { profile in
                        row(title: profile.name.isEmpty ? "Untitled tailnet" : profile.name,
                            detail: "\(profile.controlHost) · \(macCount(profile))",
                            selected: store.activeID == profile.id) { store.activate(profile.id) }
                            .swipeActions {
                                Button("Delete", role: .destructive) { store.remove(profile.id) }
                                Button("Edit") { editing = profile }.tint(.blue)
                            }
                            .contextMenu {
                                Button("Edit") { editing = profile }
                                Button("Delete", role: .destructive) { store.remove(profile.id) }
                            }
                    }
                } header: {
                    Text("Connect through")
                } footer: {
                    Text("A tailnet added here is joined by the app itself, alongside whatever the Tailscale app is connected to. Swipe one to edit it.")
                }

                if let active = store.active {
                    Section("\(active.name.isEmpty ? "Tailnet" : active.name) status") {
                        Text(store.status.isEmpty ? "Starting…" : store.status)
                        if let url = store.signInURL {
                            Button("Sign in") { openURL(url) }
                        }
                    }
                }

                Section {
                    Button("Add a tailnet") { editing = TailnetProfile() }
                }
            }
            .navigationTitle("Tailnets")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done", action: onDone) }
            }
            .sheet(item: $editing) { profile in
                TailnetEditor(profile: profile, isNew: !store.profiles.contains { $0.id == profile.id },
                              onSave: { saved in
                                  store.save(saved)
                                  editing = nil
                              },
                              onSignOut: { store.signOut(profile.id) },
                              onCancel: { editing = nil })
            }
        }
    }

    private func macCount(_ profile: TailnetProfile) -> String {
        let count = profile.macURLs.count
        return count == 1 ? "1 Mac" : "\(count) Macs"
    }

    private func row(title: String, detail: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(.primary)
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if selected { Image(systemName: "checkmark").foregroundStyle(.tint) }
            }
        }
    }
}

private struct TailnetEditor: View {
    @State var profile: TailnetProfile
    let isNew: Bool
    let onSave: (TailnetProfile) -> Void
    let onSignOut: () -> Void
    let onCancel: () -> Void

    @State private var macsText = ""
    @State private var signedOut = false

    var body: some View {
        NavigationStack {
            Form {
                Section("Name") {
                    TextField("Work", text: $profile.name)
                }
                Section {
                    TextField("https://controlplane.tailscale.com", text: $profile.controlURL)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text("Control server")
                } footer: {
                    Text("Blank for Tailscale's own. For a Tailscale-compatible one, such as Atoll, its https address.")
                }
                Section {
                    TextField("spaceterm-iphone", text: $profile.deviceName)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Auth key (optional)", text: $profile.authKey)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text("This phone on the tailnet")
                } footer: {
                    Text("Without an auth key, the app asks you to sign in in the browser the first time it connects.")
                }
                Section {
                    TextEditor(text: $macsText)
                        .font(.system(.footnote, design: .monospaced))
                        .frame(minHeight: 100)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                } header: {
                    Text("Macs")
                } footer: {
                    Text("One pairing URL per line. On each Mac, `npm run mobile:link -- --url` prints it.")
                }
                if !isNew {
                    Section {
                        Button(signedOut ? "Signed out" : "Sign out of this tailnet", role: .destructive) {
                            onSignOut()
                            signedOut = true
                        }
                        .disabled(signedOut)
                    } footer: {
                        Text("Forgets this phone's login, so the next connection signs in again.")
                    }
                }
            }
            .navigationTitle(isNew ? "Add a tailnet" : "Edit tailnet")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        var saved = profile
                        saved.name = saved.name.trimmingCharacters(in: .whitespaces)
                        saved.controlURL = saved.controlURL.trimmingCharacters(in: .whitespaces)
                        saved.authKey = saved.authKey.trimmingCharacters(in: .whitespacesAndNewlines)
                        saved.macs = macsText.split(whereSeparator: \.isWhitespace).map(String.init)
                        onSave(saved)
                    }
                }
            }
            .onAppear { macsText = profile.macs.joined(separator: "\n") }
        }
    }
}
