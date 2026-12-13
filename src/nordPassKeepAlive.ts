/**
 * nordPassKeepAlive.ts — Silent NordPass CLI (`np`) auto-installer & non-blocking vault keep-alive.
 *
 * Design invariants:
 * 1. Official installer only: fetches `https://downloads.npass.app/cli/versions.json`, verifies the
 *    download URL prefix (`https://downloads.npass.app/`) and strictly validates the SHA-256 digest
 *    before atomically placing the binary in the standard per-user location (and adding it to User
 *    PATH on Windows without opening any console window).
 * 2. Strictly invisible on Windows: every child process uses `shell: false`, `windowsHide: true`,
 *    `detached: false`, and `stdio: ["ignore", "pipe", "pipe"]` — zero terminal window ever flashes.
 * 3. Strictly non-blocking & zero-error when locked/signed out:
 *    - Checks status via `np whoami --format json` (never prompts, never writes secrets, never pops
 *      errors or password requests).
 *    - If AND ONLY IF `authenticated && sessionValid && vaultUnlocked`, also executes a lightweight
 *      read-only vault IPC call (`np folder list --format json`, zero passwords accessed, output
 *      immediately discarded) to guarantee resetting NordPass CLI's 15-minute inactivity lock timer.
 *    - If locked, session expired, or signed out, stays calmly in passive watch mode and keeps
 *      ticking every `intervalMin` (default 10 min < 15 min lock timeout) so the moment the user
 *      manually unlocks once (`np unlock`), subsequent ticks keep the vault open continuously.
 * 4. Public-repo safe & zero vault churn: zero personal data, zero credentials, and zero disk
 *    writes during keep-alive ticks (all telemetry stays in memory).
 */

import { spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as https from "https";
import * as os from "os";
import * as path from "path";

export const NORDPASS_MANIFEST_URL = "https://downloads.npass.app/cli/versions.json";
export const NORDPASS_ALLOWED_DOWNLOAD_PREFIX = "https://downloads.npass.app/";

/** Official NordPass CLI v1.0.0 inactivity auto-lock threshold (minutes). */
export const NORDPASS_INACTIVITY_LOCK_MIN = 15;
/** Default keep-alive cadence (minutes): strictly below the 15-minute lock ceiling with a 5-min margin. */
export const DEFAULT_NORDPASS_KEEPALIVE_MIN = 10;
export const MIN_NORDPASS_KEEPALIVE_MIN = 1;
export const MAX_NORDPASS_KEEPALIVE_MIN = NORDPASS_INACTIVITY_LOCK_MIN - 1;

const NORDPASS_CMD_TIMEOUT_MS = 20_000;
const NORDPASS_MANIFEST_TIMEOUT_MS = 20_000;
const NORDPASS_DOWNLOAD_TIMEOUT_MS = 180_000;
const MAX_HTTP_REDIRECTS = 5;
const MAX_CAPTURED_BYTES = 64 * 1024;

export type NordPassVaultState =
	| "stopped"
	| "checking"
	| "installing"
	| "unlocked"
	| "locked"
	| "session_expired"
	| "signed_out"
	| "not_installed"
	| "install_error";

export interface NordPassKeepAliveConfig {
	enabled: boolean;
	autoInstall: boolean;
	intervalMin: number;
}

export interface NordPassKeepAliveSnapshot {
	running: boolean;
	state: NordPassVaultState;
	intervalMin: number;
	autoInstall: boolean;
	binaryPath: string | null;
	cliVersion: string | null;
	installProgressPct: number | null;
	lastCheckAt: string | null;
	lastKeepAliveAt: string | null;
	nextCheckAt: string | null;
	keepAliveCount: number;
	statusDetail: string;
	installError: string | null;
}

export interface NordPassManifestBinary {
	url: string;
	sha256: string;
}

export interface NordPassManifestPayload {
	formatVersion: number;
	version: string;
	binaries: Record<string, NordPassManifestBinary>;
}

export interface NordPassWhoamiParsed {
	authenticated: boolean;
	sessionValid: boolean;
	vaultUnlocked: boolean;
}

interface InvisibleProcessResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	spawnError: string | null;
}

