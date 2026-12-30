/**
 * Document edge detection in plain TypeScript (no OpenCV).
 *
 * Pipeline, run on a downscaled frame (~300-400 px on the long side):
 *   1. build a single-channel map (colour distance from the image border, and luminance)
 *   2. box blur
 *   3. Otsu threshold
 *   4. largest connected foreground component
 *   5. convex hull of the component outline
 *   6. maximal-area quadrilateral inscribed in the hull
 *   7. refine each side with a least-squares line fit and intersect the lines
 *
 * The best scoring candidate wins. If nothing convincing is found the caller
 * gets the full image with a small inset and `detected: false`.
 */

import {
  distance,
  fullImageQuad,
  isConvexQuad,
  orderQuad,
  polygonArea,
  type Point,
  type Quad,
} from './geometry';

export interface ImageLike {
  data: Uint8ClampedArray | Uint8Array | number[];
  width: number;
  height: number;
}

export interface DetectOptions {
  /** Minimum confidence (0..1) to accept a detection. Default 0.72 */
  minConfidence?: number;
  /** Minimum fraction of the image the document must cover. Default 0.08 */
  minAreaFraction?: number;
  /** Maximum fraction of the image the document may cover. Default 0.97 */
  maxAreaFraction?: number;
  /** Inset (fraction of each side) used for the fallback quad. Default 0.03 */
  fallbackInset?: number;
}

export interface DetectionResult {
  /** TL, TR, BR, BL in the coordinates of the input image */
  quad: Quad;
  /** 0..1 */
  confidence: number;
  /** False when the fallback (full image) quad was returned */
  detected: boolean;
}

/** Rec. 601 luminance of an RGBA buffer */
export function toLuminance(image: ImageLike): Uint8Array {
  const { data, width, height } = image;
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    out[p] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return out;
}

function median(hist: Uint32Array, total: number): number {
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc * 2 >= total) return i;
  }
  return 255;
}

/** Per-pixel colour distance from the median colour of the image border */
export function borderDistanceMap(image: ImageLike): Uint8Array {
  const { data, width, height } = image;
  const ring = Math.max(1, Math.round(Math.min(width, height) * 0.02));
  const hr = new Uint32Array(256);
  const hg = new Uint32Array(256);
  const hb = new Uint32Array(256);
  let n = 0;
  for (let y = 0; y < height; y++) {
    const edgeRow = y < ring || y >= height - ring;
    for (let x = 0; x < width; x++) {
      if (!edgeRow && x >= ring && x < width - ring) {
        x = width - ring - 1;
        continue;
      }
      const i = (y * width + x) * 4;
      hr[data[i]]++;
      hg[data[i + 1]]++;
      hb[data[i + 2]]++;
      n++;
    }
  }
  const mr = median(hr, n);
  const mg = median(hg, n);
  const mb = median(hb, n);
  const out = new Uint8Array(width * height);
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    const d = Math.abs(data[i] - mr) + Math.abs(data[i + 1] - mg) + Math.abs(data[i + 2] - mb);
    out[p] = d > 255 ? 255 : d;
  }
  return out;
}

/** Separable box blur on a single-channel image */
export function boxBlur(src: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius < 1) return new Uint8Array(src);
  const tmp = new Uint8Array(src.length);
  const out = new Uint8Array(src.length);
  const win = radius * 2 + 1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      sum += src[row + Math.min(width - 1, Math.max(0, k))];
    }
    for (let x = 0; x < width; x++) {
      tmp[row + x] = (sum / win + 0.5) | 0;
      const add = Math.min(width - 1, x + radius + 1);
      const sub = Math.max(0, x - radius);
      sum += src[row + add] - src[row + sub];
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      sum += tmp[Math.min(height - 1, Math.max(0, k)) * width + x];
    }
    for (let y = 0; y < height; y++) {
      out[y * width + x] = (sum / win + 0.5) | 0;
      const add = Math.min(height - 1, y + radius + 1);
      const sub = Math.max(0, y - radius);
      sum += tmp[add * width + x] - tmp[sub * width + x];
    }
  }
  return out;
}

export interface OtsuResult {
  threshold: number;
  /** Difference between the mean of the two classes (0..255) */
  separation: number;
}

/** Otsu's threshold: values > threshold are foreground */
export function otsuThreshold(gray: Uint8Array): OtsuResult {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * hist[i];

  let wB = 0;
  let sumB = 0;
  let best = -1;
  let threshold = 127;
  let separation = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      threshold = t;
      separation = mF - mB;
    }
  }
  return { threshold, separation };
}

export interface Component {
  /** 1 where the pixel belongs to the component */
  mask: Uint8Array;
  area: number;
}

