/**
 * Roof truss layout reader (prototype).
 *
 * The layout is a plan view: every truss is a bar (two or more parallel lines whose spacing is the
 * truss thickness), girders carry bars that end on them, and dimension strings ("52-00-00") sit next
 * to a dimension line of that length. From this the reader finds
 *   - the drawing scale,
 *   - which truss bars end on a girder bar (who hangs from whom) and where along the girder,
 *   - the connector callouts (JUS210-2, HUS26) next to each junction.
 *
 * Positions along a girder are matched to the hanger positions printed on the engineering sheet, so the
 * layout only has to be right about the ORDER and SPACING of the trusses, not about the origin.
 * Limits: bars at right angles only (no skewed trusses yet), one layout page.
 */

import { extractSegments } from './pdfVectors';
import type { PdfPageLike, Segment } from './pdfVectors';
import { isHungEnd, isUpliftHungEnd } from './connections';
import type { PdfJob } from './types';

export interface LayoutWord {
  text: string;
  x: number;
  y: number;
  /** advance length along the text direction */
  w: number;
  /** font size */
  h: number;
  rotated: boolean;
  /** direction of the text in radians (0 = left to right, PI/2 = bottom to top) */
  angle?: number;
}

export interface LayoutPage {
  words: LayoutWord[];
  segments: Segment[];
}

/** The part of a pdf.js page this module uses. */
export interface LayoutPageSource extends PdfPageLike {
  getTextContent(): Promise<{ items: Array<{ str?: string; transform?: number[]; width?: number }> }>;
}

export async function readLayoutPage(page: LayoutPageSource, OPS: Record<string, number>): Promise<LayoutPage> {
  const content = await page.getTextContent();
  const words: LayoutWord[] = [];
  for (const it of content.items) {
    if (typeof it.str !== 'string' || it.str.trim() === '' || !it.transform) continue;
    const [a, b] = it.transform;
    words.push({
      text: it.str.trim(),
      x: it.transform[4],
      y: it.transform[5],
      w: it.width ?? 0,
      h: Math.hypot(a, b),
      rotated: Math.abs(b) > Math.abs(a),
      angle: Math.atan2(b, a),
    });
  }
  return { words: joinLetters(words), segments: await extractSegments(page, OPS) };
}

/**
 * Some layouts write a label letter by letter ("A", "0", "1", "-", "G" as separate text items), upright, turned
 * or at any angle. Items with the same direction that lie on one line and follow each other with less than a
 * third of a letter's height between them are one word.
 */
export function joinLetters(words: LayoutWord[]): LayoutWord[] {
  const out: LayoutWord[] = [];
  const angleOf = (w: LayoutWord) => w.angle ?? (w.rotated ? Math.PI / 2 : 0);
  // items of one direction (within 1.5 degrees)
  const groups: LayoutWord[][] = [];
  for (const w of [...words].sort((p, q) => angleOf(p) - angleOf(q))) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(angleOf(w) - angleOf(last[0])) < (1.5 * Math.PI) / 180) last.push(w);
    else groups.push([w]);
  }
  for (const group of groups) {
    const theta = angleOf(group[0]);
    const [cos, sin] = [Math.cos(theta), Math.sin(theta)];
    const along = (w: LayoutWord) => w.x * cos + w.y * sin;
    const across = (w: LayoutWord) => -w.x * sin + w.y * cos;
    // one line: the same position across the direction of the text
    const lines: LayoutWord[][] = [];
    for (const w of [...group].sort((p, q) => across(p) - across(q))) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(across(w) - across(last[0])) <= 0.6) last.push(w);
      else lines.push([w]);
    }
    for (const line of lines) {
      let cur: LayoutWord | null = null;
      for (const w of [...line].sort((p, q) => along(p) - along(q))) {
        const gap: number = cur ? along(w) - (along(cur) + cur.w) : Infinity;
        if (cur && gap <= cur.h * 0.35 && gap >= -cur.h * 0.5 && Math.abs(w.h - cur.h) < 0.5) {
          cur = { ...cur, text: cur.text + w.text, w: along(w) + w.w - along(cur) };
        } else {
          if (cur) out.push(cur);
          cur = w;
        }
      }
      if (cur) out.push(cur);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scale
// ---------------------------------------------------------------------------

const DIM = /^(\d+)-(\d+)-(\d+)$/;

function dimInches(text: string): number | null {
  const m = text.match(DIM);
  if (!m || Number(m[2]) > 11 || Number(m[3]) > 15) return null; // rejects phone numbers
  return Number(m[1]) * 12 + Number(m[2]) + Number(m[3]) / 16;
}

/** Other ways a dimension is written: 28'4", 40' (feet and inches), 7400 (millimetres, on drawings that use them). */
const DIM_FEET = /^(\d+)'\s*(?:(\d+)(?:(?:-|\s+)(\d+)\/(\d+))?\s*")?$/;
const DIM_MM = /^\d{3,5}$/;
function dimInchesExtended(text: string, mm: boolean): number | null {
  const strict = dimInches(text);
  if (strict !== null) return strict;
  const m = text.match(DIM_FEET);
  if (m) return Number(m[1]) * 12 + Number(m[2] ?? 0) + (m[3] ? Number(m[3]) / Number(m[4]) : 0);
  if (mm && DIM_MM.test(text) && Number(text) >= 300) return Number(text) / 25.4;
  return null;
}

const isH = (s: Segment) => Math.abs(s.y1 - s.y2) < 0.05;
const isV = (s: Segment) => Math.abs(s.x1 - s.x2) < 0.05;
const segLen = (s: Segment) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1);

/** Truss spacings (inches) a roof is framed at. */
const STANDARD_SPACINGS = [12, 16, 19.2, 24, 32, 48];

/** How many gaps between neighbouring parallel bars come to a standard truss spacing at this scale. */
function spacingMatches(bars: Bar[], scale: number): number {
  let hits = 0;
  for (const axis of ['h', 'v'] as const) {
    const same = bars.filter((b) => b.axis === axis).sort((p, q) => p.c - q.c);
    for (let i = 1; i < same.length; i++) {
      const p = same[i - 1];
      const q = same[i];
      const overlap = Math.min(p.a1, q.a1) - Math.max(p.a0, q.a0);
      if (overlap < 0.5 * Math.min(p.a1 - p.a0, q.a1 - q.a0)) continue;
      const inches = (q.c - p.c) * scale;
      if (STANDARD_SPACINGS.some((sp) => Math.abs(inches - sp) <= sp * 0.03)) hits++;
    }
  }
  return hits;
}

/**
 * inches per PDF point, from the dimension strings and the dimension lines beside them.
 * A schedule or legend table beside the plan also has dimension strings next to lines (table rows), and
 * can outvote the plan; the plan's scale is the candidate at which neighbouring trusses are a standard
 * spacing apart.
 */
export function inferScale(layout: LayoutPage): number | null {
  // the usual 9-07-00 dimensions first; feet-and-inches and then millimetres only where those give no scale
  return inferScaleWith(layout, 'strict') ?? inferScaleWith(layout, 'feet') ?? inferScaleWith(layout, 'mm');
}

function inferScaleWith(layout: LayoutPage, mode: 'strict' | 'feet' | 'mm'): number | null {
  const votes = new Map<number, number>();
  for (const w of layout.words) {
    const inches = mode === 'strict' ? dimInches(w.text) : dimInchesExtended(w.text, mode === 'mm');
    if (inches === null || inches < 24) continue;
    const along = w.rotated ? w.y + w.w / 2 : w.x + w.w / 2;
    let best: { off: number; len: number } | null = null;
    for (const s of layout.segments) {
      if (w.rotated ? !isV(s) : !isH(s)) continue;
      const lo = w.rotated ? Math.min(s.y1, s.y2) : Math.min(s.x1, s.x2);
      const hi = w.rotated ? Math.max(s.y1, s.y2) : Math.max(s.x1, s.x2);
      if (along < lo - 1 || along > hi + 1 || segLen(s) < 20) continue;
      const off = w.rotated ? Math.abs(s.x1 - w.x) : Math.abs(s.y1 - w.y);
      if (off < 14 && (!best || off < best.off)) best = { off, len: segLen(s) };
    }
    if (best) {
      const key = Math.round((inches / best.len) * 100) / 100;
      votes.set(key, (votes.get(key) ?? 0) + 1);
    }
  }
  // votes within 2% of each other are one candidate
  const clusters: Array<{ scale: number; votes: number }> = [];
  for (const [k, n] of [...votes].sort((a, b) => a[0] - b[0])) {
    const last = clusters[clusters.length - 1];
    if (last && k <= last.scale * 1.02) {
      last.scale = (last.scale * last.votes + k * n) / (last.votes + n);
      last.votes += n;
    } else clusters.push({ scale: k, votes: n });
  }
  const candidates = clusters.filter((c) => c.votes >= 2).sort((a, b) => b.votes - a.votes).slice(0, 4); // at least two dimension lines must agree
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return Math.round(candidates[0].scale * 100) / 100;
  const bars = buildBars(layout.segments);
  const scored = candidates.map((c) => ({ ...c, hits: spacingMatches(bars, c.scale) }));
  const best = scored.sort((a, b) => b.hits - a.hits || b.votes - a.votes)[0];
  return Math.round(best.scale * 100) / 100;
}

// ---------------------------------------------------------------------------
// Bars (trusses in plan)
// ---------------------------------------------------------------------------

export interface Bar {
  axis: 'h' | 'v';
  /** centre across the bar (y for a horizontal bar, x for a vertical one) */
  c: number;
  /** extent along the bar */
  a0: number;
  a1: number;
  /** distance between the outer lines */
  thick: number;
}

const BAR_MIN_LENGTH = 6;
const DEFAULT_BAR_MERGE = 1.1; // lines closer than this belong to the same bar (a truss is 1 to 4 lines about 0.8 apart)

export function buildBars(segments: Segment[], BAR_MERGE = DEFAULT_BAR_MERGE): Bar[] {
  const bars: Array<Bar & { lo: number; hi: number }> = [];
  for (const s of segments) {
    if (segLen(s) < BAR_MIN_LENGTH) continue;
    const axis = isH(s) ? 'h' : isV(s) ? 'v' : null;
    if (!axis) continue;
    const c = axis === 'h' ? s.y1 : s.x1;
    const a0 = axis === 'h' ? Math.min(s.x1, s.x2) : Math.min(s.y1, s.y2);
    const a1 = axis === 'h' ? Math.max(s.x1, s.x2) : Math.max(s.y1, s.y2);
    const bar = bars.find((b) => b.axis === axis && c >= b.lo - BAR_MERGE && c <= b.hi + BAR_MERGE && a0 <= b.a1 + 1 && a1 >= b.a0 - 1);
    if (bar) {
      bar.lo = Math.min(bar.lo, c);
      bar.hi = Math.max(bar.hi, c);
      bar.a0 = Math.min(bar.a0, a0);
      bar.a1 = Math.max(bar.a1, a1);
    } else bars.push({ axis, c, a0, a1, thick: 0, lo: c, hi: c });
  }
  // lines can reach a bar through another bar: merge bars until none touch any more
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < bars.length && !merged; i++) {
      for (let j = i + 1; j < bars.length && !merged; j++) {
        const p = bars[i];
        const q = bars[j];
        if (p.axis !== q.axis) continue;
        const gap = Math.max(p.lo - q.hi, q.lo - p.hi);
        if (gap > BAR_MERGE || p.a0 > q.a1 + 1 || q.a0 > p.a1 + 1) continue;
        p.lo = Math.min(p.lo, q.lo);
        p.hi = Math.max(p.hi, q.hi);
        p.a0 = Math.min(p.a0, q.a0);
        p.a1 = Math.max(p.a1, q.a1);
        bars.splice(j, 1);
        merged = true;
      }
    }
  }
  return bars.map((b) => ({ axis: b.axis, c: (b.lo + b.hi) / 2, a0: b.a0, a1: b.a1, thick: b.hi - b.lo }));
}

