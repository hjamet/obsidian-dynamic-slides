/**
 * dreamInboxWatcher.ts — Stateful, Obsidian-lifecycle Google Drive `Dream_Inbox` Watcher
 * implementing Architecture C (validated 2026-11-30) + Two-Poll Content-Stability Gate (v2.33.1):
 *
 *   1. Content-stability gate before ingestion (anti-truncation & zero empty-file toast spam):
 *      - While a Google Doc is still empty (0 bytes) during creation/streaming, wait silently
 *        without raising error toasts or touching Drive.
 *      - Require identical UTF-8 content SHA-256 + byte length + Drive `modifiedTime` + `version`
 *        across >= 1 full configured poll interval (`pollIntervalSec`) before archiving & trashing,
 *        eliminating mid-stream truncation even when Drive `modifiedTime` lags behind live Docs flushes.
 *   2. Transactional ingestion once stable:
 *      a) Write verified off-vault archive on disk.
 *      b) Move to Google Drive trash and verify `trashed === true`.
 *      c) Enqueue as `pending` in `<archiveDir>/_dream_inbox_queue.json` (off-vault).
 *   3. Strictly on-demand Orchestrator (zero idle Orchestrator):
 *      - Only when >= 1 `pending` document exists in the local queue (new arrival OR pending
 *        at startup/wake/post-shutdown):
 *      - If an Orchestrator is ALREADY alive (sentinel PID alive or Hub conversation running),
 *        do NOT spawn a new conversation: the background sentinel wakes the active Orchestrator
 *        in < 2s.
 *      - Otherwise, claim all currently `pending` documents atomically and launch ONE single
 *        root Orchestrator (`Gemini 4 Neon (XHigh)`) that delegates each project to its own
 *        `self` subagent without reformulating Henri's directives.
 *   4. 100% independent from manual SlideFlow reviews (`Ctrl+Enter`).
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
	DreamInboxAuthError,
	DreamInboxDriveClient,
	DriveInboxFile,
} from "./dreamInboxDriveClient";
import {
	ActiveOrchestratorRecord,
	claimPendingForNewOrchestrator,
	DreamInboxQueueItem,
	enqueueDreamInboxDocument,
	finalizeOrchestratorInQueue,
	isOrchestratorRecordExpectingWakeup,
	OrchestratorConversationRecord,
	readDreamInboxQueueSnapshot,
	rollbackOrchestratorLaunch,
} from "./dreamInboxQueue";

export type DreamInboxWatcherStatus =
	| "unconfigured"
	| "stopped"
	| "active"
	| "paused"
	| "processing"
	| "error";

export interface DreamInboxProcessedRecord {
	fileId: string;
	fileName: string;
	archivedPath: string;
	conversationId: string | null;
	jobId: string | null;
	processedAt: string;
	status: "launched" | "queued" | "error";
	error?: string | null;
}

export interface DreamInboxWatcherSnapshot {
	status: DreamInboxWatcherStatus;
	statusDetail: string;
	configured: boolean;
	folderName: string;
	folderId: string | null;
	pollIntervalSec: number;
	archiveDir: string;
	lastPollAt: string | null;
	lastError: string | null;
	currentFileName: string | null;
	processedCount: number;
	pendingQueueCount: number;
	stabilizingCount: number;
	orchestratorActive: boolean;
	orchestratorDispatchedCount: number;
	orchestratorWakeCount: number;
	orchestratorConversationId: string | null;
	orchestratorLastRotatedReason: string | null;
	recentProcessed: DreamInboxProcessedRecord[];
}

export interface DreamInboxWatcherConfig {
	autoStart: boolean;
	clientId: string;
	clientSecret: string;
	refreshToken: string;
	folderName: string;
	folderId: string;
	pollIntervalSec: number;
	archiveDir: string;
	reuseOrchestratorConversation?: boolean;
}

export interface DreamInboxOrchestratorLaunchInput {
	orchestratorId: string;
	jobId: string;
	archiveDir: string;
	docs: DreamInboxQueueItem[];
	previousConversation: OrchestratorConversationRecord | null;
	reuseConversation: boolean;
}

export interface DreamInboxOrchestratorLaunchResult {
	jobId: string;
	conversationId: string | null;
	backendMode: "hub" | "cli";
	reusedConversation?: boolean;
	wakeCount?: number;
	rotatedReason?: string | null;
}

export interface DreamInboxDiffValidationsParseResult {
	diffIds: string[];
	foundBlock: boolean;
	cleanedContent: string;
}

const DIFF_ID_LINE_RE = /^(?:[-*+•]\s+)?`?(diff_[0-9a-f]{8,16})`?$/i;
const VALIDATION_HEADING_RE =
	/^(?:#{1,6}\s*)?(?:\d+\.\s*)?validation\s+(?:des\s+)?diffs?\s+orales?\b/i;
const GDOC_CODE_MARKER_RE = /^[\uE000-\uF8FF\s]*$/;
const MD_FENCE_LINE_RE = /^ {0,3}(?:`{3,}|~{3,})[^\n]*$/;
const HR_LINE_RE = /^ {0,3}(?:\*\s*\*\s*\*[\*\s]*|-\s*-\s*-[-\s]*|_\s*_\s*_[_\s]*)$/;

function stripGdocCodeMarkers(line: string): string {
	return line.replace(/[\uE000-\uF8FF]/g, "").trim();
}

/**
 * Pure deterministic parser for the fixed `[DIFF_VALIDATIONS] ... [/DIFF_VALIDATIONS]` section
 * appended by Gemini at the end of `Dream_Inbox` Google Docs.
 *
 * Safety invariants:
 * - Only accepts real content-anchored diff IDs (`diff_<8..16 hex>`), never placeholder examples
 *   like `<id_diff_1>` quoted in prose/documentation.
 * - Handles Google Docs `text/plain` exports (BOM, CRLF, Private-Use code-block markers `\uEC03`/`\uEC02`,
 *   optional Markdown fences, optional bullets/backticks, and preceding `## 4. Validation Diffs Orales...`
 *   heading + optional `---` separator).
 * - Strips every valid validation block cleanly before the document is archived & forwarded to the
 *   Orchestrator so LLM agents never duplicate validation work.
 */
