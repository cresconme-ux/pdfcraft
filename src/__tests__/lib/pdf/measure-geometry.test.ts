import { describe, it, expect } from 'vitest';
import {
  distance,
  polylineLength,
  polygonArea,
  signedPolygonArea,
  polygonPerimeter,
  rectCorners,
  snapOrthogonal,
  dedupePoints,
  toMeters,
  fromMeters,
  convertLength,
  formatFeetInches,
  formatLength,
  formatArea,
  formatVolume,
  scaleFromRatio,
  scaleFromPreset,
  scaleFromCalibration,
  scaleRatio,
  scaleForPage,
  findPreset,
  SCALE_PRESETS,
  measureMarkup,
  formatMeasure,
  volumeOf,
  buildRows,
  countNumbers,
  aggregateTotals,
  takeoffTotals,
  type Markup,
} from '@/lib/pdf/measure/geometry';

const mk = (m: Partial<Markup> & Pick<Markup, 'type' | 'points'>): Markup => ({
  id: Math.random().toString(36).slice(2),
  page: 1,
  label: 'Item',
  color: '#e11d48',
  ...m,
});

describe('measure geometry', () => {
  it('computes distance and polyline length', () => {
    expect(distance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
    expect(polylineLength([{ x: 0, y: 0 }, { x: 3, y: 4 }, { x: 3, y: 14 }])).toBe(15);
    expect(polylineLength([{ x: 1, y: 1 }])).toBe(0);
  });

  it('computes polygon area with the shoelace formula regardless of winding', () => {
    const square = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
    expect(polygonArea(square)).toBe(100);
    expect(polygonArea([...square].reverse())).toBe(100);
    expect(Math.sign(signedPolygonArea(square))).toBe(-Math.sign(signedPolygonArea([...square].reverse())));
    // L-shape: 10x10 minus 5x5 notch
    const l = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }, { x: 5, y: 5 }, { x: 5, y: 10 }, { x: 0, y: 10 }];
    expect(polygonArea(l)).toBe(75);
    expect(polygonPerimeter(l)).toBe(40);
    expect(polygonArea([{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 0, y: 3 }])).toBe(6);
    expect(polygonArea([{ x: 0, y: 0 }, { x: 4, y: 0 }])).toBe(0);
  });

  it('builds rectangle corners and perimeter', () => {
    const r = rectCorners({ x: 10, y: 20 }, { x: 40, y: 60 });
    expect(r).toHaveLength(4);
    expect(polygonArea(r)).toBe(1200);
    expect(polygonPerimeter(r)).toBe(140);
  });

  it('snaps to horizontal / vertical and removes duplicate points', () => {
    expect(snapOrthogonal({ x: 0, y: 0 }, { x: 10, y: 3 })).toEqual({ x: 10, y: 0 });
    expect(snapOrthogonal({ x: 0, y: 0 }, { x: 2, y: -9 })).toEqual({ x: 0, y: -9 });
    expect(dedupePoints([{ x: 0, y: 0 }, { x: 5, y: 5 }, { x: 5, y: 5 }, { x: 5.001, y: 5 }])).toHaveLength(2);
  });
});

describe('measure units', () => {
  it('converts between units', () => {
    expect(toMeters(1000, 'mm')).toBeCloseTo(1, 10);
    expect(toMeters(1, 'ft')).toBeCloseTo(0.3048, 10);
    expect(fromMeters(0.0254, 'in')).toBeCloseTo(1, 10);
    expect(convertLength(1, 'ft', 'in')).toBeCloseTo(12, 10);
    expect(convertLength(2.5, 'm', 'cm')).toBeCloseTo(250, 10);
    expect(convertLength(1, 'ft-in', 'mm')).toBeCloseTo(304.8, 8);
  });

  it('formats feet-inches with fractions', () => {
    expect(formatFeetInches(12.5)).toBe(`12'-6"`);
    expect(formatFeetInches(12 + 6.5 / 12)).toBe(`12'-6 1/2"`);
    expect(formatFeetInches(0.25 / 12)).toBe(`0'-0 1/4"`);
    expect(formatFeetInches(3 + 3.1875 / 12)).toBe(`3'-3 3/16"`);
    // rounds up to the next foot rather than showing 12"
    expect(formatFeetInches(1.9999)).toBe(`2'-0"`);
  });

  it('formats lengths, areas and volumes', () => {
    expect(formatLength(1.2345, 'm')).toBe('1.23 m');
    expect(formatLength(1.2345, 'mm')).toBe('1235 mm');
    expect(formatLength(1.2345, 'cm')).toBe('123.5 cm');
    expect(formatLength(0.3048 * 10, 'ft')).toBe('10.00 ft');
    expect(formatLength(0.3048 * 10.5, 'ft-in')).toBe(`10'-6"`);
    expect(formatArea(12.5, 'm')).toBe('12.50 m²');
    expect(formatArea(12.5, 'mm')).toBe('12.50 m²');
    expect(formatArea(0.3048 * 0.3048 * 100, 'ft-in')).toBe('100.00 sq ft');
    expect(formatVolume(2, 'cm')).toBe('2.00 m³');
    expect(formatVolume(0.3048 ** 3 * 27, 'ft')).toBe('27.00 cu ft');
  });
});

