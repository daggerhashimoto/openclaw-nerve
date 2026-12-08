import Combine
import Foundation

/// Registers this phone with Nerve for APNs call pushes:
///
/// 1. `GET /api/native/config` says APNs is on for iOS;
/// 2. `POST /api/native/devices` sends the PushKit token and this install's
///    payload key over the tailnet, with the WebView's session cookie.
///
/// Runs on every Nerve page load (throttled), on token rotation, and from the
/// setup screen. Unregister is remembered: only Register starts registering
/// again. Main-thread only.
final class PushRegistrar: ObservableObject {
    static let shared = PushRegistrar()

    static let statusNotSignedIn = "Not signed in. Open Nerve and log in."
    static let statusOptedOut = "Unregistered. This phone won't ring for calls. Tap Register to turn calls back on."
    static let statusRegistered = "Registered. Calls ring this phone."

    @Published private(set) var status: String
    @Published private(set) var registered: Bool

    /// Called whenever the answer to "does this phone ring for calls?" may have changed.
    var onRingingChanged: (() -> Void)?

    private let settings = NerveSettings.shared
    private var running = false
    private var rerun = false

    private init() {
        registered = settings.deviceId != nil && settings.nativeRinging
        status = settings.pushStatus ?? "Not registered yet. Open Nerve (and log in, if it asks)."
    }

    /// True while the phone rings for calls itself.
    var ringsCalls: Bool {
        !settings.pushOptedOut && settings.deviceId != nil && settings.nativeRinging
    }