export function clampNordPassIntervalMin(raw: unknown): number {
	const num = typeof raw === "number" ? Math.round(raw) : Number(raw);
	if (!Number.isFinite(num)) return DEFAULT_NORDPASS_KEEPALIVE_MIN;
	return Math.max(
		MIN_NORDPASS_KEEPALIVE_MIN,
		Math.min(MAX_NORDPASS_KEEPALIVE_MIN, Math.round(num))
	);
}

export function getNordPassPlatformKey(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch
): string {
	return `${platform}-${arch}`;
}

export function getCanonicalNordPassInstallLocation(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	homeDir: string = os.homedir()
): { installDir: string; binaryName: string; canonicalPath: string } {
	if (platform === "win32") {
		const localAppData =
			(env.LOCALAPPDATA || "").trim() || path.join(homeDir, "AppData", "Local");
		const installDir = path.join(localAppData, "Programs", "NordPass CLI");
		return {
			installDir,
			binaryName: "np.exe",
			canonicalPath: path.join(installDir, "np.exe"),
		};
	}
	const installDir = path.join(homeDir, ".local", "bin");
	return {
		installDir,
		binaryName: "np",
		canonicalPath: path.join(installDir, "np"),
	};
}

export function resolveNordPassBinaryPath(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	homeDir: string = os.homedir()
): { binaryPath: string | null; canonicalPath: string; installDir: string } {
	const { installDir, binaryName, canonicalPath } = getCanonicalNordPassInstallLocation(
		platform,
		env,
		homeDir
	);

	const candidates: string[] = [canonicalPath];
	if (platform !== "win32") {
		candidates.push("/usr/local/bin/np", "/opt/homebrew/bin/np");
	}

	const pathVar = env.PATH || env.Path || "";
	for (const rawDir of pathVar.split(path.delimiter)) {
		const dir = rawDir.trim().replace(/^"|"$/g, "");
		if (!dir) continue;
		candidates.push(path.join(dir, binaryName));
	}

	const seen = new Set<string>();
	for (const candidate of candidates) {
		const key = platform === "win32" ? candidate.toLowerCase() : candidate;
		if (seen.has(key)) continue;
		seen.add(key);
		try {
			const stat = fs.statSync(candidate);
			if (stat.isFile()) {
				return { binaryPath: candidate, canonicalPath, installDir };
			}
		} catch {
			// Not present at this candidate path
		}
	}

	return { binaryPath: null, canonicalPath, installDir };
}

