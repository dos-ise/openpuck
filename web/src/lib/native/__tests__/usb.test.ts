import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NativeDevice, UsbBridgePlugin, UsbEventPayload } from '../usb';

const hoisted = vi.hoisted(() => ({
	plugin: null as unknown as UsbBridgePlugin,
}));

vi.mock('@capacitor/core', () => ({
	registerPlugin: () => hoisted.plugin,
}));

import { installNativeBridges } from '../bootstrap';
import { NativeUsbDevice, NativeUsbShim, base64ToBytes, bytesToBase64, type NativeConfiguration } from '../usb';

const CONFIG: NativeConfiguration = {
	configurationValue: 1,
	interfaces: [
		{
			interfaceNumber: 0,
			alternate: {
				alternateSetting: 0,
				interfaceClass: 0xff,
				interfaceSubclass: 0,
				interfaceProtocol: 0,
				endpoints: [
					{ endpointNumber: 1, direction: 'out', type: 'bulk', packetSize: 64 },
					{ endpointNumber: 2, direction: 'in', type: 'bulk', packetSize: 64 },
				],
			},
			alternates: [],
		},
	],
};

function deviceInfo(overrides: Partial<NativeDevice> = {}): NativeDevice {
	return {
		deviceId: '/dev/bus/usb/001/002',
		vendorId: 0x28de,
		productId: 0x1305,
		deviceName: '/dev/bus/usb/001/002',
		serialNumber: 'ABC123',
		manufacturerName: 'Valve',
		productName: 'Steam Controller Puck',
		configuration: CONFIG,
		...overrides,
	};
}

function makePlugin(overrides: Partial<UsbBridgePlugin> = {}) {
	let eventCallback: ((payload: UsbEventPayload) => void) | null = null;
	const plugin: UsbBridgePlugin = {
		getDevices: vi.fn(async () => ({ devices: [deviceInfo()] })),
		requestDevice: vi.fn(async () => ({ device: deviceInfo() })),
		open: vi.fn(async () => undefined),
		close: vi.fn(async () => undefined),
		selectConfiguration: vi.fn(async () => ({ configuration: CONFIG })),
		claimInterface: vi.fn(async () => undefined),
		releaseInterface: vi.fn(async () => undefined),
		transferOut: vi.fn(async () => ({ status: 'ok' as const, bytesWritten: 3 })),
		transferIn: vi.fn(async () => ({ status: 'ok' as const, data: bytesToBase64(Uint8Array.of(0xa5, 2, 7, 8)) })),
		controlTransferOut: vi.fn(async () => ({ status: 'ok' as const, bytesWritten: 0 })),
		controlTransferIn: vi.fn(async () => ({ status: 'ok' as const, data: bytesToBase64(Uint8Array.of(1, 2)) })),
		addListener: vi.fn(async (_eventName: 'usbEvent', cb: (payload: UsbEventPayload) => void) => {
			eventCallback = cb;
			return { remove: async () => undefined };
		}),
		...overrides,
	};
	return { plugin, emit: (payload: UsbEventPayload) => eventCallback?.(payload) };
}

afterEach(() => {
	hoisted.plugin = null as unknown as UsbBridgePlugin;
});

describe('base64 helpers', () => {
	it('round-trips arbitrary bytes including a chunk-spanning buffer', () => {
		const bytes = new Uint8Array(0x10000 + 17);
		for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37) & 0xff;
		expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(Array.from(bytes));
		expect(base64ToBytes(bytesToBase64(new Uint8Array(0))).length).toBe(0);
	});
});

