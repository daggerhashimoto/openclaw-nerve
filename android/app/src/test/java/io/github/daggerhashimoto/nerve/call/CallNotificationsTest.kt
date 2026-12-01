package io.github.daggerhashimoto.nerve.call

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/**
 * The two ring paths post under different notification ids. When they shared
 * one id, finishing the service's call cancelled the fallback call's
 * notification and its Answer/Decline actions too.
 */
class CallNotificationsTest {
    @Test
    fun eachRingPathPostsUnderItsOwnId() {
        assertNotEquals(
            CallNotifications.incomingId(fallback = false),
            CallNotifications.incomingId(fallback = true),
        )
        assertEquals(CallNotifications.ID_INCOMING, CallNotifications.incomingId(fallback = false))
        assertEquals(CallNotifications.ID_INCOMING_FALLBACK, CallNotifications.incomingId(fallback = true))
    }

    @Test
    fun finishingTheServiceRingLeavesTheFallbackRingAlone() {
        // A rings in the service, then B rings through the fallback notification.
        val posted = mutableMapOf(
            CallNotifications.incomingId(fallback = false) to "call_aaaaaaaa",
            CallNotifications.incomingId(fallback = true) to "call_bbbbbbbb",
        )
        // finish(A) cancels only the service path's id.
        posted.remove(CallNotifications.incomingId(fallback = false))
        assertEquals("call_bbbbbbbb", posted[CallNotifications.incomingId(fallback = true)])
    }

    @Test
    fun eachCallGetsItsOwnPendingIntentIdentity() {
        // Decline PendingIntents share a request code and component, and extras
        // don't count toward their identity. Without a per-call identifier,
        // building B's Decline (FLAG_UPDATE_CURRENT) rewrote A's declinePath.
        assertNotEquals(
            CallNotifications.intentIdentity("call_aaaaaaaa"),
            CallNotifications.intentIdentity("call_bbbbbbbb"),
        )
    }

    @Test
    fun theSameCallKeepsItsPendingIntentIdentity() {
        // A rebuild for the same call (the fallback re-posting it) must still
        // update that call's PendingIntent rather than leave a stale one.
        assertEquals(
            CallNotifications.intentIdentity("call_aaaaaaaa"),
            CallNotifications.intentIdentity("call_aaaaaaaa"),
        )
    }
}
