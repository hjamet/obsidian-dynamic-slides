/**
 * dreamInboxDriveClient.ts — Standalone, zero-dependency Google Drive API v3 client & OAuth 2.0
 * loopback authenticator for SlideFlow's `Dream_Inbox` Watcher.
 *
 * - Pure TypeScript using `fetch` + Node built-ins (`http`, `crypto`, `zlib`).
 * - Completely decoupled from any other Obsidian plugin in code.
 * - Enforces full `https://www.googleapis.com/auth/drive` scope (Fail-Fast if token only has
 *   `drive.file`, which cannot see or trash Google Docs created externally by Gemini).
 */

import * as crypto from "crypto";
import * as http from "http";
import * as zlib from "zlib";

export const DREAM_INBOX_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";
const GOOGLE_FOLDER_MIME = "application/vnd.google-apps.folder";
const DOCX_MIME =
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const DEFAULT_FETCH_TIMEOUT_MS = 20_000;

export interface DreamInboxDriveConfig {
	clientId: string;
	clientSecret: string;
	refreshToken: string;
	folderName: string;
	folderId?: string;
}

export interface DriveInboxFile {
	id: string;
	name: string;
	mimeType: string;
	modifiedTime: string;
	createdTime?: string;
	size?: string;
	version?: string;
}

export interface LoopbackOAuthResult {
	refreshToken: string;
	accessToken: string;
	scope: string;
}

export interface ActiveOAuthSession {
	authUrl: string;
	redirectUri: string;
	cancel: () => void;
	promise: Promise<LoopbackOAuthResult>;
}

export class DreamInboxAuthError extends Error {
	public readonly fatalAuth = true;
	constructor(message: string) {
		super(message);
		this.name = "DreamInboxAuthError";
	}
}

export class DreamInboxHttpError extends Error {
	public readonly status: number;
	public readonly responseBody: string;
	constructor(message: string, status: number, responseBody: string = "") {
		super(message);
		this.name = "DreamInboxHttpError";
		this.status = status;
		this.responseBody = responseBody;
	}
}

export function hasFullDriveScope(scopeStr: string | null | undefined): boolean {
	if (!scopeStr || typeof scopeStr !== "string") return false;
	const tokens = scopeStr
		.trim()
		.split(/\s+/)
		.map((s) => s.trim())
		.filter(Boolean);
	return tokens.includes(DREAM_INBOX_DRIVE_SCOPE);
}

async function fetchWithBodyTimeout<T>(
	url: string,
	init: RequestInit,
	readBody: (res: Response) => Promise<T>,
	timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS
): Promise<{ status: number; ok: boolean; body: T }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(url, { ...init, signal: controller.signal });
		const body = await readBody(res);
		return { status: res.status, ok: res.ok, body };
	} finally {
		clearTimeout(timer);
	}
}

function base64UrlEncode(buf: Buffer): string {
	return buf
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/g, "");
}

function decodeXmlEntities(text: string): string {
	return text
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
		.replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) =>
			String.fromCodePoint(parseInt(hex, 16))
		);
}

/**
 * Minimal, zero-dependency `.docx` (`word/document.xml`) extractor using ZIP central directory
 * + Node built-in `zlib.inflateRawSync`.
 */
