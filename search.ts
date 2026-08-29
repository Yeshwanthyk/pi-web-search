import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MONID_API = "https://api.monid.ai/v1";
const FIRECRAWL_SEARCH_URL = "https://api.firecrawl.dev/v2/search";
const EXA_SEARCH_URL = "https://api.exa.ai/search";
const MONID_PROVIDER = "tinyfish";
const MONID_ENDPOINT = "/search";
const REQUEST_TIMEOUT_MS = 30_000;
const MONID_PRICE_CACHE_MS = 10 * 60_000;
const TERMINAL_RUN_STATES = new Set(["COMPLETED", "FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"]);

export type RecencyFilter = "day" | "week" | "month" | "year";

export interface SearchRequest {
	query: string;
	numResults: number;
	recencyFilter?: RecencyFilter;
	domainFilter?: string[];
}

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
	publishedDate?: string;
}

export type SearchProvider = "monid" | "firecrawl" | "exa";

export interface SearchSuccess {
	provider: SearchProvider;
	results: SearchResult[];
	attempts: Array<{ provider: string; error?: string }>;
}

interface JsonRecord {
	[key: string]: unknown;
}

let monidPriceCheckedAt = 0;

export async function searchWithFallback(
	request: SearchRequest,
	signal?: AbortSignal,
	onProvider?: (provider: string) => void,
): Promise<SearchSuccess> {
	const attempts: SearchSuccess["attempts"] = [];
	const providers: Array<[SearchProvider, () => Promise<SearchResult[]>]> = [
		["monid", () => searchMonid(request, signal)],
		["firecrawl", () => searchFirecrawl(request, signal)],
		["exa", () => searchExa(request, signal)],
	];

	for (const [provider, run] of providers) {
		throwIfAborted(signal);
		onProvider?.(provider);
		try {
			const results = await run();
			if (results.length === 0) throw new Error("returned no usable results");
			attempts.push({ provider });
			return { provider, results: results.slice(0, request.numResults), attempts };
		} catch (error) {
			if (isAbortError(error, signal)) throw error;
			attempts.push({ provider, error: cleanError(error) });
		}
	}

	throw new Error(`All search providers failed: ${attempts.map((item) => `${item.provider}: ${item.error}`).join("; ")}`);
}

export async function searchWithProvider(
	provider: SearchProvider,
	request: SearchRequest,
	signal?: AbortSignal,
	onProvider?: (provider: string) => void,
): Promise<SearchSuccess> {
	throwIfAborted(signal);
	onProvider?.(provider);
	const run = provider === "monid" ? searchMonid : provider === "firecrawl" ? searchFirecrawl : searchExa;
	const results = await run(request, signal);
	if (results.length === 0) throw new Error(`${provider} returned no usable results`);
	return { provider, results: results.slice(0, request.numResults), attempts: [{ provider }] };
}

