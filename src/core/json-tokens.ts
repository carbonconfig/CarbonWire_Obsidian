export type JsonTokenKind = "key" | "string" | "number" | "literal" | "punctuation" | "comment";

export interface JsonToken {
	from: number;
	to: number;
	kind: JsonTokenKind;
}

const isDigit = (c: number) => c >= 48 && c <= 57;
const isWordChar = (c: number) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || isDigit(c) || c === 95;

/**
 * The tokens of one line of JSON, which can be coloured on its own: JSON strings can't run over
 * lines. A `//` comment runs to the end of the line; `/* *\/` is taken to end on the same line.
 */
export function jsonLineTokens(line: string): JsonToken[] {
	const tokens: JsonToken[] = [];
	const n = line.length;
	let i = 0;
	while (i < n) {
		const c = line.charCodeAt(i);
		if (c === 34) {
			const from = i;
			for (i++; i < n; i++) {
				const d = line.charCodeAt(i);
				if (d === 92) i++;
				else if (d === 34) {
					i++;
					break;
				}
			}
			let j = i;
			while (j < n && (line.charCodeAt(j) === 32 || line.charCodeAt(j) === 9)) j++;
			tokens.push({ from, to: i, kind: line.charCodeAt(j) === 58 ? "key" : "string" });
		} else if (c === 47 && line.charCodeAt(i + 1) === 47) {
			tokens.push({ from: i, to: n, kind: "comment" });
			break;
		} else if (c === 47 && line.charCodeAt(i + 1) === 42) {
			const end = line.indexOf("*/", i + 2);
			const to = end === -1 ? n : end + 2;
			tokens.push({ from: i, to, kind: "comment" });
			i = to;
		} else if (isDigit(c) || (c === 45 && isDigit(line.charCodeAt(i + 1)))) {
			const from = i;
			for (i++; i < n; i++) {
				const d = line.charCodeAt(i);
				if (!(isDigit(d) || d === 46 || d === 101 || d === 69 || d === 43 || d === 45)) break;
			}
			tokens.push({ from, to: i, kind: "number" });
		} else if (isWordChar(c)) {
			const from = i;
			while (i < n && isWordChar(line.charCodeAt(i))) i++;
			const word = line.slice(from, i);
			if (word === "true" || word === "false" || word === "null") tokens.push({ from, to: i, kind: "literal" });
		} else if (c === 123 || c === 125 || c === 91 || c === 93 || c === 44 || c === 58) {
			tokens.push({ from: i, to: i + 1, kind: "punctuation" });
			i++;
		} else {
			i++;
		}
	}
	return tokens;
}
