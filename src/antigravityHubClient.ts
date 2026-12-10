/**
 * antigravityHubClient.ts — Direct HTTP+JSON client for the running Antigravity Desktop App
 * (`language_server.exe --subclient_type hub`), discovered dynamically via
 * `~/.gemini/antigravity/daemon/hub_<httpPort>.json`.
 *
 * Why this exists:
 * - Launching tasks via standalone `agy -p` spawns an isolated language server in
 *   `~/.gemini/antigravity-cli`, completely disconnected from the running Antigravity Desktop
 *   App (`~/.gemini/antigravity`) and never streaming live inside either the Desktop App or
 *   `agy remote-control serve` (which only sees stale disk snapshots).
 * - Talking directly to the running Antigravity Hub via `product.v1.ConversationService`
 *   creates and runs every SlideFlow `/one-shot` conversation natively inside the configured
 *   project (`Obsidian`), streaming live in both the Desktop App and its single Remote Control
 *   instance (`eustache-radiant-flare` / `<installation_uuid>-v2`), with zero 32 KB Windows
 *   CLI argument cap and zero extra Remote Control instances.
 */

import { spawn } from "child_process";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { isPidAlive } from "./dreamInboxQueue";

export interface AntigravityHubInfo {
	pid: number;
	httpPort: number;
	httpsPort: number;
	csrfToken: string;
	lsVersion: string;
	remoteControlEnabled: boolean;
	instanceId: string | null;
	companionOrigin: string;
	hostname: string;
}

export interface HubCreatedConversation {
	conversationId: string;
	projectId: string;
	runState: string;
	instanceId: string | null;
	hubPort: number;
	hubPid: number;
}

export interface HubConversationStatus {
	id: string;
	projectId: string | null;
	runState: string;
	archived: boolean;
	summary: string;
	updateTime: string | null;
}

export interface ConversationTranscriptHealth {
	exists: boolean;
	transcriptPath: string;
	plannerTurns: number;
	compactionCount: number;
	stepIndex: number;
	lastContextTokens: number;
	peakContextTokens: number;
	observedCompactionTokens: number;
	contextLimitTokens: number;
	contextPct: number;
	effectiveLoadPct: number;
	lastModel: string | null;
	transcriptSizeBytes: number;
}

export interface ConversationReuseDecision {
	shouldReuse: boolean;
	reason: string;
	health: ConversationTranscriptHealth;
}

/**
 * Canonical ROOT long-conversation threshold directly mirroring `token_telemetry_cli.py`
 * (`Sessions ROOT > 80 tours LLM — recommandation /handover ou /compact`), empirically sitting
 * right at the 83-turn median of 1st-compaction onset across Gemini-4-Neon ROOT sessions.
 */
export const DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE = 80;

/**
 * Model-agnostic auto-compaction ceiling: tolerates at most 1 automatic Antigravity compaction
 * checkpoint (`CHECKPOINT` "Resuming from a compaction") and rotates before a 2nd lossy
 * summary-of-summary degradation, regardless of model window size (200k Claude, 512k Gemini, 1M+).
 */
export const DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE = 2;

/**
 * Pre-2nd-compaction fill ceiling (%): once a conversation has already compacted once, rotating
 * at >= 80% of its active compaction window prevents the next `/one-shot` task (median delta ~20%
 * of 512k across 43 Dream_Inbox subagents) from triggering a lossy 2nd summary-of-summary compaction.
 */
export const DEFAULT_PRE_SECOND_COMPACTION_PCT = 80;

/**
 * Empirical turn multipliers derived from real Antigravity telemetry (n=732 convs / 15 Orchestrators / 43 subagents):
 * - Pure Dream_Inbox Orchestrator (~2.5k tok/turn vs ~7k tok/turn for workers, ~3x lighter) -> 3x base (240 turns).
 * - Dream_Inbox project subagent (exceptional recycling only: p95 of 43 subagents) -> 2x base (160 turns).
 */
export const DEFAULT_ORCHESTRATOR_TURNS_MULTIPLIER = 3;
export const DEFAULT_SUBAGENT_TURNS_MULTIPLIER = 2;

/**
 * Resolves the empirical Antigravity auto-compaction context ceiling (tokens) for a model family.
 * Empirically measured across 83 real compactions on this workspace:
 * - Gemini 4 family (`neon`, `carbon`, `hydrogen`, `orchestrator`): 512,000 tokens (n=41, med=510,035, max=512,424)
 * - Claude family (`claude-*`): 200,000 tokens
 * - Legacy / unknown models (`gemini-3*`, etc.): 256,000 tokens (n=42, med=255,874)
 * If a transcript already recorded a higher pre-compaction token count (`observedCompactionTokens`),
 * honors that observed ceiling dynamically so future Antigravity window upgrades adapt automatically.
 */
