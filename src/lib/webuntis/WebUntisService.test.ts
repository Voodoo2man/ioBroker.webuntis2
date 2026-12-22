/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-base-to-string, curly */

import { expect } from "chai";
import { useFakeTimers } from "sinon";
import { WebUntisClient } from "./WebUntisClient";
import { decodeSchoolSelection, encodeSchoolSelection, schoolResultToConfig, searchSchools } from "./SchoolDiscovery";
import { WebUntisError } from "./WebUntisErrors";
import { WebUntisService } from "./WebUntisService";

const config = {
	server: "https://example.webuntis.com",
	schoolName: "example",
	schoolDisplayName: "Example",
	schoolAddress: "Example",
	schoolId: 1,
	username: "parent",
	password: "secret",
};

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fetchFor(calls: string[], failingMasterdata = false): typeof fetch {
	return async (_input, init) => {
		const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
		const method = body.method || "http";
		calls.push(method);
		if (method === "authenticate") {
			return json({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } });
		}
		if (method === "getHolidays") return json({ result: [] });
		if (method === "getTimetable") return json({ result: [] });
		if (failingMasterdata) return json({ error: { code: -1, message: "temporary failure" } });
		return json({ result: [{ id: 1, name: method }] });
	};
}

describe("WebUntis transport and login rejection safety", () => {
	it("rejects insecure configured servers and unsafe discovered addresses before fetching", async () => {
		let requests = 0;
		const fetchMock: typeof fetch = async () => {
			requests++;
			return json({});
		};
		const school = {
			displayName: "Example",
			address: "Example",
			loginName: "example",
			schoolId: 1,
			server: "example.invalid",
			serverUrl: "https://example.invalid/WebUntis/?school=example",
			mobileServiceUrl: null,
		};
		expect(schoolResultToConfig(school).server).to.equal(school.serverUrl);
		for (const server of [
			"http://example.invalid",
			"https://fake-user:fake-secret@example.invalid",
			"ftp://example.invalid",
			"not a URL",
		]) {
			const service = new WebUntisService(undefined, undefined, undefined, fetchMock);
			expect(() => new WebUntisClient({ ...config, server }, fetchMock)).to.throw("valid HTTPS server address");
			expect(await service.testConnection({ ...config, server })).to.deep.equal({
				ok: false,
				code: "INVALID_CONFIG",
			});
			if (server !== "http://example.invalid") {
				expect(decodeSchoolSelection(encodeSchoolSelection({ ...school, serverUrl: server }))).to.equal(
					undefined,
				);
				expect(() => schoolResultToConfig({ ...school, serverUrl: server })).to.throw(
					"valid HTTPS server address",
				);
			}
		}
		expect(requests).to.equal(0);
	});

	it("preserves legacy directory selection values, upgrades to HTTPS for login and keeps valid results in a mixed response", async () => {
		const school = {
			displayName: "Example",
			address: "Example",
			loginName: "example",
			schoolId: 1,
			server: "example.invalid",
			serverUrl: "http://example.invalid/WebUntis/?school=example",
			mobileServiceUrl: null,
		};
		const httpsSchool = {
			...school,
			displayName: "Other School",
			schoolId: 2,
			serverUrl: "https://other.invalid/WebUntis/?school=example",
		};
		const unsafe = [
			null,
			{},
			{ ...school, serverUrl: "ftp://example.invalid" },
			{ ...school, serverUrl: "http://user:password@example.invalid" },
			{ ...school, serverUrl: "https://user:password@example.invalid" },
			{ ...school, serverUrl: "malformed" },
		];
		const results = await searchSchools("Example", async () =>
			json({ result: { size: 8, schools: [...unsafe.slice(0, 3), school, ...unsafe.slice(3), httpsSchool] } }),
		);
		expect(results).to.deep.equal([school, httpsSchool]);
		const encoded = encodeSchoolSelection(school);
		expect(encodeSchoolSelection(results[0])).to.equal(encoded);
		expect(decodeSchoolSelection(encoded)).to.deep.equal(school);
		const selected = schoolResultToConfig(results[0]);
		expect(selected.server).to.equal("https://example.invalid/WebUntis/?school=example");
		expect(schoolResultToConfig(results[1]).server).to.equal(httpsSchool.serverUrl);
		const requests: string[] = [];
		const client = new WebUntisClient(selected, async input => {
			requests.push(String(input));
			return json({ result: { sessionId: "synthetic", personType: 5, personId: 1, klasseId: 2 } });
		});
		await client.authenticate("fake-user", "fake-password");
		expect(requests).to.deep.equal(["https://example.invalid/WebUntis/jsonrpc.do?school=example"]);
	});

	it("does not follow login, authenticated or discovery redirects", async () => {
		let requests = 0;
		for (const status of [307, 308]) {
			const client = new WebUntisClient(config, async (_input, init) => {
				requests++;
				expect(init?.redirect).to.equal("manual");
				return new Response(null, { status, headers: { location: "https://redirect.invalid/secret" } });
			});
			const rejected = await client
				.authenticate(config.username, config.password)
				.catch(error => error as WebUntisError);
			expect(rejected).to.be.instanceOf(WebUntisError);
			expect((rejected as WebUntisError).code).to.equal("REDIRECTED");
			const dataError = await client
				.getClassId({ sessionId: "secret-session", personType: 5, personId: 1, klasseId: 2 })
				.catch(error => error as WebUntisError);
			expect((dataError as WebUntisError).code).to.equal("SESSION_EXPIRED");
		}
		const searchError = await searchSchools("Example", async (_input, init) => {
			requests++;
			expect(init?.redirect).to.equal("manual");
			return new Response(null, { status: 307, headers: { location: "https://redirect.invalid" } });
		}).catch(error => error as WebUntisError);
		expect((searchError as WebUntisError).code).to.equal("REDIRECTED");
		expect(requests).to.equal(5);
	});

	it("keeps provider error messages and every URL component out of diagnostics and exceptions", async () => {
		const diagnostics: unknown[] = [];
		const client = new WebUntisClient(
			config,
			async () => {
				const response = json({
					error: { code: -9876, message: "PRIVATE_ERROR_TOKEN", SECRET_FIELD: "private" },
				});
				Object.defineProperty(response, "url", {
					value: "https://fake-user:URL_PASSWORD@example.invalid/URL_SECRET?token=TOKEN_QUERY#FRAGMENT",
				});
				return response;
			},
			undefined,
			diagnostic => diagnostics.push(diagnostic),
		);
		const error = await client
			.getSubjects({ sessionId: "secret-session", personType: 5, personId: 1, klasseId: 2 })
			.catch(error => error as WebUntisError);
		expect((error as WebUntisError).message).to.include("code -9876");
		const output = JSON.stringify(diagnostics) + (error as WebUntisError).message;
		for (const secret of [
			"PRIVATE_ERROR_TOKEN",
			"SECRET_FIELD",
			"URL_PASSWORD",
			"URL_SECRET",
			"TOKEN_QUERY",
			"FRAGMENT",
			"fake-user",
			"secret-session",
		]) {
			expect(output).not.to.include(secret);
		}
	});

	it("limits unchanged rejected credentials to one automatic attempt per cooldown and tracks actual responses", async () => {
		const clock = useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
		try {
			let authentications = 0;
			let reject = true;
			const service = new WebUntisService(undefined, undefined, undefined, async () => {
				authentications++;
				return reject
					? json({ error: { code: -8504 } })
					: json({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } });
			});
			const calls = [
				() => service.loadStudentIdentities(config),
				() => service.loadCurrentSchoolYear(config),
				() => service.loadMessagesOfDay(config),
				() => service.loadUnreadMessages(config),
			];
			for (const call of calls) {
				const error = await call().catch(error => error as WebUntisError);
				expect((error as WebUntisError).code).to.equal("INVALID_CREDENTIALS");
			}
			expect(authentications).to.equal(1);
			expect(service.getLastLoginRejection()).to.deep.equal({
				code: "INVALID_CREDENTIALS",
				firstRejectedAt: 1_000_000,
				lastRejectedAt: 1_000_000,
				consecutive: 1,
			});
			// Manual unsaved connection tests must not mutate the configured account's health.
			expect(await service.testConnection({ ...config, password: "different" })).to.deep.equal({
				ok: false,
				code: "INVALID_CREDENTIALS",
			});
			expect(service.getLastLoginRejection()?.consecutive).to.equal(1);
			clock.tick(5 * 60 * 1000);
			await service.loadStudentIdentities(config).catch(() => undefined);
			expect(authentications).to.equal(3);
			expect(service.getLastLoginRejection()).to.deep.equal({
				code: "INVALID_CREDENTIALS",
				firstRejectedAt: 1_000_000,
				lastRejectedAt: 1_300_000,
				consecutive: 2,
			});
			reject = false;
			expect(await service.loadStudentIdentities({ ...config, password: "changed" })).to.deep.equal([
				{ id: 1, name: "" },
			]);
			expect(authentications).to.equal(4);
			expect(service.getLastLoginRejection()).to.equal(undefined);
			reject = true;
			service.clearSession();
			await service.loadStudentIdentities(config).catch(() => undefined);
			expect(service.getLastLoginRejection()?.consecutive).to.equal(1);
			service.clearSession();
			expect(service.getLastLoginRejection()).to.equal(undefined);
			await service.loadStudentIdentities(config).catch(() => undefined);
			expect(authentications).to.equal(6);
		} finally {
			clock.restore();
		}
	});
});

