import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { json } from "@codemirror/lang-json";
import { bracketMatching, foldedRanges, foldEffect, foldGutter, foldKeymap, foldService, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import {
	closeSearchPanel,
	findNext,
	findPrevious,
	getSearchQuery,
	highlightSelectionMatches,
	openSearchPanel,
	search,
	SearchQuery,
	searchKeymap,
	setSearchQuery,
} from "@codemirror/search";
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, drawSelection, EditorView, keymap, lineNumbers, MatchDecorator, ViewPlugin, type DecorationSet, type Panel, type ViewUpdate } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { setIcon } from "obsidian";
import { findFolds, findFoldsInSlices, type FoldLanguage, type FoldRange } from "../core/fold";
import type { JsonProblem } from "../core/json-check";
import { jsonLineHighlighter } from "./json-highlight";
import { longLineCollapse } from "./long-lines";
import { isDynamicVariable } from "../core/variables";
import { DYNAMIC_NAMES } from "../core/dynamic";
import { suggestVariables, variableQuery } from "../core/suggest";
import { hideSuggestions, showSuggestions, suggestionKey, suggestionsOpenFor } from "./suggest-popup";
import { hideVariable, isEditClick, isLinkModifier, showVariable } from "./variable-hover";
import type { VariablesContext } from "./variables-context";

export type CodeLanguage = FoldLanguage;

/** Above this size JSON is coloured a visible line at a time rather than parsed, so colours come at once anywhere. */
const PARSE_LIMIT = 1_000_000;
/** Above this size folding is skipped. */
const FOLD_LIMIT = 64_000_000;

/** Token colours come from Obsidian's code-block theme variables, so every theme applies. */
const highlightStyle = HighlightStyle.define([
	{ tag: tags.propertyName, color: "var(--code-property, var(--code-function))" },
	{ tag: tags.string, color: "var(--code-string)" },
	{ tag: tags.number, color: "var(--code-value)" },
	{ tag: [tags.bool, tags.null], color: "var(--code-keyword)" },
	{ tag: [tags.punctuation, tags.bracket, tags.separator], color: "var(--code-punctuation)" },
	{ tag: tags.invalid, color: "var(--text-error)" },
]);

/** The same colours for JSON too large to parse. */
const jsonLines = jsonLineHighlighter({
	key: highlightStyle.style([tags.propertyName]) ?? undefined,
	string: highlightStyle.style([tags.string]) ?? undefined,
	number: highlightStyle.style([tags.number]) ?? undefined,
	literal: highlightStyle.style([tags.bool]) ?? undefined,
	punctuation: highlightStyle.style([tags.punctuation]) ?? undefined,
});

const theme = EditorView.theme({
	"&": { height: "100%", fontSize: "var(--code-size)", backgroundColor: "var(--code-background)", borderRadius: "var(--radius-s)" },
	"&.cm-focused": { outline: "none" },
	".cm-scroller": { fontFamily: "var(--font-monospace)", lineHeight: "1.5" },
	".cm-content": { caretColor: "var(--caret-color, var(--text-normal))" },
	".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--caret-color, var(--text-normal))", borderLeftWidth: "2px" },
	".cm-gutters": { backgroundColor: "var(--code-background)", color: "var(--text-faint)", border: "none" },
	".cm-activeLineGutter": { backgroundColor: "transparent" },
	// Uses the theme's selection colour in place of CodeMirror's default.
	"&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionLayer .cm-selectionBackground": {
		backgroundColor: "var(--text-selection)",
	},
	".cm-searchMatch": { backgroundColor: "var(--text-highlight-bg)", outline: "none" },
	".cm-searchMatch-selected": { backgroundColor: "var(--text-highlight-bg-active, var(--interactive-accent))" },
});

const COUNT_LIMIT = 1000;

