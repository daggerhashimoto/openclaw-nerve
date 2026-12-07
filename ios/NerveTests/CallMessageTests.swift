import XCTest
@testable import Nerve

final class CallMessageTests: XCTestCase {
    private let now: Int64 = 1_795_900_000_000

    private func callJSON(
        type: String = "call",
        id: String = "call_abcdefgh1234",
        answerPath: String? = "/?call=call_abcdefgh1234&action=answer",
        declinePath: String? = "/api/calls/call_abcdefgh1234/decline",
        sentAt: Int64? = nil,
        ringUntil: Int64? = nil
    ) -> String {
        var object: [String: Any] = [
            "v": 1,
            "type": type,
            "id": id,
            "agentId": "linus",
            "agentName": "Linus",
            "reason": "The deploy failed and I need a decision",
            "urgency": "critical",
            "createdAt": now,
            "ringUntil": ringUntil ?? (now + 45_000),
            "sentAt": sentAt ?? now,
        ]
        if let answerPath { object["answerPath"] = answerPath }
        if let declinePath { object["declinePath"] = declinePath }
        let data = try! JSONSerialization.data(withJSONObject: object)
        return String(data: data, encoding: .utf8)!
    }

    func testParsesAnIncomingCall() throws {
        let message = try XCTUnwrap(CallMessage.parse(callJSON()))
        guard case .incoming(let call) = message else {
            return XCTFail("Expected an incoming call")
        }
        XCTAssertEqual(call.id, "call_abcdefgh1234")
        XCTAssertEqual(call.agentName, "Linus")
        XCTAssertEqual(call.reason, "The deploy failed and I need a decision")
        XCTAssertTrue(call.isCritical)
        XCTAssertFalse(call.isTest)
        XCTAssertEqual(call.answerPath, "/?call=call_abcdefgh1234&action=answer")
        XCTAssertEqual(call.declinePath, "/api/calls/call_abcdefgh1234/decline")
    }

    func testParsesATestWithoutActions() throws {
        let message = try XCTUnwrap(CallMessage.parse(callJSON(type: "test", id: "test_abcdefgh1234", answerPath: nil, declinePath: nil)))
        guard case .incoming(let call) = message else {
            return XCTFail("Expected a test call")
        }
        XCTAssertTrue(call.isTest)
        XCTAssertNil(call.answerPath)
        XCTAssertNil(call.declinePath)
    }

    func testParsesACallEndedMessage() throws {
        let json = """
        {"v":1,"type":"call-ended","id":"call_abcdefgh1234","agentId":"linus","agentName":"Linus","state":"missed","endedAt":1795900045000,"sentAt":1795900045010}
        """
        let message = try XCTUnwrap(CallMessage.parse(json))
        guard case .ended(let ended) = message else {
            return XCTFail("Expected call-ended")
        }
        XCTAssertEqual(ended.state, "missed")
        XCTAssertTrue(ended.wasMissed)
        XCTAssertEqual(ended.endedAt, 1_795_900_045_000)
    }

    func testRejectsUnexpectedPayloads() {
        XCTAssertNil(CallMessage.parse("not json"))
        XCTAssertNil(CallMessage.parse(callJSON(type: "unknown")))
        XCTAssertNil(CallMessage.parse(callJSON(id: "nope")))
        // An answer path must stay on the configured origin.
        XCTAssertNil(CallMessage.parse(callJSON(answerPath: "https://evil.example/")))
        XCTAssertNil(CallMessage.parse(callJSON(answerPath: "//evil.example/")))
        XCTAssertNil(CallMessage.parse(callJSON(declinePath: "https://evil.example/decline")))
        XCTAssertNil(CallMessage.parse(callJSON(declinePath: "/api/calls/../../etc/decline")))
    }

    func testDeadlineUsesTheServerClockWhenTheClocksAgree() {
        let call = IncomingCall(
            id: "call_abcdefgh1234", isTest: false, agentId: "linus", agentName: "Linus",
            reason: "", isCritical: false, createdAt: now, ringUntil: now + 45_000, sentAt: now,
            answerPath: nil, declinePath: nil
        )
        let deadline = call.localDeadline(now: Date(timeIntervalSince1970: Double(now) / 1000))
        XCTAssertEqual(Int64(deadline.timeIntervalSince1970 * 1000), now + 45_000)
    }

    func testDeadlineFallsBackToTheRemainingRingWhenTheClocksDisagree() {
        let call = IncomingCall(
            id: "call_abcdefgh1234", isTest: false, agentId: "linus", agentName: "Linus",
            reason: "", isCritical: false, createdAt: now, ringUntil: now + 45_000, sentAt: now,
            answerPath: nil, declinePath: nil
        )
        let fiveMinutesLater = now + 5 * 60 * 1000
        let deadline = call.localDeadline(now: Date(timeIntervalSince1970: Double(fiveMinutesLater) / 1000))
        XCTAssertEqual(Int64(deadline.timeIntervalSince1970 * 1000), fiveMinutesLater + 45_000)
    }

    func testDeadlineNeverExceedsTwoMinutes() {
        let call = IncomingCall(
            id: "call_abcdefgh1234", isTest: false, agentId: "linus", agentName: "Linus",
            reason: "", isCritical: false, createdAt: now, ringUntil: now + 10 * 60 * 1000, sentAt: now,
            answerPath: nil, declinePath: nil
        )
        let deadline = call.localDeadline(now: Date(timeIntervalSince1970: Double(now) / 1000))
        XCTAssertEqual(Int64(deadline.timeIntervalSince1970 * 1000), now + 120_000)
    }
}
