/**
 * slideArchiver.ts — Instant slide archiving into a dedicated Obsidian sub-note (`A` shortcut).
 *
 * Extracts the current Markdown heading section (and any nested subsections) into a clean
 * standalone sub-note, replaces the entire section in the original note with ONLY a clickable
 * heading wikilink (`<hashes> [[<subnote_rel_no_ext>|<Original Heading Text>]]`), and provides
 * baseline-rewriting helpers so Henri's own archive action never spawns fake unread diffs.
 */

import { extractHeadingsFromMarkdown, SectionNode } from "./parser";
import { stripHeadingLinksToPlainText } from "./headingUtils";
import { normalizeTitle } from "./diffEngine";

export const DEFAULT_MAX_SUBNOTE_TITLE_LENGTH = 90;

const HORIZONTAL_RULE_RE = /^(?:[-*_]\s*){3,}$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;
const ATX_HEADING_RE = /^(#{1,6})\s+(.+?)\s*$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

const LATEX_OPERATOR_COMMANDS = new Set([
	"ll",
	"gg",
	"le",
	"leq",
	"ge",
	"geq",
	"to",
	"rightarrow",
	"leftarrow",
	"leftrightarrow",
	"Rightarrow",
	"Leftarrow",
	"Leftrightarrow",
	"mapsto",
	"approx",
	"sim",
	"simeq",
	"equiv",
	"times",
	"cdot",
	"pm",
	"mp",
	"neq",
	"ne",
	"in",
	"notin",
	"subset",
	"subseteq",
	"supset",
	"supseteq",
	"cup",
	"cap",
	"infty",
	"quad",
	"qquad",
	"left",
	"right",
	"big",
	"Big",
	"bigg",
	"Bigg",
	"displaystyle",
	"textstyle",
]);

export interface ArchiveEligibility {
	canArchive: boolean;
	reason?: string;
}

export interface DeleteEligibility {
	canDelete: boolean;
	reason?: string;
}

export type DeleteSlideMode = "none" | "section" | "note";

export interface DeleteActionPlan {
	canDelete: boolean;
	mode: DeleteSlideMode;
	reason?: string;
}

export interface DeleteSlideResult {
	ok: boolean;
	reason?: string;
	level?: number;
	rawTitle?: string;
	updatedOriginalMarkdown?: string;
}

export interface ArchiveSlideParams {
	markdown: string;
	targetLineStart: number;
	subnoteRelPathNoExt: string;
	parentRelPathNoExt: string;
	parentBasename: string;
	dateIso: string;
}

export interface ArchiveSlideResult {
	ok: boolean;
	reason?: string;
	level?: number;
	rawTitle?: string;
	archivedHeadingLine?: string;
	archivedHeadingTitle?: string;
	subnoteMarkdown?: string;
	updatedOriginalMarkdown?: string;
}

/**
 * Formats a Date as local `YYYY-MM-DD`.
 */
export function formatLocalDateIso(date: Date = new Date()): string {
	const y = date.getFullYear();
	const m = String(date.getMonth() + 1).padStart(2, "0");
	const d = String(date.getDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

/**
 * Returns true if the trimmed heading title is ALREADY a single pure Obsidian wikilink
 * (e.g. `[[notes/Sub|Question ?]]` or `[[Sub]]`).
 * Headings that merely contain an inline wikilink alongside other text return false.
 */
export function isPureWikilinkHeading(rawTitle: string): boolean {
	const trimmed = rawTitle.trim();
	return /^!?\[\[[^\[\]\r\n]+\]\]$/.test(trimmed);
}

/**
 * Checks whether a parsed SectionNode is eligible for archiving via `A`.
 */
export function canArchiveSectionNode(
	node: SectionNode | null | undefined,
	flatNodes: SectionNode[]
): ArchiveEligibility {
	if (!node) {
		return { canArchive: false, reason: "No active slide to archive." };
	}
	if (node.isVirtualDeleted) {
		return { canArchive: false, reason: "Cannot archive a deleted diff section." };
	}
	if (node.level <= 0) {
		return { canArchive: false, reason: "Current slide has no Markdown heading to archive." };
	}
	if (isPureWikilinkHeading(node.title)) {
		return { canArchive: false, reason: "This slide is already archived as a wikilink." };
	}
	if (node.level === 1) {
		const realH1Count = flatNodes.filter((n) => !n.isVirtualDeleted && n.level === 1).length;
		if (realH1Count <= 1) {
			return {
				canArchive: false,
				reason: "Cannot archive the main document title (H1); navigate to a subsection.",
			};
		}
	}
	const realChildrenCount = node.children.filter((c) => !c.isVirtualDeleted).length;
	if (node.isEmptyHeadingLeaf && realChildrenCount === 0) {
		return { canArchive: false, reason: "Current slide has no content to archive." };
	}
	return { canArchive: true };
}

/**
 * Checks whether a parsed SectionNode is eligible for permanent deletion via `S`.
 * Unlike `A`, allows deleting pure-wikilink headings and empty heading leaves.
 */
export function canDeleteSectionNode(
	node: SectionNode | null | undefined,
	flatNodes: SectionNode[]
): DeleteEligibility {
	if (!node) {
		return { canDelete: false, reason: "No active slide to delete." };
	}
	if (node.isVirtualDeleted) {
		return {
			canDelete: false,
			reason: "This deleted diff section is already absent from the note.",
		};
	}
	if (node.level <= 0) {
		return { canDelete: false, reason: "Current slide has no Markdown heading to delete." };
	}
	if (node.level === 1) {
		const realH1Count = flatNodes.filter((n) => !n.isVirtualDeleted && n.level === 1).length;
		if (realH1Count <= 1) {
			return {
				canDelete: false,
				reason: "Cannot delete the main document title (H1); navigate to a subsection.",
			};
		}
	}
	return { canDelete: true };
}

/**
 * Resolves what the `S` (Delete) shortcut should delete on the active slide:
 * - On any subsection (or multi-H1 section): delete that section from the Markdown note (`"section"`).
 * - On a note's sole H1 cover slide or heading-less single-slide note: move the entire note to trash (`"note"`).
 * - On virtual deleted diff placeholders or missing slides: disabled (`"none"`).
 */
export function resolveDeleteActionForNode(
	node: SectionNode | null | undefined,
	flatNodes: SectionNode[]
): DeleteActionPlan {
	if (!node) {
		return { canDelete: false, mode: "none", reason: "No active slide to delete." };
	}
	if (node.isVirtualDeleted) {
		return {
			canDelete: false,
			mode: "none",
			reason: "This deleted diff section is already absent from the note.",
		};
	}
	if (node.level <= 0) {
		return { canDelete: true, mode: "note" };
	}
	if (node.level === 1) {
		const realH1Count = flatNodes.filter((n) => !n.isVirtualDeleted && n.level === 1).length;
		if (realH1Count <= 1) {
			return { canDelete: true, mode: "note" };
		}
	}
	return { canDelete: true, mode: "section" };
}

/**
 * Prepares the alias text placed inside `[[<subnote>|alias]]` in the original note.
 * Preserves the original heading verbatim whenever safe, unwrapping only nested wikilinks
 * or stray `[` / `]` that would prematurely terminate Obsidian's outer `[[...]]` syntax.
 */
export function formatWikilinkAlias(rawTitle: string): string {
	let out = rawTitle.replace(/\s+/g, " ").trim();
	if (out.includes("[[") || out.includes("]]")) {
		out = out.replace(/!?\[\[([^\]]+)\]\]/g, (_match, inner: string) => {
			const pipeIdx = inner.indexOf("|");
			if (pipeIdx >= 0) {
				const alias = inner.slice(pipeIdx + 1).trim();
				if (alias) return alias;
				const target = inner.slice(0, pipeIdx).trim();
				return (target.split("/").pop() || target).replace(/\.md$/i, "");
			}
			const target = inner.trim();
			return (target.split("/").pop() || target).replace(/\.md$/i, "");
		});
	}
	if (out.includes("[") || out.includes("]")) {
		out = out.replace(/\[/g, "(").replace(/\]/g, ")");
	}
	return out.trim();
}

function cleanLatexMathFragment(expr: string): string {
	let s = expr;
	// Unwrap formatting commands such as \mathrm{QWK}, \text{TA-TA}, \mathbf{X}
	for (let pass = 0; pass < 3; pass++) {
		const next = s.replace(
			/\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|mathcal|mathbb|operatorname|boldsymbol)\s*\{([^{}]*)\}/g,
			" $1 "
		);
		if (next === s) break;
		s = next;
	}
	// Replace LaTeX commands: drop symbolic operators, keep readable identifiers (e.g. \alpha -> alpha)
	s = s.replace(/\\([A-Za-z]+)/g, (_m, cmd: string) => {
		return LATEX_OPERATOR_COMMANDS.has(cmd) ? " " : ` ${cmd} `;
	});
	// Remove remaining LaTeX punctuation/braces/subscripts/superscripts
	s = s.replace(/[\\{}^_~]/g, " ");
	return s;
}

/**
 * Generates a clean, Obsidian-safe and Windows-safe filename stem close to the slide heading question.
 * Strips Markdown formatting, LaTeX delimiters, emojis/symbols, and ALL Obsidian-forbidden characters
 * (`\`, `/`, `:`, `*`, `?`, `"`, `<`, `>`, `|`, `[`, `]`, `#`, `^`), collapses whitespace, and caps
 * cleanly at a word boundary without leaving dangling punctuation or unclosed parentheses.
 */
export function sanitizeHeadingToFilename(
	rawHeading: string,
	maxLength: number = DEFAULT_MAX_SUBNOTE_TITLE_LENGTH
): string {
	if (!rawHeading || !rawHeading.trim()) {
		return "Archived Section";
	}

	// 1. Resolve wikilinks, Markdown links, inline code, bold/italic
	let s = stripHeadingLinksToPlainText(rawHeading);

	// 2. Strip common inline HTML tags and remaining inline Markdown wrappers
	s = s.replace(/<\/?(?:br|sub|sup|mark|span|strong|em|b|i|u|code|del|ins|small|a)\b[^>]*>/gi, " ");
	s = s.replace(/==([^=]+)==/g, "$1");
	s = s.replace(/~~([^~]+)~~/g, "$1");
	s = s.replace(/__([^_]+)__/g, "$1");

	// 3. Unwrap display and inline LaTeX math ($...$, $$...$$)
	s = s.replace(/\$\$([\s\S]*?)\$\$/g, (_m, inner: string) => ` ${cleanLatexMathFragment(inner)} `);
	s = s.replace(/\$([^$\n]+)\$/g, (_m, inner: string) => ` ${cleanLatexMathFragment(inner)} `);
	s = s.replace(/\$/g, " ");

	// 4. Strip emojis, pictographs, variation selectors, ZWJ, keycap combining marks
	//    (uses Extended_Pictographic so ASCII digits 0-9 are preserved!)
	s = s.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0E\uFE0F\u200D\u20E3]/gu, " ");

	// 5. Strip ALL Obsidian-forbidden and OS-forbidden filename characters plus typographic quotes/underscores
	//    Obsidian forbidden: \ / : * ? " < > | [ ] # ^
	s = s.replace(/[\\/:*?"<>|\[\]#^\x00-\x1f\x7f«»“”]/g, " ");
	s = s.replace(/_/g, " ");
	// Clean up empty parentheses left after stripping symbols/math
	s = s.replace(/\(\s*\)/g, " ");

	// 6. Collapse whitespace, tighten spaces inside parentheses, and trim leading/trailing punctuation or dots
	s = s.replace(/\s+/g, " ").trim();
	s = s.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
	s = s.replace(/^[\s.,;:!+\-–—→➔•·§)]+/, "");
	s = s.replace(/[\s.,;:!+\-–—→➔•·§(]+$/, "");

	// 7. Cap length cleanly at word boundary without cutting mid-word
	if (maxLength > 0 && s.length > maxLength) {
		const slice = s.slice(0, maxLength);
		const lastSpace = slice.lastIndexOf(" ");
		if (lastSpace >= Math.floor(maxLength * 0.4)) {
			s = slice.slice(0, lastSpace);
		} else {
			s = slice;
		}
		// Strip trailing dangling punctuation / connectors after truncation
		s = s.replace(/[\s.,;:!+\-–—→➔•·§(&/]+$/, "").trim();

		// If truncation left an unclosed '(' at the tail, drop the unclosed fragment when enough prefix remains
		const openCount = (s.match(/\(/g) || []).length;
		const closeCount = (s.match(/\)/g) || []).length;
		if (openCount > closeCount) {
			const lastOpen = s.lastIndexOf("(");
			if (lastOpen >= Math.floor(maxLength * 0.35)) {
				s = s.slice(0, lastOpen).replace(/[\s.,;:!+\-–—→➔•·§(&]+$/, "").trim();
			} else {
				s = s.replace(/\(/g, "").replace(/\s+/g, " ").trim();
			}
		}
	}

	// Final Windows trailing-dot / whitespace guard
	s = s.replace(/[\s.]+$/, "").trim();

	if (!s) {
		return "Archived Section";
	}
	if (WINDOWS_RESERVED_NAME_RE.test(s)) {
		return `${s} Note`;
	}
	return s;
}

/**
 * Resolves the target folder for a new archived sub-note:
 * - Same folder as the current note when it already lives inside `notes/`
 * - Otherwise `notes`
 */
export function resolveSubnoteTargetFolder(currentNotePath: string): string {
	const norm = currentNotePath.replace(/\\/g, "/").replace(/^\/+/, "");
	const lastSlash = norm.lastIndexOf("/");
	const parentFolder = lastSlash >= 0 ? norm.slice(0, lastSlash) : "";
	if (parentFolder === "notes" || parentFolder.startsWith("notes/")) {
		return parentFolder;
	}
	return "notes";
}

/**
 * Computes a collision-free vault-relative path for the sub-note (`<folder>/<title>.md`,
 * falling back to `<title> 2`, `<title> 3`, ... if a file already exists).
 */
export function resolveUniqueSubnotePath(
	folder: string,
	baseTitle: string,
	existsFn: (candidatePath: string) => boolean
): { relPath: string; relPathNoExt: string; title: string } {
	const cleanFolder = folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	const makeRelNoExt = (t: string) => (cleanFolder ? `${cleanFolder}/${t}` : t);

	let title = baseTitle;
	let relPathNoExt = makeRelNoExt(title);
	let relPath = `${relPathNoExt}.md`;
	if (!existsFn(relPath)) {
		return { relPath, relPathNoExt, title };
	}

	for (let suffix = 2; suffix < 10_000; suffix++) {
		title = `${baseTitle} ${suffix}`;
		relPathNoExt = makeRelNoExt(title);
		relPath = `${relPathNoExt}.md`;
		if (!existsFn(relPath)) {
			return { relPath, relPathNoExt, title };
		}
	}

	throw new Error(`Could not find a unique filename in "${cleanFolder}" for "${baseTitle}".`);
}

interface SectionRangeAnalysis {
	sectionEndExclusive: number;
	bodyEndExclusive: number;
	preservedTailStart: number;
	hasNextHeading: boolean;
}

/**
 * Computes the exact body range vs preserved structural boundary lines (e.g. a trailing `---`
 * separator before the next section, or an outer closing `</details>` tag) for a heading at `lineStart`.
 */
function analyzeSectionBounds(
	lines: string[],
	lineStart: number,
	level: number,
	allHeadings: Array<{ level: number; position: { start: { line: number } } }>
): SectionRangeAnalysis {
	const currIdx = allHeadings.findIndex((h) => h.position.start.line === lineStart);
	let nextSiblingOrHigherLine: number | null = null;
	if (currIdx >= 0) {
		for (let j = currIdx + 1; j < allHeadings.length; j++) {
			if (allHeadings[j].level <= level) {
				nextSiblingOrHigherLine = allHeadings[j].position.start.line;
				break;
			}
		}
	}

	let sectionEndExclusive =
		nextSiblingOrHigherLine !== null ? nextSiblingOrHigherLine : lines.length;
	let boundaryLineIdx: number | null = null;

	// Never swallow an unmatched outer closing `</details>` tag (when archiving a slide inside `<details>`)
	let detailsDepth = 0;
	let openFenceChar: string | null = null;
	let openFenceLen = 0;
	for (let i = lineStart + 1; i < sectionEndExclusive; i++) {
		const line = lines[i];
		const fenceMatch = line.match(FENCE_OPEN_RE);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!openFenceChar) {
				openFenceChar = marker[0];
				openFenceLen = marker.length;
				continue;
			} else if (
				marker[0] === openFenceChar &&
				marker.length >= openFenceLen &&
				/^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(line)
			) {
				openFenceChar = null;
				openFenceLen = 0;
				continue;
			}
		}
		if (openFenceChar) continue;

		const openMatches = line.match(/<details\b[^>]*>/gi);
		const closeMatches = line.match(/<\/details\s*>/gi);
		const opens = openMatches ? openMatches.length : 0;
		const closes = closeMatches ? closeMatches.length : 0;
		if (closes > 0 && detailsDepth + opens - closes < 0) {
			boundaryLineIdx = i;
			sectionEndExclusive = i;
			break;
		}
		detailsDepth += opens - closes;
	}

	// Walk back past trailing blank lines inside [lineStart + 1, sectionEndExclusive)
	let cursor = sectionEndExclusive;
	while (cursor > lineStart + 1 && lines[cursor - 1].trim() === "") {
		cursor--;
	}

	let preservedTailStart = boundaryLineIdx !== null ? boundaryLineIdx : sectionEndExclusive;

	// If followed by another heading or outer boundary and the section ends with a horizontal rule
	// separator (`---` / `***` / `___`), keep that separator in the original note and exclude it from the sub-note.
	if (
		(nextSiblingOrHigherLine !== null || boundaryLineIdx !== null) &&
		cursor > lineStart + 1 &&
		HORIZONTAL_RULE_RE.test(lines[cursor - 1].trim())
	) {
		preservedTailStart = cursor - 1;
		cursor--;
		while (cursor > lineStart + 1 && lines[cursor - 1].trim() === "") {
			cursor--;
		}
	} else {
		// Even at EOF, strip any dangling trailing horizontal rule from the extracted sub-note body
		while (cursor > lineStart + 1 && HORIZONTAL_RULE_RE.test(lines[cursor - 1].trim())) {
			cursor--;
			while (cursor > lineStart + 1 && lines[cursor - 1].trim() === "") {
				cursor--;
			}
		}
	}

	return {
		sectionEndExclusive,
		bodyEndExclusive: cursor,
		preservedTailStart,
		hasNextHeading: nextSiblingOrHigherLine !== null || boundaryLineIdx !== null,
	};
}

/**
 * Re-levels child ATX headings moved into a standalone sub-note (where the archived heading
 * becomes `#` H1) while skipping fenced code blocks.
 */
function normalizeMovedSubtreeHeadingLevels(bodyLines: string[], archivedLevel: number): string[] {
	const delta = archivedLevel - 1;
	if (delta <= 0) return bodyLines;

	const out: string[] = [];
	let openFenceChar: string | null = null;
	let openFenceLen = 0;

	for (const line of bodyLines) {
		const fenceMatch = line.match(FENCE_OPEN_RE);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!openFenceChar) {
				openFenceChar = marker[0];
				openFenceLen = marker.length;
				out.push(line);
				continue;
			} else if (
				marker[0] === openFenceChar &&
				marker.length >= openFenceLen &&
				/^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(line)
			) {
				openFenceChar = null;
				openFenceLen = 0;
				out.push(line);
				continue;
			}
		}
		if (openFenceChar) {
			out.push(line);
			continue;
		}

		const hMatch = line.match(/^(\s*)(#{1,6})(\s+.+)$/);
		if (hMatch) {
			const origLvl = hMatch[2].length;
			const nextLvl = Math.max(2, origLvl - delta);
			out.push(`${hMatch[1]}${"#".repeat(nextLvl)}${hMatch[3]}`);
		} else {
			out.push(line);
		}
	}
	return out;
}

function rebuildOriginalWithArchivedHeading(
	lines: string[],
	lineStart: number,
	preservedTailStart: number,
	archivedHeadingLine: string,
	originalEndedWithNewline: boolean,
	eol: string
): string {
	const beforeLines = lines.slice(0, lineStart);
	const tailLines = lines.slice(preservedTailStart);

	// Trim leading blank lines from tail so we always emit a clean single blank separator line
	let tailFirstNonEmpty = 0;
	while (tailFirstNonEmpty < tailLines.length && tailLines[tailFirstNonEmpty].trim() === "") {
		tailFirstNonEmpty++;
	}
	const cleanTail = tailLines.slice(tailFirstNonEmpty);

	const outLines: string[] = [...beforeLines, archivedHeadingLine];
	if (cleanTail.length > 0) {
		outLines.push("", ...cleanTail);
	}

	let joined = outLines.join(eol);
	if (originalEndedWithNewline && !joined.endsWith(eol)) {
		joined += eol;
	}
	return joined;
}

function rebuildOriginalWithoutSection(
	lines: string[],
	lineStart: number,
	sectionEndExclusive: number,
	originalEndedWithNewline: boolean,
	eol: string
): string {
	const beforeLines = lines.slice(0, lineStart);
	const tailLines = lines.slice(sectionEndExclusive);

	let beforeEnd = beforeLines.length;
	while (beforeEnd > 0 && beforeLines[beforeEnd - 1].trim() === "") {
		beforeEnd--;
	}
	let cleanBefore = beforeLines.slice(0, beforeEnd);

	let tailStart = 0;
	while (tailStart < tailLines.length && tailLines[tailStart].trim() === "") {
		tailStart++;
	}
	let cleanTail = tailLines.slice(tailStart);

	const tailStartsWithClosingDetails =
		cleanTail.length > 0 && /^<\/details\s*>/i.test(cleanTail[0].trim());

	// Never leave an orphaned trailing `---` at EOF or directly before `</details>`
	if (cleanTail.length === 0 || tailStartsWithClosingDetails) {
		while (
			cleanBefore.length > 0 &&
			HORIZONTAL_RULE_RE.test(cleanBefore[cleanBefore.length - 1].trim())
		) {
			cleanBefore.pop();
			while (cleanBefore.length > 0 && cleanBefore[cleanBefore.length - 1].trim() === "") {
				cleanBefore.pop();
			}
		}
	} else if (
		cleanBefore.length > 0 &&
		HORIZONTAL_RULE_RE.test(cleanBefore[cleanBefore.length - 1].trim()) &&
		HORIZONTAL_RULE_RE.test(cleanTail[0].trim())
	) {
		// Prevent duplicate consecutive horizontal rules (`---` followed immediately by `---`)
		cleanTail.shift();
		while (cleanTail.length > 0 && cleanTail[0].trim() === "") {
			cleanTail.shift();
		}
	}

	const outLines: string[] = [];
	if (cleanBefore.length > 0 && cleanTail.length > 0) {
		outLines.push(...cleanBefore, "", ...cleanTail);
	} else if (cleanBefore.length > 0) {
		outLines.push(...cleanBefore);
	} else if (cleanTail.length > 0) {
		outLines.push(...cleanTail);
	}

	let joined = outLines.join(eol);
	if (originalEndedWithNewline && joined.length > 0 && !joined.endsWith(eol)) {
		joined += eol;
	}
	return joined;
}

/**
 * Extracts the target slide into a standalone sub-note and builds the updated original Markdown
 * containing ONLY `<hashes> [[<subnoteRelPathNoExt>|<Original Heading Text>]]` in place of the section.
 */
export function extractAndArchiveSlide(params: ArchiveSlideParams): ArchiveSlideResult {
	const {
		markdown,
		targetLineStart,
		subnoteRelPathNoExt,
		parentRelPathNoExt,
		parentBasename,
		dateIso,
	} = params;

	const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
	const normalized = markdown.replace(/\r\n/g, "\n");
	const originalEndedWithNewline = normalized.endsWith("\n");
	const lines = normalized.split("\n");

	if (targetLineStart < 0 || targetLineStart >= lines.length) {
		return { ok: false, reason: "Current slide heading line not found in file." };
	}

	const headingLine = lines[targetLineStart];
	const hMatch = headingLine.match(ATX_HEADING_RE);
	if (!hMatch) {
		return { ok: false, reason: "Current slide has no Markdown heading to archive." };
	}

	const hashes = hMatch[1];
	const level = hashes.length;
	const rawTitle = hMatch[2].replace(/\s+#+\s*$/, "").trim();
	if (!rawTitle) {
		return { ok: false, reason: "Current slide heading is empty." };
	}
	if (isPureWikilinkHeading(rawTitle)) {
		return { ok: false, reason: "This slide is already archived as a wikilink." };
	}

	const allHeadings = extractHeadingsFromMarkdown(normalized);
	if (level === 1 && allHeadings.filter((h) => h.level === 1).length <= 1) {
		return {
			ok: false,
			reason: "Cannot archive the main document title (H1); navigate to a subsection.",
		};
	}

	const bounds = analyzeSectionBounds(lines, targetLineStart, level, allHeadings);
	const rawBodyLines = lines.slice(targetLineStart + 1, bounds.bodyEndExclusive);

	// Trim leading and trailing blank lines from body
	let firstContent = 0;
	while (firstContent < rawBodyLines.length && rawBodyLines[firstContent].trim() === "") {
		firstContent++;
	}
	let lastContent = rawBodyLines.length - 1;
	while (lastContent >= firstContent && rawBodyLines[lastContent].trim() === "") {
		lastContent--;
	}

	const trimmedBodyLines =
		firstContent <= lastContent ? rawBodyLines.slice(firstContent, lastContent + 1) : [];

	const substantiveBody = trimmedBodyLines
		.join("\n")
		.replace(/^[\s\-*_]+$/gm, "")
		.trim();
	if (!substantiveBody) {
		return { ok: false, reason: "Current slide has no content to archive." };
	}

	const normalizedBodyLines = normalizeMovedSubtreeHeadingLevels(trimmedBodyLines, level);
	const safeParentYaml = parentRelPathNoExt.replace(/"/g, '\\"');
	const aliasText = formatWikilinkAlias(rawTitle);
	const archivedHeadingTitle = `[[${subnoteRelPathNoExt}|${aliasText}]]`;
	const archivedHeadingLine = `${hashes} ${archivedHeadingTitle}`;

	const subnoteMarkdown = [
		"---",
		`parent: "[[${safeParentYaml}]]"`,
		"type: subnote",
		`created: ${dateIso}`,
		`updated: ${dateIso}`,
		"---",
		"",
		`# ${rawTitle}`,
		"",
		`[[${parentRelPathNoExt}|${parentBasename}]]`,
		"",
		...normalizedBodyLines,
		"",
	].join("\n");

	const updatedOriginalMarkdown = rebuildOriginalWithArchivedHeading(
		lines,
		targetLineStart,
		bounds.preservedTailStart,
		archivedHeadingLine,
		originalEndedWithNewline,
		eol
	);

	return {
		ok: true,
		level,
		rawTitle,
		archivedHeadingLine,
		archivedHeadingTitle,
		subnoteMarkdown,
		updatedOriginalMarkdown,
	};
}

/**
 * Mirrors an archived slide replacement inside an existing baseline snapshot so Henri's own
 * archive action does not create a fake red `<del>` diff or virtual deleted child slides in
 * the original note when other slides of the same note still have unread diffs.
 */
export function replaceArchivedSectionInBaselineMarkdown(
	baselineMarkdown: string,
	candidateHeadings: Array<{ level: number; title: string }>,
	archivedHeadingLine: string
): { text: string; changed: boolean } {
	if (!baselineMarkdown || candidateHeadings.length === 0) {
		return { text: baselineMarkdown, changed: false };
	}

	const eol = baselineMarkdown.includes("\r\n") ? "\r\n" : "\n";
	const normalized = baselineMarkdown.replace(/\r\n/g, "\n");
	const endedWithNewline = normalized.endsWith("\n");
	const lines = normalized.split("\n");
	const allHeadings = extractHeadingsFromMarkdown(normalized);
	if (allHeadings.length === 0) {
		return { text: baselineMarkdown, changed: false };
	}

	let matchedHeading: { level: number; position: { start: { line: number } } } | null = null;
	for (const cand of candidateHeadings) {
		const targetNorm = normalizeTitle(cand.title);
		if (!targetNorm) continue;
		matchedHeading =
			allHeadings.find(
				(h) => h.level === cand.level && normalizeTitle(h.heading) === targetNorm
			) ||
			allHeadings.find((h) => normalizeTitle(h.heading) === targetNorm) ||
			null;
		if (matchedHeading) break;
	}

	if (!matchedHeading) {
		return { text: baselineMarkdown, changed: false };
	}

	const lineStart = matchedHeading.position.start.line;
	const bounds = analyzeSectionBounds(lines, lineStart, matchedHeading.level, allHeadings);
	const updated = rebuildOriginalWithArchivedHeading(
		lines,
		lineStart,
		bounds.preservedTailStart,
		archivedHeadingLine,
		endedWithNewline,
		eol
	);

	return { text: updated, changed: updated !== baselineMarkdown };
}

/**
 * Permanently removes the target heading section (and any nested subsections) from a Markdown
 * document while preserving clean section separator (`---`) and `<details>` boundaries.
 */
export function deleteSlideSection(
	markdown: string,
	targetLineStart: number
): DeleteSlideResult {
	const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
	const normalized = markdown.replace(/\r\n/g, "\n");
	const originalEndedWithNewline = normalized.endsWith("\n");
	const lines = normalized.split("\n");

	if (targetLineStart < 0 || targetLineStart >= lines.length) {
		return { ok: false, reason: "Current slide heading line not found in file." };
	}

	const headingLine = lines[targetLineStart];
	const hMatch = headingLine.match(ATX_HEADING_RE);
	if (!hMatch) {
		return { ok: false, reason: "Current slide has no Markdown heading to delete." };
	}

	const level = hMatch[1].length;
	const rawTitle = hMatch[2].replace(/\s+#+\s*$/, "").trim();
	if (!rawTitle) {
		return { ok: false, reason: "Current slide heading is empty." };
	}

	const allHeadings = extractHeadingsFromMarkdown(normalized);
	if (level === 1 && allHeadings.filter((h) => h.level === 1).length <= 1) {
		return {
			ok: false,
			reason: "Cannot delete the main document title (H1); navigate to a subsection.",
		};
	}

	const bounds = analyzeSectionBounds(lines, targetLineStart, level, allHeadings);
	const updatedOriginalMarkdown = rebuildOriginalWithoutSection(
		lines,
		targetLineStart,
		bounds.sectionEndExclusive,
		originalEndedWithNewline,
		eol
	);

	return {
		ok: true,
		level,
		rawTitle,
		updatedOriginalMarkdown,
	};
}

/**
 * Mirrors an explicit slide deletion (`S`) inside an existing baseline snapshot so Henri's own
 * deletion never spawns a fake red virtual deleted slide when other slides still have unread diffs.
 */
export function removeSectionInBaselineMarkdown(
	baselineMarkdown: string,
	candidateHeadings: Array<{ level: number; title: string }>
): { text: string; changed: boolean } {
	if (!baselineMarkdown || candidateHeadings.length === 0) {
		return { text: baselineMarkdown, changed: false };
	}

	const eol = baselineMarkdown.includes("\r\n") ? "\r\n" : "\n";
	const normalized = baselineMarkdown.replace(/\r\n/g, "\n");
	const endedWithNewline = normalized.endsWith("\n");
	const lines = normalized.split("\n");
	const allHeadings = extractHeadingsFromMarkdown(normalized);
	if (allHeadings.length === 0) {
		return { text: baselineMarkdown, changed: false };
	}

	let matchedHeading: { level: number; position: { start: { line: number } } } | null = null;
	for (const cand of candidateHeadings) {
		const targetNorm = normalizeTitle(cand.title);
		if (!targetNorm) continue;
		matchedHeading =
			allHeadings.find(
				(h) => h.level === cand.level && normalizeTitle(h.heading) === targetNorm
			) ||
			allHeadings.find((h) => normalizeTitle(h.heading) === targetNorm) ||
			null;
		if (matchedHeading) break;
	}

	if (!matchedHeading) {
		return { text: baselineMarkdown, changed: false };
	}

	const lineStart = matchedHeading.position.start.line;
	const bounds = analyzeSectionBounds(lines, lineStart, matchedHeading.level, allHeadings);
	const updated = rebuildOriginalWithoutSection(
		lines,
		lineStart,
		bounds.sectionEndExclusive,
		endedWithNewline,
		eol
	);

	return { text: updated, changed: updated !== baselineMarkdown };
}
