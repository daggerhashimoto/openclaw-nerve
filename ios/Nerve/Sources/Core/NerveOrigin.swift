import Foundation

/// The Nerve server origin (`https://host[:port]`) and the only place paths
/// become URLs. Mirrors `NerveOrigin.kt` in the Android app.
enum NerveOrigin {
    /// Normalise user input to an https origin, or nil when it is not one.
    static func normalize(_ input: String) -> String? {
        var text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if !text.contains("://") {
            text = "https://\(text)"
        }
        guard var components = URLComponents(string: text) else { return nil }
        guard components.scheme?.lowercased() == "https" else { return nil }
        guard let host = components.host?.lowercased(), !host.isEmpty else { return nil }
        guard components.user == nil, components.password == nil else { return nil }

        components.scheme = "https"
        components.host = host
        components.path = ""
        components.query = nil
        components.fragment = nil
        if components.port == 443 {
            components.port = nil
        }
        var origin = components.string ?? ""
        while origin.hasSuffix("/") {
            origin.removeLast()
        }
        return origin.isEmpty ? nil : origin
    }

    /// True when `url` is on `origin` (scheme, host and port).
    static func isSameOrigin(_ origin: String, _ url: URL?) -> Bool {
        guard let url,
              url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased() else { return false }
        let port = url.port == nil || url.port == 443 ? "" : ":\(url.port!)"
        return "https://\(host)\(port)" == origin
    }

    /// A relative app path (`/…`, not `//…`) resolved on `origin`. Absolute
    /// URLs from a push or an intent are refused.
    static func resolve(_ origin: String, path: String?) -> URL? {
        guard let path, path.hasPrefix("/"), !path.hasPrefix("//"), !path.contains("\\") else { return nil }
        let bad = path.unicodeScalars.contains { scalar in
            CharacterSet.whitespacesAndNewlines.contains(scalar) || CharacterSet.controlCharacters.contains(scalar)
        }
        guard !bad else { return nil }
        return URL(string: origin + path)
    }

    /// The path of a `nerve://` URL, for debugging and future deep links.
    static func appPath(from url: URL) -> String? {
        guard url.scheme?.lowercased() == "nerve" else { return nil }
        var path = url.path
        if let host = url.host, !host.isEmpty {
            path = "/\(host)\(path)"
        }
        if path.isEmpty { path = "/" }
        if let query = url.query {
            path += "?\(query)"
        }
        return path.hasPrefix("/") ? path : "/\(path)"
    }
}
