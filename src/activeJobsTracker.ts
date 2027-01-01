/**
 * activeJobsTracker.ts — Tracks active, interrupted, and recent SlideFlow CLI (`agy`) jobs in
 * `_agents/slideflow_active_jobs.json` for the dedicated SlideFlow AGY Sidebar View.
 *
 * - Self-healing PID check (`process.kill(pid, 0)`) prevents zombie "running" entries if Obsidian reloads.
 * - Retains finished jobs up to 24h capped at the 5 most recent (while keeping all running jobs and
 *   all failed jobs whose comments are still waiting for retry in ReviewStore).
 * - Cleans up any legacy `<!-- SLIDEFLOW_AGY_JOBS_START --> ... <!-- SLIDEFLOW_AGY_JOBS_END -->`
 *   Markdown block from `🎯 Projets.md` so the project dashboard stays 100% pure.
 */

import { App, TFile } from "obsidian";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { GENERAL_NOTE_PATH } from "./reviewStore";
import { isPidAlive } from "./dreamInboxQueue";
import {
	ACTIVE_JOBS_LOCK_NAME,
	readVaultJsonAtomic,
	resolveVaultAbsPath,
	withCrossProcessFileLockAsync,
	writeVaultTextAtomic,
} from "./atomicJsonStore";
export { isPidAlive };

export const ACTIVE_JOBS_FILE_PATH = "_agents/slideflow_active_jobs.json";
export const ACTIVE_JOBS_HOST_PREFIX = "slideflow_active_jobs.";
export const JOBS_BLOCK_START = "<!-- SLIDEFLOW_AGY_JOBS_START -->";
export const JOBS_BLOCK_END = "<!-- SLIDEFLOW_AGY_JOBS_END -->";

export function sanitizeHostSlug(hostname: string = os.hostname()): string {
	return (
		(hostname || "host")
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "_")
			.replace(/^_+|_+$/g, "") || "host"
	);
}

export function getHostActiveJobsFilePath(hostname: string = os.hostname()): string {
	return `_agents/${ACTIVE_JOBS_HOST_PREFIX}${sanitizeHostSlug(hostname)}.json`;
}

export function getHostActiveJobsLockName(hostname: string = os.hostname()): string {
	return `slideflow_active_jobs_${sanitizeHostSlug(hostname)}.lock`;
}

const FINISHED_RETENTION_MS = 24 * 60 * 60 * 1000; // keep completed/error history for 24h
const MAX_FINISHED_JOBS = 5; // cap non-retryable history at 5 most recent entries

export interface SlideFlowCliJob {
	id: string;
	host?: string;
	pid: number | null;
	cli: string;
	model: string;
	status: "running" | "done" | "error";
	backendMode?: "hub" | "cli";
	source?: "review" | "dream_inbox" | "script_watcher";
	startedAt: string;
	finishedAt?: string | null;
	exitCode?: number | null;
	commentCount: number;
	notes: string[];
	logPath?: string | null;
	agyLogPath?: string | null;
	errorSummary?: string | null;
	conversationId?: string | null;
	projectId?: string | null;
	projectName?: string | null;
	instanceId?: string | null;
	liveInstanceId?: string | null;
	liveStep?: string | null;
	orchestratorId?: string | null;
	queuedDocCount?: number;
	watcherKey?: string | null;
	watcherRunId?: string | null;
	baselineStepIndex?: number | null;
	reusedConversation?: boolean;
}

interface ActiveJobsPayload {
	version: number;
	jobs: SlideFlowCliJob[];
}

export function extractModelLabelFromCommand(template: string): string {
	const m = template.match(/(?:--?model)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/i);
	if (!m) return "";
	return (m[1] || m[2] || m[3] || "").trim();
}

function getDashboardMatchKeys(dashboardPath: string): Set<string> {
	const norm = (dashboardPath || "🎯 Projets.md").replace(/\\/g, "/").replace(/^\/+/, "").trim();
	const baseWithExt = norm.split("/").pop() || norm;
	const baseNoExt = baseWithExt.replace(/\.md$/i, "");
	const normNoExt = norm.replace(/\.md$/i, "");
	return new Set(
		[norm, normNoExt, baseWithExt, baseNoExt]
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean)
	);
}

export function isDashboardNoteMatch(
	notePathOrTitle: string,
	dashboardPath: string
): boolean {
	if (!notePathOrTitle) return false;
	const keys = getDashboardMatchKeys(dashboardPath);
	const norm = notePathOrTitle.replace(/\\/g, "/").replace(/^\/+/, "").trim().toLowerCase();
	const noExt = norm.replace(/\.md$/i, "");
	return keys.has(norm) || keys.has(noExt);
}

