<script lang="ts">
	import { onMount } from "svelte";
	import type { JsonProblem } from "../core/json-check";
	import { createCodeEditor, type CodeEditorHandle, type CodeLanguage } from "./codemirror";
	import { useVariables } from "./variables-context";

	let {
		value,
		language = "text",
		readOnly = false,
		variables,
		wrap = true,
		problem,
		onchange,
		onfoldchange,
	}: {
		value: string;
		language?: CodeLanguage;
		readOnly?: boolean;
		/** Defined variable names; {{references}} are highlighted against them. */
		variables?: ReadonlySet<string>;
		wrap?: boolean;
		/** A mistake to underline. */
		problem?: JsonProblem;
		onchange?: (value: string) => void;
		/** Whether anything is folded, so a Fold all button can turn into Unfold all. */
		onfoldchange?: (folded: boolean) => void;
	} = $props();

	const context = useVariables();
	let host: HTMLDivElement;
	let editor: CodeEditorHandle | undefined;
	// The last text the editor holds, so prop updates that echo our own edits don't reset the cursor.
	let current = "";

	onMount(() => {
		current = value;
		editor = createCodeEditor(host, {
			doc: value,
			language,
			readOnly,
			wrap,
			variables: () => context,
			onFoldChange: (folded) => onfoldchange?.(folded),
			onChange: (doc) => {
				current = doc;
				onchange?.(doc);
			},
		});
		editor.setVariables(variables);
		editor.setProblem(problem);
		onfoldchange?.(false);
		return () => editor?.destroy();
	});

	$effect(() => {
		if (editor && value !== current) {
			current = value;
			editor.setDoc(value);
		}
	});

	$effect(() => {
		editor?.setLanguage(language);
	});

	$effect(() => {
		editor?.setVariables(variables);
	});

	$effect(() => {
		editor?.setWrap(wrap);
	});

	$effect(() => {
		editor?.setProblem(problem);
	});

	export function openSearch() {
		editor?.openSearch();
	}

	export function reveal(offset: number) {
		editor?.reveal(offset);
	}

	export function foldAll() {
		editor?.foldAll();
	}

	export function unfoldAll() {
		editor?.unfoldAll();
	}
</script>

<div class="carbonwire-code-editor" bind:this={host}></div>
