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
    fun aRestoredServiceCallIsReappliedUnlessItEndedInTheGap() {
        val skipped = "call_bbbbbbbb"
        val service = "call_aaaaaaaa"
        val outcome = CallGuards.skipOutcome(
            skipped = skipped,
            previous = service,
            before = service,
            ringingNow = skipped,
            hasEnded = { it == skipped },
        )
        assertTrue(outcome.applyRinging)
        assertEquals(service, outcome.ringing)
        assertFalse(outcome.restoredEnded)
        assertNull(outcome.claimFallback)
        assertFalse(outcome.finishPrevious)

        // A's call-ended lands after ringingAfterSkip chose it but before the restore recheck.
        var checks = 0
        val serviceEndsInGap = { id: String ->
            when (id) {
                skipped -> true
                service -> { checks += 1; checks > 1 }
                else -> false
            }
        }
        val raced = CallGuards.skipOutcome(skipped, service, service, skipped, serviceEndsInGap)
        assertEquals(service, raced.ringing)
        assertTrue(raced.restoredEnded)
        assertTrue(raced.finishPrevious)
        assertNull(raced.claimFallback)
    }

    @Test
    fun aRestoredFallbackThatEndedInTheGapIsClaimedAndStillReportsMissed() {
        val skipped = "call_bbbbbbbb"
        val fallback = "call_xxxxxxxx"
        var checks = 0
        val endsInGap = { id: String ->
            when (id) {
                skipped -> true
                fallback -> { checks += 1; checks > 1 }
                else -> false
            }
        }
        val outcome = CallGuards.skipOutcome(skipped, previous = null, before = fallback, ringingNow = skipped, hasEnded = endsInGap)
        assertEquals(fallback, outcome.ringing)
        assertTrue(outcome.restoredEnded)
        assertEquals(fallback, outcome.claimFallback)
        assertTrue(outcome.stopService)
        // The fallback notification is cancelled early; its note must still be shown.
        assertTrue(CallGuards.shouldShowMissed(missed = true, isTest = false))
    }

    @Test
    fun aRestoredFallbackThatStillRingsIsLeftAlone() {
        val outcome = CallGuards.skipOutcome(
            skipped = "call_bbbbbbbb",
            previous = null,
            before = "call_xxxxxxxx",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { it == "call_bbbbbbbb" },
        )
        assertEquals("call_xxxxxxxx", outcome.ringing)
        assertFalse(outcome.restoredEnded)
        assertNull(outcome.claimFallback)
        assertTrue(outcome.stopService)
    }

    @Test
    fun aNewerFallbackRingTookTheIdSoTheRestoreIsNotApplied() {
        val outcome = CallGuards.skipOutcome(
            skipped = "call_bbbbbbbb",
            previous = "call_aaaaaaaa",
            before = "call_xxxxxxxx",
            ringingNow = "call_cccccccc",
            hasEnded = { it == "call_bbbbbbbb" || it == "call_aaaaaaaa" },
        )
        assertFalse(outcome.applyRinging)
        assertEquals("call_xxxxxxxx", outcome.ringing)
        assertTrue(outcome.finishPrevious)
        assertNull(outcome.claimFallback)
    }

    @Test
    fun bothCandidatesEndedSoNothingIsBroughtBack() {
        val outcome = CallGuards.skipOutcome(
            skipped = "call_bbbbbbbb",
            previous = "call_aaaaaaaa",
            before = "call_xxxxxxxx",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { it in setOf("call_bbbbbbbb", "call_aaaaaaaa", "call_xxxxxxxx") },
        )
        assertNull(outcome.ringing)
        assertTrue(outcome.finishPrevious)
        assertNull(outcome.claimFallback)
    }

    @Test
    fun aRestoredFallbackOwnedByAnotherCallIsNotClaimed() {
        val skipped = "call_bbbbbbbb"
        val fallback = "call_xxxxxxxx"
        var checks = 0
        val endsInGap = { id: String ->
            when (id) {
                skipped -> true
                fallback -> { checks += 1; checks > 1 }
                else -> false
            }
        }
        val outcome = CallGuards.skipOutcome(
            skipped = skipped,
            previous = null,
            before = fallback,
            ringingNow = skipped,
            hasEnded = endsInGap,
        )
        // The restore is still selected, but 1004 now belongs to another call.
        assertEquals(fallback, outcome.claimFallback)
        assertFalse(CallGuards.claimsFallback(owner = "call_cccccccc", callId = outcome.claimFallback))
    }

    @Test
    fun aFallbackEndsWhileTheServiceRingsAnotherCall() {
        // B owns fallback 1004 and ringingId, while the service still rings A.
        assertEquals(
            CallGuards.EndAction.CANCEL_FALLBACK,
            CallGuards.endAction("call_aaaaaaaa", "call_bbbbbbbb", "call_bbbbbbbb", "call_bbbbbbbb"),
        )
        // A later service ring moved ringingId back to A; the fallback owner still identifies B.
        assertEquals(
            CallGuards.EndAction.CANCEL_FALLBACK,
            CallGuards.endAction("call_aaaaaaaa", "call_aaaaaaaa", "call_bbbbbbbb", "call_bbbbbbbb"),
        )
        // Nothing of B is tracked: an unrelated end must not touch A.
        assertEquals(
            CallGuards.EndAction.IGNORE,
            CallGuards.endAction("call_aaaaaaaa", "call_aaaaaaaa", "call_bbbbbbbb", null),
        )
    }

    @Test
    fun endingTheServicesCallOrAFallbackChoosesFinish() {
        assertEquals(
            CallGuards.EndAction.FINISH_CURRENT,
            CallGuards.endAction("call_aaaaaaaa", "call_aaaaaaaa", "call_aaaaaaaa", "call_aaaaaaaa"),
        )
        assertEquals(
            CallGuards.EndAction.FINISH_FALLBACK,
            CallGuards.endAction(null, "call_bbbbbbbb", "call_bbbbbbbb", "call_bbbbbbbb"),
        )
        // A fallback can be owned even after ringingId was cleared.
        assertEquals(
            CallGuards.EndAction.FINISH_FALLBACK,
            CallGuards.endAction(null, null, "call_bbbbbbbb", "call_bbbbbbbb"),
        )
        assertEquals(
            CallGuards.EndAction.IGNORE,
            CallGuards.endAction("call_aaaaaaaa", "call_aaaaaaaa", null, "call_bbbbbbbb"),
        )
    }

    @Test
    fun aServiceCallEndingWhileAFallbackRingsFinishesTheServiceAndLeavesTheFallback() {
        // Service call A is current, fallback B owns ringingId and 1004.
        assertEquals(
            CallGuards.EndAction.FINISH_CURRENT,
            CallGuards.endAction("call_aaaaaaaa", "call_bbbbbbbb", "call_aaaaaaaa", "call_bbbbbbbb"),
        )
        // Finishing A may claim only its own fallback; B's 1004 stays.
        assertNull(CallGuards.finishFallbackTarget("call_aaaaaaaa", "call_aaaaaaaa", "call_bbbbbbbb"))
        assertFalse(CallGuards.claimsFallback(owner = "call_bbbbbbbb", callId = "call_aaaaaaaa"))
    }

    @Test
    fun aMissedServiceCallEndingWhileAFallbackRingsStillShowsItsNote() {
        assertEquals(
            CallGuards.EndAction.FINISH_CURRENT,
            CallGuards.endAction("call_aaaaaaaa", "call_bbbbbbbb", "call_aaaaaaaa", "call_bbbbbbbb"),
        )
        assertTrue(CallGuards.shouldShowMissed(missed = true, isTest = false))
    }

    @Test
    fun aFallbackEndingRestoresTheActiveServiceCall() {
        val end = CallGuards.afterFallbackEnds(
            current = "call_aaaaaaaa",
            fallback = "call_bbbbbbbb",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { it == "call_bbbbbbbb" },
        )
        assertTrue(end.applyRinging)
        assertEquals("call_aaaaaaaa", end.ringing)
        assertNull(end.finishCurrent)
        // A is answerable again after B's fallback id is replaced by A's.
        assertTrue(CallGuards.canAnswer(end.ringing, "call_aaaaaaaa", deadline = Long.MAX_VALUE, now = 0))
    }

    @Test
    fun aFallbackTimeoutRestoresTheActiveServiceCall() {
        // The deadline callback uses the same decision as an ended push.
        val end = CallGuards.afterFallbackEnds(
            current = "call_aaaaaaaa",
            fallback = "call_bbbbbbbb",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { it == "call_bbbbbbbb" },
        )
        assertTrue(end.applyRinging)
        assertEquals("call_aaaaaaaa", end.ringing)
        assertTrue(CallGuards.canAnswer(end.ringing, "call_aaaaaaaa", deadline = Long.MAX_VALUE, now = 0))
    }

    @Test
    fun aFallbackEndingFinishesTheServiceCallIfItAlsoEnded() {
        val end = CallGuards.afterFallbackEnds(
            current = "call_aaaaaaaa",
            fallback = "call_bbbbbbbb",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { it == "call_bbbbbbbb" || it == "call_aaaaaaaa" },
        )
        assertTrue(end.applyRinging)
        assertNull(end.ringing)
        assertEquals("call_aaaaaaaa", end.finishCurrent)
    }

    @Test
    fun aNewerRingingIdIsNotClobberedWhenAFallbackEnds() {
        val end = CallGuards.afterFallbackEnds(
            current = "call_aaaaaaaa",
            fallback = "call_bbbbbbbb",
            ringingNow = "call_cccccccc",
            hasEnded = { it == "call_bbbbbbbb" },
        )
        assertFalse(end.applyRinging)
        assertEquals("call_aaaaaaaa", end.ringing)
        assertNull(end.finishCurrent)
    }

    @Test
    fun aFallbackForTheServicesOwnCallDoesNotClearItsRingingId() {
        val end = CallGuards.afterFallbackEnds(
            current = "call_bbbbbbbb",
            fallback = "call_bbbbbbbb",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { false },
        )
        assertFalse(end.applyRinging)
        assertEquals("call_bbbbbbbb", end.ringing)
        assertNull(end.finishCurrent)
    }

    @Test
    fun aFallbackForTheServicesEndedCallFinishesIt() {
        val end = CallGuards.afterFallbackEnds(
            current = "call_bbbbbbbb",
            fallback = "call_bbbbbbbb",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { it == "call_bbbbbbbb" },
        )
        assertTrue(end.applyRinging)
        assertNull(end.ringing)
        assertEquals("call_bbbbbbbb", end.finishCurrent)
    }

    @Test
    fun aFallbackEndingWithNoServiceCallOnlyClearsItself() {
        val end = CallGuards.afterFallbackEnds(
            current = null,
            fallback = "call_bbbbbbbb",
            ringingNow = "call_bbbbbbbb",
            hasEnded = { true },
        )
        assertTrue(end.applyRinging)
        assertNull(end.ringing)
        assertNull(end.finishCurrent)
    }

    @Test
    fun finishingACallOnlyClaimsItsOwnFallback() {
        assertEquals("call_aaaaaaaa", CallGuards.finishFallbackTarget("call_aaaaaaaa", "call_aaaaaaaa", "call_aaaaaaaa"))
        assertNull(CallGuards.finishFallbackTarget("call_aaaaaaaa", "call_aaaaaaaa", "call_bbbbbbbb"))
        // A call that rang only through fallback has no service message.
        assertEquals("call_bbbbbbbb", CallGuards.finishFallbackTarget(null, "call_bbbbbbbb", "call_bbbbbbbb"))
        assertNull(CallGuards.finishFallbackTarget(null, "call_bbbbbbbb", "call_aaaaaaaa"))
        // No id: stop whatever ring path is up.
        assertNull(CallGuards.finishFallbackTarget(null, null, "call_bbbbbbbb"))
    }

    @Test
    fun anUntrackedOrOwnedFallbackMayBeClaimedButAnotherCallsMayNot() {
        assertTrue(CallGuards.claimsFallback(owner = null, callId = "call_aaaaaaaa"))
        assertTrue(CallGuards.claimsFallback(owner = "call_aaaaaaaa", callId = "call_aaaaaaaa"))
        assertFalse(CallGuards.claimsFallback(owner = "call_bbbbbbbb", callId = "call_aaaaaaaa"))
        assertTrue(CallGuards.claimsFallback(owner = "call_bbbbbbbb", callId = null))
        assertEquals("call_bbbbbbbb", CallGuards.finishFallbackTarget(null, "call_bbbbbbbb", owner = null))
    }

    @Test
    fun aMissedCallShowsANoteButATestRingDoesNot() {
        assertTrue(CallGuards.shouldShowMissed(missed = true, isTest = false))
        assertFalse(CallGuards.shouldShowMissed(missed = false, isTest = false))
        assertFalse(CallGuards.shouldShowMissed(missed = true, isTest = true))
    }

    @Test
    fun finishingACallCancelsItsOwnFallbackNotification() {
        assertTrue(CallGuards.fallbackBelongsTo("call_aaaaaaaa", "call_aaaaaaaa"))
        assertFalse(CallGuards.fallbackBelongsTo("call_bbbbbbbb", "call_aaaaaaaa"))
        assertFalse(CallGuards.fallbackBelongsTo(null, "call_aaaaaaaa"))
    }
}
