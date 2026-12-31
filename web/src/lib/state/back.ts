/**
 * Android hardware back button routing.
 *
 * <p>The WebView has no history of its own (the panel is a single page), so
 * without this the back gesture would leave the app from any screen. Handlers
 * register while a transient surface is open (dialog, sheet, popover) or when
 * the app itself wants to handle back (closing panels); the newest one that
 * returns true consumes the press. Otherwise back returns to Overview, and
 * from Overview it sends the app to the background instead of killing it.
 */

type BackHandler = () => boolean;

const handlers: BackHandler[] = [];

export const backStack = {
	/** Registers a handler; the returned function removes it. */
	push(handler: BackHandler): () => void {
		handlers.push(handler);
		return () => {
			const i = handlers.indexOf(handler);
			if (i >= 0) handlers.splice(i, 1);
		};
	},

	/** Runs handlers newest-first; true if one consumed the press. */
	dispatch(): boolean {
		for (let i = handlers.length - 1; i >= 0; i--) {
			if (handlers[i]()) return true;
		}
		return false;
	},
};

export interface BackDeps {
	section: () => string;
	goOverview: () => void;
	minimize: () => void;
}

export function handleBack(deps: BackDeps): void {
	if (backStack.dispatch()) return;
	if (deps.section() !== 'overview') {
		deps.goOverview();
		return;
	}
	deps.minimize();
}
