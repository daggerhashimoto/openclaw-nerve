package io.github.daggerhashimoto.nerve.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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

    @Test
    fun aSkippedRingGivesTheRingingIdBackToACallStillRinging() {
        val ended = setOf("call_bbbbbbbb")
        // A rings in the service; B ended before it could ring.
        assertEquals("call_aaaaaaaa", CallGuards.ringingAfterSkip("call_bbbbbbbb", "call_aaaaaaaa", "call_aaaaaaaa", ended::contains))
    }

    @Test
    fun aSkippedRingDoesNotBringBackACallThatEndedMeanwhile() {
        // A ended while B held the ringing id, so A's call-ended stopped nothing.
        val ended = setOf("call_aaaaaaaa", "call_bbbbbbbb")
        assertNull(CallGuards.ringingAfterSkip("call_bbbbbbbb", "call_aaaaaaaa", "call_aaaaaaaa", ended::contains))
    }

    @Test
    fun aSkippedRingKeepsACallRingingThroughTheFallbackNotification() {
        // X rings through the fallback notification: no service call, but it held the ringing id.
        val ended = setOf("call_bbbbbbbb")
        assertEquals("call_xxxxxxxx", CallGuards.ringingAfterSkip("call_bbbbbbbb", null, "call_xxxxxxxx", ended::contains))
        // Unless X ended too.
        assertNull(CallGuards.ringingAfterSkip("call_bbbbbbbb", null, "call_xxxxxxxx", (ended + "call_xxxxxxxx")::contains))
        // The service's own call wins over the fallback one; an ended one falls through to it.
        assertEquals("call_xxxxxxxx", CallGuards.ringingAfterSkip("call_bbbbbbbb", "call_aaaaaaaa", "call_xxxxxxxx", (ended + "call_aaaaaaaa")::contains))
    }

    @Test
    fun aSkippedRingNeverRestoresItself() {
        val ended = setOf("call_bbbbbbbb")
        // A duplicate ring intent for the call the service already rings, which has now ended.
        assertNull(CallGuards.ringingAfterSkip("call_bbbbbbbb", "call_bbbbbbbb", "call_bbbbbbbb", ended::contains))
        assertNull(CallGuards.ringingAfterSkip("call_bbbbbbbb", null, null, ended::contains))
    }

    @Test
    fun aRestoredCallThatEndsInTheGapIsNotLeftRinging() {
        val ended = mutableSetOf("call_bbbbbbbb")
        // B ended before it could ring, so A is chosen to ring again.
        val restore = CallGuards.ringingAfterSkip("call_bbbbbbbb", "call_aaaaaaaa", "call_aaaaaaaa", ended::contains)
        assertEquals("call_aaaaaaaa", restore)
        // A's call-ended lands on the FCM thread after that check but before
        // the restore: it sees B ringing and stops nothing.
        ended += "call_aaaaaaaa"
        assertTrue(CallGuards.restoredCallEnded(restore, ended::contains))
    }

    @Test
    fun aRestoredFallbackCallThatEndsInTheGapIsDroppedToo() {
        val ended = mutableSetOf("call_bbbbbbbb")
        // X rings through the fallback notification; B, a service ring, is skipped.
        val restore = CallGuards.ringingAfterSkip("call_bbbbbbbb", null, "call_xxxxxxxx", ended::contains)
        assertEquals("call_xxxxxxxx", restore)
        ended += "call_xxxxxxxx"
        assertTrue(CallGuards.restoredCallEnded(restore, ended::contains))
    }

    @Test
    fun aRestoredCallThatStillRingsIsLeftAlone() {
        val ended = setOf("call_bbbbbbbb")
        val restore = CallGuards.ringingAfterSkip("call_bbbbbbbb", "call_aaaaaaaa", "call_aaaaaaaa", ended::contains)
        assertFalse(CallGuards.restoredCallEnded(restore, ended::contains))
        // Nothing was restored: nothing can have ended in the gap.
        assertFalse(CallGuards.restoredCallEnded(null, ended::contains))
    }

    @Test
    fun finishingACallCancelsItsOwnFallbackNotification() {
        // A duplicate ring for A couldn't promote and posted fallback A while
        // the service still tracked A as current.
        assertTrue(CallGuards.fallbackBelongsTo("call_aaaaaaaa", "call_aaaaaaaa"))
    }

    @Test
    fun finishingACallLeavesAnotherCallsFallbackNotificationAlone() {
        // Service call A ends while fallback X rings for another call.
        assertFalse(CallGuards.fallbackBelongsTo("call_xxxxxxxx", "call_aaaaaaaa"))
        // No fallback is up, so there is nothing to cancel.
        assertFalse(CallGuards.fallbackBelongsTo(null, "call_aaaaaaaa"))
        // A finish without a call id can't claim anyone's fallback.
        assertFalse(CallGuards.fallbackBelongsTo("call_aaaaaaaa", null))
    }
}