async function searchMonid(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult[]> {
	const apiKey = resolveCredential("MONID_API_KEY");
	if (!apiKey) throw new Error("MONID_API_KEY is not configured");
	await ensureMonidEndpointIsFree(apiKey, signal);

	const include = domains(request.domainFilter, false);
	const exclude = domains(request.domainFilter, true);
	const queryParams: JsonRecord = { query: request.query, domain_type: "web" };
	if (include.length) queryParams.include_domains = include.join(",");
	if (exclude.length) queryParams.exclude_domains = exclude.join(",");
	const minutes = recencyMinutes(request.recencyFilter);
	if (minutes) queryParams.recency_minutes = minutes;

	let response = await requestJson(`${MONID_API}/run`, {
		method: "POST",
		headers: monidHeaders(apiKey),
		body: JSON.stringify({ provider: MONID_PROVIDER, endpoint: MONID_ENDPOINT, input: { queryParams } }),
	}, signal);

	if (response.statusCode === 202) {
		const runId = asString(response.body.runId);
		if (!runId) throw new Error("Monid accepted a run without a run ID");
		response = await pollMonidRun(runId, apiKey, signal);
	}

	const status = asString(response.body.status);
	if (status !== "COMPLETED") {
		throw new Error(`Monid run ${status?.toLowerCase() || "failed"}`);
	}
	const providerStatus = asNumber(asRecord(response.body.providerResponse)?.httpStatus);
	if (providerStatus !== undefined && (providerStatus < 200 || providerStatus >= 300)) {
		throw new Error(`Monid provider returned HTTP ${providerStatus}`);
	}

	const output = asRecord(response.body.output);
	return normalizeResults(output?.results);
}

async function ensureMonidEndpointIsFree(apiKey: string, signal?: AbortSignal): Promise<void> {
	if (Date.now() - monidPriceCheckedAt < MONID_PRICE_CACHE_MS) return;
	const response = await requestJson(`${MONID_API}/inspect`, {
		method: "POST",
		headers: monidHeaders(apiKey),
		body: JSON.stringify({ provider: MONID_PROVIDER, endpoint: MONID_ENDPOINT }),
	}, signal);
	const price = asRecord(response.body.price);
	const amount = asRecord(price?.amount);
	if (price?.type !== "PER_CALL" || asNumber(amount?.value) !== 0 || amount?.currency !== "USD") {
		throw new Error("Monid TinyFish endpoint is no longer free; refusing to run it");
	}
	monidPriceCheckedAt = Date.now();
}

async function pollMonidRun(runId: string, apiKey: string, signal?: AbortSignal) {
	const deadline = Date.now() + REQUEST_TIMEOUT_MS;
	while (Date.now() < deadline) {
		await abortableDelay(1_000, signal);
		const response = await requestJson(`${MONID_API}/runs/${encodeURIComponent(runId)}`, {
			headers: { Authorization: `Bearer ${apiKey}` },
		}, signal);
		const status = asString(response.body.status);
		if (status && TERMINAL_RUN_STATES.has(status)) return response;
	}
	throw new Error("Monid run polling timed out");
}

async function searchFirecrawl(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult[]> {
	const include = domains(request.domainFilter, false);
	const exclude = domains(request.domainFilter, true);
	const body: JsonRecord = {
		query: request.query,
		limit: request.numResults,
		sources: ["web"],
	};
	if (include.length) body.includeDomains = include;
	if (!include.length && exclude.length) body.excludeDomains = exclude;
	const tbs = firecrawlRecency(request.recencyFilter);
	if (tbs) body.tbs = tbs;

	const response = await requestJson(FIRECRAWL_SEARCH_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	}, signal);
	if (response.body.success !== true) throw new Error("Firecrawl reported an unsuccessful search");
	const data = asRecord(response.body.data);
	return normalizeResults(data?.web ?? response.body.data);
}

async function searchExa(request: SearchRequest, signal?: AbortSignal): Promise<SearchResult[]> {
	const apiKey = resolveCredential("EXA_API_KEY");
	if (!apiKey) throw new Error("EXA_API_KEY is not configured");
	const include = domains(request.domainFilter, false);
	const exclude = domains(request.domainFilter, true);
	const body: JsonRecord = {
		query: request.query,
		type: "auto",
		numResults: request.numResults,
		contents: { highlights: true },
	};
	if (include.length) body.includeDomains = include;
	if (exclude.length) body.excludeDomains = exclude;
	const startPublishedDate = recencyStartDate(request.recencyFilter);
	if (startPublishedDate) body.startPublishedDate = startPublishedDate;

	const response = await requestJson(EXA_SEARCH_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json", "x-api-key": apiKey, "x-exa-integration": "pi-web-search" },
		body: JSON.stringify(body),
	}, signal);
	return normalizeResults(response.body.results);
}

