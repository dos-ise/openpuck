import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HidBridgePlugin, HidEventPayload, NativeHidDeviceInfo } from '../hid';

const hoisted = vi.hoisted(() => ({
	plugin: null as unknown as HidBridgePlugin,
}));

vi.mock('@capacitor/core', () => ({
	registerPlugin: () => hoisted.plugin,
}));

import { installNativeBridges } from '../bootstrap';
import { NativeHidDeviceWrapper, NativeHidShim } from '../hid';
import { base64ToBytes, bytesToBase64 } from '../usb';

const PUCK = {
	usagePage: 0xff00,
	usage: 0x01,
};

function deviceInfo(overrides: Partial<NativeHidDeviceInfo> = {}): NativeHidDeviceInfo {
	return {
		deviceId: '/dev/bus/usb/001/002#2',
		vendorId: 0x28de,
		productId: 0x1304,
		serialNumber: 'ABC123',
		productName: 'Valve Steam Controller Puck',
		collections: [PUCK],
		...overrides,
	};
}

function makePlugin(overrides: Partial<HidBridgePlugin> = {}) {
	let eventCallback: ((payload: HidEventPayload) => void) | null = null;
	const plugin: HidBridgePlugin = {
		getDevices: vi.fn(async () => ({ devices: [deviceInfo()] })),
		requestDevice: vi.fn(async () => ({ devices: [deviceInfo()] })),
		open: vi.fn(async () => undefined),
		close: vi.fn(async () => undefined),
		sendFeatureReport: vi.fn(async () => undefined),
		receiveFeatureReport: vi.fn(async () => ({ data: bytesToBase64(Uint8Array.of(2, 0xa3, 0x18)) })),
		addListener: vi.fn(async (_eventName: 'hidEvent', cb: (payload: HidEventPayload) => void) => {
			eventCallback = cb;
			return { remove: async () => undefined };
		}),
		...overrides,
	};
	return { plugin, emit: (payload: HidEventPayload) => eventCallback?.(payload) };
}

afterEach(() => {
	hoisted.plugin = null as unknown as HidBridgePlugin;
});

