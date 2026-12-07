import Foundation

/// A pushed incoming call, mirroring `CallMessage.kt` in the Android app and
/// `server/lib/native-push/payload.ts`.
struct IncomingCall: Equatable {
    let id: String
    let isTest: Bool
    let agentId: String
    let agentName: String
    let reason: String
    let isCritical: Bool
    let createdAt: Int64
    let ringUntil: Int64
    let sentAt: Int64
    let answerPath: String?
    let declinePath: String?

    /// When this phone should stop ringing. Uses the server's `ringUntil` when
    /// the clocks roughly agree, otherwise the remaining ring time from now.
    /// Never more than two minutes away.
    func localDeadline(now: Date = Date()) -> Date {
        let toleranceMs: Int64 = 2 * 60 * 1000
        let maxRingMs: Int64 = 120 * 1000
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        let deadline = abs(nowMs - sentAt) <= toleranceMs ? ringUntil : nowMs + (ringUntil - sentAt)
        let capped = min(deadline, nowMs + maxRingMs)
        return Date(timeIntervalSince1970: Double(capped) / 1000)
    }
}

/// A pushed call-ended message. Android stops its ring with it; iOS ends a
/// ringing CallKit call at `ringUntil` and treats this as a best-effort stop.
struct EndedCall: Equatable {
    let id: String
    let agentId: String
    let agentName: String
    let state: String
    let endedAt: Int64
    let sentAt: Int64

    var wasMissed: Bool {
        state == "missed" || state == "cancelled" || state == "expired"
    }
}

enum CallMessage: Equatable {
    case incoming(IncomingCall)
    case ended(EndedCall)

    private static let idRe = try! NSRegularExpression(pattern: "^(call|test|local)_[A-Za-z0-9_-]{4,64}$")
    private static let declineRe = try! NSRegularExpression(pattern: "^/api/calls/[A-Za-z0-9_%-]{4,96}/decline$")

    /// Parse a decrypted payload. Nil for anything unexpected.
    static func parse(_ json: String) -> CallMessage? {
        guard let data = json.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        guard int(object["v"]) == 1 else { return nil }
        guard let id = object["id"] as? String, matches(idRe, id) else { return nil }

        let agentId = String((object["agentId"] as? String ?? "").prefix(64))
        let agentName = String((object["agentName"] as? String ?? "").prefix(64))
        let sentAt = int(object["sentAt"]) ?? 0

        switch object["type"] as? String {
        case "call", "test":
            let isTest = (object["type"] as? String) == "test"
            let answerPath = (object["answerPath"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            let declinePath = (object["declinePath"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            // Paths stay on the configured Nerve origin; anything else is dropped.
            if let answerPath, !isSafeAppPath(answerPath) { return nil }
            if let declinePath, !matches(declineRe, declinePath) { return nil }
            return .incoming(IncomingCall(
                id: id,
                isTest: isTest,
                agentId: agentId,
                agentName: agentName.isEmpty ? (agentId.isEmpty ? "Agent" : agentId) : agentName,
                reason: String((object["reason"] as? String ?? "").prefix(500)),
                isCritical: (object["urgency"] as? String) == "critical",
                createdAt: int(object["createdAt"]) ?? 0,
                ringUntil: int(object["ringUntil"]) ?? 0,
                sentAt: sentAt,
                answerPath: answerPath,
                declinePath: declinePath
            ))
        case "call-ended":
            return .ended(EndedCall(
                id: id,
                agentId: agentId,
                agentName: agentName.isEmpty ? (agentId.isEmpty ? "Agent" : agentId) : agentName,
                state: object["state"] as? String ?? "",
                endedAt: int(object["endedAt"]) ?? 0,
                sentAt: sentAt
            ))
        default:
            return nil
        }
    }

    /// Open the APNs payload `{nerve, d, n, c}` with this installation's key.
    /// `deviceId` is the id Nerve gave this phone; a payload for another id is
    /// ignored (left over from a reinstall or a second registration).
    static func open(data: [String: String], deviceId: String?, key: Data) -> CallMessage? {
        guard data["nerve"] == "1" else { return nil }
        guard let sealedFor = data["d"] else { return nil }
        if let deviceId, sealedFor != deviceId { return nil }
        guard let nonce = data["n"], let ciphertext = data["c"] else { return nil }
        guard let json = try? PayloadCrypto.open(key: key, deviceId: sealedFor, nonce: nonce, ciphertext: ciphertext) else {
            return nil
        }
        return parse(json)
    }

    private static func int(_ value: Any?) -> Int64? {
        if let number = value as? NSNumber { return number.int64Value }
        if let value = value as? Int64 { return value }
        if let value = value as? Int { return Int64(value) }
        if let value = value as? Double { return Int64(value) }
        if let value = value as? String { return Int64(value) }
        return nil
    }

    private static func matches(_ regex: NSRegularExpression, _ value: String) -> Bool {
        regex.firstMatch(in: value, range: NSRange(value.startIndex..<value.endIndex, in: value)) != nil
    }

    private static func isSafeAppPath(_ path: String) -> Bool {
        guard path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\") else { return false }
        return !path.unicodeScalars.contains { scalar in
            CharacterSet.whitespacesAndNewlines.contains(scalar) || CharacterSet.controlCharacters.contains(scalar)
        }
    }
}
