import { describe, it, expect } from 'vitest';
import {
  boxBlur,
  convexHull,
  detectDocumentQuad,
  largestComponent,
  maxAreaQuad,
  otsuThreshold,
  simplifyPolygon,
} from '@/lib/scan/detect';
import { distance, isConvexQuad, type Point } from '@/lib/scan/geometry';

type RGB = [number, number, number];

function pointInQuad(p: Point, q: Point[]): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (c === 0) continue;
    const s = c > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Deterministic pseudo-random noise */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function synth(
  width: number,
  height: number,
  quad: Point[] | null,
  paper: RGB,
  background: RGB,
  opts: { noise?: number; textLines?: boolean } = {}
) {
  const rand = rng(42);
  const noise = opts.noise ?? 0;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inside = quad ? pointInQuad({ x: x + 0.5, y: y + 0.5 }, quad) : false;
      let c = inside ? paper : background;
      if (inside && opts.textLines && y % 14 < 2 && x % 50 > 6) {
        c = [40, 40, 40];
      }
      const n = (rand() - 0.5) * 2 * noise;
      const i = (y * width + x) * 4;
      data[i] = c[0] + n;
      data[i + 1] = c[1] + n;
      data[i + 2] = c[2] + n;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

function expectCornersNear(found: Point[], expected: Point[], tolerance: number) {
  for (const e of expected) {
    const nearest = Math.min(...found.map((f) => distance(f, e)));
    expect(nearest).toBeLessThanOrEqual(tolerance);
  }
}

describe('scan detect primitives', () => {
  it('otsu separates a bimodal image', () => {
    const gray = new Uint8Array(1000);
    for (let i = 0; i < 1000; i++) gray[i] = i < 600 ? 30 + (i % 5) : 200 + (i % 7);
    const { threshold, separation } = otsuThreshold(gray);
    expect(threshold).toBeGreaterThanOrEqual(34);
    expect(threshold).toBeLessThan(200);
    expect(separation).toBeGreaterThan(150);
  });

  it('box blur keeps flat areas and smooths edges', () => {
    const w = 20;
    const h = 10;
    const src = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 10; x < w; x++) src[y * w + x] = 200;
    const out = boxBlur(src, w, h, 2);
    expect(out[5 * w + 2]).toBe(0);
    expect(out[5 * w + 17]).toBe(200);
    expect(out[5 * w + 10]).toBeGreaterThan(60);
    expect(out[5 * w + 10]).toBeLessThan(180);
  });

  it('finds the largest connected component', () => {
    const w = 12;
    const h = 8;
    const g = new Uint8Array(w * h);
    // small blob (4 px) and big blob (15 px)
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) g[y * w + x] = 255;
    for (let y = 3; y < 6; y++) for (let x = 5; x < 10; x++) g[y * w + x] = 255;
    const c = largestComponent(g, w, h, 127)!;
    expect(c.area).toBe(15);
    expect(c.mask[4 * w + 7]).toBe(1);
    expect(c.mask[0]).toBe(0);
    expect(largestComponent(new Uint8Array(w * h), w, h, 127)).toBeNull();
  });

  it('convex hull, simplification and max-area quad', () => {
    const pts: Point[] = [];
    for (let y = 0; y <= 10; y++) for (let x = 0; x <= 20; x++) pts.push({ x, y });
    const hull = convexHull(pts);
    expect(hull).toHaveLength(4);

    // octagon-ish shape with clipped corners: the best quad is still close to the rectangle
    const oct: Point[] = [
      { x: 1, y: 0 }, { x: 19, y: 0 }, { x: 20, y: 1 }, { x: 20, y: 9 },
      { x: 19, y: 10 }, { x: 1, y: 10 }, { x: 0, y: 9 }, { x: 0, y: 1 },
    ];
    const quad = maxAreaQuad(convexHull(oct))!;
    expect(quad).toHaveLength(4);
    expect(isConvexQuad(quad)).toBe(true);
    expect(simplifyPolygon(oct, 5)).toHaveLength(5);
    expect(maxAreaQuad(oct.slice(0, 3))).toBeNull();
  });
});

