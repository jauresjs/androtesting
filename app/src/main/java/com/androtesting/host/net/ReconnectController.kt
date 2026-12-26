package com.androtesting.host.net

import android.annotation.SuppressLint
import android.content.Context
import androidx.core.app.NotificationManagerCompat
import com.androtesting.host.notify.Notifications
import com.androtesting.host.shell.ShellProvider
import com.androtesting.host.helper.Helper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Decides what to do when Wi-Fi appears after a reboot.
 *
 * Once paired, the app switches wireless debugging back on and restarts its helper. On a
 * network the host has already allowed ("Always allow") that just works. If it hasn't come back within [RECHECK_WINDOW_MS], the
 * network is probably new and unauthorized, so we post the branded pre-prompt that
 * explains the system dialog the host is about to see.
 */
class ReconnectController(
    private val context: Context,
    private val scope: CoroutineScope,
    private val shell: ShellProvider = Helper,
    private val onOnlineChanged: (Boolean) -> Unit,
) {

    private var job: Job? = null

    private val online: Boolean
        get() = shell.isAvailable() && shell.hasPermission()

    fun onWifiAvailable() {
        job?.cancel()
        job = scope.launch {
            if (online) {
                goOnline()
                return@launch
            }
            if (!Helper.paired) return@launch // not set up yet: the setup guide handles it
            val deadline = System.currentTimeMillis() + RECHECK_WINDOW_MS
            while (isActive && System.currentTimeMillis() < deadline) {
                // Switches wireless debugging back on (allowed networks only) and starts our helper.
                if (Helper.ensureRunning(discoveryMs = 8_000)) {
                    goOnline()
                    return@launch
                }
                delay(POLL_MS)
            }
            // Still no privileged server on this Wi-Fi: likely a new, unauthorized
            // network. Explain, in our words, the dialog Android is about to show.
            postReconnectPrompt()
        }
    }

    /** A reboot clears the shell, but merely losing Wi-Fi does not — nothing to do. */
    fun onWifiLost() = Unit

    private fun goOnline() {
        cancelReconnectPrompt()
        onOnlineChanged(true)
    }

    @SuppressLint("MissingPermission")
    private fun postReconnectPrompt() {
        onOnlineChanged(false)
        val nm = NotificationManagerCompat.from(context)
        if (nm.areNotificationsEnabled()) {
            nm.notify(Notifications.ID_RECONNECT, Notifications.reconnectPrompt(context))
        }
    }

    private fun cancelReconnectPrompt() {
        NotificationManagerCompat.from(context).cancel(Notifications.ID_RECONNECT)
    }

    private companion object {
        const val RECHECK_WINDOW_MS = 20_000L
        const val POLL_MS = 1_500L
    }
}