export function extractTextFromDocxBuffer(buf: Buffer): string {
	// Locate End of Central Directory (EOCD) signature 0x06054b50 from end of buffer
	let eocdOffset = -1;
	const minOffset = Math.max(0, buf.length - 65557);
	for (let i = buf.length - 22; i >= minOffset; i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocdOffset = i;
			break;
		}
	}
	if (eocdOffset === -1) {
		throw new Error("Fichier .docx invalide : signature ZIP EOCD introuvable.");
	}

	const totalEntries = buf.readUInt16LE(eocdOffset + 10);
	const cdOffset = buf.readUInt32LE(eocdOffset + 16);

	let offset = cdOffset;
	let documentXml: string | null = null;

	for (let idx = 0; idx < totalEntries; idx++) {
		if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
			break;
		}
		const compressionMethod = buf.readUInt16LE(offset + 10);
		const compressedSize = buf.readUInt32LE(offset + 20);
		const fileNameLen = buf.readUInt16LE(offset + 28);
		const extraLen = buf.readUInt16LE(offset + 30);
		const commentLen = buf.readUInt16LE(offset + 32);
		const localHeaderOffset = buf.readUInt32LE(offset + 42);
		const fileName = buf
			.subarray(offset + 46, offset + 46 + fileNameLen)
			.toString("utf8");

		offset += 46 + fileNameLen + extraLen + commentLen;

		if (fileName !== "word/document.xml") continue;

		if (
			localHeaderOffset + 30 > buf.length ||
			buf.readUInt32LE(localHeaderOffset) !== 0x04034b50
		) {
			throw new Error("En-tête local ZIP invalide pour word/document.xml.");
		}
		const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
		const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
		const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
		const rawSlice = buf.subarray(dataStart, dataStart + compressedSize);

		let xmlBuf: Buffer;
		if (compressionMethod === 0) {
			xmlBuf = rawSlice;
		} else if (compressionMethod === 8) {
			xmlBuf = zlib.inflateRawSync(rawSlice);
		} else {
			throw new Error(`Méthode de compression ZIP non supportée (${compressionMethod}).`);
		}
		documentXml = xmlBuf.toString("utf8");
		break;
	}

	if (!documentXml) {
		throw new Error("word/document.xml introuvable dans l'archive .docx.");
	}

	const paragraphs: string[] = [];
	const paraRegex = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
	const textRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
	let pMatch: RegExpExecArray | null;
	while ((pMatch = paraRegex.exec(documentXml)) !== null) {
		const pBody = pMatch[1];
		const parts: string[] = [];
		let tMatch: RegExpExecArray | null;
		textRegex.lastIndex = 0;
		while ((tMatch = textRegex.exec(pBody)) !== null) {
			parts.push(decodeXmlEntities(tMatch[1]));
		}
		if (parts.length > 0) {
			paragraphs.push(parts.join(""));
		}
	}
	return paragraphs.join("\n").trim();
}

