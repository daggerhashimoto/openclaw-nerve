package io.github.daggerhashimoto.nerve

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NerveOriginTest {
    @Test
    fun normalizesHttpsOrigins() {
        assertEquals("https://host.tailnet.ts.net", NerveOrigin.normalize("host.tailnet.ts.net"))
        assertEquals("https://host.tailnet.ts.net", NerveOrigin.normalize(" https://Host.Tailnet.ts.net/some/path?x=1 "))
        assertEquals("https://host.tailnet.ts.net", NerveOrigin.normalize("https://host.tailnet.ts.net:443"))
        assertEquals("https://100.64.0.1:3443", NerveOrigin.normalize("https://100.64.0.1:3443/"))
    }

    @Test
    fun refusesNonHttpsAndCredentials() {
        assertNull(NerveOrigin.normalize("http://host.tailnet.ts.net"))
        assertNull(NerveOrigin.normalize("https://user:pass@host.tailnet.ts.net"))
        assertNull(NerveOrigin.normalize("javascript:alert(1)"))
        assertNull(NerveOrigin.normalize(""))
    }

    @Test
    fun comparesOrigins() {
        val origin = "https://host.tailnet.ts.net"
        assertTrue(NerveOrigin.isSameOrigin(origin, "https://host.tailnet.ts.net/?call=x"))
        assertTrue(NerveOrigin.isSameOrigin(origin, "https://HOST.tailnet.ts.net:443/a"))
        assertFalse(NerveOrigin.isSameOrigin(origin, "https://host.tailnet.ts.net.evil.example/"))
        assertFalse(NerveOrigin.isSameOrigin(origin, "http://host.tailnet.ts.net/"))
        assertFalse(NerveOrigin.isSameOrigin(origin, "https://host.tailnet.ts.net:8443/"))
        assertFalse(NerveOrigin.isSameOrigin(origin, null))
    }

    @Test
    fun resolvesOnlyRelativeAppPaths() {
        val origin = "https://host.tailnet.ts.net"
        assertEquals("$origin/?call=call_x&action=answer", NerveOrigin.resolve(origin, "/?call=call_x&action=answer"))
        assertNull(NerveOrigin.resolve(origin, "https://evil.example/"))
        assertNull(NerveOrigin.resolve(origin, "//evil.example/"))
        assertNull(NerveOrigin.resolve(origin, "/\\evil.example"))
        assertNull(NerveOrigin.resolve(origin, "relative"))
        assertNull(NerveOrigin.resolve(origin, "/with space"))
        assertNull(NerveOrigin.resolve(origin, null))
    }
}
