/**
 * SST Hanger Selector — Payload Builder
 *
 * Maps truss-analyzer data (GirderGroup + CarriedTruss) to SST API payload.
 * Designed specifically for truss-analyzer's data model — NOT a port of PoC Python.
 *
 * Key mapping decisions:
 * - Both carrying (girder) and carried (truss) use material=5 (Truss)
 * - Girder bottom chord dimensions → carryingMember width/depth
 * - Carried truss heel height at bearing side → carriedMember depth
 * - Carried truss bottom chord width → carriedMember width
 * - downReaction/upliftReaction → loads (already computed by enrichCarriedTrusses)
 * - ply defaults to 1 (not parsed from TRE files)
 * - skewAngle defaults to 0 (bearing orientation not in TRE/IFC data)
 */

import type { GirderGroup, CarriedTruss, TreData } from '../types';
import type { SSTPayload, SSTCarriedMember, SSTCarryingMember, SSTRegion } from './sst-types';
import {
  MATERIAL_TRUSS,
  MATERIAL_TRUSS_DF,
  MATERIAL_TRUSS_HF,
  MATERIAL_TRUSS_SP,
  MATERIAL_TRUSS_SPF,
  ANSITPI_END,
  ANSITPI_INTERIOR,
  ANSITPI_OFF,
  DEFAULT_REGION,
  REGION_CONFIG,
  DL_DURATION_STANDARD_TERM,
  STYLE_ALL,
  FASTENER_ALL,
  FLUSH_BOTTOM,
  SKEW_TYPE_NONE,
  SKEW_TYPE_LEFT,
  SKEW_TYPE_RIGHT,
  SLOPE_TYPE_NONE,
  SLOPE_TYPE_UP,
  SLOPE_TYPE_DOWN,
  DL_DURATION_DEAD,
  DL_DURATION_FLOOR,
  DL_DURATION_SNOW,
  DL_DURATION_ROOF,
  DL_DURATION_WIND_QUAKE,
  UL_DURATION_NORMAL,
  UL_DURATION_WIND_QUAKE,
} from './sst-types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Map a lumber species string (from TRE file) to the SST API material code.
 *
 * TRE species strings → SST material codes:
 *   "DF"  (Douglas Fir)     → 5
 *   "HF"  (Hem Fir)         → 6
 *   "SP"  (Southern Pine)   → 7
 *   "SPF" (Spruce Pine Fir) → 8
 *
 * Matching is case-insensitive and checks if the species token appears
 * anywhere in the spec string (e.g. "2x4 No.2 SP" → 7).
 * Falls back to MATERIAL_TRUSS (5 = DF) if species is unknown.
 */
export function speciesStringToMaterial(speciesOrSpec: string | undefined): number {
  if (!speciesOrSpec) return MATERIAL_TRUSS;
  const s = speciesOrSpec.trim().toUpperCase();
  // Check longest token first to avoid "SP" matching inside "SPF"
  if (s === 'SPF' || s.endsWith(' SPF')) return MATERIAL_TRUSS_SPF;
  if (s === 'SP'  || s.endsWith(' SP'))  return MATERIAL_TRUSS_SP;
  if (s === 'HF'  || s.endsWith(' HF'))  return MATERIAL_TRUSS_HF;
  if (s === 'DF'  || s.endsWith(' DF'))  return MATERIAL_TRUSS_DF;
  // Fallback: scan for token anywhere in the string
  const tokens = s.split(/[\s,]+/);
  if (tokens.includes('SPF')) return MATERIAL_TRUSS_SPF;
  if (tokens.includes('SP'))  return MATERIAL_TRUSS_SP;
  if (tokens.includes('HF'))  return MATERIAL_TRUSS_HF;
  if (tokens.includes('DF'))  return MATERIAL_TRUSS_DF;
  return MATERIAL_TRUSS; // default: DF (5)
}

/**
 * Map TRE load-case DOL factor → SST download duration type constant.
 *
 * TRE DOL factors (from LoadCase definitions):
 *   0.90 → Dead only
 *   1.00 → Floor
 *   1.15 → Snow / Roof Live
 *   1.25 → Roof Live (uninhabitable attic)
 *   1.60 → Wind / Seismic
 *
 * SST duration constants are factor × 100 (e.g. Roof 125 = 125).
 */
