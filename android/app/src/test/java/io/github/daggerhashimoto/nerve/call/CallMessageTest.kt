package io.github.daggerhashimoto.nerve.call

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CallMessageTest {
    private val now = 1_795_900_000_000L

    private fun call(overrides: JSONObject.() -> Unit = {}): String = JSONObject()
        .put("v", 1)
        .put("type", "call")
        .put("id", "call_abcdefgh1234")
        .put("agentId", "linus")
        .put("agentName", "Linus")
        .put("reason", "The deploy failed")
        .put("urgency", "normal")
        .put("createdAt", now)
        .put("ringUntil", now + 45_000)
        .put("sentAt", now)
        .put("answerPath", "/?call=call_abcdefgh1234&action=answer")
        .put("declinePath", "/api/calls/call_abcdefgh1234/decline")
        .apply(overrides)
        .toString()

    @Test
    fun parsesAnIncomingCall() {
        val message = CallMessage.parse(call()) as CallMessage.Incoming
        assertFalse(message.isTest)
        assertFalse(message.critical)
        assertEquals("The deploy failed", message.reason)
        assertEquals(now + 45_000, message.ringUntil)
    }

    @Test
    fun roundTripsThroughJson() {
        val message = CallMessage.parse(call()) as CallMessage.Incoming
        assertEquals(message, CallMessage.parse(message.toJson()))
    }

    @Test
    fun refusesPathsOffTheNerveOrigin() {
        assertNull(CallMessage.parse(call { put("answerPath", "https://evil.example/") }))
        assertNull(CallMessage.parse(call { put("answerPath", "//evil.example/") }))
        assertNull(CallMessage.parse(call { put("declinePath", "/api/kanban/tasks/x") }))
        assertNull(CallMessage.parse(call { put("declinePath", "/api/calls/../../x/decline") }))
    }

    @Test
    fun refusesUnknownVersionsTypesAndIds() {
        assertNull(CallMessage.parse(call { put("v", 2) }))
        assertNull(CallMessage.parse(call { put("type", "sms") }))
        assertNull(CallMessage.parse(call { put("id", "../../etc") }))
        assertNull(CallMessage.parse("not json"))
    }

    @Test
    fun parsesCallEnded() {
        val json = JSONObject()
            .put("v", 1).put("type", "call-ended").put("id", "call_abcdefgh1234")
            .put("agentId", "linus").put("agentName", "Linus")
            .put("state", "cancelled").put("endedAt", now).put("sentAt", now)
            .toString()
        val ended = CallMessage.parse(json) as CallMessage.Ended
        assertTrue(ended.wasMissed)
        assertFalse(ended.copy(state = "answered").wasMissed)
        assertFalse(ended.copy(state = "declined").wasMissed)
    }

    @Test
    fun usesServerDeadlineWhenClocksAgree() {
        val message = CallMessage.parse(call()) as CallMessage.Incoming
        // Delivered 5 s late with the clocks in sync: 40 s left, not 45.
        assertEquals(now + 45_000, message.localDeadline(now + 5_000))
    }

    @Test
    fun usesRemainingRingTimeWhenClocksDisagree() {
        val message = CallMessage.parse(call()) as CallMessage.Incoming
        val phoneNow = now + 10 * 60 * 1000 // phone clock 10 minutes ahead
        assertEquals(phoneNow + 45_000, message.localDeadline(phoneNow))
    }

    @Test
    fun neverRingsLongerThanTwoMinutes() {
        val message = CallMessage.parse(call { put("ringUntil", now + 60 * 60 * 1000) }) as CallMessage.Incoming
        assertEquals(now + CallMessage.MAX_RING_MS, message.localDeadline(now))
    }
}
