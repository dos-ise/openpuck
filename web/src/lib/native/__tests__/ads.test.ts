import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
	isNative: true,
	consentInfo: {
		status: 'REQUIRED',
		isConsentFormAvailable: true,
		canRequestAds: true,
		privacyOptionsRequirementStatus: 'REQUIRED',
	},
	showConsentForm: vi.fn(),
	showPrivacyOptionsForm: vi.fn(async () => undefined),
	debug: true,
	initialize: vi.fn(async () => undefined),
	showBanner: vi.fn(async () => undefined),
	hideBanner: vi.fn(async () => undefined),
	resumeBanner: vi.fn(async () => undefined),
	callbacks: new Map<string, (value: unknown) => void>(),
}));

vi.mock('@capacitor/core', () => ({
	Capacitor: { isNativePlatform: () => hoisted.isNative },
	registerPlugin: () => ({ isDebug: async () => ({ debug: hoisted.debug }) }),
}));

vi.mock('@capacitor-community/admob', () => ({
	AdmobConsentStatus: { REQUIRED: 'REQUIRED', OBTAINED: 'OBTAINED', NOT_REQUIRED: 'NOT_REQUIRED', UNKNOWN: 'UNKNOWN' },
	BannerAdPosition: { BOTTOM_CENTER: 'BOTTOM_CENTER', TOP_CENTER: 'TOP_CENTER', CENTER: 'CENTER' },
	BannerAdSize: { ADAPTIVE_BANNER: 'ADAPTIVE_BANNER', BANNER: 'BANNER' },
	BannerAdPluginEvents: {
		SizeChanged: 'bannerAdSizeChanged',
		FailedToLoad: 'bannerAdFailedToLoad',
	},
	AdMob: {
		requestConsentInfo: vi.fn(async () => hoisted.consentInfo),
		showConsentForm: hoisted.showConsentForm,
		showPrivacyOptionsForm: hoisted.showPrivacyOptionsForm,
		initialize: hoisted.initialize,
		showBanner: hoisted.showBanner,
		hideBanner: hoisted.hideBanner,
		resumeBanner: hoisted.resumeBanner,
		addListener: vi.fn(async (event: string, cb: (value: unknown) => void) => {
			hoisted.callbacks.set(event, cb);
			return { remove: async () => undefined };
		}),
	},
}));

import {
	TEST_BANNER_ID,
	bannerCssHeight,
	bannerId,
	resetAdsForTest,
	setAdsSuppressed,
	setAppPaused,
	showPrivacyOptions,
	startAds,
} from '../ads';
import { adsState } from '$lib/state/ads.svelte';
import { logs } from '$lib/state/log.svelte';

function emit(event: string, value: unknown) {
	hoisted.callbacks.get(event)?.(value);
}

beforeEach(() => {
	resetAdsForTest();
	logs.clear();
	adsState.height = 0;
	adsState.privacyOptionsRequired = false;
	hoisted.isNative = true;
	hoisted.debug = true;
	hoisted.consentInfo = {
		status: 'REQUIRED',
		isConsentFormAvailable: true,
		canRequestAds: true,
		privacyOptionsRequirementStatus: 'REQUIRED',
	};
	hoisted.showConsentForm.mockReset();
	hoisted.showConsentForm.mockImplementation(async () => hoisted.consentInfo);
	hoisted.initialize.mockClear();
	hoisted.showBanner.mockClear();
	hoisted.hideBanner.mockClear();
	hoisted.resumeBanner.mockClear();
	hoisted.showPrivacyOptionsForm.mockClear();
	hoisted.callbacks.clear();
});

afterEach(() => {
	Object.defineProperty(globalThis, 'devicePixelRatio', { value: 1, configurable: true });
});