describe('NativeHidShim', () => {
	it('forwards requestDevice filters, wraps every interface and reuses wrappers', async () => {
		const { plugin } = makePlugin({
			requestDevice: vi.fn(async () => ({
				devices: [deviceInfo(), deviceInfo({ deviceId: '/dev/bus/usb/001/002#3' })],
			})) as never,
		});
		const shim = new NativeHidShim(plugin);
		const filters = [{ vendorId: 0x28de, productId: 0x1304 }];
		const picked = await shim.requestDevice({ filters });
		expect(plugin.requestDevice).toHaveBeenCalledWith({ filters });
		expect(picked).toHaveLength(2);
		expect(picked[0]).toBeInstanceOf(NativeHidDeviceWrapper);
		expect(picked[0].vendorId).toBe(0x28de);
		expect(picked[0].productId).toBe(0x1304);
		expect(picked[0].serialNumber).toBe('ABC123');
		expect(picked[0].collections).toEqual([PUCK]);
		expect(picked[0].opened).toBe(false);

		const [listed] = await shim.getDevices();
		expect(listed).toBe(picked[0]);
	});

	it('maps a cancelled picker to NotFoundError and keeps other errors plain', async () => {
		const cancelled = makePlugin({
			requestDevice: vi.fn(async () => {
				throw new Error('No device selected');
			}) as never,
		});
		const shim = new NativeHidShim(cancelled.plugin);
		await expect(shim.requestDevice({ filters: [] })).rejects.toMatchObject({ name: 'NotFoundError' });

		const empty = makePlugin({ requestDevice: vi.fn(async () => ({ devices: [] })) as never });
		const emptyShim = new NativeHidShim(empty.plugin);
		await expect(emptyShim.requestDevice({ filters: [] })).rejects.toMatchObject({ name: 'NotFoundError' });

		const failed = makePlugin({
			requestDevice: vi.fn(async () => {
				throw new Error('No compatible HID device found');
			}) as never,
		});
		const failedShim = new NativeHidShim(failed.plugin);
		await expect(failedShim.requestDevice({ filters: [] })).rejects.toThrow('No compatible HID device found');
	});

	it('tracks opened state and requires open before feature transfers', async () => {
		const { plugin } = makePlugin();
		const shim = new NativeHidShim(plugin);
		const [d] = await shim.requestDevice({ filters: [] });

		await expect(d.sendFeatureReport(2, Uint8Array.of(1))).rejects.toThrow('opened first');
		await expect(d.receiveFeatureReport(2)).rejects.toThrow('opened first');

		await d.open();
		expect(plugin.open).toHaveBeenCalledWith({ deviceId: d.deviceId });
		expect(d.opened).toBe(true);
		// The engine calls open() opportunistically before every SET.
		await d.open();
		expect(plugin.open).toHaveBeenCalledTimes(1);

		await d.close();
		expect(plugin.close).toHaveBeenCalledWith({ deviceId: d.deviceId });
		expect(d.opened).toBe(false);
		await d.close();
		expect(plugin.close).toHaveBeenCalledTimes(1);
	});

	it('sends the 63-byte frame without a report-id prefix as base64', async () => {
		const { plugin } = makePlugin();
		const shim = new NativeHidShim(plugin);
		const [d] = await shim.requestDevice({ filters: [] });
		await d.open();
		const frame = new Uint8Array(63);
		frame[0] = 0xa3;
		await d.sendFeatureReport(2, frame);
		expect(plugin.sendFeatureReport).toHaveBeenCalledWith({
			deviceId: d.deviceId,
			reportId: 2,
			data: bytesToBase64(frame),
		});
	});

	it('returns the received feature report as an offset-zero DataView including the report id', async () => {
		const { plugin } = makePlugin({
			receiveFeatureReport: vi.fn(async () => ({
				data: bytesToBase64(Uint8Array.of(2, 0xa3, 0x18, 7)),
			})) as never,
		});
		const shim = new NativeHidShim(plugin);
		const [d] = await shim.requestDevice({ filters: [] });
		await d.open();
		const v = await d.receiveFeatureReport(2);
		expect(plugin.receiveFeatureReport).toHaveBeenCalledWith({ deviceId: d.deviceId, reportId: 2 });
		expect(v.byteOffset).toBe(0);
		expect(v.buffer.byteLength).toBe(4);
		expect(Array.from(new Uint8Array(v.buffer))).toEqual([2, 0xa3, 0x18, 7]);
		expect(Array.from(base64ToBytes(bytesToBase64(new Uint8Array(v.buffer))))).toEqual([2, 0xa3, 0x18, 7]);
	});

	it('dispatches connect on the shim and disconnect on the cached device wrapper', async () => {
		const { plugin, emit } = makePlugin();
		const shim = new NativeHidShim(plugin);
		const shimEvents: string[] = [];
		shim.addEventListener('connect', (ev) => shimEvents.push(ev.type));
		shim.addEventListener('disconnect', (ev) => shimEvents.push(ev.type));
		expect(plugin.addListener).toHaveBeenCalledTimes(1);
		shim.addEventListener('connect', () => undefined);
		expect(plugin.addListener).toHaveBeenCalledTimes(1);

		emit({ type: 'connect', device: deviceInfo() });
		expect(shimEvents).toEqual(['connect']);

		const [d] = await shim.requestDevice({ filters: [] });
		await d.open();
		const deviceEvents: unknown[] = [];
		d.addEventListener('disconnect', (ev) => deviceEvents.push((ev as unknown as { target: unknown }).target));

		emit({ type: 'disconnect', device: deviceInfo() });
		expect(deviceEvents).toHaveLength(1);
		expect(d.opened).toBe(false);
		expect(shimEvents).toEqual(['connect', 'disconnect']);

		// The engine matches interfaces by identity, so a reconnect must hand
		// back the same wrapper it already holds.
		emit({ type: 'connect', device: deviceInfo() });
		const [again] = await shim.getDevices();
		expect(again).toBe(d);
	});

	it('does not subscribe to native events until a listener is added', () => {
		const { plugin } = makePlugin();
		const shim = new NativeHidShim(plugin);
		expect(plugin.addListener).not.toHaveBeenCalled();
		shim.addEventListener('disconnect', () => undefined);
		expect(plugin.addListener).toHaveBeenCalledTimes(1);
	});

	it('ignores disconnect events for devices it never handed out', () => {
		const { plugin, emit } = makePlugin();
		const shim = new NativeHidShim(plugin);
		const seen: unknown[] = [];
		shim.addEventListener('disconnect', (ev) => seen.push(ev));
		expect(() => emit({ type: 'disconnect', device: deviceInfo({ deviceId: 'unknown' }) })).not.toThrow();
		expect(seen).toHaveLength(1);
	});
});

describe('installNativeBridges', () => {
	it('installs navigator.hid backed by the HidBridge plugin', async () => {
		const { plugin } = makePlugin();
		hoisted.plugin = plugin;
		installNativeBridges();
		try {
			const hid = (navigator as unknown as { hid: NativeHidShim }).hid;
			expect(hid).toBeInstanceOf(NativeHidShim);
			const devices = await hid.getDevices();
			expect(devices).toHaveLength(1);
			expect(plugin.getDevices).toHaveBeenCalled();
		} finally {
			delete (navigator as unknown as { usb?: unknown }).usb;
			delete (navigator as unknown as { bluetooth?: unknown }).bluetooth;
			delete (navigator as unknown as { hid?: unknown }).hid;
		}
	});
});