describe("WebUntis service session and master data caching", () => {
	it("aborts in-flight session authentication and rejects its stale result", async () => {
		let signal: AbortSignal | undefined;
		let markRequestStarted: () => void = () => undefined;
		let resolveAuthentication: ((response: Response) => void) | undefined;
		const requestStarted = new Promise<void>(resolve => {
			markRequestStarted = resolve;
		});
		const pendingResponse = new Promise<Response>(resolve => {
			resolveAuthentication = resolve;
		});
		const service = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			signal = init?.signal ?? undefined;
			markRequestStarted();
			return pendingResponse;
		});

		const pending = service.loadStudentIdentities(config);
		await requestStarted;
		service.clearSession();
		resolveAuthentication?.(json({ result: { sessionId: "stale", personType: 5, personId: 1, klasseId: 2 } }));

		const outcome = await pending.then(
			() => undefined,
			error => error,
		);
		expect(signal?.aborted).to.equal(true);
		expect(outcome).to.be.instanceOf(WebUntisError);
		expect((outcome as WebUntisError).code).to.equal("CREDENTIAL_CHANGED");
	});

	it("loads messages of day and reauthenticates only once after session expiry", async () => {
		let authentications = 0;
		let messageRequests = 0;
		const urls: string[] = [];
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			if (typeof input === "string" || input instanceof URL) {
				const url = new URL(String(input));
				urls.push(url.href);
				if (url.pathname.endsWith("/api/token/new")) return new Response("token");
				if (url.pathname.endsWith("/api/public/news/newsWidgetData")) {
					messageRequests++;
					return messageRequests === 1
						? new Response("expired", { status: 401 })
						: json({
								data: { messagesOfDay: [{ id: 7, subject: "Update", text: "Hello", attachments: [] }] },
							});
				}
			}
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				authentications++;
				return json({
					result: { sessionId: `session-${authentications}`, personType: 5, personId: 1, klasseId: 2 },
				});
			}
			throw new Error(`Unexpected WebUntis request ${body.method}`);
		});

		expect(await service.loadMessagesOfDay(config, new Date(2026, 10, 2))).to.deep.equal([
			{ id: "7", subject: "Update", text: "Hello", hasAttachments: false },
		]);
		expect(authentications).to.equal(2);
		expect(messageRequests).to.equal(2);
		expect(
			urls
				.filter(url => url.includes("newsWidgetData"))
				.every(url => new URL(url).searchParams.get("date") === "20261102"),
		).to.equal(true);
	});

	it("does not reauthenticate messages-of-day requests for non-session errors", async () => {
		let authentications = 0;
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			if (typeof input === "string" || input instanceof URL) {
				const url = new URL(String(input));
				if (url.pathname.endsWith("/api/token/new")) return new Response("token");
				if (url.pathname.endsWith("/api/public/news/newsWidgetData"))
					return new Response("denied", { status: 403 });
			}
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				authentications++;
				return json({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } });
			}
			throw new Error(`Unexpected WebUntis request ${body.method}`);
		});
		try {
			await service.loadMessagesOfDay(config, new Date(2026, 10, 2));
			expect.fail("expected API request failure");
		} catch (error) {
			expect(error).to.have.property("code", "FORBIDDEN");
		}
		expect(authentications).to.equal(1);
	});

	it("loads student identity independently from timetable data", async () => {
		let timetableRequests = 0;
		const service = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				return json({ result: { sessionId: "student", personType: 5, personId: 77, klasseId: 2 } });
			}
			timetableRequests++;
			throw new Error("Student identity must not require timetable retrieval");
		});
		expect(await service.loadStudentIdentities(config)).to.deep.equal([{ id: 77, name: "" }]);
		expect(timetableRequests).to.equal(0);
	});

	it("returns verified parent student identities and rejects unlinked absence IDs", async () => {
		let absenceUrl = "";
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			if (typeof input === "string" || input instanceof URL) {
				const url = new URL(String(input));
				if (url.pathname.endsWith("/api/token/new")) return new Response("token");
				if (url.pathname.endsWith("/api/rest/view/v1/app/data")) {
					return json({
						data: {
							user: {
								students: [
									{ id: 41, displayName: "Child A" },
									{ id: 42, name: "Child B" },
								],
							},
						},
					});
				}
				if (url.pathname.endsWith("/api/classreg/absences/students")) {
					absenceUrl = url.href;
					return json({
						data: {
							absences: [],
							absenceReasons: [],
							excuseStatuses: null,
							showAbsenceReasonChange: false,
							showCreateAbsence: false,
						},
					});
				}
			}
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				return json({ result: { sessionId: "parent", personType: 12, personId: 900, klasseId: 0 } });
			}
			if (body.method === "getCurrentSchoolyear") {
				return json({ result: { id: 1, name: "2026/27", startDate: 20260831, endDate: 20270731 } });
			}
			throw new Error(`Unexpected WebUntis request ${body.method}`);
		});
		expect(await service.loadStudentIdentities(config)).to.deep.equal([
			{ id: 41, name: "Child A" },
			{ id: 42, name: "Child B" },
		]);
		await service.loadAbsences(config, 42, 20260901, 20260930);
		expect(new URL(absenceUrl).searchParams.get("studentId")).to.equal("42");
		try {
			await service.loadAbsences(config, 43, 20260901, 20260930);
			expect.fail("expected unknown student rejection");
		} catch (error) {
			expect(error).to.have.property("code", "API_REQUEST");
		}
	});

	it("bounds homework and absence queries to the validated active school year", async () => {
		const calls: string[] = [];
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			if (typeof input === "string" || input instanceof URL) {
				const url = new URL(String(input));
				calls.push(url.href);
				if (url.pathname.endsWith("/api/token/new")) return new Response("token");
				if (url.pathname.endsWith("/api/homeworks/lessons"))
					return json({ data: { records: [], homeworks: [], teachers: [], lessons: [] } });
			}
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				return json({ result: { sessionId: "student", personType: 5, personId: 77, klasseId: 2 } });
			}
			if (body.method === "getCurrentSchoolyear") {
				return json({ result: { id: 1, name: "2026/27", startDate: 20260831, endDate: "2027-07-31" } });
			}
			throw new Error(`Unexpected WebUntis request ${body.method}`);
		});
		expect(await service.loadCurrentSchoolYear(config)).to.deep.equal({
			id: 1,
			name: "2026/27",
			startDate: "2026-08-31",
			endDate: "2027-07-31",
		});
		expect(await service.loadHomework(config, 20260801, 20270815)).to.deep.equal([]);
		const homeworkUrl = new URL(calls.find(url => url.includes("/api/homeworks/lessons"))!);
		expect(homeworkUrl.searchParams.get("startDate")).to.equal("20260831");
		expect(homeworkUrl.searchParams.get("endDate")).to.equal("20270731");
		try {
			await service.loadHomework(config, 20250831, 20260731);
			expect.fail("expected out-of-year scope failure");
		} catch (error) {
			expect(error).to.have.property("code", "API_REQUEST");
		}
	});

	it("reauthenticates homework once on session expiry and never retries a forbidden request", async () => {
		let authentications = 0;
		let schoolyearCalls = 0;
		let homeworkStatus = 403;
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			if (typeof input === "string" || input instanceof URL) {
				const url = new URL(String(input));
				if (url.pathname.endsWith("/api/token/new")) return new Response("token");
				if (
					url.pathname.endsWith("/api/homeworks/lessons") ||
					url.pathname.endsWith("/api/classreg/absences/students")
				) {
					return new Response("denied", { status: homeworkStatus });
				}
			}
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				authentications++;
				return json({
					result: { sessionId: `session-${authentications}`, personType: 5, personId: 77, klasseId: 2 },
				});
			}
			if (body.method === "getCurrentSchoolyear") {
				schoolyearCalls++;
				return schoolyearCalls === 1
					? json({ error: { code: -8520, message: "expired" } })
					: json({ result: { id: 1, name: "2026/27", startDate: 20260831, endDate: 20270731 } });
			}
			throw new Error(`Unexpected WebUntis request ${body.method}`);
		});
		try {
			await service.loadHomework(config, 20260901, 20260930);
			expect.fail("expected forbidden");
		} catch (error) {
			expect(error).to.have.property("code", "FORBIDDEN");
		}
		expect(authentications).to.equal(2);
		homeworkStatus = 404;
		try {
			await service.loadAbsences(config, 77, 20260901, 20260930);
			expect.fail("expected missing class-register module");
		} catch (error) {
			expect(error).to.have.property("code", "MODULE_UNAVAILABLE");
		}
		expect(authentications).to.equal(2);
	});

	it("loads separate timetables for every child in a parent account", async () => {
		const timetableElements: Array<{ id: number; type: number }> = [];
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			if (typeof input === "string" || input instanceof URL) {
				const url = new URL(String(input));
				if (url.pathname.endsWith("/api/token/new")) return new Response("parent-token");
				if (url.pathname.endsWith("/api/rest/view/v1/app/data")) {
					return json({
						data: {
							user: {
								students: [
									{ id: 41, displayName: "Kind A" },
									{ id: 42, displayName: "Kind B" },
								],
							},
						},
					});
				}
			}
			const body = JSON.parse(String(init?.body || "{}")) as {
				method?: string;
				params?: { options?: { element?: { id: number; type: number } } };
			};
			if (body.method === "authenticate") {
				return json({ result: { sessionId: "session", personType: 12, personId: 9001, klasseId: 0 } });
			}
			if (body.method === "getHolidays") return json({ result: [] });
			if (body.method === "getTimetable") {
				timetableElements.push(body.params?.options?.element || { id: -1, type: -1 });
				return json({ result: [] });
			}
			if (["getSubjects", "getTeachers", "getRooms", "getKlassen"].includes(body.method || "")) {
				return json({ result: [] });
			}
			throw new Error(`Unexpected WebUntis request ${body.method}`);
		});
		const result = await service.loadTimetable(config, new Date("2026-09-09T08:00:00"));
		expect(timetableElements).to.have.deep.members([
			{ id: 41, type: 5 },
			{ id: 42, type: 5 },
		]);
		expect(result.children?.map(child => [child.id, child.name])).to.deep.equal([
			[41, "Kind A"],
			[42, "Kind B"],
		]);
		expect(result.today).to.deep.equal([]);
	});

	it("authenticates and loads master data only once within the cache TTL", async () => {
		const calls: string[] = [];
		const info: string[] = [];
		const debug: string[] = [];
		const service = new WebUntisService(
			undefined,
			message => info.push(message),
			undefined,
			fetchFor(calls),
			message => debug.push(message),
		);
		await service.loadTimetable(config, new Date("2026-09-11T08:00:00"));
		await service.loadTimetable(config, new Date("2026-09-11T08:05:00"));
		expect(calls.filter(method => method === "authenticate")).to.have.length(1);
		expect(calls.filter(method => method === "getTimetable")).to.have.length(2);
		for (const method of ["getSubjects", "getTeachers", "getRooms", "getKlassen", "getHolidays"]) {
			expect(
				calls.filter(item => item === method),
				method,
			).to.have.length(1);
		}
		expect(info.filter(message => message.startsWith("Master data loaded"))).to.have.length(1);
		expect(info.filter(message => message.startsWith("Holidays loaded"))).to.have.length(1);
		expect(info.filter(message => message === "WebUntis login successful")).to.have.length(0);
		expect(debug.filter(message => message === "WebUntis login successful")).to.have.length(0);
	});

	it("deduplicates a concurrent authentication and master data load", async () => {
		const calls: string[] = [];
		const service = new WebUntisService(undefined, undefined, undefined, fetchFor(calls));
		await Promise.all([
			service.loadTimetable(config, new Date("2026-09-11T08:00:00")),
			service.loadTimetable(config, new Date("2026-09-11T08:00:00")),
		]);
		expect(calls.filter(method => method === "authenticate")).to.have.length(1);
		expect(calls.filter(method => method === "getSubjects")).to.have.length(1);
		expect(calls.filter(method => method === "getTeachers")).to.have.length(1);
		expect(calls.filter(method => method === "getRooms")).to.have.length(1);
		expect(calls.filter(method => method === "getKlassen")).to.have.length(1);
	});

	it("refreshes master data after expiry", async () => {
		const calls: string[] = [];
		const service = new WebUntisService(undefined, undefined, undefined, fetchFor(calls));
		await service.loadTimetable(config, new Date("2026-09-11T08:00:00"));
		await service.loadTimetable(config, new Date("2026-09-11T14:01:00"));
		expect(calls.filter(method => method === "getSubjects")).to.have.length(2);
		expect(calls.filter(method => method === "getTeachers")).to.have.length(2);
	});

	it("keeps cached master data and throttles retries when an expired refresh fails", async () => {
		const calls: string[] = [];
		const warnings: string[] = [];
		let failing = false;
		const service = new WebUntisService(
			undefined,
			undefined,
			message => warnings.push(message),
			async (_input, init) => {
				const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
				calls.push(body.method || "http");
				if (body.method === "authenticate") {
					return json({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } });
				}
				if (body.method === "getHolidays" || body.method === "getTimetable") return json({ result: [] });
				return failing ? json({ error: { code: -1 } }) : json({ result: [{ id: 1, name: body.method }] });
			},
		);
		await service.loadTimetable(config, new Date("2026-09-11T08:00:00"));
		failing = true;
		await service.loadTimetable(config, new Date("2026-09-11T14:01:00"));
		await service.loadTimetable(config, new Date("2026-09-11T14:06:00"));
		expect(calls.filter(method => method === "getSubjects")).to.have.length(2);
		expect(warnings).to.deep.equal(["Master data refresh failed; existing master data is being reused"]);
	});

	it("includes only safe numeric WebUntis JSON-RPC error details in timetable failures", async () => {
		const service = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				return json({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } });
			}
			if (body.method === "getHolidays") return json({ result: [] });
			return json({ error: { code: -1, message: "Temporary timetable error" } });
		});
		try {
			await service.loadTimetable(config, new Date("2026-09-11T08:00:00"));
			expect.fail("expected timetable request to fail");
		} catch (error) {
			expect((error as Error).message).to.include("code -1");
			expect((error as Error).message).not.to.include("Temporary timetable error");
		}
	});

	it("reauthenticates once when the cached session expires", async () => {
		const calls: string[] = [];
		let timetableRequests = 0;
		const service = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			const method = body.method || "http";
			calls.push(method);
			if (method === "authenticate") {
				return json({
					result: { sessionId: `session-${calls.length}`, personType: 5, personId: 1, klasseId: 2 },
				});
			}
			if (method === "getHolidays") return json({ result: [] });
			if (method === "getTimetable" && timetableRequests++ === 0) {
				return json({ error: { code: -7001, message: "session expired" } });
			}
			return json({ result: [] });
		});
		await service.loadTimetable(config, new Date("2026-09-11T08:00:00"));
		expect(calls.filter(method => method === "authenticate")).to.have.length(2);
		expect(calls.filter(method => method === "getTimetable")).to.have.length(2);
	});

	it("reauthenticates when WebUntis rejects a stale session with code -8520", async () => {
		const calls: string[] = [];
		let expiredSession = true;
		const service = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			const method = body.method || "http";
			calls.push(method);
			if (method === "authenticate") {
				return json({
					result: { sessionId: `session-${calls.length}`, personType: 5, personId: 1, klasseId: 2 },
				});
			}
			if (method === "getHolidays") return json({ result: [] });
			if (method === "getTimetable" && expiredSession) {
				expiredSession = false;
				return json({ error: { code: -8520, message: "not authenticated" } });
			}
			return json({ result: [] });
		});
		await service.loadTimetable(config, new Date("2026-09-11T08:00:00"));
		expect(calls.filter(method => method === "authenticate")).to.have.length(2);
		expect(calls.filter(method => method === "getTimetable")).to.have.length(2);
	});

	it("loads the inclusive 90-day exam range and reauthenticates once after expiry", async () => {
		let authCount = 0;
		let examCount = 0;
		let examsUrl = "";
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			if (new URL(String(input)).pathname.endsWith("/api/exams")) {
				examsUrl = String(input);
				examCount++;
				if (examCount === 1) return json({ loginError: "expired" }, 401);
				return json({
					data: {
						exams: [
							{ id: 2, subject: "Deutsch", examDate: 20261210, startTime: 1000, endTime: 1045 },
							{ id: 1, subject: "Mathe", examDate: 20260911, startTime: 800, endTime: 845 },
						],
					},
				});
			}
			const body = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (body.method === "authenticate") {
				authCount++;
				return json({ result: { sessionId: `session-${authCount}`, personType: 5, personId: 1, klasseId: 2 } });
			}
			return json({ result: [] });
		});
		const exams = await service.loadUpcomingExams(config, new Date(2026, 8, 11, 17));
		const url = new URL(examsUrl);
		expect(url.searchParams.get("startDate")).to.equal("20260911");
		expect(url.searchParams.get("endDate")).to.equal("20261210");
		expect(url.searchParams.get("klasseId")).to.equal("-1");
		expect(authCount).to.equal(2);
		expect(examCount).to.equal(2);
		expect(exams.map(exam => exam.id)).to.deep.equal([1, 2]);
	});

	it("reauthenticates when the exams token request expires the WebUntis session", async () => {
		let authCount = 0;
		let examCount = 0;
		let tokenCount = 0;
		const service = new WebUntisService(undefined, undefined, undefined, async (input, init) => {
			const url = new URL(typeof input === "string" ? input : (input as URL).href);
			if (url.pathname.endsWith("/api/exams")) {
				examCount++;
				return examCount === 1
					? json({ errorMessage: "forbidden" }, 403)
					: json({ data: { exams: [{ id: 2, examDate: 20260911, startTime: 900, endTime: 945 }] } });
			}
			if (url.pathname.endsWith("/api/token/new")) {
				tokenCount++;
				return json({ loginError: "expired" }, 401);
			}
			const requestBody = JSON.parse(String(init?.body || "{}")) as { method?: string };
			if (requestBody.method === "authenticate") {
				authCount++;
				return json({ result: { sessionId: `session-${authCount}`, personType: 5, personId: 1, klasseId: 2 } });
			}
			return json({ result: [] });
		});
		const exams = await service.loadUpcomingExams(config, new Date(2026, 8, 11));
		expect(exams.map(exam => exam.id)).to.deep.equal([2]);
		expect(authCount).to.equal(2);
		expect(examCount).to.equal(2);
		expect(tokenCount).to.equal(1);
	});

	it("aborts an in-flight request during shutdown", async () => {
		const service = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			await new Promise<never>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
			});
			throw new Error("request did not abort");
		});
		const loading = service.loadTimetable(config);
		await Promise.resolve();
		service.shutdown();
		try {
			await loading;
			expect.fail("expected shutdown abort");
		} catch (error) {
			expect((error as { code: string }).code).to.equal("ABORTED");
		}
	});

	it("aborts an in-flight school search during shutdown", async () => {
		const service = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			await new Promise<never>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
			});
			throw new Error("request did not abort");
		});
		const searching = service.searchSchools("Berlin");
		await Promise.resolve();
		service.shutdown();
		try {
			await searching;
			expect.fail("expected shutdown abort");
		} catch (error) {
			expect((error as { code: string }).code).to.equal("ABORTED");
		}
	});
});
