import XCTest
@testable import Nerve

final class NerveOriginTests: XCTestCase {
    func testNormalizesHttpsAddresses() {
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net"), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("  nerve.example.ts.net  "), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net/"), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net:443"), "https://nerve.example.ts.net")
        XCTAssertEqual(NerveOrigin.normalize("https://nerve.example.ts.net:8443/chat?x=1"), "https://nerve.example.ts.net:8443")
    }

    func testRejectsNonHttpsAddresses() {
        XCTAssertNil(NerveOrigin.normalize(""))
        XCTAssertNil(NerveOrigin.normalize("http://nerve.example.ts.net"))
        XCTAssertNil(NerveOrigin.normalize("HTTP://nerve.example.ts.net"))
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

    func testMatchesWebKitSecurityOriginsOnTheDefaultPort() {
        let origin = "https://nerve.example.ts.net"
        // WebKit reports port 0 for https://host.
        XCTAssertTrue(NerveOrigin.matchesSecurityOrigin(origin, scheme: "https", host: "nerve.example.ts.net", port: 0))
        XCTAssertTrue(NerveOrigin.matchesSecurityOrigin(origin, scheme: "https", host: "Nerve.Example.ts.net", port: 443))
        XCTAssertTrue(NerveOrigin.matchesSecurityOrigin("https://nerve.example.ts.net:443", scheme: "https", host: "nerve.example.ts.net", port: 0))
        XCTAssertTrue(NerveOrigin.matchesSecurityOrigin("https://nerve.example.ts.net:8443", scheme: "https", host: "nerve.example.ts.net", port: 8443))
        XCTAssertFalse(NerveOrigin.matchesSecurityOrigin(origin, scheme: "https", host: "nerve.example.ts.net", port: 8443))
        XCTAssertFalse(NerveOrigin.matchesSecurityOrigin("https://nerve.example.ts.net:8443", scheme: "https", host: "nerve.example.ts.net", port: 0))
        XCTAssertFalse(NerveOrigin.matchesSecurityOrigin(origin, scheme: "http", host: "nerve.example.ts.net", port: 0))
        XCTAssertFalse(NerveOrigin.matchesSecurityOrigin(origin, scheme: "https", host: "evil.example", port: 0))
        XCTAssertFalse(NerveOrigin.matchesSecurityOrigin(origin, scheme: "https", host: "", port: 0))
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
