// Web Bluetooth shim backed by the Android `BleBridge` plugin.
//
// The BLE console transport talks to `navigator.bluetooth` directly, so this
// module reproduces the subset of the Web Bluetooth API it uses and forwards
// scanning, GATT connection and characteristic I/O to the native plugin.
// UUID lookup is bookkeeping only: the native side resolves the service and
// characteristic on the live BluetoothGatt.

import { registerPlugin } from '@capacitor/core';
import { base64ToBytes, bytesToBase64 } from './usb';

export interface NativeBleDevice {
	deviceId: string;
	name?: string | null;
}

export interface NativeCharacteristicValue {
	deviceId: string;
	serviceUuid: string;
	characteristicUuid: string;
	data: string;
}

export interface NativeDisconnected {
	deviceId: string;
}

export interface BleRequestOptions {
	filters?: { services?: string[]; namePrefix?: string }[];
	optionalServices?: string[];
}

export interface BleBridgePlugin {
	requestDevice(options: { filters: { services?: string[]; namePrefix?: string }[] }): Promise<{
		device?: NativeBleDevice;
	}>;
	connect(options: { deviceId: string }): Promise<{ deviceId: string }>;
	disconnect(options: { deviceId: string }): Promise<void>;
	startNotifications(options: { deviceId: string; serviceUuid: string; characteristicUuid: string }): Promise<void>;
	write(options: { deviceId: string; serviceUuid: string; characteristicUuid: string; data: string }): Promise<void>;
	addListener(
		eventName: 'characteristicValue' | 'disconnected',
		callback: (payload: NativeCharacteristicValue & NativeDisconnected) => void,
	): Promise<{ remove: () => Promise<void> }>;
}

function toBytes(data: BufferSource): Uint8Array {
	if (data instanceof Uint8Array) return data;
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return new Uint8Array(data);
}

function toDataView(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// The transport only treats a cancelled picker as quiet (`NotFoundError`);
// everything else is logged as an error. The native plugin reports a cancel
// as a plain rejection message, so translate it back here.
function normaliseRequestError(err: unknown): Error {
	const message = err instanceof Error ? err.message : String(err ?? '');
	if (/no device selected/i.test(message)) {
		const e = new Error(message || 'No device selected');
		e.name = 'NotFoundError';
		return e;
	}
	return err instanceof Error ? err : new Error(message || 'Bluetooth request failed');
}

type CharacteristicListener = (ev: Event) => void;

export class NativeBleCharacteristic {
	readonly uuid: string;
	private device: NativeBleDeviceWrapper;
	private serviceUuid: string;
	private plugin: BleBridgePlugin;
	private listeners = new Set<CharacteristicListener>();
	private currentValue: DataView | null = null;

	constructor(plugin: BleBridgePlugin, device: NativeBleDeviceWrapper, serviceUuid: string, uuid: string) {
		this.plugin = plugin;
		this.device = device;
		this.serviceUuid = serviceUuid;
		this.uuid = uuid;
	}

	get value(): DataView | null {
		return this.currentValue;
	}

	async writeValueWithResponse(value: BufferSource): Promise<void> {
		await this.plugin.write({
			deviceId: this.device.id,
			serviceUuid: this.serviceUuid,
			characteristicUuid: this.uuid,
			data: bytesToBase64(toBytes(value)),
		});
	}

	async startNotifications(): Promise<NativeBleCharacteristic> {
		await this.plugin.startNotifications({
			deviceId: this.device.id,
			serviceUuid: this.serviceUuid,
			characteristicUuid: this.uuid,
		});
		return this;
	}

	addEventListener(type: 'characteristicvaluechanged', listener: CharacteristicListener): void {
		if (type !== 'characteristicvaluechanged') return;
		this.listeners.add(listener);
	}

	removeEventListener(type: 'characteristicvaluechanged', listener: CharacteristicListener): void {
		if (type !== 'characteristicvaluechanged') return;
		this.listeners.delete(listener);
	}

	/** Called by the shim for a native notification. */
	receive(data: Uint8Array): void {
		// The transport reads `new Uint8Array(v.buffer, v.byteOffset, v.byteLength)`,
		// so the DataView must cover exactly the received bytes.
		this.currentValue = toDataView(data);
		const event = { type: 'characteristicvaluechanged', target: this } as unknown as Event;
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// One listener throwing must not starve the others.
			}
		}
	}
}

export class NativeBleService {
	readonly uuid: string;
	private plugin: BleBridgePlugin;
	private device: NativeBleDeviceWrapper;
	private characteristics = new Map<string, NativeBleCharacteristic>();

	constructor(plugin: BleBridgePlugin, device: NativeBleDeviceWrapper, uuid: string) {
		this.plugin = plugin;
		this.device = device;
		this.uuid = uuid;
	}

	async getCharacteristic(uuid: string): Promise<NativeBleCharacteristic> {
		let ch = this.characteristics.get(uuid);
		if (!ch) {
			ch = new NativeBleCharacteristic(this.plugin, this.device, this.uuid, uuid);
			this.characteristics.set(uuid, ch);
		}
		return ch;
	}

