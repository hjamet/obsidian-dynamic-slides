/**
 * atomicJsonStore.ts — Shared cross-process lock + atomic JSON persistence for SlideFlow caches
 * (`_agents/unread_baselines.json`, `_agents/slideflow_active_jobs.json`, `pending_reviews.json`).
 *
 * Protocol shared with Python hooks (`unread_baseline_hook.py`):
 *   - Lock file: `path.join(os.tmpdir(), lockName)` created with O_CREAT|O_EXCL (`"wx"`),
 *     content `"<pid> <timestamp>"`, removed on release.
 *   - Writers replace the target via rename of a fully fsynced temp file, so readers never
 *     observe a truncated/empty JSON.
 *
 * Fail-Fast: lock timeouts, persistent invalid JSON and rename failures always throw.
 */

import { App } from "obsidian";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { isPidAlive } from "./dreamInboxQueue";

export const UNREAD_BASELINES_LOCK_NAME = "slideflow_unread_baselines.lock";
export const ACTIVE_JOBS_LOCK_NAME = "slideflow_active_jobs.lock";
export const PENDING_REVIEWS_LOCK_NAME = "slideflow_pending_reviews.lock";
export const PDF_CACHE_LOCK_NAME = "slideflow_pdf_cache.lock";
export const SCRIPT_WATCHERS_LOCK_NAME = "slideflow_watchers.lock";

const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 20_000;
const LOCK_DEAD_PID_GRACE_MS = 1_000;
const LOCK_POLL_MS = 15;
const RENAME_MAX_ATTEMPTS = 15;
const UNLINK_MAX_ATTEMPTS = 12;
const READ_MAX_ATTEMPTS = 6;
const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Absolute on-disk path of a vault-relative path, or `null` on mobile (no filesystem access). */
export function resolveVaultAbsPath(app: App, vaultRelPath: string): string | null {
	const adapter = app.vault.adapter as any;
	if (typeof adapter.getBasePath !== "function") return null;
	return path.join(adapter.getBasePath(), ...vaultRelPath.replace(/\\/g, "/").split("/"));
}

/**
 * Returns why an existing lock file must be considered stale (or "vanished"), or `null` if held.
 */
function staleLockReason(lockPath: string): string | null {
	let st: fs.Stats;
	try {
		st = fs.statSync(lockPath);
	} catch (err: any) {
		if (err?.code === "ENOENT") return "vanished";
		if (TRANSIENT_FS_CODES.has(err?.code)) return null;
		throw err;
	}
	const age = Date.now() - st.mtimeMs;
	if (age > LOCK_STALE_MS) return `age ${Math.round(age)} ms > ${LOCK_STALE_MS} ms`;
	if (age > LOCK_DEAD_PID_GRACE_MS) {
		let content: string;
		try {
			content = fs.readFileSync(lockPath, "utf8");
		} catch (err: any) {
			if (err?.code === "ENOENT") return "vanished";
			if (TRANSIENT_FS_CODES.has(err?.code)) return null;
			throw err;
		}
		const pid = Number.parseInt(content.trim().split(/\s+/)[0] || "", 10);
		if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) return `dead pid ${pid}`;
	}
	return null;
}

/**
 * Runs `fn` while holding the OS-wide lock `os.tmpdir()/lockName` (non-blocking async wait).
 * Throws after `timeoutMs` (Fail-Fast).
 */
export async function withCrossProcessFileLockAsync<T>(
	lockName: string,
	fn: () => Promise<T>,
	opts?: { timeoutMs?: number; enabled?: boolean }
): Promise<T> {
	if (opts?.enabled === false) {
		return await fn();
	}
	const lockPath = path.join(os.tmpdir(), lockName);
	const timeoutMs = opts?.timeoutMs ?? LOCK_TIMEOUT_MS;
	const deadline = Date.now() + timeoutMs;
	let fd: number | null = null;

	while (fd === null) {
		try {
			fd = fs.openSync(lockPath, "wx");
		} catch (err: any) {
			if (err?.code !== "EEXIST" && !TRANSIENT_FS_CODES.has(err?.code)) throw err;
			if (err?.code === "EEXIST") {
				const reason = staleLockReason(lockPath);
				if (reason === "vanished") continue;
				if (reason) {
					console.warn(`[SlideFlow atomicJsonStore] Removing stale lock ${lockPath} (${reason})`);
					try {
						fs.unlinkSync(lockPath);
					} catch (unlinkErr: any) {
						if (unlinkErr?.code !== "ENOENT" && !TRANSIENT_FS_CODES.has(unlinkErr?.code)) {
							throw unlinkErr;
						}
					}
					continue;
				}
			}
			if (Date.now() > deadline) {
				throw new Error(`Timeout (${timeoutMs} ms) en attente du verrou inter-processus : ${lockPath}`);
			}
			await sleep(LOCK_POLL_MS);
		}
	}

	try {
		fs.writeSync(fd, `${process.pid} ${Date.now()}`);
	} finally {
		fs.closeSync(fd);
	}

	try {
		return await fn();
	} finally {
		await removeIfExistsWithRetry(lockPath);
	}
}

