package com.androtesting.host.adb

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.util.Log
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.withTimeoutOrNull
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.Executors

/**
 * Finds this phone's own wireless-debugging ports. adbd announces them on the local network
 * (mDNS), and so does every other phone on the Wi-Fi with debugging on, so only services
 * whose address is one of ours count.
 */
object AdbDiscovery {
    private const val TAG = "AdbDiscovery"
    const val CONNECT = "_adb-tls-connect._tcp"
    const val PAIRING = "_adb-tls-pairing._tcp"

    /** Single thread: NsdManager resolves one service at a time. */
    private val resolver = Executors.newSingleThreadExecutor()

    /** The port of this phone's [type] service, or null if none shows up within [timeoutMs]. */
    suspend fun find(context: Context, type: String, timeoutMs: Long): Int? {
        val nsd = context.getSystemService(NsdManager::class.java)
        val found = CompletableDeferred<Int>()
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) = Unit
            override fun onDiscoveryStopped(serviceType: String) = Unit
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) { Log.w(TAG, "discovery failed $errorCode") }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
            override fun onServiceLost(service: NsdServiceInfo) = Unit
            override fun onServiceFound(service: NsdServiceInfo) {
                resolver.execute { resolve(nsd, service)?.let { found.complete(it) } }
            }
        }
        nsd.discoverServices(type, NsdManager.PROTOCOL_DNS_SD, listener)
        return try {
            withTimeoutOrNull(timeoutMs) { found.await() }
        } finally {
            runCatching { nsd.stopServiceDiscovery(listener) }
        }
    }

    /** Blocks until [service] is resolved; its port if it is on this phone. */
    @Suppress("DEPRECATION") // resolveService is still the one call that works on Android 11 to 15
    private fun resolve(nsd: NsdManager, service: NsdServiceInfo): Int? {
        val done = java.util.concurrent.CompletableFuture<NsdServiceInfo?>()
        nsd.resolveService(service, object : NsdManager.ResolveListener {
            override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) { done.complete(null) }
            override fun onServiceResolved(serviceInfo: NsdServiceInfo) { done.complete(serviceInfo) }
        })
        val info = runCatching { done.get(10, java.util.concurrent.TimeUnit.SECONDS) }.getOrNull() ?: return null
        val host = info.host ?: return null
        return if (isOurs(host)) info.port else null
    }

    /**
     * True if [port] on this phone answers like wireless debugging: a plain CONNECT message
     * gets the "switch to TLS" reply. Cheap: a closed port is refused at once.
     */
    fun isAdbTls(port: Int, timeoutMs: Int = 800): Boolean = runCatching {
        java.net.Socket().use { s ->
            s.connect(java.net.InetSocketAddress("127.0.0.1", port), timeoutMs)
            s.soTimeout = timeoutMs
            val payload = "host::\u0000".toByteArray()
            val header = java.nio.ByteBuffer.allocate(24).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            val cnxn = 0x4e584e43
            header.putInt(cnxn).putInt(0x01000001).putInt(1024 * 1024).putInt(payload.size)
                .putInt(payload.sumOf { it.toInt() and 0xff }).putInt(cnxn.inv())
            s.getOutputStream().apply { write(header.array()); write(payload); flush() }
            val reply = ByteArray(4)
            var n = 0
            while (n < 4) { val r = s.getInputStream().read(reply, n, 4 - n); if (r < 0) break; n += r }
            n == 4 && String(reply, Charsets.US_ASCII) == "STLS"
        }
    }.getOrDefault(false)

    /**
     * Last resort: some phones (a Samsung S10 on Android 12, for one) don't show their own
     * wireless-debugging port to apps on the phone. adbd takes it from the ephemeral range, so
     * ask each port there. One connection per port and few at a time: those phones also drop
     * connections that come in a burst.
     */
    suspend fun scanForAdb(near: Int = -1, parallel: Int = 12): Int? = kotlinx.coroutines.coroutineScope {
        val range = 32768..60999
        // Nearest the last port first: on the S10 the port after a restart was close to the old one.
        val ports = if (near in range) range.sortedBy { kotlin.math.abs(it - near) } else range.toList()
        val next = java.util.concurrent.atomic.AtomicInteger(0)
        val result = java.util.concurrent.atomic.AtomicInteger(-1)
        val started = System.currentTimeMillis()
        List(parallel) {
            async(Dispatchers.IO) {
                while (result.get() == -1) {
                    val i = next.getAndIncrement()
                    if (i >= ports.size) break
                    if (isAdbTls(ports[i], 300)) result.compareAndSet(-1, ports[i])
                }
            }
        }.forEach { it.await() }
        Log.i(TAG, "port scan: ${result.get()} after ${System.currentTimeMillis() - started} ms, ${next.get()} ports tried")
        result.get().takeIf { it != -1 }
    }

    private fun isOurs(address: InetAddress): Boolean = runCatching {
        NetworkInterface.getNetworkInterfaces().toList().any { nic -> nic.inetAddresses.toList().any { it == address } }
    }.getOrDefault(false)
}
