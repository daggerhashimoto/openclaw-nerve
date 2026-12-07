import XCTest
@testable import Nerve

final class PayloadCryptoTests: XCTestCase {
    private func vector() throws -> [String: Any] {
        let bundle = Bundle(for: type(of: self))
        guard let url = bundle.url(forResource: "sealed-call-vector", withExtension: "json") else {
            throw XCTSkip("sealed-call-vector.json is missing from the test bundle")
        }
        let data = try Data(contentsOf: url)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testOpensTheServerVector() throws {
        let vector = try vector()
        let key = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(vector["key"] as? String)))
        let sealed = try XCTUnwrap(vector["data"] as? [String: String])
        let plaintext = try PayloadCrypto.open(
            key: key,
            deviceId: try XCTUnwrap(sealed["d"]),
            nonce: try XCTUnwrap(sealed["n"]),
            ciphertext: try XCTUnwrap(sealed["c"])
        )
        XCTAssertEqual(plaintext, try XCTUnwrap(vector["plaintext"] as? String))
    }

    func testParsesTheServerVectorIntoACall() throws {
        let vector = try vector()
        let key = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(vector["key"] as? String)))
        let sealed = try XCTUnwrap(vector["data"] as? [String: String])
        let message = CallMessage.open(data: sealed, deviceId: "dev_TESTDEVICE01", key: key)
        guard case .incoming(let call)? = message else {
            return XCTFail("Expected an incoming call")
        }
        XCTAssertEqual(call.id, "call_TESTVECTOR01")
        XCTAssertEqual(call.agentName, "Linus")
        XCTAssertEqual(call.reason, "Déploiement bloqué — need you ☎")
        XCTAssertTrue(call.isCritical)
        XCTAssertEqual(call.answerPath, "/?call=call_TESTVECTOR01&action=answer")
        XCTAssertEqual(call.declinePath, "/api/calls/call_TESTVECTOR01/decline")
    }

    func testIgnoresPayloadsForAnotherDeviceOrKey() throws {
        let vector = try vector()
        let key = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(vector["key"] as? String)))
        let sealed = try XCTUnwrap(vector["data"] as? [String: String])
        XCTAssertNil(CallMessage.open(data: sealed, deviceId: "dev_SOMEONEELSE", key: key))
        XCTAssertNil(CallMessage.open(data: sealed, deviceId: nil, key: PayloadCrypto.newKey()))
        var tampered = sealed
        tampered["d"] = "dev_TAMPERED001"
        XCTAssertNil(CallMessage.open(data: tampered, deviceId: nil, key: key))
        tampered = sealed
        tampered["nerve"] = "2"
        XCTAssertNil(CallMessage.open(data: tampered, deviceId: nil, key: key))
    }

    func testRejectsATamperedCiphertext() throws {
        let vector = try vector()
        let key = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(vector["key"] as? String)))
        let sealed = try XCTUnwrap(vector["data"] as? [String: String])
        var ciphertext = try XCTUnwrap(sealed["c"])
        let index = ciphertext.index(ciphertext.startIndex, offsetBy: 10)
        let replacement: Character = ciphertext[index] == "A" ? "B" : "A"
        ciphertext.replaceSubrange(index...index, with: String(replacement))
        XCTAssertThrowsError(try PayloadCrypto.open(
            key: key,
            deviceId: try XCTUnwrap(sealed["d"]),
            nonce: try XCTUnwrap(sealed["n"]),
            ciphertext: ciphertext
        ))
    }
}
