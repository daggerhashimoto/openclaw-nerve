package io.github.daggerhashimoto.nerve.call

/**
 * Decides, for one call, whether this app's recording signal
 * ([AppRecordingWatcher]) may end the in-call microphone service.
 *
 * The signal is trusted only once it has shown the app recording. If it never
 * does within [graceMs] of the microphone grant (no app-op event, and every
 * poll false or unknown), this device doesn't report it usably: the signal is
 * dropped for the call, and the call ends from the WebView's own state (a page
 * load, Hang up, the app closing), as on Android 10. A live call is never
 * stopped because a phone didn't report the app-op.
 *
 * Once seen recording, the call ends after [silenceMs] without recording.
 * Pure Kotlin: MainActivity feeds it events and polls and acts on [decide].
 */
class RecordingSignal(
    private val graceMs: Long = GRACE_MS,
    private val silenceMs: Long = SILENCE_MS,
) {
    companion object {
        const val GRACE_MS = 20_000L
        const val SILENCE_MS = 4_000L
        const val POLL_MS = 1_000L
    }

    enum class State {
        /** Waiting for the signal to show the app recording. */
        WAITING,

        /** Seen recording: the signal can end the call. */
        LIVE,

        /** No usable signal for this call: the WebView's state ends it. */
        UNAVAILABLE,
    }

    enum class Decision { KEEP, END_CALL, STOP_WATCHING }

    var state = State.UNAVAILABLE
        private set
    private var startedAt = 0L
    private var silentSince: Long? = null

    /** The watcher (and polling) is still useful. */
    val watching: Boolean get() = state != State.UNAVAILABLE

    /**
     * The page was granted the microphone. [supported]: a per-app signal exists
     * here (Android 11+); [pageManaged]: the page explicitly reports call
     * lifecycle via `call-active`, so the recording watchdog is disabled.
     */
    fun start(now: Long, supported: Boolean, pageManaged: Boolean = false) {
        state = if (supported && !pageManaged) State.WAITING else State.UNAVAILABLE
        startedAt = now
        silentSince = null
    }

    /** The page opted into explicit call lifecycle reporting: drop the watchdog. */
    fun disable() {
        state = State.UNAVAILABLE
        silentSince = null
    }

    /** An app-op event or a poll. Null: Android couldn't say, which changes nothing. */
    fun observe(recording: Boolean?, now: Long) {
        when (recording) {
            true -> if (state != State.UNAVAILABLE) {
                state = State.LIVE
                silentSince = null
            }
            false -> if (state == State.LIVE && silentSince == null) silentSince = now
            null -> Unit
        }
    }

    fun decide(now: Long): Decision {
        if (state == State.WAITING && now - startedAt >= graceMs) state = State.UNAVAILABLE
        return when (state) {
            State.UNAVAILABLE -> Decision.STOP_WATCHING
            State.WAITING -> Decision.KEEP
            State.LIVE -> {
                val since = silentSince
                if (since != null && now - since >= silenceMs) Decision.END_CALL else Decision.KEEP
            }
        }
    }
}
