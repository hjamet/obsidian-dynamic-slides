/**
 * pdfSlideCache.ts — Off-vault deterministic PDF -> Markdown conversion cache & diff lifecycle
 * manager for SlideFlow.
 *
 * Invariants:
 * - Zero real `.md` notes and zero extracted figure files are ever created inside the Obsidian vault.
 * - Derived conversions (`conversions/<sha256>.json`), extracted figures (`assets/fig_<hash>.<ext>`),
 *   and last-reviewed PDF snapshots (`pdf_index.json`, cross-process locked via `atomicJsonStore.ts`)
 *   all live under the user's local app cache directory (`%LOCALAPPDATA%/SlideFlow/pdf_cache` on
 *   Windows, `~/.cache/slideflow-pdf` on macOS/Linux).
 * - When a previously reviewed PDF changes on disk (from LaTeX compilation, Overleaf sync, Word
 *   export, or a student v2), SlideFlow converts the new PDF and automatically seeds an unread
 *   baseline in `BaselinesStore` (`_agents/unread_baselines.json`) from the last-read Markdown
 *   snapshot — giving PDFs 100% of SlideFlow's AST diff, TOC dots, and per-slide validation UX.
 * - Strict Fail-Fast: missing Python/PyMuPDF or corrupted PDFs throw explicit errors rather than
 *   returning empty placeholder slides.
 */

import { App, TFile } from "obsidian";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import {
	FileStamp,
	PDF_CACHE_LOCK_NAME,
	readJsonAtomic,
	resolveVaultAbsPath,
	withCrossProcessFileLockAsync,
	writeTextAtomic,
} from "./atomicJsonStore";
import { BaselinesStore, normalizeVaultPath } from "./baselinesStore";
import {
	ensurePdfConverterScript,
	PDF_CONVERTER_VERSION,
} from "./pdfConverterScript";

export const PDF_ASSET_SCHEME = "slideflow-pdf-asset://";

export interface CachedPdfAssetMeta {
	id: string;
	page: number;
	width: number;
	height: number;
}

export interface PdfConversionResult {
	version: string;
	sha256: string;
	title: string;
	pageCount: number;
	markdown: string;
	linePages: number[];
	assets: CachedPdfAssetMeta[];
	assetsDir: string;
	fromCache: boolean;
}

export interface PdfIndexEntry {
	lastReadSha256: string;
	lastReadMtimeMs: number;
	lastReadSize: number;
	lastReadMarkdown: string;
	lastReadAt: string;
	converterVersion: string;
}

interface PdfIndexPayload {
	version: number;
	pdfs: Record<string, PdfIndexEntry>;
}

interface PythonCandidate {
	exe: string;
	prefixArgs: string[];
}

export function getSlideFlowPdfCacheDir(): string {
	if (process.platform === "win32") {
		const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
		return path.resolve(path.join(localAppData, "SlideFlow", "pdf_cache"));
	}
	const xdg = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
	return path.resolve(path.join(xdg, "slideflow-pdf"));
}

export function getPdfPageForLine(
	linePages: number[] | null | undefined,
	lineStart: number,
	pageCount: number
): number {
	const safeTotal = Math.max(1, pageCount || 1);
	if (!linePages || linePages.length === 0) return 1;
	const idx = Math.max(0, Math.min(lineStart, linePages.length - 1));
	const page = linePages[idx];
	if (typeof page === "number" && Number.isFinite(page) && page >= 1) {
		return Math.min(safeTotal, Math.floor(page));
	}
	return 1;
}

export function isPdfVaultPath(filePath: string | null | undefined): boolean {
	return Boolean(filePath && filePath.toLowerCase().endsWith(".pdf"));
}

function runCommandCapture(
	exe: string,
	args: string[],
	timeoutMs: number
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const child = spawn(exe, args, {
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			try {
				child.kill();
			} catch {
				// ignore
			}
			reject(new Error(`Timeout (${Math.round(timeoutMs / 1000)}s) running ${exe}`));
		}, timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ code: code ?? -1, stdout, stderr });
		});
	});
}

export function computeFileSha256(absPath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("sha256");
		const stream = fs.createReadStream(absPath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}

function inferAssetMime(fileName: string): string {
	const ext = path.extname(fileName).toLowerCase();
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".webp") return "image/webp";
	return "image/png";
}

