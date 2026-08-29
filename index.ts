import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { searchWithFallback, searchWithProvider, type RecencyFilter, type SearchProvider, type SearchResult } from "./search.ts";

const searchParameters = Type.Object({
	query: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: "One web search query" })),
	queries: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), {
		minItems: 1,
		maxItems: 4,
		description: "Up to four web search queries, run in sequence",
	})),
	numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Results per query (default 5)" })),
	recencyFilter: Type.Optional(StringEnum(["day", "week", "month", "year"] as const, {
		description: "Limit results by publication recency",
	})),
	domainFilter: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 253 }), {
		maxItems: 20,
		description: "Domains to include; prefix a domain with - to exclude it",
	})),
	provider: Type.Optional(StringEnum(["auto", "monid", "firecrawl", "exa"] as const, {
		description: "Provider override for diagnostics; auto uses Monid → Firecrawl → Exa (default auto)",
	})),
});

export default function piWebSearch(pi: ExtensionAPI) {
	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description: "Search the web with a small sequential provider chain: Monid (free TinyFish endpoint), keyless Firecrawl, then keyed Exa. Returns up to 10 normalized results with URLs and snippets per query.",
		promptSnippet: "Search the web through Monid, with Firecrawl and Exa fallbacks",
		promptGuidelines: [
			"Use web_search for current web information and cite the returned source URLs.",
			"Prefer the queries parameter with a few meaningfully different queries when broader research is useful.",
		],
		parameters: searchParameters,
		async execute(_toolCallId, params, signal, onUpdate) {
			const queries = normalizeQueries(params.query, params.queries);
			if (queries.length === 0) throw new Error("Provide query or queries");
			const numResults = params.numResults ?? 5;
			const completed: Array<{ query: string; provider: string; results: SearchResult[]; attempts: unknown[] }> = [];

			for (let index = 0; index < queries.length; index++) {
				const query = queries[index];
				const request = {
					query,
					numResults,
					...(params.recencyFilter ? { recencyFilter: params.recencyFilter as RecencyFilter } : {}),
					...(params.domainFilter ? { domainFilter: params.domainFilter } : {}),
				};
				const reportProgress = (provider: string) => {
					onUpdate?.({
						content: [{ type: "text", text: `Searching ${index + 1}/${queries.length} with ${provider}…` }],
						details: { query, queryIndex: index, provider, completed: completed.length },
					});
				};
				const result = params.provider && params.provider !== "auto"
					? await searchWithProvider(params.provider as SearchProvider, request, signal, reportProgress)
					: await searchWithFallback(request, signal, reportProgress);
				completed.push({ query, provider: result.provider, results: result.results, attempts: result.attempts });
			}

			return {
				content: [{ type: "text", text: formatResults(completed) }],
				details: { queries: completed, queryCount: completed.length },
			};
		},
	});
}

function normalizeQueries(query: string | undefined, queries: string[] | undefined): string[] {
	const raw = queries?.length ? queries : query ? [query] : [];
	const seen = new Set<string>();
	const normalized: string[] = [];
	for (const value of raw) {
		const trimmed = value.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		normalized.push(trimmed);
	}
	return normalized;
}

function formatResults(searches: Array<{ query: string; provider: string; results: SearchResult[] }>): string {
	const sections = searches.map(({ query, provider, results }) => {
		const heading = searches.length > 1 ? `## ${query}\n\n` : "";
		const lines = results.map((result, index) => {
			const date = result.publishedDate ? ` — ${result.publishedDate}` : "";
			const snippet = result.snippet.replace(/\s+/g, " ").trim().slice(0, 700);
			return `${index + 1}. [${escapeMarkdown(result.title)}](${result.url})${date}${snippet ? `\n   ${snippet}` : ""}`;
		});
		return `${heading}${lines.join("\n\n")}\n\nProvider: ${provider}`;
	});
	return sections.join("\n\n---\n\n");
}

function escapeMarkdown(value: string): string {
	return value.replace(/[\\[\]]/g, "\\$&").replace(/\s+/g, " ").trim().slice(0, 300);
}
