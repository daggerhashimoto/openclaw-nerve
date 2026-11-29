package io.github.daggerhashimoto.nerve.push

/**
 * Registers after a login. Logging in to Nerve doesn't load a page (the web
 * app swaps views), so when registration reports "not signed in", the app
 * watches its cookie jar and registers once the cookie changes.
 *
 * The baseline is the cookie the request went out with, read before the
 * request starts. A login that finishes while that request is in flight then
 * shows as a change as soon as the 401 comes back. Pure Kotlin: MainActivity
 * reads cookies and runs the timer.
 */
class SignInWatch(private val readCookie: () -> String?) {
    companion object {
        const val POLL_MS = 2_000L
        const val WATCH_MS = 10 * 60 * 1000L
    }

    enum class Tick {
        /** The cookie changed: register now. The watch has stopped. */
        SIGNED_IN,

        /** Nothing yet: check again in [POLL_MS]. */
        WAIT,

        /** Not watching (stopped, or [WATCH_MS] passed). */
        IDLE,
    }

    private var baseline: String? = null
    private var until = 0L

    fun isWatching(now: Long): Boolean = now < until

    /** Call right before a registration request; pass the result to [notSignedIn]. */
    fun beforeRequest(): String? = readCookie()

    /**
     * The request sent with [sentCookie] came back "not signed in". True when
     * the cookie has changed since (register again now); otherwise the watch
     * starts and [tick] reports the change.
     */
    fun notSignedIn(sentCookie: String?, now: Long): Boolean {
        if (changed(sentCookie, readCookie())) {
            stop()
            return true
        }
        baseline = sentCookie
        until = now + WATCH_MS
        return false
    }

    fun tick(now: Long): Tick {
        if (!isWatching(now)) {
            stop()
            return Tick.IDLE
        }
        if (changed(baseline, readCookie())) {
            stop()
            return Tick.SIGNED_IN
        }
        return Tick.WAIT
    }

    fun stop() {
        until = 0
        baseline = null
    }

    /** A cookie appeared or was replaced. Losing every cookie is not a login. */
    private fun changed(baseline: String?, current: String?): Boolean = current != null && current != baseline
}
