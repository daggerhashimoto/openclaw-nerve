package io.github.daggerhashimoto.nerve.call

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import io.github.daggerhashimoto.nerve.MainActivity
import io.github.daggerhashimoto.nerve.R

/** Notification channels and builders for ringing, ongoing and missed calls. */
object CallNotifications {
    const val CHANNEL_INCOMING = "calls_incoming"
    const val CHANNEL_INCOMING_FALLBACK = "calls_incoming_sound"
    const val CHANNEL_ONGOING = "calls_ongoing"
    const val CHANNEL_MISSED = "calls_missed"

    const val ID_INCOMING = 1001
    const val ID_ONGOING = 1002
    const val ID_CHECKING = 1003

    // A separate id per ring path: finishing a call cancels only its own
    // notification, so it can't clear the other path's call and actions.
    const val ID_INCOMING_FALLBACK = 1004
    private const val ID_MISSED_BASE = 2000

    private const val REQ_FULL_SCREEN = 1
    private const val REQ_ANSWER = 2
    private const val REQ_DECLINE = 3
    private const val REQ_OPEN = 4
    private const val REQ_HANG_UP = 5

    private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    /**
     * What tells one call's ring PendingIntents from another's. A PendingIntent
     * is matched on request code, component, action, data and identifier, never
     * on extras, so with FLAG_UPDATE_CURRENT a second call's Answer or Decline
     * would rewrite the first call's extras (and its decline path). Callers set
     * this as the Intent identifier; the same call keeps the same identity, so a
     * rebuild still updates its own PendingIntent.
     */
    fun intentIdentity(callId: String): String = "call:$callId"

