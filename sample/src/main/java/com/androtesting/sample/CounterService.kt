package com.androtesting.sample

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper

/**
 * Counts seconds in the background, like a step counter counts steps: the count only grows
 * while this service is really running. Used to test apps that stay on a phone after a test.
 */
class CounterService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private val tick = object : Runnable {
        override fun run() {
            val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            prefs.edit().putInt(KEY, prefs.getInt(KEY, 0) + 1).apply()
            handler.postDelayed(this, 1000)
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("counter", "Counter", NotificationManager.IMPORTANCE_LOW))
        val n = Notification.Builder(this, "counter")
            .setContentTitle("AndroTesting Sample").setContentText("Counting in the background")
            .setSmallIcon(android.R.drawable.ic_menu_recent_history).build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(1, n)
        handler.removeCallbacks(tick)
        handler.postDelayed(tick, 1000)
        return START_STICKY
    }

    override fun onDestroy() {
        handler.removeCallbacks(tick)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val PREFS = "counter"
        const val KEY = "seconds"
        fun count(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getInt(KEY, 0)
    }
}