export function resolvePdfAssetDataUrl(
	assetsDir: string,
	rawAssetId: string,
	memo?: Map<string, string>
): string | null {
	if (!assetsDir || !rawAssetId) return null;
	const cleanId = rawAssetId.replace(/^slideflow-pdf-asset:\/\//i, "").trim();
	// Strict basename guard against path traversal
	if (!cleanId || cleanId.includes("/") || cleanId.includes("\\") || cleanId.includes("..")) {
		return null;
	}
	const cacheKey = `${assetsDir}::${cleanId}`;
	if (memo?.has(cacheKey)) {
		return memo.get(cacheKey)!;
	}
	const absPath = path.resolve(assetsDir, cleanId);
	const resolvedDir = path.resolve(assetsDir);
	const rel = path.relative(resolvedDir, absPath);
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
		return null;
	}
	if (!fs.existsSync(absPath)) {
		return null;
	}
	try {
		const bytes = fs.readFileSync(absPath);
		const dataUrl = `data:${inferAssetMime(cleanId)};base64,${bytes.toString("base64")}`;
		if (memo) {
			if (memo.size > 160) {
				memo.clear();
			}
			memo.set(cacheKey, dataUrl);
		}
		return dataUrl;
	} catch {
		return null;
	}
}

export class PdfSlideCache {
	private cacheRootDir: string;
	private indexCache: PdfIndexPayload = { version: 1, pdfs: {} };
	private indexStamp: FileStamp | null = null;
	private indexWriteChain: Promise<void> = Promise.resolve();
	private resolvedPython: PythonCandidate | null = null;
	private pythonResolvePromise: Promise<PythonCandidate> | null = null;
	private inFlightConversions: Map<string, Promise<PdfConversionResult>> = new Map();
	private assetDataUrlMemo: Map<string, string> = new Map();

	constructor(cacheRootDir?: string) {
		this.cacheRootDir = path.resolve(cacheRootDir || getSlideFlowPdfCacheDir());
	}

	public getCacheRootDir(): string {
		return this.cacheRootDir;
	}

	public getConversionsDir(): string {
		return path.join(this.cacheRootDir, "conversions");
	}

	public getAssetsDir(): string {
		return path.join(this.cacheRootDir, "assets");
	}

	public getIndexPath(): string {
		return path.join(this.cacheRootDir, "pdf_index.json");
	}

	public getAssetDataUrl(assetId: string): string | null {
		return resolvePdfAssetDataUrl(this.getAssetsDir(), assetId, this.assetDataUrlMemo);
	}

	private async readIndexFromDisk(): Promise<{ payload: PdfIndexPayload; stamp: FileStamp | null }> {
		const res = await readJsonAtomic<PdfIndexPayload>(this.getIndexPath());
		if (!res) {
			return { payload: { version: 1, pdfs: {} }, stamp: null };
		}
		const parsed = res.data;
		if (!parsed || typeof parsed !== "object" || typeof parsed.pdfs !== "object" || parsed.pdfs === null) {
			throw new Error(`Invalid format in ${this.getIndexPath()}: expected { pdfs }.`);
		}
		return {
			payload: { version: parsed.version || 1, pdfs: parsed.pdfs },
			stamp: { mtimeMs: res.mtimeMs, size: res.size },
		};
	}

	public async reloadIndex(forceDisk: boolean = false): Promise<PdfIndexPayload> {
		const indexPath = this.getIndexPath();
		if (!forceDisk) {
			try {
				const st = await fs.promises.stat(indexPath);
				if (
					this.indexStamp &&
					st.mtimeMs === this.indexStamp.mtimeMs &&
					st.size === this.indexStamp.size
				) {
					return this.indexCache;
				}
			} catch (err: any) {
				if (err?.code === "ENOENT") {
					this.indexCache = { version: 1, pdfs: {} };
					this.indexStamp = null;
					return this.indexCache;
				}
				throw err;
			}
		}
		const { payload, stamp } = await this.readIndexFromDisk();
		this.indexCache = payload;
		this.indexStamp = stamp;
		return this.indexCache;
	}

