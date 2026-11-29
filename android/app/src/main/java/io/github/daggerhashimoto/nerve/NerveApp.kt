package io.github.daggerhashimoto.nerve

import android.app.Application
import io.github.daggerhashimoto.nerve.call.CallNotifications
import io.github.daggerhashimoto.nerve.push.PushRegistrar

class NerveApp : Application() {
    override fun onCreate() {
        super.onCreate()
        CallNotifications.createChannels(this)
        // A push can cold-start the process; Firebase must be up before the
        // messaging service handles it.
        PushRegistrar.startFirebaseFromCache(this)
    }
}
