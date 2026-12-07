import AVFoundation
import SwiftUI
import UIKit
import UserNotifications

/// Call setup: the Nerve URL, permissions CallKit and the microphone need,
/// push registration, and test rings. Opens on first launch and from the
/// gear on the main screen.
struct SetupView: View {
    let presentedModally: Bool
    let onDone: () -> Void

    @ObservedObject private var registrar = PushRegistrar.shared
    @State private var url = ""
    @State private var urlStatus: String?
    @State private var notificationsAllowed = false
    @State private var microphoneAllowed = false
    @State private var testStatus: String?
    @State private var isTesting = false

    private let settings = NerveSettings.shared

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://my-host.my-tailnet.ts.net", text: $url)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .textContentType(.URL)
                    Button("Save and open Nerve") { save() }
                    if let urlStatus {
                        Text(urlStatus)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Text("Nerve server")
                } footer: {
                    Text("Use the https address of the machine running Nerve, for example a Tailscale name.")
                }

                Section {
                    permissionRow(
                        title: "Notifications",
                        detail: "For missed-call notes.",
                        ok: notificationsAllowed,
                        actionTitle: "Allow"
                    ) { requestNotifications() }
                    permissionRow(
                        title: "Microphone",
                        detail: "For talking to the agent.",
                        ok: microphoneAllowed,
                        actionTitle: "Allow"
                    ) { requestMicrophone() }
                } header: {
                    Text("Permissions")
                } footer: {
                    Text("CallKit rings for incoming calls. Notifications are only used for a missed-call note.")
                }

                Section {
                    HStack {
                        Text("Push")
                        Spacer()
                        Text(registrar.registered ? "Registered" : "Not registered")
                            .foregroundStyle(registrar.registered ? Color.green : Color.secondary)
                    }
                    Text(registrar.status)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    Button("Register this phone") { registrar.registerNow() }
                    Button("Unregister this phone", role: .destructive) { registrar.unregister() }
                        .disabled(!registrar.registered && settings.deviceId == nil)
                } header: {
                    Text("Call push")
                } footer: {
                    Text("Nerve must run with NERVE_NATIVE_PUSH=apns or fcm,apns and a valid APNs key.")
                }

                Section {
                    Button {
                        testViaNerve()
                    } label: {
                        HStack {
                            Text("Ring this phone (via Nerve)")
                            Spacer()
                            if isTesting { ProgressView() }
                        }
                    }
                    .disabled(!registrar.registered || isTesting)

                    Button("Ring locally") { ringLocally() }

                    if let testStatus {
                        Text(testStatus)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Text("Test")
                } footer: {
                    Text("Lock the phone after tapping to see the incoming-call screen.")
                }
            }
            .navigationTitle("Call setup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if presentedModally {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { onDone() }
                    }
                }
            }
            .onAppear { load() }
        }
        .tint(.nerveOrange)
    }

    @ViewBuilder
    private func permissionRow(
        title: String,
        detail: String,
        ok: Bool,
        actionTitle: String,
        action: @escaping () -> Void
    ) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if ok {
                Text("Allowed")
                    .font(.footnote)
                    .foregroundStyle(.green)
            } else {
                Button(actionTitle, action: action)
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
        }
    }

    private func load() {
        settings.setupSeen = true
        url = settings.origin ?? ""
        refreshPermissions()
    }

    private func save() {
        guard let normalized = NerveOrigin.normalize(url) else {
            urlStatus = "Enter an https address, for example your Tailscale name."
            return
        }
        url = normalized
        urlStatus = "Saved."
        if normalized != settings.origin {
            registrar.switchOrigin(to: normalized)
        } else {
            settings.origin = normalized
            if !settings.pushOptedOut {
                registrar.refresh(force: true)
            }
        }
        settings.setupSeen = true
        onDone()
    }

    private func refreshPermissions() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                notificationsAllowed = [.authorized, .provisional, .ephemeral].contains(settings.authorizationStatus)
            }
        }
        switch AVAudioSession.sharedInstance().recordPermission {
        case .granted:
            microphoneAllowed = true
        case .denied:
            microphoneAllowed = false
        case .undetermined:
            microphoneAllowed = false
        @unknown default:
            microphoneAllowed = false
        }
    }

    private func requestNotifications() {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            DispatchQueue.main.async {
                if settings.authorizationStatus == .denied {
                    openSettings()
                    return
                }
                UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
                    DispatchQueue.main.async {
                        notificationsAllowed = granted
                    }
                }
            }
        }
    }

    private func requestMicrophone() {
        switch AVAudioSession.sharedInstance().recordPermission {
        case .granted:
            microphoneAllowed = true
        case .denied:
            openSettings()
        case .undetermined:
            AVAudioSession.sharedInstance().requestRecordPermission { granted in
                DispatchQueue.main.async {
                    microphoneAllowed = granted
                }
            }
        @unknown default:
            openSettings()
        }
    }

    private func openSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    private func testViaNerve() {
        isTesting = true
        testStatus = "Sending a test call through Nerve…"
        Task { @MainActor in
            let result = await registrar.testViaNerve()
            testStatus = result
            isTesting = false
        }
    }

    private func ringLocally() {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let suffix = UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16)
        let call = IncomingCall(
            id: "local_\(suffix)",
            isTest: true,
            agentId: "nerve",
            agentName: "Nerve",
            reason: "Local test ring. Nothing is sent to Nerve.",
            isCritical: false,
            createdAt: now,
            ringUntil: now + 15_000,
            sentAt: now,
            answerPath: nil,
            declinePath: nil
        )
        testStatus = "Ringing in 5 seconds. Lock the phone now to see the incoming-call screen."
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) {
            CallKitManager.shared.reportIncoming(call)
        }
    }
}