describe('ads', () => {
	it('does nothing on the web build', async () => {
		hoisted.isNative = false;
		await startAds();
		expect(hoisted.initialize).not.toHaveBeenCalled();
		expect(hoisted.showBanner).not.toHaveBeenCalled();
		expect(await showPrivacyOptions()).toBe(false);
	});

	it('shows the UMP form when consent is required, then initializes and shows the test banner', async () => {
		await startAds();
		expect(hoisted.showConsentForm).toHaveBeenCalledOnce();
		expect(hoisted.initialize).toHaveBeenCalledWith({ initializeForTesting: true });
		expect(hoisted.showBanner).toHaveBeenCalledWith(
			expect.objectContaining({
				adId: TEST_BANNER_ID,
				adSize: 'ADAPTIVE_BANNER',
				position: 'BOTTOM_CENTER',
				isTesting: true,
			}),
		);
		expect(adsState.privacyOptionsRequired).toBe(true);
	});

	it('skips the form when consent is already obtained and records privacy options', async () => {
		hoisted.consentInfo = {
			status: 'OBTAINED',
			isConsentFormAvailable: true,
			canRequestAds: true,
			privacyOptionsRequirementStatus: 'NOT_REQUIRED',
		};
		await startAds();
		expect(hoisted.showConsentForm).not.toHaveBeenCalled();
		expect(adsState.privacyOptionsRequired).toBe(false);
		expect(hoisted.showBanner).toHaveBeenCalledOnce();
	});

	it('falls through to demo ads in debug when the consent query fails', async () => {
		const { AdMob } = await import('@capacitor-community/admob');
		vi.mocked(AdMob.requestConsentInfo).mockRejectedValueOnce(new Error('no form configured'));
		await startAds();
		expect(hoisted.showBanner).toHaveBeenCalledWith(expect.objectContaining({ adId: TEST_BANNER_ID }));
	});

	it('stays ad-free in release when the consent query fails', async () => {
		hoisted.debug = false;
		const { AdMob } = await import('@capacitor-community/admob');
		vi.mocked(AdMob.requestConsentInfo).mockRejectedValueOnce(new Error('no form configured'));
		await startAds();
		expect(hoisted.initialize).not.toHaveBeenCalled();
		expect(hoisted.showBanner).not.toHaveBeenCalled();
	});

	it('logs why the banner is missing so a tester can report it', async () => {
		hoisted.debug = false;
		const { AdMob } = await import('@capacitor-community/admob');
		vi.mocked(AdMob.requestConsentInfo).mockRejectedValueOnce(new Error('no form configured'));
		await startAds();
		expect(logs.entries.some((e) => e.level === 'warn' && e.message.includes('no form configured'))).toBe(true);

		resetAdsForTest();
		logs.clear();
		await startAds();
		emit('bannerAdFailedToLoad', { code: 3, message: 'No fill' });
		expect(
			logs.entries.some((e) => e.level === 'warn' && e.message.includes('code=3') && e.message.includes('No fill')),
		).toBe(true);
	});

	it('logs SDK initialization failures', async () => {
		hoisted.debug = false;
		hoisted.initialize.mockRejectedValueOnce(new Error('banner parent view never appeared'));
		await startAds();
		expect(
			logs.entries.some((e) => e.level === 'warn' && e.message.includes('banner parent view never appeared')),
		).toBe(true);
	});

	it('does not initialize or show a banner when ads cannot be requested', async () => {
		hoisted.consentInfo = {
			status: 'UNKNOWN',
			isConsentFormAvailable: false,
			canRequestAds: false,
			privacyOptionsRequirementStatus: 'UNKNOWN',
		};
		await startAds();
		expect(hoisted.initialize).not.toHaveBeenCalled();
		expect(hoisted.showBanner).not.toHaveBeenCalled();
	});

	it('uses the reported dp height as CSS px and resets on failure', async () => {
		Object.defineProperty(globalThis, 'devicePixelRatio', { value: 1.5, configurable: true });
		expect(bannerCssHeight(60)).toBe(60);
		expect(bannerCssHeight(0)).toBe(0);

		await startAds();
		emit('bannerAdSizeChanged', { width: 600, height: 60 });
		expect(adsState.height).toBe(60);

		emit('bannerAdFailedToLoad', { message: 'no fill' });
		expect(adsState.height).toBe(0);
	});

	it('hides the banner while suppressed or paused and brings it back afterwards', async () => {
		await startAds();
		emit('bannerAdSizeChanged', { width: 600, height: 75 });

		await setAdsSuppressed(true);
		expect(hoisted.hideBanner).toHaveBeenCalledOnce();
		expect(adsState.height).toBe(0);

		await setAdsSuppressed(false);
		expect(hoisted.resumeBanner).toHaveBeenCalledOnce();

		emit('bannerAdSizeChanged', { width: 600, height: 75 });
		await setAppPaused(true);
		expect(hoisted.hideBanner).toHaveBeenCalledTimes(2);

		await setAppPaused(false);
		expect(hoisted.resumeBanner).toHaveBeenCalledTimes(2);
	});

	it('opens the privacy options form and reports failures', async () => {
		expect(await showPrivacyOptions()).toBe(true);
		expect(hoisted.showPrivacyOptionsForm).toHaveBeenCalledOnce();

		hoisted.showPrivacyOptionsForm.mockRejectedValueOnce(new Error('no form'));
		expect(await showPrivacyOptions()).toBe(false);
	});

	it('returns the demo banner id in debug builds', async () => {
		await startAds();
		expect(bannerId()).toBe(TEST_BANNER_ID);
		expect(hoisted.initialize).toHaveBeenCalledWith({ initializeForTesting: true });
	});

	it('requests the real unit from a release APK and leaves testing off', async () => {
		hoisted.debug = false;
		await startAds();
		expect(bannerId()).toBe('ca-app-pub-2108611020874657/5834478549');
		expect(hoisted.initialize).toHaveBeenCalledWith({ initializeForTesting: false });
		expect(hoisted.showBanner).toHaveBeenCalledWith(
			expect.objectContaining({ adId: 'ca-app-pub-2108611020874657/5834478549', isTesting: false }),
		);
	});
});
