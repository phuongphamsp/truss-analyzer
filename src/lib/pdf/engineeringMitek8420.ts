/**
 * Reader for the MiTek "8.420" engineering sheets (Canadian, NBCC / CSA O86, factored loads).
 *
 * One page per truss, headed
 *   JOB NAME   TRUSS NAME   QUANTITY   PLY
 *   <job>      <label>      <qty>      <ply>
 * A BEARINGS table gives the factored reactions per joint:
 *   JT  VERT HORZ DOWN HORZ UPLIFT  BRG IN-SX  BRG IN-SX
 *   C   34   0    34   0    -68     1-8       1-8
 * and a girder has a FACTORED CONCENTRATED LOADS table (joint, position, load).
 *
 * The LUMBER table names chords by joints ("F - D  2x8  DRY  1950F 1.7E  SPF"). The chord-force table
 * lists the chord pieces with the load on each: top chord pieces carry the roof load, bottom chord pieces
 * the (smaller) ceiling load, heels and verticals none. The pieces with the smallest non-zero load are
 * the bottom chord; a lumber row whose two joints both lie on them is a bottom chord row, one whose joints
 * both lie on the top pieces is a top chord row.
 */

import type { PdfPageText } from './pdfText';
import { fisToInches } from './pdfText';
import type { PdfHangerLoad, PdfJob, PdfLumberSpec, PdfSupport, PdfTruss } from './types';

/** Any page: a set can start with a seal letter and MiTek's general reference sheet before the first truss. */
export function isMitek8420(pages: PdfPageText[]): boolean {
  return pages.some((p) => /JOB NAME\s+TRUSS NAME\s+QUANTITY/.test(p.text));
}

// the job name may hold spaces ("THORNBURN H"): the truss name is the token before quantity and ply
const HEADER_ROW = /^(.+?)\s+(\S+)\s+(\d+)\s+(\d+)(?:\s|$)/;

/** the row itself ends with the ply count; a job name ("William Blake 1623 9 St NW") or the page footer goes on after its numbers */
const HEADER_ROW_ONLY = /^(.+?)\s+(\S+)\s+(\d+)\s+(\d+)\s*$/;

/**
 * The row under the header. A job name with two numbers ("William Blake 1623 9 St NW") also fits the loose pattern, so a
 * line that is nothing but job, truss, quantity and ply wins; failing that, one with a possible quantity and ply count.
 */
function headerRow(candidates: string[]): RegExpMatchArray | undefined {
  const only = candidates.map((l) => l.match(HEADER_ROW_ONLY)).find((m) => m !== null);
  if (only) return only;
  const rows = candidates.map((l) => l.match(HEADER_ROW)).filter((m): m is RegExpMatchArray => m !== null);
  return rows.find((m) => Number(m[3]) <= 999 && Number(m[4]) <= 6) ?? rows[0];
}

// a joint is a letter ("F") or, in older versions, a number ("12")
const J = '(?:[A-Z]{1,2}|\\d{1,3})';

const BEARING_ROW = new RegExp(
  `(?:^|\\s)(${J}(?:\\([A-Z]\\))?)\\s+(-?\\d+)\\s+(-?\\d+)\\s+(-?\\d+)\\s+(-?\\d+)\\s+(-?\\d+)\\s+(MECHANICAL|HANGER BY OTHERS|[\\d-]+)(?:\\s+[\\d-]+)?`
);
// newer versions print the table beside the lumber rows, the joint letter glued to the species ("DF or SPFG   254 ...")
const BEARING_ROW_GLUED = new RegExp(BEARING_ROW.source.replace('(?:^|\\s)', '(?:^|\\s|SPF|SP|DF|HF)'));
// the location is feet-inches-sixteenths ("4-8-12") or, under a foot, inches-sixteenths ("8-12")
// columns LC1, MAX-, MAX+: a "---" is an empty column (a girder with only an upward load has its value under MAX+)
const CONCENTRATED_ROW = new RegExp(`(?:^|\\s)(${J})\\s+(\\d+-\\d+(?:-\\d+)?)\\s+(-?\\d+|---)\\s+(-?\\d+|---)\\s+(-?\\d+|---)`);
const LUMBER_ROW = new RegExp(`(?:^|\\s)(${J})\\s*-\\s*(${J})\\s+(\\d)x(\\d+)\\s+DRY\\s+(.+?)\\s+(SPF|SP|DF|HF|[A-Z]{2,4})(?:\\s|$)`);
const CHORD_PIECE = new RegExp(`(?:^|\\s)(${J})-\\s*(${J})\\s+-?\\d+\\s*\\/\\s*-?\\d+\\s+(-?[\\d.]+)\\s+-?[\\d.]+\\s+[\\d.]+\\s+\\(\\d+\\)\\s+[\\d.]+`, 'g');