function dolFactorToDownloadDuration(
  dolFactor: number | undefined,
  region: SSTRegion = DEFAULT_REGION
): number {
  // CAN selector only offers "Standard Term 1.00" for download duration
  if (region === 'can') return DL_DURATION_STANDARD_TERM;
  if (dolFactor === undefined || dolFactor === null) return REGION_CONFIG[region].defaultDownload;
  const f = Math.round(dolFactor * 100); // e.g. 1.15 → 115, 1.60 → 160
  if (f <= 90)  return DL_DURATION_DEAD;
  if (f <= 100) return DL_DURATION_FLOOR;
  if (f <= 115) return DL_DURATION_SNOW;
  if (f <= 125) return DL_DURATION_ROOF;
  return DL_DURATION_WIND_QUAKE; // 160
}

function dolFactorToUpliftDuration(
  dolFactor: number | undefined,
  region: SSTRegion = DEFAULT_REGION
): number {
  if (dolFactor === undefined || dolFactor === null) return REGION_CONFIG[region].defaultUplift;

  if (region === 'can') {
    // CAN: the duration code is the DOL straight from REACTION INFO x 100
    // (1.00 → 100 Standard Term, 1.15 → 115 Short Term). A DOL that is not one of the
    // CAN options is snapped to the nearest option (ties go to the lower, i.e. 100):
    // above 1.15 (e.g. 1.25, 1.60) → Short Term 1.15, below 1.00 (e.g. 0.65, 0.90) → Standard Term 1.00.
    // Provisional rule, pending tester confirmation.
    const code = Math.round(dolFactor * 100);
    const options = Object.keys(REGION_CONFIG.can.upliftDurationLabels).map(Number).sort((a, b) => a - b);
    return options.reduce((best, o) => (Math.abs(o - code) < Math.abs(best - code) ? o : best), options[0]);
  }

  // USA: >= 1.33 (Wind/Seismic) → 160; < 1.33 → 100 (Normal)
  return dolFactor >= 1.33 ? UL_DURATION_WIND_QUAKE : UL_DURATION_NORMAL;
}


interface MemberDims {
  width: number;
  depth: number;
}

/**
 * Find the bottom chord member with the largest cross-section from treData.members.
 * Returns actual lumber dimensions (inches), e.g. width=1.5, depth=3.5 for a 2x4.
 */
function findBottomChord(members: TreData['members'], type: 'BottomChord' | 'TopChord' = 'BottomChord'): MemberDims | null {
  if (!members || members.length === 0) return null;

  const bcs = members.filter(
    (m) => m.type === type && m.width > 0 && m.depth > 0
  );
  if (bcs.length === 0) return null;

  // Pick largest cross-section area
  const best = bcs.reduce((a, b) =>
    a.width * a.depth >= b.width * b.depth ? a : b
  );
  return { width: best.width, depth: best.depth };
}

interface KingPostResult {
  hasKingPost: boolean;
  kingWidth: number;   // face width of the vertical web toward the hanger = lumber depth (e.g. 3.5" for 2x4)
  kingHeight: number;  // vertical height of the king post segment (yMax - yMin)
}

/**
 * Width (inches) that a carried truss occupies along the girder at its hanger.
 *
 * = thickness of the carried truss (bottom chord width x plies), widened for skew:
 *   a truss skewed by theta meets the girder with a cut face of thickness / cos(theta).
 * The hanger position in the TRE (LG*T field[2]) is the CENTER of the carried truss
 * (confirmed by tester), so the truss spans [x - w/2, x + w/2].
 */
function carriedFootprintWidth(carried: CarriedTruss): number {
  const bc = findBottomChord(carried.treData?.members);
  const thickness = (bc?.width ?? 1.5) * (carried.treData?.ply ?? 1);
  const hangerAngle = carried.hangerAngle ?? 90;
  const rawSkew = hangerAngle <= 180 ? hangerAngle - 90 : hangerAngle - 270;
  const cos = Math.cos((Math.abs(rawSkew) * Math.PI) / 180);
  return thickness / Math.max(cos, 1e-6); // ~90 deg skew => huge width => never fits
}