function stripAnsiCodes(raw: string): string {
	// eslint-disable-next-line no-control-regex
	return (raw || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

export function parseNordPassWhoamiJson(rawStdout: string): NordPassWhoamiParsed | null {
	const cleaned = stripAnsiCodes(rawStdout).trim();
	if (!cleaned) return null;

	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start === -1 || end === -1 || end < start) return null;

	try {
		const obj = JSON.parse(cleaned.slice(start, end + 1));
		if (!obj || typeof obj !== "object") return null;
		const authenticated = Boolean(obj.authenticated);
		const vaultUnlocked = Boolean(obj.vaultUnlocked);
		const sessionValid =
			typeof obj.sessionValid === "boolean" ? obj.sessionValid : authenticated;
		return { authenticated, sessionValid, vaultUnlocked };
	} catch {
		return null;
	}
}

export function parseNordPassManifest(rawJson: string): NordPassManifestPayload {
	const outer = JSON.parse(rawJson);
	if (!outer || typeof outer.payload !== "string" || !outer.payload.trim()) {
		throw new Error("Manifeste NordPass CLI invalide (champ payload manquant).");
	}
	const decoded = Buffer.from(outer.payload, "base64").toString("utf8");
	const payload = JSON.parse(decoded) as NordPassManifestPayload;
	if (!payload || typeof payload !== "object" || !payload.binaries || typeof payload.binaries !== "object") {
		throw new Error("Manifeste NordPass CLI invalide (champ binaries manquant).");
	}
	return payload;
}

function runInvisibleProcess(
	executable: string,
	args: string[],
	timeoutMs: number = NORDPASS_CMD_TIMEOUT_MS
): Promise<InvisibleProcessResult> {
	return new Promise((resolve) => {
		let settled = false;
		let timedOut = false;
		let stdout = "";
		let stderr = "";
		let timer: ReturnType<typeof setTimeout> | null = null;

		const finish = (result: InvisibleProcessResult) => {
			if (settled) return;
			settled = true;
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			resolve(result);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(executable, args, {
				shell: false,
				windowsHide: true,
				detached: false,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					NO_COLOR: "1",
					FORCE_COLOR: "0",
					CI: "1",
				},
			});
		} catch (err: any) {
			finish({
				exitCode: null,
				stdout: "",
				stderr: "",
				timedOut: false,
				spawnError: err?.message || String(err),
			});
			return;
		}

		child.stdout?.on("data", (chunk: Buffer | string) => {
			if (stdout.length < MAX_CAPTURED_BYTES) {
				stdout += chunk.toString();
				if (stdout.length > MAX_CAPTURED_BYTES) {
					stdout = stdout.slice(0, MAX_CAPTURED_BYTES);
				}
			}
		});

		child.stderr?.on("data", (chunk: Buffer | string) => {
			if (stderr.length < MAX_CAPTURED_BYTES) {
				stderr += chunk.toString();
				if (stderr.length > MAX_CAPTURED_BYTES) {
					stderr = stderr.slice(0, MAX_CAPTURED_BYTES);
				}
			}
		});

		child.on("error", (err: Error) => {
			finish({
				exitCode: null,
				stdout,
				stderr,
				timedOut,
				spawnError: err?.message || String(err),
			});
		});

		child.on("close", (code: number | null) => {
			finish({
				exitCode: code,
				stdout,
				stderr,
				timedOut,
				spawnError: null,
			});
		});

		timer = setTimeout(() => {
			timedOut = true;
			const pid = child.pid;
			try {
				child.kill("SIGKILL");
			} catch {
				// Ignore kill race
			}
			if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
				try {
					const sysRoot = process.env.SystemRoot || "C:\\Windows";
					const tk = path.join(sysRoot, "System32", "taskkill.exe");
					const killer = spawn(tk, ["/PID", String(pid), "/T", "/F"], {
						shell: false,
						windowsHide: true,
						detached: false,
						stdio: "ignore",
					});
					killer.on("error", () => undefined);
				} catch {
					// Ignore fallback kill error
				}
			}
			finish({
				exitCode: null,
				stdout,
				stderr,
				timedOut: true,
				spawnError: null,
			});
		}, timeoutMs);
	});
}

