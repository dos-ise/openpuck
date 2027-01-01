// Web/PWA stand-in for @capacitor-community/admob. vite.config.ts aliases the
// plugin to this file in non-native builds so neither the plugin code nor its
// web stub ends up in docs/ or the precache manifest. Every entry point in
// ads.ts is gated on Capacitor.isNativePlatform(), so nothing here runs on the
// web; the throwing methods exist only to make an accidental call loud.
const nativeOnly = () => Promise.reject(new Error('AdMob is only available in the Android app'));

export const AdmobConsentStatus = {
	NOT_REQUIRED: 'NOT_REQUIRED',
	OBTAINED: 'OBTAINED',
	REQUIRED: 'REQUIRED',
	UNKNOWN: 'UNKNOWN',
} as const;

export const BannerAdPosition = { TOP_CENTER: 'TOP_CENTER', CENTER: 'CENTER', BOTTOM_CENTER: 'BOTTOM_CENTER' } as const;

export const BannerAdSize = {
	BANNER: 'BANNER',
	FULL_BANNER: 'FULL_BANNER',
	LARGE_BANNER: 'LARGE_BANNER',
	MEDIUM_RECTANGLE: 'MEDIUM_RECTANGLE',
	LEADERBOARD: 'LEADERBOARD',
	ADAPTIVE_BANNER: 'ADAPTIVE_BANNER',
	SMART_BANNER: 'SMART_BANNER',
} as const;

export const BannerAdPluginEvents = {
	Loaded: 'bannerAdLoaded',
	FailedToLoad: 'bannerAdFailedToLoad',
	Opened: 'bannerAdOpened',
	Closed: 'bannerAdClosed',
	SizeChanged: 'bannerAdSizeChanged',
	AdImpression: 'bannerAdImpression',
	AdPaid: 'bannerAdPaid',
} as const;

export const AdMob = {
	requestConsentInfo: nativeOnly,
	showConsentForm: nativeOnly,
	showPrivacyOptionsForm: nativeOnly,
	initialize: nativeOnly,
	showBanner: nativeOnly,
	hideBanner: nativeOnly,
	resumeBanner: nativeOnly,
	removeBanner: nativeOnly,
	addListener: nativeOnly,
};