// ---------------------------------------------------------------------------
// Linking
// ---------------------------------------------------------------------------

export interface LayoutConnection {
  girder: string;
  carried: string;
  /** position along the girder (inches), snapped to the engineering hanger position it matched */
  position: number;
  /** connector printed next to the junction (e.g. "JUS210-2"), when found */
  connector: string | null;
  /** the truss hangs askew: degrees from square (positive to the right, negative to the left), as a callout ("SK 75°") says */
  skew?: number;
  /** read from the bars at a position along an angled girder: the loads do not move it */
  byBar?: boolean;
  /** the layout marks the end of the truss that hangs here as its left end (true) or the other end as the left one (false) */
  leftEnd?: boolean;
}

export interface LayoutLinks {
  scale: number | null;
  connections: LayoutConnection[];
  /** why something could not be linked, for display */
  notes: string[];
}

const wordBox = (w: LayoutWord) =>
  w.rotated
    ? { x0: w.x - w.h, x1: w.x, y0: w.y, y1: w.y + w.w }
    : { x0: w.x, x1: w.x + w.w, y0: w.y, y1: w.y + w.h };

/** upside-down text runs to the left of its origin and stands below it: the word turned back to where it is drawn */
const asDrawn = (w: LayoutWord): LayoutWord =>
  w.angle !== undefined && Math.cos(w.angle) < -0.99 ? { ...w, x: w.x - w.w, y: w.y - w.h } : w;

function distBoxToBar(w: LayoutWord, b: Bar): number {
  const box = wordBox(w);
  const bx0 = b.axis === 'h' ? b.a0 : b.c - b.thick / 2;
  const bx1 = b.axis === 'h' ? b.a1 : b.c + b.thick / 2;
  const by0 = b.axis === 'h' ? b.c - b.thick / 2 : b.a0;
  const by1 = b.axis === 'h' ? b.c + b.thick / 2 : b.a1;
  const dx = Math.max(bx0 - box.x1, box.x0 - bx1, 0);
  const dy = Math.max(by0 - box.y1, box.y0 - by1, 0);
  return Math.hypot(dx, dy);
}

// a series label can be followed by a note ("C04(6)24"O.C."): the label and the count are read from the start
const baseLabel = (text: string) => text.replace(/\(\d+\).*$/, '');
const CONNECTOR = /^[A-Z]{2,4}\d+[A-Z0-9-]*$/;
const SPACING_TOLERANCE = 2.5; // inches: a bar may be this far from where the printed hanger spacing puts it
const REFERENCE_SCALE = 1.86; // inches per point of the layout the label distances were tuned on
const SNAP = 1.5; // inches: a layout position this close to a printed hanger position is that hanger
const WIDE_SNAP = 3;
/** points of distance one tenth of a fit is worth when a truss drawn at an angle chooses its girder */
const FIT_WEIGHT = 300; // inches: the same for a girder whose bars are drawn a little off the printed spacing

/** The printed position nearest to an estimate, when within SNAP (two positions less than 2 SNAPs apart: the nearer one). */
function nearestWithin(positions: number[], est: number, tolerance = SNAP): number | undefined {
  let best: number | undefined;
  for (const e of positions) if (Math.abs(e - est) <= tolerance && (best === undefined || Math.abs(e - est) < Math.abs(best - est))) best = e;
  return best;
}

