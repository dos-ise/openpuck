// WebUSB shim backed by the Android `UsbBridge` plugin.
//
// The panel's transport and sniffer talk to `navigator.usb` directly, so this
// module reproduces the subset of the WebUSB API they use and forwards every
// call to the native plugin, which owns the UsbManager permission prompt, the
// device handle and the blocking bulk/control transfers.

import { registerPlugin } from '@capacitor/core';

export interface NativeEndpoint {
	endpointNumber: number;
	direction: 'in' | 'out';
	type: 'bulk' | 'interrupt' | 'isochronous' | 'control';
	packetSize: number;
}

export interface NativeAlternateInterface {
	alternateSetting: number;
	interfaceClass: number;
	interfaceSubclass: number;
	interfaceProtocol: number;
	endpoints: NativeEndpoint[];
}

export interface NativeInterface {
	interfaceNumber: number;
	alternate: NativeAlternateInterface;
	alternates: NativeAlternateInterface[];
}

export interface NativeConfiguration {
	configurationValue: number;
	interfaces: NativeInterface[];
}

export interface NativeDevice {
	deviceId: string;
	vendorId: number;
	productId: number;
	deviceName?: string;
	serialNumber?: string | null;
	manufacturerName?: string | null;
	productName?: string | null;
	configuration?: NativeConfiguration;
}

export interface UsbFilter {
	vendorId?: number;
	productId?: number;
	classCode?: number;
	subclassCode?: number;
	protocolCode?: number;
	serialNumber?: string;
}

export interface UsbEventPayload {
	type: 'connect' | 'disconnect';
	device: NativeDevice;
}

export interface UsbConnectionEvent {
	type: 'connect' | 'disconnect';
	device: NativeUsbDevice;
}

export interface InTransferResult {
	status: 'ok' | 'stall';
	data?: DataView;
}

export interface OutTransferResult {
	status: 'ok';
	bytesWritten: number;
}

interface ControlSetup {
	requestType?: string;
	recipient?: string;
	request: number;
	value?: number;
	index?: number;
	data?: BufferSource;
}

export interface NativeControlOut {
	deviceId: string;
	requestType: string;
	recipient: string;
	request: number;
	value: number;
	index: number;
	data: string;
}

export interface UsbBridgePlugin {
	getDevices(): Promise<{ devices: NativeDevice[] }>;
	requestDevice(options: { filters: UsbFilter[] }): Promise<{ device: NativeDevice }>;
	open(options: { deviceId: string }): Promise<void>;
	close(options: { deviceId: string }): Promise<void>;
	selectConfiguration(options: {
		deviceId: string;
		configurationValue: number;
	}): Promise<{ configuration: NativeConfiguration }>;
	claimInterface(options: { deviceId: string; interfaceNumber: number }): Promise<void>;
	releaseInterface(options: { deviceId: string; interfaceNumber: number }): Promise<void>;
	transferOut(options: { deviceId: string; endpointNumber: number; data: string }): Promise<OutTransferResult>;
	transferIn(options: {
		deviceId: string;
		endpointNumber: number;
		length: number;
	}): Promise<{ status: 'ok' | 'cancelled' | 'disconnect' | 'error'; data?: string }>;
	controlTransferOut(options: NativeControlOut): Promise<OutTransferResult>;
	controlTransferIn(options: {
		deviceId: string;
		request: number;
		requestType?: string;
		recipient?: string;
		value?: number;
		index?: number;
		length: number;
	}): Promise<{ status: 'ok'; data: string }>;
	addListener(
		eventName: 'usbEvent',
		callback: (payload: UsbEventPayload) => void,
	): Promise<{ remove: () => Promise<void> }>;
}

// 0x8000 keeps String.fromCharCode below V8's argument limit.
const BASE64_CHUNK = 0x8000;

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
		binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
	}
	return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
	const binary = atob(b64);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

