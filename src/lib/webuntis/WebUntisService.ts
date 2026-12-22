/* eslint-disable jsdoc/no-blank-blocks, jsdoc/require-jsdoc, jsdoc/require-param */

import { normalizeUpcomingExams, type UpcomingExam } from "./Exams";
import { HolidayCache, summarizeHolidays, type HolidaySummary } from "./Holidays";
import { searchSchools } from "./SchoolDiscovery";
import type { TimetableMasterData } from "./Timetable";
import { normalizeLessons, resolveTimetableReferences, splitTimetable, weekRange } from "./Timetable";
import { WebUntisClient } from "./WebUntisClient";
import { classifyWebUntisError, WebUntisError } from "./WebUntisErrors";
import type {
	ConnectionResult,
	SchoolSearchResult,
	WebUntisConnectionConfig,
	WebUntisHttpDiagnostic,
	WebUntisInboxMessage,
	WebUntisMessageOfDay,
	WebUntisPeriod,
	WebUntisSession,
	WebUntisAbsenceResponse,
	WebUntisHomework,
	WebUntisSchoolYear,
	WebUntisStudentIdentity,
} from "./WebUntisTypes";

const MASTERDATA_TTL_MS = 6 * 60 * 60 * 1000;
const MASTERDATA_RETRY_MS = 30 * 60 * 1000;
const LOGIN_REJECTION_COOLDOWN_MS = 5 * 60 * 1000;

type LoginRejectionCode = "INVALID_CREDENTIALS" | "USER_BLOCKED";
interface LoginRejection {
	code: LoginRejectionCode;
	firstRejectedAt: number;
	lastRejectedAt: number;
	consecutive: number;
}

interface MasterDataCache {
	key: string;
	data: TimetableMasterData;
	fetchedAt: number;
	retryAfter: number;
	loading?: Promise<TimetableMasterData>;
}

function validDateNumber(value: number): boolean {
	if (!Number.isSafeInteger(value)) {
		return false;
	}
	const text = String(value);
	if (!/^\d{8}$/.test(text)) {
		return false;
	}
	const date = new Date(Date.UTC(Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8))));
	return (
		date.getUTCFullYear() === Number(text.slice(0, 4)) &&
		date.getUTCMonth() === Number(text.slice(4, 6)) - 1 &&
		date.getUTCDate() === Number(text.slice(6, 8))
	);
}

function boundedDateRange(
	startDate: number,
	endDate: number,
	schoolYear: WebUntisSchoolYear,
): { startDate: number; endDate: number } {
	if (!validDateNumber(startDate) || !validDateNumber(endDate) || startDate > endDate) {
		throw new WebUntisError("INVALID_CONFIG", "Invalid homework or absence date range");
	}
	const start = Math.max(startDate, Number(schoolYear.startDate.replace(/-/g, "")));
	const end = Math.min(endDate, Number(schoolYear.endDate.replace(/-/g, "")));
	if (start > end) {
		throw new WebUntisError("API_REQUEST", "Requested date range is outside the active WebUntis school year");
	}
	return { startDate: start, endDate: end };
}

/**
 *
 */
export class WebUntisService {
	private readonly abortController = new AbortController();
	private readonly holidayCache = new HolidayCache();
	private sessionClient?: WebUntisClient;
	private session?: WebUntisSession;
	private sessionKey?: string;
	private activeCredentialKey?: string;
	private loginRejection?: LoginRejection;
	private sessionGeneration = 0;
	private sessionAbortController?: AbortController;
	private sessionLoading?: { key: string; promise: Promise<{ client: WebUntisClient; session: WebUntisSession }> };
	private masterDataCache?: MasterDataCache;
	private readonly connectionTestAbortControllers = new Set<AbortController>();

	public constructor(
		private readonly onDiagnostic?: (diagnostic: WebUntisHttpDiagnostic) => void,
		private readonly onInfo?: (message: string) => void,
		private readonly onWarning?: (message: string) => void,
		private readonly fetchImpl: typeof fetch = fetch,
		private readonly onDebug?: (message: string) => void,
	) {}
	/**
	 *
	 */
	public searchSchools(query: string): Promise<SchoolSearchResult[]> {
		return searchSchools(query, this.fetchImpl, this.abortController.signal);
	}

