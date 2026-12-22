/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-base-to-string */

import { expect } from "chai";
import { removeStaleLessonStates } from "./lib/LessonStateCleanup";
import { MAX_REFRESH_INTERVAL_MINUTES, MAX_TIMETABLE_REFRESH_INTERVAL_MINUTES } from "./lib/RefreshIntervals";
import type { UpcomingExam } from "./lib/webuntis/Exams";
import {
	decodeSchoolSelection,
	encodeSchoolSelection,
	mergeSchoolSelection,
	rankSchoolResults,
	schoolResultToConfig,
	searchSchools,
} from "./lib/webuntis/SchoolDiscovery";
import { deriveCurrentNextLesson } from "./lib/webuntis/CurrentNextLesson";
import { WebUntisClient } from "./lib/webuntis/WebUntisClient";
import { WebUntisError } from "./lib/webuntis/WebUntisErrors";
import { WebUntisService } from "./lib/webuntis/WebUntisService";
import type { TimetableLesson } from "./lib/webuntis/Timetable";
import type {
	WebUntisAbsenceResponse,
	WebUntisHomework,
	WebUntisInboxMessage,
	WebUntisMessageOfDay,
	WebUntisStudentIdentity,
} from "./lib/webuntis/WebUntisTypes";

function response(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const credentialApiStub = {
	getCredentialForm: (values: Record<string, unknown>): string => (values.key !== undefined ? "key" : "login"),
	getCredentials: async (adapter: object, id: string) => {
		const client = adapter as {
			getForeignObjectAsync: (credentialId: string) => Promise<ioBroker.Object | null>;
			decrypt: (value: string) => string;
		};
		if (!id.startsWith("system.credentials.")) {
			throw new Error("invalid credential ID");
		}
		const object = await client.getForeignObjectAsync(id);
		if (!object) {
			throw new Error("credential not found");
		}
		const native = object.native as Record<string, unknown>;
		const encryptedFields = Array.isArray(native.encryptedFields) ? native.encryptedFields : [];
		const values: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(native)) {
			if (["type", "form", "version", "encryptedFields"].includes(key)) {
				continue;
			}
			values[key] = encryptedFields.includes(key) && typeof value === "string" ? client.decrypt(value) : value;
		}
		return { id, name: String(object.common.name ?? ""), type: String(native.type ?? ""), values };
	},
};

type AdapterClass = { prototype: object };

function loadAdapterClassForTest(): AdapterClass {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const nodeModule = require("node:module") as {
		_load: (request: string, parent: unknown, isMain: boolean) => unknown;
	};
	const originalLoad = nodeModule._load;
	nodeModule._load = function (request, parent, isMain) {
		if (request === "@iobroker/adapter-core") {
			return { Adapter: class {}, Credentials: credentialApiStub };
		}
		return originalLoad.call(this, request, parent, isMain);
	};
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		return (require("./main") as { WebuntisNext: AdapterClass }).WebuntisNext;
	} finally {
		nodeModule._load = originalLoad;
	}
}

type AdapterHarness = {
	adapter: object;
	methods: {
		updateTimetable(): Promise<void>;
		updateTimetableLocked(): Promise<void>;
		updateHomeworkAndAbsences(): Promise<void>;
		refreshAll(): Promise<void>;
		ensureInboxRoot(): Promise<void>;
		subscribeInboxMessageActions(): Promise<void>;
		writeUnreadMessages(messages: never[]): Promise<void>;
		onStateChange(id: string, state: ioBroker.State | null): Promise<void>;
		writeDaySummary(path: string, summary: never, lessons: never[]): Promise<void>;
		writeTimetableDay(path: string, lessons: never[], date: string): Promise<{ removed: number }>;
		writeHolidaySummary(summary: never): Promise<void>;
		cleanupObsoleteStructure(): Promise<void>;
		updateCurrentNextStates(): Promise<void>;
		updateCurrentNextStatesLocked(force?: boolean, now?: Date): Promise<void>;
		scheduleTimetableUpdate(): void;
		scheduleCurrentNextUpdate(): void;
		authenticateConfiguredCredentialAtStartup(): Promise<string | undefined>;
		subscribeConfiguredCredential(): Promise<void>;
		getConnectionConfig(credentialId?: string): Promise<{ username: string; password: string }>;
		onReady(): Promise<void>;
		onMessage(message: ioBroker.Message): Promise<void>;
		onUnload(callback: () => void): void;
	};
	values: Map<string, ioBroker.StateValue>;
	scheduledDelays: number[];
	scheduledCallbacks: Array<() => void>;
	scheduledTimerHandles: ioBroker.Timeout[];
	clearedTimers: ioBroker.Timeout[];
	deleted: string[];
	objects: Record<string, ioBroker.SettableObject>;
	warnings: string[];
	errors: string[];
	infos: string[];
	debugs: string[];
	groupWrites: Array<{ group: string; root: string }>;
	subscriptions: string[];
	configUpdates: Array<Record<string, unknown>>;
	messageReplies: Array<{ command: string; payload: unknown }>;
	credentialListeners: Array<(id: string) => void>;
	foreignUnsubscriptions: string[];
};

function makeAdapterHarness(
	examLoader: () => Promise<UpcomingExam[]>,
	existingSlots: number[] = [],
	children: Array<{ id: number; name: string; timetable: { today: never[]; tomorrow: never[]; week: never[] } }> = [],
	writeRealHolidaySummary = false,
	writeRealUnreadMessages = false,
	existingMessageIds: string[] = [],
	existingTimestampIds: string[] = [],
	existingSlotsStudentRoot = "42",
): AdapterHarness {
	const AdapterClass = loadAdapterClassForTest();
	const adapter = Object.create(AdapterClass.prototype) as object;
	const values = new Map<string, ioBroker.StateValue>([
		["students.42.exams.count", 8],
		["students.42.exams.upcoming", '[{"id":88}]'],
		["students.42.exams.upcomingText", "previous exams"],
		["info.inbox.unreadCount", 3],
		["info.inbox.unread", '[{"id":1}]'],
	]);
	const deleted: string[] = [];
	const objects: Record<string, ioBroker.SettableObject> = {};
	const warnings: string[] = [];
	const errors: string[] = [];
	const infos: string[] = [];
	const debugs: string[] = [];
	const groupWrites: Array<{ group: string; root: string }> = [];
	const subscriptions: string[] = [];
	const configUpdates: Array<Record<string, unknown>> = [];
	const messageReplies: Array<{ command: string; payload: unknown }> = [];
	const credentialListeners: Array<(id: string) => void> = [];
	const foreignUnsubscriptions: string[] = [];
	const scheduledDelays: number[] = [];
	const scheduledCallbacks: Array<() => void> = [];
	const scheduledTimerHandles: ioBroker.Timeout[] = [];
	const clearedTimers: ioBroker.Timeout[] = [];
	let nextTimerHandle = 0;
	const allObjectRows = [
		...existingTimestampIds.map(id => ({ id: `webuntis2.0.${id}` })),
		...existingSlots.flatMap(slot => {
			const slotId = String(slot).padStart(2, "0");
			return [
				{ id: `webuntis2.0.students.${existingSlotsStudentRoot}.exams.entries.${slotId}` },
				{ id: `webuntis2.0.students.${existingSlotsStudentRoot}.exams.entries.${slotId}.subject` },
			];
		}),
		...existingMessageIds.flatMap(id => [
			{ id: `webuntis2.0.inbox.unread.${id}` },
			{ id: `webuntis2.0.inbox.unread.${id}.subject` },
		]),
	];
	const overrides: Record<string, unknown> = {
		unloaded: false,
		credentialWatchers: new Map(),
		verifiedSchoolSelections: new Map(),
		delay: async () => undefined,
		inboxMutationQueue: Promise.resolve(),
		refreshMutationQueue: Promise.resolve(),
		credentialGeneration: 0,
		failedCentralCredentialId: undefined,
		temporaryFailedCentralCredentialId: undefined,
		currentNextTimerGeneration: 0,
		hasTimetableSnapshot: false,
		timetableLessons: [],
		lastExamsWarningAt: 0,
		lastNewsOfDayWarningAt: 0,
		childTimetableLessons: new Map(),
		namespace: "webuntis2.0",
		config: {
			credentialId: "",
			server: "https://example.webuntis.com",
			schoolName: "Example",
			schoolId: 1,
			username: "student",
			password: "test",
		},
		webUntis: {
			clearSession: () => undefined,
			getLastLoginRejection: () => undefined,
			shutdown: () => undefined,
			searchSchools: async () => [],
			loadTimetable: async () => ({
				today: [],
				tomorrow: [],
				week: [],
				holidays: {} as never,
				personType: children.length ? 12 : 5,
				studentId: children.length ? undefined : 42,
				children,
			}),
			loadUnreadMessages: async () => [],
			loadMessagesOfDay: async () => [],
			loadUpcomingExams: examLoader,
			loadStudentIdentities: async () => children.map(({ id, name }) => ({ id, name })),
			loadCurrentSchoolYear: async () => ({
				id: 1,
				name: "2026/2027",
				startDate: "2026-09-01",
				endDate: "2027-07-31",
			}),
			loadHomework: async () => [],
			loadAbsences: async () => ({ absences: [], absenceReasons: [], excuseStatuses: [] }),
		},
		log: {
			warn: (message: string) => warnings.push(message),
			debug: (message: string) => debugs.push(message),
			error: (message: string) => errors.push(message),
			info: (message: string) => infos.push(message),
		},
		encrypt: (value: string) => `encrypted:${value}`,
		decrypt: (value: string) => value.replace(/^encrypted:/, ""),
		updateConfig: async (config: Record<string, unknown>) => {
			configUpdates.push(config);
		},
		on: (event: string, listener: (id: string) => void) => {
			if (event === "objectChange") {
				credentialListeners.push(listener);
			}
		},
		removeListener: (event: string, listener: (id: string) => void) => {
			if (event === "objectChange") {
				const index = credentialListeners.indexOf(listener);
				if (index >= 0) {
					credentialListeners.splice(index, 1);
				}
			}
		},
		subscribeForeignObjectsAsync: async () => undefined,
		unsubscribeForeignObjectsAsync: async (id: string) => {
			foreignUnsubscriptions.push(id);
		},
		setForeignObjectNotExistsAsync: async (id: string, object: ioBroker.SettableObject) => {
			if (!objects[id]) {
				objects[id] = object;
			}
		},
		sendTo: (_from: string, command: string, payload: unknown) => {
			messageReplies.push({ command, payload });
		},

		setState: async (id: string, value: ioBroker.StateValue) => {
			values.set(id, value);
		},
		getStateAsync: async (id: string) => {
			const val = values.get(id);
			return val === undefined ? null : ({ val, ack: true } as ioBroker.State);
		},
		setStateAsync: async (id: string, value: ioBroker.StateValue) => {
			values.set(id, value);
		},
		setStateChangedAsync: async (id: string, value: ioBroker.StateValue) => {
			if (values.get(id) !== value) {
				values.set(id, value);
			}
		},
		subscribeStatesAsync: async (pattern: string) => {
			subscriptions.push(pattern);
		},
		setTimeout: (callback: unknown, delay: number) => {
			scheduledDelays.push(delay);
			if (typeof callback === "function") {
				scheduledCallbacks.push(callback as () => void);
			}
			const timer = ++nextTimerHandle as unknown as ioBroker.Timeout;
			scheduledTimerHandles.push(timer);
			return timer;
		},
		clearTimeout: (timer: ioBroker.Timeout) => {
			clearedTimers.push(timer);
		},
		ensureTranslatedObject: async (id: string, object: ioBroker.SettableObject) => {
			objects[id] = object;
		},
		getObjectAsync: async (id: string) => (objects[id] as ioBroker.Object | undefined) ?? null,
		getForeignObjectAsync: async (id: string) => (objects[id] as ioBroker.Object | undefined) ?? null,
		extendObjectAsync: async (id: string, patch: ioBroker.PartialObject) => {
			const existing = objects[id] as ioBroker.Object | undefined;
			objects[id] = {
				...existing,
				...patch,
				common: { ...existing?.common, ...patch.common },
				native: { ...existing?.native, ...patch.native },
			} as ioBroker.SettableObject;
		},
		getObjectListAsync: async ({ startkey }: { startkey: string }) => ({
			rows: [...allObjectRows, ...Object.keys(objects).map(id => ({ id: `webuntis2.0.${id}` }))].filter(
				row =>
					row.id.startsWith(startkey) &&
					!deleted.some(id => row.id === `webuntis2.0.${id}` || row.id.startsWith(`webuntis2.0.${id}.`)),
			),
		}),
		delObjectAsync: async (id: string) => {
			deleted.push(id);
			for (const stateId of values.keys()) {
				if (stateId === id || stateId.startsWith(`${id}.`)) {
					values.delete(stateId);
				}
			}
			for (const objectId of Object.keys(objects)) {
				if (objectId === id || objectId.startsWith(`${id}.`)) {
					delete objects[objectId];
				}
			}
		},
		ensureHolidaysRoot: async () => undefined,
		writeTimetableGroup: async (group: string, _lessons: unknown, _now: Date, root = "timetable") => {
			groupWrites.push({ group, root });
			return { updated: 0, removed: 0 };
		},
	};
	Object.assign(adapter, overrides);
	if (!writeRealUnreadMessages) {
		Object.assign(adapter, { writeUnreadMessages: async () => undefined });
	}
	if (!writeRealHolidaySummary) {
		Object.assign(adapter, { writeHolidaySummary: async () => undefined });
	}
	const methods = adapter as unknown as {
		updateTimetable(): Promise<void>;
		updateTimetableLocked(): Promise<void>;
		updateHomeworkAndAbsences(): Promise<void>;
		refreshAll(): Promise<void>;
		ensureInboxRoot(): Promise<void>;
		subscribeInboxMessageActions(): Promise<void>;
		writeUnreadMessages(messages: never[]): Promise<void>;
		onStateChange(id: string, state: ioBroker.State | null): Promise<void>;
		writeDaySummary(path: string, summary: never, lessons: never[]): Promise<void>;
		writeTimetableDay(path: string, lessons: never[], date: string): Promise<{ removed: number }>;
		writeHolidaySummary(summary: never): Promise<void>;
		cleanupObsoleteStructure(): Promise<void>;
		updateCurrentNextStates(): Promise<void>;
		updateCurrentNextStatesLocked(force?: boolean, now?: Date): Promise<void>;
		scheduleTimetableUpdate(): void;
		scheduleCurrentNextUpdate(): void;
		authenticateConfiguredCredentialAtStartup(): Promise<string | undefined>;
		subscribeConfiguredCredential(): Promise<void>;
		getConnectionConfig(credentialId?: string): Promise<{ username: string; password: string }>;
		onReady(): Promise<void>;
		onMessage(message: ioBroker.Message): Promise<void>;
		onUnload(callback: () => void): void;
	};
	return {
		adapter,
		methods,
		values,
		deleted,
		objects,
		warnings,
		errors,
		infos,
		debugs,
		groupWrites,
		subscriptions,
		scheduledDelays,
		scheduledCallbacks,
		scheduledTimerHandles,
		clearedTimers,
		configUpdates,
		messageReplies,
		credentialListeners,
		foreignUnsubscriptions,
	};
}

const sampleExam = (id: number, startTime: string, displayText: string): UpcomingExam => ({
	id,
	subject: "Mathematics",
	date: "2026-11-03",
	startTime,
	endTime: "10:00",
	name: "Written exam",
	text: "Chapters 1–3",
	displayText,
});

describe("messages of the day adapter states", () => {
	it("writes the date, count, and ordered message channels", async () => {
		const harness = makeAdapterHarness(async () => []);
		const messages: WebUntisMessageOfDay[] = [
			{ id: "n1", subject: "First", text: "First text", hasAttachments: true },
			{ id: "n2", subject: "Second", text: "Second text", hasAttachments: false },
		];
		const adapter = harness.adapter as {
			writeMessagesOfDay(messages: WebUntisMessageOfDay[], today: Date): Promise<void>;
		};
		await adapter.writeMessagesOfDay(messages, new Date(2026, 10, 1));

		expect(harness.values.get("newsOfDay.today.date")).to.equal("2026-11-01");
		expect(harness.values.get("newsOfDay.today.count")).to.equal(2);
		expect(harness.values.get("newsOfDay.today.json")).to.equal(JSON.stringify(messages));
		expect(harness.objects["newsOfDay.today.json"].common).to.include({ type: "string", role: "json" });
		expect(harness.values.get("newsOfDay.today.01.id")).to.equal("n1");
		expect(harness.values.get("newsOfDay.today.01.hasAttachments")).to.equal(true);
		expect(harness.values.get("newsOfDay.today.02.subject")).to.equal("Second");
		expect(harness.objects["newsOfDay.today.01"].type).to.equal("channel");
	});

	it("preserves prior message data after an API failure", async () => {
		const harness = makeAdapterHarness(async () => []);
		harness.values.set("newsOfDay.today.count", 1);
		harness.values.set("newsOfDay.today.01.text", "previous message");
		const webUntis = (harness.adapter as { webUntis: object }).webUntis as {
			loadMessagesOfDay: () => Promise<WebUntisMessageOfDay[]>;
		};
		webUntis.loadMessagesOfDay = async () => {
			throw new Error("news request failed");
		};

		await harness.methods.updateTimetable();

		expect(harness.values.get("newsOfDay.today.count")).to.equal(1);
		expect(harness.values.get("newsOfDay.today.01.text")).to.equal("previous message");
		expect(harness.warnings.some(warning => warning.includes("messages-of-day refresh failed"))).to.equal(true);
	});

	it("clears prior numbered channels after a successful empty response", async () => {
		const harness = makeAdapterHarness(async () => []);
		const adapter = harness.adapter as {
			writeMessagesOfDay(messages: WebUntisMessageOfDay[], today: Date): Promise<void>;
		};
		harness.values.set("newsOfDay.today.01.text", "old");
		harness.objects["newsOfDay.today.01"] = { type: "channel", common: { name: "Message" }, native: {} };
		harness.objects["newsOfDay.today.01.text"] = {
			type: "state",
			common: { name: "Text", type: "string", role: "text", read: true, write: false },
			native: {},
		};
		await adapter.writeMessagesOfDay([], new Date(2026, 10, 1));

		expect(harness.values.get("newsOfDay.today.count")).to.equal(0);
		expect(harness.values.get("newsOfDay.today.json")).to.equal("[]");
		expect(harness.deleted).to.deep.equal(["newsOfDay.today.01"]);
	});
});

