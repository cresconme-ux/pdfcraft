/**
 * Slim the static export before it is copied into the Android app.
 *
 * Every locale adds about 70 MB of pre-rendered pages, so a full export makes
 * a 1.9 GB app. The Android build keeps the locales listed in ANDROID_LOCALES
 * (comma separated, default "en") and replaces every other locale folder with
 * a small page that forwards to the first kept locale.
 *
 * Usage: node scripts/prune-out-for-android.mjs [outDir]
 */
import { existsSync, readdirSync, rmSync, mkdirSync, writeFileSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(rootDir, process.argv[2] || 'out');
const keep = (process.env.ANDROID_LOCALES || 'en').split(',').map((s) => s.trim()).filter(Boolean);
const fallback = keep[0];

if (!existsSync(join(outDir, fallback, 'index.html'))) {
  console.error(`[android-prune] ${outDir}/${fallback}/index.html not found - run "npm run build" first.`);
  process.exit(1);
}

// A locale folder is a top-level folder that has the same "tools" section as the fallback locale.
const localeDirs = readdirSync(outDir).filter((name) => {
  const dir = join(outDir, name);
  return statSync(dir).isDirectory() && existsSync(join(dir, 'tools')) && existsSync(join(dir, 'index.html'));
});

const redirectPage = (locale) => `<!doctype html><html><head><meta charset="utf-8"><title>PDFCraft</title>
<script>location.replace(location.pathname.replace(/^\\/${locale}(\\/|$)/, '/${fallback}/') + location.search + location.hash);</script>
<meta http-equiv="refresh" content="0; url=/${fallback}/"></head><body></body></html>
`;

let removed = 0;
for (const locale of localeDirs) {
  if (keep.includes(locale)) continue;
  rmSync(join(outDir, locale), { recursive: true, force: true });
  mkdirSync(join(outDir, locale), { recursive: true });
  writeFileSync(join(outDir, locale, 'index.html'), redirectPage(locale));
  removed++;
}
console.log(`[android-prune] kept ${keep.join(', ')}; replaced ${removed} locale folder(s) with redirects`);