export function getEmpiricalContextWindowTokens(
	modelId: string | null | undefined,
	observedCompactionTokens: number = 0
): number {
	const m = (modelId || "").toLowerCase();
	let baseLimit = 256_000;
	if (
		m.includes("gemini-4") ||
		m.includes("neon") ||
		m.includes("carbon") ||
		m.includes("hydrogen") ||
		m.includes("orchestrator")
	) {
		baseLimit = 512_000;
	} else if (m.includes("claude")) {
		baseLimit = 200_000;
	}
	if (observedCompactionTokens > baseLimit) {
		return observedCompactionTokens;
	}
	return baseLimit;
}

export interface HubTranscriptProgress {
	liveStep: string | null;
	stepIndex: number;
	terminalState: "running" | "done" | "error" | "canceled" | "unknown";
	errorDetail: string | null;
	hasAgentResponse: boolean;
}

export interface HubMonitorOptions {
	conversationId: string;
	expectedProjectId: string;
	initialHub: AntigravityHubInfo;
	/**
	 * When resuming an existing conversation via `agentapi send-message`, pass the pre-wakeup
	 * `stepIndex` so old steps from prior turns never trigger premature completion or stale errors.
	 */
	minStepIndex?: number;
	onStepUpdate?: (stepLabel: string, stepIndex: number) => void;
	onHubUpdated?: (hub: AntigravityHubInfo) => void;
	pollIntervalMs?: number;
	isStopped?: () => boolean;
	shouldStayAliveWhileIdle?: () => boolean;
}

export interface HubMonitorResult {
	exitCode: number;
	conversationId: string;
	projectId: string;
	instanceId: string | null;
	streamError: string | null;
	aborted?: boolean;
}

const KNOWN_MODEL_ALIASES: Record<string, string> = {
	"orchestrator (neon)": "gemini-pro-orchestrator-neon",
	"orchestrator (carbon)": "gemini-pro-orchestrator",
	"orchestrator (argon)": "gemini-pro-orchestrator-argon",
	"gpt-oss 120b (medium)": "gpt-oss-120b-medium",
};

function canonicalModelKey(value: string): string {
	return (value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Converts a CLI/display model label (e.g. "Gemini 4 Neon (XHigh)", "Claude Opus 5.5 (High)",
 * "Gemini 3.8 Flash (High)") or an already-normalized model ID into the slug expected by
 * `product.v1.ConversationService/CreateConversation`.
 */
export function normalizeHubModelId(rawModel: string | null | undefined): string | null {
	const trimmed = (rawModel || "").trim();
	if (!trimmed) return null;

	const low = trimmed.toLowerCase();
	if (KNOWN_MODEL_ALIASES[low]) {
		return KNOWN_MODEL_ALIASES[low];
	}

	// Already looks like a tier alias or API model slug (no spaces, no parens)
	if (/^[a-z0-9][a-z0-9._-]*$/.test(trimmed)) {
		return trimmed;
	}

	let slug = low
		.replace(/[()]/g, " ")
		.replace(/[^a-z0-9.]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-{2,}/g, "-");

	// Antigravity API keeps dots in `gemini-3.8-*` / `gemini-3.5-*` but dashes in `claude-*-5-5-*`
	if (slug.startsWith("claude-")) {
		slug = slug.replace(/\./g, "-");
	}

	return slug || null;
}

function getAntigravityAppDataDir(backendMode: "hub" | "cli" = "hub"): string {
	return path.join(os.homedir(), ".gemini", backendMode === "cli" ? "antigravity-cli" : "antigravity");
}

export function readDesktopRemoteControlHostname(): string {
	const configPath = path.join(os.homedir(), ".gemini", "config", "config.json");
	try {
		if (fs.existsSync(configPath)) {
			const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
			const host = parsed?.userSettings?.remoteControlHostname;
			if (typeof host === "string" && host.trim()) {
				return host.trim();
			}
		}
	} catch {
		// Fall through to OS hostname
	}
	return os.hostname() || "antigravity-desktop";
}

export function readDesktopInstallationInstanceId(): string | null {
	const statePath = path.join(getAntigravityAppDataDir(), "antigravity_state.pbtxt");
	if (!fs.existsSync(statePath)) return null;
	try {
		const raw = fs.readFileSync(statePath, "utf8");
		const m = raw.match(/installation_uuid\s*:\s*"([a-f0-9-]+)"/i);
		if (m && m[1]) {
			return `${m[1]}-v2`;
		}
	} catch {
		return null;
	}
	return null;
}

function hubHttpPost(
	port: number,
	csrfToken: string,
	apiPath: string,
	body: Record<string, any>,
	timeoutMs: number = 8000
): Promise<{ status: number; text: string; json: any }> {
	return new Promise((resolve, reject) => {
		const payload = JSON.stringify(body);
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port,
				path: apiPath,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Connect-Protocol-Version": "1",
					"x-antigravity-csrf-token": csrfToken,
					"Content-Length": String(Buffer.byteLength(payload, "utf8")),
				},
				timeout: timeoutMs,
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					text += chunk;
				});
				res.on("end", () => {
					let json: any = null;
					try {
						json = text ? JSON.parse(text) : null;
					} catch {
						json = null;
					}
					resolve({ status: res.statusCode ?? 0, text, json });
				});
			}
		);

		req.on("timeout", () => {
			req.destroy(new Error(`Antigravity Hub HTTP timeout (${timeoutMs}ms) on ${apiPath}`));
		});
		req.on("error", (err: Error) => {
			reject(err);
		});
		req.write(payload);
		req.end();
	});
}