function buildOAuthResponseHtml(success: boolean, message: string): string {
	const accent = success ? "#16a34a" : "#dc2626";
	const title = success
		? "SlideFlow connecté à Google Drive"
		: "Échec de connexion Google Drive";
	return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #1e293b; border: 1px solid #334155; border-top: 4px solid ${accent}; border-radius: 12px; padding: 28px 32px; max-width: 480px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
  h1 { margin: 0 0 12px; font-size: 1.2rem; color: #f8fafc; }
  p { margin: 0; line-height: 1.5; color: #cbd5e1; font-size: 0.95rem; }
</style>
</head>
<body>
  <div class="card">
    <h1>${success ? "✅" : "❌"} ${title}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`;
}

/**
 * Starts a local loopback OAuth 2.0 PKCE flow (`http://127.0.0.1:<ephemeralPort>/oauth2callback`)
 * requesting full Google Drive access (`https://www.googleapis.com/auth/drive`).
 */
export async function startDreamInboxLoopbackOAuth(
	clientId: string,
	clientSecret: string,
	timeoutMs: number = 180_000
): Promise<ActiveOAuthSession> {
	const cleanId = clientId.trim();
	const cleanSecret = clientSecret.trim();
	if (!cleanId || !cleanSecret) {
		throw new DreamInboxAuthError(
			"Renseignez d'abord le Client ID et le Client Secret OAuth dans les réglages SlideFlow."
		);
	}

	const state = base64UrlEncode(crypto.randomBytes(24));
	const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
	const codeChallenge = base64UrlEncode(
		crypto.createHash("sha256").update(codeVerifier).digest()
	);

	let settled = false;
	let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
	let resolvePromise!: (res: LoopbackOAuthResult) => void;
	let rejectPromise!: (err: Error) => void;

	const promise = new Promise<LoopbackOAuthResult>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});

	let redirectUri = "";

	const server = http.createServer(async (req, res) => {
		try {
			const reqUrl = new URL(req.url || "/", redirectUri || "http://127.0.0.1");
			if (reqUrl.pathname !== "/oauth2callback") {
				res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
				res.end("Not found");
				return;
			}

			const returnedState = reqUrl.searchParams.get("state") || "";
			if (returnedState !== state) {
				const msg = "Paramètre OAuth state invalide (requête ignorée).";
				res.writeHead(400, {
					"Content-Type": "text/html; charset=utf-8",
					Connection: "close",
				});
				res.end(buildOAuthResponseHtml(false, msg));
				return;
			}

			const errParam = reqUrl.searchParams.get("error");
			if (errParam) {
				const msg = `Autorisation refusée par Google (${errParam}).`;
				res.writeHead(400, {
					"Content-Type": "text/html; charset=utf-8",
					Connection: "close",
				});
				res.end(buildOAuthResponseHtml(false, msg));
				finishError(new DreamInboxAuthError(msg));
				return;
			}

			const code = reqUrl.searchParams.get("code") || "";
			if (!code) {
				const msg = "Paramètre OAuth code manquant.";
				res.writeHead(400, {
					"Content-Type": "text/html; charset=utf-8",
					Connection: "close",
				});
				res.end(buildOAuthResponseHtml(false, msg));
				finishError(new DreamInboxAuthError(msg));
				return;
			}

			const tokenBody = new URLSearchParams({
				code,
				client_id: cleanId,
				client_secret: cleanSecret,
				redirect_uri: redirectUri,
				code_verifier: codeVerifier,
				grant_type: "authorization_code",
			});

			const { ok: tokenOk, status: tokenStatus, body: tokenText } = await fetchWithBodyTimeout(
				GOOGLE_TOKEN_ENDPOINT,
				{
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: tokenBody.toString(),
				},
				(res) => res.text()
			);
			if (!tokenOk) {
				const msg = `Échec échange du jeton OAuth (HTTP ${tokenStatus}) : ${tokenText.slice(0, 220)}`;
				res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
				res.end(buildOAuthResponseHtml(false, msg));
				finishError(new DreamInboxAuthError(msg));
				return;
			}

			const tokenJson = JSON.parse(tokenText);
			const refreshToken = String(tokenJson.refresh_token || "").trim();
			const accessToken = String(tokenJson.access_token || "").trim();
			const scope = String(tokenJson.scope || "").trim();

			if (!refreshToken) {
				const msg =
					"Aucun refresh_token retourné par Google. Révoquez l'accès précédent ou relancez le consentement.";
				res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
				res.end(buildOAuthResponseHtml(false, msg));
				finishError(new DreamInboxAuthError(msg));
				return;
			}

			if (!hasFullDriveScope(scope)) {
				const msg = `Scope Google Drive insuffisant (« ${scope || "vide"} »). Le scope complet ${DREAM_INBOX_DRIVE_SCOPE} est requis pour lire et vider Dream_Inbox.`;
				res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
				res.end(buildOAuthResponseHtml(false, msg));
				finishError(new DreamInboxAuthError(msg));
				return;
			}

			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(
				buildOAuthResponseHtml(
					true,
					"Autorisation complète Google Drive enregistrée dans SlideFlow. Vous pouvez fermer cet onglet et revenir dans Obsidian."
				)
			);
			finishSuccess({ refreshToken, accessToken, scope });
		} catch (err: any) {
			const msg = err?.message || String(err);
			try {
				res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
				res.end(buildOAuthResponseHtml(false, msg));
			} catch {
				// ignore socket already closed
			}
			finishError(err instanceof Error ? err : new Error(msg));
		}
	});

	const cleanup = () => {
		if (timeoutHandle !== null) {
			clearTimeout(timeoutHandle);
			timeoutHandle = null;
		}
		try {
			(server as any).closeAllConnections?.();
			server.close();
		} catch {
			// ignore
		}
	};

	const finishSuccess = (result: LoopbackOAuthResult) => {
		if (settled) return;
		settled = true;
		cleanup();
		resolvePromise(result);
	};

	const finishError = (err: Error) => {
		if (settled) return;
		settled = true;
		cleanup();
		rejectPromise(err);
	};

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.removeListener("error", reject);
			resolve();
		});
	});

	const addr = server.address();
	if (!addr || typeof addr === "string") {
		cleanup();
		throw new Error("Impossible d'ouvrir le serveur loopback OAuth sur 127.0.0.1.");
	}

	redirectUri = `http://127.0.0.1:${addr.port}/oauth2callback`;

	const authParams = new URLSearchParams({
		client_id: cleanId,
		redirect_uri: redirectUri,
		response_type: "code",
		scope: DREAM_INBOX_DRIVE_SCOPE,
		access_type: "offline",
		prompt: "consent",
		state,
		code_challenge: codeChallenge,
		code_challenge_method: "S256",
	});
	const authUrl = `${GOOGLE_AUTH_ENDPOINT}?${authParams.toString()}`;

	timeoutHandle = setTimeout(() => {
		finishError(
			new DreamInboxAuthError(
				"Délai d'authentification Google Drive dépassé (3 min). Relancez la connexion."
			)
		);
	}, timeoutMs);

	return {
		authUrl,
		redirectUri,
		cancel: () => {
			finishError(new DreamInboxAuthError("Connexion Google Drive annulée."));
		},
		promise,
	};
}

