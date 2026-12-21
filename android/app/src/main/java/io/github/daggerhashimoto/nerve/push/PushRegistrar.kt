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
import java.util.Base64

/**
 * Registers this phone with Nerve for call pushes:
 *
 * 1. `GET /api/native/config` → Firebase client settings;
 * 2. start Firebase in code with them, get the FCM token;
 * 3. `POST /api/native/devices` with the token and this install's payload key.
 *
 * Requests carry the WebView's session cookie when there is one. With
 * `NERVE_AUTH=false` Nerve needs none, so registration doesn't wait for a
 * cookie; with auth on, Nerve answers 401 and the status says to log in.
 *
 * Runs on every Nerve page load (throttled), on token rotation, and from the
 * setup screen. Unregister is remembered: only the setup screen's Register
 * starts registering again. All entry points are main-thread.
 */
object PushRegistrar {
    const val STATUS_NOT_SIGNED_IN = "Not signed in. Open Nerve and log in."
    private const val STATUS_OPTED_OUT = "Unregistered. This phone won't ring for calls. Tap Register to turn calls back on."
    private const val STATUS_REGISTERED = "Registered. Calls ring this phone."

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
     * Make sure this phone is registered, unless the operator unregistered it.
     * Without [force], skips work done in the last few minutes and re-sends an
     * unchanged registration only daily. Token rotation passes [force].
     */
    fun refresh(context: Context, force: Boolean = false, done: ((String) -> Unit)? = null) =
        start(context, force = force, explicit = false, done = done)

    /** The setup screen's Register: clears an earlier Unregister and registers now. */
    fun registerNow(context: Context, done: (String) -> Unit) {
        Prefs(context).pushOptedOut = false
        start(context, force = true, explicit = true, done = done)
    }

    private fun start(context: Context, force: Boolean, explicit: Boolean, done: ((String) -> Unit)?) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        val origin = prefs.origin ?: return report(prefs, "Set the Nerve URL first.", done)
        val now = System.currentTimeMillis()
        when (RegistrationRules.start(prefs.pushOptedOut, explicit, force, prefs.lastRegistrationAttempt, now)) {
            RegistrationRules.Start.OPTED_OUT -> {
                retryUnregister(app, origin)
                return report(prefs, STATUS_OPTED_OUT, done)
            }
            RegistrationRules.Start.THROTTLED -> {
                done?.invoke(prefs.pushStatus.orEmpty())
                return
            }
            RegistrationRules.Start.RUN -> Unit
        }

        NerveApi.async(origin, "GET", "/api/native/config") { result ->
            if (!RegistrationRules.isCurrent(origin, prefs.origin)) return@async stale(prefs, done)
            val res = result.getOrElse {
                return@async report(prefs, "Can't reach Nerve (${it.message}). Is Tailscale on?", done)
            }
            // Not throttled: the login page loads this, and the login comes next.
            // A 401 clears the attempt stamp: a forced refresh that 401'd inside
            // the last accepted attempt's window must not hold back the automatic
            // retry after login. Any other answer accepted the session, and
            // automatic attempts wait from here.
            val attempt = RegistrationRules.attemptAfter(res.code, System.currentTimeMillis())
            prefs.lastRegistrationAttempt = attempt.stamp
            if (attempt.needsSignIn) return@async report(prefs, STATUS_NOT_SIGNED_IN, done)
            val body = res.body
            when {
                res.code == 404 -> {
                    prefs.nativeRinging = false
                    report(prefs, "This Nerve has no native call support yet. Update Nerve.", done)
                }
                !res.ok || body == null -> report(prefs, "Nerve said: ${res.error}", done)
                !body.optBoolean("enabled") -> {
                    prefs.nativeRinging = false
                    report(
                        prefs,
                        body.optString("reason").ifBlank { "Native push is off on the Nerve server." },
                        done,
                    )
                }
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
            if (!RegistrationRules.isCurrent(origin, prefs.origin)) return@addOnCompleteListener stale(prefs, done)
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
            if (prefs.pushOptedOut) return@addOnCompleteListener report(prefs, STATUS_OPTED_OUT, done)
            register(app, origin, token, force, done)
        }
    }

    private fun register(app: Context, origin: String, token: String, force: Boolean, done: ((String) -> Unit)?) {
        val prefs = Prefs(app)
        val now = System.currentTimeMillis()
        // Read the key once: the body and the digest must describe the same key.
        val keyBytes = prefs.payloadKey
        val key = Base64.getEncoder().encodeToString(keyBytes)
        val keyDigest = RegistrationRules.keyDigest(keyBytes)
        val fingerprint = RegistrationRules.fingerprint(origin, token, prefs.installationId, BuildConfig.VERSION_NAME, keyDigest)
        if (RegistrationRules.isFresh(force, prefs.deviceId, fingerprint, prefs.registeredFingerprint, prefs.registeredAt, now)) {
            prefs.nativeRinging = true
            return report(prefs, STATUS_REGISTERED, done)
        }

        val body = JSONObject()
            .put("installationId", prefs.installationId)
            .put("platform", "android")
            .put("provider", "fcm")
            .put("token", token)
            .put("key", key)
            .put("name", deviceName())
            .put("appVersion", BuildConfig.VERSION_NAME)
        NerveApi.async(origin, "POST", "/api/native/devices", body) { result ->
            // The operator switched servers meanwhile (even A → B → A, which rotates
            // the payload key): this registration describes a key the phone no longer has.
            val current = RegistrationRules.keyDigest(prefs.payloadKey)
            if (!RegistrationRules.isCurrentRegistration(origin, prefs.origin, keyDigest, current)) {
                return@async stale(prefs, done)
            }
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
            prefs.nativeRinging = true
            if (prefs.pushOptedOut) {
                // Unregister was tapped while this registration was in flight.
                retryUnregister(app, origin)
                return@async report(prefs, STATUS_OPTED_OUT, done)
            }
            report(prefs, STATUS_REGISTERED, done)
        }
    }

