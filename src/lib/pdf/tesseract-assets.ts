/**
 * Locations of the OCR engine files bundled with the app
 * (see scripts/sync-tesseract-assets.mjs).
 *
 * The engine itself is always loaded from the app. Language data is loaded
 * from the app when every requested language is bundled; otherwise tesseract.js
 * downloads it from its CDN on first use and caches it in the browser.
 */
import { withBasePath } from '@/lib/utils/path';

/** Languages whose data ships with the app and therefore work offline. */
export const BUNDLED_OCR_LANGUAGES: readonly string[] = ['eng', 'urd', 'ara'];

export interface TesseractAssetOptions {
  workerPath: string;
  corePath: string;
  langPath?: string;
}

function absolute(path: string): string {
  const withBase = withBasePath(path);
  if (typeof window === 'undefined' || !window.location?.origin) return withBase;
  return new URL(withBase, window.location.origin).href;
}

export function isOcrLanguageBundled(language: string): boolean {
  return BUNDLED_OCR_LANGUAGES.includes(language);
}

export function getTesseractAssetOptions(languages: readonly string[]): TesseractAssetOptions {
  const options: TesseractAssetOptions = {
    workerPath: absolute('/tesseract/worker.min.js'),
    corePath: absolute('/tesseract/core'),
  };
  if (languages.length > 0 && languages.every(isOcrLanguageBundled)) {
    options.langPath = absolute('/tesseract/lang');
  }
  return options;
}

/**
 * Font features switched off for the invisible OCR text layer.
 *
 * With Arabic-script shaping on, letters such as yeh/peh/teh share base glyphs
 * and the embedded glyph-to-Unicode map can no longer tell them apart, so
 * searching or copying the text returns wrong letters. The layer is invisible,
 * so unshaped glyphs (one glyph per character) are what we want.
 */
export const INVISIBLE_TEXT_FONT_FEATURES: Record<string, boolean> = {
  init: false,
  medi: false,
  fina: false,
  isol: false,
  ccmp: false,
  rlig: false,
  liga: false,
  calt: false,
  clig: false,
  mset: false,
  locl: false,
  rclt: false,
};