describe("upcoming exams adapter states", () => {
	it("triggers a full refresh for local and qualified IDs regardless of ack", async () => {
		const harness = makeAdapterHarness(async () => []);
		let refreshCount = 0;
		Object.assign(harness.adapter, { refreshAll: async () => void (refreshCount += 1) });

		await harness.methods.onStateChange("info.refresh", { val: true, ack: false } as ioBroker.State);
		await harness.methods.onStateChange("webuntis2.0.info.refresh", { val: true, ack: true } as ioBroker.State);

		expect(refreshCount).to.equal(2);
		expect(harness.values.get("info.refresh")).to.equal(false);
	});

	it("subscribes to unread-message mark-read buttons", async () => {
		const harness = makeAdapterHarness(async () => []);
		await harness.methods.subscribeInboxMessageActions();

		expect(harness.subscriptions).to.deep.equal(["inbox.unread.*.markRead", "inbox.read.*.markAsUnread"]);
	});

	it("writes inbox messages even when the timetable refresh fails", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message: WebUntisInboxMessage = {
			id: 503,
			readInWebUntis: false,
			dateTime: "2026-10-28T10:00:00",
			sender: "Office",
			subject: "Inbox refresh",
			content: "Available independently of the timetable",
			contentIsPreview: false,
			hasAttachments: false,
		};
		const webUntis = (harness.adapter as { webUntis: object }).webUntis as {
			loadTimetable: () => Promise<never>;
			loadUnreadMessages: () => Promise<WebUntisInboxMessage[]>;
		};
		webUntis.loadTimetable = async () => {
			throw new Error("Timetable request failed");
		};
		webUntis.loadUnreadMessages = async () => [message];

		await harness.methods.updateTimetable();

		expect(harness.objects["inbox.unread.01"].type).to.equal("channel");
		expect(harness.values.get("inbox.unread.01.id")).to.equal(message.id);
		expect(harness.values.get("inbox.unread.count")).to.equal(1);
	});

	it("runs all startup refresh steps when manually refreshed", async () => {
		const harness = makeAdapterHarness(async () => []);
		const steps: string[] = [];
		Object.assign(harness.adapter, {
			ensureStudentsRoot: async () => void steps.push("students"),
			ensureInboxRoot: async () => void steps.push("inbox"),
			ensureHolidaysRoot: async () => void steps.push("holidays"),
			cleanupObsoleteStructure: async () => void steps.push("cleanup"),
			updateTimetableLocked: async () => void steps.push("timetable"),
			updateCurrentNextStatesLocked: async (force = false) =>
				void steps.push(force ? "current-next-forced" : "current-next"),
		});

		await harness.methods.refreshAll();

		expect(steps).to.deep.equal(["students", "inbox", "holidays", "timetable", "current-next-forced"]);
	});

	it("replaces the startup current/next timer after manual refresh and ignores stale callbacks", async () => {
		const harness = makeAdapterHarness(async () => []);
		let forcedUpdate = false;
		let scheduledUpdates = 0;
		Object.assign(harness.adapter, {
			ensureStudentsRoot: async () => undefined,
			ensureInboxRoot: async () => undefined,
			ensureNewsOfDayRoot: async () => undefined,
			ensureHolidaysRoot: async () => undefined,
			updateTimetableLocked: async () => undefined,
			updateCurrentNextStatesLocked: async (force = false) => {
				forcedUpdate = force;
			},
			updateCurrentNextStates: async () => void (scheduledUpdates += 1),
		});
		harness.methods.scheduleCurrentNextUpdate();

		await harness.methods.onStateChange("info.refresh", { val: true, ack: false } as ioBroker.State);

		expect(forcedUpdate).to.equal(true);
		expect(harness.clearedTimers).to.deep.equal([harness.scheduledTimerHandles[0]]);
		expect(harness.scheduledDelays).to.deep.equal([60_000, 60_000]);
		expect(harness.scheduledCallbacks).to.have.length(2);

		harness.scheduledCallbacks[0]();
		expect(scheduledUpdates).to.equal(0);
		expect(harness.scheduledCallbacks).to.have.length(2);

		harness.scheduledCallbacks[1]();
		await new Promise<void>(resolve => globalThis.setTimeout(resolve, 0));
		expect(scheduledUpdates).to.equal(1);
		expect(harness.scheduledCallbacks).to.have.length(3);
	});

	it("uses configured refresh intervals and enforces the minimums when scheduling", () => {
		const configured = makeAdapterHarness(async () => []);
		Object.assign(configured.adapter, {
			config: { timetableRefreshIntervalMinutes: 12, currentNextRefreshIntervalMinutes: 3 },
			timetableSnapshotAt: new Date(),
		});
		configured.methods.scheduleTimetableUpdate();
		configured.methods.scheduleCurrentNextUpdate();
		expect(configured.scheduledDelays).to.deep.equal([12 * 60_000, 3 * 60_000]);

		const belowMinimum = makeAdapterHarness(async () => []);
		Object.assign(belowMinimum.adapter, {
			config: { timetableRefreshIntervalMinutes: 4, currentNextRefreshIntervalMinutes: 0 },
			timetableSnapshotAt: new Date(),
		});
		belowMinimum.methods.scheduleTimetableUpdate();
		belowMinimum.methods.scheduleCurrentNextUpdate();
		expect(belowMinimum.scheduledDelays).to.deep.equal([5 * 60_000, 60_000]);

		const legacy = makeAdapterHarness(async () => []);
		legacy.methods.scheduleTimetableUpdate();
		legacy.methods.scheduleCurrentNextUpdate();
		expect(legacy.scheduledDelays).to.deep.equal([5 * 60_000, 60_000]);

		const overLimit = makeAdapterHarness(async () => []);
		Object.assign(overLimit.adapter, {
			config: { timetableRefreshIntervalMinutes: MAX_TIMETABLE_REFRESH_INTERVAL_MINUTES + 1 },
			timetableSnapshotAt: new Date(),
		});
		overLimit.methods.scheduleTimetableUpdate();
		expect(overLimit.scheduledDelays).to.deep.equal([5 * 60_000]);
	});

	it("retries the full timetable after five minutes when no snapshot exists", () => {
		const harness = makeAdapterHarness(async () => []);
		const now = new Date(2026, 10, 15, 12, 0).getTime();
		const originalNow = Date.now;
		Date.now = () => now;
		try {
			Object.assign(harness.adapter, {
				config: { timetableRefreshIntervalMinutes: MAX_TIMETABLE_REFRESH_INTERVAL_MINUTES },
			});
			harness.methods.scheduleTimetableUpdate();

			expect(harness.scheduledDelays).to.deep.equal([5 * 60_000]);
			expect(Date.parse(String(harness.values.get("info.nextUpdate")))).to.equal(now + 5 * 60_000);
		} finally {
			Date.now = originalNow;
		}
	});

	it("schedules before the cached week expires after an overnight full refresh", () => {
		const harness = makeAdapterHarness(async () => []);
		const refreshStartedAt = new Date(2026, 10, 16, 23, 30);
		const refreshCompletedAt = new Date(2026, 10, 17, 0, 30);
		const cacheDeadline = new Date(refreshStartedAt);
		cacheDeadline.setHours(0, 0, 0, 0);
		cacheDeadline.setDate(cacheDeadline.getDate() + 6);
		const cacheExpiry = new Date(cacheDeadline);
		cacheExpiry.setDate(cacheExpiry.getDate() + 1);
		const originalNow = Date.now;
		Date.now = () => refreshCompletedAt.getTime();
		try {
			Object.assign(harness.adapter, {
				config: { timetableRefreshIntervalMinutes: MAX_TIMETABLE_REFRESH_INTERVAL_MINUTES },
				timetableSnapshotAt: refreshStartedAt,
			});
			harness.methods.scheduleTimetableUpdate();

			expect(harness.scheduledDelays).to.deep.equal([cacheDeadline.getTime() - refreshCompletedAt.getTime()]);
			expect(Date.parse(String(harness.values.get("info.nextUpdate")))).to.equal(cacheDeadline.getTime());
			expect(Date.parse(String(harness.values.get("info.nextUpdate")))).to.be.lessThan(cacheExpiry.getTime());
		} finally {
			Date.now = originalNow;
		}
	});

	it("uses a five-minute retry floor after the cached week deadline", () => {
		const harness = makeAdapterHarness(async () => []);
		const refreshStartedAt = new Date(2026, 10, 9, 23, 30);
		const refreshCompletedAt = new Date(2026, 10, 16, 0, 1);
		const originalNow = Date.now;
		Date.now = () => refreshCompletedAt.getTime();
		try {
			Object.assign(harness.adapter, {
				config: { timetableRefreshIntervalMinutes: MAX_TIMETABLE_REFRESH_INTERVAL_MINUTES },
				timetableSnapshotAt: refreshStartedAt,
			});
			harness.methods.scheduleTimetableUpdate();

			expect(harness.scheduledDelays).to.deep.equal([5 * 60_000]);
			expect(Date.parse(String(harness.values.get("info.nextUpdate")))).to.equal(
				refreshCompletedAt.getTime() + 5 * 60_000,
			);
		} finally {
			Date.now = originalNow;
		}
	});

	it("keeps scheduled full-refresh current/next updates on the configured cadence", async () => {
		const harness = makeAdapterHarness(async () => []);
		const summaries: Date[] = [];
		const lastCurrentNextUpdate = new Date();
		const today = `${lastCurrentNextUpdate.getFullYear()}-${String(lastCurrentNextUpdate.getMonth() + 1).padStart(2, "0")}-${String(lastCurrentNextUpdate.getDate()).padStart(2, "0")}`;
		const adapter = harness.adapter as {
			lastCurrentNextUpdateAt?: number;
			lastCurrentNextUpdateDate?: string;
			timetableTodayDate?: string;
		};
		Object.assign(adapter, {
			config: { timetableRefreshIntervalMinutes: 5, currentNextRefreshIntervalMinutes: 10 },
			hasTimetableSnapshot: true,
			timetableLessons: [],
			lastCurrentNextUpdateAt: lastCurrentNextUpdate.getTime(),
			lastCurrentNextUpdateDate: today,
			timetableTodayDate: today,
			updateTimetableLocked: async () => undefined,
			writeCurrentNextSummary: async (_lessons: never[], now: Date) => summaries.push(now),
		});
		harness.methods.scheduleTimetableUpdate();

		const waitForNextTimer = async (expectedCount: number): Promise<void> => {
			for (let attempt = 0; harness.scheduledCallbacks.length < expectedCount && attempt < 10; attempt++) {
				await new Promise<void>(resolve => globalThis.setTimeout(resolve, 0));
			}
		};

		harness.scheduledCallbacks[0]();
		await waitForNextTimer(2);
		expect(summaries).to.have.length(0);

		adapter.lastCurrentNextUpdateAt = Date.now() - 11 * 60_000;
		harness.scheduledCallbacks[1]();
		await waitForNextTimer(3);
		expect(summaries).to.have.length(1);
		expect(harness.scheduledDelays).to.deep.equal([5 * 60_000, 5 * 60_000, 5 * 60_000]);
	});

	it("retries today's view immediately after a current/next summary write fails", async () => {
		const harness = makeAdapterHarness(async () => []);
		const now = new Date();
		const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		const adapter = harness.adapter as { timetableTodayDate?: string };
		const todayWrites: string[] = [];
		let summaryWrites = 0;
		Object.assign(adapter, {
			config: { currentNextRefreshIntervalMinutes: MAX_REFRESH_INTERVAL_MINUTES },
			hasTimetableSnapshot: true,
			timetableLessons: [],
			childTimetableLessons: new Map(),
			timetableTodayDate: undefined,
			lastCurrentNextUpdateAt: now.getTime(),
			lastCurrentNextUpdateDate: today,
			writeTimetableGroup: async (group: string) => {
				todayWrites.push(group);
				return { updated: 0, removed: 0 };
			},
			writeCurrentNextSummary: async () => {
				summaryWrites++;
				if (summaryWrites === 1) {
					throw new Error("current/next summary write failed");
				}
			},
		});

		let firstUpdateFailed = false;
		try {
			await harness.methods.updateCurrentNextStatesLocked(false, now);
		} catch {
			firstUpdateFailed = true;
		}
		expect(firstUpdateFailed).to.equal(true);
		expect(adapter.timetableTodayDate).to.equal(undefined);

		await harness.methods.updateCurrentNextStatesLocked(false, now);

		expect(todayWrites).to.deep.equal(["today", "today"]);
		expect(summaryWrites).to.equal(2);
		expect(adapter.timetableTodayDate).to.equal(today);
	});

	it("preserves the active full-refresh deadline after a manual refresh", async () => {
		const harness = makeAdapterHarness(async () => []);
		const start = Date.now();
		harness.methods.scheduleTimetableUpdate();
		const deadline = harness.values.get("info.nextUpdate");

		expect(harness.scheduledDelays).to.deep.equal([5 * 60_000]);
		expect(Date.parse(String(deadline))).to.be.within(start + 5 * 60_000 - 1000, start + 5 * 60_000 + 1000);

		Object.assign(harness.adapter, {
			ensureStudentsRoot: async () => undefined,
			ensureInboxRoot: async () => undefined,
			ensureNewsOfDayRoot: async () => undefined,
			ensureHolidaysRoot: async () => undefined,
			updateTimetableLocked: async () => undefined,
			updateCurrentNextStatesLocked: async () => undefined,
		});
		await harness.methods.refreshAll();

		expect(harness.values.get("info.nextUpdate")).to.equal(deadline);
		expect(harness.scheduledDelays).to.deep.equal([5 * 60_000]);
		expect(harness.scheduledCallbacks).to.have.length(1);
	});

	it("serializes full refreshes and scheduled timetable updates", async () => {
		const harness = makeAdapterHarness(async () => []);
		let activeUpdates = 0;
		let maximumActiveUpdates = 0;
		let markFirstUpdateStarted!: () => void;
		let releaseFirstUpdate!: () => void;
		const firstUpdateStarted = new Promise<void>(resolve => (markFirstUpdateStarted = resolve));
		const firstUpdateGate = new Promise<void>(resolve => (releaseFirstUpdate = resolve));
		let updateCount = 0;
		Object.assign(harness.adapter, {
			ensureStudentsRoot: async () => undefined,
			ensureInboxRoot: async () => undefined,
			ensureHolidaysRoot: async () => undefined,
			cleanupObsoleteStructure: async () => undefined,
			updateTimetableLocked: async () => {
				activeUpdates++;
				maximumActiveUpdates = Math.max(maximumActiveUpdates, activeUpdates);
				updateCount++;
				if (updateCount === 1) {
					markFirstUpdateStarted();
					await firstUpdateGate;
				}
				activeUpdates--;
			},
		});

		const fullRefresh = harness.methods.refreshAll();
		await firstUpdateStarted;
		const scheduledUpdate = harness.methods.updateTimetable();
		releaseFirstUpdate();
		await Promise.all([fullRefresh, scheduledUpdate]);

		expect(updateCount).to.equal(2);
		expect(maximumActiveUpdates).to.equal(1);
	});

	it("refreshes today's states from the cached week at the local date boundary", async () => {
		const dateKey = (date: Date): string =>
			`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
		const lessonFor = (id: string, date: string, subject: string): TimetableLesson => ({
			id,
			date,
			startTime: "08:00",
			endTime: "09:00",
			subject,
			subjectLong: subject,
			teacher: "Teacher",
			teacherLong: "Teacher",
			room: "R1",
			roomLong: "Room 1",
			class: "5A",
			classLong: "Class 5A",
			lessonId: 1,
			periodId: 1,
			status: "Lesson",
			changed: false,
			cancelled: false,
			substitution: "",
			originalTeacher: "",
			originalTeacherLong: "",
			originalRoom: "",
			originalRoomLong: "",
			originalSubject: "",
			originalSubjectLong: "",
		});
		const initialNow = new Date();
		const rolloverNow = new Date(initialNow);
		rolloverNow.setDate(rolloverNow.getDate() + 1);
		rolloverNow.setHours(8, 15, 0, 0);
		const todayLesson = lessonFor("today", dateKey(initialNow), "Today's subject");
		const tomorrowLesson = lessonFor("tomorrow", dateKey(rolloverNow), "Tomorrow's subject");
		const week = [todayLesson, tomorrowLesson];

		for (const withChild of [false, true]) {
			const harness = makeAdapterHarness(async () => []);
			let timetableRequests = 0;
			let todayWrites = 0;
			const childTimetable = { today: [todayLesson], tomorrow: [tomorrowLesson], week };
			const children = [
				{ id: 42, name: "Ada", timetable: childTimetable },
				{ id: 43, name: "Grace", timetable: childTimetable },
			];
			const webUntis = (harness.adapter as { webUntis: WebUntisService }).webUntis;
			webUntis.loadTimetable = async () => {
				timetableRequests++;
				return {
					today: withChild ? [] : [todayLesson],
					tomorrow: withChild ? [] : [tomorrowLesson],
					week: withChild ? [] : week,
					holidays: null,
					personType: withChild ? 12 : 5,
					...(withChild ? { children } : { studentId: 42 }),
				};
			};
			const writer = (
				Object.getPrototypeOf(harness.adapter) as {
					writeTimetableGroup: (
						group: string,
						lessons: TimetableLesson[],
						now: Date,
						root?: string,
					) => Promise<{ updated: number; removed: number }>;
				}
			).writeTimetableGroup;
			Object.assign(harness.adapter, {
				config: {
					...(harness.adapter as { config: object }).config,
					currentNextRefreshIntervalMinutes: MAX_REFRESH_INTERVAL_MINUTES,
				},
				updateHomeworkAndAbsences: async () => undefined,
				writeTimetableGroup: async (group: string, lessons: TimetableLesson[], now: Date, root?: string) => {
					if (group === "today") {
						todayWrites++;
					}
					return writer.call(harness.adapter, group, lessons, now, root);
				},
			});

			await harness.methods.updateTimetable();
			await harness.methods.updateCurrentNextStatesLocked(true, initialNow);
			const dayWritesAfterRefresh = todayWrites;

			const nextMidnight = new Date(initialNow);
			nextMidnight.setHours(24, 0, 0, 0);
			const originalDateNow = Date.now;
			Date.now = () => initialNow.getTime();
			try {
				harness.methods.scheduleCurrentNextUpdate();
				expect(harness.scheduledDelays).to.deep.equal([nextMidnight.getTime() - initialNow.getTime()]);
			} finally {
				Date.now = originalDateNow;
			}

			await harness.methods.updateCurrentNextStatesLocked(false, rolloverNow);
			const root = withChild ? "students.ada.timetable.today" : "students.42.timetable.today";
			expect(harness.values.get(`${root}.date`)).to.equal(
				new Date(rolloverNow.getFullYear(), rolloverNow.getMonth(), rolloverNow.getDate()).getTime(),
			);
			expect(harness.values.get(`${root}.lessons.01.subject`)).to.equal("Tomorrow's subject");
			expect(harness.values.get(`${root}.subjects`)).to.equal("Tomorrow's subject");
			expect(harness.values.get(`${root}.lessonCount`)).to.equal(1);
			expect(harness.values.get(`${root}.currentSubject`)).to.equal("Tomorrow's subject");
			if (withChild) {
				const siblingRoot = "students.grace.timetable.today";
				expect(harness.values.get(`${siblingRoot}.date`)).to.equal(
					new Date(rolloverNow.getFullYear(), rolloverNow.getMonth(), rolloverNow.getDate()).getTime(),
				);
				expect(harness.values.get(`${siblingRoot}.lessons.01.subject`)).to.equal("Tomorrow's subject");
				expect(harness.values.get(`${siblingRoot}.subjects`)).to.equal("Tomorrow's subject");
			}
			expect(todayWrites).to.equal(dayWritesAfterRefresh + (withChild ? 2 : 1));
			expect(timetableRequests).to.equal(1);

			const laterToday = new Date(rolloverNow);
			laterToday.setHours(laterToday.getHours() + 2);
			await harness.methods.updateCurrentNextStatesLocked(false, laterToday);
			expect(todayWrites).to.equal(dayWritesAfterRefresh + (withChild ? 2 : 1));
		}
	});

	it("does not commit a first timetable snapshot after a partial timetable write failure", async () => {
		const harness = makeAdapterHarness(async () => []);
		const adapterConfig = (harness.adapter as { config: Record<string, unknown> }).config;
		const webUntis = (harness.adapter as { webUntis: WebUntisService }).webUntis;
		webUntis.loadTimetable = async () => ({
			today: [],
			tomorrow: [],
			week: [{ id: "candidate" }] as never[],
			holidays: null,
			personType: 5,
			studentId: 42,
		});
		const writes: string[] = [];
		const writer = (
			Object.getPrototypeOf(harness.adapter) as {
				writeTimetableGroup: (
					group: string,
					lessons: TimetableLesson[],
					now: Date,
					root?: string,
				) => Promise<{ updated: number; removed: number }>;
			}
		).writeTimetableGroup;
		Object.assign(harness.adapter, {
			config: { ...adapterConfig, timetableRefreshIntervalMinutes: MAX_TIMETABLE_REFRESH_INTERVAL_MINUTES },
			updateHomeworkAndAbsences: async () => undefined,
			writeTimetableGroup: async (group: string, lessons: TimetableLesson[], now: Date, root?: string) => {
				writes.push(group);
				if (group === "tomorrow") {
					throw new Error("partial timetable write failed");
				}
				return writer.call(harness.adapter, group, lessons, now, root);
			},
		});

		await harness.methods.updateTimetable();
		const adapter = harness.adapter as {
			timetableSnapshotAt?: Date;
			timetableLessons: TimetableLesson[];
			childTimetableLessons: Map<number, unknown>;
			hasTimetableSnapshot: boolean;
		};
		expect(writes).to.deep.equal(["today", "tomorrow"]);
		expect(harness.values.has("students.42.timetable.today.date")).to.equal(true);
		expect(adapter.timetableSnapshotAt).to.equal(undefined);
		expect(adapter.hasTimetableSnapshot).to.equal(false);
		expect(adapter.timetableLessons).to.deep.equal([]);
		expect(adapter.childTimetableLessons.size).to.equal(0);

		harness.methods.scheduleTimetableUpdate();
		expect(harness.scheduledDelays).to.deep.equal([5 * 60_000]);
		expect(Date.parse(String(harness.values.get("info.nextUpdate")))).to.be.closeTo(Date.now() + 5 * 60_000, 1000);
	});

	it("preserves the last successful timetable cache when a later state write fails", async () => {
		const harness = makeAdapterHarness(async () => []);
		const webUntis = (harness.adapter as { webUntis: WebUntisService }).webUntis;
		let week = [{ id: "first snapshot" }] as never[];
		webUntis.loadTimetable = async () => ({
			today: [],
			tomorrow: [],
			week,
			holidays: null,
			personType: 5,
			studentId: 42,
		});
		Object.assign(harness.adapter, {
			updateHomeworkAndAbsences: async () => undefined,
			writeTimetableGroup: async () => ({ updated: 0, removed: 0 }),
		});

		await harness.methods.updateTimetable();
		const adapter = harness.adapter as {
			timetableSnapshotAt?: Date;
			timetableLessons: TimetableLesson[];
			childTimetableLessons: Map<number, { lessons: TimetableLesson[] }>;
			hasTimetableSnapshot: boolean;
		};
		const previousSnapshotAt = adapter.timetableSnapshotAt;
		const previousLessons = [...adapter.timetableLessons];
		const previousChildLessons = [...adapter.childTimetableLessons.get(42)!.lessons];
		week = [{ id: "failed replacement" }] as never[];
		Object.assign(harness.adapter, {
			writeTimetableGroup: async (group: string) => {
				if (group === "tomorrow") {
					throw new Error("later timetable write failed");
				}
				return { updated: 0, removed: 0 };
			},
		});

		await harness.methods.updateTimetable();

		expect(adapter.hasTimetableSnapshot).to.equal(true);
		expect(adapter.timetableSnapshotAt).to.equal(previousSnapshotAt);
		expect(adapter.timetableLessons).to.deep.equal(previousLessons);
		expect(adapter.childTimetableLessons.get(42)?.lessons).to.deep.equal(previousChildLessons);
	});

	it("restores today and Current/Next from the successful snapshot after a partial refresh failure", async () => {
		const now = new Date();
		const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		const lesson = (id: string, subject: string, startTime: string, endTime: string): TimetableLesson => ({
			id,
			date,
			startTime,
			endTime,
			subject,
			subjectLong: subject,
			teacher: `${subject} teacher`,
			teacherLong: `${subject} teacher long`,
			room: `${subject} room`,
			roomLong: `${subject} room long`,
			class: "5A",
			classLong: "Class 5A",
			lessonId: 1,
			periodId: 1,
			status: "Lesson",
			changed: false,
			cancelled: false,
			substitution: "",
			originalTeacher: "",
			originalTeacherLong: "",
			originalRoom: "",
			originalRoomLong: "",
			originalSubject: "",
			originalSubjectLong: "",
		});
		const oldLessons = [
			lesson("old-current", "Old current", "08:00", "09:00"),
			lesson("old-next", "Old next", "09:15", "10:00"),
		];
		const newLessons = [
			lesson("new-current", "New current", "08:00", "09:00"),
			lesson("new-next", "New next", "09:15", "10:00"),
		];
		const harness = makeAdapterHarness(async () => []);
		const webUntis = (harness.adapter as { webUntis: WebUntisService }).webUntis;
		const dataFor = (lessons: TimetableLesson[]): Awaited<ReturnType<WebUntisService["loadTimetable"]>> => ({
			today: lessons,
			tomorrow: [],
			week: lessons,
			holidays: null,
			personType: 5,
			studentId: 42,
		});
		let responseData = dataFor(oldLessons);
		webUntis.loadTimetable = async () => responseData;
		const todayWrites: string[] = [];
		const currentNextWrites: Array<{ lessons: TimetableLesson[]; now: Date; path: string }> = [];
		let failReplacement = false;
		const writer = (
			Object.getPrototypeOf(harness.adapter) as {
				writeTimetableGroup: (
					group: string,
					lessons: TimetableLesson[],
					now: Date,
					root?: string,
				) => Promise<{ updated: number; removed: number }>;
				writeCurrentNextSummary: (lessons: TimetableLesson[], now: Date, path?: string) => Promise<void>;
			}
		).writeTimetableGroup;
		const summaryWriter = (
			Object.getPrototypeOf(harness.adapter) as {
				writeCurrentNextSummary: (lessons: TimetableLesson[], now: Date, path?: string) => Promise<void>;
			}
		).writeCurrentNextSummary;
		Object.assign(harness.adapter, {
			config: {
				...(harness.adapter as { config: object }).config,
				currentNextRefreshIntervalMinutes: MAX_REFRESH_INTERVAL_MINUTES,
			},
			updateHomeworkAndAbsences: async () => undefined,
			writeTimetableGroup: async (group: string, lessons: TimetableLesson[], writeAt: Date, root?: string) => {
				if (group === "today") {
					todayWrites.push(lessons.map(item => item.subject).join(", "));
				}
				if (failReplacement && group === "tomorrow") {
					throw new Error("partial timetable write failed");
				}
				return writer.call(harness.adapter, group, lessons, writeAt, root);
			},
			writeCurrentNextSummary: async (lessons: TimetableLesson[], writeAt: Date, path = "timetable.today") => {
				currentNextWrites.push({ lessons: [...lessons], now: writeAt, path });
				return summaryWriter.call(harness.adapter, lessons, writeAt, path);
			},
		});

		await harness.methods.updateTimetable();
		const fixedNow = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8, 15);
		await harness.methods.updateCurrentNextStatesLocked(true, fixedNow);
		expect(currentNextWrites).to.have.length(1);

		responseData = dataFor(newLessons);
		failReplacement = true;
		await harness.methods.updateTimetable();

		expect(todayWrites).to.deep.equal(["Old current, Old next", "New current, New next", "Old current, Old next"]);
		expect(harness.values.get("students.42.timetable.today.lessons.01.subject")).to.equal("Old current");
		expect(harness.values.get("students.42.timetable.today.lessons.02.subject")).to.equal("Old next");
		expect(harness.values.get("students.42.timetable.today.lessonCount")).to.equal(2);
		expect(harness.values.get("students.42.timetable.today.subjects")).to.equal("Old current, Old next");
		expect((harness.adapter as { timetableLessons: TimetableLesson[] }).timetableLessons).to.deep.equal(oldLessons);

		expect(currentNextWrites).to.have.length(2);
		const recoveryWrite = currentNextWrites[1];
		expect(recoveryWrite.lessons).to.deep.equal(oldLessons);
		for (const [state, expected] of Object.entries(deriveCurrentNextLesson(oldLessons, recoveryWrite.now))) {
			expect(harness.values.get(`${recoveryWrite.path}.${state}`)).to.equal(expected);
		}
	});

	it("does not restore cached state when timetable loading fails before group writes", async () => {
		const harness = makeAdapterHarness(async () => []);
		const webUntis = (harness.adapter as { webUntis: WebUntisService }).webUntis;
		const now = new Date();
		const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
		const cachedLessons = [{ id: "cached" }] as unknown as TimetableLesson[];
		const adapter = harness.adapter as {
			timetableTodayDate?: string;
			timetableLessons: TimetableLesson[];
			lastCurrentNextUpdateAt?: number;
		};
		const prototype = Object.getPrototypeOf(harness.adapter) as {
			writeTimetableGroup: (
				group: string,
				lessons: TimetableLesson[],
				now: Date,
				root?: string,
			) => Promise<{ updated: number; removed: number }>;
			writeCurrentNextSummary: (lessons: TimetableLesson[], now: Date, path?: string) => Promise<void>;
		};
		let groupWrites = 0;
		let summaryWrites = 0;
		webUntis.loadTimetable = async () => {
			throw new Error("timetable load failed");
		};
		Object.assign(harness.adapter, {
			config: { currentNextRefreshIntervalMinutes: MAX_REFRESH_INTERVAL_MINUTES },
			hasTimetableSnapshot: true,
			timetableLessons: cachedLessons,
			childTimetableLessons: new Map(),
			timetableTodayDate: today,
			lastCurrentNextUpdateAt: now.getTime(),
			lastCurrentNextUpdateDate: today,
			writeMessagesOfDay: async () => undefined,
			updateHomeworkAndAbsences: async () => undefined,
			writeTimetableGroup: async (group: string, lessons: TimetableLesson[], writeAt: Date, root?: string) => {
				groupWrites++;
				return prototype.writeTimetableGroup.call(harness.adapter, group, lessons, writeAt, root);
			},
			writeCurrentNextSummary: async (lessons: TimetableLesson[], writeAt: Date, path?: string) => {
				summaryWrites++;
				return prototype.writeCurrentNextSummary.call(harness.adapter, lessons, writeAt, path);
			},
		});
		harness.values.set("timetable.today.date", -1);
		harness.values.set("timetable.today.currentSubject", "retained current");

		await harness.methods.updateTimetable();

		expect(groupWrites).to.equal(0);
		expect(summaryWrites).to.equal(0);
		expect(harness.values.get("timetable.today.date")).to.equal(-1);
		expect(harness.values.get("timetable.today.currentSubject")).to.equal("retained current");
		expect(adapter.timetableTodayDate).to.equal(today);
		expect(adapter.lastCurrentNextUpdateAt).to.equal(now.getTime());
		expect(adapter.timetableLessons).to.equal(cachedLessons);
	});

	it("uses the cached tomorrow timetable after midnight for current lesson states", async () => {
		const now = new Date(2026, 8, 11, 8, 15);
		const dateKey = (date: Date): string =>
			`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
		const lessonFor = (id: string, date: string, subject: string): TimetableLesson => ({
			id,
			date,
			startTime: "08:00",
			endTime: "09:00",
			subject,
			subjectLong: subject,
			teacher: "Teacher",
			teacherLong: "Teacher",
			room: "R1",
			roomLong: "Room 1",
			class: "5A",
			classLong: "Class 5A",
			lessonId: 1,
			periodId: 1,
			status: "Lesson",
			changed: false,
			cancelled: false,
			substitution: "",
			originalTeacher: "",
			originalTeacherLong: "",
			originalRoom: "",
			originalRoomLong: "",
			originalSubject: "",
			originalSubjectLong: "",
		});
		const yesterday = new Date(now);
		yesterday.setDate(yesterday.getDate() - 1);
		const oldTodayLesson = lessonFor("old-today", dateKey(yesterday), "Old subject");
		const cachedTomorrowLesson = lessonFor("cached-tomorrow", dateKey(now), "Mathematics");

		for (const withChild of [false, true]) {
			const childTimetable = {
				today: [oldTodayLesson],
				tomorrow: [cachedTomorrowLesson],
				week: [oldTodayLesson, cachedTomorrowLesson],
			};
			const children = withChild ? [{ id: 42, name: "Ada", timetable: childTimetable }] : undefined;
			const harness = makeAdapterHarness(async () => []);
			const webUntis = (harness.adapter as { webUntis: WebUntisService }).webUntis;
			webUntis.loadTimetable = async () => ({
				today: childTimetable.today,
				tomorrow: childTimetable.tomorrow,
				week: childTimetable.week,
				holidays: null,
				personType: withChild ? 12 : 5,
				...(children ? { children } : {}),
			});

			await harness.methods.updateTimetable();
			await harness.methods.updateCurrentNextStatesLocked(false, now);

			const root = withChild ? "students.ada.timetable.today" : "timetable.today";
			expect(harness.values.get(`${root}.currentSubject`)).to.equal("Mathematics");
			expect(harness.values.get(`${root}.schoolRunning`)).to.equal(true);
		}
	});

	it("uses Wednesday from Monday's cached week for single and parent child timetables", async () => {
		const lessonFor = (id: string, date: string, subject: string): TimetableLesson => ({
			id,
			date,
			startTime: "08:00",
			endTime: "09:00",
			subject,
			subjectLong: subject,
			teacher: "Teacher",
			teacherLong: "Teacher",
			room: "R1",
			roomLong: "Room 1",
			class: "5A",
			classLong: "Class 5A",
			lessonId: 1,
			periodId: 1,
			status: "Lesson",
			changed: false,
			cancelled: false,
			substitution: "",
			originalTeacher: "",
			originalTeacherLong: "",
			originalRoom: "",
			originalRoomLong: "",
			originalSubject: "",
			originalSubjectLong: "",
		});
		const monday = lessonFor("monday", "2026-11-16", "Monday subject");
		const tuesday = lessonFor("tuesday", "2026-11-17", "Tuesday subject");
		const wednesday = lessonFor("wednesday", "2026-11-18", "Wednesday subject");
		const weekTimetable = { today: [monday], tomorrow: [tuesday], week: [monday, tuesday, wednesday] };
		const wednesdayMorning = new Date(2026, 10, 18, 8, 15);

		for (const withChild of [false, true]) {
			const children = withChild ? [{ id: 42, name: "Ada", timetable: weekTimetable }] : undefined;
			const harness = makeAdapterHarness(async () => []);
			const webUntis = (harness.adapter as { webUntis: WebUntisService }).webUntis;
			webUntis.loadTimetable = async () => ({
				today: withChild ? [] : weekTimetable.today,
				tomorrow: withChild ? [] : weekTimetable.tomorrow,
				week: withChild ? [] : weekTimetable.week,
				holidays: null,
				personType: withChild ? 12 : 5,
				...(withChild ? { children } : { studentId: 42 }),
			});

			await harness.methods.updateTimetable();
			await harness.methods.updateCurrentNextStatesLocked(false, wednesdayMorning);

			const root = withChild ? "students.ada.timetable.today" : "students.42.timetable.today";
			expect(harness.values.get(`${root}.currentSubject`)).to.equal("Wednesday subject");
			expect(harness.values.get(`${root}.schoolRunning`)).to.equal(true);
		}
	});

	it("refreshes current and next lesson states for accounts without students", async () => {
		const harness = makeAdapterHarness(async () => []);
		const timetableLessons = [{ id: "teacher-lesson" }] as never[];
		const summaries: Array<{ lessons: never[]; path: string }> = [];
		Object.assign(harness.adapter, {
			hasTimetableSnapshot: true,
			timetableLessons,
			childTimetableLessons: new Map(),
			lastCurrentNextUpdateAt: undefined,
			writeCurrentNextSummary: async (lessons: never[], _now: Date, path: string) => {
				summaries.push({ lessons, path });
			},
		});

		await harness.methods.updateCurrentNextStates();

		expect(summaries).to.deep.equal([{ lessons: timetableLessons, path: "timetable.today" }]);
	});

	it("removes legacy units from calendar date objects", async () => {
		const AdapterClass = loadAdapterClassForTest();
		const existing = {
			_id: "webuntis2.0.students.student_42.exams.entries.01.date",
			type: "state",
			common: { name: "Date", type: "number", role: "date", read: true, write: false, unit: "ms" },
			native: {},
		} as ioBroker.StateObject;
		let unit: unknown = existing.common.unit;
		const adapter = Object.assign(Object.create(AdapterClass.prototype) as object, {
			unloaded: false,
			migratedNames: new Set<string>(),
			ensureActive: () => undefined,
			setObjectNotExistsAsync: async () => undefined,
			getObjectAsync: async () => existing,
			extendObjectAsync: async (_id: string, patch: { common: { unit: null } }) => {
				if (patch.common.unit === null) {
					unit = undefined;
				}
			},
		});
		const ensureTranslatedObject = (
			AdapterClass.prototype as unknown as {
				ensureTranslatedObject: (
					id: string,
					object: ioBroker.SettableObject,
					legacyName?: string | string[],
					dynamicName?: boolean,
					clearDescription?: boolean,
				) => Promise<void>;
			}
		).ensureTranslatedObject;

		await ensureTranslatedObject.call(
			adapter,
			"students.student_42.exams.entries.01.date",
			{
				type: "state",
				common: { name: "Date", type: "number", role: "date", read: true, write: false },
				native: {},
			},
			"Date",
		);

		expect(unit).to.equal(undefined);
	});

	it("removes the daysUntil description and migrates its legacy name", async () => {
		const AdapterClass = loadAdapterClassForTest();
		let updatedCommon: Record<string, unknown> = {};
		const adapter = Object.assign(Object.create(AdapterClass.prototype) as object, {
			unloaded: false,
			migratedNames: new Set<string>(),
			ensureActive: () => undefined,
			setObjectNotExistsAsync: async () => undefined,
			getObjectAsync: async () => ({
				_id: "webuntis2.0.students.andres_lilly_marie.exams.entries.01.daysUntil",
				type: "state",
				common: {
					name: "daysUntil",
					desc: { en: "Old description" },
					type: "number",
					role: "value.interval",
					read: true,
					write: false,
				},
				native: {},
			}),
			extendObjectAsync: async (_id: string, patch: { common: Record<string, unknown> }) => {
				updatedCommon = patch.common;
			},
		});
		const ensureTranslatedObject = (
			AdapterClass.prototype as unknown as {
				ensureTranslatedObject: (
					id: string,
					object: ioBroker.SettableObject,
					legacyName?: string | string[],
					dynamicName?: boolean,
					clearDescription?: boolean,
				) => Promise<void>;
			}
		).ensureTranslatedObject;
		await ensureTranslatedObject.call(
			adapter,
			"students.andres_lilly_marie.exams.entries.01.daysUntil",
			{
				type: "state",
				common: {
					name: {
						en: "Days until",
						de: "Tage bis dahin",
						es: "Días restantes",
						fr: "Jours restants",
						it: "Giorni rimanenti",
						nl: "Dagen tot",
						pl: "Dni do",
						pt: "Dias restantes",
						ru: "Дней до начала",
						uk: "Днів до початку",
						"zh-cn": "剩余天数",
					},
					type: "number",
					role: "value.interval",
					read: true,
					write: false,
				},
				native: {},
			},
			["Days until", "daysUntil"],
			false,
			true,
		);

		expect(updatedCommon.name).to.include({ en: "Days until", de: "Tage bis dahin" });
		expect(updatedCommon.desc).to.equal(null);
	});

	it("removes the refresh description and migrates its legacy name", async () => {
		const AdapterClass = loadAdapterClassForTest();
		let updatedCommon: Record<string, unknown> = {};
		const adapter = Object.assign(Object.create(AdapterClass.prototype) as object, {
			unloaded: false,
			migratedNames: new Set<string>(),
			ensureActive: () => undefined,
			setObjectNotExistsAsync: async () => undefined,
			getObjectAsync: async () => ({
				_id: "webuntis2.0.info.refresh",
				type: "state",
				common: { name: "refresh", desc: { en: "Old description" }, type: "boolean", role: "button" },
				native: {},
			}),
			extendObjectAsync: async (_id: string, patch: { common: Record<string, unknown> }) => {
				updatedCommon = patch.common;
			},
		});
		const ensureTranslatedObject = (
			AdapterClass.prototype as unknown as {
				ensureTranslatedObject: (
					id: string,
					object: ioBroker.SettableObject,
					legacyName?: string | string[],
					dynamicName?: boolean,
					clearDescription?: boolean,
				) => Promise<void>;
			}
		).ensureTranslatedObject;

		await ensureTranslatedObject.call(
			adapter,
			"info.refresh",
			{
				type: "state",
				common: {
					name: {
						en: "Refresh now",
						de: "Jetzt aktualisieren",
						es: "Actualizar ahora",
						fr: "Actualiser maintenant",
						it: "Aggiorna ora",
						nl: "Nu vernieuwen",
						pl: "Odśwież teraz",
						pt: "Atualizar agora",
						ru: "Обновить сейчас",
						uk: "Оновити зараз",
						"zh-cn": "立即刷新",
					},
					type: "boolean",
					role: "button",
					read: false,
					write: true,
					def: false,
				},
				native: {},
			},
			["Refresh now", "refresh"],
			false,
			true,
		);

		expect(updatedCommon.name).to.include({ en: "Refresh now", de: "Jetzt aktualisieren" });
		expect(updatedCommon.desc).to.equal(null);
	});

	it("preserves both messages when markRead commands run concurrently", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const messages = [
			{
				id: 101,
				readInWebUntis: false,
				dateTime: "2026-10-24T10:00:00",
				sender: "Teacher",
				subject: "First message",
				content: "First",
				contentIsPreview: false,
				hasAttachments: false,
			},
			{
				id: 102,
				readInWebUntis: false,
				dateTime: "2026-10-25T10:00:00",
				sender: "Office",
				subject: "Second message",
				content: "Second",
				contentIsPreview: false,
				hasAttachments: false,
			},
		];
		await harness.methods.writeUnreadMessages(messages as never[]);

		await Promise.all([
			harness.methods.onStateChange("inbox.unread.01.markRead", {
				val: true,
				ack: false,
			} as ioBroker.State),
			harness.methods.onStateChange("inbox.unread.02.markRead", {
				val: true,
				ack: false,
			} as ioBroker.State),
		]);

		expect(harness.values.get("inbox.read.count")).to.equal(2);
		expect(harness.values.get("inbox.read.01.id")).to.equal(101);
		expect(harness.values.get("inbox.read.02.id")).to.equal(102);
		expect(harness.values.get("inbox.unread.count")).to.equal(0);
	});

	it("does not create phantom messages for duplicate or stale markRead commands", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 101,
			readInWebUntis: false,
			dateTime: "2026-10-24T10:00:00",
			sender: "Teacher",
			subject: "One message",
			content: "Only one",
			contentIsPreview: false,
			hasAttachments: false,
		};
		await harness.methods.writeUnreadMessages([message] as never[]);
		const command = { val: true, ack: false } as ioBroker.State;
		await Promise.all([
			harness.methods.onStateChange("inbox.unread.01.markRead", command),
			harness.methods.onStateChange("inbox.unread.01.markRead", command),
		]);
		await harness.methods.onStateChange("inbox.unread.99.markRead", command);
		expect(harness.values.get("inbox.read.count")).to.equal(1);
		expect(harness.values.get("inbox.read.01.id")).to.equal(101);
		expect(harness.values.get("inbox.read.02.id")).to.equal(undefined);
		expect(harness.objects["inbox.unread.99"]).to.equal(undefined);
	});

	it("does not move the message occupying a slot which changed while a command was queued", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 101,
			readInWebUntis: false,
			dateTime: "2026-10-24T10:00:00",
			sender: "Teacher",
			subject: "First",
			content: "",
			contentIsPreview: false,
			hasAttachments: false,
		};
		await harness.methods.writeUnreadMessages([message] as never[]);
		let release: () => void = () => undefined;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		Object.assign(harness.adapter, { inboxMutationQueue: gate });
		const action = harness.methods.onStateChange("inbox.unread.01.markRead", {
			val: true,
			ack: false,
		} as ioBroker.State);
		await Promise.resolve();
		await Promise.resolve();
		harness.values.set("inbox.unread.01.id", 102);
		release();
		await action;
		expect(harness.values.get("inbox.unread.01.id")).to.equal(102);
		expect(harness.values.get("inbox.read.count")).to.equal(0);
	});

	it("rejects a delayed click after the slot identity changed", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 102,
			readInWebUntis: false,
			dateTime: "2026-10-24T10:00:00",
			sender: "Teacher",
			subject: "New message",
			content: "",
			contentIsPreview: false,
			hasAttachments: false,
		};
		await harness.methods.writeUnreadMessages([message] as never[]);
		const current = (harness.adapter as { getStateAsync: (id: string) => Promise<ioBroker.State | null> })
			.getStateAsync;
		Object.assign(harness.adapter, {
			getStateAsync: async (id: string) => {
				const state = await current(id);
				return id === "inbox.unread.01.id" && state ? { ...state, lc: 200, ts: 200 } : state;
			},
		});
		await harness.methods.onStateChange("inbox.unread.01.markRead", {
			val: true,
			ack: false,
			ts: 100,
		} as ioBroker.State);
		expect(harness.values.get("inbox.unread.01.id")).to.equal(102);
		expect(harness.values.get("inbox.read.count")).to.equal(0);
	});

	it("does not recreate a removed markAsUnread action after a duplicate click", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 101,
			readInWebUntis: false,
			dateTime: "2026-10-24T10:00:00",
			sender: "Teacher",
			subject: "One",
			content: "",
			contentIsPreview: false,
			hasAttachments: false,
		};
		await harness.methods.writeUnreadMessages([message] as never[]);
		const command = { val: true, ack: false } as ioBroker.State;
		await harness.methods.onStateChange("inbox.unread.01.markRead", command);
		await Promise.all([
			harness.methods.onStateChange("inbox.read.01.markAsUnread", command),
			harness.methods.onStateChange("inbox.read.01.markAsUnread", command),
		]);
		expect(harness.values.get("inbox.unread.count")).to.equal(1);
		expect(harness.values.get("inbox.read.count")).to.equal(0);
		expect(harness.values.get("inbox.read.01.markAsUnread")).to.equal(undefined);
	});

	it("updates generated message slot names and native IDs when the slot changes identity", async () => {
		const AdapterClass = loadAdapterClassForTest();
		let commonPatch: Record<string, unknown> = {};
		let nativePatch: Record<string, unknown> = {};
		const adapter = Object.assign(Object.create(AdapterClass.prototype) as object, {
			unloaded: false,
			migratedNames: new Set<string>(),
			ensureActive: () => undefined,
			setObjectNotExistsAsync: async () => undefined,
			getObjectAsync: async () => ({
				_id: "webuntis2.0.inbox.unread.01",
				type: "channel",
				common: { name: "Old message subject" },
				native: { messageId: 1, webuntis2GeneratedName: "Old message subject" },
			}),
			extendObjectAsync: async (
				_id: string,
				patch: { common: Record<string, unknown>; native?: Record<string, unknown> },
			) => {
				commonPatch = patch.common;
				nativePatch = patch.native || {};
			},
		});
		const ensureTranslatedObject = (
			AdapterClass.prototype as unknown as {
				ensureTranslatedObject: (
					id: string,
					object: ioBroker.SettableObject,
					legacyName?: string | string[],
					dynamicName?: boolean,
				) => Promise<void>;
			}
		).ensureTranslatedObject;

		await ensureTranslatedObject.call(
			adapter,
			"inbox.unread.01",
			{
				type: "channel",
				common: { name: "New message subject" },
				native: { messageId: 2, webuntis2GeneratedName: "New message subject" },
			},
			"New message subject",
			true,
		);

		expect(commonPatch.name).to.equal("New message subject");
		expect(nativePatch).to.deep.equal({ messageId: 2, webuntis2GeneratedName: "New message subject" });
	});

	it("keeps inbox at the instance root and migrates old info inbox values", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], true);
		harness.objects["inbox.messages"] = { type: "channel", common: { name: "Legacy messages" }, native: {} };
		harness.values.set("inbox.messages.unread.count", 7);
		harness.values.set("inbox.messages.unread.unread", '[{"id":7}]');
		await harness.methods.ensureInboxRoot();

		expect(harness.objects.inbox.type).to.equal("channel");
		expect(harness.objects["inbox.unread.count"]).to.exist;
		expect(harness.objects["inbox.read"].type).to.equal("channel");
		expect(harness.objects["inbox.unread"].type).to.equal("channel");
		expect(harness.objects["inbox.messages"]).to.exist;
		expect(harness.objects["inbox.messages.unread.unreadCount"]).to.equal(undefined);
		expect(harness.objects["inbox.messages.unread.unread"]).to.equal(undefined);
		expect(harness.objects["inbox.unreadCount"]).to.equal(undefined);
		expect(harness.objects["inbox.unread"].type).to.equal("channel");
		expect(harness.values.get("inbox.unread.count")).to.equal(7);
		expect(harness.values.get("inbox.messages.unread.count")).to.equal(7);
		expect(harness.values.get("inbox.messages.unread.unread")).to.equal(undefined);
		expect(harness.deleted).to.include("inbox.messages.unread.unread");
	});

	it("writes each unread message to its own channel with all fields", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true, ["123"]);
		const message = {
			id: 456,
			readInWebUntis: false,
			dateTime: "2026-10-15T10:00:00",
			sender: "Teacher",
			subject: "Schedule change",
			content: "The lesson starts later.",
			contentIsPreview: false,
			hasAttachments: true,
		};

		await harness.methods.ensureInboxRoot();
		harness.deleted.length = 0;
		harness.objects["inbox.messages"] = { type: "channel", common: { name: "Legacy messages" }, native: {} };
		await harness.methods.writeUnreadMessages([message] as never[]);

		expect(harness.objects["inbox.unread.01"].type).to.equal("channel");
		for (const [field, value] of Object.entries(message)) {
			if (field !== "readInWebUntis") {
				expect(harness.values.get(`inbox.unread.01.${field}`)).to.equal(value);
				expect(harness.objects[`inbox.unread.01.${field}`]).to.exist;
			}
		}
		expect(harness.values.get("inbox.unread.count")).to.equal(1);
		expect(harness.objects["inbox.unread.count"]).to.exist;
		expect(harness.objects["inbox.unread.unread"]).to.equal(undefined);
		expect(harness.objects["inbox.read.count"]).to.exist;
		expect(harness.deleted).to.deep.equal(["inbox.unread.123", "inbox.messages"]);
		expect(harness.objects["inbox.messages"]).to.equal(undefined);
		expect(harness.objects["inbox.unread.01.markRead"].common).to.include({
			type: "boolean",
			role: "button",
			read: false,
			write: true,
		});
		expect(harness.objects["inbox.unread.01.read"].common).to.include({
			type: "boolean",
			role: "indicator",
			read: true,
			write: false,
		});
		await harness.methods.onStateChange("webuntis2.0.inbox.unread.01.markRead", {
			val: true,
			ack: false,
		} as ioBroker.State);
		expect(harness.objects["inbox.read.01"].type).to.equal("channel");
		for (const [field, value] of Object.entries(message)) {
			expect(harness.values.get(`inbox.read.01.${field}`)).to.equal(value);
		}
		expect((harness.objects["inbox.read.01.id"].common as ioBroker.StateCommon).type).to.equal("number");
		expect(harness.values.get("inbox.read.01.read")).to.equal(true);
		expect(harness.values.get("inbox.read.01.readInWebUntis")).to.equal(false);
		expect(harness.values.get("inbox.read.count")).to.equal(1);
		expect(harness.deleted).to.include("inbox.unread.01");
		expect(harness.values.get("inbox.unread.count")).to.equal(0);
		harness.deleted.length = 0;
		await harness.methods.writeUnreadMessages([message] as never[]);
		expect(harness.objects["inbox.read.01"].type).to.equal("channel");
		expect(harness.values.get("inbox.read.01.read")).to.equal(true);
		expect(harness.values.get("inbox.read.01.readInWebUntis")).to.equal(false);
		expect(harness.values.get("inbox.unread.count")).to.equal(0);
		expect(harness.deleted).to.deep.equal(["inbox.unread.123", "inbox.messages"]);
		await harness.methods.writeUnreadMessages([{ ...message, readInWebUntis: true }] as never[]);
		expect(harness.values.get("inbox.read.01.readInWebUntis")).to.equal(true);
	});

	it("places messages read in WebUntis into the read channel", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 789,
			readInWebUntis: true,
			dateTime: "2026-10-16T10:00:00",
			sender: "Office",
			subject: "Information",
			content: "Already read in WebUntis",
			contentIsPreview: true,
			hasAttachments: false,
		};

		await harness.methods.writeUnreadMessages([message] as never[]);

		expect(harness.objects["inbox.read.01"].type).to.equal("channel");
		expect(harness.values.get("inbox.read.01.read")).to.equal(true);
		expect(harness.values.get("inbox.read.01.readInWebUntis")).to.equal(true);
		expect(harness.objects["inbox.read.01.read"]?.common?.name).to.include({
			en: "Read (local or WebUntis)",
			de: "Gelesen (lokal oder WebUntis)",
		});
		expect(harness.objects["inbox.read.01.markAsUnread"].common).to.include({
			type: "boolean",
			role: "button",
			read: false,
			write: true,
		});
		expect(harness.values.get("inbox.read.count")).to.equal(1);
		expect(harness.values.get("inbox.unread.count")).to.equal(0);
	});

	it("returns a WebUntis-read message to unread when WebUntis resets its read status", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 790,
			readInWebUntis: true,
			dateTime: "2026-10-17T10:00:00",
			sender: "Office",
			subject: "Status changed",
			content: "Read status can change",
			contentIsPreview: false,
			hasAttachments: false,
		};

		await harness.methods.writeUnreadMessages([message] as never[]);
		expect(harness.objects["inbox.read.01.readLocally"]).to.equal(undefined);

		await harness.methods.writeUnreadMessages([{ ...message, readInWebUntis: false }] as never[]);

		expect(harness.values.get("inbox.unread.count")).to.equal(1);
		expect(harness.values.get("inbox.unread.01.read")).to.equal(false);
		expect(harness.objects["inbox.unread.01.readLocally"]).to.equal(undefined);
		expect(harness.values.get("inbox.read.count")).to.equal(0);
	});

	it("moves a locally read message back to unread when markAsUnread is pressed", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 791,
			readInWebUntis: false,
			dateTime: "2026-10-18T10:00:00",
			sender: "Office",
			subject: "Please review",
			content: "Still unread in WebUntis",
			contentIsPreview: false,
			hasAttachments: false,
		};

		await harness.methods.writeUnreadMessages([message] as never[]);
		await harness.methods.onStateChange("inbox.unread.01.markRead", { val: true, ack: false } as ioBroker.State);
		expect((harness.objects["inbox.read.01.markAsUnread"].common as ioBroker.StateCommon).role).to.equal("button");
		expect(harness.objects["inbox.read.01"].native).to.include({ locallyRead: true });

		await harness.methods.onStateChange("inbox.read.01.markAsUnread", { val: true, ack: false } as ioBroker.State);

		expect(harness.objects["inbox.unread.01"].type).to.equal("channel");
		expect(harness.values.get("inbox.unread.01.id")).to.equal(message.id);
		expect(harness.values.get("inbox.unread.01.subject")).to.equal(message.subject);
		expect(harness.values.get("inbox.unread.01.read")).to.equal(false);
		expect(harness.objects["inbox.unread.01.readLocally"]).to.equal(undefined);
		expect(harness.objects["inbox.unread.01"].native).to.include({ locallyRead: false });
		expect(harness.objects["inbox.read.01"]).to.equal(undefined);
		expect(harness.values.get("inbox.unread.count")).to.equal(1);
		expect(harness.values.get("inbox.read.count")).to.equal(0);
	});

	it("keeps a locally read message in read when WebUntis also marks it read", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const message = {
			id: 792,
			readInWebUntis: true,
			dateTime: "2026-10-19T10:00:00",
			sender: "Office",
			subject: "Already read",
			content: "WebUntis marks this as read",
			contentIsPreview: false,
			hasAttachments: false,
		};

		await harness.methods.writeUnreadMessages([message] as never[]);
		harness.values.set("inbox.read.01.readLocally", true);

		await harness.methods.onStateChange("inbox.read.01.markAsUnread", { val: true, ack: false } as ioBroker.State);

		expect(harness.objects["inbox.read.01"].type).to.equal("channel");
		expect(harness.objects["inbox.unread.01"]).to.equal(undefined);
		expect(harness.values.get("inbox.read.01.markAsUnread")).to.equal(false);
		expect(harness.values.get("inbox.read.count")).to.equal(1);
		expect(harness.values.get("inbox.unread.count")).to.equal(0);
	});

	it("numbers unread channels by ascending arrival date", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const makeMessage = (id: number, dateTime: string): WebUntisInboxMessage => ({
			id,
			readInWebUntis: false,
			dateTime,
			sender: "Teacher",
			subject: `Message ${id}`,
			content: "Content",
			contentIsPreview: false,
			hasAttachments: false,
		});

		await harness.methods.writeUnreadMessages([
			makeMessage(2, "2026-10-25T12:00:00"),
			makeMessage(1, "2026-10-24T12:00:00"),
		] as never[]);

		expect(harness.values.get("inbox.unread.01.id")).to.equal(1);
		expect(harness.values.get("inbox.unread.02.id")).to.equal(2);
	});

	it("numbers read channels by ascending arrival date", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], false, true);
		const makeMessage = (id: number, dateTime: string): WebUntisInboxMessage => ({
			id,
			readInWebUntis: true,
			dateTime,
			sender: "Teacher",
			subject: `Message ${id}`,
			content: "Content",
			contentIsPreview: false,
			hasAttachments: false,
		});

		await harness.methods.writeUnreadMessages([
			makeMessage(263117, "2026-10-25T12:00:00"),
			makeMessage(263116, "2026-10-24T12:00:00"),
		] as never[]);

		const readObjectName = (field: string): ioBroker.Translated => {
			const common = harness.objects[`inbox.read.01.${field}`].common as ioBroker.StateCommon;
			return common.name as ioBroker.Translated;
		};
		expect(readObjectName("content").de).to.equal("Inhalt");
		expect(readObjectName("contentIsPreview").de).to.equal("Inhalt ist eine Vorschau");
		expect(readObjectName("dateTime").de).to.equal("Datum und Uhrzeit");
		expect(readObjectName("hasAttachments").de).to.equal("Hat Anhänge");
		expect(readObjectName("id").de).to.equal("Mitteilungs-ID");
		expect(readObjectName("read").de).to.equal("Gelesen (lokal oder WebUntis)");
		expect(readObjectName("readInWebUntis").de).to.equal("In WebUntis gelesen");
		expect(readObjectName("sender").de).to.equal("Absender");
		expect(readObjectName("subject").de).to.equal("Fach");
		expect(harness.values.get("inbox.read.01.id")).to.equal(263116);
		expect(harness.values.get("inbox.read.01.dateTime")).to.equal("2026-10-24T12:00:00");
		expect((harness.objects["inbox.read.01.dateTime"].common as ioBroker.StateCommon).role).to.equal("date");
		expect(harness.values.get("inbox.read.02.id")).to.equal(263117);
		expect(harness.values.get("inbox.read.02.dateTime")).to.equal("2026-10-25T12:00:00");
	});

	it("creates timetable summary objects at the same IDs it writes", async () => {
		const harness = makeAdapterHarness(async () => []);
		const summary = {
			hasSchool: true,
			lessonDurationMinutes: 270,
			schoolStart: "08:00",
			schoolEnd: "12:30",
			subjects: "Mathematics",
			subjectCount: 1,
			firstSubject: "Mathematics",
			lastSubject: "Mathematics",
			hasChanges: false,
			changeCount: 0,
			cancellationCount: 0,
		} as never;

		await harness.methods.writeDaySummary("students.student_10759.timetable.today", summary, []);

		expect(harness.objects["students.student_10759.timetable.today.hasSchool"]).to.exist;
		expect(harness.objects["timetable.students.student_10759.timetable.today.hasSchool"]).to.equal(undefined);
		expect(harness.objects["students.student_10759.timetable.today.schoolStart"].common).to.include({
			type: "string",
			role: "time",
		});
		expect(harness.objects["students.student_10759.timetable.today.schoolEnd"].common).to.include({
			type: "string",
			role: "time",
		});
	});

	it("assigns date roles to timetable days and lessons", async () => {
		const harness = makeAdapterHarness(async () => []);
		const lesson = {
			date: "2026-10-26",
			startTime: "08:00",
			endTime: "08:45",
			subject: "Mathematics",
			subjectLong: "Mathematics",
			teacher: "Teacher",
			teacherLong: "Teacher",
			room: "101",
			roomLong: "101",
			class: "1A",
			classLong: "Class 1A",
			status: "Unterricht",
			changed: false,
			cancelled: false,
			lessonId: null,
			periodId: null,
			substitution: null,
			originalTeacher: null,
			originalTeacherLong: null,
			originalRoom: null,
			originalRoomLong: null,
		} as never;

		await harness.methods.writeTimetableDay("students.student_10759.timetable.tomorrow", [lesson], "2026-10-26");
		await harness.methods.writeTimetableDay("students.student_10759.timetable.week.monday", [lesson], "2026-10-26");

		expect(harness.values.get("students.student_10759.timetable.tomorrow.date")).to.equal(
			new Date(2026, 9, 26).getTime(),
		);
		expect(
			(harness.objects["students.student_10759.timetable.tomorrow.date"].common as ioBroker.StateCommon).role,
		).to.equal("date");
		expect(
			(harness.objects["students.student_10759.timetable.tomorrow.date"].common as ioBroker.StateCommon).unit,
		).to.equal(undefined);
		expect(harness.objects["students.student_10759.timetable.tomorrow.dateTimestamp"]).to.equal(undefined);
		expect(harness.values.get("students.student_10759.timetable.tomorrow.lessons.01.date")).to.equal(
			new Date(2026, 9, 26).getTime(),
		);
		expect(harness.objects["students.student_10759.timetable.tomorrow.lessons.01.dateTimestamp"]).to.equal(
			undefined,
		);
		expect(harness.objects["students.student_10759.timetable.tomorrow.lessons.01.date"].common).to.have.property(
			"role",
			"date",
		);
		expect(harness.objects["students.student_10759.timetable.week.monday.lessons.01.startTime"].common).to.include({
			type: "string",
			role: "time",
		});
		expect(harness.objects["students.student_10759.timetable.week.monday.lessons.01.endTime"].common).to.include({
			type: "string",
			role: "time",
		});
		expect(harness.values.get("students.student_10759.timetable.week.monday.date")).to.equal(
			new Date(2026, 9, 26).getTime(),
		);
		expect(harness.objects["students.student_10759.timetable.week.monday.date"].common).to.have.property(
			"role",
			"date",
		);
	});

	it("loads all timetable groups under each linked child channel", async () => {
		const children = [
			{ id: 41, name: "Kind A", timetable: { today: [], tomorrow: [], week: [] } },
			{ id: 42, name: "Kind B", timetable: { today: [], tomorrow: [], week: [] } },
		];
		const harness = makeAdapterHarness(async () => [], [], children);
		await harness.methods.updateTimetable();

		expect(harness.groupWrites.filter(write => write.root.startsWith("students."))).to.deep.equal(
			["kind_a", "kind_b"].flatMap(channelId =>
				["today", "tomorrow", "week"].map(group => ({
					group,
					root: `students.${channelId}.timetable`,
				})),
			),
		);
		expect((harness.objects["students.kind_a"].common as ioBroker.ChannelCommon).name).to.equal("Kind A");
		expect((harness.objects["students.kind_b"].common as ioBroker.ChannelCommon).name).to.equal("Kind B");
	});

	it("disambiguates linked students whose names normalize to the same channel ID", async () => {
		const children = [
			{ id: 41, name: "Émilie A", timetable: { today: [], tomorrow: [], week: [] } },
			{ id: 42, name: "Emilie-A", timetable: { today: [], tomorrow: [], week: [] } },
		];
		const harness = makeAdapterHarness(async () => [], [], children);
		await harness.methods.updateTimetable();

		expect(harness.objects["students.emilie_a_41"]).to.exist;
		expect(harness.objects["students.emilie_a_42"]).to.exist;
	});

	it("writes distinct exams on the same day and removes obsolete entries", async () => {
		const exams = [
			{
				...sampleExam(11, "08:00", "03.11.2026 08:00–10:00 Mathematics"),
				studentId: 42,
				studentName: "Kind Eins",
			},
			{ ...sampleExam(12, "11:00", "03.11.2026 11:00–10:00 Mathematics"), studentId: 41 },
		];
		const children = [
			{ id: 42, name: "Kind Eins", timetable: { today: [], tomorrow: [], week: [] } },
			{ id: 41, name: "Student 41", timetable: { today: [], tomorrow: [], week: [] } },
		];
		const harness = makeAdapterHarness(async () => exams, [1, 3], children, false, false, [], [], "kind_eins");
		await harness.methods.updateTimetable();

		expect(harness.values.get("students.kind_eins.exams.count")).to.equal(1);
		expect((harness.objects["students.kind_eins.exams.count"].common as ioBroker.StateCommon).name).to.include({
			de: "Anzahl bevorstehender Prüfungen",
		});
		expect((harness.objects["students.kind_eins.exams.upcoming"].common as ioBroker.StateCommon).name).to.include({
			de: "Bevorstehende Prüfungen",
		});
		expect(
			(harness.objects["students.kind_eins.exams.upcomingText"].common as ioBroker.StateCommon).name,
		).to.include({ de: "Text zu bevorstehenden Prüfungen" });
		expect(JSON.parse(String(harness.values.get("students.kind_eins.exams.upcoming")))).to.deep.equal([exams[0]]);
		expect(harness.values.get("students.kind_eins.exams.entries.01.id")).to.equal(11);
		expect(harness.values.get("students.kind_eins.exams.entries.01.name")).to.equal("Written exam");
		expect(harness.values.get("students.kind_eins.exams.entries.01.date")).to.equal(
			new Date(2026, 10, 3).getTime(),
		);
		expect(harness.values.get("students.kind_eins.exams.entries.01.daysUntil")).to.equal(
			Math.floor(Date.UTC(2026, 10, 3) / 86_400_000) -
				Math.floor(
					Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()) / 86_400_000,
				),
		);
		expect(
			(harness.objects["students.kind_eins.exams.entries.01.daysUntil"].common as ioBroker.StateCommon).role,
		).to.equal("value.interval");
		expect(
			(harness.objects["students.kind_eins.exams.entries.01.daysUntil"].common as ioBroker.StateCommon).unit,
		).to.equal("d");
		expect(
			(harness.objects["students.kind_eins.exams.entries.01.daysUntil"].common as ioBroker.StateCommon).name,
		).to.include({ de: "Tage bis dahin" });
		expect(
			(harness.objects["students.kind_eins.exams.entries.01.daysUntil"].common as ioBroker.StateCommon).desc,
		).to.equal(undefined);
		expect(
			(harness.objects["students.kind_eins.exams.entries.01.date"].common as ioBroker.StateCommon).role,
		).to.equal("date");
		expect(
			(harness.objects["students.kind_eins.exams.entries.01.date"].common as ioBroker.StateCommon).unit,
		).to.equal(undefined);
		expect(harness.values.get("students.41.exams.entries.01.id")).to.equal(12);
		expect(harness.objects["students.kind_eins"].common).to.exist;
		expect(harness.values.has("exams.count")).to.equal(false);
		expect(harness.deleted).to.deep.equal(["students.kind_eins.exams.entries.03"]);
		expect(harness.values.get("info.connection")).to.equal(true);
	});

	it("detects and publishes the account type from WebUntis", async () => {
		const harness = makeAdapterHarness(async () => []);
		await harness.methods.updateTimetable();

		expect(harness.values.get("info.accountType")).to.equal("Student");
		expect(harness.objects.students.type).to.equal("channel");
	});

	it("publishes timetables for non-student account types without deleting them", async () => {
		const harness = makeAdapterHarness(async () => []);
		const lesson = { id: "lesson-1" } as never;
		Object.assign(harness.adapter, {
			webUntis: {
				loadTimetable: async () => ({
					today: [lesson],
					tomorrow: [],
					week: [lesson],
					holidays: {} as never,
					personType: 2,
				}),
				loadUnreadMessages: async () => [],
				loadUpcomingExams: async () => [],
			},
		});
		await harness.methods.updateTimetable();

		expect(harness.values.get("info.accountType")).to.equal("Other");
		expect(harness.groupWrites).to.deep.equal(
			["today", "tomorrow", "week"].map(group => ({ group, root: "timetable" })),
		);
		expect(harness.deleted).not.to.include("timetable");
		expect(harness.values.get("info.connection")).to.equal(true);
	});

	it("removes stale named and numeric student channels", async () => {
		const children = [{ id: 42, name: "Current student", timetable: { today: [], tomorrow: [], week: [] } }];
		const harness = makeAdapterHarness(async () => [], [], children);
		harness.objects["students.old_name"] = {
			type: "channel",
			common: { name: "Old student" },
			native: { studentId: 41 },
		};
		harness.objects["students.43"] = {
			type: "channel",
			common: { name: "Removed student" },
			native: { studentId: 43 },
		};
		await harness.methods.updateTimetable();

		expect(harness.deleted).to.include("students.old_name");
		expect(harness.deleted).to.include("students.43");
		expect(harness.objects["students.kind_a"]).not.to.exist;
	});

	it("clears a student's values and entries after a successful empty result", async () => {
		const children = [{ id: 42, name: "Student 42", timetable: { today: [], tomorrow: [], week: [] } }];
		const harness = makeAdapterHarness(async () => [], [1, 2], children);
		await harness.methods.updateTimetable();

		expect(harness.values.get("students.42.exams.count")).to.equal(0);
		expect(harness.values.get("students.42.exams.upcoming")).to.equal("[]");
		expect(harness.values.get("students.42.exams.upcomingText")).to.equal("");
		expect(harness.deleted).to.deep.equal(["students.42.exams.entries.01", "students.42.exams.entries.02"]);
	});

	it("preserves existing exam values on optional load failure while timetable succeeds", async () => {
		const children = [{ id: 42, name: "Student 42", timetable: { today: [], tomorrow: [], week: [] } }];
		const harness = makeAdapterHarness(
			async () => {
				throw new WebUntisError("API_REQUEST", "exam permission denied");
			},
			[1],
			children,
		);
		await harness.methods.updateTimetable();

		expect(harness.values.get("students.42.exams.count")).to.equal(8);
		expect(harness.values.get("students.42.exams.upcoming")).to.equal('[{"id":88}]');
		expect(harness.values.get("students.42.exams.upcomingText")).to.equal("previous exams");
		expect(harness.deleted).to.deep.equal([]);
		expect(harness.values.get("info.connection")).to.equal(true);
		expect(harness.warnings).to.have.length(1);
	});

	it("retries transient exams failures before publishing a warning", async () => {
		let attempts = 0;
		const harness = makeAdapterHarness(async () => {
			attempts++;
			if (attempts === 1) {
				throw new WebUntisError("SERVER_UNREACHABLE", "temporary network failure");
			}
			return [{ ...sampleExam(21, "08:00", "Recovered exam"), studentId: 42 }];
		});

		await harness.methods.updateTimetable();

		expect(attempts).to.equal(2);
		expect(harness.values.get("students.42.exams.entries.01.id")).to.equal(21);
		expect(harness.warnings.some(message => message.includes("upcoming exams refresh failed"))).to.equal(false);
	});

	it("updates fields for the same exam ID on later cycles", async () => {
		let loaded = [
			{ ...sampleExam(11, "08:00", "First text"), studentId: 42 },
			{ ...sampleExam(12, "11:00", "Second text"), studentId: 42 },
		];
		const harness = makeAdapterHarness(async () => loaded, [1, 2]);
		await harness.methods.updateTimetable();
		loaded = [{ ...sampleExam(12, "09:00", "Updated text"), studentId: 42 }];
		await harness.methods.updateTimetable();

		expect(harness.values.get("students.42.exams.entries.01.id")).to.equal(12);
		expect(harness.values.get("students.42.exams.entries.01.startTime")).to.equal("09:00");
		expect(harness.values.get("students.42.exams.entries.01.endTime")).to.equal("10:00");
		expect(harness.objects["students.42.exams.entries.01.startTime"].common).to.include({
			type: "string",
			role: "time",
		});
		expect(harness.objects["students.42.exams.entries.01.endTime"].common).to.include({
			type: "string",
			role: "time",
		});
		expect(harness.values.get("students.42.exams.entries.01.displayText")).to.equal("Updated text");
		expect(harness.deleted).to.deep.equal(["students.42.exams.entries.02"]);
	});

	it("does not remove stale entries if unload begins during cleanup", async () => {
		const exams = [{ ...sampleExam(11, "08:00", "Updated exam"), studentId: 42 }];
		const harness = makeAdapterHarness(async () => exams, [3]);
		const adapterOverrides = harness.adapter as unknown as Record<string, unknown>;
		adapterOverrides.getObjectListAsync = async () => {
			adapterOverrides.unloaded = true;
			return { rows: [{ id: "webuntis2.0.students.student_42.exams.entries.03.subject" }] };
		};
		await harness.methods.updateTimetable();

		expect(harness.deleted).to.deep.equal([]);
	});
});