/** A compact floating find box. */
function createFindPanel(view: EditorView): Panel {
	const dom = createDiv({ cls: "carbonwire-find" });
	// openSearchPanel focuses the element marked main-field.
	const input = dom.createEl("input", { type: "text", attr: { placeholder: "Find", spellcheck: "false", "main-field": "true" } });
	input.value = getSearchQuery(view.state).search;
	const count = dom.createSpan({ cls: "carbonwire-find-count" });
	const button = (iconName: string, label: string, run: () => void) => {
		const b = dom.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
		setIcon(b, iconName);
		b.addEventListener("click", run);
	};
	// Keeps the caret in the find field, whose text CodeMirror selects after each jump.
	const keepCaret = (jump: (view: EditorView) => boolean) => {
		const { selectionStart, selectionEnd } = input;
		jump(view);
		input.setSelectionRange(selectionStart, selectionEnd);
	};
	button("arrow-up", "Previous match", () => findPrevious(view));
	button("arrow-down", "Next match", () => findNext(view));
	button("x", "Close", () => {
		closeSearchPanel(view);
		view.focus();
	});

	const updateCount = () => {
		const query = getSearchQuery(view.state);
		if (!query.search || !query.valid) {
			count.textContent = "";
			return;
		}
		const selection = view.state.selection.main;
		let total = 0;
		let current = 0;
		const cursor = query.getCursor(view.state);
		for (let match = cursor.next(); !match.done && total < COUNT_LIMIT; match = cursor.next()) {
			total++;
			if (match.value.from === selection.from && match.value.to === selection.to) current = total;
		}
		const totalText = total >= COUNT_LIMIT ? `${COUNT_LIMIT}+` : String(total);
		count.textContent = total === 0 ? "No results" : current ? `${current} of ${totalText}` : totalText;
	};

	input.addEventListener("input", () => {
		// Search again from the current match's start, so a longer query can still match there.
		view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: input.value })), selection: { anchor: view.state.selection.main.from } });
		if (input.value) keepCaret(findNext);
		updateCount();
	});
	input.addEventListener("keydown", (e) => {
		if (e.key === "Enter") {
			e.preventDefault();
			keepCaret(e.shiftKey ? findPrevious : findNext);
		} else if (e.key === "Escape") {
			e.preventDefault();
			closeSearchPanel(view);
			view.focus();
		}
	});

	return {
		dom,
		top: true,
		mount() {
			input.focus();
			input.select();
			updateCount();
		},
		update(update) {
			if (update.docChanged || update.selectionSet || update.transactions.some((t) => t.effects.some((e) => e.is(setSearchQuery)))) updateCount();
		},
	};
}

const setVariables = StateEffect.define<ReadonlySet<string> | undefined>();

/** Defined variable names; undefined means "don't highlight". */
const variablesField = StateField.define<ReadonlySet<string> | undefined>({
	create: () => undefined,
	update(value, tr) {
		for (const effect of tr.effects) if (effect.is(setVariables)) value = effect.value;
		return value;
	},
});

const variableMatcher = new MatchDecorator({
	regexp: /\{\{\s*([^{}]+?)\s*\}\}/g,
	decoration: (match, view) => {
		const names = view.state.field(variablesField);
		if (!names) return null;
		const name = match[1] ?? "";
		return Decoration.mark({ class: names.has(name) || isDynamicVariable(name) ? "carbonwire-var is-defined" : "carbonwire-var is-undefined" });
	},
});

/** Marks {{variables}} blue when defined in the current scope and red when not. */
const variableHighlighter = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;

		constructor(view: EditorView) {
			this.decorations = variableMatcher.createDeco(view);
		}

		update(update: ViewUpdate) {
			const namesChanged = update.transactions.some((t) => t.effects.some((e) => e.is(setVariables)));
			this.decorations = namesChanged ? variableMatcher.createDeco(update.view) : variableMatcher.updateDeco(update, this.decorations);
		}
	},
	{ decorations: (plugin) => plugin.decorations },
);

const setHovered = StateEffect.define<{ from: number; to: number } | null>();
const hoveredMark = Decoration.mark({ class: "carbonwire-var-hovered" });

/** The {{variable}} under the pointer, underlined. */
const hoveredField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(deco, tr) {
		deco = deco.map(tr.changes);
		for (const effect of tr.effects) if (effect.is(setHovered)) deco = effect.value ? Decoration.set([hoveredMark.range(effect.value.from, effect.value.to)]) : Decoration.none;
		return deco;
	},
	provide: (field) => EditorView.decorations.from(field),
});

interface VariableRange {
	from: number;
	to: number;
	name: string;
	rect: DOMRect;
}

