import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BleBridgePlugin, NativeBleDevice, NativeCharacteristicValue, NativeDisconnected } from '../bluetooth';

const hoisted = vi.hoisted(() => ({
	plugin: null as unknown as BleBridgePlugin,
}));

vi.mock('@capacitor/core', () => ({
	registerPlugin: () => hoisted.plugin,
}));

import { installNativeBridges } from '../bootstrap';
import {
	NativeBleCharacteristic,
	NativeBleDeviceWrapper,
	NativeBluetoothShim,
	type BleRequestOptions,
} from '../bluetooth';
import { bytesToBase64 } from '../usb';

const SERVICE = 'b6f40001-9c8e-4f2a-a1d3-0b7e5c9a2f10';
const TX = 'b6f40002-9c8e-4f2a-a1d3-0b7e5c9a2f10';
const RX = 'b6f40003-9c8e-4f2a-a1d3-0b7e5c9a2f10';

function deviceInfo(overrides: Partial<NativeBleDevice> = {}): NativeBleDevice {
	return { deviceId: 'AA:BB:CC:DD:EE:FF', name: 'OpenPuck 1234', ...overrides };
}

function makePlugin(overrides: Partial<BleBridgePlugin> = {}) {
	let valueCallback: ((payload: NativeCharacteristicValue) => void) | null = null;
	let disconnectCallback: ((payload: NativeDisconnected) => void) | null = null;
	const plugin: BleBridgePlugin = {
		requestDevice: vi.fn(async () => ({ device: deviceInfo() })),
		connect: vi.fn(async () => ({ deviceId: deviceInfo().deviceId })),
		disconnect: vi.fn(async () => undefined),
		startNotifications: vi.fn(async () => undefined),
		write: vi.fn(async () => undefined),
		addListener: vi.fn(async (eventName, cb) => {
			if (eventName === 'characteristicValue') valueCallback = cb as never;
			else disconnectCallback = cb as never;
			return { remove: async () => undefined };
		}),
		...overrides,
	};
	return {
		plugin,
		emitValue: (payload: NativeCharacteristicValue) => valueCallback?.(payload),
		emitDisconnect: (payload: NativeDisconnected) => disconnectCallback?.(payload),
	};
}

afterEach(() => {
	hoisted.plugin = null as unknown as BleBridgePlugin;
});

