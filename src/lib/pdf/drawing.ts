/**
 * Geometry read from the drawing of an engineering sheet (prototype).
 *
 * A MiTek sheet draws the truss to scale next to its dimension strings. From the vector lines and the
 * text positions of that page this module recovers:
 *   - the scale (inches per point): "Scale = 1:N" refined with the dimension strings and their ticks
 *   - the heel height of a hung end: the length of the end vertical at the hung joint
 *   - the vertical webs (a king post is a vertical web the carried truss fits inside)
 *
 * Positions on a girder are measured from the left end of the first dimension that follows the
 * negative overhang dimension ("-1-10-8"), i.e. from the left bearing.
 */

import { fisToInches } from './pdfText';
import { segmentLength, type PdfPageLike, type Segment } from './pdfVectors';
import type { PdfJob, PdfTruss, TrussGeometry, VerticalWeb } from './types';
import { isHungEnd, isUpliftHungEnd } from './connections';

export interface DrawingWord {
  str: string;
  x: number;
  y: number;
  w: number;
  rot: boolean;
}

/** Vector lines and words of one page. */
export interface DrawingPage {
  width: number;
  words: DrawingWord[];
  segments: Segment[];
}

const OPEN = 0.05; // points: a segment this close to axis-aligned counts as vertical / horizontal
const GAP = 0.6; // points: collinear pieces closer than this are one line
const DEPTHS = [2.5, 3.5, 5.5, 7.25, 9.25, 11.25]; // actual lumber depths (inches)
const HEEL_GAP = 4; // points: plates drawn over an end vertical break it into pieces this far apart
const END_TOLERANCE = 3; // points: the outer face of an end vertical lines up with the end of the bottom chord
const DEPTH_TOLERANCE = 0.3; // inches: the drawn face spacing vs the lumber depth

/** the depth of the bottom chord lumber the sheet lists ("2x6" is 5.5 inches), when it is one of the usual sizes */
const chordDepth = (truss: PdfTruss): number | undefined => {
  const m = truss.botChord?.size.match(/^\d+x(\d+)$/);
  return m ? ({ 4: 3.5, 6: 5.5, 8: 7.25, 10: 9.25, 12: 11.25 } as Record<string, number>)[m[1]] : undefined;
};

const nearestDepth = (inches: number): number | null => {
  const d = DEPTHS.find((x) => Math.abs(x - inches) <= DEPTH_TOLERANCE);
  return d ?? null;
};

export async function readDrawingPage(page: PdfPageLike & { getTextContent(): Promise<any>; getViewport(o: { scale: number }): { width: number } }, OPS: Record<string, number>): Promise<DrawingPage> {
  const { extractSegments } = await import('./pdfVectors');
  const segments = await extractSegments(page, OPS);
  const content = await page.getTextContent();
  const words: DrawingWord[] = content.items
    .filter((i: any) => typeof i.str === 'string' && i.str.trim() !== '')
    .map((i: any) => ({
      str: i.str.trim(),
      x: i.transform[4],
      y: i.transform[5],
      w: i.width,
      rot: Math.abs(i.transform[1]) > Math.abs(i.transform[0]),
    }));
  return { width: page.getViewport({ scale: 1 }).width, words, segments };
}

interface VLine {
  x: number;
  /** contiguous runs [lo, hi] of the line */
  runs: Array<[number, number]>;
}

function verticalLines(segments: Segment[], gap = GAP): VLine[] {
  const byX = new Map<number, Array<[number, number]>>();
  for (const s of segments) {
    if (Math.abs(s.x1 - s.x2) > OPEN || segmentLength(s) < 1) continue;
    const key = Math.round(s.x1 * 20) / 20;
    const list = byX.get(key) ?? [];
    list.push([Math.min(s.y1, s.y2), Math.max(s.y1, s.y2)]);
    byX.set(key, list);
  }
  return [...byX].map(([x, list]) => ({ x, runs: mergeRuns(list, gap) }));
}

function mergeRuns(list: Array<[number, number]>, gap = GAP): Array<[number, number]> {
  const sorted = [...list].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + gap) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

