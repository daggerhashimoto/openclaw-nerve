import XCTest
@testable import Nerve

final class RegistrationRulesTests: XCTestCase {
    private let now: TimeInterval = 1_795_900_000

    func testOptedOutStopsAutomaticRegistrationButNotAnExplicitRegister() {
        XCTAssertEqual(
            RegistrationRules.start(optedOut: true, explicit: false, force: true, lastAttempt: 0, now: now),
            .optedOut
        )
        XCTAssertEqual(
            RegistrationRules.start(optedOut: true, explicit: true, force: true, lastAttempt: 0, now: now),
            .run
        )
    }

    func testThrottlesAutomaticAttempts() {
        XCTAssertEqual(
            RegistrationRules.start(optedOut: false, explicit: false, force: false, lastAttempt: now - 30, now: now),
            .throttled
        )
        XCTAssertEqual(
            RegistrationRules.start(optedOut: false, explicit: false, force: false, lastAttempt: now - 301, now: now),
            .run
        )
        XCTAssertEqual(
            RegistrationRules.start(optedOut: false, explicit: false, force: true, lastAttempt: now - 30, now: now),
            .run
        )
    }

    func testFreshRegistrationIsSkippedForADay() {
        let fingerprint = "abc"
        XCTAssertTrue(RegistrationRules.isFresh(
            force: false,
            deviceId: "dev_12345678",
            fingerprint: fingerprint,
            registeredFingerprint: fingerprint,
            registeredAt: now - 60,
            now: now
        ))
        XCTAssertFalse(RegistrationRules.isFresh(
            force: false,
            deviceId: "dev_12345678",
            fingerprint: fingerprint,
            registeredFingerprint: fingerprint,
            registeredAt: now - 24 * 60 * 60 - 1,
            now: now
        ))
        XCTAssertFalse(RegistrationRules.isFresh(
            force: false,
            deviceId: nil,
            fingerprint: fingerprint,
            registeredFingerprint: fingerprint,
            registeredAt: now - 60,
            now: now
        ))
        XCTAssertFalse(RegistrationRules.isFresh(
            force: true,
            deviceId: "dev_12345678",
            fingerprint: fingerprint,
            registeredFingerprint: fingerprint,
            registeredAt: now - 60,
            now: now
        ))
    }

    func testOnlyA401ClearsTheAttemptStamp() {
        XCTAssertEqual(RegistrationRules.attemptAfter(statusCode: 401, now: now), RegistrationRules.Attempt(stamp: 0, needsSignIn: true))
        XCTAssertEqual(RegistrationRules.attemptAfter(statusCode: 200, now: now), RegistrationRules.Attempt(stamp: now, needsSignIn: false))
        XCTAssertEqual(RegistrationRules.attemptAfter(statusCode: 503, now: now), RegistrationRules.Attempt(stamp: now, needsSignIn: false))
    }

    func testAnEvictedOrRemovedDeviceIsGone() {
        XCTAssertTrue(RegistrationRules.isDeviceGone(statusCode: 404, removed: false, code: "not_found"))
        XCTAssertTrue(RegistrationRules.isDeviceGone(statusCode: 502, removed: true, code: nil))
        XCTAssertFalse(RegistrationRules.isDeviceGone(statusCode: 502, removed: false, code: nil))
        XCTAssertFalse(RegistrationRules.isDeviceGone(statusCode: 503, removed: false, code: "native_push_disabled"))
        XCTAssertFalse(RegistrationRules.isDeviceGone(statusCode: 404, removed: false, code: nil))
    }

    func testFingerprintCoversTheOriginTokenKeyAndVersion() {
        let key = Data(repeating: 1, count: 32)
        let digest = RegistrationRules.keyDigest(key)
        let first = RegistrationRules.fingerprint(
            origin: "https://a.example", token: "t", installationId: "i", appVersion: "0.1.0", keyDigest: digest
        )
        XCTAssertEqual(first.count, 64)
        XCTAssertNotEqual(first, RegistrationRules.fingerprint(
            origin: "https://b.example", token: "t", installationId: "i", appVersion: "0.1.0", keyDigest: digest
        ))
        XCTAssertNotEqual(first, RegistrationRules.fingerprint(
            origin: "https://a.example", token: "t2", installationId: "i", appVersion: "0.1.0", keyDigest: digest
        ))
        XCTAssertNotEqual(first, RegistrationRules.fingerprint(
            origin: "https://a.example", token: "t", installationId: "i", appVersion: "0.2.0", keyDigest: digest
        ))
        XCTAssertNotEqual(first, RegistrationRules.fingerprint(
            origin: "https://a.example", token: "t", installationId: "i", appVersion: "0.1.0", keyDigest: "different"
        ))
    }

    func testStaleAnswersDoNotChangeTheCurrentServer() {
        XCTAssertTrue(RegistrationRules.isCurrent(origin: "https://a.example", currentOrigin: "https://a.example"))
        XCTAssertFalse(RegistrationRules.isCurrent(origin: "https://a.example", currentOrigin: "https://b.example"))
        XCTAssertFalse(RegistrationRules.isCurrent(origin: "https://a.example", currentOrigin: nil))

        XCTAssertTrue(RegistrationRules.isCurrentRegistration(
            origin: "https://a.example", currentOrigin: "https://a.example", keyDigest: "k", currentKeyDigest: "k"
        ))
        XCTAssertFalse(RegistrationRules.isCurrentRegistration(
            origin: "https://a.example", currentOrigin: "https://a.example", keyDigest: "old", currentKeyDigest: "new"
        ))
        XCTAssertFalse(RegistrationRules.isCurrentRegistration(
            origin: "https://a.example", currentOrigin: "https://b.example", keyDigest: "k", currentKeyDigest: "k"
        ))
    }
}
