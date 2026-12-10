import Combine
import UIKit
import WebKit

/// Shell state the SwiftUI layer observes (the error panel and reload).
final class WebShellModel: ObservableObject {
    @Published var error: String?
    @Published var loading = false
    weak var controller: WebShellController?

    func attach(_ controller: WebShellController) {
        self.controller = controller
    }

    func retry() {
        error = nil
        controller?.reload()
    }
}

/// Nerve in a WKWebView. The web app (chat, the voice call, login) runs
/// unchanged; this controller adds what Safari would otherwise provide:
/// microphone grants for the Nerve origin only, file uploads and downloads,
/// external links, the `window.NerveAndroid` bridge (the same contract the
/// Android app uses), and CallKit audio during a call.
final class WebShellController: UIViewController {
    private let model: WebShellModel
    private var origin: String
    private var webView: WKWebView!
    private var hangupPending = false
    private var downloadDestinations: [ObjectIdentifier: URL] = [:]

    init(origin: String, model: WebShellModel) {
        self.origin = origin
        self.model = model
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func loadView() {
        view = UIView()
        view.backgroundColor = .systemBackground
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        configureWebView()
        bindNativeCallbacks()
        if let pending = CallKitManager.shared.takePendingPath() {
            open(path: pending)
        } else {
            loadRoot()
        }
    }

    func setOrigin(_ newOrigin: String) {
        guard newOrigin != origin else { return }
        origin = newOrigin
        if webView != nil { loadRoot() }
    }

    func reload() {
        model.error = nil
        if webView != nil { loadRoot() }
    }

    func open(path: String) {
        guard webView != nil, let url = NerveOrigin.resolve(origin, path: path) else { return }
        webView.load(URLRequest(url: url))
    }

    // MARK: - Configuration

    private func configureWebView() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.applicationNameForUserAgent = "NerveiOS/\(NerveSettings.shared.appVersion)"
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.bridgeScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        configuration.userContentController.add(self, name: "nerveBridge")

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.keyboardDismissMode = .interactive
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.underPageBackgroundColor = .systemBackground
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        self.webView = webView
    }

    private func bindNativeCallbacks() {
        CallKitManager.shared.onOpenPath = { [weak self] path in
            self?.open(path: path)
        }
        CallKitManager.shared.onHangup = { [weak self] in
            self?.hangUpFromCallKit()
        }
        CallKitManager.shared.onSetMuted = { [weak self] muted, completion in
            guard let self else {
                completion(false)
                return
            }
            self.setWebCallMuted(muted, completion: completion)
        }
        CallKitManager.shared.onRingingChanged = { [weak self] in
            self?.reportNativeRing()
        }
        PushRegistrar.shared.onRingingChanged = { [weak self] in
            self?.reportNativeRing()
        }
    }

    private func loadRoot() {
        guard let url = URL(string: origin + "/") else { return }
        webView.load(URLRequest(url: url))
    }

    // MARK: - Page events

    private func reportNativeRing() {
        let on = PushRegistrar.shared.ringsCalls ? "true" : "false"
        evaluate("window.dispatchEvent(new CustomEvent('nerve-android:native-ring', { detail: { on: \(on) } }))")
    }

    private func reportAudioRoute() {
        let speaker = AudioSessionManager.shared.speaker ? "true" : "false"
        evaluate("window.dispatchEvent(new CustomEvent('nerve-android:audio-route', { detail: { speaker: \(speaker) } }))")
    }

