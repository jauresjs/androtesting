package com.androtesting.host.display

import android.annotation.SuppressLint
import android.content.AttributionSource
import android.content.Context
import android.content.ContextWrapper
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.hardware.display.VirtualDisplayConfig
import android.os.IBinder
import android.media.ImageReader
import android.os.Build
import android.util.Log
import java.io.ByteArrayOutputStream
import java.lang.reflect.InvocationTargetException
import java.util.concurrent.Executor
import kotlin.system.exitProcess

/**
 * Runs inside our helper ([com.androtesting.host.helper.HelperMain]), an app_process started from our APK
 * as uid 2000 (shell), so it holds the shell's display permissions rather than the app's.
 *
 * Not an Android component and never runs in the app's own process.
 */
class HiddenDisplayService(private val context: Context?) : IHiddenDisplay.Stub() {

    /** Without a Context only [create] is unavailable; kept for callers that have none. */
    constructor() : this(null)

    private var reader: ImageReader? = null
    private var display: VirtualDisplay? = null
    private var lastJpeg: ByteArray = ByteArray(0)
    private var lastQuality = -1
    private var trusted = false
    private var isPublic = true
    private var alwaysUnlocked = false
    private var virtualDevice: Any? = null
    private var ui: HiddenDisplayUi? = null
    private var width = 0
    private var height = 0