describe("holiday summary adapter states", () => {
	it("stores holiday dates without redundant timestamp states", async () => {
		const harness = makeAdapterHarness(async () => [], [], [], true);
		const summary = {
			current: { active: false, name: "", longName: "", startDate: "", endDate: "" },
			next: {
				name: "Winter break",
				longName: "Winter break",
				startDate: "2026-12-16",
				endDate: "2026-12-23",
				daysUntil: 52,
			},
		} as never;

		await harness.methods.writeHolidaySummary(summary);

		expect(harness.values.get("holidays.next.startDate")).to.equal(new Date(2026, 11, 16).getTime());
		expect(harness.values.get("holidays.next.endDate")).to.equal(new Date(2026, 11, 23).getTime());
		expect((harness.objects["holidays.next.startDate"].common as ioBroker.StateCommon).role).to.equal("date");
		expect((harness.objects["holidays.next.endDate"].common as ioBroker.StateCommon).role).to.equal("date");
		expect((harness.objects["holidays.current.startDate"].common as ioBroker.StateCommon).role).to.equal("date");
		expect((harness.objects["holidays.next.startDate"].common as ioBroker.StateCommon).type).to.equal("number");
		expect((harness.objects["holidays.next.startDate"].common as ioBroker.StateCommon).unit).to.equal(undefined);
		for (const id of [
			"holidays.current.startDateTimestamp",
			"holidays.current.endDateTimestamp",
			"holidays.next.startDateTimestamp",
			"holidays.next.endDateTimestamp",
		]) {
			expect(harness.objects[id]).to.equal(undefined);
		}
	});

	it("deletes previously created redundant timestamp states", async () => {
		const harness = makeAdapterHarness(
			async () => [],
			[],
			[],
			false,
			false,
			[],
			[
				"holidays.current.startDateTimestamp",
				"holidays.current.endDateTimestamp",
				"holidays.next.startDateTimestamp",
				"holidays.next.endDateTimestamp",
				"students.student_10759.timetable.tomorrow.dateTimestamp",
				"students.student_10759.timetable.tomorrow.lessons.01.dateTimestamp",
			],
		);
		await harness.methods.cleanupObsoleteStructure();

		expect(harness.deleted).to.include.members([
			"holidays.current.startDateTimestamp",
			"holidays.current.endDateTimestamp",
			"holidays.next.startDateTimestamp",
			"holidays.next.endDateTimestamp",
			"students.student_10759.timetable.tomorrow.dateTimestamp",
			"students.student_10759.timetable.tomorrow.lessons.01.dateTimestamp",
		]);
	});
});

