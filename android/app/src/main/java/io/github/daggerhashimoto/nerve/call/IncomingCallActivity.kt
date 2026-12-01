package io.github.daggerhashimoto.nerve.call

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import io.github.daggerhashimoto.nerve.MainActivity
import io.github.daggerhashimoto.nerve.R

/**
 * The full-screen incoming-call screen, shown over the lock screen.
 *
 * Answer asks the operator to unlock (the WebView is the whole Nerve console,
 * so it never shows over the keyguard), then opens the web call through the
 * deep link. Decline stops the ring and tells Nerve.
 */
class IncomingCallActivity : ComponentActivity() {
    companion object {
        private const val EXTRA_MESSAGE = "message"
        private const val EXTRA_DEADLINE = "deadline"
        private const val EXTRA_ANSWER = "answer"

        fun intent(context: Context, message: CallMessage.Incoming, deadline: Long, answer: Boolean): Intent =
            Intent(context, IncomingCallActivity::class.java)
                // Extras don't count toward a PendingIntent's identity; this does.
                .setIdentifier(CallNotifications.intentIdentity(message.id))
                .putExtra(EXTRA_MESSAGE, message.toJson())
                .putExtra(EXTRA_DEADLINE, deadline)
                .putExtra(EXTRA_ANSWER, answer)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }

    private val handler = Handler(Looper.getMainLooper())
    private var message: CallMessage.Incoming? = null
    private var deadline = 0L
    private var answering = false
    private val onRingingChanged: () -> Unit = {
        if (!answering && CallState.ringingId != message?.id) finish()
    }
    private val closeAtDeadline = Runnable { if (!answering) finish() }

    private lateinit var status: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(R.layout.activity_incoming_call)
        val root = findViewById<View>(R.id.call_root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        status = findViewById(R.id.call_status)
        findViewById<View>(R.id.call_answer).setOnClickListener { answer() }
        findViewById<View>(R.id.call_decline).setOnClickListener { decline() }
        bind(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        bind(intent)
    }

    override fun onStart() {
        super.onStart()
        CallState.addListener(onRingingChanged)
        onRingingChanged()
    }

    override fun onStop() {
        CallState.removeListener(onRingingChanged)
        super.onStop()
    }

    override fun onDestroy() {
        handler.removeCallbacks(closeAtDeadline)
        super.onDestroy()
    }

    private fun bind(intent: Intent) {
        val parsed = intent.getStringExtra(EXTRA_MESSAGE)?.let(CallMessage::parse) as? CallMessage.Incoming
        if (parsed == null || (!answering && CallState.ringingId != parsed.id)) {
            // The call already ended (or this is a stale notification tap).
            finish()
            return
        }
        message = parsed
        findViewById<TextView>(R.id.call_name).text = parsed.agentName
        findViewById<TextView>(R.id.call_label).setText(
            if (parsed.critical) R.string.incoming_call_urgent else R.string.incoming_call_label,
        )
        findViewById<TextView>(R.id.call_reason).apply {
            text = parsed.reason
            visibility = if (parsed.reason.isBlank()) View.GONE else View.VISIBLE
        }
        status.text = ""
        handler.removeCallbacks(closeAtDeadline)
        deadline = intent.getLongExtra(EXTRA_DEADLINE, 0)
        handler.postDelayed(closeAtDeadline, (deadline - System.currentTimeMillis()).coerceAtLeast(0))
        if (intent.getBooleanExtra(EXTRA_ANSWER, false)) answer()
    }

    private fun answer() {
        val call = message ?: return
        if (answering) return
        answering = true
        IncomingCallService.silence(this)
        val keyguard = getSystemService(KeyguardManager::class.java)
        if (!keyguard.isKeyguardLocked) {
            handOff(call)
            return
        }
        status.setText(R.string.incoming_call_unlock)
        keyguard.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = handOff(call)
            override fun onDismissCancelled() = unlockFailed()
            override fun onDismissError() = unlockFailed()
        })
    }

    private fun unlockFailed() {
        answering = false
        status.setText(R.string.incoming_call_unlock_cancelled)
        if (CallState.ringingId == message?.id) IncomingCallService.resume(this) else finish()
    }

    private fun handOff(call: CallMessage.Incoming) {
        // Unlocking takes a while: the call may have timed out, been cancelled or
        // been answered elsewhere meanwhile. Don't open the answer link of a call
        // that no longer rings.
        if (!CallGuards.canAnswer(CallState.ringingId, call.id, deadline, System.currentTimeMillis())) {
            answering = false
            Toast.makeText(this, R.string.incoming_call_gone, Toast.LENGTH_LONG).show()
            finish()
            return
        }
        IncomingCallService.answered(this, call.id)
        startActivity(MainActivity.openPathIntent(this, call.answerPath ?: "/"))
        finish()
    }

    private fun decline() {
        val call = message ?: return finish()
        IncomingCallService.decline(this, call)
        finish()
    }
}
