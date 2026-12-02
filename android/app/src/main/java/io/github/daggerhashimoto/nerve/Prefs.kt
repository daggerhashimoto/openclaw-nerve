package io.github.daggerhashimoto.nerve

import android.content.Context
import android.content.SharedPreferences
import androidx.core.content.edit
import io.github.daggerhashimoto.nerve.push.PayloadCrypto
import java.util.Base64
import java.util.UUID

/**
 * App-private settings. Backups are off (`allowBackup=false`), so the payload
 * key and the registration never leave the phone.
 */
class Prefs(context: Context) {
    private val prefs: SharedPreferences =
        context.applicationContext.getSharedPreferences("nerve", Context.MODE_PRIVATE)

    /** Configured Nerve origin, `https://host[:port]`. */
    var origin: String?
        get() = prefs.getString("origin", null) ?: NerveOrigin.normalize(BuildConfig.DEFAULT_NERVE_URL)
        set(value) = prefs.edit { putString("origin", value) }

    /** The setup screen was shown once (it opens on first launch). */
    var setupSeen: Boolean
        get() = prefs.getBoolean("setup_seen", false)
        set(value) = prefs.edit { putBoolean("setup_seen", value) }

    /** The notification permission prompt was shown (Android shows it twice at most). */
    var askedNotifications: Boolean
        get() = prefs.getBoolean("asked_notifications", false)
        set(value) = prefs.edit { putBoolean("asked_notifications", value) }

    /** Random per-install id; Nerve keys the device record on it. */
    val installationId: String
        @Synchronized get() = prefs.getString("installation_id", null)
            ?: UUID.randomUUID().toString().also { id -> prefs.edit(commit = true) { putString("installation_id", id) } }

    /** Per-install AES key Nerve seals pushes with. Created once. */
    val payloadKey: ByteArray
        @Synchronized get() {
            prefs.getString("payload_key", null)?.let { return Base64.getDecoder().decode(it) }
            val key = PayloadCrypto.newKey()
            prefs.edit(commit = true) { putString("payload_key", Base64.getEncoder().encodeToString(key)) }
            return key
        }

    val payloadKeyBase64: String get() = Base64.getEncoder().encodeToString(payloadKey)

    /**
     * Replace the payload key, for a new Nerve server. Pushes the old server
     * still sends are sealed with the old key and no longer open.
     */
    @Synchronized
    fun rotatePayloadKey() {
        prefs.edit(commit = true) { putString("payload_key", Base64.getEncoder().encodeToString(PayloadCrypto.newKey())) }
    }

    /**
     * The operator tapped Unregister. Page loads and token rotation don't
     * register again, and calls don't ring; only an explicit Register clears it.
     */
    var pushOptedOut: Boolean
        get() = prefs.getBoolean("push_opted_out", false)
        set(value) = prefs.edit(commit = true) { putBoolean("push_opted_out", value) }

    /** The id Nerve assigned at registration (`dev_…`). */
    var deviceId: String?
        get() = prefs.getString("device_id", null)
        set(value) = prefs.edit { putString("device_id", value) }

    var fcmToken: String?
        get() = prefs.getString("fcm_token", null)
        set(value) = prefs.edit { putString("fcm_token", value) }

    /** What the last successful registration sent, to skip redundant ones. */
    var registeredFingerprint: String?
        get() = prefs.getString("registered_fingerprint", null)
        set(value) = prefs.edit { putString("registered_fingerprint", value) }

    var registeredAt: Long
        get() = prefs.getLong("registered_at", 0)
        set(value) = prefs.edit { putLong("registered_at", value) }

    var lastRegistrationAttempt: Long
        get() = prefs.getLong("registration_attempt_at", 0)
        set(value) = prefs.edit { putLong("registration_attempt_at", value) }

    /**
     * Nerve sends this phone call pushes, as far as the last definite answer
     * said: set by a registration that succeeded, cleared when Nerve said
     * native push is off and with the registration. A failed attempt (Nerve
     * unreachable, a 5xx, not signed in) leaves it as it was.
     */
    var nativeRinging: Boolean
        get() = prefs.getBoolean("native_ringing", false)
        set(value) = prefs.edit { putBoolean("native_ringing", value) }

    /** Human-readable push status for the setup screen. */
    var pushStatus: String?
        get() = prefs.getString("push_status", null)
        set(value) = prefs.edit { putString("push_status", value) }

    /** Firebase client settings fetched from Nerve; used to start Firebase on a cold start. */
    var firebaseSettings: FirebaseSettings?
        get() {
            val projectId = prefs.getString("fcm_project_id", null) ?: return null
            return FirebaseSettings(
                projectId = projectId,
                applicationId = prefs.getString("fcm_app_id", null) ?: return null,
                apiKey = prefs.getString("fcm_api_key", null) ?: return null,
                senderId = prefs.getString("fcm_sender_id", null) ?: return null,
            )
        }
        set(value) = prefs.edit {
            putString("fcm_project_id", value?.projectId)
            putString("fcm_app_id", value?.applicationId)
            putString("fcm_api_key", value?.apiKey)
            putString("fcm_sender_id", value?.senderId)
        }

    fun clearRegistration() = prefs.edit {
        remove("device_id")
        remove("native_ringing")
        remove("registered_fingerprint")
        remove("registered_at")
    }
}

data class FirebaseSettings(
    val projectId: String,
    val applicationId: String,
    val apiKey: String,
    val senderId: String,
)
