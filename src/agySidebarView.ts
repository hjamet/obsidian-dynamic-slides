/**
 * agySidebarView.ts — Dedicated Obsidian Sidebar View (`ItemView`) for SlideFlow AGY:
 *
 * - Compact Antigravity Hub status header with 3 discreet inline service indicators
 *   (Dream_Inbox Watcher, Oral Positive Diffs, NordPass CLI) and a single all-in-one
 *   refresh / restart control.
 * - Prominent real-time AI Quotas card immediately visible above the fold.
 * - Full Script Wake-Up Watchers (`Réveils`) list with per-watcher controls.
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
	onOpenWatcherSettings: () => void;
	onStartScriptWatchers: () => void;
	onPauseScriptWatchers: () => void;
	onResumeScriptWatchers: () => void;
	onStopScriptWatchers: () => void;
	onCheckScriptWatchersNow: () => Promise<void>;
	onRunSingleScriptWatcher: (key: string) => Promise<void>;
	onToggleSingleScriptWatcher: (key: string) => Promise<void>;
	onRemoveSingleScriptWatcher: (key: string) => Promise<void>;
	onOpenOralDiffsFile: () => Promise<void>;
	onRefreshServices: () => Promise<void>;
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
	private isRefreshingServices: boolean = false;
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

		this.renderServerCard(container, serverSnap, watcherSnap, oralDiffsSnap, nordPassSnap);
		this.renderQuotasCard(container, quotaSnap);
		this.renderScriptWatchersCard(container, scriptWatchersSnap);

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

	private renderServerCard(
		container: HTMLElement,
		snap: AgyServerSnapshot,
		watcherSnap: DreamInboxWatcherSnapshot,
		oralDiffsSnap: OralDiffsSnapshot,
		nordPassSnap: NordPassKeepAliveSnapshot
	): void {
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
		const hubTooltipParts = [
			statusText,
			snap.hostname ? `Machine : ${snap.hostname}` : "",
			snap.projectName ? `Projet : ${snap.projectName}` : "",
			snap.pid ? (isHubMode ? `Hub · PID ${snap.pid}` : `PID ${snap.pid}`) : "",
		].filter(Boolean);
		statusWrap.setAttr("title", hubTooltipParts.join("\n"));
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

		// Compact discreet inline status strip: Watcher · Diffs · NordPass + single all-in-one refresh/restart button
		const servicesRow = card.createDiv({ cls: "sf-agy-services-row" });
		const chipsWrap = servicesRow.createDiv({ cls: "sf-agy-services-chips" });

		this.renderCompactWatcherIndicator(chipsWrap, watcherSnap);
		this.renderCompactOralDiffsIndicator(chipsWrap, oralDiffsSnap);
		this.renderCompactNordPassIndicator(chipsWrap, nordPassSnap);

		const servicesRefreshBtn = servicesRow.createEl("button", {
			cls: `sf-agy-icon-btn sf-agy-services-refresh-btn${this.isRefreshingServices ? " is-spinning" : ""}`,
			attr: {
				title: "Actualiser / relancer Watcher, Diffs Orales et NordPass",
				"aria-label": "Actualiser / relancer Watcher, Diffs Orales et NordPass",
			},
		});
		setIcon(servicesRefreshBtn, "refresh-cw");
		servicesRefreshBtn.disabled = this.isRefreshingServices;
		servicesRefreshBtn.addEventListener("click", () => {
			if (this.isRefreshingServices) return;
			this.isRefreshingServices = true;
			this.render();
			void this.callbacks
				.onRefreshServices()
				.finally(() => {
					this.isRefreshingServices = false;
					this.render();
				});
		});

		// Surface active service errors compactly (Fail-Fast: never hide real errors, zero space when healthy)
		const errorLines: string[] = [];
		if (snap.lastError) errorLines.push(snap.lastError);
		if (watcherSnap.lastError) {
			const err =
				watcherSnap.lastError.length > 140
					? `${watcherSnap.lastError.slice(0, 140)}…`
					: watcherSnap.lastError;
			errorLines.push(`Watcher : ${err}`);
		}
		if (nordPassSnap.installError) {
			const err =
				nordPassSnap.installError.length > 140
					? `${nordPassSnap.installError.slice(0, 140)}…`
					: nordPassSnap.installError;
			errorLines.push(`NordPass : ${err}`);
		}
		if (errorLines.length > 0) {
			card.createDiv({
				cls: "sf-agy-error-note",
				text: errorLines.join("\n"),
			});
		}
	}

	private renderCompactWatcherIndicator(
		container: HTMLElement,
		snap: DreamInboxWatcherSnapshot
	): void {
		const isBusy =
			snap.status === "processing" ||
			snap.stabilizingCount > 0 ||
			snap.orchestratorActive;
		const dotClass = isBusy
			? "is-processing"
			: snap.status === "active"
				? "is-connected"
				: snap.status === "paused"
					? "is-starting"
					: snap.status === "error"
						? "is-error"
						: "is-stopped";

		let stateLabel = "Arrêté";
		if (snap.status === "active") stateLabel = "Actif";
		else if (snap.status === "processing") stateLabel = "Traitement…";
		else if (snap.status === "paused") stateLabel = "En pause";
		else if (snap.status === "error") stateLabel = "Erreur";
		else if (snap.status === "unconfigured") stateLabel = "Non configuré";

		const tipParts: string[] = [
			`Watcher Dream_Inbox · ${stateLabel}`,
			`Dossier : ${snap.folderName} (${snap.pollIntervalSec}s)`,
		];
		if (snap.orchestratorActive) {
			tipParts.push(
				`Orchestrateur actif${snap.orchestratorDispatchedCount > 0 ? ` (${snap.orchestratorDispatchedCount} dispatché(s))` : ""}`
			);
		}
		if (snap.orchestratorWakeCount > 0) {
			tipParts.push(`Cycle Orchestrateur : #${snap.orchestratorWakeCount}`);
		}
		if (snap.stabilizingCount > 0) {
			tipParts.push(`En écriture : ${snap.stabilizingCount} fichier(s) (porte 2 sondages)`);
		}
		if (snap.pendingQueueCount > 0) {
			tipParts.push(`En file : ${snap.pendingQueueCount}`);
		}
		if (snap.lastPollAt) {
			tipParts.push(`Dernier sondage : ${formatHHMM(snap.lastPollAt)}`);
		}
		if (snap.recentProcessed.length > 0 && !snap.lastError) {
			const last = snap.recentProcessed[0];
			tipParts.push(`Dernier traité : ${last.fileName} (${formatHHMM(last.processedAt)})`);
		}
		if (snap.lastError) {
			tipParts.push(`Erreur : ${snap.lastError}`);
		}
		if (snap.status === "unconfigured") {
			tipParts.push("Clic : configurer Google Drive dans les réglages SlideFlow");
		}

		const chip =
			snap.status === "unconfigured"
				? container.createEl("button", {
						cls: "sf-agy-service-chip",
						attr: {
							title: tipParts.join("\n"),
							"aria-label": `Watcher Dream_Inbox : ${stateLabel}`,
						},
					})
				: container.createSpan({
						cls: "sf-agy-service-chip",
						attr: {
							title: tipParts.join("\n"),
							"aria-label": `Watcher Dream_Inbox : ${stateLabel}`,
						},
					});
		const dot = chip.createSpan({ cls: `sf-agy-dot-mini ${dotClass}` });
		dot.setAttr("aria-hidden", "true");
		chip.createSpan({ text: "Watcher" });

		if (snap.status === "unconfigured") {
			chip.addEventListener("click", () => this.callbacks.onOpenWatcherSettings());
		}
	}

	private renderCompactOralDiffsIndicator(
		container: HTMLElement,
		snap: OralDiffsSnapshot
	): void {
		const dotClass = snap.enabled ? "is-connected" : "is-stopped";
		const stateLabel = snap.enabled ? "Actif" : "Désactivé";

		const tipParts: string[] = [
			`Diffs Orales · ${stateLabel}`,
			`Fichier : ${snap.outputPath}`,
		];
		if (snap.lastUpdatedAt) {
			tipParts.push(`Dernière màj : ${formatHHMM(snap.lastUpdatedAt)}`);
		}
		if (snap.lastClearedAt) {
			tipParts.push(`Dernier marquage lu : ${formatHHMM(snap.lastClearedAt)}`);
		}
		tipParts.push("Clic : ouvrir le fichier (lecture seule ; marquage lu uniquement à l'oral)");

		const chip = container.createEl("button", {
			cls: "sf-agy-service-chip",
			attr: {
				title: tipParts.join("\n"),
				"aria-label": `Diffs Orales : ${stateLabel}`,
			},
		});
		const dot = chip.createSpan({ cls: `sf-agy-dot-mini ${dotClass}` });
		dot.setAttr("aria-hidden", "true");
		chip.createSpan({ text: "Diffs" });
		chip.addEventListener("click", () => {
			void this.callbacks.onOpenOralDiffsFile();
		});
	}

	private renderCompactNordPassIndicator(
		container: HTMLElement,
		snap: NordPassKeepAliveSnapshot
	): void {
		const dotClass =
			snap.state === "unlocked"
				? "is-connected"
				: snap.state === "installing" || snap.state === "checking"
					? "is-processing"
					: snap.state === "install_error"
						? "is-error"
						: snap.running &&
							  (snap.state === "locked" ||
									snap.state === "session_expired" ||
									snap.state === "signed_out")
							? "is-starting"
							: "is-stopped";

		let stateLabel = "Arrêté";
		if (snap.state === "unlocked") stateLabel = "Déverrouillé";
		else if (snap.state === "locked") stateLabel = "Verrouillé";
		else if (snap.state === "session_expired") stateLabel = "Session expirée";
		else if (snap.state === "signed_out") stateLabel = "Non connecté";
		else if (snap.state === "installing") {
			stateLabel =
				snap.installProgressPct !== null
					? `Installation (${snap.installProgressPct}%)`
					: "Installation…";
		} else if (snap.state === "checking") stateLabel = "Vérification…";
		else if (snap.state === "not_installed") stateLabel = "Non installé";
		else if (snap.state === "install_error") stateLabel = "Install en attente";

		const needsManualCmd =
			snap.state === "locked" ||
			snap.state === "session_expired" ||
			snap.state === "signed_out";
		const copyCmd =
			snap.state === "signed_out" || snap.state === "session_expired"
				? "np signin"
				: "np unlock";

		const tipParts: string[] = [`NordPass · ${stateLabel}`];
		if (snap.cliVersion) {
			tipParts.push(`CLI : np v${snap.cliVersion} (keep-alive ${formatIntervalShort(snap.intervalMin)})`);
		}
		if (snap.keepAliveCount > 0) {
			tipParts.push(`Keep-alives : ${snap.keepAliveCount}`);
		}
		if (snap.lastCheckAt) {
			tipParts.push(`Dernière vérif : ${formatHHMM(snap.lastCheckAt)}`);
		}
		if (snap.installError) {
			tipParts.push(`Erreur : ${snap.installError}`);
		}
		if (needsManualCmd) {
			tipParts.push(`Clic : copier « ${copyCmd} »`);
		}

		const label =
			snap.state === "installing" && snap.installProgressPct !== null
				? `NordPass ${snap.installProgressPct}%`
				: "NordPass";

		const chip = needsManualCmd
			? container.createEl("button", {
					cls: "sf-agy-service-chip",
					attr: {
						title: tipParts.join("\n"),
						"aria-label": `NordPass : ${stateLabel} (copier ${copyCmd})`,
					},
				})
			: container.createSpan({
					cls: "sf-agy-service-chip",
					attr: {
						title: tipParts.join("\n"),
						"aria-label": `NordPass : ${stateLabel}`,
					},
				});
		const dot = chip.createSpan({ cls: `sf-agy-dot-mini ${dotClass}` });
		dot.setAttr("aria-hidden", "true");
		chip.createSpan({ text: label });

		if (needsManualCmd) {
			chip.addEventListener("click", () => {
				void navigator.clipboard.writeText(copyCmd).then(() => {
					new Notice(`Commande copiée : ${copyCmd}`, 3000);
				});
			});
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
