import { StateEffect, StateField, type EditorState, type Extension, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { formatBytes } from "./format";

/*
 * Lines longer than this show their start and end, with the middle behind a button. The editor
 * can only guess the height of a long wrapped line until it lays it out, so scrolling past one
 * jumps, and laying one out is slow.
 */
export const LONG_LINE = 20_000;
const HEAD = 200;
const TAIL = 20;

/** Opens the collapsed line that starts at this position. */
const expandLine = StateEffect.define<number>();

class LongLineWidget extends WidgetType {
	constructor(readonly hidden: number) {
		super();
	}

	override eq(other: LongLineWidget): boolean {
		return other.hidden === this.hidden;
	}

	toDOM(view: EditorView): HTMLElement {
		const button = createSpan({
			cls: "cm-foldPlaceholder carbonwire-long-line",
			text: `… ${formatBytes(this.hidden)} more`,
			attr: { title: "Show all of this line", role: "button" },
		});
		button.addEventListener("mousedown", (e) => {
			e.preventDefault();
			view.dispatch({ effects: expandLine.of(view.state.doc.lineAt(view.posAtDOM(button)).from) });
		});
		return button;
	}

	override ignoreEvent(): boolean {
		return false;
	}
}

/** Keeps a split surrogate pair on one side of a cut. */
function cut(doc: Text, pos: number): number {
	const code = doc.sliceString(pos, pos + 1).charCodeAt(0);
	return code >= 0xdc00 && code <= 0xdfff ? pos + 1 : pos;
}

function collapseLine(doc: Text, from: number, to: number, out: Range<Decoration>[]): void {
	const start = cut(doc, from + HEAD);
	const end = cut(doc, to - TAIL);
	out.push(Decoration.replace({ widget: new LongLineWidget(end - start) }).range(start, end));
}

function collapse(doc: Text, from: number, to: number, open: readonly number[], out: Range<Decoration>[]): void {
	for (let pos = from; pos <= to; ) {
		const line = doc.lineAt(pos);
		if (line.length > LONG_LINE && !open.includes(line.from)) collapseLine(doc, line.from, line.to, out);
		pos = line.to + 1;
	}
}

interface LongLines {
	deco: DecorationSet;
	/** Starts of lines the user opened, kept open while they're edited. */
	open: number[];
}

/** The whole document, by walking its lines rather than looking each one up. */
function scan(state: EditorState, open: number[]): DecorationSet {
	const found: Range<Decoration>[] = [];
	let pos = 0;
	for (const lines = state.doc.iterLines(); !lines.next().done; ) {
		const length = lines.value.length;
		if (length > LONG_LINE && !open.includes(pos)) collapseLine(state.doc, pos, pos + length, found);
		pos += length + 1;
	}
	return Decoration.set(found);
}

const longLines = StateField.define<LongLines>({
	create: (state) => ({ deco: scan(state, []), open: [] }),
	update(value, tr) {
		let { deco, open } = value;
		if (tr.docChanged) {
			open = open.map((p) => tr.changes.mapPos(p, -1));
			deco = deco.map(tr.changes);
			const doc = tr.state.doc;
			const changed: [number, number][] = [];
			tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => changed.push([doc.lineAt(fromB).from, doc.lineAt(toB).to]));
			// A replaced document is scanned whole; otherwise only the lines that changed.
			if (changed.length === 1 && changed[0]![0] === 0 && changed[0]![1] === doc.length) {
				open = [];
				deco = scan(tr.state, open);
			} else {
				const found: Range<Decoration>[] = [];
				for (const [from, to] of changed) collapse(doc, from, to, open, found);
				deco = deco.update({ filter: (f) => !changed.some(([from, to]) => f >= from && f <= to), add: found, sort: true });
			}
		}
		for (const effect of tr.effects) {
			if (!effect.is(expandLine)) continue;
			const line = tr.state.doc.lineAt(effect.value);
			open = [...open, line.from];
			deco = deco.update({ filter: (f) => f < line.from || f > line.to });
		}
		// A search match or a selection inside a collapsed line opens it.
		if (tr.selection && deco.size) {
			const head = tr.state.selection.main.head;
			let inside: number | undefined;
			deco.between(head, head, (f, t) => {
				if (head > f && head < t) inside = f;
			});
			if (inside !== undefined) {
				const line = tr.state.doc.lineAt(inside);
				open = [...open, line.from];
				deco = deco.update({ filter: (f) => f < line.from || f > line.to });
			}
		}
		return deco === value.deco && open === value.open ? value : { deco, open };
	},
	provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
});

export const longLineCollapse: Extension = longLines;