export function extractAndStripDreamInboxDiffValidations(
	rawContent: string
): DreamInboxDiffValidationsParseResult {
	if (!rawContent) {
		return { diffIds: [], foundBlock: false, cleanedContent: rawContent };
	}

	const hasBom = rawContent.startsWith("\uFEFF");
	const hasCrlf = rawContent.includes("\r\n");
	const body = hasBom ? rawContent.slice(1) : rawContent;
	const lines = body.replace(/\r\n/g, "\n").split("\n");

	const collectedIds: string[] = [];
	const seenIds = new Set<string>();
	const rangesToRemove: Array<{ start: number; end: number }> = [];

	let i = 0;
	while (i < lines.length) {
		const cleanedOpen = stripGdocCodeMarkers(lines[i]);
		if (cleanedOpen.toUpperCase() !== "[DIFF_VALIDATIONS]") {
			i += 1;
			continue;
		}

		let closeIdx = -1;
		for (let j = i + 1; j < lines.length; j++) {
			if (stripGdocCodeMarkers(lines[j]).toUpperCase() === "[/DIFF_VALIDATIONS]") {
				closeIdx = j;
				break;
			}
		}
		if (closeIdx === -1) {
			i += 1;
			continue;
		}

		// Validate interior lines: every non-empty line must be a genuine `diff_<hex>` ID
		const blockIds: string[] = [];
		let allValid = true;
		for (let k = i + 1; k < closeIdx; k++) {
			const cleanLine = stripGdocCodeMarkers(lines[k]);
			if (!cleanLine) continue;
			const m = cleanLine.match(DIFF_ID_LINE_RE);
			if (!m) {
				allValid = false;
				break;
			}
			blockIds.push(m[1].toLowerCase());
		}

		// Allow an empty block ONLY if nothing substantive follows it (tail empty block)
		const hasTrailingContent = lines
			.slice(closeIdx + 1)
			.some((l) => {
				const c = stripGdocCodeMarkers(l);
				return Boolean(c) && !MD_FENCE_LINE_RE.test(c);
			});

		if (!allValid || (blockIds.length === 0 && hasTrailingContent)) {
			i = closeIdx + 1;
			continue;
		}

		for (const id of blockIds) {
			if (!seenIds.has(id)) {
				seenIds.add(id);
				collectedIds.push(id);
			}
		}

		// Expand range cleanly to include enclosing code fence/gdoc markers & preceding validation heading
		let rangeStart = i;
		let rangeEnd = closeIdx;

		// Include optional closing fence or stray Google Docs code-block marker right after [/DIFF_VALIDATIONS]
		while (rangeEnd + 1 < lines.length) {
			const nextRaw = lines[rangeEnd + 1];
			const nextClean = stripGdocCodeMarkers(nextRaw);
			if (
				(nextRaw.trim() !== "" && GDOC_CODE_MARKER_RE.test(nextRaw)) ||
				MD_FENCE_LINE_RE.test(nextClean)
			) {
				rangeEnd += 1;
				continue;
			}
			break;
		}

		// Look upward for optional opening fence, blank lines, dedicated validation heading, and optional `---`
		let cursor = rangeStart - 1;
		while (cursor >= 0) {
			const rawLine = lines[cursor];
			const cleanLine = stripGdocCodeMarkers(rawLine);
			if (!cleanLine || MD_FENCE_LINE_RE.test(cleanLine)) {
				cursor -= 1;
				continue;
			}
			if (VALIDATION_HEADING_RE.test(cleanLine)) {
				rangeStart = cursor;
				// Also eat optional blank lines + horizontal rule immediately above the heading
				let above = cursor - 1;
				while (above >= 0 && !stripGdocCodeMarkers(lines[above])) {
					above -= 1;
				}
				if (above >= 0 && HR_LINE_RE.test(stripGdocCodeMarkers(lines[above]))) {
					rangeStart = above;
				}
			} else if (cursor < rangeStart - 1) {
				// Keep fence/gdoc-marker immediately above [DIFF_VALIDATIONS] inside removal range
				for (let f = cursor + 1; f < rangeStart; f++) {
					const fc = stripGdocCodeMarkers(lines[f]);
					if ((lines[f].trim() !== "" && GDOC_CODE_MARKER_RE.test(lines[f])) || MD_FENCE_LINE_RE.test(fc)) {
						rangeStart = f;
						break;
					}
				}
			}
			break;
		}

		// Also include blank lines immediately preceding rangeStart so no awkward trailing blanks remain
		while (rangeStart > 0 && !stripGdocCodeMarkers(lines[rangeStart - 1])) {
			rangeStart -= 1;
		}

		rangesToRemove.push({ start: rangeStart, end: rangeEnd });
		i = rangeEnd + 1;
	}

	if (rangesToRemove.length === 0) {
		return { diffIds: [], foundBlock: false, cleanedContent: rawContent };
	}

	const keptLines: string[] = [];
	let lineIdx = 0;
	for (const r of rangesToRemove) {
		while (lineIdx < r.start) {
			keptLines.push(lines[lineIdx]);
			lineIdx += 1;
		}
		lineIdx = Math.max(lineIdx, r.end + 1);
	}
	while (lineIdx < lines.length) {
		keptLines.push(lines[lineIdx]);
		lineIdx += 1;
	}

	const eol = hasCrlf ? "\r\n" : "\n";
	const joined = keptLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	const cleaned = joined ? `${hasBom ? "\uFEFF" : ""}${joined.replace(/\n/g, eol)}` : "";
	return {
		diffIds: collectedIds,
		foundBlock: true,
		cleanedContent: cleaned,
	};
}

