package io.github.daggerhashimoto.nerve

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.github.daggerhashimoto.nerve.call.AppRecordingWatcher
import io.github.daggerhashimoto.nerve.call.CallAudioRoute
import io.github.daggerhashimoto.nerve.call.IncomingCallService
import io.github.daggerhashimoto.nerve.call.OngoingCallService
import io.github.daggerhashimoto.nerve.call.RecordingSignal
import io.github.daggerhashimoto.nerve.push.PushRegistrar
import io.github.daggerhashimoto.nerve.push.SignInWatch
import org.json.JSONObject
import java.util.UUID

/**
 * Nerve in a WebView. The web app (chat, the PR #463 voice call, login) runs
 * unchanged; this activity adds what a browser tab would otherwise provide:
 * microphone grants for the Nerve origin only, file uploads and downloads,
 * external links, and a microphone foreground service during calls (the
 * page says when a call is up through `window.NerveAndroid`).
 */
class MainActivity : ComponentActivity() {
    companion object {
        const val ACTION_SETUP = "io.github.daggerhashimoto.nerve.SETUP"
        private const val EXTRA_PATH = "path"
        private const val EXTRA_TOKEN = "token"
        private const val TAILSCALE_PACKAGE = "com.tailscale.ipn"

        /** Only intents built in this process may open an app path (the activity is exported). */
        private val internalToken = UUID.randomUUID().toString()

        /** Open a Nerve path, e.g. the answer deep link `/?call=<id>&action=answer`. */
        fun openPathIntent(context: Context, path: String): Intent =
            Intent(context, MainActivity::class.java)
                .putExtra(EXTRA_PATH, path)
                .putExtra(EXTRA_TOKEN, internalToken)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var webView: WebView
    private lateinit var errorPanel: View
    private lateinit var errorText: TextView
    private lateinit var recording: AppRecordingWatcher
    private var origin = ""
    private var failedUrl: String? = null
    private var webViewGone = false
    /** The page `load()` started replaces the back list: see `load` and `onPageFinished`. */
    private var clearHistoryOnFinish = false

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    /** Earpiece by default, loudspeaker on request; the call screen's Speaker button drives it. */
    private val callAudio by lazy { CallAudioRoute(this, ::reportAudioRoute) }
    private var pendingAudioRequest: PermissionRequest? = null

    // ── Call lifecycle (microphone foreground service) ───────────────
    // A current page says when its call is up with `call-active` (see
    // onPageMessage); an older page never does, so for it the microphone grant
    // starts the call. Ends on `call-active` false, with this app's own
    // recording (AppRecordingWatcher, Android 11+) once that signal has shown
    // the app recording, and on every Android version when the page navigates,
    // on Hang up, or when the activity closes: the WebView's own state. Without
    // a usable signal (Android 10, or a phone that never reports it during the
    // grace window) and with an older page, only the WebView's state ends it.
    private var inCall = false
    /** This page load posts `call-active` itself; a mic grant alone (dictation) is then no call. */
    private var pageReportsCalls = false
    private val signal = RecordingSignal()
    private val recordingPoll = object : Runnable {
        override fun run() {
            if (!inCall || !signal.watching) return
            signal.observe(recording.isRecording(), System.currentTimeMillis())
            checkRecording()
            if (inCall && signal.watching) handler.postDelayed(this, RecordingSignal.POLL_MS)
        }
    }
    private val forceHangUp = Runnable {
        if (inCall) {
            // The page didn't end the call: leaving the page tears down WebRTC,
            // and the web call closes its server session on pagehide.
            load("$origin/")
            endCall()
        }
    }
    private fun onRecordingChanged(active: Boolean) {
        if (!inCall) return
        signal.observe(active, System.currentTimeMillis())
        checkRecording()
    }

    private fun checkRecording() {
        when (signal.decide(System.currentTimeMillis())) {
            RecordingSignal.Decision.END_CALL -> endCall()
            // No usable signal on this phone for this call: stop watching and
            // leave the end to the WebView's own state.
            RecordingSignal.Decision.STOP_WATCHING -> {
                handler.removeCallbacks(recordingPoll)
                recording.stop()
            }
            RecordingSignal.Decision.KEEP -> Unit
        }
    }

    // ── Registration after login ─────────────────────────────────────
    // Logging in doesn't load a page (the web app swaps views), so after "not
    // signed in" the app watches the cookie jar and registers once it changes.
    private val signIn = SignInWatch { NerveApi.sessionCookie(origin) }
    private val signInPoll = object : Runnable {
        override fun run() {
            when (signIn.tick(System.currentTimeMillis())) {
                SignInWatch.Tick.SIGNED_IN -> refreshRegistration()
                SignInWatch.Tick.WAIT -> handler.postDelayed(this, SignInWatch.POLL_MS)
                SignInWatch.Tick.IDLE -> Unit
            }
        }
    }
    private val hangUpListener: () -> Unit = { handler.post { hangUp() } }

    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data))
        fileCallback = null
    }

    private val micPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val request = pendingAudioRequest
        pendingAudioRequest = null
        if (request != null) {
            if (granted) grantAudio(request) else request.deny()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val prefs = Prefs(this)
        val configured = prefs.origin
        if (configured == null || !prefs.setupSeen) {
            startActivity(Intent(this, SetupActivity::class.java))
            if (configured == null) {
                finish()
                return
            }
        }
        origin = configured
        recording = AppRecordingWatcher(this, ::onRecordingChanged)

        setContentView(R.layout.activity_main)
        val root = findViewById<View>(R.id.main_root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            // Edge-to-edge is enforced from Android 15: pad for the system bars,
            // the cutout, and the keyboard (adjustResize no longer applies).
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        webView = findViewById(R.id.web_view)
        errorPanel = findViewById(R.id.error_panel)
        errorText = findViewById(R.id.error_text)
        findViewById<View>(R.id.error_retry).setOnClickListener { load(failedUrl ?: "$origin/") }
        findViewById<View>(R.id.error_tailscale).setOnClickListener { openTailscale() }
        findViewById<View>(R.id.error_settings).setOnClickListener {
            startActivity(Intent(this, SetupActivity::class.java))
        }

        configureWebView()
        onBackPressedDispatcher.addCallback(this) {
            if (webView.canGoBack()) {
                webView.goBack()
            } else {
                isEnabled = false
                onBackPressedDispatcher.onBackPressed()
                isEnabled = true
            }
        }
        OngoingCallService.addHangUpListener(hangUpListener)

        if (savedInstanceState != null) webView.restoreState(savedInstanceState)
        if (webView.url == null) load(pathFrom(intent) ?: "$origin/", startOver = false)
        if (intent.action == ACTION_SETUP) startActivity(Intent(this, SetupActivity::class.java))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == ACTION_SETUP) {
            startActivity(Intent(this, SetupActivity::class.java))
            return
        }
        // A new origin from the setup screen, or a deep link (answering a call).
        val prefs = Prefs(this)
        val configured = prefs.origin
        if (configured != null && configured != origin) {
            origin = configured
            bindPageBridge()
            load("$origin/")
            return
        }
        pathFrom(intent)?.let { url ->
            intent.removeExtra(EXTRA_PATH)
            openInCurrentPage(url)
        }
    }

    private fun openInCurrentPage(url: String) {
        val target = origin
        val id = NerveOrigin.answerId(target, url)
        if (id == null || failedUrl != null || !NerveOrigin.isSameOrigin(target, webView.url)) {
            load(url)
            return
        }
        // Check again in the document: a navigation could land while the callback
        // is queued. A mounted calls handler cancels the event to acknowledge it.
        val script = """
            location.origin === ${JSONObject.quote(target)} &&
              !window.dispatchEvent(new CustomEvent('nerve-android:answer', {
                detail: ${JSONObject.quote(id)}, cancelable: true
              }))
        """.trimIndent()
        webView.evaluateJavascript(script) { accepted ->
            if (accepted == "false" && !isDestroyed && !isFinishing && !webViewGone &&
                origin == target && NerveOrigin.isSameOrigin(target, webView.url)) {
                // The app is still starting up, signed out or on an older build.
                load(url)
            }
        }
    }

    private fun pathFrom(intent: Intent): String? {
        val path = intent.getStringExtra(EXTRA_PATH) ?: return null
        if (intent.getStringExtra(EXTRA_TOKEN) != internalToken) return null
        return NerveOrigin.resolve(origin, path)
    }

    /**
     * Open a page. A page the app starts over with (answer deep link, hang-up
     * reload, Retry, new origin) is not a step forward in browsing: the page
     * before it would stay a back entry, and Back at Chat would reload Nerve
     * instead of leaving the app, once for every call answered. `clearHistory()`
     * only works on the committed page, so `onPageFinished` does it for this
     * load. The first load of the activity has no page before it and is left alone.
     */
    private fun load(url: String, startOver: Boolean = true) {
        failedUrl = null
        errorPanel.visibility = View.GONE
        webView.visibility = View.VISIBLE
        clearHistoryOnFinish = startOver
        webView.loadUrl(url)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, false)
        }
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // The operator tapped Answer on a native screen, not in the page:
            // let the agent's audio start without a second tap.
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            userAgentString = "$userAgentString NerveAndroid/${BuildConfig.VERSION_NAME}"
        }
        webView.webViewClient = ShellClient()
        webView.webChromeClient = ShellChrome()
        bindPageBridge()
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            download(url, userAgent, contentDisposition, mimeType)
        }
    }

    private inner class ShellClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (NerveOrigin.isSameOrigin(origin, request.url.toString())) return false
            openExternally(request.url)
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            // A new page tears down the old one's WebRTC call and microphone,
            // and says again whether it reports its calls.
            pageReportsCalls = false
            endCall()
        }

        override fun onPageFinished(view: WebView, url: String?) {
            if (clearHistoryOnFinish) {
                clearHistoryOnFinish = false
                view.clearHistory()
                // A back guard the page pushed before this point (the call screen opened
                // by an answer link) went with the list: the page pushes it again.
                if (NerveOrigin.isSameOrigin(origin, url)) {
                    view.evaluateJavascript("window.dispatchEvent(new CustomEvent('nerve-android:history-cleared'))", null)
                }
            }
            if (!NerveOrigin.isSameOrigin(origin, url)) return
            CookieManager.getInstance().flush()
            // Registers this phone after login, and refreshes it now and then.
            refreshRegistration()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            failedUrl = request.url.toString()
            errorText.text = getString(R.string.error_unreachable, error.description ?: "")
            errorPanel.visibility = View.VISIBLE
            webView.visibility = View.INVISIBLE
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            // Start over with a fresh WebView instead of crashing the app.
            webViewGone = true
            endCall()
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            recreate()
            return true
        }
    }

    private inner class ShellChrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            val fromNerve = NerveOrigin.isSameOrigin(origin, request.origin?.toString())
            val wantsAudio = PermissionRequest.RESOURCE_AUDIO_CAPTURE in request.resources
            if (!fromNerve || !wantsAudio) {
                request.deny()
                return
            }
            if (hasMicPermission()) {
                grantAudio(request)
            } else {
                pendingAudioRequest?.deny()
                pendingAudioRequest = request
                micPermission.launch(Manifest.permission.RECORD_AUDIO)
            }
        }

        override fun onPermissionRequestCanceled(request: PermissionRequest) {
            if (pendingAudioRequest == request) pendingAudioRequest = null
        }

        override fun onShowFileChooser(
            webView: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            return try {
                fileChooser.launch(params.createIntent())
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback) {
            callback.invoke(origin, false, false)
        }
    }

    private fun hasMicPermission() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    /**
     * Grant the microphone (only). A page that reports its calls starts the call
     * with `call-active`, so dictating a message starts nothing; for an older
     * page the grant is the call, as before.
     */
    private fun grantAudio(request: PermissionRequest) {
        request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        if (!pageReportsCalls) startCall()
    }

    private fun startCall() {
        if (inCall) return
        inCall = true
        signal.start(System.currentTimeMillis(), recording.supported, pageManaged = pageReportsCalls)
        OngoingCallService.start(this)
        callAudio.start()
        // When the page does not report its own calls, the signal ends the call
        // only after it has shown the app recording; a phone that never reports
        // it within the grace window falls back to the WebView's own state.
        if (signal.watching) {
            recording.start()
            handler.removeCallbacks(recordingPoll)
            handler.postDelayed(recordingPoll, RecordingSignal.POLL_MS)
        }
    }

    private fun endCall() {
        if (!inCall) return
        inCall = false
        handler.removeCallbacks(recordingPoll)
        handler.removeCallbacks(forceHangUp)
        recording.stop()
        callAudio.stop()
        OngoingCallService.stop(this)
    }

    private fun refreshRegistration() {
        handler.removeCallbacks(signInPoll)
        // The cookie this request goes out with: a login that completes while it
        // is in flight then shows as a change as soon as the 401 comes back.
        val sentCookie = signIn.beforeRequest()
        PushRegistrar.refresh(this) { status ->
            // The outcome may have turned this phone's own ringing on or off.
            reportNativeRing()
            if (status == PushRegistrar.STATUS_NOT_SIGNED_IN) awaitSignIn(sentCookie)
        }
    }

    /** Not signed in with [sentCookie]: register again once the cookie changes. */
    private fun awaitSignIn(sentCookie: String?) {
        if (signIn.notSignedIn(sentCookie, System.currentTimeMillis())) {
            refreshRegistration()
        } else {
            handler.removeCallbacks(signInPoll)
            handler.postDelayed(signInPoll, SignInWatch.POLL_MS)
        }
    }

    /**
     * `window.NerveAndroid` for the current Nerve origin only: when the call
     * screen's call is up, its Speaker button and its state. Rebound before a
     * new origin loads.
     */
    private fun bindPageBridge() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.removeWebMessageListener(webView, "NerveAndroid")
        if (origin.isEmpty()) return
        WebViewCompat.addWebMessageListener(webView, "NerveAndroid", setOf(origin)) { _, message, _, isMainFrame, _ ->
            if (isMainFrame) onPageMessage(message.data)
        }
    }

    /** A message from the page through `window.NerveAndroid` (Nerve origin, main frame). */
    private fun onPageMessage(data: String?) {
        val message = data?.let { runCatching { JSONObject(it) }.getOrNull() } ?: return
        when (message.optString("type")) {
            // The page posts `false` once at boot to say it reports its calls,
            // then `true` while a call holds the microphone and `false` when it ends.
            "call-active" -> {
                pageReportsCalls = true
                if (signal.watching) {
                    signal.disable()
                    handler.removeCallbacks(recordingPoll)
                    recording.stop()
                }
                if (message.optBoolean("active")) startCall() else endCall()
            }
            "audio-route" -> if (inCall && message.has("speaker")) callAudio.setSpeaker(message.optBoolean("speaker"))
            "audio-route-query" -> reportAudioRoute(inCall && callAudio.isSpeaker)
            // The page's call sheet rings only when this phone doesn't ring itself.
            "native-ring-query" -> reportNativeRing()
            "ring-silence" -> IncomingCallService.silence(this, message.optString("id").ifEmpty { null })
            "sign-out" -> {
                handler.removeCallbacks(signInPoll)
                val signedOutCookie = signIn.beforeRequest()
                PushRegistrar.signOut(this) {
                    reportNativeRing()
                    // Signing back in loads no page, so nothing else would register this phone again.
                    awaitSignIn(signedOutCookie)
                    if (::webView.isInitialized && !webViewGone && !isDestroyed && !isFinishing) {
                        webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('nerve-android:sign-out-done'))",
                            null,
                        )
                    }
                }
            }
        }
    }

    /**
     * Tell the page whether this phone rings for calls itself (registered for
     * call pushes), so its call sheet doesn't play a second ringtone. Sent on
     * the page's query, after each registration attempt, and when the app comes
     * back to the front (the setup screen may have changed it).
     */
    private fun reportNativeRing() {
        if (!::webView.isInitialized || webViewGone) return
        val on = PushRegistrar.ringsCalls(this)
        webView.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('nerve-android:native-ring', { detail: { on: $on } }))",
            null,
        )
    }

    /** Tell the page where the call plays, for the Speaker button. */
    private fun reportAudioRoute(speaker: Boolean) {
        if (!::webView.isInitialized || webViewGone) return
        webView.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('nerve-android:audio-route', { detail: { speaker: $speaker } }))",
            null,
        )
    }

    /** Hang up from the ongoing-call notification. */
    private fun hangUp() {
        if (!inCall) {
            OngoingCallService.stop(this)
            return
        }
        // The web call ends itself and posts `call-active` false, which ends the
        // call here and cancels the reload; an older page doesn't listen.
        webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('nerve-android:hangup'))", null)
        handler.removeCallbacks(forceHangUp)
        handler.postDelayed(forceHangUp, 3_000)
    }

    private fun openExternally(uri: Uri) {
        if (uri.scheme !in setOf("http", "https", "mailto", "tel")) return
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
        }
    }

    private fun openTailscale() {
        val launch = packageManager.getLaunchIntentForPackage(TAILSCALE_PACKAGE)
        if (launch != null) {
            startActivity(launch)
        } else {
            openExternally(Uri.parse("https://play.google.com/store/apps/details?id=$TAILSCALE_PACKAGE"))
        }
    }

    private fun download(url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
        val uri = Uri.parse(url)
        if (!NerveOrigin.isSameOrigin(origin, url)) {
            openExternally(uri)
            return
        }
        try {
            val request = DownloadManager.Request(uri)
                .setMimeType(mimeType)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(
                    Environment.DIRECTORY_DOWNLOADS,
                    URLUtil.guessFileName(url, contentDisposition, mimeType),
                )
            userAgent?.let { request.addRequestHeader("User-Agent", it) }
            CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("Cookie", it) }
            getSystemService(DownloadManager::class.java).enqueue(request)
            Toast.makeText(this, R.string.download_started, Toast.LENGTH_SHORT).show()
        } catch (_: Exception) {
            Toast.makeText(this, R.string.download_failed, Toast.LENGTH_SHORT).show()
        }
    }

    override fun onStart() {
        super.onStart()
        if (::webView.isInitialized && !webViewGone) {
            webView.resumeTimers()
            webView.onResume()
            reportNativeRing()
        }
        if (signIn.isWatching(System.currentTimeMillis())) {
            handler.removeCallbacks(signInPoll)
            handler.post(signInPoll)
        } else if (Prefs(this).pushStatus == PushRegistrar.STATUS_NOT_SIGNED_IN) {
            // The watch ran out before the login did: register now, or watch for it again.
            refreshRegistration()
        }
    }

    override fun onStop() {
        handler.removeCallbacks(signInPoll)
        // Save battery in the background, except during a call.
        if (::webView.isInitialized && !webViewGone && !inCall) {
            webView.onPause()
            webView.pauseTimers()
        }
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::webView.isInitialized && !webViewGone) webView.saveState(outState)
    }

    override fun onDestroy() {
        handler.removeCallbacks(signInPoll)
        OngoingCallService.removeHangUpListener(hangUpListener)
        if (::webView.isInitialized) {
            endCall()
            if (!webViewGone) webView.destroy()
        }
        super.onDestroy()
    }
}
