import { describe, expect, it } from "vitest";
import { jsonLineTokens } from "../src/core/json-tokens";

/** Each token as its kind and text. */
function tokens(line: string): [string, string][] {
	return jsonLineTokens(line).map((t) => [t.kind, line.slice(t.from, t.to)]);
}

describe("jsonLineTokens", () => {
	it("tells keys from string values", () => {
		expect(tokens('  "name" : "Ann \\"A\\"",')).toEqual([
			["key", '"name"'],
			["punctuation", ":"],
			["string", '"Ann \\"A\\""'],
			["punctuation", ","],
		]);
	});

	it("reads numbers, literals and brackets", () => {
		expect(tokens('[-1.5e+3, true, null, {"a": false}]')).toEqual([
			["punctuation", "["],
			["number", "-1.5e+3"],
			["punctuation", ","],
			["literal", "true"],
			["punctuation", ","],
			["literal", "null"],
			["punctuation", ","],
			["punctuation", "{"],
			["key", '"a"'],
			["punctuation", ":"],
			["literal", "false"],
			["punctuation", "}"],
			["punctuation", "]"],
		]);
	});

	it("leaves unquoted variables alone and reads comments", () => {
		expect(tokens('"id": {{userId}}, // why')).toEqual([
			["key", '"id"'],
			["punctuation", ":"],
			["punctuation", "{"],
			["punctuation", "{"],
			["punctuation", "}"],
			["punctuation", "}"],
			["punctuation", ","],
			["comment", "// why"],
		]);
		expect(tokens("/* a */ 1")).toEqual([
			["comment", "/* a */"],
			["number", "1"],
		]);
	});

	it("runs an unclosed string to the end of the line", () => {
		expect(tokens('"abc')).toEqual([["string", '"abc']]);
	});
});
