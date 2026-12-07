/**
 * BaselinesStore — Solution B (« Dirty-Only » Single File: `_agents/unread_baselines.json`).
 *
 * - 0 byte stored for any clean/read note or sub-note.
 * - Tracks per-slide read state (`seenSlides`) when a slide is consulted > 1 second,
 *   so diffs disappear on the NEXT opening while staying visible in the current session.
 * - Automatically purges the entire note entry (0 byte) once all dirty slides of that note
 *   have been viewed > 1 second.
 * - Concurrency (v2.19.2): every read-modify-write runs under the OS-wide lock
 *   `os.tmpdir()/slideflow_unread_baselines.lock` shared with the Python hook
 *   `unread_baseline_hook.py`, and the file is replaced atomically (fsynced temp + rename).
 */

import { App } from "obsidian";
import { hashText, SeenSlideRecord } from "./diffEngine";
import {
	removeSectionInBaselineMarkdown,
	replaceArchivedSectionInBaselineMarkdown,
} from "./slideArchiver";
import {
	FileStamp,
	readVaultJsonAtomic,
	resolveVaultAbsPath,
	statVaultFile,
	UNREAD_BASELINES_LOCK_NAME,
	withCrossProcessFileLockAsync,
	writeVaultTextAtomic,
} from "./atomicJsonStore";

export const UNREAD_BASELINES_PATH = "_agents/unread_baselines.json";

export interface UnreadBaselineEntry {
	baseline: string;
	updatedAt: string;
	updatedBy?: string;
	summary?: string;
	seenSlides?: Record<string, SeenSlideRecord>;
	seenDiffUnits?: Record<string, string[]>;
}

export interface UnreadBaselinesPayload {
	version: number;
	notes: Record<string, UnreadBaselineEntry>;
}