    fun createChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val ringtoneAttributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        manager.createNotificationChannels(
            listOf(
                // The ringing service plays the ringtone itself, so this channel is silent.
                NotificationChannel(CHANNEL_INCOMING, context.getString(R.string.channel_incoming), NotificationManager.IMPORTANCE_HIGH).apply {
                    description = context.getString(R.string.channel_incoming_description)
                    setSound(null, null)
                    enableVibration(false)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                },
                // Used only when Android refuses the ringing service: the channel rings instead.
                NotificationChannel(CHANNEL_INCOMING_FALLBACK, context.getString(R.string.channel_incoming_fallback), NotificationManager.IMPORTANCE_HIGH).apply {
                    description = context.getString(R.string.channel_incoming_fallback_description)
                    setSound(Settings.System.DEFAULT_RINGTONE_URI, ringtoneAttributes)
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 900, 600, 900, 1400)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                },
                NotificationChannel(CHANNEL_ONGOING, context.getString(R.string.channel_ongoing), NotificationManager.IMPORTANCE_LOW).apply {
                    description = context.getString(R.string.channel_ongoing_description)
                    setSound(null, null)
                },
                NotificationChannel(CHANNEL_MISSED, context.getString(R.string.channel_missed), NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = context.getString(R.string.channel_missed_description)
                },
            ),
        )
    }

    private fun caller(message: CallMessage.Incoming): Person =
        Person.Builder().setName(message.agentName).setKey("agent:${message.agentId}").setImportant(true).build()

    /** The ringing notification: CallStyle with Answer/Decline and a full-screen intent. */
    fun incoming(context: Context, message: CallMessage.Incoming, deadline: Long, fallback: Boolean = false): Notification {
        val fullScreen = PendingIntent.getActivity(
            context, REQ_FULL_SCREEN, IncomingCallActivity.intent(context, message, deadline, answer = false), FLAGS,
        )
        val answer = PendingIntent.getActivity(
            context, REQ_ANSWER, IncomingCallActivity.intent(context, message, deadline, answer = true), FLAGS,
        )
        val decline = PendingIntent.getService(
            context, REQ_DECLINE, IncomingCallService.declineIntent(context, message), FLAGS,
        )
        val person = caller(message)
        val builder = NotificationCompat.Builder(context, if (fallback) CHANNEL_INCOMING_FALLBACK else CHANNEL_INCOMING)
            .setSmallIcon(R.drawable.ic_stat_nerve)
            .setContentTitle(message.agentName)
            .setContentText(message.reason.ifBlank { context.getString(R.string.incoming_call_generic) })
            .setSubText(context.getString(if (message.critical) R.string.incoming_call_urgent else R.string.incoming_call_label))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(false)
            .setContentIntent(fullScreen)
            .setFullScreenIntent(fullScreen, true)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(person, decline, answer))
            .addPerson(person)
            .setTimeoutAfter((deadline - System.currentTimeMillis()).coerceAtLeast(1_000))
        val notification = builder.build()
        if (fallback) notification.flags = notification.flags or Notification.FLAG_INSISTENT
        return notification
    }

    /** The notification id a ring posts under: the service's own or the fallback's. */
    fun incomingId(fallback: Boolean): Int = if (fallback) ID_INCOMING_FALLBACK else ID_INCOMING

    /** Ring without the service: an insistent notification on the sounding channel. */
    fun showFallback(context: Context, message: CallMessage.Incoming, deadline: Long) {
        notify(context, incomingId(fallback = true), incoming(context, message, deadline, fallback = true))
    }

    fun cancelIncoming(context: Context) {
        NotificationManagerCompat.from(context).cancel(incomingId(fallback = false))
    }

    fun cancelFallback(context: Context) {
        NotificationManagerCompat.from(context).cancel(incomingId(fallback = true))
    }

    /** Stop both ring paths; the service is unreachable and can't say which one rang. */
    fun cancelAllIncoming(context: Context) {
        cancelIncoming(context)
        cancelFallback(context)
    }

    /**
     * A silent placeholder for a foreground service that has to promote but has
     * nothing to show (a ring that ended before it started). Removed at once.
     */
    fun checking(context: Context): Notification =
        NotificationCompat.Builder(context, CHANNEL_ONGOING)
            .setSmallIcon(R.drawable.ic_stat_nerve)
            .setContentTitle(context.getString(R.string.call_checking))
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setSilent(true)
            .build()

    /** The in-call notification while the web call holds the microphone. */
    fun ongoing(context: Context): Notification {
        val open = PendingIntent.getActivity(
            context, REQ_OPEN, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), FLAGS,
        )
        val hangUp = PendingIntent.getService(context, REQ_HANG_UP, OngoingCallService.hangUpIntent(context), FLAGS)
        val person = Person.Builder().setName(context.getString(R.string.ongoing_call_title)).setImportant(true).build()
        return NotificationCompat.Builder(context, CHANNEL_ONGOING)
            .setSmallIcon(R.drawable.ic_stat_nerve)
            .setContentTitle(context.getString(R.string.ongoing_call_title))
            .setContentText(context.getString(R.string.ongoing_call_text))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setUsesChronometer(true)
            .setWhen(System.currentTimeMillis())
            .setContentIntent(open)
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(person, hangUp))
            .build()
    }

    fun showMissed(context: Context, callId: String, agentName: String, reason: String?) {
        val open = PendingIntent.getActivity(
            context, REQ_OPEN, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), FLAGS,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_MISSED)
            .setSmallIcon(R.drawable.ic_stat_nerve)
            .setContentTitle(context.getString(R.string.missed_call_title, agentName))
            .setContentText(reason?.ifBlank { null } ?: context.getString(R.string.missed_call_text))
            .setStyle(NotificationCompat.BigTextStyle().bigText(reason?.ifBlank { null } ?: context.getString(R.string.missed_call_text)))
            .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
            .setAutoCancel(true)
            .setContentIntent(open)
            .build()
        notify(context, ID_MISSED_BASE + (callId.hashCode() and 0x3ff), notification)
    }

    private fun notify(context: Context, id: Int, notification: Notification) {
        val manager = NotificationManagerCompat.from(context)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !manager.areNotificationsEnabled()) return
        try {
            manager.notify(id, notification)
        } catch (_: SecurityException) {
            // Notification permission revoked between the check and the post.
        }
    }
}
