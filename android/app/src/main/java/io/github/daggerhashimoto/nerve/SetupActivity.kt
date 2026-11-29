package io.github.daggerhashimoto.nerve

import android.Manifest
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import io.github.daggerhashimoto.nerve.call.CallMessage
import io.github.daggerhashimoto.nerve.call.CallRouter
import io.github.daggerhashimoto.nerve.push.PushRegistrar
import java.util.UUID

/**
 * Call setup: the Nerve URL, the permissions ringing needs, push registration,
 * and test rings. Opens on first launch and from the launcher shortcut.
 */
class SetupActivity : ComponentActivity() {
    private lateinit var prefs: Prefs
    private val handler = Handler(Looper.getMainLooper())

    private val notificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { refresh() }
    private val micPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { refresh() }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        prefs.setupSeen = true
        setContentView(R.layout.activity_setup)
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.setup_root)) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }

        val urlField = findViewById<EditText>(R.id.setup_url)
        urlField.setText(prefs.origin.orEmpty())
        findViewById<Button>(R.id.setup_url_save).setOnClickListener { saveUrl(urlField.text.toString()) }

        findViewById<Button>(R.id.setup_notifications_action).setOnClickListener { askNotifications() }
        findViewById<Button>(R.id.setup_fullscreen_action).setOnClickListener {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                openSettings(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:$packageName")))
            }
        }
        findViewById<Button>(R.id.setup_mic_action).setOnClickListener {
            micPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
        findViewById<Button>(R.id.setup_battery_action).setOnClickListener {
            @Suppress("BatteryLife") // A calling app is the intended use of this exemption.
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
            openSettings(intent)
        }
        findViewById<Button>(R.id.setup_push_action).setOnClickListener {
            setPushStatus(getString(R.string.setup_push_registering))
            PushRegistrar.registerNow(this) { refresh() }
        }
        findViewById<Button>(R.id.setup_test_server).setOnClickListener { testViaNerve() }
        findViewById<Button>(R.id.setup_test_local).setOnClickListener { testLocally() }
        findViewById<Button>(R.id.setup_unregister).setOnClickListener {
            PushRegistrar.unregister(this) { refresh() }
        }
        findViewById<Button>(R.id.setup_open).setOnClickListener { openNerve() }
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun saveUrl(input: String) {
        val origin = NerveOrigin.normalize(input)
        val status = findViewById<TextView>(R.id.setup_url_status)
        if (origin == null) {
            status.setText(R.string.setup_url_invalid)
            return
        }
        // A new server: drop the old registration there and start over with a new payload key.
        if (origin != prefs.origin) PushRegistrar.switchOrigin(this, origin)
        findViewById<EditText>(R.id.setup_url).setText(origin)
        status.text = getString(R.string.setup_url_saved)
        openNerve()
    }

    private fun openNerve() {
        if (prefs.origin == null) return
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }

    private fun askNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !prefs.askedNotifications
        ) {
            prefs.askedNotifications = true
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        } else {
            openSettings(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        }
    }

    private fun openSettings(intent: Intent) {
        try {
            startActivity(intent)
        } catch (_: Exception) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
    }

    private fun testViaNerve() {
        val origin = prefs.origin ?: return
        val id = prefs.deviceId
        if (id == null) {
            setPushStatus(getString(R.string.setup_test_not_registered))
            return
        }
        setPushStatus(getString(R.string.setup_test_sending))
        NerveApi.async(origin, "POST", "/api/native/devices/$id/test") { result ->
            if (prefs.origin != origin) return@async
            val res = result.getOrNull()
            setPushStatus(
                when {
                    res == null -> getString(R.string.setup_test_unreachable, result.exceptionOrNull()?.message ?: "")
                    res.ok -> getString(R.string.setup_test_sent)
                    else -> getString(R.string.setup_test_failed, res.error)
                },
            )
            if (res?.body?.optBoolean("removed") == true && prefs.deviceId == id) prefs.clearRegistration()
        }
    }

    /** Ring through the same path a push takes, without Nerve or Firebase. */
    private fun testLocally() {
        setPushStatus(getString(R.string.setup_test_local_soon))
        handler.postDelayed({
            val now = System.currentTimeMillis()
            CallRouter.handle(
                applicationContext,
                CallMessage.Incoming(
                    id = "local_${UUID.randomUUID().toString().replace("-", "").take(16)}",
                    isTest = true,
                    agentId = "nerve",
                    agentName = "Nerve",
                    reason = getString(R.string.setup_test_local_reason),
                    critical = false,
                    createdAt = now,
                    ringUntil = now + 15_000,
                    sentAt = now,
                    answerPath = null,
                    declinePath = null,
                ),
            )
        }, 5_000)
    }

    private fun setPushStatus(text: String) {
        findViewById<TextView>(R.id.setup_push_status).text = text
    }

    private fun refresh() {
        val notificationsOn = NotificationManagerCompat.from(this).areNotificationsEnabled()
        row(R.id.setup_notifications_status, R.id.setup_notifications_action, notificationsOn)

        val fullScreenOn = Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE ||
            getSystemService(NotificationManager::class.java).canUseFullScreenIntent()
        row(R.id.setup_fullscreen_status, R.id.setup_fullscreen_action, fullScreenOn)

        val micOn = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        row(R.id.setup_mic_status, R.id.setup_mic_action, micOn)

        val batteryOn = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        row(R.id.setup_battery_status, R.id.setup_battery_action, batteryOn, okText = R.string.setup_unrestricted, offText = R.string.setup_optimized)

        setPushStatus(prefs.pushStatus ?: getString(R.string.setup_push_unknown))
        val registered = prefs.deviceId != null
        findViewById<View>(R.id.setup_test_server).isEnabled = registered
        findViewById<View>(R.id.setup_unregister).isEnabled = registered
        findViewById<View>(R.id.setup_open).isEnabled = prefs.origin != null
    }

    private fun row(
        statusId: Int,
        actionId: Int,
        ok: Boolean,
        okText: Int = R.string.setup_allowed,
        offText: Int = R.string.setup_not_allowed,
    ) {
        findViewById<TextView>(statusId).setText(if (ok) okText else offText)
        findViewById<View>(actionId).visibility = if (ok) View.GONE else View.VISIBLE
    }
}
