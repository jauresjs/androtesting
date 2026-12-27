package com.androtesting.host.notify

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import com.androtesting.host.MainActivity
import com.androtesting.host.R
import com.androtesting.host.net.HostStatus

/**
 * All notifications the host app shows:
 * - the ongoing service status, on a QUIET channel: Android requires a foreground service to
 *   show a notification, but IMPORTANCE_MIN keeps it out of the status bar and parked at the
 *   bottom of the shade, so the app blends in while it waits.
 * - the branded reconnect pre-prompt that explains Android's own "allow wireless debugging"
 *   dialog *before* it appears (the transparency we want - the opposite of the malware playbook).
 *   It lives on its own loud channel so it still pops as a heads-up when it matters.
 */
object Notifications {

    const val CHANNEL_STATUS = "host_status_quiet"
    const val CHANNEL_PROMPT = "host_prompts"

    /** The channel the first releases used; deleted so upgrades get the quiet one. */
    private const val LEGACY_CHANNEL = "host_status"

    const val ID_FOREGROUND = 1
    const val ID_RECONNECT = 2

    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.deleteNotificationChannel(LEGACY_CHANNEL)
        if (manager.getNotificationChannel(CHANNEL_STATUS) == null) {
            // MIN: no status-bar icon, no sound, parked at the bottom of the shade.
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_STATUS,
                    context.getString(R.string.notif_channel_name),
                    NotificationManager.IMPORTANCE_MIN,
                )
            )
        }
        if (manager.getNotificationChannel(CHANNEL_PROMPT) == null) {
            // High: the reconnect explanation has to be seen before Android's own dialog appears.
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_PROMPT,
                    context.getString(R.string.notif_prompt_channel_name),
                    NotificationManager.IMPORTANCE_HIGH,
                )
            )
        }
    }

    private fun openAppIntent(context: Context): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(
            context, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /**
     * The ongoing status the foreground service is started with: quiet and out of the way.
     * When everything is fine it says so in the host's words; trouble keeps the specific status.
     */
    fun foreground(context: Context, status: HostStatus): Notification {
        val healthy = status == HostStatus.READY || status == HostStatus.TESTING
        val text = context.getString(if (healthy) R.string.notif_healthy else status.text)
        return NotificationCompat.Builder(context, CHANNEL_STATUS)
            .setSmallIcon(R.drawable.ic_stat_host)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openAppIntent(context))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
            .build()
    }

    /**
     * Branded heads-up shown when we're on a (likely new) Wi-Fi but the privileged
     * service hasn't come back: it tells the host, in our words, what Android is about
     * to ask and why - then tapping it opens the app to trigger the system dialog.
     */
    fun reconnectPrompt(context: Context): Notification =
        NotificationCompat.Builder(context, CHANNEL_PROMPT)
            .setSmallIcon(R.drawable.ic_stat_host)
            .setContentTitle(context.getString(R.string.notif_reconnect_title))
            .setContentText(context.getString(R.string.notif_reconnect_text))
            .setStyle(
                NotificationCompat.BigTextStyle()
                    .bigText(context.getString(R.string.notif_reconnect_text)),
            )
            .setContentIntent(openAppIntent(context))
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
}