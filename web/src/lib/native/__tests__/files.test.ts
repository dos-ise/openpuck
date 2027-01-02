import { afterEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
	isNative: true,
	save: vi.fn(async (_opts: { filename: string; mime: string; data: string }) => ({ saved: true })),
}));

vi.mock('@capacitor/core', () => ({
	registerPlugin: () => ({ save: hoisted.save }),
	Capacitor: { isNativePlatform: () => hoisted.isNative },
}));

import { saveTextFile } from '../files';

afterEach(() => {
	hoisted.isNative = true;
	hoisted.save.mockClear();
});

describe('saveTextFile', () => {
	it('hands base64 bytes and the mime type to the native file picker', async () => {
		const ok = await saveTextFile('puck-capture.txt', 'hello', 'text/plain');
		expect(ok).toBe(true);
		expect(hoisted.save).toHaveBeenCalledWith({
			filename: 'puck-capture.txt',
			mime: 'text/plain',
			data: btoa('hello'),
		});
	});

	it('encodes non-ASCII text as UTF-8 before base64', async () => {
		await saveTextFile('x.txt', 'ä', 'text/plain');
		expect(hoisted.save).toHaveBeenCalledWith({
			filename: 'x.txt',
			mime: 'text/plain',
			data: btoa(String.fromCharCode(0xc3, 0xa4)),
		});
	});

	it('reports false when the user cancels the picker', async () => {
		hoisted.save.mockResolvedValueOnce({ saved: false });
		expect(await saveTextFile('a.json', '{}', 'application/json')).toBe(false);
	});

	it('does not touch the native plugin on the web build', async () => {
		hoisted.isNative = false;
		expect(await saveTextFile('a.txt', 'x', 'text/plain')).toBe(false);
		expect(hoisted.save).not.toHaveBeenCalled();
	});
});