export function normalizeVaultPath(p: string): string {
	return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

export interface LineReplacementSpec {
	before: string;
	after: string;
	lineIndex?: number;
}

/**
 * Applies exact line replacements to `raw` (preserving CRLF vs LF). When `rep.before`
 * appears multiple times and `rep.lineIndex` is provided, picks the occurrence closest
 * to `rep.lineIndex` so an identical line in another section is never modified by mistake.
 */
export function applyLineReplacementsToText(
	raw: string,
	replacements: LineReplacementSpec[]
): { text: string; changed: boolean } {
	if (!raw || replacements.length === 0) {
		return { text: raw, changed: false };
	}
	const hasCrlf = raw.includes("\r\n");
	const eol = hasCrlf ? "\r\n" : "\n";
	const lines = raw.replace(/\r\n/g, "\n").split("\n");
	let changed = false;

	for (const rep of replacements) {
		if (rep.before === rep.after) continue;
		let chosenIdx = -1;
		if (typeof rep.lineIndex === "number" && rep.lineIndex >= 0) {
			let bestDist = Infinity;
			for (let i = 0; i < lines.length; i++) {
				if (lines[i] === rep.before) {
					const dist = Math.abs(i - rep.lineIndex);
					if (dist < bestDist) {
						bestDist = dist;
						chosenIdx = i;
						if (dist === 0) break;
					}
				}
			}
		} else {
			chosenIdx = lines.indexOf(rep.before);
		}
		if (chosenIdx !== -1) {
			lines[chosenIdx] = rep.after;
			changed = true;
		}
	}

	return { text: changed ? lines.join(eol) : raw, changed };
}

export class BaselinesStore {
	private app: App;
	private cache: UnreadBaselinesPayload = { version: 1, notes: {} };
	/** `(mtimeMs, size)` of the on-disk file matching `cache` (null = file absent / never read). */
	private cacheStamp: FileStamp | null = null;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(app: App) {
		this.app = app;
	}

	private async readFromDisk(): Promise<{ payload: UnreadBaselinesPayload; stamp: FileStamp | null }> {
		const res = await readVaultJsonAtomic<UnreadBaselinesPayload>(this.app, UNREAD_BASELINES_PATH);
		if (!res) return { payload: { version: 1, notes: {} }, stamp: null };
		const parsed = res.data;
		if (!parsed || typeof parsed !== "object" || typeof parsed.notes !== "object" || parsed.notes === null) {
			throw new Error(`Format invalide dans ${UNREAD_BASELINES_PATH}: objet { notes } attendu.`);
		}
		return {
			payload: { version: parsed.version || 1, notes: parsed.notes },
			stamp: { mtimeMs: res.mtimeMs, size: res.size },
		};
	}

	/**
	 * Refreshes the in-memory cache. Skips re-parsing (~2 MB) when the on-disk `(mtimeMs, size)`
	 * is unchanged since the last read, unless `forceDisk` is set.
	 */
	public async reload(forceDisk: boolean = false): Promise<UnreadBaselinesPayload> {
		if (!forceDisk) {
			const st = await statVaultFile(this.app, UNREAD_BASELINES_PATH);
			if (st === null) {
				this.cache = { version: 1, notes: {} };
				this.cacheStamp = null;
				return this.cache;
			}
			if (this.cacheStamp && st.mtimeMs === this.cacheStamp.mtimeMs && st.size === this.cacheStamp.size) {
				return this.cache;
			}
		}
		const { payload, stamp } = await this.readFromDisk();
		this.cache = payload;
		this.cacheStamp = stamp;
		return this.cache;
	}

	public hasUnreadBaseline(notePath: string): boolean {
		const norm = normalizeVaultPath(notePath);
		return Object.prototype.hasOwnProperty.call(this.cache.notes, norm);
	}

	public getNoteEntry(notePath: string): UnreadBaselineEntry | null {
		const norm = normalizeVaultPath(notePath);
		const entry = this.cache.notes[norm];
		if (!entry) return null;
		const clonedUnits: Record<string, string[]> = {};
		if (entry.seenDiffUnits) {
			for (const [k, arr] of Object.entries(entry.seenDiffUnits)) {
				if (Array.isArray(arr) && arr.length > 0) {
					clonedUnits[k] = [...arr];
				}
			}
		}
		return {
			...entry,
			seenSlides: { ...(entry.seenSlides || {}) },
			seenDiffUnits: clonedUnits,
		};
	}

	public getUnreadPaths(): string[] {
		return Object.keys(this.cache.notes);
	}

	/**
	 * Full cross-process transaction: lock -> fresh disk read -> mutate -> atomic write (only if
	 * `changed`) -> cache refresh. Serialized in-process by `writeChain`, inter-process by the lock.
	 */
	private transact<T>(mutate: (data: UnreadBaselinesPayload) => { changed: boolean; result: T }): Promise<T> {
		const useOsLock = resolveVaultAbsPath(this.app, UNREAD_BASELINES_PATH) !== null;
		const run = () =>
			withCrossProcessFileLockAsync(
				UNREAD_BASELINES_LOCK_NAME,
				async () => {
					const { payload, stamp } = await this.readFromDisk();
					const { changed, result } = mutate(payload);
					if (changed) {
						await writeVaultTextAtomic(this.app, UNREAD_BASELINES_PATH, JSON.stringify(payload, null, 2));
						this.cacheStamp = await statVaultFile(this.app, UNREAD_BASELINES_PATH);
					} else {
						this.cacheStamp = stamp;
					}
					this.cache = payload;
					return result;
				},
				{ enabled: useOsLock }
			);
		const chained = this.writeChain.then(run, run);
		this.writeChain = chained.then(() => undefined, () => undefined);
		return chained;
	}

	/**
	 * Marks one or more slide keys as seen for future openings in a single atomic write.
	 * If ALL dirty slides of this note have now been seen at their current hashes,
	 * purges the entire note entry from `_agents/unread_baselines.json` (0 byte).
	 */
	public markSlidesSeen(
		notePath: string,
		items: Array<{ slideKey: string; text: string }>,
		allDirtySlideKeys: string[],
		currentHashesByKey: Record<string, string>,
		deletedSectionsHash?: string | null
	): Promise<{ purgedNote: boolean }> {
		const norm = normalizeVaultPath(notePath);
		return this.transact<{ purgedNote: boolean }>((data) => {
			const entry = data.notes[norm];
			if (!entry) {
				return { changed: false, result: { purgedNote: true } };
			}
			let changed = false;
			const seen = entry.seenSlides || {};
			const nowIso = new Date().toISOString();
			const upsert = (key: string, hash: string, text: string) => {
				const prev = seen[key];
				if (prev && prev.hash === hash && prev.text === text) return;
				seen[key] = { hash, text, seenAt: nowIso };
				changed = true;
			};

			for (const item of items) {
				upsert(item.slideKey, currentHashesByKey[item.slideKey] || hashText(item.text), item.text);
				if (entry.seenDiffUnits && Object.prototype.hasOwnProperty.call(entry.seenDiffUnits, item.slideKey)) {
					delete entry.seenDiffUnits[item.slideKey];
					if (Object.keys(entry.seenDiffUnits).length === 0) {
						delete entry.seenDiffUnits;
					}
					changed = true;
				}
			}
			if (deletedSectionsHash) {
				upsert("__deleted__", deletedSectionsHash, "");
			}
			if (changed) entry.seenSlides = seen;

			// Check if every dirty slide of this note has now been seen with matching hash
			const allSeen = allDirtySlideKeys.every((k) => {
				const rec = seen[k];
				return Boolean(rec && rec.hash === currentHashesByKey[k]);
			});

			if (allSeen) {
				delete data.notes[norm];
				return { changed: true, result: { purgedNote: true } };
			}
			return { changed, result: { purgedNote: false } };
		});
	}

	/**
	 * Marks individual diff units (paragraphs / list items / blocks / headings) as read
	 * on a slide after navigating to them via ArrowUp / ArrowDown.
	 * When `opts.slideCompleted` is true, promotes the slide to `seenSlides` (clearing its
	 * partial `seenDiffUnits` entry) and purges the entire note from `_agents/unread_baselines.json`
	 * once every dirty slide of the note has been seen.
	 */
	public markDiffUnitsSeen(
		notePath: string,
		slideKey: string,
		unitIds: string[],
		opts: {
			slideCompleted: boolean;
			slideOwnMarkdown: string;
			slideHash: string;
			allDirtySlideKeys: string[];
			currentHashesByKey: Record<string, string>;
		}
	): Promise<{ purgedNote: boolean }> {
		const norm = normalizeVaultPath(notePath);
		return this.transact<{ purgedNote: boolean }>((data) => {
			const entry = data.notes[norm];
			if (!entry) {
				return { changed: false, result: { purgedNote: true } };
			}

			let changed = false;
			const nowIso = new Date().toISOString();

			if (opts.slideCompleted) {
				const seen = entry.seenSlides || {};
				const prev = seen[slideKey];
				if (!prev || prev.hash !== opts.slideHash || prev.text !== opts.slideOwnMarkdown) {
					seen[slideKey] = {
						hash: opts.slideHash,
						text: opts.slideOwnMarkdown,
						seenAt: nowIso,
					};
					entry.seenSlides = seen;
					changed = true;
				}
				if (entry.seenDiffUnits && Object.prototype.hasOwnProperty.call(entry.seenDiffUnits, slideKey)) {
					delete entry.seenDiffUnits[slideKey];
					if (Object.keys(entry.seenDiffUnits).length === 0) {
						delete entry.seenDiffUnits;
					}
					changed = true;
				}

				const allSeen = opts.allDirtySlideKeys.every((k) => {
					const rec = seen[k];
					return Boolean(rec && rec.hash === opts.currentHashesByKey[k]);
				});
				if (allSeen) {
					delete data.notes[norm];
					return { changed: true, result: { purgedNote: true } };
				}
				return { changed, result: { purgedNote: false } };
			}

			if (unitIds.length === 0) {
				return { changed: false, result: { purgedNote: false } };
			}

			const unitsMap = entry.seenDiffUnits || {};
			const existing = new Set<string>(Array.isArray(unitsMap[slideKey]) ? unitsMap[slideKey] : []);
			const beforeSize = existing.size;
			for (const u of unitIds) {
				if (u) existing.add(u);
			}
			if (existing.size !== beforeSize) {
				unitsMap[slideKey] = Array.from(existing);
				entry.seenDiffUnits = unitsMap;
				changed = true;
			}
			return { changed, result: { purgedNote: false } };
		});
	}

	/**
	 * Marks one slide as seen for future openings.
	 */
	public markSlideSeen(
		notePath: string,
		slideKey: string,
		slideOwnMarkdown: string,
		allDirtySlideKeys: string[],
		currentHashesByKey: Record<string, string>,
		deletedSectionsHash?: string | null
	): Promise<{ purgedNote: boolean }> {
		return this.markSlidesSeen(
			notePath,
			[{ slideKey, text: slideOwnMarkdown }],
			allDirtySlideKeys,
			currentHashesByKey,
			deletedSectionsHash
		);
	}

	public markEntireNoteRead(notePath: string): Promise<boolean> {
		const norm = normalizeVaultPath(notePath);
		return this.transact<boolean>((data) => {
			if (!data.notes[norm]) {
				return { changed: false, result: false };
			}
			delete data.notes[norm];
			return { changed: true, result: true };
		});
	}

	/**
	 * Atomically seeds an unread baseline entry for `notePath` ONLY when none already exists
	 * (preserves cumulative diffs and `seenSlides` if already dirty). Used by SlideFlow's
	 * cached PDF diff lifecycle when a previously reviewed PDF changes on disk.
	 */
	public seedBaselineIfAbsent(
		notePath: string,
		baselineMarkdown: string,
		updatedBy: string = "pdf-cache",
		summary: string = "PDF modified since last SlideFlow review"
	): Promise<boolean> {
		const norm = normalizeVaultPath(notePath);
		return this.transact<boolean>((data) => {
			if (Object.prototype.hasOwnProperty.call(data.notes, norm)) {
				return { changed: false, result: false };
			}
			data.notes[norm] = {
				baseline: baselineMarkdown,
				updatedAt: new Date().toISOString(),
				updatedBy,
				summary,
				seenSlides: {},
			};
			return { changed: true, result: true };
		});
	}

	/**
	 * Mirrors an explicit user-triggered persistent Markdown highlight (`H` -> `==...==`) into an
	 * existing unread baseline (and matching `seenSlides`) when the pre-toggle lines existed
	 * verbatim in the baseline, preventing Henri's own highlight from spawning a fake unread diff.
	 */
	public syncLineReplacementsInBaseline(
		notePath: string,
		replacements: LineReplacementSpec[]
	): Promise<boolean> {
		const norm = normalizeVaultPath(notePath);
		if (replacements.length === 0) return Promise.resolve(false);
		return this.transact<boolean>((data) => {
			const entry = data.notes[norm];
			if (!entry) return { changed: false, result: false };

			let anyChanged = false;
			const baseRes = applyLineReplacementsToText(entry.baseline, replacements);
			if (baseRes.changed) {
				entry.baseline = baseRes.text;
				anyChanged = true;
			}
			if (entry.seenSlides) {
				const seenReps = replacements.map(({ before, after }) => ({ before, after }));
				for (const key of Object.keys(entry.seenSlides)) {
					const rec = entry.seenSlides[key];
					if (rec && typeof rec.text === "string" && rec.text.length > 0) {
						const seenRes = applyLineReplacementsToText(rec.text, seenReps);
						if (seenRes.changed) {
							rec.text = seenRes.text;
							rec.hash = hashText(seenRes.text);
							anyChanged = true;
						}
					}
				}
			}
			return { changed: anyChanged, result: anyChanged };
		});
	}

	/**
	 * Atomically keeps `_agents/unread_baselines.json` clean after Henri archives a slide (`A`):
	 * 1. Immediately ensures the newly created sub-note has NO unread baseline entry (validated on creation).
	 * 2. If the parent note currently has an unread baseline, mirrors the archived heading replacement
	 *    into its baseline and marks the archived heading (plus any moved/deleted child keys) as seen
	 *    so archiving never spawns fake red `<del>` diffs or virtual deleted child slides.
	 */
	public syncArchivedSlideInBaselines(
		parentNotePath: string,
		subnotePath: string,
		opts: {
			candidateHeadings: Array<{ level: number; title: string }>;
			archivedHeadingLine: string;
			archivedSlideKey?: string | null;
			archivedSlideOwnMarkdown?: string | null;
			movedChildSlideKeys?: string[];
			deletedChildItems?: Array<{ slideKey: string; hash: string }>;
		}
	): Promise<boolean> {
		const normParent = normalizeVaultPath(parentNotePath);
		const normSub = normalizeVaultPath(subnotePath);
		return this.transact<boolean>((data) => {
			let anyChanged = false;

			if (Object.prototype.hasOwnProperty.call(data.notes, normSub)) {
				delete data.notes[normSub];
				anyChanged = true;
			}

			const entry = data.notes[normParent];
			if (!entry) {
				return { changed: anyChanged, result: anyChanged };
			}

			const baseRes = replaceArchivedSectionInBaselineMarkdown(
				entry.baseline,
				opts.candidateHeadings,
				opts.archivedHeadingLine
			);
			if (baseRes.changed) {
				entry.baseline = baseRes.text;
				anyChanged = true;
			}

			const seen = entry.seenSlides || {};
			let seenChanged = false;
			const nowIso = new Date().toISOString();

			if (opts.movedChildSlideKeys && opts.movedChildSlideKeys.length > 0) {
				for (const key of opts.movedChildSlideKeys) {
					if (Object.prototype.hasOwnProperty.call(seen, key)) {
						delete seen[key];
						seenChanged = true;
					}
					if (entry.seenDiffUnits && Object.prototype.hasOwnProperty.call(entry.seenDiffUnits, key)) {
						delete entry.seenDiffUnits[key];
						anyChanged = true;
					}
				}
			}

			if (opts.archivedSlideKey) {
				if (
					entry.seenDiffUnits &&
					Object.prototype.hasOwnProperty.call(entry.seenDiffUnits, opts.archivedSlideKey)
				) {
					delete entry.seenDiffUnits[opts.archivedSlideKey];
					anyChanged = true;
				}
				const seenText = (opts.archivedSlideOwnMarkdown || opts.archivedHeadingLine)
					.replace(/\r\n/g, "\n")
					.trim();
				const archivedHash = hashText(seenText);
				const prev = seen[opts.archivedSlideKey];
				if (!prev || prev.hash !== archivedHash || prev.text !== seenText) {
					seen[opts.archivedSlideKey] = {
						hash: archivedHash,
						text: seenText,
						seenAt: nowIso,
					};
					seenChanged = true;
				}
			}

			if (opts.deletedChildItems && opts.deletedChildItems.length > 0) {
				for (const del of opts.deletedChildItems) {
					const prev = seen[del.slideKey];
					if (!prev || prev.hash !== del.hash) {
						seen[del.slideKey] = {
							hash: del.hash,
							text: "",
							seenAt: nowIso,
						};
						seenChanged = true;
					}
				}
			}

			if (seenChanged) {
				entry.seenSlides = seen;
				anyChanged = true;
			}

			return { changed: anyChanged, result: anyChanged };
		});
	}

	/**
	 * Atomically keeps `_agents/unread_baselines.json` clean after Henri deletes a slide (`S`):
	 * mirrors the section removal into the note's unread baseline (if present), removes stale
	 * `seenSlides` entries for the deleted slide and its descendants, marks any already-deleted
	 * virtual/inline child items as seen, and purges the baseline entry entirely if the updated
	 * note now matches the baseline byte-for-byte.
	 */
	public syncDeletedSlideInBaselines(
		notePath: string,
		opts: {
			candidateHeadings: Array<{ level: number; title: string }>;
			updatedMarkdown: string;
			deletedSlideKeys?: string[];
			deletedChildItems?: Array<{ slideKey: string; hash: string }>;
		}
	): Promise<boolean> {
		const normNote = normalizeVaultPath(notePath);
		return this.transact<boolean>((data) => {
			const entry = data.notes[normNote];
			if (!entry) {
				return { changed: false, result: false };
			}

			let anyChanged = false;
			const baseRes = removeSectionInBaselineMarkdown(entry.baseline, opts.candidateHeadings);
			if (baseRes.changed) {
				entry.baseline = baseRes.text;
				anyChanged = true;
			}

			const normBase = entry.baseline.replace(/\r\n/g, "\n").trim();
			const normCurr = opts.updatedMarkdown.replace(/\r\n/g, "\n").trim();
			if (normBase === normCurr) {
				delete data.notes[normNote];
				return { changed: true, result: true };
			}

			const seen = entry.seenSlides || {};
			let seenChanged = false;
			const nowIso = new Date().toISOString();

			if (opts.deletedSlideKeys && opts.deletedSlideKeys.length > 0) {
				for (const key of opts.deletedSlideKeys) {
					if (Object.prototype.hasOwnProperty.call(seen, key)) {
						delete seen[key];
						seenChanged = true;
					}
					if (entry.seenDiffUnits && Object.prototype.hasOwnProperty.call(entry.seenDiffUnits, key)) {
						delete entry.seenDiffUnits[key];
						anyChanged = true;
					}
				}
				if (entry.seenDiffUnits && Object.keys(entry.seenDiffUnits).length === 0) {
					delete entry.seenDiffUnits;
				}
			}

			if (opts.deletedChildItems && opts.deletedChildItems.length > 0) {
				for (const del of opts.deletedChildItems) {
					const prev = seen[del.slideKey];
					if (!prev || prev.hash !== del.hash) {
						seen[del.slideKey] = {
							hash: del.hash,
							text: "",
							seenAt: nowIso,
						};
						seenChanged = true;
					}
				}
			}

			if (seenChanged) {
				entry.seenSlides = seen;
				anyChanged = true;
			}

			return { changed: anyChanged, result: anyChanged };
		});
	}
}