interface HLine {
  y: number;
  runs: Array<[number, number]>;
}

function horizontalLines(segments: Segment[], maxLength: number): HLine[] {
  const byY = new Map<number, Array<[number, number]>>();
  for (const s of segments) {
    if (Math.abs(s.y1 - s.y2) > OPEN || segmentLength(s) < 1 || segmentLength(s) > maxLength) continue;
    const key = Math.round(s.y1 * 20) / 20;
    const list = byY.get(key) ?? [];
    list.push([Math.min(s.x1, s.x2), Math.max(s.x1, s.x2)]);
    byY.set(key, list);
  }
  return [...byY].map(([y, list]) => ({ y, runs: mergeRuns(list) }));
}

/** Inches per point: "Scale = 1:N" gives N/72, the dimension strings between their ticks refine it. */
/** The printed scale as inches per point: "Scale = 1:40.3" or "Scale: 1/4"=1'" (1/4 inch on paper = 1 foot). */
function printedScale(page: DrawingPage): number | null {
  for (const w of page.words) {
    const ratio = w.str.match(/^Scale\s*[:=]\s*1:([\d.]+)/);
    if (ratio) return Number(ratio[1]) / 72;
    // 1/4"=1' or 1"=1': a paper fraction (or whole number) of an inch stands for one foot
    const architect = w.str.match(/^Scale\s*[:=]\s*(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+))?\s*"\s*=\s*1'/);
    if (architect) return 12 / (Number(architect[1]) / Number(architect[2] ?? 1)) / 72;
  }
  return null;
}

export function drawingScale(page: DrawingPage): number | null {
  const nominal = printedScale(page);
  if (nominal === null || !Number.isFinite(nominal)) return null;

  const ticks = page.segments.filter((s) => Math.abs(s.x1 - s.x2) < OPEN && segmentLength(s) > 3 && segmentLength(s) < 12);
  const ratios: number[] = [];
  for (const w of page.words) {
    if (w.rot) continue;
    const inches = fisToInches(w.str);
    if (inches === null || inches <= 0) continue;
    const center = w.x + w.w / 2;
    const xs = ticks
      .filter((t) => Math.abs((t.y1 + t.y2) / 2 - w.y) < 10)
      .map((t) => t.x1)
      .sort((a, b) => a - b);
    const right = xs.find((x) => x > center);
    const left = [...xs].reverse().find((x) => x < center);
    if (left === undefined || right === undefined) continue;
    const ratio = inches / (right - left);
    if (Math.abs(ratio / nominal - 1) < 0.03) ratios.push(ratio);
  }
  if (ratios.length === 0) return nominal;
  ratios.sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)];
}

/** x (points) of the left bearing: the tick at the end of the first negative dimension. */
function originX(page: DrawingPage): number | null {
  const neg = page.words.find((w) => !w.rot && /^-\d+-\d+-\d+$/.test(w.str));
  if (!neg) return firstDimensionStart(page);
  const center = neg.x + neg.w / 2;
  const ticks = page.segments
    .filter((s) => Math.abs(s.x1 - s.x2) < OPEN && segmentLength(s) > 3 && segmentLength(s) < 12 && Math.abs((s.y1 + s.y2) / 2 - neg.y) < 10 && s.x1 > center)
    .map((s) => s.x1)
    .sort((a, b) => a - b);
  return ticks[0] ?? null;
}

/** The ticks of the top dimension row whose position is printed above them (the running total from the left bearing), with that position. */
function dimensionTicks(page: DrawingPage, origin: number, scale: number): Array<{ x: number; inches: number }> {
  const found: Array<{ x: number; inches: number }> = [];
  for (const w of page.words) {
    if (w.rot) continue;
    const inches = fisToInches(w.str);
    if (inches === null) continue;
    const center = w.x + w.w / 2;
    const tick = page.segments.find((t) => Math.abs(t.x1 - t.x2) < OPEN && segmentLength(t) < 6 && Math.abs((t.y1 + t.y2) / 2 - w.y) < 8 && Math.abs(t.x1 - center) <= 0.6);
    // the printed total must agree with where the tick stands (a label of a span can stand over a tick by chance)
    if (tick && Math.abs((tick.x1 - origin) * scale - inches) <= 1.5) found.push({ x: tick.x1, inches });
  }
  return found;
}