export function linkLayout(layout: LayoutPage, job: PdfJob): LayoutLinks {
  const notes: string[] = [];
  const scale = inferScale(layout);
  if (!scale) return { scale, connections: [], notes: ['Could not infer the drawing scale from the dimension lines.'] };

  // a truss is 1.5" thick on the drawing: lines up to that far apart (plus slack) are one bar
  const bars = buildBars(layout.segments, Math.max(DEFAULT_BAR_MERGE, (1.5 / scale) * 1.3));
  // distances between a label and its bar are about the same on the paper, i.e. fewer points on a small drawing
  const reach = (points: number) => points * Math.min(1, REFERENCE_SCALE / scale);
  const labels = new Set(job.trusses.map((t) => t.label.toUpperCase()));
  const labelWords = layout.words.filter((w) => labels.has(baseLabel(w.text).toUpperCase()));
  const connectors = layout.words.filter((w) => CONNECTOR.test(w.text) && !labels.has(w.text.toUpperCase()));

  // A bar is merged from every line in line with it, so a short girder can grow along a wall that runs on from it and take the
  // thickness of a line far away. At a girder's label the bar is read again from the lines that run side by side there.
  const pieces = new Map<string, Bar>();
  const pieceAt = (b: Bar, w: LayoutWord, minLength: number): Bar => {
    const along = b.axis === 'h' ? [w.x, w.x + (w.rotated ? 0 : w.w)] : [w.y, w.y + (w.rotated ? w.w : 0)];
    const at = (along[0] + along[1]) / 2;
    const lines = layout.segments
      .filter((g) => segLen(g) >= BAR_MIN_LENGTH && (b.axis === 'h' ? isH(g) : isV(g)))
      .map((g) => ({ c: b.axis === 'h' ? g.y1 : g.x1, a0: b.axis === 'h' ? Math.min(g.x1, g.x2) : Math.min(g.y1, g.y2), a1: b.axis === 'h' ? Math.max(g.x1, g.x2) : Math.max(g.y1, g.y2) }))
      .filter((l) => Math.abs(l.c - b.c) <= b.thick / 2 + 0.01 && l.a0 >= b.a0 - 0.01 && l.a1 <= b.a1 + 0.01);
    const cuts = [...new Set(lines.flatMap((l) => [l.a0, l.a1]))].sort((p, q) => p - q);
    const runs: Array<{ a0: number; a1: number; lo: number; hi: number }> = [];
    for (let i = 0; i + 1 < cuts.length; i++) {
      const on = lines.filter((l) => l.a0 <= cuts[i] + 0.01 && l.a1 >= cuts[i + 1] - 0.01).map((l) => l.c);
      if (on.length === 0) continue;
      const lo = Math.min(...on);
      const hi = Math.max(...on);
      const last = runs[runs.length - 1];
      if (last && cuts[i] <= last.a1 + 1 && Math.abs(hi - lo - (last.hi - last.lo)) <= 0.1) last.a1 = cuts[i + 1];
      else runs.push({ a0: cuts[i], a1: cuts[i + 1], lo, hi });
    }
    const here = runs.find((r) => at >= r.a0 && at <= r.a1);
    // only a piece clearly thinner than the merged bar, and still long enough for the girder's hanger positions
    if (!here || here.hi - here.lo < MIN_THICK || b.thick - (here.hi - here.lo) < 0.5 || here.a1 - here.a0 < minLength) return b;
    const key = `${b.axis} ${b.c} ${here.a0} ${here.a1}`;
    if (!pieces.has(key)) pieces.set(key, { axis: b.axis, c: (here.lo + here.hi) / 2, a0: here.a0, a1: here.a1, thick: here.hi - here.lo });
    return pieces.get(key)!;
  };

  /** the bars a truss label may annotate, best first: near the label, thickness close to the truss's plies */
  const barsOf = (w: LayoutWord, ply: number, minLength = 0): Bar[] => {
    const want = (ply * 1.5) / scale;
    const found: Array<{ bar: Bar; score: number }> = [];
    const name = baseLabel(w.text).toUpperCase();
    const hung = girders.get(name);
    const span = hung && hung.length > 1 ? ((hung[hung.length - 1] - hung[0]) / scale) * 0.9 : 0;
    for (const whole of bars) {
      if (whole.thick < MIN_THICK) continue; // dimension lines and brackets are single lines
      const b = hung ? pieceAt(whole, w, span) : whole;
      const d = distBoxToBar(w, b);
      if (d > reach(8)) continue;
      // text runs along the bar it names: rotated text names a vertical bar
      const alongText = b.axis === (w.rotated ? 'v' : 'h') ? 0 : 4;
      // a girder bar is at least as long as its printed hanger positions are wide: a stub (an arrow head, a tick) is not it
      const stub = b.a1 - b.a0 < minLength ? 6 : 0;
      found.push({ bar: b, score: d + Math.abs(b.thick - want) * 2 + alongText + stub });
    }
    // a label written just past the end of a short bar (a small drawing, a bar a few points long): in line with it
    if (found.length === 0) {
      const box = wordBox(w);
      const inLine = w.rotated ? 'v' : 'h';
      for (const b of bars) {
        if (b.thick < MIN_THICK || b.axis !== inLine) continue;
        const across = inLine === 'h' ? Math.max(box.y0 - b.c, b.c - box.y1, 0) : Math.max(box.x0 - b.c, b.c - box.x1, 0);
        const gap = inLine === 'h' ? Math.max(b.a0 - box.x1, box.x0 - b.a1, 0) : Math.max(b.a0 - box.y1, box.y0 - b.a1, 0);
        if (across > reach(3) || gap > reach(12) || b.a1 - b.a0 < minLength) continue;
        found.push({ bar: b, score: gap + across + Math.abs(b.thick - want) * 2 });
      }
    }
    return found.sort((p, q) => p.score - q.score).map((x) => x.bar);
  };
  const barOf = (w: LayoutWord, ply: number): Bar | null => barsOf(w, ply)[0] ?? null;

  const plyOf = (label: string) => job.trusses.find((t) => t.label.toUpperCase() === label)?.ply ?? 1;
  const girders = new Map<string, number[]>();
  for (const t of job.trusses) if (t.hangerLoads.length) girders.set(t.label.toUpperCase(), [...new Set(t.hangerLoads.map((h) => h.position))].sort((a, b) => a - b));

  const loadsAt = (girder: string, position: number) =>
    (job.trusses.find((t) => t.label.toUpperCase() === girder && t.hangerLoads.length > 0)?.hangerLoads ?? [])
      .filter((h) => Math.abs(h.position - position) <= 0.5)
      .map((h) => h.load);
  /** How far the hung-end reaction of a truss is from a load (0 = equal); `net` also tries the reaction less the uplift. */
  const fit = (carried: string, loads: number[], net = false) => {
    const ends = job.trusses.filter((t) => t.label.toUpperCase() === carried).flatMap((t) => t.supports.filter(isHungEnd));
    let best = Infinity;
    for (const e of ends) {
      for (const l of loads) {
        const down = e.down as number;
        best = Math.min(best, Math.abs(down - l) / Math.max(l, 1), net ? Math.abs(down + (e.uplift ?? 0) - l) / Math.max(l, 1) : Infinity);
      }
    }
    return best;
  };
  /** (hung-end reaction - load) / load for the end that is nearest the load, or null when the truss has no hung end */
  const signedGap = (carried: string, loads: number[]): number | null => {
    const ends = job.trusses.filter((t) => t.label.toUpperCase() === carried).flatMap((t) => t.supports.filter(isHungEnd));
    let best: number | null = null;
    for (const e of ends) for (const l of loads) {
      const gap = ((e.down as number) - l) / Math.max(l, 1);
      if (best === null || Math.abs(gap) < Math.abs(best)) best = gap;
    }
    return best;
  };

  // Direction of the printed positions along a girder bar from how the girder is supported (see directionHint):
  // the bars the girder could rest on are the bars next to the label of another girder.
  const endTriangles = endMarkers(layout.segments);
  // When the supports do not say, the small triangle the sheet draws on the axis of the girder marks its left end: the trusses
  // it carries lie to one side of that triangle, and the positions grow away from it.
  const markerHint = (girder: string, gBar: Bar): 1 | -1 | null => {
    const lengthPts = Math.max(0, ...(girders.get(girder) ?? [0])) / scale + 3;
    const alongOf = (m: { x: number; y: number }) => (gBar.axis === 'h' ? m.x : m.y);
    const across = (m: { x: number; y: number }) => (gBar.axis === 'h' ? m.y : m.x);
    const on = endTriangles.filter((m) => m.small && Math.abs(across(m) - gBar.c) <= 1.5 + gBar.thick / 2 && alongOf(m) >= gBar.a0 - 2 && alongOf(m) <= gBar.a1 + 2);
    // (the one beside the label of the girder: further along its bar lie the ends of other trusses)
    const own = labelWords.filter((w) => baseLabel(w.text).toUpperCase() === girder);
    const beside = on.filter((m) => own.map(asDrawn).some((w) => Math.hypot(w.x - m.x, w.y - m.y) <= reach(8)));
    if (beside.length !== 1) return null;
    const t = alongOf(beside[0]);
    // the trusses hang on one side of the girder: the bars that start at its line and run to that side, each side judged alone
    const verdicts = [0, 1].map((side) => {
      const mine = bars.filter(
        (b) => b.thick >= MIN_THICK && b.axis !== gBar.axis && (side === 0 ? b.a0 - gBar.c : gBar.c - b.a1) >= -1.2 && (side === 0 ? b.a0 - gBar.c : gBar.c - b.a1) <= 3 && Math.abs(b.c - t) <= lengthPts && Math.abs(b.c - t) > 0.5
      );
      const below = mine.filter((b) => b.c < t).length;
      return mine.length >= 2 && (below === 0 || below === mine.length) ? (below > 0 ? -1 : 1) : 0;
    });
    const found = verdicts.filter((v) => v !== 0);
    if (found.length > 0) return found.length === 1 ? (found[0] as 1 | -1) : null;
    // too few bars start at the girder to tell its side: a triangle at one end of the girder bar marks that end as the left one
    if (Math.abs(t - gBar.a0) <= 2.5) return 1;
    if (Math.abs(t - gBar.a1) <= 2.5) return -1;
    return null;
  };
  const hintFor = (girder: string, gBar: Bar) =>
    directionHint(
      job,
      girder,
      gBar,
      bars.filter((b) => b.thick >= MIN_THICK && labelled.some((l) => girders.has(l.label) && l.label !== girder && distBoxToBar(l.w, b) <= reach(14)))
    ) ?? markerHint(girder, gBar);

  const canBeCarried = (label: string) => {
    const ts = job.trusses.filter((t) => t.label.toUpperCase() === label);
    return ts.length === 0 || ts.some((t) => t.supports.some((x) => isHungEnd(x) || isUpliftHungEnd(x)));
  };

  // bars carrying a label
  const spanOf = (label: string) => {
    const p = girders.get(label);
    return p && p.length > 1 ? ((p[p.length - 1] - p[0]) / scale) * 0.9 : 0;
  };
  const labelled = labelWords.map((w) => {
    const label = baseLabel(w.text).toUpperCase();
    return { w, label, bar: barsOf(w, plyOf(label), spanOf(label))[0] ?? null };
  });
  const seen = new Set<string>();
  const connections: LayoutConnection[] = [];

  /** The name written at a short piece of a merged bar: the lines of a truss that end on the girder. */
  const stubName = (b: Bar, gBar: Bar, girder: string): string | null => {
    const v = b.axis === 'v';
    const lines = layout.segments
      .filter((s) => segLen(s) >= BAR_MIN_LENGTH && (v ? isV(s) : isH(s)) && Math.abs((v ? s.x1 : s.y1) - b.c) <= b.thick / 2 + 0.01)
      .map((s) => ({ c: v ? s.x1 : s.y1, a0: v ? Math.min(s.y1, s.y2) : Math.min(s.x1, s.x2), a1: v ? Math.max(s.y1, s.y2) : Math.max(s.x1, s.x2) }));
    for (const end of ['a0', 'a1'] as const) {
      const meet = lines.filter((l) => Math.abs(l[end] - gBar.c) <= 0.3);
      const cs = meet.map((l) => l.c);
      const thick = Math.max(...cs) - Math.min(...cs);
      if (meet.length < 2 || thick < MIN_THICK || b.thick - thick < 2) continue;
      const stub: Bar = { axis: b.axis, c: (Math.max(...cs) + Math.min(...cs)) / 2, a0: Math.min(...meet.map((l) => l.a0)), a1: Math.max(...meet.map((l) => l.a1)), thick };
      const named = labelled.filter(
        (l) => l.label !== girder && canBeCarried(l.label) && seriesSize(l.w.text) === 1 && l.w.rotated === v && Math.abs(thick - (plyOf(l.label) * 1.5) / scale) <= 0.2 && distBoxToBar(l.w, stub) <= 0.5
      );
      if (named.length === 1) return named[0].label;
    }
    return null;
  };

  for (const g of labelled.filter((l) => girders.has(l.label) && l.bar)) {
    const gBar = g.bar!;
    const expected = girders.get(g.label)!;
    // bars at right angles that cross or end on this girder bar
    const attached = bars.filter((b) => {
      if (b.axis === gBar.axis || b.thick < MIN_THICK) return false;
      const onGirder = b.c >= gBar.a0 - 0.3 && b.c <= gBar.a1 + 0.3; // its centre line lies along the girder (a bar past the end is what the girder rests on)
      const reach = 1.5 + gBar.thick / 2; // a bar ends on the face of the girder, not on its centre line
      const reaches = b.a0 - reach <= gBar.c && b.a1 + reach >= gBar.c; // it crosses or ends on the girder
      return onGirder && reaches;
    });

    // a label stands at its bar or at the far end of it: never further from the girder than the hanger bars are long
    const lengths = attached.map((b) => b.a1 - b.a0).sort((p, q) => p - q);
    const typical = lengths.length > 0 ? lengths[Math.floor(lengths.length / 2)] : 0;
    // label of each attached bar. A bar that ends on the girder is labelled anywhere along it (the label
    // often sits at the far end); a bar that runs on past the girder is labelled only next to the girder.
    const sides = attached.map((b) => {
      const crosses = b.a0 < gBar.c - 3 && b.a1 > gBar.c + 3;
      // a line running far beyond the length of the hanger bars (a wall) takes only a label that stands near the girder
      const long = !crosses && typical > 0 && b.a1 - b.a0 > typical * 4;
      // A short truss drawn in line with a wall is merged into its bar, which then seems to run on past the girder. The truss's
      // own two lines end on the girder, clearly closer together than the merged bar is thick, and its name stands at them.
      const own = crosses ? stubName(b, gBar, g.label) : null;
      if (own) return { b, label: own };
      let best: { label: string; d: number } | null = null;
      for (const l of labelled) {
        if (l.label === g.label) continue;
        // a truss with no hung end cannot hang from a girder: its label here belongs to a truss the girder itself rests on
        if (!canBeCarried(l.label)) continue;
        // a label written at an angle names a truss drawn along a diagonal, not the bar beside it
        if (l.w.angle !== undefined && Math.abs(Math.sin(2 * l.w.angle)) > 0.1) continue;
        const owns = l.bar === b && seriesSize(l.w.text) === 1; // the label sits at this very bar (a run label stands among many)
        // a plain label written right on another bar of the girder (more than a point nearer) is that bar's name, even where its own bar is another
        if (owns && attached.some((o) => o !== b && distBoxToBar(l.w, o) + 1 < distBoxToBar(l.w, b))) continue;
        // a label that belongs to another bar along the girder (the next truss over) does not name a bar across it
        // (unless the label stands inside this very bar, along its direction, and its own bar is only a line across the text: the text names the bar it lies in)
        const textAxis = l.w.rotated ? 'v' : 'h';
        if (!owns && l.bar && l.bar !== gBar && l.bar.axis === gBar.axis && !(b.axis === textAxis && l.bar.axis !== textAxis && distBoxToBar(l.w, b) <= 0.3)) continue;
        // a bar that runs on past the girder has its name written in line with it, just past either end
        const across = b.axis === 'h' ? l.w.y : l.w.x;
        const along = b.axis === 'h' ? l.w.x : l.w.y;
        const inLine = crosses && Math.abs(across - b.c) <= reach(5) && (along > b.a1 ? along - b.a1 : b.a0 - along) <= reach(14) && (along > b.a1 || along < b.a0);
        if (crosses && !owns && !inLine && distBoxToBar(l.w, gBar) > reach(14)) continue;
        if (long && distBoxToBar(l.w, gBar) > typical + reach(14)) continue;
        const d = owns ? distBoxToBar(l.w, b) * 0.001 : distBoxToBar(l.w, b);
        // a plain label standing at another bar of this girder names that bar, not the next one over
        if (!owns && seriesSize(l.w.text) === 1 && l.bar && l.bar !== b && attached.includes(l.bar) && distBoxToBar(l.w, l.bar) <= distBoxToBar(l.w, b)) continue;
        if ((owns || d <= reach(crosses ? 8 : 12)) && (!best || d < best.d)) best = { label: l.label, d };
      }
      // a bar taken by text written across it (the name of the truss at its end) is the bar of an upside-down name written along
      // it, where that name is drawn
      const across2 = best && labelled.some((l) => l.label === best!.label && l.w.rotated !== (b.axis === 'v') && distBoxToBar(l.w, b) <= 0.3);
      if (across2) {
        const along2 = labelled.find((l) => l.label !== g.label && canBeCarried(l.label) && seriesSize(l.w.text) === 1 && l.w.angle !== undefined && Math.cos(l.w.angle) < -0.99 && b.axis === 'h' && distBoxToBar(asDrawn(l.w), b) <= reach(3));
        if (along2) return { b, label: along2.label };
      }
      return { b, label: best?.label ?? null };
    });

    // No bar of this girder is named: names written upside down are boxed on the wrong side of their bars. Where such a name
    // is drawn it stands at the far end of its bar.
    if (sides.every((s) => !s.label)) {
      for (const s of sides) {
        const names = new Set(
          labelled
            .filter((l) => l.label !== g.label && canBeCarried(l.label) && seriesSize(l.w.text) === 1 && l.w.angle !== undefined && Math.cos(l.w.angle) < -0.99)
            .filter((l) => s.b.axis === 'h' && distBoxToBar(asDrawn(l.w), s.b) <= reach(3))
            .map((l) => l.label)
        );
        if (names.size === 1) s.label = [...names][0];
      }
    }

    const byLabel = new Map<string, number[]>();
    for (const s of sides) if (s.label) byLabel.set(s.label, [...(byLabel.get(s.label) ?? []), s.b.c]);

    // One mapping from the coordinate along the girder to the printed positions for the whole girder: the bars of
    // all labels together fix the direction and the origin (a label with one bar alone could be any position).
    const allAlong = [...new Set([...byLabel.values()].flat().map((c) => Math.round(c * 100) / 100))].sort((a, b) => a - b);
    // bars of the other girders: the one a girder is hung from is among them
    const hint = hintFor(g.label, gBar);
    // the label of the bar at each coordinate
    const labelAt = new Map<number, string>();
    for (const [label, coords] of byLabel) for (const c of coords) labelAt.set(Math.round(c * 100) / 100, label);
    let shared: { offset: number; sign: number; hits: number; mismatch: number; endErr: number } | null = null;
    // where the girder's left end must land: the sheet says how far the truss reaches beyond its left bearing
    const overhang = job.trusses.find((t) => t.label.toUpperCase() === g.label && t.hangerLoads.length > 0)?.leftOverhang;
    // Bars drawn a little off the printed spacing (centres of merged lines): when the printed positions are not all found
    // within the usual tolerance, the mapping is searched again with a wider one.
    let tol = SNAP;
    for (const pass of [SNAP, WIDE_SNAP]) {
      if (pass !== SNAP && (!shared || (shared as { hits: number }).hits >= expected.length * 0.95)) break;
      const strict = shared;
      shared = null;
      tol = pass;
      for (const sign of [1, -1]) {
        for (const anchor of allAlong) {
          for (const p0 of expected) {
            const offset = p0 - sign * anchor * scale;
            const matched = new Set<number>();
            let mismatch = 0; // how badly the trusses labelled at those bars fit the loads at the positions they land on
            for (const a of allAlong) {
              const p = nearestWithin(expected, sign * a * scale + offset, tol);
              if (p === undefined) continue;
              matched.add(p);
              const fitted = fit(labelAt.get(a) ?? '', loadsAt(g.label, p));
              mismatch += Number.isFinite(fitted) ? fitted : 1;
            }
            // most positions matched wins; then the best fit of the labelled trusses to the loads; then the supports' direction
            // the position the mapping gives the girder's left end against the printed overhang (a bar's two ends tell the direction)
            const endErr = overhang === undefined ? 0 : Math.abs(sign * (sign === 1 ? gBar.a0 : gBar.a1) * scale + offset + overhang);
            const better =
              !shared ||
              matched.size > shared.hits ||
              (matched.size === shared.hits && endErr < shared.endErr - END_TIE) ||
              (matched.size === shared.hits && Math.abs(endErr - shared.endErr) <= END_TIE && mismatch < shared.mismatch - 1e-9) ||
              (matched.size === shared.hits && Math.abs(endErr - shared.endErr) <= END_TIE && Math.abs(mismatch - shared.mismatch) <= 1e-9 && sign === hint && shared.sign !== hint);
            if (better) shared = { offset, sign, hits: matched.size, mismatch, endErr };
          }
        }
      }
  
      if (pass !== SNAP && strict && shared && (shared as { hits: number }).hits <= (strict as { hits: number }).hits) {
        shared = strict;
        tol = SNAP;
      }
    }

    // Bars drawn a little off the printed spacing (their centres are the middle of merged lines) can miss their position by more
    // than the tolerance. When as many labelled bars as printed positions are left unplaced, they are placed in order, as long as
    // the order along the girder stays the order of the positions.
    const byOrder = new Map<number, number>();
    if (shared) {
      const sh = shared as { offset: number; sign: number };
      const placed = new Map<number, number>();
      for (const a of allAlong) {
        const p = nearestWithin(expected, sh.sign * a * scale + sh.offset, tol);
        if (p !== undefined) placed.set(a, p);
      }
      // (a bar on the other side of the girder is a truss of another run: only bars on the side of the placed ones count)
      const leftOf = (a: number) => attached.find((b) => Math.abs(b.c - a) < 0.02)!.a0 < gBar.c - 3;
      const sideVotes = [...placed.keys()].filter((a) => leftOf(a)).length * 2 >= placed.size;
      const loose = allAlong.filter((a) => !placed.has(a) && leftOf(a) === sideVotes).sort((p, q) => sh.sign * (p - q));
      const free = expected.filter((p) => ![...placed.values()].includes(p)).sort((p, q) => p - q);
      if (loose.length > 0 && loose.length === free.length) {
        const all = new Map(placed);
        loose.forEach((a, i) => all.set(a, free[i]));
        const ordered = [...all.entries()].sort((p, q) => sh.sign * (p[0] - q[0])).map((e) => e[1]);
        if (ordered.every((p, i) => i === 0 || p > ordered[i - 1])) loose.forEach((a, i) => byOrder.set(a, free[i]));
      }
    }
    for (const [carried, coords] of byLabel) {
      const along = [...new Set(coords.map((c) => Math.round(c * 100) / 100))].sort((a, b) => a - b);
      let best: { hits: Array<[number, number]>; offset: number; sign: number } | null = null;
      if (shared) {
        const hits: Array<[number, number]> = [];
        for (const a of along) {
          // (a position given by order only to a truss whose hung end carries about that load)
          const q = byOrder.get(a);
          const p = nearestWithin(expected, shared!.sign * a * scale + shared!.offset, tol) ?? (q !== undefined && fit(carried, loadsAt(g.label, q), true) <= 0.3 ? q : undefined);
          if (p !== undefined) hits.push([a, p]);
        }
        if (hits.length > 0) best = { hits, offset: shared.offset, sign: shared.sign };
      }
      // this label's bars do not fit the shared mapping: try both directions with its own anchor
      // (one bar alone fits any position: next to a mapping fixed by other labels it is a bar that is no hanger)
      for (const sign of best || (shared && along.length === 1) ? [] : [1, -1]) {
        for (const p0 of expected) {
          const offset = p0 - sign * along[sign === 1 ? 0 : along.length - 1] * scale;
          const hits: Array<[number, number]> = [];
          for (const a of along) {
            const est = sign * a * scale + offset;
            const p = nearestWithin(expected, est);
            if (p !== undefined) hits.push([a, p]);
          }
          // next to a mapping fixed by other labels, a label's own reading must place every one of its bars
          if (shared && hits.length < along.length) continue;
          if (!best || hits.length > best.hits.length) best = { hits, offset, sign };
        }
      }
      if (!best || best.hits.length === 0) {
        // a single bar beside a mapping fixed by other labels is not a hanger: nothing to report
        if (!(shared && along.length === 1)) notes.push(`${g.label}: ${carried} ends on the girder but its spacing does not match the printed hanger positions.`);
        continue;
      }
      for (const [a, p] of best.hits) {
        const key = `${g.label}|${carried}|${p}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // connector next to the junction (centre of the carried bar on the girder edge)
        const jx = gBar.axis === 'h' ? a : gBar.c;
        const jy = gBar.axis === 'h' ? gBar.c : a;
        const near = connectors
          .map((c) => ({ c, d: Math.hypot(c.x + (c.rotated ? 0 : c.w / 2) - jx, c.y + (c.rotated ? c.w / 2 : c.h / 2) - jy) }))
          .filter((o) => o.d <= reach(14))
          .sort((p1, p2) => p1.d - p2.d)[0];
        connections.push({ girder: g.label, carried, position: p, connector: near?.c.text ?? null });
      }
    }
  }
  // Girders whose hanger loads were not all linked (a run of identical trusses is labelled once, the
  // trusses are labelled at their far end, ...) are read again by spacing and order.
  const tried = new Set<string>();
  for (const g of labelled.filter((l) => girders.has(l.label) && l.bar)) {
    if (tried.has(g.label)) continue;
    const mine = connections.filter((c) => c.girder === g.label);
    if (girders.get(g.label)!.every((p) => mine.some((c) => Math.abs(c.position - p) <= 0.5))) continue;
    for (const bar of barsOf(g.w, plyOf(g.label))) {
      const found = linkBySeries(layout, job, g.label, bar, bars, labelWords, girders.get(g.label)!, scale, (c, p) => Math.min(1, fit(c, loadsAt(g.label, p), true)), (c, p) => signedGap(c, loadsAt(g.label, p)), hintFor(g.label, bar));
      if (found.length === 0) continue;
      tried.add(g.label);
      for (let i = connections.length - 1; i >= 0; i--) if (connections[i].girder === g.label) connections.splice(i, 1);
      connections.push(...found);
      break;
    }
  }
  // Several labels came out for one position (labels of the other side of the girder, or of a neighbouring
  // run, are as near as the right one): keep the truss whose hung-end reaction fits the load on the girder.
  const resolved: LayoutConnection[] = [];
  for (const c of connections) {
    const same = connections.filter((o) => o.girder === c.girder && Math.abs(o.position - c.position) <= 0.5);
    if (same.length === 1 || resolved.some((r) => r.girder === c.girder && Math.abs(r.position - c.position) <= 0.5)) {
      if (same.length === 1) resolved.push(c);
      continue;
    }
    const loads = loadsAt(c.girder, c.position);
    const winner = [...same].sort((p, q) => fit(p.carried, loads) - fit(q.carried, loads))[0];
    resolved.push(winner);
  }

  // A second reading by order and spacing (labels that stand for a run of trusses, "T-50(2)") is kept for a
  // girder when it links every hanger load and explains the loads better than the label-per-bar reading.
  const mismatchOf = (list: LayoutConnection[], girder: string) => {
    const mine = list.filter((c) => c.girder === girder);
    if (mine.length === 0) return Infinity;
    return mine.reduce((sum, c) => sum + Math.min(1, fit(c.carried, loadsAt(girder, c.position), true)), 0) / mine.length;
  };
  const finalList = [...resolved];
  const considered = new Set<string>();
  for (const g of labelled.filter((l) => girders.has(l.label) && l.bar)) {
    if (considered.has(g.label)) continue;
    considered.add(g.label);
    const expected = girders.get(g.label)!;
    for (const bar of barsOf(g.w, plyOf(g.label))) {
      const alt = linkBySeries(layout, job, g.label, bar, bars, labelWords, expected, scale, (c, p) => Math.min(1, fit(c, loadsAt(g.label, p), true)), (c, p) => signedGap(c, loadsAt(g.label, p)), hintFor(g.label, bar));
      if (alt.length === 0) continue;
      if (mismatchOf(alt, g.label) + 0.05 < mismatchOf(finalList, g.label)) {
        for (let i = finalList.length - 1; i >= 0; i--) if (finalList[i].girder === g.label) finalList.splice(i, 1);
        finalList.push(...alt);
      }
      break;
    }
  }

  // A girder drawn at an angle (a hip girder, its label written along it): the jacks are bars along the axes that end on its
  // line, and the printed positions are distances along it from one end. The end that puts the bars on the printed
  // positions is the left one; every position must get a truss for the reading to count.
  const SNAP_DIAGONAL = 4;
  const DIAG_SLACK = 5; // a bar ends at the edge of the girder, the line is its axis
  for (const [gLabel, expectedAll] of girders) {
    let bestRead: { list: LayoutConnection[]; hits: number } | null = null;
    for (const w of labelWords.filter((x) => baseLabel(x.text).toUpperCase() === gLabel && x.angle !== undefined && Math.abs(Math.sin(2 * (x.angle as number))) > 0.1)) {
      const dir = { x: Math.cos(w.angle as number), y: Math.sin(w.angle as number) };
      const ends: Array<{ x: number; y: number; t: number }> = [];
      for (const sg of layout.segments) {
        const len = segLen(sg);
        if (len < 20 || Math.abs((sg.x2 - sg.x1) * dir.y - (sg.y2 - sg.y1) * dir.x) / len > 0.05) continue;
        if (Math.abs((w.x - sg.x1) * ((sg.y2 - sg.y1) / len) - (w.y - sg.y1) * ((sg.x2 - sg.x1) / len)) > reach(8)) continue;
        for (const e of [{ x: sg.x1, y: sg.y1 }, { x: sg.x2, y: sg.y2 }]) ends.push({ ...e, t: (e.x - w.x) * dir.x + (e.y - w.y) * dir.y });
      }
      if (ends.length < 2) continue;
      // other lines of the roof can run on in line with the girder: only the pieces that join up with the one at the label are the girder
      const pieces: Array<[number, number]> = [];
      for (let i = 0; i < ends.length; i += 2) pieces.push([Math.min(ends[i].t, ends[i + 1].t), Math.max(ends[i].t, ends[i + 1].t)]);
      pieces.sort((a, b) => a[0] - b[0]);
      const runs: Array<[number, number]> = [];
      for (const [lo, hi] of pieces) {
        const last = runs[runs.length - 1];
        if (last && lo <= last[1] + reach(30)) last[1] = Math.max(last[1], hi);
        else runs.push([lo, hi]);
      }
      const away = (r: [number, number]) => (r[0] > 0 ? r[0] : r[1] < 0 ? -r[1] : 0);
      const own = runs.reduce((a, b) => (away(b) < away(a) ? b : a));
      ends.splice(0, ends.length, ...ends.filter((e) => e.t >= own[0] && e.t <= own[1]));
      if (ends.length < 2) continue;
      const p0 = ends.reduce((a, b) => (b.t < a.t ? b : a));
      const p1 = ends.reduce((a, b) => (b.t > a.t ? b : a));
      const lineLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (lineLen < 20) continue;
      // the bars that meet the line, with the label of each
      const items = new Map<Bar, { label: string; tip: { x: number; y: number }; skew: number }>();
      for (const b of bars) {
        if (b.thick < MIN_THICK) continue;
        // where the bar meets the line: it ends there or runs on past it
        const dx = p1.x - p0.x;
        const dy = p1.y - p0.y;
        const u = b.axis === 'h' ? (b.c - p0.y) / dy : (b.c - p0.x) / dx;
        if (!Number.isFinite(u) || u < -0.02 || u > 1.02) continue;
        const tip = { x: p0.x + u * dx, y: p0.y + u * dy };
        const hitAt = b.axis === 'h' ? tip.x : tip.y;
        if (hitAt < b.a0 - DIAG_SLACK || hitAt > b.a1 + DIAG_SLACK) continue;
        // its label is the nearest one (it may stand at the far end of the bar, written across it)
        const named = labelled
          .filter((l) => l.label !== gLabel && canBeCarried(l.label))
          .map((l) => ({ l, d: distBoxToBar(asDrawn(l.w), b) }))
          .filter((o) => o.d <= reach(10))
          .sort((p, q) => p.d - q.d)[0];
        if (named) {
          // a bar square to an axis meets the line at the angle the line makes with that axis; the skew is its distance from square
          const drawn = (Math.atan(Math.abs(dy) / Math.abs(dx)) * 180) / Math.PI;
          // (only a girder whose angle the drawing prints beside it, "53.37": other hips are read as square; the printed value is exact)
          let acute = drawn;
          let printed = false;
          for (const o of layout.words) {
            if (!/^\d+\.\d+$/.test(o.text) || Math.hypot(o.x - (p0.x + p1.x) / 2, o.y - (p0.y + p1.y) / 2) > lineLen / 2 + reach(60)) continue;
            const v = Number(o.text);
            const exact = [v, 90 - v].find((a) => Math.abs(a - drawn) <= 0.7);
            if (exact !== undefined) { acute = exact; printed = true; }
          }
          const mag = Math.round((b.axis === 'h' ? 90 - acute : acute) * 100) / 100;
          const centre = (b.a0 + b.a1) / 2;
          const mid = b.axis === 'h' ? { x: centre, y: b.c } : { x: b.c, y: centre };
          const side = dx * (mid.y - tip.y) - dy * (mid.x - tip.x);
          items.set(b, { label: named.l.label, tip, skew: printed && mag > 0.5 ? (side >= 0 ? 1 : -1) * mag : 0 });
        }
      }
      for (const from of [p0, p1]) {
        const list: LayoutConnection[] = [];
        for (const { label, tip, skew } of items.values()) {
          const at = Math.hypot(tip.x - from.x, tip.y - from.y) * scale;
          // (positions an inch or two apart, the top and the bottom chord load of a hanger: the one the reaction fits)
          const nearest = Math.min(...expectedAll.map((e) => Math.abs(e - at)));
          const position = nearest > SNAP_DIAGONAL ? undefined : expectedAll.filter((e) => Math.abs(e - at) <= nearest + 1.5).sort((p, q) => fit(label, loadsAt(gLabel, p), true) - fit(label, loadsAt(gLabel, q), true) || Math.abs(p - at) - Math.abs(q - at))[0];
          if (position !== undefined) list.push({ girder: gLabel, carried: label, position, connector: null, byBar: true, ...(skew !== 0 ? { skew } : {}) });
        }
        // two trusses of one position, one each side of the girder, are read at two loads an inch or two apart: where both landed on
        // one of them and the other lies free, the one the free load fits better takes it
        for (const c of list) {
          const twin = list.find((o) => o !== c && o.position === c.position && o.carried !== c.carried);
          if (!twin) continue;
          const free = expectedAll.filter((e) => e !== c.position && Math.abs(e - c.position) <= 1.5 && !list.some((o) => o.position === e));
          if (free.length === 0) continue;
          const e = free[0];
          const keep = fit(c.carried, loadsAt(gLabel, c.position), true) + fit(twin.carried, loadsAt(gLabel, e), true);
          const swap = fit(c.carried, loadsAt(gLabel, e), true) + fit(twin.carried, loadsAt(gLabel, c.position), true);
          if (swap < keep) c.position = e; else twin.position = e;
        }
        // (a position next to a read one is its pair: a top and a bottom chord load; a position a bar cannot reach, the far end where
        // other girders hang, keeps the link the bars gave)
        const kept = finalList.filter((c) => c.girder === gLabel && !list.some((q) => Math.abs(q.position - c.position) <= 2.5));
        const covered = expectedAll.filter((e) => list.some((c) => Math.abs(c.position - e) <= 2.5) || kept.some((c) => Math.abs(c.position - e) <= 0.5)).length;
        if (covered === expectedAll.length && (!bestRead || list.length > bestRead.hits)) bestRead = { list: [...list, ...kept.filter(() => list.length >= 3)], hits: list.length };
      }
    }
    if (bestRead) {
      for (let i = finalList.length - 1; i >= 0; i--) if (finalList[i].girder === gLabel) finalList.splice(i, 1);
      finalList.push(...bestRead.list);
    }
  }

  // A truss drawn at an angle (a hip or a valley truss) is no bar along an axis, and its label is written along it.
  // It lands on the girder bar its line crosses; no spacing can be read from it, so it takes the hanger load of that
  // girder that is still without a truss and that its reaction fits best.
  const girdersWithBar = labelled.filter((l) => girders.has(l.label) && l.bar);
  const angledWords = labelWords.filter((w) => w.angle !== undefined && Math.abs(Math.sin(2 * w.angle)) > 0.1);
  // (a position taken by a jack read from its bar is still free for a hip when the jack fits it poorly and a neighbouring load,
  // an inch or so away and still unlinked, suits the jack: the jack hangs there, from its bottom chord, and the hip at its own load)
  const jackMovesAway = (girder: string, p: number) => {
    const taken = finalList.filter((c) => c.girder === girder && Math.abs(c.position - p) <= 0.5);
    if (taken.length !== 1 || taken[0].byBar) return false;
    const c = taken[0];
    const alt = (girders.get(girder) ?? []).filter((q) => q !== p && Math.abs(q - p) <= 1.5 && !finalList.some((o) => o.girder === girder && Math.abs(o.position - q) <= 0.5));
    return alt.some((q) => fit(c.carried, loadsAt(girder, q), true) <= 0.75 && fit(c.carried, loadsAt(girder, q), true) < fit(c.carried, loadsAt(girder, p), true) + 0.5);
  };
  const free = (girder: string) => girders.get(girder)!.filter((p) => !finalList.some((c) => c.girder === girder && Math.abs(c.position - p) <= 0.5) || jackMovesAway(girder, p));
  const landings = new Map<string, LayoutWord[]>();
  const wordCandidates = new Map<LayoutWord, Map<string, number>>();
  for (const w of angledWords) {
    const carried = baseLabel(w.text).toUpperCase();
    const dir = { x: Math.cos(w.angle as number), y: Math.sin(w.angle as number) };
    const candidates = new Map<string, number>();
    for (const s of layout.segments) {
      if (segLen(s) < BAR_MIN_LENGTH) continue;
      const sx = (s.x2 - s.x1) / segLen(s);
      const sy = (s.y2 - s.y1) / segLen(s);
      if (Math.abs(sx * dir.y - sy * dir.x) > 0.05) continue; // not along the text
      if (Math.abs((w.x - s.x1) * sy - (w.y - s.y1) * sx) > reach(8)) continue; // not next to the label
      for (const g of girdersWithBar) {
        if (g.label === carried || free(g.label).length === 0) continue;
        const gb = g.bar!;
        // where the line of the segment meets the centre line of the girder
        const t = gb.axis === 'h' ? (gb.c - s.y1) / (s.y2 - s.y1) : (gb.c - s.x1) / (s.x2 - s.x1);
        if (!Number.isFinite(t) || t < -0.02 || t > 1.02) continue;
        const px = s.x1 + t * (s.x2 - s.x1);
        const py = s.y1 + t * (s.y2 - s.y1);
        const along = gb.axis === 'h' ? px : py;
        if (along < gb.a0 - 1 || along > gb.a1 + 1) continue;
        // a girder with a free hanger load that the truss's reaction fits is the one it hangs from, whatever lies nearer
        const closest = Math.min(...free(g.label).map((p) => fit(carried, loadsAt(g.label, p), true)));
        const fits = closest <= 0.3 ? closest * FIT_WEIGHT : 1000;
        const d = Math.hypot(px - w.x, py - w.y) + fits;
        if (d <= reach(120) + fits && d < (candidates.get(g.label) ?? Infinity)) candidates.set(g.label, d);
      }
    }
    if (candidates.size > 0) wordCandidates.set(w, candidates);
  }
  // A girder can take no more of these trusses than it has free loads they fit (two hips of the same size lie at opposite
  // ends of a roof, and the nearer girder may already have its own): words with the fewest girders to choose from go first.
  const landed = new Map<string, number>();
  const byChoice = [...wordCandidates].sort((p, q) => p[1].size - q[1].size || Math.min(...p[1].values()) - Math.min(...q[1].values()));
  for (const [w, candidates] of byChoice) {
    const carried = baseLabel(w.text).toUpperCase();
    const room = (g: string) => free(g).filter((p) => fit(carried, loadsAt(g, p), true) <= 0.3).length - (landed.get(g) ?? 0);
    const sorted = [...candidates].sort((p, q) => p[1] - q[1]);
    const pick = sorted.find(([g, d]) => d < 1000 && room(g) > 0) ?? [...sorted].filter(([, d]) => d < 1000).sort((p, q) => room(q[0]) - room(p[0]) || p[1] - q[1])[0] ?? sorted[0];
    landed.set(pick[0], (landed.get(pick[0]) ?? 0) + 1);
    landings.set(pick[0], [...(landings.get(pick[0]) ?? []), w]);
    // a hip drawn at the corner where two girders meet hangs from both: the other girder, about as near, with a load it fits
    for (const [g, d] of sorted) {
      if (g === pick[0] || d >= 1000 || d > pick[1] + 10 || room(g) <= 0) continue;
      landed.set(g, (landed.get(g) ?? 0) + 1);
      landings.set(g, [...(landings.get(g) ?? []), w]);
    }
  }
  for (const [girder, words] of landings) {
    for (const w of words) {
      const carried = baseLabel(w.text).toUpperCase();
      const open = free(girder);
      if (open.length === 0) break;
      const position = [...open].sort((p, q) => fit(carried, loadsAt(girder, p), true) - fit(carried, loadsAt(girder, q), true))[0];
      finalList.push({ girder, carried, position, connector: null });
    }
  }
  // Two trusses on one position, one of them a jack read from its bar, the other a hip that took its load: the jack goes to the free load beside it.
  for (const c of finalList) {
    if (c.byBar) continue;
    const twin = finalList.find((o) => o !== c && o.girder === c.girder && o.carried !== c.carried && Math.abs(o.position - c.position) <= 0.5);
    if (!twin) continue;
    const alt = (girders.get(c.girder) ?? []).filter((q) => Math.abs(q - c.position) > 0.5 && Math.abs(q - c.position) <= 1.5 && !finalList.some((o) => o.girder === c.girder && Math.abs(o.position - q) <= 0.5));
    if (alt.length > 0) c.position = alt.sort((p, q) => fit(c.carried, loadsAt(c.girder, p), true) - fit(c.carried, loadsAt(c.girder, q), true))[0];
  }
  // A truss whose hung-end reaction is exactly a load of the girder, linked only where the loads do not fit it, belongs at
  // that load (a hip girder hung among a run of jacks is drawn at the end of the run, not at its own hanger).
  for (const [gLabel, positions] of girders) {
    for (const label of new Set(finalList.filter((c) => c.girder === gLabel).map((c) => c.carried))) {
      const mine = finalList.filter((c) => c.girder === gLabel && c.carried === label);
      if (mine.length > 2 || mine.some((c) => c.byBar)) continue;
      // (a load of a pound or so says nothing: none was printed for that position)
      if (mine.some((c) => Math.max(...loadsAt(gLabel, c.position)) <= 5)) continue;
      const own = Math.min(...mine.map((c) => fit(label, loadsAt(gLabel, c.position))));
      if (own <= 0.3) continue;
      const exact = positions.filter((p) => fit(label, loadsAt(gLabel, p)) <= 0.02);
      if (exact.length === 0 || mine.some((c) => exact.some((p) => Math.abs(p - c.position) <= 0.5))) continue;
      for (const c of mine) finalList.splice(finalList.indexOf(c), 1);
      finalList.push({ girder: gLabel, carried: label, position: exact[0], connector: null });
    }
  }
  // A top chord load and a bottom chord load of a hanger lie less than an inch apart; of two different trusses next to each
  // other, each takes the load its own reaction fits (a hip and the jack drawn at the same bar).
  for (const [gLabel] of girders) {
    const mine = finalList.filter((c) => c.girder === gLabel);
    for (let i = 0; i < mine.length; i++) {
      for (let j = i + 1; j < mine.length; j++) {
        const p = mine[i];
        const q = mine[j];
        if (p.carried === q.carried || Math.abs(p.position - q.position) > 1 || p.position === q.position) continue;
        const now = fit(p.carried, loadsAt(gLabel, p.position), true) + fit(q.carried, loadsAt(gLabel, q.position), true);
        const swapped = fit(p.carried, loadsAt(gLabel, q.position), true) + fit(q.carried, loadsAt(gLabel, p.position), true);
        if (swapped < now - 0.1) [p.position, q.position] = [q.position, p.position];
      }
    }
  }
  // Positions left without a truss between two positions of the same truss are part of that run (a stretch of the girder
  // where the drawing has no bars to read, covered by a hip girder).
  for (const [gLabel, positions] of girders) {
    const sorted = [...positions].sort((a, b) => a - b);
    const labelsAt = (p: number) => new Set(finalList.filter((c) => c.girder === gLabel && Math.abs(c.position - p) <= 0.5).map((c) => c.carried));
    for (let i = 0; i < sorted.length; i++) {
      if (labelsAt(sorted[i]).size > 0) continue;
      let lo = i - 1;
      while (lo >= 0 && labelsAt(sorted[lo]).size === 0) lo--;
      let hi = i + 1;
      while (hi < sorted.length && labelsAt(sorted[hi]).size === 0) hi++;
      if (lo < 0 || hi >= sorted.length) continue;
      const common = [...labelsAt(sorted[lo])].filter((l) => labelsAt(sorted[hi]).has(l));
      if (common.length === 1) finalList.push({ girder: gLabel, carried: common[0], position: sorted[i], connector: null });
    }
  }
  // A last position without a truss after a run of numbered trusses (H5, H4, H3, H2 and no bar for the next): the run goes on
  // with the next number when that truss exists and its reaction fits the load.
  for (const [gLabel, positions] of girders) {
    const sorted = [...positions].sort((p, q) => p - q);
    const labelsAt = (p: number) => finalList.filter((c) => c.girder === gLabel && Math.abs(c.position - p) <= 0.5).map((c) => c.carried);
    const parse = (l: string) => l.match(/^([A-Z]+)(\d+)$/);
    for (const end of [sorted.length - 1, 0]) {
      const p = sorted[end];
      if (labelsAt(p).length > 0) continue;
      const step = end === 0 ? 1 : -1; // looking from the free end inwards
      const a1 = labelsAt(sorted[end + step]);
      const a2 = labelsAt(sorted[end + 2 * step]);
      if (a1.length !== 1 || a2.length !== 1) continue;
      const m1 = parse(a1[0]);
      const m2 = parse(a2[0]);
      if (!m1 || !m2 || m1[1] !== m2[1]) continue;
      const d = Number(m1[2]) - Number(m2[2]);
      if (Math.abs(d) !== 1) continue;
      const next = m1[1] + (Number(m1[2]) + d);
      if (!job.trusses.some((t) => t.label.toUpperCase() === next) || finalList.some((c) => c.girder === gLabel && c.carried === next)) continue;
      if (fit(next, loadsAt(gLabel, p), true) > 0.1) continue;
      finalList.push({ girder: gLabel, carried: next, position: p, connector: null });
    }
  }
  // A girder none of whose trusses could be read from bars (the trusses hang askew, a callout names each one): the trusses
  // named near its label take the positions whose loads their hung-end reactions fit, nearest fit first.
  for (const [gLabel, positions] of girders) {
    if (finalList.some((c) => c.girder === gLabel)) continue;
    let best: LayoutConnection[] = [];
    // (the label stands once at each side of the girder, each beside the trusses of that side)
    for (const gw of [null]) {
      const near = new Map<string, number>();
      for (const w of labelWords) {
        const label = baseLabel(w.text).toUpperCase();
        if (label === gLabel || !canBeCarried(label)) continue;
        const d = Math.min(...labelWords.filter((x) => baseLabel(x.text).toUpperCase() === gLabel).map((x) => Math.hypot(w.x - x.x, w.y - x.y)));
        if (d <= reach(140) && d < (near.get(label) ?? Infinity)) near.set(label, d);
      }
      void gw;
      const pairs: Array<{ label: string; position: number; cost: number }> = [];
      for (const label of near.keys()) for (const p of positions) pairs.push({ label, position: p, cost: fit(label, loadsAt(gLabel, p), true) });
      pairs.sort((p, q) => p.cost - q.cost);
      const usedLabels = new Set<string>();
      const perPosition = new Map<number, number[]>();
      const list: LayoutConnection[] = [];
      for (const pr of pairs) {
        if (pr.cost > 0.12 || usedLabels.has(pr.label)) continue;
        const have = perPosition.get(pr.position) ?? [];
        // a second truss at a position (one each side of the girder) must fit as well as the first
        if (have.length >= 2 || (have.length === 1 && pr.cost > have[0] + 0.03)) continue;
        perPosition.set(pr.position, [...have, have.length === 0 ? pr.cost : have[0]]);
        usedLabels.add(pr.label);
        list.push({ girder: gLabel, carried: pr.label, position: pr.position, connector: null });
      }
      // the loads of a girder grow with the reactions of the trusses it carries: trusses of about one reaction (one each
      // side of the girder) form a group, and the groups, lightest first, take the positions from the lightest load up
      const reactionOf = (label: string) => Math.max(0, ...job.trusses.filter((t) => t.label.toUpperCase() === label).flatMap((t) => t.supports.filter(isHungEnd).map((x) => x.down ?? 0)));
      const labels = [...new Set(list.map((c) => c.carried))].sort((p, q) => reactionOf(p) - reactionOf(q));
      const groups: string[][] = [];
      for (const label of labels) {
        const last = groups[groups.length - 1];
        if (last && reactionOf(label) <= reactionOf(last[0]) * 1.025) last.push(label);
        else groups.push([label]);
      }
      const slots = [...new Set(positions)].sort((p, q) => (loadsAt(gLabel, p)[0] ?? 0) - (loadsAt(gLabel, q)[0] ?? 0) || p - q);
      const cost = (g: string[], p: number) => Math.min(...g.map((l) => fit(l, loadsAt(gLabel, p), true)));
      // the groups in order on the slots in order, as many as fit, at least total cost
      const best2: Array<Array<{ total: number; pick: number[] }>> = [];
      for (let gi = 0; gi <= groups.length; gi++) {
        best2.push([]);
        for (let si = 0; si <= slots.length; si++) {
          if (gi === 0) { best2[gi].push({ total: 0, pick: [] }); continue; }
          let cell: { total: number; pick: number[] } | null = null;
          if (si > 0) {
            const skip = best2[gi][si - 1];
            if (skip) cell = skip;
            const take = best2[gi - 1][si - 1];
            const c = cost(groups[gi - 1], slots[si - 1]);
            if (take && c <= 0.15 && (!cell || take.total + c < cell.total)) cell = { total: take.total + c, pick: [...take.pick, si - 1] };
          }
          best2[gi].push(cell ?? { total: Infinity, pick: [] });
        }
      }
      const final = best2[groups.length][slots.length];
      if (final && final.pick.length === groups.length) {
        list.splice(0, list.length);
        groups.forEach((g, gi) => g.forEach((l) => list.push({ girder: gLabel, carried: l, position: slots[final.pick[gi]], connector: null })));
      }
      // positions whose printed loads are trivial (a load of 1 lb: none was given) take the trusses still unplaced
      const spare = [...near.keys()].filter((l) => !list.some((c) => c.carried === l) && reactionOf(l) > 0);
      const bare = [...new Set(positions)].filter((p) => !list.some((c) => c.position === p) && Math.max(...loadsAt(gLabel, p)) <= 5);
      if (spare.length === bare.length && spare.length > 0) spare.forEach((l, i) => list.push({ girder: gLabel, carried: l, position: bare[i], connector: null }));
      if (list.length > best.length) best = list;
    }
    // a callout "SK 75°" near the girder gives the skew of the trusses hung askew: positive for those on one side of the
    // girder's line, negative for those on the other
    const callouts = layout.words.map((w) => ({ w, m: w.text.match(/^SK\s*(\d+)\s*°?$/i) })).filter((x) => x.m);
    const girderWords = labelWords.filter((x) => baseLabel(x.text).toUpperCase() === gLabel && x.angle !== undefined);
    if (callouts.length > 0 && girderWords.length > 0) {
      for (const c of best) {
        const tw = labelWords.find((x) => baseLabel(x.text).toUpperCase() === c.carried);
        if (!tw) continue;
        const gw = girderWords.reduce((a, b) => (Math.hypot(b.x - tw.x, b.y - tw.y) < Math.hypot(a.x - tw.x, a.y - tw.y) ? b : a));
        const call = callouts.reduce((a, b) => (Math.hypot(b.w.x - gw.x, b.w.y - gw.y) < Math.hypot(a.w.x - gw.x, a.w.y - gw.y) ? b : a));
        if (Math.hypot(call.w.x - gw.x, call.w.y - gw.y) > reach(250)) continue;
        const side = Math.cos(gw.angle as number) * (tw.y - gw.y) - Math.sin(gw.angle as number) * (tw.x - gw.x);
        c.skew = (side >= 0 ? 1 : -1) * Number(call.m![1]);
      }
      // a truss with no name beside its bar takes the skew of the one at the same position (the other side shares it)
      for (const c of best) if (c.skew === undefined) c.skew = best.find((o) => o !== c && o.skew !== undefined && Math.abs(o.position - c.position) <= 0.5)?.skew;
    }
    finalList.push(...best);
  }
  // The sheet marks the left end of each truss with a small triangle at that end of its bar: the end that hangs on the girder is
  // the left end when the triangle is there, the right end when it is at the other end of the bar.
  // (a triangle on the axis of a girder marks the end of that girder, not of the truss that ends beside it)
  const girderBars = labelled.filter((l) => girders.has(l.label) && l.bar).map((l) => l.bar as Bar);
  const markers = endTriangles.filter(
    (m) => !girderBars.some((g) => Math.abs((g.axis === 'h' ? m.y : m.x) - g.c) <= 1 + g.thick / 2 && (g.axis === 'h' ? m.x : m.y) >= g.a0 - 2 && (g.axis === 'h' ? m.x : m.y) <= g.a1 + 2)
  );
  if (markers.length > 0) {
    for (const c of finalList) {
      const gBars = labelled.filter((l) => l.label === c.girder && l.bar).map((l) => l.bar as Bar);
      if (gBars.length === 0) continue;
      let verdict: boolean | undefined;
      let bestD = Infinity;
      for (const w of labelWords.filter((x) => baseLabel(x.text).toUpperCase() === c.carried)) {
        const mine = bars
          .filter((b) => b.thick >= MIN_THICK && distBoxToBar(w, b) <= reach(10) && gBars.some((g) => g.axis !== b.axis))
          .sort((p, q) => distBoxToBar(w, p) - distBoxToBar(w, q))[0];
        if (!mine) continue;
        const ends = [mine.a0, mine.a1].map((a) => (mine.axis === 'h' ? { x: a, y: mine.c } : { x: mine.c, y: a }));
        const girderAt = (e: { x: number; y: number }) => Math.min(...gBars.map((g) => Math.abs((g.axis === 'h' ? e.y : e.x) - g.c)));
        const hung = girderAt(ends[0]) <= girderAt(ends[1]) ? 0 : 1;
        if (girderAt(ends[hung]) > reach(8)) continue;
        const near = (e: { x: number; y: number }) => markers.some((m) => Math.hypot(m.x - e.x, m.y - e.y) <= reach(6));
        const atHung = near(ends[hung]);
        const atOther = near(ends[1 - hung]);
        if (atHung === atOther) continue;
        const d = distBoxToBar(w, mine);
        if (d < bestD) { bestD = d; verdict = atHung; }
      }
      if (verdict !== undefined) c.leftEnd = verdict;
    }
  }
  return { scale, connections: finalList, notes };
}

/** The small triangles of a layout (a truss end marker is about a point across): their centres. */
function endMarkers(segments: Segment[]): Array<{ x: number; y: number; small: boolean }> {
  const short = segments.filter((s) => segLen(s) > 0.3 && segLen(s) < 3);
  const key = (x: number, y: number) => `${Math.round(x * 20)},${Math.round(y * 20)}`;
  const at = new Map<string, Segment[]>();
  for (const s of short) for (const k of [key(s.x1, s.y1), key(s.x2, s.y2)]) at.set(k, [...(at.get(k) ?? []), s]);
  const out = new Map<string, { x: number; y: number; small: boolean }>();
  for (const s of short) {
    const other = (t: Segment, k: string) => (key(t.x1, t.y1) === k ? { x: t.x2, y: t.y2 } : { x: t.x1, y: t.y1 });
    const b = { x: s.x2, y: s.y2 };
    for (const t of at.get(key(b.x, b.y)) ?? []) {
      if (t === s) continue;
      const c = other(t, key(b.x, b.y));
      for (const u of at.get(key(c.x, c.y)) ?? []) {
        if (u === s || u === t) continue;
        const d = other(u, key(c.x, c.y));
        if (key(d.x, d.y) !== key(s.x1, s.y1)) continue;
        const cx = (s.x1 + b.x + c.x) / 3;
        const cy = (s.y1 + b.y + c.y) / 3;
        const area = Math.abs((b.x - s.x1) * (c.y - s.y1) - (c.x - s.x1) * (b.y - s.y1)) / 2;
        const per = segLen(s) + segLen(t) + segLen(u);
        // (a flat triangle is no marker; the small ones, about a point across, are the end markers of trusses and girders)
        if (area > 0.05) out.set(key(cx, cy), { x: cx, y: cy, small: per < 4.5 });
      }
    }
  }
  return [...out.values()];
}

/** The run of consecutive bars (sorted along the girder) spaced like the hanger positions, or null. */
function hangerRuns(bars: Bar[], positions: number[], ascending: boolean, scale: number): Bar[][] {
  const n = positions.length;
  const gaps = positions.slice(1).map((p, i) => (p - positions[i]) / scale); // points, left end first
  const want = ascending ? gaps : [...gaps].reverse(); // bars are sorted by coordinate
  const runs: Bar[][] = [];
  for (let i = 0; i + n <= bars.length; i++) {
    const run = bars.slice(i, i + n);
    const tolerance = SPACING_TOLERANCE / scale;
    if (run.every((b, k) => k === 0 || Math.abs(b.c - run[k - 1].c - want[k - 1]) <= tolerance)) runs.push(run);
  }
  return runs;
}

/**
 * Which way the printed positions run along a girder bar (+1 = with the coordinate), from how the girder is
 * supported: position 0 is its left bearing. When the left bearing is the end hung from another truss, the
 * left end is the one touching a bar across it; when it is a wall bearing, the other (free) end. Null when the
 * sheet or the drawing does not say.
 */
function directionHint(job: PdfJob, girder: string, gBar: Bar, supportBars: Bar[]): 1 | -1 | null {
  const truss = job.trusses.find((t) => t.label.toUpperCase() === girder && t.hangerLoads.length > 0);
  const left = truss?.supports.find((x) => x.joint === truss.leftJoint);
  if (!truss || !left) return null;
  const touches = (end: number) =>
    supportBars.some((b) => b.axis !== gBar.axis && Math.abs(b.c - end) <= 3 + b.thick / 2 && b.a0 <= gBar.c && b.a1 >= gBar.c);
  const low = touches(gBar.a0);
  const high = touches(gBar.a1);
  if (low === high) return null; // both or neither end rests on a bar
  const touchingEnd = low ? 'low' : 'high';
  const leftEnd = isHungEnd(left) ? touchingEnd : touchingEnd === 'low' ? 'high' : 'low';
  return leftEnd === 'low' ? 1 : -1;
}

/** points: a bar is drawn as two lines about a truss thickness apart; one line alone is a dimension line or a bracket (a truss on a plan can be drawn a little thinner) */
const MIN_THICK = 0.2;

/** inches: end positions this close count as equally good */
const END_TIE = 15;

/** cost of reading a run against the direction the printed reactions (or the supports) give */
const AGAINST_ENDS = 12;
/** the same when only how the girder is supported gives the direction: a clear fit of the loads outweighs it */
const AGAINST_HINT = 12;

/** "T-5(4)" → 4, "T-4" → 1 */
const seriesSize = (text: string) => Number(text.match(/^[^()]*\((\d+)\)/)?.[1] ?? 1);

/**
 * Trusses hung on a girder when runs of identical trusses are labelled once.
 *   - the girder's bearing reactions are printed at its ends ("R=3961#"); the one of the left bearing
 *     says where position 0 is, and the two together delimit the trusses that belong to this girder
 *   - the bars ending on the girder inside that stretch are the hangers: the run of consecutive bars whose
 *     spacing equals the spacing of the hanger loads on the engineering sheet (lines of the drawing that
 *     run on past the girder also look like bars)
 *   - the labels beside those bars, in order, hand their quantities out to the bars one after the other
 */
function linkBySeries(
  layout: LayoutPage,
  job: PdfJob,
  girder: string,
  gBar: Bar,
  bars: Bar[],
  labelWords: LayoutWord[],
  expected: number[],
  scale: number,
  mismatchAt: (carried: string, position: number) => number,
  signedAt: (carried: string, position: number) => number | null,
  hint: 1 | -1 | null
): LayoutConnection[] {
  const truss = job.trusses.find((t) => t.label.toUpperCase() === girder && t.hangerLoads.length > 0);
  if (!truss) return [];
  const alongOf = (w: LayoutWord) => (gBar.axis === 'v' ? (w.rotated ? w.y + w.w / 2 : w.y + w.h / 2) : w.rotated ? w.x - w.h / 2 : w.x + w.w / 2);
  const acrossOf = (w: LayoutWord) => (gBar.axis === 'v' ? w.x : w.y);

  // reaction labels at the ends of the girder; a printed value may carry a stray digit ("41364" for 4164)
  const isValue = (text: string, value: number) => {
    const d = text.replace(/\D/g, '');
    const v = String(value);
    if (d === v) return true;
    if (d.length !== v.length + 1) return false;
    let k = 0;
    for (const ch of d) if (ch === v[k]) k++;
    return k === v.length;
  };
  const reactions = layout.words.filter((w) => /^R=\d+#$/.test(w.text) && Math.abs(acrossOf(w) - gBar.c) < 40);
  const endOf = (joint: string | undefined | null): number | null => {
    const s = truss.supports.find((x) => x.joint === joint);
    if (!s || s.down === null) return null;
    const w = reactions.find((r) => isValue(r.text, s.down as number) && alongOf(r) >= gBar.a0 - 20 && alongOf(r) <= gBar.a1 + 20);
    return w ? alongOf(w) : null;
  };
  const otherJoint = truss.supports.find((s) => s.joint !== truss.leftJoint)?.joint;
  const left = endOf(truss.leftJoint);
  const right = endOf(otherJoint);
  // without the printed reactions the whole girder is searched and the run of bars tells the direction
  const haveEnds = left !== null && right !== null;
  const lo = haveEnds ? Math.min(left, right) : gBar.a0;
  const hi = haveEnds ? Math.max(left, right) : gBar.a1;
  const margin = 12 / scale; // about half a truss spacing

  const attached = bars
    .filter((b) => {
      if (b.axis === gBar.axis || b.thick < 0.3) return false;
      const reach = 1.5 + gBar.thick / 2;
      return b.c >= lo - margin && b.c <= hi + margin && b.a0 - reach <= gBar.c && b.a1 + reach >= gBar.c;
    })
    .sort((p, q) => p.c - q.c);
  // trusses hang from one side of the girder: the side whose bars and labels both add up to the hanger loads.
  // A line that runs on past the girder (a wall line merged into a bar) counts for both sides.
  const allPositions = [...expected].sort((a, b) => a - b);
  // a girder hung from on both sides carries two sets of positions that interleave (one truss each side at about the
  // same place): each side's run is one chain of positions a spacing apart
  const chainsOf = (): number[][] => {
    let best: number[][] = [];
    for (const spacing of [12, 16, 19.2, 24, 32, 48]) {
      const chains: number[][] = [];
      const taken = new Set<number>();
      for (const p of allPositions) {
        if (taken.has(p)) continue;
        const chain = [p];
        taken.add(p);
        for (;;) {
          const next = allPositions.find((q) => !taken.has(q) && Math.abs(q - chain[chain.length - 1] - spacing) <= 1.5);
          if (next === undefined) break;
          chain.push(next);
          taken.add(next);
        }
        chains.push(chain);
      }
      const long = chains.filter((c) => c.length >= 3);
      if (long.length === 2 && long.reduce((n, c) => n + c.length, 0) >= allPositions.length * 0.8 && (best.length === 0 || long.length < best.length || true)) best = long;
    }
    return best;
  };
  const sets: number[][][] = [[allPositions]];
  const chains = chainsOf();
  if (chains.length === 2) sets.push(chains);
  for (const set of sets) {
    const used = new Set<number>();
    const out: LayoutConnection[] = [];
    const split = set.length > 1;
    for (const sideName of ['before', 'after'] as const) {
      const found = readSide(set, sideName, used);
      if (!found) continue;
      out.push(...found.out);
      found.chain.forEach((p) => used.add(p));
      if (!split) break;
    }
    if (out.length > 0 && (!split || used.size >= allPositions.length * 0.8)) return out;
  }
  return [];

  function readSide(candidates: number[][], sideName: 'before' | 'after', used: Set<number>): { out: LayoutConnection[]; chain: number[] } | null {
    let result: { out: LayoutConnection[]; chain: number[]; cost: number } | null = null;
    for (const positions of candidates.filter((c) => !c.some((p) => used.has(p)))) {
    const gaps = positions.slice(1).map((p, i) => p - positions[i]).sort((a, b) => a - b);
    const pitch = (gaps[Math.floor(gaps.length / 2)] ?? 0) / scale;
    {
    const onSide = attached.filter((b) => (sideName === 'before' ? b.a0 < gBar.c - 3 : b.a1 > gBar.c + 3));
    // the printed reactions, else how the girder is supported, else both directions are tried
    // (a direction against the printed reactions must also fit the loads clearly better to win: a girder with the same
    // spacing all along fits both ways, and then the reactions decide)
    const preferred = haveEnds ? left! <= right! : hint !== null ? hint === 1 : null;
    const directions = preferred === null ? [true, false] : [preferred, !preferred];
    // With a uniform spacing every run of that many bars fits the positions: the labels decide which run it is
    let best: { cost: number; ascending: boolean; ordered: Bar[]; chosen: LayoutWord[] } | null = null;
    for (const ascending of directions) {
      for (const ordered of hangerRuns(onSide, positions, ascending, scale)) {
        const beside = labelWords
          .filter((w) => baseLabel(w.text).toUpperCase() !== girder)
          .filter((w) => (sideName === 'before' ? acrossOf(w) < gBar.c : acrossOf(w) > gBar.c))
          .filter((w) => alongOf(w) >= ordered[0].c - margin && alongOf(w) <= ordered[ordered.length - 1].c + margin)
          // the name of a truss is written along its bar; text across the bars is the name of a truss running the
          // other way, except a run label ("C04(6)") which stands between the bars it counts
          .filter((w) => seriesSize(w.text) > 1 || w.rotated === (gBar.axis === 'h'))
          // a plain label names the bar it sits at: labels of other trusses of the sheet (far from every hanger bar) are no part of the run
          .filter((w) => seriesSize(w.text) > 1 || ordered.some((b) => distBoxToBar(w, b) <= 8 * Math.min(1, REFERENCE_SCALE / scale)))
          // a line runs through several parts of the roof and carries a label in each: the one nearest the girder is its truss
          .filter((w, _i, all) => {
            if (seriesSize(w.text) > 1) {
              // a run label far from the girder, level with a label that stands nearer to it, is the label of a truss elsewhere
              const mineAcross = Math.abs(acrossOf(w) - gBar.c);
              return !all.some((o) => o !== w && Math.abs(acrossOf(o) - gBar.c) < mineAcross - 20 && Math.abs(alongOf(o) - alongOf(w)) <= pitch * Math.max(seriesSize(o.text) / 2, 0.7));
            }
            const bar = ordered.reduce((a, b) => (distBoxToBar(w, b) < distBoxToBar(w, a) ? b : a));
            const mine = Math.abs(acrossOf(w) - gBar.c);
            return !all.some((o) => o !== w && seriesSize(o.text) === 1 && Math.abs(acrossOf(o) - gBar.c) < mine && ordered.reduce((a, b) => (distBoxToBar(o, b) < distBoxToBar(o, a) ? b : a)) === bar && distBoxToBar(o, bar) <= 8 * Math.min(1, REFERENCE_SCALE / scale));
          })
          .sort((p, q) => alongOf(p) - alongOf(q));
        // Labels of other trusses sit among them: take the stretch of labels whose quantities add up to the bars and
        // whose labels sit best on the bars they stand for (a plain label at its own bar, a run label at the middle
        // of the bars it counts).
        for (let i0 = 0; i0 < beside.length; i0++) {
          for (let i1 = i0; i1 < beside.length; i1++) {
            // (a label of some other truss may stand among them: up to two labels inside the stretch can be passed over, at a price)
            const inner = beside.slice(i0 + 1, i1);
            const variants: Array<{ window: LayoutWord[]; skips: number }> = [];
            for (let mask = 0; mask < 1 << Math.min(inner.length, 8); mask++) {
              let skips = 0;
              for (let m = mask; m > 0; m >>= 1) skips += m & 1;
              if (skips > 2) continue;
              variants.push({ skips, window: [beside[i0], ...inner.filter((_, k) => !((mask >> k) & 1)), ...(i1 > i0 ? [beside[i1]] : [])] });
            }
            for (const { window, skips } of variants) {
            if (window.reduce((n, w) => n + seriesSize(w.text), 0) !== ordered.length) continue;
            let first = 0;
            let cost = skips * 40;
            for (const w of window) {
              const covered = ordered.slice(first, first + seriesSize(w.text));
              cost += Math.abs(alongOf(w) - covered.reduce((sum, bar) => sum + bar.c, 0) / covered.length);
              first += covered.length;
            }
            // the direction is not told by uniform spacing: the trusses must also fit the loads at their positions
            const ordering = ascending ? window : [...window].reverse();
            let at = 0;
            let loadMismatch = 0;
            for (const w of ordering) {
              for (let k = 0; k < seriesSize(w.text); k++, at++) loadMismatch += mismatchAt(baseLabel(w.text).toUpperCase(), positions[at]);
            }
            // (reactions that equal the loads at every position settle the direction whatever the ends say)
            const exact = loadMismatch / Math.max(1, ordered.length) < 0.004;
            // the reactions of a run follow its loads, so the gaps between them stay about the same from truss to truss
            const gaps: number[] = [];
            let slot = 0;
            for (const w of ordering) for (let k = 0; k < seriesSize(w.text); k++, slot++) {
              const g = signedAt(baseLabel(w.text).toUpperCase(), positions[slot]);
              if (g !== null) gaps.push(g);
            }
            const mean = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
            const spread = gaps.length > 2 ? Math.sqrt(gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length) : 0;
            cost += 600 * spread;
            cost += 25 * loadMismatch + (preferred !== null && ascending !== preferred && !exact ? (haveEnds ? AGAINST_ENDS : AGAINST_HINT) : 0);
            if (!best || cost < best.cost) best = { cost, ascending, ordered, chosen: window };
            }
          }
        }
      }
    }
    if (!best) continue;
    const sequence = best.ascending ? best.chosen : [...best.chosen].reverse();

    const out: LayoutConnection[] = [];
    let i = 0;
    for (const w of sequence) {
      const carried = baseLabel(w.text).toUpperCase();
      for (let k = 0; k < seriesSize(w.text); k++, i++) out.push({ girder, carried, position: positions[i], connector: null });
    }
    if (!result || best.cost < result.cost) result = { out, chain: positions, cost: best.cost };
    }
    }
    return result;
  }
  return [];
}
