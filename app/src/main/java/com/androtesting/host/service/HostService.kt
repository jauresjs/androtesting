package com.androtesting.host.service

import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import com.androtesting.host.display.DisplayDebugReceiver
import com.androtesting.host.display.TestAvailability
import com.androtesting.host.net.JobWorker
import com.androtesting.host.net.NetworkMonitor
import com.androtesting.host.net.ReconnectController
import com.androtesting.host.notify.Notifications
import com.androtesting.host.runner.TestRunner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import com.androtesting.host.helper.Helper
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

/**
 * The always-on heart of the host app. It runs as a foreground service so the OS
 * keeps it alive, runs tests from our server via [JobWorker], shows the host what the
 * phone is doing, and drives the Wi-Fi reconnect after a reboot via [NetworkMonitor] +
 * [ReconnectController].
 *
 * It does not keep the privileged shell alive itself — the shell is an independent
 * process that survives until the next reboot. This service's job is to notice when
 * a reboot has taken it away and help bring it back.
 */
class HostService : LifecycleService() {

    private lateinit var monitor: NetworkMonitor
    private lateinit var reconnect: ReconnectController
    private var debugReceiver: DisplayDebugReceiver? = null
    private lateinit var availability: TestAvailability.Watcher
    private lateinit var worker: JobWorker

    /** When the helper comes up, a run cut off by a reboot or crash may have left its app on the phone. */
    private val helperChanged: (Boolean) -> Unit = { up ->
        lifecycleScope.launch(Dispatchers.IO) {
            if (up) TestRunner.cleanUpAfterRestart(this@HostService)
            worker.stateChanged()
        }
    }

    override fun onCreate() {
        super.onCreate()
        Notifications.ensureChannel(this)
        TestAvailability.init(this)
        startForegroundCompat()
        worker = JobWorker(this, lifecycleScope)
        lifecycleScope.launch { JobWorker.status.collect { updateForeground() } }

        reconnect = ReconnectController(this, lifecycleScope) { worker.stateChanged() }
        monitor = NetworkMonitor(
            context = this,
            onWifiAvailable = { reconnect.onWifiAvailable() },
            onWifiLost = { reconnect.onWifiLost() },
        )
        monitor.start()

        // Tests pause while the phone is locked, except where it can run them locked.
        availability = TestAvailability.Watcher(this, lifecycleScope) { worker.stateChanged() }
        availability.start()

        Helper.addListener(helperChanged)
        // Keeps the helper running: starts it now (after a reboot too) and again if it stops.
        lifecycleScope.launch(Dispatchers.IO) {
            while (isActive) {
                if (Helper.paired && !Helper.isAvailable()) Helper.ensureRunning()
                delay(60_000)
            }
        }
        worker.start()
        debugReceiver = DisplayDebugReceiver.registerIfDebuggable(this, lifecycleScope)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        worker.stateChanged() // the app was opened, or the host just joined
        return START_STICKY
    }

    override fun onDestroy() {
        if (::monitor.isInitialized) monitor.stop()
        if (::availability.isInitialized) availability.stop()
        Helper.removeListener(helperChanged)
        if (::worker.isInitialized) worker.stop()
        debugReceiver?.let { unregisterReceiver(it) }
        super.onDestroy()
    }

    private fun startForegroundCompat() {
        val notification = Notifications.foreground(this, JobWorker.status.value)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                Notifications.ID_FOREGROUND,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(Notifications.ID_FOREGROUND, notification)
        }
    }

    private fun updateForeground() {
        val nm = NotificationManagerCompat.from(this)
        if (nm.areNotificationsEnabled()) {
            nm.notify(Notifications.ID_FOREGROUND, Notifications.foreground(this, JobWorker.status.value))
        }
    }

    companion object {
        fun start(context: Context) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, HostService::class.java),
            )
        }
    }
}
