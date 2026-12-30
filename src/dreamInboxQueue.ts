/**
 * dreamInboxQueue.ts — Off-vault transactional local queue, cross-process lock,
 * bundled Python sentinel script (`dream_inbox_sentinel.py`), and Architecture C
 * Orchestrator prompt builder for SlideFlow's `Dream_Inbox` Watcher.
 *
 * Architecture C invariants (validated 2026-11-30):
 * - Zero artificial debounce: SlideFlow archives & trashes every Google Drive doc immediately
 *   and appends it as `pending` to `<archiveDir>/_dream_inbox_queue.json` (off-vault).
 * - Strictly on-demand Orchestrator (zero idle Orchestrator): launched ONLY when >= 1 `pending`
 *   doc exists and no Orchestrator is currently alive.
 * - Single root Orchestrator (`Gemini 4 Neon (XHigh)`) delegating ALWAYS to 1 dedicated `self`
 *   subagent per project (reusing existing project subagents via `send_message`, zero
 *   reformulation of Henri's directives — passes the exact local archive path directly).
 * - Reactive background sentinel (`dream_inbox_sentinel.py wait`): polls `_dream_inbox_queue.json`
 *   at 0 LLM tokens, exits immediately (< 1.5s) when a new `pending` doc arrives to wake the
 *   Orchestrator, and exposes an atomic `close` command eliminating shutdown race conditions.
 */

import * as fs from "fs";
import * as path from "path";

export function isPidAlive(pid: number | null | undefined): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		if (err && err.code === "EPERM") {
			return true;
		}
		return false;
	}
}

export const DREAM_INBOX_SENTINEL_VERSION = "2.31.0";
export const DREAM_INBOX_ORCHESTRATOR_MODEL = "Gemini 4 Neon (XHigh)";
export const DREAM_INBOX_QUEUE_FILENAME = "_dream_inbox_queue.json";
export const DREAM_INBOX_SENTINEL_FILENAME = "dream_inbox_sentinel.py";

const LOCK_TIMEOUT_MS = 6_000;
const LOCK_STALE_MS = 15_000;
const LOCK_DEAD_PID_GRACE_MS = 1_000;
const LOCK_UNLINK_MAX_ATTEMPTS = 12;
const SNAPSHOT_READ_MAX_ATTEMPTS = 6;
const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const ORCHESTRATOR_STARTUP_GRACE_MS = 90_000;
const ORCHESTRATOR_WAKE_GRACE_MS = 90_000;
const MAX_RETAINED_FINISHED_ITEMS = 50;

export type DreamInboxQueueItemStatus = "pending" | "assigned" | "done" | "error";

export interface DreamInboxQueueItem {
	id: string;
	fileId: string;
	fileName: string;
	archivedPath: string;
	modifiedTime: string;
	enqueuedAt: string;
	status: DreamInboxQueueItemStatus;
	assignedTo: string | null;
	assignedAt: string | null;
	completedAt: string | null;
	error: string | null;
}

export interface ActiveOrchestratorRecord {
	id: string;
	jobId: string;
	conversationId: string | null;
	backendMode: "hub" | "cli";
	cliPid: number | null;
	sentinelPid: number | null;
	sentinelHeartbeatAt: string | null;
	state: "starting" | "watching" | "waking";
	startedAt: string;
	wokeAt: string | null;
	dispatchedCount: number;
}

export interface ClosedOrchestratorRecord {
	id: string;
	closedAt: string;
	completedIds: string[];
	conversationId?: string | null;
	backendMode?: "hub" | "cli";
}

export interface OrchestratorConversationRecord {
	conversationId: string;
	backendMode: "hub" | "cli";
	model: string;
	updatedAt: string;
	wakeCount: number;
	rotatedReason: string | null;
}

export interface DreamInboxQueueState {
	version: 1;
	activeOrchestrator: ActiveOrchestratorRecord | null;
	lastClosedOrchestrator: ClosedOrchestratorRecord | null;
	lastOrchestratorConversation: OrchestratorConversationRecord | null;
	items: DreamInboxQueueItem[];
}

export function getDreamInboxQueuePath(archiveDir: string): string {
	return path.resolve(path.join(archiveDir, DREAM_INBOX_QUEUE_FILENAME));
}

export function getDreamInboxQueueLockPath(queuePath: string): string {
	return `${queuePath}.lock`;
}

function emptyQueueState(): DreamInboxQueueState {
	return {
		version: 1,
		activeOrchestrator: null,
		lastClosedOrchestrator: null,
		lastOrchestratorConversation: null,
		items: [],
	};
}

function busySleepMs(ms: number): void {
	// Cross-platform short synchronous wait for inter-process lock backoff (15-25 ms)
	try {
		const sab = new SharedArrayBuffer(4);
		Atomics.wait(new Int32Array(sab), 0, 0, ms);
	} catch {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			// fallback busy wait if SharedArrayBuffer is unavailable
		}
	}
}

function unlinkLockWithRetrySync(lockPath: string): void {
	for (let attempt = 1; attempt <= LOCK_UNLINK_MAX_ATTEMPTS; attempt++) {
		try {
			fs.unlinkSync(lockPath);
			return;
		} catch (err: any) {
			if (err?.code === "ENOENT") return;
			if (!TRANSIENT_FS_CODES.has(err?.code) || attempt >= LOCK_UNLINK_MAX_ATTEMPTS) {
				return;
			}
			busySleepMs(Math.min(50, 10 * attempt));
		}
	}
}

function isQueueLockStale(lockPath: string): "vanished" | "stale" | "held" {
	let st: fs.Stats;
	try {
		st = fs.statSync(lockPath);
	} catch (err: any) {
		if (err?.code === "ENOENT") return "vanished";
		if (TRANSIENT_FS_CODES.has(err?.code)) return "held";
		throw err;
	}
	const age = Date.now() - st.mtimeMs;
	if (age > LOCK_STALE_MS) return "stale";
	if (age > LOCK_DEAD_PID_GRACE_MS) {
		try {
			const raw = fs.readFileSync(lockPath, "utf8").trim();
			const pid = Number.parseInt(raw.split(/\s+/)[0] || "", 10);
			if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
				return "stale";
			}
		} catch (err: any) {
			if (err?.code === "ENOENT") return "vanished";
			if (TRANSIENT_FS_CODES.has(err?.code)) return "held";
		}
	}
	return "held";
}

function withQueueLock<T>(queuePath: string, fn: () => T): T {
	const dir = path.dirname(queuePath);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const lockPath = getDreamInboxQueueLockPath(queuePath);
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let fd: number | null = null;

	while (fd === null) {
		try {
			fd = fs.openSync(lockPath, "wx");
		} catch (err: any) {
			const isExist = err?.code === "EEXIST";
			const isTransient = TRANSIENT_FS_CODES.has(err?.code);
			if (!isExist && !isTransient) {
				throw err;
			}
			if (isExist) {
				const lockState = isQueueLockStale(lockPath);
				if (lockState === "vanished") {
					if (Date.now() < deadline) continue;
				} else if (lockState === "stale") {
					try {
						fs.unlinkSync(lockPath);
					} catch (unlinkErr: any) {
						if (unlinkErr?.code !== "ENOENT" && !TRANSIENT_FS_CODES.has(unlinkErr?.code)) {
							throw unlinkErr;
						}
					}
					if (Date.now() < deadline) continue;
				}
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`Timeout (${LOCK_TIMEOUT_MS}ms) en attente du verrou de file Dream_Inbox : ${lockPath}`
				);
			}
			busySleepMs(20);
		}
	}

	// Close the lock fd IMMEDIATELY after stamping PID/timestamp so Windows NTFS does not hold
	// an open handle across `fn()` (prevents STATUS_DELETE_PENDING / EPERM contention).
	try {
		fs.writeSync(fd, `${process.pid} ${Date.now()}`, null, "utf8");
	} finally {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore
		}
	}

	try {
		return fn();
	} finally {
		unlinkLockWithRetrySync(lockPath);
	}
}

function readQueueStateUnlocked(queuePath: string): DreamInboxQueueState {
	if (!fs.existsSync(queuePath)) {
		return emptyQueueState();
	}
	const raw = fs.readFileSync(queuePath, "utf8").trim();
	if (!raw) {
		return emptyQueueState();
	}
	const parsed = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object") {
		throw new Error(`Fichier de file Dream_Inbox corrompu (objet JSON attendu) : ${queuePath}`);
	}
	const rawLastConv =
		parsed.lastOrchestratorConversation && typeof parsed.lastOrchestratorConversation === "object"
			? parsed.lastOrchestratorConversation
			: null;
	const lastOrchestratorConversation: OrchestratorConversationRecord | null =
		rawLastConv && typeof rawLastConv.conversationId === "string" && rawLastConv.conversationId.trim()
			? {
					conversationId: rawLastConv.conversationId.trim(),
					backendMode: rawLastConv.backendMode === "cli" ? "cli" : "hub",
					model: typeof rawLastConv.model === "string" ? rawLastConv.model.trim() : "",
					updatedAt: typeof rawLastConv.updatedAt === "string" ? rawLastConv.updatedAt : "",
					wakeCount:
						typeof rawLastConv.wakeCount === "number" &&
						Number.isFinite(rawLastConv.wakeCount) &&
						rawLastConv.wakeCount >= 1
							? Math.round(rawLastConv.wakeCount)
							: 1,
					rotatedReason:
						typeof rawLastConv.rotatedReason === "string" && rawLastConv.rotatedReason.trim()
							? rawLastConv.rotatedReason.trim()
							: null,
				}
			: null;
	return {
		version: 1,
		activeOrchestrator:
			parsed.activeOrchestrator && typeof parsed.activeOrchestrator === "object"
				? parsed.activeOrchestrator
				: null,
		lastClosedOrchestrator:
			parsed.lastClosedOrchestrator && typeof parsed.lastClosedOrchestrator === "object"
				? parsed.lastClosedOrchestrator
				: null,
		lastOrchestratorConversation,
		items: Array.isArray(parsed.items) ? parsed.items : [],
	};
}

