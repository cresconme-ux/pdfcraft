/**
 * Scanner pixel filters. Pure functions over RGBA buffers ({data,width,height})
 * so they run in tests without a canvas. All filters mutate and return the
 * image they are given unless stated otherwise.
 */

export interface FilterImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export type ScanFilter = 'original' | 'grayscale' | 'bw' | 'magic' | 'lighten';

export const SCAN_FILTERS: readonly ScanFilter[] = ['original', 'magic', 'bw', 'grayscale', 'lighten'];

export function cloneImage<T extends FilterImage>(image: T): FilterImage {
  return { data: new Uint8ClampedArray(image.data), width: image.width, height: image.height };
}

function luminance(data: Uint8ClampedArray, pixels: number): Uint8Array {
  const out = new Uint8Array(pixels);
  for (let i = 0, p = 0; p < pixels; i += 4, p++) {
    out[p] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
  }
  return out;
}

export function grayscale(image: FilterImage): FilterImage {
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    const g = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    d[i] = g;
    d[i + 1] = g;
    d[i + 2] = g;
  }
  return image;
}

export interface AdaptiveThresholdOptions {
  /** Window size as a fraction of the shorter image side. Default 1/12 */
  windowFraction?: number;
  /** A pixel turns black when it is this fraction darker than its local mean. Default 0.14 */
  sensitivity?: number;
}

/**
 * Black & white with a locally adaptive threshold (Bradley/Roth: compare each
 * pixel with the mean of its neighbourhood, computed from an integral image).
 * Copes with shadows and uneven lighting far better than a global threshold.
 */
export function adaptiveThreshold(image: FilterImage, options: AdaptiveThresholdOptions = {}): FilterImage {
  const { windowFraction = 1 / 12, sensitivity = 0.14 } = options;
  const { data, width, height } = image;
  const gray = luminance(data, width * height);

  // Integral image with a zero top row / left column
  const iw = width + 1;
  const integral = new Float64Array(iw * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    const o = (y + 1) * iw;
    for (let x = 0; x < width; x++) {
      rowSum += gray[y * width + x];
      integral[o + x + 1] = integral[o - iw + x + 1] + rowSum;
    }
  }

  const half = Math.max(4, Math.round((Math.min(width, height) * windowFraction) / 2));
  const k = 1 - sensitivity;
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(height, y + half + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(width, x + half + 1);
      const sum =
        integral[y1 * iw + x1] - integral[y0 * iw + x1] - integral[y1 * iw + x0] + integral[y0 * iw + x0];
      const count = (x1 - x0) * (y1 - y0);
      const v = gray[y * width + x] * count < sum * k ? 0 : 255;
      const i = (y * width + x) * 4;
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
    }
  }
  return image;
}

/**
 * "Magic colour": estimates the paper colour per region (a high percentile of
 * each channel on a coarse grid), divides it out so the page becomes white and
 * shadows disappear, then stretches contrast a little. Keeps ink colours.
 */
export function magicColor(image: FilterImage, strength = 1): FilterImage {
  const { data, width, height } = image;
  const cell = Math.max(8, Math.round(Math.min(width, height) / 24));
  const gw = Math.max(1, Math.ceil(width / cell));
  const gh = Math.max(1, Math.ceil(height / cell));
  const grid = [new Float32Array(gw * gh), new Float32Array(gw * gh), new Float32Array(gw * gh)];
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];

  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      hist[0].fill(0);
      hist[1].fill(0);
      hist[2].fill(0);
      const x0 = gx * cell;
      const y0 = gy * cell;
      const x1 = Math.min(width, x0 + cell);
      const y1 = Math.min(height, y0 + cell);
      let n = 0;
      // Sample every other pixel: plenty for a percentile estimate
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const i = (y * width + x) * 4;
          hist[0][data[i]]++;
          hist[1][data[i + 1]]++;
          hist[2][data[i + 2]]++;
          n++;
        }
      }
      const target = n * 0.1; // 90th percentile from the top
      for (let c = 0; c < 3; c++) {
        let acc = 0;
        let v = 255;
        for (; v > 0; v--) {
          acc += hist[c][v];
          if (acc >= target) break;
        }
        grid[c][gy * gw + gx] = Math.max(48, v);
      }
    }
  }

  // Smooth the background grid (3x3 max-then-mean keeps cells full of ink from going dark)
  const smooth = grid.map((g) => {
    const dilated = new Float32Array(g.length);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        let m = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const yy = Math.min(gh - 1, Math.max(0, gy + dy));
            const xx = Math.min(gw - 1, Math.max(0, gx + dx));
            if (g[yy * gw + xx] > m) m = g[yy * gw + xx];
          }
        }
        dilated[gy * gw + gx] = m;
      }
    }
    const out = new Float32Array(g.length);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        let s = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const yy = Math.min(gh - 1, Math.max(0, gy + dy));
            const xx = Math.min(gw - 1, Math.max(0, gx + dx));
            s += dilated[yy * gw + xx];
          }
        }
        out[gy * gw + gx] = s / 9;
      }
    }
    return out;
  });

  // Tone curve applied after whitening: clip near-white, deepen darks slightly
  const lut = new Uint8ClampedArray(256);
  const black = 18 * strength;
  const white = 255 - 20 * strength;
  for (let v = 0; v < 256; v++) {
    const n = Math.min(1, Math.max(0, (v - black) / (white - black)));
    lut[v] = Math.round(255 * Math.pow(n, 1 + 0.15 * strength));
  }

  for (let y = 0; y < height; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / cell - 0.5));
    const gy0 = Math.floor(fy);
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const wy = fy - gy0;
    for (let x = 0; x < width; x++) {
      const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / cell - 0.5));
      const gx0 = Math.floor(fx);
      const gx1 = Math.min(gw - 1, gx0 + 1);
      const wx = fx - gx0;
      const i = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const g = smooth[c];
        const top = g[gy0 * gw + gx0] * (1 - wx) + g[gy0 * gw + gx1] * wx;
        const bottom = g[gy1 * gw + gx0] * (1 - wx) + g[gy1 * gw + gx1] * wx;
        const bg = top * (1 - wy) + bottom * wy;
        const v = Math.min(255, (data[i + c] * 255) / bg);
        data[i + c] = lut[v | 0];
      }
    }
  }
  return image;
}

