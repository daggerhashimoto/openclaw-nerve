package io.github.daggerhashimoto.nerve.push

import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Opens push payloads sealed by Nerve (server/lib/native-push/crypto.ts):
 * AES-256-GCM, 12-byte nonce, 16-byte tag appended to the ciphertext, the
 * device id as associated data, base64url without padding on the wire.
 */
object PayloadCrypto {
    const val KEY_BYTES = 32
    private const val NONCE_BYTES = 12
    private const val TAG_BITS = 128

    fun newKey(): ByteArray = ByteArray(KEY_BYTES).also { SecureRandom().nextBytes(it) }

    /** Throws when the key, device id or tag don't match. */
    fun open(key: ByteArray, deviceId: String, nonce: String, ciphertext: String): String {
        require(key.size == KEY_BYTES) { "payload key must be 32 bytes" }
        val decoder = Base64.getUrlDecoder()
        val iv = decoder.decode(nonce)
        require(iv.size == NONCE_BYTES) { "nonce must be 12 bytes" }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, iv))
        cipher.updateAAD(deviceId.toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(decoder.decode(ciphertext)), Charsets.UTF_8)
    }
}
