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
 * All notifications the host app shows: the ongoing "online" status the foreground
 * service requires, and the branded reconnect pre-prompt that explains Android's own
 * "allow wireless debugging" dialog *before* it appears (the transparency we want —
 * the opposite of the malware playbook).
 */
object Notifications {

    const val CHANNEL_STATUS = "host_status"

    const val ID_FOREGROUND = 1
    const val ID_RECONNECT = 2

    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        val existing = manager.getNotificationChannel(CHANNEL_STATUS)
        if (existing == null) {
            val channel = NotificationChannel(
                CHANNEL_STATUS,
                context.getString(R.string.notif_channel_name),
                NotificationManager.IMPORTANCE_DEFAULT,
            )
            manager.createNotificationChannel(channel)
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

    /** The ongoing status the foreground service is started with. */
    fun foreground(context: Context, status: HostStatus): Notification =
        NotificationCompat.Builder(context, CHANNEL_STATUS)
            .setSmallIcon(R.drawable.ic_stat_host)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(context.getString(status.text))
            .setStyle(NotificationCompat.BigTextStyle().bigText(context.getString(status.text)))
            .setContentIntent(openAppIntent(context))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()

    /**
     * Branded heads-up shown when we're on a (likely new) Wi-Fi but the privileged
     * service hasn't come back: it tells the host, in our words, what Android is about
     * to ask and why — then tapping it opens the app to trigger the system dialog.
     */
    fun reconnectPrompt(context: Context): Notification =
        NotificationCompat.Builder(context, CHANNEL_STATUS)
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
