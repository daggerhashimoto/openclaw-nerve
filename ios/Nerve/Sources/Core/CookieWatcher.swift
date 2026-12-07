import Foundation
import WebKit

/// Watches the WebView's cookie jar. Logging in does not load a new page (the
/// web app swaps views), so after a 401 this is what triggers the registration
/// retry as soon as the session cookie appears.
final class CookieWatcher: NSObject, WKHTTPCookieStoreObserver {
    static let shared = CookieWatcher()
    private var observing = false

    func start() {
        guard !observing else { return }
        WKWebsiteDataStore.default().httpCookieStore.add(self)
        observing = true
    }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { @MainActor in
            PushRegistrar.shared.refresh()
        }
    }

    deinit {
        if observing {
            WKWebsiteDataStore.default().httpCookieStore.remove(self)
        }
    }
}
