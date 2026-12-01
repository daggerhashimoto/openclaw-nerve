package io.github.daggerhashimoto.nerve.push

import java.security.MessageDigest
import java.util.Base64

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
     * A registration response applies only while both the origin and the
     * payload key it was sent with are still the configured ones. A server
     * change rotates the key, so after A → B → A a late answer from A passes the
     * origin check but describes a key the phone no longer has.
     */
    fun isCurrentRegistration(
        sentOrigin: String,
        configuredOrigin: String?,
        sentKeyDigest: String,
        currentKeyDigest: String,
    ): Boolean = isCurrent(sentOrigin, configuredOrigin) && sentKeyDigest == currentKeyDigest

    /**
     * A short, one-way digest of the payload key, for comparisons and the
     * registration fingerprint. The key itself is never stored twice.
     */
    fun keyDigest(key: ByteArray): String {
        val hash = MessageDigest.getInstance("SHA-256").digest(key)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(hash.copyOf(16))
    }

    /**
     * What a registration sent. A change to any part (including a new payload
     * key) makes [isFresh] false, so the next refresh sends it again.
     */
    fun fingerprint(origin: String, token: String, installationId: String, appVersion: String, keyDigest: String): String =
        listOf(origin, token, installationId, appVersion, keyDigest).joinToString("|")

    /**
     * Nerve wants a session it didn't get (NERVE_AUTH on; no cookie, or an
     * expired one). With NERVE_AUTH off Nerve needs no cookie and never says this.
     */
    fun needsSignIn(code: Int): Boolean = code == 401

    /**
     * The last-attempt stamp to store after a registration request. A 401 did
     * not accept the session, so it clears the stamp: the retry after login
     * (the sign-in watch, or a page load) must not be throttled by an earlier
     * accepted attempt. Every other answer accepted the session (or auth is
     * off), and automatic attempts wait from it.
     */
    fun lastAttemptAfter(code: Int, now: Long): Long = if (needsSignIn(code)) 0 else now

    /** The attempt stamp and sign-in decision for one config response, kept together so callers store both. */
    data class Attempt(val stamp: Long, val needsSignIn: Boolean)

    fun attemptAfter(code: Int, now: Long): Attempt =
        Attempt(stamp = lastAttemptAfter(code, now), needsSignIn = needsSignIn(code))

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