    /**
     * Remove this phone from Nerve; calls stop ringing it. The choice is kept
     * even if Nerve can't be reached: the phone ignores calls, and the next
     * page load tells Nerve again.
     */
    fun unregister(context: Context, done: (String) -> Unit) {
        val prefs = Prefs(context)
        prefs.pushOptedOut = true
        val origin = prefs.origin
        val id = prefs.deviceId
        if (origin == null || id == null) {
            prefs.clearRegistration()
            return report(prefs, STATUS_OPTED_OUT, done)
        }
        NerveApi.async(origin, "DELETE", "/api/native/devices/$id") { result ->
            if (!RegistrationRules.isCurrent(origin, prefs.origin)) return@async stale(prefs, done)
            val res = result.getOrNull()
            if (res?.ok == true) {
                if (prefs.deviceId == id) prefs.clearRegistration()
                report(prefs, STATUS_OPTED_OUT, done)
            } else {
                report(
                    prefs,
                    "Unregistered here, but Nerve wasn't told (${res?.error ?: result.exceptionOrNull()?.message}). " +
                        "This phone ignores calls; Nerve is told the next time the app opens.",
                    done,
                )
            }
        }
    }

    /** Opted out but Nerve may still have the device (an earlier DELETE failed): tell it again. */
    private fun retryUnregister(app: Context, origin: String) {
        val prefs = Prefs(app)
        val id = prefs.deviceId ?: return
        NerveApi.async(origin, "DELETE", "/api/native/devices/$id") { result ->
            if (!RegistrationRules.isCurrent(origin, prefs.origin)) return@async
            if (result.getOrNull()?.ok == true && prefs.pushOptedOut && prefs.deviceId == id) prefs.clearRegistration()
        }
    }

    /**
     * The operator signed out inside the WebView. Delete this device from Nerve
     * while the session cookie is still valid, clear local registration state,
     * and rotate the payload key so any push already in flight cannot be opened.
     * Does not set `pushOptedOut`, so signing back in registers automatically.
     */
    fun signOut(context: Context, done: (() -> Unit)? = null) {
        val app = context.applicationContext
        val prefs = Prefs(app)
        val origin = prefs.origin
        val id = prefs.deviceId
        prefs.clearRegistration()
        prefs.rotatePayloadKey()
        prefs.lastRegistrationAttempt = 0
        prefs.pushStatus = STATUS_NOT_SIGNED_IN
        if (origin == null || id == null) {
            done?.invoke()
            return
        }
        NerveApi.async(origin, "DELETE", "/api/native/devices/$id") { _ ->
            done?.invoke()
        }
    }

    /**
     * The Nerve URL changed. Forget the registration with the old server and
     * tell it so (best effort, with that server's own cookie), and start over
     * with a new payload key, so pushes the old server still sends can't be
     * opened. An Unregister stays in force.
     */
    fun switchOrigin(context: Context, newOrigin: String) {
        val prefs = Prefs(context)
        val oldOrigin = prefs.origin
        if (oldOrigin == newOrigin) return
        val oldId = prefs.deviceId
        prefs.origin = newOrigin
        prefs.clearRegistration()
        prefs.rotatePayloadKey()
        prefs.lastRegistrationAttempt = 0
        prefs.pushStatus = null
        if (oldOrigin != null && oldId != null) {
            NerveApi.async(oldOrigin, "DELETE", "/api/native/devices/$oldId") { _ ->
                // Best effort: if the old server can't be reached it keeps a device whose
                // pushes this phone can no longer open, and drops it when FCM rejects the token.
            }
        }
    }

    /**
     * This phone rings for Nerve's calls itself. Only a definite answer changes
     * it: a registration that succeeded turns it on; Nerve saying native push is
     * off (or unsupported), Unregister, or a new Nerve URL turns it off. A failed
     * attempt (Nerve unreachable, a 5xx, not signed in) keeps the last value,
     * while the status text shows the error. When it is off the page rings with
     * its own ringtone.
     */
    fun ringsCalls(context: Context): Boolean {
        val prefs = Prefs(context)
        return !prefs.pushOptedOut && prefs.deviceId != null && prefs.nativeRinging
    }

    /** A late answer for an origin that is no longer configured: change nothing. */
    private fun stale(prefs: Prefs, done: ((String) -> Unit)?) {
        done?.invoke(prefs.pushStatus.orEmpty())
    }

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
