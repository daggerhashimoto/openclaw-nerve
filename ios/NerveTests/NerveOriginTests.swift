import XCTest
@testable import Nerve

final class NerveOriginTests: XCTestCase {
    func testNormalizesHttpsAddresses() {
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net"), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("  nerve.example.ts.net  "), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("HTTP://nerve.example.ts.net"), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net/"), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net:443"), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net:8443/chat?x=1"), "https://nerve.example.ts.net:8443")
    }

    func testRejectsNonHttpsAddresses() {
        XCTAssertNil(NerveOrigin.normalize(""))
        XCTAssertNil(NerveOrigin.normalize("http://nerve.example.ts.net"))
        XCTAssertNil(NerveOrigin.normalize("ftp://nerve.example.ts.net"))
        XCTAssertNil(NerveOrigin.normalize("https://user:pass@nerve.example.ts.net"))
        XCTAssertNil(NerveOrigin.normalize("https://"))
    }

    func testSameOriginIgnoresPathQueryAndTrailingSlash() {
        let origin = "https://nerve.example.ts.net"
        XCTAssertTrue(NerveOrigin.isSameOrigin(origin, URL(string: "https://nerve.example.ts.net/")))
        XCTAssertTrue(NerveOrigin.isSameOrigin(origin, URL(string: "https://nerve.example.ts.net/chat?x=1")))
        XCTAssertFalse(NerveOrigin.isSameOrigin(origin, URL(string: "http://nerve.example.ts.net/")))
        XCTAssertFalse(NerveOrigin.isSameOrigin(origin, URL(string: "https://evil.example/")))
        XCTAssertFalse(NerveOrigin.isSameOrigin(origin, URL(string: "https://nerve.example.ts.net:8443/")))
        XCTAssertTrue(NerveOrigin.isSameOrigin("https://nerve.example.ts.net:8443", URL(string: "https://nerve.example.ts.net:8443/chat")))
    }

    func testResolvesOnlyRelativeAppPaths() {
        let origin = "https://nerve.example.ts.net"
        XCTAssertEqual(NerveOrigin.resolve(origin, path: "/?call=call_1234&action=answer")?.absoluteString, "https://nerve.example.ts.net/?call=call_1234&action=answer")
        XCTAssertNil(NerveOrigin.resolve(origin, path: nil))
        XCTAssertNil(NerveOrigin.resolve(origin, path: "https://evil.example/"))
        XCTAssertNil(NerveOrigin.resolve(origin, path: "//evil.example/"))
        XCTAssertNil(NerveOrigin.resolve(origin, path: "/a b"))
        XCTAssertNil(NerveOrigin.resolve(origin, path: "/a\\b"))
    }

    func testReadsThePathOfANerveURL() {
        XCTAssertEqual(NerveOrigin.appPath(from: URL(string: "nerve://chat?x=1")!), "/chat?x=1")
        XCTAssertNil(NerveOrigin.appPath(from: URL(string: "https://nerve.example.ts.net")!))
    }
}
