package io.github.daggerhashimoto.nerve.push

/**
 * The decisions [PushRegistrar] makes, free of Android types so the JVM unit
 * tests cover them.
 */
object RegistrationRules {
    /** Automatic attempts (page loads) at most this often, once Nerve accepted the session. */
    const val MIN_ATTEMPT_GAP_MS = 5 * 60 * 1000L

    /** An unchanged registration is re-sent this often. */
    const val REREGISTER_AFTER_MS = 24 * 60 * 60 * 1000L

    enum class Start {
        /** Go ahead. */
        RUN,

        /** The operator tapped Unregister; only an explicit Register undoes that. */
        OPTED_OUT,

        /** An automatic attempt ran a moment ago. */
        THROTTLED,
    }

    /**
     * Whether a registration may start.
     *
     * - [explicit]: the setup screen's Register. Overrides the opt-out and the throttle.
     * - [force]: token rotation. Skips the throttle, but respects the opt-out.
     * - otherwise an automatic refresh (page load), throttled to [MIN_ATTEMPT_GAP_MS].
     *
     * A [lastAttempt] in the future (the clock moved back) doesn't throttle.
     */
    fun start(optedOut: Boolean, explicit: Boolean, force: Boolean, lastAttempt: Long, now: Long): Start = when {
        optedOut && !explicit -> Start.OPTED_OUT
        explicit || force -> Start.RUN
        now - lastAttempt in 0 until MIN_ATTEMPT_GAP_MS -> Start.THROTTLED
        else -> Start.RUN
    }

    /**
     * A response from [captured] applies only while it is still the configured
     * origin. The operator can switch servers while a request is in flight; the
     * old server's answer must not land on the new registration.
     */
    fun isCurrent(captured: String, configured: String?): Boolean = captured == configured

    /**
     * Nerve wants a session it didn't get (NERVE_AUTH on; no cookie, or an
     * expired one). With NERVE_AUTH off Nerve needs no cookie and never says this.
     */
    fun needsSignIn(code: Int): Boolean = code == 401

    /** Skip re-sending a registration Nerve already has, unless asked or it's a day old. */
    fun isFresh(
        force: Boolean,
        deviceId: String?,
        fingerprint: String,
        registeredFingerprint: String?,
        registeredAt: Long,
        now: Long,
    ): Boolean = !force && deviceId != null && fingerprint == registeredFingerprint &&
        now - registeredAt in 0 until REREGISTER_AFTER_MS
}