describe('NativeBluetoothShim', () => {
	it('forwards requestDevice filters and reuses the device wrapper', async () => {
		const { plugin } = makePlugin();
		const shim = new NativeBluetoothShim(plugin);
		const options: BleRequestOptions = { filters: [{ services: [SERVICE] }] };
		const d = await shim.requestDevice(options);
		expect(plugin.requestDevice).toHaveBeenCalledWith({ filters: options.filters });
		expect(d).toBeInstanceOf(NativeBleDeviceWrapper);
		expect(d.id).toBe('AA:BB:CC:DD:EE:FF');
		expect(d.name).toBe('OpenPuck 1234');
		expect(d.gatt.connected).toBe(false);

		const again = await shim.requestDevice(options);
		expect(again).toBe(d);
	});

	it('maps a cancelled picker to NotFoundError and a missing device to the same', async () => {
		const cancelled = makePlugin({
			requestDevice: vi.fn(async () => {
				throw new Error('No device selected');
			}) as never,
		});
		const shim = new NativeBluetoothShim(cancelled.plugin);
		await expect(shim.requestDevice({ filters: [] })).rejects.toMatchObject({ name: 'NotFoundError' });

		const empty = makePlugin({ requestDevice: vi.fn(async () => ({})) as never });
		const emptyShim = new NativeBluetoothShim(empty.plugin);
		await expect(emptyShim.requestDevice({ filters: [] })).rejects.toMatchObject({ name: 'NotFoundError' });
	});

	it('keeps other request errors as plain errors', async () => {
		const { plugin } = makePlugin({
			requestDevice: vi.fn(async () => {
				throw new Error('Bluetooth is turned off');
			}) as never,
		});
		const shim = new NativeBluetoothShim(plugin);
		await expect(shim.requestDevice({ filters: [] })).rejects.toThrow('Bluetooth is turned off');
	});

	it('connects, resolves service/characteristics and tracks connected state', async () => {
		const { plugin } = makePlugin();
		const shim = new NativeBluetoothShim(plugin);
		const d = await shim.requestDevice({ filters: [] });
		const server = await d.gatt.connect();
		expect(server).toBe(d.gatt);
		expect(plugin.connect).toHaveBeenCalledWith({ deviceId: d.id });
		expect(d.gatt.connected).toBe(true);

		const svc = await server.getPrimaryService(SERVICE);
		const tx = await svc.getCharacteristic(TX);
		expect(tx).toBeInstanceOf(NativeBleCharacteristic);
		expect(await svc.getCharacteristic(TX)).toBe(tx);
		expect(await server.getPrimaryService(SERVICE)).toBe(svc);

		d.gatt.disconnect();
		expect(plugin.disconnect).toHaveBeenCalledWith({ deviceId: d.id });
		expect(d.gatt.connected).toBe(false);
	});

	it('encodes writes as base64 and starts notifications with the characteristic UUIDs', async () => {
		const { plugin } = makePlugin();
		const shim = new NativeBluetoothShim(plugin);
		const d = await shim.requestDevice({ filters: [] });
		const svc = await d.gatt.connect().then((s) => s.getPrimaryService(SERVICE));
		const rx = await svc.getCharacteristic(RX);

		await rx.writeValueWithResponse(Uint8Array.of(1, 2, 3));
		expect(plugin.write).toHaveBeenCalledWith({
			deviceId: d.id,
			serviceUuid: SERVICE,
			characteristicUuid: RX,
			data: bytesToBase64(Uint8Array.of(1, 2, 3)),
		});

		const tx = await svc.getCharacteristic(TX);
		expect(await tx.startNotifications()).toBe(tx);
		expect(plugin.startNotifications).toHaveBeenCalledWith({
			deviceId: d.id,
			serviceUuid: SERVICE,
			characteristicUuid: TX,
		});
	});

	it('delivers notifications with an exact offset-zero DataView and target characteristic', async () => {
		const { plugin, emitValue } = makePlugin();
		const shim = new NativeBluetoothShim(plugin);
		shim.listen();
		const d = await shim.requestDevice({ filters: [] });
		const svc = await d.gatt.connect().then((s) => s.getPrimaryService(SERVICE));
		const tx = await svc.getCharacteristic(TX);

		const seen: { target: unknown; bytes: number[]; bufferSize: number }[] = [];
		const listener = (ev: Event) => {
			const v = tx.value!;
			seen.push({
				target: (ev as unknown as { target: unknown }).target,
				bytes: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)),
				bufferSize: v.buffer.byteLength,
			});
		};
		tx.addEventListener('characteristicvaluechanged', listener);

		emitValue({
			deviceId: d.id,
			serviceUuid: SERVICE,
			characteristicUuid: TX,
			data: bytesToBase64(Uint8Array.of(0xa5, 2, 7, 8)),
		});
		expect(seen).toEqual([{ target: tx, bytes: [0xa5, 2, 7, 8], bufferSize: 4 }]);
		expect(tx.value!.byteOffset).toBe(0);

		// A notification for a characteristic nobody looked up is ignored.
		emitValue({
			deviceId: d.id,
			serviceUuid: SERVICE,
			characteristicUuid: RX,
			data: bytesToBase64(Uint8Array.of(9)),
		});
		expect(seen).toHaveLength(1);

		tx.removeEventListener('characteristicvaluechanged', listener);
		emitValue({
			deviceId: d.id,
			serviceUuid: SERVICE,
			characteristicUuid: TX,
			data: bytesToBase64(Uint8Array.of(1)),
		});
		expect(seen).toHaveLength(1);
	});

	it('dispatches gattserverdisconnected on the same device wrapper and marks it disconnected', async () => {
		const { plugin, emitDisconnect } = makePlugin();
		const shim = new NativeBluetoothShim(plugin);
		shim.listen();
		const d = await shim.requestDevice({ filters: [] });
		await d.gatt.connect();
		const events: unknown[] = [];
		d.addEventListener('gattserverdisconnected', (ev) => {
			events.push((ev as unknown as { target: unknown }).target);
		});

		emitDisconnect({ deviceId: d.id });
		expect(events).toEqual([d]);
		expect(d.gatt.connected).toBe(false);

		// Reconnecting after a drop must reuse the same device object, because
		// the transport's reconnect loop keeps holding it.
		await d.gatt.connect();
		expect(d.gatt.connected).toBe(true);
		expect(plugin.connect).toHaveBeenCalledTimes(2);
	});

	it('does not create a wrapper for an unknown device disconnect', () => {
		const { plugin, emitDisconnect } = makePlugin();
		const shim = new NativeBluetoothShim(plugin);
		shim.listen();
		expect(() => emitDisconnect({ deviceId: 'unknown' })).not.toThrow();
	});
});

describe('installNativeBridges', () => {
	it('installs navigator.usb and navigator.bluetooth backed by the native plugins', async () => {
		const ble = makePlugin();
		hoisted.plugin = ble.plugin;
		installNativeBridges();
		try {
			const nav = navigator as unknown as {
				usb?: unknown;
				bluetooth?: NativeBluetoothShim;
			};
			expect(nav.usb).toBeDefined();
			expect(nav.bluetooth).toBeInstanceOf(NativeBluetoothShim);
			const d = await nav.bluetooth!.requestDevice({ filters: [{ services: [SERVICE] }] });
			expect(d.name).toBe('OpenPuck 1234');
			expect(ble.plugin.requestDevice).toHaveBeenCalledWith({ filters: [{ services: [SERVICE] }] });
		} finally {
			delete (navigator as unknown as { usb?: unknown }).usb;
			delete (navigator as unknown as { bluetooth?: unknown }).bluetooth;
			delete (navigator as unknown as { hid?: unknown }).hid;
		}
	});
});