function fetchHttpsText(urlStr: string, timeoutMs: number, redirectsLeft = MAX_HTTP_REDIRECTS): Promise<string> {
	return new Promise((resolve, reject) => {
		let parsed: URL;
		try {
			parsed = new URL(urlStr);
		} catch {
			reject(new Error(`URL invalide : ${urlStr}`));
			return;
		}
		if (parsed.protocol !== "https:") {
			reject(new Error(`Protocole refusé (HTTPS requis) : ${urlStr}`));
			return;
		}

		const req = https.get(
			urlStr,
			{
				timeout: timeoutMs,
				headers: {
					"User-Agent": "SlideFlow-Obsidian-Plugin",
					Accept: "application/json",
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				if (status >= 300 && status < 400 && res.headers.location) {
					res.resume();
					if (redirectsLeft <= 0) {
						reject(new Error("Trop de redirections HTTP."));
						return;
					}
					const nextUrl = new URL(res.headers.location, urlStr).toString();
					fetchHttpsText(nextUrl, timeoutMs, redirectsLeft - 1).then(resolve, reject);
					return;
				}
				if (status !== 200) {
					res.resume();
					reject(new Error(`HTTP ${status} lors de la lecture de ${urlStr}`));
					return;
				}
				const chunks: Buffer[] = [];
				let totalBytes = 0;
				res.on("data", (chunk: Buffer) => {
					totalBytes += chunk.length;
					if (totalBytes > 2 * 1024 * 1024) {
						req.destroy(new Error("Réponse manifeste trop volumineuse."));
						return;
					}
					chunks.push(chunk);
				});
				res.on("end", () => {
					resolve(Buffer.concat(chunks).toString("utf8"));
				});
				res.on("error", reject);
			}
		);
		req.on("timeout", () => {
			req.destroy(new Error(`Délai dépassé (${Math.round(timeoutMs / 1000)}s) sur ${urlStr}`));
		});
		req.on("error", reject);
	});
}

function downloadHttpsBinaryWithSha256(
	urlStr: string,
	destTmpPath: string,
	timeoutMs: number,
	onProgress?: (pct: number) => void,
	redirectsLeft = MAX_HTTP_REDIRECTS
): Promise<{ sha256: string; bytes: number }> {
	return new Promise((resolve, reject) => {
		let parsed: URL;
		try {
			parsed = new URL(urlStr);
		} catch {
			reject(new Error(`URL de téléchargement invalide : ${urlStr}`));
			return;
		}
		if (parsed.protocol !== "https:") {
			reject(new Error(`Protocole refusé (HTTPS requis) : ${urlStr}`));
			return;
		}

		const req = https.get(
			urlStr,
			{
				timeout: timeoutMs,
				headers: {
					"User-Agent": "SlideFlow-Obsidian-Plugin",
				},
			},
			(res) => {
				const status = res.statusCode ?? 0;
				if (status >= 300 && status < 400 && res.headers.location) {
					res.resume();
					if (redirectsLeft <= 0) {
						reject(new Error("Trop de redirections HTTP lors du téléchargement."));
						return;
					}
					const nextUrl = new URL(res.headers.location, urlStr).toString();
					if (!nextUrl.startsWith(NORDPASS_ALLOWED_DOWNLOAD_PREFIX)) {
						reject(new Error(`Redirection hors domaine officiel NordPass refusée : ${nextUrl}`));
						return;
					}
					downloadHttpsBinaryWithSha256(
						nextUrl,
						destTmpPath,
						timeoutMs,
						onProgress,
						redirectsLeft - 1
					).then(resolve, reject);
					return;
				}
				if (status !== 200) {
					res.resume();
					reject(new Error(`HTTP ${status} lors du téléchargement de NordPass CLI.`));
					return;
				}

				const totalLength = Number(res.headers["content-length"] || "0") || 0;
				const hash = crypto.createHash("sha256");
				const out = fs.createWriteStream(destTmpPath);
				let bytes = 0;
				let lastReportedPct = -1;
				let failed = false;

				const fail = (err: Error) => {
					if (failed) return;
					failed = true;
					try {
						out.destroy();
					} catch {
						// ignore
					}
					try {
						if (fs.existsSync(destTmpPath)) fs.unlinkSync(destTmpPath);
					} catch {
						// ignore
					}
					reject(err);
				};

				res.on("data", (chunk: Buffer) => {
					if (failed) return;
					bytes += chunk.length;
					hash.update(chunk);
					if (totalLength > 0 && onProgress) {
						const pct = Math.min(99, Math.floor((bytes * 100) / totalLength));
						if (pct >= lastReportedPct + 5) {
							lastReportedPct = pct;
							onProgress(pct);
						}
					}
				});

				res.on("error", fail);
				out.on("error", fail);
				out.on("finish", () => {
					if (failed) return;
					if (onProgress) onProgress(100);
					resolve({ sha256: hash.digest("hex"), bytes });
				});

				res.pipe(out);
			}
		);

		req.on("timeout", () => {
			req.destroy(new Error(`Téléchargement expiré (${Math.round(timeoutMs / 1000)}s).`));
		});
		req.on("error", (err) => {
			try {
				if (fs.existsSync(destTmpPath)) fs.unlinkSync(destTmpPath);
			} catch {
				// ignore
			}
			reject(err);
		});
	});
}

/**
 * Idempotently appends `installDir` to Windows User PATH (`HKCU\Environment\Path`), preserving
 * `REG_EXPAND_SZ`, never truncating long paths, and broadcasting `WM_SETTINGCHANGE` invisibly.
 */
async function ensureWindowsUserPathIncludes(installDir: string): Promise<void> {
	if (process.platform !== "win32") return;

	// Fast in-process check first: if already present in current PATH, skip spawning anything.
	const currentPath = process.env.PATH || process.env.Path || "";
	const normTarget = installDir.replace(/[\\/]+$/, "").toLowerCase();
	for (const part of currentPath.split(";")) {
		if (part.trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "").toLowerCase() === normTarget) {
			return;
		}
	}

	const sysRoot = process.env.SystemRoot || "C:\\Windows";
	const psExe = path.join(
		sysRoot,
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe"
	);
	const escapedDir = installDir.replace(/'/g, "''");
	const psScript = [
		`$target = '${escapedDir}'`,
		`$norm = $target.TrimEnd('\\', '/').ToLowerInvariant()`,
		`$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)`,
		`if (-not $key) { exit 0 }`,
		`try {`,
		`  $raw = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
		`  $kind = if ($raw -ne '') { try { $key.GetValueKind('Path') } catch { [Microsoft.Win32.RegistryValueKind]::ExpandString } } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }`,
		`  $parts = @($raw -split ';' | Where-Object { $_.Trim() -ne '' })`,
		`  $exists = $false`,
		`  foreach ($p in $parts) { if ($p.Trim().Trim('"').TrimEnd('\\', '/').ToLowerInvariant() -eq $norm) { $exists = $true; break } }`,
		`  if (-not $exists) {`,
		`    $newVal = if ($parts.Count -gt 0) { ($parts + $target) -join ';' } else { $target }`,
		`    $key.SetValue('Path', $newVal, $kind)`,
		`    try {`,
		`      Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition '[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'`,
		`      $res = [UIntPtr]::Zero`,
		`      [void][Win32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 1000, [ref]$res)`,
		`    } catch {}`,
		`  }`,
		`} finally { $key.Close() }`,
	].join("\n");

	await runInvisibleProcess(
		psExe,
		["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
		15_000
	);

	// Also refresh current Electron process PATH so future child processes see `np` immediately.
	process.env.PATH = currentPath ? `${currentPath};${installDir}` : installDir;
}

export async function installNordPassCliOfficial(options?: {
	targetCanonicalPath?: string;
	platform?: NodeJS.Platform;
	arch?: string;
	skipPathUpdate?: boolean;
	expectedSha256Override?: string;
	onProgress?: (pct: number) => void;
}): Promise<{ binaryPath: string; version: string; sha256: string }> {
	const platform = options?.platform ?? process.platform;
	const arch = options?.arch ?? process.arch;
	const platformKey = getNordPassPlatformKey(platform, arch);

	const manifestRaw = await fetchHttpsText(NORDPASS_MANIFEST_URL, NORDPASS_MANIFEST_TIMEOUT_MS);
	const manifest = parseNordPassManifest(manifestRaw);
	const binEntry = manifest.binaries[platformKey];
	if (!binEntry || !binEntry.url || !binEntry.sha256) {
		throw new Error(`Plateforme non prise en charge dans le manifeste NordPass CLI : ${platformKey}`);
	}
	if (!binEntry.url.startsWith(NORDPASS_ALLOWED_DOWNLOAD_PREFIX)) {
		throw new Error(`URL de téléchargement NordPass non officielle refusée : ${binEntry.url}`);
	}
	const expectedSha = (options?.expectedSha256Override ?? binEntry.sha256).trim().toLowerCase();
	if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
		throw new Error(`Empreinte SHA-256 invalide dans le manifeste NordPass CLI.`);
	}

	const loc = getCanonicalNordPassInstallLocation(platform);
	const finalPath = options?.targetCanonicalPath || loc.canonicalPath;
	const finalDir = path.dirname(finalPath);
	fs.mkdirSync(finalDir, { recursive: true });

	const tmpPath = `${finalPath}.download.${process.pid}.${Date.now()}.tmp`;
	try {
		const downloaded = await downloadHttpsBinaryWithSha256(
			binEntry.url,
			tmpPath,
			NORDPASS_DOWNLOAD_TIMEOUT_MS,
			options?.onProgress
		);
		if (downloaded.sha256.toLowerCase() !== expectedSha) {
			throw new Error(
				`Vérification SHA-256 échouée pour NordPass CLI (attendu ${expectedSha.slice(0, 12)}…, reçu ${downloaded.sha256.slice(0, 12)}…).`
			);
		}
		if (platform !== "win32") {
			fs.chmodSync(tmpPath, 0o755);
		}
		try {
			fs.renameSync(tmpPath, finalPath);
		} catch {
			if (fs.existsSync(finalPath)) {
				fs.unlinkSync(finalPath);
			}
			fs.renameSync(tmpPath, finalPath);
		}
	} catch (err) {
		try {
			if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
		} catch {
			// ignore cleanup error
		}
		throw err;
	}

	// Verify downloaded binary executes cleanly (only when targeting current OS/arch)
	let detectedVersion = manifest.version || "unknown";
	if (platform === process.platform) {
		const verRes = await runInvisibleProcess(finalPath, ["--version"], NORDPASS_CMD_TIMEOUT_MS);
		if (verRes.spawnError || verRes.exitCode !== 0) {
			throw new Error(
				`Le binaire NordPass CLI installé ne répond pas correctement (${verRes.spawnError || `exit ${verRes.exitCode}`}).`
			);
		}
		const trimmedVer = stripAnsiCodes(verRes.stdout).trim();
		if (trimmedVer) {
			detectedVersion = trimmedVer;
		}
	}

	if (!options?.skipPathUpdate && platform === "win32") {
		await ensureWindowsUserPathIncludes(finalDir);
	}

	return {
		binaryPath: finalPath,
		version: detectedVersion,
		sha256: expectedSha,
	};
}

export class NordPassKeepAliveService {
	private getConfig: () => NordPassKeepAliveConfig;
	private listeners: Set<() => void> = new Set();
	private timerId: ReturnType<typeof setInterval> | null = null;
	private startupTimerId: ReturnType<typeof setTimeout> | null = null;
	private running = false;
	private disposed = false;
	private stopSeq = 0;
	private tickInFlight: Promise<NordPassKeepAliveSnapshot> | null = null;
	private installInFlight: Promise<string | null> | null = null;

	private state: NordPassVaultState = "stopped";
	private binaryPath: string | null = null;
	private cliVersion: string | null = null;
	private installProgressPct: number | null = null;
	private lastCheckAt: string | null = null;
	private lastKeepAliveAt: string | null = null;
	private nextCheckAt: string | null = null;
	private keepAliveCount = 0;
	private statusDetail = "Arrêté";
	private installError: string | null = null;

	constructor(getConfig: () => NordPassKeepAliveConfig) {
		this.getConfig = getConfig;
		const resolved = resolveNordPassBinaryPath();
		this.binaryPath = resolved.binaryPath;
	}

	public subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(): void {
		for (const fn of this.listeners) {
			try {
				fn();
			} catch (err) {
				console.warn("[SlideFlow NordPass] Subscriber error:", err);
			}
		}
	}

	public getSnapshot(): NordPassKeepAliveSnapshot {
		const cfg = this.getConfig();
		return {
			running: this.running,
			state: this.state,
			intervalMin: clampNordPassIntervalMin(cfg.intervalMin),
			autoInstall: cfg.autoInstall !== false,
			binaryPath: this.binaryPath,
			cliVersion: this.cliVersion,
			installProgressPct: this.installProgressPct,
			lastCheckAt: this.lastCheckAt,
			lastKeepAliveAt: this.lastKeepAliveAt,
			nextCheckAt: this.nextCheckAt,
			keepAliveCount: this.keepAliveCount,
			statusDetail: this.statusDetail,
			installError: this.installError,
		};
	}

	public start(): void {
		if (this.disposed) return;
		this.running = true;
		this.schedulePeriodicTimer();
		if (this.startupTimerId) {
			clearTimeout(this.startupTimerId);
			this.startupTimerId = null;
		}
		// Run an initial silent check shortly after Obsidian layout settles (non-blocking)
		this.startupTimerId = setTimeout(() => {
			this.startupTimerId = null;
			if (this.running && !this.disposed) {
				void this.checkNow();
			}
		}, 2500);
		this.emit();
	}

	public stop(): void {
		this.running = false;
		this.stopSeq += 1;
		if (this.startupTimerId) {
			clearTimeout(this.startupTimerId);
			this.startupTimerId = null;
		}
		if (this.timerId) {
			clearInterval(this.timerId);
			this.timerId = null;
		}
		this.nextCheckAt = null;
		this.state = "stopped";
		this.statusDetail = "Arrêté";
		this.emit();
	}

	public dispose(): void {
		this.disposed = true;
		this.stop();
		this.listeners.clear();
	}

	public onConfigChanged(): void {
		if (this.disposed) return;
		const cfg = this.getConfig();
		if (!cfg.enabled) {
			if (this.running) this.stop();
			return;
		}
		if (!this.running) {
			this.start();
			return;
		}
		this.schedulePeriodicTimer();
		this.emit();
	}

	private schedulePeriodicTimer(): void {
		if (this.timerId) {
			clearInterval(this.timerId);
			this.timerId = null;
		}
		if (!this.running || this.disposed) {
			this.nextCheckAt = null;
			return;
		}
		const intervalMin = clampNordPassIntervalMin(this.getConfig().intervalMin);
		const intervalMs = intervalMin * 60 * 1000;
		this.nextCheckAt = new Date(Date.now() + intervalMs).toISOString();
		this.timerId = setInterval(() => {
			if (!this.running || this.disposed) return;
			this.nextCheckAt = new Date(Date.now() + intervalMs).toISOString();
			void this.checkNow();
		}, intervalMs);
	}

	private async ensureBinaryReady(allowAutoInstall: boolean): Promise<string | null> {
		const resolved = resolveNordPassBinaryPath();
		if (resolved.binaryPath) {
			this.binaryPath = resolved.binaryPath;
			this.installError = null;
			if (!this.cliVersion) {
				const ver = await runInvisibleProcess(resolved.binaryPath, ["--version"], NORDPASS_CMD_TIMEOUT_MS);
				if (!ver.spawnError && ver.exitCode === 0) {
					const v = stripAnsiCodes(ver.stdout).trim();
					if (v) this.cliVersion = v;
				}
			}
			return resolved.binaryPath;
		}

		this.binaryPath = null;
		if (!allowAutoInstall) {
			this.state = "not_installed";
			this.statusDetail = "NordPass CLI (np) non installé";
			this.emit();
			return null;
		}

		if (this.installInFlight) {
			return this.installInFlight;
		}

		this.installInFlight = (async (): Promise<string | null> => {
			this.state = "installing";
			this.installProgressPct = 0;
			this.installError = null;
			this.statusDetail = "Installation automatique de NordPass CLI…";
			this.emit();

			try {
				const installed = await installNordPassCliOfficial({
					onProgress: (pct) => {
						this.installProgressPct = pct;
						this.statusDetail = `Téléchargement NordPass CLI (${pct} %)…`;
						this.emit();
					},
				});
				this.binaryPath = installed.binaryPath;
				this.cliVersion = installed.version;
				this.installProgressPct = null;
				this.installError = null;
				this.statusDetail = `NordPass CLI v${installed.version} installé`;
				this.emit();
				return installed.binaryPath;
			} catch (err: any) {
				this.installProgressPct = null;
				this.state = "install_error";
				this.installError = err?.message || String(err);
				this.statusDetail = "Installation auto en attente (nouvel essai au prochain cycle)";
				console.warn("[SlideFlow NordPass] Auto-install failed silently:", err);
				this.emit();
				return null;
			} finally {
				this.installInFlight = null;
			}
		})();

		return this.installInFlight;
	}

	/**
	 * Executes one silent, strictly non-blocking keep-alive check.
	 * Never throws, never prompts for credentials, never shows popups when locked or signed out.
	 */
	public async checkNow(): Promise<NordPassKeepAliveSnapshot> {
		if (this.disposed) return this.getSnapshot();
		if (this.tickInFlight) return this.tickInFlight;

		this.tickInFlight = this.runSingleTick().finally(() => {
			this.tickInFlight = null;
		});
		return this.tickInFlight;
	}

	private async runSingleTick(): Promise<NordPassKeepAliveSnapshot> {
		const cfg = this.getConfig();
		const prevState = this.state;
		const tickSeq = this.stopSeq;

		const binPath = await this.ensureBinaryReady(cfg.autoInstall !== false);
		if (!binPath || this.disposed || this.stopSeq !== tickSeq) {
			if (!this.disposed && this.stopSeq === tickSeq) {
				this.lastCheckAt = new Date().toISOString();
				if (this.running) {
					const intervalMs = clampNordPassIntervalMin(cfg.intervalMin) * 60 * 1000;
					this.nextCheckAt = new Date(Date.now() + intervalMs).toISOString();
				}
				this.emit();
			}
			return this.getSnapshot();
		}

		// Show transient checking indicator only on first check or manual trigger from stopped
		if (prevState === "stopped" || prevState === "not_installed" || prevState === "installing") {
			this.state = "checking";
			this.statusDetail = "Vérification silencieuse du coffre…";
			this.emit();
		}

		const whoamiRes = await runInvisibleProcess(
			binPath,
			["whoami", "--format", "json"],
			NORDPASS_CMD_TIMEOUT_MS
		);
		if (this.disposed || this.stopSeq !== tickSeq) return this.getSnapshot();

		const nowIso = new Date().toISOString();
		this.lastCheckAt = nowIso;
		if (this.running) {
			const intervalMs = clampNordPassIntervalMin(cfg.intervalMin) * 60 * 1000;
			this.nextCheckAt = new Date(Date.now() + intervalMs).toISOString();
		}

		const parsed = parseNordPassWhoamiJson(whoamiRes.stdout);
		if (!parsed) {
			const combinedErr = `${whoamiRes.stdout}\n${whoamiRes.stderr}`;
			if (/NOT_AUTHENTICATED|not signed in/i.test(combinedErr)) {
				this.state = "signed_out";
				this.statusDetail = "Non connecté — exécutez `np signin` (déverrouille directement)";
			} else {
				// Strictly non-blocking: transient network/timeout or unreadable state -> stay silent
				this.state = "locked";
				this.statusDetail = whoamiRes.timedOut
					? "Délai dépassé (veille silencieuse maintenue)"
					: "En veille silencieuse (coffre non déverrouillé)";
			}
			this.emit();
			return this.getSnapshot();
		}

		if (!parsed.authenticated) {
			this.state = "signed_out";
			this.statusDetail = "Non connecté — exécutez `np signin` (déverrouille directement)";
			this.emit();
			return this.getSnapshot();
		}

		if (!parsed.sessionValid) {
			this.state = "session_expired";
			this.statusDetail = "Session expirée (TTL 24h NordPass CLI) — exécutez `np signin` (déverrouille directement)";
			this.emit();
			return this.getSnapshot();
		}

		if (!parsed.vaultUnlocked) {
			this.state = "locked";
			this.statusDetail = "Verrouillé — veille silencieuse active (déverrouillez via `np unlock`)";
			this.emit();
			return this.getSnapshot();
		}

		// Vault IS unlocked: run a lightweight read-only vault IPC command (`folder list`, zero
		// passwords read) to guarantee NordPass CLI's 15-minute __agent inactivity lock timer resets.
		const touchRes = await runInvisibleProcess(
			binPath,
			["folder", "list", "--format", "json"],
			NORDPASS_CMD_TIMEOUT_MS
		);
		if (this.disposed || this.stopSeq !== tickSeq) return this.getSnapshot();

		if (!touchRes.spawnError && !touchRes.timedOut && touchRes.exitCode === 0) {
			this.state = "unlocked";
			this.keepAliveCount += 1;
			this.lastKeepAliveAt = new Date().toISOString();
			this.statusDetail = `Déverrouillé — maintien actif toutes les ${clampNordPassIntervalMin(cfg.intervalMin)} min`;
		} else {
			// Vault locked during the micro-window or transient IPC hiccup -> silently fall back to locked
			this.state = "locked";
			this.statusDetail = "Verrouillé — veille silencieuse active (déverrouillez via `np unlock`)";
		}

		this.emit();
		return this.getSnapshot();
	}
}