/**
 * Discovers the currently running Antigravity Desktop App Hub (`language_server.exe --subclient_type hub`)
 * by reading `~/.gemini/antigravity/daemon/hub_*.json`, filtering immediately via `isPidAlive(pid)`
 * (safe `process.kill(pid, 0)` in Node/libuv), and verifying HTTP readiness via `GetRemoteControlInfo`.
 */
export async function discoverLiveAntigravityHub(
	timeoutMs: number = 2500
): Promise<AntigravityHubInfo | null> {
	const daemonDir = path.join(getAntigravityAppDataDir(), "daemon");
	if (!fs.existsSync(daemonDir)) {
		return null;
	}

	let entries: Array<{ filePath: string; mtimeMs: number }> = [];
	try {
		entries = fs
			.readdirSync(daemonDir)
			.filter((name) => /^hub_\d+\.json$/i.test(name))
			.map((name) => {
				const filePath = path.join(daemonDir, name);
				try {
					return { filePath, mtimeMs: fs.statSync(filePath).mtimeMs };
				} catch {
					return null;
				}
			})
			.filter((e): e is { filePath: string; mtimeMs: number } => e !== null)
			.sort((a, b) => b.mtimeMs - a.mtimeMs);
	} catch {
		return null;
	}

	const fallbackInstanceId = readDesktopInstallationInstanceId();
	const hostname = readDesktopRemoteControlHostname();

	for (const entry of entries) {
		let parsed: any;
		try {
			parsed = JSON.parse(fs.readFileSync(entry.filePath, "utf8"));
		} catch {
			continue;
		}
		const pid = Number(parsed?.pid);
		const httpPort = Number(parsed?.httpPort);
		const httpsPort = Number(parsed?.httpsPort) || 0;
		const csrfToken = typeof parsed?.csrfToken === "string" ? parsed.csrfToken.trim() : "";
		const lsVersion = typeof parsed?.lsVersion === "string" ? parsed.lsVersion.trim() : "";

		if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(httpPort) || httpPort <= 0 || !csrfToken) {
			continue;
		}
		if (!isPidAlive(pid)) {
			continue;
		}

		try {
			const rc = await hubHttpPost(
				httpPort,
				csrfToken,
				"/exa.language_server_pb.LanguageServerService/GetRemoteControlInfo",
				{},
				timeoutMs
			);
			if (rc.status === 200 && rc.json && typeof rc.json === "object") {
				const instanceId =
					typeof rc.json.instanceId === "string" && rc.json.instanceId.trim()
						? rc.json.instanceId.trim()
						: fallbackInstanceId;
				const companionOrigin =
					typeof rc.json.companionOrigin === "string" && rc.json.companionOrigin.trim()
						? rc.json.companionOrigin.trim().replace(/\/+$/, "")
						: "https://antigravity.google.com";
				return {
					pid,
					httpPort,
					httpsPort,
					csrfToken,
					lsVersion,
					remoteControlEnabled: Boolean(rc.json.enabled),
					instanceId,
					companionOrigin,
					hostname,
				};
			}
		} catch {
			// Candidate hub is unresponsive or restarting; try next candidate
		}
	}

	return null;
}

function matchAvailableModelFromError(
	requestedModel: string,
	errorMessage: string
): string | null {
	const m = errorMessage.match(/available models:\s*([^()]+)/i);
	if (!m || !m[1]) return null;
	const candidates = m[1]
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const targetKey = canonicalModelKey(requestedModel);
	if (!targetKey) return null;
	for (const cand of candidates) {
		if (canonicalModelKey(cand) === targetKey) {
			return cand;
		}
	}
	return null;
}

/**
 * Creates and launches a conversation directly inside the running Antigravity Desktop App Hub.
 * Fail-Fast: refuses to launch without an explicit `projectId` and verifies that the created
 * conversation's `metadata.projectId` matches the requested project.
 */