	private transactIndex<T>(mutate: (data: PdfIndexPayload) => { changed: boolean; result: T }): Promise<T> {
		const run = () =>
			withCrossProcessFileLockAsync(PDF_CACHE_LOCK_NAME, async () => {
				const { payload, stamp } = await this.readIndexFromDisk();
				const { changed, result } = mutate(payload);
				if (changed) {
					await writeTextAtomic(this.getIndexPath(), JSON.stringify(payload, null, 2));
					const st = await fs.promises.stat(this.getIndexPath());
					this.indexStamp = { mtimeMs: st.mtimeMs, size: st.size };
				} else {
					this.indexStamp = stamp;
				}
				this.indexCache = payload;
				return result;
			});
		const chained = this.indexWriteChain.then(run, run);
		this.indexWriteChain = chained.then(() => undefined, () => undefined);
		return chained;
	}

	public getIndexedEntry(vaultPath: string): PdfIndexEntry | null {
		const norm = normalizeVaultPath(vaultPath);
		const entry = this.indexCache.pdfs[norm];
		return entry ? { ...entry } : null;
	}

	/**
	 * O(1) synchronous probe used to decorate internal links `[[paper.pdf]]` with the green
	 * unread-diff dot whenever a previously reviewed PDF has been updated on disk.
	 */
	public hasFastDiskChange(file: TFile): boolean {
		const norm = normalizeVaultPath(file.path);
		const entry = this.indexCache.pdfs[norm];
		if (!entry) return false;
		return entry.lastReadMtimeMs !== file.stat.mtime || entry.lastReadSize !== file.stat.size;
	}

	private buildPythonCandidates(pluginDirAbs: string): PythonCandidate[] {
		const list: PythonCandidate[] = [];
		const venvPy =
			process.platform === "win32"
				? path.join(pluginDirAbs, ".venv", "Scripts", "python.exe")
				: path.join(pluginDirAbs, ".venv", "bin", "python");
		if (process.platform === "win32") {
			list.push({ exe: "python", prefixArgs: [] });
			list.push({ exe: "py", prefixArgs: ["-3"] });
			list.push({ exe: "python3", prefixArgs: [] });
		} else {
			list.push({ exe: "python3", prefixArgs: [] });
			list.push({ exe: "python", prefixArgs: [] });
		}
		if (fs.existsSync(venvPy)) {
			list.push({ exe: venvPy, prefixArgs: [] });
		}
		return list;
	}

	private async resolvePythonWithPyMuPdf(
		pluginDirAbs: string,
		onStatus?: (msg: string) => void
	): Promise<PythonCandidate> {
		if (this.resolvedPython) {
			return this.resolvedPython;
		}
		if (this.pythonResolvePromise) {
			return this.pythonResolvePromise;
		}

		const job = (async (): Promise<PythonCandidate> => {
			const candidates = this.buildPythonCandidates(pluginDirAbs);
			let firstWorkingPython: PythonCandidate | null = null;

			for (const cand of candidates) {
				try {
					const probe = await runCommandCapture(
						cand.exe,
						[...cand.prefixArgs, "-c", "import pymupdf; print(pymupdf.__version__)"],
						12_000
					);
					if (probe.code === 0 && probe.stdout.trim()) {
						this.resolvedPython = cand;
						return cand;
					}
					if (!firstWorkingPython) {
						const ver = await runCommandCapture(
							cand.exe,
							[...cand.prefixArgs, "-c", "import sys; print(sys.executable)"],
							8_000
						);
						if (ver.code === 0 && ver.stdout.trim()) {
							firstWorkingPython = cand;
						}
					}
				} catch {
					// candidate binary not found
				}
			}

			// Fallback: install pymupdf into SlideFlow's managed .venv (if present) or via first working Python
			const venvPy =
				process.platform === "win32"
					? path.join(pluginDirAbs, ".venv", "Scripts", "python.exe")
					: path.join(pluginDirAbs, ".venv", "bin", "python");
			const installerTarget: PythonCandidate | null = fs.existsSync(venvPy)
				? { exe: venvPy, prefixArgs: [] }
				: firstWorkingPython;

			if (!installerTarget) {
				throw new Error(
					"Python 3 introuvable sur ce poste. Installez Python 3 + `pip install pymupdf` pour ouvrir les PDF en slides dans SlideFlow."
				);
			}

			onStatus?.("SlideFlow : installation unique de PyMuPDF pour convertir les PDF en slides…");
			const installArgs = fs.existsSync(venvPy)
				? ["-m", "pip", "install", "--quiet", "pymupdf"]
				: [...installerTarget.prefixArgs, "-m", "pip", "install", "--user", "--quiet", "pymupdf"];
			const installRes = await runCommandCapture(installerTarget.exe, installArgs, 180_000);
			if (installRes.code !== 0) {
				throw new Error(
					`Échec de l'installation de PyMuPDF (code ${installRes.code}) : ${(installRes.stderr || installRes.stdout).trim().slice(0, 300)}`
				);
			}

			const verify = await runCommandCapture(
				installerTarget.exe,
				[...installerTarget.prefixArgs, "-c", "import pymupdf; print(pymupdf.__version__)"],
				12_000
			);
			if (verify.code !== 0) {
				throw new Error(
					`PyMuPDF installé mais import impossible : ${(verify.stderr || verify.stdout).trim().slice(0, 300)}`
				);
			}

			this.resolvedPython = installerTarget;
			return installerTarget;
		})();

		this.pythonResolvePromise = job;
		try {
			return await job;
		} finally {
			if (this.pythonResolvePromise === job) {
				this.pythonResolvePromise = null;
			}
		}
	}

