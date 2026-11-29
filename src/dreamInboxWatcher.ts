/**
 * dreamInboxWatcher.ts — Stateful, Obsidian-lifecycle Google Drive `Dream_Inbox` Watcher for SlideFlow.
 *
 * Safe transactional sequence per detected file (zero duplicate execution):
 *   1. Download / export text from Google Drive and save an off-vault UTF-8 archive copy on disk
 *      (verifying non-empty write).
 *   2. Move the file to Google Drive trash and verify `trashed === true` BEFORE launching the agent
 *      (prevents re-runs on crash and prevents daily `/dream` from double-processing).
 *   3. Launch a native `/one-shot` conversation inside the primary Antigravity Desktop Hub
 *      (exact same pipeline & AGY Sidebar "En cours" tracking as SlideFlow review comments).
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
	DreamInboxAuthError,
	DreamInboxDriveClient,
	DriveInboxFile,
} from "./dreamInboxDriveClient";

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
	status: "launched" | "error";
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
}

export interface DreamInboxLaunchInput {
	fileId: string;
	fileName: string;
	archivedPath: string;
	content: string;
	modifiedTime: string;
}

export interface DreamInboxLaunchResult {
	jobId: string;
	conversationId: string | null;
}

export interface DreamInboxWatcherCallbacks {
	getConfig: () => DreamInboxWatcherConfig;
	onFolderIdResolved?: (folderId: string) => void;
	onNotify?: (message: string, durationMs?: number) => void;
	launchOneShotForInboxDoc: (
		doc: DreamInboxLaunchInput
	) => Promise<DreamInboxLaunchResult>;
}

const MAX_RECENT_PROCESSED = 5;
const MIN_POLL_INTERVAL_SEC = 10;
const MAX_BACKOFF_MS = 120_000;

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

/**
 * Best-effort sync with `~/.aivc/dream_inbox_processed.json` so CLI `/dream` stays aligned
 * with files already archived & trashed by the SlideFlow Watcher.
 */
function recordProcessedInLocalRegistry(
	file: DriveInboxFile,
	archivedPath: string
): void {
	try {
		const aivcDir = path.join(os.homedir(), ".aivc");
		const regPath = path.join(aivcDir, "dream_inbox_processed.json");
		let reg: { processed: Record<string, any> } = { processed: {} };
		if (fs.existsSync(regPath)) {
			const parsed = JSON.parse(fs.readFileSync(regPath, "utf8"));
			if (parsed && typeof parsed === "object" && parsed.processed) {
				reg = parsed;
			}
		} else {
			fs.mkdirSync(aivcDir, { recursive: true });
		}

		const entry = {
			trashed_at: new Date().toISOString(),
			method: "slideflow_watcher_drive_api",
			name: file.name,
			doc_id: file.id,
			local_path: archivedPath,
		};
		reg.processed[file.id] = entry;
		if (file.name) {
			reg.processed[file.name] = entry;
			const stem = sanitizeArchiveStem(file.name, file.id);
			if (stem) reg.processed[stem] = entry;
		}
		fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), "utf8");
	} catch (err) {
		console.warn("[SlideFlow DreamInboxWatcher] Local registry update skipped:", err);
	}
}