export async function createHubConversation(
	hub: AntigravityHubInfo,
	params: {
		projectId: string;
		title?: string;
		model?: string | null;
		prompt: string;
		tags?: string[];
	}
): Promise<HubCreatedConversation> {
	const projectId = (params.projectId || "").trim();
	if (!projectId) {
		throw new Error(
			"Impossible de lancer la conversation : aucun projectId Antigravity résolu (refus Fail-Fast de démarrer hors projet)."
		);
	}

	let modelId = normalizeHubModelId(params.model);
	if (params.model && params.model.trim() && !modelId) {
		throw new Error(
			`Modèle Antigravity Hub invalide (refus Fail-Fast de repli silencieux) : "${params.model}".`
		);
	}

	const submit = async (selectedModel: string | null) => {
		const body: Record<string, any> = {
			projectId,
			prompt: [{ text: params.prompt }],
		};
		if (params.title && params.title.trim()) {
			body.title = params.title.trim();
		}
		if (selectedModel) {
			body.model = selectedModel;
		}
		if (params.tags && params.tags.length > 0) {
			body.tags = params.tags;
		}
		return hubHttpPost(
			hub.httpPort,
			hub.csrfToken,
			"/product.v1.ConversationService/CreateConversation",
			body,
			20_000
		);
	};

	let resp = await submit(modelId);

	// If model slug slightly differs from server catalog, resolve exact canonical match once
	if (resp.status === 400 && modelId && resp.json?.message) {
		const matched = matchAvailableModelFromError(modelId, String(resp.json.message));
		if (matched && matched !== modelId) {
			modelId = matched;
			resp = await submit(modelId);
		}
	}

	if (resp.status !== 200 || !resp.json?.conversation?.id) {
		const detail = resp.json?.message || resp.text || `HTTP ${resp.status}`;
		throw new Error(`Antigravity Hub CreateConversation failed (${resp.status}): ${detail}`);
	}

	const conv = resp.json.conversation;
	const createdId = String(conv.id).trim();
	const actualProjectId = String(conv.metadata?.projectId || "").trim();
	if (actualProjectId && actualProjectId !== projectId) {
		throw new Error(
			`Projet incohérent retourné par Antigravity Hub : attendu "${projectId}", reçu "${actualProjectId}".`
		);
	}

	return {
		conversationId: createdId,
		projectId: actualProjectId || projectId,
		runState: String(conv.state?.runState || "RUN_STATE_RUNNING"),
		instanceId: hub.instanceId,
		hubPort: hub.httpPort,
		hubPid: hub.pid,
	};
}

export async function getHubConversation(
	hub: AntigravityHubInfo,
	conversationId: string
): Promise<HubConversationStatus | null> {
	const resp = await hubHttpPost(
		hub.httpPort,
		hub.csrfToken,
		"/product.v1.ConversationService/GetConversation",
		{ conversationId },
		6000
	);
	if (resp.status === 404) {
		return null;
	}
	if (resp.status !== 200 || !resp.json) {
		const detail = resp.json?.message || resp.text || `HTTP ${resp.status}`;
		throw new Error(`GetConversation failed (${resp.status}): ${detail}`);
	}
	return {
		id: String(resp.json.id || conversationId),
		projectId: resp.json.metadata?.projectId ? String(resp.json.metadata.projectId) : null,
		runState: String(resp.json.state?.runState || ""),
		archived: Boolean(resp.json.annotations?.archived),
		summary: String(resp.json.state?.summary || ""),
		updateTime: resp.json.state?.updateTime ? String(resp.json.state.updateTime) : null,
	};
}

/**
 * Resolves the official Antigravity `agentapi` command (`language_server.exe agentapi ...` on
 * Windows, `~/.gemini/antigravity/bin/agentapi` on Unix) so SlideFlow can execute
 * `agentapi send-message` directly with `shell: false` and `windowsHide: true` (zero terminal
 * flash and zero `cmd.exe` escaping corruption on multiline UTF-8 prompts).
 */
export function resolveAntigravityAgentApiSpec(): { executable: string; prefixArgs: string[] } {
	const binDir = path.join(getAntigravityAppDataDir("hub"), "bin");

	if (process.platform === "win32") {
		const batPath = path.join(binDir, "agentapi.bat");
		if (fs.existsSync(batPath)) {
			try {
				const raw = fs.readFileSync(batPath, "utf8");
				const m = raw.match(/"([^"]*language_server\.exe)"\s+agentapi/i);
				if (m && m[1] && fs.existsSync(m[1])) {
					return { executable: m[1], prefixArgs: ["agentapi"] };
				}
			} catch {
				// fall through to standard install locations
			}
		}

		const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
		const candidates = [
			path.join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe"),
			path.join(localAppData, "Programs", "Antigravity", "resources", "bin", "language_server.exe"),
		];
		for (const cand of candidates) {
			if (fs.existsSync(cand)) {
				return { executable: cand, prefixArgs: ["agentapi"] };
			}
		}
		throw new Error(
			`Exécutable Antigravity language_server.exe introuvable (vérifié ${batPath} et %LOCALAPPDATA%\\Programs\\antigravity\\resources\\bin\\language_server.exe).`
		);
	}

	const unixBin = path.join(binDir, "agentapi");
	if (fs.existsSync(unixBin)) {
		return { executable: unixBin, prefixArgs: [] };
	}
	return { executable: "agentapi", prefixArgs: [] };
}

/**
 * Sends a follow-up prompt to an existing Antigravity Desktop Hub conversation using the official
 * `agentapi send-message` CLI (`https://antigravity.google/docs/sidecars#agentapi`), invisibly
 * without spawning a console window. On Windows, payloads > 20,000 chars are spilled to an
 * off-vault temp file to stay safely below CreateProcessW's 32,767-char command-line cap.
 */
