/**
 * Perspective warp (pure typed-array core) plus the small amount of canvas
 * glue the scanner UI needs. Canvas helpers are only ever called in the browser.
 */

import { computeHomography, rectQuad, type Matrix3, type Quad } from './geometry';

export interface RasterImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface WarpOptions {
  /** Called with 0..1 as rows complete */
  onProgress?: (fraction: number) => void;
  /** Max milliseconds of work between yields to the event loop (default 14) */
  budgetMs?: number;
  /** Abort flag checked between chunks */
  isCancelled?: () => boolean;
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** Yield to the event loop so the UI can paint */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function warpRows(
  src: RasterImage,
  out: Uint8ClampedArray,
  outWidth: number,
  h: Matrix3,
  yStart: number,
  yEnd: number
): void {
  const sw = src.width;
  const sh = src.height;
  const sd = src.data;
  const maxX = sw - 1;
  const maxY = sh - 1;

  for (let y = yStart; y < yEnd; y++) {
    const py = y + 0.5;
    // Numerators / denominator are linear in x, so step them incrementally
    let nx = h[0] * 0.5 + h[1] * py + h[2];
    let ny = h[3] * 0.5 + h[4] * py + h[5];
    let nw = h[6] * 0.5 + h[7] * py + h[8];
    let o = y * outWidth * 4;

    for (let x = 0; x < outWidth; x++) {
      let sx = nx / nw - 0.5;
      let sy = ny / nw - 0.5;
      if (sx < 0) sx = 0;
      else if (sx > maxX) sx = maxX;
      if (sy < 0) sy = 0;
      else if (sy > maxY) sy = maxY;

      const x0 = sx | 0;
      const y0 = sy | 0;
      const x1 = x0 < maxX ? x0 + 1 : x0;
      const y1 = y0 < maxY ? y0 + 1 : y0;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;

      out[o] = sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
      out[o + 1] = sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
      out[o + 2] = sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
      out[o + 3] = 255;

      o += 4;
      nx += h[0];
      ny += h[3];
      nw += h[6];
    }
  }
}

function inverseMapping(quad: Quad, outWidth: number, outHeight: number): Matrix3 {
  const h = computeHomography(rectQuad(outWidth, outHeight), quad);
  if (!h) throw new Error('Degenerate quadrilateral: cannot compute perspective transform');
  return h;
}

/** Synchronous warp of the source quad to an outWidth x outHeight rectangle */
export function warpPerspectiveSync(
  src: RasterImage,
  quad: Quad,
  outWidth: number,
  outHeight: number
): RasterImage {
  const h = inverseMapping(quad, outWidth, outHeight);
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  warpRows(src, out, outWidth, h, 0, outHeight);
  return { data: out, width: outWidth, height: outHeight };
}

/**
 * Chunked warp: processes rows in time-boxed slices and yields between them
 * so large pages do not freeze the UI.
 */
export async function warpPerspective(
  src: RasterImage,
  quad: Quad,
  outWidth: number,
  outHeight: number,
  options: WarpOptions = {}
): Promise<RasterImage> {
  const { onProgress, budgetMs = 14, isCancelled } = options;
  const h = inverseMapping(quad, outWidth, outHeight);
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const rowsPerStep = Math.max(1, Math.floor(60000 / Math.max(1, outWidth)));

  let y = 0;
  while (y < outHeight) {
    const sliceStart = now();
    do {
      const end = Math.min(outHeight, y + rowsPerStep);
      warpRows(src, out, outWidth, h, y, end);
      y = end;
    } while (y < outHeight && now() - sliceStart < budgetMs);
    onProgress?.(y / outHeight);
    if (y < outHeight) {
      await yieldToUi();
      if (isCancelled?.()) throw new Error('cancelled');
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

/** Box-filter downscale by an integer-ish factor so the long side is <= maxSide (pure) */
export function downscaleRaster(src: RasterImage, maxSide: number): RasterImage {
  const long = Math.max(src.width, src.height);
  if (long <= maxSide) {
    return { data: new Uint8ClampedArray(src.data), width: src.width, height: src.height };
  }
  const scale = maxSide / long;
  const w = Math.max(1, Math.round(src.width * scale));
  const h = Math.max(1, Math.round(src.height * scale));
  const out = new Uint8ClampedArray(w * h * 4);
  const sd = src.data;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * src.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * src.height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * src.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * src.width) / w));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * src.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++) {
          r += sd[i];
          g += sd[i + 1];
          b += sd[i + 2];
          n++;
          i += 4;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = 255;
    }
  }
  return { data: out, width: w, height: h };
}

/* ------------------------------------------------------------------ */
/* Canvas glue (browser only)                                          */
/* ------------------------------------------------------------------ */

export function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return canvas;
}

function get2d(canvas: HTMLCanvasElement, readback = false): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d', readback ? { willReadFrequently: true } : undefined);
  if (!ctx) throw new Error('Canvas 2D context is not available');
  return ctx;
}

/** Decode an image blob (EXIF orientation applied by the browser) into a canvas capped at maxSide */
export async function blobToCanvas(blob: Blob, maxSide: number): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image could not be decoded'));
      el.src = url;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) throw new Error('Image could not be decoded');
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const canvas = createCanvas(w * scale, h * scale);
    const ctx = get2d(canvas, true);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Copy any drawable (video frame, image, canvas) into a canvas capped at maxSide */
export function drawableToCanvas(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxSide: number
): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const canvas = createCanvas(width * scale, height * scale);
  const ctx = get2d(canvas, true);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export function canvasToRaster(canvas: HTMLCanvasElement): RasterImage {
  const data = get2d(canvas, true).getImageData(0, 0, canvas.width, canvas.height);
  return { data: data.data, width: data.width, height: data.height };
}

/** Read the canvas scaled down so its long side is <= maxSide */
export function canvasToSmallRaster(canvas: HTMLCanvasElement, maxSide: number): RasterImage {
  const small = drawableToCanvas(canvas, canvas.width, canvas.height, maxSide);
  return canvasToRaster(small);
}

export function rasterToCanvas(image: RasterImage): HTMLCanvasElement {
  const canvas = createCanvas(image.width, image.height);
  paintRaster(canvas, image);
  return canvas;
}

/** Resize the canvas to the raster and paint it */
export function paintRaster(canvas: HTMLCanvasElement, image: RasterImage): void {
  if (canvas.width !== image.width) canvas.width = image.width;
  if (canvas.height !== image.height) canvas.height = image.height;
  const ctx = get2d(canvas);
  const imageData = ctx.createImageData(image.width, image.height);
  imageData.data.set(image.data);
  ctx.putImageData(imageData, 0, 0);
}

export function canvasToBlob(canvas: HTMLCanvasElement, quality = 0.92, type = 'image/jpeg'): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('Image could not be encoded'))),
      type,
      quality
    );
  });
}

/** Re-encode a JPEG blob at a (possibly smaller) pixel size and quality */
export async function reencodeJpeg(
  blob: Blob,
  targetWidth: number,
  targetHeight: number,
  quality: number
): Promise<{ blob: Blob; width: number; height: number }> {
  const full = await blobToCanvas(blob, Math.max(targetWidth, targetHeight));
  const out = await canvasToBlob(full, quality);
  return { blob: out, width: full.width, height: full.height };
}
