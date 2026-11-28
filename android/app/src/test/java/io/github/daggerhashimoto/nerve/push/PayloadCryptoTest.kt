package io.github.daggerhashimoto.nerve.push

import io.github.daggerhashimoto.nerve.call.CallMessage
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * Decrypts the vector Nerve's server test seals
 * (server/lib/native-push/crypto.test.ts), so the two sides can't drift.
 */
class PayloadCryptoTest {
    private val vector = JSONObject(
        javaClass.classLoader!!.getResource("sealed-call-vector.json")!!.readText(),
    )
    private val key = Base64.getDecoder().decode(vector.getString("key"))
    private val data = vector.getJSONObject("data").let { json ->
        json.keys().asSequence().associateWith { json.getString(it) }
    }

    @Test
    fun opensTheServerVector() {
        val plaintext = PayloadCrypto.open(key, data.getValue("d"), data.getValue("n"), data.getValue("c"))
        assertEquals(vector.getString("plaintext"), plaintext)
    }

    @Test
    fun parsesTheServerVectorIntoACall() {
        val message = CallMessage.open(data, "dev_TESTDEVICE01", key) as CallMessage.Incoming
        assertEquals("call_TESTVECTOR01", message.id)
        assertEquals("Linus", message.agentName)
        assertEquals("Déploiement bloqué — need you ☎", message.reason)
        assertTrue(message.critical)
        assertEquals("/?call=call_TESTVECTOR01&action=answer", message.answerPath)
        assertEquals("/api/calls/call_TESTVECTOR01/decline", message.declinePath)
    }

    @Test
    fun ignoresPayloadsForAnotherDeviceOrKey() {
        assertNull(CallMessage.open(data, "dev_SOMEONEELSE", key))
        assertNull(CallMessage.open(data, null, PayloadCrypto.newKey()))
        assertNull(CallMessage.open(data + ("d" to "dev_TAMPERED001"), null, key))
        assertNull(CallMessage.open(data + ("nerve" to "2"), null, key))
    }

    @Test(expected = Exception::class)
    fun rejectsATamperedCiphertext() {
        val c = data.getValue("c")
        val flipped = (if (c[10] == 'A') 'B' else 'A').toString()
        PayloadCrypto.open(key, data.getValue("d"), data.getValue("n"), c.substring(0, 10) + flipped + c.substring(11))
    }
}
