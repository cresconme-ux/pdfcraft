/**
 * Scan geometry helpers (pure, no DOM).
 *
 * Quad corner order everywhere: top-left, top-right, bottom-right, bottom-left
 * in image coordinates (x to the right, y downwards).
 */

export interface Point {
  x: number;
  y: number;
}

export type Quad = [Point, Point, Point, Point];

/** Row-major 3x3 matrix */
export type Matrix3 = [number, number, number, number, number, number, number, number, number];

export interface Size {
  width: number;
  height: number;
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Signed shoelace area (positive when points run clockwise on screen, y down) */
export function polygonSignedArea(points: readonly Point[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

export function polygonArea(points: readonly Point[]): number {
  return Math.abs(polygonSignedArea(points));
}

/** True when the 4 points (in order) form a strictly convex, non self-intersecting quad */
export function isConvexQuad(quad: readonly Point[], minCross = 1e-6): boolean {
  if (quad.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) <= minCross) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/**
 * Order 4 arbitrary points as TL, TR, BR, BL.
 * Points are sorted by angle around their centroid (clockwise on screen) and
 * the cycle is started at the corner closest to the top-left (min x + y).
 */
export function orderQuad(points: readonly Point[]): Quad {
  if (points.length !== 4) {
    throw new Error('orderQuad expects exactly 4 points');
  }
  const cx = (points[0].x + points[1].x + points[2].x + points[3].x) / 4;
  const cy = (points[0].y + points[1].y + points[2].y + points[3].y) / 4;
  const sorted = points
    .map((p) => ({ x: p.x, y: p.y }))
    .sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));

  let start = 0;
  let best = Infinity;
  for (let i = 0; i < 4; i++) {
    const score = sorted[i].x + sorted[i].y;
    if (score < best - 1e-9 || (Math.abs(score - best) <= 1e-9 && sorted[i].y < sorted[start].y)) {
      best = score;
      start = i;
    }
  }
  return [sorted[start], sorted[(start + 1) % 4], sorted[(start + 2) % 4], sorted[(start + 3) % 4]];
}

/** Quad covering the whole image, optionally inset by a fraction of each side */
export function fullImageQuad(width: number, height: number, insetFraction = 0): Quad {
  const ix = width * insetFraction;
  const iy = height * insetFraction;
  return [
    { x: ix, y: iy },
    { x: width - ix, y: iy },
    { x: width - ix, y: height - iy },
    { x: ix, y: height - iy },
  ];
}

export function scaleQuad(quad: Quad, sx: number, sy: number = sx): Quad {
  return quad.map((p) => ({ x: p.x * sx, y: p.y * sy })) as Quad;
}

export function clampQuad(quad: Quad, width: number, height: number): Quad {
  return quad.map((p) => ({
    x: Math.min(width, Math.max(0, p.x)),
    y: Math.min(height, Math.max(0, p.y)),
  })) as Quad;
}

/**
 * Solve A·x = b by Gaussian elimination with partial pivoting.
 * Returns null when the system is singular.
 */
export function solveLinearSystem(a: number[][], b: number[]): number[] | null {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    }
    if (Math.abs(m[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = m[col];
      m[col] = m[pivot];
      m[pivot] = tmp;
    }
    for (let r = col + 1; r < n; r++) {
      const f = m[r][col] / m[col][col];
      if (f === 0) continue;
      for (let c = col; c <= n; c++) m[r][c] -= f * m[col][c];
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let sum = m[r][n];
    for (let c = r + 1; c < n; c++) sum -= m[r][c] * x[c];
    x[r] = sum / m[r][r];
  }
  return x;
}

/**
 * Homography H such that H·src[i] ~ dst[i] for the 4 point pairs.
 * Solves the 8x8 linear system (h22 fixed to 1). Returns null if degenerate.
 */
export function computeHomography(src: readonly Point[], dst: readonly Point[]): Matrix3 | null {
  if (src.length !== 4 || dst.length !== 4) {
    throw new Error('computeHomography expects 4 source and 4 destination points');
  }
  const a: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinearSystem(a, b);
  if (!h || h.some((v) => !Number.isFinite(v))) return null;
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

export function applyHomography(h: Matrix3, p: Point): Point {
  const w = h[6] * p.x + h[7] * p.y + h[8];
  return {
    x: (h[0] * p.x + h[1] * p.y + h[2]) / w,
    y: (h[3] * p.x + h[4] * p.y + h[5]) / w,
  };
}

export function invertHomography(h: Matrix3): Matrix3 | null {
  const [a, b, c, d, e, f, g, i, j] = h;
  const A = e * j - f * i;
  const B = -(d * j - f * g);
  const C = d * i - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-14) return null;
  const inv = [
    A,
    -(b * j - c * i),
    b * f - c * e,
    B,
    a * j - c * g,
    -(a * f - c * d),
    C,
    -(a * i - b * g),
    a * e - b * d,
  ].map((v) => v / det);
  return inv as Matrix3;
}

/**
 * Size of the rectified output for a quad: average of opposite side lengths,
 * scaled down (never up) so it fits inside maxShort x maxLong in either orientation.
 */
export function quadOutputSize(quad: Quad, maxShort = 2480, maxLong = 3508): Size {
  const [tl, tr, br, bl] = quad;
  let width = (distance(tl, tr) + distance(bl, br)) / 2;
  let height = (distance(tl, bl) + distance(tr, br)) / 2;
  width = Math.max(1, width);
  height = Math.max(1, height);
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const scale = Math.min(1, maxLong / long, maxShort / short);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Destination rectangle corners (TL, TR, BR, BL) for an output size */
export function rectQuad(width: number, height: number): Quad {
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
}

/** Rotate a quad's coordinates along with a 90° image rotation (dir 1 = clockwise) */
export function rotateQuad90(quad: Quad, width: number, height: number, dir: 1 | -1): Quad {
  const pts = quad.map((p) =>
    dir === 1 ? { x: height - p.y, y: p.x } : { x: p.y, y: width - p.x }
  );
  return orderQuad(pts);
}
