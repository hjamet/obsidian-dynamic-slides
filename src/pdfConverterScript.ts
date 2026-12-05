/**
 * Bundled self-contained PDF -> Markdown converter script for SlideFlow (`pdf_to_markdown.py`).
 *
 * SlideFlow automatically materializes this script into `.obsidian/plugins/slideflow/pdf_to_markdown.py`
 * and executes it against any vault PDF so SlideFlow can present the PDF as Markdown slides with
 * surgical AST diffs and comments without ever creating `.md` notes in the Obsidian vault.
 *
 * Design principles:
 * - Zero vault clutter: extracted figures are written content-addressed (`fig_<sha256_12>.<ext>`)
 *   into SlideFlow's off-vault cache directory and referenced as `slideflow-pdf-asset://<file>`.
 * - Page-break-invariant Markdown for clean diffs: strips running headers/footers & page numbers,
 *   stitches paragraphs across column/page breaks, and stores exact 1-based `linePages` metadata
 *   separately in JSON so page shifts never cause false diffs while Original PDF toggle jumps
 *   straight to the exact `#page=<N>` of the current slide.
 * - Data-driven typography (no arbitrary font-size constants): derives body font size, line step,
 *   column layout, margins, and heading tiers directly from each PDF's own statistics + PDF TOC.
 */

import * as fs from "fs";
import * as path from "path";

export const PDF_CONVERTER_VERSION = "2.25.0";
export const PDF_CONVERTER_FILENAME = "pdf_to_markdown.py";

