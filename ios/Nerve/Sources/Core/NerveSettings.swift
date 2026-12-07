import Foundation
import UIKit

/// App-private settings. The payload key and registration never leave the
/// phone; the push payload is sealed end to end for this installation.
final class NerveSettings {
    static let shared = NerveSettings()

    private let defaults = UserDefaults.standard
    private let keyLock = NSLock()

    private enum Keys {
        static let origin = "origin"
        static let setupSeen = "setup_seen"
        static let installationId = "installation_id"
        static let payloadKey = "payload_key"
        static let pushOptedOut = "push_opted_out"
        static let deviceId = "device_id"
        static let voipToken = "voip_token"
        static let registeredFingerprint = "registered_fingerprint"
        static let registeredAt = "registered_at"
        static let lastRegistrationAttempt = "registration_attempt_at"
        static let nativeRinging = "native_ringing"
        static let pushStatus = "push_status"
    }

    /// Configured Nerve origin, `https://host[:port]`.
    var origin: String? {
        get { defaults.string(forKey: Keys.origin) }
        set {
            if let newValue {
                defaults.set(newValue, forKey: Keys.origin)
            } else {
                defaults.removeObject(forKey: Keys.origin)
            }
        }
    }

    /// The setup screen was shown once.
    var setupSeen: Bool {
        get { defaults.bool(forKey: Keys.setupSeen) }
        set { defaults.set(newValue, forKey: Keys.setupSeen) }
    }

    /// Random per-install id; Nerve keys the device record on it.
    var installationId: String {
        keyLock.lock()
        defer { keyLock.unlock() }
        if let id = defaults.string(forKey: Keys.installationId) {
            return id
        }
        let id = UUID().uuidString
        defaults.set(id, forKey: Keys.installationId)
        return id
    }

    /// Per-install AES key Nerve seals pushes with. Created once.
    var payloadKey: Data {
        keyLock.lock()
        defer { keyLock.unlock() }
        if let stored = defaults.string(forKey: Keys.payloadKey),
           let data = Data(base64Encoded: stored),
           data.count == PayloadCrypto.keyBytes {
            return data
        }
        let key = PayloadCrypto.newKey()
        defaults.set(key.base64EncodedString(), forKey: Keys.payloadKey)
        return key
    }

    var payloadKeyBase64: String {
        payloadKey.base64EncodedString()
    }

    /// Replace the payload key for a new Nerve server. Pushes the old server
    /// still sends are sealed with the old key and no longer open.
    func rotatePayloadKey() {
        keyLock.lock()
        defer { keyLock.unlock() }
        defaults.set(PayloadCrypto.newKey().base64EncodedString(), forKey: Keys.payloadKey)
    }

    /// The operator tapped Unregister. Page loads and token rotation do not
    /// register again, and calls do not ring; only Register clears it.
    var pushOptedOut: Bool {
        get { defaults.bool(forKey: Keys.pushOptedOut) }
        set { defaults.set(newValue, forKey: Keys.pushOptedOut) }
    }

    /// The id Nerve assigned at registration (`dev_…`).
    var deviceId: String? {
        get { defaults.string(forKey: Keys.deviceId) }
        set { defaults.set(newValue, forKey: Keys.deviceId) }
    }

    /// The PushKit VoIP token from Apple, hex encoded.
    var voipToken: String? {
        get { defaults.string(forKey: Keys.voipToken) }
        set { defaults.set(newValue, forKey: Keys.voipToken) }
    }

    /// What the last successful registration sent, to skip redundant ones.
    var registeredFingerprint: String? {
        get { defaults.string(forKey: Keys.registeredFingerprint) }
        set { defaults.set(newValue, forKey: Keys.registeredFingerprint) }
    }

    var registeredAt: TimeInterval {
        get { defaults.double(forKey: Keys.registeredAt) }
        set { defaults.set(newValue, forKey: Keys.registeredAt) }
    }

    var lastRegistrationAttempt: TimeInterval {
        get { defaults.double(forKey: Keys.lastRegistrationAttempt) }
        set { defaults.set(newValue, forKey: Keys.lastRegistrationAttempt) }
    }

    /// Nerve sends this phone call pushes, as far as the last definite answer
    /// said: set by a registration that succeeded, cleared when Nerve said
    /// native push is off and with the registration.
    var nativeRinging: Bool {
        get { defaults.bool(forKey: Keys.nativeRinging) }
        set { defaults.set(newValue, forKey: Keys.nativeRinging) }
    }

    /// Human-readable push status for the setup screen.
    var pushStatus: String? {
        get { defaults.string(forKey: Keys.pushStatus) }
        set { defaults.set(newValue, forKey: Keys.pushStatus) }
    }

    func clearRegistration() {
        defaults.removeObject(forKey: Keys.deviceId)
        defaults.removeObject(forKey: Keys.nativeRinging)
        defaults.removeObject(forKey: Keys.registeredFingerprint)
        defaults.removeObject(forKey: Keys.registeredAt)
    }

    var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    var appVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0"
    }

    var deviceName: String {
        let name = UIDevice.current.name
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return String((name.isEmpty ? "iPhone" : name).prefix(80))
    }
}