	/**
	 * Converts a PDF file to Markdown (or returns the cached conversion in < 5ms if the exact
	 * SHA-256 bytes were already converted by the current converter version).
	 */
	public async convertOrLoadPdf(
		pdfAbsPath: string,
		pluginDirAbs: string,
		onStatus?: (msg: string) => void
	): Promise<PdfConversionResult> {
		if (!fs.existsSync(pdfAbsPath)) {
			throw new Error(`PDF introuvable sur disque : ${pdfAbsPath}`);
		}

		const sha256 = await computeFileSha256(pdfAbsPath);
		const convPath = path.join(this.getConversionsDir(), `${sha256}.json`);
		const assetsDir = this.getAssetsDir();

		// Fast path: content-addressed cache hit
		try {
			const cached = await readJsonAtomic<Omit<PdfConversionResult, "assetsDir" | "fromCache">>(convPath);
			if (
				cached &&
				cached.data &&
				cached.data.version === PDF_CONVERTER_VERSION &&
				typeof cached.data.markdown === "string" &&
				Array.isArray(cached.data.linePages)
			) {
				return {
					...cached.data,
					sha256,
					assetsDir,
					fromCache: true,
				};
			}
		} catch (err) {
			console.warn(`[SlideFlow PDF Cache] Reconverting corrupted cache entry ${convPath}:`, err);
		}

		const existingInFlight = this.inFlightConversions.get(sha256);
		if (existingInFlight) {
			return existingInFlight;
		}

		const runPromise = (async (): Promise<PdfConversionResult> => {
			onStatus?.(`SlideFlow : conversion de « ${path.basename(pdfAbsPath)} » en slides…`);
			const scriptPath = ensurePdfConverterScript(pluginDirAbs);
			const py = await this.resolvePythonWithPyMuPdf(pluginDirAbs, onStatus);
			fs.mkdirSync(assetsDir, { recursive: true });
			fs.mkdirSync(this.getConversionsDir(), { recursive: true });

			const tmpOut = path.join(
				os.tmpdir(),
				`.sf_pdf_conv_${sha256.slice(0, 12)}_${process.pid}_${Date.now()}.json`
			);
			try {
				const res = await runCommandCapture(
					py.exe,
					[
						...py.prefixArgs,
						scriptPath,
						pdfAbsPath,
						"--assets-dir",
						assetsDir,
						"--output-json",
						tmpOut,
					],
					120_000
				);
				if (res.code !== 0) {
					const detail = (res.stderr || res.stdout || "").trim().slice(0, 400);
					throw new Error(`Conversion PDF échouée (code ${res.code}) : ${detail || "erreur inconnue"}`);
				}
				const rawJson = await fs.promises.readFile(tmpOut, "utf8");
				const parsed = JSON.parse(rawJson);
				if (typeof parsed?.markdown !== "string" || !Array.isArray(parsed?.linePages)) {
					throw new Error("Sortie JSON invalide depuis pdf_to_markdown.py.");
				}
				const record = {
					version: String(parsed.version || PDF_CONVERTER_VERSION),
					sha256,
					title: String(parsed.title || path.basename(pdfAbsPath, path.extname(pdfAbsPath))),
					pageCount: Math.max(1, Number(parsed.pageCount) || 1),
					markdown: parsed.markdown,
					linePages: parsed.linePages.map((n: any) => Math.max(1, Number(n) || 1)),
					assets: Array.isArray(parsed.assets) ? parsed.assets : [],
				};
				await writeTextAtomic(convPath, JSON.stringify(record));
				return {
					...record,
					assetsDir,
					fromCache: false,
				};
			} finally {
				try {
					if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
				} catch {
					// ignore cleanup error
				}
			}
		})();

		this.inFlightConversions.set(sha256, runPromise);
		try {
			return await runPromise;
		} finally {
			if (this.inFlightConversions.get(sha256) === runPromise) {
				this.inFlightConversions.delete(sha256);
			}
		}
	}

