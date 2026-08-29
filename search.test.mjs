import assert from "node:assert/strict";
import test from "node:test";
import { normalizeResults, searchWithFallback } from "./search.ts";

test("normalizeResults accepts common provider shapes and rejects unsafe URLs", () => {
	assert.deepEqual(normalizeResults([
		{ title: "One", url: "https://example.com/a#section", snippet: "Alpha" },
		{ title: "Duplicate", link: "https://example.com/a", description: "Ignored" },
		{ title: "Unsafe", url: "file:///tmp/private", snippet: "No" },
	]), [{ title: "One", url: "https://example.com/a", snippet: "Alpha" }]);
});

test("provider chain falls through Monid and Firecrawl to Exa", async (t) => {
	const originalFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = originalFetch; });
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		if (String(url).includes("/inspect")) return jsonResponse({ message: "unavailable" }, 503);
		if (String(url).includes("firecrawl")) return jsonResponse({ success: false }, 200);
		if (String(url).includes("exa.ai")) return jsonResponse({
			results: [{ title: "Exa result", url: "https://exa.example/result", highlights: ["Useful snippet"] }],
		}, 200);
		throw new Error(`Unexpected URL: ${url}`);
	};

	const result = await searchWithFallback({ query: "test", numResults: 5 });
	assert.equal(result.provider, "exa");
	assert.equal(result.results[0].snippet, "Useful snippet");
	assert.deepEqual(result.attempts.map((attempt) => attempt.provider), ["monid", "firecrawl", "exa"]);
	assert.equal(calls.length, 3);
});

test("Monid uses inspected free TinyFish endpoint", async (t) => {
	const originalFetch = globalThis.fetch;
	t.after(() => { globalThis.fetch = originalFetch; });
	const calls = [];
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined });
		if (String(url).includes("/inspect")) {
			return jsonResponse({ price: { type: "PER_CALL", amount: { value: 0, currency: "USD" } } }, 200);
		}
		if (String(url).includes("/run")) {
			return jsonResponse({
				status: "COMPLETED",
				providerResponse: { httpStatus: 200 },
				output: { results: [{ title: "Monid result", url: "https://monid.example/result", snippet: "Found" }] },
			}, 200);
		}
		throw new Error(`Unexpected URL: ${url}`);
	};

	const result = await searchWithFallback({ query: "test", numResults: 5 });
	assert.equal(result.provider, "monid");
	assert.equal(calls[1].body.provider, "tinyfish");
	assert.deepEqual(calls[1].body.input.queryParams, { query: "test", domain_type: "web" });
});

function jsonResponse(body, status) {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