function pruneFinishedItems(items: DreamInboxQueueItem[]): DreamInboxQueueItem[] {
	const active: DreamInboxQueueItem[] = [];
	const finished: DreamInboxQueueItem[] = [];
	for (const item of items) {
		if (item.status === "pending" || item.status === "assigned") {
			active.push(item);
		} else {
			finished.push(item);
		}
	}
	if (finished.length > MAX_RETAINED_FINISHED_ITEMS) {
		finished.sort((a, b) => {
			const ta = new Date(a.completedAt || a.enqueuedAt).getTime() || 0;
			const tb = new Date(b.completedAt || b.enqueuedAt).getTime() || 0;
			return tb - ta;
		});
		finished.length = MAX_RETAINED_FINISHED_ITEMS;
	}
	return [...active, ...finished];
}

function writeQueueStateUnlocked(queuePath: string, state: DreamInboxQueueState): void {
	const dir = path.dirname(queuePath);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const normalized: DreamInboxQueueState = {
		version: 1,
		activeOrchestrator: state.activeOrchestrator,
		lastClosedOrchestrator: state.lastClosedOrchestrator,
		lastOrchestratorConversation: state.lastOrchestratorConversation,
		items: pruneFinishedItems(state.items),
	};
	const tmpPath = `${queuePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), "utf8");

	let lastErr: any = null;
	for (let attempt = 0; attempt < 6; attempt++) {
		try {
			fs.renameSync(tmpPath, queuePath);
			return;
		} catch (err: any) {
			lastErr = err;
			if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
				busySleepMs(25);
				continue;
			}
			break;
		}
	}
	try {
		if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
	} catch {
		// ignore
	}
	throw lastErr || new Error(`Échec écriture atomique de la file Dream_Inbox : ${queuePath}`);
}

/**
 * Lock-free atomic snapshot read (both TS & Python writers replace `_dream_inbox_queue.json`
 * atomically via `.tmp` + rename), avoiding unnecessary `.lock` contention on every 2.5s poll
 * and UI render while retrying briefly on transient Windows rename handles.
 */
export function readDreamInboxQueueSnapshot(archiveDir: string): DreamInboxQueueState {
	const queuePath = getDreamInboxQueuePath(archiveDir);
	if (!fs.existsSync(queuePath)) {
		return emptyQueueState();
	}
	let lastErr: any = null;
	for (let attempt = 1; attempt <= SNAPSHOT_READ_MAX_ATTEMPTS; attempt++) {
		try {
			return readQueueStateUnlocked(queuePath);
		} catch (err: any) {
			if (err?.code === "ENOENT") {
				return emptyQueueState();
			}
			const transient = err instanceof SyntaxError || TRANSIENT_FS_CODES.has(err?.code);
			if (!transient || attempt >= SNAPSHOT_READ_MAX_ATTEMPTS) {
				throw err;
			}
			lastErr = err;
			busySleepMs(Math.min(80, 20 * attempt));
		}
	}
	throw lastErr || new Error(`Lecture snapshot file Dream_Inbox impossible : ${queuePath}`);
}

export function enqueueDreamInboxDocument(
	archiveDir: string,
	input: {
		fileId: string;
		fileName: string;
		archivedPath: string;
		modifiedTime: string;
	}
): { item: DreamInboxQueueItem; deduplicated: boolean; state: DreamInboxQueueState } {
	const queuePath = getDreamInboxQueuePath(archiveDir);
	const resolvedArchive = path.resolve(input.archivedPath);
	return withQueueLock(queuePath, () => {
		const state = readQueueStateUnlocked(queuePath);
		const existing = state.items.find(
			(it) =>
				(it.status === "pending" || it.status === "assigned") &&
				it.fileId === input.fileId &&
				path.resolve(it.archivedPath).toLowerCase() === resolvedArchive.toLowerCase()
		);
		if (existing) {
			return { item: existing, deduplicated: true, state };
		}

		const item: DreamInboxQueueItem = {
			id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
			fileId: input.fileId,
			fileName: input.fileName,
			archivedPath: resolvedArchive,
			modifiedTime: input.modifiedTime || new Date().toISOString(),
			enqueuedAt: new Date().toISOString(),
			status: "pending",
			assignedTo: null,
			assignedAt: null,
			completedAt: null,
			error: null,
		};
		state.items.push(item);
		writeQueueStateUnlocked(queuePath, state);
		return { item, deduplicated: false, state };
	});
}

/**
 * Evaluates strictly whether an `ActiveOrchestratorRecord` is still expecting wakeups
 * (alive sentinel OS PID, alive CLI PID, or within startup/wake grace window).
 */
export function isOrchestratorRecordExpectingWakeup(
	rec: ActiveOrchestratorRecord | null | undefined,
	nowMs: number = Date.now()
): boolean {
	if (!rec) return false;
	if (rec.sentinelPid && isPidAlive(rec.sentinelPid)) {
		return true;
	}
	if (rec.backendMode === "cli" && rec.cliPid && isPidAlive(rec.cliPid)) {
		return true;
	}
	if (rec.state === "starting") {
		const startedMs = new Date(rec.startedAt).getTime();
		if (!isNaN(startedMs) && nowMs - startedMs < ORCHESTRATOR_STARTUP_GRACE_MS) {
			return true;
		}
	}
	if (rec.state === "waking" && rec.wokeAt) {
		const wokeMs = new Date(rec.wokeAt).getTime();
		if (!isNaN(wokeMs) && nowMs - wokeMs < ORCHESTRATOR_WAKE_GRACE_MS) {
			return true;
		}
	}
	// If sentinel exited unexpectedly (e.g. transient crash) while activeOrchestrator is still
	// registered (not cleared by `close`), preserve the exact same wake grace window from its last
	// heartbeat so Antigravity can wake the Orchestrator to relaunch `wait` or close cleanly.
	if (rec.state === "watching" && rec.sentinelHeartbeatAt) {
		const hbMs = new Date(rec.sentinelHeartbeatAt).getTime();
		if (!isNaN(hbMs) && nowMs - hbMs < ORCHESTRATOR_WAKE_GRACE_MS) {
			return true;
		}
	}
	return false;
}

/**
 * Used by `monitorHubConversation` (`shouldStayAliveWhileIdle`): returns true ONLY while
 * this exact orchestrator is still registered as active and waiting on its sentinel / subagents.
 * On transient FS/read errors, fails safe (`true`) so a brief NTFS glitch never falsely kills
 * an active Orchestrator.
 */
export function isOrchestratorExpectingWakeup(
	archiveDir: string,
	orchestratorId: string
): boolean {
	if (!orchestratorId) return false;
	try {
		const state = readDreamInboxQueueSnapshot(archiveDir);
		const rec = state.activeOrchestrator;
		if (!rec || rec.id !== orchestratorId) {
			return false;
		}
		return isOrchestratorRecordExpectingWakeup(rec);
	} catch (err) {
		console.warn(
			"[SlideFlow DreamInboxQueue] Transient error checking orchestrator wakeup state (keeping alive):",
			err
		);
		return true;
	}
}

/**
 * Atomically inspects the queue to either report an already-live Orchestrator or claim all
 * currently `pending` documents for a brand-new Orchestrator (zero idle Orchestrator when empty).
 */
export function claimPendingForNewOrchestrator(
	archiveDir: string,
	params: {
		orchestratorId: string;
		jobId: string;
		backendMode: "hub" | "cli";
		allowClaimEvenIfExisting?: boolean;
	}
): {
	action: "claimed" | "already_active" | "empty";
	activeOrchestrator: ActiveOrchestratorRecord | null;
	claimedItems: DreamInboxQueueItem[];
	pendingCount: number;
} {
	const queuePath = getDreamInboxQueuePath(archiveDir);
	return withQueueLock(queuePath, () => {
		const state = readQueueStateUnlocked(queuePath);
		const pending = state.items.filter((it) => it.status === "pending");

		if (
			!params.allowClaimEvenIfExisting &&
			state.activeOrchestrator &&
			isOrchestratorRecordExpectingWakeup(state.activeOrchestrator)
		) {
			return {
				action: "already_active",
				activeOrchestrator: state.activeOrchestrator,
				claimedItems: [],
				pendingCount: pending.length,
			};
		}

		if (pending.length === 0) {
			return {
				action: "empty",
				activeOrchestrator: state.activeOrchestrator,
				claimedItems: [],
				pendingCount: 0,
			};
		}

		const nowIso = new Date().toISOString();
		for (const item of pending) {
			item.status = "assigned";
			item.assignedTo = params.orchestratorId;
			item.assignedAt = nowIso;
			item.error = null;
		}

		const orch: ActiveOrchestratorRecord = {
			id: params.orchestratorId,
			jobId: params.jobId,
			conversationId: null,
			backendMode: params.backendMode,
			cliPid: null,
			sentinelPid: null,
			sentinelHeartbeatAt: null,
			state: "starting",
			startedAt: nowIso,
			wokeAt: null,
			dispatchedCount: pending.length,
		};
		state.activeOrchestrator = orch;
		writeQueueStateUnlocked(queuePath, state);

		return {
			action: "claimed",
			activeOrchestrator: orch,
			claimedItems: pending.map((p) => ({ ...p })),
			pendingCount: 0,
		};
	});
}

export function updateActiveOrchestratorMetadata(
	archiveDir: string,
	orchestratorId: string,
	patch: Partial<Pick<ActiveOrchestratorRecord, "conversationId" | "cliPid" | "backendMode" | "jobId">>
): void {
	const queuePath = getDreamInboxQueuePath(archiveDir);
	withQueueLock(queuePath, () => {
		const state = readQueueStateUnlocked(queuePath);
		if (!state.activeOrchestrator || state.activeOrchestrator.id !== orchestratorId) {
			return;
		}
		Object.assign(state.activeOrchestrator, patch);
		writeQueueStateUnlocked(queuePath, state);
	});
}

/**
 * Persists the latest Dream_Inbox Orchestrator conversation handle locally (per-PC off-vault queue)
 * so subsequent wake-ups can automatically resume the same conversation + project subagents while
 * it stays within Antigravity's empirical context limits.
 */
export function recordOrchestratorConversation(
	archiveDir: string,
	record: OrchestratorConversationRecord
): void {
	const convId = (record.conversationId || "").trim();
	if (!convId) return;
	const queuePath = getDreamInboxQueuePath(archiveDir);
	withQueueLock(queuePath, () => {
		const state = readQueueStateUnlocked(queuePath);
		state.lastOrchestratorConversation = {
			conversationId: convId,
			backendMode: record.backendMode === "cli" ? "cli" : "hub",
			model: (record.model || DREAM_INBOX_ORCHESTRATOR_MODEL).trim(),
			updatedAt: record.updatedAt || new Date().toISOString(),
			wakeCount: Math.max(1, Math.round(record.wakeCount || 1)),
			rotatedReason: record.rotatedReason ? record.rotatedReason.trim() : null,
		};
		writeQueueStateUnlocked(queuePath, state);
	});
}

/**
 * Rolls back a failed Orchestrator launch BEFORE the conversation started:
 * reverts its claimed items back to `pending` and clears `activeOrchestrator`.
 */
export function rollbackOrchestratorLaunch(
	archiveDir: string,
	orchestratorId: string,
	itemIds: string[]
): void {
	const queuePath = getDreamInboxQueuePath(archiveDir);
	const idSet = new Set(itemIds);
	withQueueLock(queuePath, () => {
		const state = readQueueStateUnlocked(queuePath);
		for (const item of state.items) {
			if (idSet.has(item.id) && item.status === "assigned" && item.assignedTo === orchestratorId) {
				item.status = "pending";
				item.assignedTo = null;
				item.assignedAt = null;
			}
		}
		if (state.activeOrchestrator && state.activeOrchestrator.id === orchestratorId) {
			state.activeOrchestrator = null;
		}
		writeQueueStateUnlocked(queuePath, state);
	});
}

/**
 * Releases `activeOrchestrator` after SlideFlow observes the Orchestrator finished or crashed.
 * Never touches `pending` items (they will immediately trigger a fresh Orchestrator!).
 */
export function finalizeOrchestratorInQueue(
	archiveDir: string,
	orchestratorId: string,
	exitCode: number,
	errorSummary?: string | null
): { pendingCount: number } {
	const queuePath = getDreamInboxQueuePath(archiveDir);
	return withQueueLock(queuePath, () => {
		const state = readQueueStateUnlocked(queuePath);
		const nowIso = new Date().toISOString();
		const completedIds: string[] = [];

		for (const item of state.items) {
			if (item.assignedTo === orchestratorId && item.status === "assigned") {
				item.status = exitCode === 0 ? "done" : "error";
				item.completedAt = nowIso;
				item.error = exitCode === 0 ? null : errorSummary || `Orchestrateur arrêté (code ${exitCode})`;
				completedIds.push(item.id);
			}
		}

		if (state.activeOrchestrator && state.activeOrchestrator.id === orchestratorId) {
			const closingConvId = state.activeOrchestrator.conversationId || null;
			const closingBackend = state.activeOrchestrator.backendMode || "hub";
			state.activeOrchestrator = null;
			state.lastClosedOrchestrator = {
				id: orchestratorId,
				closedAt: nowIso,
				completedIds,
				conversationId: closingConvId,
				backendMode: closingBackend,
			};
			if (closingConvId && !state.lastOrchestratorConversation) {
				state.lastOrchestratorConversation = {
					conversationId: closingConvId,
					backendMode: closingBackend,
					model: DREAM_INBOX_ORCHESTRATOR_MODEL,
					updatedAt: nowIso,
					wakeCount: 1,
					rotatedReason: null,
				};
			}
		}

		writeQueueStateUnlocked(queuePath, state);
		const pendingCount = state.items.filter((it) => it.status === "pending").length;
		return { pendingCount };
	});
}

/**
 * Materializes `.obsidian/plugins/slideflow/dream_inbox_sentinel.py` (self-contained,
 * zero external dependency, auto-updated when plugin version bumps).
 */
export function ensureDreamInboxSentinelScript(pluginDirAbs: string): string {
	if (!pluginDirAbs) {
		throw new Error("Chemin du dossier plugin SlideFlow introuvable pour dream_inbox_sentinel.py.");
	}
	if (!fs.existsSync(pluginDirAbs)) {
		fs.mkdirSync(pluginDirAbs, { recursive: true });
	}
	const scriptPath = path.join(pluginDirAbs, DREAM_INBOX_SENTINEL_FILENAME);
	const expectedMarker = `# SLIDEFLOW_SENTINEL_VERSION=${DREAM_INBOX_SENTINEL_VERSION}`;

	let needsWrite = true;
	if (fs.existsSync(scriptPath)) {
		try {
			const head = fs.readFileSync(scriptPath, "utf8").slice(0, 300);
			if (head.includes(expectedMarker)) {
				needsWrite = false;
			}
		} catch {
			needsWrite = true;
		}
	}

	if (needsWrite) {
		fs.writeFileSync(scriptPath, DREAM_INBOX_SENTINEL_SCRIPT, "utf8");
	}
	return path.resolve(scriptPath);
}

