package io.github.daggerhashimoto.nerve.call

import android.media.AudioDeviceInfo

/**
 * Which device a call plays on, as on a phone call. Pure, so JVM tests cover it.
 *
 * The loudspeaker when the operator asked for it; otherwise a connected
 * headset (wired, USB, Bluetooth, hearing aid) if there is one, which the
 * system already routes to; otherwise the earpiece.
 */
object AudioRouteRules {
    private val HEADSETS = setOf(
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_BLE_HEADSET,
        AudioDeviceInfo.TYPE_HEARING_AID,
    )

    /**
     * The device type to ask for, or null to leave the route to the system
     * (a headset is connected, or the device is missing).
     */
    fun target(speaker: Boolean, available: Collection<Int>): Int? = when {
        speaker -> AudioDeviceInfo.TYPE_BUILTIN_SPEAKER.takeIf { it in available }
        available.any { it in HEADSETS } -> null
        else -> AudioDeviceInfo.TYPE_BUILTIN_EARPIECE.takeIf { it in available }
    }
}