    /// Make sure this phone is registered, unless the operator unregistered it.
    /// Without `force`, skips work done in the last few minutes and re-sends an
    /// unchanged registration only daily. Token rotation passes `force`.
    func refresh(force: Bool = false, explicit: Bool = false) {
        if running {
            rerun = rerun || force || explicit
            return
        }
        running = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.perform(force: force, explicit: explicit)
            self.running = false
            if self.rerun {
                self.rerun = false
                self.refresh(force: true)
            }
        }
    }

    /// The setup screen's Register: clears an earlier Unregister and registers now.
    func registerNow() {
        settings.pushOptedOut = false
        refresh(force: true, explicit: true)
    }

    /// Remove this phone from Nerve; calls stop ringing it. The choice is kept
    /// even if Nerve cannot be reached: the phone ignores calls, and the next
    /// page load tells Nerve again.
    func unregister() {
        settings.pushOptedOut = true
        notifyRingingChanged()
        guard let origin = settings.origin, let id = settings.deviceId else {
            settings.clearRegistration()
            report(Self.statusOptedOut)
            return
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let response = try await NerveAPI.request(origin: origin, method: "DELETE", path: "/api/native/devices/\(id)")
                if response.ok {
                    if self.settings.deviceId == id { self.settings.clearRegistration() }
                    self.report(Self.statusOptedOut)
                } else {
                    self.report("Unregistered here, but Nerve wasn't told (\(response.error)). This phone ignores calls; Nerve is told the next time the app opens.")
                }
            } catch {
                self.report("Unregistered here, but Nerve wasn't told (\(self.friendly(error))). This phone ignores calls; Nerve is told the next time the app opens.")
            }
            self.notifyRingingChanged()
        }
    }

    /// The Nerve URL changed. Forget the registration with the old server and
    /// tell it so (best effort), then start over with a new payload key so
    /// pushes the old server still sends cannot be opened. An Unregister stays
    /// in force.
    func switchOrigin(to newOrigin: String) {
        let oldOrigin = settings.origin
        let oldId = settings.deviceId
        settings.origin = newOrigin
        settings.clearRegistration()
        settings.rotatePayloadKey()
        settings.lastRegistrationAttempt = 0
        settings.pushStatus = nil
        notifyRingingChanged()
        if let oldOrigin, let oldId {
            Task {
                _ = try? await NerveAPI.request(origin: oldOrigin, method: "DELETE", path: "/api/native/devices/\(oldId)")
            }
        }
        refresh(force: true)
    }

    /// Ring this phone through Nerve, the same FCM/APNs path a real call takes.
    @MainActor
    func testViaNerve() async -> String {
        guard let origin = settings.origin, let id = settings.deviceId else {
            return "Register first: open Nerve (and log in, if it asks)."
        }
        do {
            let response = try await NerveAPI.request(origin: origin, method: "POST", path: "/api/native/devices/\(id)/test")
            if response.ok { return "Sent. The phone should ring within a few seconds." }
            let gone = RegistrationRules.isDeviceGone(
                statusCode: response.code,
                removed: (response.body?["removed"] as? Bool) == true,
                code: response.body?["code"] as? String
            )
            if gone, settings.deviceId == id {
                // Forget the registration so the next refresh posts it again
                // instead of reporting the cached one as registered.
                settings.clearRegistration()
                settings.lastRegistrationAttempt = 0
                report("Nerve no longer has this phone. Open Nerve or tap Register to register it again.")
                notifyRingingChanged()
            }
            return "Test failed: \(response.error)"
        } catch {
            return "Can't reach Nerve (\(friendly(error))). Is Tailscale on?"
        }
    }

    @MainActor
    private func perform(force: Bool, explicit: Bool) async {
        guard let origin = settings.origin else {
            report("Set the Nerve URL first.")
            return
        }
        if settings.pushOptedOut {
            await retryUnregister(origin: origin)
            report(Self.statusOptedOut)
            return
        }

        let now = Date().timeIntervalSince1970
        switch RegistrationRules.start(
            optedOut: false,
            explicit: explicit,
            force: force,
            lastAttempt: settings.lastRegistrationAttempt,
            now: now
        ) {
        case .optedOut, .throttled:
            return
        case .run:
            break
        }

        if explicit { report("Registering…") }

        let config: NerveResponse
        do {
            config = try await NerveAPI.request(origin: origin, method: "GET", path: "/api/native/config")
        } catch {
            report("Can't reach Nerve (\(friendly(error))). Is Tailscale on?")
            return
        }
        guard RegistrationRules.isCurrent(origin: origin, currentOrigin: settings.origin) else { return }

        // A 401 clears the attempt stamp: a forced refresh that hit the login
        // page must not hold back the automatic retry after login.
        let attempt = RegistrationRules.attemptAfter(statusCode: config.code, now: Date().timeIntervalSince1970)
        settings.lastRegistrationAttempt = attempt.stamp
        if attempt.needsSignIn {
            report(Self.statusNotSignedIn)
            return
        }

        if config.code == 404 {
            settings.nativeRinging = false
            report("This Nerve has no native call support yet. Update Nerve.")
            notifyRingingChanged()
            return
        }
        guard config.ok, let body = config.body else {
            report("Nerve said: \(config.error)")
            return
        }
        guard bool(body["enabled"]) else {
            settings.nativeRinging = false
            report(body["reason"] as? String ?? "Native push is off on the Nerve server.")
            notifyRingingChanged()
            return
        }

        let providers = body["providers"] as? [String] ?? []
        let apnsOn = providers.contains("apns")
            || body["apns"] != nil
            || ((body["provider"] as? String)?.contains("apns") ?? false)
        guard apnsOn else {
            settings.nativeRinging = false
            report("Native push is on, but not for iOS. Set NERVE_NATIVE_PUSH=apns (or fcm,apns) on Nerve.")
            notifyRingingChanged()
            return
        }

        guard let token = settings.voipToken, !token.isEmpty else {
            report("Waiting for Apple's push token. Keep the app open for a moment, then tap Register again.")
            return
        }

        let key = settings.payloadKey
        let keyDigest = RegistrationRules.keyDigest(key)
        let fingerprint = RegistrationRules.fingerprint(
            origin: origin,
            token: token,
            installationId: settings.installationId,
            appVersion: settings.appVersion,
            keyDigest: keyDigest
        )
        if RegistrationRules.isFresh(
            force: force,
            deviceId: settings.deviceId,
            fingerprint: fingerprint,
            registeredFingerprint: settings.registeredFingerprint,
            registeredAt: settings.registeredAt,
            now: Date().timeIntervalSince1970
        ) {
            settings.nativeRinging = true
            report(Self.statusRegistered)
            notifyRingingChanged()
            return
        }

        let payload: [String: Any] = [
            "installationId": settings.installationId,
            "platform": "ios",
            "provider": "apns",
            "token": token,
            "key": key.base64EncodedString(),
            "environment": settings.apnsEnvironment,
            "name": settings.deviceName,
            "appVersion": settings.appVersion,
        ]

        let response: NerveResponse
        do {
            response = try await NerveAPI.request(origin: origin, method: "POST", path: "/api/native/devices", body: payload)
        } catch {
            report("Can't reach Nerve (\(friendly(error))). Is Tailscale on?")
            return
        }

        // The operator switched servers meanwhile (even A → B → A, which rotates
        // the key): this registration describes a key the phone no longer has.
        let currentDigest = RegistrationRules.keyDigest(settings.payloadKey)
        guard RegistrationRules.isCurrentRegistration(
            origin: origin,
            currentOrigin: settings.origin,
            keyDigest: keyDigest,
            currentKeyDigest: currentDigest
        ) else { return }

        if response.code == 401 {
            settings.lastRegistrationAttempt = 0
            report(Self.statusNotSignedIn)
            return
        }
        guard response.ok,
              let device = response.body?["device"] as? [String: Any],
              let id = device["id"] as? String,
              !id.isEmpty else {
            report("Registration failed: \(response.error)")
            return
        }

        settings.deviceId = id
        settings.registeredFingerprint = fingerprint
        settings.registeredAt = Date().timeIntervalSince1970
        settings.nativeRinging = true

        if settings.pushOptedOut {
            // Unregister was tapped while this registration was in flight.
            await retryUnregister(origin: origin)
            report(Self.statusOptedOut)
            notifyRingingChanged()
            return
        }
        report(Self.statusRegistered)
        notifyRingingChanged()
    }

    /// Opted out but Nerve may still have the device (an earlier DELETE failed).
    private func retryUnregister(origin: String) async {
        guard let id = settings.deviceId else { return }
        guard let response = try? await NerveAPI.request(origin: origin, method: "DELETE", path: "/api/native/devices/\(id)"),
              response.ok,
              settings.pushOptedOut,
              settings.deviceId == id else { return }
        settings.clearRegistration()
    }

    private func report(_ text: String) {
        status = text
        settings.pushStatus = text
        registered = settings.deviceId != nil && settings.nativeRinging
    }

    private func notifyRingingChanged() {
        registered = settings.deviceId != nil && settings.nativeRinging
        onRingingChanged?()
    }

    private func bool(_ value: Any?) -> Bool {
        if let value = value as? Bool { return value }
        if let value = value as? NSNumber { return value.boolValue }
        return false
    }

    private func friendly(_ error: Error) -> String {
        if let urlError = error as? URLError {
            return urlError.localizedDescription
        }
        let text = error.localizedDescription
        return text.isEmpty ? "unknown error" : text
    }
}
