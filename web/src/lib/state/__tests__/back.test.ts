import { describe, expect, it, vi } from 'vitest';
import { backStack, handleBack } from '../back';

function deps(overrides: Partial<Parameters<typeof handleBack>[0]> = {}) {
	return {
		section: vi.fn(() => 'overview'),
		goOverview: vi.fn(),
		minimize: vi.fn(),
		...overrides,
	};
}

describe('backStack', () => {
	it('runs the newest handler first and stops when one consumes the press', () => {
		const order: string[] = [];
		const offA = backStack.push(() => {
			order.push('a');
			return true;
		});
		const offB = backStack.push(() => {
			order.push('b');
			return true;
		});
		expect(backStack.dispatch()).toBe(true);
		expect(order).toEqual(['b']);
		offA();
		offB();
	});

	it('falls through handlers that decline the press', () => {
		const offDecline = backStack.push(() => false);
		const offTake = backStack.push(() => true);
		expect(backStack.dispatch()).toBe(true);
		offTake();
		expect(backStack.dispatch()).toBe(false);
		offDecline();
	});

	it('removes a handler when its unregister function is called', () => {
		const handler = vi.fn(() => true);
		const off = backStack.push(handler);
		off();
		backStack.dispatch();
		expect(handler).not.toHaveBeenCalled();
	});
});

describe('handleBack', () => {
	it('lets an open surface consume the press before navigating', () => {
		const d = deps({ section: () => 'modes' });
		const off = backStack.push(() => true);
		handleBack(d);
		off();
		expect(d.goOverview).not.toHaveBeenCalled();
		expect(d.minimize).not.toHaveBeenCalled();
	});

	it('returns to overview from any other section', () => {
		const d = deps({ section: () => 'mapping' });
		handleBack(d);
		expect(d.goOverview).toHaveBeenCalledOnce();
		expect(d.minimize).not.toHaveBeenCalled();
	});

	it('minimizes the app from overview instead of exiting', () => {
		const d = deps();
		handleBack(d);
		expect(d.minimize).toHaveBeenCalledOnce();
		expect(d.goOverview).not.toHaveBeenCalled();
	});
});