function formatDreamInboxDocLines(docs: DreamInboxQueueItem[]): string {
	return docs
		.map(
			(doc, idx) =>
				`${idx + 1}. \`${doc.fileName}\` (queue_id: \`${doc.id}\`, drive_id: \`${doc.fileId}\`) -> Archive locale exacte : ${doc.archivedPath}`
		)
		.join("\n");
}

function buildDreamInboxSubagentPaths(vaultPath: string): {
	resolvedVaultPath: string;
	oneShotSkillPath: string;
	projectMemoryCliPath: string;
} {
	const resolvedVaultPath = (vaultPath || "").trim();
	if (!resolvedVaultPath) {
		throw new Error("vaultPath requis pour construire le prompt de l'Orchestrateur Dream_Inbox.");
	}
	return {
		resolvedVaultPath,
		oneShotSkillPath: path.join(resolvedVaultPath, "_agents", "skills", "one-shot", "SKILL.md"),
		projectMemoryCliPath: path.join(
			resolvedVaultPath,
			"_agents",
			"scripts-for-skills",
			"project_memory_cli.py"
		),
	};
}

function buildSubagentContextCheckCmdTemplate(
	sentinelScriptPath: string,
	subagentMaxTurns?: number
): string {
	const maxTurnsArg =
		typeof subagentMaxTurns === "number" && Number.isFinite(subagentMaxTurns) && subagentMaxTurns > 0
			? ` --max-turns ${Math.round(subagentMaxTurns)}`
			: "";
	return `python "${sentinelScriptPath}" check-subagents --ids "<convId1>,<convId2>"${maxTurnsArg}`;
}

/**
 * Builds the strict Architecture C Orchestrator prompt (zero reformulation, always 1 `self`
 * subagent per project, mandatory subagent context check before reuse, background sentinel `wait`,
 * and atomic `close` on shutdown).
 */