async function requestJson(
	url: string,
	init: RequestInit,
	signal?: AbortSignal,
): Promise<{ statusCode: number; body: JsonRecord }> {
	const combinedSignal = signal
		? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
		: AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const response = await fetch(url, { ...init, signal: combinedSignal });
	const text = await response.text();
	let parsed: unknown;
	try {
		parsed = text ? JSON.parse(text) : {};
	} catch {
		throw new Error(`HTTP ${response.status} returned invalid JSON`);
	}
	if (!response.ok && response.status !== 202) {
		const body = asRecord(parsed);
		const message = asString(asRecord(body?.error)?.message) ?? asString(body?.message);
		throw new Error(`HTTP ${response.status}${message ? `: ${message.slice(0, 200)}` : ""}`);
	}
	const body = asRecord(parsed);
	if (!body) throw new Error(`HTTP ${response.status} returned an invalid response`);
	return { statusCode: response.status, body };
}

export function normalizeResults(value: unknown): SearchResult[] {
	if (!Array.isArray(value)) return [];
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const raw of value) {
		const item = asRecord(raw);
		if (!item) continue;
		const rawUrl = firstString(item.url, item.link, asRecord(item.metadata)?.sourceURL, asRecord(item.metadata)?.url);
		const url = normalizeHttpUrl(rawUrl);
		if (!url || seen.has(url)) continue;
		seen.add(url);
		const highlights = Array.isArray(item.highlights)
			? item.highlights.filter((entry): entry is string => typeof entry === "string").join(" ")
			: undefined;
		results.push({
			title: firstString(item.title, asRecord(item.metadata)?.title) ?? url,
			url,
			snippet: firstString(item.snippet, item.description, highlights, item.text, asRecord(item.metadata)?.description) ?? "",
			...(firstString(item.publishedDate, item.date) ? { publishedDate: firstString(item.publishedDate, item.date)! } : {}),
		});
	}
	return results;
}

function resolveCredential(name: "MONID_API_KEY" | "EXA_API_KEY"): string | null {
	const direct = process.env[name]?.trim();
	if (direct) return direct;
	const envPath = join(homedir(), ".env");
	if (!existsSync(envPath)) return null;
	for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
		const match = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
		if (!match || match[1] !== name) continue;
		let value = match[2];
		if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		return value.trim() || null;
	}
	return null;
}

function monidHeaders(apiKey: string): Record<string, string> {
	return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

function domains(filters: string[] | undefined, excluded: boolean): string[] {
	const values: string[] = [];
	for (const raw of filters ?? []) {
		if (raw.trim().startsWith("-") !== excluded) continue;
		const input = excluded ? raw.trim().slice(1) : raw.trim();
		try {
			const hostname = new URL(input.includes("://") ? input : `https://${input}`).hostname.toLowerCase();
			if (hostname && !values.includes(hostname)) values.push(hostname);
		} catch {
			// Invalid filters are ignored rather than sent to a provider.
		}
	}
	return values;
}

function recencyMinutes(value?: RecencyFilter): number | undefined {
	return value === "day" ? 1_440 : value === "week" ? 10_080 : value === "month" ? 43_200 : value === "year" ? 525_600 : undefined;
}

function firecrawlRecency(value?: RecencyFilter): string | undefined {
	return value === "day" ? "qdr:d" : value === "week" ? "qdr:w" : value === "month" ? "qdr:m" : value === "year" ? "qdr:y" : undefined;
}

function recencyStartDate(value?: RecencyFilter): string | undefined {
	const days = value === "day" ? 1 : value === "week" ? 7 : value === "month" ? 30 : value === "year" ? 365 : 0;
	return days ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined;
}

function normalizeHttpUrl(value: string | null): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return null;
		url.hash = "";
		return url.toString();
	} catch {
		return null;
	}
}

function asRecord(value: unknown): JsonRecord | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function asString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstString(...values: unknown[]): string | null {
	for (const value of values) {
		const text = asString(value);
		if (text) return text;
	}
	return null;
}

function cleanError(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).replace(/monid_(?:live|test)_[A-Za-z0-9_-]+/g, "[redacted]").slice(0, 300);
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Search aborted");
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	return signal?.aborted === true || (error instanceof Error && (error.name === "AbortError" || error.message.toLowerCase().includes("aborted")));
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			reject(signal.reason);
		}, { once: true });
	});
}
