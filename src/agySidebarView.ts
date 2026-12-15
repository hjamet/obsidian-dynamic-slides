/**
 * agySidebarView.ts — Dedicated Obsidian Sidebar View (`ItemView`) for SlideFlow AGY:
 *
 * - Persistent Obsidian-lifecycle AGY Remote Control server card (live status, project badge,
 *   one-click "Ouvrir AGY Web", restart / start / stop).
 * - Running `agy` jobs with live step progress (`stream-json`), direct "Ouvrir" button pointing
 *   to the single persistent Obsidian server (zero per-task ephemeral instances), and copyable CLI
 *   resume command.
 * - Interrupted / failed comment batches with individual per-batch "Retry" button, direct link
 *   to inspect the partial conversation on the persistent server, copyable CLI command, and
 *   two-click safe discard.
 * - Optional pending new comments banner with one-click "Envoyer".
 * - Recent finished jobs (24h, capped at 5) with direct "Ouvrir" button pointing to the
 *   persistent Obsidian server (never dies while Obsidian is open) and copyable CLI command.
 */

import { ItemView, Notice, WorkspaceLeaf, setIcon } from "obsidian";
import { AgyServerSnapshot } from "./agyServerManager";
import { formatJobNotesLabel, SlideFlowCliJob } from "./activeJobsTracker";
import { DreamInboxWatcherSnapshot } from "./dreamInboxWatcher";
import { QuotaEntry, QuotaSnapshot } from "./quotaTracker";
import { CliSessionBatch, ReviewComment } from "./reviewStore";
import {
	doesWatcherMatchHost,
	resolveWatcherEffectiveMeta,
	ScriptWatcherEngineSnapshot,
	ScriptWatcherEntry,
} from "./scriptWatcherEngine";
import { NordPassKeepAliveSnapshot } from "./nordPassKeepAlive";
import { OralDiffsSnapshot } from "./oralPositiveDiffsScript";

export const SLIDEFLOW_AGY_VIEW_TYPE = "slideflow-agy-sidebar";

export interface AgySidebarCallbacks {
	getServerSnapshot: () => AgyServerSnapshot;
	getServerHomeUrl: () => string | null;
	getConversationUrl: (
		conversationId: string | null | undefined,
		projectId?: string | null,
		overrideInstanceId?: string | null
	) => string | null;
	getWatcherSnapshot: () => DreamInboxWatcherSnapshot;
	getScriptWatchersSnapshot: () => ScriptWatcherEngineSnapshot;
	getNordPassSnapshot: () => NordPassKeepAliveSnapshot;
	getOralDiffsSnapshot: () => OralDiffsSnapshot;
	getQuotaSnapshot: () => QuotaSnapshot;
	getJobs: () => SlideFlowCliJob[];
	getFailedBatches: () => CliSessionBatch[];
	getNewPendingComments: () => ReviewComment[];
	getVaultBasePath: () => string;
	onStartServer: () => void;
	onStopServer: () => void;
	onRestartServer: () => Promise<void>;
	onStartWatcher: () => void;
	onPauseWatcher: () => void;
	onResumeWatcher: () => void;
	onStopWatcher: () => void;
	onRestartWatcher: () => void;
	onPollWatcherNow: () => Promise<void>;
	onOpenWatcherSettings: () => void;
	onStartScriptWatchers: () => void;
	onPauseScriptWatchers: () => void;
	onResumeScriptWatchers: () => void;
	onStopScriptWatchers: () => void;
	onCheckScriptWatchersNow: () => Promise<void>;
	onRunSingleScriptWatcher: (key: string) => Promise<void>;
	onToggleSingleScriptWatcher: (key: string) => Promise<void>;
	onRemoveSingleScriptWatcher: (key: string) => Promise<void>;
	onStartNordPass: () => void;
	onStopNordPass: () => void;
	onCheckNordPassNow: () => Promise<void>;
	onOpenOralDiffsFile: () => Promise<void>;
	onRebuildOralDiffs: () => Promise<void>;
	onClearAllOralDiffs: () => Promise<void>;
	onRefreshAll: () => Promise<void>;
	onRefreshQuotas: () => Promise<void>;
	onRetryFailedBatch: (groupKey: string) => Promise<void>;
	onDiscardFailedBatch: (groupKey: string) => Promise<void>;
	onSendNewPending: () => Promise<void>;
	onRemoveHistoryJob: (jobId: string) => Promise<void>;
	subscribeServer: (listener: () => void) => () => void;
	subscribeWatcher: (listener: () => void) => () => void;
	subscribeScriptWatchers: (listener: () => void) => () => void;
	subscribeNordPass: (listener: () => void) => () => void;
	subscribeJobs: (listener: () => void) => () => void;
	subscribeQuotas: (listener: () => void) => () => void;
}

function formatHHMM(iso: string | null | undefined): string {
	if (!iso) return "--:--";
	const d = new Date(iso);
	if (isNaN(d.getTime())) return "--:--";
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatIntervalShort(minutes: number): string {
	if (minutes >= 60 && minutes % 60 === 0) {
		return `${minutes / 60}h`;
	}
	return `${minutes}m`;
}

function formatShortModel(model: string): string {
	if (!model) return "";
	return model.replace(/\s*\([^)]*\)\s*$/, "").trim() || model;
}