export function orderNotesWithDashboardLast(
	notes: string[],
	dashboardPath: string = "🎯 Projets.md"
): string[] {
	const unique = Array.from(new Set((notes || []).filter(Boolean)));
	const regular: string[] = [];
	const dashboard: string[] = [];
	for (const n of unique) {
		if (isDashboardNoteMatch(n, dashboardPath)) {
			dashboard.push(n);
		} else {
			regular.push(n);
		}
	}
	return [...regular, ...dashboard];
}

export function formatJobNotesLabel(notes: string[], dashboardPath: string = "🎯 Projets.md"): string {
	const ordered = orderNotesWithDashboardLast(notes, dashboardPath);
	if (ordered.length === 0) return "Revue SlideFlow";
	if (ordered.length === 1) return ordered[0];
	return `${ordered[0]} (+${ordered.length - 1} note${ordered.length - 1 > 1 ? "s" : ""})`;
}

export function pruneAndHealJobs(
	jobs: SlideFlowCliJob[],
	nowMs: number = Date.now(),
	protectedBatchIds?: Set<string>,
	currentHost?: string
): {
	jobs: SlideFlowCliJob[];
	changed: boolean;
} {
	let changed = false;
	const running: SlideFlowCliJob[] = [];
	const protectedErrors: SlideFlowCliJob[] = [];
	const finishedCandidates: SlideFlowCliJob[] = [];
	const normCurrentHost = (currentHost || "").trim().toLowerCase();

	for (const job of jobs) {
		const copy: SlideFlowCliJob = { ...job };
		const jobHostNorm = (copy.host || "").trim().toLowerCase();
		const isLocalHostJob = !normCurrentHost || !jobHostNorm || jobHostNorm === normCurrentHost;
		if (isLocalHostJob && copy.status === "running" && copy.backendMode !== "hub") {
			if (copy.pid && !isPidAlive(copy.pid)) {
				// Fail-Fast: CLI child PID vanished without receiving exit code 0 confirmation
				copy.status = "error";
				copy.exitCode = copy.exitCode ?? -1;
				copy.errorSummary =
					copy.errorSummary || `PID ${copy.pid} terminé sans code de succès confirmé`;
				copy.finishedAt = copy.finishedAt || new Date(nowMs).toISOString();
				copy.liveStep = null;
				changed = true;
			}
		}

		if (copy.status === "running") {
			running.push(copy);
			continue;
		}

		if (copy.status === "error" && protectedBatchIds && protectedBatchIds.has(copy.id)) {
			protectedErrors.push(copy);
			continue;
		}

		const finTime = new Date(copy.finishedAt || copy.startedAt).getTime();
		const age = isNaN(finTime) ? Infinity : nowMs - finTime;
		if (age <= FINISHED_RETENTION_MS) {
			finishedCandidates.push(copy);
		} else {
			changed = true;
		}
	}

	finishedCandidates.sort((a, b) => {
		const ta = new Date(a.finishedAt || a.startedAt).getTime() || 0;
		const tb = new Date(b.finishedAt || b.startedAt).getTime() || 0;
		return tb - ta;
	});

	if (finishedCandidates.length > MAX_FINISHED_JOBS) {
		finishedCandidates.length = MAX_FINISHED_JOBS;
		changed = true;
	}

	return {
		jobs: [...running, ...protectedErrors, ...finishedCandidates],
		changed,
	};
}

export class ActiveJobsTracker {
	private app: App;
	private pluginDirRelative: string;
	private hostName: string;
	private hostJobsFilePath: string;
	private hostLockName: string;
	private writeChain: Promise<void> = Promise.resolve();
	private cachedJobs: SlideFlowCliJob[] = [];
	private listeners: Set<(jobs: SlideFlowCliJob[]) => void> = new Set();
	private protectedIdsProvider: (() => Set<string>) | null = null;

	constructor(app: App, pluginDirRelative: string, hostName: string = os.hostname()) {
		this.app = app;
		this.pluginDirRelative = pluginDirRelative;
		this.hostName = hostName;
		this.hostJobsFilePath = getHostActiveJobsFilePath(hostName);
		this.hostLockName = getHostActiveJobsLockName(hostName) || ACTIVE_JOBS_LOCK_NAME;
	}

	public getHostName(): string {
		return this.hostName;
	}

	public getHostJobsFilePath(): string {
		return this.hostJobsFilePath;
	}

