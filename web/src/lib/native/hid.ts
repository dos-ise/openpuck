// WebHID shim backed by the Android `HidBridge` plugin.
//
// The pairing engine talks to `navigator.hid` directly, so this module
// reproduces the subset of the WebHID API it uses and forwards enumeration,
// feature reports and hot-plug events to the native plugin. As in Chrome, one
// USB HID interface is one HIDDevice: a puck exposes its vendor collection on
// several interfaces, and the engine groups them by vendorId/productId/serial.

import { registerPlugin } from '@capacitor/core';
import { base64ToBytes, bytesToBase64 } from './usb';

export interface NativeHidCollection {
	usagePage: number;
	usage: number;
}

export interface NativeHidDeviceInfo {
	deviceId: string;
	vendorId: number;
	productId: number;
	serialNumber?: string | null;
	productName?: string | null;
	collections?: NativeHidCollection[];
}

export interface HidFilter {
	vendorId?: number;
	productId?: number;
	serialNumber?: string;
}

export interface HidEventPayload {
	type: 'connect' | 'disconnect';
	device: NativeHidDeviceInfo;
}

export interface HidBridgePlugin {
	getDevices(): Promise<{ devices: NativeHidDeviceInfo[] }>;
	requestDevice(options: { filters: HidFilter[] }): Promise<{ devices: NativeHidDeviceInfo[] }>;
	open(options: { deviceId: string }): Promise<void>;
	close(options: { deviceId: string }): Promise<void>;
	sendFeatureReport(options: { deviceId: string; reportId: number; data: string }): Promise<void>;
	receiveFeatureReport(options: { deviceId: string; reportId: number }): Promise<{ data: string }>;
	addListener(
		eventName: 'hidEvent',
		callback: (payload: HidEventPayload) => void,
	): Promise<{ remove: () => Promise<void> }>;
}

function toBytes(data: ArrayBufferView | ArrayBuffer): Uint8Array {
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return new Uint8Array(data);
}