function toBytes(data: BufferSource): Uint8Array {
	if (data instanceof Uint8Array) return data;
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return new Uint8Array(data);
}

function toDataView(bytes: Uint8Array): DataView {
	// The panel reads `new Uint8Array(data.buffer)` without a byteOffset, so the
	// backing buffer must hold exactly the received bytes.
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export class NativeUsbDevice {
	readonly deviceId: string;
	readonly vendorId: number;
	readonly productId: number;
	readonly deviceName: string;
	readonly serialNumber: string | null;
	readonly manufacturerName: string | null;
	readonly productName: string | null;
	readonly name: string;
	configuration: NativeConfiguration | null = null;

	private plugin: UsbBridgePlugin;

	constructor(plugin: UsbBridgePlugin, info: NativeDevice) {
		this.plugin = plugin;
		this.deviceId = info.deviceId;
		this.vendorId = info.vendorId;
		this.productId = info.productId;
		this.deviceName = info.deviceName ?? info.deviceId;
		this.serialNumber = info.serialNumber ?? null;
		this.manufacturerName = info.manufacturerName ?? null;
		this.productName = info.productName ?? null;
		this.name = info.productName ?? '';
	}

	async open(): Promise<void> {
		await this.plugin.open({ deviceId: this.deviceId });
	}

	async close(): Promise<void> {
		await this.plugin.close({ deviceId: this.deviceId });
		this.configuration = null;
	}

	async selectConfiguration(configurationValue: number): Promise<void> {
		const res = await this.plugin.selectConfiguration({ deviceId: this.deviceId, configurationValue });
		this.configuration = res.configuration;
	}

	async claimInterface(interfaceNumber: number): Promise<void> {
		await this.plugin.claimInterface({ deviceId: this.deviceId, interfaceNumber });
	}

	async releaseInterface(interfaceNumber: number): Promise<void> {
		await this.plugin.releaseInterface({ deviceId: this.deviceId, interfaceNumber });
	}

	async transferOut(endpointNumber: number, data: BufferSource): Promise<OutTransferResult> {
		const res = await this.plugin.transferOut({
			deviceId: this.deviceId,
			endpointNumber,
			data: bytesToBase64(toBytes(data)),
		});
		return { status: res.status, bytesWritten: res.bytesWritten };
	}

	async transferIn(endpointNumber: number, length: number): Promise<InTransferResult> {
		const res = await this.plugin.transferIn({ deviceId: this.deviceId, endpointNumber, length });
		if (res.status === 'ok') {
			return { status: 'ok', data: toDataView(base64ToBytes(res.data ?? '')) };
		}
		// A superseded read resolves "cancelled"; WebUSB models an aborted
		// transfer as a stall, and callers already treat non-ok as "no data".
		if (res.status === 'cancelled') return { status: 'stall' };
		if (res.status === 'disconnect') throw new Error('USB device disconnected');
		throw new Error('USB transfer in failed');
	}

	async controlTransferOut(setup: ControlSetup): Promise<OutTransferResult> {
		const res = await this.plugin.controlTransferOut({
			deviceId: this.deviceId,
			requestType: setup.requestType ?? 'vendor',
			recipient: setup.recipient ?? 'device',
			request: setup.request,
			value: setup.value ?? 0,
			index: setup.index ?? 0,
			data: setup.data ? bytesToBase64(toBytes(setup.data)) : '',
		});
		return { status: res.status, bytesWritten: res.bytesWritten };
	}

	async controlTransferIn(setup: Omit<ControlSetup, 'data'>, length: number): Promise<InTransferResult> {
		const res = await this.plugin.controlTransferIn({
			deviceId: this.deviceId,
			requestType: setup.requestType ?? 'vendor',
			recipient: setup.recipient ?? 'device',
			request: setup.request,
			value: setup.value ?? 0,
			index: setup.index ?? 0,
			length,
		});
		return { status: 'ok', data: toDataView(base64ToBytes(res.data ?? '')) };
	}
}

type UsbEventListener = (event: UsbConnectionEvent) => void;

export class NativeUsbShim {
	private plugin: UsbBridgePlugin;
	private devices = new Map<string, NativeUsbDevice>();
	private listeners: Record<'connect' | 'disconnect', Set<UsbEventListener>> = {
		connect: new Set(),
		disconnect: new Set(),
	};
	private subscribed = false;
	private connectHandler: UsbEventListener | null = null;
	private disconnectHandler: UsbEventListener | null = null;

	constructor(plugin: UsbBridgePlugin) {
		this.plugin = plugin;
	}

	get onconnect(): UsbEventListener | null {
		return this.connectHandler;
	}

	set onconnect(handler: UsbEventListener | null) {
		this.connectHandler = handler;
		if (handler) this.ensureSubscribed();
	}

	get ondisconnect(): UsbEventListener | null {
		return this.disconnectHandler;
	}

	set ondisconnect(handler: UsbEventListener | null) {
		this.disconnectHandler = handler;
		if (handler) this.ensureSubscribed();
	}

	addEventListener(type: string, listener: UsbEventListener): void {
		if (type !== 'connect' && type !== 'disconnect') return;
		this.listeners[type].add(listener);
		this.ensureSubscribed();
	}

	removeEventListener(type: string, listener: UsbEventListener): void {
		if (type !== 'connect' && type !== 'disconnect') return;
		this.listeners[type].delete(listener);
	}

	async getDevices(): Promise<NativeUsbDevice[]> {
		const res = await this.plugin.getDevices();
		const list = Array.isArray(res?.devices) ? res.devices : [];
		return list.map((info) => this.wrap(info));
	}

	async requestDevice(options?: { filters?: UsbFilter[] }): Promise<NativeUsbDevice> {
		const filters = options?.filters ?? [];
		const res = await this.plugin.requestDevice({ filters });
		if (!res?.device) throw new Error('No device selected');
		return this.wrap(res.device);
	}

	private wrap(info: NativeDevice): NativeUsbDevice {
		let device = this.devices.get(info.deviceId);
		if (!device) {
			device = new NativeUsbDevice(this.plugin, info);
			this.devices.set(info.deviceId, device);
		}
		return device;
	}

	private ensureSubscribed(): void {
		if (this.subscribed) return;
		this.subscribed = true;
		this.plugin
			.addListener('usbEvent', (payload) => this.handleEvent(payload))
			.catch(() => {
				this.subscribed = false;
			});
	}

	private handleEvent(payload: UsbEventPayload): void {
		if (!payload?.device || (payload.type !== 'connect' && payload.type !== 'disconnect')) return;
		const info = payload.device;
		let device: NativeUsbDevice;
		if (payload.type === 'connect') {
			device = this.wrap(info);
		} else {
			// The disconnect event must carry the same wrapper instance the
			// transport holds, otherwise its identity check never fires.
			// Wrappers are only dropped here, never pruned by getDevices():
			// a detach is reported before the next poll, and a fresh wrapper
			// would break that same check.
			const cached = this.devices.get(info.deviceId);
			this.devices.delete(info.deviceId);
			device = cached ?? new NativeUsbDevice(this.plugin, info);
		}
		this.dispatch(payload.type, device);
	}

	private dispatch(type: 'connect' | 'disconnect', device: NativeUsbDevice): void {
		const event: UsbConnectionEvent = { type, device };
		for (const listener of [...this.listeners[type]]) {
			try {
				listener(event);
			} catch {
				// One listener throwing must not starve the others.
			}
		}
		const handler = type === 'connect' ? this.connectHandler : this.disconnectHandler;
		if (handler) {
			try {
				handler(event);
			} catch {
				// Same as above for the on* property handlers.
			}
		}
	}
}

export function createUsbShim(): NativeUsbShim {
	return new NativeUsbShim(registerPlugin<UsbBridgePlugin>('UsbBridge'));
}