	public isOwnedByCurrentHost(job: SlideFlowCliJob): boolean {
		const jh = (job.host || "").trim().toLowerCase();
		return !jh || jh === this.hostName.trim().toLowerCase();
	}

	public setProtectedBatchIdsProvider(provider: () => Set<string>): void {
		this.protectedIdsProvider = provider;
	}

	private getProtectedBatchIds(): Set<string> | undefined {
		return this.protectedIdsProvider ? this.protectedIdsProvider() : undefined;
	}

	public subscribe(listener: (jobs: SlideFlowCliJob[]) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(jobs: SlideFlowCliJob[]): void {
		this.cachedJobs = jobs.map((j) => ({ ...j, notes: [...(j.notes || [])] }));
		const snap = this.getCachedJobs();
		for (const fn of this.listeners) {
			try {
				fn(snap);
			} catch (err) {
				console.error("[SlideFlow ActiveJobsTracker] Listener error:", err);
			}
		}
	}

	public getCachedJobs(): SlideFlowCliJob[] {
		return this.cachedJobs.map((j) => ({ ...j, notes: [...(j.notes || [])] }));
	}

	private getVaultBasePath(): string {
		const adapter = this.app.vault.adapter as any;
		return typeof adapter.getBasePath === "function" ? adapter.getBasePath() : "";
	}

	public async resolveDashboardVaultPath(): Promise<string> {
		const adapter = this.app.vault.adapter;
		const pmDataPath = ".obsidian/plugins/project-memory/data.json";
		try {
			if (await adapter.exists(pmDataPath)) {
				const raw = await adapter.read(pmDataPath);
				const parsed = JSON.parse(raw);
				const pf = (parsed?.projectFile || "").trim();
				if (pf) {
					const norm = pf.replace(/\\/g, "/").replace(/^\/+/, "");
					return norm.endsWith(".md") ? norm : `${norm}.md`;
				}
			}
		} catch {
			// fallback to default dashboard filename
		}
		return "🎯 Projets.md";
	}

	/**
	 * Removes any legacy `<!-- SLIDEFLOW_AGY_JOBS_START --> ... <!-- SLIDEFLOW_AGY_JOBS_END -->`
	 * block from `🎯 Projets.md` now that jobs live cleanly in the dedicated SlideFlow AGY Sidebar.
	 */
	public async stripLegacyDashboardBlock(): Promise<void> {
		const dashboardPath = await this.resolveDashboardVaultPath();
		const targetFile = this.app.vault.getAbstractFileByPath(dashboardPath);
		if (!(targetFile instanceof TFile)) return;

		const original = (await this.app.vault.read(targetFile)).replace(/\r\n/g, "\n");
		const markerRe = new RegExp(
			`\\n?${JOBS_BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${JOBS_BLOCK_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`,
			"g"
		);
		const legacyQuotaRe = /^> ⚡ \*\*Indicateurs de Quotas.*\n?/gm;
		if (!markerRe.test(original) && !legacyQuotaRe.test(original)) return;

		const cleaned =
			original
				.replace(markerRe, "\n\n")
				.replace(legacyQuotaRe, "")
				.replace(/\n{3,}/g, "\n\n")
				.trimEnd() + "\n";
		if (cleaned !== original) {
			await this.app.vault.modify(targetFile, cleaned);
		}
	}

	/**
	 * Reads THIS host's jobs list straight from disk (`_agents/slideflow_active_jobs.<host>.json`),
	 * eliminating cross-PC Last-Write-Wins conflicts over Obsidian Sync. On first boot after upgrading
	 * from legacy monolithic `_agents/slideflow_active_jobs.json`, imports only jobs belonging to
	 * this host (or untagged legacy entries) without mutating the legacy file.
	 */
	private async loadJobsRaw(): Promise<SlideFlowCliJob[]> {
		const res = await readVaultJsonAtomic<ActiveJobsPayload>(this.app, this.hostJobsFilePath);
		if (res) {
			if (!res.data || !Array.isArray(res.data.jobs)) {
				throw new Error(`Format invalide dans ${this.hostJobsFilePath}: tableau { jobs } attendu.`);
			}
			return res.data.jobs.map((j) => ({ ...j, host: j.host || this.hostName }));
		}
		const legacy = await readVaultJsonAtomic<ActiveJobsPayload>(this.app, ACTIVE_JOBS_FILE_PATH);
		if (!legacy || !legacy.data || !Array.isArray(legacy.data.jobs)) {
			return [];
		}
		return legacy.data.jobs
			.filter((j) => this.isOwnedByCurrentHost(j))
			.map((j) => ({ ...j, host: j.host || this.hostName }));
	}

	private async saveJobsRaw(jobs: SlideFlowCliJob[]): Promise<void> {
		const stamped = jobs.map((j) => ({ ...j, host: j.host || this.hostName }));
		const payload: ActiveJobsPayload = { version: 2, jobs: stamped };
		await writeVaultTextAtomic(this.app, this.hostJobsFilePath, JSON.stringify(payload, null, 2));
	}

	/**
	 * Read-only merge of remote hosts' per-host job files (`_agents/slideflow_active_jobs.<other>.json`)
	 * for AGY Sidebar visibility. Never mutates or heals remote hosts' files.
	 */
	private async loadRemoteJobsReadOnly(nowMs: number = Date.now()): Promise<SlideFlowCliJob[]> {
		const agentsDirAbs = resolveVaultAbsPath(this.app, "_agents");
		if (!agentsDirAbs || !fs.existsSync(agentsDirAbs)) {
			return [];
		}
		const selfBase = path.basename(this.hostJobsFilePath).toLowerCase();
		const remoteJobs: SlideFlowCliJob[] = [];
		let entries: string[] = [];
		try {
			entries = await fs.promises.readdir(agentsDirAbs);
		} catch {
			return [];
		}
		for (const name of entries) {
			const lower = name.toLowerCase();
			if (
				!lower.startsWith(ACTIVE_JOBS_HOST_PREFIX) ||
				!lower.endsWith(".json") ||
				lower === selfBase
			) {
				continue;
			}
			const relPath = `_agents/${name}`;
			try {
				const res = await readVaultJsonAtomic<ActiveJobsPayload>(this.app, relPath);
				if (!res?.data || !Array.isArray(res.data.jobs)) continue;
				const fallbackHost = name.slice(ACTIVE_JOBS_HOST_PREFIX.length, -".json".length);
				for (const job of res.data.jobs) {
					if (!job || !job.id) continue;
					const ts = Date.parse(job.finishedAt || job.startedAt || "");
					if (!Number.isNaN(ts) && nowMs - ts > FINISHED_RETENTION_MS) continue;
					remoteJobs.push({ ...job, host: job.host || fallbackHost });
				}
			} catch {
				// Remote host file may be mid-sync; ignore read-only display errors
			}
		}
		return remoteJobs;
	}

	private async emitWithRemoteMerge(localJobs: SlideFlowCliJob[]): Promise<SlideFlowCliJob[]> {
		const remoteJobs = await this.loadRemoteJobsReadOnly();
		const seenIds = new Set(localJobs.map((j) => j.id));
		const merged: SlideFlowCliJob[] = [...localJobs];
		for (const rj of remoteJobs) {
			if (!seenIds.has(rj.id)) {
				seenIds.add(rj.id);
				merged.push(rj);
			}
		}
		merged.sort((a, b) => {
			if (a.status === "running" && b.status !== "running") return -1;
			if (b.status === "running" && a.status !== "running") return 1;
			const ta = Date.parse(a.finishedAt || a.startedAt || "") || 0;
			const tb = Date.parse(b.finishedAt || b.startedAt || "") || 0;
			return tb - ta;
		});
		this.emit(merged);
		return merged;
	}

	public async orderNotesForJob(
		comments: Array<{
			notePath: string;
			noteTitle?: string;
			stackDepth?: number;
			scopeType?: string;
		}>
	): Promise<string[]> {
		const dashboardPath = await this.resolveDashboardVaultPath();
		const byNote = new Map<
			string,
			{ label: string; isDashboard: boolean; minDepth: number; firstIdx: number }
		>();

		comments.forEach((c, idx) => {
			if (c.scopeType === "general" || c.notePath === GENERAL_NOTE_PATH) return;
			const label = (c.noteTitle || c.notePath || "").trim();
			if (!label) return;
			const key = (c.notePath || label).replace(/\\/g, "/").toLowerCase();
			const isDash =
				isDashboardNoteMatch(c.notePath, dashboardPath) ||
				isDashboardNoteMatch(label, dashboardPath);
			const depth = typeof c.stackDepth === "number" ? c.stackDepth : 999;

			const existing = byNote.get(key);
			if (!existing) {
				byNote.set(key, { label, isDashboard: isDash, minDepth: depth, firstIdx: idx });
			} else if (depth < existing.minDepth) {
				existing.minDepth = depth;
			}
		});

		const sorted = Array.from(byNote.values()).sort((a, b) => {
			if (a.isDashboard !== b.isDashboard) {
				return a.isDashboard ? 1 : -1;
			}
			if (a.minDepth !== b.minDepth) {
				return a.minDepth - b.minDepth;
			}
			return a.firstIdx - b.firstIdx;
		});

		return sorted.map((e) => e.label);
	}

	/** Serializes in-process (`writeChain`) AND inter-process (`slideflow_active_jobs_<host>.lock`). */
	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const useOsLock = resolveVaultAbsPath(this.app, this.hostJobsFilePath) !== null;
		const locked = () =>
			withCrossProcessFileLockAsync(this.hostLockName, fn, { enabled: useOsLock }).catch((err) => {
				console.error("[SlideFlow ActiveJobsTracker] Transaction failed:", err);
				throw err;
			});
		const next = this.writeChain.then(locked, locked);
		this.writeChain = next.then(() => undefined, () => undefined);
		return next;
	}