// UNFACTORED REACTIONS:  JT  COMBINED  SNOW  LIVE  PERM.LIVE  WIND  DEAD  SOIL, each "max / min"
const PAIR = '(-?\\d+)\\s*\\/\\s*(-?\\d+)';
const COMPONENT_ROW = new RegExp(`(?:^|\\s)(${J})\\s+(?:-?\\d+|---)\\s+${[1, 2, 3, 4, 5, 6].map(() => PAIR).join('\\s+')}`);

/** Per joint, the uplift load duration: standard term when snow or dead pulls up (negative minimum), else short term. */
function readUpliftSources(lines: string[]): Map<string, 'standard' | 'short' | null> {
  const out = new Map<string, 'standard' | 'short' | null>();
  const header = lines.findIndex((l) => /JT\s+COMBINED\s+SNOW\s+LIVE\s+PERM\.LIVE\s+WIND\s+DEAD\s+SOIL/.test(l));
  if (header < 0) return out;
  for (let i = header + 1; i < lines.length; i++) {
    const m = lines[i].match(COMPONENT_ROW);
    if (!m || out.has(m[1])) continue;
    // minimum of each component: snow, live, permanent live, wind, dead, soil
    const mins = [3, 5, 7, 9, 11, 13].map((k) => Number(m[k]));
    // the component that pulls up hardest decides: snow or dead is standard term, any other (live, wind, soil) short term
    const lowest = Math.min(...mins);
    const [snow, , , , dead] = mins;
    out.set(m[1], lowest < 0 ? (lowest === snow || lowest === dead ? 'standard' : 'short') : null);
  }
  return out;
}

function locationInches(loc: string): number | null {
  const parts = loc.split('-').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return null;
  if (parts.length === 3) return fisToInches(loc);
  return parts.length === 2 ? parts[0] + parts[1] / 16 : null;
}

interface LumberRow {
  from: string;
  to: string;
  spec: PdfLumberSpec;
}

/** Top and bottom chord lumber of a sheet, told apart by the load carried by the chord pieces. */
function readChords(lines: string[]): {
  top: LumberRow[];
  bottom: LumberRow[];
  chordOf: (joint: string) => 'TC' | 'BC' | null;
  /** lumber of the chord piece a joint lies on (the deepest when it is where two pieces meet) */
  specAt: (joint: string) => PdfLumberSpec | null;
} {
  const rows: LumberRow[] = [];
  for (const l of lines) {
    const m = l.match(LUMBER_ROW);
    if (m) rows.push({ from: m[1], to: m[2], spec: { size: `${m[3]}x${m[4]}`, grade: m[5].trim(), species: m[6] } });
  }
  const pieces: Array<{ a: string; b: string; load: number }> = [];
  for (const l of lines) for (const m of l.matchAll(CHORD_PIECE)) pieces.push({ a: m[1], b: m[2], load: Math.abs(Number(m[3])) });
  const loads = [...new Set(pieces.map((p) => p.load).filter((v) => v > 0))].sort((x, y) => x - y);
  const none = () => null;
  // no chord forces to tell the chords apart: the lumber rows are all there is (the deepest stands for the chord)
  // (a sheet with one chord row only, a hip girder, has just its top chord: every joint is on it)
  if (rows.length > 0 && loads.length < 2) return { top: rows, bottom: rows, chordOf: rows.length === 1 ? () => 'TC' : none, specAt: rows.length === 1 ? () => rows[0].spec : none };
  if (rows.length === 0) return { top: [], bottom: [], chordOf: none, specAt: none };
  const near = (v: number, ref: number) => Math.abs(v - ref) <= ref * 0.2;
  const nodes = (ref: number) => new Set(pieces.filter((p) => near(p.load, ref)).flatMap((p) => [p.a, p.b]));
  // The load of the bottom chord: the plates table types each joint ("G  BMV1+p": B = bottom chord, T = top chord), so the
  // pieces at a bottom chord joint tell it. Without that, the smallest load (a short top chord tail can be smaller).
  const plateBottom = new Set<string>();
  for (const l of lines) {
    const m = l.match(new RegExp(`^(${J})\\s+B[A-Za-z0-9+\\-]{2,}\\s+[A-Z]{2,4}\\d*\\s+[\\d.]+\\s+[\\d.]+`));
    if (m) plateBottom.add(m[1]);
  }
  const atBottomJoints = pieces.filter((p) => p.load > 0 && (plateBottom.has(p.a) || plateBottom.has(p.b))).map((p) => p.load);
  const bottomLoad = atBottomJoints.length > 0 ? Math.min(...atBottomJoints) : loads[0];
  const bottomNodes = nodes(bottomLoad);
  const topNodes = nodes(loads[loads.length - 1]);
  // every piece carrying more than the bottom chord does lies on the top chord (its load changes along the roof)
  const aboveBottom = new Set(pieces.filter((p) => p.load > bottomLoad * 1.2).flatMap((p) => [p.a, p.b]));
  const on = (set: Set<string>) => (r: LumberRow) => set.has(r.from) && set.has(r.to);
  // a lumber row names the two ends of a run of chord pieces ("A - C" is A-B and B-C): the joints between lie on the path
  const adjacent = new Map<string, Set<string>>();
  for (const p of pieces.filter((q) => q.load > 0)) {
    adjacent.set(p.a, (adjacent.get(p.a) ?? new Set()).add(p.b));
    adjacent.set(p.b, (adjacent.get(p.b) ?? new Set()).add(p.a));
  }
  const pathNodes = (from: string, to: string): Set<string> => {
    const previous = new Map<string, string | null>([[from, null]]);
    const queue = [from];
    for (let i = 0; i < queue.length && !previous.has(to); i++) {
      for (const n of adjacent.get(queue[i]) ?? []) if (!previous.has(n)) { previous.set(n, queue[i]); queue.push(n); }
    }
    const out = new Set<string>();
    for (let n: string | null | undefined = previous.has(to) ? to : null; n; n = previous.get(n)) out.add(n);
    return out.size > 0 ? out : new Set([from, to]);
  };
  const depthOf = (r: LumberRow) => Number(r.spec.size.split('x')[1]);
  return {
    top: rows.filter(on(topNodes)),
    bottom: rows.filter(on(bottomNodes)),
    chordOf: (joint) => (bottomNodes.has(joint) ? 'BC' : aboveBottom.has(joint) ? 'TC' : null),
    specAt: (joint) => {
      const chordSet = bottomNodes.has(joint) ? bottomNodes : aboveBottom.has(joint) ? aboveBottom : null;
      if (!chordSet) return null;
      const covering = rows.filter((r) => chordSet.has(r.from) && chordSet.has(r.to) && pathNodes(r.from, r.to).has(joint));
      return covering.length === 0 ? null : covering.reduce((a, b) => (depthOf(b) > depthOf(a) ? b : a)).spec;
    },
  };
}