export function buildDreamInboxOneShotPrompt(doc: DreamInboxLaunchInput): string {
	const safeName = (doc.fileName || "Document Dream_Inbox").replace(/"/g, "'");
	const safePath = (doc.archivedPath || "").replace(/"/g, "'");
	return [
		"/one-shot",
		"",
		"Nouveau document déposé dans Dream_Inbox (Google Drive) — déjà archivé localement hors coffre et déplacé dans la corbeille Google Drive par le Watcher SlideFlow (aucune action Drive requise).",
		"",
		`- Document d'origine : ${safeName} (ID Drive : ${doc.fileId})`,
		`- Archive locale exacte : ${doc.archivedPath}`,
		"",
		"Traite et implémente intégralement les demandes ci-dessous en autonomie (/one-shot), mets à jour les Notes Maîtresses Obsidian concernées (en conservant les citations verbatim exactes d'Henri avec l'archive locale comme source primaire) et actualise project-memory si applicable.",
		"",
		`<dream_inbox_document filename="${safeName}" drive_id="${doc.fileId}" archive_path="${safePath}">`,
		doc.content,
		"</dream_inbox_document>",
	].join("\n");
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
	private inFlightFileIds: Set<string> = new Set();
	private consecutiveErrors: number = 0;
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
				if (this.status === "active" || (this.status === "error" && this.consecutiveErrors > 0)) {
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

	public getSnapshot(): DreamInboxWatcherSnapshot {
		const cfg = this.callbacks.getConfig();
		return {
			status: this.status,
			statusDetail: this.statusDetail,
			configured: this.driveClient.isConfigured(),
			folderName: (cfg.folderName || "Dream_Inbox").trim(),
			folderId: this.driveClient.getCachedFolderId() || cfg.folderId?.trim() || null,
			pollIntervalSec: Math.max(MIN_POLL_INTERVAL_SEC, Number(cfg.pollIntervalSec) || 20),
			archiveDir: resolveDreamInboxArchiveDir(cfg.archiveDir),
			lastPollAt: this.lastPollAt,
			lastError: this.lastError,
			currentFileName: this.currentFileName,
			processedCount: this.processedCount,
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
		this.lastError = null;
		this.status = "active";
		this.statusDetail = "Actif — veille Dream_Inbox";
		this.emit();
		void this.pollNow();
	}

	public stop(): void {
		this.clearTimer();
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
		this.driveClient.resetCache();
		this.consecutiveErrors = 0;
		this.lastError = null;
		this.start();
	}

	public dispose(): void {
		this.disposed = true;
		this.clearTimer();
		if (this.onlineHandler && typeof window !== "undefined") {
			window.removeEventListener("online", this.onlineHandler);
			this.onlineHandler = null;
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
			this.lastError = null;

			if (folderId && folderId !== (cfg.folderId || "").trim()) {
				this.callbacks.onFolderIdResolved?.(folderId);
			}

			if (files.length === 0) {
				if (prevStatus === "paused") {
					this.status = "paused";
					this.statusDetail = "En pause";
				} else if (prevStatus === "stopped") {
					this.status = "stopped";
					this.statusDetail = "Arrêté";
				} else {
					this.status = "active";
					this.statusDetail = "Actif — dossier vide";
				}
				this.currentFileName = null;
				this.emit();
				return;
			}

			for (const file of files) {
				if (this.disposed || this.status === "stopped") break;
				if (this.inFlightFileIds.has(file.id)) continue;
				await this.processSingleFile(file, resolveDreamInboxArchiveDir(cfg.archiveDir));
			}

			if (!this.disposed && this.status === "processing") {
				if (prevStatus === "paused") {
					this.status = "paused";
					this.statusDetail = "En pause";
				} else if (prevStatus === "stopped") {
					this.status = "stopped";
					this.statusDetail = "Arrêté";
				} else {
					this.status = "active";
					this.statusDetail = "Actif — veille Dream_Inbox";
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
				// Fatal auth/scope error: stop polling until user reconnects Google Drive
				this.consecutiveErrors = 0;
				this.status = "error";
				this.statusDetail = "Autorisation Google Drive requise";
				this.clearTimer();
				this.callbacks.onNotify?.(`Dream_Inbox Watcher : ${errMsg}`, 10_000);
				this.emit();
				return;
			}

			// Transient network/API error: keep retrying with bounded backoff
			this.consecutiveErrors += 1;
			if (this.status !== "paused" && this.status !== "stopped") {
				this.status = "error";
				this.statusDetail = "Erreur réseau — nouvelle tentative auto…";
			}
			this.emit();
		} finally {
			this.pollInProgress = false;
			if (!this.disposed && (this.status === "active" || (this.status === "error" && this.consecutiveErrors > 0))) {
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
	 * Executes the strict 3-step transactional sequence for one detected Drive document:
	 *   1) Download & archive locally outside the vault (verified non-empty)
	 *   2) Trash on Google Drive & verify `trashed === true` BEFORE launching the agent
	 *   3) Launch native `/one-shot` conversation in Antigravity Hub
	 */
	private async processSingleFile(file: DriveInboxFile, archiveDir: string): Promise<void> {
		this.inFlightFileIds.add(file.id);
		this.status = "processing";
		this.currentFileName = file.name;
		this.statusDetail = `Téléchargement : ${file.name}`;
		this.emit();

		let archivedPath = "";
		try {
			// Step 1: Download content & persist local archive outside vault
			const content = await this.driveClient.downloadFileText(file);
			archivedPath = writeDreamInboxLocalArchive(archiveDir, file, content);

			// Step 2: Trash on Google Drive & strictly verify BEFORE launching agent
			this.statusDetail = `Suppression Drive : ${file.name}`;
			this.emit();
			await this.driveClient.trashFile(file.id);
			recordProcessedInLocalRegistry(file, archivedPath);

			// Step 3: Launch native /one-shot session in Antigravity Hub
			this.statusDetail = `Lancement AGY : ${file.name}`;
			this.emit();
			const launched = await this.callbacks.launchOneShotForInboxDoc({
				fileId: file.id,
				fileName: file.name,
				archivedPath,
				content,
				modifiedTime: file.modifiedTime || new Date().toISOString(),
			});

			this.processedCount += 1;
			this.recordProcessed({
				fileId: file.id,
				fileName: file.name,
				archivedPath,
				conversationId: launched.conversationId,
				jobId: launched.jobId,
				processedAt: new Date().toISOString(),
				status: "launched",
				error: null,
			});
			this.callbacks.onNotify?.(
				`📥 Dream_Inbox : « ${file.name} » archivé, retiré de Drive et lancé dans Antigravity.`,
				7000
			);
		} catch (err: any) {
			const errMsg = err?.message || String(err);
			console.error(`[SlideFlow DreamInboxWatcher] Failed processing "${file.name}":`, err);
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
			// Re-throw fatal auth errors so poll loop pauses cleanly
			if (err instanceof DreamInboxAuthError || err?.fatalAuth === true) {
				throw err;
			}
		} finally {
			this.inFlightFileIds.delete(file.id);
		}
	}
}