describe("WebUntis school discovery", () => {
	it("maps a valid school search response", async () => {
		const result = await searchSchools("  München Schule ", async (url, init) => {
			expect(url).to.equal("https://mobile.webuntis.com/ms/schoolquery2");
			expect(init?.method).to.equal("POST");
			expect(String(init?.body)).to.contain('"search":"München Schule"');
			return response({
				result: {
					size: 1,
					schools: [
						{
							displayName: "Schule München",
							address: "München, DE",
							loginName: "schule münchen",
							schoolId: 7,
							server: "example",
							serverUrl: "https://example.webuntis.com",
							mobileServiceUrl: null,
						},
					],
				},
			});
		});
		expect(result).to.have.length(1);
		expect(result[0]).to.deep.include({
			displayName: "Schule München",
			schoolId: 7,
			serverUrl: "https://example.webuntis.com",
		});
	});

	it("sends the supported schoolid and ranks city and partial-name matches", async () => {
		let request: Record<string, unknown> | undefined;
		await searchSchools("Berlin Goethe", async (_url, init) => {
			request = JSON.parse(String(init?.body));
			return response({ result: { size: 0, schools: [] } });
		});
		expect(request).to.deep.include({ method: "searchSchool" });
		expect(request?.params).to.deep.equal([{ schoolid: 0, search: "Berlin Goethe" }]);
		expect(
			rankSchoolResults(
				[
					{
						displayName: "Andere Schule",
						address: "Berlin",
						loginName: "andere",
						schoolId: 2,
						server: "andere.webuntis.com",
						serverUrl: "https://andere.webuntis.com",
						mobileServiceUrl: null,
					},
					{
						displayName: "Goethe-Gymnasium",
						address: "Berlin",
						loginName: "goethe",
						schoolId: 1,
						server: "goethe.webuntis.com",
						serverUrl: "https://goethe.webuntis.com",
						mobileServiceUrl: null,
					},
				],
				"Goethe Berlin",
			)[0].displayName,
		).to.equal("Goethe-Gymnasium");
	});

	it("maps a selected result to all native school fields", () => {
		expect(
			schoolResultToConfig({
				displayName: "Goethe-Gymnasium",
				address: "Berlin",
				loginName: "goethe",
				schoolId: 1,
				server: "goethe.webuntis.com",
				serverUrl: "https://goethe.webuntis.com/WebUntis/?school=goethe",
				mobileServiceUrl: null,
			}),
		).to.deep.equal({
			server: "https://goethe.webuntis.com/WebUntis/?school=goethe",
			schoolName: "goethe",
			schoolDisplayName: "Goethe-Gymnasium",
			schoolAddress: "Berlin",
			schoolId: 1,
		});
	});

	it("round-trips a school selection safely through the JSON Config string value", () => {
		const school = {
			displayName: "Schule München",
			address: "München, DE",
			loginName: "schule münchen",
			schoolId: 7,
			server: "example.webuntis.com",
			serverUrl: "https://example.webuntis.com",
			mobileServiceUrl: null,
		};
		const encoded = encodeSchoolSelection(school);

		expect(encoded).not.to.include('"');
		expect(decodeSchoolSelection(encoded)).to.deep.equal(school);
		expect(decodeSchoolSelection("not-a-valid-selection")).to.equal(undefined);
		expect(decodeSchoolSelection(7)).to.equal(undefined);
	});

	it("replaces school A with school B without losing credentials", () => {
		const schoolA = {
			displayName: "Schule A",
			address: "Berlin",
			loginName: "schule-a",
			schoolId: 1,
			server: "a.webuntis.com",
			serverUrl: "https://a.webuntis.com",
			mobileServiceUrl: null,
		};
		const schoolB = { ...schoolA, displayName: "Schule B", loginName: "schule-b", schoolId: 2 };
		const native = { username: "alice", password: "secret", ...schoolResultToConfig(schoolA) };
		const merged = mergeSchoolSelection(native, schoolB);
		expect(merged).to.include({
			username: "alice",
			password: "secret",
			schoolName: "schule-b",
			schoolDisplayName: "Schule B",
			schoolId: 2,
		});
		expect(native.schoolName).to.equal("schule-a");
	});

	it("does not request an empty or too short search", async () => {
		let called = false;
		const fetchMock = async (): Promise<Response> => {
			called = true;
			return response({});
		};
		expect(await searchSchools(" ", fetchMock)).to.deep.equal([]);
		expect(await searchSchools("a", fetchMock)).to.deep.equal([]);
		expect(called).to.equal(false);
	});

	it("supports multiple results and special characters", async () => {
		const result = await searchSchools("äöü & Schule", async () =>
			response({
				result: {
					size: 2,
					schools: [
						{
							displayName: "Ä Schule",
							address: "Köln",
							loginName: "a",
							schoolId: 1,
							server: "one",
							serverUrl: "https://one.webuntis.com",
							mobileServiceUrl: null,
						},
						{
							displayName: "Ö Schule",
							address: "Köln",
							loginName: "b",
							schoolId: 2,
							server: "two",
							serverUrl: "https://two.webuntis.com",
							mobileServiceUrl: null,
						},
					],
				},
			}),
		);
		expect(result).to.have.length(2);
	});

	it("returns no results for a valid empty result set", async () => {
		expect(
			await searchSchools("unbekannt", async () => response({ result: { size: 0, schools: [] } })),
		).to.deep.equal([]);
	});

	it("handles the too-many-results response", async () => {
		expect(
			await searchSchools("Berlin", async () =>
				response({ error: { code: -6003, message: "too many results" } }),
			),
		).to.deep.equal([]);
	});

	it("rejects invalid responses and HTTP failures", async () => {
		try {
			await searchSchools("Schule", async () => response({ result: { size: 1, schools: [{}] } }));
			expect.fail("expected invalid response");
		} catch (error) {
			expect(error).to.be.instanceOf(WebUntisError);
			expect((error as WebUntisError).code).to.equal("INVALID_RESPONSE");
		}
		try {
			await searchSchools("Schule", async () => response({}, 503));
			expect.fail("expected HTTP failure");
		} catch (error) {
			expect((error as WebUntisError).code).to.equal("SERVER_UNREACHABLE");
		}
	});
});

