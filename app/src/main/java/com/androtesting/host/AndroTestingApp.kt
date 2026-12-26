package com.androtesting.host

import android.app.Application
import com.androtesting.host.helper.Helper

/** Application entry point: gives the helper client the app's context. */
class AndroTestingApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Helper.init(this)
    }
}
