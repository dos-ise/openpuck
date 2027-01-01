// Reactive ad-banner geometry and consent flags for the Android shell.
//
// The banner is drawn natively on top of the WebView, so HTML cannot see it
// except through this state. `height` is the space the layout must keep free
// at the bottom (0 when no banner is showing or the web build is running);
// `privacyOptionsRequired` tells the More sheet whether to offer the UMP
// privacy-options entry point.

class AdsState {
	/** Logical px the bottom banner occupies, including its safe-area margin. */
	height = $state(0);
	/** True once UMP reports the user must be able to reopen privacy options. */
	privacyOptionsRequired = $state(false);
}

export const adsState = new AdsState();
