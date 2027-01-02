import { Capacitor } from '@capacitor/core';
import { mount } from 'svelte';
import './app.css';

// The native bridges must be in place before the device state module is
// evaluated: it captures `usbSupported`/`supported` as module constants.
async function boot() {
	if (Capacitor.isNativePlatform()) {
		const { installNativeBridges } = await import('$lib/native/bootstrap');
		installNativeBridges();
	}
	const { default: App } = await import('./App.svelte');
	return mount(App, { target: document.getElementById('app')! });
}

export default boot();
