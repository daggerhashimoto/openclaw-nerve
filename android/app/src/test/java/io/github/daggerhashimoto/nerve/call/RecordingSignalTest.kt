package io.github.daggerhashimoto.nerve.call

import io.github.daggerhashimoto.nerve.call.RecordingSignal.Decision
import io.github.daggerhashimoto.nerve.call.RecordingSignal.State
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RecordingSignalTest {
    private val t0 = 1_795_900_000_000L
    private val grace = RecordingSignal.GRACE_MS
    private val silence = RecordingSignal.SILENCE_MS

    private fun started(supported: Boolean = true) = RecordingSignal().apply { start(t0, supported) }

    @Test
    fun neverEndsALiveCallBecauseThePhoneDoesNotReportTheAppOp() {
        val signal = started()
        // Every poll during the grace window says false or "can't say".
        var t = t0
        while (t < t0 + grace) {
            signal.observe(if ((t / 1000) % 2 == 0L) false else null, t)
            assertEquals(Decision.KEEP, signal.decide(t))
            t += RecordingSignal.POLL_MS
        }
        // At the end of the window the signal is dropped, not the call.
        assertEquals(Decision.STOP_WATCHING, signal.decide(t0 + grace))
        assertEquals(State.UNAVAILABLE, signal.state)
        assertFalse(signal.watching)
        signal.observe(false, t0 + 60_000)
        assertEquals(Decision.STOP_WATCHING, signal.decide(t0 + 60_000))
    }

    @Test
    fun endsTheCallOnceRecordingSeenThenStoppedForTheSilenceWindow() {
        val signal = started()
        signal.observe(true, t0 + 3_000)
        assertEquals(State.LIVE, signal.state)
        signal.observe(false, t0 + 100_000)
        assertEquals(Decision.KEEP, signal.decide(t0 + 100_000 + silence - 1))
        assertEquals(Decision.END_CALL, signal.decide(t0 + 100_000 + silence))
    }

    @Test
    fun recordingAgainWithinTheSilenceWindowKeepsTheCall() {
        val signal = started()
        signal.observe(true, t0 + 1_000)
        signal.observe(false, t0 + 10_000)
        signal.observe(true, t0 + 12_000)
        assertEquals(Decision.KEEP, signal.decide(t0 + 20_000))
        // Later polls that can't say change nothing.
        signal.observe(null, t0 + 30_000)
        assertEquals(Decision.KEEP, signal.decide(t0 + 60_000))
    }

    @Test
    fun aPollAfterGoingSilentDoesNotRestartTheSilenceWindow() {
        val signal = started()
        signal.observe(true, t0)
        signal.observe(false, t0 + 1_000)
        signal.observe(false, t0 + 3_000)
        assertEquals(Decision.END_CALL, signal.decide(t0 + 1_000 + silence))
    }

    @Test
    fun falseBeforeRecordingIsNotSilence() {
        val signal = started()
        signal.observe(false, t0 + 500)
        signal.observe(true, t0 + 8_000)
        assertEquals(Decision.KEEP, signal.decide(t0 + 8_000 + silence))
    }

    @Test
    fun recordingSeenLateInTheWindowStillCounts() {
        val signal = started()
        signal.observe(true, t0 + grace - 1)
        assertEquals(Decision.KEEP, signal.decide(t0 + grace + 1))
        assertTrue(signal.watching)
    }

    @Test
    fun recordingAfterTheSignalWasDroppedIsIgnored() {
        val signal = started()
        assertEquals(Decision.STOP_WATCHING, signal.decide(t0 + grace))
        signal.observe(true, t0 + grace + 5_000)
        signal.observe(false, t0 + grace + 6_000)
        assertEquals(Decision.STOP_WATCHING, signal.decide(t0 + grace + 60_000))
    }

    @Test
    fun withoutAPerAppSignalTheWebViewStateEndsTheCall() {
        // Android 10.
        val signal = started(supported = false)
        assertFalse(signal.watching)
        signal.observe(true, t0 + 1_000)
        signal.observe(false, t0 + 2_000)
        assertEquals(Decision.STOP_WATCHING, signal.decide(t0 + 60_000))
    }

    @Test
    fun aNewCallStartsOver() {
        val signal = started()
        signal.decide(t0 + grace)
        assertFalse(signal.watching)
        signal.start(t0 + 100_000, supported = true)
        assertEquals(State.WAITING, signal.state)
        signal.observe(true, t0 + 101_000)
        assertEquals(State.LIVE, signal.state)
    }

    @Test
    fun pageManagedCallsDisableTheRecordingWatchdog() {
        val signal = RecordingSignal()
        signal.start(t0, supported = true, pageManaged = true)
        assertEquals(State.UNAVAILABLE, signal.state)
        assertFalse(signal.watching)
        signal.observe(true, t0 + 1_000)
        signal.observe(false, t0 + 2_000)
        assertEquals(Decision.STOP_WATCHING, signal.decide(t0 + 2_000 + silence + 5_000))
    }

    @Test
    fun disableDropsAnActiveWatchdogSoSilenceNeverEndsTheCall() {
        val signal = started(supported = true)
        signal.observe(true, t0 + 1_000)
        assertEquals(State.LIVE, signal.state)

        signal.disable()
        assertEquals(State.UNAVAILABLE, signal.state)
        assertFalse(signal.watching)

        signal.observe(false, t0 + 2_000)
        assertEquals(Decision.STOP_WATCHING, signal.decide(t0 + 2_000 + silence + 5_000))
    }
}
