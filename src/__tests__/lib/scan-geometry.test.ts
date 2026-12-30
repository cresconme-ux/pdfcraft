import { describe, it, expect } from 'vitest';
import {
  applyHomography,
  computeHomography,
  fullImageQuad,
  invertHomography,
  isConvexQuad,
  orderQuad,
  polygonArea,
  quadOutputSize,
  rectQuad,
  rotateQuad90,
  scaleQuad,
  solveLinearSystem,
  type Point,
  type Quad,
} from '@/lib/scan/geometry';
import { downscaleRaster, warpPerspective, warpPerspectiveSync } from '@/lib/scan/warp';

describe('scan geometry', () => {
  it('solves a linear system and reports singular ones', () => {
    const x = solveLinearSystem(
      [
        [2, 1, -1],
        [-3, -1, 2],
        [-2, 1, 2],
      ],
      [8, -11, -3]
    );
    expect(x).not.toBeNull();
    expect(x![0]).toBeCloseTo(2);
    expect(x![1]).toBeCloseTo(3);
    expect(x![2]).toBeCloseTo(-1);
    expect(
      solveLinearSystem(
        [
          [1, 2],
          [2, 4],
        ],
        [1, 2]
      )
    ).toBeNull();
  });

  it('orders arbitrary points as TL, TR, BR, BL', () => {
    const pts: Point[] = [
      { x: 90, y: 110 },
      { x: 12, y: 8 },
      { x: 5, y: 95 },
      { x: 100, y: 15 },
    ];
    const q = orderQuad(pts);
    expect(q[0]).toEqual({ x: 12, y: 8 });
    expect(q[1]).toEqual({ x: 100, y: 15 });
    expect(q[2]).toEqual({ x: 90, y: 110 });
    expect(q[3]).toEqual({ x: 5, y: 95 });
    expect(isConvexQuad(q)).toBe(true);
  });

  it('detects non-convex and self-intersecting quads', () => {
    expect(isConvexQuad(rectQuad(10, 10))).toBe(true);
    // bow-tie
    expect(
      isConvexQuad([
        { x: 0, y: 0 },
        { x: 10, y: 10 },
        { x: 10, y: 0 },
        { x: 0, y: 10 },
      ])
    ).toBe(false);
    // dart
    expect(
      isConvexQuad([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 2, y: 2 },
        { x: 0, y: 10 },
      ])
    ).toBe(false);
  });

  it('computes a homography that maps the 4 pairs exactly', () => {
    const src: Quad = [
      { x: 31, y: 22 },
      { x: 410, y: 60 },
      { x: 380, y: 590 },
      { x: 12, y: 540 },
    ];
    const dst = rectQuad(300, 420);
    const h = computeHomography(src, dst)!;
    expect(h).not.toBeNull();
    for (let i = 0; i < 4; i++) {
      const p = applyHomography(h, src[i]);
      expect(p.x).toBeCloseTo(dst[i].x, 6);
      expect(p.y).toBeCloseTo(dst[i].y, 6);
    }
    // inverse round-trips an interior point
    const inv = invertHomography(h)!;
    const mid = applyHomography(h, { x: 200, y: 300 });
    const back = applyHomography(inv, mid);
    expect(back.x).toBeCloseTo(200, 6);
    expect(back.y).toBeCloseTo(300, 6);
  });

  it('is the identity for identical point sets and null for degenerate input', () => {
    const r = rectQuad(50, 80);
    const h = computeHomography(r, r)!;
    const p = applyHomography(h, { x: 13, y: 57 });
    expect(p.x).toBeCloseTo(13);
    expect(p.y).toBeCloseTo(57);
    const collapsed: Point[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
      { x: 30, y: 0 },
    ];
    expect(computeHomography(collapsed, r)).toBeNull();
  });

  it('derives the output size from average side lengths and caps it', () => {
    const q: Quad = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 110, y: 200 },
      { x: -10, y: 200 },
    ];
    const size = quadOutputSize(q);
    expect(size.width).toBe(110);
    expect(Math.abs(size.height - 200)).toBeLessThanOrEqual(1);

    const big = quadOutputSize(rectQuad(6000, 8000));
    expect(big.width).toBeLessThanOrEqual(2480);
    expect(big.height).toBeLessThanOrEqual(3508);
    expect(big.width / big.height).toBeCloseTo(0.75, 2);

    const landscape = quadOutputSize(rectQuad(8000, 6000));
    expect(landscape.width).toBeLessThanOrEqual(3508);
    expect(landscape.height).toBeLessThanOrEqual(2480);
  });

  it('builds, scales and rotates quads', () => {
    const q = fullImageQuad(200, 100, 0.05);
    expect(q[0]).toEqual({ x: 10, y: 5 });
    expect(q[2]).toEqual({ x: 190, y: 95 });
    expect(polygonArea(scaleQuad(q, 2))).toBeCloseTo(polygonArea(q) * 4);

    const marked: Quad = [
      { x: 10, y: 5 },
      { x: 150, y: 5 },
      { x: 150, y: 60 },
      { x: 10, y: 60 },
    ];
    const cw = rotateQuad90(marked, 200, 100, 1);
    // new image is 100 x 200; old TL (10,5) lands at (95,10) which is the new TR
    expect(cw[1]).toEqual({ x: 95, y: 10 });
    expect(isConvexQuad(cw)).toBe(true);
    const back = rotateQuad90(cw, 100, 200, -1);
    expect(back).toEqual(marked);
  });
});