function writeAndFsync(filePath: string, content: string): void {
	const fd = fs.openSync(filePath, "w");
	try {
		fs.writeSync(fd, content, null, "utf8");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function removeIfExists(filePath: string): void {
	try {
		fs.unlinkSync(filePath);
	} catch (err: any) {
		if (err?.code !== "ENOENT") throw err;
	}
}

async function removeIfExistsWithRetry(filePath: string): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await fs.promises.unlink(filePath);
			return;
		} catch (err: any) {
			if (err?.code === "ENOENT") return;
			if (!TRANSIENT_FS_CODES.has(err?.code) || attempt >= UNLINK_MAX_ATTEMPTS) throw err;
			await sleep(Math.min(50, 10 * attempt));
		}
	}
}

async function renameWithRetry(tmpPath: string, absPath: string): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await fs.promises.rename(tmpPath, absPath);
			return;
		} catch (err: any) {
			if (!TRANSIENT_FS_CODES.has(err?.code) || attempt >= RENAME_MAX_ATTEMPTS) throw err;
			await sleep(Math.min(100, 15 + attempt * 6));
		}
	}
}

function makeTmpPath(dir: string, absPath: string): string {
	const rand = Math.random().toString(36).slice(2, 8);
	return path.join(dir, `.sf_${path.basename(absPath)}.${process.pid}.${Date.now()}.${rand}.tmp`);
}

/**
 * Atomically replaces `absPath` with `content` (temp file in `os.tmpdir()` + fsync + rename).
 * Falls back to a temp file next to the target only on `EXDEV` (vault on another drive than %TEMP%).
 */
export async function writeTextAtomic(absPath: string, content: string): Promise<void> {
	fs.mkdirSync(path.dirname(absPath), { recursive: true });
	const tryWith = async (tmpPath: string): Promise<void> => {
		try {
			writeAndFsync(tmpPath, content);
			await renameWithRetry(tmpPath, absPath);
		} catch (err) {
			removeIfExists(tmpPath);
			throw err;
		}
	};
	try {
		await tryWith(makeTmpPath(os.tmpdir(), absPath));
	} catch (err: any) {
		if (err?.code !== "EXDEV") throw err;
		await tryWith(makeTmpPath(path.dirname(absPath), absPath));
	}
}

/** Vault-level atomic write: direct disk on desktop, `adapter.write` on mobile. */
export async function writeVaultTextAtomic(app: App, vaultRelPath: string, content: string): Promise<void> {
	const absPath = resolveVaultAbsPath(app, vaultRelPath);
	if (absPath) {
		await writeTextAtomic(absPath, content);
		return;
	}
	const adapter = app.vault.adapter;
	const parentDir = vaultRelPath.split("/").slice(0, -1).join("/");
	if (parentDir && !(await adapter.exists(parentDir))) {
		await adapter.mkdir(parentDir);
	}
	await adapter.write(vaultRelPath, content);
}

export interface FileStamp {
	mtimeMs: number;
	size: number;
}

export interface JsonReadResult<T> extends FileStamp {
	data: T;
}

/**
 * Reads & parses `absPath` straight from disk with short async retries on transient FS errors
 * or transiently empty/truncated JSON. Returns `null` only if the file does not exist (ENOENT).
 * Throws if the JSON stays invalid (Fail-Fast: never return `{}`/`[]` that would later overwrite data).
 */
export async function readJsonAtomic<T>(absPath: string): Promise<JsonReadResult<T> | null> {
	let lastErr: any = null;
	for (let attempt = 1; attempt <= READ_MAX_ATTEMPTS; attempt++) {
		try {
			const st = await fs.promises.stat(absPath);
			const raw = await fs.promises.readFile(absPath, "utf8");
			return { data: JSON.parse(raw) as T, mtimeMs: st.mtimeMs, size: st.size };
		} catch (err: any) {
			if (err?.code === "ENOENT") return null;
			const transient = err instanceof SyntaxError || TRANSIENT_FS_CODES.has(err?.code);
			if (!transient) throw err;
			lastErr = err;
			await sleep(Math.min(80, 20 * attempt));
		}
	}
	throw new Error(
		`Lecture JSON impossible après ${READ_MAX_ATTEMPTS} tentatives (${absPath}) : ${lastErr?.message || lastErr}`
	);
}

/** Vault-level read: direct disk on desktop (bypasses Obsidian cache), `adapter.read` on mobile. */
export async function readVaultJsonAtomic<T>(
	app: App,
	vaultRelPath: string
): Promise<JsonReadResult<T> | null> {
	const absPath = resolveVaultAbsPath(app, vaultRelPath);
	if (absPath) return readJsonAtomic<T>(absPath);
	const adapter = app.vault.adapter;
	if (!(await adapter.exists(vaultRelPath))) return null;
	const raw = await adapter.read(vaultRelPath);
	const st = await adapter.stat(vaultRelPath);
	if (!st) throw new Error(`stat impossible sur ${vaultRelPath} juste après lecture.`);
	return { data: JSON.parse(raw) as T, mtimeMs: st.mtime, size: st.size };
}

/** Cheap `(mtimeMs, size)` probe used to skip re-parsing unchanged multi-MB JSON caches. */
export async function statVaultFile(app: App, vaultRelPath: string): Promise<FileStamp | null> {
	const absPath = resolveVaultAbsPath(app, vaultRelPath);
	if (absPath) {
		try {
			const st = await fs.promises.stat(absPath);
			return { mtimeMs: st.mtimeMs, size: st.size };
		} catch (err: any) {
			if (err?.code === "ENOENT") return null;
			throw err;
		}
	}
	const st = await app.vault.adapter.stat(vaultRelPath);
	return st ? { mtimeMs: st.mtime, size: st.size } : null;
}