export interface DreamInboxWatcherCallbacks {
	getConfig: () => DreamInboxWatcherConfig;
	onFolderIdResolved?: (folderId: string) => void;
	onNotify?: (message: string, durationMs?: number) => void;
	onValidateOralDiffIds?: (
		diffIds: string[],
		file: DriveInboxFile
	) => Promise<{ validatedCount: number; skippedCount: number; staleCount?: number } | void>;
	isHubConversationRunning?: (conversationId: string) => Promise<boolean>;
	onDocumentsQueuedForActiveOrchestrator?: (
		orchestrator: ActiveOrchestratorRecord,
		newlyEnqueued: DreamInboxQueueItem[]
	) => Promise<void> | void;
	launchDreamInboxOrchestrator: (
		input: DreamInboxOrchestratorLaunchInput
	) => Promise<DreamInboxOrchestratorLaunchResult>;
}

const MAX_RECENT_PROCESSED = 5;
const MIN_POLL_INTERVAL_SEC = 10;
const MAX_BACKOFF_MS = 120_000;
const TIMER_JITTER_TOLERANCE_MS = 1_000;

export interface FileStabilityProbe {
	fileId: string;
	fileName: string;
	firstSeenAtMs: number;
	lastChangedAtMs: number;
	lastHash: string;
	lastByteLen: number;
	lastModifiedTime: string;
	lastVersion: string;
	emptyPolls: number;
	warnedEmpty: boolean;
}

export interface FileStabilityDecision {
	action: "wait_empty" | "wait_stabilizing" | "ready";
	probe: FileStabilityProbe;
	shouldWarnStaleEmpty: boolean;
	staleEmptyThresholdMs: number;
}

/**
 * Pure two-poll content-stability gate:
 * - Never errors on newly-created empty Google Docs while the writer is still generating content.
 * - Requires identical trimmed UTF-8 SHA-256, byte length, Drive `modifiedTime`, and Drive `version`
 *   across at least one full configured polling interval (`pollIntervalSec`, minus 1s timer jitter)
 *   before authorizing archival + Drive trash.
 */
export function evaluateDreamInboxFileStability(
	prev: FileStabilityProbe | undefined,
	file: DriveInboxFile,
	trimmedContent: string,
	nowMs: number,
	pollIntervalSec: number
): FileStabilityDecision {
	const effectivePollMs = Math.max(MIN_POLL_INTERVAL_SEC, Number(pollIntervalSec) || 20) * 1000;
	const quietWindowMs = Math.max(
		MIN_POLL_INTERVAL_SEC * 1000 - TIMER_JITTER_TOLERANCE_MS,
		effectivePollMs - TIMER_JITTER_TOLERANCE_MS
	);
	const staleEmptyThresholdMs = Math.max(300_000, effectivePollMs * 15);
	const modTime = file.modifiedTime || "";
	const version = file.version || "";

	if (!trimmedContent) {
		const firstSeenAtMs = prev ? prev.firstSeenAtMs : nowMs;
		const alreadyWarned = Boolean(prev?.warnedEmpty);
		const shouldWarnStaleEmpty = !alreadyWarned && nowMs - firstSeenAtMs >= staleEmptyThresholdMs;
		return {
			action: "wait_empty",
			shouldWarnStaleEmpty,
			staleEmptyThresholdMs,
			probe: {
				fileId: file.id,
				fileName: file.name,
				firstSeenAtMs,
				lastChangedAtMs: nowMs,
				lastHash: "",
				lastByteLen: 0,
				lastModifiedTime: modTime,
				lastVersion: version,
				emptyPolls: (prev?.emptyPolls || 0) + 1,
				warnedEmpty: alreadyWarned || shouldWarnStaleEmpty,
			},
		};
	}

	const byteLen = Buffer.byteLength(trimmedContent, "utf8");
	const contentHash = crypto.createHash("sha256").update(trimmedContent, "utf8").digest("hex");
	const unchangedSincePrev =
		Boolean(prev) &&
		prev!.lastByteLen === byteLen &&
		prev!.lastHash === contentHash &&
		prev!.lastModifiedTime === modTime &&
		prev!.lastVersion === version;

	const lastChangedAtMs = unchangedSincePrev && prev ? prev.lastChangedAtMs : nowMs;
	const probe: FileStabilityProbe = {
		fileId: file.id,
		fileName: file.name,
		firstSeenAtMs: prev ? prev.firstSeenAtMs : nowMs,
		lastChangedAtMs,
		lastHash: contentHash,
		lastByteLen: byteLen,
		lastModifiedTime: modTime,
		lastVersion: version,
		emptyPolls: 0,
		warnedEmpty: false,
	};

	if (unchangedSincePrev && nowMs - lastChangedAtMs >= quietWindowMs) {
		return {
			action: "ready",
			probe,
			shouldWarnStaleEmpty: false,
			staleEmptyThresholdMs,
		};
	}

	return {
		action: "wait_stabilizing",
		probe,
		shouldWarnStaleEmpty: false,
		staleEmptyThresholdMs,
	};
}

