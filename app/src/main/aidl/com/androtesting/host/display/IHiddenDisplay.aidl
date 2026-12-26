package com.androtesting.host.display;

/**
 * Runs inside the privileged (shell uid) process that Shizuku starts from this APK.
 * Owns one off-screen virtual display: apps launched onto it draw into an in-memory
 * buffer, never onto the host's physical screen.
 */
interface IHiddenDisplay {
    /** Shizuku calls this transaction code to tear the service down. */
    void destroy() = 16777114;

    /**
     * Creates (or recreates) the hidden display. Returns its display id.
     * publicDisplay=false makes a private display only its owner (shell) can launch onto.
     */
    int create(int width, int height, int dpi, boolean publicDisplay) = 1;

    /** Latest frame as JPEG, or an empty array before the first frame. */
    byte[] capture(int quality) = 2;

    /** Removes the display; apps on it are closed. */
    void release() = 3;

    /**
     * Android 14+: creates the hidden display inside a virtual device (needs a companion
     * association owned by the shell), so it gets its own display and power group and can
     * stay awake while the phone's real screen sleeps. Returns its display id.
     */
    int createOnVirtualDevice(int width, int height, int dpi, int associationId) = 5;

    /** Describes the display and the flags it got, for diagnostics. */
    String describe() = 4;

    /** Sets a field's text directly; the field is found by text, hint, description or id. */
    String uiSetText(String target, String value) = 6;

    /** Clicks a control directly, without injecting a touch. */
    String uiClick(String target) = 7;

    /** Lists the readable controls on the hidden display. */
    String uiDump() = 8;

    /** Waits for a control to be visible (or gone). False if that did not happen in time. */
    boolean uiWaitFor(String target, boolean visible, int timeoutMs) = 9;
}
