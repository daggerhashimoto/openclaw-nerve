package io.github.daggerhashimoto.nerve.call

import android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO
import android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
import android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
import android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AudioRouteRulesTest {
    private val phone = listOf(TYPE_BUILTIN_EARPIECE, TYPE_BUILTIN_SPEAKER)

    @Test
    fun startsOnTheEarpiece() {
        assertEquals(TYPE_BUILTIN_EARPIECE, AudioRouteRules.target(speaker = false, available = phone))
    }

    @Test
    fun loudspeakerOnRequest() {
        assertEquals(TYPE_BUILTIN_SPEAKER, AudioRouteRules.target(speaker = true, available = phone))
    }

    @Test
    fun aHeadsetKeepsTheCallUnlessTheSpeakerIsOn() {
        assertNull(AudioRouteRules.target(speaker = false, available = phone + TYPE_WIRED_HEADSET))
        assertNull(AudioRouteRules.target(speaker = false, available = phone + TYPE_BLUETOOTH_SCO))
        assertEquals(TYPE_BUILTIN_SPEAKER, AudioRouteRules.target(speaker = true, available = phone + TYPE_BLUETOOTH_SCO))
    }

    @Test
    fun leavesTheRouteAloneWhenTheDeviceIsMissing() {
        assertNull(AudioRouteRules.target(speaker = false, available = listOf(TYPE_BUILTIN_SPEAKER)))
        assertNull(AudioRouteRules.target(speaker = true, available = listOf(TYPE_BUILTIN_EARPIECE)))
    }
}
