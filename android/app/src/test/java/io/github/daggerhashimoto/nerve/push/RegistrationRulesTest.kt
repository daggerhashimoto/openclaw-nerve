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
}