/** No overhang: the left bearing is the left end of the first dimension of the top dimension row. */
function firstDimensionStart(page: DrawingPage): number | null {
  const dims = page.words.filter((w) => !w.rot && fisToInches(w.str) !== null);
  if (dims.length === 0) return null;
  const top = Math.max(...dims.map((w) => w.y));
  const first = dims.filter((w) => Math.abs(w.y - top) < 3).sort((a, b) => a.x - b.x)[0];
  const center = first.x + first.w / 2;
  const ticks = page.segments
    .filter((x) => Math.abs(x.x1 - x.x2) < OPEN && segmentLength(x) > 3 && segmentLength(x) < 12 && Math.abs((x.y1 + x.y2) / 2 - first.y) < 10 && x.x1 < center)
    .map((x) => x.x1)
    .sort((p, q) => q - p);
  return ticks[0] ?? null;
}

/** y (points) of the underside of the bottom chord and the chord depth: the lowest pair of horizontal lines a lumber depth apart. */
function bottomChord(page: DrawingPage, scale: number, floor = 0, ceiling = Infinity): { baseY: number; depthPts: number; leftX: number; rightX: number; ends: number[] } | null {
  // only the drawing: the tables below it have pairs of lines about a lumber depth apart too. Page borders run edge to edge.
  const lines = horizontalLines(page.segments, page.width * 0.92).filter((l) => l.y > floor && l.y < ceiling).sort((a, b) => a.y - b.y);
  // the bottom chord is the longest stripe of two lines a lumber depth apart (a plate outline or a flat top chord is shorter or higher)
  let best: { baseY: number; depthPts: number; leftX: number; rightX: number; overlap: number } | null = null;
  // a bottom chord that steps up or down is drawn as several stripes: each has its own ends
  const ends: number[] = [];
  for (const lo of lines) {
    for (const hi of lines) {
      if (hi.y <= lo.y || nearestDepth((hi.y - lo.y) * scale) === null) continue;
      for (const [a, b] of lo.runs) {
        for (const [c, d] of hi.runs) {
          const overlap = Math.min(b, d) - Math.max(a, c);
          if (overlap > 20) ends.push(a, b, c, d);
          if (overlap > 20 && (!best || overlap > best.overlap + 1)) best = { baseY: lo.y, depthPts: hi.y - lo.y, leftX: Math.max(a, c), rightX: Math.min(b, d), overlap };
        }
      }
    }
  }
  return best ? { baseY: best.baseY, depthPts: best.depthPts, leftX: best.leftX, rightX: best.rightX, ends } : null;
}

/** The measured length, or the vertical dimension printed for it when one is within a few tenths of an inch. */
function snapToDimension(page: DrawingPage, measured: number, vertical = true): number {
  const printed = page.words
    .filter((w) => w.rot === vertical)
    .map((w) => fisToInches(w.str))
    .filter((v): v is number => v !== null && Math.abs(v - measured) <= 0.3)
    .sort((a, b) => Math.abs(a - measured) - Math.abs(b - measured));
  return printed[0] ?? Math.round(measured * 16) / 16;
}

/** Bearing to bearing: the outer wall / girder bearings sit on dimension ticks, the right one is measured from the origin tick. */
function bearingSpan(page: DrawingPage, truss: PdfTruss, scale: number, origin: number, baseY: number): number | undefined {
  const ticks = page.segments
    .filter((s) => Math.abs(s.x1 - s.x2) < OPEN && segmentLength(s) > 3 && segmentLength(s) < 12 && s.x1 > origin + 20)
    .map((s) => s.x1);
  const xs: number[] = [];
  for (const s of truss.supports.filter((x) => !isHungEnd(x))) {
    const w = page.words.find((x) => !x.rot && x.str === s.joint && Math.abs(x.y - baseY) < 40);
    if (w) xs.push(w.x + w.w / 2);
  }
  if (xs.length < 2) return undefined;
  const right = Math.max(...xs);
  const tick = ticks.reduce<number | null>((best, t) => (Math.abs(t - right) < Math.abs((best ?? Infinity) - right) ? t : best), null);
  if (tick === null || Math.abs(tick - right) > 8) return undefined;
  return snapToDimension(page, (tick - origin) * scale, false);
}