function variableAt(view: EditorView, x: number, y: number): VariableRange | undefined {
	if (!view.state.field(variablesField)) return undefined;
	const pos = view.posAtCoords({ x, y });
	if (pos === null) return undefined;
	const line = view.state.doc.lineAt(pos);
	for (const m of line.text.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
		const from = line.from + m.index;
		const to = from + m[0].length;
		if (pos < from || pos > to) continue;
		// The nearest position can be at either end while the pointer is past the text.
		const start = view.coordsAtPos(from, 1);
		const end = view.coordsAtPos(to, -1);
		if (!start || !end || y < start.top || y > end.bottom) return undefined;
		if (start.top === end.top && (x < start.left || x > end.right)) return undefined;
		return { from, to, name: m[1]!, rect: new DOMRect(start.left, start.top, Math.max(0, end.right - start.left), end.bottom - start.top) };
	}
	return undefined;
}

/** Hovering a {{variable}} shows its value; Ctrl+Click opens where it's set. */
function variableHover(context: () => VariablesContext | undefined): Extension {
	let hovered: VariableRange | undefined;
	const clear = (view: EditorView) => {
		if (hovered) view.dispatch({ effects: setHovered.of(null) });
		hovered = undefined;
		view.contentDOM.classList.remove("is-linking");
		hideVariable();
	};
	return [
		hoveredField,
		EditorView.domEventHandlers({
			mousemove(e, view) {
				const ctx = context();
				const v = ctx && variableAt(view, e.clientX, e.clientY);
				if (!ctx || !v) {
					clear(view);
					return false;
				}
				if (hovered?.from !== v.from || hovered.to !== v.to) view.dispatch({ effects: setHovered.of(v) });
				hovered = v;
				view.contentDOM.classList.toggle("is-linking", isLinkModifier(e));
				showVariable(ctx, v.name, () => v.rect, `${v.from}:${v.name}`);
				return false;
			},
			mouseleave(_e, view) {
				clear(view);
				return false;
			},
			keydown(_e, view) {
				clear(view);
				return false;
			},
			mousedown(e, view) {
				const ctx = context();
				const v = ctx && isEditClick(e) ? variableAt(view, e.clientX, e.clientY) : undefined;
				if (!ctx || !v) return false;
				e.preventDefault();
				clear(view);
				ctx.edit(v.name);
				return true;
			},
		}),
	];
}

/** Typing {{ lists the variables in scope; arrow keys, Enter, Tab and Escape work the list. */
function variableSuggest(context: () => VariablesContext | undefined): Extension {
	const update = (view: EditorView) => {
		const ctx = context();
		const selection = view.state.selection.main;
		if (!ctx?.info || !view.hasFocus || !view.state.field(variablesField) || !selection.empty) return hideSuggestions(view);
		const line = view.state.doc.lineAt(selection.head);
		const query = variableQuery(line.text, selection.head - line.from);
		if (!query) return hideSuggestions(view);
		const items = suggestVariables(query.query, ctx.info.values(), DYNAMIC_NAMES);
		const from = line.from + query.from;
		const to = line.from + query.to;
		// Layout can't be read during an update, so the caret's place is measured after it.
		view.requestMeasure({
			read: () => view.coordsAtPos(selection.head),
			write: (at) => {
				if (!at) return hideSuggestions(view);
				showSuggestions(view, items, new DOMRect(at.left, at.top, 0, at.bottom - at.top), (s) => {
					view.dispatch({ changes: { from, to, insert: s.insert }, selection: { anchor: from + s.insert.length }, userEvent: "input.complete" });
					view.focus();
				});
			},
		});
	};
	const key = (name: string) => (view: EditorView) => suggestionKey(view, name);
	return [
		ViewPlugin.fromClass(
			class {
				constructor(readonly view: EditorView) {}
				update(u: ViewUpdate) {
					const typed = u.transactions.some((t) => t.isUserEvent("input.type") || t.isUserEvent("delete.backward"));
					if (typed || ((u.selectionSet || u.focusChanged) && suggestionsOpenFor(u.view))) update(u.view);
				}
				destroy() {
					hideSuggestions(this.view);
				}
			},
		),
		Prec.highest(keymap.of(["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].map((name) => ({ key: name, run: key(name) })))),
	];
}

const setProblem = StateEffect.define<JsonProblem | undefined>();

/** A mistake in the JSON, underlined, with its message on hover. */
const problemField = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(deco, tr) {
		deco = deco.map(tr.changes);
		for (const effect of tr.effects) {
			if (!effect.is(setProblem)) continue;
			const problem = effect.value;
			const length = tr.state.doc.length;
			if (!problem || length === 0) {
				deco = Decoration.none;
				continue;
			}
			const from = Math.min(problem.from, length - 1);
			const to = Math.min(Math.max(problem.to, from + 1), length);
			deco = Decoration.set([Decoration.mark({ class: "carbonwire-json-error", attributes: { title: problem.message } }).range(from, to)]);
		}
		return deco;
	},
	provide: (field) => EditorView.decorations.from(field),
});

const commentMatcher = new MatchDecorator({ regexp: /^\s*\/\/.*$/g, decoration: Decoration.mark({ class: "carbonwire-comment" }) });

/* JSON has no comments, so // is added for Mod-/ to toggle; they're removed before sending. Commented lines are greyed. */
const jsonComments: Extension = [
	EditorState.languageData.of(() => [{ commentTokens: { line: "//" } }]),
	ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;

			constructor(view: EditorView) {
				this.decorations = commentMatcher.createDeco(view);
			}

			update(update: ViewUpdate) {
				this.decorations = commentMatcher.updateDeco(update, this.decorations);
			}
		},
		{ decorations: (plugin) => plugin.decorations },
	),
];