function buildCliResumeCommand(vaultPath: string, conversationId: string): string {
	const safeVault = (vaultPath || "").replace(/"/g, '\\"');
	if (safeVault) {
		return `cd "${safeVault}"; agy --conversation ${conversationId}`;
	}
	return `agy --conversation ${conversationId}`;
}

function openExternalUrl(url: string): void {
	window.open(url, "_blank", "noopener,noreferrer");
}

function getBatchNotesLabel(batch: CliSessionBatch): string {
	const unique: string[] = [];
	const seen = new Set<string>();
	for (const c of batch.comments) {
		const title = (c.noteTitle || c.notePath || "").trim();
		if (!title || title === "__general__") continue;
		const low = title.toLowerCase();
		if (!seen.has(low)) {
			seen.add(low);
			unique.push(title);
		}
	}
	return formatJobNotesLabel(unique);
}

export class AgySidebarView extends ItemView {
	private callbacks: AgySidebarCallbacks;
	private unsubServer: (() => void) | null = null;
	private unsubWatcher: (() => void) | null = null;
	private unsubScriptWatchers: (() => void) | null = null;
	private unsubNordPass: (() => void) | null = null;
	private unsubJobs: (() => void) | null = null;
	private unsubQuotas: (() => void) | null = null;
	private pendingDiscardConfirmKey: string | null = null;
	private discardConfirmTimer: number | null = null;
	private pendingDeleteWatcherKey: string | null = null;
	private deleteWatcherTimer: number | null = null;
	private pendingClearOralDiffsConfirm: boolean = false;
	private clearOralDiffsTimer: number | null = null;
	private busyRetryKeys: Set<string> = new Set();

	constructor(leaf: WorkspaceLeaf, callbacks: AgySidebarCallbacks) {
		super(leaf);
		this.callbacks = callbacks;
	}

	public getViewType(): string {
		return SLIDEFLOW_AGY_VIEW_TYPE;
	}

	public getDisplayText(): string {
		return "SlideFlow AGY";
	}

	public getIcon(): string {
		return "bot";
	}

	public async onOpen(): Promise<void> {
		this.unsubServer = this.callbacks.subscribeServer(() => this.render());
		this.unsubWatcher = this.callbacks.subscribeWatcher(() => this.render());
		this.unsubScriptWatchers = this.callbacks.subscribeScriptWatchers(() => this.render());
		this.unsubNordPass = this.callbacks.subscribeNordPass(() => this.render());
		this.unsubJobs = this.callbacks.subscribeJobs(() => this.render());
		this.unsubQuotas = this.callbacks.subscribeQuotas(() => this.render());
		this.render();
	}

	public async onClose(): Promise<void> {
		if (this.unsubServer) {
			this.unsubServer();
			this.unsubServer = null;
		}
		if (this.unsubWatcher) {
			this.unsubWatcher();
			this.unsubWatcher = null;
		}
		if (this.unsubScriptWatchers) {
			this.unsubScriptWatchers();
			this.unsubScriptWatchers = null;
		}
		if (this.unsubNordPass) {
			this.unsubNordPass();
			this.unsubNordPass = null;
		}
		if (this.unsubJobs) {
			this.unsubJobs();
			this.unsubJobs = null;
		}
		if (this.unsubQuotas) {
			this.unsubQuotas();
			this.unsubQuotas = null;
		}
		if (this.discardConfirmTimer !== null) {
			window.clearTimeout(this.discardConfirmTimer);
			this.discardConfirmTimer = null;
		}
		if (this.deleteWatcherTimer !== null) {
			window.clearTimeout(this.deleteWatcherTimer);
			this.deleteWatcherTimer = null;
		}
		if (this.clearOralDiffsTimer !== null) {
			window.clearTimeout(this.clearOralDiffsTimer);
			this.clearOralDiffsTimer = null;
		}
	}

	public render(): void {
		const container = this.containerEl.children[1] as HTMLElement | undefined;
		if (!container) return;
		container.empty();
		container.addClass("slideflow-agy-sidebar");

		const serverSnap = this.callbacks.getServerSnapshot();
		const watcherSnap = this.callbacks.getWatcherSnapshot();
		const scriptWatchersSnap = this.callbacks.getScriptWatchersSnapshot();
		const nordPassSnap = this.callbacks.getNordPassSnapshot();
		const oralDiffsSnap = this.callbacks.getOralDiffsSnapshot();
		const quotaSnap = this.callbacks.getQuotaSnapshot();
		const jobs = this.callbacks.getJobs();
		const failedBatches = this.callbacks.getFailedBatches();
		const newPending = this.callbacks.getNewPendingComments();
		const vaultPath = this.callbacks.getVaultBasePath();

		const runningJobs = jobs.filter((j) => j.status === "running");
		const jobsById = new Map<string, SlideFlowCliJob>();
		for (const j of jobs) {
			jobsById.set(j.id, j);
		}
		const retryBatchIds = new Set<string>();
		for (const b of failedBatches) {
			const bid = b.comments[0]?.failedBatchId;
			if (bid) retryBatchIds.add(bid);
		}
		const historyJobs = jobs.filter(
			(j) => j.status !== "running" && !(j.status === "error" && retryBatchIds.has(j.id))
		);

		this.renderServerCard(container, serverSnap);
		this.renderWatcherCard(container, watcherSnap);
		this.renderOralDiffsCard(container, oralDiffsSnap);
		this.renderScriptWatchersCard(container, scriptWatchersSnap);
		this.renderNordPassCard(container, nordPassSnap);
		this.renderQuotasCard(container, quotaSnap);

		if (runningJobs.length > 0) {
			this.renderRunningSection(container, runningJobs, serverSnap, vaultPath);
		}

		if (failedBatches.length > 0) {
			this.renderFailedSection(container, failedBatches, jobsById, serverSnap, vaultPath);
		}

		if (newPending.length > 0) {
			this.renderPendingNewBanner(container, newPending);
		}

		this.renderHistorySection(container, historyJobs, serverSnap, vaultPath);
	}

	private renderOralDiffsCard(container: HTMLElement, snap: OralDiffsSnapshot): void {
		const card = container.createDiv({ cls: "sf-agy-card sf-agy-watcher-card" });

		const topRow = card.createDiv({ cls: "sf-agy-server-top" });
		const statusWrap = topRow.createDiv({ cls: "sf-agy-server-status" });
		const dotClass = !snap.enabled
			? "is-stopped"
			: snap.noteCount > 0
				? "is-connected"
				: "is-stopped";
		const dot = statusWrap.createSpan({ cls: `sf-agy-dot ${dotClass}` });
		dot.setAttr("aria-hidden", "true");

		const titleText = !snap.enabled
			? "Diffs Orales · Désactivé"
			: snap.noteCount > 0
				? `Diffs Orales · ${snap.noteCount} note${snap.noteCount > 1 ? "s" : ""}`
				: "Diffs Orales · À jour";
		const titleSpan = statusWrap.createSpan({ cls: "sf-agy-server-title", text: titleText });
		titleSpan.setAttr(
			"title",
			`Fichier unique Gemini Sync : ${snap.outputPath}\nAccumule uniquement les diffs positives ; marquage lu à l'oral.`
		);

		const controls = topRow.createDiv({ cls: "sf-agy-icon-group" });

		const openBtn = controls.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: `Ouvrir ${snap.outputPath}`,
				"aria-label": "Ouvrir le fichier de diffs orales",
			},
		});
		setIcon(openBtn, "file-text");
		openBtn.addEventListener("click", () => {
			void this.callbacks.onOpenOralDiffsFile();
		});

		const rebuildBtn = controls.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: "Reconstruire les diffs positives depuis les notes actuelles",
				"aria-label": "Reconstruire",
			},
		});
		setIcon(rebuildBtn, "refresh-cw");
		rebuildBtn.addEventListener("click", () => {
			void this.callbacks.onRebuildOralDiffs();
		});

		const isConfirmClear = this.pendingClearOralDiffsConfirm;
		const clearBtn = controls.createEl("button", {
			cls: `sf-agy-icon-btn${isConfirmClear ? " is-danger-confirm" : ""}`,
			attr: {
				title: isConfirmClear
					? "Cliquer à nouveau pour marquer toutes les diffs orales comme lues"
					: "Marquer toutes les diffs orales comme lues (vider)",
				"aria-label": "Marquer tout lu",
			},
		});
		setIcon(clearBtn, isConfirmClear ? "check" : "check-check");
		clearBtn.disabled = snap.noteCount === 0;
		clearBtn.addEventListener("click", () => {
			if (!this.pendingClearOralDiffsConfirm) {
				this.pendingClearOralDiffsConfirm = true;
				if (this.clearOralDiffsTimer !== null) {
					window.clearTimeout(this.clearOralDiffsTimer);
				}
				this.clearOralDiffsTimer = window.setTimeout(() => {
					this.pendingClearOralDiffsConfirm = false;
					this.clearOralDiffsTimer = null;
					this.render();
				}, 5000);
				this.render();
				return;
			}
			this.pendingClearOralDiffsConfirm = false;
			if (this.clearOralDiffsTimer !== null) {
				window.clearTimeout(this.clearOralDiffsTimer);
				this.clearOralDiffsTimer = null;
			}
			void this.callbacks.onClearAllOralDiffs();
		});

		const metaRow = card.createDiv({ cls: "sf-agy-meta-row" });
		metaRow.createSpan({
			cls: "sf-agy-pill is-inbox",
			text: `${snap.sectionCount} section${snap.sectionCount > 1 ? "s" : ""}`,
		});
		if (snap.lastUpdatedAt) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: `màj ${formatHHMM(snap.lastUpdatedAt)}`,
			});
		}
		if (snap.lastClearedAt) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: `lu ${formatHHMM(snap.lastClearedAt)}`,
			});
		}
	}

	private renderWatcherCard(container: HTMLElement, snap: DreamInboxWatcherSnapshot): void {
		const card = container.createDiv({ cls: "sf-agy-card sf-agy-watcher-card" });

		const topRow = card.createDiv({ cls: "sf-agy-server-top" });
		const statusWrap = topRow.createDiv({ cls: "sf-agy-server-status" });
		const dotClass =
			snap.status === "active"
				? "is-connected"
				: snap.status === "processing"
					? "is-processing"
					: snap.status === "paused"
						? "is-starting"
						: snap.status === "error"
							? "is-error"
							: "is-stopped";
		const dot = statusWrap.createSpan({ cls: `sf-agy-dot ${dotClass}` });
		dot.setAttr("aria-hidden", "true");

		let titleText = "Watcher · Arrêté";
		if (snap.status === "active") titleText = "Watcher · Actif";
		else if (snap.status === "processing") titleText = "Watcher · Traitement…";
		else if (snap.status === "paused") titleText = "Watcher · En pause";
		else if (snap.status === "error") titleText = "Watcher · Erreur";
		else if (snap.status === "unconfigured") titleText = "Watcher · Non configuré";

		statusWrap.createSpan({ cls: "sf-agy-server-title", text: titleText });

		const controls = topRow.createDiv({ cls: "sf-agy-icon-group" });

		if (snap.status === "unconfigured") {
			const cfgBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: {
					title: "Configurer Google Drive OAuth dans les réglages SlideFlow",
					"aria-label": "Configurer",
				},
			});
			setIcon(cfgBtn, "settings");
			cfgBtn.addEventListener("click", () => this.callbacks.onOpenWatcherSettings());
		} else {
			if (snap.status === "active" || snap.status === "paused" || snap.status === "error") {
				const pollBtn = controls.createEl("button", {
					cls: "sf-agy-icon-btn",
					attr: {
						title: "Vérifier Dream_Inbox maintenant",
						"aria-label": "Vérifier maintenant",
					},
				});
				setIcon(pollBtn, "refresh-cw");
				pollBtn.addEventListener("click", () => {
					void this.callbacks.onPollWatcherNow();
				});
			}

			if (snap.status === "active" || snap.status === "processing") {
				const pauseBtn = controls.createEl("button", {
					cls: "sf-agy-icon-btn",
					attr: {
						title: "Mettre le Watcher en pause",
						"aria-label": "Pause",
					},
				});
				setIcon(pauseBtn, "pause");
				pauseBtn.addEventListener("click", () => this.callbacks.onPauseWatcher());
			} else if (snap.status === "paused") {
				const resumeBtn = controls.createEl("button", {
					cls: "sf-agy-icon-btn",
					attr: {
						title: "Reprendre le Watcher",
						"aria-label": "Reprendre",
					},
				});
				setIcon(resumeBtn, "play");
				resumeBtn.addEventListener("click", () => this.callbacks.onResumeWatcher());
			} else {
				const startBtn = controls.createEl("button", {
					cls: "sf-agy-icon-btn",
					attr: {
						title: "Démarrer le Watcher Dream_Inbox",
						"aria-label": "Démarrer",
					},
				});
				setIcon(startBtn, "play");
				startBtn.addEventListener("click", () => this.callbacks.onStartWatcher());
			}

			const restartBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: {
					title: "Redémarrer le Watcher Dream_Inbox",
					"aria-label": "Redémarrer",
				},
			});
			setIcon(restartBtn, "rotate-cw");
			restartBtn.addEventListener("click", () => this.callbacks.onRestartWatcher());

			if (snap.status !== "stopped") {
				const stopBtn = controls.createEl("button", {
					cls: "sf-agy-icon-btn",
					attr: {
						title: "Arrêter le Watcher Dream_Inbox",
						"aria-label": "Arrêter",
					},
				});
				setIcon(stopBtn, "square");
				stopBtn.addEventListener("click", () => this.callbacks.onStopWatcher());
			}
		}

		const metaRow = card.createDiv({ cls: "sf-agy-meta-row" });
		metaRow.createSpan({ cls: "sf-agy-pill is-inbox", text: `📥 ${snap.folderName}` });
		metaRow.createSpan({ cls: "sf-agy-pill", text: `${snap.pollIntervalSec}s` });
		if (snap.orchestratorActive) {
			metaRow.createSpan({
				cls: "sf-agy-pill is-project",
				text: `🤖 Orchestrateur${snap.orchestratorDispatchedCount > 0 ? ` · ${snap.orchestratorDispatchedCount}` : ""}`,
			});
		}
		if (snap.orchestratorWakeCount > 0) {
			const convTooltipParts: string[] = [];
			if (snap.orchestratorConversationId) {
				convTooltipParts.push(`Fil Orchestrateur : ${snap.orchestratorConversationId}`);
			}
			convTooltipParts.push(`Cycle(s) sur ce fil : #${snap.orchestratorWakeCount}`);
			if (snap.orchestratorLastRotatedReason) {
				convTooltipParts.push(`Dernière rotation : ${snap.orchestratorLastRotatedReason}`);
			}
			metaRow.createSpan({
				cls: "sf-agy-pill",
				text: `💬 #${snap.orchestratorWakeCount}`,
				attr: { title: convTooltipParts.join("\n") },
			});
		}
		if (snap.stabilizingCount > 0) {
			metaRow.createSpan({
				cls: "sf-agy-pill",
				text: `⏳ ${snap.stabilizingCount} en écriture`,
				attr: {
					title: "Document détecté dans Dream_Inbox : attente de stabilisation du contenu (2 sondages identiques) avant archivage.",
				},
			});
		}
		if (snap.pendingQueueCount > 0) {
			metaRow.createSpan({
				cls: "sf-agy-pill is-inbox",
				text: `${snap.pendingQueueCount} en file`,
			});
		}
		if (snap.lastPollAt) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: `vu ${formatHHMM(snap.lastPollAt)}`,
			});
		}
		if (snap.processedCount > 0) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: `${snap.processedCount} traité${snap.processedCount > 1 ? "s" : ""}`,
			});
		}

		if (snap.currentFileName) {
			card.createDiv({
				cls: "sf-agy-live-step",
				text: snap.statusDetail || `📥 ${snap.currentFileName}`,
			});
		} else if (snap.recentProcessed.length > 0 && !snap.lastError) {
			const last = snap.recentProcessed[0];
			const shortName =
				last.fileName.length > 36 ? `${last.fileName.slice(0, 36)}…` : last.fileName;
			card.createDiv({
				cls: "sf-agy-meta-muted sf-agy-watcher-last",
				text: `Dernier : ${shortName} (${formatHHMM(last.processedAt)})`,
				attr: { title: `${last.fileName}\nArchive : ${last.archivedPath}` },
			});
		}

		if (snap.lastError) {
			card.createDiv({
				cls: "sf-agy-error-note",
				text: snap.lastError.length > 160 ? `${snap.lastError.slice(0, 160)}…` : snap.lastError,
			});
		}

		if (snap.status === "unconfigured") {
			const setupBtn = card.createEl("button", {
				cls: "sf-agy-btn is-primary sf-agy-btn-full",
				text: "Connecter Google Drive",
			});
			const icon = setupBtn.createSpan({ cls: "sf-agy-btn-icon" });
			setupBtn.prepend(icon);
			setIcon(icon, "hard-drive");
			setupBtn.addEventListener("click", () => this.callbacks.onOpenWatcherSettings());
		}
	}

	private renderScriptWatchersCard(
		container: HTMLElement,
		snap: ScriptWatcherEngineSnapshot
	): void {
		const card = container.createDiv({ cls: "sf-agy-card sf-agy-watcher-card" });

		const topRow = card.createDiv({ cls: "sf-agy-server-top" });
		const statusWrap = topRow.createDiv({ cls: "sf-agy-server-status" });
		const dotClass =
			snap.status === "active"
				? "is-connected"
				: snap.status === "checking"
					? "is-processing"
					: snap.status === "waiting_sync" || snap.status === "paused"
						? "is-starting"
						: snap.status === "error"
							? "is-error"
							: "is-stopped";
		const dot = statusWrap.createSpan({ cls: `sf-agy-dot ${dotClass}` });
		dot.setAttr("aria-hidden", "true");

		let titleText = "Réveils · Arrêté";
		if (snap.status === "active") titleText = "Réveils · Actif";
		else if (snap.status === "checking") titleText = "Réveils · Vérif…";
		else if (snap.status === "waiting_sync") titleText = "Réveils · Attente Sync";
		else if (snap.status === "paused") titleText = "Réveils · En pause";
		else if (snap.status === "error") titleText = "Réveils · Erreur";

		statusWrap.createSpan({ cls: "sf-agy-server-title", text: titleText });

		const controls = topRow.createDiv({ cls: "sf-agy-icon-group" });

		const checkBtn = controls.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: "Vérifier tous les scripts de réveil maintenant",
				"aria-label": "Vérifier maintenant",
			},
		});
		setIcon(checkBtn, "refresh-cw");
		checkBtn.disabled = snap.status === "checking";
		checkBtn.addEventListener("click", () => {
			void this.callbacks.onCheckScriptWatchersNow().catch((err: any) => {
				new Notice(`SlideFlow Réveils : ${err?.message || String(err)}`, 7000);
			});
		});

		if (snap.status === "active" || snap.status === "checking" || snap.status === "waiting_sync") {
			const pauseBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: { title: "Mettre en pause les réveils scripts", "aria-label": "Pause" },
			});
			setIcon(pauseBtn, "pause");
			pauseBtn.addEventListener("click", () => this.callbacks.onPauseScriptWatchers());
		} else if (snap.status === "paused") {
			const resumeBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: { title: "Reprendre les réveils scripts", "aria-label": "Reprendre" },
			});
			setIcon(resumeBtn, "play");
			resumeBtn.addEventListener("click", () => this.callbacks.onResumeScriptWatchers());
		} else if (snap.status === "error") {
			const retryBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: { title: "Redémarrer les réveils scripts", "aria-label": "Redémarrer" },
			});
			setIcon(retryBtn, "rotate-cw");
			retryBtn.addEventListener("click", () => {
				this.callbacks.onStopScriptWatchers();
				this.callbacks.onStartScriptWatchers();
			});
		} else {
			const startBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: { title: "Démarrer les réveils scripts", "aria-label": "Démarrer" },
			});
			setIcon(startBtn, "play");
			startBtn.addEventListener("click", () => this.callbacks.onStartScriptWatchers());
		}

		if (snap.status !== "stopped") {
			const stopBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: { title: "Arrêter les réveils scripts", "aria-label": "Arrêter" },
			});
			setIcon(stopBtn, "square");
			stopBtn.addEventListener("click", () => this.callbacks.onStopScriptWatchers());
		}

		const metaRow = card.createDiv({ cls: "sf-agy-meta-row" });
		metaRow.createSpan({
			cls: "sf-agy-pill is-watcher",
			text: `⏰ ${snap.watchers.length} script${snap.watchers.length > 1 ? "s" : ""}`,
		});
		const defaultIvPill = metaRow.createSpan({
			cls: "sf-agy-pill",
			text: formatIntervalShort(snap.pollIntervalMin),
		});
		defaultIvPill.setAttr(
			"title",
			`Fréquence par défaut : ${snap.pollIntervalMin} min (surcharge possible par script via frontmatter)`
		);

		const syncLabel =
			snap.syncGate.mode === "ready"
				? snap.syncGate.watchersFileSyncAllowed
					? "Sync OK"
					: "Sync ⚠"
				: snap.syncGate.mode === "disabled"
					? "Sync off"
					: snap.syncGate.mode === "paused"
						? "Sync pause"
						: snap.syncGate.mode === "error"
							? "Sync err"
							: "Sync…";
		const syncPillCls =
			snap.syncGate.canRun && snap.syncGate.watchersFileSyncAllowed
				? "sf-agy-pill"
				: snap.syncGate.mode === "error" || !snap.syncGate.watchersFileSyncAllowed
					? "sf-agy-pill is-error"
					: "sf-agy-pill is-project";
		const syncPill = metaRow.createSpan({ cls: syncPillCls, text: syncLabel });
		syncPill.setAttr(
			"title",
			snap.syncGate.watchersFileSyncWarning || snap.syncGate.detail
		);

		if (snap.lastCheckAt) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: `vu ${formatHHMM(snap.lastCheckAt)}`,
			});
		}

		if (snap.syncGate.watchersFileSyncWarning) {
			card.createDiv({
				cls: "sf-agy-error-note",
				text: `⚠️ ${snap.syncGate.watchersFileSyncWarning}`,
			});
		}

		if (snap.lastError) {
			card.createDiv({
				cls: "sf-agy-error-note",
				text: snap.lastError.length > 160 ? `${snap.lastError.slice(0, 160)}…` : snap.lastError,
			});
		}

		if (snap.watchers.length === 0) {
			card.createDiv({
				cls: "sf-agy-meta-muted",
				text: "Aucun script enregistré (_agents/slideflow_watchers.json).",
			});
			return;
		}

		const list = card.createDiv({ cls: "sf-agy-script-watcher-list" });
		for (const w of snap.watchers) {
			this.renderScriptWatcherItem(list, w, snap);
		}
	}

	private renderScriptWatcherItem(
		listEl: HTMLElement,
		w: ScriptWatcherEntry,
		snap: ScriptWatcherEngineSnapshot
	): void {
		const isCheckingNow = snap.currentWatcherKey === w.key;
		const metaInfo = resolveWatcherEffectiveMeta(
			w,
			snap.pollIntervalMin,
			this.callbacks.getVaultBasePath(),
			snap.reuseConversationByDefault
		);
		const matchesHost = doesWatcherMatchHost(metaInfo, snap.hostName, snap.userName);
		const hasHostRule = metaInfo.targetHosts.length > 0 || metaInfo.excludeHosts.length > 0;
		const nextCheckIso = snap.watcherNextCheckAt?.[w.key] || null;

		const row = listEl.createDiv({
			cls: `sf-agy-script-watcher-row${!w.enabled ? " is-paused" : ""}${w.activeRun ? " is-locked" : ""}${!matchesHost ? " is-other-host" : ""}`,
		});

		const top = row.createDiv({ cls: "sf-agy-script-watcher-top" });
		const titleEl = top.createSpan({
			cls: "sf-agy-script-watcher-name",
			text: w.label || w.key,
		});
		const hostRuleSummary =
			metaInfo.targetHosts.length > 0
				? `uniquement ${metaInfo.targetHosts.join(", ")}`
				: metaInfo.excludeHosts.length > 0
					? `sauf ${metaInfo.excludeHosts.join(", ")}`
					: "";
		const hostConv = w.conversationsByHost?.[snap.hostName] || null;
		const tipLines = [
			`Clé : ${w.key}`,
			`Runtime : ${w.runtime}`,
			`Fréquence : ${metaInfo.intervalMin} min${metaInfo.hasCustomInterval ? " (surcharge script)" : " (défaut)"}`,
			`Réutilisation fil : ${metaInfo.reuseConversation ? "activée (défaut)" : "désactivée (nouveau fil à chaque réveil)"}`,
			hostConv
				? `Fil sur ${snap.hostName} : ${hostConv.conversationId.slice(0, 8)} (réveil #${hostConv.wakeCount || 1} · ${hostConv.backendMode})`
				: "",
			w.lastConversationRotatedReason ? `Dernière rotation : ${w.lastConversationRotatedReason}` : "",
			nextCheckIso && matchesHost ? `Prochain check : ${formatHHMM(nextCheckIso)}` : "",
			hostRuleSummary ? `Cible PC : ${hostRuleSummary}` : "",
			w.notePath ? `Note : ${w.notePath}` : "",
			w.updatedByHost ? `Dernier agent : ${w.updatedByHost} (${w.updatedAt})` : "",
			w.safetyWakeAt ? `Garde-fou sécurité : ${w.safetyWakeAt}` : "Garde-fou : désactivé",
			w.lastCheckOutputSnippet ? `Dernière sortie : ${w.lastCheckOutputSnippet}` : "",
		].filter(Boolean);
		titleEl.setAttr("title", tipLines.join("\n"));

		const btns = top.createDiv({ cls: "sf-agy-icon-group" });

		const runBtn = btns.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: w.activeRun
					? `Agent déjà actif sur ${w.activeRun.host}`
					: !matchesHost
						? `Ciblé pour un autre PC (${hostRuleSummary})`
						: `Exécuter le script de « ${w.label} » maintenant`,
				"aria-label": "Exécuter",
			},
		});
		setIcon(runBtn, "play");
		runBtn.disabled = Boolean(w.activeRun) || isCheckingNow || !matchesHost;
		runBtn.addEventListener("click", () => {
			void this.callbacks.onRunSingleScriptWatcher(w.key).catch((err: any) => {
				new Notice(`SlideFlow Réveil « ${w.label} » : ${err?.message || String(err)}`, 7000);
			});
		});

		const toggleBtn = btns.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: w.enabled ? "Mettre ce watcher en pause" : "Réactiver ce watcher",
				"aria-label": w.enabled ? "Pause" : "Activer",
			},
		});
		setIcon(toggleBtn, w.enabled ? "pause" : "power");
		toggleBtn.addEventListener("click", () => {
			void this.callbacks.onToggleSingleScriptWatcher(w.key).catch((err: any) => {
				new Notice(`SlideFlow Réveil « ${w.label} » : ${err?.message || String(err)}`, 7000);
			});
		});

		const isConfirmDel = this.pendingDeleteWatcherKey === w.key;
		const delBtn = btns.createEl("button", {
			cls: `sf-agy-icon-btn${isConfirmDel ? " is-danger-confirm" : ""}`,
			attr: {
				title: isConfirmDel
					? "Cliquer à nouveau pour confirmer la suppression"
					: "Supprimer ce watcher",
				"aria-label": "Supprimer",
			},
		});
		setIcon(delBtn, isConfirmDel ? "check" : "trash-2");
		delBtn.addEventListener("click", () => {
			if (this.pendingDeleteWatcherKey !== w.key) {
				this.pendingDeleteWatcherKey = w.key;
				if (this.deleteWatcherTimer !== null) {
					window.clearTimeout(this.deleteWatcherTimer);
				}
				this.deleteWatcherTimer = window.setTimeout(() => {
					this.pendingDeleteWatcherKey = null;
					this.deleteWatcherTimer = null;
					this.render();
				}, 5000);
				this.render();
				return;
			}
			this.pendingDeleteWatcherKey = null;
			if (this.deleteWatcherTimer !== null) {
				window.clearTimeout(this.deleteWatcherTimer);
				this.deleteWatcherTimer = null;
			}
			void this.callbacks.onRemoveSingleScriptWatcher(w.key).catch((err: any) => {
				new Notice(`SlideFlow Réveil « ${w.label} » : ${err?.message || String(err)}`, 7000);
			});
		});

		const meta = row.createDiv({ cls: "sf-agy-meta-row" });
		if (w.activeRun) {
			meta.createSpan({
				cls: "sf-agy-pill is-project",
				text: `🤖 Actif · ${w.activeRun.host}`,
			});
		} else if (!matchesHost) {
			const otherPill = meta.createSpan({
				cls: "sf-agy-pill",
				text: "🖥️ Autre PC",
			});
			otherPill.setAttr("title", `Cible PC : ${hostRuleSummary}`);
		} else if (isCheckingNow) {
			meta.createSpan({ cls: "sf-agy-pill is-watcher", text: "Vérification…" });
		} else if (!w.enabled) {
			meta.createSpan({ cls: "sf-agy-pill", text: "Pause" });
		} else if (
			w.lastCheckStatus === "error" ||
			w.lastCheckStatus === "launch_error" ||
			w.lastCheckStatus === "triggered"
		) {
			meta.createSpan({
				cls: "sf-agy-pill is-error",
				text:
					w.lastCheckExitCode !== null && w.lastCheckExitCode !== undefined
						? `exit ${w.lastCheckExitCode}`
						: "erreur",
			});
		} else if (w.lastCheckAt) {
			meta.createSpan({
				cls: "sf-agy-pill",
				text: `exit ${w.lastCheckExitCode ?? 0}`,
			});
		} else {
			meta.createSpan({ cls: "sf-agy-pill", text: w.runtime });
		}

		if (metaInfo.hasCustomInterval) {
			const ivPill = meta.createSpan({
				cls: "sf-agy-pill is-watcher",
				text: `⏱ ${formatIntervalShort(metaInfo.intervalMin)}`,
			});
			ivPill.setAttr(
				"title",
				`Fréquence personnalisée (${metaInfo.intervalMin} min au lieu de ${snap.pollIntervalMin} min par défaut)`
			);
		}

		if (matchesHost && hasHostRule) {
			const hostPill = meta.createSpan({
				cls: "sf-agy-pill is-project",
				text: "🖥️ Ce PC",
			});
			hostPill.setAttr("title", `Cible PC : ${hostRuleSummary}`);
		}

		if (matchesHost && metaInfo.reuseConversation && hostConv && hostConv.conversationId) {
			const wakeNum = hostConv.wakeCount || 1;
			const convPill = meta.createSpan({
				cls: "sf-agy-pill",
				text: `💬 #${wakeNum}`,
			});
			convPill.setAttr(
				"title",
				`Fil réutilisé sur ${snap.hostName} (${hostConv.conversationId.slice(0, 8)} · réveil #${wakeNum} · rotation auto si trop long)`
			);
		}

		if (w.lastCheckAt) {
			meta.createSpan({
				cls: "sf-agy-meta-muted",
				text: formatHHMM(w.lastCheckAt),
			});
		}
		if (w.safetyWakeAt && matchesHost) {
			meta.createSpan({
				cls: "sf-agy-meta-muted",
				text: `sec ${this.formatResetShort(w.safetyWakeAt)}`,
			});
		}
	}

	private formatResetShort(iso: string | null): string {
		if (!iso) return "";
		const d = new Date(iso);
		if (isNaN(d.getTime())) return "";
		const day = String(d.getDate()).padStart(2, "0");
		const mon = String(d.getMonth() + 1).padStart(2, "0");
		const hh = String(d.getHours()).padStart(2, "0");
		const mm = String(d.getMinutes()).padStart(2, "0");
		return `${day}/${mon} ${hh}:${mm}`;
	}

	private renderNordPassCard(
		container: HTMLElement,
		snap: NordPassKeepAliveSnapshot
	): void {
		const card = container.createDiv({ cls: "sf-agy-card sf-agy-watcher-card" });

		const topRow = card.createDiv({ cls: "sf-agy-server-top" });
		const statusWrap = topRow.createDiv({ cls: "sf-agy-server-status" });
		const dotClass =
			snap.state === "unlocked"
				? "is-connected"
				: snap.state === "installing" || snap.state === "checking"
					? "is-processing"
					: snap.state === "install_error"
						? "is-error"
						: "is-stopped";
		const dot = statusWrap.createSpan({ cls: `sf-agy-dot ${dotClass}` });
		dot.setAttr("aria-hidden", "true");

		let titleText = "NordPass · Arrêté";
		if (snap.state === "unlocked") titleText = "NordPass · Déverrouillé";
		else if (snap.state === "locked") titleText = "NordPass · Verrouillé";
		else if (snap.state === "session_expired") titleText = "NordPass · Session expirée";
		else if (snap.state === "signed_out") titleText = "NordPass · Non connecté";
		else if (snap.state === "installing") {
			titleText =
				snap.installProgressPct !== null
					? `NordPass · Install (${snap.installProgressPct}%)`
					: "NordPass · Installation…";
		} else if (snap.state === "checking") titleText = "NordPass · Vérif…";
		else if (snap.state === "not_installed") titleText = "NordPass · Non installé";
		else if (snap.state === "install_error") titleText = "NordPass · Install en attente";

		const titleSpan = statusWrap.createSpan({ cls: "sf-agy-server-title", text: titleText });
		titleSpan.setAttr("title", snap.statusDetail);

		const controls = topRow.createDiv({ cls: "sf-agy-icon-group" });

		const checkBtn = controls.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: "Vérifier NordPass CLI maintenant (silencieux)",
				"aria-label": "Vérifier NordPass",
			},
		});
		setIcon(checkBtn, "refresh-cw");
		checkBtn.disabled = snap.state === "installing" || snap.state === "checking";
		checkBtn.addEventListener("click", () => {
			void this.callbacks.onCheckNordPassNow();
		});

		const copyCmd =
			snap.state === "signed_out" || snap.state === "session_expired"
				? "np signin"
				: "np unlock";
		const copyBtn = controls.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: `Copier la commande « ${copyCmd} »`,
				"aria-label": `Copier ${copyCmd}`,
			},
		});
		setIcon(copyBtn, "terminal");
		copyBtn.addEventListener("click", () => {
			void navigator.clipboard.writeText(copyCmd).then(() => {
				new Notice(`Commande copiée : ${copyCmd}`, 3000);
			});
		});

		if (snap.running) {
			const stopBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: {
					title: "Arrêter le maintien silencieux NordPass",
					"aria-label": "Arrêter NordPass",
				},
			});
			setIcon(stopBtn, "square");
			stopBtn.addEventListener("click", () => this.callbacks.onStopNordPass());
		} else {
			const startBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: {
					title: "Démarrer le maintien silencieux NordPass",
					"aria-label": "Démarrer NordPass",
				},
			});
			setIcon(startBtn, "play");
			startBtn.addEventListener("click", () => this.callbacks.onStartNordPass());
		}

		const metaRow = card.createDiv({ cls: "sf-agy-meta-row" });
		metaRow.createSpan({
			cls: snap.state === "unlocked" ? "sf-agy-pill is-unlocked" : "sf-agy-pill",
			text: snap.cliVersion ? `🔑 np v${snap.cliVersion}` : "🔑 np",
		});
		metaRow.createSpan({
			cls: "sf-agy-pill",
			text: formatIntervalShort(snap.intervalMin),
			attr: {
				title: `Keep-alive silencieux toutes les ${snap.intervalMin} min (< 15 min auto-lock NordPass)`,
			},
		});
		if (snap.keepAliveCount > 0) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: `${snap.keepAliveCount} keep-alive${snap.keepAliveCount > 1 ? "s" : ""}`,
			});
		}
		if (snap.lastCheckAt) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: `vu ${formatHHMM(snap.lastCheckAt)}`,
			});
		}

		if (snap.installError) {
			card.createDiv({
				cls: "sf-agy-error-note",
				text:
					snap.installError.length > 160
						? `${snap.installError.slice(0, 160)}…`
						: snap.installError,
			});
		} else if (
			snap.running &&
			(snap.state === "locked" ||
				snap.state === "session_expired" ||
				snap.state === "signed_out")
		) {
			card.createDiv({
				cls: "sf-agy-meta-muted",
				text:
					snap.state === "locked"
						? "Veille silencieuse — déverrouillez une fois (`np unlock`) pour maintenir ouvert."
						: "Veille silencieuse — reconnectez-vous (`np signin`, déverrouille directement) si besoin.",
			});
		}
	}

	private renderQuotasCard(container: HTMLElement, snap: QuotaSnapshot): void {
		const card = container.createDiv({ cls: "sf-agy-card sf-agy-quota-card" });

		const topRow = card.createDiv({ cls: "sf-agy-quota-header" });
		const titleWrap = topRow.createDiv({ cls: "sf-agy-quota-title-wrap" });
		titleWrap.createSpan({ cls: "sf-agy-quota-title", text: "Quotas IA" });
		if (snap.updatedAt) {
			titleWrap.createSpan({
				cls: "sf-agy-meta-muted",
				text: formatHHMM(snap.updatedAt),
			});
		}

		const refreshBtn = topRow.createEl("button", {
			cls: `sf-agy-icon-btn${snap.loading ? " is-spinning" : ""}`,
			attr: {
				title: "Actualiser les quotas IA (Gemini, Antigravity Claude, Claude Code)",
				"aria-label": "Actualiser les quotas IA",
			},
		});
		setIcon(refreshBtn, "refresh-cw");
		refreshBtn.disabled = snap.loading;
		refreshBtn.addEventListener("click", () => {
			void this.callbacks.onRefreshQuotas();
		});

		if (snap.entries.length === 0) {
			card.createDiv({
				cls: "sf-agy-empty",
				text: snap.loading ? "Chargement des quotas en temps réel…" : "Aucun quota chargé.",
			});
			return;
		}

		const list = card.createDiv({ cls: "sf-agy-quota-list" });
		for (const entry of snap.entries) {
			this.renderQuotaRow(list, entry);
		}
	}

	private renderQuotaRow(listEl: HTMLElement, entry: QuotaEntry): void {
		const row = listEl.createDiv({ cls: `sf-agy-quota-row is-${entry.verdict}` });

		const tooltipParts: string[] = [entry.label];
		if (entry.remaining7dPct !== null && entry.targetRemaining7dPct !== null) {
			tooltipParts.push(
				`7j : ${Math.round(entry.remaining7dPct)}% restant (cible linéaire ${Math.round(entry.targetRemaining7dPct)}%)`
			);
		}
		if (entry.remaining5hPct !== null) {
			tooltipParts.push(`Fenêtre 5h : ${Math.round(entry.remaining5hPct)}% restant`);
		}
		const r7 = this.formatResetShort(entry.reset7dIso);
		if (r7) {
			tooltipParts.push(`Reset 7j : ${r7}`);
		}
		if (entry.error) {
			tooltipParts.push(`Erreur : ${entry.error}`);
		}
		row.setAttr("title", tooltipParts.join("\n"));

		const top = row.createDiv({ cls: "sf-agy-quota-row-top" });
		top.createSpan({ cls: "sf-agy-quota-label", text: entry.label });
		top.createSpan({
			cls: `sf-agy-quota-badge is-${entry.verdict}`,
			text: entry.verdictBadge,
		});

		if (entry.remaining7dPct !== null && entry.targetRemaining7dPct !== null) {
			const rem = Math.max(0, Math.min(100, entry.remaining7dPct));
			const target = Math.max(0, Math.min(100, entry.targetRemaining7dPct));

			const nums = row.createDiv({ cls: "sf-agy-quota-nums" });
			nums.createSpan({
				cls: "sf-agy-quota-rem",
				text: `${Math.round(rem)}% rest.`,
			});
			nums.createSpan({
				cls: "sf-agy-meta-muted",
				text: `cible ${Math.round(target)}%${entry.remaining5hPct !== null ? ` · 5h ${Math.round(entry.remaining5hPct)}%` : ""}`,
			});

			const bar = row.createDiv({ cls: "sf-agy-quota-bar" });
			const fill = bar.createDiv({ cls: `sf-agy-quota-bar-fill is-${entry.verdict}` });
			fill.style.width = `${rem.toFixed(1)}%`;

			const marker = bar.createDiv({ cls: "sf-agy-quota-bar-target" });
			marker.style.left = `${target.toFixed(1)}%`;
		} else if (entry.error) {
			row.createDiv({
				cls: "sf-agy-quota-err",
				text: entry.error.length > 72 ? `${entry.error.slice(0, 72)}…` : entry.error,
			});
		}
	}

	private renderServerCard(container: HTMLElement, snap: AgyServerSnapshot): void {
		const card = container.createDiv({ cls: "sf-agy-card sf-agy-server-card" });
		const isHubMode = snap.backendMode === "hub";

		const topRow = card.createDiv({ cls: "sf-agy-server-top" });
		const statusWrap = topRow.createDiv({ cls: "sf-agy-server-status" });
		const dot = statusWrap.createSpan({ cls: `sf-agy-dot is-${snap.status}` });
		dot.setAttr("aria-hidden", "true");

		let statusText = "Arrêté";
		if (snap.status === "connected") {
			statusText = isHubMode
				? snap.statusDetail || "Antigravity Hub connecté"
				: "Serveur AGY en ligne";
		} else if (snap.status === "starting") {
			statusText = snap.statusDetail || "Connexion AGY…";
		} else if (snap.status === "error") {
			statusText = "Erreur serveur AGY";
		}
		statusWrap.createSpan({ cls: "sf-agy-server-title", text: statusText });

		const controls = topRow.createDiv({ cls: "sf-agy-icon-group" });

		const refreshBtn = controls.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: "Actualiser connexion, jobs et quotas",
				"aria-label": "Actualiser",
			},
		});
		setIcon(refreshBtn, "refresh-cw");
		refreshBtn.addEventListener("click", () => {
			void this.callbacks.onRefreshAll();
		});

		const restartBtn = controls.createEl("button", {
			cls: "sf-agy-icon-btn",
			attr: {
				title: isHubMode
					? "Reconnecter au Hub Antigravity"
					: "Redémarrer le serveur AGY",
				"aria-label": "Redémarrer",
			},
		});
		setIcon(restartBtn, "rotate-cw");
		restartBtn.addEventListener("click", () => {
			void this.callbacks.onRestartServer();
		});

		if (!isHubMode) {
			const toggleBtn = controls.createEl("button", {
				cls: "sf-agy-icon-btn",
				attr: {
					title:
						snap.status === "stopped" || snap.status === "error"
							? "Démarrer le serveur AGY"
							: "Arrêter le serveur AGY",
					"aria-label":
						snap.status === "stopped" || snap.status === "error" ? "Démarrer" : "Arrêter",
				},
			});
			setIcon(toggleBtn, snap.status === "stopped" || snap.status === "error" ? "play" : "square");
			toggleBtn.addEventListener("click", () => {
				if (snap.status === "stopped" || snap.status === "error") {
					this.callbacks.onStartServer();
				} else {
					this.callbacks.onStopServer();
				}
			});
		}

		const metaRow = card.createDiv({ cls: "sf-agy-meta-row" });
		metaRow.createSpan({ cls: "sf-agy-pill", text: snap.hostname });
		if (snap.projectName) {
			metaRow.createSpan({ cls: "sf-agy-pill is-project", text: `Projet : ${snap.projectName}` });
		}
		if (snap.pid) {
			metaRow.createSpan({
				cls: "sf-agy-meta-muted",
				text: isHubMode ? `Hub · PID ${snap.pid}` : `PID ${snap.pid}`,
			});
		}

		if (snap.lastError) {
			card.createDiv({ cls: "sf-agy-error-note", text: snap.lastError });
		}

		const homeUrl = this.callbacks.getServerHomeUrl();
		const openBtn = card.createEl("button", {
			cls: "sf-agy-btn is-primary sf-agy-btn-full",
			text: "Ouvrir AGY Web",
		});
		const btnIcon = openBtn.createSpan({ cls: "sf-agy-btn-icon" });
		openBtn.prepend(btnIcon);
		setIcon(btnIcon, "globe");

		const webRemoteReady =
			snap.status === "connected" && Boolean(homeUrl) && (!isHubMode || snap.remoteControlEnabled);

		if (!webRemoteReady) {
			openBtn.disabled = true;
			if (isHubMode && snap.status === "connected" && !snap.remoteControlEnabled) {
				openBtn.setAttr(
					"title",
					"Activez Remote Control dans les paramètres d'Antigravity pour ouvrir dans le navigateur (les conversations locales fonctionnent déjà)."
				);
			} else if (snap.status === "starting") {
				openBtn.setAttr("title", snap.statusDetail || "Connexion du serveur AGY en cours…");
			} else if (snap.status === "error") {
				openBtn.setAttr("title", "Serveur AGY en erreur — cliquez sur Actualiser ou Redémarrer.");
			} else if (snap.status === "stopped") {
				openBtn.setAttr("title", "Démarrez Antigravity ou le serveur AGY pour ouvrir l'interface web.");
			} else {
				openBtn.setAttr("title", "En attente de l'identifiant d'instance du serveur…");
			}
		} else if (homeUrl) {
			openBtn.setAttr("title", homeUrl);
			openBtn.addEventListener("click", () => openExternalUrl(homeUrl));
		}
	}

	private renderRunningSection(
		container: HTMLElement,
		running: SlideFlowCliJob[],
		serverSnap: AgyServerSnapshot,
		vaultPath: string
	): void {
		const sec = container.createDiv({ cls: "sf-agy-section" });
		const header = sec.createDiv({ cls: "sf-agy-section-header" });
		header.createSpan({ text: `En cours (${running.length})` });

		for (const job of running) {
			const card = sec.createDiv({ cls: "sf-agy-card sf-agy-job-card is-running" });

			const titleRow = card.createDiv({ cls: "sf-agy-job-title-row" });
			titleRow.createSpan({ cls: "sf-agy-job-badge is-running", text: "⏳" });
			titleRow.createSpan({
				cls: "sf-agy-job-title",
				text: formatJobNotesLabel(job.notes),
			});

			const meta = card.createDiv({ cls: "sf-agy-meta-row" });
			const inboxLabel = job.orchestratorId
				? `📥 Orchestrateur${job.queuedDocCount && job.queuedDocCount > 1 ? ` · ${job.queuedDocCount} docs` : ""}`
				: "📥 Dream_Inbox";
			const pillCls =
				job.source === "dream_inbox"
					? "sf-agy-pill is-inbox"
					: job.source === "script_watcher"
						? "sf-agy-pill is-watcher"
						: "sf-agy-pill";
			const pillText =
				job.source === "dream_inbox"
					? inboxLabel
					: job.source === "script_watcher"
						? "⏰ Réveil script"
						: `${job.commentCount} comm.`;
			meta.createSpan({
				cls: pillCls,
				text: pillText,
			});
			if (job.model) {
				meta.createSpan({ cls: "sf-agy-pill", text: formatShortModel(job.model) });
			}
			meta.createSpan({ cls: "sf-agy-meta-muted", text: formatHHMM(job.startedAt) });
			if (job.pid) {
				meta.createSpan({ cls: "sf-agy-meta-muted", text: `PID ${job.pid}` });
			}

			const stepLine = card.createDiv({ cls: "sf-agy-live-step" });
			stepLine.setText(job.liveStep || "⏳ Initialisation de la conversation…");

			const actions = card.createDiv({ cls: "sf-agy-actions-row" });

			// Open running conversation on the exact unified Remote Control instance (Antigravity Hub
			// when launched via Hub, or persistent Obsidian CLI server in fallback mode).
			const targetInstanceId = job.instanceId || serverSnap.instanceId;
			const isServerReady =
				serverSnap.status === "connected" &&
				(serverSnap.backendMode !== "hub" || serverSnap.remoteControlEnabled);
			const serverUrl = isServerReady
				? this.callbacks.getConversationUrl(
						job.conversationId,
						job.projectId,
						targetInstanceId
					)
				: null;
			const openBtn = actions.createEl("button", {
				cls: "sf-agy-btn is-accent",
				text: "Ouvrir",
			});
			const webIcon = openBtn.createSpan({ cls: "sf-agy-btn-icon" });
			openBtn.prepend(webIcon);
			setIcon(webIcon, "external-link");

			if (!job.conversationId) {
				openBtn.disabled = true;
				openBtn.setAttr("title", "ID de conversation en cours d'attribution (~2s)…");
			} else if (!isServerReady || !serverUrl) {
				openBtn.disabled = true;
				openBtn.setAttr(
					"title",
					"Démarrez le serveur AGY pour ouvrir cette conversation dans le navigateur."
				);
			} else {
				openBtn.setAttr("title", serverUrl);
				openBtn.addEventListener("click", () => openExternalUrl(serverUrl));
			}

			this.appendCopyCliButton(actions, job.conversationId, vaultPath);
		}
	}

	private renderFailedSection(
		container: HTMLElement,
		failedBatches: CliSessionBatch[],
		jobsById: Map<string, SlideFlowCliJob>,
		serverSnap: AgyServerSnapshot,
		vaultPath: string
	): void {
		const sec = container.createDiv({ cls: "sf-agy-section" });
		const header = sec.createDiv({ cls: "sf-agy-section-header is-error" });
		header.createSpan({ text: `Interrompus · Retry (${failedBatches.length})` });

		for (const batch of failedBatches) {
			const first = batch.comments[0];
			const batchJobId = first?.failedBatchId || null;
			const linkedJob = batchJobId ? jobsById.get(batchJobId) : undefined;
			const isRetrying = this.busyRetryKeys.has(batch.groupKey);

			const card = sec.createDiv({ cls: "sf-agy-card sf-agy-job-card is-error" });

			const titleRow = card.createDiv({ cls: "sf-agy-job-title-row" });
			titleRow.createSpan({ cls: "sf-agy-job-badge is-error", text: "!" });
			titleRow.createSpan({
				cls: "sf-agy-job-title",
				text: linkedJob ? formatJobNotesLabel(linkedJob.notes) : getBatchNotesLabel(batch),
			});

			const meta = card.createDiv({ cls: "sf-agy-meta-row" });
			meta.createSpan({
				cls: "sf-agy-pill is-error",
				text: `${batch.comments.length} comm.`,
			});
			if (linkedJob?.finishedAt || first?.failedAt) {
				meta.createSpan({
					cls: "sf-agy-meta-muted",
					text: formatHHMM(linkedJob?.finishedAt || first?.failedAt),
				});
			}

			const reason = (linkedJob?.errorSummary || first?.failedReason || "").trim();
			if (reason) {
				card.createDiv({
					cls: "sf-agy-error-note",
					text: reason.length > 140 ? `${reason.slice(0, 140)}…` : reason,
				});
			}

			const firstText = (first?.commentText || "").trim();
			if (firstText) {
				card.createDiv({
					cls: "sf-agy-comment-preview",
					text: firstText.length > 100 ? `« ${firstText.slice(0, 100)}… »` : `« ${firstText} »`,
				});
			}

			const actions = card.createDiv({ cls: "sf-agy-actions-row" });

			const retryBtn = actions.createEl("button", {
				cls: "sf-agy-btn is-retry",
				text: isRetrying ? "Relance…" : "Retry",
			});
			const retryIcon = retryBtn.createSpan({ cls: "sf-agy-btn-icon" });
			retryBtn.prepend(retryIcon);
			setIcon(retryIcon, "rotate-ccw");
			retryBtn.disabled = isRetrying;
			retryBtn.addEventListener("click", () => {
				if (this.busyRetryKeys.has(batch.groupKey)) return;
				this.busyRetryKeys.add(batch.groupKey);
				this.render();
				void this.callbacks
					.onRetryFailedBatch(batch.groupKey)
					.finally(() => {
						this.busyRetryKeys.delete(batch.groupKey);
						this.render();
					});
			});

			// Open partial conversation on its target Remote Control instance if a conversationId exists
			const convId = linkedJob?.conversationId || null;
			const isServerReady =
				serverSnap.status === "connected" &&
				(serverSnap.backendMode !== "hub" || serverSnap.remoteControlEnabled);
			const openUrl = this.callbacks.getConversationUrl(
				convId,
				linkedJob?.projectId,
				linkedJob?.instanceId || serverSnap.instanceId
			);
			if (convId) {
				const openBtn = actions.createEl("button", {
					cls: "sf-agy-btn",
					text: "Ouvrir",
				});
				const webIcon = openBtn.createSpan({ cls: "sf-agy-btn-icon" });
				openBtn.prepend(webIcon);
				setIcon(webIcon, "external-link");
				if (!isServerReady || !openUrl) {
					openBtn.disabled = true;
					openBtn.setAttr(
						"title",
						"Démarrez le serveur AGY pour ouvrir cette conversation dans le navigateur."
					);
				} else {
					openBtn.setAttr("title", openUrl);
					openBtn.addEventListener("click", () => openExternalUrl(openUrl));
				}
			}

			if (convId) {
				this.appendCopyCliButton(actions, convId, vaultPath);
			}

			const isConfirming = this.pendingDiscardConfirmKey === batch.groupKey;
			const discardBtn = actions.createEl("button", {
				cls: `sf-agy-btn is-ghost${isConfirming ? " is-danger-confirm" : ""}`,
				text: isConfirming ? "Suppr. ?" : "",
				attr: {
					title: isConfirming
						? "Cliquer encore pour supprimer définitivement ce lot échoué"
						: "Supprimer ce lot échoué",
				},
			});
			if (!isConfirming) {
				setIcon(discardBtn, "trash-2");
			}
			discardBtn.addEventListener("click", () => {
				if (this.pendingDiscardConfirmKey !== batch.groupKey) {
					this.pendingDiscardConfirmKey = batch.groupKey;
					if (this.discardConfirmTimer !== null) {
						window.clearTimeout(this.discardConfirmTimer);
					}
					this.discardConfirmTimer = window.setTimeout(() => {
						this.pendingDiscardConfirmKey = null;
						this.discardConfirmTimer = null;
						this.render();
					}, 3500);
					this.render();
					return;
				}
				this.pendingDiscardConfirmKey = null;
				if (this.discardConfirmTimer !== null) {
					window.clearTimeout(this.discardConfirmTimer);
					this.discardConfirmTimer = null;
				}
				void this.callbacks.onDiscardFailedBatch(batch.groupKey);
			});
		}
	}

	private renderPendingNewBanner(container: HTMLElement, newPending: ReviewComment[]): void {
		const card = container.createDiv({ cls: "sf-agy-card sf-agy-pending-banner" });
		card.createSpan({
			cls: "sf-agy-pending-text",
			text: `${newPending.length} commentaire${newPending.length > 1 ? "s" : ""} en attente`,
		});
		const sendBtn = card.createEl("button", {
			cls: "sf-agy-btn is-primary",
			text: "Envoyer",
		});
		const icon = sendBtn.createSpan({ cls: "sf-agy-btn-icon" });
		sendBtn.prepend(icon);
		setIcon(icon, "send");
		sendBtn.addEventListener("click", () => {
			void this.callbacks.onSendNewPending();
		});
	}

	private renderHistorySection(
		container: HTMLElement,
		history: SlideFlowCliJob[],
		serverSnap: AgyServerSnapshot,
		vaultPath: string
	): void {
		const sec = container.createDiv({ cls: "sf-agy-section" });
		const header = sec.createDiv({ cls: "sf-agy-section-header" });
		header.createSpan({ text: `Récents · 24h (${history.length})` });

		if (history.length === 0) {
			sec.createDiv({
				cls: "sf-agy-empty",
				text: "Aucune exécution récente sur les dernières 24h.",
			});
			return;
		}

		for (const job of history) {
			const isDone = job.status === "done";
			const card = sec.createDiv({
				cls: `sf-agy-card sf-agy-job-card ${isDone ? "is-done" : "is-error"}`,
			});

			const titleRow = card.createDiv({ cls: "sf-agy-job-title-row" });
			titleRow.createSpan({
				cls: `sf-agy-job-badge ${isDone ? "is-done" : "is-error"}`,
				text: isDone ? "✓" : "✕",
			});
			titleRow.createSpan({
				cls: "sf-agy-job-title",
				text: formatJobNotesLabel(job.notes),
			});

			const meta = card.createDiv({ cls: "sf-agy-meta-row" });
			const inboxLabel = job.orchestratorId
				? `📥 Orchestrateur${job.queuedDocCount && job.queuedDocCount > 1 ? ` · ${job.queuedDocCount} docs` : ""}`
				: "📥 Dream_Inbox";
			const pillCls =
				job.source === "dream_inbox"
					? "sf-agy-pill is-inbox"
					: job.source === "script_watcher"
						? "sf-agy-pill is-watcher"
						: "sf-agy-pill";
			const pillText =
				job.source === "dream_inbox"
					? inboxLabel
					: job.source === "script_watcher"
						? "⏰ Réveil script"
						: `${job.commentCount} comm.`;
			meta.createSpan({
				cls: pillCls,
				text: pillText,
			});
			if (job.model) {
				meta.createSpan({ cls: "sf-agy-pill", text: formatShortModel(job.model) });
			}
			meta.createSpan({
				cls: "sf-agy-meta-muted",
				text: formatHHMM(job.finishedAt || job.startedAt),
			});

			if (!isDone && job.errorSummary) {
				card.createDiv({
					cls: "sf-agy-error-note",
					text:
						job.errorSummary.length > 120
							? `${job.errorSummary.slice(0, 120)}…`
							: job.errorSummary,
				});
			}

			const actions = card.createDiv({ cls: "sf-agy-actions-row" });

			// Open finished/errored conversation on its owning instance (Antigravity Hub or CLI server)
			const isServerReady =
				serverSnap.status === "connected" &&
				(serverSnap.backendMode !== "hub" || serverSnap.remoteControlEnabled);
			const permanentUrl = this.callbacks.getConversationUrl(
				job.conversationId,
				job.projectId,
				job.instanceId || serverSnap.instanceId
			);
			const openBtn = actions.createEl("button", {
				cls: "sf-agy-btn",
				text: "Ouvrir",
			});
			const webIcon = openBtn.createSpan({ cls: "sf-agy-btn-icon" });
			openBtn.prepend(webIcon);
			setIcon(webIcon, "external-link");

			if (!job.conversationId) {
				openBtn.disabled = true;
				openBtn.setAttr("title", "ID de conversation non disponible pour cette exécution.");
			} else if (!isServerReady || !permanentUrl) {
				openBtn.disabled = true;
				openBtn.setAttr(
					"title",
					"Démarrez le serveur AGY pour ouvrir cette conversation dans le navigateur."
				);
			} else {
				openBtn.setAttr("title", permanentUrl);
				openBtn.addEventListener("click", () => openExternalUrl(permanentUrl));
			}

			this.appendCopyCliButton(actions, job.conversationId, vaultPath);

			const dismissBtn = actions.createEl("button", {
				cls: "sf-agy-btn is-ghost",
				attr: { title: "Masquer de l'historique", "aria-label": "Masquer" },
			});
			setIcon(dismissBtn, "x");
			dismissBtn.addEventListener("click", () => {
				void this.callbacks.onRemoveHistoryJob(job.id);
			});
		}
	}

	private appendCopyCliButton(
		actionsEl: HTMLElement,
		conversationId: string | null | undefined,
		vaultPath: string
	): void {
		const copyBtn = actionsEl.createEl("button", {
			cls: "sf-agy-btn",
			text: "CLI",
		});
		const icon = copyBtn.createSpan({ cls: "sf-agy-btn-icon" });
		copyBtn.prepend(icon);
		setIcon(icon, "terminal");

		if (!conversationId) {
			copyBtn.disabled = true;
			copyBtn.setAttr("title", "ID de conversation indisponible");
			return;
		}

		const cmd = buildCliResumeCommand(vaultPath, conversationId);
		copyBtn.setAttr("title", cmd);
		copyBtn.addEventListener("click", () => {
			void navigator.clipboard.writeText(cmd).then(() => {
				new Notice(`Commande copiée : agy --conversation ${conversationId.slice(0, 8)}…`);
			});
		});
	}
}