describe('detectDocumentQuad', () => {
  it('finds a bright rotated quad on a dark background within a few pixels', () => {
    const quad: Point[] = [
      { x: 70, y: 38 },
      { x: 262, y: 62 },
      { x: 240, y: 205 },
      { x: 48, y: 180 },
    ];
    const img = synth(320, 240, quad, [235, 232, 225], [45, 48, 52], { noise: 6 });
    const res = detectDocumentQuad(img);
    expect(res.detected).toBe(true);
    expect(res.confidence).toBeGreaterThan(0.8);
    expect(isConvexQuad(res.quad)).toBe(true);
    expectCornersNear(res.quad, quad, 4);
    // ordering: TL first, clockwise
    expect(distance(res.quad[0], quad[0])).toBeLessThanOrEqual(4);
    expect(distance(res.quad[1], quad[1])).toBeLessThanOrEqual(4);
    expect(distance(res.quad[2], quad[2])).toBeLessThanOrEqual(4);
    expect(distance(res.quad[3], quad[3])).toBeLessThanOrEqual(4);
  });

  it('copes with perspective (trapezoid) and text on the page', () => {
    const quad: Point[] = [
      { x: 95, y: 40 },
      { x: 230, y: 44 },
      { x: 285, y: 215 },
      { x: 40, y: 208 },
    ];
    const img = synth(320, 240, quad, [228, 226, 220], [70, 52, 40], { noise: 8, textLines: true });
    const res = detectDocumentQuad(img);
    expect(res.detected).toBe(true);
    expectCornersNear(res.quad, quad, 5);
  });

  it('finds a dark document on a light background', () => {
    const quad: Point[] = [
      { x: 60, y: 50 },
      { x: 250, y: 40 },
      { x: 265, y: 190 },
      { x: 70, y: 200 },
    ];
    const img = synth(320, 240, quad, [60, 70, 120], [225, 222, 215], { noise: 5 });
    const res = detectDocumentQuad(img);
    expect(res.detected).toBe(true);
    expectCornersNear(res.quad, quad, 5);
  });

  it('works on portrait frames and non-square scale', () => {
    const quad: Point[] = [
      { x: 30, y: 60 },
      { x: 205, y: 45 },
      { x: 215, y: 290 },
      { x: 22, y: 275 },
    ];
    const img = synth(240, 320, quad, [240, 240, 240], [30, 30, 30], { noise: 4 });
    const res = detectDocumentQuad(img);
    expect(res.detected).toBe(true);
    expectCornersNear(res.quad, quad, 4);
  });

  it('falls back to the inset full image when there is nothing to find', () => {
    const img = synth(320, 240, null, [0, 0, 0], [128, 128, 128], { noise: 10 });
    const res = detectDocumentQuad(img);
    expect(res.detected).toBe(false);
    expect(res.quad[0].x).toBeCloseTo(320 * 0.03);
    expect(res.quad[0].y).toBeCloseTo(240 * 0.03);
    expect(res.quad[2].x).toBeCloseTo(320 * 0.97);
    expect(res.quad[2].y).toBeCloseTo(240 * 0.97);
  });

  it('rejects a non-quadrilateral blob (circle)', () => {
    const w = 320;
    const h = 240;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const inside = (x - 160) ** 2 + (y - 120) ** 2 < 80 ** 2;
        const v = inside ? 230 : 40;
        const i = (y * w + x) * 4;
        data[i] = data[i + 1] = data[i + 2] = v;
        data[i + 3] = 255;
      }
    }
    const res = detectDocumentQuad({ data, width: w, height: h });
    expect(res.detected).toBe(false);
  });

  it('rejects tiny images and tiny blobs', () => {
    expect(detectDocumentQuad({ data: new Uint8ClampedArray(8 * 8 * 4), width: 8, height: 8 }).detected).toBe(false);
    const small: Point[] = [
      { x: 150, y: 110 },
      { x: 170, y: 110 },
      { x: 170, y: 130 },
      { x: 150, y: 130 },
    ];
    const img = synth(320, 240, small, [240, 240, 240], [30, 30, 30]);
    expect(detectDocumentQuad(img).detected).toBe(false);
  });
});
