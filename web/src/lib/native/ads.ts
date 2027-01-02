/**
 * AdMob banner + Google UMP consent for the Android shell.
 *
 * Only the native app carries ads: the plugin is imported lazily and every
 * entry point no-ops when `Capacitor.isNativePlatform()` is false, so the
 * web/PWA build stays ad-free. The banner is drawn by the native SDK above the
 * WebView, so the panel reserves the height the SDK reports (see
 * `adsState.height` and the spacer in App.svelte).
 */
import { Capacitor } from '@capacitor/core';
import { isDebugBuild } from './build-info';
import { adsState } from '$lib/state/ads.svelte';
import { logs } from '$lib/state/log.svelte';

/** Google's demo banner unit. Used by debug builds so clicks cannot charge advertisers. */
export const TEST_BANNER_ID = 'ca-app-pub-3940256099942544/6300978111';

/** AdMob banner unit for the release build (matches the app ID in strings.xml). */
const RELEASE_BANNER_ID = 'ca-app-pub-2108611020874657/5834478549';

/** Set by `startAds()` once the native build type is known; defaults to demo ads. */
let debugBuild = true;

export function bannerId(): string {
	return isTestBuild() ? TEST_BANNER_ID : RELEASE_BANNER_ID;
}

export function isTestBuild(): boolean {
	return debugBuild;
}

type AdMobModule = typeof import('@capacitor-community/admob');
let modPromise: Promise<AdMobModule> | null = null;
let startPromise: Promise<void> | null = null;
let listeners: { remove: () => Promise<void> }[] = [];
let initialized = false;
let bannerShown = false;
let paused = false;
let suppressed = false;

