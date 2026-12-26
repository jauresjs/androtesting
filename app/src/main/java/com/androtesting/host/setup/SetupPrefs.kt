package com.androtesting.host.setup

import android.content.Context

/** Small persisted flags for setup choices that can't be read back from the system. */
class SetupPrefs(context: Context) {

    private val prefs =
        context.applicationContext.getSharedPreferences("setup", Context.MODE_PRIVATE)

    var autostartAcknowledged: Boolean
        get() = prefs.getBoolean(KEY_AUTOSTART_ACK, false)
        set(value) = prefs.edit().putBoolean(KEY_AUTOSTART_ACK, value).apply()

    /** The version of the terms the host accepted; 0 for none. */
    var termsAccepted: Int
        get() = prefs.getInt(KEY_TERMS, 0)
        set(value) = prefs.edit().putInt(KEY_TERMS, value).apply()

    /** The setup bonus was given (and shown) on this phone. */
    var bonusReceived: Boolean
        get() = prefs.getBoolean(KEY_BONUS, false)
        set(value) = prefs.edit().putBoolean(KEY_BONUS, value).apply()

    /** False when this host or this phone had the bonus before: the app then stops promising it. */
    var bonusOffered: Boolean
        get() = prefs.getBoolean(KEY_BONUS_OFFERED, true)
        set(value) = prefs.edit().putBoolean(KEY_BONUS_OFFERED, value).apply()

    /** The bonus is still to come. */
    val bonusAhead get() = bonusOffered && !bonusReceived

    /** Set once every step was done. */
    var finished: Boolean
        get() = prefs.getBoolean(KEY_FINISHED, false)
        set(value) = prefs.edit().putBoolean(KEY_FINISHED, value).apply()

    private companion object {
        const val KEY_AUTOSTART_ACK = "autostart_acknowledged"
        const val KEY_FINISHED = "finished"
        const val KEY_TERMS = "terms"
        const val KEY_BONUS = "bonus_received"
        const val KEY_BONUS_OFFERED = "bonus_offered"
    }
}
