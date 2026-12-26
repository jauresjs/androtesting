package com.androtesting.host.shell

import java.io.File

/** Outcome of running a single shell command through a privileged backend. */
data class ShellResult(
    val exitCode: Int,
    val stdout: String,
    val stderr: String,
) {
    val isSuccess: Boolean get() = exitCode == 0
}

/**
 * The seam between the app and whatever grants it a privileged (ADB-level) shell.
 *
 * The implementation is [com.androtesting.host.helper.Helper]: our own helper process,
 * started through this phone's wireless debugging.
 */
interface ShellProvider {

    /** Whether a privileged backend is reachable right now (server running + bound). */
    fun isAvailable(): Boolean

    /** Whether this app has been granted use of the backend. */
    fun hasPermission(): Boolean

    /**
     * Ask the user to grant this app use of the backend. The result arrives
     * asynchronously; callers observe it through the provider's own callbacks.
     */
    fun requestPermission(requestCode: Int)

    /** Run `sh -c <command>` with shell privileges and collect its output. */
    fun exec(command: String): ShellResult

    /** As [exec], with the file's bytes as the command's standard input. */
    fun execWithInput(command: String, input: File): ShellResult
}