describe('measure scale', () => {
  it('derives a preset metric scale from PDF points (72pt = 1in)', () => {
    const s = scaleFromRatio(100, 'm');
    // 72pt on paper = 1 inch = 25.4mm; at 1:100 that is 2.54 m
    expect(72 * s.metersPerPoint).toBeCloseTo(2.54, 10);
    expect(scaleRatio(s)).toBeCloseTo(100, 8);
    expect(s.label).toBe('1:100');
    expect(() => scaleFromRatio(0)).toThrow();
  });

  it('handles architectural presets such as 1/4" = 1\'-0"', () => {
    const p = SCALE_PRESETS.find((x) => x.label === `1/4" = 1'-0"`)!;
    expect(p).toBeDefined();
    expect(p.ratio).toBe(48);
    const s = scaleFromPreset(p);
    // 1/4 inch on paper (18pt) is one foot
    expect(18 * s.metersPerPoint).toBeCloseTo(0.3048, 10);
    expect(formatLength(18 * s.metersPerPoint, s.unit)).toBe(`1'-0"`);
    expect(findPreset('1:50')?.ratio).toBe(50);
    const e = findPreset('eng:20')!;
    expect(72 * scaleFromPreset(e).metersPerPoint).toBeCloseTo(20 * 0.3048, 10);
  });

  it('calibrates from two points and a known length', () => {
    const s = scaleFromCalibration({ x: 100, y: 100 }, { x: 400, y: 500 }, 5, 'm');
    // picked distance is 500pt -> 0.01 m per point
    expect(s.metersPerPoint).toBeCloseTo(0.01, 12);
    expect(s.source).toBe('calibration');
    expect(s.unit).toBe('m');
    const ft = scaleFromCalibration({ x: 0, y: 0 }, { x: 144, y: 0 }, 20, 'ft', 'ft-in');
    expect(144 * ft.metersPerPoint).toBeCloseTo(20 * 0.3048, 10);
    expect(ft.unit).toBe('ft-in');
    expect(scaleRatio(ft)).toBeCloseTo(120, 6);
    expect(() => scaleFromCalibration({ x: 1, y: 1 }, { x: 1, y: 1 }, 5, 'm')).toThrow();
    expect(() => scaleFromCalibration({ x: 0, y: 0 }, { x: 1, y: 1 }, 0, 'm')).toThrow();
  });

  it('resolves per-page scale overrides', () => {
    const a = scaleFromRatio(100);
    const b = scaleFromRatio(50);
    expect(scaleForPage(a, 3)).toBe(a);
    expect(scaleForPage({ default: a, pages: { 2: b } }, 2)).toBe(b);
    expect(scaleForPage({ default: a, pages: { 2: b } }, 1)).toBe(a);
  });
});

