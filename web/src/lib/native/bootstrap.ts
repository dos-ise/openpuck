/**
 * Native bridge installation point for the Capacitor Android shell.
 *
 * Phase 2 adds the Kotlin-backed `navigator.usb` and `navigator.hid` shims
 * here. The entry point calls this before the panel's device state module is
 * evaluated, because that module reads `usbSupported`/`supported` once at
 * import time.
 */
export function installNativeBridges() {
	// No shims yet; Web Bluetooth is handled by the Capacitor BLE plugin in
	// Phase 3 and WebUSB/WebHID by the Kotlin plugin in Phase 2.
}
