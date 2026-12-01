export type FoldLanguage = "json" | "javascript" | "css" | "graphql" | "sparql" | "yaml" | "xml" | "html" | "text";

/** A foldable range: the text from `from` to `to` hides behind a placeholder. */
export interface FoldRange {
	from: number;
	to: number;
}

interface BracketSyntax {
	quotes: string;
	/** Quotes whose strings may run over several lines. */
	multiline?: string;
	lineComments?: readonly string[];
	blockComments?: boolean;
}

const BRACKETS: Partial<Record<FoldLanguage, BracketSyntax>> = {
	json: { quotes: '"', lineComments: ["//"], blockComments: true },
	javascript: { quotes: "\"'`", multiline: "`", lineComments: ["//"], blockComments: true },
	css: { quotes: "\"'", blockComments: true },
	graphql: { quotes: '"', lineComments: ["#"] },
	sparql: { quotes: "\"'", lineComments: ["#"] },
	// Prose has stray quotes and apostrophes, so only brackets count.
	text: { quotes: "" },
};

const VOID_ELEMENTS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "textarea", "title"]);

/** The language a response body folds as, from its content type, or its first characters when that says nothing. */
export function foldLanguageFor(contentType: string, text: string): FoldLanguage {
	const type = contentType.toLowerCase();
	if (type.includes("json")) return "json";
	if (type.includes("html")) return "html";
	if (type.includes("xml") || type.includes("svg")) return "xml";
	if (type.includes("javascript") || type.includes("ecmascript")) return "javascript";
	if (type.includes("css")) return "css";
	if (type.includes("graphql")) return "graphql";
	if (type.includes("yaml") || type.includes("yml")) return "yaml";
	if (type.includes("sparql")) return "sparql";
	const start = text.slice(0, 256).trimStart();
	if (start.startsWith("<")) return /^<(!doctype\s+html|html[\s>])/i.test(start) ? "html" : "xml";
	if (start.startsWith("{") || start.startsWith("[")) return "json";
	return "text";
}

/* A slice scans about this many characters before checking the clock. */
const STEP = 256 * 1024;

/**
 * Every foldable range in `text`, keyed by the 0-based line it starts on.
 * Brackets or tags give the structure; lines without one fold by indentation.
 */
export function findFolds(text: string, language: FoldLanguage): Map<number, FoldRange> {
	const scan = scanner(text, language);
	scan.run(Infinity);
	return scan.folds;
}

/**
 * {@link findFolds} in slices of about `sliceMs`, awaiting `pause` between them so a large text
 * doesn't hold up the interface. Resolves to undefined when `cancelled` turns true first.
 */
export async function findFoldsInSlices(text: string, language: FoldLanguage, pause: () => Promise<void>, cancelled: () => boolean, sliceMs = 8): Promise<Map<number, FoldRange> | undefined> {
	const scan = scanner(text, language);
	for (;;) {
		const end = performance.now() + sliceMs;
		do {
			if (scan.run(STEP)) return scan.folds;
		} while (performance.now() < end);
		await pause();
		if (cancelled()) return undefined;
	}
}

/** One pass over the text: scans about `budget` more characters and says whether it reached the end. */
type Pass = (budget: number) => boolean;
type Add = (line: number, from: number, to: number) => void;

function scanner(text: string, language: FoldLanguage): { folds: Map<number, FoldRange>; run: Pass } {
	const folds = new Map<number, FoldRange>();
	const lines = [0];
	const add: Add = (line, from, to) => {
		if (to <= from) return;
		// A line folds at its first unclosed bracket or tag, the outermost.
		const existing = folds.get(line);
		if (!existing || from < existing.from) folds.set(line, { from, to });
	};
	const passes: Pass[] = [lineStarts(text, lines)];
	const syntax = BRACKETS[language];
	if (language === "xml" || language === "html") passes.push(markupFolds(text, language === "html", lines, add));
	else if (syntax) passes.push(bracketFolds(text, syntax, add));
	passes.push(indentFolds(text, lines, folds));
	let current = 0;
	return {
		folds,
		run(budget) {
			for (; current < passes.length; current++) if (!passes[current]!(budget)) return false;
			return true;
		},
	};
}

function lineStarts(text: string, lines: number[]): Pass {
	let at = 0;
	return (budget) => {
		const stop = at + budget;
		for (let i = text.indexOf("\n", at); i !== -1; i = text.indexOf("\n", i + 1)) {
			lines.push(i + 1);
			if (i >= stop) {
				at = i + 1;
				return false;
			}
		}
		at = text.length;
		return true;
	};
}