/**
 * Detect whether a vertical web (king post) exists at the connection point
 * of a carried truss on the girder.
 *
 * Rule (confirmed by tester review):
 * 1. Only vertical Web members are considered: exactly 2 distinct x values
 *    (left face & right face) and a meaningful y range.
 * 2. The carried truss must FIT INSIDE the vertical: its whole footprint
 *    [connectionX - w/2, connectionX + w/2] must lie within [xLeft, xRight].
 *    If any part sticks out, there is no king post (N/A).
 * 3. Extract:
 *    - kingWidth  = lumber depth (face width toward hanger, e.g. 3.5" for 2x4)
 *    - kingHeight = the LOWER of the two top edges of the vertical
 *                  (the top of the vertical follows the roof slope)
 *
 * @param footprintWidth width of the carried truss along the girder (see carriedFootprintWidth)
 */
function findKingPost(
  members: TreData['members'],
  connectionX: number,
  footprintWidth: number
): KingPostResult {
  const EPS = 0.001; // inches — floating point slack when comparing edges

  if (!members || members.length === 0) {
    return { hasKingPost: false, kingWidth: 0, kingHeight: 0 };
  }

  const webMembers = members.filter(m => m.type === 'Web' && m.isStructural);
  const round3 = (v: number) => Math.round(v * 1000) / 1000;

  for (const web of webMembers) {
    const coords = web.coords;
    if (coords.length < 2) continue;

    const xs = coords.map(c => round3(c.x));
    const ys = coords.map(c => c.y);

    // A vertical king post has exactly 2 distinct x values (left face & right face)
    // and the y range must be meaningful (not a degenerate point)
    const uniqueXs = [...new Set(xs)].sort((p, q) => p - q);
    const yRange = Math.max(...ys) - Math.min(...ys);
    if (uniqueXs.length !== 2 || yRange <= 0.5) continue;

    const [xLeft, xRight] = uniqueXs;

    // The carried truss must fit entirely inside the vertical
    const half = footprintWidth / 2;
    if (connectionX - half < xLeft - EPS || connectionX + half > xRight + EPS) continue;

    // Top edge of each face; the vertical's top follows the roof slope, use the lower one
    const topOf = (x: number) =>
      Math.max(...coords.filter(c => round3(c.x) === x).map(c => c.y));
    const kingHeight = Math.min(topOf(xLeft), topOf(xRight));

    return {
      hasKingPost: true,
      // Face width toward hanger = lumber depth (e.g. 3.5" for 2x4)
      // web.width = thickness (1.5"), web.depth = face depth (3.5")
      kingWidth: web.depth,
      kingHeight,
    };
  }

  return { hasKingPost: false, kingWidth: 0, kingHeight: 0 };
}

/**
 * Compute ANSI/TPI 1 connection type for a hanger on a girder.
 *
 * Rule (ANSI/TPI 1):
 *   End Connection     (3) — hanger is within 5d from the NEAREST bearing end
 *   Interior Connection(6) — hanger is >= 5d from BOTH bearing ends
 *
 * where d = actual depth of the girder bottom chord (inches).
 *
 * Hanger position (xInches) is measured from the LEFT physical end of the girder.
 * Left bearing  = leftStub  (inches from left end to left bearing point)
 * Right bearing = span - rightStub
 *
 * Returns an object so the UI can display the computed distances.
 */
export interface AnsitpiResult {
  ansitpi: number;           // ANSITPI_END (3) or ANSITPI_INTERIOR (6)
  distFromNearestBearing: number;  // inches — distance from nearest bearing
  threshold: number;         // 5d in inches
  isEndConnection: boolean;
  girderBCDepth: number;     // d used in calculation
}

export function computeAnsitpi(
  group: GirderGroup,
  carried: CarriedTruss
): AnsitpiResult {
  const tre = group.girder.treData;

  // Girder bottom chord depth (d)
  const girderBC = findBottomChord(tre?.members);
  const d = girderBC?.depth ?? 5.5; // default 2x6
  const threshold = 5 * d;

  // Hanger x position on girder (inches from left physical end)
  const xInches = carried.localX ?? 0;

  // Bearing positions (inches from left physical end)
  const leftBearing  = tre?.leftStub  ?? 0;
  const rightBearing = (tre?.span ?? 0) - (tre?.rightStub ?? 0);

  const distFromLeft  = xInches - leftBearing;
  const distFromRight = rightBearing - xInches;
  const distFromNearestBearing = Math.min(distFromLeft, distFromRight);

  const isEndConnection = distFromNearestBearing < threshold;

  return {
    ansitpi: isEndConnection ? ANSITPI_END : ANSITPI_INTERIOR,
    distFromNearestBearing,
    threshold,
    isEndConnection,
    girderBCDepth: d,
  };
}

