package io.github.daggerhashimoto.nerve.push

import io.github.daggerhashimoto.nerve.push.RegistrationRules.Start
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RegistrationRulesTest {
    private val now = 1_795_900_000_000L
    private val gap = RegistrationRules.MIN_ATTEMPT_GAP_MS

    private fun start(optedOut: Boolean = false, explicit: Boolean = false, force: Boolean = false, lastAttempt: Long = 0) =
        RegistrationRules.start(optedOut, explicit, force, lastAttempt, now)

    @Test
    fun runsAnAutomaticRefreshWhenNothingRanRecently() {
        assertEquals(Start.RUN, start())
        assertEquals(Start.RUN, start(lastAttempt = now - gap))
    }

    @Test
    fun throttlesAutomaticRefreshesOnly() {
        assertEquals(Start.THROTTLED, start(lastAttempt = now - gap + 1))
        assertEquals(Start.RUN, start(force = true, lastAttempt = now - 1))
        assertEquals(Start.RUN, start(explicit = true, lastAttempt = now - 1))
    }

    @Test
    fun aClockThatMovedBackDoesNotThrottle() {
        assertEquals(Start.RUN, start(lastAttempt = now + 60_000))
    }

    @Test
    fun anOptOutHoldsAgainstPageLoadsAndTokenRotation() {
        assertEquals(Start.OPTED_OUT, start(optedOut = true))
        // onNewToken refreshes with force.
        assertEquals(Start.OPTED_OUT, start(optedOut = true, force = true))
        // Only the setup screen's Register clears it.
        assertEquals(Start.RUN, start(optedOut = true, explicit = true, force = true))
    }

    @Test
    fun appliesAResponseOnlyToTheOriginItCameFrom() {
        assertTrue(RegistrationRules.isCurrent("https://nerve.tail.ts.net", "https://nerve.tail.ts.net"))
        assertFalse(RegistrationRules.isCurrent("https://old.tail.ts.net", "https://new.tail.ts.net"))
        assertFalse(RegistrationRules.isCurrent("https://old.tail.ts.net", null))
    }

    @Test
    fun treatsOnly401AsSignedOut() {
        assertTrue(RegistrationRules.needsSignIn(401))
        // NERVE_AUTH=false: Nerve answers without a cookie.
        assertFalse(RegistrationRules.needsSignIn(200))
        assertFalse(RegistrationRules.needsSignIn(403))
        assertFalse(RegistrationRules.needsSignIn(503))
    }

    @Test
    fun resendsARegistrationWhenItChangedOrIsOld() {
        val day = RegistrationRules.REREGISTER_AFTER_MS
        assertTrue(RegistrationRules.isFresh(false, "dev_1", "a", "a", now - 1_000, now))
        assertFalse(RegistrationRules.isFresh(true, "dev_1", "a", "a", now - 1_000, now))
        assertFalse(RegistrationRules.isFresh(false, null, "a", "a", now - 1_000, now))
        assertFalse(RegistrationRules.isFresh(false, "dev_1", "b", "a", now - 1_000, now))
        assertFalse(RegistrationRules.isFresh(false, "dev_1", "a", "a", now - day, now))
        assertFalse(RegistrationRules.isFresh(false, "dev_1", "a", "a", now + 1_000, now))
    }

    @Test
    fun aLateAnswerAfterSwitchingAwayAndBackIsNotStored() {
        val a = "https://a.tail.ts.net"
        val b = "https://b.tail.ts.net"
        val key1 = ByteArray(32) { 1 }
        val key2 = ByteArray(32) { 2 }
        val key3 = ByteArray(32) { 3 }
        val sent = RegistrationRules.keyDigest(key1)
        val sentFingerprint = RegistrationRules.fingerprint(a, "tok", "install-1", "0.1.1", sent)

        // The registration with A is in flight. The operator switches to B (key 2), then back to A (key 3).
        assertTrue(RegistrationRules.isCurrentRegistration(a, a, sent, RegistrationRules.keyDigest(key1)))
        assertFalse(RegistrationRules.isCurrentRegistration(a, b, sent, RegistrationRules.keyDigest(key2)))
        // A's late answer passes the origin check but not the key check, so it is dropped.
        assertTrue(RegistrationRules.isCurrent(a, a))
        assertFalse(RegistrationRules.isCurrentRegistration(a, a, sent, RegistrationRules.keyDigest(key3)))

        // Even had it been stored, the next refresh's fingerprint covers key 3 and differs, so it registers again.
        val nextFingerprint = RegistrationRules.fingerprint(a, "tok", "install-1", "0.1.1", RegistrationRules.keyDigest(key3))
        assertFalse(RegistrationRules.isFresh(false, "dev_1", nextFingerprint, sentFingerprint, now - 1_000, now))
        assertTrue(RegistrationRules.isFresh(false, "dev_1", nextFingerprint, nextFingerprint, now - 1_000, now))
    }

    @Test
    fun a401ClearsTheThrottleForTheRetryAfterLogin() {
        val acceptedAt = now - gap / 2
        // A forced refresh (token rotation) runs inside the accepted attempt's
        // window and gets 401.
        val refusedAt = acceptedAt + 60_000
        val refused = RegistrationRules.attemptAfter(401, refusedAt)
        assertEquals(0L, refused.stamp)
        assertTrue(refused.needsSignIn)
        // The sign-in watch then retries automatically: not throttled.
        assertEquals(Start.RUN, RegistrationRules.start(false, false, false, refused.stamp, refusedAt + 1_000))

        // An accepted answer still starts the throttle.
        val accepted = RegistrationRules.attemptAfter(200, refusedAt)
        assertEquals(refusedAt, accepted.stamp)
        assertFalse(accepted.needsSignIn)
        assertEquals(Start.THROTTLED, RegistrationRules.start(false, false, false, accepted.stamp, refusedAt + 1_000))
    }

    @Test
    fun keyDigestsAreStableShortAndDistinct() {
        val key = ByteArray(32) { it.toByte() }
        assertEquals(RegistrationRules.keyDigest(key), RegistrationRules.keyDigest(key.copyOf()))
        assertEquals(22, RegistrationRules.keyDigest(key).length)
        assertFalse(RegistrationRules.keyDigest(key) == RegistrationRules.keyDigest(ByteArray(32)))
        // The digest is not the key.
        assertFalse(RegistrationRules.keyDigest(key).contains(java.util.Base64.getEncoder().encodeToString(key).take(10)))
    }
}