export class DreamInboxDriveClient {
	private config: DreamInboxDriveConfig;
	private accessToken: string | null = null;
	private accessTokenExpiresAtMs: number = 0;
	private grantedScope: string | null = null;
	private resolvedFolderId: string | null = null;
	private refreshInFlight: Promise<string> | null = null;

	constructor(config: DreamInboxDriveConfig) {
		this.config = { ...config };
		this.resolvedFolderId = config.folderId?.trim() || null;
	}

	public updateConfig(next: DreamInboxDriveConfig): void {
		const authChanged =
			next.clientId.trim() !== this.config.clientId.trim() ||
			next.clientSecret.trim() !== this.config.clientSecret.trim() ||
			next.refreshToken.trim() !== this.config.refreshToken.trim();
		const folderChanged =
			next.folderName.trim() !== this.config.folderName.trim() ||
			(next.folderId || "").trim() !== (this.config.folderId || "").trim();

		this.config = { ...next };

		if (authChanged) {
			this.accessToken = null;
			this.accessTokenExpiresAtMs = 0;
			this.grantedScope = null;
			this.refreshInFlight = null;
		}
		if (folderChanged) {
			this.resolvedFolderId = next.folderId?.trim() || null;
		}
	}

	public isConfigured(): boolean {
		return Boolean(
			this.config.clientId?.trim() &&
				this.config.clientSecret?.trim() &&
				this.config.refreshToken?.trim()
		);
	}

	public getCachedFolderId(): string | null {
		return this.resolvedFolderId;
	}

	public getGrantedScope(): string | null {
		return this.grantedScope;
	}

	public resetCache(): void {
		this.accessToken = null;
		this.accessTokenExpiresAtMs = 0;
		this.resolvedFolderId = this.config.folderId?.trim() || null;
	}

	public async ensureAccessToken(forceRefresh: boolean = false): Promise<string> {
		if (!this.isConfigured()) {
			throw new DreamInboxAuthError(
				"Google Drive non configuré : renseignez Client ID/Secret et connectez votre compte dans les réglages SlideFlow."
			);
		}
		if (
			!forceRefresh &&
			this.accessToken &&
			Date.now() < this.accessTokenExpiresAtMs - 120_000
		) {
			return this.accessToken;
		}
		if (this.refreshInFlight) {
			return this.refreshInFlight;
		}

		this.refreshInFlight = (async () => {
			try {
				const body = new URLSearchParams({
					client_id: this.config.clientId.trim(),
					client_secret: this.config.clientSecret.trim(),
					refresh_token: this.config.refreshToken.trim(),
					grant_type: "refresh_token",
				});
				const { ok, status, body: text } = await fetchWithBodyTimeout(
					GOOGLE_TOKEN_ENDPOINT,
					{
						method: "POST",
						headers: { "Content-Type": "application/x-www-form-urlencoded" },
						body: body.toString(),
					},
					(res) => res.text()
				);
				if (!ok) {
					let errCode = "";
					try {
						const j = JSON.parse(text);
						errCode = String(j?.error || "");
					} catch {
						// non-JSON
					}
					if (status === 400 || status === 401 || errCode === "invalid_grant") {
						throw new DreamInboxAuthError(
							`Jeton OAuth Google Drive invalide ou expiré (${errCode || `HTTP ${status}`}) — reconnectez Google Drive dans les réglages SlideFlow.`
						);
					}
					throw new DreamInboxHttpError(
						`Échec rafraîchissement jeton Google Drive (HTTP ${status})`,
						status,
						text
					);
				}

				const data = JSON.parse(text);
				const token = String(data.access_token || "").trim();
				if (!token) {
					throw new DreamInboxAuthError(
						"Réponse OAuth Google invalide : access_token absent."
					);
				}
				const scope = typeof data.scope === "string" ? data.scope.trim() : "";
				if (scope) {
					this.grantedScope = scope;
					if (!hasFullDriveScope(scope)) {
						throw new DreamInboxAuthError(
							`Scope OAuth insuffisant (${scope}) : reconnectez Google Drive pour accorder le scope complet ${DREAM_INBOX_DRIVE_SCOPE}.`
						);
					}
				}
				const expiresInSec = Number(data.expires_in) || 3600;
				this.accessToken = token;
				this.accessTokenExpiresAtMs = Date.now() + expiresInSec * 1000;
				return token;
			} finally {
				this.refreshInFlight = null;
			}
		})();

		return this.refreshInFlight;
	}