	findCharacteristic(uuid: string): NativeBleCharacteristic | null {
		return this.characteristics.get(uuid) ?? null;
	}
}

export class NativeBleServer {
	private plugin: BleBridgePlugin;
	private device: NativeBleDeviceWrapper;
	private services = new Map<string, NativeBleService>();
	private isConnected = false;

	constructor(plugin: BleBridgePlugin, device: NativeBleDeviceWrapper) {
		this.plugin = plugin;
		this.device = device;
	}

	get connected(): boolean {
		return this.isConnected;
	}

	async connect(): Promise<NativeBleServer> {
		await this.plugin.connect({ deviceId: this.device.id });
		this.isConnected = true;
		return this;
	}

	async getPrimaryService(uuid: string): Promise<NativeBleService> {
		let svc = this.services.get(uuid);
		if (!svc) {
			svc = new NativeBleService(this.plugin, this.device, uuid);
			this.services.set(uuid, svc);
		}
		return svc;
	}

	disconnect(): void {
		this.isConnected = false;
		void this.plugin.disconnect({ deviceId: this.device.id }).catch(() => undefined);
	}

	/** Called by the shim when the native link drops. */
	markDisconnected(): void {
		this.isConnected = false;
	}

	findCharacteristic(serviceUuid: string, characteristicUuid: string): NativeBleCharacteristic | null {
		return this.services.get(serviceUuid)?.findCharacteristic(characteristicUuid) ?? null;
	}
}

type DisconnectListener = (ev: Event) => void;

export class NativeBleDeviceWrapper {
	readonly id: string;
	readonly name: string;
	readonly gatt: NativeBleServer;
	private listeners = new Set<DisconnectListener>();

	constructor(plugin: BleBridgePlugin, info: NativeBleDevice) {
		this.id = info.deviceId;
		this.name = info.name ?? '';
		this.gatt = new NativeBleServer(plugin, this);
	}

	addEventListener(type: 'gattserverdisconnected', listener: DisconnectListener): void {
		if (type !== 'gattserverdisconnected') return;
		this.listeners.add(listener);
	}

	removeEventListener(type: 'gattserverdisconnected', listener: DisconnectListener): void {
		if (type !== 'gattserverdisconnected') return;
		this.listeners.delete(listener);
	}

	notifyDisconnected(): void {
		this.gatt.markDisconnected();
		const event = { type: 'gattserverdisconnected', target: this } as unknown as Event;
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// One listener throwing must not starve the others.
			}
		}
	}
}

export class NativeBluetoothShim {
	private plugin: BleBridgePlugin;
	private devices = new Map<string, NativeBleDeviceWrapper>();
	private subscribed = false;

	constructor(plugin: BleBridgePlugin) {
		this.plugin = plugin;
	}

	async requestDevice(options?: BleRequestOptions): Promise<NativeBleDeviceWrapper> {
		const filters = options?.filters ?? [];
		let res: { device?: NativeBleDevice };
		try {
			res = await this.plugin.requestDevice({ filters });
		} catch (err) {
			throw normaliseRequestError(err);
		}
		if (!res?.device?.deviceId) {
			const e = new Error('No device selected');
			e.name = 'NotFoundError';
			throw e;
		}
		return this.wrap(res.device);
	}

	private wrap(info: NativeBleDevice): NativeBleDeviceWrapper {
		let device = this.devices.get(info.deviceId);
		if (!device) {
			device = new NativeBleDeviceWrapper(this.plugin, info);
			this.devices.set(info.deviceId, device);
		}
		return device;
	}

	listen(): void {
		if (this.subscribed) return;
		this.subscribed = true;
		this.plugin
			.addListener('characteristicValue', (payload) => this.handleValue(payload))
			.catch(() => {
				this.subscribed = false;
			});
		this.plugin
			.addListener('disconnected', (payload) => this.handleDisconnected(payload))
			.catch(() => {
				this.subscribed = false;
			});
	}

	private handleValue(payload: NativeCharacteristicValue): void {
		if (!payload?.deviceId || !payload.data) return;
		const ch = this.devices
			.get(payload.deviceId)
			?.gatt.findCharacteristic(payload.serviceUuid, payload.characteristicUuid);
		// Notifications can only be enabled after the transport has looked up
		// the characteristic, so a missing one is a stray late packet.
		if (!ch) return;
		ch.receive(base64ToBytes(payload.data));
	}

	private handleDisconnected(payload: NativeDisconnected): void {
		if (!payload?.deviceId) return;
		// The transport checks device identity in its listener, so the same
		// wrapper has to survive a drop for the reconnect loop to find it.
		this.devices.get(payload.deviceId)?.notifyDisconnected();
	}
}

export function createBluetoothShim(): NativeBluetoothShim {
	const shim = new NativeBluetoothShim(registerPlugin<BleBridgePlugin>('BleBridge'));
	shim.listen();
	return shim;
}
