package io.github.daggerhashimoto.nerve.push

import android.content.Context
import android.os.Build
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import io.github.daggerhashimoto.nerve.BuildConfig
import io.github.daggerhashimoto.nerve.FirebaseSettings
import io.github.daggerhashimoto.nerve.NerveApi
import io.github.daggerhashimoto.nerve.Prefs
import org.json.JSONObject

/**
 * Registers this phone with Nerve for call pushes:
 *
 * 1. `GET /api/native/config` (session cookie) → Firebase client settings;
 * 2. start Firebase in code with them, get the FCM token;
 * 3. `POST /api/native/devices` with the token and this install's payload key.
 *
 * Runs on every Nerve page load (throttled), on token rotation, and from the
 * setup screen. All entry points are main-thread.
 */
object PushRegistrar {
    private const val REREGISTER_AFTER_MS = 24 * 60 * 60 * 1000L
    private const val MIN_ATTEMPT_GAP_MS = 5 * 60 * 1000L

    private fun options(settings: FirebaseSettings): FirebaseOptions = FirebaseOptions.Builder()
        .setProjectId(settings.projectId)
        .setApplicationId(settings.applicationId)
        .setApiKey(settings.apiKey)
        .setGcmSenderId(settings.senderId)
        .build()

    private fun sameOptions(a: FirebaseOptions, b: FirebaseOptions): Boolean =
        a.projectId == b.projectId && a.applicationId == b.applicationId &&
            a.apiKey == b.apiKey && a.gcmSenderId == b.gcmSenderId

    fun firebaseReady(context: Context): Boolean =
        FirebaseApp.getApps(context).any { it.name == FirebaseApp.DEFAULT_APP_NAME }

    /** Start Firebase from the settings cached at the last registration. */
    fun startFirebaseFromCache(context: Context): Boolean {
        val settings = Prefs(context).firebaseSettings ?: return false
        return startFirebase(context, settings)
    }

    /** Start (or restart, if the project changed) the default Firebase app. */
    fun startFirebase(context: Context, settings: FirebaseSettings): Boolean {
        val wanted = options(settings)
        FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }?.let { existing ->
            if (sameOptions(existing.options, wanted)) return true
            existing.delete()
        }
        return try {
            FirebaseApp.initializeApp(context.applicationContext, wanted)
            FirebaseMessaging.getInstance().isAutoInitEnabled = true
            true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Make sure this phone is registered. Without [force], skips work done in
     * the last few minutes and re-sends an unchanged registration only daily.
     */
    fun refresh(context: Context, force: Boolean = false, done: ((String) -> Unit)? = null) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        val origin = prefs.origin ?: return report(prefs, "Set the Nerve URL first.", done)
        val now = System.currentTimeMillis()
        if (!force && now - prefs.lastRegistrationAttempt < MIN_ATTEMPT_GAP_MS) {
            done?.invoke(prefs.pushStatus.orEmpty())
            return
        }
        prefs.lastRegistrationAttempt = now
        if (NerveApi.sessionCookie(origin) == null) {
            return report(prefs, "Not signed in. Open Nerve and log in.", done)
        }

        NerveApi.async(origin, "GET", "/api/native/config") { result ->
            val res = result.getOrElse {
                return@async report(prefs, "Can't reach Nerve (${it.message}). Is Tailscale on?", done)
            }
            val body = res.body
            when {
                res.code == 401 -> report(prefs, "Not signed in. Open Nerve and log in.", done)
                res.code == 404 -> report(prefs, "This Nerve has no native call support yet. Update Nerve.", done)
                !res.ok || body == null -> report(prefs, "Nerve said: ${res.error}", done)
                !body.optBoolean("enabled") -> report(
                    prefs,
                    body.optString("reason").ifBlank { "Native push is off on the Nerve server." },
                    done,
                )
                else -> {
                    val fcm = body.optJSONObject("fcm")
                        ?: return@async report(prefs, "Nerve sent no Firebase settings.", done)
                    val settings = FirebaseSettings(
                        projectId = fcm.optString("projectId"),
                        applicationId = fcm.optString("applicationId"),
                        apiKey = fcm.optString("apiKey"),
                        senderId = fcm.optString("senderId"),
                    )
                    prefs.firebaseSettings = settings
                    if (!startFirebase(app, settings)) {
                        return@async report(prefs, "Could not start Firebase with Nerve's settings.", done)
                    }
                    fetchTokenAndRegister(app, origin, force, done)
                }
            }
        }
    }