	private async driveFetchWithReader<T>(
		url: string,
		init: RequestInit,
		readBody: (res: Response) => Promise<T>,
		retryOn401: boolean = true
	): Promise<{ status: number; ok: boolean; body: T }> {
		const token = await this.ensureAccessToken(false);
		const headers = new Headers(init.headers || {});
		headers.set("Authorization", `Bearer ${token}`);

		const res = await fetchWithBodyTimeout(url, { ...init, headers }, readBody);
		if (res.status === 401 && retryOn401) {
			const freshToken = await this.ensureAccessToken(true);
			const retryHeaders = new Headers(init.headers || {});
			retryHeaders.set("Authorization", `Bearer ${freshToken}`);
			return fetchWithBodyTimeout(url, { ...init, headers: retryHeaders }, readBody);
		}
		return res;
	}

	private async driveFetchText(
		url: string,
		init: RequestInit = {},
		retryOn401: boolean = true
	): Promise<{ status: number; ok: boolean; text: string }> {
		const res = await this.driveFetchWithReader(url, init, (r) => r.text(), retryOn401);
		return { status: res.status, ok: res.ok, text: res.body };
	}

	public async resolveFolderId(forceRefresh: boolean = false): Promise<string> {
		if (!forceRefresh && this.resolvedFolderId) {
			return this.resolvedFolderId;
		}
		const explicitId = this.config.folderId?.trim();
		if (!forceRefresh && explicitId) {
			this.resolvedFolderId = explicitId;
			return explicitId;
		}

		const folderName = (this.config.folderName || "Dream_Inbox").trim();
		if (!folderName) {
			throw new Error("Nom du dossier Google Drive (Dream_Inbox) non renseigné.");
		}
		const escapedName = folderName.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
		const params = new URLSearchParams({
			q: `name = '${escapedName}' and mimeType = '${GOOGLE_FOLDER_MIME}' and 'root' in parents and trashed = false`,
			fields: "files(id,name)",
			pageSize: "10",
			supportsAllDrives: "true",
			includeItemsFromAllDrives: "true",
		});

		const { ok, status, text } = await this.driveFetchText(`${DRIVE_API_BASE}/files?${params.toString()}`, {
			method: "GET",
		});
		if (!ok) {
			if (status === 401 || status === 403) {
				throw new DreamInboxAuthError(
					`Accès Google Drive refusé (HTTP ${status}) : vérifiez l'autorisation OAuth.`
				);
			}
			throw new DreamInboxHttpError(
				`Erreur recherche dossier ${folderName} (HTTP ${status})`,
				status,
				text
			);
		}

		const data = JSON.parse(text);
		const files = Array.isArray(data?.files) ? data.files : [];
		if (files.length === 0 || !files[0]?.id) {
			throw new Error(
				`Dossier Google Drive « ${folderName} » introuvable à la racine (vérifiez son nom ou le scope complet drive).`
			);
		}

		this.resolvedFolderId = String(files[0].id);
		return this.resolvedFolderId;
	}