export async function sendHubConversationMessage(
	hub: AntigravityHubInfo,
	params: {
		conversationId: string;
		title?: string;
		prompt: string;
		jobId?: string;
		timeoutMs?: number;
	}
): Promise<{ conversationId: string; spilledPromptPath: string | null }> {
	const conversationId = (params.conversationId || "").trim();
	if (!conversationId) {
		throw new Error("sendHubConversationMessage: conversationId vide.");
	}
	const spec = resolveAntigravityAgentApiSpec();

	let effectivePrompt = params.prompt;
	let spilledPromptPath: string | null = null;
	if (process.platform === "win32" && effectivePrompt.length > 20_000) {
		const spillDir = path.join(os.tmpdir(), "slideflow_watchers");
		if (!fs.existsSync(spillDir)) {
			fs.mkdirSync(spillDir, { recursive: true });
		}
		const tag = (params.jobId || `wake_${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_");
		spilledPromptPath = path.join(spillDir, `${tag}_prompt.md`);
		fs.writeFileSync(spilledPromptPath, params.prompt, "utf8");
		effectivePrompt =
			`Reprise automatique SlideFlow : lis et exécute intégralement les instructions de réveil enregistrées dans ce fichier : ${spilledPromptPath}`;
	}

	const args: string[] = [...spec.prefixArgs, "send-message"];
	if (params.title && params.title.trim()) {
		args.push(`--title=${params.title.trim()}`);
	}
	args.push(conversationId, effectivePrompt);

	const env: NodeJS.ProcessEnv = {
		...process.env,
		ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${hub.httpPort}`,
		ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken,
	};

	const timeoutMs = Math.max(5_000, params.timeoutMs ?? 20_000);

	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let settled = false;

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(spec.executable, args, {
				env,
				shell: false,
				windowsHide: true,
				detached: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (err: any) {
			reject(new Error(`Échec lancement agentapi send-message : ${err?.message || String(err)}`));
			return;
		}

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try {
				child.kill();
			} catch {
				// ignore
			}
			reject(new Error(`Timeout agentapi send-message après ${Math.round(timeoutMs / 1000)}s`));
		}, timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (err: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(new Error(`Erreur agentapi send-message : ${err.message}`));
		});
		child.on("close", (code: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);

			let parsed: any = null;
			try {
				parsed = stdout.trim() ? JSON.parse(stdout.trim()) : null;
			} catch {
				parsed = null;
			}
			const apiErr =
				parsed && typeof parsed.error === "string" && parsed.error.trim()
					? parsed.error.trim()
					: null;
			if (code !== 0 || apiErr) {
				const detail = apiErr || stderr.trim() || stdout.trim() || `exit ${code}`;
				reject(new Error(`agentapi send-message échoué (${code ?? "null"}): ${detail}`));
				return;
			}
			resolve({ conversationId, spilledPromptPath });
		});
	});
}

/**
 * Inspects a local conversation's `transcript.jsonl` to measure exact Antigravity telemetry
 * metrics (`plannerTurns`, `compactionCount`, `stepIndex`, `lastContextTokens`, `peakContextTokens`).
 */
export function inspectConversationTranscriptHealth(
	conversationId: string,
	backendMode: "hub" | "cli" = "hub"
): ConversationTranscriptHealth {
	const transcriptPath = path.join(
		getAntigravityAppDataDir(backendMode),
		"brain",
		conversationId,
		".system_generated",
		"logs",
		"transcript.jsonl"
	);
	const empty: ConversationTranscriptHealth = {
		exists: false,
		transcriptPath,
		plannerTurns: 0,
		compactionCount: 0,
		stepIndex: -1,
		lastContextTokens: 0,
		peakContextTokens: 0,
		observedCompactionTokens: 0,
		contextLimitTokens: getEmpiricalContextWindowTokens(null),
		contextPct: 0,
		effectiveLoadPct: 0,
		lastModel: null,
		transcriptSizeBytes: 0,
	};
	if (!conversationId || !fs.existsSync(transcriptPath)) {
		return empty;
	}

	let raw = "";
	let sizeBytes = 0;
	try {
		const stat = fs.statSync(transcriptPath);
		sizeBytes = stat.size;
		raw = fs.readFileSync(transcriptPath, "utf8");
	} catch {
		return empty;
	}

	let plannerTurns = 0;
	let compactionCount = 0;
	let maxStepIndex = -1;
	let lastContextTokens = 0;
	let peakContextTokens = 0;
	let observedCompactionTokens = 0;
	let lastModel: string | null = null;

	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		let obj: any;
		try {
			obj = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (typeof obj.step_index === "number" && obj.step_index > maxStepIndex) {
			maxStepIndex = obj.step_index;
		}
		const type = String(obj.type || "").toUpperCase();
		if (type === "PLANNER_RESPONSE") {
			plannerTurns++;
			const inp = Number(obj.input_tokens) || 0;
			const cache = Number(obj.cache_read_tokens) || 0;
			const ctx = inp + cache;
			if (ctx > 0) {
				lastContextTokens = ctx;
				if (ctx > peakContextTokens) {
					peakContextTokens = ctx;
				}
			}
			if (typeof obj.model === "string" && obj.model.trim()) {
				lastModel = obj.model.trim();
			}
		} else if (type === "CHECKPOINT") {
			const content = String(obj.content || "").toLowerCase();
			if (content.includes("compaction")) {
				compactionCount++;
				if (lastContextTokens > observedCompactionTokens) {
					observedCompactionTokens = lastContextTokens;
				}
			}
		}
	}

	const contextLimitTokens = getEmpiricalContextWindowTokens(lastModel, observedCompactionTokens);
	const contextPct =
		contextLimitTokens > 0
			? Math.round(((lastContextTokens * 100) / contextLimitTokens) * 10) / 10
			: 0;
	const effectiveLoadPct = Math.round((compactionCount * 100 + contextPct) * 10) / 10;

	return {
		exists: true,
		transcriptPath,
		plannerTurns,
		compactionCount,
		stepIndex: maxStepIndex,
		lastContextTokens,
		peakContextTokens,
		observedCompactionTokens,
		contextLimitTokens,
		contextPct,
		effectiveLoadPct,
		lastModel,
		transcriptSizeBytes: sizeBytes,
	};
}