function lineOf(lines: readonly number[], pos: number): number {
	let lo = 0;
	let hi = lines.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (lines[mid]! <= pos) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

function lineEnd(text: string, lines: readonly number[], line: number): number {
	const next = lines[line + 1];
	return next === undefined ? text.length : next - 1;
}

const NEWLINE = 10;
const BACKSLASH = 92;

/* What each ASCII character means to the bracket scanner; most mean nothing, which one lookup settles. */
const PLAIN = 0;
const LINE_BREAK = 1;
const QUOTE = 2;
const MULTILINE_QUOTE = 3;
const SLASH = 4;
const HASH_COMMENT = 5;
const OPEN = 6;
const CLOSE = 7;

function bracketFolds(text: string, syntax: BracketSyntax, add: Add): Pass {
	const kinds = new Uint8Array(128);
	kinds[NEWLINE] = LINE_BREAK;
	for (const q of syntax.quotes) kinds[q.charCodeAt(0)] = syntax.multiline?.includes(q) ? MULTILINE_QUOTE : QUOTE;
	if (syntax.blockComments || syntax.lineComments?.includes("//")) kinds[47] = SLASH;
	if (syntax.lineComments?.includes("#")) kinds[35] = HASH_COMMENT;
	for (const c of "{[(") kinds[c.charCodeAt(0)] = OPEN;
	for (const c of "}])") kinds[c.charCodeAt(0)] = CLOSE;
	const state: BracketState = {
		at: 0,
		line: 0,
		depth: 0,
		openChar: [],
		openPos: [],
		openLine: [],
		blockComments: syntax.blockComments === true,
		slashComments: syntax.lineComments?.includes("//") ?? false,
	};
	return (budget) => {
		scanBrackets(text, state, Math.min(text.length, state.at + budget), kinds, add);
		return state.at >= text.length;
	};
}

interface BracketState {
	at: number;
	line: number;
	/** Open brackets: entries below `depth` are live, the rest are left over from closed ones. */
	depth: number;
	openChar: number[];
	openPos: number[];
	openLine: number[];
	blockComments: boolean;
	slashComments: boolean;
}

function scanBrackets(text: string, state: BracketState, stop: number, kinds: Uint8Array, add: Add): void {
	const { openChar, openPos, openLine, blockComments, slashComments } = state;
	const length = text.length;
	let i = state.at;
	let line = state.line;
	let depth = state.depth;
	for (; i < stop; i++) {
		const c = text.charCodeAt(i);
		const kind = c < 128 ? kinds[c]! : PLAIN;
		if (kind === PLAIN) continue;
		if (kind === LINE_BREAK) {
			line++;
		} else if (kind === QUOTE || kind === MULTILINE_QUOTE) {
			for (i++; i < length; i++) {
				const d = text.charCodeAt(i);
				if (d === BACKSLASH) {
					if (text.charCodeAt(++i) === NEWLINE) line++;
				} else if (d === c) break;
				else if (d === NEWLINE) {
					line++;
					if (kind === QUOTE) break;
				}
			}
		} else if (kind === OPEN) {
			openChar[depth] = c;
			openPos[depth] = i;
			openLine[depth] = line;
			depth++;
		} else if (kind === CLOSE) {
			const want = c === 125 ? 123 : c === 93 ? 91 : 40;
			let top = depth - 1;
			while (top >= 0 && openChar[top] !== want) top--;
			// A closer with no opener is a stray one, left alone.
			if (top < 0) continue;
			depth = top;
			if (line > openLine[top]!) add(openLine[top]!, openPos[top]! + 1, i);
		} else if (kind === SLASH && blockComments && text.charCodeAt(i + 1) === 42) {
			const startLine = line;
			const from = i + 2;
			for (i = from; i < length && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47); i++) if (text.charCodeAt(i) === NEWLINE) line++;
			if (line > startLine) add(startLine, from, i);
			i++;
		} else if (kind === HASH_COMMENT || (kind === SLASH && slashComments && text.charCodeAt(i + 1) === 47)) {
			const end = text.indexOf("\n", i);
			// Stops before the newline, which the loop then counts.
			i = end === -1 ? length : end - 1;
		}
	}
	state.at = i;
	state.line = line;
	state.depth = depth;
}

const isNameStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isNameChar = (c: number) => isNameStart(c) || (c >= 48 && c <= 58) || c === 45 || c === 46;

