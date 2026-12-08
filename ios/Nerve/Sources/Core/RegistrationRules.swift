import CryptoKit
import Foundation

/// Registration throttling, freshness and stale-answer rules. Pure, so the
/// iOS unit tests cover them the way the Android `RegistrationRulesTest` does.
enum RegistrationRules {
    static let throttleInterval: TimeInterval = 5 * 60
    static let refreshInterval: TimeInterval = 24 * 60 * 60

    enum Start: Equatable {
        case optedOut
        case throttled
        case run
    }

    struct Attempt: Equatable {
        let stamp: TimeInterval
        let needsSignIn: Bool
    }

    static func start(
        optedOut: Bool,
        explicit: Bool,
        force: Bool,
        lastAttempt: TimeInterval,
        now: TimeInterval
    ) -> Start {
        if optedOut && !explicit { return .optedOut }
        if !force && now - lastAttempt < throttleInterval { return .throttled }
        return .run
    }

    static func isFresh(
        force: Bool,
        deviceId: String?,
        fingerprint: String,
        registeredFingerprint: String?,
        registeredAt: TimeInterval,
        now: TimeInterval
    ) -> Bool {
        !force
            && deviceId != nil
            && fingerprint == registeredFingerprint
            && now - registeredAt < refreshInterval
    }

    /// A 401 is the only answer that clears the attempt stamp: a forced refresh
    /// that hit the login page must not hold back the automatic retry after
    /// login. Any other answer accepted the session.
    static func attemptAfter(statusCode: Int, now: TimeInterval) -> Attempt {
        statusCode == 401 ? Attempt(stamp: 0, needsSignIn: true) : Attempt(stamp: now, needsSignIn: false)
    }

    /// Nerve no longer has this device: the test push said its token was
    /// removed, or the device record is gone (`404` with `code: "not_found"`,
    /// an evicted device). Either way the cached registration is stale.
    static func isDeviceGone(statusCode: Int, removed: Bool, code: String?) -> Bool {
        removed || (statusCode == 404 && code == "not_found")
    }

    static func keyDigest(_ key: Data) -> String {
        SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined()
    }

    static func fingerprint(
        origin: String,
        token: String,
        installationId: String,
        appVersion: String,
        keyDigest: String
    ) -> String {
        let material = [origin, token, installationId, appVersion, keyDigest].joined(separator: "|")
        return SHA256.hash(data: Data(material.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    static func isCurrent(origin: String, currentOrigin: String?) -> Bool {
        origin == currentOrigin
    }

    static func isCurrentRegistration(origin: String, currentOrigin: String?, keyDigest: String, currentKeyDigest: String) -> Bool {
        origin == currentOrigin && keyDigest == currentKeyDigest
    }
}