/**
 * Spec ("2x8 2400F 2.0E SP") of the LOWEST bottom-chord member.
 *
 * A bottom chord can be made of stacked members (e.g. a 2x8 SP with a 2x4 SPF above it).
 * The carried truss hangs on the lowest one, so its species is the one that counts (tester
 * spec). Lowest = smallest Y; members at the same height prefer the larger cross-section so
 * zero-height ledger pieces are ignored.
 */
function lowestBottomChordSpec(members: TreData['members']): string | undefined {
  const bcs = (members ?? []).filter((m) => m.type === 'BottomChord' && m.coords && m.coords.length > 0);
  if (bcs.length === 0) return undefined;
  const minY = (m: (typeof bcs)[number]) => Math.min(...m.coords.map((c) => c.y));
  const lowest = Math.min(...bcs.map(minY));
  const atBottom = bcs.filter((m) => minY(m) - lowest < 0.01);
  const pick = atBottom.reduce((a, b) => (b.width * b.depth > a.width * a.depth ? b : a));
  return `${pick.size} ${pick.grade} ${pick.species}`;
}

/** Bottom-chord species string of the girder (carrying member) */
export function getGirderSpecies(group: GirderGroup): string | undefined {
  return (
    lowestBottomChordSpec(group.girder.treData?.members)
    ?? group.girder.treData?.cuttingMembers?.find(m => m.type === 'BottomChord')?.species
    ?? group.girder.treData?.bottomChord
    ?? group.girder.ifcBottomChord
  );
}

/** Spec string of the (largest) top chord member, when the model has one (PDF jobs). */
function topChordSpec(members: TreData['members']): string | undefined {
  const tcs = (members ?? []).filter((m) => m.type === 'TopChord' && m.width > 0 && m.depth > 0);
  if (tcs.length === 0) return undefined;
  const pick = tcs.reduce((a, b) => (b.width * b.depth > a.width * a.depth ? b : a));
  return `${pick.size} ${pick.grade} ${pick.species}`;
}

/** Bottom-chord species string of the carried truss */
export function getCarriedSpecies(carried: CarriedTruss): string | undefined {
  return (
    lowestBottomChordSpec(carried.treData?.members)
    ?? carried.treData?.cuttingMembers?.find(m => m.type === 'BottomChord')?.species
    ?? carried.treData?.bottomChord
  );
}

/** SST material code to send for a species string in a region (applies the region's substitutions). */
export function resolveMaterial(species: string | undefined, region: SSTRegion): number {
  const raw = speciesStringToMaterial(species);
  return REGION_CONFIG[region].materialSubstitutions[raw] ?? raw;
}

const MATERIAL_SPECIES_NAME: Record<number, string> = {
  [MATERIAL_TRUSS_DF]: 'DF',
  [MATERIAL_TRUSS_HF]: 'HF',
  [MATERIAL_TRUSS_SP]: 'SP',
  [MATERIAL_TRUSS_SPF]: 'SPF',
};

/**
 * Reasons why the hanger lookup cannot run for this connection in the given
 * region (e.g. HF / SP lumber is not offered by the CAN selector).
 * Empty array = OK to query.
 */
export function getRegionIssues(
  group: GirderGroup,
  carried: CarriedTruss,
  region: SSTRegion
): string[] {
  const supported = REGION_CONFIG[region].supportedTrussMaterials;
  const issues: string[] = [];
  const check = (who: string, species: string | undefined) => {
    const material = resolveMaterial(species, region);
    if (!supported.includes(material)) {
      const name = MATERIAL_SPECIES_NAME[material] ?? String(material);
      const allowed = supported.map((m) => MATERIAL_SPECIES_NAME[m] ?? m).join(', ');
      issues.push(
        `${who} species ${name} is not available in ${REGION_CONFIG[region].label} (supported: ${allowed}).`
      );
    }
  };
  check('Girder', getGirderSpecies(group));
  check('Carried truss', getCarriedSpecies(carried));
  return issues;
}

/**
 * Heel height of a carried truss at the end that sits on the girder.
 *
 * Read directly from the girder's hanger line for this truss (tester spec): the 7th value
 * after "=" of its LG*T entry, e.g. LG2T=0 1 50 0 J10 1.5 4.206 ... -> 4.206.
 * Only when that value is missing falls back to the TRE's Left/Right Heel Height chosen by
 * bearing side, then to 3.5" (2x4 depth).
 */
