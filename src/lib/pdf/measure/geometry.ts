/**
 * Measure & Take-off — pure geometry, scale and quantity helpers.
 *
 * Coordinate convention used throughout the measure tool:
 * a point is expressed in "view points": the pdf.js viewport of the page at
 * scale 1 (origin top-left, y down, 1 unit = 1 PDF point = 1/72 inch, page
 * rotation already applied). Lengths in view points are therefore paper
 * lengths, and a scale turns them into real-world metres.
 */

export interface Pt {
  x: number;
  y: number;
}

export type LengthUnit = 'mm' | 'cm' | 'm' | 'in' | 'ft' | 'ft-in';

export const LENGTH_UNITS: LengthUnit[] = ['mm', 'cm', 'm', 'in', 'ft', 'ft-in'];

export const POINTS_PER_INCH = 72;
export const METERS_PER_INCH = 0.0254;
export const METERS_PER_POINT_ON_PAPER = METERS_PER_INCH / POINTS_PER_INCH;

const METERS_PER_UNIT: Record<LengthUnit, number> = {
  mm: 0.001,
  cm: 0.01,
  m: 1,
  in: METERS_PER_INCH,
  ft: METERS_PER_INCH * 12,
  'ft-in': METERS_PER_INCH * 12,
};

/* ------------------------------------------------------------------ */
/* Basic geometry                                                      */
/* ------------------------------------------------------------------ */

