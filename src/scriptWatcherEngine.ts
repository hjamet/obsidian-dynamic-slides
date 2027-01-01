/**
 * scriptWatcherEngine.ts — Unified, agnostic per-project script wake-up engine for SlideFlow.
 *
 * Core invariants (validated 2026-12-08):
 * 1. Agnostic registry (`_agents/slideflow_watchers.json`) synced via Obsidian Sync and protected
 *    by the shared cross-process OS file lock (`slideflow_watchers.lock`) from `atomicJsonStore.ts`.
 * 2. Strict uniqueness: at most ONE watcher per project/note (`key` + `notePath` deduplication).
 * 3. Event-driven Obsidian Sync readiness gate (`ObsidianSyncGate`): zero arbitrary startup grace
 *    delay; checks run only once Obsidian Sync is fully synced and connected (`paused`/`error`
 *    suspends checks so an offline PC never races an online PC).
 * 4. Strictly invisible script execution on Windows (`shell: false`, `windowsHide: true`,
 *    `detached: false`, direct `python.exe` / `node.exe` / `powershell.exe -WindowStyle Hidden`).
 * 5. Any non-zero exit code, spawn failure, or script timeout wakes the agent in `/one-shot` mode
 *    with the exact error & output AND a nuanced anti-false-wakeup directive: whenever an agent
 *    realizes there was nothing to do, it diagnoses the trigger to distinguish (a) a genuine false
 *    positive or logic bug (must fix the script/config and verify exit 0 locally) from (b) a
 *    healthy script (normal anti-silence `safety_timeout` or legitimate event resolved in the
 *    meantime — never alter a healthy script and never over-filter or swallow real errors).
 * 6. Safety wake deadline (`safetyWakeAt`): prevents a silently broken script (always exit 0) from
 *    putting a project to sleep indefinitely.
 * 7. Strict anti-reentrancy + Cross-PC lease (`activeRun` with 90s heartbeat / 6 min TTL): while
 *    an agent is running for a watcher (locally or on another PC), SlideFlow pauses that watcher
 *    and never runs its script or spawns parallel agents.
 * 8. Default same-conversation reuse per host (`conversationsByHost`): when the watcher's previous
 *    conversation is found on the same PC (idle, unarchived, same project & model), SlideFlow
 *    resumes it automatically via `agentapi send-message` (Hub) or `agy --conversation` (CLI),
 *    rotating to a fresh conversation automatically only when it grows too long (`> 80` LLM turns
 *    per `token_telemetry_cli.py`, or `>= 2` Antigravity auto-compactions).
 */

import { App } from "obsidian";
import { spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { StringDecoder } from "string_decoder";
import {
	readVaultJsonAtomic,
	resolveVaultAbsPath,
	SCRIPT_WATCHERS_LOCK_NAME,
	withCrossProcessFileLockAsync,
	writeTextAtomic,
	writeVaultTextAtomic,
} from "./atomicJsonStore";
import {
	ObsidianSyncGate,
	ObsidianSyncGateStatus,
} from "./obsidianSyncGate";
import { DREAM_INBOX_ORCHESTRATOR_MODEL } from "./dreamInboxQueue";
import { sanitizeHostSlug } from "./activeJobsTracker";

export const SCRIPT_WATCHERS_FILE_PATH = "_agents/slideflow_watchers.json";
export const HOST_HEARTBEATS_PREFIX = "slideflow_heartbeats.";

export function getHostHeartbeatsFilePath(hostname: string = os.hostname()): string {
	return `_agents/${HOST_HEARTBEATS_PREFIX}${sanitizeHostSlug(hostname)}.json`;
}

interface HostHeartbeatsPayload {
	version: number;
	host: string;
	updatedAt: string;
	runs: Record<string, { runId: string; heartbeatAt: string }>;
}
export const DEFAULT_SCRIPT_WATCHER_POLL_MIN = 15;
export const MIN_SCRIPT_WATCHER_INTERVAL_MIN = 1;
export const MAX_SCRIPT_WATCHER_INTERVAL_MIN = 1440;
export const WATCHER_DUE_TOLERANCE_MS = 2_000;
export const DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC = 60;
export const DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS = 24;

/** Heartbeat refresh interval for active local runs (comfortably above Obsidian Sync 10-30s upload debounce). */
export const ACTIVE_RUN_HEARTBEAT_MS = 90_000;
/** Cross-PC lease expiry (`4 x 90s` heartbeats = 6 minutes) if a remote PC crashes without releasing its lock. */
export const CROSS_PC_LEASE_TTL_MS = 4 * ACTIVE_RUN_HEARTBEAT_MS;
/** Deterministic per-host stagger upper bound (45s) to prevent same-second dual-PC claim races. */
export const HOST_STAGGER_WINDOW_MS = 45_000;

const MAX_CAPTURED_STREAM_BYTES = 16 * 1024;
const MAX_SNIPPET_CHARS = 320;

export type ScriptWatcherRuntime = "python" | "node" | "powershell" | "bash";
export type ScriptWatcherTriggerReason =
	| "script_exit"
	| "script_error"
	| "safety_timeout"
	| "manual";

export interface ScriptWatcherActiveRun {
	runId: string;
	jobId: string;
	host: string;
	pid: number | null;
	conversationId: string | null;
	backendMode: "hub" | "cli";
	startedAt: string;
	heartbeatAt: string;
	triggerReason: ScriptWatcherTriggerReason;
}

export interface ScriptWatcherHostConversation {
	conversationId: string;
	backendMode: "hub" | "cli";
	model: string;
	updatedAt: string;
	wakeCount: number;
}

export interface ScriptWatcherEntry {
	key: string;
	label: string;
	notePath: string;
	enabled: boolean;
	runtime: ScriptWatcherRuntime;
	scriptContent: string;
	scriptPath: string;
	args: string[];
	cwd: string;
	handoffMessage: string;
	model: string;
	reuseConversation?: boolean;
	conversationsByHost?: Record<string, ScriptWatcherHostConversation>;
	lastConversationRotatedReason?: string | null;
	checkIntervalMin?: number | null;
	targetHosts?: string[];
	excludeHosts?: string[];
	timeoutSec?: number | null;
	safetyWakeAt: string | null;
	safetyMaxSilenceMinutes: number | null;
	createdAt: string;
	updatedAt: string;
	updatedByHost: string;
	activeRun: ScriptWatcherActiveRun | null;
	lastCheckAt?: string | null;
	lastCheckHost?: string | null;
	lastCheckExitCode?: number | null;
	lastCheckDurationMs?: number | null;
	lastCheckStatus?:
		| "ok"
		| "triggered"
		| "safety_triggered"
		| "error"
		| "launch_error"
		| null;
	lastCheckOutputSnippet?: string | null;
	lastWakeAt?: string | null;
	lastWakeReason?: ScriptWatcherTriggerReason | null;
	lastWakeSignature?: string | null;
	lastRunFinishedAt?: string | null;
	lastRunExitCode?: number | null;
	lastRunError?: string | null;
}

interface LocalCheckTelemetry {
	lastCheckAt: string;
	lastCheckHost: string;
	lastCheckExitCode: number | null;
	lastCheckDurationMs: number;
	lastCheckStatus: ScriptWatcherEntry["lastCheckStatus"];
	lastCheckOutputSnippet: string;
}

export interface ScriptWatchersPayload {
	version: number;
	watchers: Record<string, ScriptWatcherEntry>;
}

export interface ScriptExecutionResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	spawnError: string | null;
	timedOut: boolean;
	durationMs: number;
	commandSummary: string;
}

export interface ScriptWatcherWakeDecision {
	shouldWake: boolean;
	reason: ScriptWatcherTriggerReason | null;
	summary: string;
}

export interface ScriptWatcherEngineConfig {
	autoStart: boolean;
	pollIntervalMin: number;
	defaultTimeoutSec: number;
	defaultSafetyHours: number;
	reuseConversationByDefault: boolean;
	maxTurnsBeforeRotate: number;
}

export interface ScriptWatcherLaunchInput {
	watcher: ScriptWatcherEntry;
	runId: string;
	jobId: string;
	triggerReason: ScriptWatcherTriggerReason;
	execution: ScriptExecutionResult | null;
	prompt: string;
	modelLabel: string;
	reuseConversation: boolean;
	maxTurnsBeforeRotate: number;
	hostConversation: ScriptWatcherHostConversation | null;
}

export interface ScriptWatcherLaunchResult {
	jobId: string;
	conversationId: string | null;
	pid: number | null;
	backendMode: "hub" | "cli";
	reusedConversation?: boolean;
	wakeCount?: number;
	rotatedReason?: string | null;
}

export type ScriptWatcherEngineStatus =
	| "stopped"
	| "active"
	| "waiting_sync"
	| "checking"
	| "paused"
	| "error";

export interface ScriptWatcherEngineSnapshot {
	status: ScriptWatcherEngineStatus;
	statusDetail: string;
	pollIntervalMin: number;
	reuseConversationByDefault: boolean;
	maxTurnsBeforeRotate: number;
	syncGate: ObsidianSyncGateStatus;
	lastCheckAt: string | null;
	nextCheckAt: string | null;
	watcherNextCheckAt: Record<string, string>;
	currentWatcherKey: string | null;
	lastError: string | null;
	watchers: ScriptWatcherEntry[];
	hostName: string;
	userName: string;
}

export interface ScriptWatcherEngineCallbacks {
	getConfig: () => ScriptWatcherEngineConfig;
	getVaultBasePath: () => string;
	getCliScriptPath: () => string;
	isLocalRunAlive: (activeRun: ScriptWatcherActiveRun) => Promise<boolean>;
	launchWatcherAgent: (input: ScriptWatcherLaunchInput) => Promise<ScriptWatcherLaunchResult>;
	onNotify?: (message: string, durationMs?: number) => void;
}

export function normalizeWatcherKey(raw: string): string {
	return (raw || "")
		.trim()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/\.md$/i, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function normalizeNotePath(raw: string | null | undefined): string {
	if (!raw) return "";
	return raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
}

export function getCurrentOsUsername(): string {
	try {
		return os.userInfo().username || process.env.USERNAME || process.env.USER || "";
	} catch {
		return process.env.USERNAME || process.env.USER || "";
	}
}

export function normalizeHostList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		const trimmed = String(item ?? "").trim();
		if (!trimmed) continue;
		const low = trimmed.toLowerCase();
		if (!seen.has(low)) {
			seen.add(low);
			out.push(trimmed);
		}
	}
	return out;
}