	public async loadTimetable(
		config: WebUntisConnectionConfig,
		now = new Date(),
	): Promise<
		ReturnType<typeof splitTimetable> & {
			holidays: HolidaySummary | null;
			personType: number;
			studentId?: number;
			children?: Array<{ id: number; name: string; timetable: ReturnType<typeof splitTimetable> }>;
		}
	> {
		if (!config.server || !config.schoolName || config.schoolId === null) {
			throw new WebUntisError("SCHOOL_NOT_SELECTED", "School selection is missing");
		}
		if (!config.username.trim()) {
			throw new WebUntisError("USERNAME_REQUIRED", "Username is missing");
		}
		if (!config.password) {
			throw new WebUntisError("PASSWORD_REQUIRED", "Password is missing");
		}
		try {
			return await this.loadTimetableWithSession(config, now);
		} catch (error) {
			if (!(error instanceof WebUntisError) || error.code !== "SESSION_EXPIRED") {
				throw error;
			}
			this.onDebug?.("WebUntis session expired; performing one diagnostic re-authentication");
			this.sessionClient = undefined;
			this.session = undefined;
			this.sessionKey = undefined;
			return this.loadTimetableWithSession(config, now);
		}
	}

	public loadStudentIdentities(config: WebUntisConnectionConfig): Promise<WebUntisStudentIdentity[]> {
		return this.withSessionRetry(config, (client, session) => this.getStudentIdentities(client, session));
	}

	public loadCurrentSchoolYear(config: WebUntisConnectionConfig): Promise<WebUntisSchoolYear> {
		return this.withSessionRetry(config, (client, session) => client.getCurrentSchoolyear(session));
	}

	public loadHomework(
		config: WebUntisConnectionConfig,
		startDate: number,
		endDate: number,
		schoolYear?: WebUntisSchoolYear,
	): Promise<WebUntisHomework[]> {
		return this.withSessionRetry(config, async (client, session) => {
			const activeSchoolYear = schoolYear ?? (await client.getCurrentSchoolyear(session));
			const range = boundedDateRange(startDate, endDate, activeSchoolYear);
			return client.getHomeworks(session, range.startDate, range.endDate);
		});
	}

	public loadAbsences(
		config: WebUntisConnectionConfig,
		studentId: number,
		startDate: number,
		endDate: number,
		schoolYear?: WebUntisSchoolYear,
		verifiedStudentIds?: readonly number[],
	): Promise<WebUntisAbsenceResponse> {
		return this.withSessionRetry(config, async (client, session) => {
			const studentIds =
				verifiedStudentIds ?? (await this.getStudentIdentities(client, session)).map(student => student.id);
			if (!studentIds.includes(studentId)) {
				throw new WebUntisError("API_REQUEST", "Requested student is not linked to the WebUntis account");
			}
			const activeSchoolYear = schoolYear ?? (await client.getCurrentSchoolyear(session));
			const range = boundedDateRange(startDate, endDate, activeSchoolYear);
			return client.getAbsences(session, studentId, range.startDate, range.endDate);
		});
	}

	private async getStudentIdentities(
		client: WebUntisClient,
		session: WebUntisSession,
	): Promise<WebUntisStudentIdentity[]> {
		if (session.personType === 5) {
			if (!Number.isSafeInteger(session.personId) || session.personId <= 0) {
				throw new WebUntisError("INVALID_RESPONSE", "Invalid WebUntis student session identity");
			}
			return [{ id: session.personId, name: "" }];
		}
		if (session.personType === 12) {
			return client.getLinkedStudents(session);
		}
		throw new WebUntisError("API_REQUEST", "Student identity is unavailable for this WebUntis account");
	}

	private async withSessionRetry<T>(
		config: WebUntisConnectionConfig,
		operation: (client: WebUntisClient, session: WebUntisSession) => Promise<T>,
	): Promise<T> {
		let context = await this.getSession(config);
		try {
			return await operation(context.client, context.session);
		} catch (error) {
			if (error instanceof WebUntisError && error.code === "SESSION_EXPIRED") {
				this.sessionClient = undefined;
				this.session = undefined;
				this.sessionKey = undefined;
				context = await this.getSession(config);
				return operation(context.client, context.session);
			}
			if (error instanceof WebUntisError) {
				throw error;
			}
			throw new WebUntisError(classifyWebUntisError(error), "WebUntis request failed", { cause: error });
		}
	}