describe('NativeUsbShim', () => {
	it('forwards requestDevice filters and reuses the device wrapper', async () => {
		const { plugin } = makePlugin();
		const shim = new NativeUsbShim(plugin);
		const filters = [{ vendorId: 0x28de }];
		const d = await shim.requestDevice({ filters });
		expect(plugin.requestDevice).toHaveBeenCalledWith({ filters });
		expect(d).toBeInstanceOf(NativeUsbDevice);
		expect(d.vendorId).toBe(0x28de);
		expect(d.productId).toBe(0x1305);
		expect(d.serialNumber).toBe('ABC123');
		expect(d.configuration).toBeNull();

		const [listed] = await shim.getDevices();
		expect(listed).toBe(d);
	});

	it('rejects when native requestDevice resolves without a device', async () => {
		const { plugin } = makePlugin({ requestDevice: vi.fn(async () => ({})) as never });
		const shim = new NativeUsbShim(plugin);
		await expect(shim.requestDevice({ filters: [] })).rejects.toThrow('No device selected');
	});

	it('sets configuration only after selectConfiguration', async () => {
		const { plugin } = makePlugin();
		const shim = new NativeUsbShim(plugin);
		const d = await shim.requestDevice({ filters: [] });
		await d.selectConfiguration(1);
		expect(plugin.selectConfiguration).toHaveBeenCalledWith({ deviceId: d.deviceId, configurationValue: 1 });
		expect(d.configuration).toEqual(CONFIG);
		await d.close();
		expect(d.configuration).toBeNull();
	});

	it('encodes transferOut data as base64', async () => {
		const { plugin } = makePlugin();
		const d = new NativeUsbDevice(plugin, deviceInfo());
		const res = await d.transferOut(1, Uint8Array.of(1, 2, 3));
		expect(plugin.transferOut).toHaveBeenCalledWith({
			deviceId: d.deviceId,
			endpointNumber: 1,
			data: bytesToBase64(Uint8Array.of(1, 2, 3)),
		});
		expect(res).toEqual({ status: 'ok', bytesWritten: 3 });
	});

	it('returns transferIn data in an exact, offset-zero DataView', async () => {
		const { plugin } = makePlugin({
			transferIn: vi.fn(async () => ({ status: 'ok' as const, data: bytesToBase64(Uint8Array.of(0xa5, 2, 7, 8)) })),
		});
		const d = new NativeUsbDevice(plugin, deviceInfo());
		const r = await d.transferIn(2, 256);
		expect(r.status).toBe('ok');
		expect(r.data!.byteOffset).toBe(0);
		expect(r.data!.byteLength).toBe(4);
		expect(r.data!.buffer.byteLength).toBe(4);
		expect(Array.from(new Uint8Array(r.data!.buffer))).toEqual([0xa5, 2, 7, 8]);
	});

	it('maps cancelled reads to stall and rejects on disconnect or error', async () => {
		const transferIn = vi
			.fn()
			.mockResolvedValueOnce({ status: 'cancelled' })
			.mockResolvedValueOnce({ status: 'disconnect' })
			.mockResolvedValueOnce({ status: 'error' });
		const { plugin } = makePlugin({ transferIn });
		const d = new NativeUsbDevice(plugin, deviceInfo());

		await expect(d.transferIn(2, 64)).resolves.toEqual({ status: 'stall' });
		await expect(d.transferIn(2, 64)).rejects.toThrow('disconnected');
		await expect(d.transferIn(2, 64)).rejects.toThrow('transfer in failed');
	});

	it('maps controlTransferOut setup to the native bitfields', async () => {
		const { plugin } = makePlugin();
		const d = new NativeUsbDevice(plugin, deviceInfo());
		await d.controlTransferOut({
			requestType: 'class',
			recipient: 'interface',
			request: 0x22,
			value: 0x01,
			index: 1,
		});
		expect(plugin.controlTransferOut).toHaveBeenCalledWith({
			deviceId: d.deviceId,
			requestType: 'class',
			recipient: 'interface',
			request: 0x22,
			value: 1,
			index: 1,
			data: '',
		});
	});

	it('dispatches connect and disconnect events with the cached wrapper', async () => {
		const { plugin, emit } = makePlugin();
		const shim = new NativeUsbShim(plugin);
		const events: string[] = [];
		const seen: unknown[] = [];
		const onConnect = (e: { type: string; device: NativeUsbDevice }) => {
			events.push(`connect:${e.device.productId.toString(16)}`);
			seen.push(e.device);
		};
		const onDisconnect = (e: { type: string; device: NativeUsbDevice }) => {
			events.push('disconnect');
			seen.push(e.device);
		};
		shim.addEventListener('connect', onConnect);
		shim.addEventListener('disconnect', onDisconnect);
		expect(plugin.addListener).toHaveBeenCalledTimes(1);

		const d = await shim.requestDevice({ filters: [] });
		emit({ type: 'disconnect', device: deviceInfo() });
		emit({ type: 'connect', device: deviceInfo() });
		emit({ type: 'disconnect', device: deviceInfo() });

		expect(events).toEqual(['disconnect', 'connect:1305', 'disconnect']);
		expect(seen[0]).toBe(d);
		expect(seen[2]).toBe(seen[1]);

		shim.removeEventListener('disconnect', onDisconnect);
		events.length = 0;
		emit({ type: 'disconnect', device: deviceInfo() });
		expect(events).toEqual([]);
	});

	it('invokes onconnect/ondisconnect handlers and ignores malformed events', async () => {
		const { plugin, emit } = makePlugin();
		const shim = new NativeUsbShim(plugin);
		const onconnect = vi.fn();
		shim.onconnect = onconnect;
		expect(shim.onconnect).toBe(onconnect);
		emit({ type: 'connect', device: deviceInfo() });
		emit({ type: 'bogus', device: deviceInfo() } as never);
		emit({ type: 'connect', device: undefined } as never);
		expect(onconnect).toHaveBeenCalledTimes(1);
		shim.onconnect = null;
		expect(shim.onconnect).toBeNull();
	});
});

describe('installNativeBridges', () => {
	it('installs navigator.usb backed by the UsbBridge plugin', async () => {
		const { plugin } = makePlugin();
		hoisted.plugin = plugin;
		installNativeBridges();
		try {
			const usb = (navigator as unknown as { usb: NativeUsbShim }).usb;
			expect(usb).toBeInstanceOf(NativeUsbShim);
			const devices = await usb.getDevices();
			expect(devices).toHaveLength(1);
			expect(plugin.getDevices).toHaveBeenCalled();
		} finally {
			delete (navigator as unknown as { usb?: NativeUsbShim }).usb;
			delete (navigator as unknown as { bluetooth?: unknown }).bluetooth;
			delete (navigator as unknown as { hid?: unknown }).hid;
		}
	});
});
