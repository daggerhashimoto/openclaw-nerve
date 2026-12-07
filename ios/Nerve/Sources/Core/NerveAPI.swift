import Foundation
import WebKit

struct NerveResponse {
    let code: Int
    let body: [String: Any]?

    var ok: Bool { (200..<300).contains(code) }

    var error: String {
        if let message = body?["error"] as? String, !message.isEmpty {
            return message
        }
        return "HTTP \(code)"
    }
}

enum NerveAPIError: Error, LocalizedError {
    case badPath
    case badResponse

    var errorDescription: String? {
        switch self {
        case .badPath: return "Bad API path"
        case .badResponse: return "Nerve sent an unexpected response"
        }
    }
}

/// Small JSON client for Nerve's API, authenticated with the WebView's
/// session cookie, so the app has a single login. The cookie jar belongs to
/// `WKWebsiteDataStore`, so it is read from there and attached manually.
@MainActor
enum NerveAPI {
    static func sessionCookie(for origin: String) async -> String? {
        guard let url = URL(string: origin), let host = url.host?.lowercased() else { return nil }
        let cookies: [HTTPCookie] = await withCheckedContinuation { continuation in
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cookies in
                continuation.resume(returning: cookies)
            }
        }
        let now = Date()
        let matching = cookies.filter { cookie in
            if let expires = cookie.expiresDate, expires < now { return false }
            if cookie.isSecure && url.scheme != "https" { return false }
            var domain = cookie.domain.lowercased()
            if domain.hasPrefix(".") { domain.removeFirst() }
            guard host == domain || host.hasSuffix("." + domain) else { return false }
            let path = cookie.path.isEmpty ? "/" : cookie.path
            return path == "/" || url.path.hasPrefix(path)
        }.sorted { $0.path.count > $1.path.count }
        guard !matching.isEmpty else { return nil }
        return matching.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    static func request(
        origin: String,
        method: String,
        path: String,
        body: [String: Any]? = nil,
        timeout: TimeInterval = 12
    ) async throws -> NerveResponse {
        guard let url = NerveOrigin.resolve(origin, path: path) else {
            throw NerveAPIError.badPath
        }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("NerveiOS/\(NerveSettings.shared.appVersion)", forHTTPHeaderField: "User-Agent")
        if let cookie = await sessionCookie(for: origin) {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }

        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw NerveAPIError.badResponse
        }
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return NerveResponse(code: http.statusCode, body: json)
    }
}