	public ensureJobsLogDir(): string {
		const base = this.getVaultBasePath();
		const dir = path.join(base, ...this.pluginDirRelative.replace(/\\/g, "/").split("/"), "jobs");
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true });
		}
		return dir;
	}

	public registerJob(job: SlideFlowCliJob): Promise<void> {
		return this.enqueue(async () => {
			const raw = await this.loadJobsRaw();
			const { jobs } = pruneAndHealJobs(raw, Date.now(), this.getProtectedBatchIds(), this.hostName);
			const filtered = jobs.filter((j) => j.id !== job.id);
			filtered.unshift({ ...job, host: job.host || this.hostName });
			await this.saveJobsRaw(filtered);
			await this.emitWithRemoteMerge(filtered);
		});
	}

	public updateJobPid(jobId: string, pid: number | null): Promise<void> {
		if (!pid) return Promise.resolve();
		return this.updateJobMetadata(jobId, { pid }, true);
	}

	public updateJobMetadata(
		jobId: string,
		patch: Partial<SlideFlowCliJob>,
		persistToDisk: boolean = true
	): Promise<void> {
		if (!persistToDisk) {
			const target = this.cachedJobs.find((j) => j.id === jobId && this.isOwnedByCurrentHost(j));
			if (target) {
				Object.assign(target, patch);
				this.emit(this.cachedJobs);
			}
			return Promise.resolve();
		}
		return this.enqueue(async () => {
			const raw = await this.loadJobsRaw();
			const { jobs } = pruneAndHealJobs(raw, Date.now(), this.getProtectedBatchIds(), this.hostName);
			const target = jobs.find((j) => j.id === jobId);
			if (target) {
				Object.assign(target, patch);
				await this.saveJobsRaw(jobs);
				await this.emitWithRemoteMerge(jobs);
			}
		});
	}

	public completeJob(
		jobId: string,
		exitCode: number | null,
		errorSummary?: string | null,
		extraPatch?: Partial<SlideFlowCliJob>
	): Promise<void> {
		return this.enqueue(async () => {
			const raw = await this.loadJobsRaw();
			const { jobs } = pruneAndHealJobs(raw, Date.now(), this.getProtectedBatchIds(), this.hostName);
			const target = jobs.find((j) => j.id === jobId);
			if (target) {
				target.status = exitCode === 0 ? "done" : "error";
				target.exitCode = exitCode;
				target.finishedAt = new Date().toISOString();
				target.errorSummary = errorSummary || null;
				target.liveStep = null;
				if (extraPatch) {
					Object.assign(target, extraPatch);
				}
			}
			const cleaned = pruneAndHealJobs(jobs, Date.now(), this.getProtectedBatchIds(), this.hostName).jobs;
			await this.saveJobsRaw(cleaned);
			await this.emitWithRemoteMerge(cleaned);
		});
	}

	public removeJob(jobId: string): Promise<void> {
		return this.enqueue(async () => {
			const raw = await this.loadJobsRaw();
			const filtered = raw.filter((j) => j.id !== jobId);
			if (filtered.length !== raw.length) {
				await this.saveJobsRaw(filtered);
			}
			await this.emitWithRemoteMerge(filtered);
		});
	}

	public refreshAndSync(): Promise<SlideFlowCliJob[]> {
		return this.enqueue(async () => {
			const raw = await this.loadJobsRaw();
			const { jobs, changed } = pruneAndHealJobs(raw, Date.now(), this.getProtectedBatchIds(), this.hostName);
			if (changed) {
				await this.saveJobsRaw(jobs);
			}
			return await this.emitWithRemoteMerge(jobs);
		});
	}
}
