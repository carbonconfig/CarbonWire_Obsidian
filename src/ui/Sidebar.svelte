<script lang="ts">
	import { untrack } from "svelte";
	import { SvelteSet } from "svelte/reactivity";
	import { filterCollections, rowsAbove, type CollectionNode } from "../core/storage/tree";
	import { icon } from "./actions";
	import CollectionsTree from "./CollectionsTree.svelte";
	import type { TreeDrop } from "./drag";
	import EnvironmentsPanel from "./EnvironmentsPanel.svelte";
	import HistoryPanel from "./HistoryPanel.svelte";
	import type { HistoryEntry } from "../obsidian/history";
	import type { EnvironmentEntry } from "../main";
	import type { MenuTarget } from "./tree-types";

	let {
		initial,
		initialEnvironments,
		initialActiveEnvironment,
		initialActivePath,
		initialExpanded,
		onExpandedChange,
		onOpen,
		onMenu,
		onAdd,
		onNewCollection,
		onNewEnvironment,
		onEditGlobals,
		onAddMenu,
		onImportMenu,
		onSelectEnvironment,
		onEditEnvironment,
		onSortMenu,
		onMove,
		onMoveCollection,
		onMoveEnvironment,
		onShowHistory,
		onOpenHistory,
		onHistoryMenu,
		onClearHistory,
	}: {
		initial: CollectionNode[];
		/** Environments, shared by every collection. */
		initialEnvironments: EnvironmentEntry[];
		initialActiveEnvironment: string;
		/** The request in the tab last focused. */
		initialActivePath: string | undefined;
		/** Rows left open last time. */
		initialExpanded: readonly string[];
		onExpandedChange: (expanded: string[]) => void;
		onOpen: (path: string) => void;
		onMenu: (event: MouseEvent, target: MenuTarget) => void;
		onAdd: (event: MouseEvent, target: MenuTarget) => void;
		onNewCollection: () => void;
		onNewEnvironment: () => void;
		onEditGlobals?: () => void;
		onAddMenu: (event: MouseEvent) => void;
		onImportMenu: (event: MouseEvent) => void;
		onSelectEnvironment: (name: string) => void;
		onEditEnvironment: (path: string) => void;
		onSortMenu: (event: MouseEvent) => void;
		onMove: TreeDrop["move"];
		onMoveCollection: TreeDrop["moveCollection"];
		onMoveEnvironment: (path: string, anchor: string, position: "before" | "after") => void;
		/** Called when History is first shown, so it loads only when needed. */
		onShowHistory: () => void;
		onOpenHistory: (entry: HistoryEntry) => void;
		onHistoryMenu: (event: MouseEvent, entry: HistoryEntry) => void;
		onClearHistory: () => void;
	} = $props();

	const first = untrack(() => initial);
	let collections = $state.raw(first);
	let environments = $state.raw(untrack(() => initialEnvironments));
	let activeName = $state(untrack(() => initialActiveEnvironment));
	let activePath = $state(untrack(() => initialActivePath));
	let query = $state("");
	let search: HTMLInputElement;
	let body = $state<HTMLDivElement>();
	let mode = $state<"collections" | "history">("collections");
	let history = $state.raw<readonly HistoryEntry[] | undefined>();
	const expanded = new SvelteSet<string>(untrack(() => initialExpanded));
	$effect(() => onExpandedChange([...expanded]));

	let activeUnlisted = false;
	/* Goes up each time the active request's row is opened to, so the list scrolls to it. */
	let shownActive = $state(0);

	const visible = $derived(filterCollections(collections, query));
	const active = $derived(environments.some((e) => e.name === activeName) ? activeName : "");
	const drop: TreeDrop = $derived({ enabled: query.trim() === "", move: onMove, moveCollection: onMoveCollection });

	/** Opens the collection and folders the active request is in. Waits for a new one to be listed. */
	function showActive() {
		const rows = activePath === undefined ? [] : rowsAbove(collections, activePath);
		activeUnlisted = rows === undefined;
		if (!rows?.length) return;
		for (const row of rows) expanded.add(row);
		shownActive++;
	}

	/* Scrolls to the active request, once the list is on screen. */
	$effect(() => {
		if (shownActive === 0 || mode !== "collections" || query.trim() !== "" || !body) return;
		const list = body;
		const observer = new IntersectionObserver((entries) => {
			if (!entries.some((e) => e.isIntersecting)) return;
			observer.disconnect();
			const row = list.querySelector(".carbonwire-tree .is-active")?.getBoundingClientRect();
			const view = list.getBoundingClientRect();
			if (row && (row.top < view.top || row.bottom > view.bottom)) list.scrollTop += (row.top + row.bottom - view.top - view.bottom) / 2;
		});
		observer.observe(list);
		return () => observer.disconnect();
	});

	export function update(next: CollectionNode[], nextEnvironments: EnvironmentEntry[]) {
		collections = next;
		environments = nextEnvironments;
		if (activeUnlisted) showActive();
	}

	/** Shows a collection open, with the filter cleared. */
	export function reveal(root: string) {
		query = "";
		mode = "collections";
		expanded.add(`collection:${root}`);
	}

	export function setActive(path: string | undefined) {
		activePath = path;
		showActive();
	}

	export function environmentChanged(name: string) {
		activeName = name;
	}

	export function setHistory(entries: readonly HistoryEntry[]) {
		history = entries;
	}

	function showHistory() {
		mode = "history";
		if (history === undefined) onShowHistory();
	}

	showActive();