describe("WebUntis username/password authentication", () => {
	const config = { server: "https://example.webuntis.com", schoolName: "my school" };

	it("accepts a successful login without logging credentials", async () => {
		let requestBody = "";
		let requestUrl = "";
		await new WebUntisClient(
			{ ...config, server: "https://example.webuntis.com/WebUntis/?school=other" },
			async (url, init) => {
				requestUrl = String(url);
				requestBody = String(init?.body);
				return response({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } });
			},
		).authenticate("alice", "secret");
		expect(requestUrl).to.equal("https://example.webuntis.com/WebUntis/jsonrpc.do?school=my%20school");
		expect(requestBody).to.contain('"user":"alice"');
	});

	it("classifies invalid credentials", async () => {
		try {
			await new WebUntisClient(config, async () => response({ error: { code: -8504 } })).authenticate(
				"alice",
				"wrong",
			);
			expect.fail("expected authentication failure");
		} catch (error) {
			expect((error as WebUntisError).code).to.equal("INVALID_CREDENTIALS");
			expect((error as Error).message).not.to.contain("wrong");
		}
	});

	it("forwards the login session cookie to timetable requests", async () => {
		let call = 0;
		let timetableHeaders: unknown;
		const client = new WebUntisClient(config, async (_url, init) => {
			call++;
			if (call === 1) {
				return new Response(
					JSON.stringify({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } }),
					{
						status: 200,
						headers: { "content-type": "application/json", "set-cookie": "JSESSIONID=session" },
					},
				);
			}
			timetableHeaders = init?.headers;
			return response({ result: [] });
		});
		const session = await client.authenticate("alice", "secret");
		await client.getTimetable(session, {
			startDate: 20260907,
			endDate: 20260911,
			element: { id: 1, type: 5 },
			onlyBaseTimetable: false,
			showBooking: true,
			showInfo: true,
			showSubstText: true,
			showLsText: true,
			showLsNumber: true,
			showStudentgroup: true,
		});
		expect((timetableHeaders as Record<string, string>).cookie).to.equal("JSESSIONID=session");
	});

	it("merges and updates cookies received from timetable responses", async () => {
		let call = 0;
		const followUpHeaders: unknown[] = [];
		const client = new WebUntisClient(config, async (_url, init) => {
			call++;
			if (call === 1) {
				const headers = new Headers({ "content-type": "application/json" });
				headers.append("set-cookie", "JSESSIONID=session; Path=/");
				headers.append("set-cookie", "ROUTE=one; Path=/");
				return new Response(
					JSON.stringify({ result: { sessionId: "session", personType: 5, personId: 1, klasseId: 2 } }),
					{ status: 200, headers },
				);
			}
			followUpHeaders.push(init?.headers);
			if (call === 2) {
				const headers = new Headers({ "content-type": "application/json" });
				headers.append("set-cookie", "JSESSIONID=next; Path=/");
				return new Response(JSON.stringify({ result: [] }), { status: 200, headers });
			}
			return response({ result: [] });
		});
		const session = await client.authenticate("alice", "secret");
		const query = {
			startDate: 20260907,
			endDate: 20260911,
			element: { id: 1, type: 5 },
			onlyBaseTimetable: false,
			showBooking: true,
			showInfo: true,
			showSubstText: true,
			showLsText: true,
			showLsNumber: true,
			showStudentgroup: true,
		};
		await client.getTimetable(session, query);
		await client.getTimetable(session, query);
		expect((followUpHeaders[0] as Record<string, string>).cookie).to.equal("JSESSIONID=session; ROUTE=one");
		expect((followUpHeaders[1] as Record<string, string>).cookie).to.equal("JSESSIONID=next; ROUTE=one");
	});

	it("classifies a redirected person request as an expired session", async () => {
		const client = new WebUntisClient(config, async url => {
			expect(String(url)).to.contain("/api/daytimetable/config");
			return response({ loginError: true, state: "LOGIN" });
		});
		try {
			await client.getClassId({ sessionId: "session", personType: 12, personId: 4700, klasseId: 0 });
			expect.fail("expected expired session");
		} catch (error) {
			expect((error as WebUntisError).code).to.equal("SESSION_EXPIRED");
		}
	});

	it("removes stale lesson numbers and IDs when an updated lesson no longer has them", async () => {
		const existing = new Set([
			"timetable.today.lessons.01.lessonNumber",
			"timetable.today.lessons.01.lessonId",
			"timetable.today.lessons.01.periodId",
		]);
		const deleted: string[] = [];
		await removeStaleLessonStates(
			"timetable.today.lessons.01",
			{ subject: { value: "Mathematics" } },
			async id => (existing.has(id) ? {} : null),
			async id => {
				deleted.push(id);
			},
		);
		expect(deleted).to.have.members([
			"timetable.today.lessons.01.lessonNumber",
			"timetable.today.lessons.01.lessonId",
			"timetable.today.lessons.01.periodId",
		]);
	});

	it("uses the local calendar date for public timetables", async () => {
		const previousTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			let requestUrl = "";
			const client = new WebUntisClient(config, async url => {
				requestUrl = String(url);
				return response({ data: { result: { data: { elementPeriods: { 1: [] } } } } });
			});
			await client.getPublicTimetable(
				{ sessionId: "session", personType: 5, personId: 1, klasseId: 2 },
				new Date(2026, 8, 10, 0, 30),
			);
			expect(new URL(requestUrl).searchParams.get("date")).to.equal("2026-09-10");
		} finally {
			if (previousTimezone === undefined) {
				delete process.env.TZ;
			} else {
				process.env.TZ = previousTimezone;
			}
		}
	});

	it("classifies timeouts", async () => {
		try {
			await new WebUntisClient(
				config,
				async (_url, init) =>
					await new Promise<Response>((_resolve, reject) =>
						init?.signal?.addEventListener("abort", () =>
							reject(new DOMException("Aborted", "AbortError")),
						),
					),
				20,
			).authenticate("alice", "secret");
			expect.fail("expected timeout");
		} catch (error) {
			expect((error as WebUntisError).code).to.equal("TIMEOUT");
		}
	});

	it("classifies TimeoutError as a timeout", async () => {
		try {
			await new WebUntisClient(config, async () => {
				throw new DOMException("Timed out", "TimeoutError");
			}).authenticate("alice", "secret");
			expect.fail("expected timeout");
		} catch (error) {
			expect((error as WebUntisError).code).to.equal("TIMEOUT");
		}
	});
});

