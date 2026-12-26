package com.androtesting.host.boot

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.androtesting.host.service.HostService

/**
 * Relaunches the host service after a power-cycle or an update of this app. Starting a foreground service from
 * BOOT_COMPLETED is exempt from the background-start restrictions, so the app comes
 * back by itself; it then waits (on mobile data) for Wi-Fi to re-establish the shell.
 */
class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED,
            "android.intent.action.QUICKBOOT_POWERON",
            Intent.ACTION_MY_PACKAGE_REPLACED, // also exempt from the background-start limits
            -> HostService.start(context)
        }
    }
}