function loadAdMob(): Promise<AdMobModule> {
	modPromise ??= import('@capacitor-community/admob');
	return modPromise;
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Asks the UMP SDK for the current consent state, showing the GDPR form when
 * required. Returns whether ads may be requested at all.
 */
export async function requestConsent(): Promise<{ canRequestAds: boolean }> {
	if (!Capacitor.isNativePlatform()) return { canRequestAds: false };
	try {
		const { AdMob, AdmobConsentStatus } = await loadAdMob();
		let info = await AdMob.requestConsentInfo();
		if (info.isConsentFormAvailable && info.status === AdmobConsentStatus.REQUIRED) {
			info = await AdMob.showConsentForm();
		}
		adsState.privacyOptionsRequired = info.privacyOptionsRequirementStatus === 'REQUIRED';
		logs.info(
			`ads: consent status=${info.status} form=${!!info.isConsentFormAvailable} canRequestAds=${info.canRequestAds}`,
		);
		return { canRequestAds: info.canRequestAds };
	} catch (err) {
		// No network, Play services or a published GDPR message must not stop
		// the configurator. Debug builds fall through to demo ads so the banner
		// can still be verified before the console form exists; release builds
		// stay ad-free until UMP can actually answer.
		logs.warn(`ads: consent query failed: ${errorText(err)}`);
		return { canRequestAds: isTestBuild() };
	}
}

/** Opens the UMP privacy-options form (only meaningful when consent is required). */
export async function showPrivacyOptions(): Promise<boolean> {
	if (!Capacitor.isNativePlatform()) return false;
	try {
		const { AdMob } = await loadAdMob();
		await AdMob.showPrivacyOptionsForm();
		return true;
	} catch {
		return false;
	}
}

/**
 * The plugin reports `SizeChanged` in dp, not physical pixels (it reads the
 * AdView's AdSize, which is density-independent), so it is already the CSS px
 * the WebView layout wants. Dividing by devicePixelRatio shrinks the spacer on
 * any density above 1 and lets the native banner cover the bottom nav.
 */
export function bannerCssHeight(dpHeight: number): number {
	return Math.max(0, Math.round(dpHeight));
}

async function attachListeners(): Promise<void> {
	if (listeners.length > 0) return;
	const { AdMob, BannerAdPluginEvents } = await loadAdMob();
	listeners = [
		await AdMob.addListener(BannerAdPluginEvents.SizeChanged, (size) => {
			adsState.height = bannerCssHeight(size.height);
			if (size.height > 0) logs.ok(`ads: banner shown (${size.width}x${size.height} dp)`);
		}),
		await AdMob.addListener(BannerAdPluginEvents.FailedToLoad, (err) => {
			adsState.height = 0;
			logs.warn(`ads: banner failed to load: code=${err?.code} ${err?.message ?? ''}`.trim());
		}),
	];
}

async function showBannerInternal(): Promise<void> {
	const { AdMob, BannerAdPosition, BannerAdSize } = await loadAdMob();
	await attachListeners();
	try {
		await AdMob.showBanner({
			adId: bannerId(),
			adSize: BannerAdSize.ADAPTIVE_BANNER,
			position: BannerAdPosition.BOTTOM_CENTER,
			margin: 0,
			// Demo units already force test ads; the flag is a second guard for a
			// release build that still has the placeholder ID.
			isTesting: isTestBuild(),
		});
		bannerShown = true;
	} catch (err) {
		logs.warn(`ads: showBanner failed: ${errorText(err)}`);
		throw err;
	}
}

async function hideBannerInternal(): Promise<void> {
	const { AdMob } = await loadAdMob();
	await AdMob.hideBanner();
	adsState.height = 0;
}

async function resumeBannerInternal(): Promise<void> {
	const { AdMob } = await loadAdMob();
	await AdMob.resumeBanner();
}

/** Brings the banner in line with the paused/suppressed flags, best-effort. */
async function syncBanner(): Promise<void> {
	if (!initialized) return;
	const shouldShow = !paused && !suppressed;
	try {
		if (shouldShow) {
			if (bannerShown) await resumeBannerInternal();
			else await showBannerInternal();
		} else if (bannerShown) {
			await hideBannerInternal();
		} else {
			adsState.height = 0;
		}
	} catch {
		// Ads are best-effort; a failure here must not break the app.
	}
}

/**
 * One-shot native startup: consent first, then SDK init, then the banner.
 * Safe to call on the web (no-op) and safe to call twice.
 */
export function startAds(): Promise<void> {
	if (!Capacitor.isNativePlatform()) return Promise.resolve();
	if (startPromise) return startPromise;
	startPromise = (async () => {
		debugBuild = await isDebugBuild();
		const { canRequestAds } = await requestConsent();
		if (!canRequestAds) return;
		try {
			const { AdMob } = await loadAdMob();
			// initialize() waits for the native banner parent view; it rejects
			// if the activity's content view is not ready yet, which is why this
			// runs after mount rather than at module evaluation.
			await AdMob.initialize({ initializeForTesting: isTestBuild() });
			initialized = true;
			await syncBanner();
		} catch (err) {
			// No Play services / no network: the panel keeps working, ad-free.
			logs.warn(`ads: SDK init failed: ${errorText(err)}`);
		}
	})();
	return startPromise;
}

/**
 * Called when the app pauses/resumes. Banner ads are paused while the activity
 * is in the background so they do not keep refreshing off-screen.
 */
export async function setAppPaused(next: boolean): Promise<void> {
	if (!Capacitor.isNativePlatform()) return;
	if (paused === next) return;
	paused = next;
	await syncBanner();
}

/**
 * Suppresses the banner while a full-screen surface owns the app (firmware
 * flashing, capture, a confirm dialog), so an ad can never sit over or be
 * tapped instead of the one control that matters.
 */
export async function setAdsSuppressed(next: boolean): Promise<void> {
	if (!Capacitor.isNativePlatform()) return;
	if (suppressed === next) return;
	suppressed = next;
	await syncBanner();
}

/** Test seam: forget module state between tests. */
export function resetAdsForTest(): void {
	modPromise = null;
	startPromise = null;
	listeners = [];
	debugBuild = true;
	initialized = false;
	bannerShown = false;
	paused = false;
	suppressed = false;
}
