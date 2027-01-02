/**
 * Native bridge installation point for the Capacitor Android shell.
 *
 * The entry point calls this before the panel's device state module is
 * evaluated, because that module reads `usbSupported`/`bleSupported`/
 * `supported` once at import time.
 */
import { createBluetoothShim } from './bluetooth';
import { createHidShim } from './hid';
import { createUsbShim } from './usb';

export function installNativeBridges() {
	if (typeof navigator === 'undefined') return;
	// WebView has neither WebUSB, Web Bluetooth nor WebHID, so the Java plugins
	// stand in for them.
	Object.defineProperty(navigator, 'usb', { value: createUsbShim(), configurable: true });
	Object.defineProperty(navigator, 'bluetooth', { value: createBluetoothShim(), configurable: true });
	Object.defineProperty(navigator, 'hid', { value: createHidShim(), configurable: true });
}