function markupFolds(text: string, html: boolean, lines: readonly number[], add: Add): Pass {
	const openName: string[] = [];
	const openLine: number[] = [];
	const openFrom: number[] = [];
	let depth = 0;
	const length = text.length;
	// Tags come in order, so the line a position is on only moves forward.
	let cursor = 0;
	const lineAt = (pos: number) => {
		while (cursor + 1 < lines.length && lines[cursor + 1]! <= pos) cursor++;
		return cursor;
	};
	const span = (start: number, from: number, to: number) => {
		const line = lineAt(start);
		if (lineOf(lines, to) > line) add(line, from, to);
	};
	let next = text.indexOf("<");
	return (budget) => {
		let i = next;
		const stop = i + budget;
		while (i !== -1 && i < length) {
			if (i > stop) {
				next = i;
				return false;
			}
			const second = text.charCodeAt(i + 1);
			if (second === 33 && text.startsWith("<!--", i)) {
				const end = text.indexOf("-->", i + 4);
				span(i, i + 4, end === -1 ? length : end);
				i = end === -1 ? -1 : text.indexOf("<", end + 3);
				continue;
			}
			if (second === 33 && text.startsWith("<![CDATA[", i)) {
				const end = text.indexOf("]]>", i + 9);
				span(i, i + 9, end === -1 ? length : end);
				i = end === -1 ? -1 : text.indexOf("<", end + 3);
				continue;
			}
			const closing = second === 47;
			const nameStart = closing ? i + 2 : i + 1;
			let nameEnd = nameStart;
			while (nameEnd < length && isNameChar(text.charCodeAt(nameEnd))) nameEnd++;
			// Declarations, processing instructions, and a < in text.
			if (nameEnd === nameStart || !isNameStart(text.charCodeAt(nameStart))) {
				const end = second === 33 || second === 63 ? text.indexOf(">", i) : i;
				i = end === -1 ? -1 : text.indexOf("<", end + 1);
				continue;
			}
			const raw = text.slice(nameStart, nameEnd);
			const name = html ? raw.toLowerCase() : raw;
			let gt = nameEnd;
			for (let quote = 0; gt < length; gt++) {
				const d = text.charCodeAt(gt);
				if (quote) {
					if (d === quote) quote = 0;
				} else if (d === 34 || d === 39) quote = d;
				else if (d === 62) break;
			}
			if (closing) {
				let top = depth - 1;
				while (top >= 0 && openName[top] !== name) top--;
				if (top >= 0) {
					depth = top;
					if (lineAt(i) > openLine[top]!) add(openLine[top]!, openFrom[top]!, i);
				}
			} else if (text.charCodeAt(gt - 1) !== 47 && !(html && VOID_ELEMENTS.has(name))) {
				const line = lineAt(i);
				// A start tag over several lines folds from the end of its first line.
				const from = gt < length && (line + 1 >= lines.length || gt < lines[line + 1]!) ? gt + 1 : lineEnd(text, lines, line);
				if (html && RAW_TEXT_ELEMENTS.has(name)) {
					const closer = new RegExp(`</${name}`, "gi");
					closer.lastIndex = gt;
					const end = closer.exec(text)?.index ?? -1;
					const to = end === -1 ? length : end;
					if (lineOf(lines, to) > line) add(line, from, to);
					i = end;
					continue;
				}
				openName[depth] = name;
				openLine[depth] = line;
				openFrom[depth] = from;
				depth++;
			}
			i = gt >= length ? -1 : text.indexOf("<", gt + 1);
		}
		next = -1;
		return true;
	};
}

function indentOf(text: string, start: number, end: number): number {
	let column = 0;
	for (let i = start; i < end; i++) {
		const c = text.charCodeAt(i);
		if (c === 32) column++;
		else if (c === 9) column += 4 - (column % 4);
		else if (c !== 13) return column;
	}
	return -1;
}

/** Lines followed by more deeply indented ones fold over them, when nothing else folds there. */
function indentFolds(text: string, lines: readonly number[], folds: Map<number, FoldRange>): Pass {
	const openLine: number[] = [];
	const openIndent: number[] = [];
	let previous = -1;
	let at = 0;
	const close = () => {
		const line = openLine.pop()!;
		openIndent.pop();
		if (previous > line && !folds.has(line)) folds.set(line, { from: lineEnd(text, lines, line), to: lineEnd(text, lines, previous) });
	};
	return (budget) => {
		let line = at;
		const stop = (lines[line] ?? 0) + budget;
		for (; line < lines.length; line++) {
			const start = lines[line]!;
			if (start > stop) {
				at = line;
				return false;
			}
			const indent = indentOf(text, start, lineEnd(text, lines, line));
			if (indent < 0) continue;
			while (openIndent.length && openIndent[openIndent.length - 1]! >= indent) close();
			openLine.push(line);
			openIndent.push(indent);
			previous = line;
		}
		while (openLine.length) close();
		at = line;
		return true;
	};
}