describe('measure markups and totals', () => {
  // 0.01 m per point
  const scale = scaleFromCalibration({ x: 0, y: 0 }, { x: 100, y: 0 }, 1, 'm');

  it('measures each markup type', () => {
    const len = measureMarkup(mk({ type: 'length', points: [{ x: 0, y: 0 }, { x: 300, y: 400 }] }), scale);
    expect(len.kind).toBe('length');
    expect(len.length).toBeCloseTo(5, 10);

    const poly = measureMarkup(
      mk({ type: 'polylength', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 250 }] }),
      scale
    );
    expect(poly.length).toBeCloseTo(3.5, 10);

    const rect = measureMarkup(mk({ type: 'rect', points: [{ x: 0, y: 0 }, { x: 400, y: 300 }], depth: 0.5 }), scale);
    expect(rect.area).toBeCloseTo(12, 10);
    expect(rect.perimeter).toBeCloseTo(14, 10);
    expect(rect.volume).toBeCloseTo(6, 10);
    expect(volumeOf(12, 0.5)).toBe(6);
    expect(formatMeasure(rect, 'm')).toBe('12.00 m² / 6.00 m³');

    const area = measureMarkup(
      mk({ type: 'area', points: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 0, y: 300 }] }),
      scale
    );
    expect(area.area).toBeCloseTo(6, 10);
    expect(area.perimeter).toBeCloseTo(12, 10);
    expect(area.volume).toBeUndefined();

    expect(measureMarkup(mk({ type: 'count', points: [{ x: 5, y: 5 }] }), scale)).toEqual({ kind: 'count', count: 1 });
  });

  const markups: Markup[] = [
    mk({ id: 'a', type: 'length', label: 'Wall A', points: [{ x: 0, y: 0 }, { x: 300, y: 400 }] }),
    mk({ id: 'b', type: 'polylength', label: 'Wall A', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 250 }] }),
    mk({ id: 'c', type: 'rect', label: 'Slab', points: [{ x: 0, y: 0 }, { x: 400, y: 300 }], depth: 0.5 }),
    mk({ id: 'd', type: 'area', label: 'Slab', page: 2, points: [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 0, y: 300 }] }),
    mk({ id: 'e', type: 'count', label: 'Door', points: [{ x: 1, y: 1 }] }),
    mk({ id: 'f', type: 'count', label: 'Door', points: [{ x: 2, y: 2 }] }),
    mk({ id: 'g', type: 'count', label: 'Window', points: [{ x: 3, y: 3 }] }),
  ];

  it('builds table rows with quantities and units', () => {
    const rows = buildRows(markups, scale);
    expect(rows.map((r) => r.index)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows[0]).toMatchObject({ type: 'length', label: 'Wall A', quantity: 5, unit: 'm', quantityText: '5.00 m' });
    expect(rows[2]).toMatchObject({ quantity: 12, unit: 'm²', perimeter: 14, depth: 0.5, volume: 6, volumeUnit: 'm³' });
    expect(rows[3].volume).toBeUndefined();
    expect(rows[5]).toMatchObject({ quantity: 1, unit: 'ea', countNumber: 2 });
    expect(rows[6].countNumber).toBe(1);
    expect(countNumbers(markups)).toEqual({ e: 1, f: 2, g: 1 });
  });

  it('aggregates take-off totals grouped by label', () => {
    const groups = aggregateTotals(markups, scale);
    expect(groups.map((g) => g.label)).toEqual(['Wall A', 'Slab', 'Door', 'Window']);
    const wall = groups[0];
    expect(wall.items).toBe(2);
    expect(wall.length).toBeCloseTo(8.5, 10);
    const slab = groups[1];
    expect(slab.area).toBeCloseTo(18, 10);
    expect(slab.volume).toBeCloseTo(6, 10);
    expect(slab.perimeter).toBeCloseTo(26, 10);
    expect(groups[2].count).toBe(2);

    const rows = takeoffTotals(markups, scale);
    expect(rows.find((r) => r.label === 'Wall A' && r.kind === 'length')).toMatchObject({ quantity: 8.5, unit: 'm' });
    expect(rows.find((r) => r.label === 'Slab' && r.kind === 'area')?.quantityText).toBe('18.00 m²');
    expect(rows.find((r) => r.label === 'Slab' && r.kind === 'volume')?.quantity).toBe(6);
    expect(rows.find((r) => r.label === 'Door')).toMatchObject({ kind: 'count', quantity: 2, unit: 'ea' });
    expect(rows.some((r) => r.label === 'Door' && r.kind === 'length')).toBe(false);
  });

  it('uses per-page scales when aggregating', () => {
    const half = { ...scale, metersPerPoint: scale.metersPerPoint / 2 };
    const groups = aggregateTotals(markups, { default: scale, pages: { 2: half } });
    // page-2 triangle is 6 m2 at full scale -> 1.5 m2 at half scale
    expect(groups[1].area).toBeCloseTo(13.5, 10);
  });

  it('reports imperial rows in feet', () => {
    const imp = scaleFromRatio(48, 'ft-in');
    const rows = buildRows([mk({ type: 'length', points: [{ x: 0, y: 0 }, { x: 180, y: 0 }] })], imp);
    expect(rows[0].quantity).toBeCloseTo(10, 6);
    expect(rows[0].unit).toBe('ft');
    expect(rows[0].quantityText).toBe(`10'-0"`);
  });
});