export function distance(a: Pt, b: Pt): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/** Length of an open polyline. */
export function polylineLength(points: Pt[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += distance(points[i - 1], points[i]);
  return total;
}

/** Signed area (shoelace). Positive or negative depending on winding. */
export function signedPolygonArea(points: Pt[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/** Absolute polygon area (shoelace formula). */
export function polygonArea(points: Pt[]): number {
  return Math.abs(signedPolygonArea(points));
}

/** Length of the closed outline of a polygon. */
export function polygonPerimeter(points: Pt[]): number {
  if (points.length < 2) return 0;
  return polylineLength(points) + distance(points[points.length - 1], points[0]);
}

/** Four corners of an axis-aligned rectangle given two opposite corners. */
export function rectCorners(a: Pt, b: Pt): Pt[] {
  return [
    { x: a.x, y: a.y },
    { x: b.x, y: a.y },
    { x: b.x, y: b.y },
    { x: a.x, y: b.y },
  ];
}

export function centroid(points: Pt[]): Pt {
  if (points.length === 0) return { x: 0, y: 0 };
  let x = 0;
  let y = 0;
  for (const p of points) {
    x += p.x;
    y += p.y;
  }
  return { x: x / points.length, y: y / points.length };
}

export function midpoint(a: Pt, b: Pt): Pt {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** Constrain `p` to be horizontal or vertical relative to `anchor`. */
export function snapOrthogonal(anchor: Pt, p: Pt): Pt {
  const dx = Math.abs(p.x - anchor.x);
  const dy = Math.abs(p.y - anchor.y);
  return dx >= dy ? { x: p.x, y: anchor.y } : { x: anchor.x, y: p.y };
}

/** Remove consecutive points closer than `tolerance` (e.g. double-click duplicates). */
export function dedupePoints(points: Pt[], tolerance = 0.01): Pt[] {
  const out: Pt[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || distance(last, p) > tolerance) out.push(p);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Units                                                               */
/* ------------------------------------------------------------------ */

export function toMeters(value: number, unit: LengthUnit): number {
  return value * METERS_PER_UNIT[unit];
}

export function fromMeters(meters: number, unit: LengthUnit): number {
  return meters / METERS_PER_UNIT[unit];
}

export function convertLength(value: number, from: LengthUnit, to: LengthUnit): number {
  return fromMeters(toMeters(value, from), to);
}

/**
 * Unit used for areas / volumes for a given length unit. Take-off quantities
 * are reported the way estimators use them: metric drawings in m2 / m3,
 * inch drawings in sq in / cu in, foot drawings in sq ft / cu ft.
 */
export function areaBaseUnit(unit: LengthUnit): 'm' | 'in' | 'ft' {
  if (unit === 'mm' || unit === 'cm' || unit === 'm') return 'm';
  if (unit === 'in') return 'in';
  return 'ft';
}

export function lengthUnitLabel(unit: LengthUnit): string {
  return unit === 'ft-in' ? 'ft' : unit;
}

export function areaUnitLabel(unit: LengthUnit): string {
  const base = areaBaseUnit(unit);
  return base === 'm' ? 'm²' : base === 'in' ? 'sq in' : 'sq ft';
}

export function volumeUnitLabel(unit: LengthUnit): string {
  const base = areaBaseUnit(unit);
  return base === 'm' ? 'm³' : base === 'in' ? 'cu in' : 'cu ft';
}

export function areaFromSquareMeters(m2: number, unit: LengthUnit): number {
  const k = METERS_PER_UNIT[areaBaseUnit(unit)];
  return m2 / (k * k);
}

export function volumeFromCubicMeters(m3: number, unit: LengthUnit): number {
  const k = METERS_PER_UNIT[areaBaseUnit(unit)];
  return m3 / (k * k * k);
}

export function roundTo(value: number, decimals: number): number {
  const f = Math.pow(10, decimals);
  const r = Math.round((value + Number.EPSILON * Math.sign(value)) * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function formatNumber(value: number, decimals: number): string {
  return roundTo(value, decimals).toFixed(decimals);
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * Format a length given in decimal feet as feet-inches with a fraction,
 * e.g. 12.5417 -> 12'-6 1/2". `denominator` is the finest fraction (16 = 1/16").
 */
export function formatFeetInches(feet: number, denominator = 16): string {
  const sign = feet < 0 ? '-' : '';
  const totalParts = Math.round(Math.abs(feet) * 12 * denominator);
  const wholeFeet = Math.floor(totalParts / (12 * denominator));
  const remParts = totalParts - wholeFeet * 12 * denominator;
  const wholeInches = Math.floor(remParts / denominator);
  const frac = remParts - wholeInches * denominator;
  let inchText = String(wholeInches);
  if (frac > 0) {
    const g = gcd(frac, denominator);
    inchText += ` ${frac / g}/${denominator / g}`;
  }
  return `${sign}${wholeFeet}'-${inchText}"`;
}

export function defaultDecimals(unit: LengthUnit): number {
  switch (unit) {
    case 'mm':
      return 0;
    case 'cm':
      return 1;
    case 'in':
      return 2;
    default:
      return 2;
  }
}

/** Format a real length (metres) in the given display unit. */
export function formatLength(meters: number, unit: LengthUnit, decimals?: number): string {
  if (unit === 'ft-in') return formatFeetInches(fromMeters(meters, 'ft'));
  const d = decimals ?? defaultDecimals(unit);
  return `${formatNumber(fromMeters(meters, unit), d)} ${unit}`;
}

export function formatArea(m2: number, unit: LengthUnit, decimals = 2): string {
  return `${formatNumber(areaFromSquareMeters(m2, unit), decimals)} ${areaUnitLabel(unit)}`;
}

export function formatVolume(m3: number, unit: LengthUnit, decimals = 2): string {
  return `${formatNumber(volumeFromCubicMeters(m3, unit), decimals)} ${volumeUnitLabel(unit)}`;
}

/* ------------------------------------------------------------------ */
/* Scale                                                               */
/* ------------------------------------------------------------------ */

export interface MeasureScale {
  /** Real-world metres represented by one PDF point on the sheet. */
  metersPerPoint: number;
  /** Unit used to display results. */
  unit: LengthUnit;
  /** Human readable name, e.g. "1:100" or "Calibrated". */
  label: string;
  source: 'preset' | 'calibration';
}

export interface ScaleSet {
  /** Scale used for every page that has no override. */
  default: MeasureScale;
  /** Optional per-page overrides keyed by 1-based page number. */
  pages?: Record<number, MeasureScale>;
}

export interface ScalePreset {
  id: string;
  label: string;
  /** Drawing ratio: 1 unit on paper = `ratio` units in reality. */
  ratio: number;
  system: 'metric' | 'architectural' | 'engineering';
  unit: LengthUnit;
}

function metric(n: number): ScalePreset {
  return { id: `1:${n}`, label: `1:${n}`, ratio: n, system: 'metric', unit: n <= 10 ? 'mm' : 'm' };
}

/** paperInches" = 1'-0"  ->  ratio 12 / paperInches */
function arch(label: string, paperInches: number): ScalePreset {
  return {
    id: `arch:${label}`,
    label: `${label}" = 1'-0"`,
    ratio: 12 / paperInches,
    system: 'architectural',
    unit: 'ft-in',
  };
}

/** 1" = feet'  ->  ratio feet * 12 */
function eng(feet: number): ScalePreset {
  return {
    id: `eng:${feet}`,
    label: `1" = ${feet}'`,
    ratio: feet * 12,
    system: 'engineering',
    unit: 'ft',
  };
}

export const SCALE_PRESETS: ScalePreset[] = [
  ...[1, 2, 5, 10, 20, 25, 50, 75, 100, 125, 150, 200, 250, 500, 1000].map(metric),
  arch('3', 3),
  arch('1 1/2', 1.5),
  arch('1', 1),
  arch('3/4', 0.75),
  arch('1/2', 0.5),
  arch('3/8', 0.375),
  arch('1/4', 0.25),
  arch('3/16', 0.1875),
  arch('1/8', 0.125),
  arch('3/32', 0.09375),
  arch('1/16', 0.0625),
  ...[10, 20, 30, 40, 50, 60, 100].map(eng),
];

/** Scale from a drawing ratio (1:ratio), knowing 72 pt = 1 inch of paper. */
export function scaleFromRatio(ratio: number, unit: LengthUnit = 'm', label?: string): MeasureScale {
  if (!(ratio > 0) || !Number.isFinite(ratio)) throw new Error('Scale ratio must be a positive number');
  return {
    metersPerPoint: METERS_PER_POINT_ON_PAPER * ratio,
    unit,
    label: label ?? `1:${roundTo(ratio, 3)}`,
    source: 'preset',
  };
}

export function scaleFromPreset(preset: ScalePreset, unit?: LengthUnit): MeasureScale {
  return scaleFromRatio(preset.ratio, unit ?? preset.unit, preset.label);
}

export function findPreset(id: string): ScalePreset | undefined {
  return SCALE_PRESETS.find((p) => p.id === id);
}

/** Scale from two picked points and the known real distance between them. */
export function scaleFromCalibration(
  a: Pt,
  b: Pt,
  knownLength: number,
  unit: LengthUnit,
  displayUnit?: LengthUnit
): MeasureScale {
  const d = distance(a, b);
  if (!(d > 0)) throw new Error('Calibration points must be different');
  if (!(knownLength > 0) || !Number.isFinite(knownLength)) {
    throw new Error('Known length must be a positive number');
  }
  const metersPerPoint = toMeters(knownLength, unit) / d;
  const ratio = metersPerPoint / METERS_PER_POINT_ON_PAPER;
  return {
    metersPerPoint,
    unit: displayUnit ?? unit,
    label: `1:${roundTo(ratio, ratio < 10 ? 2 : 1)}`,
    source: 'calibration',
  };
}

/** The drawing ratio N of a scale (1:N). */
export function scaleRatio(scale: MeasureScale): number {
  return scale.metersPerPoint / METERS_PER_POINT_ON_PAPER;
}

export function isScaleSet(s: MeasureScale | ScaleSet): s is ScaleSet {
  return (s as ScaleSet).default !== undefined;
}

export function scaleForPage(scale: MeasureScale | ScaleSet, page: number): MeasureScale {
  if (!isScaleSet(scale)) return scale;
  return scale.pages?.[page] ?? scale.default;
}

export function defaultScaleOf(scale: MeasureScale | ScaleSet): MeasureScale {
  return isScaleSet(scale) ? scale.default : scale;
}

/* ------------------------------------------------------------------ */
/* Markups                                                             */
/* ------------------------------------------------------------------ */

export type MarkupType = 'length' | 'polylength' | 'area' | 'rect' | 'count';

export interface Markup {
  id: string;
  type: MarkupType;
  /** 1-based page number. */
  page: number;
  /**
   * View points. length: 2 points; polylength: n >= 2; area: polygon n >= 3;
   * rect: 2 opposite corners; count: 1 point.
   */
  points: Pt[];
  /** Subject / label used to group take-off totals, e.g. "Wall type A". */
  label: string;
  /** CSS hex colour, e.g. "#e11d48". */
  color: string;
  /** Optional depth / height in metres for area markups (gives a volume). */
  depth?: number;
}

export type QuantityKind = 'length' | 'area' | 'count';

export interface MarkupMeasure {
  kind: QuantityKind;
  /** Real length in metres (length / polylength). */
  length?: number;
  /** Real area in square metres (area / rect). */
  area?: number;
  /** Real perimeter in metres (area / rect). */
  perimeter?: number;
  /** Real volume in cubic metres (area / rect with a depth). */
  volume?: number;
  /** 1 for count markers. */
  count?: number;
}

export function volumeOf(area: number, depth: number): number {
  return area * depth;
}

/** Outline of a markup as a list of vertices (rect expanded to 4 corners). */
export function markupOutline(m: Pick<Markup, 'type' | 'points'>): Pt[] {
  if (m.type === 'rect' && m.points.length >= 2) return rectCorners(m.points[0], m.points[1]);
  return m.points;
}

/** Measure one markup in real-world SI units. */
export function measureMarkup(m: Markup, scale: MeasureScale): MarkupMeasure {
  const k = scale.metersPerPoint;
  switch (m.type) {
    case 'length':
    case 'polylength':
      return { kind: 'length', length: polylineLength(m.points) * k };
    case 'area':
    case 'rect': {
      const outline = markupOutline(m);
      const area = polygonArea(outline) * k * k;
      const result: MarkupMeasure = {
        kind: 'area',
        area,
        perimeter: polygonPerimeter(outline) * k,
      };
      if (m.depth !== undefined && m.depth > 0) result.volume = volumeOf(area, m.depth);
      return result;
    }
    case 'count':
      return { kind: 'count', count: 1 };
  }
}

/** Short text for the value label drawn next to a markup. */
export function formatMeasure(measure: MarkupMeasure, unit: LengthUnit): string {
  if (measure.kind === 'length') return formatLength(measure.length ?? 0, unit);
  if (measure.kind === 'area') {
    let text = formatArea(measure.area ?? 0, unit);
    if (measure.volume !== undefined) text += ` / ${formatVolume(measure.volume, unit)}`;
    return text;
  }
  return String(measure.count ?? 1);
}

/* ------------------------------------------------------------------ */
/* Rows and take-off totals                                            */
/* ------------------------------------------------------------------ */

export interface MarkupRow {
  index: number;
  id: string;
  page: number;
  type: MarkupType;
  label: string;
  color: string;
  /** Primary quantity in display units (decimal; feet for ft-in). */
  quantity: number;
  unit: string;
  /** Primary quantity formatted for people (e.g. 12'-6 1/2"). */
  quantityText: string;
  perimeter?: number;
  perimeterUnit?: string;
  /** Depth in display length units. */
  depth?: number;
  depthUnit?: string;
  volume?: number;
  volumeUnit?: string;
  /** For count markers: running number within the label. */
  countNumber?: number;
}

const ROUND = 4;

export function buildRows(markups: Markup[], scale: MeasureScale | ScaleSet): MarkupRow[] {
  const countByLabel = new Map<string, number>();
  return markups.map((m, i) => {
    const s = scaleForPage(scale, m.page);
    const unit = s.unit;
    const measure = measureMarkup(m, s);
    const base: MarkupRow = {
      index: i + 1,
      id: m.id,
      page: m.page,
      type: m.type,
      label: m.label,
      color: m.color,
      quantity: 0,
      unit: '',
      quantityText: '',
    };
    if (measure.kind === 'length') {
      const len = measure.length ?? 0;
      base.quantity = roundTo(fromMeters(len, unit), ROUND);
      base.unit = lengthUnitLabel(unit);
      base.quantityText = formatLength(len, unit);
    } else if (measure.kind === 'area') {
      const area = measure.area ?? 0;
      base.quantity = roundTo(areaFromSquareMeters(area, unit), ROUND);
      base.unit = areaUnitLabel(unit);
      base.quantityText = formatArea(area, unit);
      base.perimeter = roundTo(fromMeters(measure.perimeter ?? 0, unit), ROUND);
      base.perimeterUnit = lengthUnitLabel(unit);
      if (m.depth !== undefined && m.depth > 0 && measure.volume !== undefined) {
        base.depth = roundTo(fromMeters(m.depth, unit), ROUND);
        base.depthUnit = lengthUnitLabel(unit);
        base.volume = roundTo(volumeFromCubicMeters(measure.volume, unit), ROUND);
        base.volumeUnit = volumeUnitLabel(unit);
      }
    } else {
      const n = (countByLabel.get(m.label) ?? 0) + 1;
      countByLabel.set(m.label, n);
      base.quantity = 1;
      base.unit = 'ea';
      base.quantityText = '1';
      base.countNumber = n;
    }
    return base;
  });
}

/** Running number of each count marker within its label, keyed by markup id. */
export function countNumbers(markups: Markup[]): Record<string, number> {
  const byLabel = new Map<string, number>();
  const out: Record<string, number> = {};
  for (const m of markups) {
    if (m.type !== 'count') continue;
    const n = (byLabel.get(m.label) ?? 0) + 1;
    byLabel.set(m.label, n);
    out[m.id] = n;
  }
  return out;
}

export interface TakeoffGroup {
  label: string;
  /** Number of markups in the group. */
  items: number;
  /** SI totals. */
  length: number;
  area: number;
  perimeter: number;
  volume: number;
  count: number;
}

/** Aggregate SI totals grouped by label (subject), in first-seen order. */
export function aggregateTotals(markups: Markup[], scale: MeasureScale | ScaleSet): TakeoffGroup[] {
  const groups = new Map<string, TakeoffGroup>();
  for (const m of markups) {
    let g = groups.get(m.label);
    if (!g) {
      g = { label: m.label, items: 0, length: 0, area: 0, perimeter: 0, volume: 0, count: 0 };
      groups.set(m.label, g);
    }
    const measure = measureMarkup(m, scaleForPage(scale, m.page));
    g.items += 1;
    g.length += measure.length ?? 0;
    g.area += measure.area ?? 0;
    g.perimeter += measure.perimeter ?? 0;
    g.volume += measure.volume ?? 0;
    g.count += measure.count ?? 0;
  }
  return Array.from(groups.values());
}

export type TotalKind = 'length' | 'area' | 'perimeter' | 'volume' | 'count';

export interface TotalRow {
  label: string;
  kind: TotalKind;
  quantity: number;
  unit: string;
  quantityText: string;
}

/** Flatten grouped totals into rows expressed in the display `unit`. */
export function totalsRows(groups: TakeoffGroup[], unit: LengthUnit): TotalRow[] {
  const rows: TotalRow[] = [];
  for (const g of groups) {
    if (g.length > 0) {
      rows.push({
        label: g.label,
        kind: 'length',
        quantity: roundTo(fromMeters(g.length, unit), ROUND),
        unit: lengthUnitLabel(unit),
        quantityText: formatLength(g.length, unit),
      });
    }
    if (g.area > 0) {
      rows.push({
        label: g.label,
        kind: 'area',
        quantity: roundTo(areaFromSquareMeters(g.area, unit), ROUND),
        unit: areaUnitLabel(unit),
        quantityText: formatArea(g.area, unit),
      });
      rows.push({
        label: g.label,
        kind: 'perimeter',
        quantity: roundTo(fromMeters(g.perimeter, unit), ROUND),
        unit: lengthUnitLabel(unit),
        quantityText: formatLength(g.perimeter, unit),
      });
    }
    if (g.volume > 0) {
      rows.push({
        label: g.label,
        kind: 'volume',
        quantity: roundTo(volumeFromCubicMeters(g.volume, unit), ROUND),
        unit: volumeUnitLabel(unit),
        quantityText: formatVolume(g.volume, unit),
      });
    }
    if (g.count > 0) {
      rows.push({
        label: g.label,
        kind: 'count',
        quantity: g.count,
        unit: 'ea',
        quantityText: String(g.count),
      });
    }
  }
  return rows;
}

/** Convenience: totals rows straight from markups, in the default scale unit. */
export function takeoffTotals(markups: Markup[], scale: MeasureScale | ScaleSet): TotalRow[] {
  return totalsRows(aggregateTotals(markups, scale), defaultScaleOf(scale).unit);
}