function toDataView(bytes: Uint8Array): DataView {
	// The engine reads `new Uint8Array(data.buffer)` without a byteOffset, so
	// the backing buffer must hold exactly the received bytes.
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// The engine only treats a cancelled picker as quiet (`NotFoundError`);
// everything else is surfaced as an error. The native plugin reports a cancel
// as a plain rejection message, so translate it back here.
function normaliseRequestError(err: unknown): Error {
	const message = err instanceof Error ? err.message : String(err ?? '');
	if (/no device selected/i.test(message)) {
		const e = new Error(message || 'No device selected');
		e.name = 'NotFoundError';
		return e;
	}
	return err instanceof Error ? err : new Error(message || 'HID request failed');
}

type HidDeviceListener = (this: HIDDevice, ev: Event) => void;
type HidEventListener = (event: { type: 'connect' | 'disconnect'; device: NativeHidDeviceWrapper }) => void;

export class NativeHidDeviceWrapper {
	readonly deviceId: string;
	readonly vendorId: number;
	readonly productId: number;
	readonly serialNumber: string;
	readonly productName: string;
	readonly collections: NativeHidCollection[];
	private plugin: HidBridgePlugin;
	private isOpen = false;
	private listeners: Record<'connect' | 'disconnect', Set<HidDeviceListener>> = {
		connect: new Set(),
		disconnect: new Set(),
	};

	constructor(plugin: HidBridgePlugin, info: NativeHidDeviceInfo) {
		this.plugin = plugin;
		this.deviceId = info.deviceId;
		this.vendorId = info.vendorId;
		this.productId = info.productId;
		this.serialNumber = info.serialNumber ?? '';
		this.productName = info.productName ?? '';
		this.collections = info.collections ?? [];
	}

	get opened(): boolean {
		return this.isOpen;
	}

	async open(): Promise<void> {
		if (this.isOpen) return;
		await this.plugin.open({ deviceId: this.deviceId });
		this.isOpen = true;
	}

	async close(): Promise<void> {
		if (!this.isOpen) return;
		await this.plugin.close({ deviceId: this.deviceId });
		this.isOpen = false;
	}

	async sendFeatureReport(reportId: number, data: ArrayBufferView | ArrayBuffer): Promise<void> {
		if (!this.isOpen) throw new Error('The device must be opened first.');
		await this.plugin.sendFeatureReport({
			deviceId: this.deviceId,
			reportId,
			data: bytesToBase64(toBytes(data)),
		});
	}

	async receiveFeatureReport(reportId: number): Promise<DataView> {
		if (!this.isOpen) throw new Error('The device must be opened first.');
		const res = await this.plugin.receiveFeatureReport({ deviceId: this.deviceId, reportId });
		return toDataView(base64ToBytes(res?.data ?? ''));
	}

	addEventListener(type: 'connect' | 'disconnect', listener: HidDeviceListener): void {
		if (type !== 'connect' && type !== 'disconnect') return;
		this.listeners[type].add(listener);
	}

	removeEventListener(type: 'connect' | 'disconnect', listener: HidDeviceListener): void {
		if (type !== 'connect' && type !== 'disconnect') return;
		this.listeners[type].delete(listener);
	}

	dispatchEvent(event: Event): boolean {
		const set = this.listeners[event.type as 'connect' | 'disconnect'];
		if (!set) return true;
		for (const listener of [...set]) {
			try {
				listener.call(this, event);
			} catch {
				// One listener throwing must not starve the others.
			}
		}
		return true;
	}

	/** Called by the shim when the USB device is unplugged. */
	markDisconnected(): void {
		this.isOpen = false;
	}
}

export class NativeHidShim {
	private plugin: HidBridgePlugin;
	private devices = new Map<string, NativeHidDeviceWrapper>();
	private listeners: Record<'connect' | 'disconnect', Set<HidEventListener>> = {
		connect: new Set(),
		disconnect: new Set(),
	};
	private subscribed = false;

	constructor(plugin: HidBridgePlugin) {
		this.plugin = plugin;
	}

	async getDevices(): Promise<NativeHidDeviceWrapper[]> {
		const res = await this.plugin.getDevices();
		const list = Array.isArray(res?.devices) ? res.devices : [];
		return list.map((info) => this.wrap(info));
	}

	async requestDevice(options?: { filters?: HidFilter[] }): Promise<NativeHidDeviceWrapper[]> {
		const filters = options?.filters ?? [];
		let res: { devices?: NativeHidDeviceInfo[] };
		try {
			res = await this.plugin.requestDevice({ filters });
		} catch (err) {
			throw normaliseRequestError(err);
		}
		const list = Array.isArray(res?.devices) ? res.devices : [];
		if (list.length === 0) {
			const e = new Error('No device selected');
			e.name = 'NotFoundError';
			throw e;
		}
		return list.map((info) => this.wrap(info));
	}

	addEventListener(type: string, listener: HidEventListener): void {
		if (type !== 'connect' && type !== 'disconnect') return;
		this.listeners[type].add(listener);
		this.ensureSubscribed();
	}

	removeEventListener(type: string, listener: HidEventListener): void {
		if (type !== 'connect' && type !== 'disconnect') return;
		this.listeners[type].delete(listener);
	}

	dispatchEvent(event: Event): boolean {
		const set = this.listeners[event.type as 'connect' | 'disconnect'];
		if (!set) return true;
		for (const listener of [...set]) {
			try {
				listener(event as unknown as { type: 'connect' | 'disconnect'; device: NativeHidDeviceWrapper });
			} catch {
				// One listener throwing must not starve the others.
			}
		}
		return true;
	}

	private wrap(info: NativeHidDeviceInfo): NativeHidDeviceWrapper {
		let device = this.devices.get(info.deviceId);
		if (!device) {
			device = new NativeHidDeviceWrapper(this.plugin, info);
			this.devices.set(info.deviceId, device);
		}
		return device;
	}

	private ensureSubscribed(): void {
		if (this.subscribed) return;
		this.subscribed = true;
		this.plugin
			.addListener('hidEvent', (payload) => this.handleEvent(payload))
			.catch(() => {
				this.subscribed = false;
			});
	}

	private handleEvent(payload: HidEventPayload): void {
		if (!payload?.device || (payload.type !== 'connect' && payload.type !== 'disconnect')) return;
		const info = payload.device;
		let device: NativeHidDeviceWrapper;
		if (payload.type === 'connect') {
			device = this.wrap(info);
		} else {
			// Keep the wrapper in the cache: the engine matches puck interfaces
			// by object identity (`f.dev === c.dev`), and a re-plug fires
			// "connect" for a device whose wrapper it still holds.
			device = this.wrap(info);
			device.markDisconnected();
		}
		const event = { type: payload.type, device };
		this.dispatchEvent(event as unknown as Event);
		device.dispatchEvent(event as unknown as Event);
	}
}

export function createHidShim(): NativeHidShim {
	return new NativeHidShim(registerPlugin<HidBridgePlugin>('HidBridge'));
}