    @Synchronized
    override fun create(width: Int, height: Int, dpi: Int, publicDisplay: Boolean): Int {
        release()
        val flags = if (publicDisplay) BASE_FLAGS else BASE_FLAGS and FLAG_PUBLIC.inv()
        isPublic = publicDisplay
        val r = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
        val dm = shellDisplayManager()
        // Most capable first. Android 13+ can keep the display unlocked while the phone's
        // lock screen is up; Android 12 and older stop every app on it until the host unlocks.
        val attempts = buildList {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                add(flags or FLAG_TRUSTED or FLAG_OWN_DISPLAY_GROUP or FLAG_ALWAYS_UNLOCKED)
            }
            add(flags or FLAG_TRUSTED)
            add(flags)
        }
        var vd: VirtualDisplay? = null
        for (attempt in attempts) {
            vd = try {
                dm.createVirtualDisplay(NAME, width, height, dpi, r.surface, attempt)
            } catch (e: SecurityException) {
                Log.w(TAG, "display flags 0x${attempt.toString(16)} refused: ${e.message}")
                null
            }
            if (vd != null) {
                trusted = attempt and FLAG_TRUSTED != 0
                alwaysUnlocked = attempt and FLAG_ALWAYS_UNLOCKED != 0
                break
            }
        }
        if (vd == null) {
            r.close()
            throw IllegalStateException("no virtual display could be created")
        }
        reader = r
        display = vd
        this.width = width
        this.height = height
        lastJpeg = ByteArray(0)
        Log.i(TAG, "created display ${vd.display.displayId} ${width}x$height@$dpi trusted=$trusted alwaysUnlocked=$alwaysUnlocked")
        return vd.display.displayId
    }

    @Synchronized
    override fun createOnVirtualDevice(width: Int, height: Int, dpi: Int, associationId: Int): Int {
        release()
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) { "virtual devices need Android 14+" }
        try {
            val ctx = ShellContext(context ?: error("no Context in the helper"))
            // VirtualDeviceManager and its params are system APIs: reach them by reflection.
            val binder = Class.forName("android.os.ServiceManager")
                .getMethod("getService", String::class.java).invoke(null, "virtualdevice") as IBinder
            val ivdmClass = Class.forName("android.companion.virtual.IVirtualDeviceManager")
            val ivdm = Class.forName("android.companion.virtual.IVirtualDeviceManager\$Stub")
                .getMethod("asInterface", IBinder::class.java).invoke(null, binder)
            val vdmClass = Class.forName("android.companion.virtual.VirtualDeviceManager")
            val vdm = vdmClass.getDeclaredConstructor(ivdmClass, Context::class.java)
                .apply { isAccessible = true }.newInstance(ivdm, ctx)

            val builderClass = Class.forName("android.companion.virtual.VirtualDeviceParams\$Builder")
            val builder = builderClass.getConstructor().newInstance()
            builderClass.getMethod("setLockState", Int::class.javaPrimitiveType)
                .invoke(builder, LOCK_STATE_ALWAYS_UNLOCKED)
            runCatching { builderClass.getMethod("setName", String::class.java).invoke(builder, NAME) }
            val params = builderClass.getMethod("build").invoke(builder)!!
            val device = vdmClass.getMethod("createVirtualDevice", Int::class.javaPrimitiveType, params.javaClass)
                .invoke(vdm, associationId, params)!!
            virtualDevice = device

            val r = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2)
            val direct = Executor { it.run() }
            val create = device.javaClass.getMethod(
                "createVirtualDisplay", VirtualDisplayConfig::class.java,
                Executor::class.java, VirtualDisplay.Callback::class.java,
            )
            var vd: VirtualDisplay? = null
            for (attempt in listOf(VDM_FLAGS or FLAG_TRUSTED, VDM_FLAGS)) {
                val config = VirtualDisplayConfig.Builder(NAME, width, height, dpi)
                    .setSurface(r.surface).setFlags(attempt).build()
                vd = try {
                    create.invoke(device, config, direct, null) as VirtualDisplay?
                } catch (e: InvocationTargetException) {
                    if (e.targetException !is SecurityException) throw e
                    Log.w(TAG, "vdm display flags 0x${attempt.toString(16)} refused: ${e.targetException.message}")
                    null
                }
                if (vd != null) {
                    trusted = attempt and FLAG_TRUSTED != 0
                    break
                }
            }
            if (vd == null) {
                r.close()
                error("virtual device refused every display configuration")
            }
            reader = r
            display = vd
            isPublic = false
            alwaysUnlocked = true
            this.width = width
            this.height = height
            lastJpeg = ByteArray(0)
            Log.i(TAG, "created vdm display ${vd.display.displayId} trusted=$trusted")
            return vd.display.displayId
        } catch (e: InvocationTargetException) {
            release()
            // Only some exception types cross the binder; report the real cause in one of them.
            throw IllegalStateException(e.targetException.toString())
        } catch (e: ReflectiveOperationException) {
            release()
            throw IllegalStateException(e.toString())
        }
    }

    @Synchronized
    override fun capture(quality: Int): ByteArray {
        val r = reader ?: return ByteArray(0)
        val image = r.acquireLatestImage()
        if (image == null) {
            // No new frame since the last capture: the screen has not changed.
            return lastJpeg
        }
        try {
            val plane = image.planes[0]
            val rowPadding = plane.rowStride - plane.pixelStride * image.width
            val padded = Bitmap.createBitmap(
                image.width + rowPadding / plane.pixelStride, image.height, Bitmap.Config.ARGB_8888
            )
            padded.copyPixelsFromBuffer(plane.buffer)
            val frame = if (rowPadding == 0) padded
            else Bitmap.createBitmap(padded, 0, 0, image.width, image.height)
            val out = ByteArrayOutputStream()
            frame.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(10, 95), out)
            if (frame !== padded) frame.recycle()
            padded.recycle()
            lastJpeg = out.toByteArray()
            lastQuality = quality
            return lastJpeg
        } finally {
            image.close()
        }
    }

    @Synchronized
    override fun release() {
        ui?.close()
        ui = null
        display?.release()
        display = null
        reader?.close()
        reader = null
        virtualDevice?.let { dev -> runCatching { dev.javaClass.getMethod("close").invoke(dev) } }
        virtualDevice = null
    }

    @Synchronized
    override fun describe(): String {
        val vd = display ?: return "no display"
        val state = when (vd.display.state) {
            android.view.Display.STATE_ON -> "ON"
            android.view.Display.STATE_OFF -> "OFF"
            else -> vd.display.state.toString()
        }
        return "display ${vd.display.displayId} ${width}x$height public=$isPublic trusted=$trusted alwaysUnlocked=$alwaysUnlocked virtualDevice=${virtualDevice != null} state=$state " +
            "uid=${android.os.Process.myUid()}"
    }

    @Synchronized
    private fun ui(): HiddenDisplayUi = ui ?: HiddenDisplayUi(
        checkNotNull(display) { "create the display first" }.display.displayId
    ).also { ui = it }

    override fun uiSetText(target: String, value: String): String = ui().setText(target, value)
    override fun uiClick(target: String): String = ui().click(target)
    override fun uiDump(): String = ui().dump()
    override fun uiWaitFor(target: String, visible: Boolean, timeoutMs: Int): Boolean =
        ui().waitFor(target, visible, timeoutMs)

    override fun destroy() {
        release()
        exitProcess(0)
    }

    /**
     * DisplayManager checks that the package named in the request belongs to the calling
     * uid. This process is uid 2000, so the request must name the shell package, not ours.
     */
    private fun shellDisplayManager(): DisplayManager {
        val base = context ?: error("no Context in the helper")
        val ctor = DisplayManager::class.java.getDeclaredConstructor(Context::class.java)
        ctor.isAccessible = true
        return ctor.newInstance(ShellContext(base))
    }

    private class ShellContext(base: Context) : ContextWrapper(base) {
        override fun getPackageName(): String = SHELL_PACKAGE
        override fun getOpPackageName(): String = SHELL_PACKAGE

        @SuppressLint("NewApi") // only called by the platform on API 31+
        override fun getAttributionSource(): AttributionSource =
            AttributionSource.Builder(android.os.Process.myUid())
                .setPackageName(SHELL_PACKAGE)
                .build()
    }

    companion object {
        private const val TAG = "HiddenDisplayService"
        private const val NAME = "androtesting-hidden"
        private const val SHELL_PACKAGE = "com.android.shell"

        // DisplayManager.VIRTUAL_DISPLAY_FLAG_* (some are hidden, so spelled out here).
        private const val FLAG_PUBLIC = 1 shl 0
        private const val FLAG_OWN_CONTENT_ONLY = 1 shl 3
        private const val FLAG_SUPPORTS_TOUCH = 1 shl 6
        private const val FLAG_ROTATES_WITH_CONTENT = 1 shl 7
        private const val FLAG_DESTROY_CONTENT_ON_REMOVAL = 1 shl 8
        private const val FLAG_TRUSTED = 1 shl 10
        private const val FLAG_OWN_DISPLAY_GROUP = 1 shl 11
        private const val FLAG_ALWAYS_UNLOCKED = 1 shl 12 // Android 13+
        private const val LOCK_STATE_ALWAYS_UNLOCKED = 1 // VirtualDeviceParams

        /** Virtual-device displays are private to the device; the device supplies the group. */
        private const val VDM_FLAGS = FLAG_OWN_CONTENT_ONLY or FLAG_SUPPORTS_TOUCH or
            FLAG_ROTATES_WITH_CONTENT or FLAG_DESTROY_CONTENT_ON_REMOVAL

        /** Public so apps can be launched onto it; own-content-only so it never mirrors the host. */
        private const val BASE_FLAGS = FLAG_PUBLIC or FLAG_OWN_CONTENT_ONLY or FLAG_SUPPORTS_TOUCH or
            FLAG_ROTATES_WITH_CONTENT or FLAG_DESTROY_CONTENT_ON_REMOVAL

        init {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) Log.w(TAG, "below Android 10: untested")
        }
    }
}