	/**
	 * Loads/converts a vault PDF for SlideFlow and reconciles its cached baseline with
	 * `BaselinesStore` (`_agents/unread_baselines.json`):
	 * - If the PDF already has an unread entry in `BaselinesStore`, preserves it (cumulative diffs & seenSlides).
	 * - Else if the PDF was previously read in SlideFlow at an older SHA-256 whose Markdown differs,
	 *   seeds `BaselinesStore` automatically with the last-read Markdown so diffs appear immediately!
	 * - Else records the current snapshot as the initial `lastRead` baseline for future diffs.
	 */
	public async prepareVaultPdf(
		app: App,
		file: TFile,
		pluginDirAbs: string,
		baselinesStore: BaselinesStore,
		onStatus?: (msg: string) => void
	): Promise<PdfConversionResult> {
		const pdfAbsPath = resolveVaultAbsPath(app, file.path);
		if (!pdfAbsPath) {
			throw new Error("La conversion PDF en slides requiert Obsidian Desktop (accès disque requis).");
		}

		const [conv] = await Promise.all([
			this.convertOrLoadPdf(pdfAbsPath, pluginDirAbs, onStatus),
			this.reloadIndex().catch((err) => {
				console.warn("[SlideFlow PDF Cache] Index reload warning:", err);
			}),
		]);

		const normPath = normalizeVaultPath(file.path);
		const existingUnread = baselinesStore.getNoteEntry(normPath);
		if (!existingUnread) {
			const indexed = this.getIndexedEntry(normPath);
			if (
				indexed &&
				indexed.converterVersion === PDF_CONVERTER_VERSION &&
				indexed.lastReadSha256 !== conv.sha256 &&
				indexed.lastReadMarkdown.trim() !== conv.markdown.trim()
			) {
				await baselinesStore.seedBaselineIfAbsent(
					normPath,
					indexed.lastReadMarkdown,
					"pdf-cache",
					`PDF updated (${indexed.lastReadSha256.slice(0, 8)} -> ${conv.sha256.slice(0, 8)})`
				);
			} else {
				// First time opening this PDF (or binary metadata changed with identical Markdown):
				// store clean baseline in local cache so any future edit automatically produces diffs.
				await this.recordPdfValidatedState(file, conv.sha256, conv.markdown);
			}
		}

		return conv;
	}

	/**
	 * Advances the cached last-reviewed PDF snapshot once all unread diffs for `file` have been
	 * validated (or on initial clean read), so already-validated changes never reappear.
	 */
	public recordPdfValidatedState(
		file: TFile,
		sha256: string,
		markdown: string
	): Promise<void> {
		const normPath = normalizeVaultPath(file.path);
		return this.transactIndex<void>((data) => {
			const prev = data.pdfs[normPath];
			if (
				prev &&
				prev.lastReadSha256 === sha256 &&
				prev.lastReadMtimeMs === file.stat.mtime &&
				prev.lastReadSize === file.stat.size &&
				prev.converterVersion === PDF_CONVERTER_VERSION
			) {
				return { changed: false, result: undefined };
			}
			data.pdfs[normPath] = {
				lastReadSha256: sha256,
				lastReadMtimeMs: file.stat.mtime,
				lastReadSize: file.stat.size,
				lastReadMarkdown: markdown,
				lastReadAt: new Date().toISOString(),
				converterVersion: PDF_CONVERTER_VERSION,
			};
			return { changed: true, result: undefined };
		});
	}
}