</script>

<div class="carbonwire-sidebar">
	<div class="carbonwire-topbar">
		<div class="search-input-container carbonwire-search">
			<input
				bind:this={search}
				type="search"
				placeholder={mode === "history" ? "Filter history…" : "Filter requests…"}
				spellcheck="false"
				aria-label="Filter requests"
				bind:value={query}
				onkeydown={(e) => e.key === "Escape" && (query = "")}
			/>
			{#if query}
				<div
					class="search-input-clear-button"
					role="button"
					tabindex="-1"
					aria-label="Clear filter"
					onclick={() => {
						query = "";
						search.focus();
					}}
					onkeydown={() => {}}
				></div>
			{/if}
		</div>
		<button class="clickable-icon" aria-label="Add" onclick={onAddMenu} use:icon={"plus"}></button>
		<button class="clickable-icon" aria-label="Import" onclick={onImportMenu} use:icon={"import"}></button>
	</div>

	<section class="carbonwire-section is-collections">
		<header class="carbonwire-section-header">
			<div class="carbonwire-section-tabs" role="tablist">
				<button role="tab" aria-selected={mode === "collections"} class:is-active={mode === "collections"} onclick={() => (mode = "collections")}>Collections</button>
				<button role="tab" aria-selected={mode === "history"} class:is-active={mode === "history"} onclick={showHistory}>History</button>
			</div>
			{#if mode === "collections"}
				<button class="clickable-icon" aria-label="Sort" onclick={onSortMenu} use:icon={"arrow-up-narrow-wide"}></button>
				<button class="clickable-icon" aria-label="Collapse all" onclick={() => expanded.clear()} use:icon={"chevrons-down-up"}></button>
			{:else}
				<button class="clickable-icon" aria-label="Clear history" disabled={!history?.length} onclick={onClearHistory} use:icon={"trash"}></button>
			{/if}
		</header>
		<div class="carbonwire-section-body" bind:this={body}>
			{#if mode === "history"}
				<HistoryPanel entries={history} {query} onOpen={onOpenHistory} onMenu={onHistoryMenu} />
			{:else}
				<CollectionsTree collections={visible} {expanded} filtering={query.trim() !== ""} {activePath} {drop} {onOpen} {onMenu} {onAdd} {onNewCollection} />
			{/if}
		</div>
	</section>

	<section class="carbonwire-section is-environments">
		<header class="carbonwire-section-header">
			<span class="carbonwire-section-title">Environments</span>
			<button class="clickable-icon" aria-label="New environment" onclick={onNewEnvironment} use:icon={"plus"}></button>
		</header>
		<div class="carbonwire-section-body">
			<EnvironmentsPanel
				{environments}
				{active}
				emptyHint="No environments yet. The active one applies to every collection."
				onSelect={onSelectEnvironment}
				onEdit={onEditEnvironment}
				onMenu={(e, path) => onMenu(e, { kind: "environment", path })}
				onMove={onMoveEnvironment}
				{onEditGlobals}
			/>
		</div>
	</section>
</div>
