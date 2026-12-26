package com.androtesting.host.net

import androidx.annotation.StringRes
import com.androtesting.host.R

/** What this phone is doing, as the host sees it in the app and the notification. */
enum class HostStatus(@StringRes val text: Int) {
    NOT_JOINED(R.string.status_not_joined),
    NO_SHELL(R.string.status_no_shell),
    PAUSED(R.string.status_paused),
    OFFLINE(R.string.status_offline),
    REJECTED(R.string.status_rejected),
    WAITING_APPROVAL(R.string.status_waiting_approval),
    READY(R.string.status_ready),
    TESTING(R.string.status_testing),
}
