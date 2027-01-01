<script lang="ts">
	import { sectionsFor, ui, type SectionId } from '$lib/state/ui.svelte';
	import { device } from '$lib/state/device.svelte';
	import { logs } from '$lib/state/log.svelte';
	import { panels, type PanelId } from '$lib/state/panels.svelte';
	import { theme } from '$lib/state/theme.svelte';
	import { adsState } from '$lib/state/ads.svelte';
	import { showPrivacyOptions } from '$lib/native/ads';
	import { backStack } from '$lib/state/back';
	import ConfirmDialog, { type ConfirmSpec } from '$lib/components/ConfirmDialog.svelte';
	import { Dialog, Portal } from '@skeletonlabs/skeleton-svelte';
	import CheckIcon from '@lucide/svelte/icons/check';
	import CookieIcon from '@lucide/svelte/icons/cookie';
	import MoonIcon from '@lucide/svelte/icons/moon';
	import PanelsTopLeftIcon from '@lucide/svelte/icons/panels-top-left';
	import SunIcon from '@lucide/svelte/icons/sun';

	// Five slots is the comfortable Material limit; the four most-used sections
	// stay one tap away and the rest live behind "More".
	const PRIMARY: SectionId[] = ['overview', 'modes', 'mapping', 'feel'];

	let moreOpen = $state(false);
	let confirming = $state<ConfirmSpec | null>(null);

	$effect(() => {
		if (!moreOpen) return;
		return backStack.push(() => {
			moreOpen = false;
			return true;
		});
	});

	const available = $derived(sectionsFor(device));
	const primary = $derived(
		PRIMARY.map((id) => available.find((s) => s.id === id)).filter((s): s is NonNullable<typeof s> => !!s),
	);
	const overflow = $derived(available.filter((s) => !PRIMARY.includes(s.id)));
	const overflowActive = $derived(overflow.some((s) => s.id === ui.section));

	const PANEL_LABELS: Record<PanelId, string> = { logs: 'Logs', capture: 'Capture', trail: 'Loop trail' };

	function go(id: SectionId, locked: boolean) {
		moreOpen = false;
		if (!locked) {
			ui.go(id);
			return;
		}
		confirming = {
			title: 'Firmware update is beta',
			body: [
				'Firmware update is still being tested and may not work correctly.',
				'A bad image or interrupted recovery path can leave you needing UF2 DFU to recover.',
				'Enable beta mode before using this feature.',
			],
			confirmLabel: 'Enable beta',
			onConfirm: () => {
				ui.beta = true;
				ui.go(id);
			},
		};
	}

	function togglePanel(id: PanelId) {
		moreOpen = false;
		panels.toggle(id);
	}

	async function privacy() {
		moreOpen = false;
		const ok = await showPrivacyOptions();
		if (ok) logs.info('privacy options opened');
		else logs.warn('privacy options are not available right now');
	}
</script>

<nav
	class="border-app-line bg-app-chrome flex shrink-0 items-stretch border-t pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] lg:hidden"
	aria-label="Sections"
>
	{#each primary as s (s.id)}
		{@const Icon = s.icon}
		<button
			type="button"
			onclick={() => go(s.id, false)}
			aria-current={ui.section === s.id ? 'page' : undefined}
			class="flex min-h-16 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[10px] font-medium transition-colors
				{ui.section === s.id ? 'text-primary-700-300' : 'text-app-muted active:bg-app-hover'}"
		>
			<Icon size={21} />
			<span class="truncate">{s.label}</span>
		</button>
	{/each}

	<button
		type="button"
		onclick={() => (moreOpen = true)}
		aria-haspopup="dialog"
		aria-current={overflowActive ? 'page' : undefined}
		class="flex min-h-16 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[10px] font-medium transition-colors
			{overflowActive || moreOpen ? 'text-primary-700-300' : 'text-app-muted active:bg-app-hover'}"
	>
		<PanelsTopLeftIcon size={21} />
		<span>More</span>
	</button>
</nav>

<Dialog open={moreOpen} onOpenChange={(e) => (moreOpen = e.open)}>
	<Portal>
		<Dialog.Backdrop class="fixed inset-0 z-100 bg-black/60" />
		<Dialog.Positioner class="fixed inset-0 z-100 flex items-end justify-center sm:items-center sm:p-4">
			<Dialog.Content
				class="bg-app-card border-app-line rounded-container max-h-[85dvh] w-full overflow-y-auto border p-4 shadow-2xl sm:w-[min(420px,94vw)] max-sm:pr-[max(1rem,env(safe-area-inset-right))] max-sm:pb-[max(1rem,env(safe-area-inset-bottom))] max-sm:pl-[max(1rem,env(safe-area-inset-left))]"
			>
				<Dialog.Title class="text-app-muted mb-2 text-xs font-semibold tracking-[0.08em] uppercase">More</Dialog.Title>

				<div class="flex flex-col">
					{#each overflow as s (s.id)}
						{@const Icon = s.icon}
						{@const locked = s.beta && !ui.beta && !device.isDongle}
						<button
							type="button"
							onclick={() => go(s.id, !!locked)}
							class="rounded-base flex min-h-12 items-center gap-3 px-2 text-left text-sm transition-colors
								{ui.section === s.id
								? 'bg-primary-500/15 text-primary-700-300'
								: 'text-app-strong hover:bg-app-hover active:bg-app-hover'}"
						>
							<Icon size={18} class="shrink-0" />
							<span class="flex-1">{s.label}</span>
							{#if locked}
								<span class="text-warning-700-300 text-[10px] font-semibold tracking-wide uppercase">beta</span>
							{/if}
						</button>
					{/each}
				</div>

				<h3 class="text-app-muted mt-4 mb-2 text-xs font-semibold tracking-[0.08em] uppercase">Panels</h3>
				<div class="flex flex-col">
					{#each Object.entries(PANEL_LABELS) as [id, label] (id)}
						<button
							type="button"
							onclick={() => togglePanel(id as PanelId)}
							class="rounded-base text-app-strong hover:bg-app-hover flex min-h-12 items-center gap-3 px-2 text-left text-sm"
						>
							<span class="text-primary-700-300 flex w-4 justify-center">
								{#if panels.panels[id as PanelId].open}<CheckIcon size={16} />{/if}
							</span>
							{label}
						</button>
					{/each}
					<button
						type="button"
						onclick={() => theme.toggle()}
						class="rounded-base text-app-strong hover:bg-app-hover flex min-h-12 items-center gap-3 px-2 text-left text-sm"
					>
						<span class="flex w-4 justify-center">
							{#if theme.mode === 'dark'}<MoonIcon size={16} />{:else}<SunIcon size={16} />{/if}
						</span>
						{theme.mode === 'dark' ? 'Dark' : 'Light'} theme
					</button>
					{#if adsState.privacyOptionsRequired}
						<button
							type="button"
							onclick={privacy}
							class="rounded-base text-app-strong hover:bg-app-hover flex min-h-12 items-center gap-3 px-2 text-left text-sm"
						>
							<span class="flex w-4 justify-center"><CookieIcon size={16} /></span>
							Privacy options
						</button>
					{/if}
				</div>

				{#if logs.entries.length > 0}
					<p class="text-app-faint mt-3 px-2 text-[11px]">{logs.entries.length} log entries</p>
				{/if}
			</Dialog.Content>
		</Dialog.Positioner>
	</Portal>
</Dialog>

<ConfirmDialog spec={confirming} onCancel={() => (confirming = null)} />
