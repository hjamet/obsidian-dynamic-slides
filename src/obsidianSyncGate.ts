/**
 * obsidianSyncGate.ts — Event-driven Obsidian Sync readiness gate for SlideFlow.
 *
 * Built from direct inspection of Obsidian's internal Sync plugin (`obsidian-1.15.1.asar`, `app.js`):
 * - Accessor: `app.internalPlugins.getPluginById("sync")` (same primitive as Obsidian CLI `sync:status`).
 * - Finite language-independent state: `sync.getStatus()` ->
 *     `"uninitialized" | "disconnected" | "error" | "paused" | "syncing" | "synced"`.
 * - Native transition event: `sync.on("status-change", cb)` / `sync.offref(ref)`.
 * - Critical startup / wake-from-sleep race condition handled explicitly:
 *   `server.connect()` resolves right after `{res: "ok"}` BEFORE the server finishes streaming
 *   remote `push` frames into `newServerFiles` and sends `{op: "ready"}` (which sets `sync.ready = true`
 *   at the tail of `notifyQueue`). Checking `sync.ready === true`, `sync.initialized === true`,
 *   `sync.server.isConnected()`, `lastMessageTs` freshness against Obsidian's real WebSocket heartbeat
 *   constants (`BSe = 20s`, `NSe = 10s`, `jse = 120s`), `sync.getStatus() === "synced"`,
 *   `sync.syncStatus === "Fully synced"`, and `sync.newServerFiles.length === 0` eliminates arbitrary
 *   startup grace timers while never running against stale pre-sync state or while offline/paused.
 */

import { App, EventRef } from "obsidian";

/** Obsidian Sync WebSocket heartbeat interval (`BSe` in Obsidian core `app.js`). */
export const OBSIDIAN_SYNC_HEARTBEAT_MS = 20_000;
/** Obsidian Sync WebSocket ping idle threshold (`NSe` in Obsidian core `app.js`). */
export const OBSIDIAN_SYNC_PING_IDLE_MS = 10_000;
/**
 * Maximum age of `server.lastMessageTs` before a socket is treated as potentially half-open
 * after OS sleep/wake (`BSe + NSe + 15s` RTT margin = 45 s).
 */
export const OBSIDIAN_SYNC_SOCKET_STALE_MS =
	OBSIDIAN_SYNC_HEARTBEAT_MS + OBSIDIAN_SYNC_PING_IDLE_MS + 15_000;

export type ObsidianSyncGateMode =
	| "disabled"
	| "ready"
	| "uninitialized"
	| "connecting"
	| "syncing"
	| "paused"
	| "error"
	| "stale_socket";

export interface ObsidianSyncGateStatus {
	mode: ObsidianSyncGateMode;
	canRun: boolean;
	detail: string;
	rawStatus: string;
	syncStatusText: string;
	pendingServerFiles: number;
	watchersFileSyncAllowed: boolean;
	watchersFileSyncWarning: string | null;
}

export interface InternalSyncFilterLike {
	allowTypes?: Set<string> | string[];
	allowSpecialFiles?: Set<string> | string[];
	ignoreFolders?: string[];
	allowSyncFile?: (filePath: string, isFolder?: boolean) => boolean;
}

export interface InternalSyncServerLike {
	isConnected?: () => boolean;
	isConnecting?: () => boolean;
	hasConnection?: () => boolean;
	lastMessageTs?: number;
}

export interface InternalSyncInstanceLike {
	initialized?: boolean;
	ready?: boolean;
	vaultId?: string;
	pause?: boolean;
	syncing?: boolean;
	error?: boolean;
	syncStatus?: string;
	fileRetry?: Record<string, unknown>;
	newServerFiles?: unknown[];
	filter?: InternalSyncFilterLike | null;
	server?: InternalSyncServerLike | null;
	getStatus?: () => string;
	requestSync?: () => Promise<void> | void;
	on?: (name: string, callback: (...args: any[]) => any) => EventRef;
	offref?: (ref: EventRef) => void;
}

export interface InternalSyncPluginLike {
	enabled?: boolean;
	instance?: InternalSyncInstanceLike | null;
}

export function getInternalSyncPlugin(app: App | null | undefined): InternalSyncPluginLike | null {
	const internalPlugins = (app as any)?.internalPlugins;
	if (!internalPlugins) return null;
	if (typeof internalPlugins.getPluginById === "function") {
		const found = internalPlugins.getPluginById("sync");
		if (found) return found as InternalSyncPluginLike;
	}
	const fromMap = internalPlugins.plugins?.["sync"];
	return fromMap ? (fromMap as InternalSyncPluginLike) : null;
}