/** The deepest row stands for the chord (the payload reads width and depth from the largest chord). */
function chordSpec(rows: LumberRow[]): PdfLumberSpec | null {
  const depth = (r: LumberRow) => Number(r.spec.size.split('x')[1]);
  return rows.length === 0 ? null : rows.reduce((best, r) => (depth(r) > depth(best) ? r : best)).spec;
}

function parsePage(lines: string[], pageNumber: number): PdfTruss | null {
  const h = lines.findIndex((l) => /JOB NAME\s+TRUSS NAME\s+QUANTITY/.test(l));
  if (h < 0) return null;
  const row = headerRow(lines.slice(h + 1, h + 8));
  if (!row) return null;

  const t: PdfTruss = {
    label: row[2],
    page: pageNumber,
    type: '',
    qty: Number(row[3]),
    ply: Number(row[4]),
    topChord: null,
    botChord: null,
    webs: null,
    exceptions: { topChord: [], botChord: [], webs: [] },
    supports: [],
    hangerLoads: [],
    notes: [],
  };

  // --- bearings table ---
  const supports: PdfSupport[] = [];
  const tableAt = lines.findIndex((l) => /JT\s+VERT\s+HORZ\s+DOWN\s+HORZ\s+UPLIFT/.test(l));
  // the glued reading only where the plain one finds no bearing
  for (const glued of [false, true]) {
    if (tableAt < 0 || supports.length > 0) break;
    for (let i = tableAt + 1; i < lines.length; i++) {
      if (/UNFACTORED|SEE MITEK|PROVIDE ANCHORAGE|BEARING MATERIAL/.test(lines[i])) break;
      const m = lines[i].match(glued ? BEARING_ROW_GLUED : BEARING_ROW);
      if (m) {
        supports.push({
          joint: m[1],
          down: Number(m[4]),
          uplift: Number(m[6]),
          bearing: /^HANGER/i.test(m[7]) ? 'MECHANICAL' : m[7], // some versions print "HANGER BY OTHERS" for a hung end
          upliftLoadCase: null,
        });
      }
    }
  }
  t.supports = supports;

  const chords = readChords(lines);
  for (const s of t.supports) s.chord = chords.chordOf(s.joint);
  const sources = readUpliftSources(lines);
  for (const s of t.supports) s.upliftSource = sources.get(s.joint) ?? null;
  t.topChord = chordSpec(chords.top);
  t.botChord = chordSpec(chords.bottom);
  // the left bearing is where the bottom chord starts: a joint that no bottom row ends on
  // the row of joint positions under the title: a negative first value is the overhang beyond the left bearing
  const ruler = lines.find((l) => /^-?\d+-\d+-\d+\s+0-0(\s|$)/.test(l));
  const first = ruler?.match(/^(-?)(\d+-\d+-\d+)/);
  if (first) t.leftOverhang = first[1] ? (fisToInches(first[2]) ?? 0) : 0;
  t.leftJoint = chords.bottom.find((r) => !chords.bottom.some((o) => o !== r && o.to === r.from))?.from ?? null;

  // --- factored concentrated loads (girder) ---
  const loadsAt = lines.findIndex((l) => /FACTORED CONCENTRATED LOADS/.test(l));
  if (loadsAt >= 0) {
    const loads: PdfHangerLoad[] = [];
    for (let i = loadsAt + 1; i < lines.length; i++) {
      if (/CONNECTION REQUIREMENTS/.test(lines[i])) break;
      const m = lines[i].match(CONCENTRATED_ROW);
      if (!m) continue;
      const position = locationInches(m[2]);
      const value = [m[3], m[4], m[5]].map(Number).find((x) => Number.isFinite(x)) ?? 0;
      if (position !== null) loads.push({ position, load: Math.abs(value), chord: chords.chordOf(m[1]), joint: m[1], spec: chords.specAt(m[1]), byLayout: m[3] === '---' && m[4] === '---' || undefined });
    }
    t.hangerLoads = loads;
  }
  return t;
}

