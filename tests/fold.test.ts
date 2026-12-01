import { describe, expect, it } from "vitest";
import { findFolds, findFoldsInSlices, foldLanguageFor, type FoldLanguage } from "../src/core/fold";

/** Each fold as its start line (1-based) and the text it hides. */
function folds(text: string, language: FoldLanguage): [number, string][] {
	return [...findFolds(text, language)].sort((a, b) => a[0] - b[0]).map(([line, r]) => [line + 1, text.slice(r.from, r.to)]);
}

describe("findFolds", () => {
	it("folds JSON objects and arrays inside their brackets", () => {
		const text = '{\n  "a": [\n    1,\n    2\n  ],\n  "b": {"c": 1},\n  "d": {\n    "e": "}"\n  }\n}';
		expect(folds(text, "json")).toEqual([
			[1, text.slice(1, -1)],
			[2, "\n    1,\n    2\n  "],
			[7, '\n    "e": "}"\n  '],
		]);
	});

	it("folds a line at its outermost unclosed bracket", () => {
		const text = '[{\n  "a": 1\n}]';
		expect(folds(text, "json")).toEqual([[1, text.slice(1, -1)]]);
	});

	it("ignores brackets in strings and comments, and stray closers", () => {
		const text = '{\n  // not a [ bracket\n  "a": "{ nor ( this",\n  /* nor { */\n  "b": 1\n}\n]';
		expect(folds(text, "json")).toEqual([[1, text.slice(1, text.lastIndexOf("}"))]]);
	});

	it("folds JavaScript blocks, template strings and block comments", () => {
		const text = "/**\n * Docs\n */\nfunction f(a) {\n  const s = `{\n  `;\n  if (a) {\n    return '}';\n  }\n}";
		expect(folds(text, "javascript").map(([line]) => line)).toEqual([1, 4, 7]);
		expect(folds(text, "javascript")[2]).toEqual([7, "\n    return '}';\n  "]);
	});

	it("treats # as a comment in GraphQL", () => {
		const text = "query {\n  # a { here\n  user {\n    id\n  }\n}";
		expect(folds(text, "graphql").map(([line]) => line)).toEqual([1, 3]);
	});

	it("folds XML elements, comments and CDATA, and skips self-closing tags", () => {
		const text = '<?xml version="1.0"?>\n<root a=">">\n  <!--\n    note\n  -->\n  <item/>\n  <list>\n    <x>1</x>\n  </list>\n  <![CDATA[\n    raw <a>\n  ]]>\n</root>';
		expect(folds(text, "xml")).toEqual([
			[2, text.slice(text.indexOf('">">') + 4, text.lastIndexOf("</root>"))],
			[3, "\n    note\n  "],
			[7, "\n    <x>1</x>\n  "],
			[10, "\n    raw <a>\n  "],
		]);
	});

	it("knows HTML's void elements, raw text and case", () => {
		const text = "<HTML>\n<body>\n  <br>\n  <img src=x>\n  <script>\n    if (a < b) { }\n  </SCRIPT>\n</body>\n</html>";
		expect(folds(text, "html").map(([line]) => line)).toEqual([1, 2, 5]);
		expect(folds(text, "html")[2]).toEqual([5, "\n    if (a < b) { }\n  "]);
	});

	it("folds a start tag over several lines from the end of its first line", () => {
		const text = '<a\n  b="1">\n  <c/>\n</a>';
		expect(folds(text, "xml")).toEqual([[1, '\n  b="1">\n  <c/>\n']]);
	});

	it("folds YAML and plain text by indentation, skipping blank lines", () => {
		const text = "a:\n  b: 1\n\n  c:\n    - d\nlast: 2";
		expect(folds(text, "yaml")).toEqual([
			[1, "\n  b: 1\n\n  c:\n    - d"],
			[4, "\n    - d"],
		]);
	});

	it("falls back to indentation where brackets don't fold", () => {
		const text = "return a\n  .b()\n  .c();";
		expect(folds(text, "javascript")).toEqual([[1, "\n  .b()\n  .c();"]]);
	});

	it("finds nothing in flat or unbalanced text", () => {
		expect(folds("", "json")).toEqual([]);
		expect(folds("one\ntwo", "text")).toEqual([]);
		expect(folds("{\n", "json")).toEqual([]);
		expect(folds("<a>\n", "xml")).toEqual([]);
	});
});

describe("findFoldsInSlices", () => {
	const big = JSON.stringify(Array.from({ length: 20_000 }, (_, i) => ({ id: i, tags: ["a", "b"], note: "}{" })), null, 2);
	const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

	it("finds what findFolds finds, a slice at a time", async () => {
		let pauses = 0;
		const folds = await findFoldsInSlices(big, "json", () => (pauses++, pause()), () => false, 0);
		expect(pauses).toBeGreaterThan(1);
		expect(folds).toEqual(findFolds(big, "json"));
	});

	it("stops when cancelled", async () => {
		expect(await findFoldsInSlices(big, "json", pause, () => true, 0)).toBeUndefined();
	});
});

describe("foldLanguageFor", () => {
	it("reads the content type, then the first characters", () => {
		expect(foldLanguageFor("application/problem+json", "")).toBe("json");
		expect(foldLanguageFor("text/html; charset=utf-8", "")).toBe("html");
		expect(foldLanguageFor("application/atom+xml", "")).toBe("xml");
		expect(foldLanguageFor("image/svg+xml", "")).toBe("xml");
		expect(foldLanguageFor("text/javascript", "")).toBe("javascript");
		expect(foldLanguageFor("application/yaml", "")).toBe("yaml");
		expect(foldLanguageFor("", "  <!DOCTYPE html>")).toBe("html");
		expect(foldLanguageFor("text/plain", "<feed>")).toBe("xml");
		expect(foldLanguageFor("", "[1]")).toBe("json");
		expect(foldLanguageFor("text/plain", "hello")).toBe("text");
	});
});