export function getDefaultDreamInboxArchiveDir(): string {
	if (process.platform === "win32") {
		return "C:\\Users\\Public\\aivc\\dream_inbox_archive";
	}
	return path.join(os.homedir(), ".slideflow", "dream_inbox_archive");
}

export function resolveDreamInboxArchiveDir(configured: string | null | undefined): string {
	const trimmed = (configured || "").trim();
	return trimmed || getDefaultDreamInboxArchiveDir();
}

export function sanitizeArchiveStem(fileName: string, fileId: string): string {
	let stem = (fileName || "")
		.replace(/[<>:"/\\|?*]/g, "_")
		.replace(/\.(docx|txt|md)$/i, "")
		.trim();
	if (!stem) {
		stem = `doc_${fileId || Date.now()}`;
	}
	return stem;
}

/**
 * Writes a UTF-8 local archive copy outside the vault and verifies disk persistence.
 * Never silently overwrites an earlier archive with different content.
 */
export function writeDreamInboxLocalArchive(
	archiveDir: string,
	file: DriveInboxFile,
	content: string
): string {
	const trimmedContent = content.trim();
	if (!trimmedContent) {
		throw new Error(`Le document « ${file.name} » est vide : archivage annulé.`);
	}
	if (!fs.existsSync(archiveDir)) {
		fs.mkdirSync(archiveDir, { recursive: true });
	}

	const stem = sanitizeArchiveStem(file.name, file.id);
	let targetPath = path.join(archiveDir, `${stem}.md`);

	if (fs.existsSync(targetPath)) {
		try {
			const existing = fs.readFileSync(targetPath, "utf8").trim();
			if (existing !== trimmedContent) {
				const now = new Date();
				const stamp = `${String(now.getHours()).padStart(2, "0")}${String(
					now.getMinutes()
				).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
				targetPath = path.join(archiveDir, `${stem}_${stamp}.md`);
			}
		} catch {
			targetPath = path.join(archiveDir, `${stem}_${Date.now()}.md`);
		}
	}

	fs.writeFileSync(targetPath, content, "utf8");
	const stat = fs.statSync(targetPath);
	if (!stat.isFile() || stat.size === 0) {
		throw new Error(`Échec vérification de l'archive locale : ${targetPath}`);
	}
	return path.resolve(targetPath);
}

export class DreamInboxWatcher {
	private callbacks: DreamInboxWatcherCallbacks;
	private driveClient: DreamInboxDriveClient;
	private listeners: Set<(snap: DreamInboxWatcherSnapshot) => void> = new Set();

	private status: DreamInboxWatcherStatus = "stopped";
	private statusDetail: string = "Arrêté";
	private lastPollAt: string | null = null;
	private lastError: string | null = null;
	private currentFileName: string | null = null;
	private processedCount: number = 0;
	private recentProcessed: DreamInboxProcessedRecord[] = [];

	private pollTimer: ReturnType<typeof setTimeout> | null = null;
	private pollInProgress: boolean = false;
	private orchestratorEnsurePromise: Promise<void> | null = null;
	private inFlightFileIds: Set<string> = new Set();
	private pendingStability: Map<string, FileStabilityProbe> = new Map();
	private consecutiveErrors: number = 0;
	private fatalAuthError: boolean = false;
	private disposed: boolean = false;
	private onlineHandler: (() => void) | null = null;

	constructor(callbacks: DreamInboxWatcherCallbacks) {
		this.callbacks = callbacks;
		const cfg = callbacks.getConfig();
		this.driveClient = new DreamInboxDriveClient({
			clientId: cfg.clientId,
			clientSecret: cfg.clientSecret,
			refreshToken: cfg.refreshToken,
			folderName: cfg.folderName || "Dream_Inbox",
			folderId: cfg.folderId || "",
		});

		if (!this.driveClient.isConfigured()) {
			this.status = "unconfigured";
			this.statusDetail = "Connexion Google Drive requise";
		}

		if (typeof window !== "undefined") {
			this.onlineHandler = () => {
				if (this.disposed) return;
				if (this.status === "active" || (this.status === "error" && !this.fatalAuthError)) {
					void this.pollNow();
				}
			};
			window.addEventListener("online", this.onlineHandler);
		}
	}

	public subscribe(listener: (snap: DreamInboxWatcherSnapshot) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	public getArchiveDir(): string {
		return resolveDreamInboxArchiveDir(this.callbacks.getConfig().archiveDir);
	}

	public getSnapshot(): DreamInboxWatcherSnapshot {
		const cfg = this.callbacks.getConfig();
		const archiveDir = resolveDreamInboxArchiveDir(cfg.archiveDir);
		let pendingQueueCount = 0;
		let orchestratorActive = false;
		let orchestratorDispatchedCount = 0;
		let orchestratorWakeCount = 0;
		let orchestratorConversationId: string | null = null;
		let orchestratorLastRotatedReason: string | null = null;

		try {
			const q = readDreamInboxQueueSnapshot(archiveDir);
			pendingQueueCount = q.items.filter((it) => it.status === "pending").length;
			if (q.activeOrchestrator && isOrchestratorRecordExpectingWakeup(q.activeOrchestrator)) {
				orchestratorActive = true;
				orchestratorDispatchedCount = q.activeOrchestrator.dispatchedCount || 0;
				orchestratorConversationId = q.activeOrchestrator.conversationId || null;
			}
			if (q.lastOrchestratorConversation) {
				orchestratorWakeCount = q.lastOrchestratorConversation.wakeCount || 1;
				if (!orchestratorConversationId) {
					orchestratorConversationId = q.lastOrchestratorConversation.conversationId || null;
				}
				orchestratorLastRotatedReason = q.lastOrchestratorConversation.rotatedReason || null;
			}
		} catch {
			// non-fatal UI snapshot read
		}

		return {
			status: this.status,
			statusDetail: this.statusDetail,
			configured: this.driveClient.isConfigured(),
			folderName: (cfg.folderName || "Dream_Inbox").trim(),
			folderId: this.driveClient.getCachedFolderId() || cfg.folderId?.trim() || null,
			pollIntervalSec: Math.max(MIN_POLL_INTERVAL_SEC, Number(cfg.pollIntervalSec) || 20),
			archiveDir,
			lastPollAt: this.lastPollAt,
			lastError: this.lastError,
			currentFileName: this.currentFileName,
			processedCount: this.processedCount,
			pendingQueueCount,
			stabilizingCount: this.pendingStability.size,
			orchestratorActive,
			orchestratorDispatchedCount,
			orchestratorWakeCount,
			orchestratorConversationId,
			orchestratorLastRotatedReason,
			recentProcessed: this.recentProcessed.map((r) => ({ ...r })),
		};
	}

	private emit(): void {
		const snap = this.getSnapshot();
		for (const fn of this.listeners) {
			try {
				fn(snap);
			} catch (err) {
				console.error("[SlideFlow DreamInboxWatcher] Listener error:", err);
			}
		}
	}

	private clearTimer(): void {
		if (this.pollTimer !== null) {
			clearTimeout(this.pollTimer);
			this.pollTimer = null;
		}
	}

	private syncClientFromSettings(): DreamInboxWatcherConfig {
		const cfg = this.callbacks.getConfig();
		this.driveClient.updateConfig({
			clientId: cfg.clientId,
			clientSecret: cfg.clientSecret,
			refreshToken: cfg.refreshToken,
			folderName: cfg.folderName || "Dream_Inbox",
			folderId: cfg.folderId || "",
		});
		return cfg;
	}

	public onConfigChanged(): void {
		const cfg = this.syncClientFromSettings();
		if (!this.driveClient.isConfigured()) {
			this.clearTimer();
			this.status = "unconfigured";
			this.statusDetail = "Connexion Google Drive requise";
			this.lastError = null;
			this.emit();
			return;
		}

		if (this.status === "unconfigured") {
			if (cfg.autoStart) {
				this.start();
			} else {
				this.status = "stopped";
				this.statusDetail = "Prêt (arrêté)";
				this.emit();
			}
			return;
		}

		if (this.status === "active") {
			this.scheduleNextPoll(0);
		} else {
			this.emit();
		}
	}

	public start(): void {
		if (this.disposed) return;
		this.syncClientFromSettings();
		if (!this.driveClient.isConfigured()) {
			this.clearTimer();
			this.status = "unconfigured";
			this.statusDetail = "Connexion Google Drive requise";
			this.lastError = "Connectez Google Drive dans les réglages SlideFlow avant de démarrer le Watcher.";
			this.emit();
			return;
		}
		this.consecutiveErrors = 0;
		this.fatalAuthError = false;
		this.lastError = null;
		this.status = "active";
		this.statusDetail = "Actif — veille Dream_Inbox";
		this.emit();
		void this.pollNow();
	}

	public pause(): void {
		if (this.disposed) return;
		if (this.status !== "active" && this.status !== "processing" && this.status !== "error") {
			return;
		}
		this.clearTimer();
		this.status = "paused";
		this.statusDetail = "En pause";
		this.emit();
	}

	public resume(): void {
		if (this.disposed) return;
		this.syncClientFromSettings();
		if (!this.driveClient.isConfigured()) {
			this.status = "unconfigured";
			this.statusDetail = "Connexion Google Drive requise";
			this.emit();
			return;
		}
		this.consecutiveErrors = 0;
		this.fatalAuthError = false;
		this.lastError = null;
		this.status = "active";
		this.statusDetail = "Actif — veille Dream_Inbox";
		this.emit();
		void this.pollNow();
	}

	public stop(): void {
		this.clearTimer();
		this.pendingStability.clear();
		if (!this.driveClient.isConfigured()) {
			this.status = "unconfigured";
			this.statusDetail = "Connexion Google Drive requise";
		} else {
			this.status = "stopped";
			this.statusDetail = "Arrêté";
		}
		this.currentFileName = null;
		this.emit();
	}

	public restart(): void {
		if (this.disposed) return;
		this.clearTimer();
		this.pendingStability.clear();
		this.driveClient.resetCache();
		this.consecutiveErrors = 0;
		this.fatalAuthError = false;
		this.lastError = null;
		this.start();
	}

	public dispose(): void {
		this.disposed = true;
		this.clearTimer();
		this.pendingStability.clear();
		if (this.onlineHandler && typeof window !== "undefined") {
			window.removeEventListener("online", this.onlineHandler);
			this.onlineHandler = null;
		}
	}

	/**
	 * Called by SlideFlow whenever an Orchestrator job finishes (cleanly or with error).
	 * Releases the queue lock for that orchestrator and immediately launches a fresh one
	 * ONLY if new `pending` documents arrived during shutdown.
	 */
	public async onOrchestratorFinished(
		orchestratorId: string,
		exitCode: number,
		errorSummary?: string | null
	): Promise<void> {
		if (this.disposed || !orchestratorId) return;
		const archiveDir = this.getArchiveDir();
		let pendingCount = 0;
		try {
			const res = finalizeOrchestratorInQueue(archiveDir, orchestratorId, exitCode, errorSummary);
			pendingCount = res.pendingCount;
		} catch (err) {
			console.error("[SlideFlow DreamInboxWatcher] finalizeOrchestratorInQueue failed:", err);
		}
		this.emit();
		if (pendingCount > 0 && this.status !== "stopped" && this.status !== "paused") {
			await this.ensureOrchestratorForPendingQueue([]);
		}
	}

	/**
	 * Ensures an Orchestrator is running ONLY if there is >= 1 `pending` document in the local queue.
	 * Strictly serialized so rapid bursts or shutdown callbacks can never launch two Orchestrators.
	 */
	public async ensureOrchestratorForPendingQueue(
		newlyEnqueued: DreamInboxQueueItem[] = []
	): Promise<void> {
		if (this.disposed) return;
		if (this.orchestratorEnsurePromise) {
			await this.orchestratorEnsurePromise;
			// Re-check once after in-flight ensure settles if we had new docs
			if (newlyEnqueued.length === 0) return;
		}

		const run = this.runEnsureOrchestrator(newlyEnqueued);
		this.orchestratorEnsurePromise = run;
		try {
			await run;
		} finally {
			if (this.orchestratorEnsurePromise === run) {
				this.orchestratorEnsurePromise = null;
			}
		}
	}

	private async runEnsureOrchestrator(newlyEnqueued: DreamInboxQueueItem[]): Promise<void> {
		if (this.disposed) return;
		const archiveDir = this.getArchiveDir();
		const snapshot = readDreamInboxQueueSnapshot(archiveDir);
		const pendingCount = snapshot.items.filter((it) => it.status === "pending").length;

		// Strict invariant: NEVER spawn an idle Orchestrator when no document is waiting!
		if (pendingCount === 0) {
			return;
		}

		// Check if an existing Orchestrator is already alive (sentinel alive, grace window, OR active Hub turn)
		const existingOrch = snapshot.activeOrchestrator;
		if (existingOrch) {
			let alreadyAlive = isOrchestratorRecordExpectingWakeup(existingOrch);
			if (!alreadyAlive && existingOrch.conversationId && this.callbacks.isHubConversationRunning) {
				try {
					alreadyAlive = await this.callbacks.isHubConversationRunning(existingOrch.conversationId);
				} catch {
					alreadyAlive = false;
				}
			}

			if (alreadyAlive) {
				if (newlyEnqueued.length > 0) {
					await this.callbacks.onDocumentsQueuedForActiveOrchestrator?.(
						existingOrch,
						newlyEnqueued
					);
					for (const doc of newlyEnqueued) {
						this.recordProcessed({
							fileId: doc.fileId,
							fileName: doc.fileName,
							archivedPath: doc.archivedPath,
							conversationId: existingOrch.conversationId,
							jobId: existingOrch.jobId,
							processedAt: new Date().toISOString(),
							status: "queued",
							error: null,
						});
					}
					const label =
						newlyEnqueued.length === 1
							? `« ${newlyEnqueued[0].fileName} »`
							: `${newlyEnqueued.length} documents`;
					this.callbacks.onNotify?.(
						`📥 Dream_Inbox : ${label} archivé et ajouté à la file — réveil de l'Orchestrateur actif (< 2 s).`,
						7000
					);
				}
				this.emit();
				return;
			}
		}

		// No live Orchestrator -> claim all pending docs atomically & launch ONE single Orchestrator
		const orchestratorId = `orch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
		const jobId = `inbox_${orchestratorId}`;
		const claim = claimPendingForNewOrchestrator(archiveDir, {
			orchestratorId,
			jobId,
			backendMode: "hub",
			allowClaimEvenIfExisting: Boolean(existingOrch),
		});

		if (claim.action === "already_active") {
			if (claim.activeOrchestrator && newlyEnqueued.length > 0) {
				await this.callbacks.onDocumentsQueuedForActiveOrchestrator?.(
					claim.activeOrchestrator,
					newlyEnqueued
				);
			}
			this.emit();
			return;
		}
		if (claim.action === "empty" || claim.claimedItems.length === 0) {
			return;
		}

		try {
			this.statusDetail = `Lancement Orchestrateur (${claim.claimedItems.length} doc${
				claim.claimedItems.length > 1 ? "s" : ""
			})`;
			this.emit();

			const cfg = this.callbacks.getConfig();
			const launched = await this.callbacks.launchDreamInboxOrchestrator({
				orchestratorId,
				jobId,
				archiveDir,
				docs: claim.claimedItems,
				previousConversation: snapshot.lastOrchestratorConversation || null,
				reuseConversation: cfg.reuseOrchestratorConversation !== false,
			});

			for (const doc of claim.claimedItems) {
				this.recordProcessed({
					fileId: doc.fileId,
					fileName: doc.fileName,
					archivedPath: doc.archivedPath,
					conversationId: launched.conversationId,
					jobId: launched.jobId,
					processedAt: new Date().toISOString(),
					status: "launched",
					error: null,
				});
			}

			const label =
				claim.claimedItems.length === 1
					? `« ${claim.claimedItems[0].fileName} »`
					: `${claim.claimedItems.length} documents`;
			const reuseNote = launched.reusedConversation
				? `repris (#${launched.wakeCount || 2}, contexte & sous-agents conservés)`
				: launched.rotatedReason
					? `nouveau fil (rotation : ${launched.rotatedReason})`
					: "démarré (Gemini 4 Neon XHigh)";
			this.callbacks.onNotify?.(
				`📥 Dream_Inbox : Orchestrateur ${reuseNote} pour ${label}.`,
				7000
			);
			this.emit();
		} catch (err: any) {
			// Fail-Fast rollback: put claimed docs back to `pending` so nothing is ever lost
			rollbackOrchestratorLaunch(
				archiveDir,
				orchestratorId,
				claim.claimedItems.map((c) => c.id)
			);
			const errMsg = err?.message || String(err);
			this.lastError = `Orchestrateur : ${errMsg}`;
			console.error("[SlideFlow DreamInboxWatcher] Failed launching Orchestrator:", err);
			this.callbacks.onNotify?.(
				`❌ Dream_Inbox Orchestrateur : ${errMsg} (documents conservés en file).`,
				10_000
			);
			this.emit();
		}
	}

	private scheduleNextPoll(delayMs?: number): void {
		this.clearTimer();
		if (this.disposed) return;
		if (this.status !== "active" && this.status !== "error") return;

		const cfg = this.callbacks.getConfig();
		const baseMs = Math.max(MIN_POLL_INTERVAL_SEC, Number(cfg.pollIntervalSec) || 20) * 1000;
		const effectiveDelay =
			delayMs !== undefined
				? Math.max(0, delayMs)
				: this.consecutiveErrors > 0
					? Math.min(MAX_BACKOFF_MS, baseMs * Math.pow(2, Math.min(3, this.consecutiveErrors)))
					: baseMs;

		this.pollTimer = setTimeout(() => {
			this.pollTimer = null;
			void this.pollNow();
		}, effectiveDelay);
	}

	public async pollNow(forceManual: boolean = false): Promise<void> {
		if (this.disposed || this.pollInProgress) return;
		const cfg = this.syncClientFromSettings();
		if (!this.driveClient.isConfigured()) {
			this.clearTimer();
			this.status = "unconfigured";
			this.statusDetail = "Connexion Google Drive requise";
			this.emit();
			return;
		}

		const prevStatus = this.status;
		if (!forceManual && (prevStatus === "stopped" || prevStatus === "paused")) {
			return;
		}

		this.pollInProgress = true;
		this.clearTimer();

		try {
			const { folderId, files } = await this.driveClient.listInboxFiles();
			this.lastPollAt = new Date().toISOString();
			this.consecutiveErrors = 0;
			this.fatalAuthError = false;
			this.lastError = null;
			// Immediately recover from transient network error before inspecting files (which may be empty/stabilizing)
			if (!this.disposed && this.status === "error") {
				this.status = "active";
			}

			if (folderId && folderId !== (cfg.folderId || "").trim()) {
				this.callbacks.onFolderIdResolved?.(folderId);
			}

			const archiveDir = resolveDreamInboxArchiveDir(cfg.archiveDir);
			const pollIntervalSec = Math.max(MIN_POLL_INTERVAL_SEC, Number(cfg.pollIntervalSec) || 20);
			const currentFileIds = new Set(files.map((f) => f.id));
			for (const staleId of Array.from(this.pendingStability.keys())) {
				if (!currentFileIds.has(staleId)) {
					this.pendingStability.delete(staleId);
				}
			}
			const newlyEnqueued: DreamInboxQueueItem[] = [];

			// Step 1-3: Check content stability; ingest ONLY stabilized non-empty files
			for (const file of files) {
				if (this.disposed || this.status === "stopped") break;
				if (this.inFlightFileIds.has(file.id)) continue;
				const enqueued = await this.ingestSingleFileToQueue(file, archiveDir, pollIntervalSec);
				if (enqueued) {
					newlyEnqueued.push(enqueued);
				}
			}

			// Step 4: Launch Orchestrator on-demand (for newly enqueued OR leftover pending docs at startup/wake)
			if (!this.disposed && this.status !== "stopped") {
				await this.ensureOrchestratorForPendingQueue(newlyEnqueued);
			}

			if (!this.disposed && this.status !== "stopped" && this.status !== "paused") {
				if (prevStatus === "paused") {
					this.status = "paused";
					this.statusDetail = "En pause";
				} else if (prevStatus === "stopped") {
					this.status = "stopped";
					this.statusDetail = "Arrêté";
				} else {
					this.status = "active";
					const stabilizingCount = this.pendingStability.size;
					if (stabilizingCount === 1) {
						const onlyProbe = this.pendingStability.values().next().value as FileStabilityProbe;
						this.statusDetail =
							onlyProbe.lastByteLen === 0
								? `Écriture en cours (vide) : ${onlyProbe.fileName}`
								: `Stabilisation (${onlyProbe.lastByteLen} o) : ${onlyProbe.fileName}`;
					} else if (stabilizingCount > 1) {
						this.statusDetail = `Stabilisation (${stabilizingCount} docs en écriture…)`;
					} else {
						this.statusDetail = files.length === 0 ? "Actif — dossier vide" : "Actif — veille Dream_Inbox";
					}
				}
			}
			this.currentFileName = null;
			this.emit();
		} catch (err: any) {
			const errMsg = err?.message || String(err);
			this.lastError = errMsg;
			this.currentFileName = null;
			console.error("[SlideFlow DreamInboxWatcher] Poll error:", err);

			if (err instanceof DreamInboxAuthError || err?.fatalAuth === true) {
				this.consecutiveErrors = 0;
				this.fatalAuthError = true;
				this.status = "error";
				this.statusDetail = "Autorisation Google Drive requise";
				this.clearTimer();
				this.callbacks.onNotify?.(`Dream_Inbox Watcher : ${errMsg}`, 10_000);
				this.emit();
				return;
			}

			this.consecutiveErrors += 1;
			if (this.status !== "paused" && this.status !== "stopped") {
				this.status = "error";
				this.statusDetail = "Erreur réseau — nouvelle tentative auto…";
			}
			this.emit();
		} finally {
			this.pollInProgress = false;
			if (!this.disposed && (this.status === "active" || (this.status === "error" && !this.fatalAuthError))) {
				this.scheduleNextPoll();
			}
		}
	}

	private recordProcessed(rec: DreamInboxProcessedRecord): void {
		this.recentProcessed.unshift(rec);
		if (this.recentProcessed.length > MAX_RECENT_PROCESSED) {
			this.recentProcessed.length = MAX_RECENT_PROCESSED;
		}
	}

	/**
	 * Checks content stability first (two consecutive polls with identical UTF-8 SHA-256,
	 * byte length, `modifiedTime`, and `version` across >= 1 configured poll interval), then
	 * executes the strict transactional ingestion sequence for one stabilized Drive document:
	 *   1) Archive locally outside the vault (verified non-empty)
	 *   2) Trash on Google Drive & verify `trashed === true`
	 *   3) Enqueue as `pending` in `_dream_inbox_queue.json`
	 */
	private async ingestSingleFileToQueue(
		file: DriveInboxFile,
		archiveDir: string,
		pollIntervalSec: number
	): Promise<DreamInboxQueueItem | null> {
		this.inFlightFileIds.add(file.id);

		let archivedPath = "";
		try {
			// Step 0: Download current snapshot & evaluate two-poll stability before touching Drive
			const content = await this.driveClient.downloadFileText(file);
			const trimmed = content.trim();
			const decision = evaluateDreamInboxFileStability(
				this.pendingStability.get(file.id),
				file,
				trimmed,
				Date.now(),
				pollIntervalSec
			);

			if (decision.action !== "ready") {
				this.pendingStability.set(file.id, decision.probe);
				if (decision.shouldWarnStaleEmpty) {
					const mins = Math.max(1, Math.round(decision.staleEmptyThresholdMs / 60_000));
					this.callbacks.onNotify?.(
						`⚠️ Dream_Inbox : « ${file.name} » reste vide depuis plus de ${mins} min (en attente de contenu).`,
						8_000
					);
				}
				return null;
			}

			// Document content & metadata are verified stable across >= 1 full poll interval
			this.status = "processing";
			this.currentFileName = file.name;
			this.statusDetail = `Traitement : ${file.name}`;
			this.emit();

			// Step 0.5: Purely deterministic Oral Positive Diffs validation (`[DIFF_VALIDATIONS]`)
			// Runs in code without involving any LLM agent and strips the validation block before archival.
			const validationParse = extractAndStripDreamInboxDiffValidations(content);
			if (validationParse.diffIds.length > 0 && this.callbacks.onValidateOralDiffIds) {
				this.statusDetail = `Validation diffs orales (${validationParse.diffIds.length}) : ${file.name}`;
				this.emit();
				await this.callbacks.onValidateOralDiffIds(validationParse.diffIds, file);
			}

			// Edge case: if the document contained ONLY a `[DIFF_VALIDATIONS]` block and no directives,
			// trash it cleanly on Drive without waking the Orchestrator.
			if (validationParse.foundBlock && !validationParse.cleanedContent.trim()) {
				this.statusDetail = `Suppression Drive : ${file.name}`;
				this.emit();
				await this.driveClient.trashFile(file.id);
				this.pendingStability.delete(file.id);
				this.processedCount += 1;
				this.recordProcessed({
					fileId: file.id,
					fileName: file.name,
					archivedPath: "",
					conversationId: null,
					jobId: null,
					processedAt: new Date().toISOString(),
					status: "launched",
					error: null,
				});
				return null;
			}

			const contentForArchive = validationParse.foundBlock
				? validationParse.cleanedContent
				: content;

			// Step 1: Persist verified local archive outside vault (with `[DIFF_VALIDATIONS]` stripped)
			this.statusDetail = `Archivage : ${file.name}`;
			this.emit();
			archivedPath = writeDreamInboxLocalArchive(archiveDir, file, contentForArchive);

			// Step 2: Trash on Google Drive & strictly verify BEFORE enqueuing
			this.statusDetail = `Suppression Drive : ${file.name}`;
			this.emit();
			await this.driveClient.trashFile(file.id);
			this.pendingStability.delete(file.id);

			// Step 3: Enqueue in off-vault local queue
			this.statusDetail = `Mise en file : ${file.name}`;
			this.emit();
			const { item } = enqueueDreamInboxDocument(archiveDir, {
				fileId: file.id,
				fileName: file.name,
				archivedPath,
				modifiedTime: file.modifiedTime || new Date().toISOString(),
			});

			this.processedCount += 1;
			return item;
		} catch (err: any) {
			const errMsg = err?.message || String(err);
			console.error(`[SlideFlow DreamInboxWatcher] Failed ingesting "${file.name}":`, err);
			this.lastError = `${file.name} : ${errMsg}`;
			this.recordProcessed({
				fileId: file.id,
				fileName: file.name,
				archivedPath,
				conversationId: null,
				jobId: null,
				processedAt: new Date().toISOString(),
				status: "error",
				error: errMsg,
			});
			this.callbacks.onNotify?.(
				`❌ Dream_Inbox Watcher (« ${file.name} ») : ${errMsg}`,
				10_000
			);
			if (err instanceof DreamInboxAuthError || err?.fatalAuth === true) {
				throw err;
			}
			return null;
		} finally {
			this.inFlightFileIds.delete(file.id);
		}
	}
}
