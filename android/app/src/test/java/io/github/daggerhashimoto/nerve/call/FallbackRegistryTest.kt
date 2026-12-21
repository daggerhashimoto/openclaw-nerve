package io.github.daggerhashimoto.nerve.call

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FallbackRegistryTest {
    private fun incoming(id: String) = CallMessage.Incoming(
        id = id,
        isTest = false,
        agentId = "agent",
        agentName = "Agent",
        reason = "test",
        critical = false,
        createdAt = 0,
        ringUntil = 0,
        sentAt = 0,
        answerPath = null,
        declinePath = null,
    )

    @Test
    fun publishingWhileAnOlderCancelRunsIsNotCancelledByIt() {
        val registry = FallbackRegistry()
        registry.publish(incoming("call_aaaaaaaa")) {}

        val cancelStarted = CountDownLatch(1)
        val releaseCancel = CountDownLatch(1)
        val published = CountDownLatch(1)
        val ownerDuringCancel = AtomicReference<String?>()

        val cancelling = thread {
            registry.claim("call_aaaaaaaa") {
                ownerDuringCancel.set(registry.ownerId())
                cancelStarted.countDown()
                releaseCancel.await(2, TimeUnit.SECONDS)
            }
        }
        assertTrue(cancelStarted.await(2, TimeUnit.SECONDS))

        val publishing = thread {
            registry.publish(incoming("call_bbbbbbbb")) { published.countDown() }
        }
        // B cannot publish into 1004 while A's claim-then-cancel holds the lock.
        assertFalse(published.await(150, TimeUnit.MILLISECONDS))
        assertNull(ownerDuringCancel.get())

        releaseCancel.countDown()
        assertTrue(published.await(2, TimeUnit.SECONDS))
        cancelling.join(2_000)
        publishing.join(2_000)
        assertEquals("call_bbbbbbbb", registry.ownerId())
        assertEquals("call_bbbbbbbb", registry.claim("call_bbbbbbbb") {}.message?.id)
    }

    @Test
    fun delayedDeadlineAfterAlreadyClaimedFallbackDoesNotShowMissedCall() {
        val registry = FallbackRegistry()
        val call = incoming("call_answered1")
        registry.publish(call) {}

        // Answering or declining claims the fallback before its deadline fires.
        val firstClaim = registry.claim(call.id) {}
        assertTrue(firstClaim.granted)
        assertEquals(call.id, firstClaim.message?.id)

        // When the original deadline timer later runs, owner is null so granted is
        // true with message = null; it must not post a spurious Missed call.
        val lateClaim = registry.claim(call.id) {}
        assertTrue(lateClaim.granted)
        assertNull(lateClaim.message)
        assertFalse(CallGuards.shouldShowFallbackMissed(lateClaim.message, hasEnded = false))
    }

    @Test
    fun activeFallbackAtDeadlineShowsMissedCallOnlyWhenNotEndedAndNotTest() {
        val call = incoming("call_missed01")
        val testCall = call.copy(id = "call_test0001", isTest = true)

        assertTrue(CallGuards.shouldShowFallbackMissed(call, hasEnded = false))
        assertFalse(CallGuards.shouldShowFallbackMissed(call, hasEnded = true))
        assertFalse(CallGuards.shouldShowFallbackMissed(testCall, hasEnded = false))
        assertFalse(CallGuards.shouldShowFallbackMissed(null, hasEnded = false))
    }
}
