import { Plugin, Notice, MarkdownView, PluginSettingTab, Setting, App, TFile, EventRef, WorkspaceLeaf } from "obsidian";
import * as path from "path";
import {
	buildChildHeadingsHtml,
	buildInlineDeletedHeadingHtml,
	extractHeadingsFromMarkdown,
	hasSubstantivePreamble,
	isHeadingOnlySkippedSlide,
	parseMarkdownSections,
	findCurrentSectionNode,
	SectionNode,
} from "./parser";
import { InternalLinkVisualState, PresentationModal, SlideRenderDecoration } from "./modal";
import { KeyboardNavigator } from "./keyboard";
import { TOCComponent, TOCVisualMeta } from "./toc";
import {
	buildNoteDiffContext,
	DEFAULT_BLOCK_DIFF_THRESHOLD,
	DeletedSectionItem,
	diffDeletedSlideMarkdown,
	diffSingleSlideMarkdown,
	hashText,
	normalizeTitle,
	NoteDiffContext,
	SlideDiffInfo,
} from "./diffEngine";
import {
	applyLineReplacementsToText,
	BaselinesStore,
	LineReplacementSpec,
	normalizeVaultPath,
} from "./baselinesStore";
import {
	AnchorRect,
	ExtractedCommentContext,
	extractBlockContext,
	extractSelectionContext,
	extractTableRowContext,
	extractVisibleSlideContext,
	extractZoomContext,
} from "./contextExtractor";
import { captureSelectionAnchorSnippet } from "./commentHighlighter";
import {
	BlockHighlightTarget,
	toggleMarkdownHighlightInSection,
} from "./markdownHighlighter";
import {
	canArchiveSectionNode,
	deleteSlideSection,
	extractAndArchiveSlide,
	formatLocalDateIso,
	resolveDeleteActionForNode,
	resolveSubnoteTargetFolder,
	resolveUniqueSubnotePath,
	sanitizeHeadingToFilename,
} from "./slideArchiver";
import { stripHeadingLinksToPlainText } from "./headingUtils";
import {
	CliSessionBatch,
	GENERAL_NOTE_PATH,
	isGeneralComment,
	partitionCommentsForCliSessions,
	ReviewComment,
	ReviewStore,
} from "./reviewStore";
import { CommentImageAttachment, pruneStaleTempImages } from "./commentImages";
import { VoiceDictationService } from "./voiceDictation";
import { CommentOverlayModal } from "./commentModal";
import { ReviewDrawer } from "./reviewDrawer";
import { ConfirmOverlayModal } from "./confirmModal";
import { SlideCommentsRail } from "./slideCommentsRail";
import {
	DEFAULT_CLI_COMMAND,
	getCliDisplayName,
	parseCommandTemplate,
	runCliCommand,
	stripAgyRemoteControlFlagFromTemplate,
	templateIncludesOneShot,
} from "./cliRunner";
import {
	ActiveJobsTracker,
	extractModelLabelFromCommand,
	formatJobNotesLabel,
	isPidAlive,
} from "./activeJobsTracker";
import {
	AgyServerManager,
	getDefaultAgyServerName,
	listAvailableAgyProjects,
	resolveAgyProjectInfo,
} from "./agyServerManager";
import {
	AntigravityHubInfo,
	createHubConversation,
	DEFAULT_ORCHESTRATOR_TURNS_MULTIPLIER,
	DEFAULT_PRE_SECOND_COMPACTION_PCT,
	DEFAULT_SUBAGENT_TURNS_MULTIPLIER,
	DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE,
	DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE,
	evaluateConversationReuseDecision,
	getHubConversation,
	inspectConversationTranscriptHealth,
	monitorHubConversation,
	normalizeHubModelId,
	readHubConversationLiveProgress,
	sendHubConversationMessage,
} from "./antigravityHubClient";
import { AgySidebarView, SLIDEFLOW_AGY_VIEW_TYPE } from "./agySidebarView";
import { QuotaTracker } from "./quotaTracker";
import {
	ActiveOAuthSession,
	startDreamInboxLoopbackOAuth,
} from "./dreamInboxDriveClient";
import {
	DreamInboxOrchestratorLaunchInput,
	DreamInboxOrchestratorLaunchResult,
	DreamInboxWatcher,
	DreamInboxWatcherSnapshot,
	getDefaultDreamInboxArchiveDir,
	resolveDreamInboxArchiveDir,
	sanitizeArchiveStem,
} from "./dreamInboxWatcher";
import {
	buildDreamInboxOrchestratorPrompt,
	buildDreamInboxOrchestratorResumePrompt,
	DREAM_INBOX_ORCHESTRATOR_MODEL,
	ensureDreamInboxSentinelScript,
	getDreamInboxQueuePath,
	isOrchestratorExpectingWakeup,
	recordOrchestratorConversation,
	updateActiveOrchestratorMetadata,
} from "./dreamInboxQueue";
import { ensurePdfConverterScript } from "./pdfConverterScript";
import {
	getPdfPageForLine,
	isPdfVaultPath,
	PdfConversionResult,
	PdfSlideCache,
} from "./pdfSlideCache";
import { ObsidianSyncGate } from "./obsidianSyncGate";
import { ensureScriptWatcherCliScript } from "./scriptWatcherCliScript";
import {
	DEFAULT_SCRIPT_WATCHER_POLL_MIN,
	DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS,
	DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC,
	ScriptWatcherActiveRun,
	ScriptWatcherEngine,
	ScriptWatcherLaunchInput,
	ScriptWatcherLaunchResult,
} from "./scriptWatcherEngine";
import {
	clampNordPassIntervalMin,
	DEFAULT_NORDPASS_KEEPALIVE_MIN,
	MAX_NORDPASS_KEEPALIVE_MIN,
	MIN_NORDPASS_KEEPALIVE_MIN,
	NORDPASS_INACTIVITY_LOCK_MIN,
	NordPassKeepAliveService,
} from "./nordPassKeepAlive";
import {
	DEFAULT_ORAL_DIFFS_REL_PATH,
	ensureOralPositiveDiffsScript,
	isNoteTrackedInOralDiffs,
	ORAL_DIFFS_STATE_REL_PATH,
	OralDiffsSnapshot,
	readOralDiffsSnapshot,
	runOralDiffsCommand,
} from "./oralPositiveDiffsScript";

export interface SlideFlowSettings {
	transitionDuration: number; // in seconds
	scrollDuration: number;
	zoomLevel: number; // 0.7 to 2.0 (1.0 = 100%)
	blockDiffThreshold: number; // 0.1 to 0.8 (default 0.25 = 25%)
	directCliEnabled: boolean; // optional direct CLI send (instead of clipboard)
	directCliCommand: string; // command template containing {{COMMENTS}}
	agyProjectName: string; // Antigravity project name or ID (default "Obsidian")
	agyServerAutoStart: boolean; // start `agy remote-control serve` with Obsidian & stop on unload
	agyServerName: string; // custom instance name (empty = auto `obsidian-<hostname>`)
	dreamInboxAutoStart: boolean; // start Dream_Inbox Drive Watcher automatically with Obsidian
	dreamInboxClientId: string; // Google Cloud Desktop OAuth Client ID
	dreamInboxClientSecret: string; // Google Cloud Desktop OAuth Client Secret
	dreamInboxRefreshToken: string; // OAuth Refresh Token with full `drive` scope
	dreamInboxFolderName: string; // Drive folder name (default "Dream_Inbox")
	dreamInboxFolderId: string; // Cached Drive folder ID (auto-resolved if empty)
	dreamInboxPollIntervalSec: number; // Polling interval in seconds (default 20)
	dreamInboxArchiveDir: string; // Off-vault UTF-8 archive directory
	dreamInboxReuseOrchestratorConversation: boolean; // Reuse idle Dream_Inbox Orchestrator conversation across wake-ups (default true)
	scriptWatchersAutoStart: boolean; // Start agnostic per-project script wake-up engine with Obsidian
	scriptWatchersPollIntervalMin: number; // Default check interval in minutes (default 15; per-script override via frontmatter/CLI)
	scriptWatchersTimeoutSec: number; // Default per-script timeout in seconds (default 60)
	scriptWatchersDefaultSafetyHours: number; // Default safety wake horizon in hours (default 24)
	scriptWatchersReuseConversation: boolean; // Reuse the same local conversation on script wake-ups by default (true)
	scriptWatchersMaxTurnsBeforeRotate: number; // Auto-rotate to fresh conversation when LLM turns exceed N (default 80, aligned with token_telemetry_cli.py)
	nordPassKeepAliveEnabled: boolean; // Run invisible periodic NordPass CLI keep-alive while Obsidian is open (default true)
	nordPassAutoInstall: boolean; // Automatically install official NordPass CLI (`np`) with SHA-256 verification if missing (default true)
	nordPassKeepAliveIntervalMin: number; // Keep-alive cadence in minutes (1–14 min, default 10 min < 15 min NordPass auto-lock)
	oralDiffsEnabled: boolean; // Accumulate positive-only Markdown diffs in a single file synced to Drive via Gemini Sync (default true)
	oralDiffsFilePath: string; // Vault-relative path to the single positive-diffs file (default "_agents/Oral Positive Diffs.md")
	whisperModel: string;
	whisperLanguage: string;
}

export interface DocumentStackFrame {
	filePath: string;
	fileTitle: string;
	currentNode: SectionNode;
	flatNodes: SectionNode[];
	rootNode: SectionNode;
	diffContext: NoteDiffContext | null;
	diffEnabled: boolean;
	isPdf?: boolean;
	pdfSha256?: string;
	pdfLinePages?: number[];
	pdfPageCount?: number;
	pdfAssetsDir?: string | null;
	readingFocusActive?: boolean;
	readingFocusIndex?: number;
	focusedLinkIndex?: number;
	zoomIndex?: number;
	zoomTableRowIndex?: number;
}

export const DEFAULT_SETTINGS: SlideFlowSettings = {
	transitionDuration: 0.65,
	scrollDuration: 1.0,
	zoomLevel: 1.0,
	blockDiffThreshold: DEFAULT_BLOCK_DIFF_THRESHOLD,
	directCliEnabled: false,
	directCliCommand: DEFAULT_CLI_COMMAND,
	agyProjectName: "Obsidian",
	agyServerAutoStart: true,
	agyServerName: "",
	dreamInboxAutoStart: true,
	dreamInboxClientId: "",
	dreamInboxClientSecret: "",
	dreamInboxRefreshToken: "",
	dreamInboxFolderName: "Dream_Inbox",
	dreamInboxFolderId: "",
	dreamInboxPollIntervalSec: 20,
	dreamInboxArchiveDir: "",
	dreamInboxReuseOrchestratorConversation: true,
	scriptWatchersAutoStart: true,
	scriptWatchersPollIntervalMin: DEFAULT_SCRIPT_WATCHER_POLL_MIN,
	scriptWatchersTimeoutSec: DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC,
	scriptWatchersDefaultSafetyHours: DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS,
	scriptWatchersReuseConversation: true,
	scriptWatchersMaxTurnsBeforeRotate: DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE,
	nordPassKeepAliveEnabled: true,
	nordPassAutoInstall: true,
	nordPassKeepAliveIntervalMin: DEFAULT_NORDPASS_KEEPALIVE_MIN,
	oralDiffsEnabled: true,
	oralDiffsFilePath: DEFAULT_ORAL_DIFFS_REL_PATH,
	whisperModel: "medium",
	whisperLanguage: "fr",
};

export function computeDirection(
	oldNode: SectionNode | null,
	newNode: SectionNode
): 'next' | 'prev' | 'zoom-in' | 'zoom-out' | 'jump' {
	if (!oldNode || oldNode.id === newNode.id) {
		return 'jump';
	}
	if (newNode.level > oldNode.level) {
		return 'zoom-in';
	}
	if (newNode.level < oldNode.level) {
		return 'zoom-out';
	}
	if ((newNode.flatIndex ?? 0) > (oldNode.flatIndex ?? 0)) {
		return 'next';
	}
	return 'prev';
}

export default class SlideFlowPlugin extends Plugin {
	settings: SlideFlowSettings = { ...DEFAULT_SETTINGS };
	private activeModal: PresentationModal | null = null;
	private keyboardNav: KeyboardNavigator | null = null;
	private tocComp: TOCComponent | null = null;
	private commentModal: CommentOverlayModal | null = null;
	private reviewDrawer: ReviewDrawer | null = null;
	private exitConfirmModal: ConfirmOverlayModal | null = null;
	private slideCommentsRail: SlideCommentsRail | null = null;

	private baselinesStore!: BaselinesStore;
	private pdfSlideCache!: PdfSlideCache;
	public reviewStore!: ReviewStore;
	private voiceService!: VoiceDictationService;
	private activeJobsTracker!: ActiveJobsTracker;
	private agyServer!: AgyServerManager;
	private dreamInboxWatcher!: DreamInboxWatcher;
	private obsidianSyncGate!: ObsidianSyncGate;
	private scriptWatcherEngine!: ScriptWatcherEngine;
	private nordPassKeepAlive!: NordPassKeepAliveService;
	private activeDriveOAuth: ActiveOAuthSession | null = null;
	private quotaTracker!: QuotaTracker;
	private knownRunningJobIds: Set<string> = new Set();
	private unsubJobsForQuotas: (() => void) | null = null;
	private pendingReconcileAfterSync: boolean = false;
	private unsubSyncGateForReconcile: (() => void) | null = null;
	private oralDiffsSyncChain: Promise<void> = Promise.resolve();

	private rootNode: SectionNode | null = null;
	private flatNodes: SectionNode[] = [];
	private currentNode: SectionNode | null = null;
	private activeSourcePath: string = "";
	private sessionRootProjectPath: string = "";
	private documentStack: DocumentStackFrame[] = [];

	private activeDiffContext: NoteDiffContext | null = null;
	private diffEnabled: boolean = false;
	private pendingCommentContext: ExtractedCommentContext | null = null;
	private pendingCommentPdfPage: number | null = null;
	private pendingCommentFromOriginalPdf: boolean = false;
	private activeIsPdf: boolean = false;
	private activePdfSha256: string = "";
	private activePdfLinePages: number[] = [];
	private activePdfPageCount: number = 0;
	private activePdfAssetsDir: string | null = null;
	private liveOwnedJobIds: Set<string> = new Set();
	private unloaded: boolean = false;
	private activeLoadedMarkdown: string = "";
	private activeVaultModifyRef: EventRef | null = null;
	private liveReloadTimerId: number | null = null;
	private isArchivingSlide: boolean = false;
	private isDeletingSlide: boolean = false;
	private diffJumpSeq: number = 0;
	private sessionValidatedInlineDelIds: Set<string> = new Set();
	private sessionValidatedSkippedChildIds: Set<string> = new Set();