export function buildDreamInboxOrchestratorPrompt(params: {
	orchestratorId: string;
	queuePath: string;
	sentinelScriptPath: string;
	vaultPath: string;
	initialDocs: DreamInboxQueueItem[];
	subagentMaxTurns?: number;
	rotatedReason?: string | null;
}): string {
	const {
		orchestratorId,
		queuePath,
		sentinelScriptPath,
		vaultPath,
		initialDocs,
		subagentMaxTurns,
		rotatedReason,
	} = params;
	const { resolvedVaultPath, oneShotSkillPath, projectMemoryCliPath } =
		buildDreamInboxSubagentPaths(vaultPath);
	const waitCmd = `python "${sentinelScriptPath}" wait --queue "${queuePath}" --orchestrator-id "${orchestratorId}"`;
	const closeCmd = `python "${sentinelScriptPath}" close --queue "${queuePath}" --orchestrator-id "${orchestratorId}"`;
	const checkSubagentsCmd = buildSubagentContextCheckCmdTemplate(
		sentinelScriptPath,
		subagentMaxTurns
	);
	const initialDocLines = formatDreamInboxDocLines(initialDocs);

	const headerLines = [
		"Tu es l'**Orchestrateur Unique Dream_Inbox** lancé à la demande par SlideFlow (Architecture C anti-concurrence).",
		"Tu ne réalises **JAMAIS** toi-même le travail métier des projets : ton unique rôle est de router chaque document local vers **un unique sous-agent `self` par projet** sans reformuler les consignes d'Henri, de vérifier la taille du contexte de tes sous-agents avant réutilisation (sans lire leurs transcripts), de maintenir la **commande sentinelle** en arrière-plan tant que des sous-agents travaillent, et de te clore atomiquement dès que tous les sous-agents ont fini et que la file locale est vide.",
	];
	if (rotatedReason && rotatedReason.trim()) {
		headerLines.push(
			"",
			`🆕 **Nouvelle conversation Orchestrateur démarrée automatiquement par SlideFlow** (rotation du fil précédent : ${rotatedReason.trim()}).`
		);
	}

	return [
		...headerLines,
		"",
		"## Paramètres de session",
		`- Orchestrator ID : \`${orchestratorId}\``,
		`- Coffre Obsidian : ${resolvedVaultPath}`,
		`- File locale JSON : ${queuePath}`,
		`- Commande de contrôle du contexte des sous-agents (sans lire leurs transcripts) :`,
		"```powershell",
		checkSubagentsCmd,
		"```",
		`- Commande sentinelle (attente de nouveaux documents) :`,
		"```powershell",
		waitCmd,
		"```",
		`- Commande de clôture atomique (vérification ultime + libération du verrou) :`,
		"```powershell",
		closeCmd,
		"```",
		"",
		"## Document(s) initiaux déjà réclamés pour ce démarrage",
		initialDocLines,
		"",
		"## Protocole impératif (à respecter strictement)",
		"",
		"### 1. Routage initial, contrôle contexte sous-agents & règle « 1 projet = 1 sous-agent `self`, zéro reformulation »",
		"1. Lis chaque fichier archive local ci-dessus via `read_file` **uniquement** pour identifier le ou les projets cibles (ne fais aucune exploration lourde de code ou de notes).",
		"2. Tiens en mémoire ta table `projet -> { conversationId, busy: true/false }`.",
		"3. **Avant d'envoyer un `send_message` à un ou plusieurs sous-agents déjà ouverts** (sur relance, réveil sentinelle ou clôture tardive) : exécute **obligatoirement** la commande `check-subagents` en mode synchrone (`WaitMsBeforeAsync: 5000`) avec leurs `conversationId` — **ne lis JAMAIS leurs transcripts** :",
		"   - Si le script renvoie `\"action\": \"REUSE\"` (cas normal) : réutilise le sous-agent existant via `send_message(Recipient=<conversationId>, Message=...)` et marque-le `busy: true` (si `send_message` échoue parce que le sous-agent n'est plus joignable, relance immédiatement un nouveau sous-agent `self` avec `Model: \"inherit\"`).",
		"   - Si le script renvoie `\"action\": \"ROTATE\"` (cas exceptionnel où le sous-agent dépasse sa capacité maximale de contexte) : **n'envoie pas de `send_message` à ce sous-agent saturé** ; lance un **nouveau** sous-agent dédié via `invoke_subagent` (`TypeName: \"self\"`, `Model: \"inherit\"`, `Role: \"One-Shot <NomProjet>\"`) avec la formule initiale `/one-shot` ci-dessous et remplace son `conversationId` dans ta table (inutile de tuer l'ancien sous-agent inactif).",
		"4. Pour **chaque projet cible** (même s'il n'y a qu'un seul document et un seul projet) :",
		"   - **Nouveau projet (ou sous-agent recyclé `ROTATE`)** : lance un sous-agent dédié via `invoke_subagent` avec `TypeName: \"self\"`, `Model: \"inherit\"`, `Role: \"One-Shot <NomProjet>\"` — **`Model: \"inherit\"` est STRICTEMENT OBLIGATOIRE** (interdiction absolue de `flash`, `flash_lite`, `pro` ou d'omettre `Model`, afin que chaque sous-agent hérite exactement de `Gemini 4 Neon (XHigh)`).",
		"   - **Projet déjà ouvert et validé `REUSE` par `check-subagents`** (en cours ou au repos) : envoie-lui directement le nouveau document via `send_message(Recipient=<conversationId>, Message=...)` et marque-le `busy: true`.",
		"   - **Idée, réflexion personnelle, note de lecture ou note de réunion hors projet actif existant (Règle Zéro-Perte)** : ne l'ignore **JAMAIS** et ne crée pas de faux `#project` — si elle se rattache à un projet existant, route-la vers ce projet ; si elle est transversale ou hors projet actif, route-la vers un sous-agent dédié `self` (`Model: \"inherit\"`, `Role: \"One-Shot Classement Idées & Notes\"`, ou réutilise-le après `check-subagents`) en lui demandant de la sauvegarder et de la classer proprement au bon endroit dans `notes/` (bon ensemble de notes thématiques ou fichier de réunion, avec le **verbatim exact d'Henri**, son **contexte complet** et les liens `[[...]]` pertinents, sans `#project`/`#todo`, sans aucun mécanisme de résurgence côté Antigravity et sans appel `project_memory_cli.py feedback` si aucun `#project` n'est modifié).",
		"5. **Interdiction absolue de reformuler les consignes d'Henri** (pour éviter toute déviation) : transmets au sous-agent **uniquement** le chemin absolu exact du fichier archive local et cette formule minimale :",
		"   - Pour un `invoke_subagent` initial (ou un nouveau sous-agent lancé après `ROTATE`) :",
		`     > Applique intégralement le skill \`/one-shot\` (\`${oneShotSkillPath}\`) en totale autonomie pour le projet **<NomProjet>** dans ta posture de **spectateur des conversations Gemini et d'ouvrier de fond** (exécuter tout le travail local/Obsidian/fichiers que Gemini ne peut pas faire, et garder tout brouillon strictement fidèle aux seuls points validés par Henri sans rien inventer). Consulte intégralement le fichier local \`<archivedPath>\` (déjà archivé hors coffre et retiré de Google Drive par SlideFlow : aucune action Drive requise) et traite toute la partie qui concerne uniquement ton projet **<NomProjet>** : (1) exécute les demandes et conserve les citations verbatim exactes d'Henri avec cette archive locale comme source primaire ; (2) mets **obligatoirement** à jour les notes Obsidian concernées (Note Maîtresse, sous-notes, fiche partagée \`/briefing\` si existante, et section \`## 🚀 Quelles Sont les Prochaines Étapes ?\` en \`- [ ] 🚨 / ⚠️ / 🔵\`) — les nouvelles diffs positives s'accumulent automatiquement dans \`_agents/Oral Positive Diffs.md\` et la validation orale \`[DIFF_VALIDATIONS]\` est déjà traitée de façon déterministe par le Watcher SlideFlow (ne jamais écraser ni vider \`_agents/Oral Positive Diffs.md\`) ; (3) exécute **obligatoirement** la clôture Project Memory \`python "${projectMemoryCliPath}" feedback "<NomProjet>" <action> --transcript auto --keep-diff\` en choisissant \`<action>\` selon le feedback explicitement indiqué par Henri dans le document (\`à l'aise\` -> \`less-often\`, \`ok\` -> \`ok\`, \`stressé\`/\`urgence\` -> \`more-often\`/\`emergency\`, \`terminé\` -> \`finished\`) ou, à défaut, par évaluation lucide et objective de la marge calendaire et des blocages selon \`one-shot/SKILL.md\` et \`project-memory/SKILL.md\` (si la note cible est archivée \`#done\`, clôturer le projet actif parent pertinent et le préciser). Ne traite pas les parties destinées à d'autres projets, ne pose aucune question (\`ask_question\` banni), et si tu invoques exceptionnellement un sous-agent de réflexion/code, utilise impérativement \`Model: "inherit"\` (jamais \`flash\`, \`flash_lite\` ni \`pro\`).`,
		"   - Pour un `send_message` de suivi sur un sous-agent existant (`REUSE`) :",
		`     > Nouveau document Dream_Inbox arrivé pour ton projet **<NomProjet>** : \`<archivedPath>\` (déjà archivé hors coffre et retiré de Google Drive par SlideFlow). Consulte intégralement ce fichier local et traite toute la partie qui concerne uniquement ton projet **<NomProjet>** en mode \`/one-shot\` dans ta posture de **spectateur des conversations Gemini et d'ouvrier de fond** (travail local/Obsidian/fichiers que Gemini ne peut pas faire, brouillons strictement fidèles aux seuls points validés par Henri sans rien inventer) : citations verbatim avec l'archive locale comme source primaire sans reformulation, mise à jour **obligatoire** des notes Obsidian concernées (Note Maîtresse, sous-notes, roadmap \`- [ ]\`), zéro édition/vidage manuel de \`_agents/Oral Positive Diffs.md\` (géré par hooks + Watcher déterministe \`[DIFF_VALIDATIONS]\`), et nouvelle clôture **obligatoire** \`python "${projectMemoryCliPath}" feedback "<NomProjet>" <action> --transcript auto --keep-diff\` (le watermark \`last_step\` dédoublonne automatiquement les tours précédents ; choisir \`<action>\` selon le feedback d'Henri ou l'évaluation objective de marge/friction).`,
		"",
		"### 2. Lancement immédiat de la commande sentinelle en arrière-plan",
		"1. **Aussitôt après** avoir lancé ou notifié tes sous-agents, lance la commande sentinelle via `run_command` avec **`WaitMsBeforeAsync: 500`**, **`IsDaemon: false`** et `toolSummary: \"Dream_Inbox sentinel wait\"` :",
		"   ```powershell",
		`   ${waitCmd}`,
		"   ```",
		"2. Mémorise le `TaskId` retourné si la commande passe en arrière-plan.",
		"3. Si la commande `wait` termine immédiatement (avant 500 ms) avec `\"status\": \"NEW_DOCUMENTS\"`, traite et route immédiatement ces nouveaux documents vers leurs sous-agents projet (en contrôlant d'abord le contexte via `check-subagents` pour tout sous-agent existant), puis **relance aussitôt la commande `wait`**.",
		"4. Dès que tes sous-agents travaillent et que la sentinelle `wait` tourne en arrière-plan, **arrête d'appeler des outils (termine ton tour)** afin de dormir à 0 token jusqu'au prochain réveil réactif d'Antigravity.",
		"",
		"### 3. Gestion des réveils réactifs",
		"- **Réveil par la sentinelle (`\"status\": \"NEW_DOCUMENTS\"`)** : lis chaque nouveau fichier archive listé dans `documents[].archivedPath`, contrôle systématiquement le contexte des sous-agents déjà ouverts ciblés via `check-subagents` (sans lire leurs transcripts), route chaque projet vers son sous-agent dédié (`send_message` si `REUSE`, sinon nouveau `invoke_subagent` avec `TypeName: \"self\"` et `Model: \"inherit\"` obligatoire — jamais `flash`, `flash_lite` ni `pro` — toujours sans reformuler), **relance immédiatement la commande sentinelle `wait`**, puis termine ton tour.",
		"- **Réveil par la sentinelle (`\"status\": \"HEARTBEAT_TIMEOUT\"`)** : vérifie s'il reste au moins un sous-agent `busy` (et contrôle au besoin via `manage_subagents(Action=\"list\")`). Si au moins un sous-agent travaille encore, **relance immédiatement la commande `wait`** et termine ton tour ; sinon passe à l'étape 4 (Clôture propre).",
		"- **Réveil par la fin d'un sous-agent projet** : marque ce projet `busy: false` (ne tue pas le sous-agent afin de pouvoir le réutiliser par `send_message` lors d'un prochain document ou d'une reprise de l'Orchestrateur) et note son bilan.",
		"  - S'il reste **au moins un autre sous-agent `busy`** : vérifie que la sentinelle tourne toujours (relance `wait` seulement si elle n'est plus active) et termine ton tour.",
		"  - Si c'était le **DERNIER sous-agent `busy`** (tous les sous-agents ont terminé) : passe immédiatement à l'étape 4 (Clôture propre).",
		"",
		"### 4. Clôture atomique anti-collision (quand tous les sous-agents ont fini)",
		"1. Arrête la commande sentinelle en arrière-plan si elle tourne encore via `manage_task(Action=\"kill\", TaskId=\"<sentinelTaskId>\")`.",
		"2. Exécute **obligatoirement** la commande de clôture atomique en mode synchrone (`WaitMsBeforeAsync: 5000`) :",
		"   ```powershell",
		`   ${closeCmd}`,
		"   ```",
		"3. Lis sa sortie JSON :",
		"   - Si `\"status\": \"NEW_DOCUMENTS\"` : un document est arrivé à la dernière seconde ! **Ne te clos pas** : contrôle les sous-agents existants ciblés via `check-subagents`, route ces documents (`send_message` si `REUSE`, sinon `invoke_subagent` avec `TypeName: \"self\"` et `Model: \"inherit\"` obligatoire), relance `wait`, et poursuis.",
		"   - Si `\"status\": \"CLOSED_CLEAN\"` : tout est traité et la file est vide. Affiche un récapitulatif ultra-concis listant uniquement les documents traités, les sous-agents projet utilisés et les tâches `- [ ]` remontées par les sous-agents, puis arrête-toi proprement.",
	].join("\n");
}