describe("homework and absence adapter states", () => {
	function setup(): {
		harness: ReturnType<typeof makeAdapterHarness>;
		adapter: {
			knownStudentIdentities?: WebUntisStudentIdentity[];
			updateHomeworkAndAbsences(): Promise<void>;
			webUntis: {
				loadHomework: (...args: unknown[]) => Promise<WebUntisHomework[]>;
				loadAbsences: (...args: unknown[]) => Promise<WebUntisAbsenceResponse>;
			};
		};
	} {
		const harness = makeAdapterHarness(async () => [], [], []);
		const adapter = harness.adapter as {
			knownStudentIdentities?: WebUntisStudentIdentity[];
			updateHomeworkAndAbsences(): Promise<void>;
			webUntis: {
				loadHomework: (...args: unknown[]) => Promise<WebUntisHomework[]>;
				loadAbsences: (...args: unknown[]) => Promise<WebUntisAbsenceResponse>;
			};
		};
		adapter.knownStudentIdentities = [
			{ id: 42, name: "Kid A" },
			{ id: 43, name: "Kid B" },
		];
		return { harness, adapter };
	}

	it("assigns homework without a student ID when there is exactly one known student", async () => {
		const { harness, adapter } = setup();
		adapter.knownStudentIdentities = [{ id: 42, name: "Kid A" }];
		adapter.webUntis.loadHomework = async () => [{ id: 102, text: "Single student homework", status: false }];
		adapter.webUntis.loadAbsences = async () => ({
			absences: [],
			absenceReasons: [],
			excuseStatuses: [],
			showAbsenceReasonChange: false,
			showCreateAbsence: false,
		});

		await adapter.updateHomeworkAndAbsences();

		expect(harness.values.get("students.kid_a.homework.count")).to.equal(1);
		expect(harness.values.get("students.kid_a.homework.01.id")).to.equal("102");
		expect(harness.values.get("homework.unassigned.count")).to.equal(0);
	});

	it("keeps homework without a student ID unassigned when multiple students are known", async () => {
		const { harness, adapter } = setup();
		adapter.webUntis.loadHomework = async () => [{ id: 103, text: "Ambiguous homework", status: false }];
		adapter.webUntis.loadAbsences = async () => ({
			absences: [],
			absenceReasons: [],
			excuseStatuses: [],
			showAbsenceReasonChange: false,
			showCreateAbsence: false,
		});

		await adapter.updateHomeworkAndAbsences();

		expect(harness.values.get("students.kid_a.homework.count")).to.equal(0);
		expect(harness.values.get("students.kid_b.homework.count")).to.equal(0);
		expect(harness.values.get("homework.unassigned.count")).to.equal(1);
		expect(harness.values.get("homework.unassigned.01.id")).to.equal("103");
	});

	it("keeps homework and absences separate for each student and preserves unknown statuses", async () => {
		const { harness, adapter } = setup();
		adapter.webUntis.loadHomework = async () => [
			{
				id: 100,
				lessonId: 200,
				dueDate: "2026-10-04",
				text: "Finish the exercise",
				status: false,
				studentId: 42,
				attachments: [],
			},
			{
				id: 101,
				dueDate: "2026-10-05",
				text: "Shared account item",
				status: "unknown",
			},
		];
		adapter.webUntis.loadAbsences = async (_config, studentId) =>
			studentId === 42
				? {
						absences: [
							{
								id: 1,
								studentId: 42,
								startDate: "2026-10-01",
								endDate: "2026-10-02",
								startTime: 800,
								endTime: 900,
								reason: "Illness",
								excuseStatus: "unknown",
								createDate: 1790870400000,
								reasonId: 9,
								interruptions: [{ start: 800, end: 900 }],
								canEdit: true,
							},
						],
						absenceReasons: [{ id: 9, name: "Illness" }],
						excuseStatuses: [{ id: 1, name: "Pending" }],
						showAbsenceReasonChange: true,
						showCreateAbsence: false,
					}
				: {
						absences: [
							{
								id: 2,
								studentId: 43,
								startDate: "2026-10-03",
								endDate: "2026-10-03",
								isExcused: true,
								excuseStatus: "excused",
								excuseText: "Received",
								excuseDate: "2026-10-04",
								excuseId: 14,
								excuseUserId: 3,
								excuseUsername: "office",
							},
						],
						absenceReasons: [],
						excuseStatuses: [],
						showAbsenceReasonChange: false,
						showCreateAbsence: true,
					};

		await adapter.updateHomeworkAndAbsences();

		expect(harness.values.get("students.kid_a.homework.count")).to.equal(1);
		expect(harness.values.get("students.kid_a.homework.openCount")).to.equal(1);
		expect(harness.values.get("students.kid_a.homework.01.text")).to.equal("Finish the exercise");
		expect(harness.values.get("students.kid_b.homework.count")).to.equal(0);
		expect(harness.values.get("homework.unassigned.01.id")).to.equal("101");
		expect(harness.values.get("students.kid_a.absences.01.isExcused")).to.equal(null);
		expect(harness.values.get("students.kid_a.absences.01.excuseStatusKnown")).to.equal(false);
		expect(harness.values.get("students.kid_b.absences.01.excuseStatus")).to.equal("excused");
		expect(harness.values.get("students.kid_b.absences.01.excuseText")).to.equal("Received");
		expect(JSON.parse(harness.values.get("students.kid_a.absences.json") as string)).to.deep.equal([
			{
				startDate: "2026-10-01",
				endDate: "2026-10-02",
				startTime: "800",
				endTime: "900",
				reason: "Illness",
				excuseStatus: "unknown",
				excuseStatusKnown: false,
				excuseText: "",
				isExcused: null,
			},
		]);
		expect(Object.keys(JSON.parse(harness.values.get("students.kid_a.absences.json") as string)[0])).to.have.length(
			9,
		);
	});

	it("preserves normalized absence data on failed refreshes and clears it after a successful empty response", async () => {
		const { harness, adapter } = setup();
		harness.values.set("students.kid_a.absences.json", '[{"reason":"previous reason"}]');
		harness.values.set("students.kid_a.absences.01.reason", "previous reason");
		adapter.webUntis.loadHomework = async () => [];
		adapter.webUntis.loadAbsences = async (_config, studentId) => {
			if (studentId === 42) {
				throw new Error("Invalid WebUntis absence entry");
			}
			return {
				absences: [],
				absenceReasons: [],
				excuseStatuses: [],
				showAbsenceReasonChange: false,
				showCreateAbsence: false,
			};
		};

		await adapter.updateHomeworkAndAbsences();

		expect(harness.values.get("students.kid_a.absences.json")).to.equal('[{"reason":"previous reason"}]');
		expect(harness.values.get("students.kid_a.absences.01.reason")).to.equal("previous reason");
		expect(harness.values.get("students.kid_b.absences.json")).to.equal("[]");
	});

	it("retries transient absence failures and updates data after recovery", async () => {
		const { harness, adapter } = setup();
		adapter.knownStudentIdentities = [{ id: 42, name: "Kid A" }];
		let attempts = 0;
		adapter.webUntis.loadAbsences = async () => {
			attempts++;
			if (attempts === 1) {
				throw new WebUntisError("SERVER_UNREACHABLE", "temporary network failure");
			}
			return {
				absences: [
					{
						id: 7,
						studentId: 42,
						startDate: "2026-10-01",
						endDate: "2026-10-01",
						reason: "Recovered absence",
						excuseStatus: "unknown",
					},
				],
				absenceReasons: [],
				excuseStatuses: [],
				showAbsenceReasonChange: false,
				showCreateAbsence: false,
			};
		};

		await adapter.updateHomeworkAndAbsences();

		expect(attempts).to.equal(2);
		expect(harness.values.get("students.kid_a.absences.01.reason")).to.equal("Recovered absence");
		expect(harness.warnings).to.be.empty;
	});

	it("warns once and preserves prior absence data after transient retries are exhausted", async () => {
		const { harness, adapter } = setup();
		adapter.knownStudentIdentities = [{ id: 42, name: "Kid A" }];
		harness.values.set("students.kid_a.absences.json", '[{"reason":"previous reason"}]');
		harness.values.set("students.kid_a.absences.01.reason", "previous reason");
		let attempts = 0;
		adapter.webUntis.loadAbsences = async () => {
			attempts++;
			throw new WebUntisError("TIMEOUT", "temporary timeout");
		};

		await adapter.updateHomeworkAndAbsences();

		expect(attempts).to.equal(3);
		expect(harness.values.get("students.kid_a.absences.json")).to.equal('[{"reason":"previous reason"}]');
		expect(harness.values.get("students.kid_a.absences.01.reason")).to.equal("previous reason");
		expect(harness.warnings).to.deep.equal(["WebUntis absences refresh failed: TIMEOUT; previous data was kept"]);
	});

	it("preserves prior data on failed requests and removes stale records after successful empty responses", async () => {
		const { harness, adapter } = setup();
		harness.values.set("students.kid_a.homework.count", 1);
		harness.values.set("students.kid_a.homework.01.text", "previous");
		harness.objects["students.kid_a.homework.02"] = { type: "channel", common: { name: "Homework" }, native: {} };
		harness.objects["students.kid_a.absences.02"] = { type: "channel", common: { name: "Absence" }, native: {} };
		harness.values.set("students.kid_b.absences.json", '[{"reason":"previous reason"}]');
		harness.values.set("students.kid_b.absences.01.reason", "previous reason");
		harness.objects["students.kid_b.absences.02"] = { type: "channel", common: { name: "Absence" }, native: {} };
		adapter.webUntis.loadHomework = async () => {
			throw new Error("request failed");
		};
		adapter.webUntis.loadAbsences = async (_config, studentId) =>
			studentId === 42
				? {
						absences: [],
						absenceReasons: [],
						excuseStatuses: [],
						showAbsenceReasonChange: false,
						showCreateAbsence: false,
					}
				: Promise.reject(new Error("permission denied"));

		await adapter.updateHomeworkAndAbsences();

		expect(harness.values.get("students.kid_a.homework.count")).to.equal(1);
		expect(harness.values.get("students.kid_a.homework.01.text")).to.equal("previous");
		expect(harness.objects["students.kid_a.absences"].type).to.equal("channel");
		expect(harness.deleted).to.include("students.kid_a.absences.02");
		expect(harness.objects["students.kid_b.absences"].type).to.equal("channel");
		expect(harness.values.get("students.kid_b.absences.json")).to.equal('[{"reason":"previous reason"}]');
		expect(harness.values.get("students.kid_b.absences.01.reason")).to.equal("previous reason");
		expect(harness.deleted).not.to.include("students.kid_b.absences.02");
	});
});

describe("WebUntis connection configuration", () => {
	const service = new WebUntisService();
	const base = {
		server: "https://example.webuntis.com",
		schoolName: "my school",
		schoolDisplayName: "My School",
		schoolAddress: "Example",
		schoolId: 1,
		username: "alice",
		password: "secret",
	};

	it("validates school selection before login", async () => {
		expect(await service.testConnection({ ...base, schoolId: null })).to.deep.equal({
			ok: false,
			code: "SCHOOL_NOT_SELECTED",
		});
	});

	it("validates username and password before login", async () => {
		expect(await service.testConnection({ ...base, username: " " })).to.deep.equal({
			ok: false,
			code: "USERNAME_REQUIRED",
		});
		expect(await service.testConnection({ ...base, password: "" })).to.deep.equal({
			ok: false,
			code: "PASSWORD_REQUIRED",
		});
	});

	it("aborts an in-flight connection test when the session is cleared", async () => {
		let requestSignal: AbortSignal | undefined;
		let markRequestStarted: () => void = () => undefined;
		const requestStarted = new Promise<void>(resolve => {
			markRequestStarted = resolve;
		});
		const cancellableService = new WebUntisService(undefined, undefined, undefined, async (_input, init) => {
			requestSignal = init?.signal ?? undefined;
			markRequestStarted();
			return new Promise((_resolve, reject) => {
				requestSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
					once: true,
				});
			});
		});

		const pending = cancellableService.testConnection(base);
		await requestStarted;
		cancellableService.clearSession();

		expect(requestSignal?.aborted).to.equal(true);
		expect((await pending).ok).to.equal(false);
	});
});