export function parseHostListString(raw: string): string[] {
	const cleaned = (raw || "").trim().replace(/^\[/, "").replace(/\]$/, "");
	if (!cleaned) return [];
	const parts = cleaned.split(",").map((p) =>
		p
			.trim()
			.replace(/^["']/, "")
			.replace(/["']$/, "")
			.trim()
	);
	return normalizeHostList(parts);
}

/**
 * Parses an interval value (`5`, `15m`, `30min`, `1h`, `2h`, or `default`/`none`) into integer
 * minutes in `[MIN_SCRIPT_WATCHER_INTERVAL_MIN, MAX_SCRIPT_WATCHER_INTERVAL_MIN]`.
 */
export function parseIntervalMinutesValue(
	raw: string
): { value: number | null; error: string | null } {
	const trimmed = (raw || "")
		.trim()
		.replace(/^["']/, "")
		.replace(/["']$/, "")
		.trim()
		.toLowerCase();
	if (!trimmed || trimmed === "default" || trimmed === "auto" || trimmed === "none") {
		return { value: null, error: null };
	}

	const hourMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)$/);
	if (hourMatch) {
		const hours = Number(hourMatch[1]);
		const mins = Math.round(hours * 60);
		if (
			!Number.isFinite(hours) ||
			mins < MIN_SCRIPT_WATCHER_INTERVAL_MIN ||
			mins > MAX_SCRIPT_WATCHER_INTERVAL_MIN
		) {
			return {
				value: null,
				error: `Intervalle « ${raw} » hors bornes (${MIN_SCRIPT_WATCHER_INTERVAL_MIN}–${MAX_SCRIPT_WATCHER_INTERVAL_MIN} min).`,
			};
		}
		return { value: mins, error: null };
	}

	const minMatch = trimmed.match(/^(\d+)\s*(?:m|min|mins|minute|minutes)?$/);
	if (minMatch) {
		const mins = parseInt(minMatch[1], 10);
		if (
			!Number.isFinite(mins) ||
			mins < MIN_SCRIPT_WATCHER_INTERVAL_MIN ||
			mins > MAX_SCRIPT_WATCHER_INTERVAL_MIN
		) {
			return {
				value: null,
				error: `Intervalle « ${raw} » hors bornes (${MIN_SCRIPT_WATCHER_INTERVAL_MIN}–${MAX_SCRIPT_WATCHER_INTERVAL_MIN} min).`,
			};
		}
		return { value: mins, error: null };
	}

	return {
		value: null,
		error: `Valeur d'intervalle invalide (« ${raw} » : attendu entier ${MIN_SCRIPT_WATCHER_INTERVAL_MIN}–${MAX_SCRIPT_WATCHER_INTERVAL_MIN} min, ex. 15, 5m, 1h, ou default).`,
	};
}

export interface ScriptFrontmatterParseResult {
	intervalMin: number | null;
	targetHosts: string[] | null;
	excludeHosts: string[] | null;
	reuseConversation: boolean | null;
	error: string | null;
}

const FRONTMATTER_INTERVAL_KEYS = new Set([
	"interval_min",
	"check_interval_min",
	"poll_interval_min",
	"slideflow_interval_min",
	"interval",
]);
const FRONTMATTER_TARGET_HOST_KEYS = new Set([
	"target_hosts",
	"target_host",
	"only_hosts",
	"only_host",
	"slideflow_target_hosts",
	"slideflow_target_host",
]);
const FRONTMATTER_EXCLUDE_HOST_KEYS = new Set([
	"exclude_hosts",
	"exclude_host",
	"skip_hosts",
	"skip_host",
	"slideflow_exclude_hosts",
	"slideflow_exclude_host",
]);
const FRONTMATTER_REUSE_CONV_KEYS = new Set([
	"reuse_conversation",
	"reuse_conv",
	"slideflow_reuse_conversation",
]);

function parseBooleanValue(raw: string): { value: boolean | null; error: string | null } {
	const cleaned = (raw || "")
		.trim()
		.replace(/^["']/, "")
		.replace(/["']$/, "")
		.trim()
		.toLowerCase();
	if (cleaned === "true" || cleaned === "1" || cleaned === "yes" || cleaned === "on") {
		return { value: true, error: null };
	}
	if (cleaned === "false" || cleaned === "0" || cleaned === "no" || cleaned === "off") {
		return { value: false, error: null };
	}
	if (!cleaned || cleaned === "default" || cleaned === "auto") {
		return { value: null, error: null };
	}
	return {
		value: null,
		error: `Valeur booléenne invalide (« ${raw} » : attendu true/false).`,
	};
}

/**
 * Parses optional SlideFlow metadata from a script's header / frontmatter:
 * - Delimited frontmatter block inside comments or leading docstring:
 *     # ---                        // ---                    """
 *     # interval_min: 5            // interval_min: 5        ---
 *     # exclude_hosts: HEC41700    // ---                    interval_min: 5
 *     # ---                                                  ---
 *                                                            """
 * - Single-line header directive before code:
 *     # slideflow-interval-min: 5
 *     // slideflow-interval-min: 5
 *     # slideflow: interval_min=5, exclude_hosts=HEC41700
 */
export function parseScriptWatcherFrontmatter(scriptContent: string): ScriptFrontmatterParseResult {
	const result: ScriptFrontmatterParseResult = {
		intervalMin: null,
		targetHosts: null,
		excludeHosts: null,
		reuseConversation: null,
		error: null,
	};
	if (!scriptContent || !scriptContent.trim()) return result;

	const lines = scriptContent.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
	const maxLines = Math.min(lines.length, 45);

	let inFrontmatter = false;
	let inBlockDoc: "py3d" | "py3s" | "cblock" | "psblock" | null = null;
	let activeListKey: "target" | "exclude" | null = null;

	const applyKeyValue = (rawKey: string, rawVal: string): boolean => {
		const key = rawKey.trim().toLowerCase().replace(/-/g, "_");
		const val = rawVal.trim();
		if (FRONTMATTER_INTERVAL_KEYS.has(key)) {
			activeListKey = null;
			const parsed = parseIntervalMinutesValue(val);
			if (parsed.error) {
				result.error = `Frontmatter du script (${rawKey}) : ${parsed.error}`;
				return false;
			}
			result.intervalMin = parsed.value;
			return true;
		}
		if (FRONTMATTER_REUSE_CONV_KEYS.has(key)) {
			activeListKey = null;
			const parsed = parseBooleanValue(val);
			if (parsed.error) {
				result.error = `Frontmatter du script (${rawKey}) : ${parsed.error}`;
				return false;
			}
			result.reuseConversation = parsed.value;
			return true;
		}
		if (FRONTMATTER_TARGET_HOST_KEYS.has(key)) {
			if (!val) {
				activeListKey = "target";
				if (!result.targetHosts) result.targetHosts = [];
			} else {
				activeListKey = null;
				result.targetHosts = parseHostListString(val);
			}
			return true;
		}
		if (FRONTMATTER_EXCLUDE_HOST_KEYS.has(key)) {
			if (!val) {
				activeListKey = "exclude";
				if (!result.excludeHosts) result.excludeHosts = [];
			} else {
				activeListKey = null;
				result.excludeHosts = parseHostListString(val);
			}
			return true;
		}
		activeListKey = null;
		return true;
	};

	for (let i = 0; i < maxLines; i++) {
		const rawLine = lines[i];
		const trimmed = rawLine.trim();

		if (i === 0 && trimmed.startsWith("#!")) continue;
		if (i <= 2 && /^#\s*-\*-\s*coding[:=]/i.test(trimmed)) continue;

		// Handle entering/exiting leading docstring / block comment wrappers
		if (!inBlockDoc) {
			if (trimmed === '"""' || trimmed.startsWith('"""')) {
				if (trimmed.length >= 6 && trimmed.endsWith('"""')) {
					// Single-line docstring: inspect inner text for directive
					const inner = trimmed.slice(3, -3).trim();
					const single = inner.match(/^@?slideflow[-_ ]?interval[-_ ]?min\s*[:=]\s*(.+)$/i);
					if (single && !applyKeyValue("interval_min", single[1])) return result;
					continue;
				}
				inBlockDoc = "py3d";
				const rest = trimmed.slice(3).trim();
				if (rest === "---") inFrontmatter = true;
				continue;
			}
			if (trimmed === "'''" || trimmed.startsWith("'''")) {
				if (trimmed.length >= 6 && trimmed.endsWith("'''")) continue;
				inBlockDoc = "py3s";
				const rest = trimmed.slice(3).trim();
				if (rest === "---") inFrontmatter = true;
				continue;
			}
			if (trimmed.startsWith("/*")) {
				if (trimmed.includes("*/")) continue;
				inBlockDoc = "cblock";
				const rest = trimmed.slice(2).replace(/^\*+\s*/, "").trim();
				if (rest === "---") inFrontmatter = true;
				continue;
			}
			if (trimmed.startsWith("<#")) {
				if (trimmed.includes("#>")) continue;
				inBlockDoc = "psblock";
				const rest = trimmed.slice(2).trim();
				if (rest === "---") inFrontmatter = true;
				continue;
			}
		} else {
			const closes =
				(inBlockDoc === "py3d" && trimmed.endsWith('"""')) ||
				(inBlockDoc === "py3s" && trimmed.endsWith("'''")) ||
				(inBlockDoc === "cblock" && trimmed.endsWith("*/")) ||
				(inBlockDoc === "psblock" && trimmed.endsWith("#>"));
			if (closes) {
				if (inFrontmatter) break;
				inBlockDoc = null;
				continue;
			}
		}

		const isCommentLine =
			inBlockDoc !== null ||
			trimmed === "" ||
			trimmed.startsWith("#") ||
			trimmed.startsWith("//") ||
			trimmed.startsWith("*");

		if (!isCommentLine) {
			// Executable code reached before any frontmatter block ended
			break;
		}

		let cleaned = trimmed;
		if (cleaned.startsWith("#")) {
			cleaned = cleaned.replace(/^#+\s?/, "").trim();
		} else if (cleaned.startsWith("//")) {
			cleaned = cleaned.replace(/^\/\/+\s?/, "").trim();
		} else if (inBlockDoc === "cblock" && cleaned.startsWith("*")) {
			cleaned = cleaned.replace(/^\*+\s?/, "").trim();
		}

		if (cleaned === "---") {
			if (!inFrontmatter) {
				inFrontmatter = true;
				activeListKey = null;
				continue;
			} else {
				// Closing delimiter reached
				break;
			}
		}

		if (inFrontmatter) {
			if (!cleaned) continue;
			if (activeListKey && cleaned.startsWith("- ")) {
				const item = cleaned
					.slice(2)
					.trim()
					.replace(/^["']/, "")
					.replace(/["']$/, "")
					.trim();
				if (item) {
					if (activeListKey === "target") {
						result.targetHosts = normalizeHostList([...(result.targetHosts || []), item]);
					} else {
						result.excludeHosts = normalizeHostList([...(result.excludeHosts || []), item]);
					}
				}
				continue;
			}
			const kv = cleaned.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
			if (kv) {
				if (!applyKeyValue(kv[1], kv[2])) return result;
			}
			continue;
		}

		// Outside delimited frontmatter: check explicit single-line SlideFlow header directives
		if (!cleaned) continue;
		const singleInterval = cleaned.match(/^@?slideflow[-_ ]?interval[-_ ]?min\s*[:=]\s*(.+)$/i);
		if (singleInterval) {
			if (!applyKeyValue("interval_min", singleInterval[1])) return result;
			continue;
		}
		const singleTarget = cleaned.match(/^@?slideflow[-_ ]?target[-_ ]?hosts?\s*[:=]\s*(.+)$/i);
		if (singleTarget) {
			if (!applyKeyValue("target_hosts", singleTarget[1])) return result;
			continue;
		}
		const singleExclude = cleaned.match(/^@?slideflow[-_ ]?exclude[-_ ]?hosts?\s*[:=]\s*(.+)$/i);
		if (singleExclude) {
			if (!applyKeyValue("exclude_hosts", singleExclude[1])) return result;
			continue;
		}
		const singleReuse = cleaned.match(/^@?slideflow[-_ ]?reuse[-_ ]?conv(?:ersation)?\s*[:=]\s*(.+)$/i);
		if (singleReuse) {
			if (!applyKeyValue("reuse_conversation", singleReuse[1])) return result;
			continue;
		}
		const compact = cleaned.match(/^@?slideflow\s*:\s*(.+)$/i);
		if (compact) {
			const pairs = compact[1].split(/[;,]/);
			for (const pair of pairs) {
				const m = pair.trim().match(/^([a-zA-Z0-9_-]+)\s*[:=]\s*(.+)$/);
				if (m && !applyKeyValue(m[1], m[2])) return result;
			}
		}
	}

	return result;
}

export interface EffectiveWatcherMeta {
	intervalMin: number;
	hasCustomInterval: boolean;
	targetHosts: string[];
	excludeHosts: string[];
	reuseConversation: boolean;
	frontmatterError: string | null;
}

/**
 * Resolves a watcher's effective check interval (explicit JSON override > script frontmatter >
 * global default 15 min), conversation reuse preference (default true), and host targeting rules.
 */
export function resolveWatcherEffectiveMeta(
	entry: ScriptWatcherEntry,
	defaultPollMin: number,
	vaultBasePath?: string,
	defaultReuseConversation: boolean = true
): EffectiveWatcherMeta {
	const safeDefault = Math.max(
		MIN_SCRIPT_WATCHER_INTERVAL_MIN,
		Math.min(MAX_SCRIPT_WATCHER_INTERVAL_MIN, Math.round(defaultPollMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN))
	);

	let scriptSample = entry.scriptContent || "";
	if (!scriptSample.trim() && entry.scriptPath && vaultBasePath) {
		try {
			const abs = resolvePortablePath(entry.scriptPath, vaultBasePath);
			if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
				const fd = fs.openSync(abs, "r");
				try {
					const buf = Buffer.alloc(4096);
					const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
					scriptSample = buf.subarray(0, bytesRead).toString("utf8");
				} finally {
					fs.closeSync(fd);
				}
			}
		} catch {
			// missing external script will be caught cleanly during executeWatcherScript
		}
	}

	const fm = parseScriptWatcherFrontmatter(scriptSample);
	const explicitInterval =
		typeof entry.checkIntervalMin === "number" &&
		Number.isFinite(entry.checkIntervalMin) &&
		entry.checkIntervalMin >= MIN_SCRIPT_WATCHER_INTERVAL_MIN &&
		entry.checkIntervalMin <= MAX_SCRIPT_WATCHER_INTERVAL_MIN
			? Math.round(entry.checkIntervalMin)
			: null;

	const chosenOverride = explicitInterval ?? fm.intervalMin;
	const intervalMin = chosenOverride ?? safeDefault;
	const targetHosts =
		entry.targetHosts && entry.targetHosts.length > 0
			? normalizeHostList(entry.targetHosts)
			: fm.targetHosts || [];
	const excludeHosts =
		entry.excludeHosts && entry.excludeHosts.length > 0
			? normalizeHostList(entry.excludeHosts)
			: fm.excludeHosts || [];
	const reuseConversation =
		typeof entry.reuseConversation === "boolean"
			? entry.reuseConversation
			: fm.reuseConversation !== null
				? fm.reuseConversation
				: defaultReuseConversation;

	return {
		intervalMin,
		hasCustomInterval: chosenOverride !== null && chosenOverride !== safeDefault,
		targetHosts,
		excludeHosts,
		reuseConversation,
		frontmatterError: fm.error,
	};
}

/**
 * Returns `true` if a watcher is allowed to run on the specified `(hostName, userName)`.
 * Matches case-insensitively against BOTH OS hostname and OS username so rules stay agnostic.
 */
export function doesWatcherMatchHost(
	entry: Pick<ScriptWatcherEntry, "targetHosts" | "excludeHosts">,
	hostName: string = os.hostname(),
	userName: string = getCurrentOsUsername()
): boolean {
	const ids = new Set(
		[hostName, userName]
			.map((s) => (s || "").trim().toLowerCase())
			.filter(Boolean)
	);
	const targets = (entry.targetHosts || [])
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	const excludes = (entry.excludeHosts || [])
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);

	if (targets.length > 0 && !targets.some((t) => ids.has(t))) {
		return false;
	}
	if (excludes.length > 0 && excludes.some((x) => ids.has(x))) {
		return false;
	}
	return true;
}

/**
 * Deterministic host offset in `[0, windowMs)` derived from `sha256(hostname)` so two awake PCs
 * do not fire their 5-minute check on the exact same second.
 */
export function computeHostStaggerMs(
	hostname: string = os.hostname(),
	windowMs: number = HOST_STAGGER_WINDOW_MS
): number {
	if (windowMs <= 0) return 0;
	const digest = crypto.createHash("sha256").update((hostname || "host").toLowerCase()).digest();
	return digest.readUInt32BE(0) % windowMs;
}

/**
 * Expands `~` and `{{VAULT}}` in portable paths so a watcher created on one PC works on another.
 */
export function resolvePortablePath(rawPath: string, vaultBasePath: string): string {
	const trimmed = (rawPath || "").trim();
	if (!trimmed) return "";
	let expanded = trimmed.replace(/\{\{VAULT\}\}/g, vaultBasePath);
	if (expanded === "~") {
		expanded = os.homedir();
	} else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
		expanded = path.join(os.homedir(), expanded.slice(2));
	}
	return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(vaultBasePath, expanded);
}

function normalizeConversationsByHost(
	raw: Record<string, any>
): Record<string, ScriptWatcherHostConversation> {
	const out: Record<string, ScriptWatcherHostConversation> = {};
	for (const [host, rec] of Object.entries(raw || {})) {
		const cleanHost = (host || "").trim();
		if (!cleanHost || !rec || typeof rec !== "object") continue;
		const convId = typeof rec.conversationId === "string" ? rec.conversationId.trim() : "";
		if (!convId) continue;
		out[cleanHost] = {
			conversationId: convId,
			backendMode: rec.backendMode === "cli" ? "cli" : "hub",
			model: typeof rec.model === "string" ? rec.model.trim() : "",
			updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
			wakeCount:
				typeof rec.wakeCount === "number" && Number.isFinite(rec.wakeCount) && rec.wakeCount >= 1
					? Math.round(rec.wakeCount)
					: 1,
		};
	}
	return out;
}

/**
 * Enforces the 1-watcher-per-note/project invariant even if `_agents/slideflow_watchers.json`
 * was manually edited. When two entries share the same `notePath`, keeps the most recently updated.
 */
export function deduplicateWatchersMap(
	rawWatchers: Record<string, ScriptWatcherEntry>
): { watchers: Record<string, ScriptWatcherEntry>; changed: boolean } {
	const out: Record<string, ScriptWatcherEntry> = {};
	const byNote = new Map<string, string>();
	let changed = false;

	for (const [rawKey, entry] of Object.entries(rawWatchers || {})) {
		if (!entry || typeof entry !== "object") {
			changed = true;
			continue;
		}
		const canonicalKey = normalizeWatcherKey(entry.key || rawKey || entry.notePath || entry.label);
		if (!canonicalKey) {
			changed = true;
			continue;
		}
		if (canonicalKey !== rawKey || entry.key !== canonicalKey) {
			changed = true;
		}
		const cleanEntry: ScriptWatcherEntry = {
			...entry,
			key: canonicalKey,
			label: (entry.label || canonicalKey).trim(),
			notePath: normalizeNotePath(entry.notePath),
			enabled: entry.enabled !== false,
			runtime: entry.runtime || "python",
			scriptContent: typeof entry.scriptContent === "string" ? entry.scriptContent : "",
			scriptPath: typeof entry.scriptPath === "string" ? entry.scriptPath.trim() : "",
			args: Array.isArray(entry.args) ? entry.args.map(String) : [],
			cwd: typeof entry.cwd === "string" ? entry.cwd.trim() : "",
			handoffMessage: typeof entry.handoffMessage === "string" ? entry.handoffMessage : "",
			model: typeof entry.model === "string" ? entry.model.trim() : "",
			reuseConversation:
				typeof entry.reuseConversation === "boolean" ? entry.reuseConversation : undefined,
			conversationsByHost:
				entry.conversationsByHost && typeof entry.conversationsByHost === "object"
					? normalizeConversationsByHost(entry.conversationsByHost)
					: undefined,
			lastConversationRotatedReason:
				typeof entry.lastConversationRotatedReason === "string"
					? entry.lastConversationRotatedReason
					: null,
			checkIntervalMin:
				typeof entry.checkIntervalMin === "number" &&
				Number.isFinite(entry.checkIntervalMin) &&
				entry.checkIntervalMin >= MIN_SCRIPT_WATCHER_INTERVAL_MIN &&
				entry.checkIntervalMin <= MAX_SCRIPT_WATCHER_INTERVAL_MIN
					? Math.round(entry.checkIntervalMin)
					: null,
			targetHosts: normalizeHostList(entry.targetHosts),
			excludeHosts: normalizeHostList(entry.excludeHosts),
			safetyWakeAt: entry.safetyWakeAt || null,
			safetyMaxSilenceMinutes:
				typeof entry.safetyMaxSilenceMinutes === "number" &&
				Number.isFinite(entry.safetyMaxSilenceMinutes) &&
				entry.safetyMaxSilenceMinutes > 0
					? entry.safetyMaxSilenceMinutes
					: null,
			createdAt: entry.createdAt || new Date().toISOString(),
			updatedAt: entry.updatedAt || entry.createdAt || new Date().toISOString(),
			updatedByHost: entry.updatedByHost || "",
			activeRun: entry.activeRun && typeof entry.activeRun === "object" ? entry.activeRun : null,
		};

		const noteKey = cleanEntry.notePath.toLowerCase();
		if (noteKey && byNote.has(noteKey)) {
			const existingKey = byNote.get(noteKey)!;
			const existing = out[existingKey];
			const existingHasActive = Boolean(existing.activeRun);
			const candidateHasActive = Boolean(cleanEntry.activeRun);
			const existingTs = Date.parse(existing.updatedAt || "") || 0;
			const candidateTs = Date.parse(cleanEntry.updatedAt || "") || 0;
			changed = true;
			// Prefer keeping an entry holding an activeRun lock; otherwise keep most recently updated.
			const candidateWins =
				(candidateHasActive && !existingHasActive) ||
				(candidateHasActive === existingHasActive && candidateTs >= existingTs);
			if (candidateWins) {
				delete out[existingKey];
				out[canonicalKey] = cleanEntry;
				byNote.set(noteKey, canonicalKey);
			}
			continue;
		}

		out[canonicalKey] = cleanEntry;
		if (noteKey) {
			byNote.set(noteKey, canonicalKey);
		}
	}

	return { watchers: out, changed };
}

function runtimeExtension(runtime: ScriptWatcherRuntime): string {
	switch (runtime) {
		case "python":
			return "py";
		case "node":
			return "js";
		case "powershell":
			return "ps1";
		case "bash":
			return "sh";
	}
}

/**
 * Materializes an embedded watcher script to `os.tmpdir()/slideflow_watchers/` (off-vault,
 * zero Obsidian Sync noise) atomically, rewriting if missing or corrupted.
 */
export async function materializeEmbeddedScript(
	key: string,
	runtime: ScriptWatcherRuntime,
	scriptContent: string
): Promise<string> {
	const safeKey = normalizeWatcherKey(key) || "watcher";
	const expectedHash = crypto.createHash("sha256").update(scriptContent, "utf8").digest("hex");
	const dir = path.join(os.tmpdir(), "slideflow_watchers");
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}
	const filePath = path.join(
		dir,
		`${safeKey}_${expectedHash.slice(0, 12)}.${runtimeExtension(runtime)}`
	);
	let needsWrite = true;
	if (fs.existsSync(filePath)) {
		try {
			const existing = fs.readFileSync(filePath, "utf8");
			const existingHash = crypto.createHash("sha256").update(existing, "utf8").digest("hex");
			if (existingHash === expectedHash) {
				needsWrite = false;
			}
		} catch {
			needsWrite = true;
		}
	}
	if (needsWrite) {
		await writeTextAtomic(filePath, scriptContent);
	}
	return filePath;
}

const cachedRuntimePaths: Partial<Record<ScriptWatcherRuntime, string>> = {};

function findExecutableOnPathSync(
	names: string[],
	excludeSubstrings: string[] = []
): string | null {
	const pathEnv = process.env.PATH || process.env.Path || "";
	const dirs = pathEnv.split(path.delimiter).filter(Boolean);
	const isWin = process.platform === "win32";

	for (const dir of dirs) {
		for (const name of names) {
			const full = path.join(dir, name);
			const low = full.toLowerCase();
			if (isWin && low.includes("\\microsoft\\windowsapps\\")) {
				// NEVER return Microsoft Store zero-byte execution aliases (they launch Store GUI!)
				continue;
			}
			if (excludeSubstrings.some((ex) => low.includes(ex))) {
				continue;
			}
			try {
				if (fs.existsSync(full) && fs.statSync(full).isFile()) {
					return full;
				}
			} catch {
				// skip inaccessible PATH segment
			}
		}
	}
	return null;
}

function findGitBashOnWindowsSync(): string | null {
	const gitExe = findExecutableOnPathSync(["git.exe"]);
	const candidates: string[] = [];
	if (gitExe) {
		// git.exe usually lives in <GitRoot>\cmd\git.exe or <GitRoot>\bin\git.exe
		const gitRoot = path.resolve(path.dirname(gitExe), "..");
		candidates.push(
			path.join(gitRoot, "bin", "bash.exe"),
			path.join(gitRoot, "usr", "bin", "bash.exe")
		);
	}
	candidates.push(
		"C:\\Program Files\\Git\\bin\\bash.exe",
		"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
		"C:\\Program Files (x86)\\Git\\bin\\bash.exe"
	);
	for (const cand of candidates) {
		try {
			if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
				return cand;
			}
		} catch {
			// continue
		}
	}
	return findExecutableOnPathSync(["bash.exe"], ["\\windows\\system32\\"]);
}

export function resolveRuntimeCommand(
	runtime: ScriptWatcherRuntime,
	scriptFilePath: string,
	extraArgs: string[]
): { executable: string; args: string[]; envPatch: Record<string, string> } {
	const isWin = process.platform === "win32";

	if (runtime === "python") {
		if (!cachedRuntimePaths.python || !fs.existsSync(cachedRuntimePaths.python)) {
			const found = isWin
				? findExecutableOnPathSync(["python.exe", "python3.exe"])
				: findExecutableOnPathSync(["python3", "python"]);
			if (!found) {
				throw new Error(
					"Runtime Python introuvable sur ce poste (alias Microsoft Store exclus pour éviter toute fenêtre)."
				);
			}
			cachedRuntimePaths.python = found;
		}
		return {
			executable: cachedRuntimePaths.python,
			args: ["-u", scriptFilePath, ...extraArgs],
			envPatch: { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
		};
	}

	if (runtime === "node") {
		if (!cachedRuntimePaths.node || !fs.existsSync(cachedRuntimePaths.node)) {
			const found = isWin
				? findExecutableOnPathSync(["node.exe"])
				: findExecutableOnPathSync(["node"]);
			if (found) {
				cachedRuntimePaths.node = found;
			}
		}
		if (cachedRuntimePaths.node) {
			return {
				executable: cachedRuntimePaths.node,
				args: [scriptFilePath, ...extraArgs],
				envPatch: {},
			};
		}
		// Safe fallback inside Electron/Obsidian: never spawn a second Obsidian GUI window!
		return {
			executable: process.execPath,
			args: [scriptFilePath, ...extraArgs],
			envPatch: { ELECTRON_RUN_AS_NODE: "1" },
		};
	}

	if (runtime === "powershell") {
		if (!cachedRuntimePaths.powershell || !fs.existsSync(cachedRuntimePaths.powershell)) {
			const found = isWin
				? findExecutableOnPathSync(["pwsh.exe", "powershell.exe"])
				: findExecutableOnPathSync(["pwsh"]);
			if (!found) {
				throw new Error("Runtime PowerShell (pwsh / powershell.exe) introuvable sur ce poste.");
			}
			cachedRuntimePaths.powershell = found;
		}
		return {
			executable: cachedRuntimePaths.powershell,
			args: [
				"-NoProfile",
				"-NonInteractive",
				"-WindowStyle",
				"Hidden",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				scriptFilePath,
				...extraArgs,
			],
			envPatch: {},
		};
	}

	// bash: on Windows strictly resolve Git Bash (NEVER System32\bash.exe WSL launcher!)
	if (!cachedRuntimePaths.bash || !fs.existsSync(cachedRuntimePaths.bash)) {
		const found = isWin ? findGitBashOnWindowsSync() : findExecutableOnPathSync(["bash"]);
		if (!found) {
			throw new Error(
				"Runtime Bash introuvable sur ce poste (Git Bash requis sous Windows ; lanceur WSL System32 exclu)."
			);
		}
		cachedRuntimePaths.bash = found;
	}
	return {
		executable: cachedRuntimePaths.bash,
		args: [scriptFilePath, ...extraArgs],
		envPatch: {},
	};
}

class CappedUtf8Collector {
	private decoder = new StringDecoder("utf8");
	private bytes = 0;
	private truncated = false;
	private text = "";

	public push(chunk: Buffer): void {
		if (this.truncated) return;
		const remaining = MAX_CAPTURED_STREAM_BYTES - this.bytes;
		if (chunk.length <= remaining) {
			this.bytes += chunk.length;
			this.text += this.decoder.write(chunk);
		} else {
			if (remaining > 0) {
				this.text += this.decoder.write(chunk.subarray(0, remaining));
			}
			this.bytes = MAX_CAPTURED_STREAM_BYTES;
			this.truncated = true;
			this.text += this.decoder.end() + "\n...[tronqué à 16 Ko]";
		}
	}

	public finish(): string {
		if (!this.truncated) {
			this.text += this.decoder.end();
		}
		return this.text;
	}
}

function killProcessTreeInvisibly(pid: number | undefined): void {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return;
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
				shell: false,
				windowsHide: true,
				detached: false,
				stdio: "ignore",
			});
			killer.unref();
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// ignore
			}
		}
		return;
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// ignore
	}
}

/**
 * Executes a watcher's script strictly invisibly (`shell: false`, `windowsHide: true`,
 * `detached: false`, `stdio: ["ignore", "pipe", "pipe"]`) and returns exit code + output.
 */
export async function executeWatcherScript(
	entry: ScriptWatcherEntry,
	vaultBasePath: string,
	timeoutSec: number,
	effectiveIntervalMin?: number
): Promise<ScriptExecutionResult> {
	const startedMs = Date.now();
	const safeTimeoutMs = Math.max(5, Math.min(600, timeoutSec || DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC)) * 1000;

	let scriptFilePath = "";
	try {
		if (entry.scriptContent && entry.scriptContent.trim()) {
			scriptFilePath = await materializeEmbeddedScript(
				entry.key,
				entry.runtime,
				entry.scriptContent
			);
		} else if (entry.scriptPath && entry.scriptPath.trim()) {
			scriptFilePath = resolvePortablePath(entry.scriptPath, vaultBasePath);
			if (!fs.existsSync(scriptFilePath)) {
				return {
					exitCode: null,
					stdout: "",
					stderr: "",
					spawnError: `Script introuvable sur ce poste : ${scriptFilePath}`,
					timedOut: false,
					durationMs: Date.now() - startedMs,
					commandSummary: `${entry.runtime} ${scriptFilePath}`,
				};
			}
		} else {
			return {
				exitCode: null,
				stdout: "",
				stderr: "",
				spawnError: `Aucun script configuré (scriptContent et scriptPath vides) pour le watcher « ${entry.key} ».`,
				timedOut: false,
				durationMs: Date.now() - startedMs,
				commandSummary: `${entry.runtime} <missing>`,
			};
		}
	} catch (err: any) {
		return {
			exitCode: null,
			stdout: "",
			stderr: "",
			spawnError: `Impossible de préparer le script : ${err?.message || String(err)}`,
			timedOut: false,
			durationMs: Date.now() - startedMs,
			commandSummary: `${entry.runtime} ${entry.key}`,
		};
	}

	const cwd = entry.cwd ? resolvePortablePath(entry.cwd, vaultBasePath) : vaultBasePath;
	if (cwd && !fs.existsSync(cwd)) {
		return {
			exitCode: null,
			stdout: "",
			stderr: "",
			spawnError: `Répertoire de travail (cwd) introuvable : ${cwd}`,
			timedOut: false,
			durationMs: Date.now() - startedMs,
			commandSummary: `${entry.runtime} ${scriptFilePath}`,
		};
	}

	let spec: { executable: string; args: string[]; envPatch: Record<string, string> };
	try {
		spec = resolveRuntimeCommand(entry.runtime, scriptFilePath, entry.args || []);
	} catch (err: any) {
		return {
			exitCode: null,
			stdout: "",
			stderr: "",
			spawnError: err?.message || String(err),
			timedOut: false,
			durationMs: Date.now() - startedMs,
			commandSummary: `${entry.runtime} ${scriptFilePath}`,
		};
	}
	const commandSummary = `${path.basename(spec.executable)} ${spec.args.join(" ")}`.trim();

	const env: NodeJS.ProcessEnv = {
		...process.env,
		...spec.envPatch,
		SLIDEFLOW_VAULT_PATH: vaultBasePath,
		SLIDEFLOW_WATCHER_KEY: entry.key,
		SLIDEFLOW_WATCHER_LABEL: entry.label,
		SLIDEFLOW_NOTE_PATH: entry.notePath || "",
		SLIDEFLOW_HOST: os.hostname(),
		SLIDEFLOW_USER: getCurrentOsUsername(),
		SLIDEFLOW_INTERVAL_MIN: String(
			effectiveIntervalMin || entry.checkIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
		),
		SLIDEFLOW_LAST_WAKE_AT: entry.lastWakeAt || "",
		SLIDEFLOW_LAST_AGENT_AT: entry.updatedAt || "",
		SLIDEFLOW_LAST_AGENT_HOST: entry.updatedByHost || "",
		SLIDEFLOW_SAFETY_WAKE_AT: entry.safetyWakeAt || "",
	};

	return new Promise<ScriptExecutionResult>((resolve) => {
		const stdoutBuf = new CappedUtf8Collector();
		const stderrBuf = new CappedUtf8Collector();
		let settled = false;
		let timedOut = false;
		let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(spec.executable, spec.args, {
				cwd: cwd || undefined,
				env,
				shell: false,
				windowsHide: true,
				detached: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err: any) {
			resolve({
				exitCode: null,
				stdout: "",
				stderr: "",
				spawnError: err?.message || String(err),
				timedOut: false,
				durationMs: Date.now() - startedMs,
				commandSummary,
			});
			return;
		}

		const finish = (
			code: number | null,
			spawnError: string | null,
			isTimeout: boolean
		): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (exitDrainTimer !== null) {
				clearTimeout(exitDrainTimer);
				exitDrainTimer = null;
			}
			try {
				child.stdout?.destroy();
				child.stderr?.destroy();
			} catch {
				// ignore stream teardown errors
			}
			resolve({
				exitCode: code,
				stdout: stdoutBuf.finish(),
				stderr: stderrBuf.finish(),
				spawnError,
				timedOut: isTimeout,
				durationMs: Date.now() - startedMs,
				commandSummary,
			});
		};

		// C1 fix: force-resolve on timeout even if an orphaned grandchild keeps stdio pipes open!
		const timer = setTimeout(() => {
			if (settled) return;
			timedOut = true;
			killProcessTreeInvisibly(child.pid);
			finish(
				null,
				`Timeout après ${Math.round(safeTimeoutMs / 1000)} s (processus interrompu).`,
				true
			);
		}, safeTimeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuf.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuf.push(chunk);
		});

		child.on("error", (err: Error) => {
			finish(null, err.message || String(err), timedOut);
		});

		// C1 fix: if script exited cleanly/error while a background descendant keeps stdout/stderr
		// inherited, drain briefly (1s) and resolve instead of hanging `cycleRunning` forever.
		child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
			if (settled || exitDrainTimer !== null) return;
			exitDrainTimer = setTimeout(() => {
				const errMsg =
					code === null && signal ? `Processus terminé par signal ${signal}.` : null;
				finish(code, errMsg, timedOut);
			}, 1_000);
		});

		child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
			const spawnError = timedOut
				? `Timeout après ${Math.round(safeTimeoutMs / 1000)} s (processus interrompu).`
				: code === null && signal
					? `Processus terminé par signal ${signal}.`
					: null;
			finish(code, spawnError, timedOut);
		});
	});
}

export function computeWakeErrorSignature(
	reason: ScriptWatcherTriggerReason,
	execution: ScriptExecutionResult
): string {
	const raw = [
		reason,
		String(execution.exitCode ?? "null"),
		(execution.spawnError || "").trim().slice(0, 300),
		(execution.stderr || "").trim().slice(0, 512),
		(execution.stdout || "").trim().slice(0, 512),
	].join("|");
	return crypto.createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 16);
}

/**
 * Pure wake-up decision rule:
 * - ANY execution error, timeout, or non-zero exit code wakes the agent (including script bugs).
 * - Unparseable `safetyWakeAt` wakes Fail-Fast with `script_error`.
 * - Exit code 0 wakes ONLY if `safetyWakeAt` has been reached or exceeded.
 */
export function evaluateWatcherWakeDecision(
	entry: ScriptWatcherEntry,
	execution: ScriptExecutionResult,
	nowMs: number = Date.now()
): ScriptWatcherWakeDecision {
	if (execution.timedOut || execution.spawnError) {
		return {
			shouldWake: true,
			reason: "script_error",
			summary: execution.spawnError || "Erreur d'exécution du script de veille",
		};
	}
	if (execution.exitCode !== 0) {
		return {
			shouldWake: true,
			reason: "script_exit",
			summary: `Script terminé avec code de sortie ${execution.exitCode}`,
		};
	}
	if (entry.safetyWakeAt) {
		const safetyTs = Date.parse(entry.safetyWakeAt);
		if (Number.isNaN(safetyTs)) {
			return {
				shouldWake: true,
				reason: "script_error",
				summary: `Champ safetyWakeAt invalide (« ${entry.safetyWakeAt} ») — à corriger`,
			};
		}
		if (nowMs >= safetyTs) {
			return {
				shouldWake: true,
				reason: "safety_timeout",
				summary: `Garde-fou de sécurité atteint (${entry.safetyWakeAt}) après silence continu (exit 0)`,
			};
		}
	}
	return {
		shouldWake: false,
		reason: null,
		summary: "OK (exit 0)",
	};
}

export function buildScriptWatcherWakePrompt(params: {
	watcher: ScriptWatcherEntry;
	triggerReason: ScriptWatcherTriggerReason;
	execution: ScriptExecutionResult | null;
	vaultPath: string;
	cliScriptPath: string;
	currentHost: string;
	wokeAtIso: string;
	triggeredSafetyWakeAt?: string | null;
}): string {
	const cleanVaultPath = (params.vaultPath || "").trim().replace(/[\\/]+$/, "");
	if (!cleanVaultPath) {
		throw new Error(
			"Impossible de construire le prompt de réveil SlideFlow : chemin du coffre (vaultPath) vide."
		);
	}

	const { watcher, triggerReason, execution } = params;
	const oneShotSkillPath = path.join(cleanVaultPath, "_agents", "skills", "one-shot", "SKILL.md");
	const projectMemoryCliPath = path.join(
		cleanVaultPath,
		"_agents",
		"scripts-for-skills",
		"project_memory_cli.py"
	);
	const masterNoteAbsPath = watcher.notePath
		? path.join(cleanVaultPath, ...watcher.notePath.split("/"))
		: "";

	let triggerBlock = "";
	if (triggerReason === "safety_timeout") {
		const expiredDeadline = params.triggeredSafetyWakeAt || watcher.safetyWakeAt || "non renseignée";
		triggerBlock = [
			`- Motif : **Garde-fou temporel de sécurité atteint** (échéance atteinte : ${expiredDeadline}).`,
			`- Le script de veille a renvoyé \`exit 0\` sans déclencher avant cette échéance. Il s'agit d'un **contrôle anti-silence planifié** : vérifie si le script est toujours pertinent et sain (sans bogue silencieux qui l'empêcherait de détecter un vrai événement). Si le script est **sain** et qu'il n'y a rien à faire, **ne modifie pas le script** (prolonge simplement l'horizon \`--safety-hours\` si nécessaire, ou utilise \`pause\` / \`remove\` si la veille n'a plus lieu d'être) ; ne corrige le script que si un véritable bogue ou faux positif est identifié.`,
		].join("\n");
	} else if (triggerReason === "manual") {
		triggerBlock = `- Motif : **Déclenchement manuel depuis SlideFlow** par Henri sur ${params.currentHost}.`;
	} else {
		const codeLabel =
			execution?.exitCode !== null && execution?.exitCode !== undefined
				? String(execution.exitCode)
				: "N/A (erreur de lancement / timeout)";
		const parts = [
			`- Motif : **${triggerReason === "script_error" ? "Erreur d'exécution / timeout du script" : "Code de retour non nul du script"}** (code : \`${codeLabel}\`, durée : ${execution ? `${execution.durationMs} ms` : "N/A"}).`,
			`- Rappel important : tout code de retour non nul ou erreur te réveille volontairement (y compris un bogue ou une condition mal calibrée dans le script). **Si tu constates qu'il n'y avait rien à faire**, applique la règle anti-faux-réveils nuancée ci-dessous : corrige le script uniquement si un **véritable faux positif ou bogue de logique** est identifié (sans jamais toucher un script sain dont l'événement a simplement été résolu entre-temps, et sans jamais sur-filtrer ni avaler de vraies erreurs Fail-Fast).`,
		];
		if (execution?.spawnError) {
			parts.push(`- Erreur système : ${execution.spawnError}`);
		}
		if (execution?.stdout?.trim()) {
			parts.push(`- Sortie standard (\`stdout\`) :\n\`\`\`text\n${execution.stdout.trim()}\n\`\`\``);
		}
		if (execution?.stderr?.trim()) {
			parts.push(`- Sortie d'erreur (\`stderr\`) :\n\`\`\`text\n${execution.stderr.trim()}\n\`\`\``);
		}
		triggerBlock = parts.join("\n");
	}

	const prevAt = watcher.updatedAt || watcher.createdAt || "horodatage inconnu";
	const prevHost = watcher.updatedByHost || "PC inconnu";
	const handoffBlock = watcher.handoffMessage.trim()
		? `\`\`\`text\n${watcher.handoffMessage.trim()}\n\`\`\``
		: "_(Aucun message de relais laissé par l'agent précédent.)_";
	const scriptSourceLine = watcher.scriptContent.trim()
		? `- Source du script : embarquée dans \`_agents/slideflow_watchers.json\` (runtime \`${watcher.runtime}\`, inspectable via \`get ${watcher.key}\`)`
		: watcher.scriptPath
			? `- Source du script : fichier externe \`${watcher.scriptPath}\` (runtime \`${watcher.runtime}\`)`
			: `- Source du script : *(manquante — runtime \`${watcher.runtime}\`)*`;

	const lines = [
		`/one-shot`,
		``,
		`Tu es réveillé automatiquement en mode **\`/one-shot\`** par **SlideFlow** pour travailler sur le projet **${watcher.label}** (clé watcher : \`${watcher.key}\`).`,
		`- Horodatage du réveil : \`${params.wokeAtIso}\` sur le PC **\`${params.currentHost}\`**`,
		watcher.notePath
			? `- Note Maîtresse cible : \`${masterNoteAbsPath}\` (\`${watcher.notePath}\`)`
			: `- Note Maîtresse cible : *(non spécifiée dans le watcher)*`,
		scriptSourceLine,
		``,
		`## 1. Déclencheur du réveil`,
		triggerBlock,
		``,
		`## 2. Message de relais du dernier agent (${prevAt} · PC \`${prevHost}\`)`,
		handoffBlock,
		``,
		`## 3. Protocole obligatoire (/one-shot, Anti-Faux-Réveils, Notes Obsidian, Mise à jour du Watcher & Clôture)`,
		`1. **Applique intégralement le skill \`/one-shot\`** (\`${oneShotSkillPath}\`) en totale autonomie (zéro \`ask_question\`).`,
		`2. **Règle anti-faux-réveils nuancée (si tu constates qu'il n'y avait rien à faire)** : inspecte obligatoirement la sortie ci-dessus et le script actuellement enregistré (\`python ${JSON.stringify(params.cliScriptPath)} get ${JSON.stringify(watcher.key)}\`${watcher.scriptPath ? ` ou \`${watcher.scriptPath}\`` : ""}) pour distinguer strictement deux cas :`,
		`   - **(a) Véritable faux positif ou bogue de logique identifié** (événement déjà traité non dédupliqué, condition/seuil mal calibré, état obsolète, bug de code, ciblage PC inadapté ou garde-fou \`safetyWakeAt\` trop court) : **ne te contente JAMAIS de terminer sans corriger** — corrige durablement le script ou sa configuration via \`upsert\` (ou \`pause\` / \`remove\` si la veille n'a plus lieu d'être), puis **exécute le script corrigé localement pour vérifier qu'il renvoie bien \`exit 0\` dans l'état actuel** afin que ce faux réveil ne se reproduise plus.`,
		`   - **(b) Script sain sans bogue** (réveil normal de sécurité anti-silence \`safety_timeout\` où le script fonctionne sainement, ou événement légitime déjà résolu entre-temps par Henri ou un autre PC) : **ne modifie PAS un script sain** (prolonge simplement \`--safety-hours\` si besoin), et **ne sur-filtre ni ne masque JAMAIS de vraies erreurs** (\`Fail-Fast\`, interdiction de tout \`try/except\` silencieux renvoyant \`exit 0\`).`,
		`3. **Anti-réentrance active** : tant que ta session tourne, SlideFlow maintient ce watcher en pause (aucune relance parallèle). Le verrou sera libéré automatiquement à la fin de ta session.`,
		`4. **Inspecter, mettre à jour, corriger ou supprimer le watcher avant de terminer** (unicité stricte garantie : 1 seul watcher par projet/note, script embarqué synchronisé Multi-PC) :`,
		`   - Inspecter la configuration et le script source actuellement enregistrés :`,
		`     \`python ${JSON.stringify(params.cliScriptPath)} get ${JSON.stringify(watcher.key)}\``,
		`   - Mettre à jour le script, le message de relais et le garde-fou (fréquence par défaut : **15 min** — **recommandation stricte de sobriété : toujours rester sur 15 min tant que cela suffit** et ne surcharger via \`--interval-min <N>\` ou frontmatter \`# --- / # interval_min: <N> / # ---\` qu'en cas de besoin réel justifié ; ciblage d'un autre PC possible via \`--exclude-host self\` ou \`--target-host <host>\`) :`,
		`     \`python ${JSON.stringify(params.cliScriptPath)} upsert --key ${JSON.stringify(watcher.key)} --label ${JSON.stringify(watcher.label)}${watcher.notePath ? ` --note ${JSON.stringify(watcher.notePath)}` : ""} --runtime ${watcher.runtime} --script-file "<chemin_script>" --handoff "<nouvelles instructions pour le prochain réveil>" --safety-hours 24\``,
		`   - Mettre en pause ou supprimer si la surveillance est terminée :`,
		`     \`python ${JSON.stringify(params.cliScriptPath)} pause ${JSON.stringify(watcher.key)}\` ou \`python ${JSON.stringify(params.cliScriptPath)} remove ${JSON.stringify(watcher.key)}\``,
		`5. **Mets obligatoirement à jour la Note Maîtresse Obsidian** (et ses sous-notes / section \`## 🚀 Quelles Sont les Prochaines Étapes ?\` en \`- [ ] 🚨 / ⚠️ / 🔵\`, et fiche partagée \`/briefing\` si existante).`,
		`6. **Exécute obligatoirement la clôture Project Memory** (si ce watcher correspond à un projet actif suivi) :`,
		`   \`python ${JSON.stringify(projectMemoryCliPath)} feedback ${JSON.stringify(watcher.label)} <action> --transcript auto --keep-diff\``,
	];

	return lines.join("\n");
}