/**
 * Builds the concise follow-up wake-up prompt sent via `agentapi send-message` (or `agy --conversation`)
 * when SlideFlow automatically resumes an existing idle Dream_Inbox Orchestrator conversation.
 * Supplies the fresh cycle's `orchestratorId`, updated `wait`/`close` commands, and mandatory
 * `check-subagents` check before reusing any existing project subagent.
 */
export function buildDreamInboxOrchestratorResumePrompt(params: {
	orchestratorId: string;
	queuePath: string;
	sentinelScriptPath: string;
	vaultPath: string;
	initialDocs: DreamInboxQueueItem[];
	wakeCount: number;
	reuseSummary: string;
	subagentMaxTurns?: number;
}): string {
	const {
		orchestratorId,
		queuePath,
		sentinelScriptPath,
		vaultPath,
		initialDocs,
		wakeCount,
		reuseSummary,
		subagentMaxTurns,
	} = params;
	const { oneShotSkillPath, projectMemoryCliPath } =
		buildDreamInboxSubagentPaths(vaultPath);
	const waitCmd = `python "${sentinelScriptPath}" wait --queue "${queuePath}" --orchestrator-id "${orchestratorId}"`;
	const closeCmd = `python "${sentinelScriptPath}" close --queue "${queuePath}" --orchestrator-id "${orchestratorId}"`;
	const checkSubagentsCmd = buildSubagentContextCheckCmdTemplate(
		sentinelScriptPath,
		subagentMaxTurns
	);
	const docLines = formatDreamInboxDocLines(initialDocs);

	return [
		`🔄 **Reprise automatique de l'Orchestrateur Dream_Inbox par SlideFlow** (cycle #${wakeCount} sur ce fil · ${reuseSummary}).`,
		"Ton contexte d'orchestration et ta table des sous-agents projet précédents sont conservés. **ATTENTION** : ce nouveau cycle utilise un nouvel `orchestratorId` — utilise **impérativement** les nouvelles commandes `wait` et `close` ci-dessous.",
		"",
		"## Nouveaux paramètres de ce cycle",
		`- Nouvel Orchestrator ID : \`${orchestratorId}\``,
		`- Contrôle obligatoire du contexte des sous-agents existants (avant tout \`send_message\`, sans lire leurs transcripts) :`,
		"```powershell",
		checkSubagentsCmd,
		"```",
		`- Nouvelle commande sentinelle (\`WaitMsBeforeAsync: 500\`, \`IsDaemon: false\`) :`,
		"```powershell",
		waitCmd,
		"```",
		`- Nouvelle commande de clôture atomique (\`WaitMsBeforeAsync: 5000\`) :`,
		"```powershell",
		closeCmd,
		"```",
		"",
		"## Nouveau(x) document(s) Dream_Inbox réclamé(s) pour ce cycle",
		docLines,
		"",
		"## Actions immédiates",
		"1. Lis uniquement les nouveaux fichiers archive ci-dessus via `read_file` pour identifier les projets cibles (ainsi que toute idée, réflexion personnelle, note de lecture ou note de réunion hors projet existant — ne **JAMAIS** la perdre : la router vers le projet rattaché ou vers un sous-agent dédié `self` `Model: \"inherit\"` `Role: \"One-Shot Classement Idées & Notes\"` qui la sauvegarde et la classe proprement au bon endroit dans `notes/` avec verbatim exact, contexte complet et liens `[[...]]` pertinents, sans faux `#project`, sans résurgence côté Antigravity ni appel `project_memory_cli.py feedback` si aucun `#project` n'est touché).",
		"2. Pour chaque projet ciblé disposant déjà d'un sous-agent dans ta table (au besoin vérifie les sous-agents vivants via `manage_subagents(Action=\"list\")`), exécute **obligatoirement** `check-subagents --ids \"...\"` en mode synchrone (`WaitMsBeforeAsync: 5000`) sans lire leurs transcripts :",
		"   - Si `\"action\": \"REUSE\"` : envoie le nouveau document au sous-agent existant via `send_message(Recipient=<conversationId>, Message=...)` avec cette formule minimale (sans reformuler) et marque-le `busy: true` (en cas d'erreur `send_message`, lance immédiatement un nouveau sous-agent `self` avec `Model: \"inherit\"`) :",
		`     > Nouveau document Dream_Inbox arrivé pour ton projet **<NomProjet>** : \`<archivedPath>\` (déjà archivé hors coffre et retiré de Google Drive par SlideFlow). Consulte intégralement ce fichier local et traite toute la partie qui concerne uniquement ton projet **<NomProjet>** en mode \`/one-shot\` dans ta posture de **spectateur des conversations Gemini et d'ouvrier de fond** (travail local/Obsidian/fichiers que Gemini ne peut pas faire, brouillons strictement fidèles aux seuls points validés par Henri sans rien inventer) : citations verbatim avec l'archive locale comme source primaire sans reformulation, mise à jour **obligatoire** des notes Obsidian concernées (Note Maîtresse, sous-notes, roadmap \`- [ ]\`), zéro édition/vidage manuel de \`_agents/Oral Positive Diffs.md\` (géré par hooks + Watcher déterministe \`[DIFF_VALIDATIONS]\`), et nouvelle clôture **obligatoire** \`python "${projectMemoryCliPath}" feedback "<NomProjet>" <action> --transcript auto --keep-diff\` (le watermark \`last_step\` dédoublonne automatiquement les tours précédents ; choisir \`<action>\` selon le feedback d'Henri ou l'évaluation objective de marge/friction).`,
		"   - Si `\"action\": \"ROTATE\"` (contexte saturé) ou projet nouveau : lance un **nouveau** sous-agent via `invoke_subagent(TypeName=\"self\", Model=\"inherit\", Role=\"One-Shot <NomProjet>\")` (**`Model: \"inherit\"` STRICTEMENT OBLIGATOIRE**, jamais `flash`/`flash_lite`/`pro`), mets à jour ta table `projet -> { conversationId, busy: true }`, et transmets cette formule initiale (sans reformuler) :",
		`     > Applique intégralement le skill \`/one-shot\` (\`${oneShotSkillPath}\`) en totale autonomie pour le projet **<NomProjet>** dans ta posture de **spectateur des conversations Gemini et d'ouvrier de fond** (exécuter tout le travail local/Obsidian/fichiers que Gemini ne peut pas faire, et garder tout brouillon strictement fidèle aux seuls points validés par Henri sans rien inventer). Consulte intégralement le fichier local \`<archivedPath>\` (déjà archivé hors coffre et retiré de Google Drive par SlideFlow : aucune action Drive requise) et traite toute la partie qui concerne uniquement ton projet **<NomProjet>** : (1) exécute les demandes et conserve les citations verbatim exactes d'Henri avec cette archive locale comme source primaire ; (2) mets **obligatoirement** à jour les notes Obsidian concernées (Note Maîtresse, sous-notes, fiche partagée \`/briefing\` si existante, et section \`## 🚀 Quelles Sont les Prochaines Étapes ?\` en \`- [ ] 🚨 / ⚠️ / 🔵\`) — les nouvelles diffs positives s'accumulent automatiquement dans \`_agents/Oral Positive Diffs.md\` et la validation orale \`[DIFF_VALIDATIONS]\` est déjà traitée de façon déterministe par le Watcher SlideFlow (ne jamais écraser ni vider \`_agents/Oral Positive Diffs.md\`) ; (3) exécute **obligatoirement** la clôture Project Memory \`python "${projectMemoryCliPath}" feedback "<NomProjet>" <action> --transcript auto --keep-diff\` en choisissant \`<action>\` selon le feedback explicitement indiqué par Henri dans le document (\`à l'aise\` -> \`less-often\`, \`ok\` -> \`ok\`, \`stressé\`/\`urgence\` -> \`more-often\`/\`emergency\`, \`terminé\` -> \`finished\`) ou, à défaut, par évaluation lucide et objective de la marge calendaire et des blocages selon \`one-shot/SKILL.md\` et \`project-memory/SKILL.md\` (si la note cible est archivée \`#done\`, clôturer le projet actif parent pertinent et le préciser). Ne traite pas les parties destinées à d'autres projets, ne pose aucune question (\`ask_question\` banni), et si tu invoques exceptionnellement un sous-agent de réflexion/code, utilise impérativement \`Model: "inherit"\` (jamais \`flash\`, \`flash_lite\` ni \`pro\`).`,
		"3. Aussitôt après le routage, lance la **nouvelle** commande sentinelle `wait` ci-dessus en arrière-plan (`WaitMsBeforeAsync: 500`, `IsDaemon: false`) puis termine ton tour pour dormir à 0 token.",
		"4. Quand tous les sous-agents `busy` de ce cycle ont terminé, arrête la sentinelle et exécute la **nouvelle** commande `close` ci-dessus.",
	].join("\n");
}

