package io.github.daggerhashimoto.nerve.call

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallGuardsTest {
    private val now = 1_795_900_000_000L

    @Test
    fun aCommandForAnotherCallLeavesTheRingingCallAlone() {
        // A's decline, queued behind B's ring, must not stop B.
        assertFalse(CallGuards.appliesTo("call_aaaaaaaa", "call_bbbbbbbb"))
        assertTrue(CallGuards.appliesTo("call_bbbbbbbb", "call_bbbbbbbb"))
    }

    @Test
    fun aCommandWithoutAnIdOrWithNothingRingingApplies() {
        // The ring timeout finishes whatever rings.
        assertTrue(CallGuards.appliesTo(null, "call_bbbbbbbb"))
        assertTrue(CallGuards.appliesTo("call_aaaaaaaa", null))
    }

    @Test
    fun doesNotRingACallThatEndedOrExpired() {
        assertTrue(CallGuards.shouldRing(hasEnded = false, deadline = now + 30_000, now = now))
        // call-ended arrived between startForegroundService() and onStartCommand().
        assertFalse(CallGuards.shouldRing(hasEnded = true, deadline = now + 30_000, now = now))
        assertFalse(CallGuards.shouldRing(hasEnded = false, deadline = now, now = now))
    }

    @Test
    fun answersAfterUnlockOnlyWhileTheCallStillRings() {
        assertTrue(CallGuards.canAnswer("call_aaaaaaaa", "call_aaaaaaaa", deadline = now + 1, now = now))
        // Timed out (or cancelled, or answered elsewhere) while unlocking.
        assertFalse(CallGuards.canAnswer(null, "call_aaaaaaaa", deadline = now + 10_000, now = now))
        assertFalse(CallGuards.canAnswer("call_bbbbbbbb", "call_aaaaaaaa", deadline = now + 10_000, now = now))
        assertFalse(CallGuards.canAnswer("call_aaaaaaaa", "call_aaaaaaaa", deadline = now, now = now))
    }
}