/* Up to this size fold ranges are found at once; larger texts are scanned in slices. */
const SYNC_FOLD_LIMIT = 512 * 1024;
/* While a large body is being edited, it's scanned again only once typing pauses. */
const FOLD_RESCAN_DELAY = 200;

/* Each document's fold ranges are found in one pass, shared by the gutter and Fold all. */
const foldCache = new WeakMap<Text, { language: CodeLanguage; folds: Map<number, FoldRange> }>();
const NO_FOLDS = new Map<number, FoldRange>();

/** The document's fold ranges, or undefined while a large one is still being scanned. */
function foldsFor(doc: Text, language: CodeLanguage): Map<number, FoldRange> | undefined {
	const cached = foldCache.get(doc);
	if (cached?.language === language) return cached.folds;
	if (doc.length > FOLD_LIMIT) return NO_FOLDS;
	if (doc.length > SYNC_FOLD_LIMIT) return undefined;
	const folds = findFolds(doc.toString(), language);
	foldCache.set(doc, { language, folds });
	return folds;
}

const nextTask = () => new Promise<void>((resolve) => window.setTimeout(resolve, 0));

/** Marks the transaction that follows a background scan, so the gutter redraws. */
const foldsReady = StateEffect.define<null>();

const structureFolding = (language: CodeLanguage): Extension => [
	foldService.of((state, lineStart) => foldsFor(state.doc, language)?.get(state.doc.lineAt(lineStart).number - 1) ?? null),
	ViewPlugin.define((view) => {
		let job = 0;
		let timer: number | undefined;
		const scan = () => {
			const { doc } = view.state;
			if (foldsFor(doc, language)) return;
			const id = ++job;
			void findFoldsInSlices(doc.toString(), language, nextTask, () => id !== job).then((folds) => {
				if (!folds || id !== job) return;
				foldCache.set(doc, { language, folds });
				if (view.state.doc === doc) view.dispatch({ effects: foldsReady.of(null) });
			});
		};
		scan();
		return {
			update(update) {
				if (!update.docChanged) return;
				job++;
				window.clearTimeout(timer);
				timer = window.setTimeout(scan, FOLD_RESCAN_DELAY);
			},
			destroy() {
				job++;
				window.clearTimeout(timer);
			},
		};
	}),
];

/** Mod-Enter is left to the request view, which sends the request. */
const editingKeymap = defaultKeymap.filter((binding) => binding.key !== "Mod-Enter");

export interface CodeEditorOptions {
	doc: string;
	language: CodeLanguage;
	readOnly: boolean;
	/** Wrap long lines instead of scrolling sideways. */
	wrap: boolean;
	onChange?: (doc: string) => void;
	/** Values and Ctrl+Click for highlighted {{variables}}. */
	variables?: () => VariablesContext | undefined;
	/** Called when the text goes from having no folds to having some, or back. */
	onFoldChange?: (folded: boolean) => void;
}

export interface CodeEditorHandle {
	view: EditorView;
	setDoc(doc: string): void;
	setLanguage(language: CodeLanguage): void;
	setVariables(names: ReadonlySet<string> | undefined): void;
	setWrap(wrap: boolean): void;
	/** Underlines a mistake in the text, or clears it. */
	setProblem(problem: JsonProblem | undefined): void;
	/** Puts the caret at an offset and scrolls it into view. */
	reveal(offset: number): void;
	/** Folds every range, nested ones too, so unfolding one shows its children folded. */
	foldAll(): boolean;
	unfoldAll(): boolean;
	openSearch(): void;
	destroy(): void;
}