export const PDF_CONVERTER_SCRIPT = `#!/usr/bin/env python3
# SLIDEFLOW_PDF_CONVERTER_VERSION=${PDF_CONVERTER_VERSION}
"""
pdf_to_markdown.py — Universal deterministic PDF -> Markdown converter for SlideFlow.

Usage:
  python pdf_to_markdown.py "<input.pdf>" --assets-dir "<cache_assets_dir>" [--output-json "<out.json>"]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import statistics
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

try:
    import pymupdf  # PyMuPDF >= 1.24
except ImportError:
    import fitz as pymupdf  # type: ignore


CONVERTER_VERSION = "${PDF_CONVERTER_VERSION}"

LIGATURE_MAP = str.maketrans({
    "\\ufb00": "ff",
    "\\ufb01": "fi",
    "\\ufb02": "fl",
    "\\ufb03": "ffi",
    "\\ufb04": "ffl",
    "\\ufb05": "st",
    "\\ufb06": "st",
    "\\u00a0": " ",
    "\\u200b": "",
    "\\u200c": "",
    "\\u200d": "",
    "\\ufeff": "",
    "\\u00ad": "",
})

BARE_INT_RE = re.compile(r"^\\d{1,5}$")
TOC_DOT_LEADER_RE = re.compile(r"(?:\\.{4,}|(?:\\.\\s){4,})\\s*\\d+\\s*$")
BARE_PAGE_NUM_RE = re.compile(
    r"^\\s*(?:[-–—]\\s*)?(?:(?:page|p\\.?)\\s*)?(?:\\d{1,4}(?:\\s*(?:/|of|sur)\\s*\\d{1,4})?|[ivxlcdm]{1,6})(?:\\s*[-–—])?\\s*$",
    re.IGNORECASE,
)
NUMBERED_HEADING_RE = re.compile(
    r"^((?:[A-Z]|\\d{1,2})(?:\\.\\d{1,2}){0,3})\\.?\\s+([A-ZÀ-ÖØ-Þ0-9\\u00C0-\\u024F].*)$"
)
ROMAN_HEADING_RE = re.compile(
    r"^([IVX]{1,5})\\.\\s+([A-ZÀ-ÖØ-Þ].*)$"
)
KNOWN_SECTION_TITLES = {
    "abstract",
    "résumé",
    "resume",
    "summary",
    "executive summary",
    "introduction",
    "background",
    "related work",
    "literature review",
    "methodology",
    "method",
    "methods",
    "experimental setup",
    "experiments",
    "results",
    "results and discussion",
    "discussion",
    "limitations",
    "ethics statement",
    "ethical considerations",
    "broader impact",
    "conclusion",
    "conclusions",
    "conclusion and future work",
    "future work",
    "acknowledgments",
    "acknowledgements",
    "remerciements",
    "references",
    "références",
    "bibliography",
    "bibliographie",
    "listes de references",
    "liste de références",
    "liste des références",
    "appendix",
    "appendices",
    "annexe",
    "annexes",
    "table of contents",
    "table des matières",
    "sommaire",
    "avant-propos",
    "préface",
    "preface",
}
CAPTION_RE = re.compile(
    r"^(?:Fig(?:ure|\\.)?|Table(?:au)?|Tab\\.|Algorithm|Listing|Box|Graph(?:ique)?|Schéma|Schema|Encadré)\\s*[A-Z0-9]+(?:[.\\-][A-Z0-9]+)*\\s*[:.\\-–—]",
    re.IGNORECASE,
)
BULLET_PREFIX_RE = re.compile(r"^([•●◦▪▫‣⁃■□◆◇►▸–—\\-\\*])\\s+(.*)$")
ORDERED_LIST_RE = re.compile(r"^((?:\\d{1,3}[.)]|\\([a-z0-9]{1,3}\\)|[a-z]\\)))\\s+(.*)$")
TERMINAL_PUNCT_RE = re.compile(r'[.!?:;…]["”’»\\)\\]]*$')


def clean_unicode(text: str) -> str:
    if not text:
        return ""
    s = text.translate(LIGATURE_MAP)
    s = re.sub(r"[ \\t]+", " ", s)
    return s


def norm_heading_key(text: str) -> str:
    s = clean_unicode(text).lower()
    s = re.sub(r"[^\\w\\s]", " ", s, flags=re.UNICODE)
    s = re.sub(r"\\s+", " ", s).strip()
    return s


def norm_header_footer_key(text: str) -> str:
    s = clean_unicode(text).strip().lower()
    s = re.sub(r"\\d+", "#", s)
    s = re.sub(r"\\s+", " ", s)
    return s


def is_bold_span(span: Dict[str, Any]) -> bool:
    flags = int(span.get("flags", 0))
    if flags & 16:
        return True
    fn = str(span.get("font", "")).lower()
    return bool(re.search(r"(?:bold|black|heavy|demi|semibold|[-_]bd\\b|tb$|bx\\d*$)", fn))


def is_italic_span(span: Dict[str, Any]) -> bool:
    flags = int(span.get("flags", 0))
    if flags & 2:
        return True
    fn = str(span.get("font", "")).lower()
    return bool(re.search(r"(?:italic|oblique|slant|[-_]it(?:alic)?$|ti$|sl\\d*$)", fn))


def is_mono_span(span: Dict[str, Any]) -> bool:
    flags = int(span.get("flags", 0))
    if flags & 8:
        return True
    fn = str(span.get("font", "")).lower()
    return bool(re.search(r"(?:mono|courier|consolas|menlo|cmtt|inconsolata|typewriter)", fn))


def format_spans_markdown(spans: Sequence[Dict[str, Any]], strip_outer_bold: bool = False) -> str:
    """Renders merged spans with clean inline **bold**, *italic*, and code styling."""
    # Preserve whitespace-only spans cleanly so justified PDFs (Google Docs / Chrome) never lose word spaces
    runs: List[Tuple[str, bool, bool, bool]] = []
    for sp in spans:
        txt = clean_unicode(str(sp.get("text", "")))
        if not txt:
            continue
        if not txt.strip():
            # Attach whitespace to previous run if present so "**word** **next**" merges into "**word next**"
            if runs:
                runs[-1] = (runs[-1][0] + " ", runs[-1][1], runs[-1][2], runs[-1][3])
            else:
                runs.append((" ", False, False, False))
            continue
        b = is_bold_span(sp) and not strip_outer_bold
        it = is_italic_span(sp)
        mo = is_mono_span(sp)
        if runs and runs[-1][1] == b and runs[-1][2] == it and runs[-1][3] == mo:
            runs[-1] = (runs[-1][0] + txt, b, it, mo)
        else:
            runs.append((txt, b, it, mo))

    if not runs:
        return ""

    out_parts: List[str] = []
    for txt, b, it, mo in runs:
        if not txt.strip():
            out_parts.append(" ")
            continue
        lead_ws = " " if txt.startswith(" ") else ""
        trail_ws = " " if txt.endswith(" ") else ""
        core = txt.strip(" ")
        if not core:
            out_parts.append(" ")
            continue
        if mo and len(core) <= 80 and "\`" not in core:
            styled = f"\`{core}\`"
        elif b and it:
            styled = f"***{core}***"
        elif b:
            styled = f"**{core}**"
        elif it:
            styled = f"*{core}*"
        else:
            styled = core
        out_parts.append(f"{lead_ws}{styled}{trail_ws}")

    joined = "".join(out_parts)
    joined = re.sub(r"\\*\\*\\s+\\*\\*", " ", joined)
    joined = re.sub(r"(?<!\\*)\\*\\s+\\*(?!\\*)", " ", joined)
    joined = re.sub(r"[ \\t]{2,}", " ", joined).strip()
    return joined


def rect_overlap_ratio(inner: Tuple[float, float, float, float], outer: Tuple[float, float, float, float]) -> float:
    ix0, iy0, ix1, iy1 = inner
    ox0, oy0, ox1, oy1 = outer
    dx = max(0.0, min(ix1, ox1) - max(ix0, ox0))
    dy = max(0.0, min(iy1, oy1) - max(iy0, oy0))
    inter = dx * dy
    area = max(1e-6, (ix1 - ix0) * (iy1 - iy0))
    return inter / area


def extract_raw_page_lines(page: Any, exclude_rects: Sequence[Tuple[float, float, float, float]]) -> List[Dict[str, Any]]:
    raw = page.get_text("dict", flags=pymupdf.TEXTFLAGS_SEARCH)
    raw_lines: List[Dict[str, Any]] = []
    for blk in raw.get("blocks", []):
        if blk.get("type") != 0:
            continue
        for ln in blk.get("lines", []):
            spans = [s for s in ln.get("spans", []) if clean_unicode(str(s.get("text", "")))]
            if not spans:
                continue
            x0, y0, x1, y1 = ln.get("bbox", (0.0, 0.0, 0.0, 0.0))
            if any(rect_overlap_ratio((x0, y0, x1, y1), er) >= 0.55 for er in exclude_rects):
                continue
            plain = clean_unicode("".join(str(s.get("text", "")) for s in spans)).strip()
            if not plain:
                continue
            # Dominant font size weighted by character count
            char_by_sz: Counter[float] = Counter()
            bold_chars = 0
            italic_chars = 0
            mono_chars = 0
            total_chars = 0
            for s in spans:
                st = clean_unicode(str(s.get("text", ""))).strip()
                n = len(st)
                if n <= 0:
                    continue
                total_chars += n
                char_by_sz[round(float(s.get("size", 10.0)), 1)] += n
                if is_bold_span(s):
                    bold_chars += n
                if is_italic_span(s):
                    italic_chars += n
                if is_mono_span(s):
                    mono_chars += n
            dom_sz = char_by_sz.most_common(1)[0][0] if char_by_sz else 10.0
            raw_lines.append({
                "x0": float(x0),
                "y0": float(y0),
                "x1": float(x1),
                "y1": float(y1),
                "ymid": 0.5 * (float(y0) + float(y1)),
                "height": max(1.0, float(y1) - float(y0)),
                "spans": spans,
                "plain": plain,
                "size": dom_sz,
                "bold_ratio": bold_chars / max(1, total_chars),
                "italic_ratio": italic_chars / max(1, total_chars),
                "mono_ratio": mono_chars / max(1, total_chars),
                "chars": total_chars,
            })
    return raw_lines


def merge_same_baseline_lines(raw_lines: List[Dict[str, Any]], page_w: float) -> List[Dict[str, Any]]:
    if not raw_lines:
        return []

    # Merge fragments sitting on the exact same visual baseline (unless separated by a huge column gap)
    raw_lines = sorted(raw_lines, key=lambda r: (round(r["ymid"], 1), r["x0"]))
    merged: List[Dict[str, Any]] = []
    for ln in raw_lines:
        if merged:
            prev = merged[-1]
            same_baseline = abs(ln["ymid"] - prev["ymid"]) <= 0.42 * min(ln["height"], prev["height"])
            horiz_gap = ln["x0"] - prev["x1"]
            # Do not merge across a wide two-column gutter
            max_inline_gap = max(prev["size"] * 2.2, page_w * 0.045)
            if same_baseline and -prev["size"] * 0.6 <= horiz_gap <= max_inline_gap:
                gap_span = [{"text": " ", "size": prev["size"], "flags": 0, "font": ""}] if horiz_gap > prev["size"] * 0.18 else []
                comb_spans = list(prev["spans"]) + gap_span + list(ln["spans"])
                comb_plain = clean_unicode(prev["plain"] + (" " if gap_span else "") + ln["plain"]).strip()
                tot = prev["chars"] + ln["chars"]
                prev["x0"] = min(prev["x0"], ln["x0"])
                prev["y0"] = min(prev["y0"], ln["y0"])
                prev["x1"] = max(prev["x1"], ln["x1"])
                prev["y1"] = max(prev["y1"], ln["y1"])
                prev["ymid"] = 0.5 * (prev["y0"] + prev["y1"])
                prev["height"] = max(1.0, prev["y1"] - prev["y0"])
                prev["spans"] = comb_spans
                prev["plain"] = comb_plain
                prev["size"] = prev["size"] if prev["chars"] >= ln["chars"] else ln["size"]
                prev["bold_ratio"] = (prev["bold_ratio"] * prev["chars"] + ln["bold_ratio"] * ln["chars"]) / max(1, tot)
                prev["italic_ratio"] = (prev["italic_ratio"] * prev["chars"] + ln["italic_ratio"] * ln["chars"]) / max(1, tot)
                prev["mono_ratio"] = (prev["mono_ratio"] * prev["chars"] + ln["mono_ratio"] * ln["chars"]) / max(1, tot)
                prev["chars"] = tot
                continue
        merged.append(ln)
    return merged


def _compute_page_prose_columns(
    raw_lines: Sequence[Dict[str, Any]],
    p_w: float,
    p_h: float,
    body_size: float,
) -> List[Tuple[float, float]]:
    """Derives the horizontal bounds of the 1 or 2 body-text columns on a page directly from prose geometry."""
    size_tol = max(2.0, body_size * 0.35)
    prose = [
        ln for ln in raw_lines
        if ln["chars"] >= 15
        and not BARE_INT_RE.match(ln["plain"])
        and abs(ln["size"] - body_size) <= size_tol
        and ln["y1"] > p_h * 0.08
        and ln["y0"] < p_h * 0.92
    ]
    if len(prose) < 2:
        return []

    mid_x = p_w * 0.5
    gutter_tol = p_w * 0.03
    left_p = [ln for ln in prose if ln["x1"] <= mid_x + gutter_tol]
    right_p = [ln for ln in prose if ln["x0"] >= mid_x - gutter_tol]

    def robust_bounds(group: Sequence[Dict[str, Any]]) -> Tuple[float, float]:
        xs0 = sorted(ln["x0"] for ln in group)
        xs1 = sorted(ln["x1"] for ln in group)
        lo = xs0[max(0, int(len(xs0) * 0.10))]
        hi = xs1[min(len(xs1) - 1, int(len(xs1) * 0.90))]
        return (lo, hi)

    if len(left_p) >= 3 and len(right_p) >= 3 and (len(left_p) + len(right_p)) >= 0.55 * len(prose):
        return [robust_bounds(left_p), robust_bounds(right_p)]
    return [robust_bounds(prose)]


def _is_outside_columns(x0: float, x1: float, columns: Sequence[Tuple[float, float]], margin_tol: float) -> bool:
    if not columns:
        return False
    return all(x1 <= cx0 - margin_tol or x0 >= cx1 + margin_tol for cx0, cx1 in columns)


def _extract_arithmetic_ruler_core(
    strip: Sequence[Dict[str, Any]],
    body_size: float,
) -> Optional[Tuple[List[Dict[str, Any]], int, float]]:
    """
    Checks whether a vertically sorted X-strip of standalone margin integers forms a genuine
    uniform-pitch arithmetic line-number ruler (step d* >= 1, constant vertical pitch dy/dv).
    Returns (core_lines, step_d, pitch_r) or None.
    """
    n = len(strip)
    if n < 4:
        return None
    strip_sz = statistics.median(ln["size"] for ln in strip)
    if strip_sz > body_size * 1.15:
        return None

    vals = [int(ln["plain"]) for ln in strip]
    ys = [ln["ymid"] for ln in strip]

    pos_dvs: List[int] = []
    pos_pairs: List[Tuple[int, int, float]] = []
    for i in range(n - 1):
        dv = vals[i + 1] - vals[i]
        dy = ys[i + 1] - ys[i]
        if dv > 0 and dy > 0.5:
            pos_dvs.append(dv)
            pos_pairs.append((i, dv, dy))
    if len(pos_pairs) < 3:
        return None

    # Dominant positive integer step d* (1 for continuous, 5 for modulo-5 NeurIPS/ICLR, 2 for even, etc.)
    step_counts = Counter(pos_dvs)
    d_star, _ = step_counts.most_common(1)[0]
    if d_star <= 0 or d_star > 20:
        return None

    primary_pitches = [dy / dv for _i, dv, dy in pos_pairs if dv == d_star]
    all_pitches = [dy / dv for _i, dv, dy in pos_pairs if dv % d_star == 0 and dv <= 15 * d_star]
    pitch_pool = primary_pitches if len(primary_pitches) >= 2 else all_pitches
    if not pitch_pool:
        return None
    r_star = statistics.median(pitch_pool)
    # Physical pitch bounds derived solely from document font sizes (no hardcoded pt constants)
    if not (0.65 * strip_sz <= r_star <= max(body_size * 3.5, strip_sz * 6.0)):
        return None

    # Extract maximal connected component(s) of transitions obeying the ruler's step and pitch
    consistent_edges: List[bool] = []
    for i in range(n - 1):
        dv = vals[i + 1] - vals[i]
        dy = ys[i + 1] - ys[i]
        if dv <= 0 or dy <= 0.5 or (dv % d_star != 0) or dv > 25 * d_star:
            consistent_edges.append(False)
            continue
        pitch = dy / dv
        tight_ok = abs(pitch - r_star) <= max(0.30 * r_star, 0.25 * strip_sz)
        # Allow a single heading/equation vertical jump between two consecutive step-d* numbers
        heading_gap_ok = (dv == d_star) and (0.45 * r_star <= dy <= 3.5 * r_star)
        consistent_edges.append(tight_ok or heading_gap_ok)

    # Collect indices belonging to consistent chains of length >= 4
    kept_indices: List[int] = []
    cur_chain: List[int] = [0]
    for i, ok in enumerate(consistent_edges):
        if ok:
            cur_chain.append(i + 1)
        else:
            if len(cur_chain) >= 4:
                kept_indices.extend(cur_chain)
            cur_chain = [i + 1]
    if len(cur_chain) >= 4:
        kept_indices.extend(cur_chain)

    if len(kept_indices) < 4:
        return None

    core = [strip[i] for i in kept_indices]
    # Verify high pitch regularity across adjacent core transitions
    core_pairs = len(core) - 1
    tight_matches = 0
    for a, b in zip(core, core[1:]):
        dv = int(b["plain"]) - int(a["plain"])
        dy = b["ymid"] - a["ymid"]
        if dv == d_star and dy > 0 and abs((dy / dv) - r_star) <= max(0.28 * r_star, 0.25 * strip_sz):
            tight_matches += 1
    min_tight_ratio = 0.60 if len(core) >= 10 else 0.72
    if tight_matches / max(1, core_pairs) < min_tight_ratio:
        return None
    return core, d_star, r_star


def strip_margin_line_numbers(
    page_raw_lines: List[List[Dict[str, Any]]],
    page_dims: Sequence[Tuple[float, float]],
    body_size: float,
) -> List[List[Dict[str, Any]]]:
    """
    Data-driven, template-agnostic removal of margin/gutter line numbers (ACM/NeurIPS/ICLR/ACL/CVPR/
    IEEE/LaTeX lineno/Word) BEFORE horizontal baseline merging.

    Identifies vertical strips of standalone integers strictly outside body-text columns whose
    values follow a positive arithmetic progression with uniform vertical pitch (dy/dv ≈ const),
    with cross-page propagation for short trailing pages (1-3 lines).
    """
    n_pages = len(page_raw_lines)
    if n_pages == 0:
        return page_raw_lines

    margin_tol = max(1.5, 0.20 * body_size)

    # 1. Derive per-page prose column bounds (with same-parity fallback for figure-only pages)
    page_cols: List[List[Tuple[float, float]]] = [
        _compute_page_prose_columns(page_raw_lines[i], page_dims[i][0], page_dims[i][1], body_size)
        for i in range(n_pages)
    ]
    for parity in (0, 1):
        valid_p = [page_cols[i] for i in range(parity, n_pages, 2) if page_cols[i]]
        if not valid_p:
            valid_p = [c for c in page_cols if c]
        if valid_p:
            fallback = valid_p[len(valid_p) // 2]
            for i in range(parity, n_pages, 2):
                if not page_cols[i]:
                    page_cols[i] = fallback

    to_remove: List[set[int]] = [set() for _ in range(n_pages)]
    confirmed_strips_by_page: List[List[Dict[str, Any]]] = [[] for _ in range(n_pages)]
    short_candidates_by_page: List[List[List[Dict[str, Any]]]] = [[] for _ in range(n_pages)]

    # 2. Per-page strip clustering & geometric/arithmetic validation
    for p_idx in range(n_pages):
        raw_lines = page_raw_lines[p_idx]
        p_w, p_h = page_dims[p_idx]
        cols = page_cols[p_idx]
        if not raw_lines or not cols:
            continue

        cands = [
            ln for ln in raw_lines
            if BARE_INT_RE.match(ln["plain"])
            and ln["size"] <= body_size * 1.15
            and _is_outside_columns(ln["x0"], ln["x1"], cols, margin_tol)
        ]
        if not cands:
            continue

        # Cluster candidates into narrow vertical X-strips (handles left-, right-, or center-aligned digits)
        cands.sort(key=lambda ln: (ln["x0"], ln["ymid"]))
        strips: List[List[Dict[str, Any]]] = []
        for ln in cands:
            placed = False
            for st in strips:
                st_sz = statistics.median(x["size"] for x in st)
                if abs(ln["size"] - st_sz) > max(0.8, 0.15 * min(ln["size"], st_sz)):
                    continue
                st_x0 = min(x["x0"] for x in st)
                st_x1 = max(x["x1"] for x in st)
                overlap = min(ln["x1"], st_x1) - max(ln["x0"], st_x0)
                if overlap >= -0.35 * min(ln["size"], st_sz):
                    new_w = max(st_x1, ln["x1"]) - min(st_x0, ln["x0"])
                    if new_w <= max(6.0 * st_sz, p_w * 0.08):
                        st.append(ln)
                        placed = True
                        break
            if not placed:
                strips.append([ln])

        for st in strips:
            st.sort(key=lambda ln: ln["ymid"])
            if len(st) < 4:
                short_candidates_by_page[p_idx].append(st)
                continue

            core_res = _extract_arithmetic_ruler_core(st, body_size)
            if not core_res:
                continue
            core, d_star, r_star = core_res
            core_ids = {id(ln) for ln in core}
            sx0 = min(ln["x0"] for ln in core)
            sx1 = max(ln["x1"] for ln in core)
            sy0 = min(ln["y0"] for ln in core)
            sy1 = max(ln["y1"] for ln in core)
            st_sz = statistics.median(ln["size"] for ln in core)

            # Guard 1: Verify no non-integer column header sits directly above core[0] (protects borderless tables)
            has_table_header = False
            for ln in raw_lines:
                if id(ln) in core_ids or BARE_INT_RE.match(ln["plain"]):
                    continue
                if ln["y1"] <= p_h * 0.10:
                    continue
                vgap_above = sy0 - ln["y1"]
                if 0.0 <= vgap_above <= 2.5 * r_star and ln["size"] <= body_size * 1.15:
                    if ln["x0"] <= sx1 + 0.5 * st_sz and ln["x1"] >= sx0 - 0.5 * st_sz and ln["chars"] <= 18:
                        has_table_header = True
                        break
            if has_table_header:
                continue

            # Guard 2: Body-scale lines in [sy0, sy1] must not horizontally cross the line-number gutter
            band_body = [
                ln for ln in raw_lines
                if id(ln) not in core_ids
                and ln["chars"] >= 15
                and ln["size"] >= body_size * 0.65
                and ln["y1"] >= sy0 - r_star
                and ln["y0"] <= sy1 + r_star
            ]
            crossing = [
                ln for ln in band_body
                if ln["x0"] < sx1 + 1.0 and ln["x1"] > sx0 - 1.0
            ]
            if len(crossing) > max(1, int(0.10 * len(band_body))):
                continue

            to_remove[p_idx].update(core_ids)
            confirmed_strips_by_page[p_idx].append({
                "sx0": sx0,
                "sx1": sx1,
                "size": st_sz,
                "step": d_star,
                "pitch": r_star,
                "first_v": int(core[0]["plain"]),
                "last_v": int(core[-1]["plain"]),
            })

    # 3. Cross-page propagation for short trailing pages (1-3 line numbers matching established document rulers)
    confirmed_pages = [i for i in range(n_pages) if confirmed_strips_by_page[i]]
    if len(confirmed_pages) >= 2:
        all_confirmed = [s for p_s in confirmed_strips_by_page for s in p_s]
        for p_idx in range(n_pages):
            if confirmed_strips_by_page[p_idx] or not short_candidates_by_page[p_idx]:
                continue
            prev_lasts = [s["last_v"] for s in confirmed_strips_by_page[p_idx - 1]] if p_idx > 0 else []
            for st in short_candidates_by_page[p_idx]:
                st_x0 = min(ln["x0"] for ln in st)
                st_x1 = max(ln["x1"] for ln in st)
                st_sz = statistics.median(ln["size"] for ln in st)
                vals = [int(ln["plain"]) for ln in st]
                ys = [ln["ymid"] for ln in st]
                for ref in all_confirmed:
                    if abs(st_sz - ref["size"]) > max(0.8, 0.15 * ref["size"]):
                        continue
                    if st_x1 < ref["sx0"] - ref["size"] or st_x0 > ref["sx1"] + ref["size"]:
                        continue
                    d_ref = ref["step"]
                    r_ref = ref["pitch"]
                    # Values must strictly increase by d_ref and match vertical pitch if >= 2 items
                    pairs_ok = all(
                        (vals[j + 1] - vals[j] == d_ref)
                        and (0.55 * r_ref <= (ys[j + 1] - ys[j]) / d_ref <= 1.65 * r_ref)
                        for j in range(len(vals) - 1)
                    )
                    if not pairs_ok:
                        continue
                    continues_prev = any(vals[0] == lv + d_ref for lv in prev_lasts)
                    restarts_clean = vals[0] in (0, 1, d_ref) and len(vals) >= 2
                    if continues_prev or restarts_clean:
                        to_remove[p_idx].update(id(ln) for ln in st)
                        break

    return [
        [ln for ln in page_raw_lines[i] if id(ln) not in to_remove[i]]
        for i in range(n_pages)
    ]


def order_page_items_by_columns(items: List[Dict[str, Any]], page_width: float) -> Tuple[List[Dict[str, Any]], bool]:
    """
    Detects clean 2-column layouts mathematically from text line horizontal extents vs page midpoint,
    preserving full-width headers/abstracts on top, then left column, then right column, then full-width footers.
    """
    if len(items) < 6 or page_width <= 0:
        items.sort(key=lambda it: (it["y0"], it["x0"]))
        return items, False

    mid_x = page_width * 0.5
    gutter_tol = page_width * 0.03
    left_lines = [it for it in items if it.get("kind") == "line" and it["x1"] <= mid_x + gutter_tol and it["chars"] >= 12]
    right_lines = [it for it in items if it.get("kind") == "line" and it["x0"] >= mid_x - gutter_tol and it["chars"] >= 12]
    total_text_lines = sum(1 for it in items if it.get("kind") == "line" and it["chars"] >= 12)

    is_two_col = (
        total_text_lines >= 8
        and len(left_lines) >= 4
        and len(right_lines) >= 4
        and (len(left_lines) + len(right_lines)) >= 0.55 * total_text_lines
    )
    if not is_two_col:
        items.sort(key=lambda it: (it["y0"], it["x0"]))
        return items, False

    col_top_y = min(min(it["y0"] for it in left_lines), min(it["y0"] for it in right_lines))
    col_bot_y = max(max(it["y1"] for it in left_lines), max(it["y1"] for it in right_lines))

    top_full: List[Dict[str, Any]] = []
    left_col: List[Dict[str, Any]] = []
    right_col: List[Dict[str, Any]] = []
    bot_full: List[Dict[str, Any]] = []

    for it in items:
        is_full_width = it["x0"] < mid_x - gutter_tol and it["x1"] > mid_x + gutter_tol
        if is_full_width:
            if it["y1"] <= col_top_y + 12.0:
                top_full.append(it)
            elif it["y0"] >= col_bot_y - 12.0:
                bot_full.append(it)
            else:
                # Mid-page spanning figure/table/section: place at natural vertical band (top_full if near top else left/right)
                top_full.append(it)
        elif it["x1"] <= mid_x + gutter_tol:
            it["col"] = 0
            left_col.append(it)
        else:
            it["col"] = 1
            right_col.append(it)

    for grp in (top_full, left_col, right_col, bot_full):
        grp.sort(key=lambda it: (it["y0"], it["x0"]))
    return top_full + left_col + right_col + bot_full, True


def format_table_markdown(rows: List[List[Optional[str]]]) -> str:
    cleaned_rows: List[List[str]] = []
    for row in rows:
        cells = [
            clean_unicode(str(c or "")).replace("\\r\\n", " ").replace("\\n", " ").replace("|", "\\\\|").strip()
            for c in row
        ]
        if any(cells):
            cleaned_rows.append(cells)
    if len(cleaned_rows) < 2:
        return ""
    col_count = max(len(r) for r in cleaned_rows)
    if col_count < 2:
        return ""
    # Skip mostly empty layout frames
    non_empty_cells = sum(1 for r in cleaned_rows for c in r if c)
    if non_empty_cells < max(4, int(0.35 * len(cleaned_rows) * col_count)):
        return ""

    def fmt_row(r: List[str]) -> str:
        padded = r + [""] * (col_count - len(r))
        return "| " + " | ".join(padded[:col_count]) + " |"

    out = [fmt_row(cleaned_rows[0]), "| " + " | ".join(["---"] * col_count) + " |"]
    for r in cleaned_rows[1:]:
        out.append(fmt_row(r))
    return "\\n".join(out)


def save_content_addressed_asset(assets_dir: Path, img_bytes: bytes, ext: str) -> str:
    assets_dir.mkdir(parents=True, exist_ok=True)
    clean_ext = ext.lower().lstrip(".")
    if clean_ext not in ("png", "jpg", "jpeg", "webp"):
        clean_ext = "png"
    digest = hashlib.sha256(img_bytes).hexdigest()[:12]
    fname = f"fig_{digest}.{clean_ext}"
    dst = assets_dir / fname
    if not dst.exists():
        dst.write_bytes(img_bytes)
    return fname


def extract_safe_image_bytes(doc: Any, xref: int) -> Optional[Tuple[bytes, str, int, int]]:
    try:
        base = doc.extract_image(xref)
        if not base or not base.get("image"):
            return None
        w = int(base.get("width", 0))
        h = int(base.get("height", 0))
        if w < 100 or h < 80:
            return None
        ext = str(base.get("ext", "png")).lower()
        smask = int(base.get("smask", 0) or 0)
        if smask > 0 or ext not in ("png", "jpg", "jpeg"):
            pix = pymupdf.Pixmap(doc, xref)
            if smask > 0:
                mask = pymupdf.Pixmap(doc, smask)
                pix = pymupdf.Pixmap(pix, mask)
            if pix.n - pix.alpha >= 4:  # CMYK -> RGB
                pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
            img_bytes = pix.tobytes("png")
            return img_bytes, "png", pix.width, pix.height
        return bytes(base["image"]), ext, w, h
    except Exception:
        return None


def join_lines_dehyphenated(prev_text: str, next_text: str) -> str:
    p = prev_text.rstrip()
    n = next_text.lstrip()
    if not p:
        return n
    if not n:
        return p
    # Join soft line-break hyphenation (optimiza- + tion -> optimization)
    if re.search(r"[A-Za-zÀ-ÖØ-öø-ÿ]{2,}-$", p) and re.match(r"^[a-zà-öø-ÿ]", n):
        return p[:-1] + n
    return p + " " + n


def convert_pdf_to_markdown(pdf_path: Path, assets_dir: Path) -> Dict[str, Any]:
    if not pdf_path.is_file():
        raise FileNotFoundError(f"PDF file not found: {pdf_path}")

    doc = pymupdf.open(str(pdf_path))
    try:
        page_count = len(doc)
        if page_count == 0:
            raise ValueError(f"PDF has 0 pages: {pdf_path}")

        raw_toc = doc.get_toc(simple=True) or []
        toc_by_page: Dict[int, List[Tuple[int, str, str]]] = {}
        for entry in raw_toc:
            if len(entry) < 3:
                continue
            lvl, ttl, pno = int(entry[0]), clean_unicode(str(entry[1])).strip(), int(entry[2])
            nk = norm_heading_key(ttl)
            if nk:
                toc_by_page.setdefault(pno, []).append((lvl, ttl, nk))

        # Pass 1: Extract tables, figure metadata, and raw visual lines per page
        page_tables: List[List[Dict[str, Any]]] = []
        page_raw_lines: List[List[Dict[str, Any]]] = []
        page_dims: List[Tuple[float, float]] = []
        page_images: List[List[Dict[str, Any]]] = []
        xref_page_counts: Counter[int] = Counter()
        prelim_size_chars: Counter[float] = Counter()

        for p_idx in range(page_count):
            page = doc[p_idx]
            p_rect = page.rect
            p_h = float(p_rect.height) or 792.0
            p_w = float(p_rect.width) or 612.0
            page_dims.append((p_w, p_h))

            # Tables
            tables_here: List[Dict[str, Any]] = []
            table_rects: List[Tuple[float, float, float, float]] = []
            try:
                tf = page.find_tables()
                for tb in getattr(tf, "tables", []) or []:
                    bbox = tuple(float(v) for v in tb.bbox)
                    rows = tb.extract()
                    md_tbl = format_table_markdown(rows)
                    if md_tbl:
                        tables_here.append({
                            "kind": "table",
                            "x0": bbox[0],
                            "y0": bbox[1],
                            "x1": bbox[2],
                            "y1": bbox[3],
                            "markdown": md_tbl,
                            "chars": len(md_tbl),
                        })
                        table_rects.append(bbox)
            except Exception:
                pass
            page_tables.append(tables_here)

            # Raw visual lines outside tables (BEFORE baseline merging so margin line numbers stay isolated)
            raw_here = extract_raw_page_lines(page, table_rects)
            page_raw_lines.append(raw_here)
            for ln in raw_here:
                if not BARE_INT_RE.match(ln["plain"]):
                    prelim_size_chars[ln["size"]] += ln["chars"]

            # Embedded raster images on page
            imgs_here: List[Dict[str, Any]] = []
            seen_xref_on_page: set[int] = set()
            try:
                for info in page.get_image_info(xrefs=True):
                    xref = int(info.get("xref", 0) or 0)
                    if xref <= 0 or xref in seen_xref_on_page:
                        continue
                    bbox = tuple(float(v) for v in info.get("bbox", (0, 0, 0, 0)))
                    bw = bbox[2] - bbox[0]
                    bh = bbox[3] - bbox[1]
                    if bw < p_w * 0.14 or bh < p_h * 0.06:
                        continue
                    # Ignore decorative full-page background/watermark images
                    if bw >= p_w * 0.96 and bh >= p_h * 0.96:
                        continue
                    seen_xref_on_page.add(xref)
                    xref_page_counts[xref] += 1
                    imgs_here.append({
                        "kind": "image",
                        "xref": xref,
                        "x0": bbox[0],
                        "y0": bbox[1],
                        "x1": bbox[2],
                        "y1": bbox[3],
                        "chars": 0,
                    })
            except Exception:
                pass
            page_images.append(imgs_here)

        # Strip margin/gutter line-number rulers before horizontal baseline merging
        prelim_body_size = prelim_size_chars.most_common(1)[0][0] if prelim_size_chars else 10.0
        cleaned_raw_pages = strip_margin_line_numbers(page_raw_lines, page_dims, prelim_body_size)

        page_lines: List[List[Dict[str, Any]]] = []
        size_char_counts: Counter[float] = Counter()
        top_band_keys: Counter[str] = Counter()
        bot_band_keys: Counter[str] = Counter()
        total_doc_chars = 0

        for p_idx in range(page_count):
            p_w, p_h = page_dims[p_idx]
            lines_here = merge_same_baseline_lines(cleaned_raw_pages[p_idx], p_w)
            page_lines.append(lines_here)

            seen_top: set[str] = set()
            seen_bot: set[str] = set()
            for ln in lines_here:
                size_char_counts[ln["size"]] += ln["chars"]
                total_doc_chars += ln["chars"]
                if ln["y1"] <= p_h * 0.12:
                    k = norm_header_footer_key(ln["plain"])
                    if k and k not in seen_top:
                        seen_top.add(k)
                        top_band_keys[k] += 1
                elif ln["y0"] >= p_h * 0.88:
                    k = norm_header_footer_key(ln["plain"])
                    if k and k not in seen_bot:
                        seen_bot.add(k)
                        bot_band_keys[k] += 1

        # Handle pure scanned/image-only PDFs cleanly
        if total_doc_chars < max(120, page_count * 25):
            doc_title = clean_unicode(str((doc.metadata or {}).get("title") or "")).strip() or pdf_path.stem
            md_lines: List[str] = [f"# {doc_title}", ""]
            line_pages: List[int] = [1, 1]
            md_lines.append(
                "> *Scanned / image-only PDF: no selectable text layer was detected. Each page is rendered below; press **P** at any time to inspect the original PDF.*"
            )
            line_pages.append(1)
            md_lines.append("")
            line_pages.append(1)
            assets_meta: List[Dict[str, Any]] = []
            for p_idx in range(page_count):
                page = doc[p_idx]
                pno = p_idx + 1
                pix = page.get_pixmap(dpi=150)
                img_bytes = pix.tobytes("png")
                fname = save_content_addressed_asset(assets_dir, img_bytes, "png")
                assets_meta.append({"id": fname, "page": pno, "width": pix.width, "height": pix.height})
                md_lines.extend([f"## Page {pno}", "", f"![Page {pno}](slideflow-pdf-asset://{fname})", ""])
                line_pages.extend([pno, pno, pno, pno])
            return {
                "version": CONVERTER_VERSION,
                "title": doc_title,
                "pageCount": page_count,
                "markdown": "\\n".join(md_lines).rstrip() + "\\n",
                "linePages": line_pages[: len(md_lines)],
                "assets": assets_meta,
            }

        # Data-driven typographic profile
        body_size = size_char_counts.most_common(1)[0][0] if size_char_counts else 10.0

        # Distinct heading font sizes genuinely above body size
        heading_sizes = sorted(
            [sz for sz, cnt in size_char_counts.items() if sz >= body_size * 1.12 and cnt >= 4],
            reverse=True,
        )
        # Cluster close font sizes (within 0.6pt) into discrete heading tiers
        heading_tiers: List[float] = []
        for sz in heading_sizes:
            if not heading_tiers or (heading_tiers[-1] - sz) >= 0.7:
                heading_tiers.append(sz)

        # Running headers / footers repeated across >= 2 pages (catches 2-page PDFs & alternating even/odd headers!)
        min_repeat = 2 if page_count >= 2 else 999
        repeated_headers = {k for k, c in top_band_keys.items() if c >= min_repeat and len(k) <= 120}
        repeated_footers = {k for k, c in bot_band_keys.items() if c >= min_repeat and len(k) <= 120}
        repeated_image_xrefs = {xr for xr, c in xref_page_counts.items() if page_count >= 4 and c >= 3}

        # Compute global median body line step
        all_line_steps: List[float] = []
        for lines_here in page_lines:
            body_only = [ln for ln in lines_here if abs(ln["size"] - body_size) <= 1.2]
            body_only.sort(key=lambda r: (r["y0"], r["x0"]))
            for a, b in zip(body_only, body_only[1:]):
                dy = b["y0"] - a["y0"]
                if body_size * 0.85 <= dy <= body_size * 2.4 and abs(b["x0"] - a["x0"]) <= body_size * 4.0:
                    all_line_steps.append(dy)
        global_line_step = statistics.median(all_line_steps) if all_line_steps else body_size * 1.35

        def match_toc_heading(pno: int, plain: str) -> Optional[int]:
            nk = norm_heading_key(plain)
            if not nk or len(nk) < 2:
                return None
            for check_p in (pno, pno - 1, pno + 1):
                for lvl, _ttl, tkey in toc_by_page.get(check_p, []):
                    if nk == tkey:
                        return lvl
                    # Handle PDF TOC entries with/without leading section number
                    nk_no_num = re.sub(r"^(?:[a-z]|\\d+(?:\\.\\d+)*)\\s+", "", nk).strip()
                    tk_no_num = re.sub(r"^(?:[a-z]|\\d+(?:\\.\\d+)*)\\s+", "", tkey).strip()
                    if nk_no_num and nk_no_num == tk_no_num and len(nk_no_num) >= 4:
                        return lvl
            return None

        def classify_heading_level(ln: Dict[str, Any], pno: int) -> Optional[int]:
            plain = ln["plain"].strip()
            if not plain or len(plain) > 180:
                return None
            if TOC_DOT_LEADER_RE.search(plain):
                return None
            if CAPTION_RE.match(plain):
                return None
            if BULLET_PREFIX_RE.match(plain):
                return None

            toc_lvl = match_toc_heading(pno, plain)
            if toc_lvl is not None:
                # Map PDF outline level 1 -> H2 (H1 reserved for document title)
                return max(2, min(4, toc_lvl + 1))

            # Reject prose sentences ending with period/comma/semicolon (unless numbered section without trailing sentence)
            if plain.endswith((",", ";")):
                return None
            if plain.endswith(".") and len(plain.split()) > 12:
                return None

            sz = ln["size"]
            is_bold = ln["bold_ratio"] >= 0.75
            lower_clean = re.sub(r"^[\\d.\\s]+", "", plain).strip().lower()

            # Numbered section heading (1 Introduction, 2.1 Related Work, 3.2.1 Details)
            m_num = NUMBERED_HEADING_RE.match(plain)
            if m_num and len(plain) <= 130 and not plain.endswith("."):
                num_tok = m_num.group(1)
                title_rest = m_num.group(2).strip()
                if len(title_rest) >= 2 and (is_bold or sz >= body_size * 1.06 or plain.isupper()):
                    depth = num_tok.count(".")
                    return max(2, min(4, 2 + depth))

            # Roman numeral heading (I. INTRODUCTION)
            m_rom = ROMAN_HEADING_RE.match(plain)
            if m_rom and len(plain) <= 110 and (is_bold or sz >= body_size * 1.06):
                return 2

            # Well-known standalone academic/report section names
            if lower_clean in KNOWN_SECTION_TITLES and len(plain) <= 60 and (is_bold or sz >= body_size * 1.04 or plain.isupper()):
                return 2

            # Pure typographic heading when larger than body size (skip form-label lines ending with ':'
            # or mid-paragraph lowercase continuations)
            if (
                sz >= body_size * 1.18
                and len(plain) <= 140
                and not plain.endswith((".", ":"))
                and not re.match(r"^[a-zà-öø-ÿ]", plain)
            ):
                # Map to tier
                tier_idx = 0
                for idx, tsz in enumerate(heading_tiers):
                    if sz >= tsz - 0.6:
                        tier_idx = idx
                        break
                    tier_idx = idx + 1
                # On page 1, the very largest tier may be the document title (handled separately)
                return max(2, min(4, 2 + max(0, tier_idx - (1 if len(heading_tiers) >= 3 else 0))))

            # Bold standalone short title slightly larger than body size (common in Word theses: 12pt bold over 11pt body)
            if (
                is_bold
                and sz >= body_size * 1.08
                and len(plain) <= 100
                and not plain.endswith((".", ":"))
                and not re.match(r"^[a-zà-öø-ÿ]", plain)
            ):
                return 2

            return None

        # Determine document title (metadata title or largest heading block at top of page 1, fallback to filename)
        meta_title = clean_unicode(str((doc.metadata or {}).get("title") or "")).strip()
        if meta_title.lower().endswith(".pdf") or meta_title.lower().startswith("microsoft word"):
            meta_title = ""

        p1_title_lines: List[Dict[str, Any]] = []
        if page_lines and page_lines[0]:
            p1_h = float(doc[0].rect.height) or 792.0
            p1_sorted = sorted(page_lines[0], key=lambda r: (r["y0"], r["x0"]))
            top_cands = [ln for ln in p1_sorted if ln["y0"] <= p1_h * 0.55 and ln["size"] >= body_size * 1.15 and not TOC_DOT_LEADER_RE.search(ln["plain"])]
            if top_cands:
                max_p1_sz = max(ln["size"] for ln in top_cands)
                # Collect consecutive lines at max_p1_sz (multi-line paper/thesis titles!)
                first_max = next(ln for ln in top_cands if abs(ln["size"] - max_p1_sz) <= 0.6)
                p1_title_lines.append(first_max)
                for ln in top_cands:
                    if ln is first_max:
                        continue
                    if abs(ln["size"] - max_p1_sz) <= 0.6 and 0 <= ln["y0"] - p1_title_lines[-1]["y1"] <= max_p1_sz * 3.0:
                        p1_title_lines.append(ln)
                    elif ln["y0"] > p1_title_lines[-1]["y1"] + max_p1_sz * 3.2:
                        break

        detected_p1_title = " ".join(ln["plain"].strip() for ln in p1_title_lines).strip()
        if detected_p1_title and len(detected_p1_title) >= 4 and len(detected_p1_title) <= 220:
            doc_title = detected_p1_title
            consumed_title_ids = {id(ln) for ln in p1_title_lines}
        elif meta_title and len(meta_title) >= 3:
            doc_title = meta_title
            consumed_title_ids = set()
        else:
            doc_title = pdf_path.stem
            consumed_title_ids = set()

        # Pass 2: Build ordered structural blocks across all pages
        blocks: List[Dict[str, Any]] = []
        assets_meta: List[Dict[str, Any]] = []
        seen_asset_ids: set[str] = set()

        for p_idx in range(page_count):
            page = doc[p_idx]
            pno = p_idx + 1
            p_h = float(page.rect.height) or 792.0
            p_w = float(page.rect.width) or 612.0

            # Filter headers, footers, page numbers, and consumed page-1 title lines
            filtered_lines: List[Dict[str, Any]] = []
            for ln in page_lines[p_idx]:
                if p_idx == 0 and id(ln) in consumed_title_ids:
                    continue
                plain = ln["plain"].strip()
                in_top = ln["y1"] <= p_h * 0.12
                in_bot = ln["y0"] >= p_h * 0.88
                if in_top or in_bot:
                    if BARE_PAGE_NUM_RE.match(plain):
                        continue
                    k = norm_header_footer_key(plain)
                    if in_top and k in repeated_headers:
                        continue
                    if in_bot and k in repeated_footers:
                        continue
                ln_copy = dict(ln)
                ln_copy["kind"] = "line"
                filtered_lines.append(ln_copy)

            # Extract unique real figures for this page
            extracted_imgs: List[Dict[str, Any]] = []
            for img in page_images[p_idx]:
                if img["xref"] in repeated_image_xrefs:
                    continue
                res = extract_safe_image_bytes(doc, img["xref"])
                if not res:
                    continue
                img_bytes, ext, iw, ih = res
                fname = save_content_addressed_asset(assets_dir, img_bytes, ext)
                if fname not in seen_asset_ids:
                    seen_asset_ids.add(fname)
                    assets_meta.append({"id": fname, "page": pno, "width": iw, "height": ih})
                extracted_imgs.append({
                    "kind": "image",
                    "x0": img["x0"],
                    "y0": img["y0"],
                    "x1": img["x1"],
                    "y1": img["y1"],
                    "chars": 0,
                    "asset_id": fname,
                })

            all_items = filtered_lines + list(page_tables[p_idx]) + extracted_imgs
            ordered, is_two_col = order_page_items_by_columns(all_items, p_w)

            # Column margins for paragraph break detection
            col_margins: Dict[int, Tuple[float, float]] = {}
            for col_id in (0, 1):
                col_body = [
                    it for it in ordered
                    if it["kind"] == "line"
                    and it.get("col", 0) == col_id
                    and abs(it["size"] - body_size) <= 1.2
                    and it["chars"] >= 20
                ]
                if col_body:
                    xs0 = sorted(it["x0"] for it in col_body)
                    xs1 = sorted(it["x1"] for it in col_body)
                    left_m = xs0[max(0, int(len(xs0) * 0.15))]
                    right_m = xs1[min(len(xs1) - 1, int(len(xs1) * 0.88))]
                    col_margins[col_id] = (left_m, right_m)
                else:
                    col_margins[col_id] = (p_w * 0.08, p_w * 0.92)

            cur_para_lines: List[Dict[str, Any]] = []
            cur_para_col: int = 0

            def flush_para() -> None:
                nonlocal cur_para_lines
                if not cur_para_lines:
                    return
                first_ln = cur_para_lines[0]
                is_all_mono = all(l["mono_ratio"] >= 0.85 for l in cur_para_lines) and len(cur_para_lines) >= 2
                if is_all_mono:
                    code_txt = "\\n".join(l["plain"] for l in cur_para_lines)
                    blocks.append({"type": "code", "text": code_txt, "page": pno})
                    cur_para_lines = []
                    return

                joined_md = ""
                for l in cur_para_lines:
                    seg = format_spans_markdown(l["spans"])
                    joined_md = join_lines_dehyphenated(joined_md, seg)
                joined_md = joined_md.strip()
                if joined_md:
                    plain_joined = " ".join(l["plain"] for l in cur_para_lines).strip()
                    if CAPTION_RE.match(plain_joined) and len(plain_joined) <= 500:
                        blocks.append({"type": "caption", "text": joined_md, "page": pno})
                    else:
                        blocks.append({"type": "paragraph", "text": joined_md, "plain": plain_joined, "page": pno})
                cur_para_lines = []

            idx = 0
            while idx < len(ordered):
                it = ordered[idx]
                kind = it["kind"]
                if kind == "table":
                    flush_para()
                    blocks.append({"type": "table", "text": it["markdown"], "page": pno})
                    idx += 1
                    continue
                if kind == "image":
                    flush_para()
                    blocks.append({"type": "image", "asset_id": it["asset_id"], "page": pno})
                    idx += 1
                    continue

                # Line item
                plain = it["plain"].strip()
                col_id = int(it.get("col", 0))
                col_left, col_right = col_margins.get(col_id, (p_w * 0.08, p_w * 0.92))

                # Check heading (and merge consecutive wrapped lines of the same heading!)
                h_lvl = classify_heading_level(it, pno)
                if h_lvl is not None:
                    flush_para()
                    h_parts = [plain]
                    last_h = it
                    while idx + 1 < len(ordered) and ordered[idx + 1]["kind"] == "line":
                        nxt = ordered[idx + 1]
                        if (
                            nxt.get("col", 0) == col_id
                            and abs(nxt["size"] - last_h["size"]) <= 0.6
                            and (nxt["bold_ratio"] >= 0.7) == (last_h["bold_ratio"] >= 0.7)
                            and 0 <= nxt["y0"] - last_h["y1"] <= last_h["size"] * 1.1
                            and not BULLET_PREFIX_RE.match(nxt["plain"])
                            and not NUMBERED_HEADING_RE.match(nxt["plain"])
                            and len(" ".join(h_parts)) + len(nxt["plain"]) <= 180
                        ):
                            h_parts.append(nxt["plain"].strip())
                            last_h = nxt
                            idx += 1
                        else:
                            break
                    h_title = clean_unicode(" ".join(h_parts)).strip()
                    h_title = re.sub(r"^#+\\s*", "", h_title)
                    if h_title:
                        blocks.append({"type": "heading", "level": h_lvl, "text": h_title, "page": pno})
                    idx += 1
                    continue

                # Check bullet / ordered list start
                m_bul = BULLET_PREFIX_RE.match(plain)
                m_ord = ORDERED_LIST_RE.match(plain) if not m_bul else None
                if m_bul or (m_ord and it["x0"] <= col_left + body_size * 4.0):
                    flush_para()
                    marker = "- " if m_bul else f"{m_ord.group(1)} "  # type: ignore[union-attr]
                    item_body = m_bul.group(2) if m_bul else m_ord.group(2)  # type: ignore[union-attr]
                    # Collect continuation lines indented under this list item
                    last_l = it
                    while idx + 1 < len(ordered) and ordered[idx + 1]["kind"] == "line":
                        nxt = ordered[idx + 1]
                        if (
                            nxt.get("col", 0) == col_id
                            and 0 <= nxt["y0"] - last_l["y0"] <= global_line_step * 1.28
                            and nxt["x0"] >= it["x0"] + body_size * 0.3
                            and not BULLET_PREFIX_RE.match(nxt["plain"])
                            and not ORDERED_LIST_RE.match(nxt["plain"])
                            and classify_heading_level(nxt, pno) is None
                        ):
                            item_body = join_lines_dehyphenated(item_body, format_spans_markdown(nxt["spans"]))
                            last_l = nxt
                            idx += 1
                        else:
                            break
                    blocks.append({"type": "list_item", "text": f"{marker}{item_body.strip()}", "page": pno})
                    idx += 1
                    continue

                # Regular body line: decide whether to continue cur_para_lines or start a new paragraph
                if cur_para_lines:
                    prev_ln = cur_para_lines[-1]
                    dy = it["y0"] - prev_ln["y0"]
                    same_col = col_id == cur_para_col
                    large_vgap = dy > global_line_step * 1.32 or dy < -body_size * 0.5
                    font_jump = abs(it["size"] - prev_ln["size"]) >= 1.5
                    mono_jump = (it["mono_ratio"] >= 0.85) != (prev_ln["mono_ratio"] >= 0.85)
                    prev_short = prev_ln["x1"] < col_right - body_size * 4.0
                    prev_ends_sent = bool(TERMINAL_PUNCT_RE.search(prev_ln["plain"].rstrip()))
                    curr_indented = (it["x0"] - col_left) > body_size * 0.75
                    curr_starts_cap = bool(re.match(r'^["“«\\(\\[]?[A-ZÀ-ÖØ-Þ0-9]', plain))
                    is_caption_start = bool(CAPTION_RE.match(plain))

                    should_break = (
                        (not same_col)
                        or large_vgap
                        or font_jump
                        or mono_jump
                        or is_caption_start
                        or (curr_indented and (prev_ends_sent or prev_short))
                        or (prev_short and prev_ends_sent and curr_starts_cap)
                    )
                    if should_break:
                        flush_para()

                if not cur_para_lines:
                    cur_para_col = col_id
                cur_para_lines.append(it)
                idx += 1

            flush_para()

        # Pass 3: Stitch paragraphs broken across column/page breaks or interrupted by floating figures/tables
        stitched: List[Dict[str, Any]] = []
        for blk in blocks:
            if blk["type"] == "paragraph" and stitched:
                # Look back past any intervening floating image/table/caption blocks (common in LaTeX [t]/[b] floats)
                target_idx = len(stitched) - 1
                while target_idx >= 0 and stitched[target_idx]["type"] in ("image", "table", "caption"):
                    target_idx -= 1
                if target_idx >= 0 and stitched[target_idx]["type"] == "paragraph":
                    prev_plain = stitched[target_idx].get("plain", stitched[target_idx]["text"]).rstrip()
                    curr_plain = blk.get("plain", blk["text"]).lstrip()
                    prev_incomplete = not bool(TERMINAL_PUNCT_RE.search(prev_plain))
                    prev_hyphen = bool(re.search(r"[A-Za-zÀ-ÖØ-öø-ÿ]{2,}-$", prev_plain))
                    curr_cont = bool(re.match(r"^[a-zà-öø-ÿ,\\)\\]]", curr_plain))
                    if (prev_incomplete and curr_cont) or prev_hyphen:
                        stitched[target_idx]["text"] = join_lines_dehyphenated(stitched[target_idx]["text"], blk["text"])
                        stitched[target_idx]["plain"] = join_lines_dehyphenated(prev_plain, curr_plain)
                        continue
            stitched.append(blk)

        # Pass 4: Emit clean Markdown + exact parallel 1-based linePages
        md_lines = [f"# {doc_title}", ""]
        line_pages = [1, 1]

        heading_count = sum(1 for b in stitched if b["type"] == "heading")

        # If a multi-page PDF had literally zero headings detected, insert light page headings so
        # SlideFlow doesn't dump 20 pages into a single giant slide.
        insert_page_fallback = heading_count == 0 and page_count > 2
        last_fallback_page = 0

        prev_type = "heading"
        for blk in stitched:
            btype = blk["type"]
            bpno = int(blk["page"])

            if insert_page_fallback and bpno != last_fallback_page:
                if md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                md_lines.append(f"## Page {bpno}")
                line_pages.append(bpno)
                md_lines.append("")
                line_pages.append(bpno)
                last_fallback_page = bpno
                prev_type = "heading"

            if btype == "heading":
                # Skip duplicate H1 matching doc_title on page 1
                if bpno == 1 and norm_heading_key(blk["text"]) == norm_heading_key(doc_title):
                    continue
                if md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                hashes = "#" * max(2, min(4, int(blk["level"])))
                md_lines.append(f"{hashes} {blk['text']}")
                line_pages.append(bpno)
                md_lines.append("")
                line_pages.append(bpno)
            elif btype == "list_item":
                if prev_type != "list_item" and md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                md_lines.append(blk["text"])
                line_pages.append(bpno)
            elif btype == "table":
                if md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                for tl in blk["text"].split("\\n"):
                    md_lines.append(tl)
                    line_pages.append(bpno)
                md_lines.append("")
                line_pages.append(bpno)
            elif btype == "image":
                if md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                md_lines.append(f"![Figure](slideflow-pdf-asset://{blk['asset_id']})")
                line_pages.append(bpno)
                md_lines.append("")
                line_pages.append(bpno)
            elif btype == "caption":
                if md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                txt = blk["text"].strip()
                if not (txt.startswith("*") and txt.endswith("*")):
                    txt = f"*{txt}*"
                md_lines.append(txt)
                line_pages.append(bpno)
                md_lines.append("")
                line_pages.append(bpno)
            elif btype == "code":
                if md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                md_lines.append("\`\`\`")
                line_pages.append(bpno)
                for cl in blk["text"].split("\\n"):
                    md_lines.append(cl)
                    line_pages.append(bpno)
                md_lines.append("\`\`\`")
                line_pages.append(bpno)
                md_lines.append("")
                line_pages.append(bpno)
            else:
                if prev_type == "list_item" and md_lines and md_lines[-1] != "":
                    md_lines.append("")
                    line_pages.append(bpno)
                md_lines.append(blk["text"])
                line_pages.append(bpno)
                md_lines.append("")
                line_pages.append(bpno)

            prev_type = btype

        while len(md_lines) > 1 and md_lines[-1] == "":
            md_lines.pop()
            line_pages.pop()

        return {
            "version": CONVERTER_VERSION,
            "title": doc_title,
            "pageCount": page_count,
            "markdown": "\\n".join(md_lines) + "\\n",
            "linePages": line_pages,
            "assets": assets_meta,
        }
    finally:
        doc.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="SlideFlow PDF -> Markdown converter")
    parser.add_argument("pdf_path", help="Path to input PDF file")
    parser.add_argument("--assets-dir", required=True, help="Directory for content-addressed extracted figures")
    parser.add_argument("--output-json", default="", help="Optional path to write JSON result (stdout if omitted)")
    args = parser.parse_args()

    res = convert_pdf_to_markdown(Path(args.pdf_path).resolve(), Path(args.assets_dir).resolve())
    payload = json.dumps(res, ensure_ascii=False)
    if args.output_json:
        out_p = Path(args.output_json).resolve()
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(payload, encoding="utf-8")
    else:
        sys.stdout.buffer.write(payload.encode("utf-8"))
        sys.stdout.buffer.write(b"\\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;

export function getPdfConverterScriptPath(pluginDirAbsPath: string): string {
	return path.resolve(path.join(pluginDirAbsPath, PDF_CONVERTER_FILENAME));
}

export function ensurePdfConverterScript(pluginDirAbsPath: string): string {
	const scriptPath = getPdfConverterScriptPath(pluginDirAbsPath);
	const expectedMarker = `# SLIDEFLOW_PDF_CONVERTER_VERSION=${PDF_CONVERTER_VERSION}`;
	try {
		if (fs.existsSync(scriptPath)) {
			const existing = fs.readFileSync(scriptPath, "utf8");
			if (existing.includes(expectedMarker) && existing === PDF_CONVERTER_SCRIPT) {
				return scriptPath;
			}
		}
	} catch {
		// rewrite below
	}
	fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
	fs.writeFileSync(scriptPath, PDF_CONVERTER_SCRIPT, "utf8");
	return scriptPath;
}