function inspectWatchersFileSyncAllowed(
	sync: InternalSyncInstanceLike | null | undefined,
	watchersFilePath: string = "_agents/slideflow_watchers.json"
): { allowed: boolean; warning: string | null } {
	const filter = sync?.filter;
	if (!filter) {
		return { allowed: true, warning: null };
	}

	const normPath = watchersFilePath.replace(/\\/g, "/").replace(/^\/+/, "");
	const allowTypesHas = (t: string): boolean | null => {
		if (!filter.allowTypes) return null;
		if (filter.allowTypes instanceof Set) return filter.allowTypes.has(t);
		if (Array.isArray(filter.allowTypes)) return filter.allowTypes.includes(t);
		return null;
	};
	const isIgnoredByFolder =
		Array.isArray(filter.ignoreFolders) &&
		filter.ignoreFolders.some(
			(folder) => typeof folder === "string" && normPath.startsWith(`${folder.replace(/\/+$/, "")}/`)
		);

	if (typeof filter.allowSyncFile === "function") {
		const allowed = Boolean(filter.allowSyncFile(normPath, false));
		if (allowed) {
			return { allowed: true, warning: null };
		}
		if (isIgnoredByFolder) {
			return {
				allowed: false,
				warning: `Le dossier de ${normPath} est exclu d'Obsidian Sync sur ce PC : retirez-le des dossiers exclus pour synchroniser les réveils.`,
			};
		}
		if (allowTypesHas("unsupported") === false) {
			return {
				allowed: false,
				warning: `Obsidian Sync ne synchronise pas ${normPath} sur ce PC : activez « Synchroniser tous les autres types de fichiers » dans Réglages → Sync.`,
			};
		}
		return {
			allowed: false,
			warning: `Obsidian Sync exclut actuellement ${normPath} sur ce PC — vérifiez la synchronisation sélective.`,
		};
	}

	if (isIgnoredByFolder) {
		return {
			allowed: false,
			warning: `Le dossier de ${normPath} est exclu d'Obsidian Sync sur ce PC : retirez-le des dossiers exclus pour synchroniser les réveils.`,
		};
	}
	if (allowTypesHas("unsupported") === false) {
		return {
			allowed: false,
			warning: `Obsidian Sync ne synchronise pas ${normPath} sur ce PC : activez « Synchroniser tous les autres types de fichiers » dans Réglages → Sync.`,
		};
	}
	return { allowed: true, warning: null };
}

/**
 * Pure, deterministic inspection of Obsidian Sync readiness (zero sleep, zero arbitrary delay).
 */