    private fun fetchTokenAndRegister(app: Context, origin: String, force: Boolean, done: ((String) -> Unit)?) {
        val prefs = Prefs(app)
        FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
            // `task.result` throws on a failed task, so check success first.
            val token = if (task.isSuccessful) task.result else null
            if (token.isNullOrBlank()) {
                return@addOnCompleteListener report(
                    prefs,
                    "Firebase gave no push token (${task.exception?.message ?: "unknown"}). Is Google Play services up to date?",
                    done,
                )
            }
            prefs.fcmToken = token
            register(app, origin, token, force, done)
        }
    }

    private fun register(app: Context, origin: String, token: String, force: Boolean, done: ((String) -> Unit)?) {
        val prefs = Prefs(app)
        val now = System.currentTimeMillis()
        val fingerprint = listOf(origin, token, prefs.installationId, BuildConfig.VERSION_NAME).joinToString("|")
        if (!force && prefs.deviceId != null && fingerprint == prefs.registeredFingerprint &&
            now - prefs.registeredAt < REREGISTER_AFTER_MS
        ) {
            return report(prefs, registeredStatus(), done)
        }

        val body = JSONObject()
            .put("installationId", prefs.installationId)
            .put("platform", "android")
            .put("provider", "fcm")
            .put("token", token)
            .put("key", prefs.payloadKeyBase64)
            .put("name", deviceName())
            .put("appVersion", BuildConfig.VERSION_NAME)
        NerveApi.async(origin, "POST", "/api/native/devices", body) { result ->
            val res = result.getOrElse {
                return@async report(prefs, "Can't reach Nerve (${it.message}). Is Tailscale on?", done)
            }
            val id = res.body?.optJSONObject("device")?.optString("id")
            if (!res.ok || id.isNullOrBlank()) {
                return@async report(prefs, "Registration failed: ${res.error}", done)
            }
            prefs.deviceId = id
            prefs.registeredFingerprint = fingerprint
            prefs.registeredAt = System.currentTimeMillis()
            report(prefs, registeredStatus(), done)
        }
    }

    /** Remove this phone from Nerve; calls stop ringing it. */
    fun unregister(context: Context, done: (String) -> Unit) {
        val prefs = Prefs(context)
        val origin = prefs.origin
        val id = prefs.deviceId
        if (origin == null || id == null) {
            prefs.clearRegistration()
            return report(prefs, "Not registered.", done)
        }
        NerveApi.async(origin, "DELETE", "/api/native/devices/$id") { result ->
            val res = result.getOrNull()
            if (res?.ok == true) {
                prefs.clearRegistration()
                report(prefs, "Unregistered. This phone won't ring for calls.", done)
            } else {
                report(prefs, "Could not unregister: ${res?.error ?: result.exceptionOrNull()?.message}", done)
            }
        }
    }

    private fun registeredStatus() = "Registered. Calls ring this phone."

    private fun report(prefs: Prefs, status: String, done: ((String) -> Unit)?) {
        prefs.pushStatus = status
        done?.invoke(status)
    }

    fun deviceName(): String {
        val manufacturer = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
        val model = Build.MODEL
        val name = if (model.startsWith(manufacturer, ignoreCase = true)) model else "$manufacturer $model"
        return name.take(80)
    }
}
