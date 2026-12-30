import { describe, it, expect } from 'vitest';
import {
  adaptiveThreshold,
  adjustBrightnessContrast,
  applyFilter,
  applySettings,
  cloneImage,
  grayscale,
  lighten,
  magicColor,
  rotate90,
  rotateQuarterTurns,
  SCAN_FILTERS,
  type FilterImage,
} from '@/lib/scan/filters';

function make(width: number, height: number, fn: (x: number, y: number) => [number, number, number]): FilterImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fn(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}

function px(img: FilterImage, x: number, y: number): number[] {
  const i = (y * img.width + x) * 4;
  return Array.from(img.data.slice(i, i + 4));
}

/** Page with a strong left-to-right shadow and dark "ink" strokes */
function shadowedPage() {
  const isInk = (x: number, y: number) => y % 20 >= 8 && y % 20 < 11 && x % 16 < 10 && x > 10 && x < 190;
  const img = make(200, 120, (x, y) => {
    const light = 110 + (x / 199) * 120; // 110 .. 230
    if (isInk(x, y)) return [light * 0.3, light * 0.3, light * 0.35];
    return [light, light * 0.97, light * 0.9]; // slightly yellow paper
  });
  return { img, isInk };
}

describe('scan filters', () => {
  it('grayscale equalises channels and keeps alpha', () => {
    const img = grayscale(make(4, 4, () => [200, 100, 50]));
    const p = px(img, 1, 1);
    expect(p[0]).toBe(p[1]);
    expect(p[1]).toBe(p[2]);
    expect(p[0]).toBeGreaterThan(100);
    expect(p[0]).toBeLessThan(130);
    expect(p[3]).toBe(255);
  });

  it('adaptive threshold binarises under uneven lighting', () => {
    const { img, isInk } = shadowedPage();
    adaptiveThreshold(img);
    let wrong = 0;
    let total = 0;
    for (let y = 2; y < 118; y++) {
      for (let x = 2; x < 198; x++) {
        const v = img.data[(y * 200 + x) * 4];
        expect(v === 0 || v === 255).toBe(true);
        total++;
        if (isInk(x, y) ? v !== 0 : v !== 255) wrong++;
      }
    }
    expect(wrong / total).toBeLessThan(0.01);
    // dark-side paper and bright-side paper are both white
    expect(px(img, 4, 4)[0]).toBe(255);
    expect(px(img, 195, 4)[0]).toBe(255);
  });

  it('a global threshold would fail on the same page (sanity check of the fixture)', () => {
    const { img } = shadowedPage();
    // paper on the dark side (≈110) is darker than 128
    expect(px(img, 2, 2)[0]).toBeLessThan(128);
  });

  it('magic colour whitens the paper, removes the shadow and keeps ink dark', () => {
    const { img, isInk } = shadowedPage();
    magicColor(img);
    let paperMin = 255;
    let inkMax = 0;
    for (let y = 0; y < 120; y++) {
      for (let x = 0; x < 200; x++) {
        const i = (y * 200 + x) * 4;
        const lum = (img.data[i] + img.data[i + 1] + img.data[i + 2]) / 3;
        if (isInk(x, y)) inkMax = Math.max(inkMax, lum);
        else paperMin = Math.min(paperMin, lum);
      }
    }
    expect(paperMin).toBeGreaterThan(235);
    expect(inkMax).toBeLessThan(110);
    // colour cast removed on paper
    const p = px(img, 100, 2);
    expect(Math.abs(p[0] - p[2])).toBeLessThan(8);
  });

  it('magic colour keeps coloured ink coloured', () => {
    const img = make(120, 120, (x, y) => (x > 40 && x < 50 && y > 20 && y < 100 ? [200, 30, 30] : [180, 180, 175]));
    magicColor(img);
    const ink = px(img, 45, 60);
    expect(ink[0]).toBeGreaterThan(ink[1] + 100);
    expect(px(img, 100, 60)[1]).toBeGreaterThan(240);
  });

  it('lighten raises midtones, keeps black and white', () => {
    const img = lighten(make(3, 1, (x) => (x === 0 ? [0, 0, 0] : x === 1 ? [100, 100, 100] : [255, 255, 255])));
    expect(px(img, 0, 0)[0]).toBe(0);
    expect(px(img, 1, 0)[0]).toBeGreaterThan(120);
    expect(px(img, 2, 0)[0]).toBe(255);
  });

  it('brightness / contrast', () => {
    const base = make(2, 1, (x) => (x === 0 ? [100, 100, 100] : [160, 160, 160]));
    const same = adjustBrightnessContrast(cloneImage(base), 0, 0);
    expect(Array.from(same.data)).toEqual(Array.from(base.data));
    const brighter = adjustBrightnessContrast(cloneImage(base), 20, 0);
    expect(px(brighter, 0, 0)[0]).toBeGreaterThan(100);
    const contrasty = adjustBrightnessContrast(cloneImage(base), 0, 50);
    expect(px(contrasty, 0, 0)[0]).toBeLessThan(100);
    expect(px(contrasty, 1, 0)[0]).toBeGreaterThan(160);
    const clipped = adjustBrightnessContrast(cloneImage(base), 100, 100);
    expect(px(clipped, 1, 0)[0]).toBe(255);
  });

  it('rotates 90° in both directions', () => {
    // 3x2 image, value = x + 10*y in red
    const img = make(3, 2, (x, y) => [x + 10 * y, 0, 0]);
    const cw = rotate90(img, 1);
    expect(cw.width).toBe(2);
    expect(cw.height).toBe(3);
    // top-left of source goes to top-right
    expect(px(cw, 1, 0)[0]).toBe(0);
    // bottom-left of source goes to top-left
    expect(px(cw, 0, 0)[0]).toBe(10);
    expect(px(cw, 0, 2)[0]).toBe(12);

    const ccw = rotate90(img, -1);
    expect(px(ccw, 0, 0)[0]).toBe(2);
    expect(px(ccw, 0, 2)[0]).toBe(0);

    const round = rotate90(cw, -1);
    expect(Array.from(round.data)).toEqual(Array.from(img.data));
    expect(Array.from(rotateQuarterTurns(img, 4).data)).toEqual(Array.from(img.data));
    expect(Array.from(rotateQuarterTurns(img, -1).data)).toEqual(Array.from(ccw.data));
    const half = rotateQuarterTurns(img, 2);
    expect(half.width).toBe(3);
    expect(px(half, 0, 0)[0]).toBe(12);
  });

  it('applyFilter dispatches every filter and "original" is a no-op', () => {
    expect(SCAN_FILTERS).toContain('bw');
    const base = make(40, 40, (x, y) => [(x * 5) % 256, (y * 5) % 256, 120]);
    const orig = applyFilter(cloneImage(base), 'original');
    expect(Array.from(orig.data)).toEqual(Array.from(base.data));
    for (const f of SCAN_FILTERS) {
      const out = applyFilter(cloneImage(base), f);
      expect(out.width).toBe(40);
      expect(out.data.length).toBe(base.data.length);
      expect(out.data[3]).toBe(255);
    }
  });

  it('applySettings combines tone, filter and rotation', () => {
    const base = make(30, 20, (x) => [x * 8, x * 8, x * 8]);
    const out = applySettings(cloneImage(base), { filter: 'grayscale', rotation: 1, brightness: 10, contrast: 0 });
    expect(out.width).toBe(20);
    expect(out.height).toBe(30);
  });
});