export function inspectObsidianSyncGate(
	app: App | null | undefined,
	nowMs: number = Date.now(),
	watchersFilePath: string = "_agents/slideflow_watchers.json"
): ObsidianSyncGateStatus {
	const syncPlugin = getInternalSyncPlugin(app);
	if (!syncPlugin || syncPlugin.enabled !== true) {
		return {
			mode: "disabled",
			canRun: true,
			detail: "Obsidian Sync non activé",
			rawStatus: "disabled",
			syncStatusText: "",
			pendingServerFiles: 0,
			watchersFileSyncAllowed: true,
			watchersFileSyncWarning: null,
		};
	}

	const sync = syncPlugin.instance;
	if (!sync) {
		return {
			mode: "uninitialized",
			canRun: false,
			detail: "Instance Obsidian Sync non prête",
			rawStatus: "uninitialized",
			syncStatusText: "",
			pendingServerFiles: 0,
			watchersFileSyncAllowed: true,
			watchersFileSyncWarning: null,
		};
	}

	const fileSyncCheck = inspectWatchersFileSyncAllowed(sync, watchersFilePath);
	const syncFileFields = {
		watchersFileSyncAllowed: fileSyncCheck.allowed,
		watchersFileSyncWarning: fileSyncCheck.warning,
	};

	const rawStatus =
		typeof sync.getStatus === "function"
			? String(sync.getStatus() || "").trim().toLowerCase()
			: sync.initialized === false
				? "uninitialized"
				: !sync.vaultId
					? "disconnected"
					: sync.error
						? "error"
						: sync.pause
							? "paused"
							: sync.syncing
								? "syncing"
								: "synced";

	const syncStatusText = typeof sync.syncStatus === "string" ? sync.syncStatus.trim() : "";
	const pendingServerFiles = Array.isArray(sync.newServerFiles) ? sync.newServerFiles.length : 0;

	if (rawStatus === "disconnected" || (sync.initialized === true && !sync.vaultId)) {
		return {
			mode: "disabled",
			canRun: true,
			detail: "Aucun coffre Obsidian Sync configuré",
			rawStatus: "disconnected",
			syncStatusText,
			pendingServerFiles: 0,
			watchersFileSyncAllowed: true,
			watchersFileSyncWarning: null,
		};
	}

	if (rawStatus === "uninitialized" || sync.initialized === false) {
		return {
			mode: "uninitialized",
			canRun: false,
			detail: "Initialisation Obsidian Sync…",
			rawStatus: "uninitialized",
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	if (rawStatus === "paused" || sync.pause === true) {
		return {
			mode: "paused",
			canRun: false,
			detail: "Obsidian Sync en pause — réveils suspendus",
			rawStatus: "paused",
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	if (rawStatus === "error" || sync.error === true) {
		const retryKeys =
			sync.fileRetry && typeof sync.fileRetry === "object"
				? Object.keys(sync.fileRetry)
				: [];
		const watchersInRetry = retryKeys.some((k) =>
			k.replace(/\\/g, "/").toLowerCase().endsWith("_agents/slideflow_watchers.json")
		);
		const unrelatedFileRetryOnly =
			sync.error !== true &&
			retryKeys.length > 0 &&
			!watchersInRetry &&
			sync.initialized === true &&
			sync.ready === true &&
			sync.syncing !== true &&
			pendingServerFiles === 0 &&
			Boolean(sync.server && (typeof sync.server.isConnected !== "function" || sync.server.isConnected()));

		if (unrelatedFileRetryOnly) {
			const server = sync.server;
			if (
				server &&
				typeof server.lastMessageTs === "number" &&
				server.lastMessageTs > 0 &&
				nowMs - server.lastMessageTs > OBSIDIAN_SYNC_SOCKET_STALE_MS
			) {
				return {
					mode: "stale_socket",
					canRun: false,
					detail: "Vérification de la connexion Obsidian Sync après veille…",
					rawStatus,
					syncStatusText,
					pendingServerFiles,
					...syncFileFields,
				};
			}
			return {
				mode: "ready",
				canRun: true,
				detail: `Obsidian Sync prêt (${retryKeys.length} autre${retryKeys.length > 1 ? "s" : ""} fichier${retryKeys.length > 1 ? "s" : ""} en retry)`,
				rawStatus: "error",
				syncStatusText,
				pendingServerFiles: 0,
				...syncFileFields,
			};
		}

		return {
			mode: "error",
			canRun: false,
			detail: syncStatusText
				? `Obsidian Sync en erreur (${syncStatusText})`
				: "Obsidian Sync en erreur — réveils suspendus",
			rawStatus: "error",
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	if (rawStatus === "syncing" || sync.syncing === true || pendingServerFiles > 0) {
		return {
			mode: "syncing",
			canRun: false,
			detail: syncStatusText || "Synchronisation Obsidian en cours…",
			rawStatus: "syncing",
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	// Guard against the startup / reconnect window where `connect()` resolved on `{res: "ok"}`
	// before `{op: "ready"}` and initial server pushes finished flowing through `notifyQueue`.
	if (sync.ready === false) {
		return {
			mode: "connecting",
			canRun: false,
			detail: syncStatusText || "Attente du signal ready Obsidian Sync…",
			rawStatus,
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	const server = sync.server;
	if (server) {
		if (typeof server.isConnected === "function" && !server.isConnected()) {
			return {
				mode: "connecting",
				canRun: false,
				detail: "Reconnexion WebSocket Obsidian Sync…",
				rawStatus,
				syncStatusText,
				pendingServerFiles,
				...syncFileFields,
			};
		}
		if (
			typeof server.lastMessageTs === "number" &&
			server.lastMessageTs > 0 &&
			nowMs - server.lastMessageTs > OBSIDIAN_SYNC_SOCKET_STALE_MS
		) {
			return {
				mode: "stale_socket",
				canRun: false,
				detail: "Vérification de la connexion Obsidian Sync après veille…",
				rawStatus,
				syncStatusText,
				pendingServerFiles,
				...syncFileFields,
			};
		}
	} else if (sync.vaultId) {
		return {
			mode: "connecting",
			canRun: false,
			detail: "Connexion au serveur Obsidian Sync…",
			rawStatus,
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	if (rawStatus !== "synced") {
		return {
			mode: "syncing",
			canRun: false,
			detail: syncStatusText || `Obsidian Sync : ${rawStatus}`,
			rawStatus,
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	if (syncStatusText && syncStatusText.toLowerCase() !== "fully synced") {
		return {
			mode: "syncing",
			canRun: false,
			detail: syncStatusText,
			rawStatus,
			syncStatusText,
			pendingServerFiles,
			...syncFileFields,
		};
	}

	return {
		mode: "ready",
		canRun: true,
		detail: "Obsidian Sync à jour",
		rawStatus: "synced",
		syncStatusText: syncStatusText || "Fully synced",
		pendingServerFiles: 0,
		...syncFileFields,
	};
}

/**
 * Event-driven wrapper around Obsidian Sync's internal `status-change` event.
 */
export class ObsidianSyncGate {
	private app: App;
	private listeners: Set<(status: ObsidianSyncGateStatus) => void> = new Set();
	private syncEventRef: EventRef | null = null;
	private attachedSyncInstance: InternalSyncInstanceLike | null = null;
	private lastSignature: string = "";
	private recoveryPollTimer: ReturnType<typeof setInterval> | null = null;

	constructor(app: App) {
		this.app = app;
	}

	public getStatus(nowMs: number = Date.now()): ObsidianSyncGateStatus {
		this.ensureEventAttached();
		const status = inspectObsidianSyncGate(this.app, nowMs);
		this.syncRecoveryPollState(status);
		return status;
	}

	/**
	 * Asks Obsidian Sync to run a fresh pass when a socket looks stale after OS sleep
	 * or has not yet connected (`connecting` / `stale_socket`).
	 */
	public nudgeSyncIfNeeded(): void {
		const syncPlugin = getInternalSyncPlugin(this.app);
		const sync = syncPlugin?.enabled ? syncPlugin.instance : null;
		if (!sync || !sync.vaultId || sync.pause || sync.syncing) return;
		const st = inspectObsidianSyncGate(this.app);
		this.syncRecoveryPollState(st);
		if (st.mode === "stale_socket" || st.mode === "connecting") {
			try {
				void sync.requestSync?.();
			} catch (err) {
				console.warn("[SlideFlow ObsidianSyncGate] requestSync failed:", err);
			}
		}
	}

	public subscribe(listener: (status: ObsidianSyncGateStatus) => void): () => void {
		this.listeners.add(listener);
		this.ensureEventAttached();
		this.syncRecoveryPollState(inspectObsidianSyncGate(this.app));
		return () => {
			this.listeners.delete(listener);
			if (this.listeners.size === 0) {
				this.stopRecoveryPoll();
			}
		};
	}

	public dispose(): void {
		this.stopRecoveryPoll();
		this.detachEvent();
		this.listeners.clear();
	}

	private syncRecoveryPollState(status: ObsidianSyncGateStatus): void {
		// Obsidian's WebSocket `pong` refreshes `lastMessageTs` without firing `status-change`;
		// also before Sync finishes loading, `sync.instance` may not exist yet. Poll every 5s
		// ONLY while waiting on those transient states, then stop immediately.
		const needsRecoveryPoll =
			this.listeners.size > 0 &&
			(status.mode === "stale_socket" ||
				status.mode === "uninitialized" ||
				!this.attachedSyncInstance);
		if (needsRecoveryPoll && this.recoveryPollTimer === null) {
			this.recoveryPollTimer = setInterval(() => {
				this.ensureEventAttached();
				this.emitIfChanged();
			}, 5_000);
		} else if (!needsRecoveryPoll && this.recoveryPollTimer !== null) {
			this.stopRecoveryPoll();
		}
	}

	private stopRecoveryPoll(): void {
		if (this.recoveryPollTimer !== null) {
			clearInterval(this.recoveryPollTimer);
			this.recoveryPollTimer = null;
		}
	}

	private ensureEventAttached(): void {
		const syncPlugin = getInternalSyncPlugin(this.app);
		const sync = syncPlugin?.enabled ? syncPlugin.instance ?? null : null;
		if (sync === this.attachedSyncInstance) return;

		this.detachEvent();
		if (sync && typeof sync.on === "function") {
			this.attachedSyncInstance = sync;
			this.syncEventRef = sync.on("status-change", () => {
				this.emitIfChanged();
			});
		}
	}

	private detachEvent(): void {
		if (this.attachedSyncInstance && this.syncEventRef) {
			try {
				this.attachedSyncInstance.offref?.(this.syncEventRef);
			} catch (err) {
				console.warn("[SlideFlow ObsidianSyncGate] Failed detaching status-change:", err);
			}
		}
		this.syncEventRef = null;
		this.attachedSyncInstance = null;
	}

	private emitIfChanged(): void {
		const status = inspectObsidianSyncGate(this.app);
		this.syncRecoveryPollState(status);
		const sig = `${status.mode}|${status.canRun}|${status.rawStatus}|${status.syncStatusText}|${status.pendingServerFiles}|${status.watchersFileSyncAllowed}|${status.watchersFileSyncWarning || ""}`;
		if (sig === this.lastSignature) return;
		this.lastSignature = sig;
		for (const fn of this.listeners) {
			try {
				fn(status);
			} catch (err) {
				console.error("[SlideFlow ObsidianSyncGate] Listener error:", err);
			}
		}
	}
}
