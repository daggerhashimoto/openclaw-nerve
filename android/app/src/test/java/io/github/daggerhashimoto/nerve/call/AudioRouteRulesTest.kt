package io.github.daggerhashimoto.nerve.call

import android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO
import android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
import android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
import android.media.AudioDeviceInfo.TYPE_USB_DEVICE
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
    fun aConnectedHeadsetTakesTheCallUnlessTheSpeakerIsOn() {
        assertEquals(TYPE_WIRED_HEADSET, AudioRouteRules.target(speaker = false, available = phone + TYPE_WIRED_HEADSET))
        assertEquals(TYPE_BLUETOOTH_SCO, AudioRouteRules.target(speaker = false, available = phone + TYPE_BLUETOOTH_SCO))
        assertEquals(TYPE_USB_DEVICE, AudioRouteRules.target(speaker = false, available = phone + TYPE_USB_DEVICE))
        // Wired beats Bluetooth when both are there.
        assertEquals(
            TYPE_WIRED_HEADSET,
            AudioRouteRules.target(speaker = false, available = phone + TYPE_BLUETOOTH_SCO + TYPE_WIRED_HEADSET),
        )
        assertEquals(TYPE_BUILTIN_SPEAKER, AudioRouteRules.target(speaker = true, available = phone + TYPE_BLUETOOTH_SCO))
    }

    @Test
    fun noChoiceWhenTheDeviceIsMissing() {
        assertNull(AudioRouteRules.target(speaker = false, available = listOf(TYPE_BUILTIN_SPEAKER)))
        assertNull(AudioRouteRules.target(speaker = true, available = listOf(TYPE_BUILTIN_EARPIECE)))
    }
}
