import { Capacitor } from '@capacitor/core';

/**
 * Whether the panel is running inside the Capacitor shell (the Android app)
 * rather than a browser. Components use it to drop desktop-browser copy —
 * Chrome/Edge pickers, macOS permissions, Linux udev hints — that cannot apply
 * there.
 */
export const isNative = Capacitor.isNativePlatform();