	async onload() {
		console.log("Loading SlideFlow plugin");
		await this.loadSettings();

		const pluginDir = this.manifest.dir || `.obsidian/plugins/${this.manifest.id}`;
		this.baselinesStore = new BaselinesStore(this.app);
		this.pdfSlideCache = new PdfSlideCache();
		this.reviewStore = new ReviewStore(this.app, pluginDir);
		this.activeJobsTracker = new ActiveJobsTracker(this.app, pluginDir);
		this.activeJobsTracker.setProtectedBatchIdsProvider(() =>
			this.reviewStore.getActiveFailedBatchIds()
		);

		this.agyServer = new AgyServerManager(
			() => this.reviewStore.getVaultBasePath(),
			() => this.activeJobsTracker.ensureJobsLogDir(),
			() => ({
				cliCommandTemplate: this.settings.directCliCommand,
				projectName: this.settings.agyProjectName,
				serverName: this.settings.agyServerName,
				autoStart: this.settings.agyServerAutoStart,
			})
		);

		this.dreamInboxWatcher = new DreamInboxWatcher({
			getConfig: () => ({
				autoStart: this.settings.dreamInboxAutoStart,
				clientId: this.settings.dreamInboxClientId,
				clientSecret: this.settings.dreamInboxClientSecret,
				refreshToken: this.settings.dreamInboxRefreshToken,
				folderName: this.settings.dreamInboxFolderName || "Dream_Inbox",
				folderId: this.settings.dreamInboxFolderId || "",
				pollIntervalSec: this.settings.dreamInboxPollIntervalSec || 20,
				archiveDir: this.settings.dreamInboxArchiveDir || "",
				reuseOrchestratorConversation: this.settings.dreamInboxReuseOrchestratorConversation !== false,
			}),
			onFolderIdResolved: (folderId) => {
				if (folderId && folderId !== this.settings.dreamInboxFolderId) {
					this.settings.dreamInboxFolderId = folderId;
					void this.saveSettings();
				}
			},
			onNotify: (message, durationMs) => {
				new Notice(message, durationMs ?? 6000);
			},
			onValidateOralDiffIds: async (diffIds, file) => {
				return await this.validateOralDiffIdsDeterministically(diffIds, file.name);
			},
			isHubConversationRunning: async (conversationId) => {
				const liveHub = await this.agyServer.getLiveHub();
				if (!liveHub) return false;
				try {
					const conv = await getHubConversation(liveHub, conversationId);
					if (!conv) return false;
					if (conv.runState === "RUN_STATE_RUNNING" || conv.runState === "RUN_STATE_CANCELLING") {
						return true;
					}
					return false;
				} catch {
					return false;
				}
			},
			onDocumentsQueuedForActiveOrchestrator: async (orchestrator, newlyEnqueued) => {
				if (!orchestrator.jobId || newlyEnqueued.length === 0) return;
				const currentJobs = this.activeJobsTracker.getCachedJobs();
				const existingJob = currentJobs.find((j) => j.id === orchestrator.jobId);
				const newStems = newlyEnqueued.map((d) => sanitizeArchiveStem(d.fileName, d.fileId));
				const mergedNotes = Array.from(
					new Set([...(existingJob?.notes || []), ...newStems])
				);
				await this.activeJobsTracker.updateJobMetadata(
					orchestrator.jobId,
					{
						notes: mergedNotes,
						queuedDocCount: mergedNotes.length,
						liveStep: `📥 +${newlyEnqueued.length} doc en file (réveil sentinelle < 2s)`,
					},
					true
				);
				this.refreshAgySidebarViews();
			},
			launchDreamInboxOrchestrator: (input) => this.launchDreamInboxOrchestrator(input),
		});

		try {
			ensureDreamInboxSentinelScript(this.getPluginDirAbsPath());
		} catch (err) {
			console.warn("[SlideFlow] Failed materializing dream_inbox_sentinel.py on load:", err);
		}
		try {
			ensurePdfConverterScript(this.getPluginDirAbsPath());
		} catch (err) {
			console.warn("[SlideFlow] Failed materializing pdf_to_markdown.py on load:", err);
		}
		try {
			ensureScriptWatcherCliScript(
				this.getPluginDirAbsPath(),
				this.reviewStore.getVaultBasePath()
			);
		} catch (err) {
			console.warn("[SlideFlow] Failed materializing slideflow_watcher_cli.py on load:", err);
		}
		try {
			ensureOralPositiveDiffsScript(
				this.getPluginDirAbsPath(),
				this.reviewStore.getVaultBasePath()
			);
		} catch (err) {
			console.warn("[SlideFlow] Failed materializing oral_positive_diffs.py on load:", err);
		}

		this.obsidianSyncGate = new ObsidianSyncGate(this.app);
		this.scriptWatcherEngine = new ScriptWatcherEngine(this.app, this.obsidianSyncGate, {
			getConfig: () => ({
				autoStart: this.settings.scriptWatchersAutoStart,
				pollIntervalMin:
					this.settings.scriptWatchersPollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN,
				defaultTimeoutSec:
					this.settings.scriptWatchersTimeoutSec || DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC,
				defaultSafetyHours:
					this.settings.scriptWatchersDefaultSafetyHours ||
					DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS,
				reuseConversationByDefault: this.settings.scriptWatchersReuseConversation !== false,
				maxTurnsBeforeRotate:
					typeof this.settings.scriptWatchersMaxTurnsBeforeRotate === "number" &&
					Number.isFinite(this.settings.scriptWatchersMaxTurnsBeforeRotate)
						? this.settings.scriptWatchersMaxTurnsBeforeRotate
						: DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE,
			}),
			getVaultBasePath: () => this.reviewStore.getVaultBasePath(),
			getCliScriptPath: () =>
				ensureScriptWatcherCliScript(
					this.getPluginDirAbsPath(),
					this.reviewStore.getVaultBasePath()
				),
			isLocalRunAlive: (activeRun) => this.isLocalScriptWatcherRunAlive(activeRun),
			launchWatcherAgent: (input) => this.launchScriptWatcherAgent(input),
			onNotify: (msg, ms) => new Notice(msg, ms ?? 6000),
		});

		this.nordPassKeepAlive = new NordPassKeepAliveService(() => ({
			enabled: this.settings.nordPassKeepAliveEnabled !== false,
			autoInstall: this.settings.nordPassAutoInstall !== false,
			intervalMin: clampNordPassIntervalMin(this.settings.nordPassKeepAliveIntervalMin),
		}));

		this.quotaTracker = new QuotaTracker(() => this.settings.directCliCommand);
		this.unsubJobsForQuotas = this.activeJobsTracker.subscribe((jobs) => {
			const currentRunning = new Set<string>();
			for (const j of jobs) {
				if (j.status === "running") {
					currentRunning.add(j.id);
				}
			}
			let finishedDetected = false;
			for (const prevId of this.knownRunningJobIds) {
				if (!currentRunning.has(prevId)) {
					finishedDetected = true;
					break;
				}
			}
			this.knownRunningJobIds = currentRunning;
			if (finishedDetected) {
				void this.quotaTracker.refresh();
			}
		});

		this.registerView(
			SLIDEFLOW_AGY_VIEW_TYPE,
			(leaf: WorkspaceLeaf) =>
				new AgySidebarView(leaf, {
					getServerSnapshot: () => this.agyServer.getSnapshot(),
					getConversationUrl: (convId, projId, overrideInst) =>
						this.agyServer.getConversationUrl(convId, projId, overrideInst),
					getWatcherSnapshot: () => this.dreamInboxWatcher.getSnapshot(),
					getScriptWatchersSnapshot: () => this.scriptWatcherEngine.getSnapshot(),
					getNordPassSnapshot: () => this.nordPassKeepAlive.getSnapshot(),
					getOralDiffsSnapshot: () => this.getOralDiffsSnapshot(),
					getQuotaSnapshot: () => this.quotaTracker.getSnapshot(),
					getJobs: () => this.activeJobsTracker.getCachedJobs(),
					getFailedBatches: () => this.reviewStore.getFailedBatches(),
					getNewPendingComments: () => this.reviewStore.getNewPendingComments(),
					getVaultBasePath: () => this.reviewStore.getVaultBasePath(),
					onStartServer: () => this.agyServer.start(),
					onStopServer: () => this.agyServer.stop(),
					onRestartServer: () => this.agyServer.restart(),
					onOpenWatcherSettings: () => this.openPluginSettings(),
					onStartScriptWatchers: () => this.scriptWatcherEngine.start(),
					onPauseScriptWatchers: () => this.scriptWatcherEngine.pause(),
					onResumeScriptWatchers: () => this.scriptWatcherEngine.resume(),
					onStopScriptWatchers: () => this.scriptWatcherEngine.stop(),
					onCheckScriptWatchersNow: () => this.scriptWatcherEngine.checkAllNow(true),
					onRunSingleScriptWatcher: (key) =>
						this.scriptWatcherEngine.runSingleWatcherNow(key),
					onToggleSingleScriptWatcher: (key) =>
						this.scriptWatcherEngine.toggleWatcherEnabled(key),
					onRemoveSingleScriptWatcher: (key) =>
						this.scriptWatcherEngine.removeWatcher(key),
					onOpenOralDiffsFile: () => this.openOralDiffsFile(),
					onRefreshServices: () => this.refreshBackgroundServices(),
					onRefreshAll: async () => {
						await this.agyServer.ensureConnected();
						await this.reviewStore.loadFromDisk();
						await this.activeJobsTracker.refreshAndSync();
						await this.reconcileOrphanWipBatches();
						await this.activeJobsTracker.refreshAndSync();
						await this.scriptWatcherEngine.refreshWatchersFromDisk();
						void this.quotaTracker.refresh();
						this.refreshAgySidebarViews();
					},
					onRefreshQuotas: async () => {
						await this.quotaTracker.refresh();
					},
					onRetryFailedBatch: (groupKey) => this.retryFailedBatch(groupKey),
					onDiscardFailedBatch: (groupKey) => this.discardFailedBatch(groupKey),
					onSendNewPending: async () => {
						await this.sendNewPendingCommentsToCli();
					},
					onRemoveHistoryJob: (jobId) => this.activeJobsTracker.removeJob(jobId),
					subscribeServer: (fn) => this.agyServer.subscribe(() => fn()),
					subscribeWatcher: (fn) => this.dreamInboxWatcher.subscribe(() => fn()),
					subscribeScriptWatchers: (fn) =>
						this.scriptWatcherEngine.subscribe(() => fn()),
					subscribeNordPass: (fn) =>
						this.nordPassKeepAlive.subscribe(() => fn()),
					subscribeJobs: (fn) => this.activeJobsTracker.subscribe(() => fn()),
					subscribeQuotas: (fn) => this.quotaTracker.subscribe(() => fn()),
				})
		);

		this.app.workspace.onLayoutReady(() => {
			void this.activateAgySidebarView(false);
			if (this.settings.agyServerAutoStart) {
				void this.agyServer.start();
			} else if (this.settings.directCliEnabled) {
				void this.agyServer.getLiveHub();
			}
			if (
				this.settings.dreamInboxAutoStart &&
				this.settings.dreamInboxClientId.trim() &&
				this.settings.dreamInboxClientSecret.trim() &&
				this.settings.dreamInboxRefreshToken.trim()
			) {
				this.dreamInboxWatcher.start();
			}
			if (this.settings.scriptWatchersAutoStart) {
				this.scriptWatcherEngine.start();
			} else {
				void this.scriptWatcherEngine.refreshWatchersFromDisk();
			}
			if (this.settings.nordPassKeepAliveEnabled !== false) {
				this.nordPassKeepAlive.start();
			}
			if (this.settings.oralDiffsEnabled !== false) {
				void this.ensureOralDiffsFileReady().catch((err) => {
					console.warn("[SlideFlow] Oral Positive Diffs ensure failed:", err);
				});
			}
			void this.quotaTracker.refresh();
			void this.pdfSlideCache.reloadIndex().catch((err) => {
				console.warn("[SlideFlow] PDF cache index preload failed:", err);
			});
			this.unsubSyncGateForReconcile = this.obsidianSyncGate.subscribe((gate) => {
				if (!gate.canRun || !this.pendingReconcileAfterSync || this.unloaded) return;
				this.pendingReconcileAfterSync = false;
				void this.activeJobsTracker
					.refreshAndSync()
					.then(() => this.reconcileOrphanWipBatches())
					.then(() => this.activeJobsTracker.refreshAndSync())
					.then(() => this.refreshAgySidebarViews())
					.catch((err) => console.error("[SlideFlow] Post-Sync reconcile failed:", err));
			});
			void this.reviewStore
				.loadFromDisk()
				.then(() => this.activeJobsTracker.stripLegacyDashboardBlock())
				.then(() => this.activeJobsTracker.refreshAndSync())
				.then(() => this.reconcileOrphanWipBatches())
				.then(() => {
					pruneStaleTempImages(this.reviewStore.getAllReferencedImagePaths());
				})
				.then(() => this.activeJobsTracker.refreshAndSync())
				.then(() => this.refreshAgySidebarViews())
				.catch((err) => console.error("[SlideFlow] Startup reconcile failed:", err));
		});
		this.registerInterval(
			window.setInterval(() => {
				void this.reconcileOrphanWipBatches()
					.then(() => this.activeJobsTracker.refreshAndSync())
					.catch(() => undefined);
			}, 20000)
		);

		this.voiceService = new VoiceDictationService(this.app, pluginDir, () => ({
			whisperModel: this.settings.whisperModel,
			language: this.settings.whisperLanguage,
		}));

		this.addSettingTab(new SlideFlowSettingTab(this.app, this));

		this.addRibbonIcon("presentation", "SlideFlow", () => {
			void this.startPresentation();
		});

		this.addRibbonIcon("bot", "SlideFlow AGY Panel", () => {
			void this.activateAgySidebarView(true);
		});

		this.addCommand({
			id: "start-slideflow",
			name: "Open slide presentation & review cockpit",
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "p" }],
			callback: () => {
				void this.startPresentation();
			}
		});

		this.addCommand({
			id: "open-slideflow-agy-sidebar",
			name: "Open SlideFlow AGY sidebar",
			callback: () => {
				void this.activateAgySidebarView(true);
			}
		});

		this.addCommand({
			id: "restart-agy-server",
			name: "Restart AGY Remote Control server",
			callback: () => {
				void this.agyServer.restart();
				new Notice("Redémarrage du serveur AGY Remote Control…");
			}
		});

		this.addCommand({
			id: "copy-slideflow-oneshot",
			name: "Copy pending review comments as XML (/one-shot)",
			callback: () => {
				void this.copyPendingCommentsExport(true);
			}
		});

		this.addCommand({
			id: "toggle-dream-inbox-watcher",
			name: "Toggle Dream_Inbox Google Drive watcher (Pause / Resume)",
			callback: () => {
				const snap = this.dreamInboxWatcher.getSnapshot();
				if (!snap.configured) {
					this.openPluginSettings();
					new Notice("Configurez Google Drive dans les réglages SlideFlow pour démarrer le Watcher.");
					return;
				}
				if (snap.status === "active" || snap.status === "processing") {
					this.dreamInboxWatcher.pause();
					new Notice("Dream_Inbox Watcher mis en pause.");
				} else if (snap.status === "paused") {
					this.dreamInboxWatcher.resume();
					new Notice("Dream_Inbox Watcher repris.");
				} else {
					this.dreamInboxWatcher.start();
					new Notice("Dream_Inbox Watcher démarré.");
				}
			},
		});

		this.addCommand({
			id: "poll-dream-inbox-now",
			name: "Check Google Drive Dream_Inbox now",
			callback: () => {
				const snap = this.dreamInboxWatcher.getSnapshot();
				if (!snap.configured) {
					this.openPluginSettings();
					new Notice("Configurez Google Drive dans les réglages SlideFlow d'abord.");
					return;
				}
				void this.dreamInboxWatcher.pollNow(true);
			},
		});

		this.addCommand({
			id: "check-script-watchers-now",
			name: "Check script wake-up watchers now",
			callback: () => {
				void this.scriptWatcherEngine.checkAllNow(true);
			},
		});

		this.addCommand({
			id: "toggle-script-watchers-pause",
			name: "Pause / Resume script wake-up watchers",
			callback: () => {
				const snap = this.scriptWatcherEngine.getSnapshot();
				if (snap.status === "paused") {
					this.scriptWatcherEngine.resume();
					new Notice("SlideFlow : réveils scripts repris.");
				} else if (snap.status === "stopped") {
					this.scriptWatcherEngine.start();
					new Notice("SlideFlow : réveils scripts démarrés.");
				} else {
					this.scriptWatcherEngine.pause();
					new Notice("SlideFlow : réveils scripts mis en pause.");
				}
			},
		});

		this.addCommand({
			id: "check-nordpass-keepalive-now",
			name: "Check NordPass CLI vault keep-alive now",
			callback: () => {
				void this.nordPassKeepAlive.checkNow();
			},
		});

		this.addCommand({
			id: "toggle-nordpass-keepalive",
			name: "Start / Stop NordPass CLI silent keep-alive",
			callback: () => {
				const snap = this.nordPassKeepAlive.getSnapshot();
				if (snap.running) {
					this.nordPassKeepAlive.stop();
					new Notice("SlideFlow : maintien silencieux NordPass arrêté.");
				} else {
					this.nordPassKeepAlive.start();
					new Notice("SlideFlow : maintien silencieux NordPass démarré.");
				}
			},
		});

		this.addCommand({
			id: "open-oral-positive-diffs",
			name: "Oral Positive Diffs: Open single diffs file (Gemini Sync)",
			callback: () => {
				void this.openOralDiffsFile();
			},
		});

		this.addCommand({
			id: "rebuild-oral-positive-diffs",
			name: "Oral Positive Diffs: Rebuild from current unread state",
			callback: () => {
				void this.rebuildOralDiffsFile(true);
			},
		});

		this.addCommand({
			id: "clear-oral-positive-diffs",
			name: "Oral Positive Diffs: Mark all as read (clear file)",
			callback: () => {
				void this.clearAllOralDiffs(true);
			},
		});

		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				const norm = file.path.replace(/\\/g, "/");
				if (norm === ORAL_DIFFS_STATE_REL_PATH) {
					this.refreshAgySidebarViews();
				}
			})
		);

		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, abstractFile) => {
				if (abstractFile instanceof TFile && abstractFile.extension.toLowerCase() === "pdf") {
					menu.addItem((item) => {
						item
							.setTitle("Open in SlideFlow (Slides & Diffs)")
							.setIcon("presentation")
							.onClick(() => {
								void this.startPresentationForPdfFile(abstractFile);
							});
					});
				}
			})
		);
	}

	onunload() {
		this.unloaded = true;
		this.closePresentation();
		this.voiceService?.shutdownNow();
		this.activeDriveOAuth?.cancel();
		this.activeDriveOAuth = null;
		this.dreamInboxWatcher?.dispose();
		this.scriptWatcherEngine?.dispose();
		this.nordPassKeepAlive?.dispose();
		this.obsidianSyncGate?.dispose();
		this.agyServer?.stop();
		if (this.unsubSyncGateForReconcile) {
			this.unsubSyncGateForReconcile();
			this.unsubSyncGateForReconcile = null;
		}
		if (this.unsubJobsForQuotas) {
			this.unsubJobsForQuotas();
			this.unsubJobsForQuotas = null;
		}
		console.log("Unloading SlideFlow plugin");
	}

	public refreshAgySidebarViews(): void {
		const leaves = this.app.workspace.getLeavesOfType(SLIDEFLOW_AGY_VIEW_TYPE);
		for (const leaf of leaves) {
			if (leaf.view instanceof AgySidebarView) {
				leaf.view.render();
			}
		}
	}

	public getOralDiffsSnapshot(): OralDiffsSnapshot {
		return readOralDiffsSnapshot(
			this.reviewStore.getVaultBasePath(),
			this.settings.oralDiffsEnabled !== false,
			this.settings.oralDiffsFilePath || DEFAULT_ORAL_DIFFS_REL_PATH
		);
	}

	private async ensureOralDiffsFileReady(): Promise<void> {
		const vaultBase = this.reviewStore.getVaultBasePath();
		if (!vaultBase) return;
		const scriptPath = ensureOralPositiveDiffsScript(this.getPluginDirAbsPath(), vaultBase);
		const res = await runOralDiffsCommand(scriptPath, vaultBase, ["ensure"]);
		if (res.exitCode !== 0) {
			throw new Error(res.stderr || res.stdout || `oral_positive_diffs.py exit ${res.exitCode}`);
		}
		this.refreshAgySidebarViews();
	}

	private isOralDiffsTrackedForPath(notePath: string | null | undefined): boolean {
		if (this.settings.oralDiffsEnabled === false) return false;
		if (!notePath || notePath.toLowerCase().endsWith(".pdf")) return false;
		return isNoteTrackedInOralDiffs(this.reviewStore.getVaultBasePath(), notePath);
	}

	private oralSectionArgForNode(node: SectionNode): string {
		if (node.level === 0) return "__intro__";
		return node.title || "";
	}

	/**
	 * Serializes a non-blocking SlideFlow -> Oral Positive Diffs synchronization call
	 * whenever Henri visually validates a slide, all diff units of a slide, an entire note,
	 * or archives/deletes a section in Obsidian.
	 *
	 * Asymmetric invariant: SlideFlow visual validations ALWAYS propagate to Oral Positive Diffs;
	 * oral `[DIFF_VALIDATIONS]` NEVER touch `_agents/unread_baselines.json`.
	 */
	private scheduleOralDiffsSync(notePath: string | null | undefined, sectionTitles: string[] | null): void {
		if (this.settings.oralDiffsEnabled === false) return;
		if (!notePath || notePath.toLowerCase().endsWith(".pdf")) return;
		const vaultBase = this.reviewStore.getVaultBasePath();
		if (!vaultBase) return;

		const normPath = normalizeVaultPath(notePath);
		const uniqueSections =
			sectionTitles === null
				? null
				: Array.from(new Set(sectionTitles.map((s) => (s || "").trim()).filter(Boolean)));
		if (uniqueSections !== null && uniqueSections.length === 0) {
			return;
		}

		const run = async () => {
			if (!isNoteTrackedInOralDiffs(vaultBase, normPath)) {
				return;
			}
			const scriptPath = ensureOralPositiveDiffsScript(this.getPluginDirAbsPath(), vaultBase);
			const args = ["mark-read", "--note", normPath, "--ignore-missing"];
			if (uniqueSections !== null) {
				args.push("--exact-section");
				for (const secTitle of uniqueSections) {
					args.push("--section", secTitle);
				}
			}
			const res = await runOralDiffsCommand(scriptPath, vaultBase, args);
			if (res.exitCode !== 0) {
				console.error(
					`[SlideFlow] Oral diffs sync failed for "${normPath}":`,
					res.stderr || res.stdout || `exit ${res.exitCode}`
				);
				return;
			}
			this.refreshAgySidebarViews();
		};

		this.oralDiffsSyncChain = this.oralDiffsSyncChain
			.then(run, run)
			.catch((err) => {
				console.error("[SlideFlow] Oral diffs sync queue error:", err);
			});
	}

	/**
	 * Purely deterministic validation of content-anchored diff IDs extracted from `[DIFF_VALIDATIONS]`
	 * by the Dream_Inbox Watcher (zero LLM involvement; strictly preserves SlideFlow visual baselines).
	 */
	private async validateOralDiffIdsDeterministically(
		diffIds: string[],
		sourceFileName: string
	): Promise<{ validatedCount: number; skippedCount: number; staleCount: number }> {
		if (this.settings.oralDiffsEnabled === false || diffIds.length === 0) {
			return { validatedCount: 0, skippedCount: diffIds.length, staleCount: 0 };
		}
		const vaultBase = this.reviewStore.getVaultBasePath();
		if (!vaultBase) {
			return { validatedCount: 0, skippedCount: diffIds.length, staleCount: 0 };
		}

		let result = { validatedCount: 0, skippedCount: 0, staleCount: 0 };
		const run = async () => {
			const scriptPath = ensureOralPositiveDiffsScript(this.getPluginDirAbsPath(), vaultBase);
			const res = await runOralDiffsCommand(scriptPath, vaultBase, [
				"validate-ids",
				"--ids",
				diffIds.join(","),
			]);
			if (res.exitCode !== 0) {
				throw new Error(
					res.stderr || res.stdout || `oral_positive_diffs.py validate-ids exit ${res.exitCode}`
				);
			}
			const parsed = res.stdout ? JSON.parse(res.stdout) : {};
			const validatedCount = Array.isArray(parsed.validatedIds) ? parsed.validatedIds.length : 0;
			const skippedCount = Array.isArray(parsed.skippedIds) ? parsed.skippedIds.length : 0;
			const staleCount = Array.isArray(parsed.staleIds) ? parsed.staleIds.length : 0;
			result = { validatedCount, skippedCount, staleCount };
			this.refreshAgySidebarViews();
			console.info(
				`[SlideFlow] Deterministic oral diff validation (${sourceFileName}): validated=${validatedCount}, stale=${staleCount}, skipped=${skippedCount}`
			);
		};

		const chained = this.oralDiffsSyncChain.then(run, run);
		this.oralDiffsSyncChain = chained.then(() => undefined, () => undefined);
		await chained;
		return result;
	}

	public async openOralDiffsFile(): Promise<void> {
		const targetRel = (this.settings.oralDiffsFilePath || DEFAULT_ORAL_DIFFS_REL_PATH)
			.replace(/\\/g, "/")
			.replace(/^\/+/, "");
		try {
			await this.ensureOralDiffsFileReady();
		} catch (err: any) {
			new Notice(`SlideFlow Diffs Orales : ${err?.message || String(err)}`, 6000);
			return;
		}
		const file = this.app.vault.getAbstractFileByPath(targetRel);
		if (file instanceof TFile) {
			const leaf = this.app.workspace.getLeaf(false);
			await leaf.openFile(file);
		} else {
			new Notice(`Fichier introuvable dans le coffre : ${targetRel}`, 5000);
		}
	}

	public async rebuildOralDiffsFile(notify: boolean = false): Promise<void> {
		const vaultBase = this.reviewStore.getVaultBasePath();
		if (!vaultBase) return;
		try {
			const scriptPath = ensureOralPositiveDiffsScript(this.getPluginDirAbsPath(), vaultBase);
			const res = await runOralDiffsCommand(scriptPath, vaultBase, ["rebuild"]);
			if (res.exitCode !== 0) {
				throw new Error(res.stderr || res.stdout || `exit ${res.exitCode}`);
			}
			this.refreshAgySidebarViews();
			if (notify) {
				const snap = this.getOralDiffsSnapshot();
				new Notice(
					`Diffs Orales reconstruites : ${snap.noteCount} note(s), ${snap.sectionCount} section(s).`,
					4000
				);
			}
		} catch (err: any) {
			new Notice(`SlideFlow Diffs Orales (rebuild) : ${err?.message || String(err)}`, 7000);
		}
	}

	public async clearAllOralDiffs(notify: boolean = false): Promise<void> {
		const vaultBase = this.reviewStore.getVaultBasePath();
		if (!vaultBase) return;
		try {
			const scriptPath = ensureOralPositiveDiffsScript(this.getPluginDirAbsPath(), vaultBase);
			const res = await runOralDiffsCommand(scriptPath, vaultBase, ["mark-read", "--all"]);
			if (res.exitCode !== 0) {
				throw new Error(res.stderr || res.stdout || `exit ${res.exitCode}`);
			}
			this.refreshAgySidebarViews();
			if (notify) {
				new Notice("Diffs Orales : tout marqué comme lu.", 4000);
			}
		} catch (err: any) {
			new Notice(`SlideFlow Diffs Orales (clear) : ${err?.message || String(err)}`, 7000);
		}
	}

	/**
	 * Single all-in-one refresh / restart control for the three compact background services
	 * (Dream_Inbox Watcher, Oral Positive Diffs, NordPass CLI keep-alive).
	 * Strictly non-destructive: never clears unread oral diffs and surfaces any real error.
	 */
	public async refreshBackgroundServices(): Promise<void> {
		const errors: string[] = [];

		// 1. Dream_Inbox Watcher: restart if stopped/error, resume if paused, poll now if active
		const watcherSnap = this.dreamInboxWatcher.getSnapshot();
		const watcherTask = (async () => {
			if (watcherSnap.status === "unconfigured") return;
			if (watcherSnap.status === "stopped" || watcherSnap.status === "error") {
				this.dreamInboxWatcher.restart();
				return;
			}
			if (watcherSnap.status === "paused") {
				this.dreamInboxWatcher.resume();
				return;
			}
			if (watcherSnap.status === "active") {
				await this.dreamInboxWatcher.pollNow(true);
			}
		})().catch((err: any) => {
			errors.push(`Watcher : ${err?.message || String(err)}`);
		});

		// 2. Oral Positive Diffs: ensure script & output file exist (non-destructive, zero clear)
		const oralDiffsTask = (async () => {
			if (this.settings.oralDiffsEnabled === false) return;
			await this.ensureOralDiffsFileReady();
		})().catch((err: any) => {
			errors.push(`Diffs Orales : ${err?.message || String(err)}`);
		});

		// 3. NordPass CLI keep-alive: start timer if stopped + immediate silent check
		const nordPassSnap = this.nordPassKeepAlive.getSnapshot();
		const nordPassTask = (async () => {
			if (this.settings.nordPassKeepAliveEnabled === false) return;
			if (!nordPassSnap.running) {
				this.nordPassKeepAlive.start();
			}
			await this.nordPassKeepAlive.checkNow();
		})().catch((err: any) => {
			errors.push(`NordPass : ${err?.message || String(err)}`);
		});

		await Promise.all([watcherTask, oralDiffsTask, nordPassTask]);
		this.refreshAgySidebarViews();

		if (errors.length > 0) {
			new Notice(`SlideFlow Services — erreur(s) :\n${errors.join("\n")}`, 8000);
		} else {
			new Notice("SlideFlow : Watcher, Diffs Orales et NordPass actualisés.", 3000);
		}
	}

	public async activateAgySidebarView(reveal: boolean): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(SLIDEFLOW_AGY_VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (!rightLeaf) return;
			await rightLeaf.setViewState({
				type: SLIDEFLOW_AGY_VIEW_TYPE,
				active: reveal,
			});
			leaf = rightLeaf;
		}
		if (reveal && leaf) {
			workspace.revealLeaf(leaf);
		}
		this.refreshAgySidebarViews();
	}

	public onAgyServerConfigChanged(): void {
		this.agyServer?.refreshProjectConfig();
	}

	public applyAgyServerAutoStartToggle(enabled: boolean): void {
		if (!this.agyServer) return;
		if (enabled) {
			this.agyServer.start();
		} else {
			this.agyServer.stop();
		}
	}

	public openPluginSettings(): void {
		const settingManager = (this.app as any).setting;
		if (settingManager?.open) {
			settingManager.open();
			if (settingManager.openTabById) {
				settingManager.openTabById(this.manifest.id);
			}
		}
	}

	public getDreamInboxWatcherSnapshot(): DreamInboxWatcherSnapshot {
		return this.dreamInboxWatcher.getSnapshot();
	}

	public onDreamInboxConfigChanged(): void {
		this.dreamInboxWatcher?.onConfigChanged();
	}

	public applyDreamInboxAutoStartToggle(enabled: boolean): void {
		if (!this.dreamInboxWatcher) return;
		const snap = this.dreamInboxWatcher.getSnapshot();
		if (!snap.configured) {
			this.dreamInboxWatcher.onConfigChanged();
			return;
		}
		if (enabled) {
			this.dreamInboxWatcher.start();
		} else {
			this.dreamInboxWatcher.stop();
		}
	}

	public onScriptWatchersConfigChanged(): void {
		this.scriptWatcherEngine?.onConfigChanged();
	}

	public applyScriptWatchersAutoStartToggle(enabled: boolean): void {
		if (!this.scriptWatcherEngine) return;
		if (enabled) {
			this.scriptWatcherEngine.start();
		} else {
			this.scriptWatcherEngine.stop();
		}
	}

	public onNordPassConfigChanged(): void {
		this.nordPassKeepAlive?.onConfigChanged();
	}

	public isDreamInboxOAuthPending(): boolean {
		return this.activeDriveOAuth !== null;
	}

	public cancelDreamInboxOAuthConnect(): void {
		if (!this.activeDriveOAuth) return;
		this.activeDriveOAuth.cancel();
		this.activeDriveOAuth = null;
	}

	public async startDreamInboxOAuthConnect(onStateChange?: () => void): Promise<void> {
		const clientId = this.settings.dreamInboxClientId.trim();
		const clientSecret = this.settings.dreamInboxClientSecret.trim();
		if (!clientId || !clientSecret) {
			new Notice(
				"SlideFlow : renseignez d'abord Client ID et Client Secret (app Desktop Google Cloud).",
				7000
			);
			return;
		}

		if (this.activeDriveOAuth) {
			this.activeDriveOAuth.cancel();
			this.activeDriveOAuth = null;
		}

		let session: ActiveOAuthSession;
		try {
			session = await startDreamInboxLoopbackOAuth(clientId, clientSecret);
		} catch (err: any) {
			new Notice(`SlideFlow OAuth : ${err?.message || String(err)}`, 9000);
			onStateChange?.();
			return;
		}

		this.activeDriveOAuth = session;
		onStateChange?.();
		window.open(session.authUrl, "_blank", "noopener,noreferrer");
		new Notice(
			"Autorisez Google Drive dans votre navigateur (accès complet au dossier Dream_Inbox)…",
			8000
		);

		try {
			const res = await session.promise;
			if (this.unloaded) return;
			this.settings.dreamInboxRefreshToken = res.refreshToken;
			await this.saveSettings();
			this.dreamInboxWatcher.onConfigChanged();
			this.dreamInboxWatcher.start();
			new Notice(
				"Google Drive connecté (scope complet) ! Dream_Inbox Watcher actif.",
				7000
			);
		} catch (err: any) {
			if (!this.unloaded) {
				new Notice(`SlideFlow OAuth : ${err?.message || String(err)}`, 9000);
			}
		} finally {
			if (this.activeDriveOAuth === session) {
				this.activeDriveOAuth = null;
			}
			onStateChange?.();
		}
	}

	public async disconnectDreamInboxOAuth(): Promise<void> {
		this.cancelDreamInboxOAuthConnect();
		this.settings.dreamInboxRefreshToken = "";
		await this.saveSettings();
		this.dreamInboxWatcher?.onConfigChanged();
		new Notice("Compte Google Drive déconnecté du Dream_Inbox Watcher.");
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		if (this.settings.agyServerAutoStart && this.settings.directCliCommand) {
			const cleaned = stripAgyRemoteControlFlagFromTemplate(this.settings.directCliCommand);
			if (cleaned && cleaned !== this.settings.directCliCommand) {
				this.settings.directCliCommand = cleaned;
				await this.saveSettings();
			}
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	private async computeDiffForLoadedNote(
		filePath: string,
		markdownText: string,
		flatNodes: SectionNode[]
	): Promise<{ ctx: NoteDiffContext | null; autoEnable: boolean }> {
		const normPath = normalizeVaultPath(filePath);
		const entry = this.baselinesStore.getNoteEntry(normPath);
		if (!entry) {
			return { ctx: null, autoEnable: false };
		}

		const ctx = buildNoteDiffContext(
			normPath,
			entry.baseline,
			markdownText,
			flatNodes,
			entry.seenSlides || {},
			this.settings.blockDiffThreshold,
			entry.seenDiffUnits || {}
		);

		if (ctx.totalDirtySlides === 0 && ctx.deletedSections.length === 0) {
			const removed = await this.baselinesStore.markEntireNoteRead(normPath);
			if (removed) {
				this.scheduleOralDiffsSync(normPath, null);
			}
			return { ctx: null, autoEnable: false };
		}

		this.attachDeletedSectionNodes(flatNodes, ctx);
		return { ctx, autoEnable: true };
	}

	private attachDeletedSectionNodes(flatNodes: SectionNode[], ctx: NoteDiffContext): void {
		ctx.inlineDeletedByParentId.clear();
		if (ctx.deletedSections.length === 0 || flatNodes.length <= 1) return;

		const defaultParent = flatNodes[1] || flatNodes[0];
		const attachedNodes: SectionNode[] = [...flatNodes];

		for (const del of ctx.deletedSections) {
			let parentNode = defaultParent;
			let resolvedParent = false;
			if (del.parentMatchedNodeId) {
				const matchedParent = attachedNodes.find(
					(n) => !n.isVirtualDeleted && n.id === del.parentMatchedNodeId && n.level < del.level
				);
				if (matchedParent) {
					parentNode = matchedParent;
					resolvedParent = true;
				}
			}
			if (!resolvedParent && del.parentNormTitle) {
				const found =
					attachedNodes.find(
						(n) =>
							!n.isVirtualDeleted &&
							n.level > 0 &&
							n.level < del.level &&
							normalizeTitle(n.title) === del.parentNormTitle
					) ||
					attachedNodes.find(
						(n) =>
							n.isVirtualDeleted &&
							n.level > 0 &&
							n.level < del.level &&
							normalizeTitle(n.title) === del.parentNormTitle
					);
				if (found) parentNode = found;
			}
			if (parentNode.level >= del.level && parentNode.parent) {
				parentNode = parentNode.parent;
			}

			if (del.isTitleOnly) {
				// Never attach an inline deleted heading to rootNode (level 0 / "0. Full document"),
				// which is skipped at presentation start and would force backwards jumps to Slide 0.
				const inlineHost =
					parentNode.level === 0 && flatNodes.length > 1 ? flatNodes[1] : parentNode;
				const list = ctx.inlineDeletedByParentId.get(inlineHost.id) || [];
				list.push(del);
				ctx.inlineDeletedByParentId.set(inlineHost.id, list);

				let anc: SectionNode | null = inlineHost.parent;
				while (anc) {
					ctx.descendantDirtyNodeIds.add(anc.id);
					anc = anc.parent;
				}
				continue;
			}

			const vNode: SectionNode = {
				id: del.id,
				title: del.title,
				displayTitle: del.displayTitle,
				level: Math.max(parentNode.level + 1, del.level),
				lineStart: parentNode.lineEnd,
				lineEnd: parentNode.lineEnd,
				parent: parentNode,
				children: [],
				contentMarkdown: del.diffMarkdown,
				rawOwnMarkdown: "",
				childHeadingsHtml: "",
				isPureLinkLeaf: false,
				isVirtualDeleted: true,
			};

			if (del.prevSiblingNormTitle === null) {
				parentNode.children.splice(0, 0, vNode);
			} else {
				const prevIdx = parentNode.children.findIndex(
					(c) => normalizeTitle(c.title) === del.prevSiblingNormTitle
				);
				if (prevIdx !== -1) {
					parentNode.children.splice(prevIdx + 1, 0, vNode);
				} else {
					parentNode.children.push(vNode);
				}
			}
			attachedNodes.push(vNode);

			let anc: SectionNode | null = parentNode;
			while (anc) {
				ctx.descendantDirtyNodeIds.add(anc.id);
				anc = anc.parent;
			}
		}

		// Rebuild flatNodes in-place in exact pre-order DFS so deleted subsections always appear
		// immediately under their parent in natural document order (never stranded at the end!).
		const rootNode = flatNodes[0];
		const ordered: SectionNode[] = [rootNode];
		const visit = (node: SectionNode) => {
			for (const child of node.children) {
				ordered.push(child);
				visit(child);
			}
		};
		visit(rootNode);
		flatNodes.splice(0, flatNodes.length, ...ordered);

		flatNodes.forEach((n, idx) => {
			n.flatIndex = idx;
			if (n.children.length > 0) {
				n.childHeadingsHtml = buildChildHeadingsHtml(n.children, false);
				n.contentMarkdown = `${n.rawOwnMarkdown}\n${n.childHeadingsHtml}`;
			}
		});
	}

	private isSlideDiffLogicallyClean(info: SlideDiffInfo | undefined | null): boolean {
		if (!info || !info.hasChanges) return true;
		if (info.validatedByComment) return true;
		if (
			info.unreadUnitIds &&
			info.unreadUnitIds.length > 0 &&
			info.sessionValidatedUnitIds &&
			info.unreadUnitIds.every((id) => info.sessionValidatedUnitIds!.has(id))
		) {
			return true;
		}
		return false;
	}

	private getUnreadInlineDels(nodeId: string): DeletedSectionItem[] {
		const items = this.activeDiffContext?.inlineDeletedByParentId.get(nodeId) || [];
		if (this.sessionValidatedInlineDelIds.size === 0) return items;
		return items.filter((d) => !this.sessionValidatedInlineDelIds.has(d.id));
	}

	private hasNodeUnreadDiff(node: SectionNode | null): boolean {
		if (!this.activeDiffContext || !node) return false;
		const info = this.activeDiffContext.slideDiffs.get(node.id);
		if (info && !this.isSlideDiffLogicallyClean(info)) return true;
		return this.getUnreadInlineDels(node.id).length > 0;
	}

	private getDirtyNodeIdSet(): Set<string> {
		const set = new Set<string>();
		if (!this.activeDiffContext) return set;
		for (const [nodeId, info] of this.activeDiffContext.slideDiffs.entries()) {
			if (!this.isSlideDiffLogicallyClean(info)) set.add(nodeId);
		}
		for (const [parentId] of this.activeDiffContext.inlineDeletedByParentId.entries()) {
			if (this.getUnreadInlineDels(parentId).length > 0) set.add(parentId);
		}
		return set;
	}

	private recomputeDescendantDirtyNodeIds(ctx: NoteDiffContext): void {
		ctx.descendantDirtyNodeIds = new Set<string>();
		for (const n of this.flatNodes) {
			if (this.hasNodeUnreadDiff(n)) {
				let p = n.parent;
				while (p) {
					ctx.descendantDirtyNodeIds.add(p.id);
					p = p.parent;
				}
			}
		}
	}

	/**
	 * Removes a validated virtual deleted slide from the tree & flatNodes while reparenting
	 * any remaining children (e.g. deleted H3s under a deleted H2) so no zombie parent exists.
	 * Returns the forward next slide in presentation order (never jumps backwards to Slide 1).
	 */
	private removeVirtualDeletedNode(node: SectionNode): {
		nextNode: SectionNode | null;
		movedForward: boolean;
	} {
		const removedIdx = this.flatNodes.findIndex((n) => n.id === node.id);
		const parent = node.parent;

		if (parent) {
			const childIdx = parent.children.findIndex((c) => c.id === node.id);
			const promotedChildren = node.children.filter((c) => c.id !== node.id);
			for (const ch of promotedChildren) {
				ch.parent = parent;
			}
			if (childIdx !== -1) {
				parent.children.splice(childIdx, 1, ...promotedChildren);
			} else {
				parent.children = parent.children.filter((c) => c.id !== node.id);
				parent.children.push(...promotedChildren);
			}
			parent.childHeadingsHtml = buildChildHeadingsHtml(parent.children, false);
			parent.contentMarkdown =
				parent.children.length > 0
					? `${parent.rawOwnMarkdown}\n${parent.childHeadingsHtml}`
					: parent.rawOwnMarkdown;
		}

		this.flatNodes = this.flatNodes.filter((n) => n.id !== node.id);
		this.flatNodes.forEach((n, idx) => {
			n.flatIndex = idx;
		});

		const minValidIdx = this.flatNodes.length > 1 ? 1 : 0;
		for (let i = Math.max(minValidIdx, removedIdx); i < this.flatNodes.length; i++) {
			if (!this.isSkippedEmptySlide(this.flatNodes[i])) {
				return { nextNode: this.flatNodes[i], movedForward: true };
			}
		}
		for (let i = Math.min(removedIdx - 1, this.flatNodes.length - 1); i >= minValidIdx; i--) {
			if (!this.isSkippedEmptySlide(this.flatNodes[i])) {
				return { nextNode: this.flatNodes[i], movedForward: false };
			}
		}
		return { nextNode: this.flatNodes[0] || null, movedForward: false };
	}

	/**
	 * When leaving a slide that had diffs validated during this visit (via comment OR individual
	 * paragraph reading via ArrowUp/ArrowDown), finalize clearing its validated units/sections
	 * so returning to that slide renders only genuinely remaining unread diffs.
	 */
	private finalizeSessionValidatedNode(prevNode: SectionNode): void {
		const ctx = this.activeDiffContext;
		const clearedInlineIds = new Set(this.sessionValidatedInlineDelIds);
		const clearedSkippedChildIds = new Set(this.sessionValidatedSkippedChildIds);
		this.sessionValidatedInlineDelIds.clear();
		this.sessionValidatedSkippedChildIds.clear();
		if (!ctx) return;

		let anyMutation = false;

		if (clearedInlineIds.size > 0) {
			const existingInline = ctx.inlineDeletedByParentId.get(prevNode.id) || [];
			const remainingInline = existingInline.filter((d) => !clearedInlineIds.has(d.id));
			if (remainingInline.length !== existingInline.length) {
				if (remainingInline.length === 0) {
					ctx.inlineDeletedByParentId.delete(prevNode.id);
				} else {
					ctx.inlineDeletedByParentId.set(prevNode.id, remainingInline);
				}
				ctx.deletedSections = ctx.deletedSections.filter((d) => !clearedInlineIds.has(d.id));
				anyMutation = true;
			}
		}

		if (clearedSkippedChildIds.size > 0) {
			for (const chId of clearedSkippedChildIds) {
				const chInfo = ctx.slideDiffs.get(chId);
				if (chInfo && chInfo.hasChanges) {
					chInfo.hasChanges = false;
					chInfo.validatedByComment = false;
					chInfo.diffMarkdown = chInfo.rawNewMarkdown;
					chInfo.rawOldMarkdown = chInfo.rawNewMarkdown;
					chInfo.addedCount = 0;
					chInfo.removedCount = 0;
					chInfo.unreadUnitIds = [];
					chInfo.sessionValidatedUnitIds = undefined;
					anyMutation = true;
				}
			}
		}

		const slideDiff = ctx.slideDiffs.get(prevNode.id);
		if (slideDiff && slideDiff.hasChanges) {
			const fullyCleared = this.isSlideDiffLogicallyClean(slideDiff);
			const partialCount = slideDiff.sessionValidatedUnitIds?.size || 0;
			if (fullyCleared) {
				slideDiff.hasChanges = false;
				slideDiff.validatedByComment = false;
				slideDiff.diffMarkdown = slideDiff.rawNewMarkdown;
				slideDiff.rawOldMarkdown = slideDiff.rawNewMarkdown;
				slideDiff.addedCount = 0;
				slideDiff.removedCount = 0;
				slideDiff.unreadUnitIds = [];
				slideDiff.sessionValidatedUnitIds = undefined;
				if (prevNode.isVirtualDeleted) {
					ctx.deletedSections = ctx.deletedSections.filter((d) => d.id !== prevNode.id);
					this.removeVirtualDeletedNode(prevNode);
				}
				anyMutation = true;
			} else if (partialCount > 0) {
				const freshEntry = this.baselinesStore.getNoteEntry(this.activeSourcePath);
				const mergedSeen = new Set<string>(freshEntry?.seenDiffUnits?.[slideDiff.slideKey] || []);
				for (const uid of slideDiff.sessionValidatedUnitIds!) {
					mergedSeen.add(uid);
				}
				if (prevNode.isVirtualDeleted) {
					const recomputed = diffDeletedSlideMarkdown(
						slideDiff.rawOldMarkdown || "",
						prevNode.level,
						prevNode.title,
						mergedSeen
					);
					slideDiff.diffMarkdown = recomputed.diffMarkdown;
					slideDiff.removedCount = recomputed.removedCount;
					slideDiff.unreadUnitIds = recomputed.unreadUnitIds;
					slideDiff.hasChanges = recomputed.unreadUnitIds.length > 0;
					slideDiff.sessionValidatedUnitIds = undefined;
					prevNode.contentMarkdown = recomputed.diffMarkdown;
				} else {
					const recomputed = diffSingleSlideMarkdown(
						slideDiff.rawOldMarkdown,
						slideDiff.rawNewMarkdown,
						this.settings.blockDiffThreshold,
						mergedSeen
					);
					slideDiff.diffMarkdown = recomputed.diffMarkdown;
					slideDiff.addedCount = recomputed.addedCount;
					slideDiff.removedCount = recomputed.removedCount;
					slideDiff.unreadUnitIds = recomputed.unreadUnitIds;
					slideDiff.hasChanges = recomputed.hasChanges;
					slideDiff.sessionValidatedUnitIds = undefined;
				}
				anyMutation = true;
			}
		}

		if (anyMutation) {
			this.recomputeDescendantDirtyNodeIds(ctx);
			if (ctx.totalDirtySlides === 0 && ctx.deletedSections.length === 0) {
				this.activeDiffContext = null;
				this.diffEnabled = false;
			}
		}
	}

	/**
	 * Syncs a restored parent DocumentStack frame's diffContext against the freshly reloaded
	 * `_agents/unread_baselines.json` so already-validated diffs are never resurrected on pop.
	 */
	private reconcileActiveDiffWithBaselines(): void {
		const ctx = this.activeDiffContext;
		if (!ctx) return;

		const freshEntry = this.baselinesStore.getNoteEntry(this.activeSourcePath);
		if (!freshEntry) {
			const virtualNodes = this.flatNodes.filter((n) => n.isVirtualDeleted);
			for (const vn of virtualNodes) {
				const res = this.removeVirtualDeletedNode(vn);
				if (this.currentNode?.id === vn.id && res.nextNode) {
					this.currentNode = res.nextNode;
				}
			}
			this.activeDiffContext = null;
			this.diffEnabled = false;
			return;
		}

		const seen = freshEntry.seenSlides || {};
		const seenUnitsByKey = freshEntry.seenDiffUnits || {};
		const newlyClearedKeys = new Set<string>();
		const clearedDeletedIds = new Set<string>();

		for (const n of [...this.flatNodes]) {
			const info = ctx.slideDiffs.get(n.id);
			if (info && info.hasChanges) {
				const rec = seen[info.slideKey];
				if (rec && rec.hash === info.currentHash) {
					info.hasChanges = false;
					info.validatedByComment = false;
					info.diffMarkdown = info.rawNewMarkdown;
					info.rawOldMarkdown = info.rawNewMarkdown;
					info.addedCount = 0;
					info.removedCount = 0;
					info.unreadUnitIds = [];
					info.sessionValidatedUnitIds = undefined;
					newlyClearedKeys.add(info.slideKey);
					if (n.isVirtualDeleted) {
						clearedDeletedIds.add(n.id);
						const res = this.removeVirtualDeletedNode(n);
						if (this.currentNode?.id === n.id && res.nextNode) {
							this.currentNode = res.nextNode;
						}
					}
				} else if (seenUnitsByKey[info.slideKey]?.length) {
					const seenSet = new Set<string>(seenUnitsByKey[info.slideKey]);
					if (n.isVirtualDeleted) {
						const recomputed = diffDeletedSlideMarkdown(
							info.rawOldMarkdown || "",
							n.level,
							n.title,
							seenSet
						);
						info.diffMarkdown = recomputed.diffMarkdown;
						info.removedCount = recomputed.removedCount;
						info.unreadUnitIds = recomputed.unreadUnitIds;
						info.hasChanges = recomputed.unreadUnitIds.length > 0;
						info.sessionValidatedUnitIds = undefined;
						n.contentMarkdown = recomputed.diffMarkdown;
						if (!info.hasChanges) {
							newlyClearedKeys.add(info.slideKey);
							clearedDeletedIds.add(n.id);
							const res = this.removeVirtualDeletedNode(n);
							if (this.currentNode?.id === n.id && res.nextNode) {
								this.currentNode = res.nextNode;
							}
						}
					} else {
						const recomputed = diffSingleSlideMarkdown(
							info.rawOldMarkdown,
							info.rawNewMarkdown,
							this.settings.blockDiffThreshold,
							seenSet
						);
						info.diffMarkdown = recomputed.diffMarkdown;
						info.addedCount = recomputed.addedCount;
						info.removedCount = recomputed.removedCount;
						info.unreadUnitIds = recomputed.unreadUnitIds;
						info.hasChanges = recomputed.hasChanges;
						info.sessionValidatedUnitIds = undefined;
						if (!info.hasChanges) {
							newlyClearedKeys.add(info.slideKey);
						}
					}
				}
			}
		}

		for (const [parentId, items] of Array.from(ctx.inlineDeletedByParentId.entries())) {
			const remaining = items.filter((d) => {
				const rec = seen[d.slideKey];
				if (rec && rec.hash === d.hash) {
					newlyClearedKeys.add(d.slideKey);
					clearedDeletedIds.add(d.id);
					return false;
				}
				return true;
			});
			if (remaining.length === 0) {
				ctx.inlineDeletedByParentId.delete(parentId);
			} else {
				ctx.inlineDeletedByParentId.set(parentId, remaining);
			}
		}

		if (newlyClearedKeys.size > 0 || clearedDeletedIds.size > 0) {
			ctx.dirtySlideKeys = ctx.dirtySlideKeys.filter((k) => !newlyClearedKeys.has(k));
			ctx.totalDirtySlides = ctx.dirtySlideKeys.length;
			ctx.deletedSections = ctx.deletedSections.filter((d) => !clearedDeletedIds.has(d.id));
			this.recomputeDescendantDirtyNodeIds(ctx);
			if (ctx.totalDirtySlides === 0 && ctx.deletedSections.length === 0) {
				this.activeDiffContext = null;
				this.diffEnabled = false;
			}
		}
	}

	private getCommentCountByHeadingForActiveNote(): Map<string, number> {
		const map = new Map<string, number>();
		for (const c of this.reviewStore.getAll()) {
			if (c.notePath === this.activeSourcePath) {
				map.set(c.sectionHeading, (map.get(c.sectionHeading) || 0) + 1);
			}
		}
		return map;
	}

	private isNodeDeletionOnlyDiff(node: SectionNode): boolean {
		if (!this.activeDiffContext) return false;
		if (node.isVirtualDeleted) {
			const info = this.activeDiffContext.slideDiffs.get(node.id);
			return Boolean(info && !this.isSlideDiffLogicallyClean(info));
		}
		const info = this.activeDiffContext.slideDiffs.get(node.id);
		const hasOwnUnread = Boolean(info && !this.isSlideDiffLogicallyClean(info));
		const inlineDels = this.getUnreadInlineDels(node.id);

		if (hasOwnUnread && info) {
			return info.addedCount === 0 && info.removedCount > 0;
		}
		return inlineDels.length > 0;
	}

	private computeDeletionOnlyTOCSets(): {
		deletionOnlyNodeIds: Set<string>;
		descendantDeletionOnlyNodeIds: Set<string>;
	} {
		const deletionOnlyNodeIds = new Set<string>();
		const descendantDeletionOnlyNodeIds = new Set<string>();
		if (!this.activeDiffContext) {
			return { deletionOnlyNodeIds, descendantDeletionOnlyNodeIds };
		}

		const ancestorHasDirtyDesc = new Set<string>();
		const ancestorHasNonDeletionDesc = new Set<string>();

		for (const n of this.flatNodes) {
			if (!this.hasNodeUnreadDiff(n)) continue;
			const delOnly = this.isNodeDeletionOnlyDiff(n);
			if (delOnly) {
				deletionOnlyNodeIds.add(n.id);
			}
			let p = n.parent;
			while (p) {
				ancestorHasDirtyDesc.add(p.id);
				if (!delOnly) {
					ancestorHasNonDeletionDesc.add(p.id);
				}
				p = p.parent;
			}
		}

		for (const id of ancestorHasDirtyDesc) {
			if (!ancestorHasNonDeletionDesc.has(id)) {
				descendantDeletionOnlyNodeIds.add(id);
			}
		}

		return { deletionOnlyNodeIds, descendantDeletionOnlyNodeIds };
	}

	private isSkippedEmptySlide(node: SectionNode | null | undefined): boolean {
		if (!isHeadingOnlySkippedSlide(node) || !node) return false;
		if (this.diffEnabled && this.activeDiffContext) {
			const info = this.activeDiffContext.slideDiffs.get(node.id);
			// Keep an empty heading-only leaf navigable while diff mode still displays deleted body
			// content (including after commenting on it, until leaving the slide clears `hasChanges`).
			if (info && info.hasChanges && info.removedCount > 0) {
				return false;
			}
		}
		return true;
	}

	private resolveNavigableTarget(node: SectionNode | null): SectionNode | null {
		let curr = node;
		while (curr && this.isSkippedEmptySlide(curr) && curr.parent) {
			curr = curr.parent;
		}
		return curr;
	}

	private buildTOCVisualMeta(): TOCVisualMeta {
		const { deletionOnlyNodeIds, descendantDeletionOnlyNodeIds } = this.computeDeletionOnlyTOCSets();
		const skippedNodeIds = new Set<string>();
		for (const n of this.flatNodes) {
			if (this.isSkippedEmptySlide(n)) {
				skippedNodeIds.add(n.id);
			}
		}
		return {
			dirtyNodeIds: this.getDirtyNodeIdSet(),
			descendantDirtyNodeIds: this.activeDiffContext?.descendantDirtyNodeIds,
			deletionOnlyNodeIds,
			descendantDeletionOnlyNodeIds,
			commentCountByHeading: this.getCommentCountByHeadingForActiveNote(),
			showVirtualDeleted: this.diffEnabled,
			skippedNodeIds,
		};
	}

	private resolveLinkTargetFile(linkpath: string, sourcePath: string): TFile | null {
		let decoded = linkpath;
		try {
			decoded = decodeURIComponent(linkpath);
		} catch {
			decoded = linkpath;
		}
		const cleanPath = decoded.split('#')[0].split('^')[0].trim();
		if (!cleanPath) return null;

		let targetFile = this.app.metadataCache.getFirstLinkpathDest(cleanPath, sourcePath);
		if (!targetFile) {
			targetFile = this.app.metadataCache.getFirstLinkpathDest(decoded, sourcePath);
		}
		if (!targetFile) {
			const direct = this.app.vault.getAbstractFileByPath(cleanPath);
			if (direct instanceof TFile) targetFile = direct;
		}
		if (!targetFile) {
			const cleanLower = cleanPath.toLowerCase();
			const noExt = cleanLower.replace(/\.md$/, "");
			const allFiles = this.app.vault.getFiles();
			targetFile =
				allFiles.find(
					(f) =>
						f.path.toLowerCase() === cleanLower ||
						f.name.toLowerCase() === cleanLower ||
						f.basename.toLowerCase() === noExt
				) || null;
		}
		return targetFile instanceof TFile ? targetFile : null;
	}

	private buildMergedChildHeadingsHtmlForDiff(
		node: SectionNode,
		inlineDels: DeletedSectionItem[]
	): string {
		if (inlineDels.length === 0) {
			return node.children.length > 0 ? buildChildHeadingsHtml(node.children, true) : "";
		}
		const entries: Array<{ normTitle: string; html: string }> = node.children.map((child) => ({
			normTitle: normalizeTitle(child.title),
			html: buildChildHeadingsHtml([child], true),
		}));

		for (const del of inlineDels) {
			const entry = {
				normTitle: normalizeTitle(del.title),
				html: buildInlineDeletedHeadingHtml(del),
			};
			if (del.prevSiblingNormTitle === null) {
				entries.splice(0, 0, entry);
			} else {
				const prevIdx = entries.findIndex((e) => e.normTitle === del.prevSiblingNormTitle);
				if (prevIdx !== -1) {
					entries.splice(prevIdx + 1, 0, entry);
				} else {
					entries.push(entry);
				}
			}
		}

		return entries.map((e) => e.html).join("\n");
	}

	private resetActivePdfState(): void {
		this.activeIsPdf = false;
		this.activePdfSha256 = "";
		this.activePdfLinePages = [];
		this.activePdfPageCount = 0;
		this.activePdfAssetsDir = null;
	}

	private applyActivePdfState(conv: PdfConversionResult): void {
		this.activeIsPdf = true;
		this.activePdfSha256 = conv.sha256;
		this.activePdfLinePages = conv.linePages;
		this.activePdfPageCount = conv.pageCount;
		this.activePdfAssetsDir = conv.assetsDir;
	}

	private getCurrentSlidePdfPage(): number | null {
		if (!this.activeIsPdf) return null;
		return getPdfPageForLine(
			this.activePdfLinePages,
			this.currentNode?.lineStart ?? 0,
			this.activePdfPageCount
		);
	}

	private async syncValidatedPdfCacheStateIfClean(): Promise<void> {
		if (!this.activeIsPdf || !this.activeSourcePath || !this.activePdfSha256) return;
		if (this.baselinesStore.hasUnreadBaseline(this.activeSourcePath)) return;
		const abstractFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
		if (!(abstractFile instanceof TFile)) return;
		await this.pdfSlideCache
			.recordPdfValidatedState(abstractFile, this.activePdfSha256, this.activeLoadedMarkdown)
			.catch((err) => console.error("[SlideFlow] Failed updating validated PDF cache index:", err));
	}

	private async toggleOriginalPdfView(explicitPage?: number): Promise<void> {
		if (!this.activeModal || !this.activeIsPdf || !this.activeSourcePath) return;

		if (this.activeModal.isOriginalPdfToggleActive() && explicitPage === undefined) {
			this.activeModal.closeMediaZoom(true);
			this.updateCockpitUI();
			return;
		}

		const page =
			typeof explicitPage === "number" && explicitPage >= 1
				? Math.min(Math.max(1, this.activePdfPageCount || explicitPage), Math.floor(explicitPage))
				: this.getCurrentSlidePdfPage() ?? 1;
		const abstractFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
		const displayTitle =
			abstractFile instanceof TFile
				? abstractFile.name
				: this.activeSourcePath.split("/").pop() || "PDF";

		await this.activeModal.openVaultPdfZoom(
			this.activeSourcePath,
			`#page=${page}`,
			displayTitle,
			this.activeSourcePath,
			false,
			false,
			{
				isOriginalPdfToggle: true,
				pageCount: this.activePdfPageCount,
				onSwitchToSlides: () => {
					void this.toggleOriginalPdfView();
				},
				onCommentText: () => this.openCommentModal(false),
				onCommentVoice: () => this.openCommentModal(true),
			}
		);
		this.updateCockpitUI();
	}

	private buildSlideRenderDecoration(node: SectionNode): SlideRenderDecoration {
		let overrideMarkdown: string | undefined = undefined;
		const slideDiff = this.activeDiffContext?.slideDiffs.get(node.id);

		if (this.diffEnabled && this.activeDiffContext) {
			const parts: string[] = [];
			if (slideDiff && slideDiff.hasChanges) {
				parts.push(slideDiff.diffMarkdown);
			} else {
				parts.push(node.rawOwnMarkdown);
			}
			const inlineDels = this.activeDiffContext.inlineDeletedByParentId.get(node.id) || [];
			if (node.children.length > 0 || inlineDels.length > 0) {
				const childHtml = this.buildMergedChildHeadingsHtmlForDiff(node, inlineDels);
				if (childHtml) {
					parts.push(childHtml);
				}
			}
			overrideMarkdown = parts.join("\n\n");
		}

		return {
			overrideMarkdown,
			pdfAssetsDir: this.activeIsPdf ? this.activePdfAssetsDir : null,
		};
	}

	private updateCockpitUI() {
		if (!this.activeModal || !this.currentNode) return;
		const currentSlideComments = this.reviewStore.getForSlide(
			this.activeSourcePath,
			this.currentNode.title
		);
		const hasNoteDiff = Boolean(
			this.activeDiffContext &&
				(this.activeDiffContext.totalDirtySlides > 0 ||
					this.activeDiffContext.deletedSections.length > 0 ||
					Array.from(this.activeDiffContext.slideDiffs.values()).some((s) => s.hasChanges))
		);
		const deleteAction = this.activeIsPdf
			? { canDelete: false, mode: "none" as const }
			: resolveDeleteActionForNode(this.currentNode, this.flatNodes);
		this.activeModal.updateCockpitBar({
			hasNoteDiff,
			diffEnabled: this.diffEnabled,
			dirtySlidesCount: this.activeDiffContext?.totalDirtySlides || 0,
			currentSlideHasDiff: this.hasNodeUnreadDiff(this.currentNode),
			currentSlideCommentsCount: currentSlideComments.length,
			totalPendingCommentsCount: this.reviewStore.getCount(),
			directCliEnabled: this.settings.directCliEnabled,
			canArchiveCurrentSlide:
				!this.activeIsPdf && canArchiveSectionNode(this.currentNode, this.flatNodes).canArchive,
			canDeleteCurrentSlide: deleteAction.canDelete,
			deleteSlideMode: deleteAction.mode === "note" ? "note" : "section",
			isPdfDocument: this.activeIsPdf,
			isOriginalPdfOpen: this.activeModal.isOriginalPdfToggleActive(),
			currentPdfPage: this.getCurrentSlidePdfPage(),
			totalPdfPages: this.activeIsPdf ? this.activePdfPageCount : null,
		});
	}

	private isLinkAlreadyOpenInStack(targetFilePath: string, rawHref: string): boolean {
		const normTarget = normalizeVaultPath(targetFilePath);
		if (this.documentStack.some((frame) => normalizeVaultPath(frame.filePath) === normTarget)) {
			return true;
		}
		if (
			normTarget === normalizeVaultPath(this.activeSourcePath) &&
			!rawHref.includes("#")
		) {
			return true;
		}
		return false;
	}

	private reapplySessionValidatedVisuals(): void {
		if (!this.diffEnabled || !this.activeDiffContext || !this.currentNode || !this.activeModal) {
			return;
		}
		const contentEl = this.activeModal.getContentElement();
		const focusedBlock = this.activeModal.getReadingFocusBlockElement();

		const slideDiff = this.activeDiffContext.slideDiffs.get(this.currentNode.id);
		if (
			slideDiff?.hasChanges &&
			slideDiff.sessionValidatedUnitIds &&
			slideDiff.sessionValidatedUnitIds.size > 0
		) {
			const focusedIds = new Set<string>(
				focusedBlock && contentEl
					? this.extractDiffUnitIdsFromBlock(focusedBlock, contentEl)
					: []
			);
			const readNotFocused = Array.from(slideDiff.sessionValidatedUnitIds).filter(
				(uid) => !focusedIds.has(uid)
			);
			if (readNotFocused.length > 0) {
				this.activeModal.markDiffUnitsVisualRead(readNotFocused);
			}
		}

		const focusedInlineDelId = focusedBlock?.getAttribute("data-inline-del-id") || null;
		for (const delId of this.sessionValidatedInlineDelIds) {
			if (delId !== focusedInlineDelId) {
				this.activeModal.markChildHeadingVisualRead("data-inline-del-id", delId);
			}
		}

		const focusedChildNodeId = focusedBlock?.getAttribute("data-node-id") || null;
		for (const childId of this.sessionValidatedSkippedChildIds) {
			if (childId !== focusedChildNodeId) {
				this.activeModal.markChildHeadingVisualRead("data-node-id", childId);
			}
		}
	}

	private applyCurrentSlideHighlights(): void {
		if (!this.activeModal || !this.currentNode) return;
		this.reapplySessionValidatedVisuals();
		const slideComments = this.reviewStore.getForSlide(
			this.activeSourcePath,
			this.currentNode.title
		);
		this.activeModal.applyCommentHighlights(slideComments);
		this.slideCommentsRail?.update(slideComments);
		this.activeModal.decorateModifiedInternalLinks((href: string): InternalLinkVisualState => {
			let decoded = href;
			try {
				decoded = decodeURIComponent(href);
			} catch {
				decoded = href;
			}
			const targetFile = this.resolveLinkTargetFile(decoded, this.activeSourcePath);
			if (!targetFile) return "normal";
			const ext = targetFile.extension.toLowerCase();
			if (ext !== "md" && ext !== "pdf") return "normal";
			if (this.isLinkAlreadyOpenInStack(targetFile.path, decoded)) {
				return "already-open";
			}
			if (ext === "pdf") {
				return this.baselinesStore.hasUnreadBaseline(targetFile.path) ||
					this.pdfSlideCache.hasFastDiskChange(targetFile)
					? "dirty"
					: "normal";
			}
			return this.baselinesStore.hasUnreadBaseline(targetFile.path) ? "dirty" : "normal";
		});
		this.activeModal.decorateSlideHeadingDiffDots(this.currentNode, this.buildTOCVisualMeta());
	}

	/**
	 * Reads the authoritative, up-to-date Markdown bytes directly from disk unless the user
	 * currently has unsaved typing in an active Edit/Live Preview view of that exact file.
	 * Fixes Obsidian's stale hidden `view.editor.getValue()` buffer in Reading Mode when a note
	 * (such as `🎯 Projets.md`) is updated externally by scripts, agents, or Obsidian Sync.
	 */
	private async readFreshMarkdownForFile(
		file: TFile,
		activeView?: MarkdownView | null
	): Promise<string> {
		if (
			activeView &&
			activeView.file?.path === file.path &&
			activeView.getMode() === "source" &&
			Boolean((activeView as any).dirty)
		) {
			return activeView.editor.getValue();
		}
		try {
			return await this.app.vault.adapter.read(file.path);
		} catch {
			return await this.app.vault.read(file);
		}
	}

	private findMatchingNodeAfterReload(
		newFlatNodes: SectionNode[],
		prevNode: SectionNode | null
	): SectionNode | null {
		if (newFlatNodes.length === 0) return null;
		if (!prevNode) {
			return newFlatNodes.length > 1 ? newFlatNodes[1] : newFlatNodes[0];
		}
		if (prevNode.level === 0) {
			return newFlatNodes[0];
		}
		const prevNorm = normalizeTitle(prevNode.title);
		const exactMatch = newFlatNodes.find(
			(n) =>
				!n.isVirtualDeleted &&
				n.level === prevNode.level &&
				normalizeTitle(n.title) === prevNorm
		);
		if (exactMatch) return exactMatch;

		const titleOnlyMatch = newFlatNodes.find(
			(n) => !n.isVirtualDeleted && normalizeTitle(n.title) === prevNorm
		);
		if (titleOnlyMatch) return titleOnlyMatch;

		const fallbackIdx = Math.max(
			newFlatNodes.length > 1 ? 1 : 0,
			Math.min(prevNode.flatIndex ?? 1, newFlatNodes.length - 1)
		);
		return newFlatNodes[fallbackIdx] || newFlatNodes[0];
	}

	private attachLiveVaultWatcher(): void {
		this.detachLiveVaultWatcher();
		this.activeVaultModifyRef = this.app.vault.on("modify", (abstractFile) => {
			if (!this.activeModal || !(abstractFile instanceof TFile)) return;
			if (abstractFile.path !== this.activeSourcePath) return;
			if (this.liveReloadTimerId !== null) {
				window.clearTimeout(this.liveReloadTimerId);
			}
			this.liveReloadTimerId = window.setTimeout(() => {
				this.liveReloadTimerId = null;
				void this.reloadActiveNoteFromDiskIfChanged();
			}, 220);
		});
	}

	private detachLiveVaultWatcher(): void {
		if (this.liveReloadTimerId !== null) {
			window.clearTimeout(this.liveReloadTimerId);
			this.liveReloadTimerId = null;
		}
		if (this.activeVaultModifyRef) {
			this.app.vault.offref(this.activeVaultModifyRef);
			this.activeVaultModifyRef = null;
		}
	}

	private async reloadActiveNoteFromDiskIfChanged(): Promise<void> {
		if (!this.activeModal || !this.activeSourcePath) return;
		const abstractFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
		if (!(abstractFile instanceof TFile)) return;

		let freshMarkdown: string;
		if (this.activeIsPdf && abstractFile.extension.toLowerCase() === "pdf") {
			await this.baselinesStore.reload().catch((err) => {
				console.error("[SlideFlow] Failed reading unread_baselines.json:", err);
			});
			try {
				const conv = await this.pdfSlideCache.prepareVaultPdf(
					this.app,
					abstractFile,
					this.getPluginDirAbsPath(),
					this.baselinesStore
				);
				if (!this.activeModal || abstractFile.path !== this.activeSourcePath) return;
				if (conv.sha256 === this.activePdfSha256 && conv.markdown === this.activeLoadedMarkdown) {
					return;
				}
				this.applyActivePdfState(conv);
				freshMarkdown = conv.markdown;
			} catch (err: any) {
				console.error("[SlideFlow] Failed live-reloading updated PDF:", err);
				new Notice(`SlideFlow PDF reload error: ${err?.message || String(err)}`, 7000);
				return;
			}
		} else {
			freshMarkdown = await this.readFreshMarkdownForFile(abstractFile);
			if (!this.activeModal || abstractFile.path !== this.activeSourcePath) return;
			if (freshMarkdown === this.activeLoadedMarkdown) return;
			await this.baselinesStore.reload().catch((err) => {
				console.error("[SlideFlow] Failed reading unread_baselines.json:", err);
			});
		}

		this.activeLoadedMarkdown = freshMarkdown;

		const parsed = parseMarkdownSections(freshMarkdown);
		const prevNode = this.currentNode;
		const prevDiffEnabled = this.diffEnabled;

		this.rootNode = parsed.root;
		this.flatNodes = parsed.flatNodes;

		const diffInit = await this.computeDiffForLoadedNote(
			abstractFile.path,
			freshMarkdown,
			this.flatNodes
		);
		this.activeDiffContext = diffInit.ctx;
		this.diffEnabled = diffInit.ctx ? prevDiffEnabled || diffInit.autoEnable : false;

		const matched = this.findMatchingNodeAfterReload(this.flatNodes, prevNode);
		this.currentNode = this.resolveNavigableTarget(matched) || matched || this.rootNode;

		if (this.activeModal && this.currentNode) {
			await this.activeModal.refreshSlideInPlace(
				this.currentNode,
				this.activeSourcePath,
				this.buildSlideRenderDecoration(this.currentNode)
			);
			this.updateSlideCounter();
			this.refreshAllActiveUI();
		}
	}

	private refreshAllActiveUI(): void {
		this.updateCockpitUI();
		this.applyCurrentSlideHighlights();
		if (this.tocComp && this.currentNode) {
			this.tocComp.update(this.currentNode, this.flatNodes, this.buildTOCVisualMeta());
		}
		if (this.reviewDrawer?.isOpen()) {
			const wipBatches = this.reviewStore.getWipBatches();
			this.reviewDrawer.refresh(
				this.reviewStore.getAll(),
				wipBatches.length,
				this.reviewStore.getWipCommentCount()
			);
		}
		this.refreshAgySidebarViews();
	}

	/**
	 * Checks persisted WIP batches against live OS PIDs.
	 * If a WIP batch's PID no longer exists without a confirmed exit code 0 purge
	 * (e.g. process crashed/killed or Obsidian reloaded before exit), restores ONLY
	 * that batch's comments into the visible queue with a `failed` badge!
	 */
	private async reconcileOrphanWipBatches(): Promise<number> {
		// Multi-PC Sync gate (v2.37.0): NEVER reconcile or touch synced watcher/job state
		// before Obsidian Sync has finished downloading updates from other awake PCs.
		if (!this.obsidianSyncGate.getStatus().canRun) {
			this.pendingReconcileAfterSync = true;
			return 0;
		}
		this.pendingReconcileAfterSync = false;

		const batches = this.reviewStore.getWipBatches();
		const trackedJobs = this.activeJobsTracker.getCachedJobs();
		const jobsById = new Map(trackedJobs.map((j) => [j.id, j]));

		let totalRestored = 0;
		let totalCompleted = 0;
		const nowMs = Date.now();

		for (const batch of batches) {
			// If actively monitored by this live Obsidian session, let its monitor handle completion
			if (this.liveOwnedJobIds.has(batch.jobId)) {
				continue;
			}

			const tracked = jobsById.get(batch.jobId);
			if (tracked && !this.activeJobsTracker.isOwnedByCurrentHost(tracked)) {
				continue;
			}
			if (tracked?.backendMode === "hub" && tracked.conversationId) {
				const liveHub = await this.agyServer.getLiveHub();
				if (liveHub) {
					try {
						const conv = await getHubConversation(liveHub, tracked.conversationId);
						if (conv && (conv.runState === "RUN_STATE_RUNNING" || conv.runState === "RUN_STATE_CANCELLING")) {
							// Survived Obsidian reload cleanly — re-attach live monitor!
							this.attachHubJobMonitor(
								batch.jobId,
								tracked.conversationId,
								tracked.projectId || "",
								liveHub
							);
							continue;
						}
						if (conv && conv.runState === "RUN_STATE_IDLE") {
							const prog = readHubConversationLiveProgress(tracked.conversationId);
							if (prog.terminalState === "canceled" || prog.terminalState === "error") {
								const reason = prog.errorDetail || "Conversation interrompue dans Antigravity";
								const restoredCount = await this.reviewStore.restoreWipBatchAsFailed(batch.jobId, reason);
								await this.activeJobsTracker.completeJob(batch.jobId, 1, reason, {
									conversationId: tracked.conversationId,
									projectId: conv.projectId || tracked.projectId || undefined,
									instanceId: liveHub.instanceId || tracked.instanceId || undefined,
								});
								totalRestored += restoredCount;
							} else {
								const purged = await this.reviewStore.purgeWipBatch(batch.jobId);
								await this.activeJobsTracker.completeJob(batch.jobId, 0, null, {
									conversationId: tracked.conversationId,
									projectId: conv.projectId || tracked.projectId || undefined,
									instanceId: liveHub.instanceId || tracked.instanceId || undefined,
								});
								totalCompleted += purged;
							}
							continue;
						}
					} catch {
						// Hub briefly unreachable — give a grace window before marking failed
						const ageMs = nowMs - new Date(batch.startedAt).getTime();
						if (ageMs < 30_000) continue;
					}
				} else {
					const ageMs = nowMs - new Date(batch.startedAt).getTime();
					if (ageMs < 30_000) continue;
				}

				const reason = "Conversation Antigravity Hub interrompue ou introuvable après rechargement";
				const restoredCount = await this.reviewStore.restoreWipBatchAsFailed(batch.jobId, reason);
				await this.activeJobsTracker.completeJob(batch.jobId, -1, reason);
				totalRestored += restoredCount;
				continue;
			}

			// CLI process path: if the process is still alive in the OS (e.g. survived an Obsidian reload), keep it in WIP
			if (batch.pid && isPidAlive(batch.pid)) {
				continue;
			}

			// Grace window for brand-new batch waiting on spawn PID
			const ageMs = nowMs - new Date(batch.startedAt).getTime();
			if (!batch.pid && ageMs < 15000) {
				continue;
			}

			const reason = batch.pid
				? `PID ${batch.pid} ended without confirmed success (exit 0 not received)`
				: `${batch.cli} did not report a running PID`;
			const restoredCount = await this.reviewStore.restoreWipBatchAsFailed(batch.jobId, reason);
			await this.activeJobsTracker.completeJob(batch.jobId, -1, reason);
			totalRestored += restoredCount;
		}

		// Reconcile running Dream_Inbox Hub jobs that survived an Obsidian reload
		const archiveDir = resolveDreamInboxArchiveDir(this.settings.dreamInboxArchiveDir);
		for (const job of trackedJobs) {
			if (
				!this.activeJobsTracker.isOwnedByCurrentHost(job) ||
				job.source !== "dream_inbox" ||
				job.status !== "running" ||
				job.backendMode !== "hub" ||
				!job.conversationId ||
				this.liveOwnedJobIds.has(job.id)
			) {
				continue;
			}
			const liveHub = await this.agyServer.getLiveHub();
			if (!liveHub) {
				const ageMs = nowMs - new Date(job.startedAt).getTime();
				if (ageMs < 30_000) continue;
				if (job.orchestratorId && isOrchestratorExpectingWakeup(archiveDir, job.orchestratorId)) {
					continue;
				}
				const reason = "Conversation Antigravity Hub introuvable après rechargement";
				await this.activeJobsTracker.completeJob(job.id, -1, reason);
				if (job.orchestratorId) {
					await this.dreamInboxWatcher.onOrchestratorFinished(job.orchestratorId, -1, reason);
				}
				continue;
			}
			try {
				const conv = await getHubConversation(liveHub, job.conversationId);
				const expectingWakeup = Boolean(
					job.orchestratorId && isOrchestratorExpectingWakeup(archiveDir, job.orchestratorId)
				);
				if (conv && (conv.runState === "RUN_STATE_RUNNING" || conv.runState === "RUN_STATE_CANCELLING")) {
					this.attachHubJobMonitor(
						job.id,
						job.conversationId,
						job.projectId || "",
						liveHub,
						"dream_inbox",
						formatJobNotesLabel(job.notes),
						job.orchestratorId || undefined,
						undefined,
						undefined,
						job.baselineStepIndex ?? undefined
					);
					continue;
				}
				if (conv && conv.runState === "RUN_STATE_IDLE") {
					const prog = readHubConversationLiveProgress(
						job.conversationId,
						job.baselineStepIndex ?? undefined
					);
					if (prog.terminalState === "canceled" || prog.terminalState === "error") {
						const reason = prog.errorDetail || "Conversation interrompue dans Antigravity";
						await this.activeJobsTracker.completeJob(job.id, 1, reason, {
							conversationId: job.conversationId,
							projectId: conv.projectId || job.projectId || undefined,
							instanceId: liveHub.instanceId || job.instanceId || undefined,
						});
						if (job.orchestratorId) {
							await this.dreamInboxWatcher.onOrchestratorFinished(job.orchestratorId, 1, reason);
						}
					} else if (expectingWakeup) {
						// Active Orchestrator waiting on background sentinel / subagents after reload
						this.attachHubJobMonitor(
							job.id,
							job.conversationId,
							job.projectId || "",
							liveHub,
							"dream_inbox",
							formatJobNotesLabel(job.notes),
							job.orchestratorId || undefined,
							undefined,
							undefined,
							job.baselineStepIndex ?? undefined
						);
					} else {
						await this.activeJobsTracker.completeJob(job.id, 0, null, {
							conversationId: job.conversationId,
							projectId: conv.projectId || job.projectId || undefined,
							instanceId: liveHub.instanceId || job.instanceId || undefined,
						});
						if (job.orchestratorId) {
							await this.dreamInboxWatcher.onOrchestratorFinished(job.orchestratorId, 0, null);
						}
						totalCompleted += 1;
					}
					continue;
				}
			} catch {
				const ageMs = nowMs - new Date(job.startedAt).getTime();
				if (ageMs < 30_000) continue;
			}
		}

		// Reconcile running script_watcher Hub jobs that survived an Obsidian reload
		for (const job of trackedJobs) {
			if (
				!this.activeJobsTracker.isOwnedByCurrentHost(job) ||
				job.source !== "script_watcher" ||
				job.status !== "running" ||
				job.backendMode !== "hub" ||
				!job.conversationId ||
				this.liveOwnedJobIds.has(job.id)
			) {
				continue;
			}
			const liveHub = await this.agyServer.getLiveHub();
			if (!liveHub) {
				const ageMs = nowMs - new Date(job.startedAt).getTime();
				if (ageMs < 30_000) continue;
				const reason = "Conversation Antigravity Hub introuvable après rechargement";
				await this.activeJobsTracker.completeJob(job.id, -1, reason);
				if (job.watcherKey && job.watcherRunId) {
					await this.scriptWatcherEngine.onAgentRunFinished(
						job.watcherKey,
						job.watcherRunId,
						-1,
						reason
					);
				}
				continue;
			}
			try {
				const conv = await getHubConversation(liveHub, job.conversationId);
				if (
					conv &&
					(conv.runState === "RUN_STATE_RUNNING" ||
						conv.runState === "RUN_STATE_CANCELLING")
				) {
					if (job.watcherKey && job.watcherRunId) {
						this.scriptWatcherEngine.registerOwnedRun(job.watcherKey, job.watcherRunId);
					}
					this.attachHubJobMonitor(
						job.id,
						job.conversationId,
						job.projectId || "",
						liveHub,
						"script_watcher",
						formatJobNotesLabel(job.notes),
						undefined,
						job.watcherKey || undefined,
						job.watcherRunId || undefined,
						typeof job.baselineStepIndex === "number" ? job.baselineStepIndex : undefined
					);
					continue;
				}
				if (conv && conv.runState === "RUN_STATE_IDLE") {
					const minStep =
						typeof job.baselineStepIndex === "number" ? job.baselineStepIndex : undefined;
					const prog = readHubConversationLiveProgress(job.conversationId, minStep);
					const ageMs = nowMs - new Date(job.startedAt).getTime();
					if (minStep !== undefined && !prog.hasAgentResponse && ageMs < 30_000) {
						// Resumed turn just sent right before Obsidian reload — re-attach monitor
						if (job.watcherKey && job.watcherRunId) {
							this.scriptWatcherEngine.registerOwnedRun(job.watcherKey, job.watcherRunId);
						}
						this.attachHubJobMonitor(
							job.id,
							job.conversationId,
							job.projectId || "",
							liveHub,
							"script_watcher",
							formatJobNotesLabel(job.notes),
							undefined,
							job.watcherKey || undefined,
							job.watcherRunId || undefined,
							minStep
						);
						continue;
					}
					const isErr = prog.terminalState === "canceled" || prog.terminalState === "error";
					const reason = isErr
						? prog.errorDetail || "Conversation interrompue dans Antigravity"
						: null;
					await this.activeJobsTracker.completeJob(job.id, isErr ? 1 : 0, reason, {
						conversationId: job.conversationId,
						projectId: conv.projectId || job.projectId || undefined,
						instanceId: liveHub.instanceId || job.instanceId || undefined,
					});
					if (job.watcherKey && job.watcherRunId) {
						await this.scriptWatcherEngine.onAgentRunFinished(
							job.watcherKey,
							job.watcherRunId,
							isErr ? 1 : 0,
							reason
						);
					}
					if (!isErr) totalCompleted += 1;
					continue;
				}
			} catch {
				const ageMs = nowMs - new Date(job.startedAt).getTime();
				if (ageMs < 30_000) continue;
			}
		}

		if (totalCompleted > 0) {
			void this.quotaTracker.refresh();
			this.refreshAllActiveUI();
		}

		if (totalRestored > 0) {
			this.refreshAllActiveUI();
			new Notice(
				`SlideFlow: ${totalRestored} WIP comment(s) restored as failed (process exited without confirmation). Ready to retry.`,
				9000
			);
		}

		return totalRestored;
	}

	private collectVirtualDeletedSubtree(node: SectionNode): SectionNode[] {
		const collected: SectionNode[] = [];
		const visit = (children: SectionNode[]) => {
			for (const ch of children) {
				if (ch.isVirtualDeleted) {
					collected.push(ch);
					if (ch.children.length > 0) {
						visit(ch.children);
					}
				}
			}
		};
		visit(node.children);
		return collected;
	}

	private extractDiffUnitIdsFromBlock(blockEl: HTMLElement, contentEl: HTMLElement): string[] {
		const ids = new Set<string>();
		const direct = blockEl.getAttribute("data-sf-diff-unit");
		if (direct) ids.add(direct);

		const ancestor = blockEl.closest<HTMLElement>("[data-sf-diff-unit]");
		if (ancestor && contentEl.contains(ancestor)) {
			const ancId = ancestor.getAttribute("data-sf-diff-unit");
			if (ancId) ids.add(ancId);
		}

		const isListItem = blockEl.tagName.toLowerCase() === "li";
		const tagged = blockEl.querySelectorAll<HTMLElement>("[data-sf-diff-unit]");
		tagged.forEach((el) => {
			if (isListItem && el.closest("li") !== blockEl) {
				return;
			}
			const closedDetails = el.closest("details");
			if (closedDetails && !closedDetails.open && !el.closest("summary")) {
				return;
			}
			const uid = el.getAttribute("data-sf-diff-unit");
			if (uid) ids.add(uid);
		});

		return Array.from(ids);
	}

	/**
	 * Automatically marks each diff paragraph / block / deleted child heading as read individually
	 * as Henri steps through the slide with ArrowUp / ArrowDown:
	 * - Persists each consulted unit immediately in `_agents/unread_baselines.json` (`seenDiffUnits`,
	 *   promoting to `seenSlides` and purging the note once all dirty units/slides are read).
	 * - Keeps the currently focused block's diff vivid while Henri reads it (so he can still read,
	 *   highlight `H`, or comment `C`/`V`), then smoothly softens previously consulted blocks
	 *   (`.slideflow-diff-unit-read`) as soon as focus steps onward (zero layout jump!).
	 */
	private async handleReadingFocusStepped(
		focusedBlockEl: HTMLElement,
		previousBlockEl: HTMLElement | null
	): Promise<void> {
		if (!this.diffEnabled || !this.activeDiffContext || !this.currentNode || !this.activeModal) {
			return;
		}
		const ctx = this.activeDiffContext;
		const node = this.currentNode;
		const contentEl = this.activeModal.getContentElement();
		if (!contentEl || !contentEl.contains(focusedBlockEl)) return;

		const slideDiff = ctx.slideDiffs.get(node.id);
		const wasLogicallyClean = this.isSlideDiffLogicallyClean(slideDiff);
		const newlyValidated: string[] = [];

		const recordUnitIds = (unitIds: string[]) => {
			if (!slideDiff || unitIds.length === 0) return;
			if (!slideDiff.sessionValidatedUnitIds) {
				slideDiff.sessionValidatedUnitIds = new Set<string>();
			}
			for (const uid of unitIds) {
				if (!slideDiff.sessionValidatedUnitIds.has(uid)) {
					slideDiff.sessionValidatedUnitIds.add(uid);
					newlyValidated.push(uid);
				}
			}
		};

		// 1. Visually soften all diff units on the block we just stepped away from
		//    (or on the focused block itself if pressing ArrowDown/ArrowUp again at slide boundary).
		//    Runs unconditionally while `slideDiff.hasChanges` is true — including after commenting
		//    (`validatedByComment = true`) or after focus restoration — so stepping onward with
		//    ArrowDown / ArrowUp never leaves a consulted diff block visually unread.
		if (previousBlockEl && contentEl.contains(previousBlockEl)) {
			if (slideDiff && slideDiff.hasChanges) {
				const prevUnits = this.extractDiffUnitIdsFromBlock(previousBlockEl, contentEl);
				if (prevUnits.length > 0) {
					recordUnitIds(prevUnits);
					this.activeModal.markDiffUnitsVisualRead(prevUnits);
				}
			}
			const prevInlineDelId = previousBlockEl.getAttribute("data-inline-del-id");
			if (
				prevInlineDelId &&
				(this.sessionValidatedInlineDelIds.has(prevInlineDelId) || slideDiff?.validatedByComment)
			) {
				this.activeModal.markChildHeadingVisualRead("data-inline-del-id", prevInlineDelId);
			}
			const prevChildNodeId = previousBlockEl.getAttribute("data-node-id");
			if (
				prevChildNodeId &&
				(this.sessionValidatedSkippedChildIds.has(prevChildNodeId) || slideDiff?.validatedByComment)
			) {
				this.activeModal.markChildHeadingVisualRead("data-node-id", prevChildNodeId);
			}
		}

		// 2. Track individual diff units inside the newly focused block in memory (even when the slide
		//    was already marked seen via comment) and persist newly seen units to disk when needed.
		let uiDirtyChanged = false;

		if (slideDiff && slideDiff.hasChanges) {
			const blockUnitIds = this.extractDiffUnitIdsFromBlock(focusedBlockEl, contentEl);
			if (blockUnitIds.length > 0) {
				recordUnitIds(blockUnitIds);
			}
			if (!wasLogicallyClean && newlyValidated.length > 0) {
				const allUnits = slideDiff.unreadUnitIds || [];
				const slideCompleted =
					allUnits.length > 0 &&
					allUnits.every((id) => slideDiff.sessionValidatedUnitIds!.has(id));

				if (slideCompleted) {
					ctx.dirtySlideKeys = ctx.dirtySlideKeys.filter((k) => k !== slideDiff.slideKey);
					ctx.totalDirtySlides = ctx.dirtySlideKeys.length;
					this.recomputeDescendantDirtyNodeIds(ctx);
					uiDirtyChanged = true;
				}

				const markRes = await this.baselinesStore.markDiffUnitsSeen(
					this.activeSourcePath,
					slideDiff.slideKey,
					newlyValidated,
					{
						slideCompleted,
						slideOwnMarkdown: node.isVirtualDeleted ? "" : slideDiff.rawNewMarkdown,
						slideHash: slideDiff.currentHash,
						allDirtySlideKeys: ctx.dirtySlideKeys,
						currentHashesByKey: ctx.currentHashesByKey,
					}
				);
				if (this.activeIsPdf && markRes.purgedNote) {
					await this.syncValidatedPdfCacheStateIfClean();
				} else if (!this.activeIsPdf) {
					if (markRes.purgedNote) {
						this.scheduleOralDiffsSync(this.activeSourcePath, null);
					} else if (slideCompleted && !node.isVirtualDeleted) {
						this.scheduleOralDiffsSync(this.activeSourcePath, [this.oralSectionArgForNode(node)]);
					}
				}
			}
		}

		// 3. Individual validation of an inline deleted title-only child heading on this slide
		const inlineDelId = focusedBlockEl.getAttribute("data-inline-del-id");
		if (inlineDelId && !this.sessionValidatedInlineDelIds.has(inlineDelId)) {
			const inlineDels = ctx.inlineDeletedByParentId.get(node.id) || [];
			const delItem = inlineDels.find((d) => d.id === inlineDelId);
			if (delItem) {
				this.sessionValidatedInlineDelIds.add(inlineDelId);
				ctx.dirtySlideKeys = ctx.dirtySlideKeys.filter((k) => k !== delItem.slideKey);
				ctx.totalDirtySlides = ctx.dirtySlideKeys.length;
				this.recomputeDescendantDirtyNodeIds(ctx);
				uiDirtyChanged = true;

				const markRes = await this.baselinesStore.markSlidesSeen(
					this.activeSourcePath,
					[{ slideKey: delItem.slideKey, text: "" }],
					ctx.dirtySlideKeys,
					ctx.currentHashesByKey,
					null
				);
				if (this.activeIsPdf && markRes.purgedNote) {
					await this.syncValidatedPdfCacheStateIfClean();
				} else if (!this.activeIsPdf && markRes.purgedNote) {
					this.scheduleOralDiffsSync(this.activeSourcePath, null);
				}
			}
		}

		// 4. Individual validation of a skipped empty child heading rendered inside this parent slide
		const childNodeId = focusedBlockEl.getAttribute("data-node-id");
		if (
			childNodeId &&
			focusedBlockEl.classList.contains("dynamic-slides-child-heading") &&
			!focusedBlockEl.classList.contains("is-deleted-child-heading") &&
			!this.sessionValidatedSkippedChildIds.has(childNodeId)
		) {
			const childNode = node.children.find((c) => c.id === childNodeId);
			if (childNode && this.isSkippedEmptySlide(childNode)) {
				const chInfo = ctx.slideDiffs.get(childNode.id);
				if (chInfo && !this.isSlideDiffLogicallyClean(chInfo)) {
					this.sessionValidatedSkippedChildIds.add(childNodeId);
					chInfo.validatedByComment = true;
					ctx.dirtySlideKeys = ctx.dirtySlideKeys.filter((k) => k !== chInfo.slideKey);
					ctx.totalDirtySlides = ctx.dirtySlideKeys.length;
					this.recomputeDescendantDirtyNodeIds(ctx);
					uiDirtyChanged = true;

					const markRes = await this.baselinesStore.markSlidesSeen(
						this.activeSourcePath,
						[{ slideKey: chInfo.slideKey, text: chInfo.rawNewMarkdown }],
						ctx.dirtySlideKeys,
						ctx.currentHashesByKey,
						null
					);
					if (this.activeIsPdf && markRes.purgedNote) {
						await this.syncValidatedPdfCacheStateIfClean();
					} else if (!this.activeIsPdf) {
						if (markRes.purgedNote) {
							this.scheduleOralDiffsSync(this.activeSourcePath, null);
						} else {
							this.scheduleOralDiffsSync(this.activeSourcePath, [
								this.oralSectionArgForNode(childNode),
							]);
						}
					}
				}
			}
		}

		if (uiDirtyChanged) {
			this.updateCockpitUI();
			if (this.tocComp && this.currentNode) {
				this.tocComp.update(this.currentNode, this.flatNodes, this.buildTOCVisualMeta());
			}
		}
	}

	private async markCurrentSlideDiffRead(
		clearVisuallyNow: boolean
	): Promise<"validated" | "jumped_deleted_child" | "none"> {
		const ctx = this.activeDiffContext;
		const node = this.currentNode;
		if (!ctx || !node) return "none";

		const slideDiff = ctx.slideDiffs.get(node.id);
		const inlineDels = ctx.inlineDeletedByParentId.get(node.id) || [];
		const itemsToMark: Array<{ slideKey: string; text: string }> = [];

		const shouldMarkSlide = Boolean(
			slideDiff && slideDiff.hasChanges && (clearVisuallyNow || !this.isSlideDiffLogicallyClean(slideDiff))
		);
		if (shouldMarkSlide && slideDiff) {
			itemsToMark.push({
				slideKey: slideDiff.slideKey,
				text: slideDiff.rawNewMarkdown,
			});
		}
		for (const del of inlineDels) {
			itemsToMark.push({
				slideKey: del.slideKey,
				text: "",
			});
		}

		// When validating a non-deleted slide with Ctrl+Enter (`clearVisuallyNow`), ALSO atomically
		// validate any virtual deleted child headings visibly rendered as `<del>` on this slide so
		// pressing Ctrl+Enter on a slide with additions + deletions clears BOTH cleanly in one shot.
		const virtualDelSubtree: SectionNode[] =
			clearVisuallyNow && this.diffEnabled && !node.isVirtualDeleted
				? this.collectVirtualDeletedSubtree(node)
				: [];
		const virtualDelToClear: SectionNode[] = [];
		for (const vChild of virtualDelSubtree) {
			const vInfo = ctx.slideDiffs.get(vChild.id);
			if (vInfo && vInfo.hasChanges) {
				itemsToMark.push({
					slideKey: vInfo.slideKey,
					text: "",
				});
				virtualDelToClear.push(vChild);
			}
		}

		// Also atomically validate any skipped heading-only leaf children rendered inside this parent slide
		const skippedChildrenToClear: SectionNode[] = [];
		if (clearVisuallyNow && !node.isVirtualDeleted && node.children.length > 0) {
			for (const ch of node.children) {
				if (!this.isSkippedEmptySlide(ch)) continue;
				const chInfo = ctx.slideDiffs.get(ch.id);
				if (chInfo && chInfo.hasChanges && !chInfo.validatedByComment) {
					itemsToMark.push({
						slideKey: chInfo.slideKey,
						text: chInfo.rawNewMarkdown,
					});
					skippedChildrenToClear.push(ch);
				}
			}
		}

		if (itemsToMark.length === 0) {
			return "none";
		}

		const markRes = await this.baselinesStore.markSlidesSeen(
			this.activeSourcePath,
			itemsToMark,
			ctx.dirtySlideKeys,
			ctx.currentHashesByKey,
			null
		);
		if (this.activeIsPdf && markRes.purgedNote) {
			await this.syncValidatedPdfCacheStateIfClean();
		} else if (!this.activeIsPdf) {
			if (markRes.purgedNote) {
				this.scheduleOralDiffsSync(this.activeSourcePath, null);
			} else {
				const oralSections: string[] = [];
				if (shouldMarkSlide && !node.isVirtualDeleted) {
					oralSections.push(this.oralSectionArgForNode(node));
				}
				for (const sChild of skippedChildrenToClear) {
					oralSections.push(this.oralSectionArgForNode(sChild));
				}
				if (oralSections.length > 0) {
					this.scheduleOralDiffsSync(this.activeSourcePath, oralSections);
				}
			}
		}

		const markedKeys = new Set(itemsToMark.map((i) => i.slideKey));
		const markedInlineIds = new Set(inlineDels.map((d) => d.id));
		const markedVirtualIds = new Set(virtualDelToClear.map((v) => v.id));

		// Always update logical unread tracking immediately (even on comment validation!)
		// so TOC dots clear and `N` NEVER wraps backwards to an already-seen/commented slide.
		if (inlineDels.length > 0) {
			ctx.inlineDeletedByParentId.delete(node.id);
		}
		ctx.dirtySlideKeys = ctx.dirtySlideKeys.filter((k) => !markedKeys.has(k));
		ctx.totalDirtySlides = ctx.dirtySlideKeys.length;
		ctx.deletedSections = ctx.deletedSections.filter(
			(d) =>
				!markedInlineIds.has(d.id) &&
				!markedVirtualIds.has(d.id) &&
				(!clearVisuallyNow || d.id !== node.id)
		);

		if (clearVisuallyNow) {
			if (slideDiff && slideDiff.hasChanges) {
				slideDiff.hasChanges = false;
				slideDiff.validatedByComment = false;
				slideDiff.diffMarkdown = slideDiff.rawNewMarkdown;
				slideDiff.rawOldMarkdown = slideDiff.rawNewMarkdown;
				slideDiff.addedCount = 0;
				slideDiff.removedCount = 0;
			}

			for (const vChild of virtualDelToClear) {
				const vInfo = ctx.slideDiffs.get(vChild.id);
				if (vInfo) {
					vInfo.hasChanges = false;
					vInfo.validatedByComment = false;
					vInfo.diffMarkdown = "";
					vInfo.rawOldMarkdown = "";
					vInfo.addedCount = 0;
					vInfo.removedCount = 0;
				}
			}
			for (const sChild of skippedChildrenToClear) {
				const sInfo = ctx.slideDiffs.get(sChild.id);
				if (sInfo) {
					sInfo.hasChanges = false;
					sInfo.validatedByComment = false;
					sInfo.diffMarkdown = sInfo.rawNewMarkdown;
					sInfo.rawOldMarkdown = sInfo.rawNewMarkdown;
					sInfo.addedCount = 0;
					sInfo.removedCount = 0;
				}
			}
			if (virtualDelToClear.length > 0) {
				node.children = node.children.filter((c) => !markedVirtualIds.has(c.id));
				node.childHeadingsHtml = buildChildHeadingsHtml(node.children, false);
				node.contentMarkdown =
					node.children.length > 0
						? `${node.rawOwnMarkdown}\n${node.childHeadingsHtml}`
						: node.rawOwnMarkdown;
				this.flatNodes = this.flatNodes.filter((n) => !markedVirtualIds.has(n.id));
				this.flatNodes.forEach((n, idx) => {
					n.flatIndex = idx;
				});
			}

			let jumpTargetAfterDelete: SectionNode | null = null;
			let jumpDirection: "next" | "prev" = "next";
			if (node.isVirtualDeleted) {
				const removed = this.removeVirtualDeletedNode(node);
				jumpTargetAfterDelete = removed.nextNode;
				jumpDirection = removed.movedForward ? "next" : "prev";
			}

			this.recomputeDescendantDirtyNodeIds(ctx);

			if (ctx.totalDirtySlides === 0 && ctx.deletedSections.length === 0) {
				this.activeDiffContext = null;
				this.diffEnabled = false;
			}

			if (jumpTargetAfterDelete) {
				await this.goToNode(jumpTargetAfterDelete, jumpDirection, "start");
			} else if (this.activeModal) {
				await this.activeModal.refreshSlideInPlace(
					node,
					this.activeSourcePath,
					this.buildSlideRenderDecoration(node)
				);
				this.updateSlideCounter();
				this.refreshAllActiveUI();
			} else {
				this.updateSlideCounter();
				this.refreshAllActiveUI();
			}
		} else {
			// Validated via comment: keep visual diff on the current slide only until leaving it,
			// so the user can still add a second comment on the same diff without losing context.
			if (slideDiff && slideDiff.hasChanges) {
				slideDiff.validatedByComment = true;
			}
			this.recomputeDescendantDirtyNodeIds(ctx);
		}

		return "validated";
	}

	/**
	 * Immediately validates all unread diffs of the currently displayed note in one click,
	 * purging its entry from `_agents/unread_baselines.json`, removing any virtual deleted
	 * slides from the active tree, and refreshing the current slide & TOC cleanly.
	 */
	private async validateAllNoteDiffs(): Promise<void> {
		const hadContext = Boolean(this.activeDiffContext);
		const hadBaseline = this.activeSourcePath
			? this.baselinesStore.hasUnreadBaseline(this.activeSourcePath)
			: false;
		const hadOral = !this.activeIsPdf && this.isOralDiffsTrackedForPath(this.activeSourcePath);
		if (!hadContext && !hadBaseline && !hadOral) {
			new Notice("No unread diffs in this note.");
			return;
		}

		if (this.activeSourcePath) {
			await this.baselinesStore.markEntireNoteRead(this.activeSourcePath);
			if (this.activeIsPdf) {
				await this.syncValidatedPdfCacheStateIfClean();
			} else {
				this.scheduleOralDiffsSync(this.activeSourcePath, null);
			}
		}

		const prevNode = this.currentNode;
		const prevIdx = prevNode ? this.flatNodes.findIndex((n) => n.id === prevNode.id) : 0;
		const wasOnVirtualDeleted = Boolean(prevNode?.isVirtualDeleted);

		const virtualNodes = this.flatNodes
			.filter((n) => n.isVirtualDeleted)
			.sort((a, b) => b.level - a.level);
		for (const vn of virtualNodes) {
			this.removeVirtualDeletedNode(vn);
		}

		this.activeDiffContext = null;
		this.diffEnabled = false;

		let targetNode: SectionNode | null = prevNode;
		const stillExists = Boolean(targetNode && this.flatNodes.some((n) => n.id === targetNode!.id));
		if (wasOnVirtualDeleted || !stillExists || (targetNode && this.isSkippedEmptySlide(targetNode))) {
			const minValidIdx = this.flatNodes.length > 1 ? 1 : 0;
			let picked: SectionNode | null = null;
			for (let i = Math.max(minValidIdx, prevIdx); i < this.flatNodes.length; i++) {
				if (!this.isSkippedEmptySlide(this.flatNodes[i])) {
					picked = this.flatNodes[i];
					break;
				}
			}
			if (!picked) {
				for (let i = Math.min(prevIdx - 1, this.flatNodes.length - 1); i >= minValidIdx; i--) {
					if (!this.isSkippedEmptySlide(this.flatNodes[i])) {
						picked = this.flatNodes[i];
						break;
					}
				}
			}
			targetNode = picked || this.flatNodes[0] || this.rootNode;
		}

		if (targetNode && targetNode !== prevNode) {
			await this.goToNode(targetNode, "next", "start");
		} else if (this.activeModal && this.currentNode) {
			await this.activeModal.refreshSlideInPlace(
				this.currentNode,
				this.activeSourcePath,
				this.buildSlideRenderDecoration(this.currentNode)
			);
			this.updateSlideCounter();
			this.refreshAllActiveUI();
		} else {
			this.updateSlideCounter();
			this.refreshAllActiveUI();
		}

		new Notice("All diffs in this note validated.");
	}

	private async startPresentation() {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (view && view.file) {
			const file = view.file;
			const markdownText = await this.readFreshMarkdownForFile(file, view);
			if (!markdownText.trim()) {
				new Notice("Empty note: cannot start SlideFlow.");
				return;
			}
			const cursorLine = view.getMode() === "source" ? view.editor.getCursor().line : 0;
			await this.openPresentationSession({
				file,
				markdownText,
				cursorLine,
				pdfConv: null,
			});
			return;
		}

		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile instanceof TFile && activeFile.extension.toLowerCase() === "pdf") {
			await this.startPresentationForPdfFile(activeFile);
			return;
		}

		new Notice("No active Markdown note or PDF file for SlideFlow.");
	}

	private async startPresentationForPdfFile(file: TFile, initialSubpath: string = ""): Promise<void> {
		if (this.activeModal) {
			await this.openVaultPdfAsSubDocument(file, initialSubpath, true);
			return;
		}

		await Promise.all([
			this.baselinesStore.reload().catch((err) => {
				console.error("[SlideFlow] Failed reading unread_baselines.json:", err);
				new Notice(`SlideFlow: failed reading baselines (${err.message})`);
			}),
			this.reviewStore
				.loadFromDisk()
				.then(() => this.reconcileOrphanWipBatches())
				.catch((err) => {
					console.error("[SlideFlow] Failed reading pending_reviews.json:", err);
				}),
		]);

		let statusNotice: Notice | null = null;
		const hideStatusNotice = () => {
			if (statusNotice) {
				statusNotice.hide();
				statusNotice = null;
			}
		};
		let conv: PdfConversionResult;
		try {
			conv = await this.pdfSlideCache.prepareVaultPdf(
				this.app,
				file,
				this.getPluginDirAbsPath(),
				this.baselinesStore,
				(msg) => {
					hideStatusNotice();
					statusNotice = new Notice(msg, 0);
				}
			);
		} catch (err: any) {
			hideStatusNotice();
			console.error("[SlideFlow] PDF conversion failed:", err);
			new Notice(`SlideFlow PDF error: ${err?.message || String(err)}`, 9000);
			return;
		}
		hideStatusNotice();

		if (!conv.markdown.trim()) {
			new Notice("PDF conversion produced empty Markdown.");
			return;
		}

		await this.openPresentationSession({
			file,
			markdownText: conv.markdown,
			cursorLine: 0,
			pdfConv: conv,
			skipStoreReload: true,
			initialSubpath,
		});
	}

	private async openPresentationSession(opts: {
		file: TFile;
		markdownText: string;
		cursorLine: number;
		pdfConv: PdfConversionResult | null;
		skipStoreReload?: boolean;
		initialSubpath?: string;
	}): Promise<void> {
		const { file, markdownText, cursorLine, pdfConv, skipStoreReload, initialSubpath } = opts;

		if (pdfConv) {
			this.applyActivePdfState(pdfConv);
		} else {
			this.resetActivePdfState();
		}
		this.activeLoadedMarkdown = markdownText;

		if (!skipStoreReload) {
			await Promise.all([
				this.baselinesStore.reload().catch((err) => {
					console.error("[SlideFlow] Failed reading unread_baselines.json:", err);
					new Notice(`SlideFlow: failed reading baselines (${err.message})`);
				}),
				this.pdfSlideCache.reloadIndex().catch((err) => {
					console.warn("[SlideFlow] Failed reading PDF cache index:", err);
				}),
				this.reviewStore
					.loadFromDisk()
					.then(() => this.reconcileOrphanWipBatches())
					.catch((err) => {
						console.error("[SlideFlow] Failed reading pending_reviews.json:", err);
					}),
			]);
		}

		void this.voiceService.prewarmServer();

		this.documentStack = [];
		this.activeSourcePath = file.path;
		this.sessionRootProjectPath = file.path;

		// Parse headings directly from the freshly read file bytes (never stale metadataCache)
		const parsed = parseMarkdownSections(markdownText);

		if (parsed.error === "no_headings") {
			new Notice("Note without headings: presenting as a single slide.");
		}

		this.rootNode = parsed.root;
		this.flatNodes = parsed.flatNodes;
		const hasPreamble =
			this.flatNodes.length > 1 &&
			hasSubstantivePreamble(markdownText, this.flatNodes[1].lineStart);
		this.currentNode = findCurrentSectionNode(this.flatNodes, cursorLine);
		if (this.currentNode && this.currentNode.level === 0 && this.flatNodes.length > 1 && !hasPreamble) {
			this.currentNode = this.flatNodes[1];
		}

		const diffInit = await this.computeDiffForLoadedNote(file.path, markdownText, this.flatNodes);
		this.activeDiffContext = diffInit.ctx;
		this.diffEnabled = diffInit.autoEnable;
		this.currentNode = this.resolveNavigableTarget(this.currentNode) || this.currentNode || this.rootNode;
		if (this.activeIsPdf && !diffInit.ctx) {
			await this.syncValidatedPdfCacheStateIfClean();
		}

		this.activeModal = new PresentationModal(
			this.app,
			() => {
				this.cleanupNavigation();
				void this.jumpToCurrentSlideInEditor();
			},
			this.settings.transitionDuration,
			this.settings.scrollDuration * 1000,
			this.settings.zoomLevel || 1.0
		);
		this.activeModal.setScrollDuration(this.settings.scrollDuration * 1000);

		this.activeModal.onZoomChangeCallback = (newZoom: number) => {
			this.settings.zoomLevel = newZoom;
			void this.saveSettings();
			this.slideCommentsRail?.trackLayoutTransition(380);
		};
		this.activeModal.onLinkClickCallback = (href: string) => {
			void this.handleInternalLinkClick(href);
		};
		this.activeModal.onExternalPdfLinkClickCallback = (href: string) => {
			void this.handleExternalPdfLinkClick(href);
		};
		this.activeModal.onChildHeadingClickCallback = (nodeId: string) => {
			const targetNode = this.flatNodes.find(n => n.id === nodeId);
			if (targetNode && !this.isSkippedEmptySlide(targetNode)) {
				void this.goToNode(targetNode, 'zoom-in', 'start');
			}
		};
		this.activeModal.onSectionClickCallback = (nodeId: string) => {
			const targetNode = this.flatNodes.find(n => n.id === nodeId);
			if (targetNode && !this.isSkippedEmptySlide(targetNode)) {
				void this.goToNode(targetNode, 'zoom-in', 'start');
			}
		};
		this.activeModal.onToggleDiffClickCallback = () => this.toggleDiffMode();
		this.activeModal.onValidateAllDiffsClickCallback = () => void this.validateAllNoteDiffs();
		this.activeModal.onToggleOriginalPdfClickCallback = () => void this.toggleOriginalPdfView();
		this.activeModal.onOpenZoomedPdfAsSlidesCallback = (pdfVaultPath: string) => {
			const pdfFile = this.app.vault.getAbstractFileByPath(pdfVaultPath);
			if (pdfFile instanceof TFile) {
				void this.openVaultPdfAsSubDocument(pdfFile, "", false);
			}
		};
		this.activeModal.onCommentTextClickCallback = () => this.openCommentModal(false);
		this.activeModal.onCommentVoiceClickCallback = () => this.openCommentModal(true);
		this.activeModal.onToggleHighlightClickCallback = () => void this.toggleMarkdownHighlight();
		this.activeModal.onArchiveSlideClickCallback = () => void this.archiveCurrentSlide();
		this.activeModal.onDeleteSlideClickCallback = () => this.requestDeleteCurrentSlide();
		this.activeModal.onOpenQueueClickCallback = () => this.toggleReviewDrawer();
		this.activeModal.onCopyOneShotClickCallback = () => void this.handleSlideCtrlEnter();
		this.activeModal.onSelectionCommentCallback = (range: Range, startWithVoice: boolean) => {
			this.openCommentModal(startWithVoice, range);
		};
		this.activeModal.onSelectionHighlightCallback = (range: Range) => {
			void this.toggleMarkdownHighlight(range);
		};
		this.activeModal.onHighlightCommentClickCallback = (commentId: string, anchorRect: AnchorRect) => {
			this.openEditCommentById(commentId, anchorRect);
		};
		this.activeModal.onMediaZoomOpenedCallback = () => {
			this.slideCommentsRail?.hidePopoverImmediate();
			this.slideCommentsRail?.setHoveredBlock(null);
			this.updateCockpitUI();
			this.applyCurrentSlideHighlights();
		};
		this.activeModal.onMediaZoomClosedCallback = () => {
			this.updateCockpitUI();
			this.slideCommentsRail?.positionRail();
		};
		this.activeModal.onHoveredBlockChangeCallback = (blockEl: HTMLElement | null) => {
			if (blockEl) {
				this.slideCommentsRail?.setHoveredBlock(blockEl);
			} else {
				this.slideCommentsRail?.setHoveredBlock(
					this.activeModal?.getReadingFocusBlockElement() || null
				);
			}
		};
		this.activeModal.onReadingFocusChangeCallback = (blockEl: HTMLElement | null) => {
			if (!this.activeModal?.getHoveredBlockElement()) {
				this.slideCommentsRail?.setHoveredBlock(blockEl);
			}
		};
		this.activeModal.onReadingFocusSteppedCallback = (
			focusedBlockEl: HTMLElement,
			previousBlockEl: HTMLElement | null
		) => {
			void this.handleReadingFocusStepped(focusedBlockEl, previousBlockEl);
		};

		const overlayEl = this.activeModal.getOverlayElement();
		this.exitConfirmModal = new ConfirmOverlayModal(overlayEl);

		this.slideCommentsRail = new SlideCommentsRail(overlayEl, {
			onEditComment: (comment: ReviewComment, anchorRect?: AnchorRect | null) => {
				this.openEditCommentById(comment.id, anchorRect);
			},
			onDeleteComment: async (commentId: string) => {
				await this.reviewStore.deleteComment(commentId);
				this.refreshAllActiveUI();
				new Notice("Comment deleted.");
			},
			onAddBlockComment: (blockEl: HTMLElement) => {
				this.openCommentModal(false, null, blockEl);
			},
			onHoverAddEnter: () => {
				this.activeModal?.cancelHoverClear();
			},
			onHoverAddLeave: () => {
				this.activeModal?.scheduleHoverClear();
			},
			getSlideContainer: () => {
				if (!this.activeModal) return null;
				return this.activeModal.getContentElement();
			},
		});

		this.commentModal = new CommentOverlayModal(overlayEl, this.voiceService, {
			onSubmit: async (
				commentText: string,
				editingId?: string,
				images?: CommentImageAttachment[]
			) => {
				this.activeModal?.setActiveCommentBlock(null);
				await this.saveSlideComment(commentText, editingId, images);
				this.slideCommentsRail?.trackLayoutTransition(420);
			},
			onDeleteExisting: async (commentId: string) => {
				await this.reviewStore.deleteComment(commentId);
				this.refreshAllActiveUI();
				this.slideCommentsRail?.trackLayoutTransition(420);
			},
			onClose: () => {
				this.pendingCommentContext = null;
				this.pendingCommentPdfPage = null;
				this.pendingCommentFromOriginalPdf = false;
				this.activeModal?.setActiveCommentBlock(null);
				this.slideCommentsRail?.trackLayoutTransition(420);
			},
		});

		this.reviewDrawer = new ReviewDrawer(overlayEl, this.voiceService, {
			onAddGeneralComment: async (
				commentText: string,
				images?: CommentImageAttachment[]
			) => {
				const trimmed = commentText.trim();
				const imgs = images && images.length > 0 ? [...images] : undefined;
				if (!trimmed && !imgs) return null;
				const created = await this.reviewStore.addComment({
					projectRootPath: this.sessionRootProjectPath,
					notePath: GENERAL_NOTE_PATH,
					noteTitle: "General",
					sectionHeading: "General",
					sectionLevel: 0,
					lineStart: 0,
					lineEnd: 0,
					scopeType: "general",
					scopeLabel: "General",
					excerpt: "",
					hadDiff: false,
					commentText: trimmed,
					images: imgs,
				});
				this.refreshAllActiveUI();
				return created;
			},
			onEditComment: async (comment: ReviewComment) => {
				await this.jumpAndEditComment(comment);
			},
			onDeleteComment: async (commentId: string) => {
				await this.reviewStore.deleteComment(commentId);
				this.refreshAllActiveUI();
			},
			onClearAll: async () => {
				const count = await this.reviewStore.clearAll();
				this.refreshAllActiveUI();
				new Notice(`Review queue cleared (${count} comment${count > 1 ? "s" : ""}).`);
			},
			onPrimaryAction: async () => {
				if (this.settings.directCliEnabled) {
					const launched = await this.sendPendingCommentsToCli();
					if (launched) {
						this.reviewDrawer?.close(false);
					}
				} else {
					await this.copyPendingCommentsExport(true);
					const wipBatches = this.reviewStore.getWipBatches();
					this.reviewDrawer?.refresh(
						this.reviewStore.getAll(),
						wipBatches.length,
						this.reviewStore.getWipCommentCount()
					);
				}
			},
			onCopyAndDiscard: async () => {
				const copied = await this.copyAndDiscardPendingComments();
				if (copied) {
					this.reviewDrawer?.close(false);
				}
			},
			onClose: () => {
				// no-op
			},
		});

		await this.activeModal.open(
			this.currentNode,
			this.activeSourcePath,
			this.buildSlideRenderDecoration(this.currentNode)
		);

		this.tocComp = new TOCComponent(overlayEl, (selectedNode) => {
			void this.goToNode(selectedNode);
		});
		this.tocComp.onToggleCallback = () => {
			this.slideCommentsRail?.trackLayoutTransition(420);
		};
		this.activeModal.setTOC(this.tocComp);
		this.tocComp.update(this.currentNode, this.flatNodes, this.buildTOCVisualMeta());

		this.updateSlideCounter();
		this.updateCockpitUI();
		this.applyCurrentSlideHighlights();

		this.keyboardNav = new KeyboardNavigator({
			onNext: () => this.handleNextNavigation(),
			onPrev: () => this.handlePrevNavigation(),
			onFastNext: () => this.fastJumpNext(),
			onFastPrev: () => this.fastJumpPrev(),
			onTab: (shiftKey: boolean) => this.handleTabKey(shiftKey),
			onEnter: () => this.handleEnterKey(),
			onEscape: () => this.handleEscapeKey(),
			onZoomIn: () => this.activeModal?.zoomIn(),
			onZoomOut: () => this.activeModal?.zoomOut(),
			onZoomReset: () => this.activeModal?.resetZoom(),
			onResetZoom: () => this.activeModal?.resetZoom(),
			onOpenCommentText: () => this.openCommentModal(false),
			onOpenCommentVoice: () => this.openCommentModal(true),
			onToggleHighlight: () => void this.toggleMarkdownHighlight(),
			onArchiveSlide: () => void this.archiveCurrentSlide(),
			onDeleteSlide: () => this.requestDeleteCurrentSlide(),
			onToggleOriginalPdf: () => void this.toggleOriginalPdfView(),
			onToggleDiff: () => this.toggleDiffMode(),
			onNextDiffSlide: () => this.jumpToNextDiffSlide(),
			onPrevDiffSlide: () => this.jumpToPrevDiffSlide(),
			onSlideStartOrPrev: () => this.handleSlideStartOrPrev(),
			onToggleReviewDrawer: () => this.toggleReviewDrawer(),
			onOpenGeneralComment: () => this.openReviewDrawerForGeneralComment(),
			onCopyOneShot: () => void this.handleSlideCtrlEnter(),
			isInputBlocked: () =>
				Boolean(
					this.commentModal?.isOpen() ||
						this.reviewDrawer?.isOpen() ||
						this.exitConfirmModal?.isOpen()
				),
		});
		this.keyboardNav.attach();
		this.attachLiveVaultWatcher();

		if (this.activeIsPdf && initialSubpath) {
			const pageMatch = initialSubpath.match(/page=(\d+)/i);
			if (pageMatch) {
				const targetPage = parseInt(pageMatch[1], 10);
				if (!Number.isNaN(targetPage) && targetPage >= 1) {
					await this.toggleOriginalPdfView(targetPage);
				}
			}
		}
	}

	private handleTabKey(shiftKey: boolean): boolean {
		if (!this.activeModal) return false;
		if (this.activeModal.isTableZoomActive() && this.activeModal.hasZoomTableRowSelection()) {
			this.activeModal.stepZoomTableFocusedLink(shiftKey ? "prev" : "next");
			return true;
		}
		if (!this.activeModal.isReadingFocusActive()) {
			return false;
		}
		this.activeModal.stepFocusedLink(shiftKey ? "prev" : "next");
		return true;
	}

	private handleEnterKey(): boolean {
		if (!this.activeModal) return false;
		if (this.activeModal.isTableZoomActive() && this.activeModal.hasZoomTableRowSelection()) {
			return this.activeModal.activateZoomTableRowLink();
		}
		return this.activeModal.activateReadingFocusLink();
	}

	private handleEscapeKey() {
		if (this.activeModal?.isTableZoomActive()) {
			if (this.activeModal.hasZoomTableFocusedLink()) {
				this.activeModal.clearZoomTableFocusedLink();
				return;
			}
			if (this.activeModal.hasZoomTableRowSelection()) {
				this.activeModal.clearTableZoomRowSelection();
				return;
			}
		}
		if (this.activeModal?.isMediaZoomActive()) {
			this.activeModal.closeMediaZoom(true);
			return;
		}
		if (this.activeModal?.hasFocusedLink()) {
			this.activeModal.clearFocusedLink();
			return;
		}
		if (this.activeModal?.isReadingFocusActive()) {
			this.activeModal.clearReadingFocus();
			return;
		}
		if (this.documentStack.length > 0) {
			void this.popDocumentStack();
			return;
		}
		this.requestClosePresentation();
	}

	/**
	 * Comments are ALWAYS persisted across sessions in both modes (never auto-deleted on exit).
	 * - Direct CLI mode: if unsent comments exist, prompts Ctrl+Enter to send & exit (auto-clears on exit 0),
	 *   Esc or click "Exit & Keep" to close while keeping comments saved, or click outside modal to return.
	 * - Clipboard mode: if uncopied comments exist, prompts Ctrl+Enter to copy & exit,
	 *   Esc or click "Exit & Keep" to close while keeping comments saved, or click outside modal to return.
	 */
	private requestClosePresentation(): void {
		if (!this.exitConfirmModal) {
			this.closePresentation();
			return;
		}

		if (this.settings.directCliEnabled) {
			if (!this.reviewStore.hasUnsentComments()) {
				this.closePresentation();
				return;
			}
			const unsentCount = this.reviewStore.getCount();
			const cliName = getCliDisplayName(this.settings.directCliCommand);
			const sessions = partitionCommentsForCliSessions(this.reviewStore.getAll());
			const sessionNote =
				sessions.length > 1
					? ` across ${sessions.length} separate ${cliName} sessions`
					: ` to ${cliName}`;

			this.exitConfirmModal.open({
				title: `Unsent comments (${unsentCount})`,
				message: `Send ${unsentCount} review comment${unsentCount > 1 ? "s" : ""}${sessionNote} before closing? Comments move to background WIP and purge automatically on success (or reappear as failed on error).`,
				confirmLabelHtml: `Send & Exit <strong>Ctrl+↵</strong>`,
				confirmVariant: "primary",
				confirmShortcut: "Ctrl+Enter",
				hideCancelButton: true,
				discardLabelHtml: `Exit & Keep <strong>Esc</strong>`,
				escapeAction: "discard",
				extraActionLabel: "Copy & Discard",
				extraActionTitle:
					"Copy all comments as XML (/one-shot) to clipboard, clear the queue, and exit (click only)",
				extraActionVariant: "secondary",
				onConfirm: async () => {
					const launched = await this.sendPendingCommentsToCli();
					if (launched) {
						this.closePresentation();
					}
				},
				onCancel: () => {
					// Backdrop click: stay in presentation
				},
				onDiscard: () => {
					this.closePresentation();
				},
				onExtraAction: async () => {
					const copied = await this.copyAndDiscardPendingComments();
					if (copied) {
						this.closePresentation();
					}
				},
			});
			return;
		}

		// Clipboard mode
		if (!this.reviewStore.hasUncopiedComments()) {
			this.closePresentation();
			return;
		}

		const count = this.reviewStore.getCount();
		this.exitConfirmModal.open({
			title: `Uncopied comments (${count})`,
			message: `Copy ${count} review comment${count > 1 ? "s" : ""} to clipboard before closing? Comments stay saved in the queue until you click Clear queue.`,
			confirmLabelHtml: `Copy & Exit <strong>Ctrl+↵</strong>`,
			confirmVariant: "primary",
			confirmShortcut: "Ctrl+Enter",
			hideCancelButton: true,
			discardLabelHtml: `Exit & Keep <strong>Esc</strong>`,
			escapeAction: "discard",
			onConfirm: async () => {
				await this.copyPendingCommentsExport(true);
				this.closePresentation();
			},
			onCancel: () => {
				// Backdrop click: stay in presentation
			},
			onDiscard: () => {
				// Exit cleanly without deleting persisted comments
				this.closePresentation();
			},
		});
	}

	private async handleSlideCtrlEnter(): Promise<void> {
		const status = await this.markCurrentSlideDiffRead(true);
		if (status === "jumped_deleted_child") {
			new Notice("Inspecting deleted subsection — press Ctrl+Enter to validate.");
			return;
		}
		const validatedDiff = status === "validated";

		if (this.settings.directCliEnabled) {
			new Notice(validatedDiff ? "Slide diff validated." : "No unread diff on this slide.");
			return;
		}

		const count = this.reviewStore.getCount();
		if (count > 0) {
			const formatted = this.reviewStore.formatExport(true);
			await navigator.clipboard.writeText(formatted);
			await this.reviewStore.markAllCopied();
			this.refreshAllActiveUI();
			new Notice(
				validatedDiff
					? `Slide diff validated & copied ${count} comment(s) (XML).`
					: `Copied ${count} comment(s) (XML /one-shot).`
			);
			return;
		}

		new Notice(
			validatedDiff
				? "Slide diff validated."
				: "No unread diff or comments to copy."
		);
	}

	private toggleDiffMode() {
		const hasAnyVisualDiff = Boolean(
			this.activeDiffContext &&
				(this.activeDiffContext.totalDirtySlides > 0 ||
					this.activeDiffContext.deletedSections.length > 0 ||
					Array.from(this.activeDiffContext.slideDiffs.values()).some((s) => s.hasChanges))
		);
		if (!hasAnyVisualDiff) {
			new Notice("No unread diff on this note.");
			return;
		}
		this.diffEnabled = !this.diffEnabled;
		if (!this.diffEnabled && this.currentNode?.isVirtualDeleted) {
			const fallback =
				this.currentNode.parent ||
				this.flatNodes.find((n) => !n.isVirtualDeleted && n.level > 0) ||
				this.flatNodes[0];
			if (fallback) {
				void this.goToNode(fallback, "zoom-out", "start");
				new Notice("Diff view hidden");
				return;
			}
		}
		if (this.activeModal && this.currentNode) {
			void this.activeModal.refreshSlideInPlace(
				this.currentNode,
				this.activeSourcePath,
				this.buildSlideRenderDecoration(this.currentNode)
			).then(() => this.applyCurrentSlideHighlights());
		}
		this.updateCockpitUI();
		new Notice(this.diffEnabled ? "Diff view enabled" : "Diff view hidden");
	}

	/**
	 * Extracts visible plain text from a DOM Range or element while stripping deleted diff spans,
	 * UI badges, and hidden MathJax/KaTeX assistive duplicates so Markdown matching stays exact.
	 */
	private extractCleanHighlightText(source: Range | HTMLElement): string {
		const wrapper = document.createElement("div");
		if (source instanceof Range) {
			wrapper.appendChild(source.cloneContents());
		} else {
			wrapper.appendChild(source.cloneNode(true));
		}
		wrapper
			.querySelectorAll(
				"del, .dv-del, .dv-block-del, .dv-pre-del, .slideflow-deleted-sections, .slideflow-link-dirty-badge, .slideflow-heading-diff-dot, .copy-code-button, .slideflow-table-selector-bar, mjx-assistive-mml, .katex-mathml, .MJX_Assistive_MathML"
			)
			.forEach((el) => el.remove());

		const blockTags = new Set(["p", "li", "div", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"]);
		const parts: string[] = [];
		const walk = (node: Node) => {
			if (node.nodeType === Node.TEXT_NODE) {
				parts.push(node.textContent || "");
				return;
			}
			if (node.nodeType !== Node.ELEMENT_NODE) return;
			const el = node as HTMLElement;
			const tag = el.tagName.toLowerCase();
			if (tag === "br") {
				parts.push("\n");
				return;
			}
			if (tag === "td" || tag === "th") {
				for (const ch of Array.from(el.childNodes)) walk(ch);
				parts.push(" ");
				return;
			}
			const isBlock = blockTags.has(tag);
			if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith("\n")) {
				parts.push("\n");
			}
			for (const ch of Array.from(el.childNodes)) walk(ch);
			if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith("\n")) {
				parts.push("\n");
			}
		};
		walk(wrapper);
		return parts
			.join("")
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{2,}/g, "\n")
			.trim();
	}

	/**
	 * Toggles persistent Obsidian Markdown highlighting (`==...==`) directly in the source note
	 * for the active selection, zoomed table row/table, or focused/hovered reading block (`H`).
	 */
	private async toggleMarkdownHighlight(explicitRange?: Range | null): Promise<void> {
		if (!this.activeModal || !this.currentNode || !this.activeSourcePath) return;
		if (this.activeIsPdf) {
			new Notice("Persistent ==highlight== is only available for Markdown notes (use Comment C / Voice V on PDF slides).");
			return;
		}
		if (this.currentNode.isVirtualDeleted) {
			new Notice("Cannot highlight a deleted section.");
			return;
		}

		const abstractFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
		if (!(abstractFile instanceof TFile)) {
			new Notice("Active note file not found.");
			return;
		}

		const activeRange = explicitRange ?? this.activeModal.getActiveSelectionRange();
		let target: BlockHighlightTarget | null = null;

		if (activeRange) {
			const ancestorEl =
				activeRange.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
					? (activeRange.commonAncestorContainer as HTMLElement)
					: activeRange.commonAncestorContainer.parentElement;
			if (ancestorEl?.closest("del, .dv-del, .dv-block-del, .dv-pre-del, .slideflow-deleted-sections")) {
				new Notice("Cannot highlight deleted diff text.");
				return;
			}
			if (ancestorEl?.closest("pre")) {
				new Notice("Markdown ==highlight== is not supported inside code blocks.");
				return;
			}
			const activeContainer = this.activeModal.isMediaZoomActive()
				? this.activeModal.getZoomContentElement()
				: this.activeModal.getContentElement();
			const anchor = activeContainer
				? captureSelectionAnchorSnippet(activeRange, activeContainer)
				: { selectionQuote: "", selectionPrefix: "", selectionSuffix: "" };
			const cleanText = this.extractCleanHighlightText(activeRange);
			if (!cleanText) {
				new Notice("Selection has no highlightable text.");
				return;
			}
			this.activeModal.hideSelectionToolbar(true);
			window.getSelection()?.removeAllRanges();
			target = {
				kind: "selection",
				plainText: cleanText,
				prefixText: anchor.selectionPrefix,
				suffixText: anchor.selectionSuffix,
			};
		} else if (this.activeModal.isTableZoomActive()) {
			const tableIndex = this.activeModal.getActiveTableIndexInSlide();
			const rowEl = this.activeModal.getZoomTableRowElement();
			if (rowEl) {
				target = {
					kind: "table_row",
					tableIndex,
					rowIndex: this.activeModal.getZoomTableRowIndex(),
					plainText: this.extractCleanHighlightText(rowEl),
				};
			} else {
				const tableEl = this.activeModal.getZoomTableElement();
				if (tableEl) {
					target = {
						kind: "table",
						tableIndex,
						plainText: this.extractCleanHighlightText(tableEl),
					};
				}
			}
		} else if (this.activeModal.isMediaZoomActive()) {
			new Notice("Highlight (H) applies to text selections, blocks, and tables.");
			return;
		} else {
			const blockEl =
				this.activeModal.getReadingFocusBlockElement() ??
				this.activeModal.getHoveredBlockElement();
			if (!blockEl) {
				new Notice("Select text or focus a block (↑/↓) before pressing H to highlight.");
				return;
			}
			if (
				blockEl.classList.contains("dv-block-del") ||
				blockEl.classList.contains("is-deleted-child-heading") ||
				blockEl.classList.contains("is-inline-deleted-heading") ||
				Boolean(blockEl.closest(".dv-block-del, .slideflow-deleted-sections"))
			) {
				new Notice("Cannot highlight deleted diff content.");
				return;
			}
			if (blockEl.classList.contains("dynamic-slides-child-heading")) {
				new Notice("Open the subsection to highlight its content.");
				return;
			}
			const tag = blockEl.tagName.toLowerCase();
			if (tag === "table") {
				const allTables = Array.from(
					this.activeModal.getContentElement().querySelectorAll<HTMLTableElement>("table")
				);
				const tableIndex = Math.max(0, allTables.indexOf(blockEl as HTMLTableElement));
				target = {
					kind: "table",
					tableIndex,
					plainText: this.extractCleanHighlightText(blockEl),
					tagName: "table",
				};
			} else {
				target = {
					kind: "block",
					tagName: tag,
					plainText: this.extractCleanHighlightText(blockEl),
				};
			}
		}

		if (!target || !target.plainText) {
			new Notice("Nothing highlightable at the current target.");
			return;
		}

		const freshMarkdown = await this.readFreshMarkdownForFile(abstractFile);
		const result = toggleMarkdownHighlightInSection(
			freshMarkdown,
			this.currentNode.lineStart,
			this.currentNode.lineEnd,
			target
		);

		if (!result.changed) {
			new Notice(result.reason || "Could not toggle Markdown highlight.");
			return;
		}

		// Record changed lines so an active unread baseline stays in sync with Henri's manual highlight
		const lineReplacements: LineReplacementSpec[] = [];
		if (
			typeof result.affectedLineStart === "number" &&
			typeof result.affectedLineEnd === "number"
		) {
			const oldLines = freshMarkdown.replace(/\r\n/g, "\n").split("\n");
			const newLines = result.updatedMarkdown.replace(/\r\n/g, "\n").split("\n");
			for (let i = result.affectedLineStart; i <= result.affectedLineEnd; i++) {
				if (oldLines[i] !== undefined && newLines[i] !== undefined && oldLines[i] !== newLines[i]) {
					lineReplacements.push({ before: oldLines[i], after: newLines[i], lineIndex: i });
				}
			}
		}

		const prevNode = this.currentNode;
		const prevDiffEnabled = this.diffEnabled;
		const prevSlideDiff = this.activeDiffContext?.slideDiffs.get(prevNode.id) ?? null;
		const prevBaselineMarkdown = this.activeDiffContext?.baselineMarkdown ?? null;
		const prevSessionValidatedUnits = prevSlideDiff?.sessionValidatedUnitIds
			? new Set(prevSlideDiff.sessionValidatedUnitIds)
			: null;
		const keepCommentValidatedVisualDiff = Boolean(
			prevSlideDiff &&
				prevSlideDiff.hasChanges &&
				(prevSlideDiff.validatedByComment ||
					this.isSlideDiffLogicallyClean(prevSlideDiff) ||
					(prevSessionValidatedUnits && prevSessionValidatedUnits.size > 0))
		);

		this.activeLoadedMarkdown = result.updatedMarkdown;
		await this.app.vault.modify(abstractFile, result.updatedMarkdown);

		if (
			lineReplacements.length > 0 &&
			(this.baselinesStore.hasUnreadBaseline(abstractFile.path) || Boolean(this.activeDiffContext))
		) {
			await this.baselinesStore
				.syncLineReplacementsInBaseline(abstractFile.path, lineReplacements)
				.catch((err) => console.error("[SlideFlow] Failed syncing highlight to baseline:", err));
		}

		const parsed = parseMarkdownSections(result.updatedMarkdown);
		this.rootNode = parsed.root;
		this.flatNodes = parsed.flatNodes;

		const diffInit = await this.computeDiffForLoadedNote(
			abstractFile.path,
			result.updatedMarkdown,
			this.flatNodes
		);
		let nextDiffCtx = diffInit.ctx;

		const matched = this.findMatchingNodeAfterReload(this.flatNodes, prevNode);
		const nextNode = this.resolveNavigableTarget(matched) || matched || this.rootNode;

		// Preserve comment-validated visual diffs while Henri is still reading this slide:
		// commenting already persisted `seenSlides` (or purged the last dirty slide from
		// `_agents/unread_baselines.json`), so recomputing solely from disk would otherwise
		// make the current slide's rendered diffs vanish immediately when pressing `H`.
		if (keepCommentValidatedVisualDiff && prevSlideDiff && nextNode) {
			const existingNextInfo = nextDiffCtx?.slideDiffs.get(nextNode.id);
			const hasSessionUnits = Boolean(prevSessionValidatedUnits && prevSessionValidatedUnits.size > 0);
			if (!existingNextInfo || !existingNextInfo.hasChanges || hasSessionUnits) {
				const updatedOldMd =
					prevSlideDiff.rawOldMarkdown !== null
						? applyLineReplacementsToText(
								prevSlideDiff.rawOldMarkdown,
								lineReplacements.map(({ before, after }) => ({ before, after }))
							).text
						: null;
				const updatedNewMd = nextNode.rawOwnMarkdown.replace(/\r\n/g, "\n").trim();
				const diskUnits =
					this.baselinesStore.getNoteEntry(abstractFile.path)?.seenDiffUnits?.[
						prevSlideDiff.slideKey
					] || [];
				const preSessionSeen = new Set<string>(
					diskUnits.filter((u) => !prevSessionValidatedUnits?.has(u))
				);
				const recomputed = diffSingleSlideMarkdown(
					updatedOldMd,
					updatedNewMd,
					this.settings.blockDiffThreshold,
					preSessionSeen.size > 0 ? preSessionSeen : undefined
				);
				if (recomputed.hasChanges) {
					const preservedInfo: SlideDiffInfo = {
						slideKey: prevSlideDiff.slideKey,
						hasChanges: true,
						validatedByComment: Boolean(prevSlideDiff.validatedByComment),
						diffMarkdown: recomputed.diffMarkdown,
						rawNewMarkdown: updatedNewMd,
						rawOldMarkdown: updatedOldMd,
						addedCount: recomputed.addedCount,
						removedCount: recomputed.removedCount,
						currentHash: hashText(updatedNewMd),
						unreadUnitIds: recomputed.unreadUnitIds,
						sessionValidatedUnitIds: prevSessionValidatedUnits
							? new Set(prevSessionValidatedUnits)
							: undefined,
					};
					if (!nextDiffCtx) {
						const slideDiffs = new Map<string, SlideDiffInfo>();
						slideDiffs.set(nextNode.id, preservedInfo);
						nextDiffCtx = {
							notePath: normalizeVaultPath(abstractFile.path),
							baselineMarkdown: prevBaselineMarkdown ?? "",
							slideDiffs,
							dirtySlideKeys: [],
							currentHashesByKey: {
								[preservedInfo.slideKey]: preservedInfo.currentHash,
							},
							descendantDirtyNodeIds: new Set<string>(),
							deletedSections: [],
							inlineDeletedByParentId: new Map<string, DeletedSectionItem[]>(),
							totalDirtySlides: 0,
						};
					} else {
						nextDiffCtx.slideDiffs.set(nextNode.id, preservedInfo);
						nextDiffCtx.currentHashesByKey[preservedInfo.slideKey] =
							preservedInfo.currentHash;
					}
				}
			}
		}

		this.activeDiffContext = nextDiffCtx;
		this.diffEnabled = nextDiffCtx ? prevDiffEnabled : false;
		this.currentNode = nextNode;

		if (this.activeModal && this.currentNode) {
			await this.activeModal.refreshSlideInPlace(
				this.currentNode,
				this.activeSourcePath,
				this.buildSlideRenderDecoration(this.currentNode)
			);
			this.updateSlideCounter();
			this.refreshAllActiveUI();
		}

		new Notice(
			result.action === "removed"
				? "Highlight removed from note."
				: "Highlight (==…==) saved to note."
		);
	}

	private async ensureVaultFolderExists(folderPath: string): Promise<void> {
		const norm = folderPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
		if (!norm) return;
		const segments = norm.split("/");
		let acc = "";
		for (const seg of segments) {
			acc = acc ? `${acc}/${seg}` : seg;
			if (!this.app.vault.getAbstractFileByPath(acc)) {
				const existsOnDisk = await this.app.vault.adapter.exists(acc);
				if (!existsOnDisk) {
					await this.app.vault.createFolder(acc);
				}
			}
		}
	}

	private computeSlideKeyForNode(flatNodes: SectionNode[], targetNode: SectionNode): string | null {
		const realFlatNodes = flatNodes.filter((n) => !n.isVirtualDeleted);
		const hasHeadings = realFlatNodes.length > 1;
		const targetNodes = hasHeadings ? realFlatNodes.slice(1) : realFlatNodes;
		const keyOccurrences = new Map<string, number>();

		for (const node of targetNodes) {
			const normT = node.level === 0 ? "root" : normalizeTitle(node.title);
			const baseKey = `L${node.level}:${normT}`;
			const occ = (keyOccurrences.get(baseKey) || 0) + 1;
			keyOccurrences.set(baseKey, occ);
			const slideKey = occ === 1 ? baseKey : `${baseKey}#${occ}`;
			if (node.id === targetNode.id) {
				return slideKey;
			}
		}
		return null;
	}

	private collectAllDescendants(node: SectionNode): SectionNode[] {
		const out: SectionNode[] = [];
		const visit = (children: SectionNode[]) => {
			for (const ch of children) {
				out.push(ch);
				if (ch.children.length > 0) {
					visit(ch.children);
				}
			}
		};
		visit(node.children);
		return out;
	}

	/**
	 * Immediately archives the current slide into a dedicated sub-note (`A` shortcut):
	 * - Moves the heading section (and any nested subsections) into a clean new sub-note
	 * - Replaces the section in the original note with ONLY `<hashes> [[<subnote>|<Original Heading>]]`
	 * - Immediately validates/clears any unread diff for the new sub-note (and mirrors the archive
	 *   into the parent note's unread baseline if present) so zero fake diffs appear.
	 */
	private async archiveCurrentSlide(): Promise<void> {
		if (this.isArchivingSlide) return;
		if (!this.activeModal || !this.currentNode || !this.activeSourcePath) return;
		if (this.activeIsPdf) {
			new Notice("Slides generated from a PDF cannot be archived into Markdown sub-notes.");
			return;
		}

		if (this.activeModal.isPdfZoomActive()) {
			new Notice("Close PDF zoom (Esc) before archiving this slide.");
			return;
		}

		const eligibility = canArchiveSectionNode(this.currentNode, this.flatNodes);
		if (!eligibility.canArchive) {
			new Notice(eligibility.reason || "Cannot archive this slide.");
			return;
		}

		const abstractFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
		if (!(abstractFile instanceof TFile)) {
			new Notice("Active note file not found.");
			return;
		}

		this.isArchivingSlide = true;
		try {
			const freshMarkdown = await this.readFreshMarkdownForFile(abstractFile);
			const freshLines = freshMarkdown.replace(/\r\n/g, "\n").split("\n");

			let targetLineStart = this.currentNode.lineStart;
			const expectedHeading = freshLines[targetLineStart]?.match(/^(#{1,6})\s+(.+?)\s*$/);
			const expectedTitle = expectedHeading
				? expectedHeading[2].replace(/\s+#+\s*$/, "").trim()
				: "";
			if (
				!expectedHeading ||
				expectedHeading[1].length !== this.currentNode.level ||
				normalizeTitle(expectedTitle) !== normalizeTitle(this.currentNode.title)
			) {
				const freshHeadings = extractHeadingsFromMarkdown(freshMarkdown);
				const normCurr = normalizeTitle(this.currentNode.title);
				const relocated =
					freshHeadings.find(
						(h) =>
							h.level === this.currentNode!.level &&
							normalizeTitle(h.heading) === normCurr
					) || freshHeadings.find((h) => normalizeTitle(h.heading) === normCurr);
				if (!relocated) {
					new Notice("Could not locate this slide heading in the note on disk.");
					return;
				}
				targetLineStart = relocated.position.start.line;
			}

			const baseTitle = sanitizeHeadingToFilename(this.currentNode.title);
			const targetFolder = resolveSubnoteTargetFolder(abstractFile.path);
			await this.ensureVaultFolderExists(targetFolder);

			const existingLowerPaths = new Set(
				this.app.vault.getFiles().map((f) => normalizeVaultPath(f.path).toLowerCase())
			);
			const unique = resolveUniqueSubnotePath(targetFolder, baseTitle, (cand) => {
				const normCand = normalizeVaultPath(cand);
				return (
					this.app.vault.getAbstractFileByPath(normCand) !== null ||
					existingLowerPaths.has(normCand.toLowerCase())
				);
			});

			const parentRelNoExt = normalizeVaultPath(abstractFile.path).replace(/\.md$/i, "");
			const archiveRes = extractAndArchiveSlide({
				markdown: freshMarkdown,
				targetLineStart,
				subnoteRelPathNoExt: unique.relPathNoExt,
				parentRelPathNoExt: parentRelNoExt,
				parentBasename: abstractFile.basename,
				dateIso: formatLocalDateIso(),
			});

			if (
				!archiveRes.ok ||
				!archiveRes.subnoteMarkdown ||
				!archiveRes.updatedOriginalMarkdown ||
				!archiveRes.archivedHeadingLine
			) {
				new Notice(archiveRes.reason || "Could not archive this slide.");
				return;
			}

			const prevNode = this.currentNode;
			const prevFlatIdx = this.flatNodes.findIndex((n) => n.id === prevNode.id);
			const prevDiffEnabled = this.diffEnabled;

			const candidateHeadings: Array<{ level: number; title: string }> = [];
			const slideDiff = this.activeDiffContext?.slideDiffs.get(prevNode.id);
			if (slideDiff?.rawOldMarkdown) {
				const firstOldLine =
					slideDiff.rawOldMarkdown.replace(/\r\n/g, "\n").split("\n")[0] || "";
				const oldHeadMatch = firstOldLine.match(/^(#{1,6})\s+(.+?)\s*$/);
				if (oldHeadMatch) {
					candidateHeadings.push({
						level: oldHeadMatch[1].length,
						title: oldHeadMatch[2].replace(/\s+#+\s*$/, "").trim(),
					});
				}
			}
			candidateHeadings.push({ level: prevNode.level, title: prevNode.title });

			const descendants = this.collectAllDescendants(prevNode);
			const movedChildSlideKeys: string[] = [];
			const deletedChildItems: Array<{ slideKey: string; hash: string }> = [];
			if (this.activeDiffContext) {
				for (const desc of descendants) {
					const descDiff = this.activeDiffContext.slideDiffs.get(desc.id);
					if (!descDiff) continue;
					if (desc.isVirtualDeleted) {
						deletedChildItems.push({
							slideKey: descDiff.slideKey,
							hash: descDiff.currentHash,
						});
					} else {
						movedChildSlideKeys.push(descDiff.slideKey);
					}
				}
				const inlineDels =
					this.activeDiffContext.inlineDeletedByParentId.get(prevNode.id) || [];
				for (const del of inlineDels) {
					deletedChildItems.push({ slideKey: del.slideKey, hash: del.hash });
				}
				for (const desc of descendants) {
					const descInline =
						this.activeDiffContext.inlineDeletedByParentId.get(desc.id) || [];
					for (const del of descInline) {
						deletedChildItems.push({ slideKey: del.slideKey, hash: del.hash });
					}
				}
			}

			if (this.activeModal.isMediaZoomActive()) {
				this.activeModal.closeMediaZoom(false);
			}

			// Fail-Fast ordering: create sub-note first, then replace section in original note
			await this.app.vault.create(unique.relPath, archiveRes.subnoteMarkdown);
			this.activeLoadedMarkdown = archiveRes.updatedOriginalMarkdown;
			await this.app.vault.modify(abstractFile, archiveRes.updatedOriginalMarkdown);

			const parsed = parseMarkdownSections(archiveRes.updatedOriginalMarkdown);
			const archivedNode =
				parsed.flatNodes.find(
					(n) =>
						!n.isVirtualDeleted &&
						n.lineStart === targetLineStart &&
						n.level === prevNode.level
				) || null;
			const archivedSlideKey = archivedNode
				? this.computeSlideKeyForNode(parsed.flatNodes, archivedNode)
				: null;
			const archivedSlideOwnMarkdown = archivedNode
				? archivedNode.rawOwnMarkdown.replace(/\r\n/g, "\n").trim()
				: archiveRes.archivedHeadingLine;

			// Immediately validate the new sub-note (0-byte clean) & keep parent baseline synchronized
			await this.baselinesStore.syncArchivedSlideInBaselines(
				abstractFile.path,
				unique.relPath,
				{
					candidateHeadings,
					archivedHeadingLine: archiveRes.archivedHeadingLine,
					archivedSlideKey,
					archivedSlideOwnMarkdown,
					movedChildSlideKeys,
					deletedChildItems,
				}
			);
			const archivedOralSections: string[] = [
				...candidateHeadings.map((h) => h.title),
				...descendants.filter((d) => !d.isVirtualDeleted).map((d) => d.title),
			];
			this.scheduleOralDiffsSync(abstractFile.path, archivedOralSections);
			this.scheduleOralDiffsSync(unique.relPath, null);

			this.rootNode = parsed.root;
			this.flatNodes = parsed.flatNodes;

			const diffInit = await this.computeDiffForLoadedNote(
				abstractFile.path,
				archiveRes.updatedOriginalMarkdown,
				this.flatNodes
			);
			this.activeDiffContext = diffInit.ctx;
			this.diffEnabled = diffInit.ctx ? prevDiffEnabled : false;

			const liveArchivedNode =
				this.flatNodes.find(
					(n) =>
						!n.isVirtualDeleted &&
						n.lineStart === targetLineStart &&
						n.level === prevNode.level
				) || null;

			let targetNode: SectionNode | null = null;
			let direction: "next" | "prev" | "jump" = "next";

			if (liveArchivedNode && !this.isSkippedEmptySlide(liveArchivedNode)) {
				targetNode = liveArchivedNode;
				direction = "jump";
			} else {
				const anchorIdx = liveArchivedNode
					? this.flatNodes.findIndex((n) => n.id === liveArchivedNode.id)
					: Math.max(0, prevFlatIdx);
				const minValidIdx = this.flatNodes.length > 1 ? 1 : 0;

				for (let i = Math.max(minValidIdx, anchorIdx + 1); i < this.flatNodes.length; i++) {
					if (!this.isSkippedEmptySlide(this.flatNodes[i])) {
						targetNode = this.flatNodes[i];
						direction = "next";
						break;
					}
				}
				if (!targetNode) {
					for (
						let i = Math.min(anchorIdx - 1, this.flatNodes.length - 1);
						i >= minValidIdx;
						i--
					) {
						if (!this.isSkippedEmptySlide(this.flatNodes[i])) {
							targetNode = this.flatNodes[i];
							direction = "prev";
							break;
						}
					}
				}
				if (!targetNode) {
					targetNode = this.flatNodes[0] || this.rootNode;
					direction = "prev";
				}
			}

			if (targetNode && this.activeModal) {
				if (targetNode === liveArchivedNode) {
					this.currentNode = targetNode;
					await this.activeModal.refreshSlideInPlace(
						targetNode,
						this.activeSourcePath,
						this.buildSlideRenderDecoration(targetNode)
					);
					this.updateSlideCounter();
					this.refreshAllActiveUI();
				} else {
					await this.goToNode(targetNode, direction, "start");
				}
			}

			new Notice(`Archived to "${unique.title}" (diff validated).`, 5000);
		} catch (err: any) {
			console.error("[SlideFlow] Failed archiving slide:", err);
			new Notice(`SlideFlow archive failed: ${err?.message || String(err)}`, 8000);
		} finally {
			this.isArchivingSlide = false;
		}
	}

	/**
	 * Opens a keyboard-first confirmation modal (`S` shortcut) before permanently deleting
	 * the current Markdown slide section (and any nested subsections) from the note.
	 */
	private requestDeleteCurrentSlide(): void {
		if (this.isDeletingSlide || this.isArchivingSlide) return;
		if (!this.activeModal || !this.currentNode || !this.activeSourcePath) return;
		if (this.exitConfirmModal?.isOpen()) return;
		if (this.activeIsPdf) {
			new Notice("Slides generated from a PDF cannot be deleted.");
			return;
		}
		if (this.activeModal.isPdfZoomActive()) {
			new Notice("Close PDF zoom (Esc) before deleting this slide.");
			return;
		}

		const deleteAction = resolveDeleteActionForNode(this.currentNode, this.flatNodes);
		if (!deleteAction.canDelete || deleteAction.mode === "none") {
			new Notice(deleteAction.reason || "Cannot delete this slide.");
			return;
		}

		if (!this.exitConfirmModal) {
			new Notice("Confirmation modal is unavailable.");
			return;
		}

		const targetNode = this.currentNode;
		const targetSourcePath = this.activeSourcePath;

		if (deleteAction.mode === "note") {
			const abstractFile = this.app.vault.getAbstractFileByPath(targetSourcePath);
			if (!(abstractFile instanceof TFile)) {
				new Notice("Active note file not found.");
				return;
			}
			const realSubsections = this.flatNodes.filter(
				(n) => !n.isVirtualDeleted && n.level > 1
			).length;
			const noteCommentsCount = this.reviewStore.getCountForNote(targetSourcePath);
			const subHint =
				realSubsections > 0
					? ` (including ${realSubsections} subsection${realSubsections > 1 ? "s" : ""})`
					: "";
			const commentHint =
				noteCommentsCount > 0
					? ` (${noteCommentsCount} pending review comment${noteCommentsCount > 1 ? "s" : ""} on this note will remain in the queue unless deleted.)`
					: "";
			this.exitConfirmModal.open({
				title: "Delete entire note?",
				message: `This will move "${abstractFile.name}"${subHint} to trash (recoverable from system/Obsidian trash).${commentHint}`,
				quotePreview: targetSourcePath,
				confirmLabelHtml: `Delete note <strong>↵</strong>`,
				confirmVariant: "danger",
				confirmShortcut: "Enter",
				cancelLabelHtml: `Cancel <strong>Esc</strong>`,
				onConfirm: () => this.executeDeleteWholeNote(targetSourcePath),
				onCancel: () => {},
			});
			return;
		}

		const realDescendants = this.collectAllDescendants(targetNode).filter(
			(d) => !d.isVirtualDeleted
		);
		const slideCommentsCount = this.reviewStore.getForSlide(
			targetSourcePath,
			targetNode.title
		).length;

		const baseMsg =
			realDescendants.length > 0
				? `This will permanently delete this section and its ${realDescendants.length} nested subsection${realDescendants.length > 1 ? "s" : ""} from the Markdown note.`
				: "This will permanently delete this section from the Markdown note.";
		const commentHint =
			slideCommentsCount > 0
				? ` (${slideCommentsCount} pending review comment${slideCommentsCount > 1 ? "s" : ""} on this slide will remain in the queue unless deleted.)`
				: "";

		const cleanTitle = stripHeadingLinksToPlainText(targetNode.title) || targetNode.title;

		this.exitConfirmModal.open({
			title: "Delete current slide?",
			message: `${baseMsg}${commentHint}`,
			quotePreview: cleanTitle,
			confirmLabelHtml: `Delete <strong>↵</strong>`,
			confirmVariant: "danger",
			confirmShortcut: "Enter",
			cancelLabelHtml: `Cancel <strong>Esc</strong>`,
			onConfirm: () => this.executeDeleteCurrentSlide(targetNode, targetSourcePath),
			onCancel: () => {},
		});
	}

	/**
	 * Permanently deletes the confirmed Markdown slide section from disk, keeps
	 * `_agents/unread_baselines.json` synchronized so zero fake virtual deleted slides spawn,
	 * and advances cleanly to the next (or previous) slide.
	 */
	private async executeDeleteCurrentSlide(
		prevNode: SectionNode,
		expectedSourcePath: string
	): Promise<void> {
		if (this.isDeletingSlide) return;
		if (!this.activeModal || this.activeSourcePath !== expectedSourcePath) return;

		const abstractFile = this.app.vault.getAbstractFileByPath(expectedSourcePath);
		if (!(abstractFile instanceof TFile)) {
			new Notice("Active note file not found.");
			return;
		}

		this.isDeletingSlide = true;
		try {
			const freshMarkdown = await this.readFreshMarkdownForFile(abstractFile);
			const freshLines = freshMarkdown.replace(/\r\n/g, "\n").split("\n");

			let targetLineStart = prevNode.lineStart;
			const expectedHeading = freshLines[targetLineStart]?.match(/^(#{1,6})\s+(.+?)\s*$/);
			const expectedTitle = expectedHeading
				? expectedHeading[2].replace(/\s+#+\s*$/, "").trim()
				: "";
			if (
				!expectedHeading ||
				expectedHeading[1].length !== prevNode.level ||
				normalizeTitle(expectedTitle) !== normalizeTitle(prevNode.title)
			) {
				const freshHeadings = extractHeadingsFromMarkdown(freshMarkdown);
				const normCurr = normalizeTitle(prevNode.title);
				const relocated =
					freshHeadings.find(
						(h) => h.level === prevNode.level && normalizeTitle(h.heading) === normCurr
					) || freshHeadings.find((h) => normalizeTitle(h.heading) === normCurr);
				if (!relocated) {
					new Notice("Could not locate this slide heading in the note on disk.");
					return;
				}
				targetLineStart = relocated.position.start.line;
			}

			const deleteRes = deleteSlideSection(freshMarkdown, targetLineStart);
			if (!deleteRes.ok || typeof deleteRes.updatedOriginalMarkdown !== "string") {
				new Notice(deleteRes.reason || "Could not delete this slide.");
				return;
			}

			const prevDiffEnabled = this.diffEnabled;
			const descendants = this.collectAllDescendants(prevNode);
			const removedIds = new Set<string>([prevNode.id, ...descendants.map((d) => d.id)]);

			// Capture the exact next / previous real non-skipped slide identities before mutating flatNodes
			const prevFlatIdx = this.flatNodes.findIndex((n) => n.id === prevNode.id);
			let nextAnchor: { level: number; normTitle: string } | null = null;
			let prevAnchor: { level: number; normTitle: string } | null = null;
			const minValidIdx = this.flatNodes.length > 1 ? 1 : 0;

			for (let i = Math.max(minValidIdx, prevFlatIdx + 1); i < this.flatNodes.length; i++) {
				const cand = this.flatNodes[i];
				if (removedIds.has(cand.id) || this.isSkippedEmptySlide(cand)) continue;
				nextAnchor = { level: cand.level, normTitle: normalizeTitle(cand.title) };
				break;
			}
			for (let i = Math.min(prevFlatIdx - 1, this.flatNodes.length - 1); i >= minValidIdx; i--) {
				const cand = this.flatNodes[i];
				if (removedIds.has(cand.id) || this.isSkippedEmptySlide(cand)) continue;
				prevAnchor = { level: cand.level, normTitle: normalizeTitle(cand.title) };
				break;
			}

			// Collect baseline candidate headings + seenSlides keys to keep unread_baselines clean
			const candidateHeadings: Array<{ level: number; title: string }> = [];
			const slideDiff = this.activeDiffContext?.slideDiffs.get(prevNode.id);
			if (slideDiff?.rawOldMarkdown) {
				const firstOldLine =
					slideDiff.rawOldMarkdown.replace(/\r\n/g, "\n").split("\n")[0] || "";
				const oldHeadMatch = firstOldLine.match(/^(#{1,6})\s+(.+?)\s*$/);
				if (oldHeadMatch) {
					candidateHeadings.push({
						level: oldHeadMatch[1].length,
						title: oldHeadMatch[2].replace(/\s+#+\s*$/, "").trim(),
					});
				}
			}
			candidateHeadings.push({ level: prevNode.level, title: prevNode.title });

			const deletedSlideKeys: string[] = [];
			const deletedChildItems: Array<{ slideKey: string; hash: string }> = [];
			if (this.activeDiffContext) {
				if (slideDiff) {
					deletedSlideKeys.push(slideDiff.slideKey);
				}
				for (const desc of descendants) {
					const descDiff = this.activeDiffContext.slideDiffs.get(desc.id);
					if (!descDiff) continue;
					if (desc.isVirtualDeleted) {
						deletedChildItems.push({
							slideKey: descDiff.slideKey,
							hash: descDiff.currentHash,
						});
					} else {
						deletedSlideKeys.push(descDiff.slideKey);
					}
				}
				const inlineDels =
					this.activeDiffContext.inlineDeletedByParentId.get(prevNode.id) || [];
				for (const del of inlineDels) {
					deletedChildItems.push({ slideKey: del.slideKey, hash: del.hash });
				}
				for (const desc of descendants) {
					const descInline =
						this.activeDiffContext.inlineDeletedByParentId.get(desc.id) || [];
					for (const del of descInline) {
						deletedChildItems.push({ slideKey: del.slideKey, hash: del.hash });
					}
				}
			}

			if (this.activeModal.isMediaZoomActive()) {
				this.activeModal.closeMediaZoom(false);
			}

			this.activeLoadedMarkdown = deleteRes.updatedOriginalMarkdown;
			await this.app.vault.modify(abstractFile, deleteRes.updatedOriginalMarkdown);

			await this.baselinesStore.syncDeletedSlideInBaselines(abstractFile.path, {
				candidateHeadings,
				updatedMarkdown: deleteRes.updatedOriginalMarkdown,
				deletedSlideKeys,
				deletedChildItems,
			});
			const deletedOralSections: string[] = [
				...candidateHeadings.map((h) => h.title),
				...descendants.filter((d) => !d.isVirtualDeleted).map((d) => d.title),
			];
			this.scheduleOralDiffsSync(abstractFile.path, deletedOralSections);

			const parsed = parseMarkdownSections(deleteRes.updatedOriginalMarkdown);
			this.rootNode = parsed.root;
			this.flatNodes = parsed.flatNodes;

			const diffInit = await this.computeDiffForLoadedNote(
				abstractFile.path,
				deleteRes.updatedOriginalMarkdown,
				this.flatNodes
			);
			this.activeDiffContext = diffInit.ctx;
			this.diffEnabled = diffInit.ctx ? prevDiffEnabled : false;

			const findByAnchor = (
				anchor: { level: number; normTitle: string } | null
			): SectionNode | null => {
				if (!anchor) return null;
				return (
					this.flatNodes.find(
						(n) =>
							!this.isSkippedEmptySlide(n) &&
							n.level === anchor.level &&
							normalizeTitle(n.title) === anchor.normTitle
					) ||
					this.flatNodes.find(
						(n) =>
							!this.isSkippedEmptySlide(n) &&
							normalizeTitle(n.title) === anchor.normTitle
					) ||
					null
				);
			};

			let targetNode: SectionNode | null = findByAnchor(nextAnchor);
			let direction: "next" | "prev" | "jump" = "next";
			if (!targetNode) {
				targetNode = findByAnchor(prevAnchor);
				direction = "prev";
			}
			if (!targetNode) {
				const newMinIdx = this.flatNodes.length > 1 ? 1 : 0;
				for (let i = newMinIdx; i < this.flatNodes.length; i++) {
					if (!this.isSkippedEmptySlide(this.flatNodes[i])) {
						targetNode = this.flatNodes[i];
						direction = "jump";
						break;
					}
				}
			}
			if (!targetNode) {
				targetNode = this.flatNodes[0] || this.rootNode;
				direction = "prev";
			}

			if (targetNode && this.activeModal) {
				await this.goToNode(targetNode, direction, "start");
			}

			const deletedLabel = stripHeadingLinksToPlainText(prevNode.title) || prevNode.title;
			new Notice(`Deleted slide "${deletedLabel}".`, 4500);
		} catch (err: any) {
			console.error("[SlideFlow] Failed deleting slide:", err);
			new Notice(`SlideFlow delete failed: ${err?.message || String(err)}`, 8000);
		} finally {
			this.isDeletingSlide = false;
		}
	}

	/**
	 * Moves the entire active Markdown note to trash after explicit `S` confirmation on its
	 * sole H1 cover slide (or heading-less single-slide note), cleans unread visual & oral diffs,
	 * and pops back to the parent note in the Document Stack (or closes SlideFlow if root).
	 */
	private async executeDeleteWholeNote(expectedSourcePath: string): Promise<void> {
		if (this.isDeletingSlide) return;
		if (!this.activeModal || this.activeSourcePath !== expectedSourcePath) return;

		const abstractFile = this.app.vault.getAbstractFileByPath(expectedSourcePath);
		if (!(abstractFile instanceof TFile)) {
			new Notice("Active note file not found.");
			return;
		}

		this.isDeletingSlide = true;
		try {
			if (this.activeModal.isMediaZoomActive()) {
				this.activeModal.closeMediaZoom(false);
			}
			const deletedName = abstractFile.name;
			await this.baselinesStore.markEntireNoteRead(expectedSourcePath);
			this.scheduleOralDiffsSync(expectedSourcePath, null);
			await this.app.vault.trash(abstractFile, true);

			this.activeDiffContext = null;
			this.currentNode = null;
			this.sessionValidatedInlineDelIds.clear();
			this.sessionValidatedSkippedChildIds.clear();

			if (this.documentStack.length > 0) {
				await this.popDocumentStack();
			} else {
				this.activeSourcePath = "";
				this.closePresentation();
			}
			new Notice(`Moved note "${deletedName}" to trash.`, 4500);
		} catch (err: any) {
			console.error("[SlideFlow] Failed deleting note:", err);
			new Notice(`SlideFlow delete note failed: ${err?.message || String(err)}`, 8000);
		} finally {
			this.isDeletingSlide = false;
		}
	}

	private handleSlideStartOrPrev() {
		void this.handleSlideStartOrPrevAsync();
	}

	private async handleSlideStartOrPrevAsync(): Promise<void> {
		const seq = ++this.diffJumpSeq;
		const dirtyIds = this.getDirtyNodeIdSet();
		const n = this.flatNodes.length;

		// If an earlier slide in the note contains an unread diff, jump straight to the nearest
		// previous diff slide and scroll to its first unread diff (symmetric to Ctrl+→).
		if (this.activeDiffContext && dirtyIds.size > 0 && n > 0) {
			const currIdx = this.flatNodes.findIndex((node) => node.id === this.currentNode?.id);
			const searchStartIdx =
				currIdx >= 0
					? currIdx - 1
					: Math.min(n - 1, (this.currentNode?.flatIndex ?? n) - 1);
			const minIdx = n > 1 ? 1 : 0;

			for (let idx = searchStartIdx; idx >= minIdx; idx--) {
				const cand = this.flatNodes[idx];
				if (!dirtyIds.has(cand.id)) continue;

				const target = this.resolveNavigableTarget(cand) || cand;
				if (target.id === this.currentNode?.id) continue;

				if (!this.diffEnabled) {
					this.diffEnabled = true;
				}
				await this.goToNode(target, "jump", "start");
				if (seq === this.diffJumpSeq && this.activeModal && this.currentNode?.id === target.id) {
					await this.activeModal.scrollToFirstDiff({ onlyIfOffscreen: false });
				}
				return;
			}
		}

		if (!this.activeModal) {
			this.prevSlide("start");
			return;
		}
		const returnedToTop = this.activeModal.returnToSlideStart();
		if (!returnedToTop) {
			this.prevSlide("start");
		}
	}

	private jumpToNextDiffSlide() {
		void this.jumpToDiffSlide(1);
	}

	private jumpToPrevDiffSlide() {
		void this.jumpToDiffSlide(-1);
	}

	private async jumpToDiffSlide(direction: 1 | -1): Promise<void> {
		const seq = ++this.diffJumpSeq;
		const dirtyIds = this.getDirtyNodeIdSet();
		if (!this.activeDiffContext || dirtyIds.size === 0) {
			if (direction === 1) {
				this.nextSlide();
			} else {
				new Notice("All diffs in this note are already validated.");
			}
			return;
		}
		const n = this.flatNodes.length;
		if (n === 0) return;
		const currIdx = this.flatNodes.findIndex((node) => node.id === this.currentNode?.id);
		const startIdx = currIdx >= 0 ? currIdx : direction === 1 ? -1 : n;
		const skipRoot = n > 1;

		// 1. Prefer navigating to another slide that still has an unvalidated diff and scrolling straight to its first diff
		for (let offset = 1; offset <= n; offset++) {
			const idx = ((startIdx + direction * offset) % n + n) % n;
			const cand = this.flatNodes[idx];
			if (skipRoot && cand.level === 0) continue;
			if (!dirtyIds.has(cand.id)) continue;

			const target = this.resolveNavigableTarget(cand) || cand;
			if (target.id === this.currentNode?.id) continue;

			if (!this.diffEnabled) {
				this.diffEnabled = true;
			}
			const wrapped =
				currIdx >= 0 &&
				((direction === 1 && idx < currIdx) || (direction === -1 && idx > currIdx));
			await this.goToNode(target, "jump", "start");
			if (seq === this.diffJumpSeq && this.activeModal && this.currentNode?.id === target.id) {
				await this.activeModal.scrollToFirstDiff({ onlyIfOffscreen: false });
			}
			if (wrapped && seq === this.diffJumpSeq) {
				new Notice(
					direction === 1
						? "Wrapped to an earlier unvalidated diff."
						: "Wrapped to a later unvalidated diff."
				);
			}
			return;
		}

		// 2. If only the current slide itself still has an unvalidated diff, reveal/scroll to its
		//    first diff when hidden or off-screen; otherwise advance to the next slide on Ctrl+→.
		const currentHasUnvalidatedDiff = Boolean(
			this.currentNode &&
				(dirtyIds.has(this.currentNode.id) ||
					Array.from(dirtyIds).some((id) => {
						const dirtyNode = this.flatNodes.find((fn) => fn.id === id) || null;
						return dirtyNode && this.resolveNavigableTarget(dirtyNode)?.id === this.currentNode?.id;
					}))
		);

		if (currentHasUnvalidatedDiff && this.activeModal && this.currentNode) {
			if (!this.diffEnabled) {
				this.diffEnabled = true;
				await this.activeModal.refreshSlideInPlace(
					this.currentNode,
					this.activeSourcePath,
					this.buildSlideRenderDecoration(this.currentNode)
				);
				this.updateCockpitUI();
				this.applyCurrentSlideHighlights();
				if (seq === this.diffJumpSeq) {
					await this.activeModal.scrollToFirstDiff({ onlyIfOffscreen: false });
				}
				return;
			}
			if (this.activeModal.isMediaZoomActive()) {
				this.activeModal.closeMediaZoom(false);
				await this.activeModal.scrollToFirstDiff({ onlyIfOffscreen: false });
				return;
			}
			const scrolled = await this.activeModal.scrollToFirstDiff({ onlyIfOffscreen: true });
			if (scrolled) {
				return;
			}
		}

		if (direction === 1) {
			this.nextSlide();
		} else {
			new Notice("All diffs in this note are already validated.");
		}
	}

	private openCommentModal(
		startWithVoice: boolean,
		explicitRange?: Range | null,
		explicitBlockEl?: HTMLElement | null
	) {
		if (!this.commentModal || !this.currentNode || !this.activeModal) return;
		this.slideCommentsRail?.hidePopoverImmediate();

		const currentFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
		const noteTitle =
			currentFile instanceof TFile
				? currentFile.basename
				: this.activeSourcePath.split("/").pop()?.replace(/\.md$/, "") || "Note";

		const slideDiff: SlideDiffInfo | undefined = this.activeDiffContext?.slideDiffs.get(
			this.currentNode.id
		);

		const isOriginalPdfView = this.activeModal.isOriginalPdfToggleActive();
		const livePdfPage = this.activeModal.isPdfZoomActive()
			? this.activeModal.getVisiblePdfPageNumber() ?? this.getCurrentSlidePdfPage()
			: this.getCurrentSlidePdfPage();

		const activeRange = explicitRange ?? this.activeModal.getActiveSelectionRange();
		let extracted: ExtractedCommentContext | null = null;
		let highlightRange: Range | null = null;
		let activeTargetBlock: HTMLElement | null = null;

		if (activeRange) {
			const activeContainer = this.activeModal.isMediaZoomActive()
				? this.activeModal.getZoomContentElement()
				: this.activeModal.getContentElement();
			extracted = extractSelectionContext(
				activeRange,
				this.activeSourcePath,
				this.currentNode.title,
				activeContainer
			);
			if (extracted) {
				if (isOriginalPdfView) {
					extracted.scopeLabel = livePdfPage
						? `Original PDF · Page ${livePdfPage} · Selection`
						: "Original PDF · Selection";
				}
				highlightRange = activeRange;
				this.activeModal.hideSelectionToolbar(true);
				window.getSelection()?.removeAllRanges();
			}
		}

		if (!extracted && this.activeModal.isMediaZoomActive()) {
			const zoomEl = this.activeModal.getZoomContentElement();
			if (zoomEl) {
				const selectedRow = this.activeModal.isTableZoomActive()
					? this.activeModal.getZoomTableRowElement()
					: null;
				const tableEl = selectedRow ? this.activeModal.getZoomTableElement() : null;
				if (selectedRow && tableEl) {
					extracted = extractTableRowContext(
						selectedRow,
						tableEl,
						this.activeSourcePath,
						this.currentNode.title,
						this.activeModal.getActiveZoomIndex(),
						this.activeModal.getZoomTableRowIndex()
					);
				} else {
					extracted = extractZoomContext(
						zoomEl,
						this.activeSourcePath,
						this.currentNode.title,
						this.activeModal.getActiveZoomIndex(),
						this.currentNode.rawOwnMarkdown,
						{ page: livePdfPage, isOriginalPdfView }
					);
				}
			}
		}

		// When reading-focus mode (ArrowDown/ArrowUp) is active OR cursor hovers a specific Markdown element,
		// C / V automatically highlight and target that element instead of the entire slide!
		// Reading-focus takes priority over stray hover; outside slide card with no reading-focus -> general slide comment.
		if (!extracted && !this.activeModal.isMediaZoomActive()) {
			const targetBlock =
				explicitBlockEl ??
				this.activeModal.getReadingFocusBlockElement() ??
				this.activeModal.getHoveredBlockElement();
			if (targetBlock) {
				const blockRes = extractBlockContext(
					targetBlock,
					this.activeSourcePath,
					this.currentNode.title,
					this.activeModal.getContentElement()
				);
				if (blockRes) {
					extracted = blockRes.context;
					highlightRange = blockRes.range;
					activeTargetBlock = targetBlock;
				}
			}
		}

		if (!extracted) {
			extracted = extractVisibleSlideContext(
				this.activeModal.getContentElement(),
				this.activeSourcePath,
				this.currentNode.title,
				slideDiff,
				this.diffEnabled
			);
		}

		this.activeModal.clearHoveredBlock();
		this.activeModal.setActiveCommentBlock(activeTargetBlock);
		this.pendingCommentContext = extracted;
		this.pendingCommentPdfPage = this.activeIsPdf || this.activeModal.isPdfZoomActive() ? livePdfPage : null;
		this.pendingCommentFromOriginalPdf = isOriginalPdfView;

		const existingComments = this.reviewStore.getForSlide(
			this.activeSourcePath,
			this.currentNode.title
		);

		this.commentModal.open({
			noteTitle,
			notePath: this.activeSourcePath,
			sectionHeading: this.currentNode.title,
			scopeLabel: extracted.scopeLabel,
			hadDiff: extracted.hadDiff,
			existingComments,
			startWithVoice,
			anchorRect: extracted.anchorRect || null,
			highlightRange,
			slideContentEl: this.activeModal.getContentElement(),
			isMediaZoomActive: this.activeModal.isMediaZoomActive(),
		});
	}

	private async saveSlideComment(
		commentText: string,
		editingId?: string,
		images?: CommentImageAttachment[]
	) {
		if (!this.currentNode) return;
		if (editingId) {
			await this.reviewStore.updateComment(editingId, commentText, images);
			new Notice("Comment updated.");
		} else {
			const currentFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
			const noteTitle =
				currentFile instanceof TFile
					? currentFile.basename
					: this.activeSourcePath.split("/").pop()?.replace(/\.md$/, "") || "Note";

			const ctx = this.pendingCommentContext;
			const excerpt = ctx?.excerpt || this.currentNode.rawOwnMarkdown.trim();
			const hadDiff = Boolean(ctx?.hadDiff);
			const oldExcerpt = hadDiff ? ctx?.oldExcerpt ?? null : undefined;

			await this.reviewStore.addComment({
				projectRootPath: this.sessionRootProjectPath,
				notePath: this.activeSourcePath,
				noteTitle,
				sectionHeading: this.currentNode.title,
				sectionLevel: this.currentNode.level,
				stackDepth: this.documentStack.length,
				lineStart: this.currentNode.lineStart + 1,
				lineEnd: this.currentNode.lineEnd + 1,
				pdfPage: this.pendingCommentPdfPage ?? undefined,
				scopeType: ctx?.scopeType || "viewport",
				scopeLabel: ctx?.scopeLabel || "Slide",
				contextKey: ctx?.contextKey,
				selectionQuote: ctx?.selectionQuote,
				selectionPrefix: ctx?.selectionPrefix,
				selectionSuffix: ctx?.selectionSuffix,
				excerpt,
				hadDiff,
				oldExcerpt,
				commentText,
				images: images && images.length > 0 ? images : undefined,
			});

			if (!this.pendingCommentFromOriginalPdf) {
				await this.markCurrentSlideDiffRead(false);
			}

			const imgSuffix = images && images.length > 0 ? ` + ${images.length} img` : "";
			const baseText = commentText || "(Image attached)";
			const snippet = baseText.length > 52 ? baseText.slice(0, 52) + "…" : baseText;
			new Notice(`Comment saved (${ctx?.scopeLabel || "Slide"}${imgSuffix}): "${snippet}"`);
		}

		this.pendingCommentContext = null;
		this.pendingCommentPdfPage = null;
		this.pendingCommentFromOriginalPdf = false;
		this.refreshAllActiveUI();
	}

	private toggleReviewDrawer() {
		if (!this.reviewDrawer) return;
		this.slideCommentsRail?.hidePopoverImmediate();
		if (this.reviewDrawer.isOpen()) {
			this.reviewDrawer.close(true);
		} else {
			void this.reconcileOrphanWipBatches().then(() => {
				if (!this.reviewDrawer) return;
				const wipBatches = this.reviewStore.getWipBatches();
				this.reviewDrawer.open({
					comments: this.reviewStore.getAll(),
					directCliEnabled: this.settings.directCliEnabled,
					cliDisplayName: getCliDisplayName(this.settings.directCliCommand),
					wipBatchCount: wipBatches.length,
					wipCommentCount: this.reviewStore.getWipCommentCount(),
				});
			});
		}
	}

	private openReviewDrawerForGeneralComment() {
		if (!this.reviewDrawer) return;
		this.slideCommentsRail?.hidePopoverImmediate();
		if (this.reviewDrawer.isOpen()) {
			this.reviewDrawer.focusGeneralInput();
			return;
		}
		void this.reconcileOrphanWipBatches().then(() => {
			if (!this.reviewDrawer) return;
			const wipBatches = this.reviewStore.getWipBatches();
			this.reviewDrawer.open({
				comments: this.reviewStore.getAll(),
				directCliEnabled: this.settings.directCliEnabled,
				cliDisplayName: getCliDisplayName(this.settings.directCliCommand),
				wipBatchCount: wipBatches.length,
				wipCommentCount: this.reviewStore.getWipCommentCount(),
				focusGeneralInput: true,
			});
		});
	}

	private async copyPendingCommentsExport(includeOneShotPrefix: boolean): Promise<void> {
		if (!this.activeModal) {
			await this.reviewStore.loadFromDisk();
		}
		const count = this.reviewStore.getCount();
		if (count === 0) {
			new Notice("No pending comments to copy.");
			return;
		}

		const formatted = this.reviewStore.formatExport(includeOneShotPrefix);
		await navigator.clipboard.writeText(formatted);
		await this.reviewStore.markAllCopied();
		this.refreshAllActiveUI();

		new Notice(`Copied ${count} comment(s) (XML /one-shot).`);
	}

	private async copyAndDiscardPendingComments(): Promise<boolean> {
		if (!this.activeModal) {
			await this.reviewStore.loadFromDisk();
		}
		const count = this.reviewStore.getCount();
		if (count === 0) {
			new Notice("No pending comments to copy.");
			return false;
		}

		const formatted = this.reviewStore.formatExport(true);
		// Fail-Fast ordering: only purge the queue after clipboard write succeeds.
		await navigator.clipboard.writeText(formatted);
		const cleared = await this.reviewStore.clearAll({ keepTempImages: true });
		this.refreshAllActiveUI();

		new Notice(
			`Copied ${count} comment${count > 1 ? "s" : ""} (XML /one-shot) & discarded ${cleared} from queue.`
		);
		return true;
	}

	/**
	 * Partitions pending comments into isolated CLI sessions (`failed` retry batches first, each
	 * failed project/batch in its own session, and fresh new comments in their own separate session(s)),
	 * moving each batch immediately into WIP tied to `{ jobId, pid }` so the visible queue clears
	 * immediately for the next project!
	 */
	private async sendPendingCommentsToCli(): Promise<boolean> {
		const toSend = this.reviewStore.getAll();
		if (toSend.length === 0) {
			new Notice("No pending comments to send.");
			return false;
		}
		const sessions = partitionCommentsForCliSessions(toSend);
		return this.launchCliSessionBatches(sessions);
	}

	public async sendNewPendingCommentsToCli(): Promise<boolean> {
		const fresh = this.reviewStore.getNewPendingComments();
		if (fresh.length === 0) {
			new Notice("Aucun nouveau commentaire en attente.");
			return false;
		}
		const sessions = partitionCommentsForCliSessions(fresh);
		return this.launchCliSessionBatches(sessions);
	}

	public async retryFailedBatch(groupKey: string): Promise<void> {
		const failedBatches = this.reviewStore.getFailedBatches();
		const target = failedBatches.find((b) => b.groupKey === groupKey);
		if (!target || target.comments.length === 0) {
			new Notice("Ce lot interrompu n'existe plus dans la file.");
			this.refreshAgySidebarViews();
			return;
		}
		await this.launchCliSessionBatches([target]);
	}

	public async discardFailedBatch(groupKey: string): Promise<void> {
		const failedBatches = this.reviewStore.getFailedBatches();
		const target = failedBatches.find((b) => b.groupKey === groupKey);
		const oldBatchId = target?.comments[0]?.failedBatchId || null;
		const removed = await this.reviewStore.discardFailedBatch(groupKey);
		if (oldBatchId) {
			await this.activeJobsTracker.removeJob(oldBatchId);
		}
		this.refreshAllActiveUI();
		if (removed > 0) {
			new Notice(`Lot échoué supprimé (${removed} commentaire${removed > 1 ? "s" : ""}).`);
		}
	}

	private getPluginDirAbsPath(): string {
		const pluginDirRel = this.manifest.dir || `.obsidian/plugins/${this.manifest.id}`;
		const vaultBase = this.reviewStore.getVaultBasePath();
		return path.resolve(path.join(vaultBase, ...pluginDirRel.replace(/\\/g, "/").split("/")));
	}

	private attachHubJobMonitor(
		jobId: string,
		conversationId: string,
		expectedProjectId: string,
		initialHub: AntigravityHubInfo,
		source: "review" | "dream_inbox" | "script_watcher" = "review",
		jobLabel?: string,
		orchestratorId?: string,
		watcherKey?: string,
		watcherRunId?: string,
		minStepIndex?: number
	): void {
		if (this.liveOwnedJobIds.has(jobId)) return;
		this.liveOwnedJobIds.add(jobId);

		const archiveDir = resolveDreamInboxArchiveDir(this.settings.dreamInboxArchiveDir);

		void monitorHubConversation({
			conversationId,
			expectedProjectId,
			initialHub,
			minStepIndex,
			isStopped: () => this.unloaded,
			shouldStayAliveWhileIdle:
				source === "dream_inbox" && orchestratorId
					? () => isOrchestratorExpectingWakeup(archiveDir, orchestratorId)
					: undefined,
			onStepUpdate: (liveStep) => {
				if (this.unloaded) return;
				void this.activeJobsTracker.updateJobMetadata(jobId, { liveStep }, false);
			},
			onHubUpdated: (updatedHub) => {
				if (this.unloaded) return;
				void this.activeJobsTracker.updateJobMetadata(
					jobId,
					{
						pid: updatedHub.pid,
						instanceId: updatedHub.instanceId || undefined,
					},
					true
				);
			},
		})
			.then(async (res) => {
				this.liveOwnedJobIds.delete(jobId);
				if (res.aborted || this.unloaded) {
					return;
				}
				const finalMeta = {
					conversationId: res.conversationId,
					projectId: res.projectId || expectedProjectId || undefined,
					instanceId: res.instanceId || initialHub.instanceId || undefined,
				};

				if (res.exitCode === 0) {
					if (source === "dream_inbox") {
						await this.activeJobsTracker.completeJob(jobId, 0, null, finalMeta);
						if (orchestratorId) {
							await this.dreamInboxWatcher.onOrchestratorFinished(orchestratorId, 0, null);
						}
						void this.quotaTracker.refresh();
						this.refreshAllActiveUI();
						new Notice(
							`Dream_Inbox Orchestrateur terminé — ${jobLabel || "session traitée"}.`,
							7000
						);
						return;
					}
					if (source === "script_watcher") {
						await this.activeJobsTracker.completeJob(jobId, 0, null, finalMeta);
						if (watcherKey && watcherRunId) {
							await this.scriptWatcherEngine.onAgentRunFinished(
								watcherKey,
								watcherRunId,
								0,
								null
							);
						}
						void this.quotaTracker.refresh();
						this.refreshAllActiveUI();
						new Notice(
							`⏰ Réveil /one-shot terminé — ${jobLabel || watcherKey || "projet"}.`,
							7000
						);
						return;
					}
					const purged = await this.reviewStore.purgeWipBatch(jobId);
					await this.activeJobsTracker.completeJob(jobId, 0, null, finalMeta);
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					new Notice(
						`Antigravity Hub finished — ${purged} comment(s) completed & purged.`,
						6000
					);
				} else {
					const reason = res.streamError || `Antigravity Hub exit ${res.exitCode}`;
					if (source === "dream_inbox") {
						await this.activeJobsTracker.completeJob(jobId, res.exitCode, reason, finalMeta);
						if (orchestratorId) {
							await this.dreamInboxWatcher.onOrchestratorFinished(
								orchestratorId,
								res.exitCode,
								reason
							);
						}
						void this.quotaTracker.refresh();
						this.refreshAllActiveUI();
						new Notice(
							`SlideFlow Dream_Inbox : échec (${reason}). Archives locales conservées.`,
							10000
						);
						return;
					}
					if (source === "script_watcher") {
						await this.activeJobsTracker.completeJob(jobId, res.exitCode, reason, finalMeta);
						if (watcherKey && watcherRunId) {
							await this.scriptWatcherEngine.onAgentRunFinished(
								watcherKey,
								watcherRunId,
								res.exitCode,
								reason
							);
						}
						void this.quotaTracker.refresh();
						this.refreshAllActiveUI();
						new Notice(
							`⏰ Réveil /one-shot « ${jobLabel || watcherKey || "projet"} » échoué (${reason}).`,
							10000
						);
						return;
					}
					const restored = await this.reviewStore.restoreWipBatchAsFailed(jobId, reason);
					await this.activeJobsTracker.completeJob(jobId, res.exitCode, reason, finalMeta);
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					new Notice(
						`SlideFlow: Antigravity Hub failed (${reason}). ${restored} comment(s) restored for retry.`,
						10000
					);
				}
			})
			.catch(async (err: any) => {
				this.liveOwnedJobIds.delete(jobId);
				const errMsg = err?.message || String(err);
				if (source === "dream_inbox") {
					await this.activeJobsTracker.completeJob(jobId, -1, errMsg);
					if (orchestratorId) {
						await this.dreamInboxWatcher.onOrchestratorFinished(orchestratorId, -1, errMsg);
					}
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					console.error("[SlideFlow DreamInbox Hub] Monitor failed:", err);
					new Notice(
						`SlideFlow Dream_Inbox Hub error: ${errMsg}. Archives locales conservées.`,
						10000
					);
					return;
				}
				if (source === "script_watcher") {
					await this.activeJobsTracker.completeJob(jobId, -1, errMsg);
					if (watcherKey && watcherRunId) {
						await this.scriptWatcherEngine.onAgentRunFinished(
							watcherKey,
							watcherRunId,
							-1,
							errMsg
						);
					}
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					console.error("[SlideFlow ScriptWatcher Hub] Monitor failed:", err);
					new Notice(
						`⏰ Réveil « ${jobLabel || watcherKey || "projet"} » erreur Hub : ${errMsg}.`,
						10000
					);
					return;
				}
				const restored = await this.reviewStore.restoreWipBatchAsFailed(jobId, errMsg);
				await this.activeJobsTracker.completeJob(jobId, -1, errMsg);
				void this.quotaTracker.refresh();
				this.refreshAllActiveUI();
				console.error("[SlideFlow Hub] Monitor failed:", err);
				new Notice(
					`SlideFlow Hub error: ${errMsg}. ${restored} comment(s) restored for retry.`,
					10000
				);
			});
	}

	private async isLocalScriptWatcherRunAlive(
		activeRun: ScriptWatcherActiveRun
	): Promise<boolean> {
		if (this.liveOwnedJobIds.has(activeRun.jobId)) {
			return true;
		}
		const hbTs = Date.parse(activeRun.heartbeatAt || activeRun.startedAt || "");
		const leaseFresh =
			!Number.isNaN(hbTs) && Date.now() - hbTs < 4 * 90_000;
		if (activeRun.backendMode === "hub" && activeRun.conversationId) {
			const liveHub = await this.agyServer.getLiveHub();
			if (!liveHub) {
				// I10 fix: never release lock early while Antigravity Hub is restarting; rely on lease TTL
				return leaseFresh;
			}
			try {
				const conv = await getHubConversation(liveHub, activeRun.conversationId);
				if (
					conv &&
					(conv.runState === "RUN_STATE_RUNNING" ||
						conv.runState === "RUN_STATE_CANCELLING")
				) {
					return true;
				}
				return false;
			} catch (err) {
				console.warn(
					"[SlideFlow ScriptWatcher] Transient Hub status error (keeping lock until lease TTL):",
					err
				);
				return leaseFresh;
			}
		}
		if (activeRun.pid && isPidAlive(activeRun.pid)) {
			return true;
		}
		return !activeRun.pid && leaseFresh;
	}

	private async launchScriptWatcherAgent(
		input: ScriptWatcherLaunchInput
	): Promise<ScriptWatcherLaunchResult> {
		const cwd = this.reviewStore.getVaultBasePath();
		const configuredProject = (this.settings.agyProjectName || "Obsidian").trim();
		const resolvedProj = resolveAgyProjectInfo(configuredProject, cwd);

		if (!resolvedProj.id) {
			const available = listAvailableAgyProjects()
				.map((p) => p.name)
				.slice(0, 8)
				.join(", ");
			throw new Error(
				`Projet Antigravity « ${configuredProject} » introuvable dans ~/.gemini/config/projects/${
					available ? ` (disponibles : ${available})` : ""
				}.`
			);
		}

		const jobId = input.jobId;
		const startedAt = new Date().toISOString();
		const modelLabel = input.modelLabel || DREAM_INBOX_ORCHESTRATOR_MODEL;
		const requestedModelSlug = normalizeHubModelId(modelLabel);
		const convTitle = `⏰ Réveil · ${input.watcher.label}`;
		const noteLabels = [input.watcher.label || input.watcher.key];
		const hostConv = input.hostConversation;
		const maxTurns =
			typeof input.maxTurnsBeforeRotate === "number" && Number.isFinite(input.maxTurnsBeforeRotate)
				? input.maxTurnsBeforeRotate
				: DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE;

		const injectWakeContextNote = (basePrompt: string, noteLine: string): string => {
			if (!noteLine) return basePrompt;
			if (basePrompt.startsWith("/one-shot\n\n")) {
				return `/one-shot\n\n${noteLine}\n\n${basePrompt.slice("/one-shot\n\n".length)}`;
			}
			return `${noteLine}\n\n${basePrompt}`;
		};

		// Primary path: launch directly into the running Antigravity Desktop Hub
		const liveHub = await this.agyServer.getLiveHub();
		if (liveHub) {
			let rotatedReason: string | null = null;

			if (
				input.reuseConversation &&
				hostConv &&
				hostConv.backendMode === "hub" &&
				hostConv.conversationId
			) {
				const prevModelSlug = normalizeHubModelId(hostConv.model);
				if (prevModelSlug && requestedModelSlug && prevModelSlug !== requestedModelSlug) {
					rotatedReason = `modèle modifié (${prevModelSlug} → ${requestedModelSlug})`;
				} else {
					let existingConv = null;
					try {
						existingConv = await getHubConversation(liveHub, hostConv.conversationId);
					} catch (err: any) {
						rotatedReason = `vérification Hub impossible (${err?.message || "erreur"})`;
					}

					if (!rotatedReason) {
						if (!existingConv) {
							rotatedReason = "conversation précédente introuvable sur ce poste";
						} else if (existingConv.archived) {
							rotatedReason = "conversation précédente archivée";
						} else if (existingConv.projectId && existingConv.projectId !== resolvedProj.id) {
							rotatedReason = "conversation précédente dans un autre projet";
						} else if (existingConv.runState !== "RUN_STATE_IDLE") {
							rotatedReason = `conversation précédente déjà active (${existingConv.runState})`;
						} else {
							const health = inspectConversationTranscriptHealth(hostConv.conversationId, "hub");
							const reuseDecision = evaluateConversationReuseDecision(health, {
								maxTurns,
								maxCompactions: DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE,
							});
							if (!reuseDecision.shouldReuse) {
								rotatedReason = reuseDecision.reason;
							} else {
								const nextWakeCount = (hostConv.wakeCount || 1) + 1;
								const baselineStepIndex = Math.max(0, health.stepIndex);
								const resumedPrompt = injectWakeContextNote(
									input.prompt,
									`🔄 **Reprise automatique de la conversation précédente** (réveil #${nextWakeCount} sur ce fil · ${reuseDecision.reason} — contexte précédent conservé, relis uniquement ce qui a changé).`
								);
								try {
									await sendHubConversationMessage(liveHub, {
										conversationId: hostConv.conversationId,
										title: `${convTitle} (#${nextWakeCount})`,
										prompt: resumedPrompt,
										jobId,
									});

									await this.activeJobsTracker.registerJob({
										id: jobId,
										pid: liveHub.pid,
										cli: "Antigravity Hub",
										model: modelLabel,
										status: "running",
										backendMode: "hub",
										source: "script_watcher",
										watcherKey: input.watcher.key,
										watcherRunId: input.runId,
										baselineStepIndex,
										reusedConversation: true,
										startedAt,
										commentCount: 0,
										notes: noteLabels,
										projectName: resolvedProj.name || configuredProject,
										projectId: existingConv.projectId || resolvedProj.id,
										conversationId: hostConv.conversationId,
										instanceId: liveHub.instanceId,
										liveStep: `🔄 Fil repris #${nextWakeCount} (${health.plannerTurns} tours · ${input.triggerReason})`,
									});

									this.attachHubJobMonitor(
										jobId,
										hostConv.conversationId,
										existingConv.projectId || resolvedProj.id,
										liveHub,
										"script_watcher",
										input.watcher.label,
										undefined,
										input.watcher.key,
										input.runId,
										baselineStepIndex
									);
									this.refreshAgySidebarViews();
									return {
										jobId,
										conversationId: hostConv.conversationId,
										pid: liveHub.pid,
										backendMode: "hub",
										reusedConversation: true,
										wakeCount: nextWakeCount,
										rotatedReason: null,
									};
								} catch (err: any) {
									console.warn(
										`[SlideFlow ScriptWatcher] Hub conversation reuse failed for ${input.watcher.key} (${hostConv.conversationId}), starting fresh conversation:`,
										err
									);
									rotatedReason = `échec reprise Hub (${err?.message || "agentapi indisponible"})`;
								}
							}
						}
					}
				}
			} else if (
				input.reuseConversation &&
				hostConv &&
				hostConv.backendMode !== "hub" &&
				hostConv.conversationId
			) {
				rotatedReason = "conversation précédente en mode CLI (bascule vers Hub)";
			}

			const freshPrompt = rotatedReason
				? injectWakeContextNote(
						input.prompt,
						`🆕 **Nouvelle conversation démarrée automatiquement par SlideFlow** (rotation du fil précédent : ${rotatedReason}).`
					)
				: input.prompt;

			const created = await createHubConversation(liveHub, {
				projectId: resolvedProj.id,
				title: convTitle,
				model: modelLabel,
				prompt: freshPrompt,
				tags: ["slideflow", "script-watcher", input.watcher.key],
			});

			await this.activeJobsTracker.registerJob({
				id: jobId,
				pid: created.hubPid,
				cli: "Antigravity Hub",
				model: modelLabel,
				status: "running",
				backendMode: "hub",
				source: "script_watcher",
				watcherKey: input.watcher.key,
				watcherRunId: input.runId,
				reusedConversation: false,
				startedAt,
				commentCount: 0,
				notes: noteLabels,
				projectName: resolvedProj.name || configuredProject,
				projectId: created.projectId,
				conversationId: created.conversationId,
				instanceId: created.instanceId,
				liveStep: rotatedReason
					? `🆕 Nouveau fil (${input.triggerReason})`
					: `⏰ Réveil /one-shot démarré (${input.triggerReason})`,
			});

			this.attachHubJobMonitor(
				jobId,
				created.conversationId,
				created.projectId,
				liveHub,
				"script_watcher",
				input.watcher.label,
				undefined,
				input.watcher.key,
				input.runId
			);
			this.refreshAgySidebarViews();
			return {
				jobId,
				conversationId: created.conversationId,
				pid: created.hubPid,
				backendMode: "hub",
				reusedConversation: false,
				wakeCount: 1,
				rotatedReason,
			};
		}

		// Fallback CLI path when Antigravity Desktop App is closed
		let cliResumeId: string | null = null;
		let cliRotatedReason: string | null = null;
		let cliWakeCount = 1;
		let cliEffectivePrompt = input.prompt;

		if (
			input.reuseConversation &&
			hostConv &&
			hostConv.backendMode === "cli" &&
			hostConv.conversationId
		) {
			const health = inspectConversationTranscriptHealth(hostConv.conversationId, "cli");
			const reuseDecision = evaluateConversationReuseDecision(health, {
				maxTurns,
				maxCompactions: DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE,
			});
			if (reuseDecision.shouldReuse) {
				cliResumeId = hostConv.conversationId;
				cliWakeCount = (hostConv.wakeCount || 1) + 1;
				cliEffectivePrompt = injectWakeContextNote(
					input.prompt,
					`🔄 **Reprise automatique de la conversation CLI précédente** (réveil #${cliWakeCount} · ${reuseDecision.reason}).`
				);
			} else {
				cliRotatedReason = reuseDecision.reason;
				cliEffectivePrompt = injectWakeContextNote(
					input.prompt,
					`🆕 **Nouvelle conversation CLI démarrée automatiquement** (rotation : ${cliRotatedReason}).`
				);
			}
		}

		const cliTemplate = `agy --model "${modelLabel}" -p "{{COMMENTS}}"`;
		const parsed = parseCommandTemplate(cliTemplate, cliEffectivePrompt);
		const jobsDir = this.activeJobsTracker.ensureJobsLogDir();
		const fallbackInstanceId = this.agyServer.getSnapshot().instanceId;

		this.liveOwnedJobIds.add(jobId);
		await this.activeJobsTracker.registerJob({
			id: jobId,
			pid: null,
			cli: parsed.displayName,
			model: modelLabel,
			status: "running",
			backendMode: "cli",
			source: "script_watcher",
			watcherKey: input.watcher.key,
			watcherRunId: input.runId,
			reusedConversation: Boolean(cliResumeId),
			startedAt,
			commentCount: 0,
			notes: noteLabels,
			logPath: path.join(jobsDir, `${jobId}.log`),
			agyLogPath: path.join(jobsDir, `${jobId}.agy.log`),
			projectName: resolvedProj.name || configuredProject || null,
			projectId: resolvedProj.id || null,
			conversationId: cliResumeId,
			instanceId: fallbackInstanceId,
			liveStep: cliResumeId
				? `🔄 Reprise Réveil CLI (#${cliWakeCount})…`
				: "⏰ Démarrage Réveil CLI…",
		});

		void runCliCommand(cliTemplate, cliEffectivePrompt, {
			cwd,
			jobsDir,
			jobId,
			projectName: resolvedProj.id || configuredProject,
			resumeConversationId: cliResumeId,
			disablePerTaskRemoteControl:
				this.settings.agyServerAutoStart || this.agyServer.getSnapshot().status !== "stopped",
			onSpawn: (pid) => {
				void this.activeJobsTracker.updateJobPid(jobId, pid);
				if (pid) {
					void this.scriptWatcherEngine.updateActiveRunMetadata(
						input.watcher.key,
						input.runId,
						{ pid, backendMode: "cli" }
					);
				}
			},
			onConversationId: (conversationId) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { conversationId }, true);
				void this.scriptWatcherEngine.updateActiveRunMetadata(
					input.watcher.key,
					input.runId,
					{
						conversationId,
						model: modelLabel,
						wakeCount: cliWakeCount,
						rotatedReason: cliRotatedReason,
					}
				);
			},
			onProjectId: (projectId) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { projectId }, true);
			},
			onRemoteInstanceId: (liveInstanceId) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { liveInstanceId }, true);
			},
			onStepUpdate: (liveStep) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { liveStep }, false);
			},
		})
			.then(async (res) => {
				this.liveOwnedJobIds.delete(jobId);
				const finalMeta = {
					conversationId: res.conversationId || undefined,
					projectId: res.projectId || resolvedProj.id || undefined,
					instanceId:
						this.agyServer.getSnapshot().instanceId || fallbackInstanceId || undefined,
					liveInstanceId: res.liveInstanceId || undefined,
					agyLogPath: res.agyLogPath || undefined,
				};
				if (res.exitCode === 0) {
					await this.activeJobsTracker.completeJob(jobId, 0, null, finalMeta);
					await this.scriptWatcherEngine.onAgentRunFinished(
						input.watcher.key,
						input.runId,
						0,
						null
					);
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					new Notice(`⏰ Réveil /one-shot terminé — ${input.watcher.label}.`, 7000);
				} else {
					const rawErr = (res.streamError || res.stderr || res.stdout || "")
						.trim()
						.replace(/\s+/g, " ");
					const detail = rawErr ? rawErr.slice(0, 140) : "";
					const reason = `exit ${res.exitCode}${detail ? `: ${detail}` : ""}`;
					await this.activeJobsTracker.completeJob(
						jobId,
						res.exitCode,
						detail || reason,
						finalMeta
					);
					await this.scriptWatcherEngine.onAgentRunFinished(
						input.watcher.key,
						input.runId,
						res.exitCode,
						detail || reason
					);
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					new Notice(
						`⏰ Réveil « ${input.watcher.label} » échoué CLI (${reason}).`,
						10000
					);
				}
			})
			.catch(async (err: any) => {
				this.liveOwnedJobIds.delete(jobId);
				const errMsg = err?.message || String(err);
				await this.activeJobsTracker.completeJob(jobId, -1, errMsg);
				await this.scriptWatcherEngine.onAgentRunFinished(
					input.watcher.key,
					input.runId,
					-1,
					errMsg
				);
				void this.quotaTracker.refresh();
				this.refreshAllActiveUI();
				new Notice(`⏰ Réveil « ${input.watcher.label} » erreur CLI : ${errMsg}.`, 10000);
			});

		this.refreshAgySidebarViews();
		return {
			jobId,
			conversationId: cliResumeId,
			pid: null,
			backendMode: "cli",
			reusedConversation: Boolean(cliResumeId),
			wakeCount: cliWakeCount,
			rotatedReason: cliRotatedReason,
		};
	}

	private async launchDreamInboxOrchestrator(
		input: DreamInboxOrchestratorLaunchInput
	): Promise<DreamInboxOrchestratorLaunchResult> {
		const cwd = this.reviewStore.getVaultBasePath();
		const configuredProject = (this.settings.agyProjectName || "Obsidian").trim();
		const resolvedProj = resolveAgyProjectInfo(configuredProject, cwd);

		// Fail-Fast project guard: never silently launch outside the configured Antigravity project
		if (!resolvedProj.id) {
			const available = listAvailableAgyProjects()
				.map((p) => p.name)
				.slice(0, 8)
				.join(", ");
			throw new Error(
				`Projet Antigravity « ${configuredProject} » introuvable dans ~/.gemini/config/projects/${
					available ? ` (disponibles : ${available})` : ""
				}.`
			);
		}

		const sentinelScriptPath = ensureDreamInboxSentinelScript(this.getPluginDirAbsPath());
		const queuePath = getDreamInboxQueuePath(input.archiveDir);
		const baseMaxTurns =
			typeof this.settings.scriptWatchersMaxTurnsBeforeRotate === "number" &&
			Number.isFinite(this.settings.scriptWatchersMaxTurnsBeforeRotate) &&
			this.settings.scriptWatchersMaxTurnsBeforeRotate > 0
				? Math.round(this.settings.scriptWatchersMaxTurnsBeforeRotate)
				: DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE;
		const orchestratorMaxTurns = baseMaxTurns * DEFAULT_ORCHESTRATOR_TURNS_MULTIPLIER;
		const subagentMaxTurns = baseMaxTurns * DEFAULT_SUBAGENT_TURNS_MULTIPLIER;

		const noteStems = input.docs.map((d) => sanitizeArchiveStem(d.fileName, d.fileId));
		const convTitle = `📥 Dream_Inbox · Orchestrateur`;
		const jobId = input.jobId;
		const startedAt = new Date().toISOString();
		const modelLabel = DREAM_INBOX_ORCHESTRATOR_MODEL;
		const requestedModelSlug = normalizeHubModelId(modelLabel);
		const prevConv = input.previousConversation;

		// Primary path: launch directly into the running Antigravity Desktop Hub
		const liveHub = await this.agyServer.getLiveHub();
		if (liveHub) {
			let rotatedReason: string | null = null;

			if (
				input.reuseConversation &&
				prevConv &&
				prevConv.backendMode === "hub" &&
				prevConv.conversationId
			) {
				const prevModelSlug = normalizeHubModelId(prevConv.model);
				if (prevModelSlug && requestedModelSlug && prevModelSlug !== requestedModelSlug) {
					rotatedReason = `modèle modifié (${prevModelSlug} → ${requestedModelSlug})`;
				} else {
					let existingConv = null;
					try {
						existingConv = await getHubConversation(liveHub, prevConv.conversationId);
					} catch (err: any) {
						rotatedReason = `vérification Hub impossible (${err?.message || "erreur"})`;
					}

					if (!rotatedReason) {
						if (!existingConv) {
							rotatedReason = "conversation Orchestrateur précédente introuvable sur ce poste";
						} else if (existingConv.archived) {
							rotatedReason = "conversation Orchestrateur précédente archivée";
						} else if (existingConv.projectId && existingConv.projectId !== resolvedProj.id) {
							rotatedReason = "conversation Orchestrateur précédente dans un autre projet";
						} else if (existingConv.runState !== "RUN_STATE_IDLE") {
							rotatedReason = `conversation Orchestrateur précédente déjà active (${existingConv.runState})`;
						} else {
							const health = inspectConversationTranscriptHealth(prevConv.conversationId, "hub");
							const reuseDecision = evaluateConversationReuseDecision(health, {
								maxTurns: orchestratorMaxTurns,
								maxCompactions: DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE,
								preSecondCompactionPct: DEFAULT_PRE_SECOND_COMPACTION_PCT,
							});
							if (!reuseDecision.shouldReuse) {
								rotatedReason = reuseDecision.reason;
							} else {
								const nextWakeCount = (prevConv.wakeCount || 1) + 1;
								const baselineStepIndex = Math.max(0, health.stepIndex);
								const resumePrompt = buildDreamInboxOrchestratorResumePrompt({
									orchestratorId: input.orchestratorId,
									queuePath,
									sentinelScriptPath,
									vaultPath: cwd,
									initialDocs: input.docs,
									wakeCount: nextWakeCount,
									reuseSummary: reuseDecision.reason,
									subagentMaxTurns,
								});
								try {
									await sendHubConversationMessage(liveHub, {
										conversationId: prevConv.conversationId,
										title: `${convTitle} (#${nextWakeCount})`,
										prompt: resumePrompt,
										jobId,
									});

									updateActiveOrchestratorMetadata(input.archiveDir, input.orchestratorId, {
										conversationId: prevConv.conversationId,
										backendMode: "hub",
										jobId,
									});
									recordOrchestratorConversation(input.archiveDir, {
										conversationId: prevConv.conversationId,
										backendMode: "hub",
										model: modelLabel,
										updatedAt: startedAt,
										wakeCount: nextWakeCount,
										rotatedReason: null,
									});

									await this.activeJobsTracker.registerJob({
										id: jobId,
										pid: liveHub.pid,
										cli: "Antigravity Hub",
										model: modelLabel,
										status: "running",
										backendMode: "hub",
										source: "dream_inbox",
										orchestratorId: input.orchestratorId,
										queuedDocCount: noteStems.length,
										baselineStepIndex,
										reusedConversation: true,
										startedAt,
										commentCount: 0,
										notes: noteStems,
										projectName: resolvedProj.name || configuredProject,
										projectId: existingConv.projectId || resolvedProj.id,
										conversationId: prevConv.conversationId,
										instanceId: liveHub.instanceId,
										liveStep: `🔄 Orchestrateur repris #${nextWakeCount} (${noteStems.length} doc${noteStems.length > 1 ? "s" : ""})`,
									});

									this.attachHubJobMonitor(
										jobId,
										prevConv.conversationId,
										existingConv.projectId || resolvedProj.id,
										liveHub,
										"dream_inbox",
										formatJobNotesLabel(noteStems),
										input.orchestratorId,
										undefined,
										undefined,
										baselineStepIndex
									);
									this.refreshAgySidebarViews();
									return {
										jobId,
										conversationId: prevConv.conversationId,
										backendMode: "hub",
										reusedConversation: true,
										wakeCount: nextWakeCount,
										rotatedReason: null,
									};
								} catch (err: any) {
									console.warn(
										`[SlideFlow DreamInbox] Hub Orchestrator reuse failed (${prevConv.conversationId}), starting fresh conversation:`,
										err
									);
									rotatedReason = `échec reprise Hub (${err?.message || "agentapi indisponible"})`;
								}
							}
						}
					}
				}
			} else if (
				input.reuseConversation &&
				prevConv &&
				prevConv.backendMode !== "hub" &&
				prevConv.conversationId
			) {
				rotatedReason = "conversation Orchestrateur précédente en mode CLI (bascule vers Hub)";
			}

			const fullPrompt = buildDreamInboxOrchestratorPrompt({
				orchestratorId: input.orchestratorId,
				queuePath,
				sentinelScriptPath,
				vaultPath: cwd,
				initialDocs: input.docs,
				subagentMaxTurns,
				rotatedReason,
			});

			const created = await createHubConversation(liveHub, {
				projectId: resolvedProj.id,
				title: convTitle,
				model: modelLabel,
				prompt: fullPrompt,
				tags: ["slideflow", "dream-inbox", "orchestrator"],
			});

			updateActiveOrchestratorMetadata(input.archiveDir, input.orchestratorId, {
				conversationId: created.conversationId,
				backendMode: "hub",
				jobId,
			});
			recordOrchestratorConversation(input.archiveDir, {
				conversationId: created.conversationId,
				backendMode: "hub",
				model: modelLabel,
				updatedAt: startedAt,
				wakeCount: 1,
				rotatedReason,
			});

			await this.activeJobsTracker.registerJob({
				id: jobId,
				pid: created.hubPid,
				cli: "Antigravity Hub",
				model: modelLabel,
				status: "running",
				backendMode: "hub",
				source: "dream_inbox",
				orchestratorId: input.orchestratorId,
				queuedDocCount: noteStems.length,
				reusedConversation: false,
				startedAt,
				commentCount: 0,
				notes: noteStems,
				projectName: resolvedProj.name || configuredProject,
				projectId: created.projectId,
				conversationId: created.conversationId,
				instanceId: created.instanceId,
				liveStep: rotatedReason
					? `🆕 Orchestrateur neuf (${noteStems.length} doc${noteStems.length > 1 ? "s" : ""})`
					: `🤖 Orchestrateur démarré (${noteStems.length} doc${noteStems.length > 1 ? "s" : ""})`,
			});

			this.attachHubJobMonitor(
				jobId,
				created.conversationId,
				created.projectId,
				liveHub,
				"dream_inbox",
				formatJobNotesLabel(noteStems),
				input.orchestratorId
			);
			this.refreshAgySidebarViews();
			return {
				jobId,
				conversationId: created.conversationId,
				backendMode: "hub",
				reusedConversation: false,
				wakeCount: 1,
				rotatedReason,
			};
		}

		// Fallback CLI path when Antigravity Desktop App is closed (clean template without forced /one-shot prefix)
		let cliResumeId: string | null = null;
		let cliRotatedReason: string | null = null;
		let cliWakeCount = 1;
		let cliPrompt = "";

		if (
			input.reuseConversation &&
			prevConv &&
			prevConv.backendMode === "cli" &&
			prevConv.conversationId
		) {
			const health = inspectConversationTranscriptHealth(prevConv.conversationId, "cli");
			const reuseDecision = evaluateConversationReuseDecision(health, {
				maxTurns: orchestratorMaxTurns,
				maxCompactions: DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE,
				preSecondCompactionPct: DEFAULT_PRE_SECOND_COMPACTION_PCT,
			});
			if (reuseDecision.shouldReuse) {
				cliResumeId = prevConv.conversationId;
				cliWakeCount = (prevConv.wakeCount || 1) + 1;
				cliPrompt = buildDreamInboxOrchestratorResumePrompt({
					orchestratorId: input.orchestratorId,
					queuePath,
					sentinelScriptPath,
					vaultPath: cwd,
					initialDocs: input.docs,
					wakeCount: cliWakeCount,
					reuseSummary: reuseDecision.reason,
					subagentMaxTurns,
				});
			} else {
				cliRotatedReason = reuseDecision.reason;
			}
		}

		if (!cliPrompt) {
			cliPrompt = buildDreamInboxOrchestratorPrompt({
				orchestratorId: input.orchestratorId,
				queuePath,
				sentinelScriptPath,
				vaultPath: cwd,
				initialDocs: input.docs,
				subagentMaxTurns,
				rotatedReason: cliRotatedReason,
			});
		}

		const cliTemplate = `agy --model "${modelLabel}" -p "{{COMMENTS}}"`;
		const parsed = parseCommandTemplate(cliTemplate, cliPrompt);
		const jobsDir = this.activeJobsTracker.ensureJobsLogDir();
		const fallbackInstanceId = this.agyServer.getSnapshot().instanceId;

		updateActiveOrchestratorMetadata(input.archiveDir, input.orchestratorId, {
			backendMode: "cli",
			jobId,
			...(cliResumeId ? { conversationId: cliResumeId } : {}),
		});
		if (cliResumeId) {
			recordOrchestratorConversation(input.archiveDir, {
				conversationId: cliResumeId,
				backendMode: "cli",
				model: modelLabel,
				updatedAt: startedAt,
				wakeCount: cliWakeCount,
				rotatedReason: null,
			});
		}

		this.liveOwnedJobIds.add(jobId);
		await this.activeJobsTracker.registerJob({
			id: jobId,
			pid: null,
			cli: parsed.displayName,
			model: modelLabel,
			status: "running",
			backendMode: "cli",
			source: "dream_inbox",
			orchestratorId: input.orchestratorId,
			queuedDocCount: noteStems.length,
			reusedConversation: Boolean(cliResumeId),
			startedAt,
			commentCount: 0,
			notes: noteStems,
			logPath: path.join(jobsDir, `${jobId}.log`),
			agyLogPath: path.join(jobsDir, `${jobId}.agy.log`),
			projectName: resolvedProj.name || configuredProject || null,
			projectId: resolvedProj.id || null,
			conversationId: cliResumeId,
			instanceId: fallbackInstanceId,
			liveStep: cliResumeId
				? `🔄 Reprise Orchestrateur CLI (#${cliWakeCount})…`
				: "🤖 Démarrage Orchestrateur CLI…",
		});

		void runCliCommand(cliTemplate, cliPrompt, {
			cwd,
			jobsDir,
			jobId,
			projectName: resolvedProj.id || configuredProject,
			resumeConversationId: cliResumeId,
			disablePerTaskRemoteControl:
				this.settings.agyServerAutoStart || this.agyServer.getSnapshot().status !== "stopped",
			onSpawn: (pid) => {
				void this.activeJobsTracker.updateJobPid(jobId, pid);
				if (pid) {
					updateActiveOrchestratorMetadata(input.archiveDir, input.orchestratorId, {
						cliPid: pid,
					});
				}
			},
			onConversationId: (conversationId) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { conversationId }, true);
				updateActiveOrchestratorMetadata(input.archiveDir, input.orchestratorId, {
					conversationId,
				});
				recordOrchestratorConversation(input.archiveDir, {
					conversationId,
					backendMode: "cli",
					model: modelLabel,
					updatedAt: new Date().toISOString(),
					wakeCount: cliWakeCount,
					rotatedReason: cliRotatedReason,
				});
			},
			onProjectId: (projectId) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { projectId }, true);
			},
			onRemoteInstanceId: (liveInstanceId) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { liveInstanceId }, true);
			},
			onStepUpdate: (liveStep) => {
				void this.activeJobsTracker.updateJobMetadata(jobId, { liveStep }, false);
			},
		})
			.then(async (res) => {
				this.liveOwnedJobIds.delete(jobId);
				const finalMeta = {
					conversationId: res.conversationId || undefined,
					projectId: res.projectId || resolvedProj.id || undefined,
					instanceId: this.agyServer.getSnapshot().instanceId || fallbackInstanceId || undefined,
					liveInstanceId: res.liveInstanceId || undefined,
					agyLogPath: res.agyLogPath || undefined,
				};

				if (res.exitCode === 0) {
					await this.activeJobsTracker.completeJob(jobId, 0, null, finalMeta);
					await this.dreamInboxWatcher.onOrchestratorFinished(input.orchestratorId, 0, null);
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					new Notice(
						`Dream_Inbox Orchestrateur terminé — ${formatJobNotesLabel(noteStems)}.`,
						7000
					);
				} else {
					const rawErr = (res.streamError || res.stderr || res.stdout || "")
						.trim()
						.replace(/\s+/g, " ");
					const detail = rawErr ? rawErr.slice(0, 140) : "";
					const reason = `exit ${res.exitCode}${detail ? `: ${detail}` : ""}`;
					await this.activeJobsTracker.completeJob(
						jobId,
						res.exitCode,
						detail || reason,
						finalMeta
					);
					await this.dreamInboxWatcher.onOrchestratorFinished(
						input.orchestratorId,
						res.exitCode,
						detail || reason
					);
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					new Notice(
						`SlideFlow Dream_Inbox : échec CLI (${reason}). Archives locales conservées.`,
						10000
					);
				}
			})
			.catch(async (err: any) => {
				this.liveOwnedJobIds.delete(jobId);
				const errMsg = err?.message || String(err);
				await this.activeJobsTracker.completeJob(jobId, -1, errMsg);
				await this.dreamInboxWatcher.onOrchestratorFinished(input.orchestratorId, -1, errMsg);
				void this.quotaTracker.refresh();
				this.refreshAllActiveUI();
				new Notice(
					`SlideFlow Dream_Inbox CLI error: ${errMsg}. Archives locales conservées.`,
					10000
				);
			});

		this.refreshAgySidebarViews();
		return {
			jobId,
			conversationId: cliResumeId,
			backendMode: "cli",
			reusedConversation: Boolean(cliResumeId),
			wakeCount: cliWakeCount,
			rotatedReason: cliRotatedReason,
		};
	}

	private async launchCliSessionBatches(sessions: CliSessionBatch[]): Promise<boolean> {
		if (sessions.length === 0) {
			return false;
		}

		const includeOneShotPrefix = !templateIncludesOneShot(this.settings.directCliCommand);
		let cliDisplayName = "CLI";

		// Validate command template up front (Fail-Fast before moving any comments to WIP)
		try {
			const sampleFormatted = this.reviewStore.formatExport(
				includeOneShotPrefix,
				sessions[0].comments
			);
			const parsed = parseCommandTemplate(this.settings.directCliCommand, sampleFormatted);
			cliDisplayName = parsed.displayName;
		} catch (err: any) {
			new Notice(`SlideFlow CLI config error: ${err?.message || String(err)}`, 9000);
			return false;
		}

		const isAgy = cliDisplayName.toLowerCase() === "agy";
		const jobsDir = this.activeJobsTracker.ensureJobsLogDir();
		const modelLabel = extractModelLabelFromCommand(this.settings.directCliCommand);
		const cwd = this.reviewStore.getVaultBasePath();
		const configuredProject = (this.settings.agyProjectName || "Obsidian").trim();
		const resolvedProj = resolveAgyProjectInfo(configuredProject, cwd);

		// Fail-Fast project guard: NEVER silently launch an AGY conversation into default-cli-project or outside-of-project
		if (isAgy && !resolvedProj.id) {
			const available = listAvailableAgyProjects()
				.map((p) => p.name)
				.slice(0, 8)
				.join(", ");
			new Notice(
				`SlideFlow : projet Antigravity « ${configuredProject} » introuvable dans ~/.gemini/config/projects/${available ? ` (disponibles : ${available})` : ""}. Annulation pour éviter tout lancement hors projet.`,
				12000
			);
			return false;
		}

		// Primary path: launch directly into the running Antigravity Desktop App Hub (unified project & single Remote Control!)
		const liveHub = isAgy ? await this.agyServer.getLiveHub() : null;
		if (isAgy && !liveHub && this.settings.agyServerAutoStart) {
			void this.agyServer.ensureConnected();
		}

		const baseTs = Date.now();
		let totalSentComments = 0;
		let launchedSessions = 0;
		let retrySessions = 0;
		let hubSessions = 0;

		for (let idx = 0; idx < sessions.length; idx++) {
			const session = sessions[idx];
			const oldFailedBatchId =
				session.kind === "retry" ? session.comments[0]?.failedBatchId || null : null;
			const formatted = this.reviewStore.formatExport(includeOneShotPrefix, session.comments);
			const sentIds = session.comments.map((c) => c.id);
			const jobId = `job_${baseTs + idx}_${Math.random().toString(36).slice(2, 6)}`;
			const startedAt = new Date().toISOString();
			const noteTitles = await this.activeJobsTracker.orderNotesForJob(session.comments);

			// Immediately move this session's comments into its own isolated WIP batch
			const moved = await this.reviewStore.moveCommentsToWip(sentIds, {
				jobId,
				cli: liveHub ? "Antigravity Hub" : cliDisplayName,
				model: modelLabel,
				startedAt,
			});
			if (moved.length === 0) {
				continue;
			}

			if (oldFailedBatchId) {
				void this.activeJobsTracker.removeJob(oldFailedBatchId);
			}

			if (isAgy && liveHub) {
				const hubPrompt =
					templateIncludesOneShot(this.settings.directCliCommand) &&
					!formatted.trimStart().startsWith("/one-shot")
						? `/one-shot\n\n${formatted}`
						: formatted;
				const convTitle = `SlideFlow · ${formatJobNotesLabel(noteTitles)}`;

				try {
					const created = await createHubConversation(liveHub, {
						projectId: resolvedProj.id,
						title: convTitle,
						model: modelLabel || null,
						prompt: hubPrompt,
						tags: ["slideflow"],
					});

					totalSentComments += moved.length;
					launchedSessions += 1;
					hubSessions += 1;
					if (session.kind === "retry") retrySessions += 1;

					await this.reviewStore.setWipBatchPid(jobId, created.hubPid);
					await this.activeJobsTracker.registerJob({
						id: jobId,
						pid: created.hubPid,
						cli: "Antigravity Hub",
						model: modelLabel,
						status: "running",
						backendMode: "hub",
						startedAt,
						commentCount: moved.length,
						notes: noteTitles,
						projectName: resolvedProj.name || configuredProject,
						projectId: created.projectId,
						conversationId: created.conversationId,
						instanceId: created.instanceId,
						liveStep: `🚀 Démarré dans ${resolvedProj.name || configuredProject}`,
					});

					this.attachHubJobMonitor(jobId, created.conversationId, created.projectId, liveHub);
					continue;
				} catch (err: any) {
					const errMsg = err?.message || String(err);
					console.error("[SlideFlow Hub] CreateConversation failed:", err);
					const restored = await this.reviewStore.restoreWipBatchAsFailed(jobId, errMsg);
					await this.activeJobsTracker.registerJob({
						id: jobId,
						pid: liveHub.pid,
						cli: "Antigravity Hub",
						model: modelLabel,
						status: "error",
						backendMode: "hub",
						startedAt,
						finishedAt: new Date().toISOString(),
						exitCode: -1,
						errorSummary: errMsg,
						commentCount: moved.length,
						notes: noteTitles,
						projectName: resolvedProj.name || configuredProject,
						projectId: resolvedProj.id,
						instanceId: liveHub.instanceId,
						liveStep: null,
					});
					new Notice(
						`SlideFlow Hub error: ${errMsg}. ${restored} comment(s) restored for retry.`,
						10000
					);
					continue;
				}
			}

			// Fallback CLI path (when Antigravity Desktop App is closed, or non-agy CLI configured)
			totalSentComments += moved.length;
			launchedSessions += 1;
			if (session.kind === "retry") retrySessions += 1;
			this.liveOwnedJobIds.add(jobId);

			const fallbackInstanceId = this.agyServer.getSnapshot().instanceId;
			void this.activeJobsTracker.registerJob({
				id: jobId,
				pid: null,
				cli: cliDisplayName,
				model: modelLabel,
				status: "running",
				backendMode: "cli",
				startedAt,
				commentCount: moved.length,
				notes: noteTitles,
				logPath: path.join(jobsDir, `${jobId}.log`),
				agyLogPath: path.join(jobsDir, `${jobId}.agy.log`),
				projectName: resolvedProj.name || configuredProject || null,
				projectId: resolvedProj.id || null,
				instanceId: fallbackInstanceId,
				liveStep: "⏳ Démarrage…",
			});

			void runCliCommand(this.settings.directCliCommand, formatted, {
				cwd,
				jobsDir,
				jobId,
				projectName: resolvedProj.id || configuredProject,
				disablePerTaskRemoteControl:
					this.settings.agyServerAutoStart || this.agyServer.getSnapshot().status !== "stopped",
				onSpawn: (pid) => {
					void this.reviewStore.setWipBatchPid(jobId, pid);
					void this.activeJobsTracker.updateJobPid(jobId, pid);
				},
				onConversationId: (conversationId) => {
					void this.activeJobsTracker.updateJobMetadata(jobId, { conversationId }, true);
				},
				onProjectId: (projectId) => {
					void this.activeJobsTracker.updateJobMetadata(jobId, { projectId }, true);
				},
				onRemoteInstanceId: (liveInstanceId) => {
					void this.activeJobsTracker.updateJobMetadata(jobId, { liveInstanceId }, true);
				},
				onStepUpdate: (liveStep) => {
					void this.activeJobsTracker.updateJobMetadata(jobId, { liveStep }, false);
				},
			})
				.then(async (res) => {
					this.liveOwnedJobIds.delete(jobId);

					const finalMeta = {
						conversationId: res.conversationId || undefined,
						projectId: res.projectId || resolvedProj.id || undefined,
						instanceId: this.agyServer.getSnapshot().instanceId || fallbackInstanceId || undefined,
						liveInstanceId: res.liveInstanceId || undefined,
						agyLogPath: res.agyLogPath || undefined,
					};

					if (res.exitCode === 0) {
						const purged = await this.reviewStore.purgeWipBatch(jobId);
						await this.activeJobsTracker.completeJob(jobId, 0, null, finalMeta);
						void this.quotaTracker.refresh();
						this.refreshAllActiveUI();
						new Notice(
							`${res.displayName} finished — ${purged} comment(s) completed & purged.`,
							6000
						);
					} else {
						const rawErr = (res.streamError || res.stderr || res.stdout || "")
							.trim()
							.replace(/\s+/g, " ");
						const detail = rawErr ? rawErr.slice(0, 140) : "";
						const reason = `exit ${res.exitCode}${detail ? `: ${detail}` : ""}`;
						const restored = await this.reviewStore.restoreWipBatchAsFailed(jobId, reason);
						await this.activeJobsTracker.completeJob(
							jobId,
							res.exitCode,
							detail || null,
							finalMeta
						);
						void this.quotaTracker.refresh();
						this.refreshAllActiveUI();
						console.error("[SlideFlow CLI] Non-zero exit:", res);
						new Notice(
							`SlideFlow: ${res.displayName} failed (${reason}). ${restored} comment(s) restored as failed in queue.`,
							10000
						);
					}
				})
				.catch(async (err: any) => {
					this.liveOwnedJobIds.delete(jobId);
					const errMsg = err?.message || String(err);
					const restored = await this.reviewStore.restoreWipBatchAsFailed(jobId, errMsg);
					await this.activeJobsTracker.completeJob(jobId, -1, errMsg);
					void this.quotaTracker.refresh();
					this.refreshAllActiveUI();
					console.error("[SlideFlow CLI] Execution failed:", err);
					new Notice(
						`SlideFlow CLI error: ${errMsg}. ${restored} comment(s) restored as failed in queue.`,
						10000
					);
				});
		}

		this.refreshAllActiveUI();

		if (launchedSessions === 0) {
			return false;
		}

		const targetLabel = hubSessions > 0 ? "Antigravity Hub" : cliDisplayName;
		if (launchedSessions === 1) {
			new Notice(
				`Sent ${totalSentComments} comment(s) to ${targetLabel} (${resolvedProj.name || configuredProject}) — queue is now clear.`,
				5000
			);
		} else {
			const retryInfo = retrySessions > 0 ? ` (${retrySessions} retry + ${launchedSessions - retrySessions} new)` : "";
			new Notice(
				`Launched ${launchedSessions} separate ${targetLabel} sessions${retryInfo} for ${totalSentComments} comment(s) — queue is now clear.`,
				6500
			);
		}

		return true;
	}

	private openEditCommentById(commentId: string, anchorRect?: AnchorRect | null): void {
		if (!this.commentModal || !this.activeModal) return;
		this.slideCommentsRail?.hidePopoverImmediate();
		const comment = this.reviewStore.getAll().find((c) => c.id === commentId);
		if (!comment) return;

		const existingComments = this.reviewStore.getForSlide(
			comment.notePath,
			comment.sectionHeading
		);

		this.commentModal.open({
			noteTitle: comment.noteTitle,
			notePath: comment.notePath,
			sectionHeading: comment.sectionHeading,
			scopeLabel: comment.scopeLabel || "Selection",
			hadDiff: comment.hadDiff,
			existingComments,
			startWithVoice: false,
			anchorRect: anchorRect || null,
			highlightRange: null,
			editingComment: comment,
			slideContentEl: this.activeModal.getContentElement(),
			isMediaZoomActive: this.activeModal.isMediaZoomActive(),
		});
	}

	private async jumpToCommentTarget(comment: ReviewComment): Promise<void> {
		const normCommentPath = normalizeVaultPath(comment.notePath);
		if (normCommentPath === normalizeVaultPath(this.activeSourcePath)) {
			const match = this.flatNodes.find((n) => n.title === comment.sectionHeading);
			if (match) {
				if (this.currentNode && match.id === this.currentNode.id) {
					return;
				}
				await this.goToNode(match, 'jump', 'start');
				return;
			}
		}
		// If the comment lives in a parent note already open higher in the stack, pop back to it cleanly
		// instead of pushing a duplicate loop frame.
		const stackIdx = this.documentStack.findIndex(
			(frame) => normalizeVaultPath(frame.filePath) === normCommentPath
		);
		if (stackIdx !== -1) {
			while (this.documentStack.length > stackIdx) {
				await this.popDocumentStack();
			}
			const match = this.flatNodes.find((n) => n.title === comment.sectionHeading);
			if (match && (!this.currentNode || match.id !== this.currentNode.id)) {
				await this.goToNode(match, 'jump', 'start');
			}
			return;
		}
		await this.handleInternalLinkClick(`${comment.notePath}#${comment.sectionHeading}`, true);
	}

	private async jumpAndEditComment(comment: ReviewComment): Promise<void> {
		if (!isGeneralComment(comment)) {
			await this.jumpToCommentTarget(comment);
		}
		if (!this.commentModal || !this.currentNode || !this.activeModal) return;

		const existingComments = isGeneralComment(comment)
			? this.reviewStore.getAll().filter(isGeneralComment)
			: this.reviewStore.getForSlide(comment.notePath, comment.sectionHeading);

		this.commentModal.open({
			noteTitle: isGeneralComment(comment) ? "General" : comment.noteTitle,
			notePath: comment.notePath,
			sectionHeading: isGeneralComment(comment) ? "General" : comment.sectionHeading,
			scopeLabel: isGeneralComment(comment) ? "General" : comment.scopeLabel || "Slide",
			hadDiff: comment.hadDiff,
			existingComments,
			startWithVoice: false,
			anchorRect: null,
			highlightRange: null,
			editingComment: comment,
			slideContentEl: this.activeModal.getContentElement(),
			isMediaZoomActive: this.activeModal.isMediaZoomActive(),
		});
	}

	private getNavigableNodes(): SectionNode[] {
		return this.flatNodes.filter(
			(n) => (this.diffEnabled || !n.isVirtualDeleted) && !this.isSkippedEmptySlide(n)
		);
	}

	private updateSlideCounter() {
		if (!this.activeModal || !this.currentNode) return;
		const nav = this.getNavigableNodes();
		const total = nav.length > 1 ? nav.length - 1 : 1;
		const idx = nav.findIndex(n => n.id === this.currentNode?.id);
		let current: number;
		if (idx >= 0) {
			current = nav.length > 1 ? Math.max(1, idx) : 1;
		} else {
			const currFlatIdx = this.currentNode.flatIndex ?? 0;
			const passedCount = nav.filter(
				(n) => (nav.length === 1 || n.level > 0) && (n.flatIndex ?? 0) <= currFlatIdx
			).length;
			current = Math.max(1, Math.min(total, passedCount));
		}
		this.activeModal.setCounter(current, total);
	}

	private handleNextNavigation() {
		if (this.activeModal) {
			const handled = this.activeModal.handleNext();
			if (!handled) {
				this.nextSlide();
			}
		} else {
			this.nextSlide();
		}
	}

	private handlePrevNavigation() {
		if (this.activeModal) {
			const handled = this.activeModal.handlePrev();
			if (!handled) {
				this.prevSlide();
			}
		} else {
			this.prevSlide();
		}
	}

	private fastJumpNext() {
		if (this.activeModal?.isPdfZoomActive()) {
			this.activeModal.scrollPdfZoom("down", 0.45);
			return;
		}
		if (this.activeModal?.isTableZoomActive()) {
			this.activeModal.stepTableZoomRow("down");
			return;
		}
		if (this.activeModal?.isMediaZoomActive()) {
			return;
		}
		this.activeModal?.stepReadingFocus("down");
	}

	private fastJumpPrev() {
		if (this.activeModal?.isPdfZoomActive()) {
			this.activeModal.scrollPdfZoom("up", 0.45);
			return;
		}
		if (this.activeModal?.isTableZoomActive()) {
			this.activeModal.stepTableZoomRow("up");
			return;
		}
		if (this.activeModal?.isMediaZoomActive()) {
			return;
		}
		this.activeModal?.stepReadingFocus("up");
	}

	private async handleExternalPdfLinkClick(fileUrl: string): Promise<void> {
		if (!this.activeModal) return;
		try {
			const hashIdx = fileUrl.indexOf("#");
			const basePart = hashIdx >= 0 ? fileUrl.slice(0, hashIdx) : fileUrl;
			const hashPart = hashIdx >= 0 ? fileUrl.slice(hashIdx) : "";

			let decodedPath = decodeURIComponent(basePart.replace(/^file:\/\//i, ""));
			if (process.platform === "win32") {
				decodedPath = decodedPath.replace(/^\/([a-zA-Z]:)/, "$1").replace(/\//g, "\\");
			}

			// If this local PDF lives inside the vault, open it as SlideFlow slides with cached diffs & Original PDF toggle!
			const vaultBase = this.reviewStore.getVaultBasePath();
			if (vaultBase) {
				const rel = path.relative(vaultBase, decodedPath);
				if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
					const vaultRel = rel.replace(/\\/g, "/");
					const vaultFile = this.app.vault.getAbstractFileByPath(vaultRel);
					if (vaultFile instanceof TFile && vaultFile.extension.toLowerCase() === "pdf") {
						await this.openVaultPdfAsSubDocument(vaultFile, hashPart, false);
						return;
					}
				}
			}

			await this.activeModal.openLocalFilePdfZoom(decodedPath, hashPart);
		} catch (err: any) {
			console.error("[SlideFlow] Failed opening local PDF:", err);
			new Notice(`SlideFlow PDF error: ${err?.message || String(err)}`);
		}
	}

	/**
	 * Opens any vault PDF inside SlideFlow as virtual Markdown slides (zero `.md` note in vault),
	 * preserving the parent document on `documentStack` so `Esc` returns cleanly, loading cached diffs
	 * automatically, and optionally opening the Original PDF overlay on `#page=N` or jumping to `#Section`.
	 */
	private async openVaultPdfAsSubDocument(
		targetFile: TFile,
		subpath: string = "",
		allowAncestorJump: boolean = false
	): Promise<void> {
		if (!this.activeModal) {
			await this.startPresentationForPdfFile(targetFile, subpath);
			return;
		}
		const decodedRef = subpath ? `${targetFile.path}${subpath}` : targetFile.path;
		if (!allowAncestorJump && this.isLinkAlreadyOpenInStack(targetFile.path, decodedRef)) {
			return;
		}

		// Same PDF already active: handle `#page=N` or `#Section` anchor directly
		if (normalizeVaultPath(targetFile.path) === normalizeVaultPath(this.activeSourcePath)) {
			const cleanSub = subpath.replace(/^#/, "").trim();
			if (!cleanSub) return;
			const pageMatch = cleanSub.match(/^page=(\d+)/i);
			if (pageMatch) {
				const pNum = parseInt(pageMatch[1], 10);
				if (!Number.isNaN(pNum) && pNum >= 1) {
					await this.toggleOriginalPdfView(pNum);
				}
				return;
			}
			const anchorQuery = cleanSub.toLowerCase();
			const match =
				this.flatNodes.find((n) => {
					const titleLower = n.title.toLowerCase().trim();
					return (
						titleLower === anchorQuery ||
						titleLower.replace(/^[#\s\d.\-_]+/, "") === anchorQuery.replace(/^[#\s\d.\-_]+/, "") ||
						titleLower.includes(anchorQuery) ||
						anchorQuery.includes(titleLower)
					);
				}) || null;
			if (match) {
				if (this.activeModal.isMediaZoomActive()) {
					this.activeModal.closeMediaZoom(false);
				}
				await this.goToNode(match, "jump", "start");
			}
			return;
		}

		await this.baselinesStore.reload().catch((err) => {
			console.error("[SlideFlow] Failed reading unread_baselines.json:", err);
		});

		let statusNotice: Notice | null = null;
		const hideStatusNotice = () => {
			if (statusNotice) {
				statusNotice.hide();
				statusNotice = null;
			}
		};
		let conv: PdfConversionResult;
		try {
			conv = await this.pdfSlideCache.prepareVaultPdf(
				this.app,
				targetFile,
				this.getPluginDirAbsPath(),
				this.baselinesStore,
				(msg) => {
					hideStatusNotice();
					statusNotice = new Notice(msg, 0);
				}
			);
		} catch (err: any) {
			hideStatusNotice();
			console.error("[SlideFlow] Failed converting vault PDF to slides:", err);
			new Notice(`SlideFlow PDF error: ${err?.message || String(err)}`, 9000);
			return;
		}
		hideStatusNotice();

		if (!this.activeModal) return;

		const currentFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
		const activeFileBasename =
			currentFile instanceof TFile
				? currentFile.basename
				: this.activeSourcePath.split("/").pop()?.replace(/\.(md|pdf)$/i, "") || "Main note";

		if (this.currentNode && this.rootNode) {
			this.finalizeSessionValidatedNode(this.currentNode);
			this.documentStack.push({
				filePath: this.activeSourcePath,
				fileTitle: activeFileBasename,
				currentNode: this.currentNode,
				flatNodes: this.flatNodes,
				rootNode: this.rootNode,
				diffContext: this.activeDiffContext,
				diffEnabled: this.diffEnabled,
				isPdf: this.activeIsPdf,
				pdfSha256: this.activePdfSha256,
				pdfLinePages: this.activePdfLinePages,
				pdfPageCount: this.activePdfPageCount,
				pdfAssetsDir: this.activePdfAssetsDir,
				readingFocusActive: this.activeModal.isReadingFocusActive(),
				readingFocusIndex: this.activeModal.getReadingFocusIndex(),
				focusedLinkIndex: this.activeModal.getFocusedLinkIndex(),
				zoomIndex:
					this.activeModal.isMediaZoomActive() && !this.activeModal.isPdfZoomActive()
						? this.activeModal.getActiveZoomIndex()
						: -1,
				zoomTableRowIndex: this.activeModal.isTableZoomActive()
					? this.activeModal.getZoomTableRowIndex()
					: -1,
			});
		}

		this.applyActivePdfState(conv);
		this.activeLoadedMarkdown = conv.markdown;
		this.activeSourcePath = targetFile.path;

		const parsed = parseMarkdownSections(conv.markdown);
		this.rootNode = parsed.root;
		this.flatNodes = parsed.flatNodes;

		let initialNode: SectionNode | null = null;
		let openOriginalPage: number | null = null;
		const cleanSub = subpath.replace(/^#/, "").trim();
		if (cleanSub) {
			const pageMatch = cleanSub.match(/^page=(\d+)/i);
			if (pageMatch) {
				const pNum = parseInt(pageMatch[1], 10);
				if (!Number.isNaN(pNum) && pNum >= 1) {
					openOriginalPage = pNum;
					// Also land on the slide closest to that page so returning to slides stays aligned!
					const bestSlide = this.flatNodes.find(
						(n) =>
							!n.isVirtualDeleted &&
							n.level > 0 &&
							getPdfPageForLine(conv.linePages, n.lineStart, conv.pageCount) >= pNum
					);
					if (bestSlide) initialNode = bestSlide;
				}
			} else {
				const anchorQuery = cleanSub.toLowerCase();
				initialNode =
					this.flatNodes.find((n) => {
						const titleLower = n.title.toLowerCase().trim();
						return (
							titleLower === anchorQuery ||
							titleLower.replace(/^[#\s\d.\-_]+/, "") === anchorQuery.replace(/^[#\s\d.\-_]+/, "") ||
							titleLower.includes(anchorQuery) ||
							anchorQuery.includes(titleLower)
						);
					}) ||
					this.flatNodes.find((n) => n.contentMarkdown.toLowerCase().includes(anchorQuery)) ||
					null;
			}
		}

		const hasPreamble =
			this.flatNodes.length > 1 &&
			hasSubstantivePreamble(conv.markdown, this.flatNodes[1].lineStart);
		this.currentNode =
			initialNode ||
			(this.flatNodes.length > 1 && !hasPreamble ? this.flatNodes[1] : this.rootNode);

		const diffInit = await this.computeDiffForLoadedNote(targetFile.path, conv.markdown, this.flatNodes);
		this.activeDiffContext = diffInit.ctx;
		this.diffEnabled = diffInit.autoEnable;
		this.currentNode = this.resolveNavigableTarget(this.currentNode) || this.currentNode || this.rootNode;
		if (!diffInit.ctx) {
			await this.syncValidatedPdfCacheStateIfClean();
		}

		if (this.activeModal && this.currentNode) {
			this.activeModal.closeMediaZoom(false);
			this.activeModal.cancelScrollAnimation(false);
			await this.activeModal.updateSlide(
				this.currentNode,
				this.activeSourcePath,
				"zoom-in",
				"start",
				this.buildSlideRenderDecoration(this.currentNode)
			);
			this.updateSlideCounter();
			this.updateCockpitUI();
			this.applyCurrentSlideHighlights();
			this.activeModal.showSubNoteBanner(
				targetFile.name,
				() => void this.popDocumentStack(),
				"PDF"
			);
		}

		if (this.tocComp && this.currentNode) {
			this.tocComp.update(this.currentNode, this.flatNodes, this.buildTOCVisualMeta());
		}

		if (openOriginalPage !== null) {
			await this.toggleOriginalPdfView(openOriginalPage);
		}
	}

	private async handleInternalLinkClick(linkpath: string, allowAncestorJump: boolean = false) {
		let decodedLink = linkpath;
		try {
			decodedLink = decodeURIComponent(linkpath);
		} catch {
			decodedLink = linkpath;
		}

		if (decodedLink.startsWith("#")) {
			const anchorQuery = decodedLink.substring(1).trim().toLowerCase();
			const targetNode = this.flatNodes.find(n => {
				const titleLower = n.title.toLowerCase().trim();
				return titleLower === anchorQuery ||
					titleLower.replace(/^[#\s\d\.\-_]+/, '') === anchorQuery.replace(/^[#\s\d\.\-_]+/, '') ||
					titleLower.includes(anchorQuery) ||
					anchorQuery.includes(titleLower);
			}) || this.flatNodes.find(n => n.contentMarkdown.toLowerCase().includes(anchorQuery));

			if (targetNode) {
				await this.goToNode(targetNode, 'zoom-in', 'start');
			} else {
				new Notice("Section not found in presentation.");
			}
			return;
		}

		const targetFile = this.resolveLinkTargetFile(decodedLink, this.activeSourcePath);
		if (targetFile && targetFile instanceof TFile) {
			// Local vault PDF clicked -> open as SlideFlow Markdown slides with cached diffs & Original PDF toggle!
			if (targetFile.extension.toLowerCase() === "pdf") {
				const hashIdx = decodedLink.indexOf("#");
				const subpath = hashIdx >= 0 ? decodedLink.slice(hashIdx) : "";
				await this.openVaultPdfAsSubDocument(targetFile, subpath, allowAncestorJump);
				return;
			}

			if (!allowAncestorJump && this.isLinkAlreadyOpenInStack(targetFile.path, decodedLink)) {
				return;
			}

			const currentFile = this.app.vault.getAbstractFileByPath(this.activeSourcePath);
			const activeFileBasename = (currentFile instanceof TFile)
				? currentFile.basename
				: (this.activeSourcePath.split('/').pop()?.replace(/\.md$/, '') || "Main note");

			if (targetFile.path === this.activeSourcePath && decodedLink.includes("#")) {
				const anchorQuery = decodedLink.split("#")[1].trim().toLowerCase();
				const targetNode = this.flatNodes.find(n => {
					const titleLower = n.title.toLowerCase().trim();
					return titleLower === anchorQuery ||
						titleLower.replace(/^[#\s\d\.\-_]+/, '') === anchorQuery.replace(/^[#\s\d\.\-_]+/, '') ||
						titleLower.includes(anchorQuery) ||
						anchorQuery.includes(titleLower);
				}) || this.flatNodes.find(n => n.contentMarkdown.toLowerCase().includes(anchorQuery));

				if (targetNode) {
					await this.goToNode(targetNode, 'zoom-in', 'start');
				} else {
					new Notice("Section not found in presentation.");
				}
				return;
			}

			if (this.currentNode && this.rootNode) {
				this.finalizeSessionValidatedNode(this.currentNode);
				this.documentStack.push({
					filePath: this.activeSourcePath,
					fileTitle: activeFileBasename,
					currentNode: this.currentNode,
					flatNodes: this.flatNodes,
					rootNode: this.rootNode,
					diffContext: this.activeDiffContext,
					diffEnabled: this.diffEnabled,
					isPdf: this.activeIsPdf,
					pdfSha256: this.activePdfSha256,
					pdfLinePages: this.activePdfLinePages,
					pdfPageCount: this.activePdfPageCount,
					pdfAssetsDir: this.activePdfAssetsDir,
					readingFocusActive: this.activeModal?.isReadingFocusActive() ?? false,
					readingFocusIndex: this.activeModal?.getReadingFocusIndex() ?? -1,
					focusedLinkIndex: this.activeModal?.getFocusedLinkIndex() ?? -1,
					zoomIndex: this.activeModal?.isMediaZoomActive()
						? this.activeModal.getActiveZoomIndex()
						: -1,
					zoomTableRowIndex: this.activeModal?.isTableZoomActive()
						? this.activeModal.getZoomTableRowIndex()
						: -1,
				});
			}

			await this.baselinesStore.reload().catch((err) => {
			console.error("[SlideFlow] Failed reading unread_baselines.json:", err);
		});

			this.resetActivePdfState();
			const markdownText = await this.readFreshMarkdownForFile(targetFile);
			this.activeLoadedMarkdown = markdownText;
			const parsed = parseMarkdownSections(markdownText);

			this.activeSourcePath = targetFile.path;
			this.rootNode = parsed.root;
			this.flatNodes = parsed.flatNodes;

			let initialNode: SectionNode | null = null;
			if (decodedLink.includes("#")) {
				const anchorQuery = decodedLink.split("#")[1].trim().toLowerCase();
				initialNode = this.flatNodes.find(n => {
					const titleLower = n.title.toLowerCase().trim();
					return titleLower === anchorQuery ||
						titleLower.replace(/^[#\s\d\.\-_]+/, '') === anchorQuery.replace(/^[#\s\d\.\-_]+/, '') ||
						titleLower.includes(anchorQuery) ||
						anchorQuery.includes(titleLower);
				}) || this.flatNodes.find(n => n.contentMarkdown.toLowerCase().includes(anchorQuery)) || null;
			}

			const hasPreamble =
				this.flatNodes.length > 1 &&
				hasSubstantivePreamble(markdownText, this.flatNodes[1].lineStart);
			this.currentNode =
				initialNode ||
				(this.flatNodes.length > 1 && !hasPreamble ? this.flatNodes[1] : this.rootNode);

			const diffInit = await this.computeDiffForLoadedNote(targetFile.path, markdownText, this.flatNodes);
			this.activeDiffContext = diffInit.ctx;
			this.diffEnabled = diffInit.autoEnable;
			this.currentNode = this.resolveNavigableTarget(this.currentNode);

			if (this.activeModal && this.currentNode) {
				this.activeModal.closeMediaZoom(false);
				this.activeModal.cancelScrollAnimation(false);
				await this.activeModal.updateSlide(
					this.currentNode,
					this.activeSourcePath,
					'zoom-in',
					'start',
					this.buildSlideRenderDecoration(this.currentNode)
				);
				this.updateSlideCounter();
				this.updateCockpitUI();
				this.applyCurrentSlideHighlights();
				this.activeModal.showSubNoteBanner(targetFile.basename, () => void this.popDocumentStack());
			}

			if (this.tocComp && this.currentNode) {
				this.tocComp.update(this.currentNode, this.flatNodes, this.buildTOCVisualMeta());
			}
		} else {
			new Notice(`File or section not found: ${decodedLink}`);
		}
	}

	private async popDocumentStack() {
		if (this.documentStack.length === 0) return;

		if (this.currentNode) {
			this.finalizeSessionValidatedNode(this.currentNode);
		}
		const parentFrame = this.documentStack.pop()!;
		this.activeSourcePath = parentFrame.filePath;
		await this.baselinesStore.reload().catch((err) => {
			console.error("[SlideFlow] Failed reading unread_baselines.json:", err);
		});

		const parentFile = this.app.vault.getAbstractFileByPath(parentFrame.filePath);
		if (parentFrame.isPdf && parentFile instanceof TFile && parentFile.extension.toLowerCase() === "pdf") {
			try {
				const conv = await this.pdfSlideCache.prepareVaultPdf(
					this.app,
					parentFile,
					this.getPluginDirAbsPath(),
					this.baselinesStore
				);
				this.applyActivePdfState(conv);
				this.activeLoadedMarkdown = conv.markdown;
				const parsed = parseMarkdownSections(conv.markdown);
				this.rootNode = parsed.root;
				this.flatNodes = parsed.flatNodes;

				const diffInit = await this.computeDiffForLoadedNote(
					parentFile.path,
					conv.markdown,
					this.flatNodes
				);
				this.activeDiffContext = diffInit.ctx;
				this.diffEnabled = diffInit.ctx
					? parentFrame.diffEnabled || diffInit.autoEnable
					: false;
				const matched = this.findMatchingNodeAfterReload(
					this.flatNodes,
					parentFrame.currentNode
				);
				this.currentNode = this.resolveNavigableTarget(matched) || matched || this.rootNode;
			} catch {
				this.activeIsPdf = true;
				this.activePdfSha256 = parentFrame.pdfSha256 || "";
				this.activePdfLinePages = parentFrame.pdfLinePages || [];
				this.activePdfPageCount = parentFrame.pdfPageCount || 0;
				this.activePdfAssetsDir = parentFrame.pdfAssetsDir || null;
				this.flatNodes = parentFrame.flatNodes;
				this.rootNode = parentFrame.rootNode;
				this.currentNode = parentFrame.currentNode;
				this.activeDiffContext = parentFrame.diffContext;
				this.diffEnabled = parentFrame.diffEnabled;
				this.reconcileActiveDiffWithBaselines();
			}
		} else if (parentFile instanceof TFile) {
			this.resetActivePdfState();
			// Always re-read parent note fresh from disk on pop (e.g. `🎯 Projets.md` updated while reviewing a project!)
			const freshMarkdown = await this.readFreshMarkdownForFile(parentFile);
			this.activeLoadedMarkdown = freshMarkdown;
			const parsed = parseMarkdownSections(freshMarkdown);
			this.rootNode = parsed.root;
			this.flatNodes = parsed.flatNodes;

			const diffInit = await this.computeDiffForLoadedNote(
				parentFile.path,
				freshMarkdown,
				this.flatNodes
			);
			this.activeDiffContext = diffInit.ctx;
			this.diffEnabled = diffInit.ctx
				? parentFrame.diffEnabled || diffInit.autoEnable
				: false;
			const matched = this.findMatchingNodeAfterReload(
				this.flatNodes,
				parentFrame.currentNode
			);
			this.currentNode = this.resolveNavigableTarget(matched) || matched || this.rootNode;
		} else {
			this.resetActivePdfState();
			this.flatNodes = parentFrame.flatNodes;
			this.rootNode = parentFrame.rootNode;
			this.currentNode = parentFrame.currentNode;
			this.activeDiffContext = parentFrame.diffContext;
			this.diffEnabled = parentFrame.diffEnabled;
			this.reconcileActiveDiffWithBaselines();
		}

		if (this.activeModal && this.currentNode) {
			this.activeModal.closeMediaZoom(false);
			this.activeModal.cancelScrollAnimation(false);
			await this.activeModal.updateSlide(
				this.currentNode,
				this.activeSourcePath,
				'zoom-out',
				'start',
				this.buildSlideRenderDecoration(this.currentNode),
				parentFrame.readingFocusActive !== undefined
					? {
							active: parentFrame.readingFocusActive,
							index: Math.max(0, parentFrame.readingFocusIndex ?? 0),
							scrollIntoView: true,
							focusedLinkIndex:
								typeof parentFrame.focusedLinkIndex === "number" && parentFrame.focusedLinkIndex >= 0
									? parentFrame.focusedLinkIndex
									: undefined,
					  }
					: undefined,
				typeof parentFrame.zoomIndex === "number" && parentFrame.zoomIndex >= 0
					? {
							zoomIndex: parentFrame.zoomIndex,
							tableRowIndex:
								typeof parentFrame.zoomTableRowIndex === "number" && parentFrame.zoomTableRowIndex >= 0
									? parentFrame.zoomTableRowIndex
									: undefined,
					  }
					: undefined
			);
			if (this.documentStack.length > 0) {
				this.activeModal.showSubNoteBanner(
					parentFrame.fileTitle,
					() => void this.popDocumentStack(),
					parentFrame.isPdf ? "PDF" : "Sub-note"
				);
			} else {
				this.activeModal.hideSubNoteBanner();
			}
			this.updateSlideCounter();
			this.updateCockpitUI();
			this.applyCurrentSlideHighlights();
		}

		if (this.tocComp && this.currentNode) {
			this.tocComp.update(this.currentNode, this.flatNodes, this.buildTOCVisualMeta());
		}
	}

	private async goToNode(
		node: SectionNode,
		overrideDirection?: 'next' | 'prev' | 'zoom-in' | 'zoom-out' | 'jump',
		enterFrom: 'start' | 'end' = 'start'
	): Promise<void> {
		const prevNode = this.currentNode;
		const direction = overrideDirection ?? computeDirection(prevNode, node);
		if (prevNode && prevNode.id !== node.id) {
			this.finalizeSessionValidatedNode(prevNode);
		}
		this.currentNode = node;
		if (this.activeModal && this.currentNode) {
			await this.activeModal.updateSlide(
				this.currentNode,
				this.activeSourcePath,
				direction,
				enterFrom,
				this.buildSlideRenderDecoration(this.currentNode)
			);
			this.updateSlideCounter();
			this.updateCockpitUI();
			this.applyCurrentSlideHighlights();
		}
		if (this.tocComp && this.currentNode) {
			this.tocComp.update(this.currentNode, this.flatNodes, this.buildTOCVisualMeta());
		}
	}

	private nextSlide() {
		if (!this.currentNode) return;
		const nav = this.getNavigableNodes();
		const idx = nav.findIndex(n => n.id === this.currentNode?.id);
		if (idx === -1) {
			// Current slide became skipped after its deleted-body diff was validated/commented:
			// always advance strictly forward in document order and NEVER fall back to `0. Full document`.
			const currFlatIdx =
				this.currentNode.flatIndex ??
				this.flatNodes.findIndex((n) => n.id === this.currentNode?.id);
			const nextForward = nav.find(
				(n) => (nav.length === 1 || n.level > 0) && (n.flatIndex ?? 0) > currFlatIdx
			);
			if (nextForward) {
				void this.goToNode(nextForward, 'next', 'start');
			} else {
				new Notice("End of presentation reached.");
			}
			return;
		}
		if (idx >= 0 && idx < nav.length - 1) {
			void this.goToNode(nav[idx + 1], undefined, 'start');
		} else if (idx === nav.length - 1) {
			new Notice("End of presentation reached.");
		}
	}

	private prevSlide(enterFrom: 'start' | 'end' = 'end') {
		if (!this.currentNode) return;
		const nav = this.getNavigableNodes();
		const idx = nav.findIndex(n => n.id === this.currentNode?.id);
		if (idx === -1) {
			const currFlatIdx =
				this.currentNode.flatIndex ??
				this.flatNodes.findIndex((n) => n.id === this.currentNode?.id);
			let prevBackward: SectionNode | null = null;
			for (let i = nav.length - 1; i >= 0; i--) {
				const candidate = nav[i];
				if ((nav.length === 1 || candidate.level > 0) && (candidate.flatIndex ?? 0) < currFlatIdx) {
					prevBackward = candidate;
					break;
				}
			}
			if (prevBackward) {
				void this.goToNode(prevBackward, 'prev', enterFrom);
			} else if (this.documentStack.length > 0) {
				void this.popDocumentStack();
			} else {
				new Notice("Beginning of presentation reached.");
			}
			return;
		}
		if (idx > 0) {
			void this.goToNode(nav[idx - 1], undefined, enterFrom);
		} else {
			if (this.documentStack.length > 0) {
				void this.popDocumentStack();
			} else {
				new Notice("Beginning of presentation reached.");
			}
		}
	}

	private closePresentation() {
		this.sessionValidatedInlineDelIds.clear();
		this.sessionValidatedSkippedChildIds.clear();
		if (this.exitConfirmModal) {
			this.exitConfirmModal.close();
			this.exitConfirmModal = null;
		}
		if (this.commentModal) {
			this.commentModal.close(false);
			this.commentModal = null;
		}
		if (this.reviewDrawer) {
			this.reviewDrawer.close(false);
			this.reviewDrawer = null;
		}
		if (this.slideCommentsRail) {
			this.slideCommentsRail.destroy();
			this.slideCommentsRail = null;
		}
		if (this.activeModal) {
			const modal = this.activeModal;
			this.activeModal = null;
			modal.close();
		} else {
			this.cleanupNavigation();
			void this.jumpToCurrentSlideInEditor();
		}
	}

	private async jumpToCurrentSlideInEditor() {
		if (!this.activeSourcePath) return;
		if (this.activeIsPdf || isPdfVaultPath(this.activeSourcePath)) {
			// Virtual slides from a PDF have no Markdown editor buffer to scroll
			return;
		}

		const targetPath = this.activeSourcePath;
		const targetLine = this.currentNode ? Math.max(0, this.currentNode.lineStart) : 0;

		let view = this.app.workspace.getActiveViewOfType(MarkdownView);

		if (!view || !view.file || view.file.path !== targetPath) {
			const targetFile = this.app.vault.getAbstractFileByPath(targetPath);
			if (targetFile instanceof TFile) {
				const leaves = this.app.workspace.getLeavesOfType("markdown");
				const matchingLeaf = leaves.find(l => (l.view as MarkdownView)?.file?.path === targetPath);
				if (matchingLeaf) {
					this.app.workspace.setActiveLeaf(matchingLeaf, { focus: true });
					view = matchingLeaf.view as MarkdownView;
				} else {
					const leaf = this.app.workspace.getLeaf(false);
					await leaf.openFile(targetFile);
					view = this.app.workspace.getActiveViewOfType(MarkdownView);
				}
			}
		}

		if (view && view.editor) {
			const editor = view.editor;
			const totalLines = editor.lineCount();
			const clampedLine = Math.min(Math.max(0, targetLine), Math.max(0, totalLines - 1));

			editor.setCursor({ line: clampedLine, ch: 0 });
			editor.scrollIntoView(
				{
					from: { line: clampedLine, ch: 0 },
					to: { line: clampedLine, ch: 0 }
				},
				true
			);
			view.editor.focus();
		}
	}

	private cleanupNavigation() {
		this.detachLiveVaultWatcher();
		if (this.keyboardNav) {
			this.keyboardNav.detach();
			this.keyboardNav = null;
		}
		if (this.tocComp) {
			this.tocComp.destroy();
			this.tocComp = null;
		}
		this.voiceService?.scheduleIdleShutdown(120000);
	}
}

export class SlideFlowSettingTab extends PluginSettingTab {
	plugin: SlideFlowPlugin;

	constructor(app: App, plugin: SlideFlowPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "SlideFlow" });

		const setting = new Setting(containerEl)
			.setName("Transition animation duration")
			.setDesc(`Current duration: ${this.plugin.settings.transitionDuration}s`)
			.addSlider(slider =>
				slider
					.setLimits(0.2, 1.5, 0.05)
					.setValue(this.plugin.settings.transitionDuration)
					.setDynamicTooltip()
					.onChange(async (value) => {
						const roundedValue = Math.round(value * 100) / 100;
						this.plugin.settings.transitionDuration = roundedValue;
						await this.plugin.saveSettings();
						setting.setDesc(`Current duration: ${roundedValue}s`);
					})
			);

		new Setting(containerEl)
			.setName("Smooth scroll duration")
			.setDesc("Adjust the vertical scrolling animation duration (in seconds) for slide text.")
			.addSlider(slider =>
				slider
					.setLimits(0.5, 4.0, 0.1)
					.setValue(this.plugin.settings.scrollDuration)
					.setDynamicTooltip()
					.onChange(async (value) => {
						const roundedValue = Math.round(value * 10) / 10;
						this.plugin.settings.scrollDuration = roundedValue;
						await this.plugin.saveSettings();
					})
			);

		const zoomSetting = new Setting(containerEl)
			.setName("Default zoom / scale level")
			.setDesc(`Current scale: ${Math.round((this.plugin.settings.zoomLevel || 1.0) * 100)}%`)
			.addSlider(slider =>
				slider
					.setLimits(0.7, 2.0, 0.05)
					.setValue(this.plugin.settings.zoomLevel || 1.0)
					.setDynamicTooltip()
					.onChange(async (value) => {
						const roundedValue = Math.round(value * 100) / 100;
						this.plugin.settings.zoomLevel = roundedValue;
						await this.plugin.saveSettings();
						zoomSetting.setDesc(`Current scale: ${Math.round(roundedValue * 100)}%`);
					})
			);

		containerEl.createEl("h3", { text: "Diffs (_agents/unread_baselines.json)" });

		const diffThreshSetting = new Setting(containerEl)
			.setName("Block diff threshold (%)")
			.setDesc(`Above ${Math.round(this.plugin.settings.blockDiffThreshold * 100)}% modified tokens, switches paragraph to full red/green block diff (default: 25%). Slide diffs are marked as read only when you comment or press Ctrl+Enter.`)
			.addSlider(slider =>
				slider
					.setLimits(10, 80, 5)
					.setValue(Math.round(this.plugin.settings.blockDiffThreshold * 100))
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.blockDiffThreshold = value / 100;
						await this.plugin.saveSettings();
						diffThreshSetting.setDesc(`Above ${value}% modified tokens, switches paragraph to full red/green block diff (default: 25%). Slide diffs are marked as read only when you comment or press Ctrl+Enter.`);
					})
			);

		containerEl.createEl("h3", { text: "Direct CLI Execution (Optional)" });

		new Setting(containerEl)
			.setName("Send comments directly to CLI (instead of clipboard)")
			.setDesc(
				"When enabled, Ctrl+Enter on a slide only validates its diff. Pressing Ctrl+Enter on exit or inside the Review Queue (R) runs the command below with the XML /one-shot payload, and sent comments are automatically cleared once the command exits with code 0. When disabled, comments persist until manually cleared via Clear queue."
			)
			.addToggle(toggle =>
				toggle
					.setValue(this.plugin.settings.directCliEnabled)
					.onChange(async (val) => {
						this.plugin.settings.directCliEnabled = val;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("CLI command template")
			.setDesc(
				"Terminal command with {{COMMENTS}} marking where the XML /one-shot payload is injected. For `agy`, SlideFlow routes directly through the running Antigravity Desktop Hub (native project & single Remote Control, honoring `--model` and `/one-shot`), falling back to `agy` CLI (`--project <id>`, `--output-format stream-json`, `--log-file`) only when Antigravity Desktop is closed."
			)
			.addTextArea(text => {
				text
					.setPlaceholder(DEFAULT_CLI_COMMAND)
					.setValue(this.plugin.settings.directCliCommand)
					.onChange(async (val) => {
						this.plugin.settings.directCliCommand = val.trim() || DEFAULT_CLI_COMMAND;
						await this.plugin.saveSettings();
					});
				text.inputEl.rows = 3;
				text.inputEl.addClass("slideflow-settings-cli-textarea");
			});

		new Setting(containerEl)
			.setName("AGY Project (name or ID)")
			.setDesc(
				"Antigravity project required for all SlideFlow `agy` runs and the AGY sidebar (resolved by ID, name, or vault folder across PCs; default: Obsidian). Fail-Fast: refuses to launch if this project cannot be resolved."
			)
			.addText(text =>
				text
					.setPlaceholder("Obsidian")
					.setValue(this.plugin.settings.agyProjectName)
					.onChange(async (val) => {
						this.plugin.settings.agyProjectName = val.trim() || "Obsidian";
						await this.plugin.saveSettings();
						this.plugin.onAgyServerConfigChanged();
					})
			);

		new Setting(containerEl)
			.setName("Auto-start AGY Remote Control server with Obsidian")
			.setDesc(
				"Automatically attaches to the running Antigravity Desktop Hub (unified Remote Control) when open, and falls back to an auto-reconnecting `agy remote-control serve` daemon only when Antigravity Desktop is closed."
			)
			.addToggle(toggle =>
				toggle
					.setValue(this.plugin.settings.agyServerAutoStart)
					.onChange(async (val) => {
						this.plugin.settings.agyServerAutoStart = val;
						await this.plugin.saveSettings();
						this.plugin.applyAgyServerAutoStartToggle(val);
					})
			);

		new Setting(containerEl)
			.setName("AGY Remote Control server name")
			.setDesc(
				`Instance name displayed on antigravity.google.com (leave empty for automatic \`${getDefaultAgyServerName()}\`; restart server from the sidebar after changing).`
			)
			.addText(text =>
				text
					.setPlaceholder(getDefaultAgyServerName())
					.setValue(this.plugin.settings.agyServerName)
					.onChange(async (val) => {
						this.plugin.settings.agyServerName = val.trim();
						await this.plugin.saveSettings();
						this.plugin.onAgyServerConfigChanged();
					})
			);

		containerEl.createEl("h3", { text: "Dream_Inbox Watcher (Google Drive)" });

		const hasDriveClientCreds = Boolean(
			this.plugin.settings.dreamInboxClientId.trim() &&
				this.plugin.settings.dreamInboxClientSecret.trim()
		);
		const isDriveConnected = Boolean(this.plugin.settings.dreamInboxRefreshToken.trim());
		const isOAuthPending = this.plugin.isDreamInboxOAuthPending();
		const watcherSnap = this.plugin.getDreamInboxWatcherSnapshot();

		let oauthDesc = "";
		if (isOAuthPending) {
			oauthDesc = "En attente de validation dans votre navigateur…";
		} else if (isDriveConnected) {
			oauthDesc = `Connecté (${watcherSnap.statusDetail}). Scope requis : https://www.googleapis.com/auth/drive.`;
		} else if (hasDriveClientCreds) {
			oauthDesc =
				"Identifiants OAuth prêts — cliquez sur « Connecter Google Drive » (1 clic dans votre navigateur) pour accorder l'accès complet au dossier Dream_Inbox.";
		} else {
			oauthDesc =
				"Renseignez Client ID et Client Secret (application Desktop Google Cloud), puis cliquez sur « Connecter Google Drive ».";
		}

		const oauthSetting = new Setting(containerEl)
			.setName("Google Drive account (full drive scope)")
			.setDesc(oauthDesc);

		if (isOAuthPending) {
			oauthSetting.addButton((btn) =>
				btn
					.setButtonText("Annuler")
					.setWarning()
					.onClick(() => {
						this.plugin.cancelDreamInboxOAuthConnect();
						this.display();
					})
			);
		} else {
			oauthSetting.addButton((btn) => {
				btn.setButtonText(
					isDriveConnected ? "Reconnecter Google Drive" : "Connecter Google Drive"
				);
				if (!isDriveConnected) {
					btn.setCta();
				}
				btn.onClick(() => {
					void this.plugin.startDreamInboxOAuthConnect(() => this.display());
				});
			});
			if (isDriveConnected) {
				oauthSetting.addButton((btn) =>
					btn
						.setButtonText("Déconnecter")
						.setWarning()
						.onClick(async () => {
							await this.plugin.disconnectDreamInboxOAuth();
							this.display();
						})
				);
			}
		}

		new Setting(containerEl)
			.setName("Auto-start Dream_Inbox Watcher with Obsidian")
			.setDesc(
				"Automatically polls Google Drive Dream_Inbox while Obsidian is open (archive hors coffre → corbeille Drive vérifiée → file locale → Orchestrateur unique à la demande avec sous-agents par projet) and stops cleanly when Obsidian closes."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.dreamInboxAutoStart)
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxAutoStart = val;
						await this.plugin.saveSettings();
						this.plugin.applyDreamInboxAutoStartToggle(val);
					})
			);

		new Setting(containerEl)
			.setName("Google OAuth Client ID")
			.setDesc("Desktop App OAuth 2.0 Client ID from Google Cloud Console (loopback 127.0.0.1).")
			.addText((text) =>
				text
					.setPlaceholder("xxxxx.apps.googleusercontent.com")
					.setValue(this.plugin.settings.dreamInboxClientId)
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxClientId = val.trim();
						await this.plugin.saveSettings();
						this.plugin.onDreamInboxConfigChanged();
					})
			);

		new Setting(containerEl)
			.setName("Google OAuth Client Secret")
			.setDesc("Desktop App OAuth 2.0 Client Secret (stored locally in plugin data.json).")
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setPlaceholder("GOCSPX-...")
					.setValue(this.plugin.settings.dreamInboxClientSecret)
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxClientSecret = val.trim();
						await this.plugin.saveSettings();
						this.plugin.onDreamInboxConfigChanged();
					});
			});

		new Setting(containerEl)
			.setName("Google Drive folder name")
			.setDesc("Target inbox folder name on Google Drive (default: Dream_Inbox).")
			.addText((text) =>
				text
					.setPlaceholder("Dream_Inbox")
					.setValue(this.plugin.settings.dreamInboxFolderName)
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxFolderName = val.trim() || "Dream_Inbox";
						this.plugin.settings.dreamInboxFolderId = "";
						await this.plugin.saveSettings();
						this.plugin.onDreamInboxConfigChanged();
					})
			);

		new Setting(containerEl)
			.setName("Google Drive folder ID (optional cache)")
			.setDesc("Automatically resolved from the folder name if left empty.")
			.addText((text) =>
				text
					.setPlaceholder("Auto-resolved")
					.setValue(this.plugin.settings.dreamInboxFolderId)
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxFolderId = val.trim();
						await this.plugin.saveSettings();
						this.plugin.onDreamInboxConfigChanged();
					})
			);

		const pollSetting = new Setting(containerEl)
			.setName("Polling interval (seconds)")
			.setDesc(
				`Check Google Drive every ${this.plugin.settings.dreamInboxPollIntervalSec || 20}s while active.`
			)
			.addSlider((slider) =>
				slider
					.setLimits(15, 60, 5)
					.setValue(this.plugin.settings.dreamInboxPollIntervalSec || 20)
					.setDynamicTooltip()
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxPollIntervalSec = val;
						pollSetting.setDesc(`Check Google Drive every ${val}s while active.`);
						await this.plugin.saveSettings();
						this.plugin.onDreamInboxConfigChanged();
					})
			);

		new Setting(containerEl)
			.setName("Local archive directory (off-vault)")
			.setDesc("UTF-8 archive folder written BEFORE trashing each Google Doc on Drive.")
			.addText((text) =>
				text
					.setPlaceholder(getDefaultDreamInboxArchiveDir())
					.setValue(this.plugin.settings.dreamInboxArchiveDir)
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxArchiveDir = val.trim();
						await this.plugin.saveSettings();
						this.plugin.onDreamInboxConfigChanged();
					})
			);

		new Setting(containerEl)
			.setName("Reuse Orchestrator conversation across wake-ups")
			.setDesc(
				"Automatically resumes the idle Dream_Inbox Orchestrator conversation on this PC (preserving routing context and existing project subagents) until it reaches 3x the base turn limit or approaches a 2nd compaction, while the Orchestrator monitors and recycles saturated subagents via check-subagents."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.dreamInboxReuseOrchestratorConversation !== false)
					.onChange(async (val) => {
						this.plugin.settings.dreamInboxReuseOrchestratorConversation = val;
						await this.plugin.saveSettings();
						this.plugin.onDreamInboxConfigChanged();
					})
			);

		containerEl.createEl("h3", { text: "Script Wake-Up Watchers (Agnostic Sidecars)" });

		new Setting(containerEl)
			.setName("Auto-start Script Wake-Up Watchers with Obsidian")
			.setDesc(
				"Runs each registered script in _agents/slideflow_watchers.json invisibly in the background only after Obsidian Sync finishes, waking an agent in /one-shot on any non-zero exit code, error, or safety timeout (max 1 watcher per project, paused while its agent runs)."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.scriptWatchersAutoStart)
					.onChange(async (val) => {
						this.plugin.settings.scriptWatchersAutoStart = val;
						await this.plugin.saveSettings();
						this.plugin.applyScriptWatchersAutoStartToggle(val);
					})
			);

		const swPollSetting = new Setting(containerEl)
			.setName("Default check interval (minutes)")
			.setDesc(
				`Default interval for wake-up scripts: ${this.plugin.settings.scriptWatchersPollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN} min (recommended: 15 min, gated on Obsidian Sync; individual scripts may override via frontmatter or CLI when truly needed).`
			)
			.addSlider((slider) =>
				slider
					.setLimits(1, 60, 1)
					.setValue(
						this.plugin.settings.scriptWatchersPollIntervalMin ||
							DEFAULT_SCRIPT_WATCHER_POLL_MIN
					)
					.setDynamicTooltip()
					.onChange(async (val) => {
						this.plugin.settings.scriptWatchersPollIntervalMin = val;
						swPollSetting.setDesc(
							`Default interval for wake-up scripts: ${val} min (recommended: 15 min, gated on Obsidian Sync; individual scripts may override via frontmatter or CLI when truly needed).`
						);
						await this.plugin.saveSettings();
						this.plugin.onScriptWatchersConfigChanged();
					})
			);

		const swTimeoutSetting = new Setting(containerEl)
			.setName("Default script timeout (seconds)")
			.setDesc(
				`Terminate a watcher script after ${this.plugin.settings.scriptWatchersTimeoutSec || DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC}s and wake the agent with the timeout error.`
			)
			.addSlider((slider) =>
				slider
					.setLimits(10, 300, 10)
					.setValue(
						this.plugin.settings.scriptWatchersTimeoutSec ||
							DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC
					)
					.setDynamicTooltip()
					.onChange(async (val) => {
						this.plugin.settings.scriptWatchersTimeoutSec = val;
						swTimeoutSetting.setDesc(
							`Terminate a watcher script after ${val}s and wake the agent with the timeout error.`
						);
						await this.plugin.saveSettings();
						this.plugin.onScriptWatchersConfigChanged();
					})
			);

		const swSafetySetting = new Setting(containerEl)
			.setName("Default safety wake horizon (hours)")
			.setDesc(
				`Fallback safety wake after ${this.plugin.settings.scriptWatchersDefaultSafetyHours || DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS}h of continuous exit 0 when a watcher omits an explicit deadline.`
			)
			.addSlider((slider) =>
				slider
					.setLimits(1, 168, 1)
					.setValue(
						this.plugin.settings.scriptWatchersDefaultSafetyHours ||
							DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS
					)
					.setDynamicTooltip()
					.onChange(async (val) => {
						this.plugin.settings.scriptWatchersDefaultSafetyHours = val;
						swSafetySetting.setDesc(
							`Fallback safety wake after ${val}h of continuous exit 0 when a watcher omits an explicit deadline.`
						);
						await this.plugin.saveSettings();
						this.plugin.onScriptWatchersConfigChanged();
					})
			);

		new Setting(containerEl)
			.setName("Reuse same conversation on script wake-ups (default)")
			.setDesc(
				"Resumes each watcher's existing Antigravity conversation when found idle on this PC (preserves context & cache), automatically rotating to a fresh conversation when it grows too long (can be overridden per watcher via --reuse-conversation or script frontmatter)."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.scriptWatchersReuseConversation !== false)
					.onChange(async (val) => {
						this.plugin.settings.scriptWatchersReuseConversation = val;
						await this.plugin.saveSettings();
						this.plugin.onScriptWatchersConfigChanged();
					})
			);

		const swMaxTurns =
			typeof this.plugin.settings.scriptWatchersMaxTurnsBeforeRotate === "number" &&
			Number.isFinite(this.plugin.settings.scriptWatchersMaxTurnsBeforeRotate)
				? this.plugin.settings.scriptWatchersMaxTurnsBeforeRotate
				: DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE;
		const swRotateSetting = new Setting(containerEl)
			.setName("Auto-rotate conversation after N LLM turns")
			.setDesc(
				`Automatically starts a fresh conversation when the existing thread exceeds ${swMaxTurns} LLM turns (default ${DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE}, matching Antigravity's token_telemetry_cli.py ROOT threshold) OR reaches ${DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE} auto-compactions.`
			)
			.addSlider((slider) =>
				slider
					.setLimits(20, 300, 10)
					.setValue(Math.max(20, Math.min(300, swMaxTurns || DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE)))
					.setDynamicTooltip()
					.onChange(async (val) => {
						this.plugin.settings.scriptWatchersMaxTurnsBeforeRotate = val;
						swRotateSetting.setDesc(
							`Automatically starts a fresh conversation when the existing thread exceeds ${val} LLM turns (default ${DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE}, matching Antigravity's token_telemetry_cli.py ROOT threshold) OR reaches ${DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE} auto-compactions.`
						);
						await this.plugin.saveSettings();
						this.plugin.onScriptWatchersConfigChanged();
					})
			);

		containerEl.createEl("h3", { text: "Oral Positive Diffs (Single Gemini Sync File)" });

		new Setting(containerEl)
			.setName("Enable Oral Positive Diffs accumulation")
			.setDesc(
				"Automatically accumulates strictly positive Markdown diffs (additions & rewrites, zero deletions) from autonomous and oral agent runs into one single file synced to Google Drive by Gemini Sync. Rewriting the same unread section updates it in place; clearing / marking read happens only via oral instructions or manual clear."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.oralDiffsEnabled !== false)
					.onChange(async (val) => {
						this.plugin.settings.oralDiffsEnabled = val;
						await this.plugin.saveSettings();
						this.plugin.refreshAgySidebarViews();
					})
			);

		new Setting(containerEl)
			.setName("Single diffs file path (vault-relative)")
			.setDesc(
				`Vault-relative Markdown file synced to Drive by Gemini Sync (default: ${DEFAULT_ORAL_DIFFS_REL_PATH}). Keeping it under _agents/ prevents SlideFlow baseline loops while still syncing via Gemini Sync.`
			)
			.addText((text) =>
				text
					.setPlaceholder(DEFAULT_ORAL_DIFFS_REL_PATH)
					.setValue(this.plugin.settings.oralDiffsFilePath || DEFAULT_ORAL_DIFFS_REL_PATH)
					.onChange(async (val) => {
						const cleaned = val.trim().replace(/\\/g, "/").replace(/^\/+/, "");
						this.plugin.settings.oralDiffsFilePath =
							cleaned && cleaned.toLowerCase().endsWith(".md")
								? cleaned
								: DEFAULT_ORAL_DIFFS_REL_PATH;
						await this.plugin.saveSettings();
						this.plugin.refreshAgySidebarViews();
					})
			);

		containerEl.createEl("h3", { text: "NordPass CLI (Auto-Install & Silent Keep-Alive)" });

		new Setting(containerEl)
			.setName("Enable silent NordPass CLI vault keep-alive")
			.setDesc(
				`Invisibly resets NordPass CLI's ${NORDPASS_INACTIVITY_LOCK_MIN}-minute inactivity lock timer in the background (zero Windows console popup) whenever the vault is already unlocked. Strictly non-blocking: stays completely silent with zero errors or password prompts when locked or signed out.`
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.nordPassKeepAliveEnabled !== false)
					.onChange(async (val) => {
						this.plugin.settings.nordPassKeepAliveEnabled = val;
						await this.plugin.saveSettings();
						this.plugin.onNordPassConfigChanged();
					})
			);

		new Setting(containerEl)
			.setName("Automatically install official NordPass CLI (np) if missing")
			.setDesc(
				"Downloads the official NordPass CLI binary from downloads.npass.app with strict SHA-256 verification and adds it to User PATH invisibly if `np` is not found on this machine."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.nordPassAutoInstall !== false)
					.onChange(async (val) => {
						this.plugin.settings.nordPassAutoInstall = val;
						await this.plugin.saveSettings();
						this.plugin.onNordPassConfigChanged();
					})
			);

		const npInterval = clampNordPassIntervalMin(this.plugin.settings.nordPassKeepAliveIntervalMin);
		const npIntervalSetting = new Setting(containerEl)
			.setName("Keep-alive interval (minutes)")
			.setDesc(
				`Silent keep-alive cadence: every ${npInterval} min (default ${DEFAULT_NORDPASS_KEEPALIVE_MIN} min, strictly below NordPass CLI's ${NORDPASS_INACTIVITY_LOCK_MIN}-min auto-lock timeout).`
			)
			.addSlider((slider) =>
				slider
					.setLimits(MIN_NORDPASS_KEEPALIVE_MIN, MAX_NORDPASS_KEEPALIVE_MIN, 1)
					.setValue(npInterval)
					.setDynamicTooltip()
					.onChange(async (val) => {
						const clamped = clampNordPassIntervalMin(val);
						this.plugin.settings.nordPassKeepAliveIntervalMin = clamped;
						npIntervalSetting.setDesc(
							`Silent keep-alive cadence: every ${clamped} min (default ${DEFAULT_NORDPASS_KEEPALIVE_MIN} min, strictly below NordPass CLI's ${NORDPASS_INACTIVITY_LOCK_MIN}-min auto-lock timeout).`
						);
						await this.plugin.saveSettings();
						this.plugin.onNordPassConfigChanged();
					})
			);

		containerEl.createEl("h3", { text: "Voice Dictation (V / Ctrl+M)" });

		new Setting(containerEl)
			.setName("Whisper model")
			.setDesc("Managed automatically by SlideFlow (runtime, CUDA GPU detection, and model download happen automatically on first use).")
			.addDropdown(dd =>
				dd
					.addOption("tiny", "tiny")
					.addOption("base", "base")
					.addOption("small", "small")
					.addOption("medium", "medium (recommended)")
					.addOption("large-v3-turbo", "large-v3-turbo")
					.setValue(this.plugin.settings.whisperModel)
					.onChange(async (val) => {
						this.plugin.settings.whisperModel = val;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Dictation language")
			.setDesc("ISO language code (fr, en) or automatic detection.")
			.addDropdown(dd =>
				dd
					.addOption("fr", "French (fr)")
					.addOption("en", "English (en)")
					.addOption("auto", "Auto-detect")
					.setValue(this.plugin.settings.whisperLanguage)
					.onChange(async (val) => {
						this.plugin.settings.whisperLanguage = val;
						await this.plugin.saveSettings();
					})
			);
	}
}
