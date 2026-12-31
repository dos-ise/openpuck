import { afterEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
	isNative: true,
	setBars: vi.fn(async () => undefined),
}));

vi.mock('@capacitor/core', () => ({
	registerPlugin: () => ({ setBars: hoisted.setBars }),
	Capacitor: { isNativePlatform: () => hoisted.isNative },
}));

import { chromeColor, resolveCssColor, setBars } from '../bars';

afterEach(() => {
	hoisted.isNative = true;
	hoisted.setBars.mockClear();
});

describe('bars', () => {
	it('falls back to the palette hex when there is no DOM', () => {
		expect(chromeColor('dark')).toBe('#10131d');
		expect(chromeColor('light')).toBe('#ccd1df');
	});

	it('does not call the native plugin on the web build', async () => {
		hoisted.isNative = false;
		await setBars('light');
		expect(hoisted.setBars).not.toHaveBeenCalled();
	});

	it('passes the chrome colour and icon polarity to the native plugin', async () => {
		await setBars('dark');
		expect(hoisted.setBars).toHaveBeenCalledWith({ color: '#10131d', lightIcons: false });

		hoisted.setBars.mockClear();
		await setBars('light');
		expect(hoisted.setBars).toHaveBeenCalledWith({ color: '#ccd1df', lightIcons: true });
	});

	it('swallows a native failure so the theme toggle still works', async () => {
		hoisted.setBars.mockRejectedValueOnce(new Error('no plugin'));
		await expect(setBars('dark')).resolves.toBeUndefined();
	});

	it('returns null from resolveCssColor without a document', () => {
		expect(resolveCssColor('oklch(0.19 0.02 270)')).toBeNull();
	});
});
