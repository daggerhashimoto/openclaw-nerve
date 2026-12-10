import XCTest
@testable import Nerve

final class DownloadDestinationTests: XCTestCase {
    @MainActor
    func testRepeatDownloadsOfOneNameGetSeparateDestinations() throws {
        let first = try WebShellController.downloadDestination(named: "report.pdf")
        let second = try WebShellController.downloadDestination(named: "report.pdf")
        defer {
            for url in [first, second] {
                try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
            }
        }
        // The first file is still there when the same name is downloaded again.
        try Data("first".utf8).write(to: first)

        XCTAssertNotEqual(first, second)
        XCTAssertEqual(first.lastPathComponent, "report.pdf")
        XCTAssertEqual(second.lastPathComponent, "report.pdf")
        XCTAssertFalse(FileManager.default.fileExists(atPath: second.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: second.deletingLastPathComponent().path))
    }
}
