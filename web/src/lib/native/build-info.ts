/**
 * Tells debug APKs apart from release APKs.
 *
 * The bundled web assets are identical in both, so `import.meta.env.DEV` says
 * nothing about the shell that loaded them. Ad testing must key off the APK's
 * debuggable flag instead: tapping live ads from a debug build counts as
 * invalid traffic against the AdMob account.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

export interface BuildInfoPlugin {
	isDebug(): Promise<{ debug: boolean }>;
}

const BuildInfo = registerPlugin<BuildInfoPlugin>('BuildInfo');

export async function isDebugBuild(): Promise<boolean> {
	if (!Capacitor.isNativePlatform()) return import.meta.env.DEV;
	try {
		return (await BuildInfo.isDebug()).debug;
	} catch {
		// Unknown shell: stay on demo ads rather than risk invalid traffic.
		return true;
	}
}