    private func hangUpFromCallKit() {
        hangupPending = true
        evaluate("window.dispatchEvent(new CustomEvent('nerve-android:hangup'))")
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self, self.hangupPending else { return }
            // The page did not end its web call (an older server), or WebRTC
            // stayed up: reloading tears it down.
            self.hangupPending = false
            self.loadRoot()
        }
    }

    /// Mute in CallKit. The page applies it to its microphone track and calls
    /// `preventDefault()` on the cancelable event, so `dispatchEvent` returns
    /// false exactly when the web call took the requested state.
    private func setWebCallMuted(_ muted: Bool, completion: @escaping (Bool) -> Void) {
        guard webView != nil else {
            completion(false)
            return
        }
        let value = muted ? "true" : "false"
        let script = """
        (function () {
          var event = new CustomEvent('nerve-android:set-muted', { detail: { muted: \(value) }, cancelable: true });
          return !window.dispatchEvent(event);
        })()
        """
        webView.evaluateJavaScript(script) { result, error in
            completion(error == nil && (result as? Bool) == true)
        }
    }

    private func evaluate(_ script: String) {
        guard webView != nil else { return }
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func handlePageMessage(_ body: String) {
        guard let data = body.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String else { return }
        switch type {
        case "call-active":
            let active = bool(object["active"])
            if active {
                // Answering in the web call sheet must stop the CallKit ring.
                CallKitManager.shared.silence(id: nil)
                AudioSessionManager.shared.beginCall()
                // A call answered in CallKit is now an established web call.
                CallKitManager.shared.webCallDidStart()
            } else {
                // Ends only an established web call; the bootstrap message of
                // the page that is answering a CallKit call leaves it up.
                hangupPending = false
                CallKitManager.shared.endFromWeb()
                if !CallKitManager.shared.hasAnsweredCall {
                    AudioSessionManager.shared.endCall()
                }
            }
        case "audio-route":
            if object["speaker"] != nil {
                AudioSessionManager.shared.setSpeaker(bool(object["speaker"]))
                reportAudioRoute()
            }
        case "audio-route-query":
            reportAudioRoute()
        case "call-muted":
            // The page's own Mute button; CallKit's screen follows. A mute from
            // CallKit reaches the page as `nerve-android:set-muted` and is
            // never posted back here.
            if object["muted"] != nil {
                CallKitManager.shared.webCallMuteChanged(bool(object["muted"]))
            }
        case "native-ring-query":
            reportNativeRing()
        case "ring-silence":
            CallKitManager.shared.silence(id: object["id"] as? String)
        default:
            break
        }
    }

    private func bool(_ value: Any?) -> Bool {
        if let value = value as? Bool { return value }
        if let value = value as? NSNumber { return value.boolValue }
        return false
    }

    // MARK: - Links and downloads

    private func isNerveFrame(_ frame: WKFrameInfo) -> Bool {
        isNerveOrigin(frame.securityOrigin)
    }

    /// WebKit reports port 0 for the default port, so `https://host` arrives
    /// as port 0; `NerveOrigin.matchesSecurityOrigin` treats 0 and 443 alike.
    private func isNerveOrigin(_ securityOrigin: WKSecurityOrigin) -> Bool {
        NerveOrigin.matchesSecurityOrigin(
            origin,
            scheme: securityOrigin.protocol,
            host: securityOrigin.host,
            port: securityOrigin.port
        )
    }

    private func openExternally(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(),
              ["http", "https", "mailto", "tel", "sms", "tailscale"].contains(scheme) else { return }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    private func filename(_ suggested: String) -> String {
        let cleaned = suggested
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? "download" : cleaned
    }

    /// WebKit needs a destination that does not exist yet, so each download
    /// gets its own directory and the share sheet still shows the file's name.
    static func downloadDestination(named name: String) throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("NerveDownloads", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory.appendingPathComponent(name)
    }

    private func presentShareSheet(_ url: URL) {
        let controller = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        if let popover = controller.popoverPresentationController {
            popover.sourceView = view
            popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.maxY, width: 1, height: 1)
        }
        present(controller, animated: true)
    }

    private static let bridgeScript = """
    (function () {
      if (!window.NerveAndroid) {
        window.NerveAndroid = {
          postMessage: function (message) {
            window.webkit.messageHandlers.nerveBridge.postMessage(String(message));
          }
        };
      }
      window.NerveIOS = window.NerveAndroid;
    })();
    """
}

// MARK: - WKNavigationDelegate

extension WebShellController: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = url.scheme?.lowercased()
        if scheme == "about" || scheme == "blob" || scheme == "data" {
            decisionHandler(.allow)
            return
        }
        if scheme == "https", NerveOrigin.isSameOrigin(origin, url) {
            decisionHandler(.allow)
            return
        }
        if navigationAction.targetFrame == nil {
            if NerveOrigin.isSameOrigin(origin, url) {
                webView.load(navigationAction.request)
            } else {
                openExternally(url)
            }
            decisionHandler(.cancel)
            return
        }
        openExternally(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if !navigationResponse.canShowMIMEType {
            decisionHandler(.download)
            return
        }
        if let response = navigationResponse.response as? HTTPURLResponse,
           let disposition = response.value(forHTTPHeaderField: "Content-Disposition"),
           disposition.lowercased().contains("attachment") {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        model.loading = true
        hangupPending = false
        // A new page tears down the old WebRTC call. A call answered in
        // CallKit is kept while this is its own answer navigation.
        CallKitManager.shared.endFromWeb()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        model.loading = false
        model.error = nil
        PushRegistrar.shared.refresh()
        reportNativeRing()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLoadError(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleLoadError(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        model.error = nil
        loadRoot()
    }

    private func handleLoadError(_ error: Error) {
        model.loading = false
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        model.error = "Can't reach Nerve (\(error.localizedDescription)). Is Tailscale on?"
    }
}

// MARK: - WKUIDelegate

extension WebShellController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        // Nerve is a voice call: microphone only, never camera.
        decisionHandler(isNerveOrigin(origin) && type == .microphone ? .grant : .deny)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if NerveOrigin.isSameOrigin(origin, url) {
                webView.load(navigationAction.request)
            } else {
                openExternally(url)
            }
        }
        return nil
    }
}

// MARK: - WKScriptMessageHandler

extension WebShellController: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "nerveBridge",
              message.frameInfo.isMainFrame,
              isNerveFrame(message.frameInfo),
              let body = message.body as? String else { return }
        handlePageMessage(body)
    }
}

// MARK: - WKDownloadDelegate

extension WebShellController: WKDownloadDelegate {
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        guard let url = try? Self.downloadDestination(named: filename(suggestedFilename)) else {
            completionHandler(nil)
            return
        }
        downloadDestinations[ObjectIdentifier(download)] = url
        completionHandler(url)
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let url = downloadDestinations.removeValue(forKey: ObjectIdentifier(download)) else { return }
        presentShareSheet(url)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadDestinations.removeValue(forKey: ObjectIdentifier(download))
        let alert = UIAlertController(title: "Couldn't download this file", message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        present(alert, animated: true)
    }
}
