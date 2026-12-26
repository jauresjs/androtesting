package com.androtesting.host.setup

import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import com.androtesting.host.net.ServerClient
import com.androtesting.host.helper.Helper
import com.androtesting.host.runner.KeptApps
import com.androtesting.host.shell.ShellProvider
import com.androtesting.host.util.SystemIntents

/** The one-time steps a host takes, in order, before the phone can take tests. */
enum class SetupStepId {
    TERMS,
    SIGN_IN,
    NOTIFICATIONS,
    DEVELOPER_OPTIONS,
    WIRELESS_DEBUGGING,
    PAIR,
    BATTERY,
    AUTOSTART,
}

data class SetupStep(val id: SetupStepId, val done: Boolean)

/**
 * Reads, at any moment, how far the host's setup has got. It never changes anything itself:
 * every switch is the host's own tap. A later step being done proves the earlier ones (the
 * helper can only run if wireless debugging was on), so those count as done too, even if the
 * host has since turned wireless debugging off.
 */
class SetupManager(
    private val context: Context,
    private val shell: ShellProvider = Helper,
    val prefs: SetupPrefs = SetupPrefs(context),
) {

    /** Hidden screens need Android 11; older phones cannot host. */
    val supported get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R

    fun steps(): List<SetupStep> {
        val running = shell.isAvailable()
        val wireless = running || wirelessDebuggingOn()
        val developer = wireless || SystemIntents.isDeveloperOptionsEnabled(context)
        return listOf(
            SetupStep(SetupStepId.TERMS, prefs.termsAccepted >= TERMS_VERSION),
            SetupStep(SetupStepId.SIGN_IN, ServerClient(context).signedIn),
            SetupStep(SetupStepId.NOTIFICATIONS, !SystemIntents.notificationsAreRuntimePermission || SystemIntents.areNotificationsEnabled(context)),
            SetupStep(SetupStepId.DEVELOPER_OPTIONS, developer),
            SetupStep(SetupStepId.WIRELESS_DEBUGGING, wireless || running),
            SetupStep(SetupStepId.PAIR, running),
            SetupStep(SetupStepId.BATTERY, SystemIntents.isIgnoringBatteryOptimizations(context)),
            SetupStep(SetupStepId.AUTOSTART, prefs.autostartAcknowledged),
        )
    }

    fun isComplete(): Boolean = steps().all { it.done }

    fun acknowledgeAutostart() {
        prefs.autostartAcknowledged = true
    }

    /** The terms say developers' apps may stay for up to 30 days, so accepting them allows that. */
    fun acceptTerms() {
        prefs.termsAccepted = TERMS_VERSION
        KeptApps.setAllowed(context, true)
    }

    private fun wirelessDebuggingOn() = runCatching {
        Settings.Global.getInt(context.contentResolver, "adb_wifi_enabled", 0) == 1
    }.getOrDefault(false)

    fun aboutPhone(): Intent = Intent(Settings.ACTION_DEVICE_INFO_SETTINGS)

    companion object {
        /** Raise it when the terms change: every host is then asked again. */
        const val TERMS_VERSION = 1
    }
}
