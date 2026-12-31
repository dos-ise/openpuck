/**
 * Paints Android's status and navigation bars in the panel's chrome colour.
 *
 * <p>The panel's dark/light mode is independent of the system day mode, so the
 * native theme cannot know which colour the bars should be; this asks the
 * native side to match whatever the chrome is showing. On API 35+ the bars are
 * transparent and the WebView's own chrome covers them, but the icon
 * appearance still has to follow the panel, not the system.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';

export interface BarsPlugin {
	setBars(options: { color: string; lightIcons: boolean }): Promise<void>;
}

const Bars = registerPlugin<BarsPlugin>('Bars');

export type BarMode = 'dark' | 'light';

/** Fallbacks matching --color-app-chrome in openpuck-theme.css. */
const FALLBACK: Record<BarMode, string> = { dark: '#10131d', light: '#ccd1df' };

/** Reads a CSS colour the WebView has resolved (oklch included) as #rrggbb. */
export function resolveCssColor(css: string): string | null {
	if (typeof document === 'undefined') return null;
	const canvas = document.createElement('canvas');
	canvas.width = 1;
	canvas.height = 1;
	const ctx = canvas.getContext('2d', { willReadFrequently: true });
	if (!ctx) return null;
	ctx.fillStyle = '#000000';
	ctx.fillStyle = css;
	ctx.fillRect(0, 0, 1, 1);
	const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
	return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export function chromeColor(mode: BarMode): string {
	if (typeof document === 'undefined') return FALLBACK[mode];
	const probe = document.createElement('span');
	probe.style.backgroundColor = 'var(--color-app-chrome)';
	probe.style.display = 'none';
	document.body.appendChild(probe);
	const css = getComputedStyle(probe).backgroundColor;
	probe.remove();
	return (css && resolveCssColor(css)) || FALLBACK[mode];
}

export async function setBars(mode: BarMode): Promise<void> {
	const color = chromeColor(mode);
	const meta =
		typeof document === 'undefined' ? null : document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	if (meta) meta.content = color;
	if (!Capacitor.isNativePlatform()) return;
	try {
		await Bars.setBars({ color, lightIcons: mode === 'light' });
	} catch {
		// A missing or older native shell must not break the theme toggle.
	}
}
