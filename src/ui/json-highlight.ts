import { RangeSetBuilder, type Extension } from "@codemirror/state";
import { Decoration, ViewPlugin, type DecorationSet, type EditorView, type ViewUpdate } from "@codemirror/view";
import { jsonLineTokens, type JsonTokenKind } from "../core/json-tokens";
import { LONG_LINE } from "./long-lines";

/**
 * Colours JSON a visible line at a time. A large document then colours at once wherever it's
 * scrolled to, where the parser would have to work through everything above it first.
 */
export function jsonLineHighlighter(classes: Partial<Record<JsonTokenKind, string>>): Extension {
	const marks = new Map<JsonTokenKind, Decoration>();
	for (const [kind, cls] of Object.entries(classes) as [JsonTokenKind, string | undefined][]) if (cls) marks.set(kind, Decoration.mark({ class: cls }));

	const build = (view: EditorView): DecorationSet => {
		const builder = new RangeSetBuilder<Decoration>();
		const { doc } = view.state;
		let done = -1;
		for (const { from, to } of view.visibleRanges) {
			for (let pos = from; pos <= to; ) {
				const line = doc.lineAt(pos);
				pos = line.to + 1;
				// A line split by a fold shows up in two ranges; very long ones are collapsed anyway.
				if (line.from <= done || line.length > LONG_LINE) continue;
				done = line.from;
				for (const token of jsonLineTokens(line.text)) {
					const mark = marks.get(token.kind);
					if (mark) builder.add(line.from + token.from, line.from + token.to, mark);
				}
			}
		}
		return builder.finish();
	};

	return ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;

			constructor(view: EditorView) {
				this.decorations = build(view);
			}

			update(update: ViewUpdate) {
				if (update.docChanged || update.viewportChanged || update.geometryChanged) this.decorations = build(update.view);
			}
		},
		{ decorations: (plugin) => plugin.decorations },
	);
}
