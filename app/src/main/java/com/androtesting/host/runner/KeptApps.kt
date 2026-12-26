package com.androtesting.host.runner

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONArray
import org.json.JSONObject

/**
 * Developers' apps left on this phone after their test, so they can keep running (a step
 * counter, say) and later tests can use them again. Kept here as well as on the server, so the
 * phone removes them on time even while it is offline. Nothing is kept until
 * the host has accepted the terms, and the host can remove any of them at any time.
 */
object KeptApps {

    /** [until] is this phone's clock, in ms since 1970. [label] is the app's name, for the host. */
    data class Kept(val id: String, val pkg: String, val until: Long, val label: String = pkg)

    private val version = MutableStateFlow(0)
    /** Changes whenever the list or the setting does, so a screen showing them can refresh. */
    val changes: StateFlow<Int> = version

    private fun prefs(context: Context) = context.applicationContext.getSharedPreferences("kept_apps", Context.MODE_PRIVATE)

    fun allowed(context: Context) = prefs(context).getBoolean(KEY_ALLOWED, false)

    fun setAllowed(context: Context, allowed: Boolean) {
        prefs(context).edit().putBoolean(KEY_ALLOWED, allowed).commit()
        version.value++
    }

    @Synchronized
    fun all(context: Context): List<Kept> {
        val list = JSONArray(prefs(context).getString(KEY_LIST, "[]"))
        return (0 until list.length()).map { i ->
            val o = list.getJSONObject(i)
            Kept(o.getString("id"), o.getString("pkg"), o.getLong("until"), o.optString("label", o.getString("pkg")))
        }
    }

    fun byId(context: Context, id: String) = all(context).firstOrNull { it.id == id }

    @Synchronized
    fun add(context: Context, kept: Kept) = save(context, all(context).filter { it.id != kept.id } + kept)

    @Synchronized
    fun forget(context: Context, id: String) = save(context, all(context).filter { it.id != id })

    private fun save(context: Context, list: List<Kept>) {
        val json = JSONArray(list.map { JSONObject().put("id", it.id).put("pkg", it.pkg).put("until", it.until).put("label", it.label) })
        prefs(context).edit().putString(KEY_LIST, json.toString()).commit()
        version.value++
    }

    // --- removals the server has not heard about yet

    @Synchronized
    fun noteRemoved(context: Context, id: String, byHost: Boolean) {
        val pending = pendingRemovals(context)
        if ((0 until pending.length()).none { pending.getJSONObject(it).getString("id") == id }) {
            pending.put(JSONObject().put("id", id).put("byHost", byHost))
            prefs(context).edit().putString(KEY_REMOVED, pending.toString()).commit()
        }
    }

    @Synchronized
    fun pendingRemovals(context: Context) = JSONArray(prefs(context).getString(KEY_REMOVED, "[]"))

    @Synchronized
    fun reported(context: Context, ids: Set<String>) {
        val pending = pendingRemovals(context)
        val left = JSONArray((0 until pending.length()).map { pending.getJSONObject(it) }.filter { it.getString("id") !in ids })
        prefs(context).edit().putString(KEY_REMOVED, left.toString()).commit()
    }

    private const val KEY_ALLOWED = "allowed"
    private const val KEY_LIST = "list"
    private const val KEY_REMOVED = "removed"
}