/**
 * Decides whether an existing local conversation should be reused or automatically rotated to a
 * fresh thread based on Antigravity's real telemetry signals:
 * 1. `compactionCount >= maxCompactions` (default 2) -> repeated lossy compaction (summary of summary).
 * 2. Optional `preSecondCompactionPct` (e.g. 80%): when already compacted once (`compactionCount >= 1`)
 *    and active window fill >= threshold, rotates cleanly before a 2nd lossy compaction triggers.
 * 3. `plannerTurns > maxTurns` (default 80 for watchers, 3x=240 for lightweight Orchestrator).
 */
export function evaluateConversationReuseDecision(
	health: ConversationTranscriptHealth,
	options?: {
		maxTurns?: number;
		maxCompactions?: number;
		preSecondCompactionPct?: number;
	}
): ConversationReuseDecision {
	const maxTurns =
		typeof options?.maxTurns === "number" && Number.isFinite(options.maxTurns)
			? Math.max(0, Math.round(options.maxTurns))
			: DEFAULT_WATCHER_MAX_TURNS_BEFORE_ROTATE;
	const maxCompactions =
		typeof options?.maxCompactions === "number" && Number.isFinite(options.maxCompactions)
			? Math.max(1, Math.round(options.maxCompactions))
			: DEFAULT_WATCHER_MAX_COMPACTIONS_BEFORE_ROTATE;
	const preSecondCompactionPct =
		typeof options?.preSecondCompactionPct === "number" &&
		Number.isFinite(options.preSecondCompactionPct)
			? options.preSecondCompactionPct
			: null;

	if (!health.exists) {
		return {
			shouldReuse: false,
			reason: "transcript introuvable sur ce poste",
			health,
		};
	}

	if (health.compactionCount >= maxCompactions) {
		return {
			shouldReuse: false,
			reason: `${health.compactionCount} compaction(s) déjà effectuée(s) (seuil ${maxCompactions}) — risque de perte de contexte`,
			health,
		};
	}

	if (
		preSecondCompactionPct !== null &&
		preSecondCompactionPct > 0 &&
		health.compactionCount >= 1 &&
		health.contextPct >= preSecondCompactionPct
	) {
		const limitK = Math.round(health.contextLimitTokens / 1000);
		return {
			shouldReuse: false,
			reason: `${health.compactionCount} compaction + fenêtre active à ${health.contextPct}% (>= ${preSecondCompactionPct}% de ${limitK}k : 2e compaction imminente)`,
			health,
		};
	}

	if (maxTurns > 0 && health.plannerTurns > maxTurns) {
		return {
			shouldReuse: false,
			reason: `${health.plannerTurns} tours LLM > seuil ${maxTurns} (télémétrie Antigravity)`,
			health,
		};
	}

	const limitK = Math.round(health.contextLimitTokens / 1000);
	const ctxLabel =
		health.lastContextTokens > 0
			? `${Math.round(health.lastContextTokens / 1000)}k/${limitK}k (${health.contextPct}%)`
			: "ctx N/A";
	return {
		shouldReuse: true,
		reason: `${health.plannerTurns}/${maxTurns > 0 ? maxTurns : "∞"} tours · ${health.compactionCount} compaction(s) · ${ctxLabel}`,
		health,
	};
}

function formatToolStepLabel(toolName: string, stepIndex: number): string {
	const suffix = stepIndex > 0 ? ` · #${stepIndex}` : "";
	let icon = "🔧";
	if (/read_file|view_file|list_dir|find_by_name|grep/i.test(toolName)) icon = "📖";
	else if (/edit|write|replace/i.test(toolName)) icon = "✏️";
	else if (/search_web|read_url/i.test(toolName)) icon = "🔍";
	else if (/mcp/i.test(toolName)) icon = "🔌";
	else if (/subagent/i.test(toolName)) icon = "🤖";
	return `${icon} ${toolName}${suffix}`;
}