function summarizeExecutionOutput(exec: ScriptExecutionResult): string {
	const raw = (exec.spawnError || exec.stderr || exec.stdout || "")
		.trim()
		.replace(/\s+/g, " ");
	if (!raw) return exec.exitCode === 0 ? "exit 0" : `exit ${exec.exitCode}`;
	return raw.length > MAX_SNIPPET_CHARS ? `${raw.slice(0, MAX_SNIPPET_CHARS)}…` : raw;
}

export class ScriptWatcherEngine {
	private app: App;
	private syncGate: ObsidianSyncGate;
	private callbacks: ScriptWatcherEngineCallbacks;
	private hostName: string;
	private userName: string;

	private status: ScriptWatcherEngineStatus = "stopped";
	private statusDetail: string = "Arrêté";
	private lastCheckAt: string | null = null;
	private nextCheckAt: string | null = null;
	private currentWatcherKey: string | null = null;
	private lastError: string | null = null;
	private cachedWatchers: ScriptWatcherEntry[] = [];

	private started: boolean = false;
	private paused: boolean = false;
	private cycleRunning: boolean = false;
	private pendingCheckAfterSync: boolean = false;
	private inFlightKeys: Set<string> = new Set();
	/** Local runs owned by this SlideFlow instance (`key -> runId`) for 90s heartbeat renewal. */
	private ownedRuns: Map<string, string> = new Map();
	/**
	 * In-memory check telemetry (`exit 0`, suppressed duplicate errors, etc.) kept off the synced
	 * JSON file so routine checks produce ZERO Obsidian Sync writes (fixes C2 & reduces I2).
	 */
	private localTelemetry: Map<string, LocalCheckTelemetry> = new Map();
	/** Per-watcher next scheduled check timestamp (`ms`), supporting per-script intervals (default 15m). */
	private watcherNextDueMs: Map<string, number> = new Map();
	/** Last observed `updatedAt` per watcher key so remote Sync updates become due immediately. */
	private watcherLastUpdatedAt: Map<string, string> = new Map();
	/** Last observed or self-written `mtimeMs` of `_agents/slideflow_watchers.json` (zero-loop remote sync detection). */
	private lastRegistryMtimeMs: number = 0;