export const DREAM_INBOX_SENTINEL_SCRIPT = `#!/usr/bin/env python3
# SLIDEFLOW_SENTINEL_VERSION=${DREAM_INBOX_SENTINEL_VERSION}
"""
dream_inbox_sentinel.py — Lightweight background sentinel & atomic queue manager
for SlideFlow Architecture C (Dream_Inbox Orchestrator).

Commands:
  wait   --queue <path> --orchestrator-id <id> [--poll-sec 1.5] [--max-wait-sec 900]
         Registers sentinel OS PID, watches for new 'pending' documents at ~0% CPU,
         claims them atomically as 'assigned', prints JSON, and exits 0 immediately to
         trigger Antigravity's reactive wakeup (< 1s).
  ack    --queue <path> --orchestrator-id <id> --ids <id1,id2,...>
         Marks specific document IDs as 'done'.
  close  --queue <path> --orchestrator-id <id> [--ack <id1,id2,...>]
         Atomically checks for last-millisecond 'pending' documents under the file lock:
         - If any 'pending' doc exists: claims & prints NEW_DOCUMENTS (refuses to close!).
         - Otherwise: marks assigned docs 'done', clears activeOrchestrator, prints CLOSED_CLEAN.
  status --queue <path>
         Prints queue status summary JSON.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional

LOCK_TIMEOUT_S = 6.0
LOCK_STALE_S = 15.0
LOCK_DEAD_PID_GRACE_S = 1.0
LOCK_UNLINK_MAX_ATTEMPTS = 12
READ_MAX_ATTEMPTS = 6
MAX_RETAINED_FINISHED = 50


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def is_pid_alive(pid: Optional[int]) -> bool:
    if not pid or not isinstance(pid, int) or pid <= 0:
        return False
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            STILL_ACTIVE = 259
            ERROR_ACCESS_DENIED = 5
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            kernel32.GetExitCodeProcess.restype = wintypes.BOOL
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not handle:
                return ctypes.get_last_error() == ERROR_ACCESS_DENIED
            try:
                exit_code = wintypes.DWORD()
                ok = kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code))
                return bool(ok) and exit_code.value == STILL_ACTIVE
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(int(pid), 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _unlink_lock_with_retry(lock_path: Path) -> None:
    for attempt in range(LOCK_UNLINK_MAX_ATTEMPTS):
        try:
            lock_path.unlink(missing_ok=True)
            return
        except PermissionError:
            if attempt + 1 >= LOCK_UNLINK_MAX_ATTEMPTS:
                return
            time.sleep(min(0.05, 0.01 * (attempt + 1)))
        except OSError:
            return


@contextmanager
def queue_lock(queue_path: Path) -> Iterator[None]:
    queue_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = Path(f"{queue_path}.lock")
    deadline = time.monotonic() + LOCK_TIMEOUT_S

    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_RDWR)
            try:
                os.write(fd, f"{os.getpid()} {int(time.time() * 1000)}".encode("ascii"))
            finally:
                # Close immediately so Windows NTFS does not hold an open handle during yield
                os.close(fd)
            break
        except FileExistsError:
            try:
                st = lock_path.stat()
                age = time.time() - st.st_mtime
                stale = age > LOCK_STALE_S
                if not stale and age > LOCK_DEAD_PID_GRACE_S:
                    try:
                        txt = lock_path.read_text(encoding="ascii", errors="ignore").strip()
                        pid_tok = (txt.split() or [""])[0]
                        if pid_tok.isdigit() and not is_pid_alive(int(pid_tok)):
                            stale = True
                    except OSError:
                        pass
                if stale:
                    try:
                        lock_path.unlink(missing_ok=True)
                    except OSError:
                        pass
                    if time.monotonic() < deadline:
                        continue
            except FileNotFoundError:
                if time.monotonic() < deadline:
                    continue
            except PermissionError:
                # Transient Windows NTFS contention / STATUS_DELETE_PENDING
                pass
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Timeout waiting for Dream_Inbox queue lock: {lock_path}")
            time.sleep(0.02)
        except PermissionError:
            # Windows NTFS returns PermissionError (Errno 13) during STATUS_DELETE_PENDING
            # when another process just unlinked the lock file concurrently.
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Timeout (PermissionError) waiting for Dream_Inbox queue lock: {lock_path}")
            time.sleep(0.02)

    try:
        yield
    finally:
        _unlink_lock_with_retry(lock_path)


def read_state_unlocked(queue_path: Path) -> Dict[str, Any]:
    if not queue_path.is_file():
        return {
            "version": 1,
            "activeOrchestrator": None,
            "lastClosedOrchestrator": None,
            "lastOrchestratorConversation": None,
            "items": [],
        }
    last_err: Optional[Exception] = None
    for attempt in range(READ_MAX_ATTEMPTS):
        try:
            raw = queue_path.read_text(encoding="utf-8").strip()
            if not raw:
                return {
                    "version": 1,
                    "activeOrchestrator": None,
                    "lastClosedOrchestrator": None,
                    "lastOrchestratorConversation": None,
                    "items": [],
                }
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError(f"Corrupted Dream_Inbox queue JSON (dict expected): {queue_path}")
            return {
                "version": 1,
                "activeOrchestrator": parsed.get("activeOrchestrator") if isinstance(parsed.get("activeOrchestrator"), dict) else None,
                "lastClosedOrchestrator": parsed.get("lastClosedOrchestrator") if isinstance(parsed.get("lastClosedOrchestrator"), dict) else None,
                "lastOrchestratorConversation": parsed.get("lastOrchestratorConversation") if isinstance(parsed.get("lastOrchestratorConversation"), dict) else None,
                "items": parsed.get("items") if isinstance(parsed.get("items"), list) else [],
            }
        except FileNotFoundError:
            return {
                "version": 1,
                "activeOrchestrator": None,
                "lastClosedOrchestrator": None,
                "lastOrchestratorConversation": None,
                "items": [],
            }
        except (PermissionError, json.JSONDecodeError) as exc:
            last_err = exc
            if attempt + 1 >= READ_MAX_ATTEMPTS:
                raise
            time.sleep(min(0.08, 0.02 * (attempt + 1)))
    raise last_err or RuntimeError(f"Failed reading Dream_Inbox queue: {queue_path}")


def prune_finished_items(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    active = [it for it in items if it.get("status") in ("pending", "assigned")]
    finished = [it for it in items if it.get("status") not in ("pending", "assigned")]
    if len(finished) > MAX_RETAINED_FINISHED:
        finished.sort(key=lambda x: str(x.get("completedAt") or x.get("enqueuedAt") or ""), reverse=True)
        finished = finished[:MAX_RETAINED_FINISHED]
    return active + finished


def write_state_unlocked(queue_path: Path, state: Dict[str, Any]) -> None:
    queue_path.parent.mkdir(parents=True, exist_ok=True)
    normalized = {
        "version": 1,
        "activeOrchestrator": state.get("activeOrchestrator"),
        "lastClosedOrchestrator": state.get("lastClosedOrchestrator"),
        "lastOrchestratorConversation": state.get("lastOrchestratorConversation"),
        "items": prune_finished_items(state.get("items", [])),
    }
    tmp_path = Path(f"{queue_path}.{os.getpid()}.{int(time.time() * 1000)}.tmp")
    tmp_path.write_text(json.dumps(normalized, indent=2, ensure_ascii=False), encoding="utf-8")
    last_err: Optional[Exception] = None
    for _ in range(6):
        try:
            os.replace(str(tmp_path), str(queue_path))
            return
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.025)
    try:
        tmp_path.unlink(missing_ok=True)
    except OSError:
        pass
    raise last_err or RuntimeError(f"Failed atomic write to {queue_path}")


def claim_pending_unlocked(state: Dict[str, Any], orchestrator_id: str) -> List[Dict[str, Any]]:
    now_iso = utc_now_iso()
    claimed: List[Dict[str, Any]] = []
    for item in state.get("items", []):
        if item.get("status") == "pending":
            item["status"] = "assigned"
            item["assignedTo"] = orchestrator_id
            item["assignedAt"] = now_iso
            item["error"] = None
            claimed.append({
                "id": item.get("id"),
                "fileId": item.get("fileId"),
                "fileName": item.get("fileName"),
                "archivedPath": item.get("archivedPath"),
                "modifiedTime": item.get("modifiedTime"),
            })
    if claimed:
        orch = state.get("activeOrchestrator")
        if isinstance(orch, dict) and orch.get("id") == orchestrator_id:
            orch["state"] = "waking"
            orch["wokeAt"] = now_iso
            orch["sentinelPid"] = None
            orch["sentinelHeartbeatAt"] = now_iso
            orch["dispatchedCount"] = int(orch.get("dispatchedCount") or 0) + len(claimed)
    return claimed


def cmd_wait(queue_path: Path, orchestrator_id: str, poll_sec: float, max_wait_sec: float) -> int:
    poll_sec = max(0.3, float(poll_sec))
    max_wait_sec = max(5.0, float(max_wait_sec))
    my_pid = os.getpid()
    start_mono = time.monotonic()
    last_hb_mono = 0.0

    # Initial check + sentinel registration
    with queue_lock(queue_path):
        state = read_state_unlocked(queue_path)
        orch = state.get("activeOrchestrator")
        if not isinstance(orch, dict) or orch.get("id") != orchestrator_id:
            print(json.dumps({"status": "SUPERSEDED", "orchestrator_id": orchestrator_id}, ensure_ascii=False))
            return 0

        claimed = claim_pending_unlocked(state, orchestrator_id)
        if claimed:
            write_state_unlocked(queue_path, state)
            print(json.dumps({
                "status": "NEW_DOCUMENTS",
                "orchestrator_id": orchestrator_id,
                "documents": claimed,
            }, ensure_ascii=False))
            return 0

        now_iso = utc_now_iso()
        orch["sentinelPid"] = my_pid
        orch["state"] = "watching"
        orch["sentinelHeartbeatAt"] = now_iso
        write_state_unlocked(queue_path, state)
        last_hb_mono = time.monotonic()

    try:
        while True:
            time.sleep(poll_sec)
            now_mono = time.monotonic()

            if now_mono - start_mono >= max_wait_sec:
                with queue_lock(queue_path):
                    state = read_state_unlocked(queue_path)
                    orch = state.get("activeOrchestrator")
                    if isinstance(orch, dict) and orch.get("id") == orchestrator_id:
                        claimed = claim_pending_unlocked(state, orchestrator_id)
                        if claimed:
                            write_state_unlocked(queue_path, state)
                            print(json.dumps({
                                "status": "NEW_DOCUMENTS",
                                "orchestrator_id": orchestrator_id,
                                "documents": claimed,
                            }, ensure_ascii=False))
                            return 0
                        orch["state"] = "waking"
                        orch["wokeAt"] = utc_now_iso()
                        orch["sentinelPid"] = None
                        write_state_unlocked(queue_path, state)
                print(json.dumps({
                    "status": "HEARTBEAT_TIMEOUT",
                    "orchestrator_id": orchestrator_id,
                    "waited_sec": round(now_mono - start_mono, 1),
                }, ensure_ascii=False))
                return 0

            with queue_lock(queue_path):
                state = read_state_unlocked(queue_path)
                orch = state.get("activeOrchestrator")
                if not isinstance(orch, dict) or orch.get("id") != orchestrator_id:
                    print(json.dumps({"status": "SUPERSEDED", "orchestrator_id": orchestrator_id}, ensure_ascii=False))
                    return 0

                claimed = claim_pending_unlocked(state, orchestrator_id)
                if claimed:
                    write_state_unlocked(queue_path, state)
                    print(json.dumps({
                        "status": "NEW_DOCUMENTS",
                        "orchestrator_id": orchestrator_id,
                        "documents": claimed,
                    }, ensure_ascii=False))
                    return 0

                if now_mono - last_hb_mono >= 5.0:
                    orch["sentinelPid"] = my_pid
                    orch["state"] = "watching"
                    orch["sentinelHeartbeatAt"] = utc_now_iso()
                    write_state_unlocked(queue_path, state)
                    last_hb_mono = now_mono
    except KeyboardInterrupt:
        return 130


def cmd_ack(queue_path: Path, orchestrator_id: str, ids_csv: str) -> int:
    target_ids = {s.strip() for s in (ids_csv or "").split(",") if s.strip()}
    if not target_ids:
        raise ValueError("--ids doit contenir au moins un identifiant de file.")
    now_iso = utc_now_iso()
    acked: List[str] = []
    with queue_lock(queue_path):
        state = read_state_unlocked(queue_path)
        for item in state.get("items", []):
            if item.get("id") in target_ids and (
                not item.get("assignedTo") or item.get("assignedTo") == orchestrator_id
            ):
                item["status"] = "done"
                item["completedAt"] = now_iso
                item["error"] = None
                acked.append(str(item.get("id")))
        write_state_unlocked(queue_path, state)
    print(json.dumps({"status": "ACKED", "orchestrator_id": orchestrator_id, "acked_ids": acked}, ensure_ascii=False))
    return 0


def cmd_close(queue_path: Path, orchestrator_id: str, ack_csv: str) -> int:
    ack_ids = {s.strip() for s in (ack_csv or "").split(",") if s.strip()}
    now_iso = utc_now_iso()
    with queue_lock(queue_path):
        state = read_state_unlocked(queue_path)
        completed_ids: List[str] = []
        for item in state.get("items", []):
            if item.get("id") in ack_ids and item.get("status") == "assigned":
                item["status"] = "done"
                item["completedAt"] = now_iso
                item["error"] = None
                completed_ids.append(str(item.get("id")))

        # Anti-race check: if ANY pending doc arrived before closing, claim it and refuse to close!
        claimed = claim_pending_unlocked(state, orchestrator_id)
        if claimed:
            write_state_unlocked(queue_path, state)
            print(json.dumps({
                "status": "NEW_DOCUMENTS",
                "orchestrator_id": orchestrator_id,
                "documents": claimed,
            }, ensure_ascii=False))
            return 0

        # Queue is genuinely empty -> mark all remaining assigned items for this orchestrator done & release lock
        for item in state.get("items", []):
            if item.get("assignedTo") == orchestrator_id and item.get("status") == "assigned":
                item["status"] = "done"
                item["completedAt"] = now_iso
                item["error"] = None
                completed_ids.append(str(item.get("id")))

        orch = state.get("activeOrchestrator")
        if isinstance(orch, dict) and orch.get("id") == orchestrator_id:
            closing_conv_id = orch.get("conversationId")
            closing_backend = orch.get("backendMode") or "hub"
            state["activeOrchestrator"] = None
            state["lastClosedOrchestrator"] = {
                "id": orchestrator_id,
                "closedAt": now_iso,
                "completedIds": completed_ids,
                "conversationId": closing_conv_id,
                "backendMode": closing_backend,
            }
            if closing_conv_id and not state.get("lastOrchestratorConversation"):
                state["lastOrchestratorConversation"] = {
                    "conversationId": closing_conv_id,
                    "backendMode": closing_backend,
                    "model": "Gemini 4 Neon (XHigh)",
                    "updatedAt": now_iso,
                    "wakeCount": 1,
                    "rotatedReason": None,
                }

        write_state_unlocked(queue_path, state)

    print(json.dumps({
        "status": "CLOSED_CLEAN",
        "orchestrator_id": orchestrator_id,
        "completed_ids": completed_ids,
    }, ensure_ascii=False))
    return 0


def _empirical_context_limit_tokens(model_id: Optional[str], observed_compaction_tokens: int) -> int:
    m = (model_id or "").lower()
    if any(k in m for k in ("gemini-4", "neon", "carbon", "hydrogen", "orchestrator")):
        base_limit = 512_000
    elif "claude" in m:
        base_limit = 200_000
    else:
        base_limit = 256_000
    return max(base_limit, int(observed_compaction_tokens or 0))


def _resolve_transcript_path(
    conv_id: str,
    backend: str = "auto",
    brain_dir_override: Optional[str] = None,
) -> Optional[Path]:
    candidates: List[Path] = []
    if brain_dir_override:
        base = Path(brain_dir_override)
        candidates.append(base / conv_id / ".system_generated" / "logs" / "transcript.jsonl")
        candidates.append(base / conv_id / "transcript.jsonl")
    else:
        home = Path.home()
        roots: List[Path] = []
        if backend in ("auto", "hub"):
            roots.append(home / ".gemini" / "antigravity" / "brain")
        if backend in ("auto", "cli"):
            roots.append(home / ".gemini" / "antigravity-cli" / "brain")
        for r in roots:
            candidates.append(r / conv_id / ".system_generated" / "logs" / "transcript.jsonl")
            candidates.append(r / conv_id / "transcript.jsonl")
    for p in candidates:
        if p.is_file():
            return p
    return None


def inspect_subagent_context(
    conv_id: str,
    max_compactions: int = 2,
    pre_second_compaction_pct: float = 80.0,
    max_turns: int = 160,
    backend: str = "auto",
    brain_dir_override: Optional[str] = None,
) -> Dict[str, Any]:
    tpath = _resolve_transcript_path(conv_id, backend=backend, brain_dir_override=brain_dir_override)
    if tpath is None:
        return {
            "conversation_id": conv_id,
            "exists": False,
            "model": None,
            "planner_turns": 0,
            "compactions": 0,
            "last_context_tokens": 0,
            "peak_context_tokens": 0,
            "context_limit_tokens": 512_000,
            "context_pct": 0.0,
            "effective_load_pct": 0.0,
            "transcript_bytes": 0,
            "transcript_full_bytes": 0,
            "action": "ROTATE",
            "reason": "transcript introuvable sur ce poste",
        }

    transcript_bytes = tpath.stat().st_size
    full_path = tpath.parent / "transcript_full.jsonl"
    transcript_full_bytes = full_path.stat().st_size if full_path.is_file() else transcript_bytes

    planner_turns = 0
    compactions = 0
    last_ctx = 0
    peak_ctx = 0
    observed_compaction_tokens = 0
    last_model: Optional[str] = None

    with tpath.open("r", encoding="utf-8", errors="ignore") as fh:
        for raw_line in fh:
            line = raw_line.strip()
            if not line.startswith("{"):
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            ltype = str(obj.get("type") or "").upper()
            if ltype == "PLANNER_RESPONSE":
                planner_turns += 1
                inp = int(obj.get("input_tokens") or 0)
                cache = int(obj.get("cache_read_tokens") or 0)
                ctx = inp + cache
                if ctx > 0:
                    last_ctx = ctx
                    if ctx > peak_ctx:
                        peak_ctx = ctx
                mdl = obj.get("model")
                if isinstance(mdl, str) and mdl.strip():
                    last_model = mdl.strip()
            elif ltype == "CHECKPOINT":
                if "compaction" in str(obj.get("content") or "").lower():
                    compactions += 1
                    if last_ctx > observed_compaction_tokens:
                        observed_compaction_tokens = last_ctx

    limit_tokens = _empirical_context_limit_tokens(last_model, observed_compaction_tokens)
    context_pct = round((last_ctx * 100.0) / limit_tokens, 1) if limit_tokens > 0 else 0.0
    effective_load_pct = round(compactions * 100.0 + context_pct, 1)
    limit_k = int(round(limit_tokens / 1000.0))

    if compactions >= max_compactions:
        action = "ROTATE"
        reason = f"{compactions} compactions (>= {max_compactions}, dégradation résumé-de-résumé)"
    elif compactions >= 1 and pre_second_compaction_pct > 0 and context_pct >= pre_second_compaction_pct:
        action = "ROTATE"
        reason = f"1 compaction + fenêtre active à {context_pct}% (>= {pre_second_compaction_pct}% de {limit_k}k : 2e compaction imminente)"
    elif max_turns > 0 and planner_turns > max_turns:
        action = "ROTATE"
        reason = f"{planner_turns} tours LLM > plafond exceptionnel {max_turns}"
    else:
        action = "REUSE"
        reason = f"OK ({context_pct}% de {limit_k}k · {compactions} compaction(s) · {planner_turns}/{max_turns} tours)"

    return {
        "conversation_id": conv_id,
        "exists": True,
        "model": last_model,
        "planner_turns": planner_turns,
        "compactions": compactions,
        "last_context_tokens": last_ctx,
        "peak_context_tokens": peak_ctx,
        "context_limit_tokens": limit_tokens,
        "context_pct": context_pct,
        "effective_load_pct": effective_load_pct,
        "transcript_bytes": transcript_bytes,
        "transcript_full_bytes": transcript_full_bytes,
        "action": action,
        "reason": reason,
    }


def cmd_check_subagents(
    raw_ids: List[str],
    max_compactions: int,
    pre_second_compaction_pct: float,
    max_turns: int,
    backend: str,
    brain_dir_override: Optional[str],
) -> int:
    ids: List[str] = []
    seen = set()
    for chunk in raw_ids:
        for tok in (chunk or "").split(","):
            cid = tok.strip()
            if cid and cid not in seen:
                seen.add(cid)
                ids.append(cid)
    if not ids:
        raise ValueError("--ids doit contenir au moins un conversationId de sous-agent.")

    results = [
        inspect_subagent_context(
            cid,
            max_compactions=max_compactions,
            pre_second_compaction_pct=pre_second_compaction_pct,
            max_turns=max_turns,
            backend=backend,
            brain_dir_override=brain_dir_override,
        )
        for cid in ids
    ]
    print(json.dumps({
        "status": "OK",
        "thresholds": {
            "max_compactions": max_compactions,
            "pre_second_compaction_pct": pre_second_compaction_pct,
            "max_turns": max_turns,
        },
        "subagents": results,
    }, ensure_ascii=False))
    return 0


def cmd_status(queue_path: Path) -> int:
    if not queue_path.is_file():
        print(json.dumps({"exists": False, "activeOrchestrator": None, "lastOrchestratorConversation": None, "pending": 0, "assigned": 0}, ensure_ascii=False))
        return 0
    with queue_lock(queue_path):
        state = read_state_unlocked(queue_path)
    orch = state.get("activeOrchestrator")
    sentinel_alive = is_pid_alive(orch.get("sentinelPid")) if isinstance(orch, dict) else False
    pending = [it for it in state.get("items", []) if it.get("status") == "pending"]
    assigned = [it for it in state.get("items", []) if it.get("status") == "assigned"]
    print(json.dumps({
        "exists": True,
        "activeOrchestrator": orch,
        "lastOrchestratorConversation": state.get("lastOrchestratorConversation"),
        "sentinelAlive": sentinel_alive,
        "pendingCount": len(pending),
        "assignedCount": len(assigned),
    }, ensure_ascii=False))
    return 0


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    parser = argparse.ArgumentParser(description="SlideFlow Dream_Inbox Architecture C sentinel")
    sub = parser.add_subparsers(dest="command", required=True)

    p_wait = sub.add_parser("wait", help="Wait until new pending Dream_Inbox document(s) arrive")
    p_wait.add_argument("--queue", required=True, help="Path to _dream_inbox_queue.json")
    p_wait.add_argument("--orchestrator-id", required=True, help="Active orchestrator ID")
    p_wait.add_argument("--poll-sec", type=float, default=1.5, help="Polling interval in seconds")
    p_wait.add_argument("--max-wait-sec", type=float, default=900.0, help="Max wait before heartbeat wakeup")

    p_ack = sub.add_parser("ack", help="Mark assigned document IDs as done")
    p_ack.add_argument("--queue", required=True)
    p_ack.add_argument("--orchestrator-id", required=True)
    p_ack.add_argument("--ids", required=True, help="Comma-separated queue item IDs")

    p_close = sub.add_parser("close", help="Atomically verify queue empty and release orchestrator lock")
    p_close.add_argument("--queue", required=True)
    p_close.add_argument("--orchestrator-id", required=True)
    p_close.add_argument("--ack", default="", help="Optional comma-separated item IDs to mark done")

    p_status = sub.add_parser("status", help="Inspect current Dream_Inbox queue state")
    p_status.add_argument("--queue", required=True)

    p_check = sub.add_parser(
        "check-subagents",
        help="Check subagent context occupancy (%) and transcript size without reading content",
    )
    p_check.add_argument("--ids", action="append", required=True, help="Comma-separated subagent conversationId(s)")
    p_check.add_argument("--max-compactions", type=int, default=2, help="Max compactions before ROTATE (default 2)")
    p_check.add_argument(
        "--pre-second-compaction-pct",
        type=float,
        default=80.0,
        help="Rotate when compactions==1 and active context_pct >= threshold (default 80.0)",
    )
    p_check.add_argument("--max-turns", type=int, default=160, help="Exceptional turn ceiling before ROTATE (default 160)")
    p_check.add_argument("--backend", choices=("auto", "hub", "cli"), default="auto")
    p_check.add_argument("--brain-dir", default=None, help="Optional override brain directory")

    args = parser.parse_args()

    if args.command == "check-subagents":
        return cmd_check_subagents(
            args.ids,
            max_compactions=max(1, int(args.max_compactions)),
            pre_second_compaction_pct=float(args.pre_second_compaction_pct),
            max_turns=max(0, int(args.max_turns)),
            backend=args.backend,
            brain_dir_override=args.brain_dir,
        )

    queue_path = Path(args.queue).resolve()

    if args.command == "wait":
        return cmd_wait(queue_path, args.orchestrator_id, args.poll_sec, args.max_wait_sec)
    if args.command == "ack":
        return cmd_ack(queue_path, args.orchestrator_id, args.ids)
    if args.command == "close":
        return cmd_close(queue_path, args.orchestrator_id, args.ack)
    if args.command == "status":
        return cmd_status(queue_path)
    return 1


if __name__ == "__main__":
    sys.exit(main())
`;