/**
 * Inspects the tail of `~/.gemini/antigravity/brain/<convId>/.system_generated/logs/transcript.jsonl`
 * to display crisp live step labels and detect cancellations/errors cleanly.
 * When `minStepIndex` is provided (resumed conversation), ignores steps `<= minStepIndex` so prior
 * turns never produce false completion or stale error states.
 */
export function readHubConversationLiveProgress(
	conversationId: string,
	minStepIndex?: number
): HubTranscriptProgress {
	const transcriptPath = path.join(
		getAntigravityAppDataDir("hub"),
		"brain",
		conversationId,
		".system_generated",
		"logs",
		"transcript.jsonl"
	);
	if (!fs.existsSync(transcriptPath)) {
		return {
			liveStep: null,
			stepIndex: 0,
			terminalState: "unknown",
			errorDetail: null,
			hasAgentResponse: false,
		};
	}

	let chunk = "";
	try {
		const stat = fs.statSync(transcriptPath);
		const readLen = Math.min(stat.size, 32_768);
		if (readLen <= 0) {
			return {
				liveStep: null,
				stepIndex: 0,
				terminalState: "unknown",
				errorDetail: null,
				hasAgentResponse: false,
			};
		}
		const fd = fs.openSync(transcriptPath, "r");
		try {
			const buf = Buffer.alloc(readLen);
			fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
			chunk = buf.toString("utf8");
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return {
			liveStep: null,
			stepIndex: 0,
			terminalState: "unknown",
			errorDetail: null,
			hasAgentResponse: false,
		};
	}

	const rawLines = chunk.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
	const hasMinStep = typeof minStepIndex === "number" && Number.isFinite(minStepIndex);
	let lastObj: any = null;
	let lastStepIndex = 0;
	let lastLiveStep: string | null = null;
	let hasAgentResponse = false;

	for (const line of rawLines) {
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			continue;
		}
		const idx = typeof obj.step_index === "number" ? obj.step_index : lastStepIndex;
		if (idx > lastStepIndex) lastStepIndex = idx;
		if (hasMinStep && idx <= (minStepIndex as number)) {
			continue;
		}
		lastObj = obj;

		const type = String(obj.type || "").toUpperCase();
		const status = String(obj.status || "").toUpperCase();

		if (type === "PLANNER_RESPONSE") {
			hasAgentResponse = true;
			const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
			const lastTool = toolCalls.length > 0 ? toolCalls[toolCalls.length - 1] : null;
			if (lastTool && typeof lastTool.name === "string" && lastTool.name) {
				lastLiveStep = formatToolStepLabel(lastTool.name, idx);
			} else if (status === "RUNNING") {
				lastLiveStep = `💬 Réponse en cours…${idx > 0 ? ` · #${idx}` : ""}`;
			} else {
				lastLiveStep = `💭 Analyse…${idx > 0 ? ` · #${idx}` : ""}`;
			}
		} else if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE") {
			if (!lastLiveStep) {
				lastLiveStep =
					type === "SYSTEM_MESSAGE"
						? "🔄 Reprise envoyée (SlideFlow)"
						: "🚀 Prompt envoyé (Obsidian)";
			}
		}
	}

	if (!lastObj) {
		return {
			liveStep: null,
			stepIndex: lastStepIndex,
			terminalState: "unknown",
			errorDetail: null,
			hasAgentResponse: false,
		};
	}

	const lastStatus = String(lastObj.status || "").toUpperCase();
	const lastType = String(lastObj.type || "").toUpperCase();

	let terminalState: HubTranscriptProgress["terminalState"] = "unknown";
	let errorDetail: string | null = null;

	if (lastStatus === "RUNNING" || lastStatus === "PENDING") {
		terminalState = "running";
	} else if (lastStatus === "CANCELED" || lastStatus === "CANCELLED") {
		terminalState = "canceled";
		errorDetail = "Conversation annulée dans Antigravity";
	} else if (lastStatus === "ERROR" || lastStatus === "FAILED") {
		terminalState = "error";
		errorDetail =
			typeof lastObj.error === "string" && lastObj.error.trim()
				? lastObj.error.trim()
				: "Erreur pendant l'exécution dans Antigravity";
	} else if (lastStatus === "DONE" && (lastType === "PLANNER_RESPONSE" || hasAgentResponse)) {
		terminalState = "done";
	}

	return {
		liveStep: lastLiveStep,
		stepIndex: lastStepIndex,
		terminalState,
		errorDetail,
		hasAgentResponse,
	};
}

/**
 * Monitors a Hub-hosted conversation until it reaches `RUN_STATE_IDLE` (surviving Hub
 * port changes / restarts via automatic re-discovery).
 */