/** The truss name printed in the header of a page, or null for a page that is not a truss sheet. */
function sheetLabel(lines: string[]): { label: string; job: string } | null {
  const h = lines.findIndex((l) => /JOB NAME\s+TRUSS NAME\s+QUANTITY/.test(l));
  if (h < 0) return null;
  const row = headerRow(lines.slice(h + 1, h + 8));
  return row ? { label: row[2], job: row[1] } : null;
}

const HEADER_MARK = /JOB NAME\s+TRUSS NAME\s+QUANTITY/;

/**
 * Lines under the header that fit the truss row but are printed on most pages: the job name and address
 * ("William Blake 1623 9 St NW"). The row of a truss changes from sheet to sheet, so a line that does not is no truss row.
 * Needs at least three sheets to compare.
 */
function repeatedRows(pages: string[][]): Set<string> {
  const seen = new Map<string, number>();
  let sheets = 0;
  for (const lines of pages) {
    const h = lines.findIndex((l) => HEADER_MARK.test(l));
    if (h < 0) continue;
    sheets++;
    for (const l of new Set(lines.slice(h + 1, h + 8))) if (HEADER_ROW.test(l)) seen.set(l, (seen.get(l) ?? 0) + 1);
  }
  const out = new Set<string>();
  if (sheets >= 3) for (const [l, n] of seen) if (n > sheets / 2) out.add(l);
  return out;
}

export function parseMitek8420(pages: PdfPageText[]): PdfJob {
  let jobName = '';
  const notes: string[] = [];
  const boilerplate = repeatedRows(pages.map((pg) => pg.lines.map((l) => l.text)));
  // a sheet can run over several pages ("CONTINUED ON PAGE 2"): consecutive pages of one truss are read as one
  const sheets: Array<{ label: string; page: number; lines: string[] }> = [];
  for (const page of pages) {
    const lines = page.lines.map((l) => l.text).filter((l) => !boilerplate.has(l));
    const head = sheetLabel(lines);
    if (!head) continue;
    jobName = jobName || head.job;
    const last = sheets[sheets.length - 1];
    if (last && last.label === head.label) last.lines.push(...lines);
    else sheets.push({ label: head.label, page: page.page, lines: [...lines] });
  }
  const trusses = sheets.map((sh) => parsePage(sh.lines, sh.page)).filter((t): t is PdfTruss => t !== null);
  // every sheet came out with one name although the pages carry several trusses: the name was probably read from the wrong line
  const headed = pages.filter((pg) => pg.lines.some((l) => HEADER_MARK.test(l.text))).length;
  if (headed >= 3 && sheets.length === 1) notes.push(`All ${headed} sheets were read as one truss ("${sheets[0].label}"); the truss name may have been read from the wrong line.`);
  return { format: 'mitek-canada', jobName, trusses, ...(notes.length ? { notes } : {}) };
}
