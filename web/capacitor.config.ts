import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
	appId: 'io.github.safijari.openpuck',
	appName: 'OpenPuck',
	webDir: 'dist',
	android: {
		// The panel is a local bundle; never route it through a remote host.
		allowMixedContent: false,
	},
	plugins: {
		// Edge-to-edge with env(safe-area-inset-*) handled by the panel's CSS.
		// The hint avoids a layout jump before the viewport meta is parsed.
		SystemBars: {
			insetsHandling: 'native',
			initialViewportFitValueHint: 'cover',
		},
	},
};

export default config;