describe("Admin System Health", () => {
	it("reports only a sustained real login rejection and clears it after authentication", async () => {
		const harness = makeAdapterHarness(async () => []);
		let observation:
			| {
					code: "INVALID_CREDENTIALS" | "USER_BLOCKED";
					firstRejectedAt: number;
					lastRejectedAt: number;
					consecutive: number;
			  }
			| undefined;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			getLastLoginRejection: () => observation,
		});
		const msg = {
			command: "getHealth",
			from: "system.adapter.admin.0",
			callback: { id: 1, ack: false, time: Date.now(), message: {} },
			message: {},
		} as ioBroker.Message;
		await harness.methods.onMessage(msg);
		expect(harness.messageReplies.at(-1)?.payload).to.deep.equal([]);
		observation = { code: "INVALID_CREDENTIALS", firstRejectedAt: 0, lastRejectedAt: 0, consecutive: 1 };
		await harness.methods.onMessage(msg);
		expect(harness.messageReplies.at(-1)?.payload).to.deep.equal([]);
		observation = { ...observation, lastRejectedAt: 59_999, consecutive: 2 };
		await harness.methods.onMessage(msg);
		expect(harness.messageReplies.at(-1)?.payload).to.deep.equal([]);
		observation = { ...observation, lastRejectedAt: 60_000 };
		await harness.methods.onMessage(msg);
		const result = harness.messageReplies.at(-1)?.payload as Array<Record<string, unknown>>;
		expect(result).to.have.lengthOf(1);
		expect(result[0]).to.include({ check: "loginRejected", severity: "error", lens: "running" });
		expect(JSON.stringify(result)).not.to.include("INVALID_CREDENTIALS");
		observation = undefined;
		await harness.methods.onMessage(msg);
		expect(harness.messageReplies.at(-1)?.payload).to.deep.equal([]);
	});
});

