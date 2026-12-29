/**
 * Native bridge installation point for the Capacitor Android shell.
 *
 * The entry point calls this before the panel's device state module is
 * evaluated, because that module reads `usbSupported`/`supported` once at
 * import time.
 */
import { createUsbShim } from './usb';

export function installNativeBridges() {
	if (typeof navigator === 'undefined') return;
	// WebView has no WebUSB, so the Java UsbBridge plugin stands in for it.
	Object.defineProperty(navigator, 'usb', { value: createUsbShim(), configurable: true });
}