export async function monitorHubConversation(
	options: HubMonitorOptions
): Promise<HubMonitorResult> {
	const pollMs = Math.max(1000, options.pollIntervalMs ?? 2500);
	const hasMinStep =
		typeof options.minStepIndex === "number" && Number.isFinite(options.minStepIndex);
	let currentHub = options.initialHub;
	let consecutiveHubErrors = 0;
	let lastStepLabel = "";
	let idleConfirmCount = 0;
	let sawRunning = false;
	let preStartIdleTicks = 0;

	while (true) {
		if (options.isStopped?.()) {
			return {
				exitCode: 0,
				conversationId: options.conversationId,
				projectId: options.expectedProjectId,
				instanceId: currentHub.instanceId,
				streamError: null,
				aborted: true,
			};
		}
		await new Promise((resolve) => setTimeout(resolve, pollMs));
		if (options.isStopped?.()) {
			return {
				exitCode: 0,
				conversationId: options.conversationId,
				projectId: options.expectedProjectId,
				instanceId: currentHub.instanceId,
				streamError: null,
				aborted: true,
			};
		}

		let conv: HubConversationStatus | null = null;
		try {
			conv = await getHubConversation(currentHub, options.conversationId);
			consecutiveHubErrors = 0;
		} catch (err: any) {
			// Hub may have auto-restarted on a new port — try re-discovering seamlessly!
			const rediscovered = await discoverLiveAntigravityHub(2500);
			if (rediscovered) {
				currentHub = rediscovered;
				options.onHubUpdated?.(rediscovered);
				try {
					conv = await getHubConversation(currentHub, options.conversationId);
					consecutiveHubErrors = 0;
				} catch {
					consecutiveHubErrors++;
				}
			} else {
				consecutiveHubErrors++;
			}

			if (consecutiveHubErrors >= 6) {
				return {
					exitCode: 1,
					conversationId: options.conversationId,
					projectId: options.expectedProjectId,
					instanceId: currentHub.instanceId,
					streamError: `Antigravity Hub injoignable pendant le suivi (${err?.message || "connexion perdue"})`,
				};
			}
			continue;
		}

		if (!conv) {
			return {
				exitCode: 1,
				conversationId: options.conversationId,
				projectId: options.expectedProjectId,
				instanceId: currentHub.instanceId,
				streamError: "Conversation introuvable ou supprimée dans Antigravity Hub",
			};
		}

		const progress = readHubConversationLiveProgress(
			options.conversationId,
			hasMinStep ? options.minStepIndex : undefined
		);
		if (progress.liveStep && progress.liveStep !== lastStepLabel) {
			lastStepLabel = progress.liveStep;
			options.onStepUpdate?.(progress.liveStep, progress.stepIndex);
		}

		if (conv.runState === "RUN_STATE_RUNNING" || conv.runState === "RUN_STATE_CANCELLING") {
			sawRunning = true;
			preStartIdleTicks = 0;
			idleConfirmCount = 0;
			continue;
		}

		if (conv.runState === "RUN_STATE_IDLE") {
			// When resuming an existing conversation, wait until the new turn actually starts or
			// produces a response strictly past `minStepIndex` (never exit early on prior turn's IDLE).
			if (hasMinStep && !sawRunning && !progress.hasAgentResponse) {
				preStartIdleTicks++;
				if (preStartIdleTicks < 12) {
					continue;
				}
				return {
					exitCode: 1,
					conversationId: options.conversationId,
					projectId: conv.projectId || options.expectedProjectId,
					instanceId: currentHub.instanceId,
					streamError:
						"Le réveil de la conversation existante n'a pas démarré dans Antigravity Hub après 30s",
				};
			}

			idleConfirmCount++;
			// Fail-Fast on explicit cancel/error even while an Orchestrator lock may still exist
			if (progress.terminalState === "canceled" || progress.terminalState === "error") {
				return {
					exitCode: 1,
					conversationId: options.conversationId,
					projectId: conv.projectId || options.expectedProjectId,
					instanceId: currentHub.instanceId,
					streamError: progress.errorDetail || "Conversation interrompue dans Antigravity",
				};
			}

			// Reactive Orchestrator waiting on background sentinel / subagents stays alive across idle gaps
			if (options.shouldStayAliveWhileIdle?.()) {
				idleConfirmCount = 0;
				continue;
			}

			// In reactive Orchestrator mode, require 2 consecutive idle polls (~5s) after
			// shouldStayAliveWhileIdle() returns false so a brief wakeup gap never auto-closes early.
			if (options.shouldStayAliveWhileIdle && idleConfirmCount < 2) {
				continue;
			}

			// If transcript hasn't flushed yet on the very first instant after creation, wait 1 extra tick
			if (!progress.hasAgentResponse && idleConfirmCount < 2) {
				continue;
			}

			return {
				exitCode: 0,
				conversationId: options.conversationId,
				projectId: conv.projectId || options.expectedProjectId,
				instanceId: currentHub.instanceId,
				streamError: null,
			};
		}
	}
}