describe('perspective warp', () => {
  function gradientImage(w: number, h: number) {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        data[i] = x * 2;
        data[i + 1] = y * 2;
        data[i + 2] = 7;
        data[i + 3] = 255;
      }
    }
    return { data, width: w, height: h };
  }

  it('reproduces the source when the quad is the full image', () => {
    const src = gradientImage(64, 48);
    const out = warpPerspectiveSync(src, rectQuad(64, 48), 64, 48);
    expect(out.width).toBe(64);
    expect(out.height).toBe(48);
    for (let i = 0; i < src.data.length; i++) {
      expect(Math.abs(out.data[i] - src.data[i])).toBeLessThanOrEqual(1);
    }
  });

  it('extracts a sub-rectangle', () => {
    const src = gradientImage(100, 100);
    const quad: Quad = [
      { x: 20, y: 30 },
      { x: 60, y: 30 },
      { x: 60, y: 80 },
      { x: 20, y: 80 },
    ];
    const out = warpPerspectiveSync(src, quad, 40, 50);
    // output (0,0) is source pixel (20,30); output (39,49) is source (59,79)
    expect(out.data[0]).toBe(40);
    expect(out.data[1]).toBe(60);
    const last = (49 * 40 + 39) * 4;
    expect(out.data[last]).toBe(118);
    expect(out.data[last + 1]).toBe(158);
    expect(out.data[last + 3]).toBe(255);
  });

  it('chunked async warp matches the sync warp and reports progress', async () => {
    const src = gradientImage(90, 70);
    const quad: Quad = [
      { x: 8, y: 5 },
      { x: 80, y: 12 },
      { x: 85, y: 64 },
      { x: 3, y: 58 },
    ];
    const sync = warpPerspectiveSync(src, quad, 700, 200);
    const progress: number[] = [];
    const chunked = await warpPerspective(src, quad, 700, 200, {
      budgetMs: 0,
      onProgress: (f) => progress.push(f),
    });
    expect(Array.from(chunked.data)).toEqual(Array.from(sync.data));
    expect(progress.length).toBeGreaterThan(1);
    expect(progress[progress.length - 1]).toBe(1);
  });

  it('downscales with a box filter', () => {
    const src = gradientImage(100, 50);
    const small = downscaleRaster(src, 25);
    expect(small.width).toBe(25);
    expect(small.height).toBe(13);
    expect(small.data[3]).toBe(255);
    const same = downscaleRaster(src, 200);
    expect(same.width).toBe(100);
    expect(same.data).not.toBe(src.data);
  });
});
