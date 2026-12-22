/* eslint-disable jsdoc/no-blank-blocks, jsdoc/require-param */

import { WebUntisError } from "./WebUntisErrors";
import type { SchoolSearchResponse, SchoolSearchResult, WebUntisSchoolConfig } from "./WebUntisTypes";

const SEARCH_URL = "https://mobile.webuntis.com/ms/schoolquery2";
const REQUEST_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function asString(value: unknown, field: string): string {
	if (typeof value !== "string") {
		throw new WebUntisError("INVALID_RESPONSE", `Missing school field: ${field}`);
	}
	return value;
}

/** Validate WebUntis server addresses before saving or constructing a credential-bearing request. */
export function validateWebUntisServer(server: string): URL {
	try {
		const url = new URL(server);
		if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
			throw new Error("Invalid server address");
		}
		return url;
	} catch {
		throw new WebUntisError(
			"INVALID_CONFIG",
			"WebUntis requires a valid HTTPS server address without embedded credentials",
		);
	}
}

/** Upgrade a legacy school-directory URL to HTTPS without weakening authenticated request validation. */
export function normalizeDiscoveredWebUntisServer(server: string): string {
	try {
		const url = new URL(server);
		if (url.protocol === "http:" && url.hostname && !url.username && !url.password) {
			url.protocol = "https:";
			validateWebUntisServer(url.href);
			return url.href;
		}
	} catch {
		// Use the same safe error message as the strict connection validator.
	}
	validateWebUntisServer(server);
	return server;
}

function mapSchool(value: unknown): SchoolSearchResult {
	if (!isRecord(value)) {
		throw new WebUntisError("INVALID_RESPONSE", "Invalid school search result");
	}
	if (typeof value.schoolId !== "number") {
		throw new WebUntisError("INVALID_RESPONSE", "Missing school field: schoolId");
	}
	const serverUrl = asString(value.serverUrl, "serverUrl");
	// The encoded selection must retain its originally advertised URL for stable matching.
	normalizeDiscoveredWebUntisServer(serverUrl);
	return {
		displayName: asString(value.displayName, "displayName"),
		address: asString(value.address, "address"),
		loginName: asString(value.loginName, "loginName"),
		schoolId: value.schoolId,
		server: asString(value.server, "server"),
		serverUrl,
		mobileServiceUrl: value.mobileServiceUrl === null ? null : asString(value.mobileServiceUrl, "mobileServiceUrl"),
	};
}

function isSchoolSearchResponse(value: unknown): value is SchoolSearchResponse {
	return isRecord(value) && typeof value.size === "number" && Array.isArray(value.schools);
}

/** Encodes a full school result as a JSON Config-compatible string value. */
export function encodeSchoolSelection(school: SchoolSearchResult): string {
	return encodeURIComponent(JSON.stringify(school));
}

/** Decodes and validates a school result previously stored by JSON Config. */
export function decodeSchoolSelection(value: unknown): SchoolSearchResult | undefined {
	if (typeof value !== "string" || value.length > 4096) {
		return undefined;
	}
	try {
		return mapSchool(JSON.parse(decodeURIComponent(value)) as unknown);
	} catch {
		return undefined;
	}
}

/**
 *
 */
export async function searchSchools(
	query: string,
	fetchImpl: typeof fetch = fetch,
	abortSignal?: AbortSignal,
): Promise<SchoolSearchResult[]> {
	const normalizedQuery = query.trim();
	if (normalizedQuery.length < 2) {
		return [];
	}
	try {
		const response = await fetchImpl(SEARCH_URL, {
			method: "POST",
			redirect: "manual",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({
				id: Date.now().toString(),
				method: "searchSchool",
				params: [{ schoolid: 0, search: normalizedQuery }],
				jsonrpc: "2.0",
			}),
			signal: abortSignal
				? AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), abortSignal])
				: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		if (response.redirected || (response.status >= 300 && response.status < 400)) {
			await response.body?.cancel().catch(() => undefined);
			throw new WebUntisError("REDIRECTED", "WebUntis redirected the school search request");
		}
		if (!response.ok) {
			throw new WebUntisError("SERVER_UNREACHABLE", `School search HTTP ${response.status}`);
		}
		const payload: unknown = await response.json();
		if (isRecord(payload) && isRecord(payload.error) && payload.error.code === -6003) {
			return [];
		}
		if (!isRecord(payload) || !isSchoolSearchResponse(payload.result)) {
			throw new WebUntisError("INVALID_RESPONSE", "Invalid school search response");
		}
		const schools = payload.result.schools.flatMap(school => {
			try {
				return [mapSchool(school)];
			} catch (error) {
				if (error instanceof WebUntisError) {
					return [];
				}
				throw error;
			}
		});
		if (payload.result.schools.length > 0 && schools.length === 0) {
			throw new WebUntisError("INVALID_RESPONSE", "No valid school search results");
		}
		return schools;
	} catch (error) {
		if (error instanceof WebUntisError) {
			throw error;
		}
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
			throw new WebUntisError(
				abortSignal?.aborted ? "ABORTED" : "TIMEOUT",
				abortSignal?.aborted ? "School search was aborted" : "School search timed out",
			);
		}
		throw new WebUntisError("SERVER_UNREACHABLE", "School search failed", { cause: error });
	}
}

/**
 * Sorts search results by their match with the entered free-text query.
 */
export function rankSchoolResults(results: SchoolSearchResult[], query: string): SchoolSearchResult[] {
	const tokens = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
	const collator = new Intl.Collator("de", { sensitivity: "base" });

	const score = (school: SchoolSearchResult): number => {
		const fields = [school.displayName, school.address, school.loginName, school.server].map(value =>
			value.toLocaleLowerCase(),
		);
		return tokens.reduce((total, token) => {
			if (fields.some(field => field === token)) {
				return total + 100;
			}
			if (fields.some(field => field.startsWith(token))) {
				return total + 20;
			}
			if (fields.some(field => field.includes(token))) {
				return total + 10;
			}
			return total;
		}, 0);
	};

	return [...results].sort((left, right) => {
		const scoreDifference = score(right) - score(left);
		return scoreDifference || collator.compare(left.displayName, right.displayName);
	});
}

/**
 * Converts one search result into the native school configuration fields.
 */
export function schoolResultToConfig(school: SchoolSearchResult): WebUntisSchoolConfig {
	return {
		server: normalizeDiscoveredWebUntisServer(school.serverUrl),
		schoolName: school.loginName,
		schoolDisplayName: school.displayName,
		schoolAddress: school.address,
		schoolId: school.schoolId,
	};
}

/**
 * Replaces the selected school atomically while preserving credentials and other native values.
 */
export function mergeSchoolSelection(
	native: Record<string, unknown>,
	school: SchoolSearchResult,
): Record<string, unknown> {
	return { ...native, ...schoolResultToConfig(school) };
}
