package io.github.daggerhashimoto.nerve.push

import io.github.daggerhashimoto.nerve.push.SignInWatch.Tick
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SignInWatchTest {
    private val now = 1_795_900_000_000L
    private var cookie: String? = null
    private val watch = SignInWatch { cookie }

    @Test
    fun aLoginThatFinishesWhileTheRequestIsInFlightRegistersAtOnce() {
        val sent = watch.beforeRequest()
        cookie = "nerve_session=fresh"
        assertTrue(watch.notSignedIn(sent, now))
        assertFalse(watch.isWatching(now))
    }

    @Test
    fun watchesUntilTheCookieAppears() {
        val sent = watch.beforeRequest()
        assertFalse(watch.notSignedIn(sent, now))
        assertTrue(watch.isWatching(now))
        assertEquals(Tick.WAIT, watch.tick(now + SignInWatch.POLL_MS))
        cookie = "nerve_session=fresh"
        assertEquals(Tick.SIGNED_IN, watch.tick(now + 2 * SignInWatch.POLL_MS))
        assertEquals(Tick.IDLE, watch.tick(now + 3 * SignInWatch.POLL_MS))
    }

    @Test
    fun anExpiredCookieIsTheBaselineNotALogin() {
        cookie = "nerve_session=expired"
        val sent = watch.beforeRequest()
        assertFalse(watch.notSignedIn(sent, now))
        assertEquals(Tick.WAIT, watch.tick(now + SignInWatch.POLL_MS))
        cookie = "nerve_session=renewed"
        assertEquals(Tick.SIGNED_IN, watch.tick(now + 2 * SignInWatch.POLL_MS))
    }

    @Test
    fun losingTheCookieIsNotALogin() {
        cookie = "nerve_session=expired"
        val sent = watch.beforeRequest()
        cookie = null
        assertFalse(watch.notSignedIn(sent, now))
        assertEquals(Tick.WAIT, watch.tick(now + SignInWatch.POLL_MS))
    }

    @Test
    fun signingOutAndBackInRegistersAgain() {
        cookie = "nerve_session=first"
        assertFalse(watch.notSignedIn(watch.beforeRequest(), now))
        cookie = null
        assertEquals(Tick.WAIT, watch.tick(now + SignInWatch.POLL_MS))
        cookie = "nerve_session=second"
        assertEquals(Tick.SIGNED_IN, watch.tick(now + 2 * SignInWatch.POLL_MS))
    }

    @Test
    fun stopsWatchingAfterTheWindow() {
        assertFalse(watch.notSignedIn(watch.beforeRequest(), now))
        assertEquals(Tick.IDLE, watch.tick(now + SignInWatch.WATCH_MS))
        cookie = "nerve_session=late"
        assertEquals(Tick.IDLE, watch.tick(now + SignInWatch.WATCH_MS + 1))
    }
}