	public async loadMessagesOfDay(
		config: WebUntisConnectionConfig,
		date = new Date(),
	): Promise<WebUntisMessageOfDay[]> {
		const webUntisDate = date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
		let { client, session } = await this.getSession(config);
		try {
			return await client.getMessagesOfDay(session, webUntisDate);
		} catch (error) {
			if (!(error instanceof WebUntisError) || error.code !== "SESSION_EXPIRED") {
				throw error;
			}
			this.sessionClient = undefined;
			this.session = undefined;
			this.sessionKey = undefined;
			({ client, session } = await this.getSession(config));
			return client.getMessagesOfDay(session, webUntisDate);
		}
	}

	public async loadUnreadMessages(config: WebUntisConnectionConfig): Promise<WebUntisInboxMessage[]> {
		let { client, session } = await this.getSession(config);
		try {
			return await client.getUnreadMessages(session);
		} catch (error) {
			if (!(error instanceof WebUntisError) || error.code !== "SESSION_EXPIRED") {
				throw error;
			}
			this.sessionClient = undefined;
			this.session = undefined;
			this.sessionKey = undefined;
			({ client, session } = await this.getSession(config));
			return client.getUnreadMessages(session);
		}
	}

	public async loadUpcomingExams(config: WebUntisConnectionConfig, now = new Date()): Promise<UpcomingExam[]> {
		const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 90);
		const toWebUntisDate = (date: Date): number =>
			date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
		let { client, session } = await this.getSession(config);
		try {
			return normalizeUpcomingExams(
				await client.getExams(session, toWebUntisDate(start), toWebUntisDate(end), -1),
				now,
			);
		} catch (error) {
			if (!(error instanceof WebUntisError) || error.code !== "SESSION_EXPIRED") {
				throw error;
			}
			this.sessionClient = undefined;
			this.session = undefined;
			this.sessionKey = undefined;
			({ client, session } = await this.getSession(config));
			return normalizeUpcomingExams(
				await client.getExams(session, toWebUntisDate(start), toWebUntisDate(end), -1),
				now,
			);
		}
	}

	private async loadTimetableWithSession(
		config: WebUntisConnectionConfig,
		now: Date,
	): Promise<
		ReturnType<typeof splitTimetable> & {
			holidays: HolidaySummary | null;
			personType: number;
			studentId?: number;
			children?: Array<{ id: number; name: string; timetable: ReturnType<typeof splitTimetable> }>;
		}
	> {
		const { client, session } = await this.getSession(config);
		let holidayEntries: Awaited<ReturnType<HolidayCache["get"]>> = null;
		try {
			holidayEntries = await this.holidayCache.get(now, async () => {
				const entries = await client.getHolidays(session);
				this.onInfo?.(`Holidays loaded: ${entries.length} entries`);
				return entries;
			});
		} catch (error) {
			if (error instanceof WebUntisError && error.code === "SESSION_EXPIRED") {
				throw error;
			}
			// Holiday failures are optional; preserve existing holiday states.
		}
		const holidays = holidayEntries ? summarizeHolidays(holidayEntries, now) : null;
		const range = weekRange(now);
		if (session.personType === 12) {
			const children = await client.getLinkedStudents(session);
			if (children.length > 0) {
				const masterData = await this.getMasterData(client, session, this.configKey(config), now);
				const childTimetables = await Promise.all(
					children.map(async child => {
						const periods = await client.getTimetable(session, {
							...range,
							element: { id: child.id, type: 5 },
							onlyBaseTimetable: false,
							showBooking: true,
							showInfo: true,
							showSubstText: true,
							showLsText: true,
							showLsNumber: true,
							showStudentgroup: true,
						});
						return {
							...child,
							timetable: splitTimetable(
								normalizeLessons(resolveTimetableReferences(periods, masterData)),
								now,
							),
						};
					}),
				);
				return {
					...childTimetables[0].timetable,
					holidays,
					personType: session.personType,
					children: childTimetables,
				};
			}
		}
		const classId = session.personType >= 1 && session.personType <= 5 ? null : await client.getClassId(session);
		const supportedPerson =
			session.personType >= 1 && session.personType <= 5 ? null : await client.getSupportedPerson(session);
		const element =
			session.personType >= 1 && session.personType <= 5
				? { id: session.personId, type: session.personType }
				: supportedPerson
					? supportedPerson
					: (classId ?? session.klasseId) > 0
						? { id: classId ?? session.klasseId, type: 1 }
						: null;
		if (!element) {
			const periods = await client.getPublicTimetable(session, now);
			return { ...splitTimetable(normalizeLessons(periods), now), holidays, personType: session.personType };
		}
		const periods: WebUntisPeriod[] = await client.getTimetable(session, {
			...range,
			element,
			onlyBaseTimetable: false,
			showBooking: true,
			showInfo: true,
			showSubstText: true,
			showLsText: true,
			showLsNumber: true,
			showStudentgroup: true,
		});
		const { subjects, teachers, rooms, klassen } = await this.getMasterData(
			client,
			session,
			this.configKey(config),
			now,
		);
		return {
			...splitTimetable(
				normalizeLessons(resolveTimetableReferences(periods, { subjects, teachers, rooms, klassen })),
				now,
			),
			holidays,
			personType: session.personType,
			...(session.personType === 5 ? { studentId: session.personId } : {}),
		};
	}

	private configKey(config: WebUntisConnectionConfig): string {
		return JSON.stringify([config.server, config.schoolName, config.username, config.password]);
	}

	private async getSession(
		config: WebUntisConnectionConfig,
	): Promise<{ client: WebUntisClient; session: WebUntisSession }> {
		const key = this.configKey(config);
		if (this.activeCredentialKey !== key) {
			if (this.activeCredentialKey !== undefined) {
				this.clearSession();
			}
			this.activeCredentialKey = key;
		}
		if (this.loginRejection && Date.now() - this.loginRejection.lastRejectedAt < LOGIN_REJECTION_COOLDOWN_MS) {
			throw new WebUntisError(
				this.loginRejection.code,
				"WebUntis login rejected; automatic retries are temporarily paused",
			);
		}
		if (this.sessionClient && this.session && this.sessionKey === key) {
			return { client: this.sessionClient, session: this.session };
		}
		if (this.sessionLoading?.key === key) {
			return this.sessionLoading.promise;
		}
		const generation = this.sessionGeneration;
		const sessionAbortController = new AbortController();
		this.sessionAbortController = sessionAbortController;
		const client = new WebUntisClient(
			config,
			this.fetchImpl,
			undefined,
			this.onDiagnostic,
			AbortSignal.any([this.abortController.signal, sessionAbortController.signal]),
		);
		const promise = client
			.authenticate(config.username, config.password)
			.then(session => {
				if (
					generation !== this.sessionGeneration ||
					this.abortController.signal.aborted ||
					sessionAbortController.signal.aborted
				) {
					throw new WebUntisError("CREDENTIAL_CHANGED", "The WebUntis login was superseded");
				}
				this.loginRejection = undefined;
				this.sessionClient = client;
				this.session = session;
				this.sessionKey = key;
				return { client, session };
			})
			.catch(error => {
				if (
					generation === this.sessionGeneration &&
					this.activeCredentialKey === key &&
					!sessionAbortController.signal.aborted &&
					!this.abortController.signal.aborted
				) {
					if (
						error instanceof WebUntisError &&
						(error.code === "INVALID_CREDENTIALS" || error.code === "USER_BLOCKED")
					) {
						const now = Date.now();
						const previous = this.loginRejection;
						this.loginRejection = {
							code: error.code,
							firstRejectedAt: previous?.code === error.code ? previous.firstRejectedAt : now,
							lastRejectedAt: now,
							consecutive: previous?.code === error.code ? previous.consecutive + 1 : 1,
						};
					} else {
						this.loginRejection = undefined;
					}
				}
				if (this.sessionAbortController === sessionAbortController) {
					this.sessionAbortController = undefined;
				}
				throw error;
			});
		this.sessionLoading = { key, promise };
		void promise.then(
			() => {
				if (this.sessionLoading?.promise === promise) {
					this.sessionLoading = undefined;
				}
			},
			() => {
				if (this.sessionLoading?.promise === promise) {
					this.sessionLoading = undefined;
				}
			},
		);
		return promise;
	}

	private async getMasterData(
		client: WebUntisClient,
		session: WebUntisSession,
		key: string,
		now: Date,
	): Promise<TimetableMasterData> {
		const current = this.masterDataCache;
		if (current?.key === key && current.fetchedAt > 0 && now.getTime() - current.fetchedAt < MASTERDATA_TTL_MS) {
			return current.data;
		}
		if (current?.key === key && current.retryAfter > now.getTime()) {
			return current.data;
		}
		if (current?.key === key && current.loading) {
			return current.loading;
		}
		const cache: MasterDataCache = {
			key,
			data: current?.key === key ? current.data : { subjects: [], teachers: [], rooms: [], klassen: [] },
			fetchedAt: current?.key === key ? current.fetchedAt : 0,
			retryAfter: current?.key === key ? current.retryAfter : 0,
		};
		this.masterDataCache = cache;
		const loading = this.refreshMasterData(client, session, cache, now);
		cache.loading = loading;
		void loading.then(
			() => {
				if (cache.loading === loading) {
					cache.loading = undefined;
				}
			},
			() => {
				if (cache.loading === loading) {
					cache.loading = undefined;
				}
			},
		);
		return loading;
	}

	private async refreshMasterData(
		client: WebUntisClient,
		session: WebUntisSession,
		cache: MasterDataCache,
		now: Date,
	): Promise<TimetableMasterData> {
		const results = await Promise.allSettled([
			client.getSubjects(session),
			client.getTeachers(session),
			client.getRooms(session),
			client.getKlassen(session),
		]);
		const failed = results.some(result => result.status === "rejected");
		if (failed && cache.fetchedAt > 0) {
			cache.retryAfter = now.getTime() + MASTERDATA_RETRY_MS;
			this.onWarning?.("Master data refresh failed; existing master data is being reused");
			return cache.data;
		}
		const data: TimetableMasterData = {
			subjects: results[0].status === "fulfilled" ? results[0].value : [],
			teachers: results[1].status === "fulfilled" ? results[1].value : [],
			rooms: results[2].status === "fulfilled" ? results[2].value : [],
			klassen: results[3].status === "fulfilled" ? results[3].value : [],
		};
		cache.data = data;
		cache.fetchedAt = now.getTime();
		cache.retryAfter = 0;
		if (failed) {
			this.onWarning?.("Some master data could not be loaded; unavailable lookups remain empty");
		} else {
			this.onInfo?.(
				`Master data loaded: ${data.subjects.length} subjects, ${data.teachers.length} teachers, ${data.rooms.length} rooms, ${data.klassen.length} classes`,
			);
		}
		return data;
	}

	/**
	 *
	 */
	public async testConnection(config: WebUntisConnectionConfig): Promise<ConnectionResult> {
		if (!config.server || !config.schoolName || config.schoolId === null) {
			return { ok: false, code: "SCHOOL_NOT_SELECTED" };
		}
		if (!config.username.trim()) {
			return { ok: false, code: "USERNAME_REQUIRED" };
		}
		if (!config.password) {
			return { ok: false, code: "PASSWORD_REQUIRED" };
		}
		const abortController = new AbortController();
		this.connectionTestAbortControllers.add(abortController);
		try {
			await new WebUntisClient(
				config,
				this.fetchImpl,
				undefined,
				this.onDiagnostic,
				abortController.signal,
			).authenticate(config.username, config.password);
			return { ok: true };
		} catch (error) {
			return { ok: false, code: classifyWebUntisError(error) };
		} finally {
			this.connectionTestAbortControllers.delete(abortController);
		}
	}

	/** Reports only genuine provider rejections of the active saved-session credentials. */
	public getLastLoginRejection(): LoginRejection | undefined {
		return this.loginRejection ? { ...this.loginRejection } : undefined;
	}

	public clearSession(): void {
		for (const abortController of this.connectionTestAbortControllers) {
			abortController.abort();
		}
		this.connectionTestAbortControllers.clear();
		this.sessionGeneration++;
		this.activeCredentialKey = undefined;
		this.loginRejection = undefined;
		this.sessionAbortController?.abort();
		this.sessionAbortController = undefined;
		this.sessionClient = undefined;
		this.session = undefined;
		this.sessionKey = undefined;
		this.sessionLoading = undefined;
		this.masterDataCache = undefined;
	}

	public shutdown(): void {
		this.abortController.abort();
		this.clearSession();
	}
}

export type * from "./WebUntisTypes";
export { WebUntisError };
