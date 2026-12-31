/**
 * Copy the Tesseract OCR engine and the bundled language packs into
 * public/tesseract so OCR works without an internet connection (desktop app,
 * Android app, air-gapped deployments). Other languages are still fetched from
 * the tesseract.js CDN on first use.
 *
 * Usage: node scripts/sync-tesseract-assets.mjs [targetDir]   (default: public)
 */
import { copyFileSync, existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(rootDir, process.argv[2] || 'public', 'tesseract');

export const BUNDLED_LANGUAGES = ['eng', 'urd', 'ara'];

const files = [
  ['node_modules/tesseract.js/dist/worker.min.js', 'worker.min.js'],
  ['node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js', 'core/tesseract-core-lstm.wasm.js'],
  ['node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'core/tesseract-core-simd-lstm.wasm.js'],
  ...BUNDLED_LANGUAGES.map((lang) => [
    `node_modules/@tesseract.js-data/${lang}/4.0.0_best_int/${lang}.traineddata.gz`,
    `lang/${lang}.traineddata.gz`,
  ]),
];

let failed = false;
for (const [src, dest] of files) {
  const from = join(rootDir, src);
  const to = join(target, dest);
  if (!existsSync(from)) {
    console.warn(`[tesseract] missing ${src} - OCR will fall back to the CDN for it`);
    failed = true;
    continue;
  }
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}
console.log(`[tesseract] offline OCR assets ${failed ? 'partially ' : ''}synced to ${target}`);