export function readTrussGeometry(page: DrawingPage, truss: PdfTruss): TrussGeometry | null {
  const scale = drawingScale(page);
  if (scale === null) return null;
  const vlines = verticalLines(page.segments);

  // --- heel of each hung end: the end vertical above the joint number ---
  // The drawing is above the "TOTAL WEIGHT" line; the tables below repeat the joint letters and the page border is a line.
  // the drawing ends under the scale note (the sheet can be taller than letter)
  const scaleNote = page.words.find((w) => /^Scale\s*[:=]/.test(w.str));
  const drawingTop = scaleNote ? scaleNote.y + 15 : 735;
  const drawingFloor = page.words.find((w) => /^TOTAL WEIGHT/.test(w.str))?.y ?? 0;
  const heelByJoint: Record<string, number> = {};
  const heelLines = verticalLines(page.segments, HEEL_GAP);
  // a truss hung from both chords at one end: its bottom chord ends square, the top chord carries the end vertical
  const hungOnTop = truss.supports.some((x) => isHungEnd(x) && x.chord === 'TC');
  const chordForHeel0 = bottomChord(page, scale, drawingFloor, drawingTop + 8);
  for (const s of truss.supports.filter((x) => isHungEnd(x) && !(hungOnTop && x.chord === 'BC'))) {
    // Verticals starting above the joint number: the longest one within 30 points is the end (a web or a plate
    // edge is shorter). When the number sits further under the foot of the end, the nearest one within 60.
    const near: Array<{ gap: number; span: number; x: number; lo: number; hi: number }> = [];
    const above: Array<{ gap: number; span: number; x: number; lo: number; hi: number }> = []; // the number sits over the end vertical (beside a stepped chord)
    for (const w of page.words.filter((x) => !x.rot && x.str === s.joint && x.y > drawingFloor)) {
      const jx = w.x + w.w / 2;
      // a stripe found elsewhere (a sloped bottom chord has none of its own) says nothing about the end under this joint number
      const chordForHeel = chordForHeel0 && jx >= chordForHeel0.leftX - 25 && jx <= chordForHeel0.rightX + 25 ? chordForHeel0 : null;
      for (const v of heelLines) {
        if (Math.abs(v.x - jx) > (chordForHeel ? 25 : 12)) continue;
        // the end of the truss is the end of its bottom chord: a vertical anywhere else is a web or a plate edge
        if (chordForHeel && !chordForHeel.ends.some((e) => Math.abs(v.x - e) <= END_TOLERANCE)) continue;
        for (const [lo, hi] of v.runs) {
          const gap = lo - w.y;
          if (gap >= 0 && gap <= 60 && (hi - lo) < 400) near.push({ gap, span: (hi - lo) * scale, x: v.x, lo, hi });
          else if (gap < 0 && w.y - hi <= 30 && (hi - lo) < 400) above.push({ gap: Math.max(0, w.y - hi), span: (hi - lo) * scale, x: v.x, lo, hi });
        }
      }
    }
    if (near.length === 0) near.push(...above);
    const close = near.filter((c) => c.gap <= 30);
    // a vertical whose length is printed as a vertical dimension of the sheet is the end; else the longest one
    const printedAs = (span: number) =>
      page.words.some((w) => {
        // feet-inches-sixteenths, or under a foot inches-sixteenths ("3-8")
        const two = w.str.match(/^(\d+)-(\d+)$/);
        const v = w.rot ? (two ? Number(two[1]) + Number(two[2]) / 16 : fisToInches(w.str)) : null;
        return v !== null && Math.abs(v - span) <= 0.1;
      });
    const confirmed = close.filter((c) => printedAs(c.span));
    const pool = confirmed.length > 0 && confirmed.length < close.length ? confirmed : close;
    const pick = pool.length > 0 ? pool.reduce((a, c) => (c.span > a.span ? c : a)) : near.sort((p, q) => p.gap - q.gap)[0];
    if (pick && pick.span > 0) {
      // the sheet prints the height of the end beside it ("5-12"): when it is a little off the drawn vertical (a chamfered end) it is the heel
      const printed = page.words
        .filter((w) => w.rot && Math.abs(w.x - pick.x) <= 30 && w.y >= pick.lo - 15 && w.y <= pick.hi + 15)
        .map((w) => { const two = w.str.match(/^(\d+)-(\d+)$/); return two ? Number(two[1]) + Number(two[2]) / 16 : fisToInches(w.str); })
        .filter((v): v is number => v !== null && Math.abs(v - pick.span) > 0.1 && Math.abs(v - pick.span) <= 0.5)
        .sort((a, b) => Math.abs(a - pick.span) - Math.abs(b - pick.span))[0];
      // an end taller than its drawn vertical (the vertical stops at a plate): the sheet prints the height with its own dimension
      // line, as long as the printed value and starting at the foot of the end
      const dimmed = printed !== undefined || printedAs(pick.span) ? undefined : page.words
        .filter((w) => w.rot && Math.abs(w.x - pick.x) <= 300 && w.y >= pick.lo - 15 && w.y <= pick.hi + 15)
        .map((w) => { const two = w.str.match(/^(\d+)-(\d+)$/); return two ? Number(two[1]) + Number(two[2]) / 16 : fisToInches(w.str); })
        .filter((v): v is number => v !== null && v - pick.span > 0.5 && v - pick.span <= 14)
        // a height that is the drawn vertical of another end of the bottom chord is that end's height, not this one's
        .filter((v) => !(chordForHeel0?.ends ?? []).some((e) => Math.abs(e - pick.x) > END_TOLERANCE && heelLines.some((l) => Math.abs(l.x - e) <= END_TOLERANCE && l.runs.some(([lo2, hi2]) => (hi2 - lo2) * scale >= v - 0.15 && (hi2 - lo2) * scale <= v + 7 /* (a bearing block under the end adds to the vertical) */))))
        // (the heel is measured from the underside of the bottom chord to the top of the top chord: the dimension line starts at the foot of the
        // vertical or one chord depth below it)
        .find((v) => vlines.some((l) => Math.abs(l.x - pick.x) <= 300 && l.runs.some(([a, b]) => Math.abs((b - a) * scale - v) <= 1 && [a, b].some((e) => Math.abs(e - pick.lo) <= 1.5 || [3.5, 5.5, 7.25, 9.25].some((d) => Math.abs(e - (pick.lo - d / scale)) <= 1.5)))));
      // the vertical of the end is drawn a little outside the bottom chord end and the picked piece is a plate edge: the end is the vertical
      // starting at the same foot whose length is printed on the sheet as a vertical dimension
      const outer = printed !== undefined || dimmed !== undefined || printedAs(pick.span) ? undefined : page.words
        .filter((w) => w.rot && Math.abs(w.x - pick.x) <= 120)
        .map((w) => { const two = w.str.match(/^(\d+)-(\d+)$/); return two ? Number(two[1]) + Number(two[2]) / 16 : fisToInches(w.str); })
        .filter((v): v is number => v !== null && v > pick.span + 8)
        .find((v) => vlines.some((l) => Math.abs(l.x - pick.x) <= 8 && l.runs.some(([a, b]) => Math.abs((b - a) * scale - v) <= 0.15 && Math.abs(a - pick.lo) <= 1.5)));
      // an end that is only the bottom chord: its vertical is drawn a little longer than the lumber depth (a plate edge), the heel is the depth
      const depth = chordDepth(truss);
      const bare = depth !== undefined && printed === undefined && dimmed === undefined && outer === undefined && pick.span > depth + 0.2 && pick.span <= depth + 0.7 && !printedAs(pick.span) ? depth : undefined;
      heelByJoint[s.joint] = printed ?? dimmed ?? outer ?? bare ?? snapToDimension(page, pick.span);
    }
  }

  // --- top chord pitch at a hung joint on the top chord: the nearest "4.00 12" label of the drawing ---
  const slopeByJoint: Record<string, number> = {};
  // "4.00 12" is one text item or, on older versions, the number and a separate "12" on the same line
  const pitches = page.words
    .map((w) => {
      const together = Number(w.str.match(/^(\d+(?:\.\d+)?)\s+12$/)?.[1]);
      const apart = /^\d+(?:\.\d+)?$/.test(w.str) && page.words.some((o) => o.str === '12' && !o.rot && Math.abs(o.y - w.y) < 1 && o.x > w.x && o.x - (w.x + w.w) < 6);
      return { w, rise: Number.isFinite(together) ? together : apart ? Number(w.str) : NaN };
    })
    .filter((p) => Number.isFinite(p.rise) && !p.w.rot);
  for (const s of truss.supports.filter((x) => (isHungEnd(x) || isUpliftHungEnd(x)) && x.chord === 'TC')) {
    const joints = page.words.filter((x) => !x.rot && x.str === s.joint && x.y > drawingFloor && x.y < drawingTop);
    let best: { rise: number; d: number } | null = null;
    for (const j of joints) for (const p of pitches) {
      const d = Math.hypot(j.x - p.w.x, j.y - p.w.y);
      if (!best || d < best.d) best = { rise: p.rise, d };
    }
    // the joint letter is not always a text item of its own: with one pitch on the sheet there is no doubt
    const rises = [...new Set(pitches.map((p) => p.rise))];
    const rise = best?.rise ?? (rises.length === 1 ? rises[0] : null);
    if (rise !== null) slopeByJoint[s.joint] = (Math.atan(rise / 12) * 180) / Math.PI;
  }

  // A truss hung from both chords at one end (no vertical web): its bottom chord has its own pitch, the other label of the sheet
  // (tester: the heel of each chord is its depth over the cosine of its own pitch). Only when the bottom chord is sloped.
  for (const s of truss.supports.filter((x) => (isHungEnd(x) || isUpliftHungEnd(x)) && x.chord === 'BC')) {
    const topEnd = truss.supports.find((x) => (isHungEnd(x) || isUpliftHungEnd(x)) && x.chord === 'TC');
    if (!topEnd || slopeByJoint[topEnd.joint] === undefined) continue;
    const topRise = Math.tan((slopeByJoint[topEnd.joint] * Math.PI) / 180) * 12;
    const joints = page.words.filter((x) => !x.rot && x.str === s.joint && x.y > drawingFloor && x.y < drawingTop);
    // (a flat bottom chord has a stripe under its joint letters; a sloped one has none)
    if (joints.length === 0 || (chordForHeel0 && joints.some((j) => j.x >= chordForHeel0.leftX - 25 && j.x <= chordForHeel0.rightX + 25))) continue;
    const others = pitches.filter((p) => Math.abs(p.rise - topRise) > 0.01);
    let best: { rise: number; d: number } | null = null;
    for (const j of joints) for (const p of others) {
      const d = Math.hypot(j.x - p.w.x, j.y - p.w.y);
      if (!best || d < best.d) best = { rise: p.rise, d };
    }
    if (best) slopeByJoint[s.joint] = (Math.atan(best.rise / 12) * 180) / Math.PI;
  }

  // --- top chord end cut twice: a flat piece on top of the end vertical (tester: measured, not computed) ---
  // The end vertical sits in the bearing box of the hung end; one end of it meets the sloped chord edge, the other a short flat.
  const cutHeelByJoint: Record<string, number> = {};
  const topHung = truss.supports.filter((x) => (isHungEnd(x) || isUpliftHungEnd(x)) && x.chord === 'TC');
  if (topHung.length === 1) {
    const len = (s: Segment) => segmentLength(s);
    const at = (s: Segment, x: number, y: number) => Math.hypot(s.x1 - x, s.y1 - y) < 0.5 || Math.hypot(s.x2 - x, s.y2 - y) < 0.5;
    const sloped = page.segments.filter((s) => len(s) > 40 && Math.abs(s.x2 - s.x1) > 3 && Math.abs(s.y2 - s.y1) > 3);
    const flats = page.segments.filter((s) => len(s) < 40 && Math.abs(s.y2 - s.y1) < 0.2 && len(s) > 1);
    const tall = page.segments.filter((s) => Math.abs(s.x1 - s.x2) < OPEN && len(s) * scale > 4.5 && len(s) * scale < 9);
    const ends = page.segments.filter((s) => Math.abs(s.x1 - s.x2) < OPEN && len(s) * scale > 2 && len(s) * scale < 12);
    const found: number[] = [];
    for (const v of ends) {
      const [a, b] = [{ x: v.x1, y: v.y1 }, { x: v.x2, y: v.y2 }];
      const onSlope = [a, b].map((e) => sloped.some((s) => at(s, e.x, e.y)));
      const onFlat = [a, b].map((e) => flats.some((s) => at(s, e.x, e.y)));
      const cut = (onSlope[0] && !onSlope[1] && onFlat[1]) || (onSlope[1] && !onSlope[0] && onFlat[0]);
      if (!cut) continue;
      const lo = Math.min(v.y1, v.y2), hi = Math.max(v.y1, v.y2);
      // inside a bearing box: a vertical edge of the box one pitch of the box width away, as tall as the box
      const inBox = tall.some((e) => Math.abs(e.x1 - v.x1) < 0.3 && Math.min(e.y1, e.y2) <= lo + 0.5 && Math.max(e.y1, e.y2) >= hi - 0.5 && len(e) > len(v) + 1);
      if (inBox) found.push(len(v) * scale);
    }
    if (found.length === 1) cutHeelByJoint[topHung[0].joint] = snapToDimension(page, found[0]);
  }

  // --- vertical webs: two vertical faces one lumber depth apart, standing on the bottom chord ---
  const webs: VerticalWeb[] = [];
  const chord = bottomChord(page, scale, drawingFloor, drawingTop + 8);
  // no dimension ticks to read the left bearing from (Canadian sheets): the left end of the bottom chord
  const origin = originX(page) ?? chord?.leftX ?? null;
  if (origin !== null && chord) {
    const ticks = dimensionTicks(page, origin, scale);
    // a face drawn on a dimension tick is at the printed position (the points of a drawing are a little coarser than the inches)
    const snap = (x: number) => ticks.find((t) => Math.abs(t.x - x) <= 0.3)?.inches ?? (x - origin) * scale;
    const standing = vlines.flatMap((v) =>
      v.runs
        .filter(([lo, hi]) => lo >= chord.baseY + chord.depthPts - 1 && lo <= chord.baseY + chord.depthPts + 1 && hi - lo > 8)
        .map(([lo, hi]) => ({ x: v.x, top: hi, lo }))
    );
    for (const a of standing) {
      for (const b of standing) {
        if (b.x <= a.x) continue;
        const depth = nearestDepth((b.x - a.x) * scale);
        if (depth === null) continue;
        webs.push({
          left: snap(a.x),
          right: snap(b.x),
          depth,
          topLeft: (a.top - chord.baseY) * scale,
          topRight: (b.top - chord.baseY) * scale,
        });
      }
    }
  }
  return { inchesPerPoint: scale, heelByJoint, slopeByJoint, cutHeelByJoint, webs, originX: origin ?? undefined, baseY: chord?.baseY, span: origin !== null && chord ? bearingSpan(page, truss, scale, origin, chord.baseY) : undefined };
}

/** Reads the drawing of every truss sheet of a job into `truss.geometry`. */
export async function attachGeometry(
  job: PdfJob,
  getPage: (pageNumber: number) => Promise<Parameters<typeof readDrawingPage>[0]>,
  OPS: Record<string, number>
): Promise<void> {
  for (const t of job.trusses) {
    if (t.page === null) continue;
    const geometry = readTrussGeometry(await readDrawingPage(await getPage(t.page), OPS), t);
    if (geometry) t.geometry = geometry;
  }
}