/** Largest 4-connected component of pixels with value > threshold */
export function largestComponent(
  gray: Uint8Array,
  width: number,
  height: number,
  threshold: number
): Component | null {
  const labels = new Int32Array(width * height);
  const stack = new Int32Array(width * height);
  let bestLabel = 0;
  let bestArea = 0;
  let label = 0;

  for (let start = 0; start < labels.length; start++) {
    if (labels[start] !== 0 || gray[start] <= threshold) continue;
    label++;
    let top = 0;
    stack[top++] = start;
    labels[start] = label;
    let area = 0;
    while (top > 0) {
      const p = stack[--top];
      area++;
      const x = p % width;
      if (x > 0 && labels[p - 1] === 0 && gray[p - 1] > threshold) {
        labels[p - 1] = label;
        stack[top++] = p - 1;
      }
      if (x < width - 1 && labels[p + 1] === 0 && gray[p + 1] > threshold) {
        labels[p + 1] = label;
        stack[top++] = p + 1;
      }
      if (p >= width && labels[p - width] === 0 && gray[p - width] > threshold) {
        labels[p - width] = label;
        stack[top++] = p - width;
      }
      if (p + width < labels.length && labels[p + width] === 0 && gray[p + width] > threshold) {
        labels[p + width] = label;
        stack[top++] = p + width;
      }
    }
    if (area > bestArea) {
      bestArea = area;
      bestLabel = label;
    }
  }

  if (bestLabel === 0) return null;
  const mask = new Uint8Array(labels.length);
  for (let i = 0; i < labels.length; i++) if (labels[i] === bestLabel) mask[i] = 1;
  return { mask, area: bestArea };
}

/** Outline samples: first/last component pixel of every row and column (pixel centres) */
export function outlinePoints(mask: Uint8Array, width: number, height: number): Point[] {
  const pts: Point[] = [];
  for (let y = 0; y < height; y++) {
    let min = -1;
    let max = -1;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x]) {
        if (min < 0) min = x;
        max = x;
      }
    }
    if (min >= 0) {
      pts.push({ x: min + 0.5, y: y + 0.5 });
      if (max !== min) pts.push({ x: max + 0.5, y: y + 0.5 });
    }
  }
  for (let x = 0; x < width; x++) {
    let min = -1;
    let max = -1;
    for (let y = 0; y < height; y++) {
      if (mask[y * width + x]) {
        if (min < 0) min = y;
        max = y;
      }
    }
    if (min >= 0) {
      pts.push({ x: x + 0.5, y: min + 0.5 });
      if (max !== min) pts.push({ x: x + 0.5, y: max + 0.5 });
    }
  }
  return pts;
}

/** Convex hull (Andrew's monotone chain). Collinear points are dropped. */
export function convexHull(points: readonly Point[]): Point[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Reduce a closed polygon to at most maxPoints by repeatedly dropping the least significant vertex */
export function simplifyPolygon(polygon: readonly Point[], maxPoints: number): Point[] {
  const pts = [...polygon];
  const tri = (a: Point, b: Point, c: Point) =>
    Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
  while (pts.length > maxPoints && pts.length > 3) {
    let worst = 0;
    let worstArea = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const a = tri(pts[(i + pts.length - 1) % pts.length], pts[i], pts[(i + 1) % pts.length]);
      if (a < worstArea) {
        worstArea = a;
        worst = i;
      }
    }
    pts.splice(worst, 1);
  }
  return pts;
}

/** Maximal-area quadrilateral whose corners are vertices of the convex polygon */
export function maxAreaQuad(hull: readonly Point[]): Point[] | null {
  const n = hull.length;
  if (n < 4) return null;
  let best = -1;
  let result: Point[] | null = null;
  for (let i = 0; i < n - 3; i++) {
    for (let j = i + 1; j < n - 2; j++) {
      for (let k = j + 1; k < n - 1; k++) {
        // area(i,j,k) is shared by all l
        const a = hull[i];
        const b = hull[j];
        const c = hull[k];
        const t1 = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
        for (let l = k + 1; l < n; l++) {
          const d = hull[l];
          const t2 = Math.abs((c.x - a.x) * (d.y - a.y) - (c.y - a.y) * (d.x - a.x));
          if (t1 + t2 > best) {
            best = t1 + t2;
            result = [a, b, c, d];
          }
        }
      }
    }
  }
  return result;
}

interface Line {
  px: number;
  py: number;
  dx: number;
  dy: number;
}

function fitLine(points: readonly Point[]): Line {
  let mx = 0;
  let my = 0;
  for (const p of points) {
    mx += p.x;
    my += p.y;
  }
  mx /= points.length;
  my /= points.length;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of points) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { px: mx, py: my, dx: Math.cos(angle), dy: Math.sin(angle) };
}

function intersect(a: Line, b: Line): Point | null {
  const det = a.dx * b.dy - a.dy * b.dx;
  if (Math.abs(det) < 1e-6) return null;
  const t = ((b.px - a.px) * b.dy - (b.py - a.py) * b.dx) / det;
  return { x: a.px + a.dx * t, y: a.py + a.dy * t };
}

