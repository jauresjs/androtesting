package com.androtesting.host.display

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.UiAutomation
import android.os.Build
import android.os.Bundle
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import java.lang.reflect.InvocationTargetException

/**
 * Finds and operates controls on the hidden display directly: text is set on the field and
 * clicks are delivered to the control, with no keyboard, clipboard or touch injection, so
 * the host's screen keeps its focus.
 *
 * Runs in the shell-side process. Only ever looks at windows on [displayId]; the host's own
 * screen is never read. Needs Android 11+ (windows on other displays).
 */
class HiddenDisplayUi(private val displayId: Int) {

    private val thread = HandlerThread("hidden-ui").apply { start() }
    private val automation: UiAutomation = connect(thread.looper)

    private fun connect(looper: Looper): UiAutomation {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) { "needs Android 11+" }
        try {
            // Same route the platform's own `uiautomator` shell tool uses.
            val connectionClass = Class.forName("android.app.UiAutomationConnection")
            val connection = connectionClass.getDeclaredConstructor().apply { isAccessible = true }.newInstance()
            val ui = UiAutomation::class.java
                .getDeclaredConstructor(Looper::class.java, Class.forName("android.app.IUiAutomationConnection"))
                .apply { isAccessible = true }.newInstance(looper, connection)
            // Keep the host's own accessibility services (screen readers etc.) working.
            UiAutomation::class.java.getDeclaredMethod("connect", Int::class.javaPrimitiveType)
                .apply { isAccessible = true }
                .invoke(ui, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
            ui.serviceInfo = ui.serviceInfo.apply {
                flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
                    AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
            }
            return ui
        } catch (e: InvocationTargetException) {
            thread.quitSafely()
            throw IllegalStateException("ui connect failed: ${e.targetException}")
        } catch (e: ReflectiveOperationException) {
            thread.quitSafely()
            throw IllegalStateException("ui connect failed: $e")
        }
    }

    fun close() {
        runCatching {
            UiAutomation::class.java.getDeclaredMethod("disconnect").apply { isAccessible = true }.invoke(automation)
        }
        thread.quitSafely()
    }

    private fun nodes(): List<AccessibilityNodeInfo> {
        val windows = automation.windowsOnAllDisplays.get(displayId) ?: return emptyList()
        val found = mutableListOf<AccessibilityNodeInfo>()
        fun walk(node: AccessibilityNodeInfo?) {
            node ?: return
            found += node
            for (i in 0 until node.childCount) walk(node.getChild(i))
        }
        windows.forEach { walk(it.root) }
        return found
    }

    /**
     * Matches visible text, hint, description, or the resource id's last part, ignoring case.
     * Text of several lines also matches any one whole line of it.
     */
    private fun AccessibilityNodeInfo.matches(target: String) = (listOf(
        text?.toString(), hintText?.toString(), contentDescription?.toString(),
        viewIdResourceName?.substringAfterLast('/'),
    ) + text?.toString()?.lines()?.map { it.trim() }.orEmpty()).any { it.equals(target, ignoreCase = true) }

    private fun find(target: String, usable: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo {
        val deadline = SystemClock.uptimeMillis() + FIND_TIMEOUT_MS
        while (true) {
            nodes().firstOrNull { it.matches(target) && usable(it) }?.let { return it }
            check(SystemClock.uptimeMillis() < deadline) { "\"$target\" not found on display $displayId" }
            SystemClock.sleep(200)
        }
    }

    fun setText(target: String, value: String): String {
        val node = find(target) { it.isEditable }
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
        }
        check(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) { "\"$target\" refused the text" }
        return "set \"$target\""
    }

    fun click(target: String): String {
        val node = find(target) { it.isEnabled }
        val clickable = generateSequence(node) { it.parent }.firstOrNull { it.isClickable }
            ?: error("\"$target\" is not clickable")
        check(clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)) { "\"$target\" refused the click" }
        return "clicked \"$target\""
    }

    /** Waits until [target] is visible, or with visible=false until it is gone. */
    fun waitFor(target: String, visible: Boolean, timeoutMs: Int): Boolean {
        val deadline = SystemClock.uptimeMillis() + timeoutMs
        while (true) {
            val all = nodes()
            // An unreadable screen proves nothing, so it never counts as "gone".
            if (all.isNotEmpty() && all.any { it.isVisibleToUser && it.matches(target) } == visible) return true
            if (SystemClock.uptimeMillis() >= deadline) return false
            SystemClock.sleep(200)
        }
    }

    /** One line per control that has text or an id. */
    fun dump(): String = nodes().mapNotNull { n ->
        val id = n.viewIdResourceName?.substringAfterLast('/')
        if (id == null && n.text.isNullOrEmpty()) null
        else "${n.className?.toString()?.substringAfterLast('.')} id=$id text=${n.text}"
    }.joinToString("\n").ifEmpty { "nothing readable on display $displayId" }

    private companion object {
        const val FIND_TIMEOUT_MS = 5_000L
    }
}
