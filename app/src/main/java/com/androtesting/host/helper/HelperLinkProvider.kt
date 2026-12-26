package com.androtesting.host.helper

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.util.Log

/**
 * Where the helper hands us its Binder. The manifest guards it with a permission only the
 * shell user (and the system) holds, and we check the caller again here: a Binder from anyone
 * else would let them pose as the helper.
 */
class HelperLinkProvider : ContentProvider() {
    override fun call(method: String, arg: String?, extras: Bundle?): Bundle? {
        if (method != Helper.LINK_METHOD) return null
        val uid = Binder.getCallingUid()
        if (uid != Helper.SHELL_UID) {
            Log.w("Helper", "ignored a link from uid $uid")
            return null
        }
        val binder = extras?.getBinder(Helper.LINK_KEY) ?: return null
        Helper.onLink(binder)
        return Bundle()
    }

    override fun onCreate() = true
    override fun query(uri: Uri, p: Array<out String>?, s: String?, a: Array<out String>?, o: String?): Cursor? = null
    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, s: String?, a: Array<out String>?) = 0
    override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<out String>?) = 0
}
