package com.androtesting.host.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest

/**
 * Watches for a Wi-Fi network coming and going. Wi-Fi is the one thing the shell
 * re-bootstrap needs after a reboot; everything else (reaching our backend) runs on
 * mobile data, so this deliberately tracks only the Wi-Fi transport.
 */
class NetworkMonitor(
    context: Context,
    private val onWifiAvailable: () -> Unit,
    private val onWifiLost: () -> Unit,
) {

    private val cm =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = onWifiAvailable()
        override fun onLost(network: Network) = onWifiLost()
    }

    private var registered = false

    fun start() {
        if (registered) return
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .build()
        cm.registerNetworkCallback(request, callback)
        registered = true
    }

    fun stop() {
        if (!registered) return
        runCatching { cm.unregisterNetworkCallback(callback) }
        registered = false
    }
}
