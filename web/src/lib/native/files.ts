/**
 * Saving an export (backup, capture, hang log, sniffer dump) on a platform
 * where the anchor-download trick does not work.
 *
 * <p>In the Android WebView a blob download is silently dropped; the native
 * plugin hands the bytes to the system file picker instead. On the web the
 * existing anchor download is kept unchanged.
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import { bytesToBase64 } from './usb';

export interface FileSharePlugin {
	save(options: { filename: string; mime: string; data: string }): Promise<{ saved: boolean; canceled?: boolean }>;
}

const FileShare = registerPlugin<FileSharePlugin>('FileShare');

export async function saveTextFile(filename: string, text: string, mime: string): Promise<boolean> {
	if (Capacitor.isNativePlatform()) {
		const res = await FileShare.save({
			filename,
			mime,
			data: bytesToBase64(new TextEncoder().encode(text)),
		});
		return !!res.saved;
	}
	if (typeof document === 'undefined') return false;
	const a = document.createElement('a');
	a.href = URL.createObjectURL(new Blob([text], { type: mime }));
	a.download = filename;
	a.click();
	URL.revokeObjectURL(a.href);
	return true;
}