/** Brighten midtones and shadows (gamma) without blowing out highlights */
export function lighten(image: FilterImage, amount = 0.35): FilterImage {
  const gamma = 1 / (1 + Math.max(0, amount) * 1.5);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = Math.round(255 * Math.pow(v / 255, gamma));
  }
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]];
    d[i + 1] = lut[d[i + 1]];
    d[i + 2] = lut[d[i + 2]];
  }
  return image;
}

/**
 * Brightness and contrast, both in -100..100 (0 = unchanged).
 */
export function adjustBrightnessContrast(image: FilterImage, brightness: number, contrast: number): FilterImage {
  if (!brightness && !contrast) return image;
  const b = (Math.max(-100, Math.min(100, brightness)) / 100) * 127;
  const c = Math.max(-100, Math.min(100, contrast)) * 2.55;
  const factor = (259 * (c + 255)) / (255 * (259 - c));
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    lut[v] = Math.round(factor * (v - 128) + 128 + b);
  }
  const d = image.data;
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]];
    d[i + 1] = lut[d[i + 1]];
    d[i + 2] = lut[d[i + 2]];
  }
  return image;
}

/** Rotate by 90°. dir 1 = clockwise (right), -1 = counter-clockwise (left). Returns a new image. */
export function rotate90(image: FilterImage, dir: 1 | -1): FilterImage {
  const { data, width, height } = image;
  const out = new Uint8ClampedArray(data.length);
  const src32 = new Uint32Array(data.buffer, data.byteOffset, width * height);
  const dst32 = new Uint32Array(out.buffer);
  const nw = height;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const nx = dir === 1 ? height - 1 - y : y;
      const ny = dir === 1 ? x : width - 1 - x;
      dst32[ny * nw + nx] = src32[y * width + x];
    }
  }
  return { data: out, width: height, height: width };
}

/** Rotate by a number of clockwise quarter turns (any integer). Returns a new image when turns != 0. */
export function rotateQuarterTurns(image: FilterImage, turns: number): FilterImage {
  const t = ((turns % 4) + 4) % 4;
  let out = image;
  if (t === 1) out = rotate90(image, 1);
  else if (t === 2) out = rotate90(rotate90(image, 1), 1);
  else if (t === 3) out = rotate90(image, -1);
  return out;
}

export interface FilterSettings {
  filter: ScanFilter;
  /** -100..100 */
  brightness?: number;
  /** -100..100 */
  contrast?: number;
  /** Clockwise quarter turns */
  rotation?: number;
}

/** Apply the named filter in place */
export function applyFilter(image: FilterImage, filter: ScanFilter): FilterImage {
  switch (filter) {
    case 'grayscale':
      return grayscale(image);
    case 'bw':
      return adaptiveThreshold(image);
    case 'magic':
      return magicColor(image);
    case 'lighten':
      return lighten(image);
    default:
      return image;
  }
}

/**
 * Full per-page pipeline: brightness/contrast, filter, then rotation. The input
 * is modified; use the returned image (rotation allocates a new buffer).
 */
export function applySettings(image: FilterImage, settings: FilterSettings): FilterImage {
  // For B&W the tone adjustment has to come first, otherwise it has no effect on a binary image
  adjustBrightnessContrast(image, settings.brightness ?? 0, settings.contrast ?? 0);
  applyFilter(image, settings.filter);
  return rotateQuarterTurns(image, settings.rotation ?? 0);
}