	private pollTimer: ReturnType<typeof setTimeout> | null = null;
	private postSyncStaggerTimer: ReturnType<typeof setTimeout> | null = null;
	private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	private unsubSyncGate: (() => void) | null = null;
	private listeners: Set<(snap: ScriptWatcherEngineSnapshot) => void> = new Set();

	constructor(
		app: App,
		syncGate: ObsidianSyncGate,
		callbacks: ScriptWatcherEngineCallbacks,
		hostName: string = os.hostname(),
		userName: string = getCurrentOsUsername()
	) {
		this.app = app;
		this.syncGate = syncGate;
		this.callbacks = callbacks;
		this.hostName = hostName;
		this.userName = userName;
	}

	public subscribe(listener: (snap: ScriptWatcherEngineSnapshot) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	public getSnapshot(): ScriptWatcherEngineSnapshot {
		const cfg = this.callbacks.getConfig();
		const watcherNextCheckAt: Record<string, string> = {};
		for (const [k, ts] of this.watcherNextDueMs.entries()) {
			if (Number.isFinite(ts) && ts > 0) {
				watcherNextCheckAt[k] = new Date(ts).toISOString();
			}
		}
		return {
			status: this.status,
			statusDetail: this.statusDetail,
			pollIntervalMin: Math.max(
				MIN_SCRIPT_WATCHER_INTERVAL_MIN,
				cfg.pollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
			),
			reuseConversationByDefault: cfg.reuseConversationByDefault !== false,
			maxTurnsBeforeRotate: cfg.maxTurnsBeforeRotate,
			syncGate: this.syncGate.getStatus(),
			lastCheckAt: this.lastCheckAt,
			nextCheckAt: this.nextCheckAt,
			watcherNextCheckAt,
			currentWatcherKey: this.currentWatcherKey,
			lastError: this.lastError,
			watchers: this.cachedWatchers.map((w) => {
				const local = this.localTelemetry.get(w.key);
				const diskCheckTs = Date.parse(w.lastCheckAt || "") || 0;
				const localCheckTs = local ? Date.parse(local.lastCheckAt) || 0 : 0;
				const merged: ScriptWatcherEntry =
					local && localCheckTs >= diskCheckTs
						? {
								...w,
								lastCheckAt: local.lastCheckAt,
								lastCheckHost: local.lastCheckHost,
								lastCheckExitCode: local.lastCheckExitCode,
								lastCheckDurationMs: local.lastCheckDurationMs,
								lastCheckStatus: local.lastCheckStatus,
								lastCheckOutputSnippet: local.lastCheckOutputSnippet,
								activeRun: w.activeRun ? { ...w.activeRun } : null,
							}
						: {
								...w,
								activeRun: w.activeRun ? { ...w.activeRun } : null,
							};
				return merged;
			}),
			hostName: this.hostName,
			userName: this.userName,
		};
	}

	public registerOwnedRun(watcherKey: string, runId: string): void {
		const norm = normalizeWatcherKey(watcherKey);
		if (!norm || !runId) return;
		this.ownedRuns.set(norm, runId);
		this.ensureHeartbeatRunning();
		void this.refreshOwnedHeartbeats();
	}

	/**
	 * Schedules a post-Sync / startup check after a deterministic per-host stagger (`computeHostStaggerMs`),
	 * preventing two awake PCs from evaluating and claiming the same watcher on the exact same second
	 * right after Obsidian Sync finishes downloading a registry update.
	 */
	private schedulePostSyncCheck(): void {
		if (this.postSyncStaggerTimer !== null || this.cycleRunning) return;
		if (!this.started || this.paused) return;
		const staggerMs = computeHostStaggerMs(this.hostName);
		if (staggerMs <= 0) {
			void this.checkAllNow(false);
			return;
		}
		this.status = "active";
		this.statusDetail = `Sync prêt — décalage multi-PC (${Math.round(staggerMs / 1000)} s)…`;
		this.nextCheckAt = new Date(Date.now() + staggerMs).toISOString();
		this.emit();
		this.postSyncStaggerTimer = setTimeout(() => {
			this.postSyncStaggerTimer = null;
			if (!this.started || this.paused || this.cycleRunning) return;
			void this.checkAllNow(false);
		}, staggerMs);
	}

	private clearPostSyncStaggerTimer(): void {
		if (this.postSyncStaggerTimer !== null) {
			clearTimeout(this.postSyncStaggerTimer);
			this.postSyncStaggerTimer = null;
		}
	}

	public start(): void {
		if (this.started && !this.paused) return;
		this.started = true;
		this.paused = false;
		this.lastError = null;

		if (!this.unsubSyncGate) {
			this.unsubSyncGate = this.syncGate.subscribe((gateStatus) => {
				if (!this.started || this.paused) {
					this.emit();
					return;
				}
				if (gateStatus.canRun && this.pendingCheckAfterSync) {
					this.pendingCheckAfterSync = false;
					if (this.hasAnyDueWatcherOrRegistryChanged()) {
						this.schedulePostSyncCheck();
					} else {
						this.status = "active";
						this.statusDetail = `Actif (${this.cachedWatchers.filter((w) => w.enabled).length} watcher${this.cachedWatchers.filter((w) => w.enabled).length > 1 ? "s" : ""})`;
						this.scheduleNextCycle();
						this.emit();
					}
					return;
				}
				if (gateStatus.canRun && !this.cycleRunning && this.hasRegistryFileChangedOnDisk()) {
					// Obsidian Sync just downloaded a remote registry update (e.g. cross-PC task or new script):
					// apply deterministic per-host stagger before checking so two awake PCs never race at t=0.
					this.schedulePostSyncCheck();
					return;
				}
				if (!gateStatus.canRun && this.status === "active") {
					this.clearPostSyncStaggerTimer();
					this.status = "waiting_sync";
					this.statusDetail = gateStatus.detail;
				}
				this.emit();
			});
		}

		void this.refreshWatchersFromDisk().then(async () => {
			// M12 fix: immediately re-arm local heartbeats after Obsidian reload even if Sync is still catching up
			for (const w of this.cachedWatchers) {
				if (w.activeRun && w.activeRun.host === this.hostName) {
					try {
						const alive = await this.callbacks.isLocalRunAlive(w.activeRun);
						if (alive) {
							this.registerOwnedRun(w.key, w.activeRun.runId);
						}
					} catch (err) {
						console.warn(
							`[SlideFlow ScriptWatcherEngine] Startup liveness check failed for ${w.key}:`,
							err
						);
					}
				}
			}
			const gate = this.syncGate.getStatus();
			if (gate.canRun) {
				this.schedulePostSyncCheck();
			} else {
				this.pendingCheckAfterSync = true;
				this.status = "waiting_sync";
				this.statusDetail = gate.detail;
				this.syncGate.nudgeSyncIfNeeded();
				this.scheduleNextCycle();
				this.emit();
			}
		});
	}

	public pause(): void {
		if (!this.started) return;
		this.paused = true;
		this.pendingCheckAfterSync = false;
		this.clearPollTimer();
		this.nextCheckAt = null;
		this.status = "paused";
		this.statusDetail = "En pause";
		this.emit();
	}

	public resume(): void {
		if (!this.started) {
			this.start();
			return;
		}
		this.paused = false;
		this.lastError = null;
		const gate = this.syncGate.getStatus();
		if (gate.canRun) {
			this.status = "active";
			this.statusDetail = "Repris";
			this.emit();
			void this.checkAllNow(false);
		} else {
			this.pendingCheckAfterSync = true;
			this.status = "waiting_sync";
			this.statusDetail = gate.detail;
			this.syncGate.nudgeSyncIfNeeded();
			this.scheduleNextCycle();
			this.emit();
		}
	}

	public stop(): void {
		this.started = false;
		this.paused = false;
		this.pendingCheckAfterSync = false;
		this.clearPollTimer();
		this.stopHeartbeat();
		if (this.unsubSyncGate) {
			this.unsubSyncGate();
			this.unsubSyncGate = null;
		}
		this.nextCheckAt = null;
		this.currentWatcherKey = null;
		this.status = "stopped";
		this.statusDetail = "Arrêté";
		this.emit();
	}

	public dispose(): void {
		this.stop();
		this.listeners.clear();
	}

	public onConfigChanged(): void {
		const cfg = this.callbacks.getConfig();
		const defaultMin = Math.max(
			MIN_SCRIPT_WATCHER_INTERVAL_MIN,
			cfg.pollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
		);
		const vaultBasePath = this.callbacks.getVaultBasePath();
		const now = Date.now();
		for (const w of this.cachedWatchers) {
			const meta = resolveWatcherEffectiveMeta(w, defaultMin, vaultBasePath);
			if (!meta.hasCustomInterval && this.watcherNextDueMs.has(w.key)) {
				this.watcherNextDueMs.set(w.key, this.computeNextWatcherDueMs(now, meta.intervalMin));
			}
		}
		if (this.started && !this.paused) {
			this.scheduleNextCycle();
		}
		this.emit();
	}

	public async refreshWatchersFromDisk(): Promise<ScriptWatcherEntry[]> {
		try {
			const res = await readVaultJsonAtomic<ScriptWatchersPayload>(
				this.app,
				SCRIPT_WATCHERS_FILE_PATH
			);
			this.recordRegistryMtime();
			if (!res || !res.data || typeof res.data.watchers !== "object") {
				this.cachedWatchers = [];
			} else {
				const { watchers } = deduplicateWatchersMap(res.data.watchers);
				this.cachedWatchers = Object.values(watchers).sort((a, b) =>
					a.label.localeCompare(b.label, "fr")
				);
			}
		} catch (err: any) {
			this.lastError = err?.message || String(err);
		}
		this.emit();
		return this.cachedWatchers;
	}

	public async checkAllNow(manual: boolean = true): Promise<void> {
		if (this.cycleRunning) return;
		if (!manual && (!this.started || this.paused)) return;
		this.clearPostSyncStaggerTimer();

		const gate = this.syncGate.getStatus();
		if (!gate.canRun) {
			this.pendingCheckAfterSync = true;
			this.status = "waiting_sync";
			this.statusDetail = gate.detail;
			this.syncGate.nudgeSyncIfNeeded();
			if (manual) {
				this.callbacks.onNotify?.(
					`SlideFlow Réveils : reporté en attente d'Obsidian Sync (${gate.detail}).`,
					5000
				);
			}
			if (this.started && !this.paused) {
				this.scheduleNextCycle();
			}
			this.emit();
			return;
		}

		this.cycleRunning = true;
		this.pendingCheckAfterSync = false;
		this.lastError = null;
		this.status = "checking";
		this.statusDetail = "Vérification des scripts de veille…";
		this.emit();

		try {
			const entries = await this.loadAndDeduplicateStore();
			this.cachedWatchers = entries;
			this.emit();

			const cfg = this.callbacks.getConfig();
			const defaultMin = Math.max(
				MIN_SCRIPT_WATCHER_INTERVAL_MIN,
				cfg.pollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
			);
			const vaultBasePath = this.callbacks.getVaultBasePath();
			const activeKeys = new Set<string>();
			let evaluatedCount = 0;

			// C2 fix: gate was verified at cycle start (ensuring synced registry); never abort mid-cycle
			// because our own claims/heartbeats or user note edits trigger Obsidian Sync passes.
			for (const entry of entries) {
				if (!this.started && !manual) break;
				if (this.paused && !manual) break;
				if (!entry.enabled) {
					this.watcherNextDueMs.delete(entry.key);
					continue;
				}
				const meta = resolveWatcherEffectiveMeta(entry, defaultMin, vaultBasePath);
				if (!doesWatcherMatchHost(meta, this.hostName, this.userName)) {
					this.watcherNextDueMs.delete(entry.key);
					this.watcherLastUpdatedAt.set(entry.key, entry.updatedAt);
					continue;
				}
				activeKeys.add(entry.key);

				if (!manual) {
					const nowMs = Date.now();
					const dueMs = this.watcherNextDueMs.get(entry.key);
					const prevUpdated = this.watcherLastUpdatedAt.get(entry.key);
					const isNewOrUpdated = !prevUpdated || prevUpdated !== entry.updatedAt;
					const isDue =
						dueMs === undefined ||
						isNewOrUpdated ||
						nowMs >= dueMs - WATCHER_DUE_TOLERANCE_MS;
					if (!isDue) {
						continue;
					}
				}

				evaluatedCount++;
				await this.evaluateSingleWatcher(entry.key, false);
			}

			// Prune scheduling maps for deleted/disabled/other-host watchers
			for (const k of Array.from(this.watcherNextDueMs.keys())) {
				if (!activeKeys.has(k)) {
					this.watcherNextDueMs.delete(k);
				}
			}
			const existingKeys = new Set(entries.map((e) => e.key));
			for (const k of Array.from(this.watcherLastUpdatedAt.keys())) {
				if (!existingKeys.has(k)) {
					this.watcherLastUpdatedAt.delete(k);
				}
			}

			if (evaluatedCount > 0 || manual || !this.lastCheckAt) {
				this.lastCheckAt = new Date().toISOString();
			}
			await this.refreshWatchersFromDisk();
			if (!this.pendingCheckAfterSync) {
				this.status = !this.started ? "stopped" : this.paused ? "paused" : "active";
				this.statusDetail =
					this.cachedWatchers.length > 0
						? `Actif (${this.cachedWatchers.filter((w) => w.enabled).length} watcher${this.cachedWatchers.filter((w) => w.enabled).length > 1 ? "s" : ""})`
						: "Actif (0 watcher configuré)";
			}
		} catch (err: any) {
			this.lastError = err?.message || String(err);
			this.status = "error";
			this.statusDetail = `Erreur : ${this.lastError}`;
			console.error("[SlideFlow ScriptWatcherEngine] Check cycle failed:", err);
		} finally {
			this.cycleRunning = false;
			this.currentWatcherKey = null;
			if (this.started && !this.paused) {
				this.scheduleNextCycle();
			}
			this.emit();
		}
	}

	/**
	 * Runs a single watcher's script immediately (from sidebar test/run icon), respecting
	 * Obsidian Sync gate and strict anti-reentrancy.
	 */
	public async runSingleWatcherNow(watcherKey: string): Promise<void> {
		const gate = this.syncGate.getStatus();
		if (!gate.canRun) {
			this.syncGate.nudgeSyncIfNeeded();
			this.callbacks.onNotify?.(
				`SlideFlow Réveils : impossible avant la fin d'Obsidian Sync (${gate.detail}).`,
				5000
			);
			return;
		}
		await this.evaluateSingleWatcher(watcherKey, true);
		await this.refreshWatchersFromDisk();
	}

	public async toggleWatcherEnabled(watcherKey: string): Promise<void> {
		const norm = normalizeWatcherKey(watcherKey);
		await this.mutateStore((store) => {
			const entry = store.watchers[norm];
			if (!entry) return false;
			const nowMs = Date.now();
			const wasEnabled = entry.enabled !== false;
			entry.enabled = !wasEnabled;
			if (entry.enabled && !wasEnabled) {
				const cfg = this.callbacks.getConfig();
				const defaultRollMins = Math.max(
					60,
					(cfg.defaultSafetyHours || DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS) * 60
				);
				if (entry.safetyMaxSilenceMinutes && entry.safetyMaxSilenceMinutes > 0) {
					const minNextMs = nowMs + entry.safetyMaxSilenceMinutes * 60_000;
					const curMs = entry.safetyWakeAt ? Date.parse(entry.safetyWakeAt) : 0;
					if (!curMs || Number.isNaN(curMs) || curMs < minNextMs) {
						entry.safetyWakeAt = new Date(minNextMs).toISOString();
					}
				} else if (entry.safetyWakeAt) {
					const curMs = Date.parse(entry.safetyWakeAt);
					if (Number.isNaN(curMs) || curMs <= nowMs) {
						entry.safetyMaxSilenceMinutes = defaultRollMins;
						entry.safetyWakeAt = new Date(nowMs + defaultRollMins * 60_000).toISOString();
					}
				}
			}
			entry.updatedAt = new Date(nowMs).toISOString();
			entry.updatedByHost = this.hostName;
			return true;
		});
		await this.refreshWatchersFromDisk();
	}

	public async removeWatcher(watcherKey: string): Promise<void> {
		const norm = normalizeWatcherKey(watcherKey);
		this.ownedRuns.delete(norm);
		await this.mutateStore((store) => {
			if (!store.watchers[norm]) return false;
			delete store.watchers[norm];
			return true;
		});
		if (this.ownedRuns.size === 0) {
			this.stopHeartbeat();
		}
		await this.refreshWatchersFromDisk();
	}

	public async updateActiveRunMetadata(
		watcherKey: string,
		runId: string,
		patch: Partial<Pick<ScriptWatcherActiveRun, "pid" | "conversationId" | "backendMode">> & {
			model?: string | null;
			wakeCount?: number | null;
			rotatedReason?: string | null;
		}
	): Promise<void> {
		const norm = normalizeWatcherKey(watcherKey);
		await this.mutateStore((store) => {
			const entry = store.watchers[norm];
			if (!entry || !entry.activeRun || entry.activeRun.runId !== runId) return false;
			const nowIso = new Date().toISOString();
			// I1 fix: never overwrite an already-populated field (e.g. CLI pid from synchronous onSpawn) with null
			const nextRun: ScriptWatcherActiveRun = {
				...entry.activeRun,
				heartbeatAt: nowIso,
			};
			if (patch.pid !== null && patch.pid !== undefined) {
				nextRun.pid = patch.pid;
			}
			if (patch.conversationId !== null && patch.conversationId !== undefined) {
				nextRun.conversationId = patch.conversationId;
			}
			if (patch.backendMode !== null && patch.backendMode !== undefined) {
				nextRun.backendMode = patch.backendMode;
			}
			entry.activeRun = nextRun;

			if (nextRun.conversationId) {
				const hostKey = nextRun.host || this.hostName;
				const byHost: Record<string, ScriptWatcherHostConversation> = {
					...(entry.conversationsByHost || {}),
				};
				const prevRec = byHost[hostKey];
				const resolvedWakeCount =
					typeof patch.wakeCount === "number" && patch.wakeCount > 0
						? patch.wakeCount
						: prevRec && prevRec.conversationId === nextRun.conversationId
							? Math.max(1, prevRec.wakeCount || 1)
							: 1;
				byHost[hostKey] = {
					conversationId: nextRun.conversationId,
					backendMode: nextRun.backendMode,
					model: (patch.model || prevRec?.model || entry.model || DREAM_INBOX_ORCHESTRATOR_MODEL).trim(),
					updatedAt: nowIso,
					wakeCount: resolvedWakeCount,
				};
				entry.conversationsByHost = byHost;
			}
			if (patch.rotatedReason !== undefined) {
				entry.lastConversationRotatedReason = patch.rotatedReason;
			}
			return true;
		});
		await this.refreshWatchersFromDisk();
	}

	public async onAgentRunFinished(
		watcherKey: string,
		runId: string,
		exitCode: number,
		errorSummary: string | null
	): Promise<void> {
		const norm = normalizeWatcherKey(watcherKey);
		if (this.ownedRuns.get(norm) === runId) {
			this.ownedRuns.delete(norm);
			void this.writeLocalHeartbeatsFile();
		}
		if (this.ownedRuns.size === 0) {
			this.stopHeartbeat();
		}
		const finishedMs = Date.now();
		const finishedIso = new Date(finishedMs).toISOString();
		const cfg = this.callbacks.getConfig();
		const defaultMin = Math.max(
			MIN_SCRIPT_WATCHER_INTERVAL_MIN,
			cfg.pollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
		);
		let finishedEntry: ScriptWatcherEntry | null = null;
		await this.mutateStore((store) => {
			const entry = store.watchers[norm];
			if (!entry) return false;
			const wasSafetyRun =
				entry.activeRun?.runId === runId &&
				entry.activeRun.triggerReason === "safety_timeout";
			// Only release if this run still owns the lock (never unlock a newer run!)
			if (entry.activeRun && entry.activeRun.runId === runId) {
				entry.activeRun = null;
			}
			// I3 fix: ensure a finished agent whose run exceeded a short safety window is not immediately
			// re-woken on the next cycle if it did not manually bump safetyWakeAt.
			if (wasSafetyRun || entry.safetyMaxSilenceMinutes) {
				const rollMins =
					entry.safetyMaxSilenceMinutes ||
					Math.max(
						60,
						(cfg.defaultSafetyHours || DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS) * 60
					);
				const minNextMs = finishedMs + rollMins * 60_000;
				const currentSafetyMs = entry.safetyWakeAt ? Date.parse(entry.safetyWakeAt) : 0;
				if (!currentSafetyMs || Number.isNaN(currentSafetyMs) || currentSafetyMs < minNextMs) {
					entry.safetyWakeAt = new Date(minNextMs).toISOString();
				}
			}
			entry.lastRunFinishedAt = finishedIso;
			entry.lastRunExitCode = exitCode;
			entry.lastRunError = errorSummary;
			finishedEntry = { ...entry };
			return true;
		});
		if (finishedEntry) {
			const resolved = resolveWatcherEffectiveMeta(
				finishedEntry,
				defaultMin,
				this.callbacks.getVaultBasePath()
			);
			this.watcherLastUpdatedAt.set(norm, (finishedEntry as ScriptWatcherEntry).updatedAt);
			this.watcherNextDueMs.set(norm, this.computeNextWatcherDueMs(finishedMs, resolved.intervalMin));
		}
		await this.refreshWatchersFromDisk();
		if (this.started && !this.paused && !this.cycleRunning) {
			this.scheduleNextCycle();
		}
	}

	private async evaluateSingleWatcher(rawKey: string, manualNotify: boolean): Promise<void> {
		const key = normalizeWatcherKey(rawKey);
		if (!key || this.inFlightKeys.has(key)) return;
		this.inFlightKeys.add(key);
		this.currentWatcherKey = key;
		this.emit();

		try {
			const currentEntry = await this.readSingleWatcherFresh(key);
			if (!currentEntry) return;
			if (!currentEntry.enabled && !manualNotify) return;

			const cfg = this.callbacks.getConfig();
			const defaultMin = Math.max(
				MIN_SCRIPT_WATCHER_INTERVAL_MIN,
				cfg.pollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
			);
			const vaultBasePath = this.callbacks.getVaultBasePath();
			const meta = resolveWatcherEffectiveMeta(currentEntry, defaultMin, vaultBasePath);
			this.watcherLastUpdatedAt.set(key, currentEntry.updatedAt);

			// 0. Host targeting filter (`targetHosts` / `excludeHosts`): skip cleanly on non-matching PCs
			//    (avoids both unnecessary script spawns and false safetyWakeAt wakes on the wrong PC).
			if (!doesWatcherMatchHost(meta, this.hostName, this.userName)) {
				this.watcherNextDueMs.delete(key);
				if (manualNotify) {
					const desc =
						meta.targetHosts.length > 0
							? `ciblé sur ${meta.targetHosts.join(", ")}`
							: `exclu sur ${meta.excludeHosts.join(", ")}`;
					this.callbacks.onNotify?.(
						`SlideFlow Réveil « ${currentEntry.label} » ignoré sur ce PC (${this.hostName} : ${desc}).`,
						5000
					);
				}
				return;
			}

			// 1. Strict anti-reentrancy + Cross-PC lock check
			if (currentEntry.activeRun) {
				const stillLocked = await this.checkOrHealActiveRun(currentEntry);
				if (stillLocked) {
					const alignedDue = this.computeNextWatcherDueMs(Date.now(), meta.intervalMin);
					const remoteCheckCap =
						currentEntry.activeRun.host !== this.hostName
							? Date.now() + Math.floor(CROSS_PC_LEASE_TTL_MS / 2)
							: alignedDue;
					this.watcherNextDueMs.set(key, Math.min(alignedDue, remoteCheckCap));
					if (manualNotify) {
						this.callbacks.onNotify?.(
							`SlideFlow Réveil « ${currentEntry.label} » en pause : agent déjà actif sur ${currentEntry.activeRun.host}.`,
							5000
						);
					}
					return;
				}
			}

			// 2. Execute script strictly invisibly (or Fail-Fast if script frontmatter metadata is invalid)
			const timeoutSec =
				currentEntry.timeoutSec || cfg.defaultTimeoutSec || DEFAULT_SCRIPT_WATCHER_TIMEOUT_SEC;
			const execution: ScriptExecutionResult = meta.frontmatterError
				? {
						exitCode: null,
						stdout: "",
						stderr: "",
						spawnError: meta.frontmatterError,
						timedOut: false,
						durationMs: 0,
						commandSummary: `${currentEntry.runtime} frontmatter`,
					}
				: await executeWatcherScript(currentEntry, vaultBasePath, timeoutSec, meta.intervalMin);
			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();
			this.watcherNextDueMs.set(key, this.computeNextWatcherDueMs(nowMs, meta.intervalMin));
			const decision = evaluateWatcherWakeDecision(currentEntry, execution, nowMs);
			const snippet = summarizeExecutionOutput(execution);

			// 3. Exit 0 and safety deadline not reached -> keep telemetry in-memory ONLY (zero synced JSON writes -> fixes C2 & I2)
			if (!decision.shouldWake || !decision.reason) {
				this.localTelemetry.set(key, {
					lastCheckAt: nowIso,
					lastCheckHost: this.hostName,
					lastCheckExitCode: execution.exitCode,
					lastCheckDurationMs: execution.durationMs,
					lastCheckStatus: "ok",
					lastCheckOutputSnippet: snippet,
				});
				if (manualNotify) {
					this.callbacks.onNotify?.(
						`SlideFlow Réveil « ${currentEntry.label} » : exit 0 (aucun réveil requis).`,
						4000
					);
				}
				return;
			}

			// 3b. I8 fix: deduplicate identical persistent failure when the previous woken agent
			// did NOT update the watcher (updatedAt <= lastWakeAt), until signature changes or safetyWakeAt hits.
			const triggerReason = decision.reason;
			const wakeSignature = computeWakeErrorSignature(triggerReason, execution);
			if (!manualNotify && triggerReason !== "safety_timeout") {
				const lastWakeTs = Date.parse(currentEntry.lastWakeAt || "") || 0;
				const updatedTs = Date.parse(currentEntry.updatedAt || "") || 0;
				const watcherUnchangedSinceWake = lastWakeTs > 0 && updatedTs <= lastWakeTs;
				const sameSignature =
					Boolean(currentEntry.lastWakeSignature) &&
					currentEntry.lastWakeSignature === wakeSignature;
				if (watcherUnchangedSinceWake && sameSignature) {
					const safetyTs = currentEntry.safetyWakeAt
						? Date.parse(currentEntry.safetyWakeAt)
						: NaN;
					if (Number.isNaN(safetyTs) || nowMs < safetyTs) {
						this.localTelemetry.set(key, {
							lastCheckAt: nowIso,
							lastCheckHost: this.hostName,
							lastCheckExitCode: execution.exitCode,
							lastCheckDurationMs: execution.durationMs,
							lastCheckStatus: triggerReason === "script_error" ? "error" : "triggered",
							lastCheckOutputSnippet: `${snippet} (déjà signalé — en attente de correction ou garde-fou)`,
						});
						return;
					}
				}
			}

			// 4. Atomic claim under cross-process lock BEFORE spawning the woken agent
			const runId = `wrun_${nowMs}_${Math.random().toString(36).slice(2, 7)}`;
			const jobId = `watch_${key.slice(0, 18)}_${nowMs}_${Math.random().toString(36).slice(2, 5)}`;
			let claimedWatcher: ScriptWatcherEntry | null = null;
			let prevSafetyWakeAt: string | null = null;
			let prevLastWakeAt: string | null = null;
			let prevLastWakeReason: ScriptWatcherTriggerReason | null = null;
			let prevLastWakeSignature: string | null = null;

			await this.mutateStore((store) => {
				const w = store.watchers[key];
				if (!w) return false;
				// Re-verify lock right before claim (eliminates race with concurrent remote/local claim)
				if (w.activeRun) {
					return false;
				}
				prevSafetyWakeAt = w.safetyWakeAt || null;
				prevLastWakeAt = w.lastWakeAt || null;
				prevLastWakeReason = w.lastWakeReason || null;
				prevLastWakeSignature = w.lastWakeSignature || null;

				w.lastCheckAt = nowIso;
				w.lastCheckHost = this.hostName;
				w.lastCheckExitCode = execution.exitCode;
				w.lastCheckDurationMs = execution.durationMs;
				w.lastCheckStatus =
					triggerReason === "safety_timeout"
						? "safety_triggered"
						: triggerReason === "script_error"
							? "error"
							: "triggered";
				w.lastCheckOutputSnippet = snippet;
				w.lastWakeAt = nowIso;
				w.lastWakeReason = triggerReason;
				w.lastWakeSignature = wakeSignature;

				// Roll safety deadline forward provisionally (restored on launch failure — I4;
				// also bumped again onAgentRunFinished — I3).
				if (triggerReason === "safety_timeout") {
					const rollMins =
						w.safetyMaxSilenceMinutes ||
						Math.max(
							60,
							(cfg.defaultSafetyHours || DEFAULT_SCRIPT_WATCHER_SAFETY_HOURS) * 60
						);
					w.safetyWakeAt = new Date(nowMs + rollMins * 60_000).toISOString();
				}

				w.activeRun = {
					runId,
					jobId,
					host: this.hostName,
					pid: null,
					conversationId: null,
					backendMode: "hub",
					startedAt: nowIso,
					heartbeatAt: nowIso,
					triggerReason,
				};
				claimedWatcher = { ...w, activeRun: { ...w.activeRun } };
				return true;
			});

			if (!claimedWatcher) {
				return;
			}

			const claimed: ScriptWatcherEntry = claimedWatcher;
			this.localTelemetry.delete(key);
			const modelLabel = claimed.model || DREAM_INBOX_ORCHESTRATOR_MODEL;
			const reuseMeta = resolveWatcherEffectiveMeta(
				claimed,
				defaultMin,
				vaultBasePath,
				cfg.reuseConversationByDefault !== false
			);
			const hostConversation = claimed.conversationsByHost?.[this.hostName] ?? null;
			const prompt = buildScriptWatcherWakePrompt({
				watcher: claimed,
				triggerReason,
				execution,
				vaultPath: vaultBasePath,
				cliScriptPath: this.callbacks.getCliScriptPath(),
				currentHost: this.hostName,
				wokeAtIso: nowIso,
				triggeredSafetyWakeAt: prevSafetyWakeAt,
			});

			this.registerOwnedRun(key, runId);

			try {
				const launchRes = await this.callbacks.launchWatcherAgent({
					watcher: claimed,
					runId,
					jobId,
					triggerReason,
					execution,
					prompt,
					modelLabel,
					reuseConversation: reuseMeta.reuseConversation,
					maxTurnsBeforeRotate: cfg.maxTurnsBeforeRotate,
					hostConversation,
				});
				await this.updateActiveRunMetadata(key, runId, {
					pid: launchRes.pid,
					conversationId: launchRes.conversationId,
					backendMode: launchRes.backendMode,
					model: modelLabel,
					wakeCount: launchRes.wakeCount,
					rotatedReason: launchRes.rotatedReason ?? null,
				});
				const reuseSuffix = launchRes.reusedConversation
					? ` · fil repris #${launchRes.wakeCount || 2}`
					: launchRes.rotatedReason
						? ` · nouveau fil (${launchRes.rotatedReason})`
						: "";
				this.callbacks.onNotify?.(
					`⏰ Réveil /one-shot lancé pour « ${claimed.label} » (${decision.summary}${reuseSuffix}).`,
					7000
				);
			} catch (err: any) {
				const errMsg = err?.message || String(err);
				console.error(`[SlideFlow ScriptWatcherEngine] Launch failed for ${key}:`, err);
				this.ownedRuns.delete(key);
				if (this.ownedRuns.size === 0) {
					this.stopHeartbeat();
				}
				await this.mutateStore((store) => {
					const w = store.watchers[key];
					if (!w) return false;
					if (w.activeRun && w.activeRun.runId === runId) {
						w.activeRun = null;
					}
					// I4 fix: restore safetyWakeAt & lastWake metadata when launch itself failed!
					w.safetyWakeAt = prevSafetyWakeAt;
					w.lastWakeAt = prevLastWakeAt;
					w.lastWakeReason = prevLastWakeReason;
					w.lastWakeSignature = prevLastWakeSignature;
					w.lastCheckStatus = "launch_error";
					w.lastRunError = errMsg;
					return true;
				});
				this.callbacks.onNotify?.(
					`SlideFlow Réveil « ${claimed.label} » : échec du lancement (${errMsg}).`,
					10000
				);
			}
		} finally {
			this.inFlightKeys.delete(key);
			if (this.currentWatcherKey === key) {
				this.currentWatcherKey = null;
			}
			this.emit();
		}
	}

	/**
	 * Returns `true` if `entry.activeRun` is still genuinely active (local or remote PC);
	 * returns `false` after clearing a dead/expired lock so the watcher can resume.
	 */
	private async checkOrHealActiveRun(entry: ScriptWatcherEntry): Promise<boolean> {
		const run = entry.activeRun;
		if (!run) return false;

		if (run.host === this.hostName) {
			const alive = await this.callbacks.isLocalRunAlive(run);
			if (alive) {
				// Re-attach heartbeat ownership if Obsidian reloaded while Hub agent kept running
				this.registerOwnedRun(entry.key, run.runId);
				return true;
			}
			await this.mutateStore((store) => {
				const w = store.watchers[entry.key];
				if (!w || !w.activeRun || w.activeRun.runId !== run.runId) return false;
				w.activeRun = null;
				w.lastRunFinishedAt = new Date().toISOString();
				w.lastRunError = "Session locale terminée sans acquittement (verrou auto-libéré)";
				return true;
			});
			return false;
		}

		// Remote PC owns the lock: rely on the 90s heartbeat lease (6 min TTL),
		// checking both the decoupled per-host heartbeat file and the claim-time heartbeatAt
		// (backward-compatible with peers not yet upgraded to v2.37.0).
		let hbTs = Date.parse(run.heartbeatAt || run.startedAt || "");
		const remoteHbPath = getHostHeartbeatsFilePath(run.host);
		try {
			const remoteHb = await readVaultJsonAtomic<HostHeartbeatsPayload>(this.app, remoteHbPath);
			const remoteEntry = remoteHb?.data?.runs?.[entry.key];
			if (remoteEntry && remoteEntry.runId === run.runId && remoteEntry.heartbeatAt) {
				const parsedRemoteTs = Date.parse(remoteEntry.heartbeatAt);
				if (!Number.isNaN(parsedRemoteTs) && (Number.isNaN(hbTs) || parsedRemoteTs > hbTs)) {
					hbTs = parsedRemoteTs;
				}
			}
		} catch {
			// Remote heartbeat file absent or mid-sync: rely on run.heartbeatAt fallback
		}
		const ageMs = Number.isNaN(hbTs) ? CROSS_PC_LEASE_TTL_MS + 1 : Date.now() - hbTs;
		if (ageMs < CROSS_PC_LEASE_TTL_MS) {
			return true;
		}

		await this.mutateStore((store) => {
			const w = store.watchers[entry.key];
			if (!w || !w.activeRun || w.activeRun.runId !== run.runId) return false;
			w.activeRun = null;
			w.lastRunFinishedAt = new Date().toISOString();
			w.lastRunError = `Bail inter-PC expiré (${run.host}, > ${Math.round(CROSS_PC_LEASE_TTL_MS / 60_000)} min sans heartbeat)`;
			return true;
		});
		return false;
	}

	private async loadAndDeduplicateStore(): Promise<ScriptWatcherEntry[]> {
		const absPath = resolveVaultAbsPath(this.app, SCRIPT_WATCHERS_FILE_PATH);
		if (absPath && !fs.existsSync(absPath)) {
			return [];
		}
		return withCrossProcessFileLockAsync(SCRIPT_WATCHERS_LOCK_NAME, async () => {
			const res = await readVaultJsonAtomic<ScriptWatchersPayload>(
				this.app,
				SCRIPT_WATCHERS_FILE_PATH
			);
			if (!res || !res.data || typeof res.data.watchers !== "object") {
				return [];
			}
			const { watchers, changed } = deduplicateWatchersMap(res.data.watchers);
			if (changed) {
				await writeVaultTextAtomic(
					this.app,
					SCRIPT_WATCHERS_FILE_PATH,
					JSON.stringify({ version: 1, watchers }, null, 2) + "\n"
				);
			}
			this.recordRegistryMtime();
			return Object.values(watchers).sort((a, b) => a.label.localeCompare(b.label, "fr"));
		});
	}

	private async readSingleWatcherFresh(key: string): Promise<ScriptWatcherEntry | null> {
		const res = await readVaultJsonAtomic<ScriptWatchersPayload>(
			this.app,
			SCRIPT_WATCHERS_FILE_PATH
		);
		if (!res || !res.data || typeof res.data.watchers !== "object") return null;
		const { watchers } = deduplicateWatchersMap(res.data.watchers);
		return watchers[key] || null;
	}

	private async mutateStore(mutator: (store: ScriptWatchersPayload) => boolean): Promise<void> {
		await withCrossProcessFileLockAsync(SCRIPT_WATCHERS_LOCK_NAME, async () => {
			const res = await readVaultJsonAtomic<ScriptWatchersPayload>(
				this.app,
				SCRIPT_WATCHERS_FILE_PATH
			);
			const store: ScriptWatchersPayload =
				res && res.data && typeof res.data.watchers === "object"
					? {
							version: 1,
							watchers: deduplicateWatchersMap(res.data.watchers).watchers,
						}
					: { version: 1, watchers: {} };
			const changed = mutator(store);
			if (changed) {
				await writeVaultTextAtomic(
					this.app,
					SCRIPT_WATCHERS_FILE_PATH,
					JSON.stringify(store, null, 2) + "\n"
				);
				this.recordRegistryMtime();
			}
		});
	}

	private readRegistryMtimeMs(): number {
		try {
			const absPath = resolveVaultAbsPath(this.app, SCRIPT_WATCHERS_FILE_PATH);
			if (!absPath || !fs.existsSync(absPath)) return 0;
			return fs.statSync(absPath).mtimeMs || 0;
		} catch {
			return 0;
		}
	}

	private recordRegistryMtime(): void {
		this.lastRegistryMtimeMs = this.readRegistryMtimeMs();
	}

	private hasRegistryFileChangedOnDisk(): boolean {
		const currentMtime = this.readRegistryMtimeMs();
		return currentMtime > 0 && currentMtime !== this.lastRegistryMtimeMs;
	}

	private hasAnyDueWatcherOrRegistryChanged(): boolean {
		if (this.hasRegistryFileChangedOnDisk()) return true;
		if (!this.lastCheckAt) return true;
		const now = Date.now();
		const cfg = this.callbacks.getConfig();
		const defaultMin = Math.max(
			MIN_SCRIPT_WATCHER_INTERVAL_MIN,
			cfg.pollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
		);
		const vaultBasePath = this.callbacks.getVaultBasePath();
		for (const w of this.cachedWatchers) {
			if (!w.enabled) continue;
			const meta = resolveWatcherEffectiveMeta(w, defaultMin, vaultBasePath);
			if (!doesWatcherMatchHost(meta, this.hostName, this.userName)) continue;
			const dueMs = this.watcherNextDueMs.get(w.key);
			const prevUpdated = this.watcherLastUpdatedAt.get(w.key);
			if (dueMs === undefined || !prevUpdated || prevUpdated !== w.updatedAt) {
				return true;
			}
			if (now >= dueMs - WATCHER_DUE_TOLERANCE_MS) {
				return true;
			}
		}
		return false;
	}

	private computeNextWatcherDueMs(nowMs: number, intervalMin: number): number {
		const intervalMs =
			Math.max(MIN_SCRIPT_WATCHER_INTERVAL_MIN, Math.round(intervalMin)) * 60_000;
		const staggerMs = computeHostStaggerMs(
			this.hostName,
			Math.min(HOST_STAGGER_WINDOW_MS, Math.floor(intervalMs / 4))
		);
		let nextSlotMs =
			Math.floor((nowMs - staggerMs) / intervalMs) * intervalMs + intervalMs + staggerMs;
		if (nextSlotMs - nowMs < Math.floor(intervalMs * 0.5)) {
			nextSlotMs += intervalMs;
		}
		return nextSlotMs;
	}

	private scheduleNextCycle(): void {
		this.clearPollTimer();
		if (!this.started || this.paused) {
			this.nextCheckAt = null;
			return;
		}
		const cfg = this.callbacks.getConfig();
		const defaultMin = Math.max(
			MIN_SCRIPT_WATCHER_INTERVAL_MIN,
			cfg.pollIntervalMin || DEFAULT_SCRIPT_WATCHER_POLL_MIN
		);
		const vaultBasePath = this.callbacks.getVaultBasePath();
		const now = Date.now();
		let earliestTargetMs = this.computeNextWatcherDueMs(now, defaultMin);

		for (const w of this.cachedWatchers) {
			if (!w.enabled) continue;
			const meta = resolveWatcherEffectiveMeta(w, defaultMin, vaultBasePath);
			if (!doesWatcherMatchHost(meta, this.hostName, this.userName)) continue;
			const dueMs = this.watcherNextDueMs.get(w.key);
			if (dueMs === undefined) {
				earliestTargetMs = Math.min(earliestTargetMs, now + 5_000);
			} else if (dueMs < earliestTargetMs) {
				earliestTargetMs = dueMs;
			}
		}

		const delayMs = Math.max(5_000, earliestTargetMs - now);
		this.nextCheckAt = new Date(now + delayMs).toISOString();

		this.pollTimer = setTimeout(() => {
			this.pollTimer = null;
			if (!this.started || this.paused) return;
			void this.checkAllNow(false);
		}, delayMs);
	}

	private clearPollTimer(): void {
		this.clearPostSyncStaggerTimer();
		if (this.pollTimer !== null) {
			clearTimeout(this.pollTimer);
			this.pollTimer = null;
		}
	}

	private ensureHeartbeatRunning(): void {
		if (this.heartbeatTimer !== null || this.ownedRuns.size === 0) return;
		this.heartbeatTimer = setInterval(() => {
			if (this.ownedRuns.size === 0) {
				this.stopHeartbeat();
				return;
			}
			void this.refreshOwnedHeartbeats();
		}, ACTIVE_RUN_HEARTBEAT_MS);
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer !== null) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	/**
	 * Persists ONLY this host's active run heartbeats to `_agents/slideflow_heartbeats.<host>.json`,
	 * keeping routine 90s heartbeats completely off `_agents/slideflow_watchers.json` (zero cross-PC LWW).
	 */
	private async writeLocalHeartbeatsFile(): Promise<void> {
		const nowIso = new Date().toISOString();
		const runs: Record<string, { runId: string; heartbeatAt: string }> = {};
		for (const [key, runId] of this.ownedRuns.entries()) {
			runs[key] = { runId, heartbeatAt: nowIso };
		}
		const payload: HostHeartbeatsPayload = {
			version: 1,
			host: this.hostName,
			updatedAt: nowIso,
			runs,
		};
		try {
			await writeVaultTextAtomic(
				this.app,
				getHostHeartbeatsFilePath(this.hostName),
				JSON.stringify(payload, null, 2) + "\n"
			);
		} catch (err) {
			console.warn("[SlideFlow ScriptWatcherEngine] Host heartbeat write failed:", err);
		}
	}

	private async refreshOwnedHeartbeats(): Promise<void> {
		if (this.ownedRuns.size === 0) return;
		await this.writeLocalHeartbeatsFile();
	}

	private emit(): void {
		const snap = this.getSnapshot();
		for (const fn of this.listeners) {
			try {
				fn(snap);
			} catch (err) {
				console.error("[SlideFlow ScriptWatcherEngine] Subscriber error:", err);
			}
		}
	}
}