export function createCodeEditor(parent: HTMLElement, options: CodeEditorOptions): CodeEditorHandle {
	const languageSlot = new Compartment();
	const wrapSlot = new Compartment();
	const languageFor = (language: CodeLanguage, size: number): Extension => [
		language !== "json" ? [] : size <= PARSE_LIMIT ? json() : jsonLines,
		language === "json" && !options.readOnly ? jsonComments : [],
		structureFolding(language),
	];
	let folded = false;
	// Fold all pressed while a large text is still being scanned runs when the scan ends.
	let foldAllWhenReady = false;
	const foldAll = () => {
		const folds = foldsFor(view.state.doc, language);
		if (!folds) foldAllWhenReady = true;
		// CodeMirror takes new folds in document order.
		else if (folds.size) view.dispatch({ effects: [...folds.values()].sort((x, y) => x.from - y.from).map((range) => foldEffect.of(range)) });
		return true;
	};
	const foldingSlot = new Compartment();
	// The gutter redraws on its own only for a language change; folds also change with the language slot or a finished scan.
	const folding = foldGutter({ foldingChanged: (update) => update.transactions.some((t) => t.reconfigured || t.effects.some((e) => e.is(foldsReady))) });
	/* CodeMirror unfolds one range per update, far too slow after Fold all on a large text, so this drops the fold state and starts it afresh. */
	const unfoldEverything = () => {
		if (!foldedRanges(view.state).size) return false;
		view.dispatch({ effects: foldingSlot.reconfigure([]) });
		view.dispatch({ effects: foldingSlot.reconfigure(folding) });
		return true;
	};

	const extensions: Extension[] = [
		lineNumbers(),
		longLineCollapse,
		foldingSlot.of(folding),
		EditorView.updateListener.of((update) => {
			if (foldAllWhenReady && update.transactions.some((t) => t.effects.some((e) => e.is(foldsReady)))) {
				foldAllWhenReady = false;
				foldAll();
			}
			// The view's state, which a Fold all run just above has already moved past.
			const next = foldedRanges(update.view.state).size > 0;
			if (next !== folded) {
				folded = next;
				options.onFoldChange?.(next);
			}
		}),
		drawSelection(),
		bracketMatching(),
		highlightSelectionMatches(),
		search({ top: true, createPanel: createFindPanel }),
		syntaxHighlighting(highlightStyle),
		languageSlot.of(languageFor(options.language, options.doc.length)),
		wrapSlot.of(options.wrap ? EditorView.lineWrapping : []),
		theme,
		keymap.of([...searchKeymap, { key: "Ctrl-Alt-[", run: foldAll }, { key: "Ctrl-Alt-]", run: unfoldEverything }, ...foldKeymap, ...(options.readOnly ? [] : [...historyKeymap, indentWithTab]), ...editingKeymap]),
	];
	if (options.readOnly) {
		extensions.push(EditorState.readOnly.of(true));
	} else {
		extensions.push(history(), indentOnInput(), variablesField, variableHighlighter, problemField);
		if (options.variables) extensions.push(variableHover(options.variables), variableSuggest(options.variables));
		extensions.push(EditorView.updateListener.of((update) => {
			if (update.docChanged) options.onChange?.(update.state.doc.toString());
		}));
	}

	const view = new EditorView({ parent, state: EditorState.create({ doc: options.doc, extensions }) });
	let language = options.language;
	return {
		view,
		setDoc(doc) {
			view.dispatch({
				changes: { from: 0, to: view.state.doc.length, insert: doc },
				effects: languageSlot.reconfigure(languageFor(language, doc.length)),
			});
		},
		setLanguage(next) {
			language = next;
			view.dispatch({ effects: languageSlot.reconfigure(languageFor(next, view.state.doc.length)) });
		},
		setVariables(names) {
			if (!options.readOnly) view.dispatch({ effects: setVariables.of(names) });
		},
		setProblem(problem) {
			if (!options.readOnly) view.dispatch({ effects: setProblem.of(problem) });
		},
		reveal(offset) {
			const anchor = Math.min(offset, view.state.doc.length);
			view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
			view.focus();
		},
		foldAll,
		unfoldAll: unfoldEverything,
		setWrap(wrap) {
			view.dispatch({ effects: wrapSlot.reconfigure(wrap ? EditorView.lineWrapping : []) });
		},
		openSearch() {
			view.focus();
			openSearchPanel(view);
		},
		destroy() {
			view.destroy();
		},
	};
}
