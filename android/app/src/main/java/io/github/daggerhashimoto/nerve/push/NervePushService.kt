package io.github.daggerhashimoto.nerve.push

import android.os.Handler
import android.os.Looper
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import io.github.daggerhashimoto.nerve.Prefs
import io.github.daggerhashimoto.nerve.call.CallMessage
import io.github.daggerhashimoto.nerve.call.CallRouter

/** Receives Nerve's FCM data messages and hands calls to [CallRouter]. */
class NervePushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        Prefs(this).fcmToken = token
        // Re-registers with the new token, unless the operator unregistered this phone.
        Handler(Looper.getMainLooper()).post { PushRegistrar.refresh(applicationContext, force = true) }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val prefs = Prefs(this)
        val call = CallMessage.open(message.data, prefs.deviceId, prefs.payloadKey) ?: return
        // Unregistered, but Nerve wasn't told yet: don't ring. Ends still stop a ring.
        if (call is CallMessage.Incoming && prefs.pushOptedOut) return
        // A high-priority message lets the app start its ringing service from
        // the background; do it now, inside this callback.
        CallRouter.handle(applicationContext, call)
    }
}
