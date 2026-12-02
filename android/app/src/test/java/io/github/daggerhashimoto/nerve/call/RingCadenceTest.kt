package io.github.daggerhashimoto.nerve.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class RingCadenceTest {
    @Test
    fun aCycleBuzzesAtOnce() {
        assertEquals(0L, RingCadence.BUZZ.first())
    }

    @Test
    fun aCycleEndsBeforeTheNextStarts() {
        // A cycle that still ran when the next one started would be cut by it.
        assertTrue(RingCadence.BUZZ.sum() < RingCadence.PERIOD_MS)
    }

    @Test
    fun keepsTheRingRingRhythm() {
        // Two buzzes, then the quiet that fills the cycle: 900, 600, 900, then 1400.
        assertEquals(listOf(0L, 900L, 600L, 900L), RingCadence.BUZZ.toList())
        assertEquals(1_400L, RingCadence.PERIOD_MS - RingCadence.BUZZ.sum())
    }
}