/**
 * Sharpen the corners: fit a line through the outline samples lying along each
 * side and intersect neighbouring lines. Falls back to the input corner when a
 * side has too few samples or the intersection drifts too far.
 */
export function refineQuad(quad: readonly Point[], outline: readonly Point[]): Point[] {
  const lines: (Line | null)[] = [];
  for (let s = 0; s < 4; s++) {
    const a = quad[s];
    const b = quad[(s + 1) % 4];
    const len = distance(a, b);
    if (len < 8) {
      lines.push(null);
      continue;
    }
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    const tol = Math.max(2, len * 0.02);
    const near: Point[] = [];
    for (const p of outline) {
      const rx = p.x - a.x;
      const ry = p.y - a.y;
      const t = (rx * ux + ry * uy) / len;
      if (t < 0.12 || t > 0.88) continue;
      if (Math.abs(rx * uy - ry * ux) <= tol) near.push(p);
    }
    lines.push(near.length >= 6 ? fitLine(near) : null);
  }

  const diag = Math.max(distance(quad[0], quad[2]), distance(quad[1], quad[3]));
  const maxDrift = Math.max(4, diag * 0.06);
  return quad.map((corner, i) => {
    const before = lines[(i + 3) % 4];
    const after = lines[i];
    if (!before || !after) return corner;
    const p = intersect(before, after);
    if (!p || distance(p, corner) > maxDrift) return corner;
    return p;
  });
}

interface Candidate {
  quad: Quad;
  confidence: number;
}

function evaluateMap(
  map: Uint8Array,
  width: number,
  height: number,
  minAreaFraction: number,
  maxAreaFraction: number
): Candidate | null {
  const radius = Math.max(1, Math.round(Math.min(width, height) / 120));
  const blurred = boxBlur(map, width, height, radius);
  const { threshold, separation } = otsuThreshold(blurred);
  if (separation < 24) return null;

  const component = largestComponent(blurred, width, height, threshold);
  if (!component) return null;
  const imageArea = width * height;
  if (component.area < imageArea * minAreaFraction * 0.5) return null;

  const outline = outlinePoints(component.mask, width, height);
  const hull = convexHull(outline);
  if (hull.length < 4) return null;
  const hullArea = polygonArea(hull);
  const rough = maxAreaQuad(simplifyPolygon(hull, 36));
  if (!rough) return null;

  const refined = refineQuad(rough, outline).map((p) => ({
    x: Math.min(width, Math.max(0, p.x)),
    y: Math.min(height, Math.max(0, p.y)),
  }));
  const quad = orderQuad(refined);
  if (!isConvexQuad(quad, 1)) return null;

  const quadArea = polygonArea(quad);
  const fraction = quadArea / imageArea;
  if (fraction < minAreaFraction || fraction > maxAreaFraction) return null;

  const minSide = Math.min(
    distance(quad[0], quad[1]),
    distance(quad[1], quad[2]),
    distance(quad[2], quad[3]),
    distance(quad[3], quad[0])
  );
  if (minSide < Math.min(width, height) * 0.12) return null;

  // How quad-like is the blob? (hull ~ quad) and how solid is it? (few holes / dents)
  const quadFit = Math.min(hullArea, quadArea) / Math.max(hullArea, quadArea, 1);
  const solidity = Math.min(1, component.area / Math.max(1, hullArea));
  const solidityFactor = Math.min(1, solidity / 0.8);
  const contrastFactor = Math.min(1, 0.6 + separation / 150);
  const confidence = Math.max(0, Math.min(1, quadFit * solidityFactor * contrastFactor));
  return { quad, confidence };
}

/**
 * Find the document in an RGBA image. Pass a downscaled frame for speed; the
 * returned quad is in the coordinates of the frame that was passed in.
 */
export function detectDocumentQuad(image: ImageLike, options: DetectOptions = {}): DetectionResult {
  const {
    minConfidence = 0.72,
    minAreaFraction = 0.08,
    maxAreaFraction = 0.97,
    fallbackInset = 0.03,
  } = options;
  const { width, height } = image;
  const fallback: DetectionResult = {
    quad: fullImageQuad(width, height, fallbackInset),
    confidence: 0,
    detected: false,
  };
  if (width < 16 || height < 16 || image.data.length < width * height * 4) return fallback;

  const candidates: Candidate[] = [];
  for (const map of [borderDistanceMap(image), toLuminance(image)]) {
    const c = evaluateMap(map, width, height, minAreaFraction, maxAreaFraction);
    if (c) candidates.push(c);
  }
  if (candidates.length === 0) return fallback;
  candidates.sort((a, b) => b.confidence - a.confidence);
  const best = candidates[0];
  if (best.confidence < minConfidence) {
    return { ...fallback, confidence: best.confidence };
  }
  return { quad: best.quad, confidence: best.confidence, detected: true };
}
