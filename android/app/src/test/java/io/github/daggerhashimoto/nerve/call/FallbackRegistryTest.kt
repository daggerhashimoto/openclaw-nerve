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
}