describe("central credential adapter integration", () => {
	const credentialId = "system.credentials.webuntis2_0";
	const school = {
		displayName: "Example school",
		address: "Example city",
		loginName: "Example",
		schoolId: 42,
		server: "example.webuntis.com",
		serverUrl: "https://example.webuntis.com",
		mobileServiceUrl: null,
	};

	function addCredential(harness: AdapterHarness, form: "login" | "key" = "login"): void {
		harness.objects[credentialId] = {
			_id: credentialId,
			type: "config",
			common: { name: "WebUntis" },
			native: {
				type: "custom",
				form,
				version: 1,
				encryptedFields: ["password"],
				...(form === "login"
					? { login: "alice", password: "encrypted:central-secret" }
					: { key: "encrypted:key-secret" }),
			},
			acl: { object: 0x600, owner: "system.user.admin", ownerGroup: "system.group.administrator" },
		};
	}

	function setConfiguredCredential(harness: AdapterHarness): void {
		Object.assign((harness.adapter as { config: Record<string, unknown> }).config, {
			credentialId,
			schoolSelection: encodeSchoolSelection(school),
		});
	}

	function testConnectionMessage(
		message: Record<string, unknown> = {},
		from = "system.adapter.admin.0",
	): ioBroker.Message {
		return {
			_id: 7,
			command: "testConnection",
			from,
			callback: { id: 1, ack: false, time: Date.now(), message: {} },
			message: message as ioBroker.MessagePayload,
		};
	}

	function prepareStartupHarness(harness: AdapterHarness): {
		refreshedConfigs: Array<{ username: string; password: string }>;
		scheduled: string[];
	} {
		const refreshedConfigs: Array<{ username: string; password: string }> = [];
		const scheduled: string[] = [];
		Object.assign(harness.adapter, {
			ensureStudentsRoot: async () => undefined,
			ensureNewsOfDayRoot: async () => undefined,
			cleanupObsoleteStructure: async () => undefined,
			refreshAll: async () => {
				refreshedConfigs.push(await harness.methods.getConnectionConfig());
			},
			scheduleTimetableUpdate: () => scheduled.push("timetable"),
			scheduleCurrentNextUpdate: () => scheduled.push("currentNext"),
		});
		return { refreshedConfigs, scheduled };
	}

	async function retainInvalidCredentialWithoutWatcher(harness: AdapterHarness): Promise<void> {
		addCredential(harness);
		setConfiguredCredential(harness);
		Object.assign(harness.adapter, {
			subscribeForeignObjectsAsync: async () => {
				throw new Error("subscription failed");
			},
		});
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: false, code: "INVALID_CREDENTIALS" }),
		});

		await harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);
	}

	it("keeps school search available and logs startup initialization errors", async () => {
		const harness = makeAdapterHarness(async () => []);
		Object.assign(harness.adapter, {
			ensureTranslatedObject: async () => {
				throw new Error("object initialization failed");
			},
		});
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => [school],
		});

		await harness.methods.onReady();
		await harness.methods.onMessage({
			_id: 8,
			command: "searchSchools",
			from: "system.adapter.admin.0",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Example" },
		});

		expect(harness.errors).to.deep.equal(["Adapter startup failed: object initialization failed"]);
		expect(harness.infos).to.include("Adapter startup initialization started");
		expect(harness.infos).not.to.include("School search request received (callback: true)");
		expect(harness.infos).not.to.include("School search returned 1 results");
		expect(harness.debugs).to.include("School search request received (callback: true)");
		expect(harness.debugs).to.include("School search returned 1 results");
		expect(harness.messageReplies[0].payload).to.be.an("array").with.length(1);
	});

	it("logs forbidden optional homework and absence failures at debug and preserves existing data", async () => {
		const harness = makeAdapterHarness(async () => []);
		Object.assign(harness.adapter, { knownStudentIdentities: [{ id: 42, name: "Ada" }] });
		harness.values.set("students.ada.homework.count", 3);
		harness.values.set("students.ada.absences.json", '[{"reason":"kept"}]');
		harness.values.set("students.ada.absences.01.reason", "kept");
		let absenceAttempts = 0;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			loadHomework: async () => {
				throw new WebUntisError("FORBIDDEN", "forbidden");
			},
			loadAbsences: async () => {
				absenceAttempts++;
				throw new WebUntisError("FORBIDDEN", "forbidden");
			},
		});

		await harness.methods.updateHomeworkAndAbsences();

		expect(harness.warnings).to.be.empty;
		expect(harness.debugs).to.include("WebUntis homework refresh failed: FORBIDDEN; previous data was kept");
		expect(harness.debugs).to.include("WebUntis absences refresh failed: FORBIDDEN; previous data was kept");
		expect(harness.values.get("students.ada.homework.count")).to.equal(3);
		expect(harness.values.get("students.ada.absences.json")).to.equal('[{"reason":"kept"}]');
		expect(harness.values.get("students.ada.absences.01.reason")).to.equal("kept");
		expect(absenceAttempts).to.equal(1);
	});

	it("still warns for non-forbidden optional refresh failures", async () => {
		const harness = makeAdapterHarness(async () => []);
		Object.assign(harness.adapter, { knownStudentIdentities: [{ id: 42, name: "Ada" }] });
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			loadHomework: async () => {
				throw new WebUntisError("INVALID_RESPONSE", "invalid");
			},
		});

		await harness.methods.updateHomeworkAndAbsences();

		expect(harness.warnings).to.deep.equal([
			"WebUntis homework refresh failed: INVALID_RESPONSE; previous data was kept",
		]);
		expect(harness.debugs).to.be.empty;
	});

	it("authenticates, clears legacy fields, and continues startup initialization", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const startup = prepareStartupHarness(harness);
		let testedConfig: Record<string, unknown> | undefined;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				testedConfig = config;
				return { ok: true };
			},
		});

		await harness.methods.onReady();

		expect(testedConfig).to.include({ username: "alice", password: "central-secret" });
		expect(harness.configUpdates).to.deep.equal([{ username: "", password: "" }]);
		expect(startup.refreshedConfigs[0]).to.include({ username: "alice", password: "central-secret" });
		expect(startup.scheduled).to.deep.equal(["timetable", "currentNext"]);
	});

	it("schedules startup retries when central credentials are unavailable and no legacy values exist", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		Object.assign((harness.adapter as { config: Record<string, unknown> }).config, {
			username: "",
			password: "",
		});
		const startup = prepareStartupHarness(harness);
		Object.assign(harness.adapter, {
			getForeignObjectAsync: async () => {
				throw new Error("credential store unavailable");
			},
		});

		await harness.methods.onReady();

		expect(startup.refreshedConfigs).to.be.empty;
		expect(startup.scheduled).to.deep.equal(["timetable", "currentNext"]);
	});

	it("uses legacy credentials and completes startup when central authentication fails", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const startup = prepareStartupHarness(harness);
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: false, code: "INVALID_CREDENTIALS" }),
		});

		await harness.methods.onReady();

		expect(harness.configUpdates).to.be.empty;
		expect(startup.refreshedConfigs[0]).to.include({ username: "student", password: "test" });
		expect(startup.scheduled).to.deep.equal(["timetable", "currentNext"]);
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
	});

	it("uses legacy credentials for a transient startup authentication failure then retries central credentials", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const startup = prepareStartupHarness(harness);
		let authenticationConfig: Record<string, unknown> | undefined;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				authenticationConfig = config;
				return { ok: false, code: "SERVER_UNREACHABLE" };
			},
		});

		await harness.methods.onReady();

		expect(authenticationConfig).to.include({ username: "alice", password: "central-secret" });
		expect(startup.refreshedConfigs[0]).to.include({ username: "student", password: "test" });
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			undefined,
		);
		expect(
			(harness.adapter as { temporaryFailedCentralCredentialId?: string }).temporaryFailedCentralCredentialId,
		).to.equal(undefined);
		expect(await harness.methods.getConnectionConfig()).to.include({
			username: "alice",
			password: "central-secret",
		});
		expect(JSON.stringify(harness.warnings)).not.to.include("central-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
	});

	it("temporarily uses legacy credentials when the central credential cannot be read during startup", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const startup = prepareStartupHarness(harness);
		let credentialReads = 0;
		Object.assign(harness.adapter, {
			getForeignObjectAsync: async (id: string) => {
				if (id === credentialId && credentialReads++ === 0) {
					throw new Error("credential store unavailable");
				}
				return (harness.objects[id] as ioBroker.Object | undefined) ?? null;
			},
		});

		await harness.methods.onReady();

		expect(startup.refreshedConfigs[0]).to.include({ username: "student", password: "test" });
		expect(
			(harness.adapter as { temporaryFailedCentralCredentialId?: string }).temporaryFailedCentralCredentialId,
		).to.equal(undefined);
		expect(await harness.methods.getConnectionConfig()).to.include({
			username: "alice",
			password: "central-secret",
		});
		expect(credentialReads).to.equal(2);
		expect(JSON.stringify(harness.warnings)).not.to.include("central-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
	});

	it("clears credential-read fallback after a credential-change refresh and retries next time", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		await harness.methods.subscribeConfiguredCredential();
		(harness.adapter as { startupInitialized: boolean }).startupInitialized = true;
		let credentialReads = 0;
		Object.assign(harness.adapter, {
			getForeignObjectAsync: async (id: string) => {
				if (id === credentialId && credentialReads++ === 0) {
					throw new Error("credential store unavailable");
				}
				return (harness.objects[id] as ioBroker.Object | undefined) ?? null;
			},
		});
		const refreshConfigs: Array<{ username: string; password: string }> = [];
		let markRefreshComplete: () => void = () => undefined;
		const refreshComplete = new Promise<void>(resolve => {
			markRefreshComplete = resolve;
		});
		Object.assign(harness.adapter, {
			refreshAllLocked: async () => {
				refreshConfigs.push(await harness.methods.getConnectionConfig());
			},
			resetTimetableUpdateTimer: () => markRefreshComplete(),
			resetCurrentNextUpdateTimer: () => undefined,
		});

		harness.credentialListeners[0](credentialId);
		await refreshComplete;

		expect(refreshConfigs[0]).to.include({ username: "student", password: "test" });
		expect(
			(harness.adapter as { temporaryFailedCentralCredentialId?: string }).temporaryFailedCentralCredentialId,
		).to.equal(undefined);
		await harness.methods.refreshAll();
		expect(refreshConfigs[1]).to.include({ username: "alice", password: "central-secret" });
		expect(credentialReads).to.equal(2);
		expect(JSON.stringify(harness.warnings)).not.to.include("central-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");

		harness.methods.onUnload(() => undefined);
	});

	it("preserves legacy values when the instance config cannot be updated after authentication", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const startup = prepareStartupHarness(harness);
		Object.assign(harness.adapter as { updateConfig: () => Promise<void> }, {
			updateConfig: async () => {
				throw new Error("permission denied");
			},
		});
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: true }),
		});

		await harness.methods.onReady();

		expect((harness.adapter as { config: Record<string, unknown> }).config).to.include({
			username: "student",
			password: "test",
		});
		expect(harness.configUpdates).to.be.empty;
		expect(JSON.stringify(harness.warnings)).not.to.include("student");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
		expect(startup.refreshedConfigs[0]).to.include({ username: "alice", password: "central-secret" });
	});

	it("revalidates changed central credentials after legacy cleanup fails without a watcher", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const startup = prepareStartupHarness(harness);
		Object.assign(harness.adapter, {
			subscribeForeignObjectsAsync: async () => {
				throw new Error("subscription failed");
			},
			updateConfig: async () => {
				throw new Error("permission denied");
			},
		});
		const testedCredentials: Array<{ username: string; password: string }> = [];
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: { username: string; password: string }) => {
				testedCredentials.push({ username: config.username, password: config.password });
				return config.username === "alice" && config.password === "central-secret"
					? { ok: true }
					: { ok: false, code: "INVALID_CREDENTIALS" };
			},
		});

		await harness.methods.onReady();

		expect(startup.refreshedConfigs[0]).to.include({ username: "alice", password: "central-secret" });
		expect(
			(harness.adapter as { authenticatedCentralCredentialSnapshot?: unknown })
				.authenticatedCentralCredentialSnapshot,
		).to.deep.equal({ id: credentialId, username: "alice", password: "central-secret" });
		const centralCredential = harness.objects[credentialId] as ioBroker.Object;
		Object.assign(centralCredential.native, { login: "bob", password: "encrypted:invalid-secret" });

		await harness.methods.refreshAll();

		expect(testedCredentials).to.deep.equal([
			{ username: "alice", password: "central-secret" },
			{ username: "bob", password: "invalid-secret" },
		]);
		expect(startup.refreshedConfigs[1]).to.include({ username: "student", password: "test" });
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		expect(
			(harness.adapter as { failedCentralCredentialSnapshot?: unknown }).failedCentralCredentialSnapshot,
		).to.deep.equal({ id: credentialId, username: "bob", password: "invalid-secret" });
		expect(
			(harness.adapter as { authenticatedCentralCredentialSnapshot?: unknown })
				.authenticatedCentralCredentialSnapshot,
		).to.equal(undefined);
		expect(JSON.stringify(harness.warnings)).not.to.include("invalid-secret");

		harness.methods.onUnload(() => undefined);
	});

	it("unsubscribes credential listeners when the adapter unloads", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		await harness.methods.subscribeConfiguredCredential();
		expect(harness.credentialListeners).to.have.length(1);

		let unloadCallbackCalled = false;
		harness.methods.onUnload(() => {
			unloadCallbackCalled = true;
		});
		await Promise.resolve();

		expect(unloadCallbackCalled).to.equal(true);
		expect(harness.credentialListeners).to.be.empty;
		expect(harness.foreignUnsubscriptions).to.include(credentialId);
	});

	it("runs an immediate serialized refresh after a central credential changes", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		await harness.methods.subscribeConfiguredCredential();
		(harness.adapter as { startupInitialized: boolean }).startupInitialized = true;
		let activeRefreshes = 0;
		let maximumConcurrentRefreshes = 0;
		let startedRefreshes = 0;
		let markFirstRefreshStarted: () => void = () => undefined;
		const firstRefreshStarted = new Promise<void>(resolve => {
			markFirstRefreshStarted = resolve;
		});
		const finishRefresh: Array<() => void> = [];
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: true }),
		});
		Object.assign(harness.adapter, {
			refreshAllLocked: () => {
				startedRefreshes++;
				activeRefreshes++;
				maximumConcurrentRefreshes = Math.max(maximumConcurrentRefreshes, activeRefreshes);
				if (startedRefreshes === 1) {
					markFirstRefreshStarted();
				}
				return new Promise<void>(resolve => {
					finishRefresh.push(() => {
						activeRefreshes--;
						resolve();
					});
				});
			},
		});

		harness.credentialListeners[0](credentialId);
		await firstRefreshStarted;
		harness.credentialListeners[0](credentialId);
		finishRefresh[0]();
		await new Promise(resolve => setImmediate(resolve));
		expect(startedRefreshes).to.equal(2);
		finishRefresh[1]();
		await new Promise(resolve => setImmediate(resolve));
		expect(maximumConcurrentRefreshes).to.equal(1);

		harness.methods.onUnload(() => undefined);
	});

	it("uses legacy credentials in the immediate refresh when an updated central credential fails authentication", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const native = harness.objects[credentialId].native as Record<string, unknown>;
		native.login = "invalid-user";
		native.password = "encrypted:invalid-secret";
		await harness.methods.subscribeConfiguredCredential();
		(harness.adapter as { startupInitialized: boolean }).startupInitialized = true;

		let authenticationConfig: Record<string, unknown> | undefined;
		let refreshConfig: { username: string; password: string } | undefined;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				authenticationConfig = config;
				return { ok: false, code: "INVALID_CREDENTIALS" };
			},
		});
		Object.assign(harness.adapter, {
			refreshAllLocked: async () => {
				refreshConfig = await harness.methods.getConnectionConfig();
			},
		});

		harness.credentialListeners[0](credentialId);
		await new Promise(resolve => setImmediate(resolve));

		expect(authenticationConfig).to.include({
			server: school.serverUrl,
			schoolName: school.loginName,
			schoolId: school.schoolId,
			username: "invalid-user",
			password: "invalid-secret",
		});
		expect(refreshConfig).to.include({ username: "student", password: "test" });
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		expect(harness.configUpdates).to.be.empty;
		expect(JSON.stringify(harness.warnings)).not.to.include("invalid-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");

		harness.methods.onUnload(() => undefined);
	});

	it("uses legacy for a transient credential-change refresh then retries central credentials", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		await harness.methods.subscribeConfiguredCredential();
		(harness.adapter as { startupInitialized: boolean }).startupInitialized = true;

		const authenticationConfigs: Array<Record<string, unknown>> = [];
		const refreshConfigs: Array<{ username: string; password: string }> = [];
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				authenticationConfigs.push(config);
				return { ok: false, code: "SERVER_UNREACHABLE" };
			},
		});
		Object.assign(harness.adapter, {
			refreshAllLocked: async () => {
				refreshConfigs.push(await harness.methods.getConnectionConfig());
			},
		});

		harness.credentialListeners[0](credentialId);
		await new Promise(resolve => setImmediate(resolve));

		expect(authenticationConfigs).to.have.length(1);
		expect(authenticationConfigs[0]).to.include({ username: "alice", password: "central-secret" });
		expect(refreshConfigs[0]).to.include({ username: "student", password: "test" });
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			undefined,
		);
		expect(
			(harness.adapter as { temporaryFailedCentralCredentialId?: string }).temporaryFailedCentralCredentialId,
		).to.equal(undefined);

		await harness.methods.refreshAll();
		expect(refreshConfigs[1]).to.include({ username: "alice", password: "central-secret" });
		expect(JSON.stringify(harness.warnings)).not.to.include("central-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");

		harness.methods.onUnload(() => undefined);
	});

	it("retains legacy credentials when the selected central credential is not a login form", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness, "key");
		setConfiguredCredential(harness);

		await harness.methods.authenticateConfiguredCredentialAtStartup();

		expect(harness.configUpdates).to.be.empty;
		expect(await harness.methods.getConnectionConfig()).to.include({ username: "student", password: "test" });
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
	});

	it("leaves the live connection indicator unchanged when testing unsaved school settings", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const otherSchool = { ...school, loginName: "Other", schoolId: 99 };
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => [otherSchool],
			testConnection: async () => ({ ok: false, code: "INVALID_CREDENTIALS" }),
		});
		harness.values.set("info.connection", true);
		await harness.methods.onMessage({
			_id: 8,
			command: "searchSchools",
			from: "system.adapter.admin.0",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Other" },
		});
		const selection = (harness.messageReplies[0].payload as Array<{ value: string }>)[0].value;
		await harness.methods.onMessage(testConnectionMessage({ schoolSelection: selection, credentialId }));
		expect(harness.messageReplies.at(-1)?.payload).to.deep.equal({
			ok: false,
			code: "INVALID_CREDENTIALS",
			error: "INVALID_CREDENTIALS",
		});
		expect(harness.values.get("info.connection")).to.equal(true);
	});

	it("clears rejection health after successful saved settings, not unsaved settings", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const otherSchool = { ...school, loginName: "Other", schoolId: 99 };
		let rejected = true;
		let clears = 0;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => [otherSchool],
			testConnection: async () => ({ ok: true }),
			getLastLoginRejection: () =>
				rejected
					? { code: "INVALID_CREDENTIALS", firstRejectedAt: 0, lastRejectedAt: 300_000, consecutive: 2 }
					: undefined,
			clearSession: () => {
				rejected = false;
				clears++;
			},
		});
		await harness.methods.onMessage({
			_id: 8,
			command: "searchSchools",
			from: "system.adapter.admin.0",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Other" },
		});
		const otherSelection = (harness.messageReplies[0].payload as Array<{ value: string }>)[0].value;
		await harness.methods.onMessage(testConnectionMessage({ schoolSelection: otherSelection, credentialId }));
		expect(rejected).to.equal(true);
		expect(clears).to.equal(0);
		await harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);
		expect(rejected).to.equal(false);
		expect(clears).to.equal(1);
		expect(harness.values.get("info.connection")).to.equal(true);
	});

	it("rejects connection tests from non-Admin senders before using credentials", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		let testedConfig: Record<string, unknown> | undefined;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				testedConfig = config;
				return { ok: true };
			},
		});

		await harness.methods.onMessage(
			testConnectionMessage(
				{
					schoolSelection: encodeSchoolSelection({ ...school, serverUrl: "https://attacker.example" }),
					credentialId,
				},
				"system.adapter.attacker.0",
			),
		);

		expect(harness.messageReplies[0]).to.deep.equal({
			command: "testConnection",
			payload: { ok: false, code: "UNAUTHORIZED", error: "UNAUTHORIZED" },
		});
		expect(testedConfig).to.equal(undefined);
	});

	it("returns school search options for the Admin user sender", async () => {
		const harness = makeAdapterHarness(async () => []);
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => [school],
		});

		await harness.methods.onMessage({
			_id: 8,
			command: "searchSchools",
			from: "system.user.admin",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Example" },
		});

		expect(harness.messageReplies[0].payload).to.deep.equal([
			{
				label: school.displayName,
				value: encodeSchoolSelection(school),
				description: `${school.address} · ${school.loginName}`,
				noTranslation: true,
			},
		]);
	});

	it("rejects unsearched school endpoints before using central credentials", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		let testedConfig: Record<string, unknown> | undefined;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				testedConfig = config;
				return { ok: true };
			},
		});

		await harness.methods.onMessage(
			testConnectionMessage({
				schoolSelection: encodeSchoolSelection({ ...school, serverUrl: "https://attacker.example" }),
				credentialId,
			}),
		);

		expect(harness.messageReplies[0].payload).to.deep.equal({
			ok: false,
			code: "INVALID_CONFIG",
			error: "INVALID_CONFIG",
		});
		expect(testedConfig).to.equal(undefined);
	});

	it("accepts an unsaved school selection returned by the adapter search", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const searchedSchool = { ...school, displayName: "Second school", loginName: "Second school" };
		let testedConfig: Record<string, unknown> | undefined;
		let testResult: { ok: true } | { ok: false; code: string } = {
			ok: false,
			code: "INVALID_CREDENTIALS",
		};
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => [searchedSchool],
			testConnection: async (config: Record<string, unknown>) => {
				testedConfig = config;
				return testResult;
			},
		});

		await harness.methods.onMessage({
			_id: 8,
			command: "searchSchools",
			from: "system.adapter.admin.0",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Second school" },
		});
		const options = harness.messageReplies[0].payload as Array<{ value: string }>;
		const selectedSchool = options[0].value;
		await harness.methods.onMessage(testConnectionMessage({ schoolSelection: selectedSchool, credentialId }));
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			undefined,
		);
		(harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId = credentialId;
		testResult = { ok: true };
		await harness.methods.onMessage(testConnectionMessage({ schoolSelection: selectedSchool, credentialId }));

		expect(testedConfig).to.include({
			server: searchedSchool.serverUrl,
			schoolName: searchedSchool.loginName,
			schoolId: searchedSchool.schoolId,
		});
		expect(harness.configUpdates).to.be.empty;
		expect((harness.adapter as { config: Record<string, unknown> }).config).to.include({
			credentialId,
			username: "student",
			password: "test",
		});
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
	});

	it("retains legacy credentials after testing an unsaved central credential", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		const unsavedCredentialId = "system.credentials.webuntis2_1";
		(harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId = credentialId;
		harness.objects[unsavedCredentialId] = {
			...harness.objects[credentialId],
			_id: unsavedCredentialId,
		} as ioBroker.SettableObject;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: true }),
		});

		await harness.methods.onMessage(
			testConnectionMessage({
				schoolSelection: encodeSchoolSelection(school),
				credentialId: unsavedCredentialId,
			}),
		);

		expect(harness.configUpdates).to.be.empty;
		expect(harness.credentialListeners).to.be.empty;
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		expect((harness.adapter as { config: Record<string, unknown> }).config).to.include({
			credentialId,
			username: "student",
			password: "test",
		});
	});

	it("does not start a connection test when unloading during credential watch setup", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		let resolveSubscription: (() => void) | undefined;
		let markSubscriptionStarted: () => void = () => undefined;
		const subscriptionStarted = new Promise<void>(resolve => {
			markSubscriptionStarted = resolve;
		});
		(
			harness.adapter as unknown as { subscribeForeignObjectsAsync: () => Promise<void> }
		).subscribeForeignObjectsAsync = () => {
			markSubscriptionStarted();
			return new Promise<void>(resolve => {
				resolveSubscription = resolve;
			});
		};
		let connectionTests = 0;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => {
				connectionTests++;
				return { ok: true };
			},
		});

		const pending = harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);
		await subscriptionStarted;
		harness.methods.onUnload(() => undefined);
		resolveSubscription?.();
		await pending;

		expect(connectionTests).to.equal(0);
	});

	it("resolves central login credentials and the selected school for connection testing", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		let testedConfig: Record<string, unknown> | undefined;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				testedConfig = config;
				return { ok: true };
			},
		});

		await harness.methods.onMessage(
			testConnectionMessage({
				schoolSelection: encodeSchoolSelection(school),
				credentialId,
				username: "untrusted-client-value",
				password: "untrusted-client-secret",
			}),
		);

		expect(testedConfig).to.include({
			server: "https://example.webuntis.com",
			schoolName: "Example",
			schoolId: 42,
			username: "alice",
			password: "central-secret",
		});
		expect(harness.messageReplies[0]).to.deep.equal({
			command: "testConnection",
			payload: { ok: true, result: "CONNECTED" },
		});
		expect(harness.configUpdates).to.deep.equal([{ username: "", password: "" }]);
		expect(JSON.stringify(harness.messageReplies)).not.to.include("central-secret");
	});

	it("retains and uses legacy credentials after failed Admin central authentication", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: false, code: "INVALID_CREDENTIALS" }),
		});

		await harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);

		expect(harness.messageReplies[0].payload).to.deep.equal({
			ok: false,
			code: "INVALID_CREDENTIALS",
			error: "INVALID_CREDENTIALS",
		});
		expect(harness.configUpdates).to.be.empty;
		expect(await harness.methods.getConnectionConfig()).to.include({ username: "student", password: "test" });
	});

	it("clears persistent credential fallback after a successful Admin authentication", async () => {
		const harness = makeAdapterHarness(async () => []);
		await retainInvalidCredentialWithoutWatcher(harness);
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: true }),
		});

		await harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);

		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			undefined,
		);
		expect(
			(harness.adapter as { failedCentralCredentialSnapshot?: unknown }).failedCentralCredentialSnapshot,
		).to.equal(undefined);
		expect(harness.configUpdates).to.deep.equal([{ username: "", password: "" }]);
	});

	it("keeps using legacy credentials for an unchanged failed central credential without a watcher", async () => {
		const harness = makeAdapterHarness(async () => []);
		let credentialReads = 0;
		Object.assign(harness.adapter, {
			getForeignObjectAsync: async (id: string) => {
				if (id === credentialId) {
					credentialReads++;
				}
				return (harness.objects[id] as ioBroker.Object | undefined) ?? null;
			},
		});
		await retainInvalidCredentialWithoutWatcher(harness);
		const readsBeforeRefresh = credentialReads;

		const config = await harness.methods.getConnectionConfig();

		expect(config).to.include({ username: "student", password: "test" });
		expect(credentialReads).to.equal(readsBeforeRefresh + 1);
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		expect((harness.adapter as { credentialWatchers: Map<string, unknown> }).credentialWatchers.size).to.equal(0);
		expect(JSON.stringify(harness.warnings)).not.to.include("central-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
	});

	it("uses legacy credentials when a persistently failed credential is temporarily unreadable", async () => {
		const harness = makeAdapterHarness(async () => []);
		await retainInvalidCredentialWithoutWatcher(harness);
		Object.assign(harness.adapter, {
			getForeignObjectAsync: async () => {
				throw new Error("credential store unavailable");
			},
		});

		const config = await harness.methods.getConnectionConfig();

		expect(config).to.include({ username: "student", password: "test" });
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		expect((harness.adapter as { failedCentralCredentialSnapshot?: unknown }).failedCentralCredentialSnapshot).not
			.to.be.undefined;
		expect(JSON.stringify(harness.warnings)).not.to.include("central-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
	});

	it("retries a changed central credential after fallback when no watcher is available", async () => {
		const harness = makeAdapterHarness(async () => []);
		await retainInvalidCredentialWithoutWatcher(harness);
		const native = harness.objects[credentialId].native as Record<string, unknown>;
		native.login = "alice-updated";
		native.password = "encrypted:updated-secret";
		let testedConfig: Record<string, unknown> | undefined;
		let testCount = 0;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				testCount++;
				testedConfig = config;
				return { ok: true };
			},
		});

		const config = await harness.methods.getConnectionConfig();

		expect(testedConfig).to.include({ username: "alice-updated", password: "updated-secret" });
		expect(config).to.include({ username: "alice-updated", password: "updated-secret" });
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			undefined,
		);
		expect(
			(harness.adapter as { failedCentralCredentialSnapshot?: unknown }).failedCentralCredentialSnapshot,
		).to.equal(undefined);
		expect(
			(harness.adapter as { authenticatedCentralCredentialSnapshot?: unknown })
				.authenticatedCentralCredentialSnapshot,
		).to.deep.equal({ id: credentialId, username: "alice-updated", password: "updated-secret" });
		await harness.methods.getConnectionConfig();
		expect(testCount).to.equal(1);
		expect(testedConfig).to.include({ username: "alice-updated", password: "updated-secret" });
		expect((harness.adapter as { credentialWatchers: Map<string, unknown> }).credentialWatchers.size).to.equal(0);
		expect(JSON.stringify(harness.warnings)).not.to.include("central-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("updated-secret");
	});

	it("keeps legacy credentials and records updated central credentials after invalid authentication", async () => {
		const harness = makeAdapterHarness(async () => []);
		await retainInvalidCredentialWithoutWatcher(harness);
		const native = harness.objects[credentialId].native as Record<string, unknown>;
		native.login = "invalid-user";
		native.password = "encrypted:invalid-secret";
		const testedConfigs: Array<Record<string, unknown>> = [];
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async (config: Record<string, unknown>) => {
				testedConfigs.push(config);
				return { ok: false, code: "INVALID_CREDENTIALS" };
			},
		});
		const refreshConfigs: Array<{ username: string; password: string }> = [];
		Object.assign(harness.adapter, {
			refreshAllLocked: async () => {
				refreshConfigs.push(await harness.methods.getConnectionConfig());
			},
		});

		await harness.methods.refreshAll();

		expect(testedConfigs).to.have.length(1);
		expect(testedConfigs[0]).to.include({ username: "invalid-user", password: "invalid-secret" });
		expect(refreshConfigs[0]).to.include({ username: "student", password: "test" });
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		expect(
			(harness.adapter as { failedCentralCredentialSnapshot?: unknown }).failedCentralCredentialSnapshot,
		).to.deep.equal({ id: credentialId, username: "invalid-user", password: "invalid-secret" });
		expect(await harness.methods.getConnectionConfig()).to.include({ username: "student", password: "test" });
		expect(testedConfigs).to.have.length(1);
		expect(JSON.stringify(harness.warnings)).not.to.include("invalid-secret");
		expect(JSON.stringify(harness.warnings)).not.to.include("test");
	});

	it("retries transient verification failures on the next refresh", async () => {
		const harness = makeAdapterHarness(async () => []);
		await retainInvalidCredentialWithoutWatcher(harness);
		const native = harness.objects[credentialId].native as Record<string, unknown>;
		native.login = "alice-updated";
		native.password = "encrypted:updated-secret";
		let testAttempts = 0;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => {
				testAttempts++;
				return testAttempts === 1 ? { ok: false, code: "SERVER_UNREACHABLE" } : { ok: true };
			},
		});
		const refreshConfigs: Array<{ username: string; password: string }> = [];
		Object.assign(harness.adapter, {
			refreshAllLocked: async () => {
				refreshConfigs.push(await harness.methods.getConnectionConfig());
			},
		});

		await harness.methods.refreshAll();

		expect(refreshConfigs[0]).to.include({ username: "student", password: "test" });
		expect(
			(harness.adapter as { temporaryFailedCentralCredentialId?: string }).temporaryFailedCentralCredentialId,
		).to.equal(undefined);
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		await harness.methods.refreshAll();

		expect(refreshConfigs[1]).to.include({ username: "alice-updated", password: "updated-secret" });
		expect(testAttempts).to.equal(2);
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			undefined,
		);
		expect(JSON.stringify(harness.warnings)).not.to.include("updated-secret");
	});

	it("retains legacy credentials after WebUntis blocks the central credential", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: false, code: "USER_BLOCKED" }),
		});

		await harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);

		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			credentialId,
		);
		expect(await harness.methods.getConnectionConfig()).to.include({ username: "student", password: "test" });
	});

	it("does not persist a central credential fallback after a transient Admin test failure", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => ({ ok: false, code: "SERVER_UNREACHABLE" }),
		});

		await harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);

		expect(harness.messageReplies[0].payload).to.deep.equal({
			ok: false,
			code: "SERVER_UNREACHABLE",
			error: "SERVER_UNREACHABLE",
		});
		expect((harness.adapter as { failedCentralCredentialId?: string }).failedCentralCredentialId).to.equal(
			undefined,
		);
		expect(await harness.methods.getConnectionConfig()).to.include({
			username: "alice",
			password: "central-secret",
		});
		expect(JSON.stringify(harness.messageReplies)).not.to.include("central-secret");
	});

	it("preserves the exact stored selection label even when school discovery fails", async () => {
		const harness = makeAdapterHarness(async () => []);
		const savedSchool = { ...school, serverUrl: "http://example.webuntis.com/WebUntis/?school=Example" };
		const saved = encodeSchoolSelection(savedSchool);
		Object.assign((harness.adapter as { config: Record<string, unknown> }).config, { schoolSelection: saved });
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => {
				throw new WebUntisError("SERVER_UNREACHABLE", "Search temporarily unavailable");
			},
		});
		await harness.methods.onMessage({
			_id: 8,
			command: "searchSchools",
			from: "system.adapter.admin.0",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Example" },
		});
		expect(harness.messageReplies[0].payload).to.deep.equal([
			{
				label: school.displayName,
				value: saved,
				description: "Example city · Example",
				noTranslation: true,
			},
		]);
		expect(await harness.methods.getConnectionConfig()).to.include({
			server: "https://example.webuntis.com/WebUntis/?school=Example",
		});
		await harness.methods.onMessage({
			_id: 9,
			command: "searchSchools",
			from: "system.adapter.other.0",
			callback: { id: 3, ack: false, time: Date.now(), message: {} },
			message: { query: "Example" },
		});
		expect(harness.messageReplies[1].payload).to.deep.equal([]);
	});

	it("keeps a previously verified Admin draft selectable after the query changes", async () => {
		const harness = makeAdapterHarness(async () => []);
		let available = true;
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => (available ? [school] : []),
		});
		const message = {
			_id: 8,
			command: "searchSchools",
			from: "system.user.admin",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Example" },
		} as ioBroker.Message;
		await harness.methods.onMessage(message);
		const first = harness.messageReplies[0].payload as Array<{ label: string; value: string }>;
		available = false;
		await harness.methods.onMessage({
			...message,
			message: { query: "different", schoolSelection: first[0].value },
		});
		expect(harness.messageReplies[1].payload).to.deep.equal(first);
		await harness.methods.onMessage({
			...message,
			message: {
				query: "different",
				schoolSelection: encodeSchoolSelection({ ...school, serverUrl: "https://unverified.invalid" }),
			},
		});
		expect(harness.messageReplies[2].payload).to.deep.equal([]);
	});

	it("returns native school-search options with the complete selection encoded", async () => {
		const harness = makeAdapterHarness(async () => []);
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			searchSchools: async () => [school],
		});

		await harness.methods.onMessage({
			_id: 8,
			command: "searchSchools",
			from: "system.adapter.admin.0",
			callback: { id: 2, ack: false, time: Date.now(), message: {} },
			message: { query: "Example" },
		});

		const options = harness.messageReplies[0].payload as Array<{
			label: string;
			value: string;
			description: string;
		}>;
		expect(options[0]).to.include({ label: school.displayName, description: "Example city · Example" });
		expect(decodeSchoolSelection(options[0].value)).to.deep.equal(school);
	});

	it("does not publish a stale connection-test result after an unsaved selected credential changes", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);

		let resolveTest: ((result: { ok: true } | { ok: false; code: string }) => void) | undefined;
		let markTestStarted: () => void = () => undefined;
		const testStarted = new Promise<void>(resolve => {
			markTestStarted = resolve;
		});
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: () => {
				markTestStarted();
				return new Promise<{ ok: true } | { ok: false; code: string }>(resolve => {
					resolveTest = resolve;
				});
			},
		});

		const pending = harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);
		await testStarted;
		harness.credentialListeners[0](credentialId);
		resolveTest?.({ ok: true });
		await pending;

		expect(harness.messageReplies[0].payload).to.deep.equal({
			ok: false,
			code: "CREDENTIAL_CHANGED",
			error: "CREDENTIAL_CHANGED",
		});
		expect(harness.configUpdates).to.be.empty;
		expect(harness.values.get("info.connection")).to.equal(false);
	});

	it("re-reads a selected credential before publishing when change monitoring is unavailable", async () => {
		const harness = makeAdapterHarness(async () => []);
		addCredential(harness);
		setConfiguredCredential(harness);
		(
			harness.adapter as unknown as { subscribeForeignObjectsAsync: () => Promise<void> }
		).subscribeForeignObjectsAsync = async () => {
			throw new Error("subscription denied");
		};
		Object.assign((harness.adapter as { webUntis: object }).webUntis, {
			testConnection: async () => {
				(harness.objects[credentialId].native as Record<string, unknown>).password = "encrypted:changed-secret";
				return { ok: true };
			},
		});

		await harness.methods.onMessage(
			testConnectionMessage({ schoolSelection: encodeSchoolSelection(school), credentialId }),
		);

		expect(harness.messageReplies[0].payload).to.deep.equal({
			ok: false,
			code: "CREDENTIAL_CHANGED",
			error: "CREDENTIAL_CHANGED",
		});
		expect(harness.configUpdates).to.be.empty;
		expect(harness.values.get("info.connection")).to.equal(undefined);
	});
});