function getCarriedDepth(carried: CarriedTruss): number {
  const hangerHeel = carried.hanger?.heelHeight;
  if (hangerHeel !== undefined && hangerHeel > 0) return hangerHeel;

  const tre = carried.treData;
  if (!tre) return 3.5;
  // Use heel height matching the bearing side (left/right)
  if (carried.bearingSide === 'left') return tre.leftHeel ?? tre.rightHeel ?? 3.5;
  return tre.rightHeel ?? tre.leftHeel ?? 3.5;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build SST API payload for a single carried truss on a girder.
 *
 * @param group   The girder group containing the girder instance
 * @param carried The specific carried truss to query hangers for
 * @param region  'us' (default) or 'can' — selects building code, durations, ANSI/TPI handling
 * @returns       Complete SSTPayload ready to POST to the API
 */
export function buildSSTPayload(
  group: GirderGroup,
  carried: CarriedTruss,
  region: SSTRegion = DEFAULT_REGION
): SSTPayload {
  // --- Carrying member (girder) ---
  // PDF jobs: a connection on the top chord of the girder hangs from the top chord (its size and species)
  const onTopChord = group.source === 'pdf' && carried.hanger?.chord === 1;
  const girderBC =
    (onTopChord ? carried.carryingChord ?? findBottomChord(group.girder.treData?.members, 'TopChord') : null) ??
    findBottomChord(group.girder.treData?.members);
  const girderWidth = girderBC?.width ?? 1.5;
  const girderDepth = girderBC?.depth ?? 5.5;

  // Detect king post (vertical web) under this carried truss: the whole truss must fit
  // inside the vertical. connectionX = localX (center of the carried truss) along the girder.
  // (a truss hung from the top chord of the girder does not stand on a vertical web: tester)
  const kingPost = onTopChord
    ? { hasKingPost: false, kingWidth: 0, kingHeight: 0 }
    : findKingPost(group.girder.treData?.members, carried.localX, carriedFootprintWidth(carried));

  // kingHeight: use actual vertical segment height if king post found,
  // otherwise 0 (no king post = no vertical height to report).
  const kingHeight = kingPost.hasKingPost
    ? kingPost.kingHeight
    : 0;

  // Ply from [ADDITIONAL TRUSS INFO] Ply= field; default 1 if not found
  const girderPly = group.girder.treData?.ply ?? 1;

  // Species → material code for girder (carrying member).
  // Use the bottom chord species from cuttingMembers (authoritative) or
  // fall back to the majority bottomChord spec string (e.g. "2x6 No.2 SP").
  const girderMaterial = resolveMaterial(onTopChord ? (carried.carryingChord ? carried.carryingChord.species : topChordSpec(group.girder.treData?.members)) ?? getGirderSpecies(group) : getGirderSpecies(group), region);

  const carryingMember: SSTCarryingMember = {
    material: girderMaterial,
    width: girderWidth,
    depth: girderDepth,
    ply: girderPly,
    topChord: 0,
    topChordPly: 0,
    kingWidth: kingPost.hasKingPost ? kingPost.kingWidth : 0,
    kingHeight,
  };

  // --- Carried member (truss) ---
  const carriedBC = findBottomChord(carried.treData?.members);
  const carriedWidth = carriedBC?.width ?? 1.5;
  const carriedDepth = getCarriedDepth(carried);

  // Loads — already computed by enrichCarriedTrusses() in parser.ts
  const load = Math.round(Math.abs(carried.downReaction ?? 0));
  const uplift = Math.round(Math.abs(carried.upliftReaction ?? 0));

  // Ply from [ADDITIONAL TRUSS INFO] Ply= field of carried truss; default 1 if not found
  const carriedPly = carried.treData?.ply ?? 1;

  // Species → material code for carried truss.
  // Use the bottom chord species from cuttingMembers (authoritative) or
  // fall back to the majority bottomChord spec string (e.g. "2x4 No.2 SP").
  const carriedMaterial = resolveMaterial(getCarriedSpecies(carried), region);

  // Skew angle — derived from LG*T field[14] (angle of carried truss relative to girder).
  // If hangerAngle in [0, 180]  → skewAngle = hangerAngle - 90   (range: -90 to +90)
  // If hangerAngle in (180, 360] → skewAngle = hangerAngle - 270  (range: -90 to +90)
  // Negative skewAngle = Left, Positive = Right, Zero = None.
  // Use hangerAngle already assigned during computeCarriedTrussGeometry()
  // which maps each LG*T entry in order to each CarriedTruss — no re-lookup needed.
  const hangerAngle = carried.hangerAngle ?? 90;
  const rawSkew   = hangerAngle <= 180 ? hangerAngle - 90 : hangerAngle - 270;
  const skewAngle = Math.round(Math.abs(rawSkew));
  const skewType  = skewAngle === 0
    ? SKEW_TYPE_NONE
    : (rawSkew < 0 ? SKEW_TYPE_LEFT : SKEW_TYPE_RIGHT);

  // Slope angle — read directly from the hanger line of this carried truss (tester spec):
  // the signed value at LG*T field[10] (block #12), > 0 = Down, < 0 = Up, 0 = None.
  // Only when there is no hanger line, fall back to the Bottom Chord Slopes derivation below.
  //
  // Fallback: derived from Bottom Chord Slopes of the carried truss at the bearing end.
  // SST HS only understands slope as "chord going downward into the connection".
  // bearingSide='right' → last segment, keep sign as-is
  // bearingSide='left'  → first segment, negate (mirror) so the sign matches SST convention
  // Example: TRE segments [11.77, -11.77]
  //   right bearing → -11.77 → slopeAngle=12, UP
  //   left  bearing → 11.77 → negate → -11.77 → slopeAngle=12, UP
  const bcSlopes = carried.treData?.bottomChordSlopes;
  const rawSlope = bcSlopes && bcSlopes.length > 0
    ? (carried.bearingSide === 'right' ? bcSlopes[bcSlopes.length - 1] : bcSlopes[0])
    : 0;
  const bcSlopeAtBearing = carried.bearingSide === 'left' ? -rawSlope : rawSlope;
  const slopeValue = carried.hanger ? carried.hanger.slope : bcSlopeAtBearing;
  const slopeAngle = Math.round(Math.abs(slopeValue)); // API slopeAngle is an int32
  const slopeType  = slopeAngle === 0
    ? SLOPE_TYPE_NONE
    : (slopeValue < 0 ? SLOPE_TYPE_UP : SLOPE_TYPE_DOWN);

  const carriedMember: SSTCarriedMember = {
    material: carriedMaterial,
    width: carriedWidth,
    depth: carriedDepth > 0 ? carriedDepth : 3.5,
    ply: carriedPly,
    loads: { load, uplift },
    angle: {
      skewAngle,                    // magnitude (always >= 0) sent to SST API
      skewRaw: Math.round(rawSkew), // signed (-90 to +90), used for UI display
      skewType,                     // 0=None, 1=Left(negative), 2=Right(positive)
      slopeAngle,
      slopeType,
    },
  };

  // ANSI/TPI 1 connection type — computed from hanger distance vs 5d rule.
  // Not applicable in CAN (selector hides it and sends 0).
  const config = REGION_CONFIG[region];
  const ansitpi = config.usesAnsitpi ? computeAnsitpi(group, carried).ansitpi : ANSITPI_OFF;

  // --- Full payload ---
  return {
    style: STYLE_ALL,
    buildingCode: config.buildingCode,
    concealed: 0,
    fastenerType: FASTENER_ALL,
    sort: 0,
    ledger: 0,
    designInformations: {
      downloadDurationType:   dolFactorToDownloadDuration(carried.downDolFactor, region),
      upliftLoadDurationType: dolFactorToUpliftDuration(carried.upliftDolFactor, region),
    },
    filters: {
      depth: 0,
      model: '',
      series: '',
      webStiffeners: 0,
      width: 0,
    },
    carriedMembers: [carriedMember],
    flushOption: FLUSH_BOTTOM,
    carryingMember: carryingMember,
    ansitpi,
  };
}

/**
 * Build payloads for ALL carried trusses in a girder group.
 * Returns array of [CarriedTruss, SSTPayload] pairs.
 */
export function buildBatchPayloads(
  group: GirderGroup,
  region: SSTRegion = DEFAULT_REGION
): Array<{ carried: CarriedTruss; payload: SSTPayload }> {
  return group.carriedTrusses
    .filter((ct) => ct.downReaction != null && ct.downReaction > 0)
    .map((ct) => ({
      carried: ct,
      payload: buildSSTPayload(group, ct, region),
    }));
}