	public async listInboxFiles(): Promise<{ folderId: string; files: DriveInboxFile[] }> {
		const folderId = await this.resolveFolderId(false);
		const params = new URLSearchParams({
			q: `'${folderId}' in parents and trashed = false and mimeType != '${GOOGLE_FOLDER_MIME}'`,
			fields: "files(id,name,mimeType,modifiedTime,createdTime,size,version)",
			orderBy: "createdTime asc",
			pageSize: "50",
			supportsAllDrives: "true",
			includeItemsFromAllDrives: "true",
		});

		const { ok, status, text } = await this.driveFetchText(`${DRIVE_API_BASE}/files?${params.toString()}`, {
			method: "GET",
		});
		if (status === 404 && !this.config.folderId?.trim()) {
			// Folder ID cache went stale — clear and re-resolve once
			this.resolvedFolderId = null;
			const freshFolderId = await this.resolveFolderId(true);
			const retryParams = new URLSearchParams({
				q: `'${freshFolderId}' in parents and trashed = false and mimeType != '${GOOGLE_FOLDER_MIME}'`,
				fields: "files(id,name,mimeType,modifiedTime,createdTime,size,version)",
				orderBy: "createdTime asc",
				pageSize: "50",
				supportsAllDrives: "true",
				includeItemsFromAllDrives: "true",
			});
			const retryRes = await this.driveFetchText(
				`${DRIVE_API_BASE}/files?${retryParams.toString()}`,
				{ method: "GET" }
			);
			if (!retryRes.ok) {
				throw new DreamInboxHttpError(
					`Erreur listing Dream_Inbox (HTTP ${retryRes.status})`,
					retryRes.status,
					retryRes.text
				);
			}
			const retryData = JSON.parse(retryRes.text);
			return {
				folderId: freshFolderId,
				files: Array.isArray(retryData?.files) ? retryData.files : [],
			};
		}

		if (!ok) {
			if (status === 401) {
				throw new DreamInboxAuthError(
					"Session OAuth Google Drive expirée (HTTP 401) — reconnectez Google Drive."
				);
			}
			throw new DreamInboxHttpError(
				`Erreur listing Dream_Inbox (HTTP ${status})`,
				status,
				text
			);
		}

		const data = JSON.parse(text);
		return {
			folderId,
			files: Array.isArray(data?.files) ? data.files : [],
		};
	}

	public async downloadFileText(file: DriveInboxFile): Promise<string> {
		const id = encodeURIComponent(file.id);

		if (file.mimeType === GOOGLE_DOC_MIME) {
			const { ok, status, text } = await this.driveFetchText(
				`${DRIVE_API_BASE}/files/${id}/export?mimeType=text%2Fplain`,
				{ method: "GET" }
			);
			if (!ok) {
				throw new DreamInboxHttpError(
					`Échec export texte Google Doc « ${file.name} » (HTTP ${status})`,
					status,
					text
				);
			}
			return text.replace(/^\uFEFF/, "").trim();
		}

		const mediaRes = await this.driveFetchWithReader<ArrayBuffer | string>(
			`${DRIVE_API_BASE}/files/${id}?alt=media&supportsAllDrives=true`,
			{ method: "GET" },
			async (r) => (r.ok ? await r.arrayBuffer() : await r.text())
		);
		if (!mediaRes.ok) {
			const errText = typeof mediaRes.body === "string" ? mediaRes.body : "";
			throw new DreamInboxHttpError(
				`Échec téléchargement « ${file.name} » (HTTP ${mediaRes.status})`,
				mediaRes.status,
				errText
			);
		}

		const buf = Buffer.from(mediaRes.body as ArrayBuffer);
		const isDocx =
			file.mimeType === DOCX_MIME ||
			/\.docx$/i.test(file.name) ||
			(buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04);

		if (isDocx) {
			return extractTextFromDocxBuffer(buf);
		}
		return buf.toString("utf8").replace(/^\uFEFF/, "").trim();
	}

	/**
	 * Moves a file to the Google Drive trash and strictly verifies `trashed === true`
	 * before returning (Fail-Fast guarantee against duplicate agent runs).
	 */
	public async trashFile(fileId: string): Promise<void> {
		const id = encodeURIComponent(fileId);
		const { ok, status, text } = await this.driveFetchText(
			`${DRIVE_API_BASE}/files/${id}?supportsAllDrives=true&fields=id,trashed`,
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ trashed: true }),
			}
		);
		if (!ok) {
			if (status === 401 || status === 403) {
				throw new DreamInboxAuthError(
					`Impossible de mettre le fichier à la corbeille Drive (HTTP ${status}) : vérifiez le scope complet drive.`
				);
			}
			throw new DreamInboxHttpError(
				`Échec mise à la corbeille Google Drive pour ${fileId} (HTTP ${status})`,
				status,
				text
			);
		}

		let parsed: any = null;
		try {
			parsed = text ? JSON.parse(text) : null;
		} catch {
			parsed = null;
		}
		if (!parsed || parsed.trashed !== true) {
			throw new Error(
				`Mise à la corbeille Google Drive non confirmée pour ${fileId} (réponse inattendue).`
			);
		}
	}
}
